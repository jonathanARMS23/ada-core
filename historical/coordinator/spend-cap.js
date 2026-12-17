#!/usr/bin/env node
'use strict'
/**
 * coordinator/spend-cap.js — plafond de dépense API DUR, cumulé par fournisseur (lot E, audit
 * multi-moteur 2026-10-10). CommonJS, aucune dépendance. Ré-exporté par `budget-guard.js` et
 * chargé tel quel par Nest (`ada-api-nest/src/orchestration/spend-cap.bridge.ts`) : une seule
 * implémentation, un seul fichier d'état.
 *
 * Plafonds : `ADA_SPEND_CAP_USD_OPENAI`, `ADA_SPEND_CAP_USD_ANTHROPIC` (USD, cumul depuis la
 * création du fichier ; variable absente ⇒ fournisseur non plafonné, mais la dépense est tout de
 * même imputée et le prix reste exigé).
 *
 * État : `<profil>/coordinator/spend-cap.json` (profil = `CLAUDE_CONFIG_DIR`, surcharge
 * `ADA_SPEND_CAP_FILE`), écrit sous `state-lock` (verrou à jeton, écriture atomique, miroir).
 *   { v: 1, providers: { openai: { spentUsd, reservations: { <clé>: {...} }, settled: { <clé>: {...} } } } }
 *
 * Protocole d'une phase en mode API :
 *   1. `reserve()` AVANT le lancement : coût MAXIMAL estimé = tokens max × prix du modèle. Refus
 *      `spend_cap_reached` si dépensé + réservé + estimation > plafond ; refus `price_unknown` si le
 *      modèle n'a pas de prix explicite (fail-closed : jamais de prix inventé, jamais de repli sur
 *      une entrée `default`). Réservation ATOMIQUE sous verrou : N phases concurrentes ne peuvent
 *      jamais dépasser le plafond ensemble.
 *   2. Pendant la phase, l'adaptateur peut interrompre le moteur dès que le coût courant dépasse le
 *      montant réservé (`reservation.amountUsd`) — c'est ce qui rend le plafond dur (Codex).
 *   3. `settle()` APRÈS la phase : le coût réel remplace la réservation (idempotent par clé).
 *   Réservation jamais soldée (process tué) : expirée après `ADA_SPEND_RESERVATION_TTL_MS` (3 h).
 *
 * Sous-plafond Super Power (lot SP1) : `ADA_SUPER_POWER_CAP_USD` (défaut 2 $, PAR fournisseur) borne
 * le cumul des phases MONTÉES en Super Power (Fable / Astra), EN PLUS du plafond global. `reserve()`
 * avec `superPower: true` refuse `super_power_cap` si dépensé SP + réservé SP + estimation > sous-plafond
 * — l'appelant retombe alors sur le modèle normal (Opus / Sol), jamais un refus de phase. État dans
 * le même fichier : `providers.<p>.superPower = { spentUsd, equivalentUsd, equivalent: {<clé>: …} }`,
 * réservations marquées `superPower: true`. Mode abonnement : aucun dollar réel, le sous-plafond ne
 * s'applique pas ; le coût ÉQUIVALENT est journalisé (`recordSuperPowerEquivalent`, `equivalentUsd`).
 *
 * Prix : Anthropic ⇐ `models.js` `PRICING` (préfixe exact, sans le repli `resolveModel` vers un
 * modèle par défaut) ; OpenAI ⇐ `engines.yaml` `engines.codex.pricing` (clés hors `default`), puis
 * `models.js` `CODEX_MODEL_PRICING` (prix officiels gpt-6, lot P ; `toConfirm: true` ⇒ prix inconnu).
 * Long contexte (lot P) : estimation d'entrée > 272K ⇒ tarif `longContext` de l'entrée. Le coût
 * réel soldé (`settle`) est calculé en amont par `models.priceCodexUsage` (cache + long contexte).
 */

const path = require('path')
const os = require('os')
const stateLock = require('./state-lock.js')

const PROVIDERS = ['openai', 'anthropic']
const CAP_ENV = { openai: 'ADA_SPEND_CAP_USD_OPENAI', anthropic: 'ADA_SPEND_CAP_USD_ANTHROPIC' }
const ENGINE_PROVIDER = { codex: 'openai', claude_code: 'anthropic' }
const DEFAULT_TTL_MS = 3 * 3_600_000
/** Tokens maximaux d'une phase pour l'estimation (surchargeables par env ou par appel). */
/**
 * Estimation de réservation par phase SANS historique (re-mesure R, marge n°1 ; ex-300K / 30K, soit
 * 4,50 $ par phase Fable : aucune montée Super Power ne tenait sous 2 $). Mesure réelle du lot V
 * (Codex API) : tâche courte ≈ 33K tokens d'entrée (65 % en cache) / 1K de sortie, plus grosse
 * requête ≈ 12K. 100K / 16K couvre ~3× l'entrée mesurée, reste SOUS le seuil long contexte (272K)
 * et laisse passer une montée sous ADA_SUPER_POWER_CAP_USD=2 : Fable 100K×10 + 16K×50 = 1,80 $,
 * Astra 100K×10 + 16K×50 = 1,80 $ (120K / 16K donnait 2,00 $ pile : aucune marge).
 * Avec historique (≥ 10 phases soldées du même modèle) : p95 appris, voir `learnedEstimate`.
 */
const DEFAULT_EST_INPUT_TOKENS = 100_000
const DEFAULT_EST_OUTPUT_TOKENS = 16_000
/** Estimation apprise : échantillons minimum, quantile, bornes [défaut / 4, défaut × 2]. */
const LEARN_MIN_SAMPLES = 10
const LEARN_QUANTILE = 0.95
const MAX_SETTLED_KEYS = 2000
const LOCK_WAIT_MS = 10_000
const SUPER_POWER_CAP_ENV = 'ADA_SUPER_POWER_CAP_USD'
const DEFAULT_SUPER_POWER_CAP_USD = 2
const MAX_EQUIVALENT_KEYS = 2000

function round6(n) { return Math.round(n * 1e6) / 1e6 }
function finitePos(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 }

/** Fichier d'état du profil. */
function spendCapFile(env = process.env) {
  if (env.ADA_SPEND_CAP_FILE) return env.ADA_SPEND_CAP_FILE
  const profile = require('./lib/profile-dir.js').profileDir({ env: env, from: __dirname })
  return path.join(profile, 'coordinator', 'spend-cap.json')
}

/** Fournisseur d'un moteur (`codex` ⇒ openai) ou d'un nom de fournisseur déjà normalisé. */
function providerOf(engineOrProvider) {
  if (PROVIDERS.includes(engineOrProvider)) return engineOrProvider
  return ENGINE_PROVIDER[engineOrProvider] || null
}

/** Plafond USD du fournisseur ; `null` = non plafonné ; NaN/négatif ⇒ 0 (fail-closed). */
function capOf(provider, env = process.env) {
  const raw = env[CAP_ENV[provider]]
  if (raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

/** Lot SP1 — sous-plafond Super Power (USD, par fournisseur) ; absent ⇒ 2 $ ; NaN/négatif ⇒ 0 (fail-closed). */
function superPowerCapOf(env = process.env) {
  const raw = env[SUPER_POWER_CAP_ENV]
  if (raw === undefined || raw === '') return DEFAULT_SUPER_POWER_CAP_USD
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function loadModels() {
  try { return require('./models.js') } catch { return null }
}

/** Table `engines.codex.pricing` d'engines.yaml (lecture seule), ou null. */
function enginesCodexPricing() {
  try {
    const ec = require('./engine-config.js')
    const st = ec.loadEngines()
    const p = st && st.config && st.config.engines && st.config.engines.codex && st.config.engines.codex.pricing
    return p && typeof p === 'object' ? p : null
  } catch { return null }
}

function longestPrefix(table, model) {
  if (!table || !model) return null
  const keys = Object.keys(table).filter(k => k !== 'default' && String(model).startsWith(k)).sort((a, b) => b.length - a.length)
  return keys.length ? { key: keys[0], entry: table[keys[0]] } : null
}

/**
 * Prix USD/Mtok d'un modèle pour le plafond. Jamais de prix inventé : `null` + motif si absent.
 * @param {string} provider  'openai' | 'anthropic'
 * @param {string|null} model
 * @param {{ codexPricing?: object|null }} [opts]  table engines.yaml (Nest la passe ; sinon relue)
 * @returns {{ ok: true, input: number, output: number, source: string } | { ok: false, reason: string }}
 */
function priceFor(provider, model, opts = {}) {
  if (!model) return { ok: false, reason: `modèle ${provider} non déterminé : coût maximal non estimable` }
  const models = loadModels()
  if (provider === 'anthropic') {
    const hit = longestPrefix(models && models.PRICING, model)
    if (hit && finitePos(hit.entry.input) && finitePos(hit.entry.output)) {
      return { ok: true, input: hit.entry.input, output: hit.entry.output, source: `models.js PRICING[${hit.key}]` }
    }
    return { ok: false, reason: `prix inconnu pour le modèle Anthropic '${model}' (models.js PRICING)` }
  }
  if (provider === 'openai') {
    const yamlTable = opts.codexPricing !== undefined ? opts.codexPricing : enginesCodexPricing()
    const y = longestPrefix(yamlTable, model)
    if (y && finitePos(y.entry.input) && finitePos(y.entry.output)) {
      return { ok: true, input: y.entry.input, output: y.entry.output, entry: y.entry, source: `engines.yaml engines.codex.pricing[${y.key}]` }
    }
    const m = longestPrefix(models && models.CODEX_MODEL_PRICING, model)
    if (m && !m.entry.toConfirm && finitePos(m.entry.input) && finitePos(m.entry.output)) {
      return { ok: true, input: m.entry.input, output: m.entry.output, entry: m.entry, source: `models.js CODEX_MODEL_PRICING[${m.key}]` }
    }
    if (m && m.entry.toConfirm) {
      return { ok: false, reason: `prix du modèle OpenAI '${model}' à confirmer (models.js CODEX_MODEL_PRICING[${m.key}]) — renseigner engines.codex.pricing dans engines.yaml` }
    }
    return { ok: false, reason: `prix inconnu pour le modèle OpenAI '${model}' (engines.yaml engines.codex.pricing)` }
  }
  return { ok: false, reason: `fournisseur inconnu '${provider}'` }
}

function envInt(env, name, fallback) {
  const n = Number(env[name])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/** Quantile (rang le plus proche) d'une liste de nombres. */
function quantile(values, q) {
  const v = values.slice().sort((a, b) => a - b)
  return v[Math.max(0, Math.ceil(q * v.length) - 1)]
}

/**
 * Estimation APPRISE d'un modèle : p95 des tokens réels (entrée, sortie) des phases soldées de ce
 * modèle (`settled[*].inputTokens/outputTokens`, renseignés par `settle`), dès LEARN_MIN_SAMPLES
 * échantillons, bornée à [défaut / 4, défaut × 2] (jamais un historique aberrant ne fait exploser
 * ni ne supprime la réservation). Sinon null.
 * @param {object|null} b  compartiment fournisseur de l'état (`providers.<p>`)
 * @param {string|null} model
 * @returns {{inputTokens:number, outputTokens:number, samples:number}|null}
 */
function learnedEstimate(b, model) {
  if (!b || !b.settled || typeof b.settled !== 'object' || !model) return null
  const ins = [], outs = []
  for (const e of Object.values(b.settled)) {
    if (!e || (e.model !== model && e.reservedModel !== model)) continue
    if (!(finitePos(e.inputTokens) && e.inputTokens > 0) || !finitePos(e.outputTokens)) continue
    ins.push(e.inputTokens); outs.push(e.outputTokens)
  }
  if (ins.length < LEARN_MIN_SAMPLES) return null
  const clamp = (v, def) => Math.round(Math.min(def * 2, Math.max(def / 4, v)))
  return { inputTokens: clamp(quantile(ins, LEARN_QUANTILE), DEFAULT_EST_INPUT_TOKENS),
    outputTokens: clamp(quantile(outs, LEARN_QUANTILE), DEFAULT_EST_OUTPUT_TOKENS), samples: ins.length }
}

/**
 * Tokens estimés d'une phase. Priorité : estimation de l'appel > `ADA_SPEND_EST_*` explicites >
 * apprise (p95 par modèle) > défaut.
 * @returns {{inputTokens:number, outputTokens:number, source:'call'|'env'|'learned'|'default', samples?:number}}
 */
function resolveEstimate(est = {}, env = process.env, learned = null) {
  const explicit = v => finitePos(v) && v > 0
  const envSet = name => { const n = Number(env[name]); return Number.isFinite(n) && n > 0 }
  const pick = (callV, envName, learnedV, def) => {
    if (explicit(callV)) return { v: callV, src: 'call' }
    if (envSet(envName)) return { v: Math.floor(Number(env[envName])), src: 'env' }
    if (learnedV !== undefined) return { v: learnedV, src: 'learned' }
    return { v: def, src: 'default' }
  }
  const i = pick(est && est.inputTokens, 'ADA_SPEND_EST_INPUT_TOKENS', learned ? learned.inputTokens : undefined, DEFAULT_EST_INPUT_TOKENS)
  const o = pick(est && est.outputTokens, 'ADA_SPEND_EST_OUTPUT_TOKENS', learned ? learned.outputTokens : undefined, DEFAULT_EST_OUTPUT_TOKENS)
  const order = ['call', 'env', 'learned', 'default']
  const source = order[Math.min(order.indexOf(i.src), order.indexOf(o.src))]
  return { inputTokens: i.v, outputTokens: o.v, source, ...(learned && (i.src === 'learned' || o.src === 'learned') ? { samples: learned.samples } : {}) }
}

/**
 * Coût maximal estimé d'une phase (USD) : toute l'entrée au tarif non caché (borne haute) ;
 * entrée estimée > seuil long contexte (272K) ⇒ tarif `longContext` de l'entrée OpenAI.
 * `learned` : estimation apprise du modèle (`learnedEstimate`), utilisée faute d'estimation explicite.
 */
function estimateMaxCost(price, est = {}, env = process.env, learned = null) {
  const r0 = resolveEstimate(est, env, learned)
  const inTok = r0.inputTokens
  const outTok = r0.outputTokens
  const models = price.entry ? loadModels() : null
  const r = models && models.codexRate ? models.codexRate(price.entry, inTok) : { input: price.input, output: price.output, longContext: false }
  return { amountUsd: round6((inTok * r.input + outTok * r.output) / 1e6), inputTokens: inTok, outputTokens: outTok, longContext: r.longContext,
    estimateSource: r0.source, ...(r0.samples ? { samples: r0.samples } : {}) }
}

function emptyProvider() { return { spentUsd: 0, reservations: {}, settled: {} } }
function initial() { return { v: 1, providers: {} } }

function bucket(draft, provider) {
  if (!draft.providers || typeof draft.providers !== 'object') draft.providers = {}
  const b = draft.providers[provider]
  if (!b || typeof b !== 'object') { draft.providers[provider] = emptyProvider(); return draft.providers[provider] }
  if (!finitePos(b.spentUsd)) b.spentUsd = 0
  if (!b.reservations || typeof b.reservations !== 'object') b.reservations = {}
  if (!b.settled || typeof b.settled !== 'object') b.settled = {}
  return b
}

/** Lot SP1 — compteurs Super Power d'un fournisseur (créés à la première écriture seulement). */
function spBucket(b) {
  if (!b.superPower || typeof b.superPower !== 'object') b.superPower = { spentUsd: 0, equivalentUsd: 0, equivalent: {} }
  const sp = b.superPower
  if (!finitePos(sp.spentUsd)) sp.spentUsd = 0
  if (!finitePos(sp.equivalentUsd)) sp.equivalentUsd = 0
  if (!sp.equivalent || typeof sp.equivalent !== 'object') sp.equivalent = {}
  return sp
}
function spSpentOf(b) { return b.superPower && finitePos(b.superPower.spentUsd) ? b.superPower.spentUsd : 0 }
function spReservedOf(b) {
  return Object.values(b.reservations).reduce((s, r) => s + (r && r.superPower === true && finitePos(r.amountUsd) ? r.amountUsd : 0), 0)
}

function dropExpired(b, now) {
  for (const [k, r] of Object.entries(b.reservations)) {
    if (!r || !(Date.parse(r.expiresAt) > now)) delete b.reservations[k]
  }
}

function reservedOf(b) {
  return Object.values(b.reservations).reduce((s, r) => s + (finitePos(r && r.amountUsd) ? r.amountUsd : 0), 0)
}

function keyOf(p) {
  const parts = [p.runId || '-', p.phaseId || '-', p.attemptId || '-']
  return parts.map(s => String(s).slice(0, 128)).join(':')
}

function lockOpts() { return { waitMs: LOCK_WAIT_MS, initial } }

/**
 * Réserve le coût maximal d'une phase API. Atomique (state-lock).
 * @param {{ engine?: string, provider?: string, model: string|null, runId?: string, phaseId?: string,
 *   attemptId?: string, estimate?: {inputTokens?: number, outputTokens?: number}, codexPricing?: object|null,
 *   env?: object, file?: string, now?: number }} p
 *   `superPower: true` (lot SP1) : phase montée en Super Power — contrôle EN PLUS du sous-plafond
 *   `ADA_SUPER_POWER_CAP_USD` (refus `super_power_cap` : l'appelant retombe sur le modèle normal).
 * @returns {Promise<{ok: true, key: string, provider: string, amountUsd: number, capUsd: number|null,
 *   remainingUsd: number|null, price: object} | {ok: false, code: 'spend_cap_reached'|'super_power_cap'|'price_unknown'|'provider_unknown', message: string, provider?: string}>}
 */
async function reserve(p) { return doReserve(p, false) }
/** Variante synchrone (CLI uniquement : `Atomics.wait` pendant l'attente du verrou). */
function reserveSync(p) { return doReserve(p, true) }

function doReserve(p, sync) {
  const env = p.env || process.env
  const provider = providerOf(p.provider || p.engine)
  if (!provider) {
    const out = { ok: false, code: 'provider_unknown', message: `spend_cap : fournisseur inconnu pour '${p.provider || p.engine}'` }
    return sync ? out : Promise.resolve(out)
  }
  const price = priceFor(provider, p.model || null, { codexPricing: p.codexPricing })
  if (!price.ok) {
    const out = { ok: false, code: 'price_unknown', provider, message: `spend_cap : exécution refusée — ${price.reason}` }
    return sync ? out : Promise.resolve(out)
  }
  const cap = capOf(provider, env)
  const key = keyOf(p)
  const ttl = envInt(env, 'ADA_SPEND_RESERVATION_TTL_MS', DEFAULT_TTL_MS)
  const file = p.file || spendCapFile(env)
  const mutate = (draft, ctx) => {
    const now = p.now ?? Date.now()
    const b = bucket(draft, provider)
    dropExpired(b, now)
    const existing = b.reservations[key]
    if (existing) { ctx.skip(); return { ok: true, key, provider, amountUsd: existing.amountUsd, capUsd: cap, remainingUsd: cap === null ? null : round6(cap - b.spentUsd - reservedOf(b)), price, reused: true } }
    // Estimation sous verrou : l'historique appris (phases soldées du modèle) est lu dans le même état.
    const est = estimateMaxCost(price, p.estimate, env, learnedEstimate(b, p.model || null))
    const committed = b.spentUsd + reservedOf(b)
    if (p.superPower === true) {
      const spCap = superPowerCapOf(env)
      const spCommitted = spSpentOf(b) + spReservedOf(b)
      if (spCommitted + est.amountUsd > spCap + 1e-9) {
        ctx.skip()
        const spRemaining = Math.max(0, round6(spCap - spCommitted))
        return { ok: false, code: 'super_power_cap', provider,
          message: `super_power_cap : sous-plafond Super Power ${provider} $${spCap} (${SUPER_POWER_CAP_ENV}) — engagé $${round6(spCommitted)}, reste $${spRemaining} < coût maximal estimé $${est.amountUsd} (${est.inputTokens} in / ${est.outputTokens} out × ${price.source}) — retour au modèle normal`,
          superPowerCapUsd: spCap, superPowerRemainingUsd: spRemaining, estimateUsd: est.amountUsd }
      }
    }
    if (cap !== null && committed + est.amountUsd > cap + 1e-9) {
      ctx.skip()
      const remaining = Math.max(0, round6(cap - committed))
      return { ok: false, code: 'spend_cap_reached', provider,
        message: `spend_cap_reached : plafond ${provider} $${cap} — dépensé $${round6(b.spentUsd)}, réservé $${round6(reservedOf(b))}, reste $${remaining} < coût maximal estimé $${est.amountUsd} (${est.inputTokens} in / ${est.outputTokens} out × ${price.source}${est.longContext ? ', tarif long contexte > 272K' : ''})`,
        capUsd: cap, remainingUsd: remaining, estimateUsd: est.amountUsd }
    }
    b.reservations[key] = { amountUsd: est.amountUsd, model: p.model, runId: p.runId || null, phaseId: p.phaseId || null,
      attemptId: p.attemptId || null, at: new Date(now).toISOString(), expiresAt: new Date(now + ttl).toISOString(),
      estimate: { inputTokens: est.inputTokens, outputTokens: est.outputTokens, source: est.estimateSource },
      ...(p.superPower === true ? { superPower: true } : {}) }
    return { ok: true, key, provider, amountUsd: est.amountUsd, capUsd: cap,
      remainingUsd: cap === null ? null : round6(cap - committed - est.amountUsd), price }
  }
  return sync ? stateLock.updateSync(file, mutate, lockOpts()) : stateLock.update(file, mutate, lockOpts())
}

/**
 * Impute le coût RÉEL d'une phase et libère sa réservation. Idempotent par clé : un second
 * `settle` de la même tentative n'ajoute rien. Sans réservation (expirée, ou phase non réservée),
 * le coût réel est tout de même imputé (il a été facturé).
 * `inputTokens` / `outputTokens` (tokens réels de la phase, entrée cache comprise) : gardés sur
 * l'entrée soldée — base de l'estimation apprise par modèle (`learnedEstimate`).
 * @param {{ engine?: string, provider?: string, key?: string, runId?: string, phaseId?: string,
 *   attemptId?: string, actualUsd: number, model?: string|null, inputTokens?: number, outputTokens?: number,
 *   maxRequestInputTokens?: number, env?: object, file?: string, now?: number }} p
 */
async function settle(p) { return doSettle(p, false) }
function settleSync(p) { return doSettle(p, true) }

function doSettle(p, sync) {
  const env = p.env || process.env
  const provider = providerOf(p.provider || p.engine)
  if (!provider) {
    const out = { ok: false, code: 'provider_unknown' }
    return sync ? out : Promise.resolve(out)
  }
  const key = p.key || keyOf(p)
  const actual = finitePos(p.actualUsd) ? p.actualUsd : 0
  const file = p.file || spendCapFile(env)
  const mutate = (draft, ctx) => {
    const now = p.now ?? Date.now()
    const b = bucket(draft, provider)
    dropExpired(b, now)
    if (b.settled[key]) { ctx.skip(); return { ok: true, duplicate: true, spentUsd: round6(b.spentUsd) } }
    // Lot SP1 — imputée au sous-plafond si la réservation (ou l'appel) est marquée Super Power.
    const sp = p.superPower === true || (b.reservations[key] && b.reservations[key].superPower === true)
    // Modèle RÉSERVÉ (id de prix) : clé de l'estimation apprise, même si le moteur rapporte un id daté.
    const reservedModel = b.reservations[key] && b.reservations[key].model ? b.reservations[key].model : null
    delete b.reservations[key]
    b.spentUsd = round6(b.spentUsd + actual)
    if (sp) { const s = spBucket(b); s.spentUsd = round6(s.spentUsd + actual) }
    // Tokens RÉELS de la phase (entrée totale, cache compris ; sortie) : base de l'estimation apprise.
    const tok = v => (finitePos(v) ? Math.round(v) : null)
    const inTok = tok(p.inputTokens), outTok = tok(p.outputTokens)
    b.settled[key] = { amountUsd: round6(actual), model: p.model || null, at: new Date(now).toISOString(), ...(sp ? { superPower: true } : {}),
      ...(reservedModel && reservedModel !== p.model ? { reservedModel } : {}),
      ...(inTok !== null && outTok !== null ? { inputTokens: inTok, outputTokens: outTok } : {}),
      ...(tok(p.maxRequestInputTokens) !== null ? { maxRequestInputTokens: tok(p.maxRequestInputTokens) } : {}) }
    const keys = Object.keys(b.settled)
    if (keys.length > MAX_SETTLED_KEYS) {
      keys.sort((a, c) => String(b.settled[a].at).localeCompare(String(b.settled[c].at)))
      for (const k of keys.slice(0, keys.length - MAX_SETTLED_KEYS)) delete b.settled[k]
    }
    return { ok: true, duplicate: false, spentUsd: b.spentUsd }
  }
  return sync ? stateLock.updateSync(file, mutate, lockOpts()) : stateLock.update(file, mutate, lockOpts())
}

/** Libère une réservation sans imputer (phase jamais lancée). */
async function release(p) {
  const env = p.env || process.env
  const provider = providerOf(p.provider || p.engine)
  if (!provider) return { ok: false }
  const key = p.key || keyOf(p)
  return stateLock.update(p.file || spendCapFile(env), (draft, ctx) => {
    const b = bucket(draft, provider)
    if (!b.reservations[key]) { ctx.skip(); return { ok: true, released: false } }
    delete b.reservations[key]
    return { ok: true, released: true }
  }, lockOpts())
}

/**
 * Lot SP1 — mode ABONNEMENT : journalise le coût ÉQUIVALENT (aucun dollar réel) d'une phase montée
 * en Super Power. Le sous-plafond ne s'applique pas en abonnement. Idempotent par clé.
 * @param {{ engine?: string, provider?: string, key?: string, runId?: string, phaseId?: string,
 *   attemptId?: string, amountUsd: number, model?: string|null, env?: object, file?: string, now?: number }} p
 */
function recordSuperPowerEquivalentSync(p) { return doRecordEquivalent(p, true) }
async function recordSuperPowerEquivalent(p) { return doRecordEquivalent(p, false) }
function doRecordEquivalent(p, sync) {
  const env = p.env || process.env
  const provider = providerOf(p.provider || p.engine)
  if (!provider) { const out = { ok: false, code: 'provider_unknown' }; return sync ? out : Promise.resolve(out) }
  const key = p.key || keyOf(p)
  const amount = finitePos(p.amountUsd) ? p.amountUsd : 0
  const mutate = (draft, ctx) => {
    const now = p.now ?? Date.now()
    const s = spBucket(bucket(draft, provider))
    if (s.equivalent[key]) { ctx.skip(); return { ok: true, duplicate: true, equivalentUsd: round6(s.equivalentUsd) } }
    s.equivalentUsd = round6(s.equivalentUsd + amount)
    s.equivalent[key] = { amountUsd: round6(amount), model: p.model || null, at: new Date(now).toISOString() }
    const keys = Object.keys(s.equivalent)
    if (keys.length > MAX_EQUIVALENT_KEYS) {
      keys.sort((a, c) => String(s.equivalent[a].at).localeCompare(String(s.equivalent[c].at)))
      for (const k of keys.slice(0, keys.length - MAX_EQUIVALENT_KEYS)) delete s.equivalent[k]
    }
    return { ok: true, duplicate: false, equivalentUsd: s.equivalentUsd }
  }
  const file = p.file || spendCapFile(env)
  return sync ? stateLock.updateSync(file, mutate, lockOpts()) : stateLock.update(file, mutate, lockOpts())
}

/**
 * Lot SP1 — pré-contrôle SANS verrou du sous-plafond Super Power (avant la décision) : une montée
 * de `model` sur ce fournisseur tiendrait-elle ? Le contrôle qui fait foi reste `reserve({superPower})`
 * (atomique). Prix inconnu ⇒ `ok:false` (`price_unknown`).
 * @returns {{ok:boolean, code?:string, reason?:string, estimateUsd?:number, remainingUsd?:number, capUsd?:number}}
 */
function superPowerHeadroom(engineOrProvider, model, opts = {}) {
  const env = opts.env || process.env
  const provider = providerOf(engineOrProvider)
  if (!provider) return { ok: false, code: 'provider_unknown', reason: `fournisseur inconnu '${engineOrProvider}'` }
  const price = priceFor(provider, model || null, { codexPricing: opts.codexPricing })
  if (!price.ok) return { ok: false, code: 'price_unknown', reason: price.reason }
  const data = readStateData(opts.file || spendCapFile(env))
  const est = estimateMaxCost(price, opts.estimate, env, learnedEstimate(data.providers && data.providers[provider], model || null))
  const st = statusOf(provider, data, env, opts.now)
  const sp = st.superPower
  if (est.amountUsd > sp.remainingUsd + 1e-9) {
    return { ok: false, code: 'super_power_cap', estimateUsd: est.amountUsd, remainingUsd: sp.remainingUsd, capUsd: sp.capUsd,
      reason: `sous-plafond Super Power ${provider} $${sp.capUsd} : reste $${sp.remainingUsd} < coût maximal estimé $${est.amountUsd}` }
  }
  return { ok: true, estimateUsd: est.amountUsd, remainingUsd: sp.remainingUsd, capUsd: sp.capUsd }
}

/**
 * Reste disponible SANS verrou (lecture atomique) — garde rapide « reste > 0 » (sessions).
 * @returns {{ provider: string, capUsd: number|null, spentUsd: number, reservedUsd: number, remainingUsd: number|null }}
 */
function remaining(engineOrProvider, opts = {}) {
  const env = opts.env || process.env
  const provider = providerOf(engineOrProvider)
  return statusOf(provider, readStateData(opts.file || spendCapFile(env)), env, opts.now)
}

/**
 * Réservation en cours d'une tentative (lecture sans verrou), ou null. Sert à l'adaptateur pour
 * interrompre le moteur dès que le coût courant dépasse le montant réservé (plafond dur).
 */
function reservationOf(engineOrProvider, key, opts = {}) {
  const env = opts.env || process.env
  const provider = providerOf(engineOrProvider)
  if (!provider || !key) return null
  const data = readStateData(opts.file || spendCapFile(env))
  const r = data.providers && data.providers[provider] && data.providers[provider].reservations && data.providers[provider].reservations[key]
  if (!r || !(Date.parse(r.expiresAt) > (opts.now ?? Date.now()))) return null
  return { key, amountUsd: r.amountUsd, model: r.model, expiresAt: r.expiresAt }
}

function readStateData(file) {
  const r = stateLock.readState(file)
  return r.data && typeof r.data === 'object' ? r.data : initial()
}

function statusOf(provider, data, env, now = Date.now()) {
  const raw = data.providers && data.providers[provider]
  const b = raw && typeof raw === 'object' ? JSON.parse(JSON.stringify(raw)) : emptyProvider()
  if (!finitePos(b.spentUsd)) b.spentUsd = 0
  if (!b.reservations || typeof b.reservations !== 'object') b.reservations = {}
  dropExpired(b, now)
  const cap = capOf(provider, env)
  const reserved = round6(reservedOf(b))
  const spCap = superPowerCapOf(env)
  const spSpent = round6(spSpentOf(b))
  const spReserved = round6(spReservedOf(b))
  return {
    provider, capEnv: CAP_ENV[provider], capUsd: cap, spentUsd: round6(b.spentUsd), reservedUsd: reserved,
    remainingUsd: cap === null ? null : Math.max(0, round6(cap - b.spentUsd - reserved)),
    reservations: Object.keys(b.reservations).length,
    // Lot SP1 — sous-plafond Super Power (mode API) et coût équivalent journalisé en abonnement.
    superPower: {
      capEnv: SUPER_POWER_CAP_ENV, capUsd: spCap, spentUsd: spSpent, reservedUsd: spReserved,
      remainingUsd: Math.max(0, round6(spCap - spSpent - spReserved)),
      equivalentUsd: b.superPower && finitePos(b.superPower.equivalentUsd) ? round6(b.superPower.equivalentUsd) : 0,
    },
  }
}

/**
 * Lot P — prix OpenAI connus du plafond (engines.yaml hors `default`, puis models.js
 * CODEX_MODEL_PRICING) et coût maximal réservé par phase avec l'estimation courante.
 * @returns {Array<{model:string, input:number, cachedInput:number|null, output:number,
 *   longContext:object|null, source:string, verifiedAt:string|null, phaseMaxUsd:number}>}
 */
function openaiPrices(opts = {}) {
  const env = opts.env || process.env
  const models = loadModels()
  const yamlTable = opts.codexPricing !== undefined ? opts.codexPricing : enginesCodexPricing()
  const names = new Set([
    ...Object.keys(yamlTable || {}).filter(k => k !== 'default'),
    ...Object.keys((models && models.CODEX_MODEL_PRICING) || {}),
  ])
  const rows = []
  for (const model of names) {
    const price = priceFor('openai', model, { codexPricing: yamlTable })
    if (!price.ok) continue
    const e = price.entry || {}
    const cached = e.cachedInput ?? e.cached_input
    rows.push({ model, input: price.input, cachedInput: typeof cached === 'number' ? cached : null, output: price.output,
      longContext: e.longContext || null, source: price.source, verifiedAt: e.verifiedAt || null,
      phaseMaxUsd: estimateMaxCost(price, {}, env, opts.learnedFor ? opts.learnedFor(model) : null).amountUsd })
  }
  return rows
}

/** État de tous les fournisseurs (commande `ada spend status`). */
function status(opts = {}) {
  const env = opts.env || process.env
  const file = opts.file || spendCapFile(env)
  const r = stateLock.readState(file)
  const data = r.data && typeof r.data === 'object' ? r.data : initial()
  const providers = PROVIDERS.map(p => statusOf(p, data, env, opts.now))
  let prices = []
  const learnedFor = provider => model => learnedEstimate(data.providers && data.providers[provider], model)
  try { prices = openaiPrices({ env, codexPricing: opts.codexPricing, learnedFor: learnedFor('openai') }) } catch { /* affichage seulement */ }
  // Lot SP1 — modèle Super Power du fournisseur et sa réservation par phase (estimation courante).
  const models = loadModels()
  for (const p of providers) {
    const engine = Object.keys(ENGINE_PROVIDER).find(e => ENGINE_PROVIDER[e] === p.provider)
    const model = models && models.SUPER_POWER_MODELS ? models.SUPER_POWER_MODELS[engine] : null
    if (!model || !p.superPower) continue
    p.superPower.model = model
    try {
      const price = priceFor(p.provider, model, { codexPricing: opts.codexPricing })
      p.superPower.phaseMaxUsd = price.ok ? estimateMaxCost(price, {}, env, learnedFor(p.provider)(model)).amountUsd : null
    } catch { p.superPower.phaseMaxUsd = null }
  }
  const openai = providers.find(p => p.provider === 'openai')
  if (openai) {
    openai.prices = prices
    const e0 = resolveEstimate({}, env, null)
    openai.estimate = { inputTokens: e0.inputTokens, outputTokens: e0.outputTokens, source: e0.source, learnedPerModel: true }
  }
  return { file, fileStatus: r.status, providers }
}

module.exports = {
  PROVIDERS, CAP_ENV, ENGINE_PROVIDER, DEFAULT_EST_INPUT_TOKENS, DEFAULT_EST_OUTPUT_TOKENS,
  LEARN_MIN_SAMPLES, LEARN_QUANTILE, learnedEstimate, resolveEstimate,
  spendCapFile, providerOf, capOf, priceFor, estimateMaxCost,
  SUPER_POWER_CAP_ENV, DEFAULT_SUPER_POWER_CAP_USD, superPowerCapOf, superPowerHeadroom,
  recordSuperPowerEquivalent, recordSuperPowerEquivalentSync,
  reserve, reserveSync, settle, settleSync, release, remaining, reservationOf, status, keyOf, openaiPrices,
}
