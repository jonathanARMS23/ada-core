#!/usr/bin/env node
'use strict'
/**
 * coordinator/engine-router.js — état partagé du routage moteur (noyau ↔ Nest) et indice moteur
 * de `run.js next` (P6). Lot C (audit multi-moteur 2026-10-10, RC4/RC5) :
 *  - AUCUNE règle de décision ici : `resolveExecution` appelle `engine-decide.decide()` (module
 *    pur partagé, port Nest prouvé équivalent) avec la config `engines.yaml`, le registre
 *    (sonde `verified`, quotas) et les épingles ;
 *  - l'état `engine-router-state.json` passe par `state-lock.js` (lot D) : verrou à jeton, vol
 *    seulement d'un détenteur mort, écriture atomique + miroir, fichier corrompu en quarantaine ;
 *  - poids : passes du stride par classe de capacité (`stride.<classe>.<moteur>`), avancées à
 *    `run.done` seulement (`settleSync`), jamais à la décision (plus d'attributions fantômes) ;
 *  - charge : réservations en cours (`inflight`, pid + hôte, purgées si le pid est mort) et durée
 *    moyenne par moteur (EWMA) — lues par la décision suivante (capacité, débordement).
 *
 * ── Format partagé (`<CLAUDE_CONFIG_DIR>/coordinator/engine-router-state.json`) ────────────
 *  { version: 1,
 *    preferences: { "engine:<phaseType>:<moteur>": { preferred?, selections?, refusals?, lastEngine?, … } },
 *    stride:      { "<classe>": { claude_code: <passe>, codex: <passe> } },
 *    inflight:    { "<jeton>": { engine, cls, phaseType, pid, host, at } },
 *    durations:   { "<moteur>": <durée moyenne ms> } }
 *  `preferred:true` est déclaratif (humain) : jamais écrit par le routeur.
 *
 * ── Indice de `run.js next` ────────────────────────────────────────────────────────────────
 *  `resolveExecution` n'émet un moteur ≠ claude_code QUE pour un choix explicite (phase
 *  `engine` de pipelines.json, épingle) : l'affinité, la charge et les poids sont tranchés par
 *  l'exécuteur (Nest ou `ada run --execute`) au moment de lancer la phase, avec la même
 *  fonction. Un indice explicite n'est donc jamais « deviné » par le noyau.
 *
 * @typedef {{ engine: string, model: string, effort: string|null, reason: string, candidates: string[] }} ExecutionChoice
 */

const os = require('os')
const { join } = require('path')

const { ENGINES, DEFAULT_ENGINE, modelForTier, effortForTier } = require('./models.js')
const { getEngineState } = require('./engine-registry.js')
const sl = require('./state-lock.js')

const STATE_VERSION = 1
/** Réservation sans clôture au-delà de ce délai : ignorée (process figé, veille). */
const INFLIGHT_STALE_MS = 6 * 3600_000
/** Lissage de la durée moyenne par moteur (EWMA). */
const DURATION_ALPHA = 0.2
const HOST = os.hostname()

/** Même convention de chemin que router.js / engine-registry.js, résolue à l'appel. */
function stateFileFor(env = process.env) {
  const configDir = require('./lib/profile-dir.js').profileDir({ env: env, from: __dirname })
  return join(configDir, 'coordinator', 'engine-router-state.json')
}
/** Chemin résolu au chargement (compatibilité des appelants historiques). */
const STATE_FILE = stateFileFor()

/**
 * Clé de l'espace de noms du choix moteur. DISJOINTE des priors Thompson
 * (`phaseType:agent` dans `router-state.json`).
 * @param {string} phaseType @param {string} engine @returns {string}
 */
function stateKey(phaseType, engine) { return `engine:${phaseType}:${engine}` }

function emptyState() { return { version: STATE_VERSION, preferences: {}, stride: {}, inflight: {}, durations: {} } }

function normalizeState(data) {
  const d = data && typeof data === 'object' ? data : {}
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
  return {
    version: typeof d.version === 'number' ? d.version : STATE_VERSION,
    preferences: obj(d.preferences),
    stride: obj(d.stride),
    inflight: obj(d.inflight),
    durations: obj(d.durations),
    ...(d.updatedAt ? { updatedAt: d.updatedAt } : {}),
  }
}

/**
 * Lit l'état partagé (sans verrou : écritures atomiques). Absent ⇒ vide ; illisible sans miroir
 * valide ⇒ vide pour la DÉCISION (jamais d'écriture par-dessus : `update` le met en quarantaine).
 * @returns {ReturnType<typeof emptyState>}
 */
function readState(file = stateFileFor()) {
  const r = sl.readState(file)
  if (r.status === 'corrupt') {
    process.stderr.write(`[engine-router] engine-router-state.json illisible : ${r.error} — état vide appliqué à la décision\n`)
    return emptyState()
  }
  return r.data ? normalizeState(r.data) : emptyState()
}

/** Épingles `preferred:true` d'un phaseType. */
function pinsFor(state, phaseType) {
  const pins = {}
  for (const e of Object.keys(ENGINES)) if (state.preferences[stateKey(phaseType, e)]?.preferred === true) pins[e] = true
  return pins
}

function inflightAlive(entry, now) {
  if (!entry || typeof entry !== 'object') return false
  if (typeof entry.at === 'number' && now - entry.at > INFLIGHT_STALE_MS) return false
  if (entry.host === HOST && Number.isInteger(entry.pid) && entry.pid > 0) {
    try { return sl._internals.pidAlive(entry.pid) } catch { return true }
  }
  return true
}

/**
 * Entrées de charge de la décision : réservations vivantes par moteur (`active`) et par classe
 * (`reserved`), durées moyennes (`avgMs`), passes du stride, épingles.
 * @returns {{pins:Record<string,boolean>, stride:object, reserved:object, load:Record<string,{active:number, avgMs?:number}>}}
 */
function routingInputs({ file = stateFileFor(), phaseType = 'unknown', now = Date.now() } = {}) {
  const state = readState(file)
  const load = {}
  const reserved = {}
  for (const e of Object.keys(ENGINES)) {
    load[e] = { active: 0 }
    if (typeof state.durations[e] === 'number' && state.durations[e] > 0) load[e].avgMs = state.durations[e]
  }
  for (const entry of Object.values(state.inflight)) {
    if (!inflightAlive(entry, now) || !load[entry.engine]) continue
    load[entry.engine].active++
    if (entry.cls) {
      // Unités engagées (strideUnits fixées à la décision), 1 pour une réservation historique.
      const u = typeof entry.units === 'number' && entry.units > 0 ? entry.units : 1
      reserved[entry.cls] = reserved[entry.cls] || {}
      reserved[entry.cls][entry.engine] = Math.round(((reserved[entry.cls][entry.engine] || 0) + u) * 1e6) / 1e6
    }
  }
  return { pins: pinsFor(state, phaseType), stride: state.stride, reserved, load }
}

/**
 * Réserve un créneau d'exécution (compté par la décision suivante, tous process confondus).
 * CLI uniquement (verrou synchrone). Échec du verrou ⇒ null (la décision reste valable).
 * @returns {string|null} jeton à passer à `settleSync`
 */
function reserveSync({ file = stateFileFor(), engine, cls = null, units = 1, phaseType = 'unknown', now = Date.now() }) {
  const token = `${process.pid}-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  try {
    sl.updateSync(file, draft => {
      const st = normalizeState(draft)
      for (const [k, v] of Object.entries(st.inflight)) if (!inflightAlive(v, now)) delete st.inflight[k]
      st.inflight[token] = { engine, cls, units, phaseType, pid: process.pid, host: HOST, at: now }
      Object.assign(draft, st, { version: STATE_VERSION, updatedAt: new Date(now).toISOString() })
    }, { waitMs: 2000, initial: emptyState })
    return token
  } catch (e) {
    process.stderr.write(`[engine-router] réservation ignorée : ${e.message}\n`)
    return null
  }
}

/**
 * Clôture d'une exécution : libère la réservation et, en cas de SUCCÈS (`run.done`), avance la
 * passe du stride du moteur RÉELLEMENT exécuté (si la décision relève d'une classe pondérée) et
 * la durée moyenne. Échec ⇒ aucune attribution (jamais de comptage fantôme).
 * @param {{file?:string, token?:string|null, decision?:{strideKey?:string|null, stridePool?:string[], strideUnits?:number}|null,
 *          executedEngine:string, ok:boolean, durationMs?:number, weights?:object|null}} o
 *   `durationMs` alimente la durée moyenne du moteur (EWMA), base des `strideUnits` des décisions suivantes.
 * @returns {boolean} true si l'état a été écrit
 */
function settleSync(o) {
  const file = o.file || stateFileFor()
  const { strideCommit } = require('./engine-decide.js')
  try {
    sl.updateSync(file, draft => {
      const st = normalizeState(draft)
      if (o.token) delete st.inflight[o.token]
      if (o.ok && o.decision && o.decision.strideKey && o.weights) {
        const key = o.decision.strideKey
        // Unités FIXÉES à la décision (charge estimée du moteur), jamais la durée mesurée :
        // l'état du stride ne dépend pas de l'ordre ni de la gigue des fins d'exécution.
        const units = o.decision.strideUnits > 0 ? o.decision.strideUnits : 1
        st.stride[key] = strideCommit(st.stride[key] || {}, { engine: o.executedEngine, units, weights: o.weights, pool: o.decision.stridePool || [o.executedEngine] })
      }
      if (o.ok && o.durationMs > 0 && o.executedEngine) {
        const prev = st.durations[o.executedEngine]
        st.durations[o.executedEngine] = Math.round(typeof prev === 'number' && prev > 0 ? prev + DURATION_ALPHA * (o.durationMs - prev) : o.durationMs)
      }
      Object.assign(draft, st, { version: STATE_VERSION, updatedAt: new Date().toISOString() })
    }, { waitMs: 5000, initial: emptyState })
    return true
  } catch (e) {
    process.stderr.write(`[engine-router] clôture de routage ignorée : ${e.message}\n`)
    return false
  }
}

/**
 * Journalise une décision (observabilité : `selections`, `lastEngine`, `lastReason`).
 * Une seule tentative de verrou (jamais d'attente sur le chemin de décision).
 * @returns {boolean} true si la décision a été journalisée
 */
function recordDecision(phaseType, choice, mode = 'execute', { file = stateFileFor() } = {}) {
  try {
    const r = sl.tryUpdate(file, draft => {
      const st = normalizeState(draft)
      const key = stateKey(phaseType, choice.engine)
      const previous = st.preferences[key] || {}
      st.preferences[key] = {
        ...previous, // `preferred` recopié tel quel : déclaratif, jamais dérivé
        selections: (previous.selections || 0) + 1,
        lastEngine: choice.engine,
        lastMode: mode,
        lastReason: choice.reason,
        updatedAt: new Date().toISOString(),
      }
      Object.assign(draft, st, { version: STATE_VERSION, updatedAt: new Date().toISOString() })
    }, { initial: emptyState })
    return r.done === true
  } catch (e) {
    process.stderr.write(`[engine-router] journal de décision ignoré : ${e.message}\n`)
    return false
  }
}

/** Quota actif du registre (expiré ⇒ null : retour automatique à resetAt). Jamais de throw. */
function activeQuota(engine) {
  try { return require('./engine-registry.js').getQuota(engine) } catch { return null }
}

/**
 * Moteurs candidats pour un tier : vérifiés, dotés d'un modèle pour ce tier ET hors quota.
 * @param {number} tier @returns {string[]}
 */
function candidatesForTier(tier) {
  return Object.keys(ENGINES)
    .filter(engine => getEngineState(engine).verified === true)
    .filter(engine => !!modelForTier(tier, engine))
    .filter(engine => !activeQuota(engine))
    .sort()
}

/** Moteurs vérifiés exclus pour quota, avec leur heure de reset. */
function quotaExcluded(tier) {
  return Object.keys(ENGINES)
    .filter(engine => getEngineState(engine).verified === true && !!modelForTier(tier, engine))
    .map(engine => ({ engine, q: activeQuota(engine) }))
    .filter(x => x.q)
    .map(x => ({ engine: x.engine, kind: x.q.kind, resetAt: x.q.resetAt }))
    .sort((a, b) => (a.engine < b.engine ? -1 : 1))
}

/**
 * Indice (moteur, modèle, effort) d'une étape pour `run.js next`. Ne throw jamais : sans choix
 * explicite candidat, rend `DEFAULT_ENGINE` (l'exécuteur tranche ensuite avec `decide()`).
 * @param {number} tier
 * @param {{ id?: string, engine?: string, agent?: string }|null} [phaseDef] définition de phase (pipeline)
 * @param {{ journal?: boolean, phaseType?: string, env?: object, file?: string,
 *           classification?: {capability?:string, subclass?:string|null, tier?:number, signals?:string[]}|null }} [opts]
 *        `classification` (lot K) : classification de la TÂCHE (task-classifier) — capacité retenue
 *        quand ni l'agent ni le phaseId de la phase n'en imposent une.
 * @returns {ExecutionChoice & {quotaExcluded: object[], capability?: string, explicit: boolean}}
 */
function resolveExecution(tier, phaseDef = null, opts = {}) {
  const phaseType = opts.phaseType || phaseDef?.id || 'unknown'
  const env = opts.env || process.env
  const candidates = candidatesForTier(tier)
  let engine = DEFAULT_ENGINE
  let reason
  let capability
  let explicit = false
  try {
    const ec = require('./engine-config.js')
    const { decide } = require('./engine-decide.js')
    const config = ec.loadEngines(ec.resolveEnginesYamlPath(env))
    const state = readState(opts.file || stateFileFor(env))
    const engines = {}
    const models = {}
    for (const e of Object.keys(ENGINES)) {
      const verified = getEngineState(e).verified === true
      const model = modelForTier(tier, e)
      const q = activeQuota(e)
      models[e] = model || null
      engines[e] = { ready: verified && !!model, explicitOk: verified && !!model, quota: q ? { kind: q.kind, resetAt: q.resetAt } : null,
        ...(verified ? {} : { reason: 'moteur non vérifié (aucune sonde réussie)' }) }
    }
    const d = decide({
      task: { phaseId: phaseType, agent: phaseDef?.agent || null, tier, classification: opts.classification || null },
      config: { configured: config.configured, error: config.error || null, config: config.config },
      engines, hint: phaseDef?.engine || null, hintSource: 'définition de phase', pins: pinsFor(state, phaseType), models,
    })
    capability = d.capability
    explicit = d.status === 'selected' && (d.source === 'explicit' || d.source === 'pin')
    if (explicit) {
      engine = d.engine
      reason = d.reason
    } else if (d.status === 'selected' && phaseDef?.engine) {
      reason = `${d.reason} — indice laissé à ${DEFAULT_ENGINE}, l'exécuteur re-tranche avec decide()`
    } else if (d.status === 'refused') {
      reason = `${phaseDef?.engine ? `moteur demandé '${phaseDef.engine}' refusé : ` : ''}${d.reason} — indice ${DEFAULT_ENGINE}`
    } else {
      reason = `aucun choix explicite — moteur tranché par l'exécuteur (decide, capacité ${d.capability}) ; indice ${DEFAULT_ENGINE}`
    }
  } catch (e) {
    reason = `décision indisponible (${e.message}) — moteur par défaut (${DEFAULT_ENGINE})`
  }

  const choice = {
    engine,
    model: modelForTier(tier, engine),
    effort: effortForTier(tier, engine),
    reason: `${reason} (tier=${tier})`,
    candidates,
    quotaExcluded: quotaExcluded(tier),
    explicit,
    ...(capability ? { capability } : {}),
  }
  if (opts.journal) recordDecision(phaseType, choice, 'execute', { file: opts.file || stateFileFor(env) })
  return choice
}

module.exports = {
  STATE_FILE,
  STATE_VERSION,
  stateFileFor,
  stateKey,
  readState,
  emptyState,
  pinsFor,
  routingInputs,
  reserveSync,
  settleSync,
  recordDecision,
  candidatesForTier,
  quotaExcluded,
  resolveExecution,
}
