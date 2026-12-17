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
  // Join order within a run of the four demo accounts (snapshots run one after another against one server).
  const k = ((n - 1) % 4) + 1
  // The second to join is hurt and hungry, to show the warning colours.
  client.write('update_health', k === 2 ? { health: 9, food: 5, foodSaturation: 0 } : { health: 20, food: 18, foodSaturation: 5 })
  // Something to look at and to try Drop all on. The first to join carries what a farm account would; the third is
  // full; the rest have three stacks. Everyone wears an iron helmet (slot 5), which Drop all must leave on.
  const stack = (name, count) => ({ itemCount: count, itemId: md.itemsByName[name]?.id ?? 1, addedComponentCount: 0, removedComponentCount: 0, components: [], removeComponents: [] })
  let filled = { 5: stack('iron_helmet', 1), 10: stack('cobblestone', 64), 36: stack('stone', 32), 40: stack('bread', 5) }
  if (k === 1) {
    filled = {
      5: stack('iron_helmet', 1), 6: stack('iron_chestplate', 1), 45: stack('shield', 1),
      9: stack('cobblestone', 64), 10: stack('cobblestone', 64), 11: stack('cobblestone', 64), 12: stack('cobblestone', 41),
      13: stack('iron_ingot', 23), 14: stack('rotten_flesh', 37), 15: stack('bone', 19), 18: stack('arrow', 54),
      19: stack('gunpowder', 12), 22: stack('string', 8), 27: stack('oak_log', 64), 28: stack('oak_log', 17),
      36: stack('diamond_pickaxe', 1), 37: stack('iron_sword', 1), 38: stack('torch', 48), 39: stack('bread', 12),
      40: stack('water_bucket', 1), 44: stack('ender_pearl', 3)
    }
  } else if (k === 3) {
    const kinds = ['cobblestone', 'cobbled_deepslate', 'rotten_flesh', 'bone', 'arrow', 'string', 'gunpowder', 'iron_ingot']
    filled = { 5: stack('iron_helmet', 1) }
    for (let s = 9; s <= 44; s++) filled[s] = stack(kinds[s % kinds.length], 64)
  }
  client.write('window_items', { windowId: 0, stateId: 1, items: Array.from({ length: 46 }, (_, s) => filled[s] ?? { itemCount: 0 }), carriedItem: { itemCount: 0 } })
  client.on('window_click', (p) => console.log(`${client.username} threw slot ${p.slot} (mode ${p.mode}, button ${p.mouseButton})`))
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
