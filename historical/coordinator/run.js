#!/usr/bin/env node
/**
 * coordinator/run.js — State machine pour l'orchestration multi-agents
 *
 * Commandes :
 *   node run.js init   <pipeline> <feature> [--backend nestjs|drf] [--api-only]
 *   node run.js start  <runId> <phaseId>
 *   node run.js done   <runId> <phaseId> "<summary>" [--tokens <n>] [--cost <n>]
 *   node run.js fail   <runId> <phaseId> "<error>" [--retry] [--tokens <n>] [--cost <n>] [--error-output <filepath>]
 *   node run.js skip   <runId> <phaseId> "<reason>"
 *   node run.js retry  <runId>
 *   node run.js status <runId>
 *   node run.js list
 *   node run.js reset-status <runId> [<phaseId>]   (alias déprécié : rollback — NE restaure AUCUNE donnée)
 *   node run.js compensation <runId> [<phaseId> approve|skip [--by <qui>] [--reason <txt>]]
 *
 * État stocké dans : .claude/runs/<runId>/state.json
 */

/**
 * @typedef {{ id: string, status: string, agent: string, startedAt?: string, completedAt?: string, summary?: string, tier?: number, tokens?: number, cost?: number }} PhaseState
 * @typedef {{ id: string, pipeline: string, name: string, status: 'running'|'completed'|'failed'|'completed_with_errors', startedAt: string, completedAt?: string, phases: Record<string, PhaseState>, flags: string[], totalTokens?: number, totalCost?: number, commitHash?: string|null, branch?: string|null }} RunState
 * @typedef {{ id: string, label: string, agent: string, required: boolean, maxRetries: number, depends: string[], stopOnFailure: boolean, tier?: number, skipIf?: string[] }} PipelinePhase
 * @typedef {{ description: string, phases: PipelinePhase[] }} Pipeline
 */

const { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, appendFileSync, renameSync } = require('fs')
const { join, dirname, isAbsolute }  = require('path')
const { spawn }          = require('child_process')

const { validatePipelines, validateRunState, assertValid } = require('./schema-validator')
const budgetGuard = require('./budget-guard')
const { estimateRun, formatEstimate } = require('./predictive-estimator')
const { emitIPC } = require('./ipc-emit.js')
const compensation = require('./compensation.js')
const pgSnapshot = require('./pg-snapshot.js')
// Mesure L3 — contexte inter-phases, domaines de revue, mandat adaptatif (fonctions pures).
const phaseCtx = require('./phase-context.js')
const deliverables = require('./deliverables.js')

/**
 * Mesure FINALE L3 (défaut 2) — fin de pipeline : livrables attendus (phases `produces`,
 * artefacts annoncés par la tâche) comparés aux fichiers produits. Manque ⇒ run
 * `completed_with_errors` + `state.missingDeliverables`. Sans sortie rapportée ou sans phase
 * productrice : aucun verdict (jamais de faux manque). Mute `state` ; best-effort.
 * @param {RunState} state
 * @returns {Array<{kind:string,label:string,source:string[]}>}
 */
/**
 * Mesure FINALE L3 (défaut 5) — modèles du run FIGÉS au démarrage : Codex réécrit
 * `models_cache.json` pendant le run, et les phases suivantes partaient sur un autre modèle
 * (tier 1 → le moins cher). La table tier → modèle est lue UNE fois ici (cache du CODEX_HOME du
 * profil, `<profil>/codex`) et stockée dans state.json ; toutes les phases la réutilisent.
 * `codex: null` = cache absent au démarrage ⇒ modèle par défaut de Codex (`-m` omis) pour tout le run.
 */
function snapshotEngineModels() {
  const models = require('./models.js')
  let codex = null
  try {
    codex = require('./engine-config.js').loadCodexTiers({ ...process.env, CODEX_HOME: join(CONFIG_DIR, 'codex') })
  } catch { codex = null }
  return {
    frozenAt: ts(),
    claude_code: { 1: models.TIER_MODELS[1], 2: models.TIER_MODELS[2], 3: models.TIER_MODELS[3] },
    codex: codex ? { 1: codex[1], 2: codex[2], 3: codex[3] } : null,
  }
}

/** Modèle Codex figé pour un tier (null si non figé / cache absent au démarrage). */
function frozenCodexModel(state, tier) {
  const t = state && state.engineModels && state.engineModels.codex
  return t ? (t[tier] || t[2] || null) : null
}

function applyDeliverablesCheck(state) {
  try {
    const pipelineDef = loadPipeline(state.pipeline)
    const { expectsDeliverable } = require('./solo-run.js')
    const r = deliverables.checkDeliverables({ state, pipelineDef, expectsDeliverable })
    state.deliverablesCheck = r.verifiable
      ? { verifiable: true, expected: r.expected, produced: r.produced, missing: r.missing.map(m => m.kind) }
      : { verifiable: false, reason: r.reason }
    if (r.missing.length) {
      state.missingDeliverables = r.missing
      if (state.status === 'completed') state.status = 'completed_with_errors'
      runLog(state.id, 'warn', 'run.deliverables.missing', { missing: r.missing })
      process.stderr.write(`[run] ⚠ livrables attendus absents : ${deliverables.formatMissing(r.missing)}\n`)
    }
    return r.missing
  } catch (e) {
    try { require('./logger').warn('run', 'deliverables check failed', { runId: state.id, error: e?.message }) } catch {}
    return []
  }
}

const CONFIG_DIR    = require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname })
const COORD_DIR     = join(CONFIG_DIR, 'coordinator')
const ASSET_DIR     = process.env.ADA_CORE_PACKAGED === '1' ? __dirname : COORD_DIR
const RUNS_DIR      = join(CONFIG_DIR, 'runs')
const LOGS_DIR      = join(CONFIG_DIR, 'logs')
const PIPELINE_FILE = join(ASSET_DIR, 'pipelines.json')
const ROUTER_FILE   = join(ASSET_DIR, 'router.js')
const BANK_FILE     = join(ASSET_DIR, 'bank.js')
const AUDIT_FILE    = join(COORD_DIR, 'audit.log')
const REVIEW_MANDATES_FILE = join(ASSET_DIR, 'review-mandates.json')

function appendLog(file, line) {
  try {
    ensureDir(dirname(file))
    appendFileSync(file, line, 'utf8')
  } catch {}
}

// ── Audit Log ─────────────────────────────────────────────────────────────────

function appendAudit(op, subject, detail) {
  try {
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      op,
      subject,
      detail: detail ?? null,
    }) + '\n'
    appendFileSync(AUDIT_FILE, entry, 'utf8')
  } catch {}
}

// ── Webhook dispatch (délégué à coordinator/webhook.js) ──────────────────────

const { dispatchWebhook } = require('./webhook.js')

// ── PR Autopilot (F3) ─────────────────────────────────────────────────────────

const PR_WORKER_FILE = join(CONFIG_DIR, 'workers', 'pr-create.js')

/**
 * Lance le worker PR de façon fire-and-forget.
 * @param {string} runId
 * @param {object} _state  (non utilisé directement — le worker relit state.json)
 */
function dispatchPrWorker(runId, _state) {
  if (!existsSync(PR_WORKER_FILE)) return
  try {
    const child = spawn('node', [PR_WORKER_FILE, runId], {
      detached: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR }
    })
    child.stderr?.on('data', d => appendLog(join(LOGS_DIR, 'worker-errors.log'), `${ts()} [pr-create] ${d}`))
    child.unref()
  } catch {}
}

/**
 * Charge la config prAutopilot depuis ~/.ada.json (inline pour éviter la dépendance circulaire).
 * @returns {{ enabled: boolean, autoCreate: boolean } | null}
 */
function loadPrConfig() {
  try {
    const adaJson = join(require('os').homedir(), '.ada.json')
    if (!existsSync(adaJson)) return null
    const ada = JSON.parse(readFileSync(adaJson, 'utf8'))
    return ada.prAutopilot ?? null
  } catch { return null }
}

// ── Bascule adaptative des pipelines (ADR-023 étape 5) ────────────────────────
//
// Flag réversible, désactivé par défaut : tant qu'il n'est pas explicitement
// activé, `next --json` retourne exactement la même topologie qu'avant ce
// chantier (aucune régression).
//
// ÉCART ASSUMÉ AU PLAN (2026-08-11) : l'ADR-023 étape 5 prescrit une bascule
// « un par un », en ne basculant le pipeline suivant qu'après mesure du
// précédent. Seul `review` a été mesuré en conditions réelles (voir section
// « Mesure du point 2 » de l'ADR). L'utilisateur a demandé explicitement de
// basculer les 6 autres candidats d'un coup, sans attendre une mesure
// individuelle de chacun — ce n'est PAS une application du séquençage de
// l'ADR, c'est une extension de périmètre non mesurée faite à sa demande.
// Voir la section « Bascule des 6 pipelines restants — écart assumé au plan »
// en fin d'ADR-023 pour le détail et les risques (couverture review-mandates
// limitée au domaine `sql-rls`, aucune donnée sur ces 6 pipelines).
//
// Les 7 noms ci-dessous sont exactement les candidats sans aucune phase
// `sideEffect: true` dans pipelines.json (vérifié par grep avant ajout) —
// aucun pipeline à effet de bord (`feature`, `hotfix`, `migration`,
// `db-migrate`, `saas-bootstrap`, `data-migration`) n'est ni n'a jamais été
// inclus ici, indépendamment de la config utilisateur (cf. garde-fou dans
// `resolveEffectiveTopology` et test dédié dans coordinator.test.js).
const ADAPTIVE_ELIGIBLE_PIPELINES = [
  'review',
  'test',
  'mobile',
  'bug-fix',
  'perf-audit',
  'security-audit',
  'api-design',
]

/**
 * Charge le flag `adaptivePipelines` depuis ~/.ada.json (même mécanisme que
 * loadPrConfig, surchargeable via ADA_CONFIG_PATH pour les tests hermétiques).
 * Défaut : tout désactivé — comportement figé inchangé. D-5 (ADR-033) : option
 * EXPÉRIMENTALE (aucun gain mesuré), jamais écrite par l'installeur ; l'opt-in par run
 * est `run.js init --adaptive` (state.args.adaptive).
 * @returns {Record<string, boolean>}
 */
function loadAdaptivePipelinesConfig() {
  try {
    const adaJson = process.env.ADA_CONFIG_PATH || join(require('os').homedir(), '.ada.json')
    if (!existsSync(adaJson)) return {}
    const ada = JSON.parse(readFileSync(adaJson, 'utf8'))
    const raw = ada.adaptivePipelines
    if (!raw || typeof raw !== 'object') return {}
    return raw
  } catch { return {} }
}

/**
 * Charge, depuis review-mandates.json, les mandats de revue par domaine dont
 * `appliesToPhaseIds` intersecte les phaseIds donnés. Source de vérité
 * déclarative (pas d'inférence lexicale) — ADR-023, correctif « checklist de
 * mandat de revue par domaine » de la section « Mise à jour post-étape 2 ».
 * @param {string[]} phaseIds
 * @returns {Array<{ domain: string, description: string, checklist: object[] }>}
 */
function loadApplicableReviewMandates(phaseIds, stacks = null) {
  try {
    if (!existsSync(REVIEW_MANDATES_FILE)) return []
    const data = JSON.parse(readFileSync(REVIEW_MANDATES_FILE, 'utf8'))
    const domains = data.domains || {}
    const matches = []
    for (const [domain, def] of Object.entries(domains)) {
      const applies = Array.isArray(def.appliesToPhaseIds) ? def.appliesToPhaseIds : []
      // Mesure L3 (défaut 4) — filtrage par pile du livrable (`stacks`) : plus de checklist
      // `sql-rls` pour un Dockerfile ou un fichier TS. `stacks` absent (null) ⇒ pas de filtre.
      if (Array.isArray(stacks) && !phaseCtx.mandateApplies(def, stacks)) continue
      if (applies.some(p => phaseIds.includes(p))) {
        matches.push({ domain, description: def.description, checklist: def.checklist || [] })
      }
    }
    return matches
  } catch { return [] }
}

/**
 * Résout la topologie effective à retourner par `next --json`, en tenant
 * compte du flag adaptatif (ADR-023 étape 5). Fonction pure — aucun I/O,
 * testable isolément.
 *
 * - flag désactivé (défaut), OU pipeline non éligible → `baseTopology`
 *   inchangée (aucune régression, cf. ADR-023 « Décisions irréversibles » :
 *   le pipeline figé n'est jamais supprimé ni modifié structurellement).
 * - flag activé ET pipeline éligible (7 pipelines — voir
 *   `ADAPTIVE_ELIGIBLE_PIPELINES` et l'écart assumé au plan documenté au-dessus
 *   de cette constante) → topology `'adaptive'`, avec le(s) mandat(s) de revue
 *   applicable(s) et les plafonds de gouvernance de l'étape 4 inclus, pour que
 *   l'appelant (session Claude Code) les respecte lors de ses délégations
 *   libres.
 *
 * @param {{ topology: 'parallel_mesh'|'sequential', parallelizable: string[], ratio: number }} baseTopology
 * @param {string} pipelineName
 * @param {Record<string, boolean>} adaptiveConfig
 * @param {Array<{ domain: string, description: string, checklist: object[] }>} mandates
 * @param {{ maxDelegationsPerRun: number, perRun: number, adaptiveOnExceed: string }} governance
 * @returns {{ topology: string, parallelizable: string[], ratio: number, adaptive?: object }}
 */
function resolveEffectiveTopology(baseTopology, pipelineName, adaptiveConfig, mandates, governance, extra = null) {
  const enabled = !!(adaptiveConfig && adaptiveConfig[pipelineName] === true)
  if (!enabled || !ADAPTIVE_ELIGIBLE_PIPELINES.includes(pipelineName)) {
    return baseTopology
  }

  return {
    ...baseTopology,
    topology: 'adaptive',
    adaptive: {
      pipeline: pipelineName,
      // Mesure L3 — piles détectées du livrable et topologie de base (concurrence des exécuteurs).
      ...(extra && Array.isArray(extra.domains) ? { domains: extra.domains } : {}),
      ...(extra && extra.baseTopology ? { baseTopology: extra.baseTopology } : {}),
      mandates,
      governance: {
        maxDelegationsPerRun: governance?.maxDelegationsPerRun,
        perRunBudgetUsd: governance?.perRun,
        onExceed: governance?.adaptiveOnExceed || 'stop',
      },
    },
  }
}

/**
 * Mesures L3 (défauts 2, 3, 4) — vue « next » PARTAGÉE par `run.js next --json` et le RPC
 * `run.next` (control-handlers.js), pour que l'exécuteur noyau et la boucle Nest reçoivent
 * la même chose :
 *  - `effectiveTopo` : topologie effective (adaptive si le flag du pipeline est actif), avec
 *    les mandats filtrés par pile du livrable (sql / docker / ts / autre) ;
 *  - `extrasFor(phaseId)` : `upstreamContext` (sorties des phases amont, borné) et
 *    `reviewMandate` (bloc « Mandat de revue (ADR-023) ») pour les phases de revue — en
 *    topologie FIGÉE comme adaptive depuis D-5 (ADR-033), avec la consigne « revois et
 *    corrige » pour les phases `reviewFixes` — c'est ce que les exécuteurs injectent.
 */
function nextPhaseView(state, pipelineDef) {
  const topo = analyzeTopology(state, pipelineDef)
  // D-5 (ADR-033) — l'adaptatif n'est JAMAIS actif par défaut : opt-in par run (`init --adaptive`,
  // `ada run --pipeline <p> --adaptive`, `POST /tasks {adaptive:true}`) ou clé expérimentale
  // `adaptivePipelines.<p>` de ~/.ada.json. Éligibilité inchangée (ADAPTIVE_ELIGIBLE_PIPELINES).
  const adaptiveConfig = { ...loadAdaptivePipelinesConfig() }
  if (state.args && state.args.adaptive === true) adaptiveConfig[state.pipeline] = true
  const flagged = adaptiveConfig[state.pipeline] === true
  // D-5 — mandats de revue par domaine calculés pour TOUTE topologie (figée comprise) :
  // pile du livrable déduite de la description et des sorties amont terminées.
  const done = Object.values(state.phases || {}).filter(ph => ph && ph.status === 'completed')
    .map(ph => ({ finalMessage: (ph.outputs && ph.outputs.finalMessage) || ph.summary || '', files: (ph.outputs && ph.outputs.files) || [] }))
  const domains = phaseCtx.detectReviewDomains(phaseCtx.domainTextsFor(state, { phases: done }))
  const mandates = loadApplicableReviewMandates(pipelineDef.phases.map(p => p.id), domains)
  const effectiveTopo = resolveEffectiveTopology(topo, state.pipeline, adaptiveConfig, mandates,
    budgetGuard.loadBudgetConfig(), flagged ? { domains, baseTopology: topo.topology } : null)
  let addendum = {}
  try { addendum = JSON.parse(readFileSync(REVIEW_MANDATES_FILE, 'utf8'))._genericMandateAddendum || {} } catch { addendum = {} }
  const reviewIds = Array.isArray(addendum.appliesToPhaseIds) && addendum.appliesToPhaseIds.length
    ? addendum.appliesToPhaseIds : phaseCtx.DEFAULT_REVIEW_PHASE_IDS
  const extrasFor = (phaseId) => {
    const out = {}
    const up = phaseCtx.upstreamContextFor(state, pipelineDef, phaseId)
    if (up) out.upstreamContext = up
    const def = (pipelineDef.phases || []).find(p => p.id === phaseId) || {}
    // D-5 — phase de revue (figée ou adaptive) : mandat + checklists du domaine ; consigne
    // « revois et corrige » pour les phases `reviewFixes` (jamais une phase `diffOnly`).
    const fixes = def.reviewFixes === true && def.diffOnly !== true
    if (def.diffOnly !== true && (reviewIds.includes(phaseId) || fixes)) {
      out.reviewMandate = {
        topology: effectiveTopo.topology, domains, mandateDomains: mandates.map(m => m.domain),
        ...(fixes ? { fixes: true } : {}),
        text: phaseCtx.renderReviewMandate({ statement: addendum.statement, mandates, domains, topology: effectiveTopo.topology, fixes }),
      }
    }
    return out
  }
  return { topo, effectiveTopo, extrasFor, description: (state.args && state.args.description) || null }
}

/**
 * Mesure L3 (défauts 1 et 5) — plan d'exécution d'un pipeline en VAGUES, sans run ni état :
 * même prédicat de dépendance que `next` (une phase sautée par `skipIf` n'avance ses
 * dépendantes qu'après ses propres dépendances). Phases de compensation (dormantes) exclues.
 * @returns {{ waves: string[][], skipped: Array<{id:string, flag:string}>, dormant: string[] }}
 */
function planWaves(pipelineDef, flags = []) {
  const phases = (pipelineDef && pipelineDef.phases) || []
  const state = { pipeline: '(plan)', phases: {} }
  const skipped = []
  const dormant = []
  for (const p of phases) {
    const skipFlag = (p.skipIf || []).find(f => flags.includes(f))
    const status = skipFlag ? 'skipped' : compensation.initialStatus(pipelineDef, p.id)
    state.phases[p.id] = { status, ...(skipFlag && p.depends && p.depends.length ? { skippedDepends: [...p.depends] } : {}) }
    if (skipFlag) skipped.push({ id: p.id, flag: skipFlag })
    else if (status === 'dormant') dormant.push(p.id)
  }
  const waves = []
  for (let guard = 0; guard < phases.length + 1; guard++) {
    const ready = phases.filter(p => isPhaseReady(state, p)).map(p => p.id)
    if (!ready.length) break
    waves.push(ready)
    for (const id of ready) state.phases[id].status = 'completed'
  }
  return { waves, skipped, dormant }
}

/** E12 — délai d'approbation d'une compensation (env > ~/.ada.json > 30 min). */
function loadCompensationTimeoutMs() {
  let config = {}
  try {
    const adaJson = process.env.ADA_CONFIG_PATH || join(require('os').homedir(), '.ada.json')
    if (existsSync(adaJson)) config = JSON.parse(readFileSync(adaJson, 'utf8')) || {}
  } catch { config = {} }
  return compensation.approvalTimeoutMs({ env: process.env, config })
}

/**
 * E12 — consignes de phase déclarées dans pipelines.json (`instructions`), avec
 * substitution de `{snapshotDir}` (runs/<id>/snapshots/) et `{compensationFor}`.
 * @returns {string|null}
 */
function phaseContextFor(state, phaseDef) {
  if (!phaseDef || typeof phaseDef.instructions !== 'string') return null
  const ph = state.phases?.[phaseDef.id]
  return phaseDef.instructions
    .split('{snapshotDir}').join(compensation.snapshotDir(RUNS_DIR, state.id))
    .split('{compensationFor}').join(ph?.compensationFor || '(aucune)')
    .split('{runId}').join(state.id)
    .split('{runJs}').join(__filename)
}

/** M2 — manifeste de snapshot du run (null si absent/invalide). */
function snapshotManifestOf(runId) {
  return pgSnapshot.readManifest(compensation.snapshotDir(RUNS_DIR, runId))
}

/** M3 — vue compensation enrichie du manifeste (date, sha256, fenêtre de perte). */
function compensationView(state, pipelineDef) {
  return compensation.view(state, pipelineDef, { snapshot: snapshotManifestOf(state.id) })
}

// ── Logs JSONL structurés par run ─────────────────────────────────────────────

/**
 * Écrit une entrée JSONL dans runs/<runId>/run.log.
 * No-op si le répertoire du run n'existe pas encore.
 * @param {string} runId
 * @param {'info'|'warn'|'error'} level
 * @param {string} event
 * @param {Record<string,unknown>} [data]
 */
function runLog(runId, level, event, data = {}) {
  const runDir = join(RUNS_DIR, runId)
  if (!existsSync(runDir)) return
  const entry = JSON.stringify({ ts: new Date().toISOString(), level, event, ...data }) + '\n'
  try { appendFileSync(join(runDir, 'run.log'), entry) } catch {}
}

// ── Intégration router (fire-and-forget) ─────────────────────────────────────

/**
 * Écrit le prior `<phaseId>:<agent>` (Thompson + télémétrie coût/durée).
 *
 * B2 — pourquoi on écrit AUSSI les phases à agent unique déterministe (audit :
 * « écriture morte ») : ces priors sont bel et bien relus, juste pas par
 * l'arbitrage Thompson (réservé aux entrées ≥2 candidats de PHASE_CANDIDATES) —
 *   • predictive-estimator.estimateRun() : meanTokens / meanDurationMs /
 *     successRate par `phaseId:agent`, pour TOUTE phase (cf. cmdNext, corrigé en B6) ;
 *   • `router.js stats`, `ewc.js report`, workers/metrics + dashboard ;
 *   • never-worse / flywheel (détection de dégradation d'un agent).
 * Les supprimer casserait l'estimation préventive et la télémétrie : on les garde
 * délibérément. Seul l'ARBITRAGE est restreint, pas la mesure.
 *
 * @param {string} phaseId
 * @param {string|undefined} agent
 * @param {string} outcome
 * @param {number|null} [tokens]     tokens consommés par la phase (optionnel)
 * @param {number|null} [durationMs] durée de la phase en ms (optionnel)
 */
function routerUpdate(phaseId, agent, outcome, tokens, durationMs) {
  if (!existsSync(ROUTER_FILE) || !agent) return
  const extraArgs = [
    ...(typeof tokens === 'number' && tokens > 0 ? ['--tokens', String(Math.round(tokens))] : []),
    ...(typeof durationMs === 'number' && durationMs > 0 ? ['--duration', String(Math.round(durationMs))] : []),
  ]
  const args = [ROUTER_FILE, 'update', phaseId, agent, outcome, ...extraArgs]
  const { validateCommand } = require('./safe-executor.js')
  const check = validateCommand('node', args)
  if (!check.safe) {
    // Ne doit pas crasher la phase, mais ne doit pas non plus disparaître :
    // un refus muet = prior Thompson/télémétrie perdu sans aucune trace.
    appendLog(join(LOGS_DIR, 'worker-errors.log'),
      `${ts()} [router-update] REFUSÉ par validateCommand — phaseId=${phaseId} agent=${agent} reason=${check.reason}`)
    return
  }
  // Bug trouvé 2026-08-28 (audit ROI) : router-state.json figé depuis
  // 2026-05-10 malgré 16 runs réels complétés entre mai et juillet (phases
  // backend/nestjs incluses) — spawn({detached:true}).unref() n'a JAMAIS
  // survécu à la fin du process run.js dans cet environnement (0 update
  // atterri, aucune trace même en échec — worker-errors.log inexistant).
  // L'opération est rapide (SQLite/JSON, <200ms) : synchrone garantit
  // l'écriture avant que la phase ne soit marquée terminée, contre un
  // fire-and-forget qui échouait silencieusement 100% du temps en usage réel.
  runSideWorker('router-update', `phaseId=${phaseId} agent=${agent}`, args)
}

// ── Intégration ReasoningBank (fire-and-forget) ───────────────────────────────

/** @param {string} phaseId @param {string|undefined} agent @param {string} verdict @param {string} summary @param {string|undefined} runId @param {number|null} durationMs */
function bankStore(phaseId, agent, verdict, summary, runId, durationMs) {
  if (!existsSync(BANK_FILE) || !agent) return
  const durationSecs = durationMs ? Math.round(durationMs / 1000) : null
  const storeArgs = ['store', phaseId, agent, verdict, summary || '']
  if (runId)        storeArgs.push('--run', runId)
  if (durationSecs) storeArgs.push('--duration', String(durationSecs))
  const args = [BANK_FILE, ...storeArgs]
  const { validateCommand } = require('./safe-executor.js')
  const check = validateCommand('node', args)
  if (!check.safe) {
    // Idem routerUpdate() : un refus muet = trajectoire bank perdue sans trace.
    appendLog(join(LOGS_DIR, 'worker-errors.log'),
      `${ts()} [bank-store] REFUSÉ par validateCommand — phaseId=${phaseId} agent=${agent} reason=${check.reason}`)
    return
  }
  // Même bug/fix que routerUpdate() ci-dessus (2026-08-28) : bank-state.json/
  // bank.db ne recevaient plus aucune trajectoire depuis run.js pour les runs
  // réels (confirmé : bank.db muet sur toute la fenêtre mai-juillet malgré des
  // runs complétés) — spawn détaché non fiable dans cet environnement.
  runSideWorker('bank-store', `phaseId=${phaseId} agent=${agent}`, args)
}

/**
 * R-CORE-11 — exécute un worker router/bank. CLI : synchrone (5 s max ; un spawn détaché ne
 * survivait pas à la fin de run.js, cf. ci-dessus) mais APRÈS la libération du verrou du run
 * (voir afterUnlock). En processus (plan de contrôle, serveur durable) : asynchrone, la boucle
 * d'événements n'est plus bloquée jusqu'à 10 s par `done`. Erreurs → worker-errors.log.
 */
function runSideWorker(tag, label, args) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR }
  const logErr = (status, err, stderr) => appendLog(join(LOGS_DIR, 'worker-errors.log'),
    `${ts()} [${tag}] ${label} status=${status} error=${err || ''} stderr=${String(stderr || '').slice(0, 300)}\n`)
  try {
    if (IS_CLI) {
      const result = require('child_process').spawnSync('node', args, { timeout: 5000, env })
      if (result.error || result.status !== 0) logErr(result.status, result.error?.message, result.stderr)
      return
    }
    const child = require('child_process').spawn('node', args, { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    if (typeof timer.unref === 'function') timer.unref()
    child.stderr.on('data', d => { stderr += d })
    child.on('error', e => { clearTimeout(timer); logErr(null, e.message, '') })
    child.on('close', code => { clearTimeout(timer); if (code !== 0) logErr(code, '', stderr) })
  } catch (e) {
    appendLog(join(LOGS_DIR, 'worker-errors.log'), `${ts()} [${tag}] exception: ${e?.message}\n`)
  }
}

/** R-CORE-11 — travaux lents différés jusqu'à la libération du verrou du run (done/fail). */
const AFTER_UNLOCK = []
function afterUnlock(fn) { AFTER_UNLOCK.push(fn) }
function flushAfterUnlock() {
  while (AFTER_UNLOCK.length) { try { AFTER_UNLOCK.shift()() } catch { /* best-effort, journalisé par le worker */ } }
}

// ── Utilitaires ───────────────────────────────────────────────────────────────

function ensureDir(p) { if (!existsSync(p)) mkdirSync(p, { recursive: true }) }
function readJson(p)  { return JSON.parse(readFileSync(p, 'utf8')) }
function safeReadJson(p, fallback) {
  try { return existsSync(p) ? readJson(p) : fallback } catch { return fallback }
}
function writeJson(p, data) {
  ensureDir(dirname(p))
  // R-CORE-12 — temporaire UNIQUE : deux écrivains ne partagent jamais `<fichier>.tmp`.
  const tmp = `${p}.${process.pid}.${require('crypto').randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, p)
  } catch (e) {
    try { require('fs').unlinkSync(tmp) } catch { /* déjà renommé ou absent */ }
    throw e
  }
}

// ── Parse --tokens / --cost flags from an args array ─────────────────────────

/**
 * Extracts --tokens <n> and --cost <n> from an args array.
 * Returns { tokens: number|null, cost: number|null, remaining: string[] }
 */
function parseTokenCostFlags(args) {
  let tokens = null
  let cost = null
  // I09 — phase exécutée en mode API (clé facturée) : `--usage-mode api --provider <moteur>`.
  // La ligne budget porte alors `provider` + `usageMode:'api'` → comptée dans la dépense API du jour.
  let usageMode = null
  let provider = null
  // Mesure L2 (défaut 4) — modèle RÉEL de l'exécution (`--model`), porté par la ligne budget.
  let model = null
  // Mesure L2 (défaut 3b) — `--empty-deliverable` : le moteur n'a modifié aucun fichier alors
  // qu'un livrable était attendu ⇒ run `completed_with_errors`, jamais `completed`.
  let emptyDeliverable = false
  // Mesure L3 (défaut 2) — sorties de la phase (fichiers + extrait, message final), bornées.
  let outputs = null
  // Mesure L3 (rapport n°7) — livrable rendu dans le message final (bloc de code), sans fichier.
  let deliverableInMessage = false
  // Mesure FINALE L3 (défaut 4) — `--tokens-source partial` : une partie de l'usage (sous-fils
  // Codex) n'a pas pu être lue ⇒ jamais `reported` à tort. Seule valeur acceptée : partial.
  let tokensSource = null
  // Lot E (audit multi-moteur RC8/RC11) — identité de la TENTATIVE Nest (`--attempt-id`) : rejeu
  // idempotent de run.done/run.fail (journal local Nest) et clé de coût (runId, phaseId, attemptId).
  let attemptId = null
  // Lot E (RC10) — `--retry-after-ms` : délai minimal imposé par le moteur (Retry-After, reset de quota).
  let retryAfterMs = null
  const remaining = []
  let i = 0
  while (i < args.length) {
    if (args[i] === '--attempt-id' && i + 1 < args.length) {
      if (ATTEMPT_ID_RE.test(args[i + 1])) attemptId = args[i + 1]
      i += 2
    } else if (args[i] === '--retry-after-ms' && i + 1 < args.length) {
      const v = Number(args[i + 1])
      if (Number.isFinite(v) && v >= 0) retryAfterMs = Math.floor(v)
      i += 2
    } else if (args[i] === '--usage-mode' && i + 1 < args.length) {
      if (args[i + 1] === 'api' || args[i + 1] === 'subscription') usageMode = args[i + 1]
      i += 2
    } else if (args[i] === '--provider' && i + 1 < args.length) {
      if (/^(claude_code|codex)$/.test(args[i + 1])) provider = args[i + 1]
      i += 2
    } else if (args[i] === '--model' && i + 1 < args.length) {
      if (/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(args[i + 1])) model = args[i + 1]
      i += 2
    } else if (args[i] === '--empty-deliverable') {
      emptyDeliverable = true
      i += 1
    } else if (args[i] === '--tokens-source' && i + 1 < args.length) {
      if (args[i + 1] === 'partial') tokensSource = 'partial'
      i += 2
    } else if (args[i] === '--deliverable-in-message') {
      deliverableInMessage = true
      i += 1
    } else if (args[i] === '--outputs-json' && i + 1 < args.length) {
      outputs = phaseCtx.sanitizeOutputs(args[i + 1])
      i += 2
    } else if (args[i] === '--tokens' && i + 1 < args.length) {
      const v = parseInt(args[i + 1], 10)
      if (!isNaN(v)) tokens = v
      i += 2
    } else if (args[i] === '--cost' && i + 1 < args.length) {
      const v = parseFloat(args[i + 1])
      if (!isNaN(v)) cost = v
      i += 2
    } else {
      remaining.push(args[i])
      i++
    }
  }
  return { tokens, cost, usageMode, provider, model, emptyDeliverable, deliverableInMessage, outputs, tokensSource, attemptId, retryAfterMs, remaining }
}

/** Lot E — identifiant de tentative accepté (uuid Nest ou identifiant court sûr). */
const ATTEMPT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
/** Lot E — tentatives déjà appliquées gardées par phase (rejeu idempotent). */
const MAX_APPLIED_ATTEMPTS = 50

/**
 * Lot E (rejeu idempotent) — la tentative a-t-elle déjà été appliquée à cette phase ?
 * @param {object} phase
 * @param {string|null} attemptId
 */
function attemptAlreadyApplied(phase, attemptId) {
  return !!attemptId && Array.isArray(phase.appliedAttempts) && phase.appliedAttempts.includes(attemptId)
}

function markAttemptApplied(phase, attemptId) {
  if (!attemptId) return
  const list = Array.isArray(phase.appliedAttempts) ? phase.appliedAttempts : []
  list.push(attemptId)
  phase.appliedAttempts = list.slice(-MAX_APPLIED_ATTEMPTS)
  phase.lastAttemptId = attemptId
}

/** Lot E — eventId de la ligne budget d'une tentative (dédup du journal budget en lecture). */
function attemptBudgetEventId(runId, phaseId, attemptId) {
  if (!attemptId) return undefined
  const h = require('crypto').createHash('sha256').update(`attempt-cost:${runId}:${phaseId}:${attemptId}`).digest('hex')
  return `att-${h.slice(0, 40)}`
}

/** Méta budget : celle du mode API (I09) + eventId de tentative (Lot E). */
function budgetMeta(usageMode, provider, phaseId, runId, attemptId) {
  const base = apiCostMeta(usageMode, provider, phaseId)
  const eventId = attemptBudgetEventId(runId, phaseId, attemptId)
  if (!eventId) return base
  return { ...(base || {}), eventId }
}

// ── Lot E (audit multi-moteur RC10) — politique de reprise ──────────────────────────────────
// Avant : 1 s, 2 s, 4 s sans jitter (plafond 30 s jamais atteint) : 100/100 retries dans la même
// fenêtre de 250 ms, 0 % de phases sauvées pour une panne ≥ 30 s.
// Après : backoff exponentiel tronqué à JITTER (AWS 2015) — retry n tiré uniformément dans
// [base·2^(n−1)/2, base·2^(n−1)], base 30 s (1er retry entre 15 et 30 s), plafond 10 min, et
// jamais avant un `Retry-After` fourni par le moteur. Cumul de 3 retries ∈ [105 s, 210 s] : une
// panne de 120 s est couverte (P ≈ 99,5 % avec des tentatives de 2 s).
// Surchargeable : ADA_RETRY_BASE_MS, ADA_RETRY_CAP_MS (tests, environnements contraints).
const RETRY_BASE_MS_DEFAULT = 30_000
const RETRY_CAP_MS_DEFAULT = 10 * 60_000

/**
 * @param {number} retry  numéro du retry (1 = première relance)
 * @param {{ baseMs?: number, capMs?: number, retryAfterMs?: number|null, rand?: () => number, env?: object }} [opts]
 * @returns {number} délai en ms
 */
function computeRetryDelayMs(retry, opts = {}) {
  const env = opts.env || process.env
  const num = (v, fb) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : fb }
  const base = opts.baseMs ?? num(env.ADA_RETRY_BASE_MS, RETRY_BASE_MS_DEFAULT)
  const cap = opts.capMs ?? num(env.ADA_RETRY_CAP_MS, RETRY_CAP_MS_DEFAULT)
  const rand = typeof opts.rand === 'function' ? opts.rand : Math.random
  const n = Math.max(1, Math.floor(retry) || 1)
  const ceiling = Math.min(cap, base * Math.pow(2, n - 1))
  const jittered = Math.round(ceiling / 2 + rand() * (ceiling / 2))
  const after = Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0 ? Math.floor(opts.retryAfterMs) : 0
  return Math.max(jittered, after)
}

/** Méta de la ligne budget : présente seulement pour une phase en mode API (I09). */
function apiCostMeta(usageMode, provider, phaseId) {
  return usageMode === 'api'
    ? { provider: provider || 'claude_code', usageMode: 'api', source: 'run', purpose: `phase:${phaseId}` }
    : undefined
}

// ── Fallback télémétrie tokens (fallback automatique) ──────────────────
// Constat : l'orchestrateur ne passe presque jamais --tokens/--cost à `done`/`fail`
// → totalTokens=0 sur la quasi-totalité des runs. Fallback best-effort : reconstituer
// l'usage réel depuis les transcripts Claude Code (token-telemetry.sumUsageIncremental)
// via un cache d'offsets d'octets par fichier (state.telemetryOffsets), pour ne lire
// que les octets nouveaux depuis le dernier appel. Jamais bloquant : try/catch partout,
// retourne null si indisponible (transcripts absents, dossier introuvable, etc.).

/**
 * Résout le dossier de transcripts le plus probable pour la session courante.
 * Délègue à token-telemetry.js (source de vérité, déjà utilisée par benchmark.js).
 * @returns {string|null}
 */
function resolveTranscriptDir() {
  try {
    const tt = require('./token-telemetry.js')
    if (typeof tt.locateLatestTranscriptDir === 'function') {
      return tt.locateLatestTranscriptDir(CONFIG_DIR)
    }
  } catch {}
  return null
}

/**
 * Tente d'estimer tokens/coût d'une phase depuis les transcripts réels quand
 * --tokens n'a pas été fourni. Best-effort : ne lève jamais, retourne null si
 * l'estimation est indisponible ou nulle.
 * NOTE : le cache `state.telemetryOffsets` (offset d'octets PAR FICHIER transcript,
 * persisté dans state.json) remplace l'ancien mécanisme `state.telemetryWatermark`
 * (fenêtre temporelle globale avancée après CHAQUE estimation). Chaque fichier
 * transcript n'est relu qu'à partir des octets nouveaux depuis son dernier offset
 * connu, ce qui élimine le double comptage ENTRE PHASES d'un même run (topologie
 * parallel_mesh) de façon plus précise qu'un watermark temporel (par fichier, pas
 * par fenêtre globale), tout en évitant de re-scanner l'intégralité de chaque
 * transcript à chaque appel.
 * On garde néanmoins `phase.startedAt` comme plancher temporel (`sinceISO`) passé
 * à `sumUsageIncremental` : `state.telemetryOffsets` repart à zéro à CHAQUE run
 * (nouveau state.json), donc la toute première lecture d'un fichier transcript
 * partagé (session Claude Code réutilisée par un run ADA précédent) part d'un
 * offset 0 — sans plancher temporel, elle attribuerait tout l'historique déjà
 * écrit AVANT le début de cette phase à la phase courante. Le plancher élimine ce
 * risque de cross-comptage entre runs successifs sans coûter d'I/O (les octets ne
 * sont lus qu'une fois, filtrés ou non). Reste hors scope : le cross-comptage entre
 * deux runs ADA VRAIMENT concurrents lisant le même fichier au même instant
 * (limitation architecturale préexistante de `locateLatestTranscriptDir`).
 * @param {RunState|null|undefined} state
 * @param {PhaseState} phase
 * @returns {{tokens:number, cost:number}|null}
 */
function estimateTokensFallback(state, phase) {
  if (!phase || !phase.startedAt) return null
  try {
    const tt = require('./token-telemetry.js')
    if (typeof tt.sumUsageIncremental !== 'function') return null
    const dir = resolveTranscriptDir()
    if (!dir) return null
    if (state) state.telemetryOffsets = state.telemetryOffsets || {}
    const offsets = state ? state.telemetryOffsets : {}
    const usage = tt.sumUsageIncremental(dir, offsets, phase.startedAt)
    if (!usage) return null
    const totalTokens = Math.round((usage.totalInput ?? 0) + (usage.output ?? 0))
    if (!(totalTokens > 0)) return null
    return { tokens: totalTokens, cost: usage.realCostUsd ?? 0 }
  } catch {
    return null
  }
}

/**
 * Résout tokens/cost effectifs pour une phase : --tokens explicite (source
 * 'reported') sinon fallback transcript (source 'estimated') sinon aucun (null).
 * Si aucune mesure n'est disponible, logge un warning visible (console + run.log
 * event 'telemetry.missing') pour que l'absence ne soit plus silencieuse.
 * @param {string} runId
 * @param {string} phaseId
 * @param {PhaseState} phase
 * @param {number|null} tokens   --tokens explicite (ou null)
 * @param {number|null} cost     --cost explicite (ou null)
 * @param {RunState} [state]     état du run — avance state.telemetryOffsets (par fichier transcript) quand l'estimation transcript est utilisée
 * @param {'partial'|null} [declaredSource] Mesure FINALE L3 (défaut 4) — usage partiellement lisible
 * @returns {{tokens:number|null, cost:number|null, source:'reported'|'partial'|'estimated'|null}}
 */
function resolveTelemetry(runId, phaseId, phase, tokens, cost, state, declaredSource = null) {
  if (tokens != null) {
    return { tokens, cost: cost ?? null, source: declaredSource === 'partial' ? 'partial' : 'reported' }
  }
  const est = estimateTokensFallback(state, phase)
  if (est) {
    return { tokens: est.tokens, cost: cost != null ? cost : est.cost, source: 'estimated' }
  }
  const msg = `Aucune télémétrie tokens pour la phase '${phaseId}' (ni --tokens, ni fallback transcript)`
  process.stderr.write(`[telemetry] ⚠ ${msg}\n`)
  runLog(runId, 'warn', 'telemetry.missing', { phaseId })
  return { tokens: null, cost: cost ?? null, source: null }
}

// ── Détection de dépendances circulaires (DFS) ────────────────────────────────

function detectCycles(phases) {
  const graph = {}
  for (const p of phases) graph[p.id] = p.depends || []
  const visited = new Set(), recStack = new Set()
  function dfs(id) {
    visited.add(id); recStack.add(id)
    for (const dep of (graph[id] || [])) {
      if (!visited.has(dep) && dfs(dep)) return true
      if (recStack.has(dep)) return true
    }
    recStack.delete(id)
    return false
  }
  for (const p of phases) {
    if (!visited.has(p.id) && dfs(p.id)) return true
  }
  return false
}

// ── File lock (évite les race conditions sur state.json) ─────────────────────
//
// R-CORE-01/02 (revue de robustesse 2026-10-12) — verrou `runs/<id>.lock` à propriétaire
// (state-lock.js : `{pid, host, token, at}`). Volé UNIQUEMENT si le pid détenteur est mort (jamais
// sur la seule mtime : un `done` lent mais vivant n'est plus dépossédé), ou s'il date d'avant le
// démarrage de la machine (pid réutilisé). Libéré seulement par son propriétaire (même jeton).
// CLI : attente bornée (RUN_LOCK_WAIT_MS) ; en processus (plan de contrôle) : une seule tentative.

const stateLock = require('./state-lock.js')
const atomicJson = require('./lib/atomic-json.js')
const RUN_LOCK_WAIT_MS = 3000
/** @type {Map<string, {release():void, token:string}>} verrous tenus par CE processus */
const HELD_LOCKS = new Map()
const IS_CLI = require.main === module

function runLockBase(runId) { return join(RUNS_DIR, runId) } // verrou : `${base}.lock`

/** Verrou périmé que state-lock ne sait pas reconnaître : laissé par CE processus, ou antérieur au boot. */
function dropUnownedLock(runId) {
  const lp = stateLock.lockPathFor(runLockBase(runId))
  let raw, st
  try { raw = readFileSync(lp, 'utf8'); st = require('fs').statSync(lp) } catch { return }
  let o = null
  try { o = JSON.parse(raw) } catch { o = /^\d+$/.test(raw.trim()) ? { pid: Number(raw.trim()) } : null }
  const at = o && typeof o.at === 'number' ? o.at : st.mtimeMs
  const bootAt = Date.now() - require('os').uptime() * 1000
  // Plan de contrôle : une commande interrompue par process.exit (harnais) a laissé SON verrou.
  const leakedHere = o && o.pid === process.pid && (!o.host || o.host === require('os').hostname()) && !HELD_LOCKS.has(runId)
  if (!leakedHere && at >= bootAt - 60_000) return
  try { if (readFileSync(lp, 'utf8') === raw) require('fs').unlinkSync(lp) } catch { /* déjà libéré */ }
}

/** @param {string} runId @param {{wait?: boolean}} [opts] @returns {boolean} */
function acquireLock(runId, opts = {}) {
  validateRunId(runId)
  if (HELD_LOCKS.has(runId)) return false // non réentrant (comme avant)
  dropUnownedLock(runId)
  const base = runLockBase(runId)
  let l = null
  if (IS_CLI && opts.wait !== false) {
    try { l = stateLock.lockSync(base, { waitMs: RUN_LOCK_WAIT_MS }) } catch (e) { if (!e || e.code !== 'ELOCKTIMEOUT') throw e }
  } else {
    l = stateLock.tryLock(base)
  }
  if (!l) return false
  HELD_LOCKS.set(runId, l)
  return true
}

function releaseLock(runId) {
  const l = HELD_LOCKS.get(runId)
  if (!l) return
  HELD_LOCKS.delete(runId)
  try { l.release() } catch { /* verrou déjà repris */ }
}
// process.exit() au milieu d'une commande CLI : le verrou est rendu (sinon il attendrait la mort du pid).
process.on('exit', () => { for (const id of [...HELD_LOCKS.keys()]) releaseLock(id); if (IS_CLI) flushAfterUnlock() })

// ── Propriétaire d'une phase en cours (R-CORE-03/04) ─────────────────────────
//
// `start` enregistre le processus qui EXÉCUTE la phase : `ADA_RUN_OWNER_PID` s'il est fourni,
// sinon le parent de run.js en remontant les shells intermédiaires (`ada run`, plan de contrôle,
// session Claude Code qui lance `node run.js start` via son outil Bash). Sa date de démarrage
// (`ps -o lstart`) détecte un pid réutilisé. Propriétaire mort ⇒ phase « orpheline » : `next`
// la remet en `retrying` (bornée par maxRetries), `start` accepte de la reprendre.
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'tcsh', 'csh'])

// `ps` (lib/process-identity.js) : ≈ 200 ms par appel dans le plan de contrôle (R-PERF-01).
const procId = require('./lib/process-identity.js')
const processInfo = procId.processInfo

function resolveRunOwner(env = process.env) {
  const declared = Number(env.ADA_RUN_OWNER_PID)
  // R-PERF-01 — propriétaire déclaré AVEC sa date de démarrage (plan de contrôle, cf.
  // procId.ownerEnv) : identité complète sans `ps` sur le chemin chaud de `start`.
  const declaredStart = typeof env.ADA_RUN_OWNER_START === 'string' ? env.ADA_RUN_OWNER_START : ''
  if (Number.isInteger(declared) && declared > 0 && procId.LSTART_RE.test(declaredStart)) {
    return { pid: declared, start: declaredStart, host: require('os').hostname(), declared: true }
  }
  let pid = Number.isInteger(declared) && declared > 0 ? declared : process.ppid
  let info = processInfo(pid)
  for (let i = 0; i < 4 && !(declared > 0) && info && info.ppid > 1; i++) {
    const name = require('path').basename(info.comm).replace(/^-/, '')
    if (!SHELLS.has(name)) break
    pid = info.ppid
    info = processInfo(pid)
  }
  return { pid, start: info ? info.start : null, host: require('os').hostname(), declared: declared > 0 }
}

/**
 * 'alive' | 'dead' | 'unknown' (aucun propriétaire enregistré, autre machine, ou identité
 * indécidable). `start` refuse sur 'alive' ET 'unknown' ; seul 'dead' autorise la reprise.
 */
function phaseOwnerStatus(phase) {
  const o = phase && phase.owner
  if (!o || !Number.isInteger(o.pid)) return 'unknown'
  if (o.host && o.host !== require('os').hostname()) return 'unknown'
  if (!atomicJson.pidAlive(o.pid)) return 'dead'
  // R-PERF-01 — propriétaire = CE processus (plan de contrôle) dont l'identité est déjà connue :
  // comparaison directe, sans `ps` (run.next appelle sweepOrphans à chaque itération).
  // CR1-CORE-04 — comparaison indépendante du fuseau (`sameStart` : dates UTC v2 seulement) ;
  // indécidable (null, dont l'ancien format sans suffixe — CR2-CORE-03) ⇒ jamais « mort ».
  // CR3-CORE-03 — indécidable (pas de `start`, `ps` indisponible, sameStart null) ⇒ 'unknown',
  // pas 'alive' : même refus, mais `start` indique la sortie (`reset-status`).
  const self = o.pid === process.pid ? procId.selfStart() : null
  const same = !o.start ? null : self ? procId.sameStart(o.start, self) : (info => info ? procId.sameStart(o.start, info.start) : null)(processInfo(o.pid))
  if (same === false) return 'dead' // pid réutilisé par un autre processus
  return same === true ? 'alive' : 'unknown'
}

/** Code de sortie de `start` sur une phase déjà exécutée par un propriétaire vivant (R-CORE-04). */
const EXIT_ALREADY_RUNNING = require('./lib/run-protocol.js').EXIT_CODES.alreadyRunning
function ts()  { return new Date().toISOString() }
function pad2(n) { return String(n).padStart(2, '0') }
/**
 * Mesure L2 (2026-10-09) — l'id à la minute (`<pipeline>-<slug>-AAAAMMJJ-HHMM`) entrait en
 * collision (même tâche relancée dans la minute ⇒ state.json écrasé, journal budget
 * ambigu). Id = `<pipeline>-<slug>-AAAAMMJJ-HHMMSS-<4 car. aléatoires>`, borné à 60
 * caractères (SAFE_RUN_ID_RE) en raccourcissant le slug ; unicité garantie par claimRunDir.
 */
function makeRunId(pipeline, name, { now = new Date() } = {}) {
  const d = now
  const stamp = `${d.getFullYear()}${pad2(d.getMonth()+1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  const rand = require('crypto').randomBytes(4).toString('hex').replace(/[^a-z0-9]/g, '').slice(0, 4).padEnd(4, '0')
  const suffix = `${stamp}-${rand}`
  const room = 60 - suffix.length - 1 - String(pipeline).length - 1
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, Math.max(0, Math.min(30, room))).replace(/^-+|-+$/g, '')
  return slug ? `${pipeline}-${slug}-${suffix}` : `${pipeline}-${suffix}`
}
const runId = makeRunId

/** Réserve atomiquement `<runsDir>/<id>` (mkdir non récursif) ; false si l'id existe déjà. */
function claimRunDir(runsDir, id) {
  require('fs').mkdirSync(runsDir, { recursive: true })
  try { require('fs').mkdirSync(join(runsDir, id)); return true } catch (e) {
    if (e && e.code === 'EEXIST') return false
    throw e
  }
}

const SAFE_RUN_ID_RE = /^[a-z0-9][a-z0-9-]{2,59}$/

function validateRunId(id) {
  if (!SAFE_RUN_ID_RE.test(id)) { console.error(`Invalid runId: "${id}"`); process.exit(1) }
}

function statePath(id) { return join(RUNS_DIR, id, 'state.json') }

function loadState(id) {
  validateRunId(id)
  const p = statePath(id)
  if (!existsSync(p)) { console.error(`Run not found: ${id}`); process.exit(1) }
  // R-CORE-05 — lecture tolérante : principal illisible ⇒ miroir `.bak` (dernier état écrit),
  // sinon message clair (jamais de SyntaxError brute).
  const r = atomicJson.readJsonTolerant(p)
  if (r.status === 'corrupt') {
    console.error(`state.json illisible pour le run '${id}' (${p}) : ${r.error}\n  Aucune copie valide (${p}.bak). Restaurer le fichier, ou abandonner le run.`)
    process.exit(1)
  }
  const state = r.data
  if (r.status === 'recovered') {
    process.stderr.write(`[run] ${p} illisible (${r.error}) — état repris depuis ${p}.bak\n`)
    restoreStateFromBackup(id, p)
  }
  // B14 — state.json corrompu/incomplet : erreur claire, pas de corruption silencieuse.
  const stateErrors = validateRunState(state)
  if (stateErrors.length) {
    console.error(`state.json invalide pour le run '${id}' (${p}) :\n  ${stateErrors.join('\n  ')}`)
    process.exit(1)
  }
  return state
}

/** Réécrit le principal depuis le miroir, sous le verrou du run (tenu, ou pris sans attente). */
function restoreStateFromBackup(id, p) {
  const held = HELD_LOCKS.has(id)
  if (!held && !acquireLock(id, { wait: false })) return // un détenteur réécrira l'état
  try {
    const again = atomicJson.readJsonTolerant(p)
    if (again.status === 'recovered') atomicJson.writeJsonAtomic(p, again.data, { backup: false })
  } catch { /* best-effort : la lecture continue depuis le miroir */ } finally {
    if (!held) releaseLock(id)
  }
}

/** R-CORE-05 — tmp unique + fsync + rename, puis miroir `state.json.bak`. */
function saveState(state) {
  atomicJson.writeJsonAtomic(statePath(state.id), state, { backup: 'mirror' })
}

/**
 * B03 — SOURCE UNIQUE de « dépendance satisfaite » (start, next, analyzeTopology).
 * Une dépendance est satisfaite si la phase est completed OU skipped.
 */
function isDepSatisfied(state, depId, seen = new Set()) {
  const st = state.phases?.[depId]?.status
  // M2 — une phase `snapshot` terminée ne satisfait ses dépendantes que si le
  // manifeste noyau existe et vérifie (contrôle rapide taille + mtime ; le sha256
  // complet est recalculé au `done` et avant toute restauration).
  if (st === 'completed' && state.phases[depId].snapshot === true) {
    return pgSnapshot.verifyManifest(compensation.snapshotDir(RUNS_DIR, state.id)).ok
  }
  if (st === 'skipped') {
    // Mesure L3 (défaut 5) — une phase SAUTÉE par flag (`skipIf`, ex. `apply` en --dry-run)
    // ne satisfait ses dépendantes que lorsque SES propres dépendances sont satisfaites :
    // sinon `verify` (dépend d'`apply`) partait en parallèle de `safety` dès l'init.
    // `skippedDepends` est posé à l'init ; absent (run antérieur, skip manuel) ⇒ satisfait.
    const deps = state.phases[depId].skippedDepends
    if (!Array.isArray(deps) || !deps.length) return true
    if (seen.has(depId)) return true
    seen.add(depId)
    return deps.every(d => state.phases?.[d] && isDepSatisfied(state, d, seen))
  }
  return st === 'completed'
}

/**
 * B03/B07 — une phase est prête si elle est `pending`, ou `retrying` dont le délai
 * `retryAt` est écoulé, et que toutes ses dépendances sont satisfaites.
 */
function isPhaseReady(state, phaseDef, now = Date.now()) {
  const ph = state.phases?.[phaseDef.id]
  if (!ph) return false
  if (ph.status === 'retrying') {
    if (ph.retryAt && new Date(ph.retryAt).getTime() > now) return false
  } else if (ph.status !== 'pending') {
    return false
  }
  return (phaseDef.depends || []).every(dep => state.phases?.[dep] && isDepSatisfied(state, dep))
}

let _pipelineCache = null
let _pipelineMtime = 0

// C08 — pipeline intégré `solo` (1 phase) : `ada run` en mode solo crée un VRAI run avec
// l'agent/tier du classifieur (--agent/--tier à l'init). Non listé dans pipelines.json.
// Lot T — maxRetries 3 (comme toute phase sans effet de bord) : avec le backoff du lot E, une panne
// fournisseur de 120 s n'est couverte qu'à partir de 3 relances (99 %, 0 % avec 1 ou 2). Seuls les
// échecs rejouables sont remis avec --retry (Nest : `retryable`, exécuteur noyau : `retryable !== false`).
const BUILTIN_PIPELINES = {
  solo: {
    description: 'Tâche solo — 1 agent, 1 phase (ada run, mode solo)',
    phases: [
      { id: 'solo', label: 'Tâche solo', agent: 'agent-coder', tier: 2, required: true, maxRetries: 3, depends: [], stopOnFailure: true },
    ],
  },
}

function loadPipeline(name) {
  if (BUILTIN_PIPELINES[name]) return BUILTIN_PIPELINES[name]
  if (!existsSync(PIPELINE_FILE)) { console.error('pipelines.json not found'); process.exit(1) }
  try {
    const mtime = require('fs').statSync(PIPELINE_FILE).mtimeMs
    if (_pipelineCache === null || mtime !== _pipelineMtime) {
      _pipelineCache = readJson(PIPELINE_FILE)
      _pipelineMtime = mtime
      const errors = validatePipelines(_pipelineCache)
      if (errors.length) {
        appendLog(join(LOGS_DIR, 'schema-errors.log'), `${ts()} pipelines.json: ${errors.join(', ')}\n`)
      }
    }
  } catch {
    if (!_pipelineCache) _pipelineCache = readJson(PIPELINE_FILE)
  }
  if (!_pipelineCache[name]) { console.error(`Pipeline not found: ${name}`); process.exit(1) }
  return _pipelineCache[name]
}

// ── Couleurs terminal ─────────────────────────────────────────────────────────

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m',
  cyan: '\x1b[36m', gray: '\x1b[90m', blue: '\x1b[34m'
}
const ok   = msg => console.log(`${C.green}✓${C.reset} ${msg}`)
const fail = msg => console.log(`${C.red}✗${C.reset} ${msg}`)
const info = msg => console.log(`${C.cyan}→${C.reset} ${msg}`)
const warn = msg => console.log(`${C.yellow}⚠${C.reset}  ${msg}`)

// ── Affichage status ──────────────────────────────────────────────────────────

const STATUS_ICONS = {
  pending:   `${C.gray}○${C.reset}`,
  running:   `${C.blue}●${C.reset}`,
  completed: `${C.green}✓${C.reset}`,
  failed:    `${C.red}✗${C.reset}`,
  skipped:   `${C.yellow}–${C.reset}`,
  retrying:   `${C.yellow}↺${C.reset}`,
  rolled_back: `${C.yellow}↩${C.reset}`,
  // E12 — compensation
  dormant:           `${C.gray}◌${C.reset}`,
  awaiting_approval: `${C.yellow}⏸${C.reset}`,
  needs_decision:    `${C.red}?${C.reset}`,
  compensated:       `${C.yellow}↩${C.reset}`,
}

function printStatus(state) {
  const elapsed = state.completedAt
    ? Math.round((new Date(state.completedAt) - new Date(state.startedAt)) / 1000)
    : Math.round((Date.now() - new Date(state.startedAt)) / 1000)

  console.log('')
  console.log(`${C.bold}Run: ${state.id}${C.reset}`)
  console.log(`${C.bold}Feature: ${state.args.name}${C.reset}  [${state.status.toUpperCase()}]  ${elapsed}s`)
  console.log(`Pipeline: ${state.pipeline}  Backend: ${state.args.backend || 'nestjs'}`)
  if (state.totalTokens != null || state.totalCost != null) {
    const tokStr  = state.totalTokens != null ? `${state.totalTokens} tokens` : ''
    const costStr = state.totalCost   != null ? `$${state.totalCost.toFixed(4)}` : ''
    console.log(`Tokens/Cost: ${[tokStr, costStr].filter(Boolean).join('  ')}`)
  }
  console.log('')

  const phases = state.pipeline === 'feature'
    ? loadPipeline('feature').phases
    : Object.keys(state.phases).map(id => ({ id, label: id }))

  for (const phase of phases) {
    const p = state.phases[phase.id] || { status: 'pending' }
    const icon = STATUS_ICONS[p.status] || STATUS_ICONS.pending
    const agent = p.agent ? ` ${C.gray}[${p.agent}]${C.reset}` : ''
    const retries = p.retries > 0 ? ` ${C.yellow}(retry ${p.retries})${C.reset}` : ''
    const duration = p.completedAt && p.startedAt ? ` ${C.gray}${Math.round((new Date(p.completedAt) - new Date(p.startedAt)) / 1000)}s${C.reset}` : ''
    console.log(`  ${icon} ${phase.label || phase.id}${agent}${retries}${duration}`)
    if (p.status === 'failed' && p.error) {
      console.log(`     ${C.red}↳ ${p.error.slice(0, 100)}${C.reset}`)
    }
    if (p.status === 'completed' && p.summary) {
      console.log(`     ${C.gray}↳ ${p.summary.slice(0, 100)}${C.reset}`)
    }
  }
  console.log('')

  if (state.status === 'completed') ok(`Feature '${state.args.name}' terminée avec succès`)
  else if (state.status === 'failed') fail(`Bloqué en phase '${state.blockedAt}'`)
  else if (state.status === 'running') info(`Phase active: ${state.activePhase}`)
}

// ── Commandes ─────────────────────────────────────────────────────────────────

function cmdInit(args) {
  const [pipeline, name, ...rawFlags] = args
  // Mesure L3 (défaut 2) — description de la tâche (`--desc <texte>`), conservée dans l'état :
  // transmise à chaque phase et utilisée pour détecter le domaine du livrable (défaut 4).
  let description = null
  let projectDir = null
  let adaptive = false
  const flags = []
  for (let i = 0; i < rawFlags.length; i++) {
    if (rawFlags[i] === '--desc') { description = rawFlags[i + 1] ?? null; i++; continue }
    if (typeof rawFlags[i] === 'string' && rawFlags[i].startsWith('--desc=')) { description = rawFlags[i].slice(7); continue }
    // RM1 (défaut 4) — projet du run : source de la base CIBLE (target-db.js), jamais la DATABASE_URL ambiante.
    if (rawFlags[i] === '--project-dir') { projectDir = rawFlags[i + 1] ?? ''; i++; continue }
    // D-5 (ADR-033) — topologie adaptative EXPÉRIMENTALE, opt-in pour CE run seulement.
    if (rawFlags[i] === '--adaptive') { adaptive = true; continue }
    flags.push(rawFlags[i])
  }
  if (!pipeline || !name) {
    console.error('Usage: run.js init <pipeline> <feature-name> [flags]')
    process.exit(1)
  }
  if (projectDir != null) {
    let okDir = false
    try { okDir = isAbsolute(projectDir) && require('fs').statSync(projectDir).isDirectory() } catch {}
    if (!okDir) { console.error(`--project-dir invalide (chemin absolu d'un répertoire existant attendu) : "${projectDir}"`); process.exit(1) }
  }

  const pipelineDef = loadPipeline(pipeline)

  // B14 — validation du schéma À L'INIT : un pipeline invalide échoue explicitement
  // (avant, les erreurs n'étaient que journalisées dans schema-errors.log).
  {
    const schemaErrors = validatePipelines({ [pipeline]: pipelineDef })
    if (schemaErrors.length) {
      console.error(`Pipeline '${pipeline}' invalide (schéma) :\n  ${schemaErrors.join('\n  ')}`)
      process.exit(1)
    }
  }

  // Validation : détecter les dépendances circulaires
  if (detectCycles(pipelineDef.phases)) {
    console.error('Pipeline corrompu : dépendances circulaires détectées dans pipelines.json')
    process.exit(1)
  }

  // Mesure L2 — id unique : jamais un run existant écrasé (3 tentatives, puis refus explicite).
  let id = null
  for (let attempt = 0; attempt < 3 && !id; attempt++) {
    const candidate = runId(pipeline, name)
    validateRunId(candidate)
    if (claimRunDir(RUNS_DIR, candidate)) id = candidate
  }
  if (!id) {
    console.error(`run.js init : l'identifiant de run existe déjà (${pipeline}/${name}) — refus d'écraser un run existant`)
    process.exit(1)
  }

  // Capture git state — lecture des fichiers .git (mesure L4 : deux `git`
  // synchrones coûtaient ~400 ms par run.init dans le control-server).
  let commitHash = null, branch = null
  try {
    ({ commitHash, branch } = require('./git-head.js').headInfo(process.cwd()))
  } catch {}

  // D29 — premier run d'un projet jamais seedé : priors Thompson amorcés depuis
  // son historique git (idempotent, marqueur seeded-from-git dans router-state).
  try {
    const seeded = require('./router.js').ensureSeededFromGit(process.cwd())
    if (seeded.status === 'seeded') process.stderr.write(`[router] priors amorcés depuis git (${seeded.signals} signaux, ${seeded.root})\n`)
  } catch (e) {
    require('./logger').warn('router', 'seed git automatique échoué', { error: e?.message })
  }

  const state = {
    id,
    pipeline,
    status: 'initialized',
    startedAt: ts(),
    completedAt: null,
    blockedAt: null,
    activePhase: null,
    commitHash,
    branch,
    totalTokens: 0,
    totalCost: 0,
    loopIteration: 0,
    args: {
      name,
      backend: (() => {
        const BACKEND_ALLOWLIST = new Set(['nestjs', 'drf'])
        const raw = flags.includes('--backend')
          ? flags[flags.indexOf('--backend') + 1]
          : flags.find(f => f.startsWith('--backend='))?.split('=')[1]
        if (raw && BACKEND_ALLOWLIST.has(raw)) return raw
        if (raw) {
          process.stderr.write(`[run] --backend "${raw}" inconnu — détection auto. Valeurs : ${[...BACKEND_ALLOWLIST].join(', ')}\n`)
        }
        // B1 — pas de --backend : détecter la stack RÉELLE du projet (nest-cli.json,
        // manage.py, deps) au lieu de supposer nestjs. La stack n'est jamais un
        // choix probabiliste : déclarée > détectée > défaut documenté 'nestjs'.
        try {
          const { detectProjectStack } = require('./router.js')
          const detected = typeof detectProjectStack === 'function'
            ? detectProjectStack(['nestjs', 'drf'], projectDir || process.cwd())
            : null
          if (detected) return detected
        } catch {}
        return 'nestjs'
      })(),
      ...(typeof description === 'string' && description.trim() ? { description: description.trim().slice(0, 4000) } : {}),
      ...(projectDir ? { projectDir } : {}),
      ...(adaptive ? { adaptive: true } : {}),
      apiOnly: flags.includes('--api-only'),
      noDeploy: flags.includes('--no-deploy'),
      flags
    },
    // Mesure FINALE L3 (défaut 5) — table tier → modèle figée pour tout le run.
    engineModels: snapshotEngineModels(),
    phases: {}
  }

  // Initialiser toutes les phases à 'pending'
  for (const phase of pipelineDef.phases) {
    const shouldSkip = phase.skipIf?.some(flag => flags.includes(flag))
    // A0 — routing adaptatif Thompson activé pour les phases multi-candidats (sinon statique)
    const sel = selectAgentForPhase(phase, state)
    state.phases[phase.id] = {
      // E12 — une phase de compensation naît `dormant` : JAMAIS prête à l'init.
      status: shouldSkip ? 'skipped' : compensation.initialStatus(pipelineDef, phase.id),
      agent: sel.agent,
      agentSource: sel.source,
      required: phase.required,
      maxRetries: phase.maxRetries,
      retries: 0,
      startedAt: null,
      completedAt: null,
      summary: null,
      error: null
    }
    // M2 — phase productrice du snapshot : `done` et readiness des dépendantes exigent le manifeste.
    if (phase.snapshot === true) state.phases[phase.id].snapshot = true
    // L4 B04 — phase de restauration : `done` exige un manifeste de résultat réussi.
    if (phase.restore === true) state.phases[phase.id].restore = true
    if (sel.source === 'router') {
      runLog(id, 'info', 'router.select', { phaseId: phase.id, agent: sel.agent, confidence: sel.confidence, reason: sel.reason })
    }
    if (shouldSkip) state.phases[phase.id].skipReason = `flag ${phase.skipIf.find(f => flags.includes(f))}`
    // Mesure L3 (défaut 5) — dépendances de la phase sautée : ses dépendantes les attendent.
    if (shouldSkip && Array.isArray(phase.depends) && phase.depends.length) state.phases[phase.id].skippedDepends = [...phase.depends]
  }

  // C08 — pipeline solo : l'agent et le tier viennent du classifieur (--agent / --tier).
  if (pipeline === 'solo') {
    const optVal = (n) => {
      const i = flags.indexOf(n)
      return i >= 0 ? flags[i + 1] : flags.find(f => f.startsWith(n + '='))?.split('=')[1]
    }
    const agentArg = optVal('--agent')
    const tierArg = parseInt(optVal('--tier'), 10)
    if (agentArg && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agentArg)) {
      console.error(`--agent invalide : "${agentArg}"`); process.exit(1)
    }
    if (agentArg) { state.phases.solo.agent = agentArg; state.phases.solo.agentSource = 'classifier' }
    if (tierArg >= 1 && tierArg <= 3) state.phases.solo.tierOverride = tierArg
  }

  // E12 — répertoire des snapshots (seulement créé, jamais vidé)
  if (compensation.compensationPhaseIds(pipelineDef).size > 0) {
    try { pgSnapshot.ensureSnapshotDir(compensation.snapshotDir(RUNS_DIR, id)) } catch {}
  }

  saveState(state)
  emitIPC('run.started', { runId: id, pipeline, name: state.args.name })
  runLog(id, 'info', 'run.started', { pipeline, phases: Object.keys(state.phases) })
  ok(`Run initialisé : ${id}`)
  console.log(`  Pipeline : ${pipeline}`)
  console.log(`  Feature  : ${name}`)
  console.log(`  Backend  : ${state.args.backend}`)
  if (commitHash) console.log(`  Commit   : ${commitHash}${branch ? ` (${branch})` : ''}`)
  console.log(`  État     : ${join(RUNS_DIR, id, 'state.json')}`)
  console.log('')
  console.log(`Prochaine phase : ${C.bold}${pipelineDef.phases[0].id}${C.reset}`)
  console.log(`  node run.js start ${id} ${pipelineDef.phases[0].id}`)

  // Topologie initiale
  const topoInit = analyzeTopology(state, pipelineDef)
  if (topoInit.topology === 'parallel_mesh' && topoInit.parallelizable.length >= 2) {
    console.log('')
    console.log(`${C.cyan}⚡ PARALLEL_MESH${C.reset} — ${topoInit.parallelizable.length} phases parallélisables dès le départ (${topoInit.ratio}%)`)
    console.log(`Lancer simultanément : ${topoInit.parallelizable.join(', ')}`)
  }

  process.stdout.write(`RUN_ID:${id}\n`)
  appendAudit('run.init', id, 'pipeline=' + pipeline)
  return id
}

async function cmdStart(args) {
  const [id, phaseId] = args
  if (!id || !phaseId) { console.error('Usage: run.js start <runId> <phaseId>'); process.exit(1) }

  // Acquérir le lock AVANT de lire l'état pour éviter le TOCTOU entre lecture et écriture
  if (!acquireLock(id)) {
    warn(`Run '${id}' est verrouillé par un autre processus — réessayer dans quelques secondes`)
    process.exit(1)
  }

  const state = loadState(id)
  const phase = state.phases[phaseId]
  if (!phase) { releaseLock(id); console.error(`Phase not found: ${phaseId}`); process.exit(1) }
  // R-CORE-04 — jamais deux exécutions d'une même phase : refus (code 3) tant que le propriétaire
  // vit (ou n'est pas vérifiable) ; reprise seulement si son processus est mort (R-CORE-03).
  let reclaimed = false
  if (phase.status === 'running') {
    const owner = phaseOwnerStatus(phase)
    if (owner !== 'dead' || process.env.ADA_CORE_PACKAGED === '1') {
      releaseLock(id)
      fail(`Phase '${phaseId}' déjà en cours (propriétaire ${phase.owner ? `pid ${phase.owner.pid}` : 'non enregistré'}${owner === 'alive' ? ', vivant' : ', non vérifiable'}) — démarrage refusé`)
      if (owner === 'unknown') console.log(`  Si aucun processus ne l'exécute : node run.js reset-status ${id} ${phaseId}`)
      process.exit(EXIT_ALREADY_RUNNING)
    }
    warn(`Phase '${phaseId}' : propriétaire mort (pid ${phase.owner.pid}) — reprise de la phase`)
    reclaimed = true
  }
  if (phase.status === 'completed') { releaseLock(id); warn(`Phase '${phaseId}' est déjà terminée`); return }
  // E12 — une compensation ne démarre JAMAIS sans approbation humaine.
  if (['dormant', 'awaiting_approval', 'needs_decision'].includes(phase.status)) {
    releaseLock(id)
    fail(`Phase de compensation '${phaseId}' non approuvée (statut ${phase.status}) — démarrage refusé`)
    console.log(`  Approuver : node run.js compensation ${id} ${phaseId} approve`)
    process.exit(1)
  }
  // RM1 — restauration : exécutée PAR LE NOYAU, jamais démarrée pour un agent (sous le
  // sandbox Codex, pg_restore ne joint pas PostgreSQL ; la restauration doit être déterministe).
  if (isRestorePhase(state, phaseId)) {
    releaseLock(id)
    fail(`Phase '${phaseId}' exécutée par le noyau (restauration) — démarrage par un agent refusé`)
    console.log(`  Approuver (le noyau restaure) : node run.js compensation ${id} ${phaseId} approve`)
    console.log(`  Relancer après un échec       : node run.js snapshot-restore ${id}`)
    process.exit(1)
  }
  // M1 — jamais une compensation pendant que la phase compensée est exécutable / en cours.
  const blockingStatus = compensation.compensatedPhaseBlocking(state, phaseId)
  if (blockingStatus) {
    releaseLock(id)
    fail(`Compensation '${phaseId}' refusée : la phase compensée '${phase.compensationFor}' est '${blockingStatus}'`)
    process.exit(1)
  }

  // Vérifier les dépendances (sauf pour un retry — elles ont déjà été vérifiées)
  const pipelineDef = loadPipeline(state.pipeline)
  const phaseDef = pipelineDef.phases.find(p => p.id === phaseId)
  if (phaseDef?.depends?.length && phase.status !== 'retrying' && !reclaimed) {
    for (const dep of phaseDef.depends) {
      const depState = state.phases[dep]
      if (depState && !isDepSatisfied(state, dep)) {
        releaseLock(id)
        fail(`Dépendance non satisfaite : '${dep}' est '${depState.status}'`)
        console.log(`  Terminez d'abord : node run.js done ${id} ${dep} "<summary>"`)
        process.exit(1)
      }
    }
  }

  // E02 — un plafond déjà dépassé (run / jour / session) bloque le démarrage de phase
  // quand l'action configurée est `stop` (défaut). `warn`/`downgrade` ne bloquent pas ici.
  try {
    const bcfg = budgetGuard.loadBudgetConfig()
    const bres = budgetGuard.checkBudget(id, 0, state.totalCost ?? 0, bcfg, {
      todayCost:   budgetGuard.getDailyCost(),
      sessionCost: budgetGuard.getSessionCost(budgetGuard.currentSessionId() || id),
    })
    if (bres.action === 'stop') {
      releaseLock(id)
      fail(`Budget dépassé — démarrage refusé : ${bres.message}`)
      console.log('  Relever le plafond dans ~/.ada.json (budget.perRun|perDay|perSession) ou passer onExceed à "warn".')
      process.exit(1)
    }
    // Vérif. réelle 2026-10-09 — plafond perRun PRÉVENTIF : le cumul déjà dépensé d'un run neuf
    // vaut 0, donc perRun ne refusait jamais avant lancement. Refus si dépensé + coût ESTIMÉ de la
    // phase (C11, même estimation que `next --json`) dépasse perRun et que l'action run est `stop`.
    const runAction = bcfg.onExceedRun ?? bcfg.onExceed
    if (bcfg.perRun > 0 && runAction === 'stop') {
      const est = estimatePhase({ id: phaseId, agent: phase.agent, tier: phase.tierOverride ?? phase.tier ?? phaseDef?.tier ?? 2 }, state)
      const spent = state.totalCost ?? 0
      const estCost = Number(est && est.cost)
      if (!Number.isFinite(estCost)) throw new Error('estimation de coût indisponible')
      if (spent + estCost > bcfg.perRun) {
        releaseLock(id)
        fail(`Budget run insuffisant — démarrage refusé : coût estimé $${estCost.toFixed(4)} (+ $${spent.toFixed(4)} déjà dépensé) > plafond perRun $${bcfg.perRun} (estimation ${est.basis})`)
        console.log('  Relever budget.perRun dans ~/.ada.json, ou passer onExceedRun à "warn" pour un contrôle après phase seulement.')
        process.exit(1)
      }
    }
  } catch (e) {
    if (e && e.code === 'ERR_PROCESS_EXIT') throw e
    // M7 — fail-closed : un pré-check illisible ne doit pas laisser passer un run (défaut onExceed = stop).
    try { require('./logger').warn('budget', 'pré-check budget au start en échec — démarrage refusé', { phaseId, error: e?.message }) } catch { /* log best-effort */ }
    releaseLock(id)
    fail(`Pré-check budget en échec — démarrage refusé (fail-closed) : ${e?.message || e}`)
    process.exit(1)
  }

  phase.status = 'running'
  phase.startedAt = ts()
  // R-CORE-03 — propriétaire vérifiable ; R-CORE-16 — identité de tentative persistée dès le start
  // (done/fail la reprennent par défaut : un done rejoué après crash ne recompte pas le coût).
  const owner = resolveRunOwner()
  phase.owner = owner
  phase.ownerPid = owner.pid
  phase.attemptId = `k${Date.now().toString(36)}-${require('crypto').randomBytes(6).toString('hex')}`
  state.status = 'running'
  state.activePhase = phaseId

  // ── F2 — Adaptive Context Window (ACW) ─────────────────────────────────────
  // A1 : un SEUL pipeline de retrieval — bank.smartRetrieve (expand→RRF→MMR→graph-boost).
  // Auparavant run.js ré-implémentait ce pipeline (smartSearch inline) APRÈS bank.retrieve()
  // → double exécution sur les mêmes données. Supprimé : on délègue au bank, source unique.
  try {
    if (existsSync(BANK_FILE)) {
      const bank = require(BANK_FILE)
      if (typeof bank.smartRetrieve === 'function' || typeof bank.retrieve === 'function') {
        const taskDescription = phaseDef?.label || phaseId
        const _acwStart = Date.now()
        const rawTrajectories = (typeof bank.smartRetrieve === 'function'
          ? bank.smartRetrieve(taskDescription, { limit: 8, phase: phaseId })
          : bank.retrieve(taskDescription, { limit: 8 })) || []
        if (Date.now() - _acwStart > 2000) {
          process.stderr.write(`[acw] retrieval lent (${Date.now() - _acwStart}ms) — skip injection\n`)
          throw new Error('ACW_TIMEOUT')
        }
        const filtered = (Array.isArray(rawTrajectories) ? rawTrajectories : [])
          .filter(t => t.verdict === 'success')
          .slice(0, 5)

        let lesson = ''
        try {
          const ml = require('./micro-lessons.js')
          if (typeof ml.injectWithIds === 'function') {
            const inj = ml.injectWithIds(phaseId)
            lesson = (inj.text || '').trim()
            // D15 — mémoriser les leçons injectées pour promote (done) / demote (fail)
            if (inj.ids?.length) phase.lessonIds = inj.ids
          } else if (typeof ml.inject === 'function') lesson = (ml.inject(phaseId) || '').trim()
        } catch (e) {
          require('./logger').warn('acw', 'micro-lessons inject failed', { phaseId, error: e?.message })
        }

        if (filtered.length || lesson) {
          const ids    = filtered.map(t => t.id).filter(Boolean).slice(0, 5)
          const durations = filtered.map(t => t.duration).filter(n => typeof n === 'number' && n > 0)
          const avgMin = durations.length
            ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length / 60)
            : null
          const parts = []
          if (ids.length)      parts.push(`Similar past runs: [${ids.join(', ')}]`)
          if (avgMin !== null) parts.push(`avg duration: ${avgMin}min`)
          const header     = parts.join(' | ')
          const lessonLine = lesson ? `Key lessons: ${lesson}` : ''
          const summary    = [header, lessonLine].filter(Boolean).join('\n')
          phase.acwContext = {
            trajectories: filtered.map(t => ({ id: t.id, verdict: t.verdict, summary: (t.summary || '').slice(0, 120), duration: t.duration })),
            lesson,
            summary,
            injected: true,
          }
          runLog(id, 'info', 'acw.context', { phaseId, trajectories: filtered.length })
          process.stderr.write(`[acw] Injected context for ${phaseId}: ${filtered.length} trajectories\n`)
        }
      }
    }
  } catch (e) {
    require('./logger').warn('acw', 'ACW block failed — agent will run without historical context', { phaseId, error: e?.message })
  }

  // ── F9 — Semantic Diff Review ──────────────────────────────────────────────
  // Avant une phase reviewer, injecter les patterns de reviews passées sur
  // des diffs similaires (via diff-reviewer.js → bank.retrieve).
  const isReviewerPhase = (phase.agent === 'reviewer'
    || phaseId === 'review'
    || phaseId === 'reviewer')

  if (isReviewerPhase) {
    try {
      const DIFF_REVIEWER_FILE = join(ASSET_DIR, 'diff-reviewer.js')
      if (existsSync(DIFF_REVIEWER_FILE)) {
        const { getReviewContext } = require(DIFF_REVIEWER_FILE)

        // Capturer le diff git (non-bloquant)
        let diffStat = ''
        try {
          const { spawnSync } = require('child_process')
          const res = spawnSync('git', ['diff', '--stat', 'HEAD'], {
            cwd: process.cwd(),
            encoding: 'utf8',
            timeout: 3000,
          })
          if (res.status === 0) diffStat = res.stdout.trim()
        } catch {}

        // Fallback : utiliser le label/id de la phase comme query
        const query = diffStat || phaseDef?.label || phaseId

        // getReviewContext est async — attendre avec timeout 2.5s
        const reviewCtx = await new Promise(resolve => {
          const t = setTimeout(() => resolve({ patterns: [], warnings: [], injectedContext: '' }), 2500)
          Promise.resolve(getReviewContext(query))
            .then(r => { clearTimeout(t); resolve(r) })
            .catch(() => { clearTimeout(t); resolve({ patterns: [], warnings: [], injectedContext: '' }) })
        })

        if (reviewCtx && reviewCtx.injectedContext) {
          phase.diffReviewContext = {
            patterns:         reviewCtx.patterns,
            warnings:         reviewCtx.warnings,
            injectedContext:  reviewCtx.injectedContext,
          }
          runLog(id, 'info', 'diff-review.injected', {
            phaseId,
            patterns: reviewCtx.patterns.length,
          })
          process.stderr.write(
            `[diff-review] Injected ${reviewCtx.patterns.length} review patterns for ${phaseId}
`
          )
        }
      }
    } catch (e) {
      require('./logger').warn('diff-review', 'Diff review context injection failed — reviewer will run without past review patterns', { phaseId, error: e?.message })
    }
  }

  saveState(state)
  emitIPC('run.phase.started', { runId: id, phaseId, agent: phase.agent })
  releaseLock(id)

  runLog(id, 'info', 'phase.started', { phaseId, agent: phase.agent })
  info(`Phase démarrée : ${phaseId}  [agent: ${phase.agent}]`)
  appendAudit('phase.start', phaseId, 'runId=' + id)
}

function cmdDone(args) {
  // Parse --tokens and --cost before extracting positional args
  const { tokens, cost, usageMode, provider, model, emptyDeliverable, deliverableInMessage, outputs: rawOutputs, tokensSource, attemptId, remaining } = parseTokenCostFlags(args)
  const [id, phaseId, ...summaryParts] = remaining
  let outputs = rawOutputs
  if (outputs) {
    // Les sorties sont réinjectées dans le prompt des phases aval : même garde que le summary.
    try {
      const { assertSafe } = require('./ada-defence.js')
      assertSafe(JSON.stringify(outputs), 'run.done.outputs', { internal: true })
    } catch (e) {
      if (e && e.type === 'INJECTION') {
        outputs = { finalMessage: '[REDACTED by AIDefence — injection detected]', files: outputs.files.map(f => ({ path: f.path, change: f.change, excerpt: '' })) }
      }
    }
  }
  let summary = summaryParts.join(' ')
  if (!id || !phaseId) { console.error('Usage: run.js done <runId> <phaseId> "<summary>" [--tokens <n>] [--cost <n>]'); process.exit(1) }

  try {
    const { assertSafe } = require('./ada-defence.js')
    assertSafe(summary, 'run.done.summary', { internal: true })
  } catch (e) {
    if (e && e.type === 'INJECTION') {
      summary = '[REDACTED by AIDefence — injection detected]'
      console.warn(`⚠ AIDefence: injection détectée dans le summary de ${phaseId}`)
    }
  }

  if (!acquireLock(id)) {
    console.error('Run verrouillé — réessayer dans un instant')
    process.exit(1)
  }
  try {
    const state = loadState(id)
    const phase = state.phases[phaseId]
    if (!phase) { console.error(`Phase not found: ${phaseId}`); throw new Error(`Phase not found: ${phaseId}`) }
    // R-CORE-16 — tentative en cours (posée par start) si l'appelant n'en fournit pas.
    const effAttempt = attemptId || (phase.status === 'running' && ATTEMPT_ID_RE.test(String(phase.attemptId || '')) ? phase.attemptId : null)

    // Lot E (RC8) — rejeu d'un run.done déjà appliqué (journal local Nest après coupure du plan de
    // contrôle, réponse perdue) : no-op idempotent, ni coût ni état recomptés.
    if (attemptAlreadyApplied(phase, effAttempt)) {
      ok(`Phase '${phaseId}' : tentative ${effAttempt} déjà appliquée (rejeu ignoré)`)
      return
    }

    // M2 — `snapshot` n'est terminée que si le dump existe, est non vide et que son
    // sha256 correspond au manifeste noyau (jamais sur la seule parole de l'agent).
    if (phase.snapshot === true) {
      const v = pgSnapshot.verifyManifest(compensation.snapshotDir(RUNS_DIR, id), { full: true })
      if (!v.ok) {
        releaseLock(id)
        fail(`done refusé pour '${phaseId}' : ${v.reason}`)
        console.log(`  Prendre le snapshot : node run.js snapshot-take ${id}   (ou snapshot-record ${id} pour un dump déjà écrit)`)
        process.exit(1)
      }
      phase.snapshotSha256 = v.manifest.sha256
    }

    // L4 B04 — une phase de RESTAURATION n'est terminée que sur un manifeste de
    // résultat réussi (pg_restore code 0 + vérification post-restauration diff 0),
    // écrit par `snapshot-restore` pendant CETTE phase. Jamais sur la seule parole
    // de l'agent (mesure L4 : run `compensated` avec une base non restaurée).
    if (isRestorePhase(state, phaseId)) {
      const rv = pgSnapshot.verifyRestoreManifest(compensation.snapshotDir(RUNS_DIR, id), { since: phase.startedAt })
      if (!rv.ok) {
        // Échec de restauration constaté PENDANT cette tentative (manifeste ok:false
        // postérieur au start) ⇒ phase en échec, décision humaine. Un échec d'une
        // tentative antérieure (avant un retry) ne fait que refuser le done.
        const failedNow = rv.record && rv.record.ok === false && phase.startedAt &&
          Date.parse(rv.record.finishedAt) >= Date.parse(phase.startedAt)
        if (failedNow && phase.status === 'running') {
          markRestoreFailed(state, id, phaseId, `done refusé : ${rv.reason}`)
          saveState(state)
        }
        releaseLock(id)
        fail(`done refusé pour '${phaseId}' : ${rv.reason}`)
        console.log(`  Restaurer : node run.js snapshot-restore ${id}   (le noyau écrit snapshots/restore-manifest.json)`)
        process.exit(1)
      }
      phase.restoreVerified = { finishedAt: rv.record.finishedAt, dumpSha256: rv.record.dumpSha256, mode: rv.record.verification.mode, diff: rv.record.verification.diff }
    }

    const previousError = phase.error || null
    phase.status = 'completed'
    phase.completedAt = ts()
    markAttemptApplied(phase, effAttempt)
    phase.summary = summary || null
    if (model) phase.model = model
    if (outputs) phase.outputs = outputs
    if (deliverableInMessage && !emptyDeliverable) phase.deliverable = 'message'
    if (emptyDeliverable) {
      phase.deliverable = 'empty'
      phase.error = 'livrable vide : le moteur n\'a modifié aucun fichier alors qu\'un livrable était attendu'
    }
    // Mesure FINALE L3 (défaut 3) — phase `diffOnly` (diff du pipeline review) : elle propose un
    // diff (.patch/.diff ou bloc unifié dans la réponse) SANS écrire dans le projet. Fichier du
    // projet touché ⇒ phase `completed_with_errors` (outcome) et run `completed_with_errors`.
    // Le statut technique reste `completed` : la revue aval s'exécute quand même.
    try {
      const pDef = (loadPipeline(state.pipeline).phases || []).find(d => d.id === phaseId)
      if (pDef && pDef.diffOnly === true) {
        const files = (outputs && Array.isArray(outputs.files)) ? outputs.files : []
        const written = files.filter(f => f && f.path && !/\.(?:patch|diff)$/i.test(f.path)).map(f => f.path)
        phase.diffProduced = files.some(f => f && /\.(?:patch|diff)$/i.test(f.path || '') && f.change !== 'deleted') ||
          /```(?:diff|patch)\s*\n|^--- \S.*\n\+\+\+ \S.*\n@@/m.test(`${summary || ''}\n${(outputs && outputs.finalMessage) || ''}`)
        if (written.length) {
          phase.outcome = 'completed_with_errors'
          phase.diffViolation = written.slice(0, 20)
          phase.error = `phase diff : fichier(s) du projet modifié(s) au lieu d'un diff — ${written.slice(0, 5).join(', ')}`
          runLog(id, 'warn', 'phase.diff_violation', { phaseId, files: phase.diffViolation })
          process.stderr.write(`[run] ⚠ ${phase.error}\n`)
        }
      }
    } catch (e) { require('./logger').warn('run', 'diff-only check failed', { phaseId, error: e?.message }) }

    // Token/cost tracking — --tokens explicite sinon fallback transcript
    const telemetry = resolveTelemetry(id, phaseId, phase, tokens, cost, state, tokensSource)
    if (telemetry.tokens != null) phase.tokens = telemetry.tokens
    if (telemetry.cost   != null) phase.cost   = telemetry.cost
    if (telemetry.source)         phase.tokensSource = telemetry.source
    state.totalTokens = (state.totalTokens ?? 0) + (telemetry.tokens ?? 0)
    state.totalCost   = (state.totalCost   ?? 0) + (telemetry.cost   ?? 0)

    const durationMs = phase.startedAt ? Date.now() - new Date(phase.startedAt).getTime() : null

    // Budget guard — enregistrement et vérification du circuit-breaker
    try {
      const phaseCost = telemetry.cost ?? 0
      budgetGuard.recordCost(id, phaseCost, model || phase.model || undefined, budgetMeta(usageMode, provider, phaseId, id, effAttempt))
      const budgetConfig = budgetGuard.loadBudgetConfig()
      const budgetResult = budgetGuard.checkBudget(id, phaseCost, state.totalCost ?? 0, budgetConfig, {
        todayCost:   budgetGuard.getDailyCost(),
        sessionCost: budgetGuard.getSessionCost(budgetGuard.currentSessionId() || id),
      })
      if (budgetResult.action === 'warn') {
        process.stderr.write(`[budget] Attention : ${budgetResult.message}\n`)
      } else if (budgetResult.action === 'stop') {
        process.stderr.write(`[budget] STOP : ${budgetResult.message}\n`)
        state.status    = 'failed'
        state.blockedAt = phaseId
        state.activePhase = null
        // Annoter la raison dans le state avant sauvegarde
        phase.error = `budget_exceeded: ${budgetResult.message}`
        saveState(state)
        releaseLock(id)
        process.exit(1)
      } else if (budgetResult.action === 'downgrade_tier') {
        // Persister le downgrade dans state.phases[x].tierOverride (le clone était jeté avant)
        const pipelineDefForDowngrade = loadPipeline(state.pipeline)
        const downgradedPhases = []
        for (const pDef of pipelineDefForDowngrade.phases) {
          const pState = state.phases[pDef.id]
          const currentTier = pState?.tierOverride ?? pDef.tier ?? 2
          if (pState && pState.status === 'pending' && currentTier > 1) {
            pState.tierOverride = currentTier - 1
            downgradedPhases.push({ id: pDef.id, from: currentTier, to: pState.tierOverride })
          }
        }
        require('./logger').warn('budget', 'Tier downgrade persisted in state', {
          runId: id, phases: downgradedPhases, reason: budgetResult.message,
        })
      }
    } catch (e) {
      require('./logger').warn('budget', 'Budget guard check failed', { phaseId, error: e?.message })
    }

    // Mettre à jour le router Thompson Sampling + ReasoningBank
    // Livrable vide (3b) : pas un succès pour le routeur ni le bank.
    const outcome = emptyDeliverable ? 'failure' : 'success'
    // R-CORE-11 — hors section critique : exécutés après la libération du verrou du run.
    const bankSummary = emptyDeliverable ? `${phase.error} — ${summary || ''}`.slice(0, 2000) : summary
    afterUnlock(() => routerUpdate(phaseId, phase.agent, outcome, telemetry.tokens, durationMs || null))
    afterUnlock(() => bankStore(phaseId, phase.agent, outcome, bankSummary, id, durationMs))

    // Micro-lessons : leçon à contenu réel seulement (retry réussi, anomalie, phrase informative)
    try {
      const ml = require('./micro-lessons.js')
      if (emptyDeliverable) ml.store(phaseId, phase.agent, 'failure', summary, id, { error: `${phase.error} : ${String(summary || '').slice(0, 200)}` })
      else ml.store(phaseId, phase.agent, 'success', summary, id, { retries: phase.retries || 0, previousError, tokens: telemetry.tokens, durationMs })
      // D15 — les leçons injectées dans cette phase ont servi à un succès → promote
      for (const lid of phase.lessonIds || []) ml.promote(lid)
    } catch (e) {
      require('./logger').warn('micro-lessons', 'store(success) failed', { phaseId, error: e?.message })
    }

    runLog(id, 'info', 'phase.completed', { phaseId, agent: phase.agent, durationMs })

    // E12 — compensation exécutée : le run se termine `compensated` (la phase
    // compensée reste `failed` ; les phases en aval restent bloquées).
    if (phase.compensationFor) {
      state.status = 'compensated'
      state.completedAt = ts()
      state.activePhase = null
      saveState(state)
      ok(`Compensation '${phaseId}' terminée (phase compensée : ${phase.compensationFor})`)
      emitIPC('run.phase.completed', { runId: id, phaseId, agent: phase.agent, tokens: telemetry.tokens ?? null, cost: telemetry.cost ?? null, durationMs: durationMs ?? null, model: phase.model || null, ...(attemptId ? { attemptId } : {}) })
      emitIPC('run.compensated', { runId: id, pipeline: state.pipeline, phaseId, compensationFor: phase.compensationFor })
      runLog(id, 'warn', 'run.compensated', { phaseId, compensationFor: phase.compensationFor })
      appendAudit('phase.compensated', phaseId, 'runId=' + id + ' for=' + phase.compensationFor)
      return
    }

    // Vérifier si toutes les phases sont terminales (completed / skipped / failed ;
    // E12 : une compensation jamais déclenchée — `dormant` — est terminale)
    const allTerminal = Object.values(state.phases).every(p =>
      ['completed', 'skipped', 'failed', 'dormant'].includes(p.status)
    )

    if (allTerminal) {
      const anyFailed = Object.values(state.phases).some(p => (p.status === 'failed' && p.required) || p.deliverable === 'empty' || p.outcome === 'completed_with_errors')
      state.status = anyFailed ? 'completed_with_errors' : 'completed'
      state.completedAt = ts()
      state.activePhase = null
      applyDeliverablesCheck(state)
      const completedPhases = Object.values(state.phases).filter(p => p.status === 'completed').length
      const totalPhases = Object.keys(state.phases).length
      runLog(id, 'info', 'run.completed', { status: state.status, totalPhases, completedPhases })
      ok(`Phase '${phaseId}' terminée`)
      ok(`Run complet : ${id}`)
      saveState(state)
      emitIPC('run.completed', { runId: id, pipeline: state.pipeline, status: state.status, totalTokens: state.totalTokens ?? 0, totalCost: state.totalCost ?? 0, ...(state.missingDeliverables ? { missingDeliverables: state.missingDeliverables } : {}) })
      appendAudit('phase.done', phaseId, 'runId=' + id)
      // Webhook — run complete
      if (state.status === 'completed' || state.status === 'completed_with_errors') {
        dispatchWebhook('run.complete', { runId: state.id, pipeline: state.pipeline, totalCost: state.totalCost ?? 0 })
      }

      // PR Autopilot — déclenché uniquement sur completed (pas completed_with_errors)
      if (state.status === 'completed') {
        try {
          const prCfg = loadPrConfig()
          if (prCfg?.enabled) {
            if (prCfg.autoCreate) {
              dispatchPrWorker(state.id, state)
            } else {
              process.stdout.write(`[pr-autopilot] Run complet — créer la PR ? (ada pr create ${state.id})\n`)
            }
          }
        } catch {}
      }
    } else {
      const pipelineDef = loadPipeline(state.pipeline)
      const phases = pipelineDef.phases
      const currentIdx = phases.findIndex(p => p.id === phaseId)
      const nextPhase = phases.slice(currentIdx + 1).find(p => state.phases[p.id]?.status === 'pending')
      if (nextPhase) {
        state.activePhase = nextPhase.id
        ok(`Phase '${phaseId}' terminée`)
        console.log('')
        info(`Prochaine phase : ${C.bold}${nextPhase.id}${C.reset}  [agent: ${state.phases[nextPhase.id]?.agent}]`)
        console.log(`  node run.js start ${id} ${nextPhase.id}`)
      } else {
        ok(`Phase '${phaseId}' terminée`)
      }
      saveState(state)
      emitIPC('run.phase.completed', { runId: id, phaseId, agent: phase.agent, tokens: telemetry.tokens ?? null, cost: telemetry.cost ?? null, durationMs: durationMs ?? null, model: phase.model || null, ...(attemptId ? { attemptId } : {}) })
      appendAudit('phase.done', phaseId, 'runId=' + id)
    }
  } finally {
    releaseLock(id)
    flushAfterUnlock()
  }
}

function cmdFail(args) {
  // Parse --tokens / --cost before extracting other flags
  const { tokens, cost, usageMode, provider, model, tokensSource, attemptId, retryAfterMs, remaining: remaining0 } = parseTokenCostFlags(args)
  const isRetry = remaining0.includes('--retry')

  // Extract --error-output <filepath> (AI Engineering Loop)
  let errorOutputFile = null
  const eoIdx = remaining0.findIndex(a => a === '--error-output')
  if (eoIdx !== -1 && remaining0[eoIdx + 1]) errorOutputFile = remaining0[eoIdx + 1]

  const filtered = remaining0.filter((a, i) => {
    if (a === '--retry' || a === '--error-output') return false
    if (eoIdx !== -1 && i === eoIdx + 1) return false
    return true
  })
  const [id, phaseId, ...rest] = filtered
  let errorMsg = rest.join(' ')
  if (!id || !phaseId) { console.error('Usage: run.js fail <runId> <phaseId> "<error>" [--retry] [--tokens <n>] [--cost <n>] [--error-output <filepath>]'); process.exit(1) }

  let safeError = errorMsg
  try {
    const { assertSafe } = require('./ada-defence.js')
    assertSafe(safeError, 'run.fail.error', { internal: true })
  } catch (e) {
    if (e && e.type === 'INJECTION') {
      safeError = '[REDACTED — injection détectée]'
      process.stderr.write(`[AIDefence] injection dans cmdFail phase ${phaseId}\n`)
    }
  }
  errorMsg = safeError

  if (!acquireLock(id)) {
    console.error('Run verrouillé — réessayer dans un instant')
    process.exit(1)
  }
  try {
    const state = loadState(id)
    const phase = state.phases[phaseId]
    if (!phase) { console.error(`Phase not found: ${phaseId}`); throw new Error(`Phase not found: ${phaseId}`) }
    // R-CORE-16 — tentative en cours (posée par start) si l'appelant n'en fournit pas.
    const effAttempt = attemptId || (phase.status === 'running' && ATTEMPT_ID_RE.test(String(phase.attemptId || '')) ? phase.attemptId : null)

    const pipelineDef = loadPipeline(state.pipeline)
    const phaseDef = pipelineDef.phases.find(p => p.id === phaseId)

    // Lot E (RC8) — rejeu d'un run.fail déjà appliqué : no-op idempotent.
    if (attemptAlreadyApplied(phase, effAttempt)) {
      ok(`Phase '${phaseId}' : tentative ${effAttempt} déjà appliquée (rejeu ignoré)`)
      return
    }
    markAttemptApplied(phase, effAttempt)

    // Token/cost tracking (even on retry/fail) — --tokens explicite sinon fallback
    const telemetry = resolveTelemetry(id, phaseId, phase, tokens, cost, state, tokensSource)
    if (telemetry.tokens != null) phase.tokens = telemetry.tokens
    if (telemetry.cost   != null) phase.cost   = telemetry.cost
    if (telemetry.source)         phase.tokensSource = telemetry.source
    state.totalTokens = (state.totalTokens ?? 0) + (telemetry.tokens ?? 0)
    state.totalCost   = (state.totalCost   ?? 0) + (telemetry.cost   ?? 0)

    // Budget guard — enregistrement sur fail également
    try {
      const phaseCost = telemetry.cost ?? 0
      if (model) phase.model = model
      budgetGuard.recordCost(id, phaseCost, model || phase.model || undefined, budgetMeta(usageMode, provider, phaseId, id, effAttempt))
    } catch (e) {
      require('./logger').warn('budget', 'recordCost failed — budget tracking may be inaccurate', { runId: id, phaseId, error: e?.message })
    }

    if (isRetry && phase.retries < (phaseDef?.maxRetries || 0)) {
      phase.retries++
      phase.status = 'retrying'
      phase.error = errorMsg

      // ── F4 — Smart Retry avec Diagnostic ─────────────────────────────────
      // Récupérer les trajectoires d'échec similaires depuis le bank
      // et les stocker dans phase.retryContext pour guider la prochaine tentative.
      try {
        if (existsSync(BANK_FILE)) {
          const bank = require(BANK_FILE)
          if (typeof bank.retrieve === 'function') {
            const failureTrajectories = bank.retrieve(errorMsg, { limit: 3 }) || []
            const failures = Array.isArray(failureTrajectories)
              ? failureTrajectories.filter(t => t.verdict === 'failure')
              : []
            if (failures.length) {
              const corrections = failures
                .map(t => t.summary)
                .filter(Boolean)
                .slice(0, 3)
              phase.retryContext = {
                failurePatterns: failures.map(t => ({ id: t.id, summary: t.summary })),
                corrections,
                errorMsg,
                retryN: phase.retries,
              }
              runLog(id, 'warn', 'smart-retry.context', { phaseId, failures: failures.length })
              process.stderr.write(`[smart-retry] ${phaseId} retry #${phase.retries} — injected ${failures.length} failure patterns\n`)
            }
          }
        }
      } catch (e) {
        require('./logger').warn('smart-retry', 'Retry context injection failed — retry will run without failure patterns', { phaseId, error: e?.message })
      }

      // Lot E (RC10) — backoff exponentiel tronqué à jitter, plafond 10 min, Retry-After respecté.
      const backoffMs = computeRetryDelayMs(phase.retries, { retryAfterMs })
      phase.retryAt = new Date(Date.now() + backoffMs).toISOString()
      phase.retryReason = errorMsg

      saveState(state)
      emitIPC('run.phase.failed', { runId: id, phaseId, agent: phase.agent, error: errorMsg, retryable: isRetry, tokens: telemetry.tokens ?? null, cost: telemetry.cost ?? null, model: phase.model || null, ...(attemptId ? { attemptId } : {}) })
      console.log(`${C.yellow}⟳ AUTO-RETRY${C.reset} [${phaseId}] dans ${backoffMs/1000}s (tentative ${phase.retries}/${phaseDef.maxRetries})`)
      console.log(`  Lancer : node run.js start ${id} ${phaseId}`)
      appendAudit('phase.fail', phaseId, 'runId=' + id + ' retry=1')
      return
    }

    phase.status = 'failed'
    phase.completedAt = ts()
    phase.error = errorMsg

    // ── E12 — échec DÉFINITIF d'une phase compensée : la compensation passe en
    // `awaiting_approval` (jamais exécutée sans approbation humaine). Un échec
    // suivi d'un retry (branche ci-dessus) ne déclenche rien.
    let compTrigger = compensation.triggerOnFailure(state, pipelineDef, phaseId, { timeoutMs: loadCompensationTimeoutMs() })
    // RM1 (défaut 3) — restauration impossible (dump absent / altéré) : jamais proposée à
    // l'approbation ; compensation `failed`, run `needs_decision`.
    let snapshotInvalid = null
    if (compTrigger) {
      snapshotInvalid = precheckRestoreSnapshot(state, id, compTrigger.phaseId)
      if (snapshotInvalid) {
        fail(`Compensation '${compTrigger.phaseId}' impossible : ${snapshotInvalid}`)
        compTrigger = null
      }
    }
    // Une compensation elle-même en échec : données potentiellement incohérentes ⇒ décision humaine.
    const failedRunStatus = snapshotInvalid ? 'needs_decision' : compTrigger ? 'awaiting_approval' : phase.compensationFor ? 'needs_decision' : 'failed'
    if (compTrigger) {
      const compPh = state.phases[compTrigger.phaseId]
      runLog(id, 'warn', 'phase.compensation_pending', { phaseId: compTrigger.phaseId, compensationFor: phaseId, approvalDeadline: compTrigger.approvalDeadline })
      appendAudit('phase.compensation_pending', compTrigger.phaseId, `runId=${id} for=${phaseId}`)
      emitIPC('run.phase.compensation_pending', {
        runId: id, phaseId: compTrigger.phaseId, agent: compPh?.agent, compensationFor: phaseId,
        reason: errorMsg, approvalDeadline: compTrigger.approvalDeadline,
        snapshotDir: compensation.snapshotDir(RUNS_DIR, id),
        // M2/M3 — l'humain approuve en connaissant le dump et la fenêtre de perte.
        ...(() => { const a = compensationView(state, pipelineDef).awaitingApproval.find(x => x.phaseId === compTrigger.phaseId); return a ? { snapshot: a.snapshot, lossWindow: a.lossWindow, restoreMode: a.restoreMode, warning: a.warning } : {} })(),
      })
      warn(`Compensation '${compTrigger.phaseId}' en attente d'approbation humaine (échéance ${compTrigger.approvalDeadline})`)
      { const a = compensationView(state, pipelineDef).awaitingApproval.find(x => x.phaseId === compTrigger.phaseId); if (a) warn(a.warning) }
      console.log(`  Approuver : node run.js compensation ${id} ${compTrigger.phaseId} approve`)
      console.log(`  Refuser   : node run.js compensation ${id} ${compTrigger.phaseId} skip`)
    }

    // ── AI Engineering Loop — parse error output si fourni ────────────────────
    let errorFileContent = null
    if (errorOutputFile) {
      try {
        const { validatePath } = require('./path-validator.js')
        const pathCheck = validatePath(errorOutputFile, require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname }))
        if (pathCheck.safe) {
          errorFileContent = readFileSync(pathCheck.resolved, 'utf8')
          const ec = require('./error-context.js')
          const retryCtx = ec.buildRetryContext(
            { status: 'failed', error: errorFileContent },
            (state.loopIteration ?? 0) + 1,
            phaseDef?.maxLoops ?? 3,
          )
          phase.errorContext = retryCtx
        } else {
          require('./logger').warn('error-context', 'error-output path rejected — skipping read', { phaseId, path: errorOutputFile, reason: pathCheck.reason })
        }
      } catch (e) {
        require('./logger').warn('error-context', 'parse failed — loop-back context unavailable', { phaseId, error: e?.message })
      }
    }

    const durationMsFail = phase.startedAt ? Date.now() - new Date(phase.startedAt).getTime() : null

    runLog(id, 'error', 'phase.failed', { phaseId, agent: phase.agent, error: errorMsg })

    // Mettre à jour le router Thompson Sampling + ReasoningBank (échec définitif, pas retry)
    afterUnlock(() => routerUpdate(phaseId, phase.agent, 'failure', telemetry.tokens, durationMsFail || null)) // R-CORE-11
    afterUnlock(() => bankStore(phaseId, phase.agent, 'failure', errorMsg, id, durationMsFail))

    // Micro-lessons : extraire et stocker une leçon d'échec (fire-and-forget)
    try {
      const ml = require('./micro-lessons.js')
      ml.store(phaseId, phase.agent, 'failure', errorMsg, id, { error: errorMsg, tokens: telemetry.tokens })
      // D15 — échec définitif : les leçons injectées n'ont pas suffi → demote
      for (const lid of phase.lessonIds || []) ml.demote(lid)
    } catch (e) {
      require('./logger').warn('micro-lessons', 'store(failure) failed', { phaseId, error: e?.message })
    }

    if (phaseDef?.stopOnFailure !== false) {
      state.status = failedRunStatus
      state.blockedAt = phaseId
      state.activePhase = null
      fail(`Phase critique '${phaseId}' échouée — pipeline stoppé`)
      if (errorMsg) console.log(`  Erreur : ${errorMsg}`)
      console.log('')
      console.log(`Pour débloquer :`)
      console.log(`  node run.js start ${id} ${phaseId}   # relancer la phase`)
      console.log(`  node run.js skip  ${id} ${phaseId}   # sauter (si non critique)`)
      saveState(state)
      emitIPC('run.phase.failed', { runId: id, phaseId, agent: phase.agent, error: errorMsg, retryable: false, tokens: telemetry.tokens ?? null, cost: telemetry.cost ?? null, model: phase.model || null, ...(attemptId ? { attemptId } : {}) })
      appendAudit('phase.fail', phaseId, 'runId=' + id + ' retry=0')
      dispatchWebhook('run.fail', { runId: state.id, pipeline: state.pipeline, failedPhase: phaseId })
    } else {
      // ── AI Engineering Loop — loop-back si loopTo configuré ─────────────────
      const loopTo    = phaseDef?.loopTo ?? null
      const maxLoops  = phaseDef?.maxLoops ?? 3
      const curIter   = state.loopIteration ?? 0
      const rawForNonDet = errorFileContent || errorMsg

      if (loopTo && state.phases[loopTo]) {
        let isNonDet = false
        try {
          const ec = require('./error-context.js')
          isNonDet = ec.isNonDeterministicError(rawForNonDet)
        } catch {}

        if (!isNonDet) {
          const nextIter = curIter + 1
          state.loopIteration = nextIter

          if (nextIter >= maxLoops) {
            // Escalade humaine — limit atteinte
            phase.summary = `[LOOP LIMIT REACHED] ${maxLoops} iterations without success. Manual intervention required.`
            state.status = failedRunStatus
            state.blockedAt = phaseId
            saveState(state)
            emitIPC('run.phase.failed', { runId: id, phaseId, agent: phase.agent, error: errorMsg, retryable: false, tokens: telemetry.tokens ?? null, cost: telemetry.cost ?? null, model: phase.model || null, ...(attemptId ? { attemptId } : {}) })
            appendAudit('phase.fail', phaseId, `runId=${id} loop_limit=${maxLoops}`)
            fail(`[LOOP LIMIT REACHED] ${phaseId} → ${loopTo} : ${maxLoops} itérations max atteintes — intervention manuelle requise`)
          } else {
            // Loop-back : remettre la phase cible en pending avec contexte injecté
            const loopContextBlock = phase.errorContext?.formattedBlock || ''
            const targetPhase = state.phases[loopTo]
            targetPhase.status      = 'pending'
            targetPhase.loopContext = loopContextBlock
            targetPhase.startedAt   = null
            targetPhase.completedAt = null
            targetPhase.summary     = null
            targetPhase.error       = null
            state.activePhase = loopTo
            saveState(state)
            emitIPC('run.loop.back', { runId: id, phaseId, loopTo, iteration: nextIter, maxLoops })
            appendAudit('phase.loop', phaseId, `runId=${id} loopTo=${loopTo} iter=${nextIter}`)
            info(`⟳ LOOP-BACK [${phaseId} → ${loopTo}] — itération ${nextIter}/${maxLoops}`)
            console.log(`  node run.js start ${id} ${loopTo}`)
          }
          return
        }
        // isNonDet=true → chute dans le comportement standard ci-dessous
      }

      // Comportement standard (pas de loopTo, ou erreur non-déterministe)
      warn(`Phase '${phaseId}' échouée (non critique) — pipeline continue`)
      const phases = pipelineDef.phases
      const currentIdx = phases.findIndex(p => p.id === phaseId)
      const nextPhase = phases.slice(currentIdx + 1).find(p => state.phases[p.id]?.status === 'pending')
      if (nextPhase) {
        state.activePhase = nextPhase.id
        info(`Prochaine phase : ${nextPhase.id}`)
        console.log(`  node run.js start ${id} ${nextPhase.id}`)
      }
      saveState(state)
      emitIPC('run.phase.failed', { runId: id, phaseId, agent: phase.agent, error: errorMsg, retryable: false, tokens: telemetry.tokens ?? null, cost: telemetry.cost ?? null, model: phase.model || null, ...(attemptId ? { attemptId } : {}) })
      appendAudit('phase.fail', phaseId, 'runId=' + id + ' retry=0')
    }
  } finally {
    releaseLock(id)
    flushAfterUnlock()
  }
}

function cmdSkip(args) {
  const [id, phaseId, ...rest] = args
  let reason = rest.join(' ') || 'skipped by operator'
  if (!id || !phaseId) { console.error('Usage: run.js skip <runId> <phaseId> "<reason>"'); process.exit(1) }

  let safeReason = reason
  try {
    const { assertSafe } = require('./ada-defence.js')
    assertSafe(safeReason, 'run.skip.reason')
  } catch (e) {
    if (e && e.type === 'INJECTION') {
      safeReason = '[REDACTED — injection détectée]'
      process.stderr.write(`[AIDefence] injection dans cmdSkip phase ${phaseId}\n`)
    }
  }
  reason = safeReason

  if (!acquireLock(id)) {
    console.error('Run verrouillé — réessayer dans un instant')
    process.exit(1)
  }
  try {
    const state = loadState(id)
    const phase = state.phases[phaseId]
    if (!phase) { console.error(`Phase not found: ${phaseId}`); throw new Error(`Phase not found: ${phaseId}`) }

    phase.status = 'skipped'
    phase.completedAt = ts()
    phase.skipReason = reason

    // Vérifier si toutes les phases sont terminales après ce skip (E12 : `dormant` inclus)
    const allTerminal = Object.values(state.phases).every(p =>
      ['completed', 'skipped', 'failed', 'dormant'].includes(p.status)
    )
    if (allTerminal && !['completed', 'completed_with_errors'].includes(state.status)) {
      const anyFailed = Object.values(state.phases).some(p => p.status === 'failed' && p.required)
      state.status = anyFailed ? 'completed_with_errors' : 'completed'
      state.completedAt = ts()
      state.activePhase = null
      applyDeliverablesCheck(state)
    }

    runLog(id, 'info', 'phase.skipped', { phaseId, reason })
    saveState(state)
    warn(`Phase '${phaseId}' skippée : ${reason}`)
    appendAudit('phase.skip', phaseId, 'runId=' + id)
  } finally {
    releaseLock(id)
  }
}

function cmdStatus(args) {
  const [id] = args
  if (!id) { console.error('Usage: run.js status <runId>'); process.exit(1) }
  const state = loadState(id)
  printStatus(state)

  // Topologie : afficher si des phases sont pending
  const hasPending = Object.values(state.phases).some(p => p.status === 'pending')
  if (hasPending) {
    const pipelines = safeReadJson(PIPELINE_FILE, {})
    const pipelineDef = (() => {
      const raw = pipelines[state.pipeline]
      if (!raw) return null
      if (Array.isArray(raw.phases)) return raw
      return null
    })()
    if (pipelineDef) {
      const topo = analyzeTopology(state, pipelineDef)
      if (topo.topology === 'parallel_mesh' && topo.parallelizable.length >= 2) {
        console.log(`${C.cyan}⚡ PARALLEL_MESH${C.reset} — ${topo.parallelizable.length} phases parallélisables (${topo.ratio}%)`)
        console.log(`Lancer simultanément : ${topo.parallelizable.join(', ')}`)
        console.log('')
      }
    }

    // Micro-lessons : afficher les leçons pour la prochaine phase pending
    const nextPhase = Object.entries(state.phases).find(([, p]) => p.status === 'pending')?.[0]
    if (nextPhase) {
      try {
        const ml = require('./micro-lessons.js')
        const hint = ml.inject(nextPhase)
        if (hint) console.log(`\n${hint}`)
      } catch {}
    }
  }

  // Circuit-breaker : afficher les phases en attente de retry
  const retrying = Object.entries(state.phases).filter(([, p]) => p.status === 'retrying' || (p.status === 'pending' && p.retryAt))
  if (retrying.length) {
    console.log(`\n${C.yellow}⟳ En attente de retry :${C.reset}`)
    for (const [pid, phase] of retrying) {
      const wait = Math.max(0, new Date(phase.retryAt).getTime() - Date.now())
      console.log(`  ${pid} dans ${Math.ceil(wait/1000)}s`)
    }
  }
}

// ── Commande plan : vagues d'exécution sans run (mesure L3, --dry-run d'ada run) ──
//   node run.js plan <pipeline> [flags...]   → JSON { pipeline, waves, skipped, dormant }
function cmdPlan(args) {
  const [pipeline, ...flags] = args.filter(a => a !== '--json')
  if (!pipeline) { console.error('Usage: run.js plan <pipeline> [flags...]'); process.exit(1) }
  const def = loadPipeline(pipeline)
  if (!def || !Array.isArray(def.phases)) { console.error(`Pipeline inconnu : ${pipeline}`); process.exit(1) }
  const plan = planWaves(def, flags)
  const byId = new Map(def.phases.map(p => [p.id, p]))
  const view = id => ({ id, agent: byId.get(id).agent, label: byId.get(id).label || null, tier: byId.get(id).tier ?? 2, ...(byId.get(id).sideEffect === true ? { sideEffect: true } : {}) })
  console.log(JSON.stringify({ pipeline, waves: plan.waves.map(w => w.map(view)), skipped: plan.skipped, dormant: plan.dormant }))
}

// ── Commande next : phases parallélisables ────────────────────────────────────

/**
 * Retourne toutes les phases "prêtes" (dépendances satisfaites, status pending).
 * Quand plusieurs phases sont prêtes simultanément → l'orchestrateur les délègue en parallèle.
 * Flag --json : sortie structurée pour l'orchestrateur (topology + ready phases + model hints).
 *
 * ADR-023 étape 5 : si `~/.ada.json.adaptivePipelines.<pipeline>` est `true` et
 * que le pipeline est éligible (`review` seul pour l'instant), `topology` vaut
 * `'adaptive'` et la sortie inclut un champ `adaptive` (mandat de revue +
 * plafonds de gouvernance étape 4) au lieu de faire suivre les 2 phases
 * figées. Flag désactivé par défaut → comportement 100% inchangé.
 */
/**
 * B07 — SOURCE UNIQUE de « quelles phases sont prêtes / en backoff » : utilisée par
 * `run.js next --json` ET par le RPC `run.next` (control-handlers.js).
 * - ready : pending, ou retrying dont retryAt est écoulé, dépendances satisfaites ;
 * - retryPending : retrying encore en backoff (dépendances satisfaites), avec remainingMs.
 * @returns {{ readyPhases: Array<{id:string, agent:string, label?:string, tier?:number, required?:boolean, retryPending:boolean, retries:number}>, retryPending: Array<{phaseId:string, agent:string, retryAt:string, remainingMs:number, retries:number}> }}
 */
function scanNextPhases(state, pipelineDef, nowMs = Date.now()) {
  const readyPhases = []
  const retryPending = []
  for (const phaseDef of pipelineDef.phases) {
    const phase = state.phases[phaseDef.id]
    if (!phase) continue
    if (phase.status === 'retrying' && phase.retryAt && new Date(phase.retryAt).getTime() > nowMs) {
      if ((phaseDef.depends || []).every(dep => state.phases[dep] && isDepSatisfied(state, dep))) {
        retryPending.push({ phaseId: phaseDef.id, agent: phase.agent || phaseDef.agent, retryAt: phase.retryAt,
          remainingMs: new Date(phase.retryAt).getTime() - nowMs, retries: phase.retries ?? 0 })
      }
      continue
    }
    if (!isPhaseReady(state, phaseDef, nowMs)) continue
    // RM1 — une restauration est exécutée par le noyau (approbation / snapshot-restore) :
    // jamais distribuée à un agent.
    if (phaseDef.restore === true || phase.restore === true) continue
    readyPhases.push({
      id: phaseDef.id,
      agent: phase.agent || phaseDef.agent,
      label: phaseDef.label,
      tier: phaseDef.tier,
      required: phase.required,
      retryPending: phase.status === 'retrying',
      retries: phase.retries ?? 0,
      // Lot E (RC10) — borne déclarée par pipelines.json : Nest ne bloque pas une relance que le noyau autorise.
      maxRetries: phaseDef.maxRetries || 0,
    })
  }
  return { readyPhases, retryPending }
}

function cmdNext(args) {
  const [id] = args.filter(a => !a.startsWith('--'))
  if (!id) { console.error('Usage: run.js next <runId> [--json]'); process.exit(1) }

  let state         = loadState(id)
  const pipelineDef = loadPipeline(state.pipeline)
  // E12 — une compensation non approuvée avant son échéance passe en needs_decision.
  if (!args.includes('--inspect') && sweepCompensations(id).length) state = loadState(id)
  if (!args.includes('--inspect') && sweepOrphans(id).length) state = loadState(id)
  const compView = compensationView(state, pipelineDef)

  const { readyPhases, retryPending } = scanNextPhases(state, pipelineDef)

  // ── Mode JSON (pour l'orchestrateur) ──────────────────────────────────────
  if (args.includes('--json')) {
    // ADR-023 étape 5 — bascule adaptative réversible par flag (défaut : off,
    // topologie inchangée). Mesure L3 — mandats filtrés par pile du livrable,
    // contexte amont et mandat de revue par phase (vue partagée avec le RPC).
    const view = nextPhaseView(state, pipelineDef)
    const effectiveTopo = view.effectiveTopo

    let routerStateForEstimate = { priors: {} }
    try { routerStateForEstimate = require('./router.js').loadState() || { priors: {} } } catch {}
    // Lot K — classification de la tâche (description du run) transmise au routeur de capacité.
    const taskClassification = classificationOfDescription(view.description)
    const output = {
      runId: id,
      // Mesure FINALE L3 (défaut 2) — statut du run et livrables manquants (fin de pipeline).
      status: state.status,
      ...(state.missingDeliverables ? { missingDeliverables: state.missingDeliverables } : {}),
      topology: effectiveTopo.topology,
      // Mesure L3 (défaut 2) — description de la tâche (run.js init --desc), null sinon.
      description: view.description,
      ready: readyPhases.map(p => {
        const ph = state.phases[p.id]
        const effectiveTier = ph?.tierOverride ?? p.tier ?? 2
        // P6 (plan §4) — le modèle n'est plus seul : `resolveExecution` rend le
        // triplet (moteur, modèle, effort) depuis coordinator/engine-router.js
        // (voir ce fichier pour le « pourquoi un module séparé »). `engine` et
        // `effort` ne sont ÉMIS que s'ils s'écartent du défaut, pour que les
        // payloads existants restent identiques en parc mono-moteur
        // (`ReadyPhase.engine` absent ⇒ claude_code).
        const exec = resolveExecution(effectiveTier, pipelineDef.phases.find(d => d.id === p.id) || { id: p.id }, taskClassification)
        const phaseContext = phaseContextFor(state, pipelineDef.phases.find(d => d.id === p.id))
        return {
          phaseId: p.id,
          agent: ph?.agent || p.agent,
          tier: effectiveTier,
          required: p.required,
          // Mesure FINALE L3 (défaut 5) — Codex : modèle figé au démarrage du run (state.engineModels).
          model: (exec.engine === 'codex' && frozenCodexModel(state, effectiveTier)) || exec.model,
          ...(exec.engine !== DEFAULT_ENGINE ? { engine: exec.engine } : {}),
          ...(exec.effort ? { effort: exec.effort } : {}),
          // Inventaire v4 M-34 — moteurs écartés de l'indice pour quota (avec reset).
          ...(Array.isArray(exec.quotaExcluded) && exec.quotaExcluded.length ? { engineQuota: exec.quotaExcluded } : {}),
          // F2 — ACW context (populated by cmdStart, null if bank unavailable)
          acwContext: ph?.acwContext ?? null,
          // F4 — Retry diagnostic (populated by cmdFail retry block)
          retryContext: ph?.retryContext ?? null,
          // AI Engineering Loop — error context injection
          loopContext: ph?.loopContext ?? null,
          isLoopRetry: !!(ph?.loopContext),
          // E12 — consignes de phase (snapshot / restauration), émises seulement si déclarées
          ...(phaseContext ? { phaseContext } : {}),
          ...(ph?.compensationFor ? { compensationFor: ph.compensationFor } : {}),
          // Revue v4 M4 — phase à effet de bord : jamais rejouée sur quota par l'exécuteur.
          ...(pipelineDef.phases.find(d => d.id === p.id)?.sideEffect === true ? { sideEffect: true } : {}),
          // Mesure FINALE L3 (défaut 3) — phase qui propose un diff sans écrire dans le projet.
          ...(pipelineDef.phases.find(d => d.id === p.id)?.diffOnly === true ? { diffOnly: true } : {}),
          // B07 — phase relancée après échec dont le délai de backoff est écoulé
          ...(p.retryPending ? { retryPending: true, retries: ph?.retries ?? 0, maxRetries: p.maxRetries ?? 0 } : {}),
          // Mesure L3 — upstreamContext (sorties amont) et reviewMandate (topologie adaptive).
          ...view.extrasFor(p.id),
          // C11 — estimation coût/durée/succès par phase
          estimate: (() => {
            const est = estimatePhase({ id: p.id, agent: ph?.agent || p.agent, tier: effectiveTier }, state, routerStateForEstimate)
            return { cost: est.cost, durationMs: est.durationMs, successProb: est.successProb, basis: est.basis }
          })(),
        }
      }),
      // B07 — phases en attente de backoff (pas encore prêtes) avec délai restant
      retryPending,
      // E12 — compensations en attente d'approbation humaine / décision requise
      awaitingApproval: compView.awaitingApproval,
      needsDecision: compView.needsDecision,
      parallelizable: effectiveTopo.parallelizable,
      // ADR-023 étape 5 — présent uniquement quand topology === 'adaptive'.
      ...(effectiveTopo.adaptive ? { adaptive: effectiveTopo.adaptive } : {}),
    }
    console.log(JSON.stringify(output, null, 2))
    return
  }

  // ── Mode display normal ────────────────────────────────────────────────────

  for (const a of compView.awaitingApproval) {
    warn(`Compensation '${a.phaseId}' (pour '${a.compensationFor}') en attente d'approbation — échéance ${a.approvalDeadline}`)
    warn(a.warning)
    console.log(`  node run.js compensation ${id} ${a.phaseId} approve|skip`)
  }
  for (const d of compView.needsDecision) {
    fail(`Compensation '${d.phaseId}' (pour '${d.compensationFor}') : décision requise (${d.approval?.decision ?? 'inconnue'})`)
  }

  if (!readyPhases.length) {
    if (['completed', 'completed_with_errors', 'failed', 'compensated', 'awaiting_approval', 'needs_decision'].includes(state.status)) {
      info(`Run terminé [${state.status}]`)
    } else {
      info(`Aucune phase prête — phases en cours ou toutes complètes`)
    }
    return
  }

  // ── Estimation préventive (sauf --no-estimate) ─────────────────────────────
  if (!args.includes('--no-estimate') && readyPhases.length > 0) {
    try {
      // B6 — router.js exporte `loadState` (pas `loadRouterState`) : l'ancien
      // destructuring donnait undefined, le ternaire le masquait en {} et
      // estimateRun retombait TOUJOURS sur ses valeurs par défaut (50k tokens /
      // 30s / 50% de succès), rendant l'estimation préventive purement décorative.
      const { loadState: loadRouterState } = require('./router.js')
      const routerState = typeof loadRouterState === 'function' ? loadRouterState() : { priors: {} }
      const estimates = estimateRun(readyPhases, routerState)
      if (estimates.length > 0) {
        console.log(`\n${C.cyan}${C.bold}Estimation des phases :${C.reset}`)
        console.log(formatEstimate(estimates))
      }
    } catch (e) {
      // Ne plus avaler l'erreur en silence (c'est ce qui a masqué B6 : mauvais nom
      // d'export → estimation muette sur les défauts pendant des mois).
      require('./logger').warn('estimate', 'estimation préventive indisponible', { runId: id, error: e?.message })
    }
  }

  const topo = analyzeTopology(state, pipelineDef)

  if (readyPhases.length === 1) {
    console.log(`\n${C.bold}PHASE SUIVANTE (séquentielle) :${C.reset}\n`)
    const p = readyPhases[0]
    console.log(`  ${C.cyan}→${C.reset} ${C.bold}${p.id}${C.reset}  [agent: ${p.agent}]  ${C.gray}${p.label || ''}${C.reset}`)
    console.log(`\n  node run.js start ${id} ${p.id}`)
  } else {
    if (topo.topology === 'parallel_mesh') {
      console.log(`\n${C.cyan}${C.bold}LANCER SIMULTANÉMENT (utiliser Task multiple dans Claude Code) :${C.reset}\n`)
    } else {
      console.log(`\n${C.bold}${readyPhases.length} phases prêtes :${C.reset}\n`)
    }
    for (const p of readyPhases) {
      console.log(`  ${C.cyan}→${C.reset} ${C.bold}${p.id}${C.reset}  [agent: ${p.agent}]  ${C.gray}${p.label || ''}${C.reset}`)
    }
    console.log(`\n  ${C.yellow}Déléguer aux ${readyPhases.length} agents simultanément via Task tool.${C.reset}`)
    for (const p of readyPhases) {
      console.log(`  node run.js start ${id} ${p.id}`)
    }
  }

  // Afficher la topologie
  if (topo.topology === 'parallel_mesh' && topo.parallelizable.length >= 2) {
    console.log(`\n${C.cyan}PARALLEL_MESH${C.reset} — ${topo.parallelizable.length} phases parallélisables (${topo.ratio}%)`)
    console.log(`Lancer simultanément : ${topo.parallelizable.join(', ')}`)
  }
}

function cmdList() {
  if (!existsSync(RUNS_DIR)) { info('Aucun run enregistré'); return }
  const runs = readdirSync(RUNS_DIR).filter(d => existsSync(join(RUNS_DIR, d, 'state.json')))
  if (!runs.length) { info('Aucun run enregistré'); return }

  console.log(`\n${C.bold}Runs enregistrés :${C.reset}\n`)
  for (const id of runs.reverse().slice(0, 20)) {
    const state = safeReadJson(join(RUNS_DIR, id, 'state.json'), {})
    const icon = STATUS_ICONS[state.status] || '?'
    const elapsed = state.completedAt
      ? `${Math.round((new Date(state.completedAt) - new Date(state.startedAt)) / 1000)}s`
      : `${Math.round((Date.now() - new Date(state.startedAt)) / 1000)}s`
    const costStr = state.totalCost ? ` $${state.totalCost.toFixed(4)}` : ''
    console.log(`  ${icon} ${C.bold}${state.args.name}${C.reset}  ${C.gray}[${state.status}]  ${elapsed}${costStr}  ${id}${C.reset}`)
  }
  console.log('')
}


// ── reset-status (ex-« rollback ») ────────────────────────────────────────────
//
// E12 (d) — ATTENTION : cette commande REMET DES STATUTS, elle ne restaure AUCUNE
// donnée (ni schéma, ni fichier, ni ligne). L'ancien nom `rollback` laissait croire
// à un rollback de données : il reste un alias déprécié qui l'affiche en clair.
// Pour annuler un EFFET DE BORD (ex. migration de données en échec), voir la
// compensation : `run.js compensation <runId> <phaseId> approve|skip`.

const RESET_STATUS_NOTE = 'reset-status remet des statuts dans state.json — AUCUNE donnée n\'est restaurée (pour un effet de bord : run.js compensation)'

function cmdResetStatus(args, { deprecatedAlias = false } = {}) {
  const [id, phaseId] = args
  if (!id) { console.error('Usage: run.js reset-status <runId> [<phaseId>]'); process.exit(1) }
  if (deprecatedAlias) warn(`« rollback » est un alias déprécié de « reset-status » : ${RESET_STATUS_NOTE}`)

  if (!acquireLock(id)) { console.error('Run verrouillé — réessayer'); process.exit(1) }
  try {
    const state = loadState(id)

    if (phaseId) {
      // Une phase précise → repasse en 'pending' (statut seulement)
      if (!state.phases[phaseId]) { console.error(`Phase inconnue: ${phaseId}`); process.exit(1) }
      if (state.phases[phaseId].status === 'dormant' || state.phases[phaseId].compensationFor) {
        console.error(`'${phaseId}' est une phase de compensation : utiliser run.js compensation ${id} ${phaseId} approve|skip`)
        process.exit(1)
      }
      state.phases[phaseId].status      = 'pending'
      state.phases[phaseId].startedAt   = undefined
      state.phases[phaseId].completedAt = undefined
      state.phases[phaseId].summary     = undefined
      // M1 — la phase compensée redevient exécutable : sa compensation non exécutée
      // retourne en sommeil (elle ne redeviendra prête que sur un nouvel échec définitif).
      const rearmed = compensation.rearm(state, loadPipeline(state.pipeline), phaseId)
      state.status = 'running'
      saveState(state)
      runLog(id, 'warn', 'run.reset_status', { scope: phaseId, rearmed })
      ok(`Phase '${phaseId}' repassée en pending (statut seulement — aucune donnée restaurée)`)
    } else {
      // Run entier → marqué rolled_back (statut seulement)
      state.status = 'rolled_back'
      state.completedAt = ts()
      saveState(state)
      runLog(id, 'warn', 'run.reset_status', { scope: 'full' })
      warn(`Run '${id}' marqué rolled_back (statut seulement — aucune donnée restaurée)`)
    }
    appendAudit('run.reset_status', id, 'phase=' + (phaseId ?? 'all'))
  } finally {
    releaseLock(id)
  }
}

/** Alias déprécié — conservé pour la compatibilité CLI/RPC (`run.rollback`). */
function cmdRollback(args) { return cmdResetStatus(args, { deprecatedAlias: true }) }

// ── Compensation (E12) ────────────────────────────────────────────────────────

/**
 * R-CORE-03 — phases `running` dont le processus propriétaire est mort (ada run tué, terminal
 * fermé, OOM) : remises en `retrying` immédiat (nouvelle tentative au prochain start), ou
 * `failed` au-delà de maxRetries. Écrit sous verrou seulement s'il y a quelque chose à faire ;
 * ne lève jamais (appelé par `next` et par le RPC `run.next`). @returns {string[]}
 */
function sweepOrphans(id) {
  // Le paquet rapproche d’abord la tentative orpheline avec son reçu durable.
  if (process.env.ADA_CORE_PACKAGED === '1') return []
  try {
    const p = statePath(id)
    if (!existsSync(p)) return []
    const isOrphan = ph => ph && ph.status === 'running' && phaseOwnerStatus(ph) === 'dead'
    const probe = atomicJson.readJsonTolerant(p).data
    if (!probe || !Object.values(probe.phases || {}).some(isOrphan)) return []
    if (!acquireLock(id, { wait: false })) return []
    try {
      const state = loadState(id)
      const pipelineDef = loadPipeline(state.pipeline)
      const orphans = Object.entries(state.phases || {}).filter(([, ph]) => isOrphan(ph)).map(([pid]) => pid)
      if (!orphans.length) return []
      for (const phaseId of orphans) {
        const ph = state.phases[phaseId]
        const max = pipelineDef.phases.find(d => d.id === phaseId)?.maxRetries || 0
        const reason = `propriétaire mort (pid ${ph.owner.pid}) — phase orpheline`
        ph.orphanedAt = ts()
        ph.error = reason
        if ((ph.retries || 0) < max) {
          ph.retries = (ph.retries || 0) + 1
          ph.status = 'retrying'
          ph.retryAt = ts()
        } else {
          // Reprises épuisées : échec définitif (décision humaine ; aucune compensation automatique).
          ph.status = 'failed'
          ph.completedAt = ts()
          if (ph.required !== false) state.status = 'failed'
        }
        if (state.activePhase === phaseId) state.activePhase = null
        runLog(id, 'warn', 'phase.orphaned', { phaseId, ownerPid: ph.owner.pid, status: ph.status })
        appendAudit('phase.orphaned', phaseId, `runId=${id} status=${ph.status}`)
        emitIPC('run.phase.failed', { runId: id, phaseId, agent: ph.agent, error: reason, retryable: ph.status === 'retrying', cause: 'orphaned' })
      }
      saveState(state)
      return orphans
    } finally {
      releaseLock(id)
    }
  } catch { return [] }
}

/**
 * Passe en `needs_decision` les compensations dont l'échéance d'approbation est
 * dépassée. Écrit sous verrou seulement s'il y a quelque chose à faire ; ne lève
 * jamais (appelé par `next` et par le RPC `run.next`). @returns {string[]}
 */
function sweepCompensations(id) {
  try {
    const p = statePath(id)
    if (!existsSync(p)) return []
    const probe = readJson(p)
    if (!compensation.sweepExpired(probe).length) return []
    if (!acquireLock(id)) return []
    try {
      const state = readJson(p)
      const expired = compensation.sweepExpired(state)
      if (!expired.length) return []
      saveState(state)
      for (const phaseId of expired) {
        const ph = state.phases[phaseId]
        runLog(id, 'warn', 'phase.compensation_expired', { phaseId, compensationFor: ph.compensationFor })
        appendAudit('phase.compensation_expired', phaseId, `runId=${id}`)
        emitIPC('run.phase.needs_decision', {
          runId: id, phaseId, agent: ph.agent, cause: 'compensation_timeout',
          compensationFor: ph.compensationFor, reason: 'compensation non approuvée avant l\'échéance',
        })
      }
      return expired
    } finally {
      releaseLock(id)
    }
  } catch { return [] }
}

/**
 * `compensation <runId>` : liste les compensations en attente / à décider.
 * `compensation <runId> <phaseId> approve|skip [--by <qui>] [--reason <txt>]` :
 *   approve ⇒ la phase devient `pending` (exécutable) ; skip ⇒ `needs_decision`.
 */
function cmdCompensation(args) {
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
  const by = opt('--by')
  const reasonArg = opt('--reason')
  const positional = args.filter((a, i) => !a.startsWith('--') && !['--by', '--reason'].includes(args[i - 1]))
  const [id, phaseId, decision] = positional
  if (!id) { console.error('Usage: run.js compensation <runId> [<phaseId> approve|skip [--by <qui>] [--reason <txt>]]'); process.exit(1) }
  if (phaseId && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(phaseId)) { console.error(`Invalid phaseId: "${phaseId}"`); process.exit(1) }
  if (by != null && !/^[\w.@ -]{1,64}$/.test(by)) { console.error('--by invalide'); process.exit(1) }

  loadState(id) // valide runId + schéma
  sweepCompensations(id)

  if (!phaseId) {
    const state = loadState(id)
    const v = compensationView(state, loadPipeline(state.pipeline))
    if (args.includes('--json')) { console.log(JSON.stringify({ runId: id, ...v }, null, 2)); return }
    if (!v.awaitingApproval.length && !v.needsDecision.length) { info('Aucune compensation en attente.'); return }
    for (const a of v.awaitingApproval) console.log(`  ⏸ ${a.phaseId} (pour ${a.compensationFor}) — échéance ${a.approvalDeadline}\n    ${a.warning}`)
    for (const d of v.needsDecision) console.log(`  ? ${d.phaseId} (pour ${d.compensationFor}) — ${d.approval?.decision ?? ''}`)
    return
  }

  let reason = reasonArg || null
  if (reason) {
    try { require('./ada-defence.js').assertSafe(reason, 'run.compensation.reason') } catch (e) {
      if (e && e.type === 'INJECTION') reason = '[REDACTED — injection détectée]'
    }
  }

  if (!acquireLock(id)) { console.error('Run verrouillé — réessayer'); process.exit(1) }
  let kernelRestore = false
  try {
    const state = loadState(id)
    let res
    try {
      res = compensation.decide(state, phaseId, decision, { by, reason, force: args.includes('--force') })
    } catch (e) {
      releaseLock(id)
      console.error(e.message)
      process.exit(1)
    }
    saveState(state)
    const ph = state.phases[phaseId]
    runLog(id, 'warn', 'phase.compensation_resolved', { phaseId, decision, by: by || null })
    appendAudit('phase.compensation_resolved', phaseId, `runId=${id} decision=${decision} by=${by || '-'}` + (args.includes('--force') ? ' forced=1' : ''))
    emitIPC('run.phase.compensation_resolved', { runId: id, phaseId, compensationFor: ph.compensationFor, decision, by: by || null, status: res.status })
    if (decision === 'approve') {
      ok(`Compensation '${phaseId}' approuvée`)
      kernelRestore = isRestorePhase(state, phaseId)
      if (!kernelRestore) console.log(`  node run.js start ${id} ${phaseId}`)
    } else {
      emitIPC('run.phase.needs_decision', { runId: id, phaseId, agent: ph.agent, cause: 'compensation_refused', compensationFor: ph.compensationFor, reason: reason || 'compensation refusée' })
      warn(`Compensation '${phaseId}' refusée — run en needs_decision (intervention manuelle requise)`)
    }
  } finally {
    releaseLock(id)
  }
  // RM1 — l'approbation d'une restauration l'EXÉCUTE (noyau, déterministe, sans moteur LLM) :
  // restore-manifest.json écrit, run `compensated` ou phase `failed` + run `needs_decision`.
  if (kernelRestore) {
    info(`Restauration exécutée par le noyau (snapshot-restore ${id})…`)
    const r = executeKernelRestore(id, phaseId, { clean: true })
    if (!r.ok) {
      fail(`Restauration '${phaseId}' en échec : ${r.reason}`)
      console.log(`  Run en needs_decision — manifeste : runs/${id}/snapshots/restore-manifest.json`)
      console.log(`  Relancer après correction : node run.js snapshot-restore ${id}`)
      process.exit(1)
    }
    const v = r.restore.verification
    ok(`Snapshot restauré par le noyau — sha256 ${r.manifest.sha256} — vérification ${v.mode} : diff ${v.diff} — run compensated`)
  }
}

// ── Snapshot noyau (revue v4 B1 / M2 / M3, re-mesures RM1) ─────────────────────
//
// `snapshot-take`    : pg_dump exécuté PAR LE NOYAU (URL décomposée en PG*,
//                      mot de passe dans un PGPASSFILE 0600 temporaire — jamais
//                      en argv) puis manifeste ;
// `snapshot-record`  : manifeste d'un dump déjà écrit dans runs/<id>/snapshots/
//                      (équivalent documenté dans RESTORE.md) ;
// `snapshot-restore` : RESTAURATION EXÉCUTÉE PAR LE NOYAU (RM1) d'une compensation
//                      APPROUVÉE — relance humaine après un échec ; l'approbation
//                      (`compensation … approve`) l'exécute directement. sha256
//                      complet vérifié avant pg_restore ; jamais confiée à un agent
//                      (sous le sandbox Codex, `pg_restore` ne joint pas PostgreSQL).
// Base CIBLE (RM1 défaut 4) : `ADA_TARGET_DATABASE_URL` (env) ou projet du run
// (`.ada/project.json`, `.env`) — jamais la DATABASE_URL ambiante (celle de l'API) ;
// `--env-var <NOM>` reste un choix explicite.

function snapshotArgs(args, usage) {
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
  const [id] = args.filter((a, i) => !a.startsWith('--') && !['--env-var', '--file'].includes(args[i - 1]))
  if (!id) { console.error(usage); process.exit(1) }
  validateRunId(id)
  const envVar = opt('--env-var') || null
  if (envVar != null && !/^[A-Z_][A-Z0-9_]{0,63}$/.test(envVar)) { console.error('--env-var invalide'); process.exit(1) }
  const file = opt('--file') || pgSnapshot.DEFAULT_DUMP
  return { id, envVar, file, clean: !args.includes('--no-clean') }
}

/**
 * RM1 — URL de la base cible du run. `--env-var` explicite > ADA_TARGET_DATABASE_URL >
 * projet du run (state.args.projectDir, sinon cwd). @returns {{ url: string|null, source: string|null, reason: string|null }}
 */
function targetDatabaseFor(state, envVar = null) {
  const targetDb = require('./target-db.js')
  if (envVar) {
    const v = process.env[envVar]
    return v ? { url: v, source: `env:${envVar}`, reason: null } : { url: null, source: null, reason: `variable d'environnement ${envVar} absente` }
  }
  const projectDir = state?.args?.projectDir || process.cwd()
  const r = targetDb.resolveTargetDatabaseUrl({ env: process.env, projectDir })
  return r.url ? { ...r, reason: null } : { url: null, source: null, reason: targetDb.MISSING_HINT }
}

/** Phase snapshot en cours du run (garde : le snapshot ne se prend que pendant sa phase). */
function runningSnapshotPhase(state) {
  return Object.entries(state.phases).find(([, ph]) => ph.snapshot === true && ph.status === 'running')
}

/**
 * L4 B04 — phase de restauration : déclarée `restore: true` (pipelines.json /
 * state). RM1 — une phase de restauration est EXÉCUTÉE PAR LE NOYAU : jamais
 * distribuée à un agent (`next`), jamais démarrée par `start`.
 */
function isRestorePhase(state, phaseId) {
  const ph = state.phases[phaseId]
  if (!ph) return false
  if (ph.restore === true) return true
  try {
    const def = loadPipeline(state.pipeline).phases.find(p => p.id === phaseId)
    if (def && def.restore === true) return true
  } catch {}
  return false
}

/** L4 B04 — restauration en échec : phase `failed`, run `needs_decision` (jamais `compensated`). Mute `state`. */
function markRestoreFailed(state, id, phaseId, reason) {
  const ph = state.phases[phaseId]
  ph.status = 'failed'
  ph.completedAt = ts()
  ph.error = reason
  state.status = 'needs_decision'
  state.activePhase = null
  runLog(id, 'error', 'snapshot.restore_failed', { phaseId, reason })
  appendAudit('snapshot.restore_failed', phaseId, `runId=${id}`)
  emitIPC('run.phase.failed', { runId: id, phaseId, agent: ph.agent, error: reason, retryable: false, tokens: null, cost: null })
  emitIPC('run.phase.needs_decision', { runId: id, phaseId, agent: ph.agent, cause: 'restore_failed', compensationFor: ph.compensationFor || null, reason })
}

/**
 * RM1 (défaut 3) — avant d'exposer une compensation de restauration en
 * `awaiting_approval`, le noyau vérifie le manifeste du snapshot (sha256 complet) :
 * dump absent / altéré ⇒ compensation `failed`, run `needs_decision` (aucune
 * approbation proposée pour une restauration impossible). Mute `state`.
 * @returns {string|null} raison du refus, sinon null
 */
function precheckRestoreSnapshot(state, id, compPhaseId) {
  if (!isRestorePhase(state, compPhaseId)) return null
  const v = pgSnapshot.verifyManifest(compensation.snapshotDir(RUNS_DIR, id), { full: true })
  if (v.ok) return null
  const ph = state.phases[compPhaseId]
  const reason = `snapshot inutilisable — compensation impossible : ${v.reason}`
  ph.status = 'failed'
  ph.completedAt = ts()
  ph.error = reason
  delete ph.approvalDeadline
  state.status = 'needs_decision'
  state.activePhase = null
  runLog(id, 'error', 'snapshot.invalid', { phaseId: compPhaseId, reason })
  appendAudit('snapshot.invalid', compPhaseId, `runId=${id}`)
  emitIPC('run.phase.needs_decision', { runId: id, phaseId: compPhaseId, agent: ph.agent, cause: 'snapshot_invalid', compensationFor: ph.compensationFor || null, reason })
  return reason
}

/**
 * RM1 — restauration EXÉCUTÉE PAR LE NOYAU (aucun moteur LLM, aucun prompt) d'une
 * compensation approuvée : `pending|failed|retrying` ⇒ `running` (sous verrou),
 * pg_restore HORS verrou (le verrou expire à 10 s), puis conclusion sous verrou :
 * `completed` + run `compensated`, ou `failed` + run `needs_decision`.
 * Le manifeste `restore-manifest.json` est écrit à chaque tentative.
 * @returns {{ ok: boolean, reason: string|null, restore?: object, manifest?: object }}
 */
function executeKernelRestore(id, phaseId, { clean = true, envVar = null } = {}) {
  // 1. Transition vers `running` sous verrou (gardes : approbation, phase compensée inactive).
  if (!acquireLock(id)) return { ok: false, reason: 'Run verrouillé — réessayer', locked: true }
  let state
  try {
    state = loadState(id)
    const ph = state.phases[phaseId]
    if (!ph || !isRestorePhase(state, phaseId)) return { ok: false, reason: `phase de restauration inconnue : ${phaseId}`, refused: true }
    if (ph.approval?.decision !== 'approve') return { ok: false, reason: `compensation '${phaseId}' non approuvée (statut ${ph.status}) — node run.js compensation ${id} ${phaseId} approve`, refused: true }
    if (!['pending', 'failed', 'retrying', 'running'].includes(ph.status)) return { ok: false, reason: `compensation '${phaseId}' en statut ${ph.status} : restauration refusée`, refused: true }
    const blocking = compensation.compensatedPhaseBlocking(state, phaseId)
    if (blocking) return { ok: false, reason: `la phase compensée '${ph.compensationFor}' est '${blocking}'`, refused: true }
    ph.status = 'running'
    ph.startedAt = ts()
    ph.executor = 'kernel'
    delete ph.error
    delete ph.completedAt
    state.status = 'running'
    state.activePhase = phaseId
    saveState(state)
    runLog(id, 'info', 'phase.started', { phaseId, agent: ph.agent, executor: 'kernel' })
    emitIPC('run.phase.started', { runId: id, phaseId, agent: ph.agent, executor: 'kernel' })
  } finally { releaseLock(id) }

  // 2. Restauration (hors verrou) : base cible, sha256, pg_restore, vérification.
  const target = targetDatabaseFor(state, envVar)
  let outcome
  const snapshotDir = compensation.snapshotDir(RUNS_DIR, id)
  if (!target.url) {
    outcome = { ok: false, reason: `restauration refusée : ${target.reason}` }
    try {
      pgSnapshot.ensureSnapshotDir(snapshotDir)
      const rec = { version: 1, ok: false, runId: id, phaseId, executor: 'kernel', clean, startedAt: ts(), finishedAt: ts(), exitCode: null, dumpFile: null, dumpSha256: null, verification: null, reason: outcome.reason }
      require('fs').writeFileSync(join(snapshotDir, pgSnapshot.RESTORE_MANIFEST), JSON.stringify(rec, null, 2), { mode: 0o600 })
    } catch {}
  } else {
    try {
      const { manifest, restore } = pgSnapshot.restoreSnapshot({
        url: target.url, snapshotDir, clean, context: { runId: id, phaseId, executor: 'kernel', targetSource: target.source },
      })
      outcome = { ok: true, reason: null, manifest, restore }
    } catch (e) {
      outcome = { ok: false, reason: e && e.restoreManifest ? `restauration en échec : ${e.message}` : `restauration impossible : ${e?.message || e}` }
    }
  }

  // 3. Conclusion sous verrou (le verrou de 10 s a pu expirer pendant pg_restore : on le reprend).
  let locked = false
  for (let i = 0; i < 50 && !locked; i++) {
    locked = acquireLock(id)
    if (!locked) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100) } catch {} }
  }
  if (!locked) return { ok: false, reason: `${outcome.reason || 'restauration réussie'} — état non mis à jour (run verrouillé)` }
  try {
    const st = loadState(id)
    const ph = st.phases[phaseId]
    if (ph.status !== 'running') return { ok: false, reason: `phase ${phaseId} modifiée pendant la restauration (statut ${ph.status})` }
    if (!outcome.ok) {
      markRestoreFailed(st, id, phaseId, outcome.reason)
      saveState(st)
      return outcome
    }
    const v = outcome.restore.verification
    ph.status = 'completed'
    ph.completedAt = ts()
    ph.summary = `Snapshot restauré par le noyau (${clean ? '--clean' : '--no-clean'}) — sha256 ${outcome.manifest.sha256} — vérification ${v.mode} : diff ${v.diff}`
    ph.restoreVerified = { finishedAt: outcome.restore.finishedAt, dumpSha256: outcome.restore.dumpSha256, mode: v.mode, diff: v.diff }
    // Aucun moteur LLM : 0 token est la mesure exacte (source explicite, pas une télémétrie manquante).
    ph.tokens = 0
    ph.cost = 0
    ph.tokensSource = 'kernel'
    st.status = 'compensated'
    st.completedAt = ts()
    st.activePhase = null
    saveState(st)
    const durationMs = ph.startedAt ? Date.now() - Date.parse(ph.startedAt) : null
    runLog(id, 'warn', 'snapshot.restored', { phaseId, sha256: outcome.manifest.sha256, clean, verification: v.mode, diff: v.diff, executor: 'kernel' })
    appendAudit('snapshot.restored', phaseId, `runId=${id} sha256=${outcome.manifest.sha256} clean=${clean} diff=${v.diff} executor=kernel`)
    emitIPC('run.phase.completed', { runId: id, phaseId, agent: ph.agent, tokens: 0, cost: 0, durationMs, model: null, executor: 'kernel' })
    emitIPC('run.compensated', { runId: id, pipeline: st.pipeline, phaseId, compensationFor: ph.compensationFor })
    runLog(id, 'warn', 'run.compensated', { phaseId, compensationFor: ph.compensationFor })
    appendAudit('phase.compensated', phaseId, 'runId=' + id + ' for=' + ph.compensationFor)
    return outcome
  } finally { releaseLock(id) }
}

function cmdSnapshotTake(args) {
  const { id, envVar, file } = snapshotArgs(args, 'Usage: run.js snapshot-take <runId> [--env-var <NOM>] [--file <nom.dump>]')
  const state = loadState(id)
  if (!runningSnapshotPhase(state)) { fail('snapshot-take refusé : aucune phase snapshot en cours (node run.js start <runId> snapshot)'); process.exit(1) }
  const target = targetDatabaseFor(state, envVar)
  if (!target.url) { fail(`snapshot-take : ${target.reason}`); process.exit(1) }
  try {
    const { manifest } = pgSnapshot.takeSnapshot({ url: target.url, snapshotDir: compensation.snapshotDir(RUNS_DIR, id), file })
    if (manifest.fingerprintError) warn(`snapshot-take : empreinte de la base indisponible (${manifest.fingerprintError}) — vérification post-restauration limitée aux tables du dump`)
    runLog(id, 'info', 'snapshot.taken', { file: manifest.file, sha256: manifest.sha256, size: manifest.size, tables: manifest.fingerprint?.tableCount ?? null, rows: manifest.fingerprint?.rowCount ?? null, targetSource: target.source })
    appendAudit('snapshot.taken', id, `sha256=${manifest.sha256} size=${manifest.size}`)
    ok(`Snapshot ${manifest.file} — ${manifest.size} octets — sha256 ${manifest.sha256} (base cible : ${target.source})`)
  } catch (e) {
    // Le message ne contient jamais l'URL (prepareEnv ne la recopie pas).
    fail(`snapshot-take : ${e.message}`)
    process.exit(1)
  }
}

function cmdSnapshotRecord(args) {
  const { id, file, envVar } = snapshotArgs(args, 'Usage: run.js snapshot-record <runId> [--file <nom.dump>] [--env-var <NOM>]')
  const state = loadState(id)
  if (!runningSnapshotPhase(state)) { fail('snapshot-record refusé : aucune phase snapshot en cours'); process.exit(1) }
  try {
    // L4 B04 — empreinte de la base si la base cible est connue (sinon vérification
    // post-restauration dégradée : tables du dump).
    let fingerprint = null
    let fingerprintError = null
    const target = targetDatabaseFor(state, envVar)
    if (target.url) {
      const { env, cleanup } = pgSnapshot.prepareEnv(target.url)
      try { fingerprint = pgSnapshot.fingerprintDb({ env }) } catch (e) { fingerprintError = e.message } finally { cleanup() }
    } else {
      fingerprintError = 'base cible absente : pas d\'empreinte (vérification post-restauration limitée aux tables du dump)'
    }
    const m = pgSnapshot.recordManifest(compensation.snapshotDir(RUNS_DIR, id), { file, tool: 'external', fingerprint, fingerprintError })
    if (fingerprintError) warn(`snapshot-record : ${fingerprintError}`)
    runLog(id, 'info', 'snapshot.recorded', { file: m.file, sha256: m.sha256, size: m.size })
    appendAudit('snapshot.recorded', id, `sha256=${m.sha256} size=${m.size}`)
    ok(`Manifeste écrit : ${m.file} — ${m.size} octets — sha256 ${m.sha256}`)
  } catch (e) {
    fail(`snapshot-record : ${e.message}`)
    process.exit(1)
  }
}

/**
 * RM1 — relance HUMAINE de la restauration noyau d'une compensation approuvée
 * (après un échec : dump rétabli, base joignable…). Même chemin que l'approbation.
 */
function cmdSnapshotRestore(args) {
  const { id, envVar, clean } = snapshotArgs(args, 'Usage: run.js snapshot-restore <runId> [--no-clean] [--env-var <NOM>]')
  const state0 = loadState(id)
  const comp = Object.entries(state0.phases).find(([pid, ph]) => ph.compensationFor && isRestorePhase(state0, pid))
  if (!comp) { fail('snapshot-restore refusé : aucune compensation de restauration déclenchée sur ce run'); process.exit(1) }
  const [phaseId] = comp
  const res = executeKernelRestore(id, phaseId, { clean, envVar })
  if (!res.ok) {
    fail(`snapshot-restore : ${res.reason}`)
    if (!res.refused && !res.locked) console.log(`  Phase '${phaseId}' en échec, run en needs_decision — manifeste : runs/${id}/snapshots/restore-manifest.json`)
    process.exit(1)
  }
  const v = res.restore.verification
  ok(`Snapshot restauré par le noyau (${clean ? '--clean' : '--no-clean'}) — sha256 ${res.manifest.sha256} vérifié — vérification ${v.mode} : diff ${v.diff} — run compensated`)
}

// ── Retry ─────────────────────────────────────────────────────────────────────

function cmdRetry(args) {
  const [id, ...rest] = args
  if (!id) { console.error('Usage: run.js retry <runId> [--phase <phaseId> | <phaseId>]'); process.exit(1) }
  validateRunId(id)
  // phaseId optionnel : ne relance QUE cette phase (reprise d'une phase en échec/décision).
  const pi = rest.indexOf('--phase')
  const onlyPhase = pi >= 0 ? rest[pi + 1] : rest.find(a => !a.startsWith('--'))
  if ((pi >= 0 && !onlyPhase) || (onlyPhase !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(onlyPhase))) {
    console.error(`Invalid phaseId: "${onlyPhase ?? ''}"`); process.exit(1)
  }
  if (!acquireLock(id)) { console.error('Run verrouillé — réessayer'); process.exit(1) }
  try {
    const state = loadState(id)
    // Reset only failed phases (skipped phases were intentionally skipped by flags — don't touch them)
    let resetCount = 0
    if (onlyPhase && !state.phases[onlyPhase]) { releaseLock(id); console.error(`Phase inconnue : ${onlyPhase}`); process.exit(1) }
    const retryPipeline = loadPipeline(state.pipeline)
    // M1 — retry ciblé d'une compensation : seulement si la phase compensée n'est
    // ni exécutable ni en cours (sinon les deux deviendraient prêtes ensemble).
    if (onlyPhase && state.phases[onlyPhase].compensationFor) {
      const blocking = compensation.compensatedPhaseBlocking(state, onlyPhase)
      if (blocking) {
        releaseLock(id)
        console.error(`Retry refusé : la phase compensée '${state.phases[onlyPhase].compensationFor}' est '${blocking}'`)
        process.exit(1)
      }
    }
    const rearmed = []
    for (const [phaseId, phase] of Object.entries(state.phases)) {
      if (onlyPhase && phaseId !== onlyPhase) continue
      // M1 — un retry GLOBAL ne relance jamais une compensation : elle est remise
      // en sommeil par le rearm de la phase compensée (ci-dessous).
      if (!onlyPhase && phase.compensationFor) continue
      if (phase.status === 'failed') {
        state.phases[phaseId] = {
          ...phase,
          status: 'pending',
          startedAt: undefined,
          completedAt: undefined,
          error: undefined,
          summary: undefined,
          retries: 0,
        }
        resetCount++
        // E12 — la phase compensée est relancée : sa compensation (non exécutée ou en échec) redevient dormante.
        if (!phase.compensationFor) rearmed.push(...compensation.rearm(state, retryPipeline, phaseId))
      }
    }
    state.status = resetCount > 0 ? 'running' : state.status
    saveState(state)
    console.log(`✓ Retry: ${resetCount} phase(s) remises en pending — run ${id}`)
    if (rearmed.length) console.log(`  Compensation(s) remise(s) en sommeil : ${rearmed.join(', ')}`)
    appendAudit('run.retry', id, `phases_reset=${resetCount}` + (rearmed.length ? ` rearmed=${rearmed.join(',')}` : ''))
  } finally {
    releaseLock(id)
  }
}

// ── Sélection d'agent par phase (A0 — routing Thompson activé) ────────────────

/**
 * Sélectionne l'agent d'une phase, en DEUX régimes strictement séparés :
 *
 *  1. Choix de STACK (B1) — si l'agent déclaré appartient à une famille de stacks
 *     mutuellement exclusives (nestjs↔drf), la sélection est déterministe : la
 *     stack déclarée du run (state.args.backend, allowlistée à l'init) gagne
 *     TOUJOURS. Jamais de Thompson : un projet est NestJS OU Django, ce n'est pas
 *     une préférence que l'on apprend. Couvre aussi les pipelines qui déclarent
 *     'nestjs' sans agentSelector (bug-fix.fix, saas-bootstrap.backend,
 *     perf-audit.fixes) — auparavant un run `--backend drf` y recevait nestjs.
 *
 *  2. Choix SUBSTITUABLE — plusieurs agents objectivement qualifiés pour la même
 *     phase (review: reviewer↔security-auditor…) : Thompson arbitre, c'est son
 *     rôle légitime.
 *
 * ⚠ Garde-fou : PHASE_CANDIDATES est indexé par phase.id NU, or le même id existe
 * dans plusieurs pipelines avec des agents de familles différentes ('review' =
 * reviewer dans feature, technical-architect dans api-design, performance-analyst
 * dans perf-audit). Le router n'est donc consulté QUE si l'agent déclaré par le
 * pipeline figure parmi les candidats — sinon le pipeline garde son agent. Sans
 * ce garde-fou, ajouter un 2ᵉ candidat à un id partagé substituerait un agent
 * hors-sujet dans les autres pipelines.
 *
 * @param {PipelinePhase} phase
 * @param {RunState} state
 * @returns {{ agent: string, source: 'router'|'stack'|'static', reason: string, confidence: string|number }}
 */
/**
 * C03/C11 — estimation (tokens, coût, durée, succès) d'une phase, depuis les priors du
 * routeur. `basis` = 'priors' si un prior (phase:agent ou phase) existe, sinon 'defaults'.
 * Sans prior, les tokens par défaut sont modulés par la taille de la description du run.
 */
function estimatePhase(phaseLike, state, routerState) {
  const rs = routerState || (() => {
    try { return require('./router.js').loadState() } catch { return { priors: {} } }
  })()
  const e = estimateRun([phaseLike], rs)[0]
  const priors = rs?.priors || {}
  const key = phaseLike.agent ? `${phaseLike.id}:${phaseLike.agent}` : phaseLike.id
  const hasPrior = !!(priors[key] || priors[phaseLike.id])
  let tokens = e.estimatedTokens
  let costUsd = e.estimatedCostUsd
  if (!hasPrior) {
    const chars = String(state?.args?.name || '').length
    const factor = Math.min(2, Math.max(0.5, 0.5 + chars / 600))
    tokens = Math.round(tokens * factor)
    costUsd = e.estimatedCostUsd * factor
  }
  return {
    tokens,
    cost: costUsd,
    durationMs: e.estimatedDurationMs,
    successProb: e.successRate,
    basis: hasPrior ? 'priors' : 'defaults',
  }
}

function selectAgentForPhase(phase, state) {
  const staticAgent = phase.agentSelector === 'backend'
    ? (state.args?.backend === 'drf' ? phase.agentAlt : phase.agent)
    : phase.agent
  try {
    const { recommendWithContext, PHASE_CANDIDATES, stackFamilyOf } = require('./router.js')

    // ── 1. Famille de stacks → déterministe, jamais appris ────────────────────
    const family = typeof stackFamilyOf === 'function' ? stackFamilyOf(staticAgent) : null
    if (family && family.name === 'backend') {
      const declared = state.args?.backend
      if (declared && family.agents.includes(declared)) {
        return {
          agent:      declared,
          source:     'stack',
          reason:     `Stack backend déclarée du run (${declared}) — choix déterministe, jamais arbitré par Thompson`,
          confidence: 'stack',
        }
      }
      // Stack non déclarée → on garde l'agent du pipeline (déterministe aussi).
      return { agent: staticAgent, source: 'static', reason: 'stack non déclarée — agent du pipeline', confidence: 'stack' }
    }

    // ── 2. Choix réellement substituable → Thompson ───────────────────────────
    const candidates = PHASE_CANDIDATES[phase.id]
    if (candidates && candidates.length > 1 && candidates.includes(staticAgent) && typeof recommendWithContext === 'function') {
      // C03 — contexte réel : stack du run, taille de la description, estimation de tokens
      const est = estimatePhase({ id: phase.id, agent: staticAgent, tier: phase.tier }, state)
      const context = {
        hint: staticAgent,
        stack: state.args?.backend ?? null,
        descriptionChars: String(state.args?.name || '').length,
        tokenEstimate: est.tokens,
      }
      const r = recommendWithContext(phase.id, staticAgent, { candidates, context })
      if (r && r.agent) return { agent: r.agent, source: 'router', reason: r.reason || 'thompson', confidence: r.confidence ?? 'none' }
    }
  } catch (e) {
    require('./logger').warn('router', 'selectAgentForPhase échec — fallback statique', { phase: phase?.id, error: e?.message })
  }
  return { agent: staticAgent, source: 'static', reason: 'static', confidence: 'none' }
}

// ── Model recommendation par tier ────────────────────────────────────────────

/**
 * Retourne le modèle recommandé selon le tier de la phase.
 * Délègue à router.js (source de vérité) avec fallback inline aligné sur l'ADR.
 * @param {number} tier
 * @returns {string}
 */
function recommendModel(tier) {
  try { return require('./router.js').recommendModel(tier) } catch (e) {
    require('./logger').warn('router', 'recommendModel failed — using inline fallback', { tier, error: e?.message })
  }
  // fallback inline (aligné sur models.js — source unique de vérité)
  const { modelForTier } = require('./models.js')
  return modelForTier(tier)
}

/** Moteur par défaut — réexporté depuis models.js, jamais dupliqué en littéral. */
const { DEFAULT_ENGINE } = require('./models.js')

/**
 * Lot K — classification (capacité) de la description d'un run pour le routeur ; `null` sans
 * description ou si le classifieur est indisponible (le routeur retombe sur agent / phase).
 * @param {string|null} description
 */
function classificationOfDescription(description) {
  if (typeof description !== 'string' || !description.trim()) return null
  try {
    const r = require('./task-classifier.js').classifyTask(description)
    return r && r.capability ? { capability: r.capability, subclass: r.capabilitySubclass ?? null, tier: r.tier, signals: r.signals || [] } : null
  } catch { return null }
}

/**
 * P6 — triplet (moteur, modèle, effort) d'une étape. Délègue à
 * `coordinator/engine-router.js` (source unique du format d'état partagé avec
 * `engine-router.service.ts`) avec le même motif de secours que
 * `recommendModel` : une défaillance du routeur ne doit pas empêcher un run de
 * démarrer, elle doit être tracée et retomber sur le comportement d'avant P6
 * (modèle du tier, moteur par défaut, aucun effort).
 *
 * @param {number} tier
 * @param {{ id?: string, engine?: string }|null} [phaseDef]
 * @returns {{ engine: string, model: string, effort: string|null, reason: string }}
 */
function resolveExecution(tier, phaseDef = null, classification = null) {
  try {
    return require('./engine-router.js').resolveExecution(tier, phaseDef, { journal: true, classification })
  } catch (e) {
    require('./logger').warn('engine-router', 'resolveExecution failed — using pre-P6 fallback', { tier, error: e?.message })
    return { engine: DEFAULT_ENGINE, model: recommendModel(tier), effort: null, reason: `secours: ${e?.message}` }
  }
}

// ── Topology detection ────────────────────────────────────────────────────────

/**
 * Analyse les phases d'un run pour recommander la topologie d'exécution.
 * parallel_mesh : plusieurs phases sans dépendances → lancer simultanément
 * sequential    : phases chaînées → exécuter en ordre
 *
 * @param {RunState} state
 * @param {Pipeline|null} pipelineDef
 * @returns {{ topology: 'parallel_mesh'|'sequential', parallelizable: string[], ratio: number }}
 */
function analyzeTopology(state, pipelineDef) {
  if (!pipelineDef?.phases) return { topology: 'sequential', parallelizable: [], ratio: 0 }

  const pending = pipelineDef.phases.filter(p => {
    const ph = state.phases[p.id]
    return ph && (ph.status === 'pending' || ph.status === 'retrying')
  })

  // B03 — même prédicat que `next` (skipped débloque aussi les dépendants).
  const ready = pending.filter(p => isPhaseReady(state, p))

  const ratio = ready.length / Math.max(pending.length, 1)
  const topology = ratio >= 0.4 && ready.length >= 2 ? 'parallel_mesh' : 'sequential'

  return { topology, parallelizable: ready.map(p => p.id), ratio: Math.round(ratio * 100) }
}


// ── check-retry : phases prêtes pour retry ────────────────────────────────────

function cmdCheckRetry(args) {
  const [id] = args
  if (!id) { console.error('Usage: run.js check-retry <runId>'); process.exit(1) }
  validateRunId(id)

  const statePath = join(RUNS_DIR, id, 'state.json')
  if (!existsSync(statePath)) { console.error(`Run ${id} introuvable`); process.exit(1) }
  const state = safeReadJson(statePath, {})

  const now = Date.now()
  const ready = []

  for (const [phaseId, phase] of Object.entries(state.phases || {})) {
    if ((phase.status === 'retrying' || phase.status === 'pending') && phase.retryAt) {
      const retryAt = new Date(phase.retryAt).getTime()
      if (now >= retryAt) {
        ready.push({ phaseId, agent: phase.agent, retries: phase.retries })
      }
    }
  }

  if (!ready.length) {
    console.log('Aucun retry prêt.')
    process.exit(0)
  }

  console.log(`${C.yellow}Retries prêts :${C.reset}`)
  for (const r of ready) {
    console.log(`  → ${r.phaseId} [${r.agent}] (tentative ${r.retries}) — node run.js start ${id} ${r.phaseId}`)
  }
  // Exit code 2 = retries disponibles (pour scripting)
  process.exit(2)
}

// ── wait-retry : attend la prochaine échéance de retry (B07) ──────────────────
// La boucle d'orchestration (Nest, ou un script) appelle :
//   node run.js wait-retry <runId> [--max-ms <n>] [--json]
// → bloque jusqu'à la première échéance retryAt (bornée par --max-ms, défaut
// 10 min, plafond 1 h), puis rend la main. Codes de sortie :
//   0 = une phase est prête (relancer via `next --json` puis `start`)
//   3 = aucun retry programmé (rien à attendre)
//   4 = borne atteinte avant l'échéance (rappeler plus tard)
const WAIT_RETRY_DEFAULT_MS = 10 * 60_000
const WAIT_RETRY_CAP_MS     = 60 * 60_000

/** Phases en attente de retry, triées par échéance. */
function retrySchedule(state, nowMs = Date.now()) {
  const out = []
  for (const [phaseId, phase] of Object.entries(state.phases || {})) {
    if (!phase || !phase.retryAt) continue
    if (phase.status !== 'retrying' && phase.status !== 'pending') continue
    const at = new Date(phase.retryAt).getTime()
    if (!Number.isFinite(at)) continue
    out.push({ phaseId, agent: phase.agent, retries: phase.retries ?? 0, retryAt: phase.retryAt, remainingMs: Math.max(0, at - nowMs) })
  }
  return out.sort((a, b) => a.remainingMs - b.remainingMs)
}

async function cmdWaitRetry(args, { sleep = (ms) => new Promise(r => setTimeout(r, ms)), exit = process.exit } = {}) {
  const [id] = args.filter(a => !a.startsWith('--'))
  if (!id) { console.error('Usage: run.js wait-retry <runId> [--max-ms <n>] [--json]'); return exit(1) }
  validateRunId(id)
  const json = args.includes('--json')
  const mi = args.indexOf('--max-ms')
  let maxMs = mi >= 0 ? Number(args[mi + 1]) : WAIT_RETRY_DEFAULT_MS
  if (!Number.isFinite(maxMs) || maxMs < 0) maxMs = WAIT_RETRY_DEFAULT_MS
  maxMs = Math.min(maxMs, WAIT_RETRY_CAP_MS)

  const state = loadState(id)
  const sched = retrySchedule(state)
  const emit = (o, code) => {
    if (json) console.log(JSON.stringify(o))
    else console.log(o.status === 'ready' ? `Retry prêt : ${o.phaseId} (attendu ${o.waitedMs} ms) — node run.js next ${id} --json`
      : o.status === 'none' ? 'Aucun retry programmé.' : `Borne atteinte (${o.waitedMs} ms) — prochaine échéance dans ${o.remainingMs} ms`)
    return exit(code)
  }
  if (!sched.length) return emit({ runId: id, status: 'none', waitedMs: 0 }, 3)
  const first = sched[0]
  const waitMs = Math.min(first.remainingMs, maxMs)
  if (waitMs > 0) await sleep(waitMs)
  if (first.remainingMs > maxMs) {
    return emit({ runId: id, status: 'timeout', phaseId: first.phaseId, waitedMs: waitMs, remainingMs: first.remainingMs - waitMs }, 4)
  }
  runLog(id, 'info', 'run.retry.due', { phaseId: first.phaseId, waitedMs: waitMs })
  return emit({ runId: id, status: 'ready', phaseId: first.phaseId, agent: first.agent, retries: first.retries, waitedMs: waitMs }, 0)
}

// ── Exports (tests) ───────────────────────────────────────────────────────────

if (require.main !== module) {
  module.exports = {
    runLog,
    cmdInit, cmdStart, cmdDone, cmdFail, cmdSkip, cmdRetry, cmdRollback,
    // E12 — reset-status (ex-rollback) et compensation
    cmdResetStatus, cmdCompensation, sweepCompensations, sweepOrphans, phaseOwnerStatus, EXIT_ALREADY_RUNNING, acquireLock, releaseLock, phaseContextFor, compensation, compensationView,
    cmdSnapshotTake, cmdSnapshotRecord, cmdSnapshotRestore,
    // RM1 — restauration exécutée par le noyau, manifestes
    executeKernelRestore, pgSnapshot,
    cmdWaitRetry, retrySchedule,
    // Lot E — politique de reprise et identité de tentative
    computeRetryDelayMs, attemptBudgetEventId,
    selectAgentForPhase,
    analyzeTopology, recommendModel, resolveExecution,
    isDepSatisfied, isPhaseReady, scanNextPhases, estimatePhase,
    // ADR-023 étape 5 — bascule adaptative par flag
    resolveEffectiveTopology, loadAdaptivePipelinesConfig, loadApplicableReviewMandates,
    // Mesure L3 — vue next partagée (CLI + RPC) et vue du plan (--dry-run)
    nextPhaseView, planWaves, snapshotEngineModels, frozenCodexModel,
    ADAPTIVE_ELIGIBLE_PIPELINES,
    // F10 / F12
    budgetGuard,
    estimateRun,
    formatEstimate,
    // P0 — Control Plane (lecture d'état propre, sans process.exit pour l'appelant in-process)
    loadState,
    loadPipeline,
    RUNS_DIR,
    // Mesure L2 — id de run unique
    makeRunId, claimRunDir,
  }
} else {
  // ── Dispatch ────────────────────────────────────────────────────────────────

  const [,, cmd, ...rest] = process.argv

  // R-CORE-13 — aucun profil ADA désigné : une commande d'écriture n'écrit JAMAIS dans ~/.claude
  // (dossier de Claude Code) en silence ; erreur explicite.
  const WRITES = new Set(['init', 'start', 'done', 'fail', 'skip', 'retry', 'reset-status', 'rollback', 'compensation', 'snapshot-take', 'snapshot-record', 'snapshot-restore'])
  if (WRITES.has(cmd) && require('./lib/profile-dir.js').resolveProfileDir({ from: __dirname }).source === 'none') {
    console.error('✗ Aucun profil ADA désigné : définir CLAUDE_CONFIG_DIR (ou ADA_ACTIVE_PROFILE, ou activeProfile dans ~/.ada.json) — refus d\'écrire dans ~/.claude')
    process.exit(1)
  }

  // R-CORE-07 — ~/.ada.json illisible (et .bak) : message clair, jamais de trace de pile.
  process.on('uncaughtException', e => {
    if (e && e.code === 'EADACONFIGCORRUPT') { console.error(`✗ ${e.message}`); process.exit(atomicJson.CONFIG_EXIT_CODE) }
    process.stderr.write(`${(e && e.stack) || e}\n`)
    process.exit(1)
  })

  switch (cmd) {
    case 'init':     cmdInit(rest);     break
    case 'start':    cmdStart(rest).catch(e => { process.stderr.write('[run] cmdStart error: ' + e.message + '\n'); process.exit(1) }); break
    case 'done':     cmdDone(rest);     break
    case 'fail':     cmdFail(rest);     break
    case 'skip':     cmdSkip(rest);     break
    case 'next':     cmdNext(rest);     break
    case 'plan':     cmdPlan(rest);     break
    case 'status':   cmdStatus(rest);   break
    case 'reset-status': cmdResetStatus(rest); break
    case 'rollback': cmdRollback(rest); break   // alias déprécié (E12) — n'affecte que les statuts
    case 'compensation': cmdCompensation(rest); break
    case 'snapshot-take':    cmdSnapshotTake(rest); break
    case 'snapshot-record':  cmdSnapshotRecord(rest); break
    case 'snapshot-restore': cmdSnapshotRestore(rest); break
    case 'retry':    cmdRetry(rest);    break
    case 'check-retry': cmdCheckRetry(rest); break
    case 'wait-retry': cmdWaitRetry(rest).catch(e => { process.stderr.write('[run] wait-retry error: ' + e.message + '\n'); process.exit(1) }); break
    case 'list':     cmdList();         break
    // R-CORE-14 — poignée de main CLI/runtime (version du contrat, cf. lib/run-protocol.js).
    case 'protocol': console.log(JSON.stringify({ protocol: require('./lib/run-protocol.js').RUN_PROTOCOL, exitCodes: require('./lib/run-protocol.js').EXIT_CODES })); break
    default:
      console.log(`\n${C.bold}coordinator/run.js — State machine multi-agents${C.reset}\n`)
      console.log('  init     <pipeline> <feature> [flags]             Initialise un run')
      console.log('  start    <runId> <phaseId>                        Démarre une phase')
      console.log('  done     <runId> <phaseId> "<summary>" [--tokens <n>] [--cost <n>]  Marque terminée')
      console.log('  fail     <runId> <phaseId> "<error>" [--retry] [--tokens <n>] [--cost <n>]  Marque échouée')
      console.log('  skip     <runId> <phaseId> "<reason>"             Saute une phase')
      console.log('  retry    <runId>                                   Remet phases failed/skipped en pending')
      console.log('  next     <runId> [--json]                          Phases prêtes (JSON pour orchestrateur)')
      console.log('  status   <runId>                                   Affiche l\'état d\'un run')
      console.log('  reset-status <runId> [<phaseId>]                  Remet des STATUTS (aucune donnée restaurée)')
      console.log('  rollback <runId> [<phaseId>]                      Alias déprécié de reset-status')
      console.log('  compensation <runId> [<phaseId> approve|skip]     Compensation d\'un effet de bord (approbation humaine)')
      console.log('  snapshot-take <runId> [--env-var <NOM>]           pg_dump par le noyau (aucun secret en argv) + manifeste')
      console.log('  snapshot-record <runId> [--file <nom>]            Manifeste (sha256, taille, date) d\'un dump déjà écrit')
      console.log('  snapshot-restore <runId> [--no-clean]             Restauration (compensation approuvée, sha256 vérifié)')
      console.log('  check-retry <runId>                               Phases prêtes pour retry (exit 2 si oui)')
      console.log('  wait-retry <runId> [--max-ms <n>] [--json]       Attend la prochaine échéance (0 prêt, 3 aucun, 4 borne)')
      console.log('  list                                               Liste les runs récents')
      console.log('  protocol                                           Version du contrat CLI/JSON (poignée de main)')
      console.log('')
  }
}
