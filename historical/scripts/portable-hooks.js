#!/usr/bin/env node
'use strict'
/**
 * scripts/portable-hooks.js — normalise les commandes de hooks d'un settings.json
 * installé en commandes PORTABLES (`node "<profil>/hooks/run-hook.js" <hook> <mode>`),
 * sans construction shell POSIX. Partagé par install.sh et install.ps1.
 *
 * Idempotent ; couvre aussi les installations antérieures (anciennes commandes `sh`).
 * Une commande non reconnue est laissée telle quelle et signalée (jamais réécrite à l'aveugle).
 *
 * CLI : node portable-hooks.js <settings.json> <profileDir>
 */
const fs = require('node:fs')

// Ancienne forme (projet puis profil) et forme R-CORE-10 (profil puis projet) du modèle settings.json.
const LEGACY = /^H="\$\{(?:CLAUDE_PROJECT_DIR:-\.\}\/\.claude|CLAUDE_CONFIG_DIR:-\$HOME\/\.claude\})\/hooks\/([a-z0-9-]+)\.js";/

/** Mode déduit de l'ancienne commande sh, ou null si non reconnu. PURE. */
function legacyMode(cmd) {
  if (/fail-closed/.test(cmd)) return 'closed'
  if (/\[ \$c -eq 2 \] && exit 2; exit 0\s*$/.test(cmd)) return 'stop'
  if (/\|\| true\s*$/.test(cmd)) return 'open'
  return null
}

/** Commande portable pour un hook. Chemin en `/` (valide pour node sous cmd, PowerShell et bash). PURE. */
function portableCommand(profileDir, name, mode) {
  const dir = String(profileDir).replace(/\\/g, '/').replace(/\/+$/, '')
  return `node "${dir}/hooks/run-hook.js" ${name} ${mode}`
}

/** Hooks ADA retirés du dépôt : toute entrée qui les référence est périmée. */
const DEPRECATED_HOOKS = ['memory-manager', 'notify', 'skill-cache']

/** Mode par défaut des hooks ADA (forme directe `node <profil>/hooks/<nom>.js` → forme portable). */
const DEFAULT_MODES = {
  'pre-bash': 'closed', 'pre-tool-validator': 'closed', 'post-bash': 'open',
  'ponytail-subagent': 'open', 'stop-hook': 'stop', 'session-end': 'open',
}

const DIRECT = /^node\s+"?([^"\s]+)\/hooks\/([a-z0-9-]+)\.js"?\s*$/
const ANY_HOOK_PATH = /\/hooks\/([a-z0-9-]+)\.js\b/
const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '')

/**
 * Réécrit en place les commandes legacy/directes ADA en forme portable, retire les entrées périmées
 * (hook déprécié ou script direct absent de `<profil>/hooks/`), dédoublonne par (événement, matcher,
 * commande). Hooks tiers préservés. Retourne { rewritten, removed, unknown[] }.
 */
function normalizeSettings(cfg, profileDir) {
  const unknown = []
  let rewritten = 0
  let removed = 0
  const hooksDir = norm(profileDir) + '/hooks'
  for (const event of Object.keys((cfg && cfg.hooks) || {})) {
    if (!Array.isArray(cfg.hooks[event])) continue
    const seen = new Set()
    const entries = []
    for (const entry of cfg.hooks[event]) {
      if (!entry || !Array.isArray(entry.hooks)) { entries.push(entry); continue }
      const kept = []
      for (const h of entry.hooks) {
        if (h && h.type === 'command' && typeof h.command === 'string') {
          const dep = ANY_HOOK_PATH.exec(h.command)
          const direct = DIRECT.exec(h.command)
          const m = LEGACY.exec(h.command)
          if (dep && DEPRECATED_HOOKS.includes(dep[1])) { removed++; continue }
          if (direct && norm(direct[1]) === norm(profileDir) && !fs.existsSync(`${hooksDir}/${direct[2]}.js`)) { removed++; continue }
          if (m) {
            const mode = legacyMode(h.command)
            if (!mode) unknown.push(h.command)
            else { h.command = portableCommand(profileDir, m[1], mode); rewritten++ }
          } else if (direct && DEFAULT_MODES[direct[2]]) {
            h.command = portableCommand(profileDir, direct[2], DEFAULT_MODES[direct[2]]); rewritten++
          } else if (!/^node "[^"]+\/hooks\/run-hook\.js" /.test(h.command)) {
            unknown.push(h.command)
          }
          const k = `${entry.matcher || ''}\0${h.command}`
          if (seen.has(k)) { removed++; continue }
          seen.add(k)
        }
        kept.push(h)
      }
      if (kept.length) entries.push(kept.length === entry.hooks.length ? entry : { ...entry, hooks: kept })
      else removed++
    }
    cfg.hooks[event] = entries
    if (entries.length === 0) delete cfg.hooks[event]
  }
  return { rewritten, removed, unknown }
}

/** Hooks posés par l'installeur ADA lui-même (le hook SEO a sa propre désinstallation : `ada seo uninstall`). */
const ADA_HOOK_NAMES = ['pre-bash', 'pre-tool-validator', 'post-bash', 'ponytail-subagent', 'stop-hook', 'session-end']

/** true si la commande de hook est une commande installée par ADA (forme portable, legacy sh ou chemin direct). PURE. */
function isAdaHookCommand(cmd) {
  if (typeof cmd !== 'string') return false
  const names = ADA_HOOK_NAMES.join('|')
  if (new RegExp(`^node "[^"]+/hooks/run-hook\\.js" (${names}) (closed|open|stop)$`).test(cmd)) return true
  const m = LEGACY.exec(cmd)
  return !!m && ADA_HOOK_NAMES.includes(m[1])
}

/**
 * M8 — retire de `cfg.hooks` UNIQUEMENT les hooks ADA ; préserve les hooks tiers (client, SEO, VS Code…),
 * y compris au sein d'une même entrée (matcher). Supprime les entrées/événements vides. Retourne { removed }.
 */
function stripAdaHooks(cfg) {
  let removed = 0
  if (!cfg || typeof cfg.hooks !== 'object' || cfg.hooks === null) return { removed }
  for (const event of Object.keys(cfg.hooks)) {
    const list = Array.isArray(cfg.hooks[event]) ? cfg.hooks[event] : []
    const kept = []
    for (const entry of list) {
      const hs = Array.isArray(entry && entry.hooks) ? entry.hooks : null
      if (!hs) { kept.push(entry); continue }
      const keep = hs.filter(h => !(h && h.type === 'command' && isAdaHookCommand(h.command)))
      removed += hs.length - keep.length
      if (keep.length) kept.push(keep.length === hs.length ? entry : { ...entry, hooks: keep })
    }
    if (kept.length) cfg.hooks[event] = kept
    else delete cfg.hooks[event]
  }
  if (Object.keys(cfg.hooks).length === 0) delete cfg.hooks
  return { removed }
}

function main(argv) {
  const [file, profileDir] = argv
  if (!file || !profileDir) {
    console.error('usage: portable-hooks.js <settings.json> <profileDir>')
    return 2
  }
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
  const { rewritten, removed, unknown } = normalizeSettings(cfg, profileDir)
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n')
  console.log(`hooks portables : ${rewritten} commande(s) réécrite(s), ${removed} entrée(s) périmée(s)/doublon(s) retirée(s)`)
  for (const u of unknown) console.error(`  ⚠ commande de hook non reconnue (laissée telle quelle) : ${u.slice(0, 120)}`)
  return 0
}

module.exports = { normalizeSettings, portableCommand, legacyMode, isAdaHookCommand, stripAdaHooks, ADA_HOOK_NAMES }

if (require.main === module) process.exit(main(process.argv.slice(2)))
