#!/usr/bin/env node
/**
 * workers/extract-conventions.js — A1-auto : capture automatique de candidats de convention.
 *
 * Déclenché par : daemon.js (DEFAULT_SCHEDULE, toutes les 12h).
 *
 * Rôle :
 *  - Invoque `bank.js conventions extract --since "12 hours ago"` (heuristique déterministe,
 *    pas de LLM) qui scanne les commits git récents + lignes ajoutées aux *.md.
 *  - Les candidats atterrissent dans une FILE SÉPARÉE (phase 'convention-candidate'),
 *    INVISIBLE à l'injection (recall/boost) jusqu'à promotion humaine
 *    (`bank.js conventions promote <id>`).
 *  - Idempotent (storeCandidate déduplique vs candidats existants ET conventions promues).
 *  - Rapide (process git court) ; log dans logs/workers.log.
 */

const { existsSync, appendFileSync, mkdirSync } = require('fs')
const { join } = require('path')
const { execFileSync } = require('child_process')

const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude')
const LOGS_DIR   = join(CONFIG_DIR, 'logs')
const LOG_FILE   = join(LOGS_DIR, 'workers.log')
const BANK_JS    = join(CONFIG_DIR, 'coordinator', 'bank.js')
const SINCE      = process.env.EXTRACT_SINCE || '12 hours ago'

function ts() { return new Date().toISOString() }
function ensureDir(p) { if (!existsSync(p)) mkdirSync(p, { recursive: true }) }
function log(msg) {
  try { ensureDir(LOGS_DIR); appendFileSync(LOG_FILE, `${ts()} [extract-conventions] ${msg}\n`) } catch {}
}

function run() {
  if (!existsSync(BANK_JS)) {
    log(`SKIP — bank.js introuvable (${BANK_JS})`)
    return
  }
  try {
    const out = execFileSync('node', [BANK_JS, 'conventions', 'extract', '--since', SINCE], {
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR },
    })
    const summary = (out || '').replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(l => l.trim()).filter(Boolean).join(' | ')
    log(`OK — ${summary || 'rien à extraire'}`)
  } catch (e) {
    const detail = (e && (e.stderr?.toString() || e.message) || 'unknown').slice(0, 300).replace(/\n/g, ' ')
    log(`ÉCHEC — ${detail}`)
  }
}

try { run() } catch (e) {
  log(`CRASH — ${(e?.message || e).toString().slice(0, 200)}`)
}
