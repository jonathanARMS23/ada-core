'use strict'
/**
 * workers/profile-dir.js — E04 : résolution du répertoire de profil, jamais codée en dur.
 * Ordre : CLAUDE_CONFIG_DIR → ADA_ACTIVE_PROFILE → `activeProfile` de ~/.ada.json → ~/.claude
 * (dernier recours historique quand aucun profil n'est déclaré).
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SAFE_PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/i

function resolveConfigDir(env = process.env, home = env.HOME || os.homedir()) {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR
  let name = env.ADA_ACTIVE_PROFILE
  if (!name) {
    try { name = JSON.parse(fs.readFileSync(path.join(home, '.ada.json'), 'utf8')).activeProfile } catch { /* pas de config */ }
  }
  if (typeof name === 'string' && SAFE_PROFILE_RE.test(name)) return path.join(home, '.' + name)
  return path.join(home, '.claude')
}

module.exports = { resolveConfigDir }
