'use strict'
/**
 * coordinator/lib/profile-dir.js — résolution UNIQUE du dossier de profil ADA (R-CORE-13, revue
 * de robustesse ada-core 2026-10-12). Avant : chaque module se repliait en silence sur
 * `~/.claude` (le dossier de Claude Code lui-même) dès que CLAUDE_CONFIG_DIR manquait (agent qui
 * lance `node coordinator/run.js`, script, cron) : runs et état écrits hors profil.
 *
 * Ordre :
 *   1. CLAUDE_CONFIG_DIR ;
 *   2. ADA_ACTIVE_PROFILE (nom `claude-<x>` ⇒ `~/.claude-<x>`, ou chemin absolu) ;
 *   3. le profil qui CONTIENT le module appelant (`~/.claude*` /coordinator|hooks|bin) — copie
 *      runtime lancée directement ;
 *   4. `~/.ada.json` (ADA_CONFIG_PATH) → activeProfile (lecture tolérante, .bak comprise) ;
 *   5. non résolu : `profileDir()` rend `~/.claude` (compatibilité) avec un AVERTISSEMENT unique sur
 *      stderr — jamais en silence ; `resolveProfileDir()` rend `{dir:null, source:'none'}` pour
 *      les appelants qui doivent refuser (run.js : commandes d'écriture).
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const PROFILE_NAME_RE = /^\.?claude(-[a-z0-9][a-z0-9-]{0,30})?$/

function homeOf(env) { return env.HOME || os.homedir() }

function fromName(name, env) {
  const v = String(name || '').trim()
  if (!v) return null
  if (path.isAbsolute(v)) return v
  return PROFILE_NAME_RE.test(v) ? path.join(homeOf(env), v.startsWith('.') ? v : '.' + v) : null
}

/** @returns {{dir: string|null, source: 'env'|'active-profile'|'location'|'ada-json'|'none'}} */
function resolveProfileDir({ env = process.env, from = null } = {}) {
  if (env.CLAUDE_CONFIG_DIR) return { dir: env.CLAUDE_CONFIG_DIR, source: 'env' }
  const active = fromName(env.ADA_ACTIVE_PROFILE, env)
  if (active) return { dir: active, source: 'active-profile' }
  if (from) {
    const parent = path.dirname(path.resolve(from))
    if (path.dirname(parent) === path.resolve(homeOf(env)) && PROFILE_NAME_RE.test(path.basename(parent))) {
      return { dir: parent, source: 'location' }
    }
  }
  try {
    const cfgPath = env.ADA_CONFIG_PATH || path.join(homeOf(env), '.ada.json')
    if (fs.existsSync(cfgPath)) {
      const r = require('./atomic-json.js').readJsonTolerant(cfgPath)
      const dir = r.data ? fromName(r.data.activeProfile, env) : null
      if (dir) return { dir, source: 'ada-json' }
    }
  } catch { /* config illisible : non résolu */ }
  return { dir: null, source: 'none' }
}

let warned = false
/** Dossier du profil ; repli `~/.claude` signalé (une fois) sur stderr si rien ne le désigne. */
function profileDir(opts = {}) {
  const env = opts.env || process.env
  const r = resolveProfileDir({ ...opts, env })
  if (r.dir) return r.dir
  if (!warned && !opts.quiet) {
    warned = true
    process.stderr.write('[ada] aucun profil ADA désigné (CLAUDE_CONFIG_DIR, ADA_ACTIVE_PROFILE, ~/.ada.json) — repli sur ~/.claude\n')
  }
  return path.join(homeOf(env), '.claude')
}

module.exports = { resolveProfileDir, profileDir, PROFILE_NAME_RE }
