#!/usr/bin/env node
/**
 * coordinator/budget-guard.js — Circuit-breaker de coût LLM
 *
 * Fonctions publiques :
 *   loadBudgetConfig()                          → config
 *   saveBudgetConfig(config)                    → void
 *   checkBudget(runId, phaseCost, cumulCost, config) → { ok, action, message }
 *   recordCost(runId, amount, model)            → void
 *   getDailyCost()                              → number
 *   getSessionCost(sessionId)                   → number
 *
 *   — ADR-023 étape 4 (gouvernance des délégations d'un orchestrateur adaptatif,
 *     hors frontière de phase run.js — cf. option B de l'ADR, « trou de
 *     gouvernance ») :
 *   checkDelegationBudget(runId, delegationCount, cumulCost, config, aggregates?) → { ok, action, message }
 *   recordDelegation(runId, { agent, model, mandateId, cost }?) → void
 *   getDelegationCount(runId)                   → number
 */

'use strict'

const { readFileSync, appendFileSync, existsSync, mkdirSync, openSync, readSync, fstatSync, closeSync } = require('fs')
const { join, dirname } = require('path')
const crypto = require('crypto')
const { homedir } = require('os')

const HOME = homedir()
// Surchargeables via env (tests hermétiques) — même principe que ADA_CONFIG_PATH
// dans control-handlers.js : évite qu'une suite de tests lise/écrive le vrai
// ~/.ada.json ou ~/.ada/logs de la machine qui exécute les tests.
const ADA_JSON            = process.env.ADA_CONFIG_PATH || join(HOME, '.ada.json')
const LOG_DIR             = process.env.ADA_LOG_DIR     || join(HOME, '.ada', 'logs')
const LOG_FILE            = join(LOG_DIR, 'budget-log.json')
// M2 (re-vérif 2026-10-09) — file des lignes de coût Nest pas encore rejouées vers le noyau
// (plan de contrôle coupé). Écrite par ada-api-nest dans le dossier du profil ; comptée par
// getDailyCost() tant qu'elle n'est pas rejouée (le plafond perDay ne sous-compte jamais).
const PENDING_FILE        = process.env.ADA_BUDGET_PENDING_FILE
  || join(require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname }), 'budget-pending.json')
const EVENT_ID_RE         = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const DELEGATION_LOG_FILE = join(LOG_DIR, 'delegation-log.json')

// Préfixes des journaux append-only (F1b) — cf. section « Journal NDJSON ».
const BUDGET_PREFIX     = 'budget-log'
const DELEGATION_PREFIX = 'delegation-log'

// readEntries() dérive le chemin de l'ancien journal JSON unique (compat F1b)
// à partir de cette table plutôt que de reconstruire `${prefix}.json` — LOG_FILE
// et DELEGATION_LOG_FILE restent la source unique de ces deux chemins, comme
// l'exporte déjà `_paths` pour migrate-budget-log.js et les tests.
const LEGACY_FILE_BY_PREFIX = {
  [BUDGET_PREFIX]: LOG_FILE,
  [DELEGATION_PREFIX]: DELEGATION_LOG_FILE,
}

/** @typedef {{ perRun: number, perSession: number, perDay: number, onExceed: 'warn'|'stop'|'downgrade', alertAt: number, maxDelegationsPerRun: number, adaptiveOnExceed: 'stop'|'warn' }} BudgetConfig */
/** @typedef {{ ok: boolean, action: 'continue'|'warn'|'stop'|'downgrade_tier', message: string }} BudgetResult */
/** @typedef {{ runId: string, amount: number, ts: string, model?: string }} BudgetEntry */
/** @typedef {{ runId: string, ts: string, agent?: string|null, model?: string|null, mandateId?: string|null, cost?: number|null }} DelegationEntry */

const DEFAULTS = {
  perRun: 5,
  perSession: 20,
  perDay: 50,
  // E02 — défaut `stop` pour les plafonds run et jour (avant : `warn` partout → aucun
  // blocage réel). Le plafond session reste `warn` par défaut (il est distinct du run).
  // Override explicite : `budget.onExceed` (global) ou `onExceedRun|Day|Session` dans ~/.ada.json.
  onExceed: 'stop',
  onExceedRun: 'stop',
  onExceedDay: 'stop',
  onExceedSession: 'warn',
  alertAt: 0.8,
  // ADR-023 étape 4 — plafonds spécifiques au chemin de délégation adaptative.
  // maxDelegationsPerRun=3 : cohérent avec la règle CLAUDE.md « Max 3 agents
  // actifs par session ». adaptiveOnExceed='stop' : l'ADR exige un refus dur
  // pour ce chemin précis (« pas un simple avertissement »), indépendamment de
  // `onExceed` (qui régit les pipelines figés et peut valoir 'warn').
  maxDelegationsPerRun: 3,
  adaptiveOnExceed: 'stop',
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function ensureDir(p) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true })
}

/**
 * Lit un JSON de façon sûre, retourne fallback si absent ou invalide.
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {T}
 */
function safeReadJson(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

// ── Journal NDJSON append-only, shardé par mois (F1b, audit 2026-09-09) ──────
//
// Avant : recordCost()/recordDelegation() lisaient TOUT le journal, ajoutaient
// une entrée en mémoire et réécrivaient le fichier entier. Deux process
// pouvaient lire le même état et le second écraser l'entrée du premier —
// perte silencieuse, sans exception. F1a (nom de tmp unique) n'a supprimé que
// la collision d'écriture, pas cette course lecture-modification-écriture.
//
// Après : une entrée = une ligne JSON ajoutée en O_APPEND à la fin du shard du
// mois. Il n'y a plus rien à relire pour écrire, donc plus de cycle
// lecture-modification-écriture, donc plus de perte de mise à jour.
//
// Plafond assumé : l'atomicité repose sur O_APPEND avec une ligne courte
// (~150 octets, très en deçà de PIPE_BUF) sur un système de fichiers local.
// Sur NFS, ou si une entrée devenait volumineuse (> 4 Kio), l'entrelacement
// redeviendrait possible → il faudrait alors un verrou ou SQLite.
//
// Le shardage mensuel remplace l'ancien trim glissant à 90 jours : plus aucune
// donnée n'est détruite à l'écriture (un trim par réécriture serait de toute
// façon incompatible avec l'append-only), et les agrégats ne lisent que les
// 1-2 shards utiles au lieu de tout l'historique.

/**
 * Chemin du shard mensuel d'un journal, dérivé du mois UTC de la date.
 * UTC pour rester cohérent avec getDailyCost(), qui borne la journée en UTC.
 * @param {string} prefix
 * @param {Date} [date]
 * @returns {string}
 */
function shardPath(prefix, date = new Date()) {
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return join(LOG_DIR, `${prefix}-${date.getUTCFullYear()}-${month}.ndjson`)
}

// ── E07 — migration automatique de l'ancien journal JSON → NDJSON ─────────────
// Au premier accès (lecture ou écriture) d'un journal dans ce process, si
// `<prefix>.json` existe encore, il est migré par migrate-budget-log.js :
// shards écrits + recomptés (fail-closed), puis la source devient `.bak`
// (jamais supprimée). Idempotent : source absente → no-op ; `.bak` déjà présent
// → refus (pas de doublon), on garde la lecture de compatibilité. Verrou
// O_EXCL pour qu'un seul process migre à la fois. Opt-out : ADA_NO_BUDGET_MIGRATION=1.
const _migrationChecked = new Set()
const MIGRATION_LOCK_STALE_MS = 10 * 60_000

function autoMigrateLegacy(prefix) {
  if (_migrationChecked.has(prefix)) return null
  _migrationChecked.add(prefix)
  if (process.env.ADA_NO_BUDGET_MIGRATION === '1') return null
  const legacy = LEGACY_FILE_BY_PREFIX[prefix] || join(LOG_DIR, `${prefix}.json`)
  if (!existsSync(legacy) || existsSync(legacy + '.bak')) return null
  const fs = require('fs')
  const lock = legacy + '.migrating.lock'
  let fd
  try { fd = fs.openSync(lock, 'wx') } catch {
    try { if (Date.now() - fs.statSync(lock).mtimeMs > MIGRATION_LOCK_STALE_MS) fs.unlinkSync(lock) } catch {}
    return null
  }
  try {
    const r = require('./migrate-budget-log.js').migrate(legacy)
    if (r.migrated > 0) process.stderr.write(`[budget-guard] journal ${prefix}.json migré en NDJSON (${r.migrated} entrées, sauvegarde ${legacy}.bak)\n`)
    return r
  } catch (e) {
    process.stderr.write(`[budget-guard] migration de ${prefix}.json non effectuée (${e.message}) — lecture de compatibilité conservée\n`)
    return null
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.unlinkSync(lock) } catch {}
  }
}

/**
 * Ajoute une entrée en fin de shard courant. Aucune lecture préalable.
 * @param {string} prefix
 * @param {object} entry  doit porter un `ts` ISO
 */
function appendEntry(prefix, entry) {
  autoMigrateLegacy(prefix)
  ensureDir(LOG_DIR)
  const at = new Date(entry.ts)
  const file = shardPath(prefix, isNaN(at.getTime()) ? new Date() : at)
  // R-CORE-06 — dernière ligne tronquée (crash/disque plein au milieu d'un append) : on repart sur
  // une ligne neuve, sinon l'entrée serait collée à la ligne tronquée et les deux ignorées.
  appendFileSync(file, (endsWithoutNewline(file) ? '\n' : '') + JSON.stringify(entry) + '\n', 'utf8')
}

/** true si le fichier existe, est non vide et ne finit pas par `\n`. */
function endsWithoutNewline(file) {
  let fd
  try { fd = openSync(file, 'r') } catch { return false }
  try {
    const size = fstatSync(fd).size
    if (size === 0) return false
    const b = Buffer.alloc(1)
    readSync(fd, b, 0, 1, size - 1)
    return b[0] !== 0x0a
  } catch { return false } finally { closeSync(fd) }
}

/**
 * Entrées d'une ligne NDJSON. Une ligne tronquée collée à une entrée complète (journal écrit
 * avant le correctif R-CORE-06) : seule la partie tronquée est ignorée, l'entrée finale est gardée.
 */
function parseLine(line) {
  try { return [JSON.parse(line)] } catch { /* récupération ci-dessous */ }
  for (let i = line.lastIndexOf('{"'); i > 0; i = line.lastIndexOf('{"', i - 1)) {
    try {
      const o = JSON.parse(line.slice(i))
      if (o && typeof o === 'object' && typeof o.ts === 'string') return [o] // une entrée porte toujours un ts
    } catch { /* position précédente */ }
  }
  return []
}

/**
 * Relit les entrées d'un journal : les `months` derniers shards mensuels, plus
 * l'ancien journal JSON unique s'il est encore présent.
 *
 * Cette lecture de l'ancien format EST la voie de compatibilité : tant que
 * `<prefix>.json` n'a pas été migré (renommé en `.bak` par
 * migrate-budget-log.js), ses entrées continuent d'être comptées. Aucun
 * appelant (run.js, control-handlers.js, RPC budget.*) ne voit son total
 * changer au déploiement, et la migration reste optionnelle.
 *
 * Une ligne illisible est ignorée sans faire échouer l'agrégat — une écriture
 * partielle en fin de fichier ne doit jamais rendre tout le journal inutilisable.
 *
 * @param {string} prefix
 * @param {number} [months]  nombre de shards mensuels à remonter (1 = mois courant)
 * @returns {object[]}
 */
function readEntries(prefix, months = 2) {
  autoMigrateLegacy(prefix)
  /** @type {object[]} */
  const out = []

  const legacy = LEGACY_FILE_BY_PREFIX[prefix] || join(LOG_DIR, `${prefix}.json`)
  if (existsSync(legacy)) {
    const arr = safeReadJson(legacy, [])
    if (Array.isArray(arr)) out.push(...arr)
  }

  const now = new Date()
  for (let i = 0; i < months; i++) {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    const file  = shardPath(prefix, month)
    if (!existsSync(file)) continue
    let raw
    try { raw = readFileSync(file, 'utf8') } catch { continue }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      out.push(...parseLine(line)) // ligne tronquée/corrompue : ignorée (seule)
    }
  }

  return out
}

// ── Config ────────────────────────────────────────────────────────────────────

/**
 * Charge la configuration budget depuis ~/.ada.json > clé `budget`.
 * Fusionne avec les valeurs par défaut.
 * @returns {BudgetConfig}
 */
const ACTIONS = ['warn', 'stop', 'downgrade']
function pickAction(specific, global, fallback) {
  if (ACTIONS.includes(specific)) return specific
  if (ACTIONS.includes(global)) return global
  return fallback
}

function loadBudgetConfig() {
  // Lecture tolérante (restaure ~/.ada.json.bak) ; illisible sans .bak ⇒ ConfigCorruptError :
  // jamais de plafonds par défaut silencieux (start/next en refusent le démarrage, fail-closed).
  const ada = require('./lib/atomic-json.js').readConfig(ADA_JSON).data ?? {}
  const raw = ada.budget || {}
  return {
    perRun:     typeof raw.perRun     === 'number' ? raw.perRun     : DEFAULTS.perRun,
    perSession: typeof raw.perSession === 'number' ? raw.perSession : DEFAULTS.perSession,
    perDay:     typeof raw.perDay     === 'number' ? raw.perDay     : DEFAULTS.perDay,
    onExceed:   ['warn', 'stop', 'downgrade'].includes(raw.onExceed) ? raw.onExceed : DEFAULTS.onExceed,
    // E02 — action par plafond : override par plafond > override global explicite > défaut
    onExceedRun:     pickAction(raw.onExceedRun, raw.onExceed, DEFAULTS.onExceedRun),
    onExceedDay:     pickAction(raw.onExceedDay, raw.onExceed, DEFAULTS.onExceedDay),
    onExceedSession: pickAction(raw.onExceedSession, raw.onExceed, DEFAULTS.onExceedSession),
    alertAt:    typeof raw.alertAt    === 'number' ? raw.alertAt    : DEFAULTS.alertAt,
    // ADR-023 étape 4
    maxDelegationsPerRun: typeof raw.maxDelegationsPerRun === 'number' && raw.maxDelegationsPerRun > 0
      ? raw.maxDelegationsPerRun : DEFAULTS.maxDelegationsPerRun,
    adaptiveOnExceed: ['stop', 'warn'].includes(raw.adaptiveOnExceed) ? raw.adaptiveOnExceed : DEFAULTS.adaptiveOnExceed,
  }
}

/**
 * Persiste la configuration budget dans ~/.ada.json sous la clé `budget`.
 * @param {BudgetConfig} config
 */
function saveBudgetConfig(config) {
  // R-CORE-07/08 — protocole ~/.ada.json (verrou, relecture, .bak) : une config illisible n'est
  // jamais remplacée par `{ budget }` seul (ConfigCorruptError).
  require('./lib/atomic-json.js').updateJsonSync(ADA_JSON, cur => ({ ...cur, budget: config }))
}

// ── Check (pur, sans side-effect) ────────────────────────────────────────────

/**
 * Évalue les seuils de budget et retourne l'action à effectuer.
 * Fonction pure — aucun I/O.
 *
 * @param {string}       runId         identifiant du run courant
 * @param {number}       phaseCost     coût de la phase qui vient de se terminer (USD)
 * @param {number}       cumulCost     coût cumulé total du run jusqu'à maintenant (inclut phaseCost)
 * @param {BudgetConfig} config        config budget
 * @param {{ todayCost?: number, sessionCost?: number }} [aggregates]  coûts agrégés (optionnel)
 * @returns {BudgetResult}
 */
function checkBudget(runId, phaseCost, cumulCost, config, aggregates = {}) {
  const { todayCost = 0, sessionCost = 0 } = aggregates

  // Dépassement budget journalier
  if (config.perDay > 0 && todayCost >= config.perDay) {
    const msg = `Budget journalier dépassé ($${todayCost.toFixed(4)} / $${config.perDay})`
    const act = config.onExceedDay ?? config.onExceed
    if (act === 'stop')      return { ok: false, action: 'stop',          message: msg }
    if (act === 'downgrade') return { ok: false, action: 'downgrade_tier', message: msg }
    return { ok: false, action: 'warn', message: msg }
  }

  // Dépassement budget session
  if (config.perSession > 0 && sessionCost >= config.perSession) {
    const msg = `Budget session dépassé ($${sessionCost.toFixed(4)} / $${config.perSession})`
    const act = config.onExceedSession ?? config.onExceed
    if (act === 'stop')      return { ok: false, action: 'stop',          message: msg }
    if (act === 'downgrade') return { ok: false, action: 'downgrade_tier', message: msg }
    return { ok: false, action: 'warn', message: msg }
  }

  const ratioRun = config.perRun > 0 ? cumulCost / config.perRun : 0

  // Dépassement du budget run
  if (config.perRun > 0 && cumulCost >= config.perRun) {  // perRun=0 → plafond désactivé
    const msg = `Budget run dépassé ($${cumulCost.toFixed(4)} / $${config.perRun})`
    const act = config.onExceedRun ?? config.onExceed
    if (act === 'stop')      return { ok: false, action: 'stop',          message: msg }
    if (act === 'downgrade') return { ok: false, action: 'downgrade_tier', message: msg }
    return { ok: false, action: 'warn', message: msg }
  }

  // Zone d'alerte (ratio >= alertAt, pas encore dépassé)
  if (ratioRun >= config.alertAt) {
    const pct = Math.round(ratioRun * 100)
    const msg = `Budget run à ${pct}% ($${cumulCost.toFixed(4)} / $${config.perRun})`
    return { ok: true, action: 'warn', message: msg }
  }

  return { ok: true, action: 'continue', message: '' }
}

// ── Délégations adaptatives (ADR-023 étape 4) ───────────────────────────────
//
// Contexte : un orchestrateur adaptatif délègue via l'outil Agent en session,
// sans jamais franchir les frontières de phase de run.js où checkBudget/
// recordCost sont appelés (run.js:811-846, :976-978). Sans point d'entrée
// dédié, l'option « décomposition-qualité → adaptatif » de l'ADR-023 hérite
// intégralement du trou de gouvernance de coût de l'option B (ADR-023,
// risque n°2). Ces trois fonctions fournissent ce point d'entrée : à appeler
// par tout appelant qui délègue de façon adaptative (pas seulement run.js),
// AVANT une délégation (checkDelegationBudget) et APRÈS (recordDelegation).

/**
 * Évalue si une délégation adaptative supplémentaire est autorisée.
 * Fonction pure — aucun I/O. Refuse dur (action 'stop' par défaut, jamais un
 * simple 'warn') dès que `delegationCount` atteint `maxDelegationsPerRun` OU
 * que l'un des plafonds $ (perRun/perSession/perDay) est dépassé — et ce quel
 * que soit `config.onExceed` (qui ne régit que les pipelines figés). Seul
 * `config.adaptiveOnExceed` (défaut 'stop') gouverne l'action retournée ici.
 *
 * @param {string}       runId            identifiant du run courant
 * @param {number}       delegationCount  nombre de délégations adaptatives déjà effectuées sur ce run
 * @param {number}       cumulCost        coût cumulé $ du run jusqu'à maintenant (délégations incluses)
 * @param {BudgetConfig} config           config budget (cf. loadBudgetConfig)
 * @param {{ todayCost?: number, sessionCost?: number }} [aggregates]  coûts agrégés (optionnel)
 * @returns {BudgetResult}
 */
function checkDelegationBudget(runId, delegationCount, cumulCost, config, aggregates = {}) {
  const { todayCost = 0, sessionCost = 0 } = aggregates
  // ADR-023 étape 4 : « refus au-delà, pas un simple avertissement ». Le défaut
  // de adaptiveOnExceed est 'stop' ; le seul autre choix supporté ('warn') est
  // un opt-out explicite de l'utilisateur pour CE chemin précis — jamais un
  // héritage silencieux de config.onExceed.
  const action = config.adaptiveOnExceed === 'warn' ? 'warn' : 'stop'

  const maxDelegations = config.maxDelegationsPerRun > 0 ? config.maxDelegationsPerRun : DEFAULTS.maxDelegationsPerRun
  if (delegationCount >= maxDelegations) {
    return {
      ok: false,
      action,
      message: `Plafond de délégations adaptatives atteint (${delegationCount}/${maxDelegations}) — run ${runId}`,
    }
  }

  if (config.perRun > 0 && cumulCost >= config.perRun) {
    return {
      ok: false,
      action,
      message: `Budget $ run dépassé pour délégation adaptative ($${cumulCost.toFixed(4)} / $${config.perRun}) — run ${runId}`,
    }
  }

  if (config.perSession > 0 && sessionCost >= config.perSession) {
    return {
      ok: false,
      action,
      message: `Budget $ session dépassé pour délégation adaptative ($${sessionCost.toFixed(4)} / $${config.perSession}) — run ${runId}`,
    }
  }

  if (config.perDay > 0 && todayCost >= config.perDay) {
    return {
      ok: false,
      action,
      message: `Budget $ journalier dépassé pour délégation adaptative ($${todayCost.toFixed(4)} / $${config.perDay}) — run ${runId}`,
    }
  }

  return { ok: true, action: 'continue', message: '' }
}

/**
 * Enregistre une délégation adaptative de façon atomique dans
 * ~/.ada/logs/delegation-log.json — symétrique à recordCost, mais trace en
 * plus l'auditabilité exigée par l'ADR-023 (risque n°3, « perte
 * d'auditabilité ») : qui a été appelé (`agent`), avec quel modèle (`model`),
 * sous quel mandat (`mandateId`, référence vers review-mandates.json quand
 * applicable). Lecture tolérante : les champs sont optionnels, une entrée qui
 * ne les fournit pas reste valide (rétrocompatibilité).
 *
 * @param {string} runId
 * @param {{ agent?: string, model?: string, mandateId?: string, cost?: number }} [delegation]
 */
function recordDelegation(runId, delegation = {}) {
  const { agent, model, mandateId, cost } = delegation
  // F1b : append-only, comme recordCost. Le journal des délégations souffrait
  // exactement de la même course lecture-modification-écriture (audit F1 :
  // « Le journal des délégations utilise un mécanisme analogue »).
  appendEntry(DELEGATION_PREFIX, {
    runId,
    ts: new Date().toISOString(),
    agent: agent || null,
    model: model || null,
    mandateId: mandateId || null,
    cost: typeof cost === 'number' && Number.isFinite(cost) ? cost : null,
  })
}

/**
 * Retourne le nombre de délégations adaptatives déjà enregistrées pour un runId.
 * Tolérant aux entrées anciennes/partielles (ne dépend que de `runId`).
 * @param {string} runId
 * @returns {number}
 */
function getDelegationCount(runId) {
  // 2 mois : un run ne franchit pas une frontière de mois en pratique, la
  // marge couvre le cas limite d'un run démarré le 31 à 23h59 UTC.
  return readEntries(DELEGATION_PREFIX, 2)
    .reduce((n, e) => (e && e.runId === runId ? n + 1 : n), 0)
}

// ── Record (I/O atomique) ─────────────────────────────────────────────────────

/**
 * Ajoute une entrée dans ~/.ada/logs/budget-log.json de façon atomique.
 * @param {string} runId
 * @param {number} amount  coût en USD
 * @param {string} [model] modèle utilisé (optionnel)
 */
function currentSessionId() {
  return process.env.ADA_SESSION_ID || process.env.CLAUDE_SESSION_ID || null
}

function recordCost(runId, amount, model, meta) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    process.stderr.write(`[budget-guard] recordCost: amount invalide ignoré (${amount}) — runId: ${runId}\n`)
    return
  }
  const entry = { runId, amount, ts: new Date().toISOString(), model: model || null, sessionId: currentSessionId() }
  // meta optionnel (provider-gateway) : source/purpose/provider/tokens — champs additifs, ignorés par les lecteurs
  if (meta && typeof meta === 'object') {
    for (const k of ['source', 'purpose', 'provider', 'tokens', 'usageMode']) if (meta[k] !== undefined) entry[k] = meta[k]
    // M2 — rejeu idempotent : une ligne déjà reçue (même eventId) n'est pas recomptée.
    if (typeof meta.eventId === 'string' && EVENT_ID_RE.test(meta.eventId)) {
      if (recordedEventIds().has(meta.eventId)) return
      entry.eventId = meta.eventId
    }
  }
  appendEntry(BUDGET_PREFIX, entry)
}

/** eventId déjà présents dans les 2 derniers shards (rejeu idempotent). */
function recordedEventIds(entries = readEntries(BUDGET_PREFIX, 2)) {
  const ids = new Set()
  for (const e of entries) if (e && typeof e.eventId === 'string') ids.add(e.eventId)
  return ids
}

/**
 * M2 — montant du jour UTC encore dans la file Nest non rejouée, hors eventId déjà présents
 * dans le journal (une ligne rejouée mais pas encore retirée de la file n'est pas doublée).
 * @param {Set<string>} recorded
 * @param {number} dayStart
 * @returns {number}
 */
/**
 * M2 (re-vérif 2026-10-09) — secrets acceptés pour la signature des entrées de la file Nest :
 * mêmes sources (lecture seule) que `AppConfigService.ipcSecret` côté Nest.
 */
function pendingSecrets() {
  const out = []
  if (process.env.ADA_IPC_HMAC_SECRET) out.push(process.env.ADA_IPC_HMAC_SECRET)
  for (const f of [join(dirname(PENDING_FILE), 'ipc.secret'), join(HOME, '.ada', 'ipc.secret')]) {
    try { const s = readFileSync(f, 'utf8').trim(); if (s) out.push(s) } catch {}
  }
  return out
}

/** Chaîne canonique signée (identique à `pendingEntryPayload` côté Nest). */
function pendingPayload(e) {
  return ['budget-pending:v1', e.eventId, e.runId, String(e.amount), e.ts, e.provider, e.purpose, e.model ?? ''].join('|')
}

function validPendingSig(e, secrets) {
  if (typeof e.sig !== 'string' || !/^[0-9a-f]{64}$/.test(e.sig)) return false
  const got = Buffer.from(e.sig, 'hex')
  return secrets.some(s => {
    const want = crypto.createHmac('sha256', s).update(pendingPayload(e)).digest()
    return want.length === got.length && crypto.timingSafeEqual(want, got)
  })
}

function pendingNestCost(recorded, dayStart) {
  let doc
  try { doc = JSON.parse(readFileSync(PENDING_FILE, 'utf8')) } catch { return 0 }
  const entries = Array.isArray(doc?.entries) ? doc.entries : []
  // M2 — une entrée n'est comptée que signée HMAC (secret IPC du profil) ; sans aucun secret
  // lisible (Nest n'a pas pu signer non plus), repli sur les entrées non signées.
  const secrets = pendingSecrets()
  const seen = new Set()
  let sum = 0
  for (const e of entries) {
    if (!e || typeof e.amount !== 'number' || !Number.isFinite(e.amount) || e.amount <= 0) continue
    if (typeof e.eventId !== 'string' || !e.eventId || seen.has(e.eventId)) continue
    if (secrets.length && !validPendingSig(e, secrets)) continue
    seen.add(e.eventId)
    if (recorded.has(e.eventId)) continue
    const t = new Date(e.ts).getTime()
    if (Number.isNaN(t) || t < dayStart) continue
    sum += e.amount
  }
  return sum
}

// ── Agrégats ──────────────────────────────────────────────────────────────────

/**
 * Retourne le coût total enregistré depuis le début de la journée UTC.
 * @returns {number}
 */
function getDailyCost() {
  // 1 mois suffit : le début de la journée UTC courante tombe toujours dans le
  // shard du mois courant.
  /** @type {BudgetEntry[]} */
  const entries = uniqueByEventId(readEntries(BUDGET_PREFIX, 1))

  const now     = new Date()
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())

  const logged = entries.reduce((sum, e) => {
    if (!e || typeof e.amount !== 'number') return sum
    const entryTs = new Date(e.ts).getTime()
    if (isNaN(entryTs) || entryTs < dayStart) return sum
    return sum + e.amount
  }, 0)
  // M2 — + la dépense Nest du jour pas encore rejouée (plan de contrôle coupé pendant la session).
  return logged + pendingNestCost(recordedEventIds(entries), dayStart)
}

/**
 * I09 — dépense API PAYANTE du jour UTC (lignes portant `provider` : gateway, phases en
 * mode API, rejeu Nest), même règle que le handler `budget.dailyApi` du plan de contrôle.
 * @param {{ excludeSource?: string|null }} [opts]
 * @returns {number}
 */
function getDailyApiCost(opts = {}) {
  const exclude = typeof opts.excludeSource === 'string' ? opts.excludeSource : null
  const now = new Date()
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const entries = uniqueByEventId(readEntries(BUDGET_PREFIX, 1))
  const logged = entries.reduce((sum, e) => {
    if (!e || typeof e.amount !== 'number' || !e.provider) return sum
    if (exclude && e.source === exclude) return sum
    const ts = new Date(e.ts).getTime()
    return Number.isNaN(ts) || ts < dayStart ? sum : sum + e.amount
  }, 0)
  // Lot E (audit multi-moteur RC11) — + la file Nest non rejouée (toutes ses lignes sont de la
  // dépense API : `provider` obligatoire), comme getDailyCost. Avant : plafond API sous-compté
  // pendant une coupure du plan de contrôle. Exclue quand l'appelant compte déjà ses propres
  // lignes (`excludeSource: 'nest-ledger'` = Nest, qui ajoute sa file lui-même).
  const pending = exclude === 'nest-ledger' ? 0 : pendingNestCost(recordedEventIds(entries), dayStart)
  return logged + pending
}

/**
 * Lot E (RC11, rejeu concurrent `recordCost` 50/60 en double à ≥ 2 instances) — dédup EN LECTURE :
 * une ligne portant un `eventId` déjà vu n'est comptée qu'une fois (l'écriture reste un simple
 * O_APPEND sans vérification préalable racée). Les lignes sans `eventId` sont toutes comptées.
 * @param {object[]} entries
 * @returns {object[]}
 */
function uniqueByEventId(entries) {
  const seen = new Set()
  const out = []
  for (const e of entries) {
    if (e && typeof e.eventId === 'string') {
      if (seen.has(e.eventId)) continue
      seen.add(e.eventId)
    }
    out.push(e)
  }
  return out
}

/**
 * Retourne le coût cumulé pour un sessionId (assimilé au runId dans ce contexte).
 * @param {string} sessionId
 * @returns {number}
 */
function getSessionCost(sessionId) {
  /** @type {BudgetEntry[]} */
  const entries = uniqueByEventId(readEntries(BUDGET_PREFIX, 2))

  // E02 — la session est distincte du run : on somme les entrées portant ce sessionId
  // (tous runs confondus). Compat : une entrée sans sessionId reste rattachée à son runId.
  return entries.reduce((sum, e) => {
    if (!e || typeof e.amount !== 'number') return sum
    if (e.sessionId !== sessionId && e.runId !== sessionId) return sum
    return sum + e.amount
  }, 0)
}

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  loadBudgetConfig,
  saveBudgetConfig,
  checkBudget,
  recordCost,
  getDailyCost,
  getDailyApiCost,
  getSessionCost,
  currentSessionId,
  // ADR-023 étape 4 — gouvernance des délégations adaptatives
  checkDelegationBudget,
  recordDelegation,
  getDelegationCount,
  uniqueByEventId,
  // Lot E — plafond de dépense API dur, cumulé par fournisseur (coordinator/spend-cap.js).
  spendCap: require('./spend-cap.js'),
  // F1b/F1c — exposés pour migrate-budget-log.js et les tests : source unique
  // de la dérivation des chemins (LOG_DIR + nom de shard), pour que le script
  // de migration ne puisse pas diverger du lecteur.
  _paths: { LOG_DIR, LOG_FILE, DELEGATION_LOG_FILE, PENDING_FILE, shardPath, readEntries },
  _autoMigrateLegacy: autoMigrateLegacy,
  _resetMigrationCheck: () => _migrationChecked.clear(),
}
