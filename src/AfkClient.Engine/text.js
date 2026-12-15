'use strict'
// Turns a Minecraft text component (JSON text, or the NBT form already simplified to JSON) into plain text.
// Translation keys are filled from the game's own English table for the version in use.

const minecraftData = require('minecraft-data')
const nbt = require('prismarine-nbt')

const langCache = new Map()
function langFor (version) {
  if (!version) return null
  if (!langCache.has(version)) {
    let lang = null
    try { lang = minecraftData(version)?.language ?? null } catch { lang = null }
    langCache.set(version, lang)
  }
  return langCache.get(version)
}

function render (comp, lang, depth = 0) {
  if (comp == null || depth > 40) return ''
  if (typeof comp === 'string') {
    const s = comp.trim()
    if (s.startsWith('{') || s.startsWith('[') || s.startsWith('"')) {
      try { return render(JSON.parse(s), lang, depth + 1) } catch { /* plain text that starts with a bracket */ }
    }
    return comp
  }
  if (typeof comp === 'number' || typeof comp === 'boolean' || typeof comp === 'bigint') return String(comp)
  if (Array.isArray(comp)) return comp.map(c => render(c, lang, depth + 1)).join('')
  if (typeof comp !== 'object') return ''
  // Raw NBT as the protocol library reads it ({ type, value }), e.g. kick reasons on 1.20.3+.
  if (typeof comp.type === 'string' && 'value' in comp && Object.keys(comp).length <= 3) {
    try { return render(nbt.simplify(comp), lang, depth + 1) } catch { return '' }
  }

  let out = ''
  if (comp.text != null) out += String(comp.text)
  else if (comp[''] != null) out += render(comp[''], lang, depth + 1) // NBT lists of mixed components
  if (comp.translate) {
    const fmt = (lang && lang[comp.translate]) ?? comp.fallback ?? comp.translate
    const args = (comp.with ?? []).map(a => render(a, lang, depth + 1))
    let next = 0
    out += String(fmt).replace(/%(?:(\d+)\$)?([sd%])/g, (m, pos, ch) => {
      if (ch === '%') return '%'
      return args[pos ? Number(pos) - 1 : next++] ?? ''
    })
  }
  if (comp.score?.value != null) out += comp.score.value
  if (comp.selector) out += comp.selector
  if (comp.keybind) out += comp.keybind
  if (Array.isArray(comp.extra)) out += comp.extra.map(c => render(c, lang, depth + 1)).join('')
  return out
}

// Legacy colour codes (section sign + one character) carry no meaning once the text is plain.
function plain (comp, version) {
  return render(comp, langFor(version)).replace(/§./g, '')
}

module.exports = { plain }
