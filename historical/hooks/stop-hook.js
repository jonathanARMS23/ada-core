#!/usr/bin/env node
'use strict'
// stop-hook.js — Stop hook Claude Code
// Déclenché quand Claude Code s'apprête à terminer sa réponse.
// exit 0 par défaut ; exit 2 (message sur stderr) une fois à l'échange 6 (avertissement)
// et une fois à l'échange 7 (/compact). Respecte stop_hook_active.

const { readFileSync, writeFileSync, existsSync, mkdirSync } = require('fs')
const { join } = require('path')

const CONFIG_DIR   = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || require('os').homedir(), '.claude')
const PROJECT_ID   = process.env.AI_DEV_PROJECT    || detectProjectFromCwd()
const SESSION_FILE = join(CONFIG_DIR, 'session-state.json')
const WARN_THRESHOLD    = 6   // échange 6 → avertissement (une fois)
const COMPACT_THRESHOLD = 7   // échange 7 → demande de /compact (une fois)

// Lire le payload JSON depuis stdin (event-based, compatible CJS)
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { raw += chunk })
process.stdin.on('end', async () => {
  clearTimeout(inputTimeout)
  let payload = {}
  try { payload = JSON.parse(raw) } catch { process.exit(0) }

  // Éviter les boucles infinies — si Claude Code a déjà relancé le stop hook
  if (payload.stop_hook_active) process.exit(0)

  const lock = require('../coordinator/lib/atomic-json.js').lockSync(SESSION_FILE, { waitMs: 10000 })
  let code
  try {
    code = await handleStop(payload)
  } finally {
    lock.release()
  }
  process.exit(code)
})

async function handleStop(payload) {
  // Télémétrie tokens RÉELLE — parse le transcript (usage par tour) et persiste.
  // Best-effort, jamais bloquant.
  if (payload.transcript_path) {
    try {
      require('../coordinator/token-telemetry.js').record(payload.transcript_path, payload.session_id)
    } catch { /* token-telemetry absent ou erreur — no-op */ }
  }

  // Fusion hooks : exécuter la logique session-end DANS ce process (un seul process Stop
  // au lieu de deux → -1 cold-start node/réponse). session-end n'auto-exécute pas quand
  // requis (guard require.main). Best-effort, ne bloque jamais le stop-hook.
  try { await require('./session-end.js').run({ sessionId: payload.session_id, cwd: payload.cwd }) } catch { /* session-end absent/erreur — no-op */ }

  // Lire ou initialiser l'état de session (remis à zéro si la session change)
  const state = readSessionState(payload.session_id)

  // Incrémenter le compteur d'échanges
  state.exchanges = (state.exchanges || 0) + 1
  state.project   = PROJECT_ID
  state.lastActive = new Date().toISOString()
  if (payload.session_id) state.sessionId = payload.session_id

  // Sémantique : exit 0 par défaut. Avertissement UNE fois à l'échange 6,
  // demande de /compact UNE fois à l'échange 7. Message sur STDERR (seul canal
  // renvoyé à Claude sur exit 2). Jamais de re-blocage si stop_hook_active.
  let message = null
  if (!state.summarized) {
    if (state.exchanges >= COMPACT_THRESHOLD && !state.compactAsked) {
      state.compactAsked = true
      state.warned = true
      message = buildReminderMessage(state, 'compact')
    } else if (state.exchanges >= WARN_THRESHOLD && !state.warned) {
      state.warned = true
      message = buildReminderMessage(state, 'warn')
    }
  }

  writeSessionState(state)

  if (message) {
    process.stderr.write(message)
    return 2
  }
  return 0
}

process.stdin.on('error', () => process.exit(0))

// Timeout de sécurité
const inputTimeout = setTimeout(() => process.exit(0), 3000)

// ─── Fonctions ────────────────────────────────────────────────────────────────

function buildReminderMessage(state, kind) {
  const head = `[stop-hook] Echanges : ${state.exchanges} | Projet : ${state.project}`
  if (kind === 'compact') {
    return [head, `Session longue (echange ${state.exchanges}) : lance /compact maintenant pour liberer le contexte (puis /summarize si besoin).`, ''].join('\n')
  }
  return [head, `Avertissement : proche du seuil de compaction (echange ${state.exchanges}/${COMPACT_THRESHOLD}). Pense a /summarize pour sauvegarder le contexte.`, ''].join('\n')
}

function readSessionState(sessionId) {
  const fresh = { exchanges: 0, summarized: false, warned: false, compactAsked: false }
  try {
    if (existsSync(SESSION_FILE)) {
      const data = JSON.parse(readFileSync(SESSION_FILE, 'utf8'))
      const last = new Date(data.lastActive || 0)
      const diffH = (new Date() - last) / 1000 / 3600
      if (diffH > 2) return fresh
      // Nouvelle session (ou session reprise avec un nouvel id) → reset
      if (sessionId && data.sessionId && data.sessionId !== sessionId) return fresh
      return data
    }
  } catch {}
  return fresh
}

function writeSessionState(state) {
  try {
    if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
    writeFileSync(SESSION_FILE, JSON.stringify(state, null, 2), 'utf8')
  } catch {}
}

function detectProjectFromCwd() {
  try {
    const path = require('path')
    const cwd    = process.cwd()
    const pkg    = path.join(cwd, 'package.json')
    const pyproj = path.join(cwd, 'pyproject.toml')
    if (existsSync(pkg)) {
      const { name } = JSON.parse(readFileSync(pkg, 'utf8'))
      if (name) return name.replace(/[^a-z0-9-]/gi, '-').toLowerCase()
    }
    if (existsSync(pyproj)) {
      const match = readFileSync(pyproj, 'utf8').match(/^name\s*=\s*"([^"]+)"/m)
      if (match) return match[1].replace(/[^a-z0-9-]/gi, '-').toLowerCase()
    }
    return path.basename(cwd).replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'workspace'
  } catch {
    return 'workspace'
  }
}
