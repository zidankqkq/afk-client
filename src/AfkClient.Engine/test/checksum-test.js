'use strict'
// The chat checksum byte must be writable on every offered version, for every value 0..255, by the library's own
// packet writer (the bug: values over 127 threw on 1.21.11 chat_command_signed and broke the connection).
const { createSerializer } = require('minecraft-protocol/src/transforms/serializer')
const { fitByte, fieldType } = require('../bot')
let bad = 0
for (const version of ['1.21.8', '1.21.9', '1.21.10', '1.21.11', '26.1']) {
  const ser = createSerializer({ state: 'play', version })
  for (const packet of ['chat_message', 'chat_command_signed']) {
    const type = fieldType(version, packet, 'checksum')
    let raw = 0, fixed = 0
    for (let v = -128; v < 256; v++) {
      const base = packet === 'chat_message'
        ? { message: 'hi', timestamp: 1n, salt: 1n, signature: undefined, offset: 0, acknowledged: Buffer.alloc(3) }
        : { command: 'afk', timestamp: 1n, salt: 1n, argumentSignatures: [], messageCount: 0, acknowledged: Buffer.alloc(3) }
      try { ser.createPacketBuffer({ name: packet, params: { ...base, checksum: v } }) } catch { raw++ }
      try { ser.createPacketBuffer({ name: packet, params: { ...base, checksum: fitByte(v, type) } }) } catch (e) { fixed++; if (fixed === 1) console.log(e.message) }
    }
    console.log(`${version} ${packet} (${type}): before fix ${raw}/384 values fail, after ${fixed}/384`)
    bad += fixed
  }
}

// ---- which commands are signed, as the game decides it (only minecraft:message arguments) -------------------------
const { ChatSender } = require('../chatsend')
const lit = (name, children = [], redirect) => ({ flags: { command_node_type: 1, has_redirect_node: redirect != null ? 1 : 0 }, children, redirectNode: redirect, extraNodeData: { name } })
const arg = (name, parser, children = [], properties) => ({ flags: { command_node_type: 2, has_redirect_node: 0 }, children, extraNodeData: { name, parser, properties } })
const nodes = [
  { flags: { command_node_type: 0 }, children: [1, 4, 5, 6, 8, 10] }, // 0 root
  lit('msg', [2]), arg('targets', 'minecraft:entity', [3]), arg('message', 'minecraft:message'), // 1-3
  lit('tell', [], 1), // 4: /tell -> /msg
  lit('afk'), // 5
  lit('execute', [7]), lit('run', [], 0), // 6-7: /execute run -> root
  lit('me', [9]), arg('action', 'minecraft:message'), // 8-9
  lit('nick', [11]), arg('name', 'brigadier:string', [], 'GREEDY_PHRASE') // 10-11
]
const fakeSender = (signs) => {
  const written = []
  const s = Object.create(ChatSender.prototype)
  s.client = { write: (name, params) => written.push({ name, params }), profileKeys: signs ? {} : null, _session: signs ? { uuid: 'x', index: 0 } : null, signMessage: () => crypto.randomBytes(256), _lastSeenMessages: Object.assign([], { capacity: 20, offset: 0, pending: 0 }) }
  s.tree = { nodes, root: 0 }
  return { s, written }
}
const crypto = require('crypto')
const cases = [
  ['msg Bob hi there', 'message=hi there'], ['tell Bob yo', 'message=yo'], ['afk', ''], ['execute run msg Bob hey', 'message=hey'],
  ['warp spawn', ''], ['me waves hello', 'action=waves hello'], ['nick some name', ''], ['MSG Bob caps', 'message=caps']
]
for (const [cmd, want] of cases) {
  const { s } = fakeSender(true)
  const got = s.signedArguments(cmd).map(a => `${a.name}=${a.value}`).join(',')
  const ok = got === want
  if (!ok) bad++
  console.log(`${ok ? 'ok  ' : 'FAIL'} /${cmd} signs [${got}]${ok ? '' : ' expected [' + want + ']'}`)
}
// The packets the sender writes must go through the real packet writer on every version.
for (const version of ['1.21.8', '1.21.9', '1.21.10', '1.21.11', '26.1']) {
  const ser = createSerializer({ state: 'play', version })
  for (const [text, signs] of [['/msg Bob hi', true], ['/afk', true], ['hello', true], ['hello', false]]) {
    const { s, written } = fakeSender(signs)
    s.send(text)
    const w = written[0]
    if (typeof w.params.checksum === 'number') w.params.checksum = fitByte(w.params.checksum, fieldType(version, w.name, 'checksum'))
    try { ser.createPacketBuffer({ name: w.name, params: w.params }) } catch (e) { bad++; console.log(`FAIL ${version} ${text} -> ${w.name}: ${e.message}`) }
  }
}
console.log(bad ? `== ${bad} failed` : '== chat sender: all passed')
process.exit(bad ? 1 : 0)
