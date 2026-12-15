'use strict'
// How much the engine costs with many accounts online: N offline accounts on a stand-in server that also sends
// a steady stream of the packets a real server sends to a standing player (time, entity movement).
// Usage: node test/load-test.js <accounts> <seconds> [version]

const path = require('path')
const { spawn } = require('child_process')
const mc = require('minecraft-protocol')
const minecraftData = require('minecraft-data')

const count = Number(process.argv[2] || 30)
const seconds = Number(process.argv[3] || 60)
const version = process.argv[4] || '26.1'
const port = 25598
const md = minecraftData(version)

const server = mc.createServer({ 'online-mode': false, port, version, motd: 'load', 'max-players': 1000 })
let joined = 0
server.on('playerJoin', (client) => {
  joined++
  const lp = md.loginPacket
  client.write('login', { ...lp, entityId: 1000 + joined, worldState: { ...lp.worldState, name: 'minecraft:overworld' }, enforcesSecureChat: false })
  client.write('position', { teleportId: 1, x: 0.5, y: 64, z: 0.5, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: { _value: 0 } })
  let t = 0
  const timer = setInterval(() => {
    if (client.ended) return clearInterval(timer)
    t++
    // Ten nearby mobs shuffling about, every tick; an action-bar line once a second.
    for (let e = 0; e < 10; e++) client.write('rel_entity_move', { entityId: 50 + e, dX: (t % 3) - 1, dY: 0, dZ: 1 - (t % 3), onGround: true })
    if (t % 20 === 0) client.write('system_chat', { content: require('prismarine-nbt').comp({ text: require('prismarine-nbt').string('tick ' + t) }), isActionBar: true })
  }, 50)
  client.on('end', () => clearInterval(timer))
})

const engine = spawn(process.execPath, [path.join(__dirname, '..', 'engine.js')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, AFKCLIENT_DATA: require('path').join(require('os').tmpdir(), 'afkclient-test') } })
const usage = []
let online = 0
let buf = ''
engine.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    const e = JSON.parse(line)
    if (e.t === 'ready') {
      const accounts = Array.from({ length: count }, (_, k) => ({ id: 'a' + k, type: 'offline', name: 'Load' + k }))
      engine.stdin.write(JSON.stringify({
        t: 'connect',
        accounts,
        server: { host: '127.0.0.1', port, version },
        settings: { viewDistance: 2, respawn: true, tickPackets: true, antiAfk: { enabled: true, look: true, swing: true, jump: true, minSec: 15, maxSec: 45 }, reconnect: { enabled: true, delaySec: 5 } },
        staggerSec: 0.1
      }) + '\n')
    }
    if (e.t === 'usage') { usage.push(e); online = e.online }
    if (e.t === 'log') console.log('engine:', e.text.slice(0, 200))
  }
})

setTimeout(() => {
  const steady = usage.slice(Math.floor(usage.length / 2))
  const avgCpu = steady.reduce((s, u) => s + u.cpu, 0) / Math.max(1, steady.length)
  console.log(`${count} accounts, ${online} online, ${version}: engine RAM ${usage.at(-1)?.ramMb} MB, CPU ${avgCpu.toFixed(1)}% of one core (average over the second half)`)
  engine.stdin.write('{"t":"quit"}\n')
  server.close()
  setTimeout(() => process.exit(0), 800)
}, seconds * 1000)
