'use strict'
// Microsoft sign-in without token files. The login library normally writes its tokens to JSON files on disk; here every
// token lives in memory, and each change is handed to the window, which keeps them encrypted with Windows' per-user
// protection (DPAPI). The window hands them back when it starts the engine.

const { Authflow, Titles } = require('prismarine-auth')

// Same sign-in the library uses for Java by default: Microsoft's device-code page, no password ever typed here.
const AUTH_OPTIONS = Object.freeze({ flow: 'live', authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo' })

class TokenStore {
  constructor (onChange) {
    this.accounts = new Map() // account id -> { cacheName -> object }
    this.onChange = onChange
    this.pending = new Map()
  }

  load (id, data) {
    this.accounts.set(id, data && typeof data === 'object' ? structuredClone(data) : {})
  }

  forget (id) {
    this.accounts.delete(id)
  }

  data (id) {
    if (!this.accounts.has(id)) this.accounts.set(id, {})
    return this.accounts.get(id)
  }

  changed (id) {
    // Several caches change during one sign-in; send the account's tokens once they settle.
    clearTimeout(this.pending.get(id))
    this.pending.set(id, setTimeout(() => {
      this.pending.delete(id)
      this.onChange(id, this.data(id))
    }, 250))
  }

  // The cache factory the login library calls once per kind of token ('live', 'xbl', 'mca', ...).
  factory () {
    return ({ cacheName, username: id }) => {
      const store = this
      return {
        async getCached () { return store.data(id)[cacheName] ?? {} },
        async setCached (value) { store.data(id)[cacheName] = value; store.changed(id) },
        async setCachedPartial (value) { const d = store.data(id); d[cacheName] = { ...(d[cacheName] ?? {}), ...value }; store.changed(id) },
        async reset () { store.data(id)[cacheName] = {}; store.changed(id); return {} }
      }
    }
  }

  authflow (id, onCode) {
    return new Authflow(id, this.factory(), { ...AUTH_OPTIONS }, onCode)
  }
}

module.exports = { TokenStore, AUTH_OPTIONS }
