#!/usr/bin/env node
'use strict'
/**
 * coordinator/models.js — Source unique des IDs de modèles Claude et de leur pricing.
 * Tous les autres fichiers du repo doivent importer TIER_MODELS/PRICING d'ici au
 * lieu de dupliquer ces valeurs (cause de la dérive détectée en review : 7 fichiers
 * avec des copies divergentes de la même table).
 */

/** @type {Record<number, string>} */
// Décision utilisateur 2026-10-11 : tier 2 → Sonnet 5.5, tier 3 → Opus 5.5 (moins chers que Sonnet 5 /
// Opus 5 et plus récents) ; claude-sonnet-5 / claude-opus-5 restent dans PRICING comme alias legacy.
const TIER_MODELS = {
  1: 'claude-haiku-4-5-20251001',
  2: 'claude-sonnet-5-5',
  3: 'claude-opus-5-5',
}

/** Tarifs USD par million de tokens. Clés multiples par modèle (ID daté + alias
 * court + ancien ID encore actif) pour que la résolution par préfixe fonctionne
 * quel que soit le format reçu depuis les transcripts Claude Code. */
const PRICING = {
  'claude-haiku-4-5-20251001': { input: 1.00, output: 5.00, cacheWrite: 1.25, cacheRead: 0.10 },
  'claude-haiku-4-5':          { input: 1.00, output: 5.00, cacheWrite: 1.25, cacheRead: 0.10 },
  // Lot SP1 — prix officiels relevés le 2026-10-11 (ANTHROPIC_PRICING_SOURCE) : le tarif
  // d'introduction de Sonnet 5 (2 / 10) est devenu le tarif standard (l'ancien 3 / 15 était périmé).
  // claude-sonnet-5 / claude-opus-5 : alias legacy (plus modèles de tier depuis le 2026-10-11).
  'claude-sonnet-5':           { input: 2.00, output: 10.00, cacheWrite: 2.50, cacheRead: 0.20 },
  'claude-sonnet-5-5':         { input: 2.00, output: 10.00, cacheWrite: 2.50, cacheRead: 0.10 },
  'claude-sonnet-4-6':         { input: 3.00, output: 15.00, cacheWrite: 3.75, cacheRead: 0.30 },
  'claude-opus-5':             { input: 5.00, output: 25.00, cacheWrite: 6.25, cacheRead: 0.50 },
  'claude-opus-5-5':           { input: 4.00, output: 20.00, cacheWrite: 5.00, cacheRead: 0.20 },
  // Modèle Super Power Claude (lot SP1) — pas de surcoût long contexte.
  'claude-fable-5-1':          { input: 10.00, output: 50.00, cacheWrite: 12.50, cacheRead: 0.25 },
  // Legacy — n'est plus le modèle de tier 3 depuis le passage à claude-opus-5,
  // gardé ici pour la résolution par préfixe des transcripts historiques.
  'claude-opus-4-8':           { input: 5.00, output: 25.00, cacheWrite: 6.25, cacheRead: 0.50 },
}

const ANTHROPIC_PRICING_SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing (input / cache write 5 min / cache hit / output)'
const ANTHROPIC_PRICING_VERIFIED_AT = '2026-10-11'

/**
 * Lot SP1 — mode « Super Power » : modèle MONTÉ par moteur (source unique). Quand le mode est
 * actif, une phase de tier 3 passe sur ce modèle (claude_code : toute phase tier 3 ; codex :
 * phase créative de tier 3). Hors Super Power, ces modèles ne sont jamais utilisés : un choix
 * explicite (--model, engines.yaml capabilities.*.model) est refusé / ramené au modèle normal.
 * `ada-api-nest/src/orchestration/engine-decide.ts` en garde une copie (image Docker sans
 * `.claude/`) dont l'égalité est vérifiée par test.
 */
const SUPER_POWER_MODELS = Object.freeze({ claude_code: 'claude-fable-5-1', codex: 'gpt-6-astra' })
/**
 * Modèle « normal » de repli d'une montée Super Power refusée (sous-plafond, mode inactif) quand
 * le modèle naturel est lui-même un modèle Super Power : tier 3 Claude (Opus 5.5), et gpt-6-sol pour
 * Codex (défaut décidé : Opus / Sol).
 */
const SUPER_POWER_FALLBACK_MODELS = Object.freeze({ claude_code: TIER_MODELS[3], codex: 'gpt-6-sol' })
/** Vrai si `model` est (un id daté de) un modèle Super Power. */
function isSuperPowerModel(model) {
  if (typeof model !== 'string' || !model) return false
  return Object.values(SUPER_POWER_MODELS).some(m => model === m || model.startsWith(`${m}-`))
}

/**
 * Tarif Codex de REPLI (USD / million de tokens) pour un modèle OpenAI INCONNU de
 * `CODEX_MODEL_PRICING` (ledger seulement : le plafond de dépense ne l'utilise JAMAIS).
 * Source unique : ada-api-nest (`sessions/session-pricing.ts`) délègue à `priceCodexUsage`.
 * En abonnement ChatGPT, c'est un coût ÉQUIVALENT (estimation), pas une facture.
 */
const CODEX_PRICING = {
  default: { input: 1.25, cachedInput: 0.125, output: 10 },
}

/** Seuil long contexte OpenAI : « Short context: ≤272K input tokens. Long context: >272K input tokens. » */
const CODEX_LONG_CONTEXT_THRESHOLD = 272_000

/**
 * Lot P — prix OFFICIELS OpenAI de la famille gpt-6 (USD / million de tokens, tier Standard),
 * relevés le 2026-10-11 sur https://developers.openai.com/api/docs/pricing.
 * `longContext` : tarif appliqué quand l'entrée dépasse `thresholdInputTokens` (> 272K).
 * Non utilisés par ADA (documentés seulement) : Batch/Flex = moitié prix ; Fast/Ultrafast
 * (ex-priority) = 2× / 6× — ADA n'active jamais ces modes (`codex exec` sans `service_tier`).
 * Exigés par `spend-cap.js` en mode API (l'entrée `default` de CODEX_PRICING n'y est jamais
 * utilisée : modèle absent d'ici et d'engines.yaml ⇒ phase API refusée, fail-closed).
 */
const OPENAI_PRICING_SOURCE = 'https://developers.openai.com/api/docs/pricing (Standard)'
const OPENAI_PRICING_VERIFIED_AT = '2026-10-11'
const lc = (input, cachedInput, output) => ({ thresholdInputTokens: CODEX_LONG_CONTEXT_THRESHOLD, input, cachedInput, output })
const CODEX_MODEL_PRICING = {
  'gpt-6-sol':   { input: 2.00, cachedInput: 0.20, output: 10.00, longContext: lc(4.00, 0.40, 15.00), source: OPENAI_PRICING_SOURCE, verifiedAt: OPENAI_PRICING_VERIFIED_AT },
  'gpt-6-astra': { input: 10.00, cachedInput: 1.00, output: 50.00, longContext: lc(20.00, 2.00, 75.00), source: OPENAI_PRICING_SOURCE, verifiedAt: OPENAI_PRICING_VERIFIED_AT },
  'gpt-6-luna':  { input: 0.10, cachedInput: 0.01, output: 0.50, longContext: lc(0.20, 0.02, 0.75), source: OPENAI_PRICING_SOURCE, verifiedAt: OPENAI_PRICING_VERIFIED_AT },
}

/** Entrée de plus long préfixe de `model` dans `table` (hors `default`), ou null. */
function longestPrefixEntry(table, model) {
  if (!table || typeof table !== 'object' || !model) return null
  const keys = Object.keys(table).filter(k => k !== 'default' && String(model).startsWith(k)).sort((a, b) => b.length - a.length)
  return keys.length ? { key: keys[0], entry: table[keys[0]] } : null
}

/**
 * Tarif effectif d'une entrée selon le volume d'entrée : bascule sur `longContext` quand
 * `inputTokens` > seuil. Entrée sans `longContext` (engines.yaml) ⇒ tarif plat.
 * @param {{input?:number, output?:number, cachedInput?:number, cached_input?:number, longContext?:object}} entry
 * @param {number} inputTokens
 * @returns {{input:number, cachedInput:number, output:number, longContext:boolean}}
 */
function codexRate(entry, inputTokens) {
  const num = (v, fb) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fb)
  const L = entry && entry.longContext
  const useLong = !!(L && typeof L === 'object' && Number(inputTokens) > num(L.thresholdInputTokens, CODEX_LONG_CONTEXT_THRESHOLD))
  const p = useLong ? L : entry
  const input = num(p.input, 0)
  return { input, cachedInput: num(p.cachedInput ?? p.cached_input, input), output: num(p.output, 0), longContext: useLong }
}

/**
 * Entrée de prix Codex d'un modèle, par ordre : engines.yaml (plus long préfixe) →
 * CODEX_MODEL_PRICING (prix officiels, plus long préfixe) → `default` d'engines.yaml →
 * CODEX_PRICING.default (modèle inconnu, ledger seulement).
 * @returns {{entry:object, source:string}|null}
 */
function codexPriceEntry(model, table) {
  const yaml = table && typeof table === 'object' && Object.keys(table).length ? table : null
  const y = longestPrefixEntry(yaml, model)
  if (y) return { entry: y.entry, source: `engines.yaml engines.codex.pricing[${y.key}]` }
  const m = longestPrefixEntry(CODEX_MODEL_PRICING, model)
  if (m) return { entry: m.entry, source: `models.js CODEX_MODEL_PRICING[${m.key}]` }
  if (yaml && yaml.default) return { entry: yaml.default, source: 'engines.yaml engines.codex.pricing[default]' }
  return CODEX_PRICING.default ? { entry: CODEX_PRICING.default, source: 'models.js CODEX_PRICING[default]' } : null
}

/**
 * Coût d'un usage Codex (`turn.completed.usage` de `codex exec --json`).
 * `inputTokens` INCLUT les tokens en cache (facturés au tarif `cachedInput`).
 * Long contexte : tarif `longContext` si l'entrée dépasse 272K. L'usage Codex est cumulé
 * sur tous les appels modèle d'une phase ; sans `maxRequestInputTokens` (plus gros appel),
 * le cumul sert de borne — surestimation possible, jamais sous-estimation.
 * @param {{inputTokens?:number, cachedInputTokens?:number, outputTokens?:number, maxRequestInputTokens?:number}} usage
 * @param {string|null} [model]
 * @param {Record<string, object>|null} [table]  `engines.codex.pricing` d'engines.yaml (snake_case accepté)
 * @returns {number}
 */
function priceCodexUsage(usage, model, table) {
  const hit = codexPriceEntry(model, table)
  if (!hit) return 0
  const n = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  const input = n(usage && usage.inputTokens)
  const cached = Math.min(n(usage && usage.cachedInputTokens), input)
  const output = n(usage && usage.outputTokens)
  const perRequest = usage && typeof usage.maxRequestInputTokens === 'number' && Number.isFinite(usage.maxRequestInputTokens)
    ? usage.maxRequestInputTokens : input
  const r = codexRate(hit.entry, perRequest)
  const cost = ((input - cached) * r.input + cached * r.cachedInput + output * r.output) / 1e6
  return Math.round(cost * 1e6) / 1e6
}

/**
 * Registre moteur/modèle (P4 — plan `PLAN-IMPL-MOTEUR-AGNOSTIQUE-2026-09-11.md` §4).
 *
 * Additif, strictement rétrocompatible : `TIER_MODELS` reste la source unique
 * pour `claude_code` (aucune copie). `codex.tiers` est vide tant qu'aucune
 * sonde `model/list` n'a peuplé `engine-registry-state.json` (P7+, hors
 * périmètre P4) — `verified: false` documente explicitement cet état
 * « inconnu », jamais présenté comme une table de modèles certifiée.
 *
 * @typedef {{ tiers: Record<number, string>, efforts: Record<number, string>|null, pricingOf: (modelId: string) => string, verified?: boolean }} EngineModelRegistry
 * @type {Record<string, EngineModelRegistry>}
 */
const ENGINES = {
  claude_code: {
    tiers: TIER_MODELS,
    efforts: null,
    pricingOf: (m) => resolveModel(m),
    verified: true,
  },
  codex: {
    // C13/L16 — chargement PARESSEUX au premier accès à `tiers` : lu du cache de
    // modèles Codex (`<profil>/codex/models_cache.json`, sinon $CODEX_HOME, sinon
    // ~/.codex) via engine-config.loadCodexTiers. Vide (et verified=false) si aucun
    // cache n'existe — jamais une table littérale inventée. `applyCodexTiers`
    // reste la voie explicite (CODEX_HOME du profil résolu par solo-run).
    get tiers() { return lazyCodexTiers(this) },
    efforts: { 1: 'low', 2: 'medium', 3: 'high' },
    pricingOf: (m) => m,
    verified: false,
  },
}

const _codexTiers = {}
let _codexTiersLoaded = false
/** @param {{verified?: boolean}} reg */
function lazyCodexTiers(reg) {
  if (!_codexTiersLoaded) {
    _codexTiersLoaded = true
    try {
      const ec = require('./engine-config.js')
      const t = ec.loadCodexTiers(ec.codexTierEnv(process.env))
      if (t && Object.keys(_codexTiers).length === 0) { Object.assign(_codexTiers, t); reg.verified = true }
    } catch { /* cache absent/illisible → reste vide */ }
  }
  return _codexTiers
}
/** Tests : oublie le chargement paresseux (relu au prochain accès). */
function resetCodexTiers() {
  for (const k of Object.keys(_codexTiers)) delete _codexTiers[k]
  _codexTiersLoaded = false
  ENGINES.codex.verified = false
}

/** @type {string} */
const DEFAULT_ENGINE = 'claude_code'

/**
 * @param {number} tier
 * @param {string} [engine]
 * @returns {string}
 */
function modelForTier(tier, engine = DEFAULT_ENGINE) {
  // engine === DEFAULT_ENGINE (1 argument, ou 2e argument explicite
  // 'claude_code') : comportement identique à l'original, byte pour byte —
  // figé par tests/models-tier-baseline.test.js (P0).
  if (engine === DEFAULT_ENGINE) return TIER_MODELS[tier] || TIER_MODELS[2]
  const registry = ENGINES[engine]
  if (!registry) return TIER_MODELS[tier] || TIER_MODELS[2]
  return registry.tiers[tier] || registry.tiers[2] || null
}

/**
 * Effort recommandé pour un tier, selon le moteur. `null` pour claude_code
 * (pas de notion d'effort côté Claude Code aujourd'hui) — nouveau (P4).
 * @param {number} tier
 * @param {string} [engine]
 * @returns {string|null}
 */
function effortForTier(tier, engine = DEFAULT_ENGINE) {
  const registry = ENGINES[engine] || ENGINES[DEFAULT_ENGINE]
  if (!registry.efforts) return null
  return registry.efforts[tier] ?? registry.efforts[2] ?? null
}

/**
 * Normalise un modelId (potentiellement daté) vers une clé PRICING connue.
 * @param {string} modelId
 * @param {string} [engine]
 * @returns {string}
 */
function resolveModel(modelId, engine = DEFAULT_ENGINE) {
  if (engine !== DEFAULT_ENGINE) {
    const registry = ENGINES[engine]
    if (registry) return registry.pricingOf(modelId)
  }
  // Comportement original inchangé (1 argument, ou engine === 'claude_code').
  if (!modelId) return TIER_MODELS[2]
  // Lot SP1 — plus long préfixe : `claude-opus-5-5` ne doit pas résoudre vers `claude-opus-5`
  // (identique à l'ordre d'insertion pour toutes les clés antérieures, aucune n'étant préfixe d'une autre
  // hors la paire haiku datée / courte, déjà ordonnée de la plus longue à la plus courte).
  const hit = longestPrefixEntry(PRICING, modelId)
  return hit ? hit.key : TIER_MODELS[2]
}

module.exports = {
  TIER_MODELS, PRICING, ENGINES, DEFAULT_ENGINE,
  modelForTier, effortForTier, resolveModel, resetCodexTiers,
  CODEX_PRICING, priceCodexUsage, CODEX_MODEL_PRICING,
  CODEX_LONG_CONTEXT_THRESHOLD, codexRate, codexPriceEntry,
  SUPER_POWER_MODELS, SUPER_POWER_FALLBACK_MODELS, isSuperPowerModel,
  ANTHROPIC_PRICING_SOURCE, ANTHROPIC_PRICING_VERIFIED_AT,
}
