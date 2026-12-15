'use strict'
// Chat validation test: a stand-in server that checks every chat the client sends exactly as a real server does
// (LastSeenMessagesValidator, ported line by line from the game), while sending it what makes clients fail: more than
// 20 signed chat messages, the same message twice in a row, a deleted message, over 64 messages without a reply (the
// client must acknowledge on its own) and a server switch (a second login packet).
// It runs the scenario twice: with the engine's sender (chatsend.js), which must pass, and with the protocol library's
// own sender, which must fail; that second run proves the test can see the bug at all.
// Usage: node test/chat-test.js <version> [port 25598]

const crypto = require('crypto')
const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')
const minecraftData = require('minecraft-data')
const { ChatSender, lastSeenChecksum } = require('../chatsend')
const { fitByte, fieldType } = require('../bot')

const version = process.argv[2] || '1.21.11'
const port = Number(process.argv[3] || 25598)
const md = minecraftData(version)
const username = (c) => c.username
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// ---- the server's side, from net.minecraft.network.chat.LastSeenMessagesValidator ----------------------------------
class Validator {
  constructor (n = 20) { this.n = n; this.tracked = Array(n).fill(null); this.lastPending = null }
  addPending (sig) {
    if (this.lastPending && sig.equals(this.lastPending)) return
    this.tracked.push({ sig, pending: true })
    this.lastPending = sig
  }
  applyOffset (offset) {
    const max = this.tracked.length - this.n
    if (offset >= 0 && offset <= max) this.tracked.splice(0, offset)
    else throw new Error(`Advanced last seen window by ${offset} messages, but expected at most ${max}`)
  }
  applyUpdate (offset, acknowledged, checksum) {
    this.applyOffset(offset)
    const bits = acknowledged[0] | (acknowledged[1] << 8) | (acknowledged[2] << 16)
    if (bits >>> this.n) throw new Error('Last seen update contained more messages than the window')
    const entries = []
    for (let i = 0; i < this.n; i++) {
      const m = this.tracked[i]
      if (bits & (1 << i)) {
        if (!m) throw new Error(`Last seen update acknowledged unknown or previously ignored message at index ${i}`)
        m.pending = false
        entries.push(m.sig)
      } else {
        if (m && !m.pending) throw new Error(`Last seen update ignored previously acknowledged message at index ${i}`)
        this.tracked[i] = null
      }
    }
    const sent = (checksum << 24) >> 24 // the server reads it with readByte
    if (sent !== 0 && sent !== lastSeenChecksum(entries)) throw new Error('Checksum mismatch on last seen update: the client and server must have desynced')
  }
}

// ---- stand-in server --------------------------------------------------------------------------------------------------
const server = mc.createServer({ 'online-mode': false, port, version, motd: 'chat-test', keepAlive: true, hideErrors: true })
const conns = []
const nbtText = (s) => nbt.comp({ text: nbt.string(s) })

server.on('playerJoin', (client) => {
  const conn = { client, validator: new Validator(), got: [], errors: [], sent: [] }
  conns.push(conn)
  const lp = md.loginPacket
  client.write('login', { ...lp, entityId: 7, worldState: { ...lp.worldState, name: 'minecraft:overworld' }, enforcesSecureChat: false })
  client.write('position', { teleportId: 1, x: 0.5, y: 64, z: 0.5, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: { _value: 0 } })
  const check = (name, fn) => {
    conn.got.push(name)
    try { fn() } catch (e) {
      conn.errors.push(`${name}: ${e.message}`)
      client.write('kick_disconnect', { reason: nbtText('Chat message validation failure') })
      client.end('Chat message validation failure')
    }
  }
  // The library's own server-side chat checks are replaced by the game's (they break on message_acknowledgement).
  for (const n of ['chat_message', 'chat_command_signed', 'message_acknowledgement']) client.removeAllListeners(n)
  client.on('chat_message', (p) => check('chat_message', () => conn.validator.applyUpdate(p.offset, p.acknowledged, p.checksum)))
  client.on('chat_command_signed', (p) => check('chat_command_signed', () => conn.validator.applyUpdate(p.messageCount, p.acknowledged, p.checksum)))
  client.on('message_acknowledgement', (p) => check('message_acknowledgement', () => conn.validator.applyOffset(p.count)))
  client.on('chat_command', (p) => conn.got.push('chat_command ' + p.command))
})

let globalIndex = 0
function chatFromServer (conn, count, { sig = null } = {}) {
  for (let i = 0; i < count; i++) {
    const signature = sig ?? crypto.randomBytes(256)
    conn.validator.addPending(signature)
    conn.sent.push(signature)
    conn.client.write('player_chat', {
      globalIndex: globalIndex++,
      senderUuid: crypto.randomUUID(),
      index: 0,
      signature,
      plainMessage: 'hello from another player',
      timestamp: BigInt(Date.now()),
      salt: 0n,
      previousMessages: [],
      unsignedChatContent: undefined,
      filterType: 0,
      filterTypeMask: undefined,
      type: { chatType: 1 },
      networkName: nbtText('Other'),
      networkTargetName: undefined
    })
  }
}

// ---- one run ----------------------------------------------------------------------------------------------------------
async function run (useOurs) {
  const client = mc.createClient({ host: '127.0.0.1', port, username: useOurs ? 'Ours' : 'Library', version, auth: 'offline', hideErrors: true })
  // The checksum is converted to what the field is declared as, as bot.js does for every write.
  const write = client.write.bind(client)
  client.write = (name, params) => {
    if (params && typeof params.checksum === 'number') params.checksum = fitByte(params.checksum, fieldType(version, name, 'checksum'))
    return write(name, params)
  }
  let sender = null
  client.once('playerJoin', () => { sender = new ChatSender(client) })
  let kicked = null
  client.on('kick_disconnect', () => { kicked = 'kicked' })
  client.on('end', (r) => { kicked = kicked ?? r ?? 'ended' })
  client.on('error', (e) => { if (process.env.CHAT_DEBUG) console.log(username(client), 'client error:', e.message) })
  const say = (text) => useOurs ? sender.send(text) : client.chat(text)

  while (!sender || !conns.find(c => c.client.username === client.username)) await sleep(50)
  const conn = conns.find(c => c.client.username === client.username)
  await sleep(300)
  const steps = []
  const step = async (name, fn) => {
    if (kicked) return
    await fn()
    await sleep(400)
    steps.push(`${name}: ${kicked ? 'KICKED (' + conn.errors.at(-1) + ')' : 'ok'}`)
  }

  await step('25 signed messages, then a chat', async () => { chatFromServer(conn, 25); await sleep(200); say('one') })
  await step('the same message twice in a row', async () => { const s = crypto.randomBytes(256); chatFromServer(conn, 2, { sig: s }); chatFromServer(conn, 1); await sleep(200); say('two') })
  await step('a deleted message', async () => {
    chatFromServer(conn, 3)
    conn.client.write('hide_message', { id: 0, signature: conn.sent.at(-1) })
    await sleep(200); say('three')
  })
  await step('70 messages with no reply', async () => { chatFromServer(conn, 70); await sleep(300); say('four') })
  await step('server switch (second login)', async () => {
    const lp = md.loginPacket
    conn.validator = new Validator()
    conn.client.write('login', { ...lp, entityId: 8, worldState: { ...lp.worldState, name: 'minecraft:overworld' }, enforcesSecureChat: false })
    await sleep(300)
    chatFromServer(conn, 23)
    await sleep(200); say('five')
  })
  await step('a command without a message argument', async () => { say('/afk') })

  const acked = conn.got.includes('message_acknowledgement')
  client.end('done')
  await sleep(200)
  if (process.env.CHAT_DEBUG) console.log(username(client), conn.got.join(','))
  return { steps, kicked, acked, unsignedAfk: conn.got.includes('chat_command afk'), errors: conn.errors }
}

;(async () => {
  const ours = await run(true)
  const lib = await run(false)
  server.close()
  console.log(`-- engine sender (${version})`); ours.steps.forEach(s => console.log('  ' + s))
  console.log(`-- library sender (${version}), for comparison`); lib.steps.forEach(s => console.log('  ' + s))
  const results = [
    ['engine sender passes every step', !ours.kicked || ours.kicked === 'done', ours.errors.join(' | ')],
    ['engine sender acknowledged on its own after 64 messages', ours.acked],
    ['/afk went unsigned', ours.unsignedAfk],
    ['library sender gets kicked (the test sees the bug)', lib.errors.length > 0]
  ]
  let failed = 0
  for (const [name, ok, detail] of results) { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ': ' + detail : ''}`) }
  console.log(`== chat ${version}: ${results.length - failed}/${results.length} passed`)
  process.exit(failed ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
