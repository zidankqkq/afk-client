'use strict'
// Reconnect test: 5 accounts on a server that, like Bukkit's default, refuses a login less than 4 s after the last
// one from the same address ("You are logging in too fast"). Once all are online the server kicks all 5 at the same
// moment (a "Chat message validation failure" wave). Checks that they all come back, one by one, without a single
// throttle kick.
// Usage: node test/reconnect-test.js [version 1.21.11] [port 25596] [loginDelaySec 6] [reconnectSec 5]

const path = require('path')
const { spawn } = require('child_process')
const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')
const minecraftData = require('minecraft-data')

const version = process.argv[2] || '1.21.11'
const port = Number(process.argv[3] || 25596)
const loginDelay = Number(process.argv[4] ?? 6)
const reconnectSec = Number(process.argv[5] ?? 5)
const md = minecraftData(version)
const N = 5
const nbtText = (s) => nbt.comp({ text: nbt.string(s) })

let lastLogin = 0
let throttled = 0
const online = new Set()
const joins = [] // { name, at }
const server = mc.createServer({ 'online-mode': false, port, version, motd: 'reconnect-test', keepAlive: true, hideErrors: true })
server.on('login', (client) => {
  const now = Date.now()
  if (now - lastLogin < 4000) {
    throttled++
    client.end('You are logging in too fast, try again later.')
    return
  }
  lastLogin = now
})
server.on('playerJoin', (client) => {
  if (client.ended) return
  const lp = md.loginPacket
  client.write('login', { ...lp, entityId: 7, worldState: { ...lp.worldState, name: 'minecraft:overworld' }, enforcesSecureChat: false })
  client.write('position', { teleportId: 1, x: 0.5, y: 64, z: 0.5, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: { _value: 0 } })
  joins.push({ name: client.username, at: Date.now() })
  online.add(client)
  client.on('end', () => online.delete(client))
})

const engine = spawn(process.execPath, [process.env.AFK_ENGINE || path.join(__dirname, '..', 'engine.js')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, AFKCLIENT_DATA: path.join(require('os').tmpdir(), 'afkclient-test') } })
const cmd = (m) => engine.stdin.write(JSON.stringify(m) + '\n')
const states = new Map()
let buf = ''
engine.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    let e; try { e = JSON.parse(line) } catch { continue }
    if (e.t === 'status') states.set(e.id, e.state)
    if (e.t === 'ready') {
      const accounts = Array.from({ length: N }, (_, k) => ({ id: 'a' + k, type: 'offline', name: 'Afk' + k }))
      const settings = { viewDistance: 2, respawn: true, resourcePack: 'accept', tickPackets: true, antiAfk: { enabled: false }, reconnect: { enabled: true, delaySec: reconnectSec, maxTries: 0, stopOnBan: true }, joinCommands: [], worldCommands: [] }
      cmd({ t: 'connect', accounts, server: { host: '127.0.0.1', port, version }, settings, staggerSec: loginDelay })
    }
  }
})

const allOnline = () => [...states.values()].filter(s => s === 'online').length === N && online.size === N
const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise(r => setTimeout(r, 100)); return fn() }

;(async () => {
  const t0 = Date.now()
  const first = await waitFor(allOnline, N * (loginDelay + 4) * 1000 + 20000)
  const firstSec = (Date.now() - t0) / 1000
  const throttledFirst = throttled
  const joinsBefore = joins.length
  await new Promise(r => setTimeout(r, 1500))

  const kickAt = Date.now()
  for (const c of [...online]) { c.write('kick_disconnect', { reason: nbtText('Chat message validation failure') }); c.end('Chat message validation failure') }
  const back = await waitFor(() => joins.length >= joinsBefore + N && allOnline(), 4 * 60 * 1000)
  const backSec = (Date.now() - kickAt) / 1000
  const rejoins = joins.slice(joinsBefore).map(j => ((j.at - kickAt) / 1000).toFixed(1) + 's').join(', ')

  const results = [
    [`all ${N} online at the start (${firstSec.toFixed(0)}s)`, first],
    [`no "too fast" kicks at the start (${throttledFirst})`, throttledFirst === 0],
    [`all ${N} back after the kick, in ${backSec.toFixed(0)}s (rejoined at ${rejoins})`, back],
    [`no "too fast" kicks while coming back (${throttled - throttledFirst})`, throttled === throttledFirst],
    [`back within ${reconnectSec}s + ${N - 1} x ${loginDelay}s + 10s`, back && backSec <= reconnectSec * 1.2 + (N - 1) * (Math.max(loginDelay, 5) + 1.5) + 10]
  ]
  let failed = 0
  for (const [name, ok] of results) { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`) }
  console.log(`== reconnect ${version}: ${results.length - failed}/${results.length} passed`)
  cmd({ t: 'quit' })
  server.close()
  setTimeout(() => process.exit(failed ? 1 : 0), 500)
})()
