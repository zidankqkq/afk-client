'use strict'
// End-to-end test of the engine against a stand-in server built from the same protocol library.
// Usage: node test/engine-test.js <version> [port]
// It starts the engine as the window does (a child process, JSON lines), points an offline account at the stand-in,
// and checks what the server receives: answers, anti-AFK actions, commands, reconnects and the ban stop.

const path = require('path')
const { spawn } = require('child_process')
const crypto = require('crypto')
const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')
const minecraftData = require('minecraft-data')

const version = process.argv[2] || '26.1'
const port = Number(process.argv[3] || 25599)
const md = minecraftData(version)
const nbtText = (s) => nbt.comp({ text: nbt.string(s) })

const results = []
function check (name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail })
}

const seen = { conns: [] } // per connection: packet name -> list of data
let connIndex = 0

const server = mc.createServer({ 'online-mode': false, port, version, motd: 'stand-in', keepAlive: true, hideErrors: false })

server.on('playerJoin', (client) => {
  const n = ++connIndex
  const rec = { n, packets: {}, joinedAt: Date.now() }
  seen.conns.push(rec)
  client.on('packet', (data, meta) => {
    if (meta.state !== 'play') return
    ;(rec.packets[meta.name] ??= []).push({ data, at: Date.now() - rec.joinedAt })
  })

  const lp = md.loginPacket
  const worldState = { ...lp.worldState, name: 'minecraft:overworld' }
  client.write('login', { ...lp, entityId: 7, worldState, enforcesSecureChat: false })
  const tp = (id, y = 64) => client.write('position', { teleportId: id, x: 0.5, y, z: 0.5, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: { _value: 0 } })
  tp(1)
  const at = (ms, fn) => setTimeout(() => { if (!client.ended) fn() }, ms)

  if (n === 1) {
    at(1000, () => client.write('system_chat', { content: nbtText('Welcome Tester'), isActionBar: false }))
    at(1500, () => client.write('ping', { id: 4242 }))
    at(2000, () => client.write('add_resource_pack', { uuid: crypto.randomUUID(), url: 'http://pack.invalid/p.zip', hash: '', forced: true, promptMessage: undefined }))
    at(2500, () => { client.write('chunk_batch_start', {}); client.write('chunk_batch_finished', { batchSize: 0 }) })
    at(3000, () => client.write('update_health', { health: 0, food: 20, foodSaturation: 5 }))
    client.on('client_command', () => {
      client.write('respawn', { worldState, copyMetadata: 0 })
      client.write('update_health', { health: 20, food: 20, foodSaturation: 5 })
      tp(2)
    })
    // An inventory for Drop all: main slot 9, hotbar 36, offhand 45 and a chestplate in slot 6 (worn, must stay),
    // then hotbar 1 (window slot 37) filled through the inventory-numbered packet, then a server menu left open.
    const stack = { itemCount: 16, itemId: 1, addedComponentCount: 0, removedComponentCount: 0, components: [], removeComponents: [] }
    at(3500, () => client.write('window_items', { windowId: 0, stateId: 5, items: Array.from({ length: 46 }, (_, s) => [6, 9, 36, 45].includes(s) ? stack : { itemCount: 0 }), carriedItem: { itemCount: 0 } }))
    at(3600, () => client.write('set_player_inventory', { slotId: 1, contents: stack }))
    at(3700, () => client.write('open_window', { windowId: 3, inventoryType: 2, windowTitle: nbtText('Menu') }))
    at(9000, () => { client.write('respawn', { worldState: { ...worldState, name: 'minecraft:the_nether' }, copyMetadata: 0 }); tp(3, 70) })
    at(16000, () => client.write('kick_disconnect', { reason: nbtText('Test kick') }))
    at(16100, () => client.end('Test kick'))
  } else {
    at(4000, () => client.write('kick_disconnect', { reason: nbt.comp({ translate: nbt.string('multiplayer.disconnect.banned') }) }))
    at(4100, () => client.end('banned'))
  }
})

// ---- the engine, started like the window starts it -------------------------------------------------------------------

const engine = spawn(process.execPath, [process.env.AFK_ENGINE || path.join(__dirname, '..', 'engine.js')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, AFKCLIENT_DATA: require('path').join(require('os').tmpdir(), 'afkclient-test') } })
const events = []
let buf = ''
engine.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    try { const e = JSON.parse(line); e._at = Date.now(); events.push(e); onEvent(e) } catch { console.log('BAD LINE', line) }
  }
})
let stderr = ''
engine.stderr.on('data', (d) => { stderr += d })
const cmd = (m) => engine.stdin.write(JSON.stringify(m) + '\n')

const settings = {
  viewDistance: 2,
  sneak: false,
  respawn: true,
  resourcePack: 'accept',
  tickPackets: true,
  antiAfk: { enabled: true, look: true, swing: true, jump: true, crouch: true, minSec: 2, maxSec: 3 },
  reconnect: { enabled: true, delaySec: 3, maxTries: 0, stopOnBan: true },
  joinCommands: [{ text: '/hello world', delaySec: 1 }],
  worldCommands: [{ text: '/wc', delaySec: 0.5 }]
}

function onEvent (e) {
  if (e.t === 'log') console.log('  engine log:', e.text.slice(0, 300))
  if (e.t === 'status') console.log(`  status: ${e.state} ${e.detail} (${e.version ?? ''})`)
  if (e.t === 'chat') console.log(`  chat[${e.kind}]: ${e.text}`)
  if (e.t === 'ready') {
    cmd({ t: 'connect', accounts: [{ id: 'acc1', type: 'offline', name: 'Tester' }], server: { host: '127.0.0.1', port, version: 'auto' }, settings, staggerSec: 0 })
    cmd({ t: 'ping', req: 1, host: '127.0.0.1', port })
  }
}

setTimeout(() => cmd({ t: 'say', ids: ['acc1'], text: 'hi there' }), 6000)
setTimeout(() => cmd({ t: 'repeat', job: 'j1', ids: ['acc1'], messages: ['/r1', '/r2'], intervalSec: 1 }), 7000)
setTimeout(() => cmd({ t: 'repeatStop', job: 'j1' }), 8600)
setTimeout(() => cmd({ t: 'settings', ids: ['acc1'], settings: { ...settings, sneak: true } }), 11000)
setTimeout(() => cmd({ t: 'dropAll', ids: ['acc1'] }), 12500)

setTimeout(finish, 32000)

function finish () {
  const c1 = seen.conns[0]?.packets ?? {}
  const c2 = seen.conns[1]?.packets ?? {}
  const statuses = events.filter(e => e.t === 'status')
  const commands = (c1.chat_command ?? []).concat(c1.chat_command_signed ?? []).map(p => p.data.command)
  const chats = (c1.chat_message ?? []).map(p => p.data.message)
  const pong = events.find(e => e.t === 'pingResult')

  check('server list ping answered', pong?.ok && pong.pick === version || (pong?.ok && minecraftData(pong.pick).version.version === md.version.version), JSON.stringify(pong))
  check('went online (Auto picked the server version)', statuses.some(s => s.state === 'online' && minecraftData(s.version).version.version === md.version.version))
  check('teleports confirmed', (c1.teleport_confirm ?? []).map(p => p.data.teleportId).join(',') === '1,2,3', (c1.teleport_confirm ?? []).map(p => p.data.teleportId).join(','))
  check('join command sent', commands.includes('hello world'), commands.join(' | '))
  check('system chat shown', events.some(e => e.t === 'chat' && e.text === 'Welcome Tester'))
  check('server ping answered with pong', (c1.pong ?? []).some(p => p.data.id === 4242))
  const packs = (c1.resource_pack_receive ?? []).map(p => p.data.result)
  check('resource pack accepted, downloaded, loaded', packs.join(',') === '3,4,0', packs.join(','))
  check('chunk batch acknowledged', (c1.chunk_batch_received ?? []).length === 1)
  check('respawned after death', (c1.client_command ?? []).length === 1)
  check('world change command after moving world, not after respawn', commands.filter(c => c === 'wc').length === 1, commands.join(' | '))
  check('message from the window sent', chats.includes('hi there'), chats.join(' | '))
  check('repeat sent both messages, then stopped', commands.filter(c => c === 'r1').length >= 1 && commands.filter(c => c === 'r2').length >= 1 && commands.filter(c => /^r\d$/.test(c)).length <= 3, commands.filter(c => /^r\d$/.test(c)).join(','))
  const secs = 15
  const tickEnds = (c1.tick_end ?? []).filter(p => p.at < secs * 1000).length
  if (md.protocol.play.toServer.types.packet_tick_end) check('tick_end about 20 a second', tickEnds > secs * 14 && tickEnds < secs * 22, `${tickEnds} in ${secs}s`)
  const positions = (c1.position ?? []).filter(p => p.data.y === 64 || p.data.y === 70).length
  check('standing position reported about once a second', positions >= 8 && positions <= 30, `${positions}`)
  check('anti-AFK looked around', (c1.look ?? []).length > 0, `${(c1.look ?? []).length} look packets`)
  check('anti-AFK swung arm', (c1.arm_animation ?? []).length > 0)
  // The stand-in moves the player from y 64 to y 70 at 9 s, so a jump is any height off both floors, up to 1.3 above.
  const jumpY = (y) => (y > 64.2 && y < 65.3) || (y > 70.2 && y < 71.3)
  check('anti-AFK jumped', (c1.position ?? []).concat(c1.position_look ?? []).some(p => jumpY(p.data.y)))
  const inputs = (c1.player_input ?? []).map(p => p.data.inputs)
  check('sneak switched on from the window', inputs.some(i => i.shift), `${inputs.length} input packets`)
  check('player_loaded sent', (c1.player_loaded ?? []).length >= 1)
  check('reconnected after a kick', seen.conns.length >= 2 && statuses.some(s => s.state === 'reconnecting' && /Test kick/.test(s.detail)), statuses.map(s => s.state).join(','))
  check('stopped on ban, no third connection', seen.conns.length === 2 && statuses.at(-1)?.state === 'stopped' && /Banned/.test(statuses.at(-1)?.detail), statuses.at(-1)?.detail)
  check('second connection worked too', (c2.teleport_confirm ?? []).length >= 1)
  const clicks = (c1.window_click ?? []).map(p => p.data)
  const closeAt = (c1.close_window ?? []).find(p => p.data.windowId === 3)?.at
  check('inventory followed (4 stacks outside the armour)', events.some(e => e.t === 'info' && e.items === 4), events.filter(e => e.t === 'info' && 'items' in e).map(e => e.items).join(','))
  check('drop all threw slots 9, 36, 37, 45 and left the armour', clicks.map(c => c.slot).sort((a, b) => a - b).join(',') === '9,36,37,45', clicks.map(c => c.slot).join(','))
  check('drop clicks are whole-stack throws on window 0', clicks.length > 0 && clicks.every(c => c.windowId === 0 && c.mode === 4 && c.mouseButton === 1 && c.stateId === 5 && c.changedSlots.length === 1 && c.changedSlots[0].location === c.slot && c.changedSlots[0].item == null && c.cursorItem == null), JSON.stringify(clicks[0]))
  check('open server menu closed before the first throw', closeAt != null && closeAt <= (c1.window_click?.[0]?.at ?? 0))
  check('drop clicks spaced out, not all at once', (c1.window_click ?? []).length === 4 && c1.window_click.at(-1).at - c1.window_click[0].at >= 250, (c1.window_click ?? []).map(p => p.at).join(','))
  const invs = events.filter(e => e.t === 'inventory' && e.id === 'acc1')
  const full = invs.find(e => e.slots.length === 5)
  const stone = md.items[1].displayName
  check('inventory sent with item names (armour, hotbar, offhand)', full && full.slots.map(s => s[0]).join(',') === '6,9,36,37,45' && full.slots.every(s => s[1] === stone && s[2] === 16), JSON.stringify(full ?? invs.at(-1)))
  check('inventory after the drop lists only the armour', invs.some(e => e.slots.length === 1 && e.slots[0][0] === 6), JSON.stringify(invs.at(-1)))
  check('stack count back to 0 after the drop', events.filter(e => e.t === 'info' && 'items' in e).at(-1)?.items === 0, events.filter(e => e.t === 'info' && 'items' in e).map(e => e.items).join(','))
  check('drop result shown in chat', events.some(e => e.t === 'chat' && e.text === '[drop all] dropped 4 stacks'))
  check('disconnect recorded with its reason', events.some(e => e.t === 'chat' && e.kind === 'event' && /^\[disconnected after .*online\] Test kick/.test(e.text)), events.filter(e => e.kind === 'event').map(e => e.text).join(' | '))

  const usage = events.filter(e => e.t === 'usage').at(-1)
  console.log(`\n== ${version}: ${results.filter(r => r.ok).length}/${results.length} passed  (engine ${usage?.ramMb} MB, ${usage?.cpu}% CPU at the end)`)
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail && !r.ok ? '   -> ' + r.detail : ''}`)
  if (stderr.trim()) console.log('engine stderr:', stderr.slice(0, 2000))
  cmd({ t: 'quit' })
  server.close()
  setTimeout(() => process.exit(results.every(r => r.ok) ? 0 : 1), 800)
}
