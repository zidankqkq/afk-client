'use strict'
// The engine: every account runs in this one process. It talks to the window through one JSON object per line,
// commands on standard input and events on standard output. When the window closes standard input, it ends.

const util = require('util')
const readline = require('readline')

// Libraries print to the console; standard output is the line to the window, so their text goes in as log lines.
const send = (msg) => {
  try { process.stdout.write(JSON.stringify(msg, (k, v) => typeof v === 'bigint' ? v.toString() : v) + '\n') } catch { /* window gone */ }
}
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  console[level] = (...a) => send({ t: 'log', id: null, text: util.format(...a) })
}

const mc = require('minecraft-protocol')
const minecraftData = require('minecraft-data')
const { TokenStore } = require('./auth')
const { Bot } = require('./bot')
const { plain } = require('./text')

const fs = require('fs')
const path = require('path')
// The window's data folder (the window passes AFKCLIENT_DATA down when it is set, as in the tests).
const DATA_DIR = process.env.AFKCLIENT_DATA || path.join(process.env.APPDATA || '.', 'AfkClient')
const formatSpan = (s) => s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`

// The versions this client offers. Auto picks one of these from what the server says it runs.
const VERSIONS = ['1.21.8', '1.21.9', '1.21.10', '1.21.11', '26.1']

class Manager {
  constructor () {
    this.bots = new Map()
    this.jobs = new Map()
    this.versionCache = new Map()
    // One join queue per server: every connect (first join and every reconnect) takes the next free slot, so accounts
    // dropped together come back one by one instead of all at once (which servers answer with "logging in too fast").
    this.nextJoin = new Map()
    this.throttledAt = new Map()
    this.joinSpacingMs = 5000
    this.tokens = new TokenStore((id, data) => this.send({ t: 'tokens', id, data }))
    this.send = send
    this.tickTimer = setInterval(() => this.tick(), 50)
    this.infoTimer = setInterval(() => { for (const b of this.bots.values()) b.flushInfo() }, 1000)
    this.lastCpu = process.cpuUsage()
    this.lastCpuAt = Date.now()
    this.usageTimer = setInterval(() => this.usage(), 3000)
  }

  bot (id) {
    if (!this.bots.has(id)) this.bots.set(id, new Bot(this, id))
    return this.bots.get(id)
  }

  tick () {
    for (const b of this.bots.values()) {
      try { b.tick() } catch (e) { b.log(`Tick failed: ${e.message}`) }
    }
  }

  usage () {
    const cpu = process.cpuUsage(this.lastCpu)
    const now = Date.now()
    const pct = ((cpu.user + cpu.system) / 1000) / Math.max(1, now - this.lastCpuAt) * 100
    this.lastCpu = process.cpuUsage()
    this.lastCpuAt = now
    const mem = process.memoryUsage()
    let online = 0
    for (const b of this.bots.values()) if (b.state === 'online') online++
    send({ t: 'usage', ramMb: Math.round(mem.rss / 1048576), cpu: Math.round(pct * 10) / 10, online })
  }

  chat (id, text, kind) {
    send({ t: 'chat', id, text, kind, at: Date.now() })
  }

  recordDisconnect (bot, reason, onlineForSec) {
    const name = bot.info?.name ?? bot.account?.name ?? bot.id
    const server = bot.server ? `${bot.server.host}:${bot.server.port || 25565}` : '?'
    const span = onlineForSec == null ? 'while connecting' : `after ${formatSpan(onlineForSec)} online`
    this.chat(bot.id, `[disconnected ${span}] ${reason}`, 'event')
    const line = `${new Date().toISOString()}\t${name}\t${server}\t${bot.version ?? ''}\t${span}\t${reason}\n`
    fs.mkdir(DATA_DIR, { recursive: true }, () => {
      fs.appendFile(path.join(DATA_DIR, 'disconnects.log'), line, () => { })
    })
  }

  // Milliseconds until this account may start joining host:port, and the slot after it is reserved for the next one.
  joinSlot (host, port) {
    const key = `${String(host).toLowerCase()}:${port || 25565}`
    const now = Date.now()
    // A server that said "too fast" in the last 3 minutes gets at least 5 s between joins.
    const throttled = now - (this.throttledAt.get(key) ?? 0) < 3 * 60 * 1000
    const spacing = Math.max(this.joinSpacingMs, throttled ? 5000 : 0)
    const at = Math.max(now, this.nextJoin.get(key) ?? 0)
    this.nextJoin.set(key, at + spacing + Math.random() * Math.min(1500, spacing / 3))
    return at - now
  }

  noteThrottle (host, port) {
    this.throttledAt.set(`${String(host).toLowerCase()}:${port || 25565}`, Date.now())
  }

  // Which of the offered versions to speak to a server: the one it names, else the newest.
  async resolveVersion (host, port, wanted) {
    if (wanted && wanted !== 'auto') return wanted
    const key = `${host}:${port}`
    const hit = this.versionCache.get(key)
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.version
    const info = await this.ping(host, port)
    const version = pickVersion(info?.version?.protocol, info?.version?.name)
    this.versionCache.set(key, { version, at: Date.now() })
    return version
  }

  ping (host, port) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no answer within 10s')), 10000)
      mc.ping({ host, port: port || 25565, closeTimeout: 10000 }, (err, res) => {
        clearTimeout(t)
        if (err) reject(err); else resolve(res)
      })
    })
  }

  // ---- commands from the window -------------------------------------------------------------------------------------

  async handle (m) {
    switch (m.t) {
      case 'tokens': // the window hands back an account's saved sign-in
        this.tokens.load(m.id, m.data)
        break

      case 'signin': return this.signIn(m.id)

      case 'forget':
        this.bots.get(m.id)?.stop('Account removed')
        this.bots.delete(m.id)
        this.tokens.forget(m.id)
        break

      case 'connect': {
        // { accounts: [{id, type, name}], server: {host, port, version, fakeHost}, settings, staggerSec }
        // The accounts take join slots in order, the login delay apart (see joinSlot).
        this.joinSpacingMs = Math.max(0, Number(m.staggerSec ?? 5)) * 1000
        for (const a of m.accounts ?? []) {
          const b = this.bot(a.id)
          b.configure({ account: a, server: m.server, settings: m.settings })
          b.start()
        }
        break
      }

      case 'disconnect':
        for (const id of m.ids ?? []) this.bots.get(id)?.stop('Disconnected')
        break

      case 'settings':
        for (const id of m.ids ?? []) this.bots.get(id)?.configure({ settings: m.settings })
        break

      case 'say': {
        let sent = 0
        for (const id of m.ids ?? []) {
          const b = this.bots.get(id)
          if (b?.say(m.text)) { sent++; this.chat(id, m.text, 'sent') }
        }
        if (!sent) send({ t: 'notice', text: 'None of those accounts is online, so nothing was sent.' })
        break
      }

      case 'dropAll': {
        let started = 0
        for (const id of m.ids ?? []) if (this.bots.get(id)?.dropAll()) started++
        if (!started) send({ t: 'notice', text: 'None of those accounts is online, so nothing was dropped.' })
        break
      }

      case 'repeat': return this.startRepeat(m)
      case 'repeatStop': return this.stopRepeat(m.job)

      case 'ping': {
        try {
          const started = Date.now()
          const res = await this.ping(m.host, m.port)
          send({
            t: 'pingResult',
            req: m.req,
            ok: true,
            name: res.version?.name,
            protocol: res.version?.protocol,
            pick: pickVersion(res.version?.protocol, res.version?.name),
            online: res.players?.online,
            max: res.players?.max,
            motd: plain(res.description, null),
            ms: res.latency ?? (Date.now() - started)
          })
        } catch (e) {
          send({ t: 'pingResult', req: m.req, ok: false, error: e.message })
        }
        break
      }

      case 'quit': return this.quit()
      default:
        send({ t: 'log', id: null, text: `Unknown command ${m.t}` })
    }
  }

  async signIn (id) {
    const flow = this.tokens.authflow(id, (data) => {
      send({ t: 'code', id, userCode: data.user_code, url: data.verification_uri, expiresIn: data.expires_in, during: 'signin' })
    })
    try {
      const res = await flow.getMinecraftJavaToken({ fetchProfile: true })
      if (!res?.profile || res.profile.error) throw new Error('This Microsoft account does not own Minecraft: Java Edition')
      send({ t: 'signedIn', id, name: res.profile.name, uuid: res.profile.id })
    } catch (e) {
      let text = e?.message ?? String(e)
      if (/Not Found|404/.test(text)) text = 'This Microsoft account does not own Minecraft: Java Edition'
      send({ t: 'signInFailed', id, error: text })
    }
  }

  startRepeat (m) {
    // { job, ids, messages: [...], intervalSec, order: 'cycle'|'random' }
    this.stopRepeat(m.job)
    const messages = (m.messages ?? []).map(s => String(s).trim()).filter(Boolean)
    if (!messages.length) return
    const interval = Math.max(1, Number(m.intervalSec ?? 60)) * 1000
    const next = new Map()
    const run = () => {
      for (const id of m.ids ?? []) {
        const b = this.bots.get(id)
        if (!b || b.state !== 'online') continue
        let text
        if (m.order === 'random') text = messages[Math.floor(Math.random() * messages.length)]
        else { const i = next.get(id) ?? 0; text = messages[i % messages.length]; next.set(id, i + 1) }
        if (b.say(text)) this.chat(id, `[repeat] ${text}`, 'sent')
      }
    }
    const timer = setInterval(run, interval)
    this.jobs.set(m.job, timer)
    run()
  }

  stopRepeat (job) {
    const t = this.jobs.get(job)
    if (t) { clearInterval(t); this.jobs.delete(job) }
  }

  quit () {
    for (const b of this.bots.values()) b.stop('Closing')
    // Give the sockets a moment to say goodbye.
    setTimeout(() => process.exit(0), 400)
  }
}

// The protocol number of each offered version, read from the small version table (not each version's full data).
const protocolOf = (v) => minecraftData.versionsByMinecraftVersion.pc[v]?.version

function pickVersion (protocol, name) {
  const byProto = VERSIONS.filter(v => protocolOf(v) === protocol)
  if (byProto.length) {
    // 1.21.9 and 1.21.10 share a protocol; prefer the one the server names.
    return byProto.find(v => String(name ?? '').includes(v)) ?? byProto[byProto.length - 1]
  }
  // Older or newer than what is offered (a proxy with ViaVersion usually names its oldest): speak the newest.
  return VERSIONS[VERSIONS.length - 1]
}

const manager = new Manager()

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  line = line.trim()
  if (!line) return
  let msg
  try { msg = JSON.parse(line) } catch { return send({ t: 'log', id: null, text: 'Bad command line from the window' }) }
  Promise.resolve(manager.handle(msg)).catch(e => send({ t: 'log', id: msg.id ?? null, text: `${msg.t} failed: ${e.stack ?? e}` }))
})
rl.on('close', () => manager.quit())

process.on('uncaughtException', (e) => send({ t: 'log', id: null, text: `Engine error: ${e.stack ?? e}` }))
process.on('unhandledRejection', (e) => send({ t: 'log', id: null, text: `Engine error: ${e?.stack ?? e}` }))

send({ t: 'ready', versions: VERSIONS, node: process.version })
