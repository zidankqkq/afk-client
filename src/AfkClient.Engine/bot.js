'use strict'
// One account on one server. It keeps no world: it answers what the server needs answered (keep-alives, pings,
// teleports, resource packs, chunk batches), sends what a standing player sends, and does the small anti-AFK actions.

const mc = require('minecraft-protocol')
const minecraftData = require('minecraft-data')
const { plain } = require('./text')
const { AUTH_OPTIONS } = require('./auth')
const { ChatSender } = require('./chatsend')

const STATE = {
  idle: 'Offline',
  waiting: 'Waiting',
  connecting: 'Connecting',
  online: 'Online',
  reconnecting: 'Reconnecting',
  stopped: 'Stopped',
  signin: 'Sign-in needed'
}

// Resource pack answers (1.20.3+).
const PACK = { loaded: 0, declined: 1, accepted: 3, downloaded: 4 }

// Kick reasons after which coming back makes no sense, or makes things worse.
const FINAL_KICKS = [
  { test: /\bbann?ed\b|blacklist|multiplayer\.disconnect\.banned/i, label: 'Banned', ban: true },
  { test: /logged in from another location|duplicate_login|already (logged in|connected|online)/i, label: 'Logged in somewhere else' },
  { test: /white-?list|not whitelisted/i, label: 'Not whitelisted' },
  { test: /outdated (client|server)|incompatible client|unsupported (client|protocol|version)/i, label: 'Wrong version' },
  { test: /failed to verify username|invalid session/i, label: 'Session rejected (sign in again)' }
]
const SLOW_KICKS = /throttl|too fast|wait before reconnecting|too many (connections|logins)/i

const schemaCache = new Map()
function fieldIsNamed (version, packet, field) {
  const key = `${version};${packet};${field}`
  if (!schemaCache.has(key)) {
    let named = false
    try {
      const def = minecraftData(version).protocol.play.toServer.types['packet_' + packet]
      const f = def?.[1]?.find(x => x.name === field)
      named = Array.isArray(f?.type) && f.type[0] === 'mapper'
    } catch { named = false }
    schemaCache.set(key, named)
  }
  return schemaCache.get(key)
}

// The chat "last seen" checksum is one byte. The game computes it signed (-128..127, see chatsend.js), but the
// Minecraft data declares the field unsigned (u8) for most packets and signed (i8) for 1.21.11 chat_command_signed.
// A value outside the declared range cannot be written: the write throws and the connection breaks. Same byte either
// way, so it is converted to what the field is declared as before it is written.
const CHECKSUM_PACKETS = ['chat_message', 'chat_command', 'chat_command_signed']
function fieldType (version, packet, field) {
  const key = `type;${version};${packet};${field}`
  if (!schemaCache.has(key)) {
    let type = null
    try {
      const def = minecraftData(version).protocol.play.toServer.types['packet_' + packet]
      type = def?.[1]?.find(x => x.name === field)?.type ?? null
    } catch { type = null }
    schemaCache.set(key, type)
  }
  return schemaCache.get(key)
}
function fitByte (value, type) {
  if (typeof value !== 'number') return value
  if (type === 'i8') return value > 127 ? value - 256 : value
  if (type === 'u8') return value < 0 ? value + 256 : value
  return value
}
function fixChatChecksums (client, version) {
  const write = client.write.bind(client)
  client.write = (name, params) => {
    if (CHECKSUM_PACKETS.includes(name) && params && typeof params.checksum === 'number') {
      params.checksum = fitByte(params.checksum, fieldType(version, name, 'checksum'))
    }
    return write(name, params)
  }
}

function hasPacket (version, state, dir, packet) {
  try { return !!minecraftData(version).protocol[state][dir].types['packet_' + packet] } catch { return false }
}

const rand = (a, b) => a + Math.random() * (b - a)

class Bot {
  constructor (manager, id) {
    this.m = manager
    this.id = id
    this.client = null
    this.state = 'idle'
    this.detail = ''
    this.timers = new Set()
    this.reconnectTries = 0
    this.failStreak = 0
    this.wanted = false // the user wants this account online
    this.info = {}
    this.infoDirty = false
  }

  // ---- control -------------------------------------------------------------------------------------------------

  configure ({ account, server, settings }) {
    if (account) this.account = account
    if (server) this.server = server
    if (settings) {
      const old = this.settings
      this.settings = settings
      if (old && this.ready) this.applyLiveSettings(old)
    }
  }

  start (delayMs = 0) {
    this.wanted = true
    this.hasSlot = false
    this.reconnectTries = 0
    this.failStreak = 0
    this.transferTo = null
    this.clearTimers()
    if (this.client) { this.client.end('Reconnecting with new settings'); this.client = null }
    if (delayMs > 0) {
      this.setState('waiting', 'Joining in {s}s', Date.now() + delayMs)
      this.later(delayMs, () => this.connect())
    } else {
      this.connect()
    }
  }

  stop (why = 'Disconnected') {
    this.wanted = false
    this.hasSlot = false
    this.clearTimers()
    if (this.client) {
      const c = this.client
      this.client = null
      try { c.end(why) } catch { /* already closed */ }
    }
    this.ready = false
    this.setState('idle', why)
  }

  say (text) {
    text = String(text ?? '').trim()
    if (!text) return false
    if (!this.ready || !this.client?.chat) return false
    try {
      if (this.chatSender) this.chatSender.send(text)
      else this.client.chat(text)
      return true
    } catch (e) {
      this.log(`Could not send "${text}": ${e.message}`)
      return false
    }
  }

  // ---- connecting ----------------------------------------------------------------------------------------------

  async connect () {
    if (!this.wanted) return
    this.clearTimers()
    this.ready = false
    this.setState(this.reconnectTries > 0 ? 'reconnecting' : 'connecting', '')

    let host = this.server.host
    let port = this.server.port || 25565
    if (this.transferTo) { host = this.transferTo.host; port = this.transferTo.port }

    // Wait for this server's next join slot (Manager.joinSlot), then go.
    if (!this.hasSlot) {
      const wait = this.m.joinSlot(host, port)
      if (wait > 250) {
        this.hasSlot = true
        this.setState(this.reconnectTries > 0 ? 'reconnecting' : 'waiting', 'Joining in {s}s', Date.now() + wait)
        this.later(wait, () => this.connect())
        return
      }
    }
    this.hasSlot = false
    this.transferTo = null
    this.target = { host, port }

    let version
    try {
      version = await this.m.resolveVersion(host, port, this.server.version)
    } catch (e) {
      return this.onEnded(`Server not reachable: ${e.message}`)
    }
    if (!this.wanted) return

    this.version = version
    const s = this.settings
    const offline = this.account.type === 'offline'
    const options = {
      host,
      port,
      version,
      username: offline ? this.account.name : this.id,
      auth: offline ? 'offline' : 'microsoft',
      hideErrors: true,
      checkTimeoutInterval: 45 * 1000,
      clientSettings: { viewDistance: Math.max(2, Math.min(32, s.viewDistance ?? 2)), enableServerListing: true },
      connectTimeout: 20 * 1000
    }
    if (this.server.fakeHost) options.fakeHost = this.server.fakeHost
    if (!offline) {
      Object.assign(options, AUTH_OPTIONS)
      options.profilesFolder = this.m.tokens.factory()
      // Cached tokens should always do. If Microsoft wants a fresh sign-in, say so instead of waiting on a code nobody sees.
      options.onMsaCode = (data) => {
        this.m.send({ t: 'code', id: this.id, userCode: data.user_code, url: data.verification_uri, expiresIn: data.expires_in, during: 'connect' })
        this.setState('signin', 'Microsoft asks you to sign in again')
      }
    }

    let client
    try {
      client = mc.createClient(options)
    } catch (e) {
      return this.onEnded(`Could not start: ${e.message}`)
    }
    this.client = client
    fixChatChecksums(client, version)
    this.chatSender = null
    this.lastReason = null
    this.lastError = null
    this.connection = { worldName: null, logins: 0, since: 0 }
    this.pos = null
    this.look = { yaw: 0, pitch: 0, targetYaw: null, targetPitch: null }
    this.jump = null
    this.loadedSent = false
    this.ticks = 0
    this.hasTickEnd = hasPacket(version, 'play', 'toServer', 'tick_end')
    this.hasPlayerLoaded = hasPacket(version, 'play', 'toServer', 'player_loaded')
    this.hasPlayerInput = hasPacket(version, 'play', 'toServer', 'player_input')
    this.inputs = { forward: false, backward: false, left: false, right: false, jump: false, shift: false, sprint: false }

    const mine = (fn) => (...a) => { if (this.client === client) fn(...a) }

    // The library sets up its chat when the account enters play; our sender (chatsend.js) goes on top of that.
    client.once('playerJoin', mine(() => { this.chatSender = new ChatSender(client) }))

    client.on('error', mine((e) => {
      this.lastError = e?.message ?? String(e)
      // A sign-in or DNS failure happens before there is a socket, so no 'end' follows it.
      this.later(1500, () => {
        if (this.client === client && (!client.socket || client.socket.destroyed)) this.onEnded(this.lastReason ?? this.lastError)
      })
    }))
    client.on('end', mine((reason) => this.onEnded(this.lastReason ?? this.lastError ?? reason ?? 'Connection closed')))
    client.on('disconnect', mine((p) => { this.lastReason = plain(p.reason, version) || 'Kicked' }))
    client.on('kick_disconnect', mine((p) => { this.lastReason = plain(p.reason, version) || 'Kicked' }))

    client.on('session', mine((session) => {
      this.info.name = session?.selectedProfile?.name
      this.markInfo()
    }))

    // Answers the server waits for.
    client.on('ping', mine((p) => this.write('pong', { id: p.id })))
    client.on('cookie_request', mine((p) => this.write('cookie_response', { key: p.cookie, value: undefined })))
    client.on('add_resource_pack', mine((p) => this.onResourcePack(p)))
    client.on('chunk_batch_finished', mine(() => this.write('chunk_batch_received', { chunksPerTick: 9 })))
    client.on('transfer', mine((p) => {
      this.transferTo = { host: p.host, port: p.port }
      this.lastReason = `Transferred to ${p.host}:${p.port}`
      client.end('transfer')
    }))
    client.on('start_configuration', mine(() => { this.ready = false }))

    client.on('login', mine((p) => this.onLogin(p)))
    client.on('respawn', mine((p) => this.onRespawn(p)))
    client.on('position', mine((p) => this.onTeleport(p)))
    client.on('player_rotation', mine((p) => {
      this.look.yaw = p.relativeYaw ? this.look.yaw + p.yaw : p.yaw
      this.look.pitch = p.relativePitch ? this.look.pitch + p.pitch : p.pitch
      this.look.targetYaw = this.look.targetPitch = null
    }))
    client.on('update_health', mine((p) => this.onHealth(p)))
    client.on('game_state_change', mine((p) => {
      // Reason 4 is the end-poem: the game sends "perform respawn" once the credits are skipped.
      if (p.reason === 4 || p.reason === 'win_game') this.later(2000, () => this.write('client_command', { actionId: this.enumVal('client_command', 'actionId', 'perform_respawn', 0) }))
    }))

    client.on('playerChat', mine((d) => {
      const sender = plain(d.senderName, version) || ''
      const body = d.unsignedContent ? plain(d.unsignedContent, version) : (d.plainMessage ?? plain(d.formattedMessage, version))
      this.m.chat(this.id, sender ? `<${sender}> ${body}` : body, 'player')
    }))
    client.on('systemChat', mine((d) => {
      if (d.positionId === 2) return // the action bar changes many times a second on most servers
      const text = plain(d.formattedMessage, version)
      if (text.trim()) this.m.chat(this.id, text, 'system')
    }))

    // The player's own inventory (window 0): item and count per slot, for the window's view and for Drop all.
    // Window 0 slots: 0 crafting result, 1-4 crafting grid, 5-8 armour, 9-35 main, 36-44 hotbar, 45 offhand.
    this.inv = { slots: [], stateId: 0, open: null }
    const has = (item) => (item?.itemCount ?? 0) > 0 ? { id: item.itemId, n: item.itemCount } : null
    client.on('window_items', mine((p) => {
      if (p.windowId !== 0) return
      this.inv.slots = p.items.map(has)
      this.inv.stateId = p.stateId
      this.countItems()
    }))
    client.on('set_slot', mine((p) => {
      if (p.windowId !== 0) return
      this.inv.slots[p.slot] = has(p.item)
      this.inv.stateId = p.stateId
      this.countItems()
    }))
    client.on('set_player_inventory', mine((p) => {
      // Numbered by the inventory, not the window: 0-8 hotbar, 9-35 main, 36-39 armour feet to head, 40 offhand.
      const i = p.slotId
      const slot = i < 9 ? 36 + i : i < 36 ? i : i < 40 ? 8 - (i - 36) : i === 40 ? 45 : -1
      if (slot < 0) return
      this.inv.slots[slot] = has(p.contents)
      this.countItems()
    }))
    client.on('open_window', mine((p) => { this.inv.open = p.windowId }))
    client.on('close_window', mine(() => { this.inv.open = null }))
  }

  countItems () {
    let n = 0
    for (let s = 9; s <= 45; s++) if (this.inv.slots[s]) n++
    if (this.info.items !== n) { this.info.items = n; this.markInfo() }
    this.invDirty = true
  }

  // What the window shows: [slot, item name, count] for every filled slot from the armour to the offhand.
  inventoryList () {
    let items = null
    try { items = minecraftData(this.version).items } catch { items = null }
    const list = []
    for (let s = 5; s <= 45; s++) {
      const it = this.inv?.slots[s]
      if (!it) continue
      const def = items?.[it.id]
      list.push([s, def?.displayName ?? def?.name ?? `Item ${it.id}`, it.n])
    }
    return list
  }

  // Throws every stack in the hotbar, main inventory and offhand, the way Ctrl+Q over each slot does in the game.
  // Worn armour stays on. One click every 0.1-0.2 s, with anti-AFK held back meanwhile.
  dropAll () {
    if (!this.ready || !this.inv) return false
    if (this.dropping) return true
    const slots = []
    for (let s = 9; s <= 45; s++) if (this.inv.slots[s]) slots.push(s)
    if (!slots.length) { this.m.chat(this.id, '[drop all] nothing to drop', 'event'); return true }
    // Clicks on window 0 only count while no other container (a chest, a server menu) is open.
    if (this.inv.open != null) { this.write('close_window', { windowId: this.inv.open }); this.inv.open = null }
    this.dropping = true
    const conn = this.connection
    let i = 0
    let dropped = 0
    const next = () => {
      if (this.connection !== conn || !this.ready) { this.dropping = false; return }
      if (i >= slots.length) {
        this.dropping = false
        this.m.chat(this.id, `[drop all] dropped ${dropped} stack${dropped === 1 ? '' : 's'}`, 'event')
        return
      }
      const slot = slots[i++]
      if (this.inv.slots[slot]) {
        // Button 1 with mode 4 is "throw the whole stack". The slot is reported as now empty and nothing is on the
        // cursor, which is what the game itself sends, so the server has nothing to correct.
        this.write('window_click', { windowId: 0, stateId: this.inv.stateId, slot, mouseButton: 1, mode: 4, changedSlots: [{ location: slot, item: undefined }], cursorItem: undefined })
        this.inv.slots[slot] = null
        dropped++
        this.countItems() // the server sends nothing back when it agrees, so the count is ours to lower
      }
      this.later(rand(100, 200), next)
    }
    this.later(rand(150, 300), next)
    return true
  }

  onLogin (p) {
    const c = this.connection
    c.logins++
    const world = p.worldState?.name ?? p.worldName ?? String(p.dimension ?? '')
    const changed = c.logins > 1 // a second login packet on one connection is a proxy moving us to another server
    c.worldName = world
    this.entityId = p.entityId
    this.info.world = world
    this.info.gamemode = p.worldState?.gamemode ?? p.gameMode
    this.markInfo()
    this.ready = true
    this.inputs.shift = false
    if (c.logins === 1) {
      c.since = Date.now()
      this.setState('online', '')
      this.runCommands(this.settings.joinCommands, 'join')
      // Staying up a while clears the reconnect count, so one bad night does not leave long waits forever.
      this.later(90 * 1000, () => { this.reconnectTries = 0; this.failStreak = 0 })
    } else if (changed) {
      this.onWorldChange()
    }
    this.afterSpawn()
    this.scheduleAntiAfk()
  }

  onRespawn (p) {
    const world = p.worldState?.name ?? p.worldName ?? String(p.dimension ?? '')
    const diedRecently = this.diedAt && Date.now() - this.diedAt < 30 * 1000
    const changed = world !== this.connection.worldName
    this.connection.worldName = world
    this.info.world = world
    this.info.gamemode = p.worldState?.gamemode ?? this.info.gamemode
    this.markInfo()
    this.pos = null
    this.jump = null
    this.loadedSent = false
    this.inputs.shift = false
    if (changed || !diedRecently) this.onWorldChange()
    this.diedAt = null
    this.afterSpawn()
  }

  onWorldChange () {
    this.m.chat(this.id, `[moved to ${this.connection.worldName}]`, 'event')
    this.runCommands(this.settings.worldCommands, 'world change')
  }

  afterSpawn () {
    if (this.settings.sneak) this.later(1500, () => this.setInput({ shift: true }))
  }

  onTeleport (p) {
    const f = p.flags ?? {}
    const was = this.pos ?? { x: 0, y: 0, z: 0 }
    const x = f.x ? was.x + p.x : p.x
    const y = f.y ? was.y + p.y : p.y
    const z = f.z ? was.z + p.z : p.z
    this.look.yaw = f.yaw ? this.look.yaw + p.yaw : p.yaw
    this.look.pitch = f.pitch ? this.look.pitch + p.pitch : p.pitch
    this.look.targetYaw = this.look.targetPitch = null
    this.pos = { x, y, z }
    this.jump = null
    this.write('teleport_confirm', { teleportId: p.teleportId })
    // The real game answers a teleport with its new position and rotation, not on the ground yet.
    this.write('position_look', { x, y, z, yaw: this.look.yaw, pitch: this.look.pitch, flags: this.flags(false) })
    this.sincePosition = 0
    this.info.x = Math.round(x * 10) / 10
    this.info.y = Math.round(y * 10) / 10
    this.info.z = Math.round(z * 10) / 10
    this.markInfo()
    if (this.hasPlayerLoaded && !this.loadedSent) {
      this.loadedSent = true
      this.later(400, () => this.write('player_loaded', {}))
    }
  }

  onHealth (p) {
    this.info.health = Math.round(p.health * 10) / 10
    this.info.food = p.food
    this.markInfo()
    if (p.health <= 0 && !this.diedAt) {
      this.diedAt = Date.now()
      this.m.chat(this.id, '[died]', 'event')
      if (this.settings.respawn) {
        this.later(rand(1200, 2500), () => this.write('client_command', { actionId: this.enumVal('client_command', 'actionId', 'perform_respawn', 0) }))
      }
    }
  }

  onResourcePack (p) {
    const accept = this.settings.resourcePack !== 'decline'
    if (!accept) {
      this.write('resource_pack_receive', { uuid: p.uuid, result: PACK.declined })
      return
    }
    // Answer as the game does after it has the pack, without downloading anything.
    this.write('resource_pack_receive', { uuid: p.uuid, result: PACK.accepted })
    this.later(rand(300, 900), () => {
      this.write('resource_pack_receive', { uuid: p.uuid, result: PACK.downloaded })
      this.write('resource_pack_receive', { uuid: p.uuid, result: PACK.loaded })
    })
  }

  onEnded (reason) {
    const wasOnline = this.state === 'online'
    this.ready = false
    this.clearTimers()
    this.client = null
    reason = String(reason ?? 'Connection closed').replace(/\s+/g, ' ').trim()
    if (!this.wanted) return
    if (this.state === 'signin') { this.wanted = false; return }

    if (this.transferTo) {
      this.setState('connecting', reason)
      this.later(500, () => this.connect())
      return
    }

    // Every drop is written down (Chat page and disconnects.log), so the reason is still there after it reconnects.
    const onlineFor = wasOnline && this.connection?.since ? Math.round((Date.now() - this.connection.since) / 1000) : null
    this.m.recordDisconnect(this, reason, onlineFor)

    if (/does the account own minecraft|owns minecraft|Not Found.*profile/i.test(reason)) {
      this.wanted = false
      return this.setState('stopped', 'This Microsoft account does not own Minecraft')
    }
    if (/invalid_grant|AADSTS|refresh token|expired.*token|sign ?in/i.test(reason)) {
      this.wanted = false
      return this.setState('signin', `Sign in again: ${reason}`)
    }

    const final = FINAL_KICKS.find(k => k.test.test(reason))
    const rc = this.settings.reconnect ?? {}
    if (final && (!final.ban || rc.stopOnBan !== false)) {
      this.wanted = false
      return this.setState('stopped', `${final.label}: ${reason}`)
    }
    if (!rc.enabled) {
      this.wanted = false
      return this.setState('stopped', reason)
    }
    if (rc.maxTries > 0 && this.reconnectTries >= rc.maxTries) {
      this.wanted = false
      return this.setState('stopped', `Gave up after ${rc.maxTries} tries: ${reason}`)
    }

    this.reconnectTries++
    const base = Math.max(3, rc.delaySec ?? 15)
    let wait
    if (SLOW_KICKS.test(reason)) {
      // "Logging in too fast" is about spacing, not about this account: no growing wait, and the join queue for this
      // server now keeps at least 5 s between accounts.
      if (this.target) this.m.noteThrottle(this.target.host, this.target.port)
      wait = Math.max(base, 8)
    } else {
      // Dropped while online: come back after the reconnect wait. Failing to get online again and again: wait longer
      // each time (x1.6), but never more than 12 x the reconnect wait or 2 minutes.
      this.failStreak = wasOnline ? 1 : this.failStreak + 1
      wait = Math.min(base * Math.min(Math.pow(1.6, this.failStreak - 1), 12), 120)
    }
    wait *= rand(1, 1.2)
    this.setState('reconnecting', `${reason} · again in {s}s`, Date.now() + wait * 1000)
    this.later(wait * 1000, () => this.connect())
  }

  // ---- every tick (called by the manager, 20 times a second, for all accounts at once) ----------------------------

  tick () {
    if (!this.ready || !this.client || !this.pos) return
    this.ticks++

    // Turning the head eases toward the target over a few ticks rather than snapping.
    const L = this.look
    let turned = false
    if (L.targetYaw != null) {
      const dy = L.targetYaw - L.yaw
      const dp = L.targetPitch - L.pitch
      if (Math.abs(dy) < 0.5 && Math.abs(dp) < 0.5) {
        L.yaw = L.targetYaw; L.pitch = L.targetPitch; L.targetYaw = L.targetPitch = null
      } else {
        L.yaw += dy * 0.35; L.pitch += dp * 0.35
      }
      turned = true
    }

    let moved = false
    if (this.jump) {
      // The game's own jump: 0.42 up, then gravity 0.08 and drag 0.98 each tick, back onto the block it left.
      const j = this.jump
      j.y += j.vy
      j.vy = (j.vy - 0.08) * 0.98
      const landed = j.y <= this.pos.y
      const y = landed ? this.pos.y : j.y
      if (landed) this.jump = null
      if (turned) this.write('position_look', { x: this.pos.x, y, z: this.pos.z, yaw: L.yaw, pitch: L.pitch, flags: this.flags(landed) })
      else this.write('position', { x: this.pos.x, y, z: this.pos.z, flags: this.flags(landed) })
      if (j.release === this.ticks && this.inputs.jump) this.setInput({ jump: false })
      moved = true
    } else if (turned) {
      this.write('look', { yaw: L.yaw, pitch: L.pitch, flags: this.flags(true) })
      moved = true
    }

    // A standing player still reports its position once a second.
    this.sincePosition = moved ? 0 : (this.sincePosition ?? 0) + 1
    if (this.sincePosition >= 20) {
      this.sincePosition = 0
      this.write('position', { x: this.pos.x, y: this.pos.y, z: this.pos.z, flags: this.flags(true) })
    }
    if (this.hasTickEnd && this.settings.tickPackets !== false) this.write('tick_end', {})
  }

  // ---- anti-AFK ----------------------------------------------------------------------------------------------------

  scheduleAntiAfk () {
    if (this.afkTimer) { clearTimeout(this.afkTimer); this.timers.delete(this.afkTimer); this.afkTimer = null }
    const a = this.settings.antiAfk
    if (!a?.enabled) return
    const min = Math.max(2, a.minSec ?? 15)
    const max = Math.max(min, a.maxSec ?? 45)
    this.afkTimer = this.later(rand(min, max) * 1000, () => {
      this.afkTimer = null
      this.antiAfkAction()
      this.scheduleAntiAfk()
    })
  }

  antiAfkAction () {
    if (!this.ready || !this.pos || this.dropping) return
    const a = this.settings.antiAfk
    const actions = []
    if (a.look) actions.push('look')
    if (a.swing) actions.push('swing')
    if (a.jump) actions.push('jump')
    if (a.crouch && !this.settings.sneak) actions.push('crouch')
    if (!actions.length) return
    // A shuffled bag: every enabled action comes up once per round, in a random order, never the same twice running.
    this.bag = (this.bag ?? []).filter(x => actions.includes(x))
    if (!this.bag.length) {
      this.bag = actions.slice().sort(() => Math.random() - 0.5)
      if (this.bag.length > 1 && this.bag[0] === this.lastAction) this.bag.push(this.bag.shift())
    }
    const pick = this.bag.shift()
    this.lastAction = pick
    if (pick === 'look') {
      this.look.targetYaw = this.look.yaw + rand(-70, 70)
      this.look.targetPitch = Math.max(-35, Math.min(35, rand(-25, 25)))
    } else if (pick === 'swing') {
      this.write('arm_animation', { hand: this.enumVal('arm_animation', 'hand', 'main_hand', 0) })
    } else if (pick === 'jump') {
      if (this.jump) return
      this.jump = { y: this.pos.y, vy: 0.42, release: this.ticks + 2 }
      this.setInput({ jump: true })
    } else if (pick === 'crouch') {
      this.setInput({ shift: true })
      this.later(rand(600, 1600), () => { if (!this.settings.sneak) this.setInput({ shift: false }) })
    }
  }

  applyLiveSettings (old) {
    if (!!old.sneak !== !!this.settings.sneak) this.setInput({ shift: !!this.settings.sneak })
    if (JSON.stringify(old.antiAfk) !== JSON.stringify(this.settings.antiAfk)) this.scheduleAntiAfk()
  }

  // ---- helpers -----------------------------------------------------------------------------------------------------

  runCommands (list, what) {
    if (!Array.isArray(list) || !list.length) return
    let at = 0
    const conn = this.connection
    for (const cmd of list) {
      const text = String(cmd?.text ?? '').trim()
      if (!text) continue
      at += Math.max(0, Number(cmd.delaySec ?? 1)) * 1000
      this.later(at, () => {
        if (this.connection !== conn) return
        if (this.say(text)) this.m.chat(this.id, `[${what}] ${text}`, 'sent')
      })
    }
  }

  setInput (change) {
    Object.assign(this.inputs, change)
    if (this.hasPlayerInput) this.write('player_input', { inputs: { _value: 0, ...this.inputs } })
  }

  flags (onGround) {
    return { _value: 0, onGround, hasHorizontalCollision: false }
  }

  enumVal (packet, field, name, num) {
    return fieldIsNamed(this.version, packet, field) ? name : num
  }

  write (name, data) {
    const c = this.client
    if (!c || c.ended) return
    try { c.write(name, data) } catch (e) { this.log(`Could not send ${name}: ${e.message}`) }
  }

  later (ms, fn) {
    const t = setTimeout(() => { this.timers.delete(t); fn() }, ms)
    this.timers.add(t)
    return t
  }

  clearTimers () {
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    this.afkTimer = null
  }

  setState (state, detail, retryAt) {
    this.state = state
    this.detail = detail ?? ''
    this.m.send({ t: 'status', id: this.id, state, label: STATE[state] ?? state, detail: this.detail, retryAt: retryAt ?? null, version: this.version ?? null })
  }

  markInfo () { this.infoDirty = true }

  flushInfo () {
    if (this.invDirty) {
      this.invDirty = false
      this.m.send({ t: 'inventory', id: this.id, slots: this.inventoryList() })
    }
    if (!this.infoDirty) return
    this.infoDirty = false
    this.m.send({ t: 'info', id: this.id, ...this.info })
  }

  log (text) { this.m.send({ t: 'log', id: this.id, text }) }
}

module.exports = { Bot, fitByte, fieldType }
