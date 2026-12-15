'use strict'
// Sends chat and commands the way the game does, instead of through the protocol library's own sender.
//
// Read from the game itself (26.1.2: ClientPacketListener.sendChat/sendCommand/handleLogin, LastSeenMessages,
// LastSeenMessagesTracker, SignableCommand) and from the server's LastSeenMessagesValidator, which kicks with
// "Chat message validation failure" when what the client says it has seen does not add up. The library got three
// things wrong, each of which ends in that kick:
//  1. The "last seen" checksum. The game hashes the last 20 signatures from oldest to newest. The library keeps them
//     in a ring of 20 but hashed it from slot 0, which is only oldest-first until the ring wraps: once an account had
//     seen more than 20 signed chat messages, its next signed command or chat had a wrong checksum ~99% of the time.
//     (Checked against the game's own LastSeenMessages.computeChecksum, run on 300 random cases: all equal.)
//  2. Server switches. The game starts over on every login packet: new seen-messages list, new signature cache, new
//     chat session. The library only did so once per connection, so on a network (hub -> AFK server) it went on
//     acknowledging messages the new server never sent.
//  3. Which commands are signed. The game only sends the signed command packet when the command has a signed
//     argument (a chat message, as in /msg name text); everything else (/afk, /home, /warp x) goes unsigned and
//     carries nothing the server can reject. The library signed every command.
//  4. Deleted messages. When the server deletes a chat line (moderation and chat-filter plugins do), the library
//     rebuilt its list with .map(), which makes a fresh list: position and count back to 0, so the next chat or
//     signed command was rejected. The game only forgets that one message if it has not acknowledged it yet.
// The library still receives and tracks incoming chat; only sending and the per-login reset are done here.

const crypto = require('crypto')

// Arrays.hashCode(byte[]) for a signature: Java bytes are -128..127.
function signatureHash (sig) {
  let h = 1
  for (let i = 0; i < sig.length; i++) h = (Math.imul(31, h) + ((sig[i] << 24) >> 24)) | 0
  return h
}

// LastSeenMessages.computeChecksum: one signed byte, 0 is replaced by 1 (0 means "do not check").
function lastSeenChecksum (signatures) {
  let c = 1
  for (const s of signatures) c = (Math.imul(31, c) + signatureHash(s)) | 0
  const b = (c << 24) >> 24
  return b === 0 ? 1 : b
}

// The game's generateAndApplyUpdate over the library's tracker: a ring of 20 whose `offset` is the next slot to
// write, which is also the oldest entry; `pending` counts messages seen since the last update.
function takeLastSeen (client) {
  const seen = client._lastSeenMessages
  const size = seen.capacity || 20
  let bits = 0
  const signatures = []
  for (let i = 0; i < size; i++) {
    const e = seen[(seen.offset + i) % size]
    if (e && e.signature) {
      bits |= 1 << i
      signatures.push(e.signature)
      e.pending = false
    }
  }
  const offset = seen.pending | 0
  seen.pending = 0
  return {
    offset,
    acknowledged: Buffer.from([bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff]),
    signatures,
    checksum: lastSeenChecksum(signatures)
  }
}

const randomSalt = () => crypto.randomBytes(8).readBigInt64BE()

// Words an argument takes when it is not the last one (vanilla argument types made of several words).
const MULTI_WORD = { 'minecraft:vec3': 3, 'minecraft:block_pos': 3, 'minecraft:vec2': 2, 'minecraft:column_pos': 2, 'minecraft:rotation': 2 }
const GREEDY = new Set([2, 'GREEDY_PHRASE'])

class ChatSender {
  constructor (client) {
    this.client = client
    this.tree = null
    this.logins = 0
    this.lastTracked = null

    client.on('declare_commands', (p) => {
      if (Array.isArray(p?.nodes) && p.nodes[p.rootIndex]) this.tree = { nodes: p.nodes, root: p.rootIndex }
    })
    // The library makes the first chat session itself; every later login packet (server switch) starts over.
    client.on('login', () => { if (++this.logins > 1) this.restart() })
    this.dedupe()
    client.removeAllListeners('hide_message')
    client.on('hide_message', (p) => this.forget(p))
  }

  // ClientPacketListener.handleDeleteChat -> LastSeenMessagesTracker.ignorePending: a message not yet acknowledged is
  // dropped from the list; anything else stays as it is. (A message named by cache id is left alone: the server
  // accepts it either way, as it still has it pending.)
  forget (p) {
    const seen = this.client._lastSeenMessages
    if (!Buffer.isBuffer(p?.signature) || !seen || typeof seen.offset !== 'number') return
    for (let i = 0; i < (seen.capacity || 20); i++) {
      const e = seen[i]
      if (e && e.pending && Buffer.isBuffer(e.signature) && e.signature.equals(p.signature)) { seen[i] = undefined; break }
    }
  }

  // Works only with the tracker this client generation uses (1.19.3+); anything else falls back to the library.
  get usable () {
    const seen = this.client._lastSeenMessages
    return !!seen && typeof seen.offset === 'number' && typeof this.client.signMessage === 'function'
  }

  get canSign () {
    return !!(this.client.profileKeys && this.client._session?.uuid)
  }

  // The game does not count the same signature twice in a row (LastSeenMessagesTracker.addPending), and neither does
  // the server, so the library must not either or its count runs ahead of the server's.
  dedupe () {
    const seen = this.client._lastSeenMessages
    if (!seen || typeof seen.push !== 'function') return
    const push = seen.push.bind(seen)
    seen.push = (sig) => {
      if (Buffer.isBuffer(sig)) {
        if (this.lastTracked && sig.equals(this.lastTracked)) return false
        this.lastTracked = sig
      }
      return push(sig)
    }
  }

  // ClientPacketListener.handleLogin: new seen list, new signature cache, new chat session from index 0.
  restart () {
    const c = this.client
    const seen = c._lastSeenMessages
    if (seen && typeof seen.offset === 'number') {
      for (let i = 0; i < (seen.capacity || 20); i++) seen[i] = undefined
      seen.offset = 0
      seen.pending = 0
    }
    this.lastTracked = null
    this.tree = null
    if (c._signatureCache?.constructor) {
      try { c._signatureCache = new c._signatureCache.constructor() } catch { }
    }
    if (c._session && c.profileKeys) {
      c._session = { index: 0, uuid: crypto.randomUUID() }
      c.write('chat_session_update', {
        sessionUUID: c._session.uuid,
        expireTime: BigInt(c.profileKeys.expiresOn.getTime()),
        publicKey: c.profileKeys.public.export({ type: 'spki', format: 'der' }),
        signature: c.profileKeys.signatureV2
      })
    }
  }

  send (text) {
    if (!this.usable) return this.client.chat(text)
    if (text.startsWith('/')) return this.command(text.slice(1))
    const c = this.client
    const seen = takeLastSeen(c)
    const timestamp = BigInt(Date.now())
    const salt = randomSalt()
    c.write('chat_message', {
      message: text,
      timestamp,
      salt,
      signature: this.canSign ? c.signMessage(text, timestamp, salt, undefined, seen.signatures) : undefined,
      offset: seen.offset,
      acknowledged: seen.acknowledged,
      checksum: seen.checksum
    })
  }

  command (command) {
    const c = this.client
    const args = this.canSign ? this.signedArguments(command) : []
    if (args.length === 0) return c.write('chat_command', { command })
    const seen = takeLastSeen(c)
    const timestamp = BigInt(Date.now())
    const salt = randomSalt()
    c.write('chat_command_signed', {
      command,
      timestamp,
      salt,
      argumentSignatures: args.map(a => ({ argumentName: a.name, signature: c.signMessage(a.value, timestamp, salt, undefined, seen.signatures) })),
      messageCount: seen.offset,
      acknowledged: seen.acknowledged,
      checksum: seen.checksum
    })
  }

  // The arguments of a command the game would sign: those of type minecraft:message, found by walking the command
  // tree the server sent (following redirects, as /tell -> /msg and /execute ... run -> root do). An unknown command
  // gives none, and goes unsigned: a vanilla server then only answers with a chat line, it does not kick.
  signedArguments (command) {
    const t = this.tree
    if (!t) return []
    const words = command.split(' ')
    const found = []
    let node = t.nodes[t.root]
    let i = 0
    let guard = 0
    while (i < words.length && node && guard++ < 64) {
      const from = node.flags?.has_redirect_node ? t.nodes[node.redirectNode] : node
      const children = (from?.children ?? []).map(k => t.nodes[k]).filter(Boolean)
      const word = words[i]
      const literal = children.find(n => n.flags?.command_node_type === 1 && n.extraNodeData?.name === word) ??
        (i === 0 ? children.find(n => n.flags?.command_node_type === 1 && n.extraNodeData?.name?.toLowerCase() === word.toLowerCase()) : null)
      if (literal) { node = literal; i++; continue }
      const arg = children.find(n => n.flags?.command_node_type === 2)
      if (!arg) break
      const parser = arg.extraNodeData?.parser
      if (parser === 'minecraft:message') {
        found.push({ name: arg.extraNodeData.name, value: words.slice(i).join(' ') })
        break
      }
      if (parser === 'brigadier:string' && GREEDY.has(arg.extraNodeData?.properties)) break
      i += MULTI_WORD[parser] ?? 1
      node = arg
    }
    return found
  }
}

module.exports = { ChatSender, lastSeenChecksum, signatureHash, takeLastSeen }
