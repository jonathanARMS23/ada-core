#!/usr/bin/env node
'use strict'
/**
 * coordinator/engine-registry.js — cache de vérification moteur (P4, plan
 * `docs/PLAN-IMPL-MOTEUR-AGNOSTIQUE-2026-09-11.md` §4).
 *
 * ⚠ STUB pour P7+ (pack Codex). Ce fichier n'implémente AUCUNE sonde réseau :
 * il expose seulement la lecture/écriture du cache `engine-registry-state.json`
 * qu'une sonde future (`model/list` côté Codex app-server, P7) viendra peupler
 * pour remplir `ENGINES.codex.tiers` dans `models.js`. Sans sonde, l'état reste
 * `verified: false` — jamais une table de modèles littérale présentée comme
 * certifiée (cf. plan §4 : « capabilities.json prouve l'existence de
 * `model/list`, pas la liste »).
 *
 * Convention de chemin identique à router.js (`CLAUDE_CONFIG_DIR`, sinon
 * `~/.claude`) pour que les tests puissent isoler l'état comme
 * `tests/coordinator.test.js` le fait déjà pour `router-state.json`.
 *
 * E13 (2026-10-09) — état de quota par moteur (SPEC-ROUTAGE-MOTEURS §5) : champ
 * `quota` d'une entrée, écrit par le noyau (`ada run --execute`) ET par Nest
 * (`engine-quota.ts`, même fichier, même format) :
 *   { state:'quota_exhausted', kind:'quota'|'rate_limit', resetAt:ISO, resetSource:'reported'|'default_ttl',
 *     detectedAt:ISO, source:string, detail?:string }
 * Expiration paresseuse : passé `resetAt`, `getQuota` rend `null` (retour automatique du moteur).
 * Sans heure de reset rapportée : TTL par défaut (quota 60 min, rate_limit 2 min ;
 * `ADA_QUOTA_DEFAULT_TTL_MS` / `ADA_RATE_LIMIT_DEFAULT_TTL_MS`).
 *
 * @typedef {{ state:'quota_exhausted', kind:'quota'|'rate_limit', resetAt:string, resetSource:'reported'|'default_ttl', detectedAt:string, source:string, detail?:string }} EngineQuotaEntry
 * @typedef {{ verified: boolean, probedAt: string|null, quota?: EngineQuotaEntry }} EngineProbeState
 * @typedef {Record<string, EngineProbeState>} EngineRegistryState
 */

const { join } = require('path')
const stateLock = require('./state-lock.js')

const CONFIG_DIR = require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname })
const COORD_DIR  = join(CONFIG_DIR, 'coordinator')
const STATE_FILE = join(COORD_DIR, 'engine-registry-state.json')

/**
 * Défauts sûrs si aucun fichier d'état n'existe encore : `claude_code` est
 * vérifié par construction (TIER_MODELS littéral, maintenu à la main —
 * cf. règle CLAUDE.md de vérification des IDs de modèles) ; tout autre moteur
 * (`codex` inclus) démarre explicitement `verified: false` tant qu'aucune
 * sonde n'a eu lieu.
 * @returns {EngineRegistryState}
 */
function defaultState() {
  return {
    claude_code: { verified: true, probedAt: null },
    codex:       { verified: false, probedAt: null },
  }
}

/**
 * Lot D (6a-bis) — fusion PAR MOTEUR avec les défauts : une entrée écrite par Nest sans
 * `verified` (ex. `{claude_code:{quota}}`) garde le `verified` par défaut du noyau au lieu de
 * devenir `undefined` (⇒ « non vérifié », `candidatesForTier` vide).
 * @param {object|null} parsed @returns {EngineRegistryState}
 */
function withDefaults(parsed) {
  const out = defaultState()
  if (!parsed) return out
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = out[k] && v && typeof v === 'object' && !Array.isArray(v) ? { ...out[k], ...v } : v
  }
  return out
}

/**
 * Lit `engine-registry-state.json`. Fichier absent → défauts sûrs. Lot D (6a) : fichier
 * illisible → miroir `.bak` (dernier état valide) s'il existe, sinon défauts sûrs ; jamais de
 * throw. Le fichier illisible n'est PAS écrasé : la prochaine écriture le met en quarantaine.
 * @returns {EngineRegistryState}
 */
function readState(file = STATE_FILE) {
  const r = stateLock.readState(file)
  if (r.status === 'recovered') {
    process.stderr.write(`[engine-registry] engine-registry-state.json illisible (${r.error}) — dernier état valide (.bak) utilisé\n`)
  } else if (r.status === 'corrupt') {
    process.stderr.write(`[engine-registry] engine-registry-state.json illisible (${r.error}) — défauts sûrs appliqués, fichier conservé\n`)
  }
  return withDefaults(r.data)
}

/**
 * Écrit l'état (écriture atomique `.<pid>.<rand>.tmp` + rename, et miroir `.bak`).
 * Sans verrou : réservé aux appelants qui le tiennent déjà ; préférer recordProbe/markQuotaExhausted.
 * @param {EngineRegistryState} state
 * @returns {void}
 */
function writeState(state, file = STATE_FILE) {
  stateLock.writeState(file, state)
}

/**
 * Lot D — lecture-modification-écriture du registre SOUS le verrou partagé `state-lock`
 * (même protocole que Nest, `ada-api-nest/src/orchestration/state-lock.ts`) : vol seulement si
 * le pid détenteur est mort, libération conditionnelle au jeton, fichier illisible mis en
 * quarantaine. Variante SYNCHRONE (CLI : `ada run`, sondes) ; les processus longs utilisent
 * les variantes `*Async`.
 * @template T @param {string} file @param {(s: EngineRegistryState) => T} fn
 * @param {number} [waitMs] @returns {T}
 */
function mutateSync(file, fn, waitMs) {
  return stateLock.updateSync(file, (draft, ctx) => applyOn(draft, fn, ctx), { waitMs: waitMs ?? stateLock.DEFAULT_WAIT_MS, initial: defaultState })
}

/** Variante asynchrone (attente sans bloquer le thread). */
function mutateAsync(file, fn, waitMs) {
  return stateLock.update(file, (draft, ctx) => applyOn(draft, fn, ctx), { waitMs: waitMs ?? stateLock.DEFAULT_WAIT_MS, initial: defaultState })
}

function applyOn(draft, fn, ctx) {
  const merged = withDefaults(draft)
  for (const k of Object.keys(draft)) delete draft[k]
  Object.assign(draft, merged)
  return fn(draft, ctx)
}

/**
 * Lit l'état d'un moteur unique. Moteur inconnu du cache → `verified: false`,
 * jamais un throw (même défaut sûr que `readState` sur fichier absent).
 * @param {string} engine
 * @returns {EngineProbeState}
 */
function getEngineState(engine) {
  const state = readState()
  return state[engine] || { verified: false, probedAt: null }
}

/**
 * Enregistre le résultat d'une sonde (future, P7+) pour un moteur donné.
 * N'écrit PAS de table de modèles ici — ça reste la responsabilité de
 * `models.js#ENGINES.<engine>.tiers`, peuplé par l'appelant de la sonde.
 * @param {string} engine
 * @param {{ verified: boolean, probedAt?: string }} result
 * @returns {EngineRegistryState}
 */
function probeMutation(engine, result) {
  return state => {
    const previous = state[engine] || {}
    state[engine] = {
      ...previous, // E13 — une sonde `--version` ne prouve rien sur le quota : il est conservé.
      verified: !!result.verified,
      probedAt: result.probedAt ?? new Date().toISOString(),
    }
    return JSON.parse(JSON.stringify(state))
  }
}

function recordProbe(engine, result, opts = {}) {
  return mutateSync(opts.file || STATE_FILE, probeMutation(engine, result), opts.lockWaitMs)
}

/** Variante asynchrone de `recordProbe` (processus longs). @returns {Promise<EngineRegistryState>} */
function recordProbeAsync(engine, result, opts = {}) {
  return mutateAsync(opts.file || STATE_FILE, probeMutation(engine, result), opts.lockWaitMs)
}

// ── E13 — quota / limite de débit ─────────────────────────────────────────────
const QUOTA_ENGINES = ['claude_code', 'codex']
const DEFAULT_QUOTA_TTL_MS = 60 * 60_000
const DEFAULT_RATE_LIMIT_TTL_MS = 2 * 60_000
const MAX_RESET_HORIZON_MS = 8 * 86400_000
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** Abonnement épuisé (fenêtre 5 h / hebdo, crédit API épuisé). */
const QUOTA_RE = /usage limit|hit your (?:usage )?limit|limit reached\s*[∙·•|-]\s*resets|usageLimitExceeded|insufficient_quota|exceeded your current quota|quota exceeded|weekly limit reached/i
/** Limite de débit (429). `429` seul ne suffit pas : trop fréquent dans des sorties de tests. */
const RATE_RE = /rate_limit_error|rate[ _-]?limit (?:reached|exceeded)|\b429 too many requests\b|\btoo many requests\b|\b(?:status|API Error|HTTP)[: ]+429\b/i

/** Décalage (ms) du fuseau `tz` à l'instant `t` : heure murale(tz) − UTC. */
function tzOffsetMs(t, tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t))
  const get = type => Number(parts.find(p => p.type === type).value)
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second')) - Math.floor(t / 1000) * 1000
}

function validTz(tz) {
  if (!tz) return false
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true } catch { return false }
}

/** Instant UTC dont l'heure murale dans `tz` (ou locale) est y-mo-d h:m. */
function wallToEpoch(y, mo, d, h, m, tz) {
  if (!validTz(tz)) return new Date(y, mo, d, h, m, 0, 0).getTime()
  const guess = Date.UTC(y, mo, d, h, m)
  let t = guess - tzOffsetMs(guess, tz)
  t = guess - tzOffsetMs(t, tz) // second passage : bascule heure d'été
  return t
}

/** Prochain instant (> now) où l'horloge murale (locale, ou `tz`) vaut h:m, à la date (mois, jour) si donnée. */
function nextWallClock(now, h, m, tz, month, day) {
  const wall = validTz(tz) ? new Date(now + tzOffsetMs(now, tz)) : null
  const y = wall ? wall.getUTCFullYear() : new Date(now).getFullYear()
  const mo = wall ? wall.getUTCMonth() : new Date(now).getMonth()
  const d = wall ? wall.getUTCDate() : new Date(now).getDate()
  if (month != null && day != null) {
    for (const yy of [y, y + 1]) {
      const t = wallToEpoch(yy, month, day, h, m, tz)
      if (t > now) return t
    }
    return null
  }
  for (let add = 0; add <= 2; add++) {
    const t = wallToEpoch(y, mo, d + add, h, m, tz)
    if (t > now) return t
  }
  return null
}

/** Heure de reset rapportée dans un message, en ms epoch ; `null` si absente/illisible. */
function parseResetAt(text, now) {
  const s = String(text)
  const unix = s.match(/limit reached\|(\d{10,13})/i)
  if (unix) return unix[1].length === 13 ? Number(unix[1]) : Number(unix[1]) * 1000
  const rel = s.match(/(?:try again|retry|resets?)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b(?:\s*,\s*|\s+and\s+|\s*))+)/i)
  if (rel) {
    let ms = 0
    for (const [, n, u] of rel[1].matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
      const k = u.toLowerCase()
      ms += Number(n) * (k.startsWith('d') ? 86400_000 : k.startsWith('h') ? 3600_000 : k.startsWith('m') ? 60_000 : 1000)
    }
    if (ms > 0) return now + Math.round(ms)
  }
  const clock = s.match(/(?:resets?(?:\s+at)?|try again at|will reset at)\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:\d{4},?\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+\/[A-Za-z_/]+|UTC)\))?/i)
  if (clock) {
    let h = Number(clock[3]); const m = Number(clock[4] || 0); const ap = (clock[5] || '').toLowerCase()
    if (!ap && !clock[4]) return null // « resets 3 » sans am/pm ni minutes : trop ambigu
    if (ap === 'pm' && h < 12) h += 12
    if (ap === 'am' && h === 12) h = 0
    if (h > 23 || m > 59) return null
    const month = clock[1] ? MONTHS.indexOf(clock[1].toLowerCase()) : -1
    return nextWallClock(now, h, m, clock[6] || null, month >= 0 ? month : null, month >= 0 && clock[2] ? Number(clock[2]) : null)
  }
  return null
}

/**
 * Détection normalisée d'un quota / d'une limite de débit dans un message d'échec moteur
 * (Claude : SDK/CLI « usage limit reached », `rate_limit_error`, 429 ; Codex : « hit your usage limit »,
 * `usageLimitExceeded`, `rate_limit`). `endReason:'quota'` (adaptateur) suffit à lui seul.
 * Contrat partagé avec Nest (`engine-quota.ts`) : tests/fixtures/engine-quota-messages.json.
 * @param {{engine:string, text?:string|null, endReason?:string|null, now?:number}} o
 * @returns {{engine:string, kind:'quota'|'rate_limit', resetAt:number|null, detail:string}|null}
 */
function detectQuota(o) {
  const text = String(o.text || '')
  const now = o.now ?? Date.now()
  let kind = null
  if (QUOTA_RE.test(text)) kind = 'quota'
  else if (RATE_RE.test(text)) kind = 'rate_limit'
  else if (o.endReason === 'quota') kind = 'quota'
  if (!kind) return null
  return { engine: o.engine, kind, resetAt: parseResetAt(text, now), detail: text.replace(/\s+/g, ' ').trim().slice(0, 200) }
}

function ttlFor(kind, env) {
  const raw = Number(kind === 'rate_limit' ? env.ADA_RATE_LIMIT_DEFAULT_TTL_MS : env.ADA_QUOTA_DEFAULT_TTL_MS)
  if (Number.isFinite(raw) && raw > 0) return raw
  return kind === 'rate_limit' ? DEFAULT_RATE_LIMIT_TTL_MS : DEFAULT_QUOTA_TTL_MS
}

/**
 * Enregistre `quota_exhausted` pour un moteur. resetAt absent ou passé → TTL par défaut ;
 * au-delà de 8 jours → borné (jamais « illimité »).
 * @param {{engine:string, kind:'quota'|'rate_limit', resetAt?:number|null, detail?:string}} signal
 * @param {{now?:number, source?:string, file?:string, env?:object}} [opts]
 * @returns {EngineQuotaEntry}
 */
function buildQuotaEntry(signal, opts = {}) {
  const now = opts.now ?? Date.now()
  let resetAt = typeof signal.resetAt === 'number' && Number.isFinite(signal.resetAt) ? signal.resetAt : null
  let resetSource = 'reported'
  if (resetAt === null || resetAt <= now) { resetAt = now + ttlFor(signal.kind, opts.env || process.env); resetSource = 'default_ttl' }
  if (resetAt - now > MAX_RESET_HORIZON_MS) resetAt = now + MAX_RESET_HORIZON_MS
  const entry = {
    state: 'quota_exhausted', kind: signal.kind === 'rate_limit' ? 'rate_limit' : 'quota',
    resetAt: new Date(resetAt).toISOString(), resetSource, detectedAt: new Date(now).toISOString(),
    source: opts.source || 'core', ...(signal.detail ? { detail: String(signal.detail).slice(0, 200) } : {}),
  }
  return entry
}

function quotaMutation(engine, entry) {
  return state => { state[engine] = { ...(state[engine] || { verified: false, probedAt: null }), quota: entry } }
}

/**
 * Enregistre `quota_exhausted` (variante synchrone, CLI). Lève `LockTimeoutError` si le verrou
 * reste tenu par un processus vivant, `StateCorruptError` si le registre est illisible sans miroir.
 */
function markQuotaExhausted(signal, opts = {}) {
  const entry = buildQuotaEntry(signal, opts)
  mutateSync(opts.file || STATE_FILE, quotaMutation(signal.engine, entry), opts.lockWaitMs)
  return entry
}

/** Variante asynchrone de `markQuotaExhausted`. @returns {Promise<EngineQuotaEntry>} */
async function markQuotaExhaustedAsync(signal, opts = {}) {
  const entry = buildQuotaEntry(signal, opts)
  await mutateAsync(opts.file || STATE_FILE, quotaMutation(signal.engine, entry), opts.lockWaitMs)
  return entry
}

/** Quota actif d'un moteur, ou `null` (absent ou expiré : retour automatique à `resetAt`). */
function getQuota(engine, opts = {}) {
  const now = opts.now ?? Date.now()
  const q = (readState(opts.file || STATE_FILE)[engine] || {}).quota
  if (!q || q.state !== 'quota_exhausted') return null
  const at = Date.parse(q.resetAt)
  return Number.isFinite(at) && at > now ? q : null
}

/** Retire le quota d'un moteur (fin anticipée confirmée, ou action manuelle). */
function clearMutation(engine) {
  return (state, ctx) => {
    if (!state[engine] || !state[engine].quota) { ctx.skip(); return false }
    delete state[engine].quota
    return true
  }
}

function clearQuota(engine, opts = {}) {
  return mutateSync(opts.file || STATE_FILE, clearMutation(engine), opts.lockWaitMs)
}

/** Variante asynchrone de `clearQuota`. @returns {Promise<boolean>} */
function clearQuotaAsync(engine, opts = {}) {
  return mutateAsync(opts.file || STATE_FILE, clearMutation(engine), opts.lockWaitMs)
}

/** Quotas actifs de tous les moteurs connus : `{claude_code: entry|null, codex: entry|null}`. */
function quotaSnapshot(opts = {}) {
  const out = {}
  for (const e of QUOTA_ENGINES) out[e] = getQuota(e, opts)
  return out
}


module.exports = {
  STATE_FILE,
  defaultState,
  readState,
  writeState,
  getEngineState,
  recordProbe,
  recordProbeAsync,
  DEFAULT_QUOTA_TTL_MS,
  DEFAULT_RATE_LIMIT_TTL_MS,
  detectQuota,
  parseResetAt,
  markQuotaExhausted,
  markQuotaExhaustedAsync,
  getQuota,
  clearQuota,
  clearQuotaAsync,
  quotaSnapshot,
}
