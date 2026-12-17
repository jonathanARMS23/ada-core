#!/usr/bin/env node
'use strict'
/**
 * workers/cost-report.js — Rapport de coût réel depuis les JSONL Claude Code
 *
 * Usage:
 *   node cost-report.js              # rapport CLI coloré
 *   node cost-report.js --json       # JSON machine-readable
 *   node cost-report.js --sessions N # N dernières sessions (défaut: 10)
 */

const { existsSync, readdirSync, readFileSync, statSync } = require('node:fs')
const { join } = require('node:path')
const { homedir } = require('node:os')

const HOME       = homedir()
const CONFIG_DIR = require('./profile-dir.js').resolveConfigDir()
const PROJECTS_DIR = join(CONFIG_DIR, 'projects')

// Source unique de vérité pour IDs modèles + pricing (évite la dérive multi-fichiers).
const { TIER_MODELS, PRICING, resolveModel } = require('../coordinator/models.js')

/**
 * Calcule le coût USD d'un objet usage.
 * @param {{ input_tokens?: number, output_tokens?: number, cache_creation_input_tokens?: number, cache_read_input_tokens?: number }} usage
 * @param {string} model  Clé normalisée dans PRICING
 * @returns {number}
 */
function computeCost(usage, model) {
  const p = PRICING[model]
  if (!p) return 0
  return (
    (usage.input_tokens || 0)                    * p.input      / 1e6 +
    (usage.output_tokens || 0)                   * p.output     / 1e6 +
    (usage.cache_creation_input_tokens || 0)     * p.cacheWrite / 1e6 +
    (usage.cache_read_input_tokens || 0)         * p.cacheRead  / 1e6
  )
}

/**
 * Lit un fichier JSONL de session Claude Code.
 * Retourne uniquement les lignes { type: 'assistant', message.usage }
 * Déduplique par message.id en gardant le max output_tokens (streaming partiel).
 * @param {string} filePath
 * @returns {{ model: string, usage: object }[]}
 */
function readSessionJsonl(filePath) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch {
    return []
  }

  // Déduplique par message.id : garde la ligne avec le plus grand output_tokens
  /** @type {Map<string, { model: string, usage: object }>} */
  const byId = new Map()

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue

    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      continue
    }

    if (obj.type !== 'assistant') continue
    const msg = obj.message
    if (!msg || !msg.usage) continue

    const usage = msg.usage
    if (typeof usage.input_tokens === 'undefined' &&
        typeof usage.output_tokens === 'undefined') continue

    const msgId = msg.id || `_no_id_${Math.random()}`
    const model = resolveModel(msg.model)

    const existing = byId.get(msgId)
    const outTokens = usage.output_tokens || 0
    if (!existing || outTokens > (existing.usage.output_tokens || 0)) {
      byId.set(msgId, { model, usage })
    }
  }

  return Array.from(byId.values())
}

/**
 * Agrège les sessions d'un répertoire projet.
 * @param {string} projectDir
 * @param {number} maxSessions
 * @returns {{ file: string, date: Date, model: string, cost: number, inputTokens: number, outputTokens: number, cacheCreationTokens: number, cacheReadTokens: number }[]}
 */
function aggregateSessions(projectDir, maxSessions = 10) {
  if (!existsSync(projectDir)) return []

  const files = readdirSync(projectDir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => {
      const fp = join(projectDir, f)
      const mtime = (() => { try { return statSync(fp).mtime } catch { return new Date(0) } })()
      return { file: f, filePath: fp, mtime }
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxSessions)

  return files.map(({ file, filePath, mtime }) => {
    const entries = readSessionJsonl(filePath)

    // Agréger par modèle dominant (le plus représenté)
    const modelCount = {}
    let inputTokens = 0, outputTokens = 0, cacheCreationTokens = 0, cacheReadTokens = 0

    for (const { model, usage } of entries) {
      modelCount[model] = (modelCount[model] || 0) + 1
      inputTokens          += usage.input_tokens || 0
      outputTokens         += usage.output_tokens || 0
      cacheCreationTokens  += usage.cache_creation_input_tokens || 0
      cacheReadTokens      += usage.cache_read_input_tokens || 0
    }

    const dominantModel = Object.entries(modelCount).sort((a, b) => b[1] - a[1])[0]?.[0] || TIER_MODELS[2]
    const cost = computeCost({ inputTokens, outputTokens, cache_creation_input_tokens: cacheCreationTokens, cache_read_input_tokens: cacheReadTokens }, dominantModel)

    // Recalcul correct avec les vrais noms de champs
    const costCorrect = entries.reduce((sum, { model, usage }) => sum + computeCost(usage, model), 0)

    return {
      file,
      date: mtime,
      model: dominantModel,
      cost: costCorrect,
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      messageCount: entries.length,
    }
  })
}

/**
 * Construit le rapport agrégé.
 * @param {{ file: string, date: Date, model: string, cost: number, inputTokens: number, outputTokens: number, cacheCreationTokens: number, cacheReadTokens: number, messageCount: number }[]} sessions
 * @returns {object}
 */
function buildReport(sessions) {
  let totalCostUSD = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let cacheCreationTokens = 0
  let cacheReadTokens = 0
  const byModel = {}

  for (const s of sessions) {
    totalCostUSD        += s.cost
    totalInputTokens    += s.inputTokens
    totalOutputTokens   += s.outputTokens
    cacheCreationTokens += s.cacheCreationTokens
    cacheReadTokens     += s.cacheReadTokens

    if (!byModel[s.model]) byModel[s.model] = { tokens: 0, cost: 0, sessions: 0 }
    byModel[s.model].tokens   += s.inputTokens + s.outputTokens
    byModel[s.model].cost     += s.cost
    byModel[s.model].sessions += 1
  }

  const cacheableBillableInput = totalInputTokens + cacheReadTokens
  const cacheEfficiency = cacheableBillableInput > 0
    ? cacheReadTokens / cacheableBillableInput
    : 0

  return {
    totalCostUSD,
    totalInputTokens,
    totalOutputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    cacheEfficiency,
    byModel,
    sessions: sessions.map(s => ({
      file:        s.file,
      date:        s.date.toISOString().slice(0, 16).replace('T', ' '),
      model:       s.model,
      cost:        s.cost,
      inputTokens: s.inputTokens,
      outputTokens:s.outputTokens,
    })),
  }
}

// ── Helpers affichage ────────────────────────────────────────────────────────

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m',
  cyan: '\x1b[36m', gray: '\x1b[90m', blue: '\x1b[34m', magenta: '\x1b[35m',
}

function fmt(n) {
  return n.toLocaleString('fr-FR')
}
function fmtUSD(n) {
  return `$${n.toFixed(4)}`
}
function kfmt(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000)     return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function printReport(report, sessionCount) {
  console.log(`\n${C.bold}▶ Coût réel — ${sessionCount} dernières sessions${C.reset}`)
  console.log('─'.repeat(50))

  console.log(`\nTokens input        : ${C.cyan}${fmt(report.totalInputTokens)}${C.reset}`)
  console.log(`Tokens output       : ${C.cyan}${fmt(report.totalOutputTokens)}${C.reset}`)

  const cacheWriteSavings = report.cacheCreationTokens * PRICING[TIER_MODELS[2]].cacheWrite / 1e6
  const cacheReadSavings  = report.cacheReadTokens     * (PRICING[TIER_MODELS[2]].input - PRICING[TIER_MODELS[2]].cacheRead) / 1e6
  console.log(`Cache writes        : ${C.yellow}${fmt(report.cacheCreationTokens)}${C.reset}`)
  console.log(`Cache reads         : ${C.green}${fmt(report.cacheReadTokens)}${C.reset}  (≈-${fmtUSD(cacheReadSavings)} économisé)`)
  console.log(`Cache efficiency    : ${C.bold}${(report.cacheEfficiency * 100).toFixed(1)}%${C.reset}`)

  console.log(`\n${C.bold}Coût total          : ${C.magenta}${fmtUSD(report.totalCostUSD)}${C.reset}${C.bold} USD${C.reset}`)
  for (const [model, info] of Object.entries(report.byModel).sort((a, b) => b[1].cost - a[1].cost)) {
    console.log(`  ${C.gray}${model.padEnd(24)}${C.reset} ${fmtUSD(info.cost)} (${info.sessions} sessions)`)
  }

  if (report.sessions.length > 0) {
    console.log(`\n${C.bold}Sessions récentes :${C.reset}`)
    for (const s of report.sessions) {
      const tokens = `(${kfmt(s.inputTokens)}/${kfmt(s.outputTokens)} tokens)`
      console.log(`  ${C.gray}${s.date}${C.reset}  ${s.model.padEnd(24)} ${C.magenta}${fmtUSD(s.cost)}${C.reset}  ${C.gray}${tokens}${C.reset}`)
    }
  }

  console.log('')
}

// ── Main ─────────────────────────────────────────────────────────────────────

function findProjectDir() {
  // Cherche le dossier correspondant au CWD courant dans ~/.claude/projects/
  // L'encodage Claude : remplace '/' par '-'
  const cwd = process.cwd()
  const encoded = cwd.replace(/\//g, '-')
  const candidate = join(PROJECTS_DIR, encoded)
  if (existsSync(candidate)) return candidate

  // Fallback : essayer le CONFIG_DIR lui-même s'il correspond
  const configEncoded = CONFIG_DIR.replace(/\//g, '-')
  const configCandidate = join(PROJECTS_DIR, configEncoded)
  if (existsSync(configCandidate)) return configCandidate

  // Dernier recours : prendre le projet le plus récent
  if (!existsSync(PROJECTS_DIR)) return null
  const dirs = readdirSync(PROJECTS_DIR)
    .map(d => ({ d, fp: join(PROJECTS_DIR, d) }))
    .filter(({ fp }) => {
      try { return statSync(fp).isDirectory() } catch { return false }
    })
    .sort((a, b) => {
      try { return statSync(b.fp).mtime - statSync(a.fp).mtime } catch { return 0 }
    })
  return dirs[0]?.fp || null
}

function main() {
  const JSON_MODE = process.argv.includes('--json')
  const sessIdx   = process.argv.indexOf('--sessions')
  const maxSessions = sessIdx !== -1 ? (parseInt(process.argv[sessIdx + 1], 10) || 10) : 10

  if (!existsSync(PROJECTS_DIR)) {
    if (JSON_MODE) {
      console.log(JSON.stringify({ error: 'PROJECTS_DIR absent', path: PROJECTS_DIR }))
    } else {
      console.error(`\x1b[31mErreur : ${PROJECTS_DIR} n'existe pas\x1b[0m`)
    }
    process.exit(1)
  }

  const projectDir = findProjectDir()
  if (!projectDir) {
    if (JSON_MODE) {
      console.log(JSON.stringify({ error: 'Aucun projet trouvé', projectsDir: PROJECTS_DIR }))
    } else {
      console.error(`\x1b[31mErreur : aucun projet trouvé dans ${PROJECTS_DIR}\x1b[0m`)
    }
    process.exit(1)
  }

  const sessions = aggregateSessions(projectDir, maxSessions)
  const report   = buildReport(sessions)

  if (JSON_MODE) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  printReport(report, maxSessions)
}

if (require.main === module) {
  try { main() } catch (err) { console.error(err.message); process.exit(1) }
} else {
  module.exports = {
    resolveModel,
    computeCost,
    readSessionJsonl,
    aggregateSessions,
    buildReport,
    PRICING,
  }
}
