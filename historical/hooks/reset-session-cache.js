#!/usr/bin/env node
// reset-session-cache.js
// Appelé par /compact pour réinitialiser l'état de session.
// Remet le compteur d'échanges du stop-hook à 0 (session-state.json).

const { existsSync, unlinkSync } = require('fs')
const { join } = require('path')

const CONFIG_DIR    = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude')
const SESSION_FILE  = join(CONFIG_DIR, 'session-state.json')

let cleaned = []

try {
  if (existsSync(SESSION_FILE)) { unlinkSync(SESSION_FILE); cleaned.push('session-state') }
  if (cleaned.length) {
    console.log(`[reset-session-cache] Nettoyé : ${cleaned.join(', ')}`)
  } else {
    console.log('[reset-session-cache] Rien à nettoyer.')
  }
  process.exit(0)
} catch (e) {
  console.error('[reset-session-cache] Erreur :', e.message)
  process.exit(0)
}
