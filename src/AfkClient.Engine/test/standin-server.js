'use strict'
// A stand-in server that stays up, for trying the window by hand or in a snapshot: offline mode, everyone lands at
// y 64, a line of chat every few seconds (the same for all, as on a real server), a whisper now and then.
// Usage: node test/standin-server.js [port] [version]

const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')
const minecraftData = require('minecraft-data')

const port = Number(process.argv[2] || 25597)
const version = process.argv[3] || '26.1'
const md = minecraftData(version)
const server = mc.createServer({ 'online-mode': false, port, version, motd: 'Stand-in survival', 'max-players': 100 })
const text = (s) => nbt.comp({ text: nbt.string(s) })
let n = 0

server.on('playerJoin', (client) => {
  n++
  const lp = md.loginPacket
  client.write('login', { ...lp, entityId: 100 + n, worldState: { ...lp.worldState, name: 'minecraft:overworld' }, enforcesSecureChat: false })
  client.write('position', { teleportId: 1, x: 120.5, y: 64, z: -40.5, dx: 0, dy: 0, dz: 0, yaw: 90, pitch: 0, flags: { _value: 0 } })
  client.write('update_health', { health: 20, food: 18, foodSaturation: 5 })
  for (const c of Object.values(server.clients)) {
    if (c.state === 'play') c.write('system_chat', { content: text(`${client.username} joined the game`), isActionBar: false })
  }
  client.on('chat_command', (p) => console.log(`${client.username} ran /${p.command}`))
  client.on('chat_command_signed', (p) => console.log(`${client.username} ran /${p.command}`))
  client.on('chat_message', (p) => {
    for (const c of Object.values(server.clients)) {
      if (c.state === 'play') c.write('system_chat', { content: text(`<${client.username}> ${p.message}`), isActionBar: false })
    }
  })
})

const lines = ['[Server] Restart in 2 hours', '<Steve> anyone selling iron?', '[Shop] Diamonds now 40 coins', '<Alex> gg', '[Vote] Vote for us with /vote']
let i = 0
setInterval(() => {
  const line = lines[i++ % lines.length]
  for (const c of Object.values(server.clients)) if (c.state === 'play') c.write('system_chat', { content: text(line), isActionBar: false })
}, 3000)

server.on('listening', () => console.log(`stand-in ${version} on ${port}`))
