#!/usr/bin/env node
/**
 * workers/metrics.js — Dashboard runtime de l'assistant
 *
 * Usage :
 *   node metrics.js              # dashboard complet
 *   node metrics.js --json       # sortie JSON machine-readable
 *
 * Rôle :
 *  - Agréger les stats du coordinator (runs, bank, router)
 *  - Calculer les taux de succès, durées moyennes, agents les plus utilisés
 *  - Écrire un dashboard dans memory/global/metrics.md
 *  - Afficher un résumé lisible en CLI
 */

/**
 * @typedef {{ id: string, pipeline: string, status: string, startedAt?: string, completedAt?: string, phases: Record<string, { agent?: string, status: string }> }} Run
 * @typedef {{ total: number, completed: number, failed: number, errors: number, running: number, avgDurationMin: number, byPipeline: Record<string, {total:number,completed:number,failed:number}>, topAgents: [string,number][], topFailingPhases: [string,number][] }} RunMetrics
 * @typedef {{ totalUpdates: number, rows: { phase:string, agent:string, n:number, winRate:number, alpha:string, beta:string }[] }} RouterMetrics
 * @typedef {{ total:number, success:number, failure:number, successRate:number, byPhase:Record<string,{total:number,success:number}> }} BankMetrics
 */

'use strict'
const { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } = require('fs')
const { join } = require('path')
const { homedir } = require('os')

const HOME        = homedir()
const { resolveConfigDir } = require('./profile-dir.js')
const CONFIG_DIR  = resolveConfigDir()
const COORD_DIR   = join(CONFIG_DIR, 'coordinator')
const RUNS_DIR    = join(CONFIG_DIR, 'runs')
const MEMORY_DIR  = join(CONFIG_DIR, 'memory', 'global')
const OUTPUT_FILE = join(MEMORY_DIR, 'metrics.md')
const PROJECTS_DIR = join(CONFIG_DIR, 'projects')
const JSON_MODE   = process.argv.includes('--json')

function ensureDir(p) { if (!existsSync(p)) mkdirSync(p, { recursive: true }) }
function now()  { return new Date().toISOString().slice(0, 16).replace('T', ' ') }
function readJson(p, fallback) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return fallback }
}

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m',
  cyan: '\x1b[36m', gray: '\x1b[90m', blue: '\x1b[34m'
}

// ── Token metrics depuis les JSONL Claude Code ────────────────────────────────

// Source unique de vérité pour IDs modèles + pricing (évite la dérive multi-fichiers).
const { TIER_MODELS: _TIER_MODELS, PRICING: _PRICING, resolveModel: _resolveModelFromModels } = require('../coordinator/models.js')

// models.js garde un alias daté distinct pour tier 1 (même tarif) — le
// normaliser vers la forme courte pour un regroupement byModel stable.
const _CANONICAL_ALIAS = { 'claude-haiku-4-5-20251001': 'claude-haiku-4-5' }

/**
 * Résout un modelId vers une clé de pricing. Délègue à models.js et log les
 * modèles inconnus (comportement conservé de l'implémentation historique).
 * @param {string} modelId
 * @returns {string}
 */
function _resolveModelId(modelId) {
  const rawResolved = _resolveModelFromModels(modelId)
  const resolved = _CANONICAL_ALIAS[rawResolved] || rawResolved
  const isKnownPrefix = !!modelId && Object.keys(_PRICING).some(key => modelId.startsWith(key))
  if (!isKnownPrefix) {
    try {
      const { appendFileSync } = require('fs')
      const { join } = require('path')
      const logsDir = join(resolveConfigDir(), 'logs')
      appendFileSync(join(logsDir, 'metrics.log'), `[metrics] modèle inconnu "${modelId}" — tarif sonnet appliqué\n`)
    } catch {}
  }
  return resolved
}

/**
 * Lit un JSONL de session et retourne les entrées usage dédupliquées.
 * @param {string} filePath
 * @returns {{ model: string, usage: object }[]}
 */
function _readSessionEntries(filePath) {
  let raw
  try { raw = readFileSync(filePath, 'utf8') } catch { return [] }

  const byId = new Map()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj
    try { obj = JSON.parse(trimmed) } catch { continue }
    if (obj.type !== 'assistant') continue
    const msg = obj.message
    if (!msg || !msg.usage) continue
    const usage = msg.usage
    if (typeof usage.input_tokens === 'undefined' && typeof usage.output_tokens === 'undefined') continue
    const msgId = msg.id || `_${Math.random()}`
    const model = _resolveModelId(msg.model)
    const existing = byId.get(msgId)
    if (!existing || (usage.output_tokens || 0) > (existing.usage.output_tokens || 0)) {
      byId.set(msgId, { model, usage })
    }
  }
  return Array.from(byId.values())
}

/**
 * Charge les métriques de tokens réels depuis les JSONL Claude Code.
 * Cherche le répertoire projet correspondant au RUNS_DIR courant.
 * @param {number} [maxSessions=5]
 * @returns {{ totalCost: number, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheCreationTokens: number, cacheEfficiency: number } | null}
 */
function loadTokenMetrics(maxSessions = 5) {
  if (!existsSync(PROJECTS_DIR)) return null

  // Cherche le dossier projet correspondant au CWD ou CONFIG_DIR
  function findDir(basePath) {
    const encoded = basePath.replace(/\//g, '-')
    const candidate = join(PROJECTS_DIR, encoded)
    return existsSync(candidate) ? candidate : null
  }

  const projectDir =
    (process.env.AI_DEV_PROJECT ? findDir(process.env.AI_DEV_PROJECT) : null) ||
    findDir(process.cwd()) ||
    findDir(CONFIG_DIR)

  if (!projectDir) return null

  let files
  try {
    files = readdirSync(projectDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => {
        const fp = join(projectDir, f)
        const mtime = (() => { try { return statSync(fp).mtime } catch { return new Date(0) } })()
        return { fp, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, maxSessions)
  } catch { return null }

  if (!files.length) return null

  let totalCost = 0, inputTokens = 0, outputTokens = 0
  let cacheReadTokens = 0, cacheCreationTokens = 0
  /** @type {Record<string, { inputTokens: number, outputTokens: number, cost: number }>} */
  const byModel = {}

  for (const { fp } of files) {
    const entries = _readSessionEntries(fp)
    for (const { model, usage } of entries) {
      const p = _PRICING[model] || _PRICING[_TIER_MODELS[2]]
      const inTok  = usage.input_tokens || 0
      const outTok = usage.output_tokens || 0
      const cacheW = usage.cache_creation_input_tokens || 0
      const cacheR = usage.cache_read_input_tokens || 0
      const entryCost = inTok * p.input / 1e6 + outTok * p.output / 1e6 +
                        cacheW * p.cacheWrite / 1e6 + cacheR * p.cacheRead / 1e6
      inputTokens         += inTok
      outputTokens        += outTok
      cacheCreationTokens += cacheW
      cacheReadTokens     += cacheR
      totalCost           += entryCost
      if (!byModel[model]) byModel[model] = { inputTokens: 0, outputTokens: 0, cost: 0 }
      byModel[model].inputTokens  += inTok
      byModel[model].outputTokens += outTok
      byModel[model].cost         += entryCost
    }
  }

  const cacheableBillable = inputTokens + cacheReadTokens
  const cacheEfficiency = cacheableBillable > 0 ? cacheReadTokens / cacheableBillable : 0

  return { totalCost, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, cacheEfficiency, byModel }
}

// ── Lecture des données sources ───────────────────────────────────────────────

function loadRuns() {
  // Recalculate RUNS_DIR dynamically so tests can override CLAUDE_CONFIG_DIR at runtime
  const configDir = resolveConfigDir()
  const runsDir   = join(configDir, 'runs')
  if (!existsSync(runsDir)) return []
  const runIds = readdirSync(runsDir).filter(d => existsSync(join(runsDir, d, 'state.json')))
  return runIds.map(id => {
    const s = readJson(join(runsDir, id, 'state.json'), null)
    return s ? { id, ...s } : null
  }).filter(Boolean)
    .sort((a, b) => {
      // Sort descending by startedAt; fall back to statSync mtime when absent
      const tsA = a.startedAt
        ? new Date(a.startedAt).getTime()
        : (() => { try { return statSync(join(runsDir, a.id, 'state.json')).mtimeMs } catch { return 0 } })()
      const tsB = b.startedAt
        ? new Date(b.startedAt).getTime()
        : (() => { try { return statSync(join(runsDir, b.id, 'state.json')).mtimeMs } catch { return 0 } })()
      return tsB - tsA
    })
    .slice(0, 200)
}

function loadRouterState() {
  return readJson(join(COORD_DIR, 'router-state.json'), { priors: {}, totalUpdates: 0 })
}

function loadBankState() {
  return readJson(join(COORD_DIR, 'bank-state.json'), { trajectories: [], insights: null })
}

// ── Calcul des métriques ──────────────────────────────────────────────────────

/** @param {Run[]} runs @returns {RunMetrics} */
function computeRunMetrics(runs) {
  const total     = runs.length
  const completed = runs.filter(r => r.status === 'completed').length
  const failed    = runs.filter(r => r.status === 'failed').length
  const errors    = runs.filter(r => r.status === 'completed_with_errors').length
  const running   = runs.filter(r => r.status === 'running').length

  // Durée moyenne des runs complétés (en minutes)
  const completedRuns = runs.filter(r => r.completedAt && r.startedAt)
  const avgDurationMin = completedRuns.length
    ? completedRuns.reduce((sum, r) => {
        const ms = new Date(r.completedAt) - new Date(r.startedAt)
        return sum + ms / 60000
      }, 0) / completedRuns.length
    : 0

  // Par pipeline
  const byPipeline = {}
  for (const r of runs) {
    byPipeline[r.pipeline] = byPipeline[r.pipeline] || { total: 0, completed: 0, failed: 0 }
    byPipeline[r.pipeline].total++
    if (r.status === 'completed') byPipeline[r.pipeline].completed++
    if (r.status === 'failed')    byPipeline[r.pipeline].failed++
  }

  // Agents les plus utilisés
  const agentUsage = {}
  for (const r of runs) {
    for (const [phaseId, phase] of Object.entries(r.phases || {})) {
      if (phase.agent && phase.status === 'completed') {
        agentUsage[phase.agent] = (agentUsage[phase.agent] || 0) + 1
      }
    }
  }
  const topAgents = Object.entries(agentUsage)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)

  // Phase avec le plus d'échecs
  const phaseFailures = {}
  for (const r of runs) {
    for (const [phaseId, phase] of Object.entries(r.phases || {})) {
      if (phase.status === 'failed') {
        phaseFailures[phaseId] = (phaseFailures[phaseId] || 0) + 1
      }
    }
  }
  const topFailingPhases = Object.entries(phaseFailures).sort((a, b) => b[1] - a[1]).slice(0, 3)

  return { total, completed, failed, errors, running, avgDurationMin, byPipeline, topAgents, topFailingPhases }
}

/** @param {{ priors: Record<string, {successes:number, failures:number, alpha:number, beta:number}>, totalUpdates?: number }} state @returns {RouterMetrics} */
function computeRouterMetrics(state) {
  const priors = state.priors || {}
  const rows = []
  for (const [key, prior] of Object.entries(priors)) {
    const [phase, agent] = key.split(':')
    const n = prior.successes + prior.failures
    if (!n) continue
    rows.push({
      phase, agent,
      n,
      winRate: Math.round(prior.successes / n * 100),
      alpha: prior.alpha.toFixed(1),
      beta:  prior.beta.toFixed(1),
    })
  }
  rows.sort((a, b) => b.n - a.n)
  return { totalUpdates: state.totalUpdates || 0, rows }
}

/** @param {{ trajectories: { verdict: string, phase: string }[] }} state @returns {BankMetrics} */
function computeBankMetrics(state) {
  const trajs = state.trajectories || []
  const total   = trajs.length
  const success = trajs.filter(t => t.verdict === 'success').length
  const failure = trajs.filter(t => t.verdict === 'failure').length
  const successRate = total ? Math.round(success / total * 100) : 0

  // Par phase
  const byPhase = {}
  for (const t of trajs) {
    byPhase[t.phase] = byPhase[t.phase] || { total: 0, success: 0 }
    byPhase[t.phase].total++
    if (t.verdict === 'success') byPhase[t.phase].success++
  }

  return { total, success, failure, successRate, byPhase }
}

// ── Rendu Prometheus ─────────────────────────────────────────────────────────

/**
 * Génère les métriques au format Prometheus text (exposition format 0.0.4).
 * Zéro dépendance — format implémenté manuellement.
 *
 * Métriques exposées :
 *   ada_runs_total{status}              — runs par statut
 *   ada_run_duration_avg_seconds        — durée moyenne des runs
 *   ada_pipeline_runs_total{pipeline,status} — runs par pipeline
 *   ada_bank_trajectories_total{verdict} — trajectoires par verdict
 *   ada_bank_success_rate               — taux de succès global (0-100)
 *   ada_bank_phase_success_rate{phase}  — taux de succès par phase
 *   ada_router_updates_total            — total updates Thompson Sampling
 *   ada_router_win_rate{phase,agent}    — win rate par couple phase/agent
 *   ada_tokens_input_total{model}       — tokens input par modèle
 *   ada_tokens_output_total{model}      — tokens output par modèle
 *   ada_cache_efficiency                — ratio cache read / (input+cache)
 *
 * @param {RunMetrics}    runMetrics
 * @param {RouterMetrics} routerMetrics
 * @param {BankMetrics}   bankMetrics
 * @param {object}        [tokenMetrics]
 * @returns {string}  — texte Prometheus
 */
function buildPrometheusMetrics(runMetrics, routerMetrics, bankMetrics, tokenMetrics) {
  const lines = []
  const ts = Date.now()

  function metric(help, type, name) {
    lines.push(`# HELP ${name} ${help}`)
    lines.push(`# TYPE ${name} ${type}`)
  }
  function gauge(name, labels, value) {
    const lstr = Object.entries(labels || {}).map(([k, v]) => `${k}="${v}"`).join(',')
    lines.push(`${name}${lstr ? `{${lstr}}` : ''} ${value} ${ts}`)
  }

  // ── Runs ──────────────────────────────────────────────────────────────────
  metric('Total runs by status', 'gauge', 'ada_runs_total')
  gauge('ada_runs_total', { status: 'completed' }, runMetrics.completed)
  gauge('ada_runs_total', { status: 'failed' },    runMetrics.failed)
  gauge('ada_runs_total', { status: 'running' },   runMetrics.running)
  gauge('ada_runs_total', { status: 'error' },     runMetrics.errors)
  lines.push('')

  metric('Average run duration in seconds', 'gauge', 'ada_run_duration_avg_seconds')
  gauge('ada_run_duration_avg_seconds', {}, (runMetrics.avgDurationMin * 60).toFixed(1))
  lines.push('')

  metric('Runs by pipeline and status', 'gauge', 'ada_pipeline_runs_total')
  for (const [pipeline, stats] of Object.entries(runMetrics.byPipeline || {})) {
    gauge('ada_pipeline_runs_total', { pipeline, status: 'completed' }, stats.completed)
    gauge('ada_pipeline_runs_total', { pipeline, status: 'failed' },    stats.failed)
  }
  lines.push('')

  // ── Bank ─────────────────────────────────────────────────────────────────
  metric('Total trajectories by verdict', 'gauge', 'ada_bank_trajectories_total')
  gauge('ada_bank_trajectories_total', { verdict: 'success' }, bankMetrics.success)
  gauge('ada_bank_trajectories_total', { verdict: 'failure' }, bankMetrics.failure)
  gauge('ada_bank_trajectories_total', { verdict: 'total' },   bankMetrics.total)
  lines.push('')

  metric('Global bank success rate (0-100)', 'gauge', 'ada_bank_success_rate')
  gauge('ada_bank_success_rate', {}, bankMetrics.successRate)
  lines.push('')

  metric('Per-phase success rate (0-100)', 'gauge', 'ada_bank_phase_success_rate')
  for (const [phase, stats] of Object.entries(bankMetrics.byPhase || {})) {
    const rate = stats.total ? Math.round(stats.success / stats.total * 100) : 0
    gauge('ada_bank_phase_success_rate', { phase }, rate)
  }
  lines.push('')

  // ── Router ────────────────────────────────────────────────────────────────
  metric('Total Thompson Sampling updates', 'counter', 'ada_router_updates_total')
  gauge('ada_router_updates_total', {}, routerMetrics.totalUpdates)
  lines.push('')

  metric('Agent win rate by phase (0-100)', 'gauge', 'ada_router_win_rate')
  for (const row of routerMetrics.rows || []) {
    gauge('ada_router_win_rate', { phase: row.phase, agent: row.agent }, row.winRate)
  }
  lines.push('')

  // ── Tokens ───────────────────────────────────────────────────────────────
  if (tokenMetrics) {
    metric('Total LLM input tokens by model', 'counter', 'ada_tokens_input_total')
    for (const [model, costs] of Object.entries(tokenMetrics.byModel || {})) {
      gauge('ada_tokens_input_total',  { model }, costs.inputTokens  || 0)
    }
    lines.push('')

    metric('Total LLM output tokens by model', 'counter', 'ada_tokens_output_total')
    for (const [model, costs] of Object.entries(tokenMetrics.byModel || {})) {
      gauge('ada_tokens_output_total', { model }, costs.outputTokens || 0)
    }
    lines.push('')

    metric('Prompt cache efficiency ratio (0-1)', 'gauge', 'ada_cache_efficiency')
    gauge('ada_cache_efficiency', {}, (tokenMetrics.cacheEfficiency || 0).toFixed(4))
    lines.push('')
  }

  return lines.join('\n')
}

// ── Rendu Markdown ────────────────────────────────────────────────────────────

function buildMarkdown(run, router, bank, tokenMetrics) {
  const lines = [
    `# Metrics Dashboard — ${now()}`,
    ``,
    `> Généré par \`workers/metrics.js\` — données du coordinateur local`,
    ``
  ]

  // Runs
  const runRate = run.total ? Math.round(run.completed / run.total * 100) : 0
  lines.push(`## Runs`)
  lines.push(``)
  lines.push(`| Stat | Valeur |`)
  lines.push(`|------|--------|`)
  lines.push(`| Total runs | ${run.total} |`)
  lines.push(`| Complétés | ${run.completed} (${runRate}%) |`)
  lines.push(`| Échoués | ${run.failed} |`)
  lines.push(`| Avec erreurs | ${run.errors} |`)
  lines.push(`| En cours | ${run.running} |`)
  lines.push(`| Durée moyenne | ${run.avgDurationMin.toFixed(1)} min |`)
  lines.push(``)

  if (Object.keys(run.byPipeline).length) {
    lines.push(`### Par pipeline`)
    lines.push(``)
    lines.push(`| Pipeline | Total | ✅ | ❌ |`)
    lines.push(`|----------|-------|----|----|`)
    for (const [name, p] of Object.entries(run.byPipeline)) {
      lines.push(`| \`${name}\` | ${p.total} | ${p.completed} | ${p.failed} |`)
    }
    lines.push(``)
  }

  if (run.topAgents.length) {
    lines.push(`### Top agents utilisés`)
    lines.push(``)
    for (const [agent, count] of run.topAgents) {
      lines.push(`- \`${agent}\` : ${count} phases complétées`)
    }
    lines.push(``)
  }

  if (run.topFailingPhases.length) {
    lines.push(`### Phases à risque (plus d'échecs)`)
    lines.push(``)
    for (const [phase, count] of run.topFailingPhases) {
      lines.push(`- \`${phase}\` : ${count} échec(s)`)
    }
    lines.push(``)
  }

  // Router
  lines.push(`## Thompson Sampling — Priors`)
  lines.push(``)
  lines.push(`**Total mises à jour :** ${router.totalUpdates}`)
  lines.push(``)
  if (router.rows.length) {
    lines.push(`| Phase | Agent | n | Win% | α | β |`)
    lines.push(`|-------|-------|---|------|---|---|`)
    for (const r of router.rows) {
      lines.push(`| ${r.phase} | ${r.agent} | ${r.n} | ${r.winRate}% | ${r.alpha} | ${r.beta} |`)
    }
  } else {
    lines.push(`_Aucune donnée de prior — lancer des runs pour alimenter le router._`)
  }
  lines.push(``)

  // Bank
  lines.push(`## ReasoningBank`)
  lines.push(``)
  lines.push(`| Stat | Valeur |`)
  lines.push(`|------|--------|`)
  lines.push(`| Trajectoires totales | ${bank.total} |`)
  lines.push(`| Succès | ${bank.success} (${bank.successRate}%) |`)
  lines.push(`| Échecs | ${bank.failure} |`)
  lines.push(``)

  if (Object.keys(bank.byPhase).length) {
    lines.push(`### Par phase`)
    lines.push(``)
    lines.push(`| Phase | Trajectoires | Taux succès |`)
    lines.push(`|-------|-------------|-------------|`)
    for (const [phase, p] of Object.entries(bank.byPhase).sort((a, b) => b[1].total - a[1].total)) {
      const rate = Math.round(p.success / p.total * 100)
      lines.push(`| \`${phase}\` | ${p.total} | ${rate}% |`)
    }
    lines.push(``)
  }

  // Coût réel (optionnel)
  if (tokenMetrics) {
    const eff = (tokenMetrics.cacheEfficiency * 100).toFixed(1)
    const cost = tokenMetrics.totalCost.toFixed(4)
    lines.push(`## Coût réel (dernières sessions)`)
    lines.push(``)
    lines.push(`| Stat | Valeur |`)
    lines.push(`|------|--------|`)
    lines.push(`| Tokens input | ${tokenMetrics.inputTokens.toLocaleString('fr-FR')} |`)
    lines.push(`| Tokens output | ${tokenMetrics.outputTokens.toLocaleString('fr-FR')} |`)
    lines.push(`| Cache writes | ${tokenMetrics.cacheCreationTokens.toLocaleString('fr-FR')} |`)
    lines.push(`| Cache reads | ${tokenMetrics.cacheReadTokens.toLocaleString('fr-FR')} |`)
    lines.push(`| Cache efficiency | ${eff}% |`)
    lines.push(`| **Coût total** | **$${cost} USD** |`)
    lines.push(``)
  }

  lines.push(`---`)
  lines.push(`_Généré par workers/metrics.js — ${now()}_`)

  return lines.join('\n')
}

// ── Rendu CLI ─────────────────────────────────────────────────────────────────

function printCli(run, router, bank, tokenMetrics) {
  const runRate = run.total ? Math.round(run.completed / run.total * 100) : 0
  console.log(`\n${C.bold}▶ AI-Dev-Assistant — Runtime Metrics${C.reset}`)
  console.log('─'.repeat(50))

  console.log(`\n${C.bold}Runs${C.reset}`)
  console.log(`  Total          : ${run.total}`)
  console.log(`  Complétés      : ${C.green}${run.completed}${C.reset} (${runRate}%)`)
  if (run.failed)  console.log(`  Échoués        : ${C.red}${run.failed}${C.reset}`)
  if (run.running) console.log(`  En cours       : ${C.yellow}${run.running}${C.reset}`)
  if (run.avgDurationMin) console.log(`  Durée moyenne  : ${run.avgDurationMin.toFixed(1)} min`)

  if (run.topAgents.length) {
    console.log(`\n${C.bold}Top agents${C.reset}`)
    for (const [agent, count] of run.topAgents) {
      console.log(`  ${C.cyan}${agent.padEnd(16)}${C.reset} ${count} phases`)
    }
  }

  console.log(`\n${C.bold}Thompson Sampling${C.reset}  (${router.totalUpdates} updates)`)
  for (const r of router.rows.slice(0, 6)) {
    const bar = '█'.repeat(Math.round(r.winRate / 10))
    console.log(`  ${(r.phase + ':' + r.agent).padEnd(24)} ${bar.padEnd(10)} ${r.winRate}% (n=${r.n})`)
  }

  console.log(`\n${C.bold}ReasoningBank${C.reset}`)
  console.log(`  Trajectoires   : ${bank.total}`)
  console.log(`  Taux succès    : ${bank.successRate}%`)

  if (tokenMetrics) {
    const kfmt = n => n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
    const eff  = (tokenMetrics.cacheEfficiency * 100).toFixed(1)
    console.log(`\n${C.bold}Coût réel (5 dernières sessions)${C.reset}`)
    console.log(`  Input tokens   : ${C.cyan}${kfmt(tokenMetrics.inputTokens)}${C.reset}`)
    console.log(`  Output tokens  : ${C.cyan}${kfmt(tokenMetrics.outputTokens)}${C.reset}`)
    console.log(`  Cache reads    : ${C.green}${kfmt(tokenMetrics.cacheReadTokens)}${C.reset}  (efficiency: ${eff}%)`)
    console.log(`  Coût total     : ${C.bold}$${tokenMetrics.totalCost.toFixed(4)} USD${C.reset}`)
  }

  console.log(`\n${C.gray}Dashboard complet → ${OUTPUT_FILE}${C.reset}\n`)
}

// ── Main ──────────────────────────────────────────────────────────────────────

function run() {
  ensureDir(MEMORY_DIR)

  const runs   = loadRuns()
  const router = loadRouterState()
  const bank   = loadBankState()

  const runMetrics    = computeRunMetrics(runs)
  const routerMetrics = computeRouterMetrics(router)
  const bankMetrics   = computeBankMetrics(bank)
  const tokenMetrics  = loadTokenMetrics(5)

  const report = buildMarkdown(runMetrics, routerMetrics, bankMetrics, tokenMetrics)
  writeFileSync(OUTPUT_FILE, report)

  if (JSON_MODE) {
    console.log(JSON.stringify({ runs: runMetrics, router: routerMetrics, bank: bankMetrics, tokens: tokenMetrics }, null, 2))
    return
  }

  printCli(runMetrics, routerMetrics, bankMetrics, tokenMetrics)
}

if (require.main === module) {
  try { run() } catch (err) {
    process.stderr.write(`[metrics] fatal: ${err.message}\n`)
    process.exit(1)
  }
} else {
  module.exports = {
    loadRuns, loadRouterState, loadBankState,
    computeRunMetrics, computeRouterMetrics, computeBankMetrics,
    buildMarkdown, loadTokenMetrics, buildPrometheusMetrics,
  }
}
