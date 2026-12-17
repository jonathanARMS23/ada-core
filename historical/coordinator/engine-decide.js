'use strict'
/**
 * coordinator/engine-decide.js — décision de moteur UNIQUE et PURE (lot C, audit multi-moteur
 * 2026-10-10 §5 RC4/RC5). CommonJS, aucune dépendance, AUCUNE E/S : ni fichier, ni horloge,
 * ni aléa. Port TypeScript prouvé équivalent sur vecteurs communs :
 * `ada-api-nest/src/orchestration/engine-decide.ts` ↔ `.claude/tests/fixtures/engine-decide-vectors.json`
 * (l'image Docker de Nest n'embarque pas `.claude/`, même méthode que `state-lock`).
 *
 * Consommateurs : noyau (`engine-config.selectEngine`, `engine-router.resolveExecution`,
 * `solo-run`, `ada run`) et Nest (`EngineRouterService`). Chacun rassemble l'état (config
 * validée, disponibilité, quotas, charge, épingles, passes du stride) puis appelle `decide()`.
 *
 * ── Classe de capacité ─────────────────────────────────────────────────────────────────────
 *  `reasoning` (logique complexe, raisonnement long : backend, algorithmique, architecture,
 *  débogage, sécurité, migrations de données, revue) | `creative` (UX, wireframes, structuration
 *  de documents, rédaction, contenus ; sous-classes `ux` / `docs`) | `standard` (le reste).
 *  `capabilityOf()` — ordre : classe explicite > [phase `solo` : texte] > agent > phaseId > texte.
 *
 * ── Ordre de décision (`decide`) ───────────────────────────────────────────────────────────
 *  1. Contraintes dures. Disponible = activé dans engines.yaml (fichier absent ⇒ claude_code
 *     seul, plus le moteur explicitement demandé s'il a été sondé avec succès), prêt (adaptateur
 *     enregistré / sonde / authentification), mode API seulement avec budget. Candidat =
 *     disponible ET hors quota. Fichier invalide ⇒ aucun candidat. Jamais abonnement → API sans
 *     `allow_usage_mode_fallback` lors d'une bascule (quota, moteur demandé indisponible,
 *     débordement).
 *  2. Choix explicite : indice (`--engine`, moteur de session, `POST /tasks {engine}`,
 *     `phase.engine`) > `specialization_preferences[phaseId]` > `specialization_preferences[agent]`
 *     > épingle `preferred:true` (ordre P13 de Nest conservé). Jamais écrasé par la charge. Indisponible ⇒ bascule
 *     seulement si `allow_enabled_engine_fallback`.
 *  3. Affinité de capacité : `capabilities.<classe>.engine` (sous-classe prioritaire). Moteur
 *     préféré non candidat ⇒ l'autre (un seul moteur actif ⇒ 100 % sur lui).
 *  4. Capacité et attente estimée :
 *        attente(e) = waitMs fourni, sinon 0 si occupés(e) < limite(e),
 *                     sinon ⌈(occupés − limite + 1) / limite⌉ × durée_moyenne(e)
 *     Préféré (étape 3) saturé ET attente > `overflow.max_wait_ms` ⇒ débordement vers un autre
 *     candidat libre. Sans préféré (`standard`), le stride ne départage que les moteurs dont
 *     l'attente ≤ seuil (sinon ceux d'attente minimale).
 *  5. Poids (`routing.allocation.mode: weighted`) : stride scheduling (Waldspurger & Weihl 1995).
 *        part(e) = w(e) / Σ w ; pas(e) = 1 / part(e) ; M = max pas sur le lot
 *        passe effective(e) = max(passe(e), min_{f≠e} passe(f) − M)       ← règle de ré-entrée
 *        virtuelle(e) = passe effective(e) + unités_réservées(e) × pas(e)
 *        choix = argmin virtuelle ; égalité : poids, puis claude_code, puis ordre lexicographique.
 *     Comptage à `run.done` (`strideCommit`) : passe(e) ← passe effective(e) + unités × pas(e),
 *     unités = `strideUnits` FIXÉES à la décision = 2^(round(4·log2(durée_moyenne(e) / default_phase_ms))/4)
 *     (part de CHARGE et non de nombre de phases ; indépendante de la gigue des fins d'exécution).
 *  6. Repli : claude_code s'il est candidat, sinon premier candidat par ordre lexicographique.
 *  Quota (E13) : le choix « naturel » (étapes 2–6 sur les disponibles, quota ignoré) est en quota ⇒
 *  bascule si `allow_enabled_engine_fallback`, sinon refus `quota_exhausted` (resetAt le plus proche).
 *
 * ── Modèle ────────────────────────────────────────────────────────────────────────────────
 *  `capabilities.<classe>[.subclasses.<s>].model` s'applique SEULEMENT au moteur de la règle
 *  (jamais le modèle d'un moteur appliqué à un autre) ; sinon `models[moteur]` fourni par
 *  l'appelant (tier) ; sinon null (l'exécuteur résout : sonde Codex, models.js).
 *  Aucun identifiant de modèle n'est codé ici : le choix gpt-6-sol / gpt-6-astra vit dans
 *  engines.yaml (tranché par mesure réelle en vague 3).
 *
 * ── Super Power (lot SP1) ─────────────────────────────────────────────────────────────────
 *  Demandé = `input.superPower` (booléen) ou `input.hint.superPower` (indice objet) > `super_power`
 *  d'engines.yaml (`on|off`, défaut off). Montée UNIQUEMENT au tier 3 (`task.tier === 3`) :
 *  moteur claude_code ⇒ SUPER_POWER_MODELS.claude_code ; moteur codex ET classe `creative` ⇒
 *  SUPER_POWER_MODELS.codex. Autres tiers / classes : modèle inchangé (`reason` le dit).
 *  Modèle Super Power choisi explicitement (règle de capacité, `models`) : conservé si demandé,
 *  ramené au modèle normal sinon (`super_power_off`). `input.superPowerBlocked[moteur]` (ex.
 *  `super_power_cap`, calculé par l'appelant sur le sous-plafond) ⇒ retour au modèle normal, la
 *  phase n'est JAMAIS refusée pour autant. Sortie : `superPower: {requested, applied, reason?,
 *  fallbackModel?}` (`fallbackModel` = modèle sans montée, pour un repli à l'exécution).
 *  Ids : `models.js` SUPER_POWER_MODELS / SUPER_POWER_FALLBACK_MODELS (surchargeables par
 *  `input.superPowerModels` / `input.superPowerFallbackModels`).
 */

const ENGINE_KEYS = ['claude_code', 'codex']
const DEFAULT_ENGINE = 'claude_code'
const CAPABILITY_CLASSES = ['reasoning', 'creative', 'standard']
const ON_NO_CANDIDATE = ['queue', 'reject', 'retry']
const ALLOCATION_MODES = ['adaptive', 'weighted']
const RULE_ENGINES = ['claude_code', 'codex', 'weighted']
/** Défauts de `capabilities` (fichier sans section ou section partielle). Aucun id de modèle. */
const DEFAULT_CAPABILITIES = {
  reasoning: { engine: 'claude_code' },
  creative: { engine: 'codex' },
  standard: { engine: 'weighted' },
}
const DEFAULT_OVERFLOW = { enabled: true, max_wait_ms: 300000, default_phase_ms: 120000 }
/** Lot SP1 — valeurs admises de `super_power` (YAML 1.1 : booléen accepté), défaut off. */
const SUPER_POWER_VALUES = ['on', 'off', true, false]
/** Copie de repli (module models.js introuvable) — identique à models.js, vérifié par test. */
const SUPER_POWER_MODELS_FALLBACK = { claude_code: 'claude-fable-5-1', codex: 'gpt-6-astra' }
const SUPER_POWER_FALLBACK_MODELS_FALLBACK = { claude_code: 'claude-opus-5-5', codex: 'gpt-6-sol' }
/** Passes renormalisées au-delà de ce seuil (soustraction d'une constante : ordre inchangé). */
const PASS_RENORM = 1e6

/** Lot SP1 — Super Power activé par la configuration (`super_power: on`). */
function superPowerOf(config) {
  const v = isObj(config) ? config.super_power : undefined
  return v === 'on' || v === true
}
let superPowerModelsCache
function defaultSuperPowerModels() {
  if (superPowerModelsCache === undefined) {
    try {
      const m = require('./models.js')
      superPowerModelsCache = { models: { ...m.SUPER_POWER_MODELS }, fallback: { ...m.SUPER_POWER_FALLBACK_MODELS } }
    } catch { superPowerModelsCache = { models: SUPER_POWER_MODELS_FALLBACK, fallback: SUPER_POWER_FALLBACK_MODELS_FALLBACK } }
  }
  return superPowerModelsCache
}

// ── Utilitaires ────────────────────────────────────────────────────────────────────────────
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }
function isNum(v) { return typeof v === 'number' && Number.isFinite(v) }
function isInt(v) { return isNum(v) && Number.isInteger(v) }
function isStr1(v) { return typeof v === 'string' && v.length >= 1 }
function own(o, k) { return isObj(o) && Object.prototype.hasOwnProperty.call(o, k) }
function sortedEngines(list) { return ENGINE_KEYS.filter(e => list.includes(e)) }
function round6(x) { return Math.round(x * 1e6) / 1e6 }

// ── Validateur partagé (même règle côté noyau et côté Nest) ───────────────────────────────
/**
 * Valide une configuration `engines.yaml` déjà parsée. Mêmes règles que le schéma Zod de Nest
 * (`engines.schema.ts`), plus strict sur les clés de moteur inconnues (refusées des deux côtés).
 * @returns {{ok:true, config:object} | {ok:false, errors:string[]}}  `config` = copie normalisée
 *   (specialization_preferences par défaut `{}`, planner.llm_arbitration par défaut false).
 */
function validateEnginesConfig(raw) {
  const errors = []
  const add = (p, m) => errors.push(`${p || '(root)'}: ${m}`)
  if (!isObj(raw)) { add('', 'objet attendu'); return { ok: false, errors } }
  if (raw.version !== 1) add('version', 'doit valoir 1')
  if (!isObj(raw.engines)) add('engines', 'objet attendu')
  else {
    for (const k of Object.keys(raw.engines)) if (!ENGINE_KEYS.includes(k)) add(`engines.${k}`, `moteur inconnu « ${k} »`)
    for (const k of ENGINE_KEYS) validateEngineBlock(raw.engines[k], `engines.${k}`, add)
  }
  validateRouting(raw.routing, add)
  if (!isObj(raw.api_budget)) add('api_budget', 'objet attendu')
  else {
    for (const k of ['daily_usd', 'per_task_usd']) if (!isNum(raw.api_budget[k]) || raw.api_budget[k] < 0) add(`api_budget.${k}`, 'nombre ≥ 0 attendu')
  }
  if (raw.planner !== undefined) {
    if (!isObj(raw.planner)) add('planner', 'objet attendu')
    else if (raw.planner.llm_arbitration !== undefined && typeof raw.planner.llm_arbitration !== 'boolean') add('planner.llm_arbitration', 'booléen attendu')
  }
  if (raw.capabilities !== undefined) validateCapabilities(raw.capabilities, add)
  if (raw.super_power !== undefined && !SUPER_POWER_VALUES.includes(raw.super_power)) add('super_power', "'on' ou 'off' attendu")
  if (errors.length) return { ok: false, errors }
  const config = JSON.parse(JSON.stringify(raw))
  if (!isObj(config.routing.specialization_preferences)) config.routing.specialization_preferences = {}
  if (config.planner && config.planner.llm_arbitration === undefined) config.planner.llm_arbitration = false
  return { ok: true, config }
}

function validateEngineBlock(v, p, add) {
  if (!isObj(v)) { add(p, 'objet attendu'); return }
  if (typeof v.enabled !== 'boolean') add(`${p}.enabled`, 'booléen attendu')
  if (v.usage_mode !== 'subscription' && v.usage_mode !== 'api') add(`${p}.usage_mode`, "'subscription' ou 'api' attendu")
  if (v.auth_profile_ref !== undefined && !isStr1(v.auth_profile_ref)) add(`${p}.auth_profile_ref`, 'chaîne non vide attendue')
  if (!isStr1(v.model_policy)) add(`${p}.model_policy`, 'chaîne non vide attendue')
  if (!isInt(v.max_concurrent_tasks) || v.max_concurrent_tasks <= 0) add(`${p}.max_concurrent_tasks`, 'entier > 0 attendu')
  if (v.pricing !== undefined) {
    if (!isObj(v.pricing)) add(`${p}.pricing`, 'objet attendu')
    else {
      for (const [m, price] of Object.entries(v.pricing)) {
        if (!isObj(price)) { add(`${p}.pricing.${m}`, 'objet attendu'); continue }
        for (const f of ['input', 'output']) if (!isNum(price[f]) || price[f] < 0) add(`${p}.pricing.${m}.${f}`, 'nombre ≥ 0 attendu')
        for (const f of ['cached_input', 'cache_write']) if (price[f] !== undefined && (!isNum(price[f]) || price[f] < 0)) add(`${p}.pricing.${m}.${f}`, 'nombre ≥ 0 attendu')
      }
    }
  }
  if (v.usage_mode === 'api' && !isStr1(v.auth_profile_ref)) add(`${p}.auth_profile_ref`, "usage_mode: 'api' exige auth_profile_ref (aucun fallback silencieux)")
}

function validateRouting(r, add) {
  const p = 'routing'
  if (!isObj(r)) { add(p, 'objet attendu'); return }
  if (!isStr1(r.strategy)) add(`${p}.strategy`, 'chaîne non vide attendue')
  if (r.specialization_preferences !== undefined) {
    if (!isObj(r.specialization_preferences)) add(`${p}.specialization_preferences`, 'objet attendu')
    else for (const [k, e] of Object.entries(r.specialization_preferences)) if (!ENGINE_KEYS.includes(e)) add(`${p}.specialization_preferences.${k}`, `moteur inconnu « ${e} »`)
  }
  if (!isObj(r.allocation)) add(`${p}.allocation`, 'objet attendu')
  else {
    if (!ALLOCATION_MODES.includes(r.allocation.mode)) add(`${p}.allocation.mode`, "'adaptive' ou 'weighted' attendu")
    if (r.allocation.weights !== undefined) {
      if (!isObj(r.allocation.weights)) add(`${p}.allocation.weights`, 'objet attendu')
      else for (const [k, w] of Object.entries(r.allocation.weights)) if (!isNum(w)) add(`${p}.allocation.weights.${k}`, 'nombre attendu')
    }
  }
  for (const k of ['allow_enabled_engine_fallback', 'allow_usage_mode_fallback']) if (typeof r[k] !== 'boolean') add(`${p}.${k}`, 'booléen attendu')
  if (!ON_NO_CANDIDATE.includes(r.on_no_candidate)) add(`${p}.on_no_candidate`, "'queue', 'reject' ou 'retry' attendu")
  if (!isObj(r.review)) add(`${p}.review`, 'objet attendu')
  else for (const k of ['prefer_different_engine', 'require_different_engine']) if (typeof r.review[k] !== 'boolean') add(`${p}.review.${k}`, 'booléen attendu')
  if (!isInt(r.max_task_attempts) || r.max_task_attempts <= 0) add(`${p}.max_task_attempts`, 'entier > 0 attendu')
  if (r.creative_fallback !== undefined && !CREATIVE_FALLBACK_VALUES.includes(r.creative_fallback)) add(`${p}.creative_fallback`, "'on' ou 'off' attendu")
}

/**
 * Lot Q — repli créatif du classifieur (`routing.creative_fallback`, défaut `on`). `off` : capacité
 * du lot K à l'identique (une tâche incertaine reste `standard`). Accepte aussi un booléen (YAML 1.1).
 */
const CREATIVE_FALLBACK_VALUES = ['on', 'off', true, false]
const DEFAULT_CREATIVE_FALLBACK = true
function creativeFallbackOf(routing) {
  const v = isObj(routing) ? routing.creative_fallback : undefined
  if (v === 'off' || v === false) return false
  if (v === 'on' || v === true) return true
  return DEFAULT_CREATIVE_FALLBACK
}

function validateCapabilities(c, add) {
  const p = 'capabilities'
  if (!isObj(c)) { add(p, 'objet attendu'); return }
  for (const k of Object.keys(c)) if (!CAPABILITY_CLASSES.includes(k) && k !== 'overflow') add(`${p}.${k}`, `clé inconnue « ${k} » (reasoning, creative, standard, overflow)`)
  for (const cls of CAPABILITY_CLASSES) {
    if (c[cls] === undefined) continue
    const rule = c[cls]
    const rp = `${p}.${cls}`
    if (!isObj(rule)) { add(rp, 'objet attendu'); continue }
    for (const k of Object.keys(rule)) if (!['engine', 'model', 'subclasses'].includes(k)) add(`${rp}.${k}`, `clé inconnue « ${k} »`)
    if (rule.engine !== undefined && !RULE_ENGINES.includes(rule.engine)) add(`${rp}.engine`, "'claude_code', 'codex' ou 'weighted' attendu")
    if (rule.model !== undefined && !isStr1(rule.model)) add(`${rp}.model`, 'chaîne non vide attendue')
    if (rule.subclasses !== undefined) {
      if (!isObj(rule.subclasses)) add(`${rp}.subclasses`, 'objet attendu')
      else {
        for (const [s, sub] of Object.entries(rule.subclasses)) {
          const sp = `${rp}.subclasses.${s}`
          if (!isObj(sub)) { add(sp, 'objet attendu'); continue }
          for (const k of Object.keys(sub)) if (!['engine', 'model'].includes(k)) add(`${sp}.${k}`, `clé inconnue « ${k} »`)
          if (sub.engine !== undefined && !RULE_ENGINES.includes(sub.engine)) add(`${sp}.engine`, "'claude_code', 'codex' ou 'weighted' attendu")
          if (sub.model !== undefined && !isStr1(sub.model)) add(`${sp}.model`, 'chaîne non vide attendue')
        }
      }
    }
  }
  if (c.overflow !== undefined) {
    const o = c.overflow
    if (!isObj(o)) add(`${p}.overflow`, 'objet attendu')
    else {
      for (const k of Object.keys(o)) if (!['enabled', 'max_wait_ms', 'default_phase_ms'].includes(k)) add(`${p}.overflow.${k}`, `clé inconnue « ${k} »`)
      if (o.enabled !== undefined && typeof o.enabled !== 'boolean') add(`${p}.overflow.enabled`, 'booléen attendu')
      if (o.max_wait_ms !== undefined && (!isInt(o.max_wait_ms) || o.max_wait_ms < 0)) add(`${p}.overflow.max_wait_ms`, 'entier ≥ 0 attendu')
      if (o.default_phase_ms !== undefined && (!isInt(o.default_phase_ms) || o.default_phase_ms <= 0)) add(`${p}.overflow.default_phase_ms`, 'entier > 0 attendu')
    }
  }
}

/** Règles de capacité effectives (défauts + section `capabilities`). */
function capabilityRules(config) {
  const c = (config && isObj(config.capabilities)) ? config.capabilities : {}
  const rules = {}
  for (const cls of CAPABILITY_CLASSES) {
    const user = isObj(c[cls]) ? c[cls] : {}
    rules[cls] = {
      engine: user.engine !== undefined ? user.engine : DEFAULT_CAPABILITIES[cls].engine,
      model: user.model !== undefined ? user.model : null,
      subclasses: isObj(user.subclasses) ? user.subclasses : {},
    }
  }
  const o = isObj(c.overflow) ? c.overflow : {}
  return {
    rules,
    overflow: {
      enabled: o.enabled !== undefined ? o.enabled : DEFAULT_OVERFLOW.enabled,
      max_wait_ms: o.max_wait_ms !== undefined ? o.max_wait_ms : DEFAULT_OVERFLOW.max_wait_ms,
      default_phase_ms: o.default_phase_ms !== undefined ? o.default_phase_ms : DEFAULT_OVERFLOW.default_phase_ms,
    },
  }
}

// ── Classe de capacité ─────────────────────────────────────────────────────────────────────
/** Agents du catalogue → classe (sous-classe pour `creative`). */
const AGENT_CAPABILITY = {
  'nestjs': 'reasoning', 'drf': 'reasoning', 'python-backend': 'reasoning', 'graphql': 'reasoning', 'realtime': 'reasoning',
  'db': 'reasoning', 'data-modeler': 'reasoning', 'migration-strategist': 'reasoning',
  'security-auditor': 'reasoning', 'sandbox-security': 'reasoning', 'reviewer': 'reasoning', 'performance-analyst': 'reasoning',
  'technical-architect': 'reasoning', 'feature-architect': 'reasoning', 'devils-advocate': 'reasoning', 'api-designer': 'reasoning',
  'agent-architect': 'reasoning', 'ai-engineer': 'reasoning', 'memory-engineer': 'reasoning',
  'ux-designer': 'creative:ux', 'doc-writer': 'creative:docs', 'seo-content': 'creative:docs',
}
/** phaseId des pipelines → classe (utilisé seulement si l'agent n'est pas au catalogue ci-dessus). */
const PHASE_CAPABILITY = {
  'backend': 'reasoning', 'fix': 'reasoning', 'fixes': 'reasoning', 'diagnose': 'reasoning', 'review': 'reasoning',
  'safety': 'reasoning', 'scan': 'reasoning', 'auth': 'reasoning', 'design': 'reasoning', 'data-model': 'reasoning',
  'plan': 'reasoning', 'profile': 'reasoning', 'migrate-data': 'reasoning', 'expand': 'reasoning', 'contract': 'reasoning',
  'schema': 'reasoning', 'requirements': 'reasoning', 'api-contract': 'reasoning', 'db-audit': 'reasoning',
  'docs': 'creative:docs', 'ux': 'creative:ux', 'wireframe': 'creative:ux', 'wireframes': 'creative:ux', 'content': 'creative:docs',
}
/** Signaux du classifieur qui imposent `reasoning` (workflows de contrôle, revue, sécurité…). */
const REASONING_SIGNALS = ['workflow-review', 'workflow-securite', 'workflow-migration', 'workflow-donnees', 'workflow-perf', 'workflow-incident']

const UX_RE = /\b(?:wireframes?|maquettes?|mock-?ups?|zonings?|storyboards?|moodboards?|personas?|ux|ui\/ux|ux\/ui|parcours\s+(?:utilisateurs?|clients?|d'inscription|d'onboarding)|user\s+(?:flows?|journeys?|stories|story)|design\s+system|charte\s+graphique|identite\s+visuelle|ergonomi\w*|experience\s+utilisateur|user\s+experience|design\s+d'interface|interface\s+design|arborescence|card\s+sorting|prototype\s+(?:figma|cliquable|interactif|clickable|interactive)|figma)\b/
const DOCS_RE = /\b(?:redige\w*|rediger|redaction\w*|redactionnel\w*|documentation|documente[rz]?|documenter|readme|guides?\s+(?:utilisateur|d'utilisation|de\s+demarrage|d'installation|user|getting)|getting\s+started|tutoriels?|tutorials?|articles?|blog\w*|billets?|newsletters?|contenus?|content\s+(?:plan|strategy|calendar)|copywriting|copy|textes?|wording|microcopy|changelog|release\s+notes|notes\s+de\s+version|faq|livre\s+blanc|white\s?paper|plan\s+(?:du|de|d'un)\s+(?:document|rapport|livre|guide|cours)|structure[rz]?\s+(?:le|la|un|une|du|ce|cette|the|a|this)\s+(?:document|rapport|plan|contenu|guide|wiki|doc)|outline|slogans?|taglines?|accroches?|pitch|presentation\s+(?:client|commerciale|produit)|slides|e-?mails?\s+(?:marketing|de\s+bienvenue|d'onboarding|de\s+relance|newsletter)|write\s+(?:a|an|the|our)\s+(?:\w+\s+){0,2}(?:post|article|doc|docs|documentation|guide|readme|email|copy|story|announcement|changelog|tutorial|faq|outline)|draft\s+(?:a|an|the|our)\s+(?:\w+\s+){0,2}(?:post|article|email|doc|announcement|proposal|outline|plan)|ecri[rst]\w*\s+(?:un|une|le|la|les|des)\s+(?:\w+\s+){0,2}(?:article|billet|guide|readme|doc|documentation|texte|contenu|e-?mail|post|tutoriel|faq|annonce|histoire|recit|description\s+produit))\b/
const STRONG_REASONING_RE = /\b(?:architecture|architectur\w*|algorithm\w*|algorithmi\w*|debug\w*|debogu\w*|bugs?|race\s+conditions?|concurren\w*|deadlocks?|interblocages?|securi\w*|security|vulnerab\w*|owasp|injection|xss|csrf|migrations?|sql|postgres\w*|index(?:es)?|requetes?|queries|query|perf(?:ormance)?s?|optimi[sz]\w*|refactor\w*|cause\s+racine|root\s+cause|crash\w*|fuites?\s+memoire|memory\s+leaks?|transactions?|idempoten\w*|cryptograph\w*|chiffre[rz]?|chiffrement|encrypt\w*|rotation\s+de\s+cles|key\s+rotation|secrets?|authenti\w*|autorisations?|authorization|distribu\w*|scalab\w*|backend|back-end|complexite|complexity|parseur|parser|compilat\w*|concurrent\w*|verrous?|locks?|mutex|consensus|cache\s+invalidation|invalidation\s+de\s+cache|backfill\w*|rollback|schemas?\s+(?:de\s+)?(?:base|bdd|db|sql)|graphes?|graphs?|recursi\w*|proof|preuves?|theoreme)\b/

/** Édition mécanique triviale (coquille, renommage, formatage) : `standard`, même sur un document. */
const TRIVIAL_EDIT_RE = /\b(?:typos?|fautes?\s+(?:de\s+frappe|d'orthographe)|coquilles?|renomme[rz]?|renommer|rename|reformat\w*|formate[rz]?|formatage|formatting|prettier|lint)\b/

function normalizeText(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’`]/g, "'").trim()
}
function splitCap(v) {
  const [capability, subclass] = String(v).split(':')
  return { capability, subclass: subclass || null }
}
function countMatches(re, text) {
  const g = new RegExp(re.source, 'g')
  return (text.match(g) || []).length
}

/** Repli HISTORIQUE (lot C) : expressions régulières locales — utilisé seulement si la logique du
 *  classifieur est indisponible (Nest sans `.claude/`, module introuvable). */
function legacyCapabilityOfText(n, classification) {
  if (TRIVIAL_EDIT_RE.test(n)) return { capability: 'standard', subclass: null, source: 'text-trivial' }
  const ux = countMatches(UX_RE, n)
  const docs = countMatches(DOCS_RE, n)
  const reasoning = countMatches(STRONG_REASONING_RE, n)
  const creative = ux + docs
  if (creative > 0 && creative >= reasoning) {
    return { capability: 'creative', subclass: ux > docs ? 'ux' : 'docs', source: 'text' }
  }
  if (reasoning > 0 || (classification && classification.tier === 3)) return { capability: 'reasoning', subclass: null, source: reasoning > 0 ? 'text' : 'classifier-tier3' }
  return null
}

/**
 * Lot K — fournisseur de la classe d'après le texte : par défaut la logique du classifieur
 * (`task-classifier.capabilityFromText`, source unique) ; `setTextCapabilityProvider(fn)` permet de
 * l'injecter (Nest, tests) ; `null` restaure le défaut. Une erreur du fournisseur ⇒ repli historique.
 */
let textCapabilityProvider = null
let defaultProviderCache
function setTextCapabilityProvider(fn) { textCapabilityProvider = typeof fn === 'function' ? fn : null }
function defaultTextCapabilityProvider() {
  if (defaultProviderCache === undefined) {
    try { defaultProviderCache = require('./task-classifier.js').capabilityFromText || null } catch { defaultProviderCache = null }
  }
  return defaultProviderCache
}

/** Classe portée par une classification du classifieur (`capability` / `capabilitySubclass`).
 *  Lot Q : une classe obtenue par repli créatif (`capabilityFallback: true`) redevient `standard`
 *  quand le repli est coupé — exactement la sortie du lot K. */
function classificationCapability(cl, creativeFallback = DEFAULT_CREATIVE_FALLBACK) {
  if (!isObj(cl) || !CAPABILITY_CLASSES.includes(cl.capability)) return null
  if (cl.capabilityFallback === true && cl.capability === 'creative') {
    if (!creativeFallback) return { capability: 'standard', subclass: null, source: 'classifier' }
    const s = cl.subclass !== undefined ? cl.subclass : cl.capabilitySubclass
    return { capability: 'creative', subclass: typeof s === 'string' && s ? s : null, source: 'classifier-creative-fallback' }
  }
  const sub = cl.subclass !== undefined ? cl.subclass : cl.capabilitySubclass
  return { capability: cl.capability, subclass: cl.capability === 'creative' ? (typeof sub === 'string' && sub ? sub : null) : null, source: 'classifier' }
}

/** Classe d'après le texte (repli : aucune classe de classifieur fournie). null si rien de décisif. */
function capabilityOfText(text, classification, creativeFallback = DEFAULT_CREATIVE_FALLBACK) {
  const fromClassifier = classificationCapability(classification, creativeFallback)
  if (fromClassifier) return fromClassifier
  const n = normalizeText(text)
  const signals = (classification && Array.isArray(classification.signals)) ? classification.signals : []
  if (signals.some(s => REASONING_SIGNALS.includes(s))) return { capability: 'reasoning', subclass: null, source: 'classifier-workflow' }
  if (!n) return null
  const provider = textCapabilityProvider || defaultTextCapabilityProvider()
  if (provider) {
    try {
      const r = provider(String(text || ''), { creativeFallback })
      if (r === null) return (classification && classification.tier === 3) ? { capability: 'reasoning', subclass: null, source: 'classifier-tier3' } : null
      if (isObj(r) && CAPABILITY_CLASSES.includes(r.capability)) {
        return { capability: r.capability, subclass: r.capability === 'creative' ? (r.subclass || null) : null, source: typeof r.source === 'string' ? r.source : 'text' }
      }
    } catch { /* repli historique */ }
  }
  return legacyCapabilityOfText(n, classification)
}

/**
 * Classe de capacité déterministe d'une tâche ou d'une phase.
 * Ordre (lot K) : classe explicite > [phase `solo` : classification du classifieur > texte]
 *   > agent > phaseId > classification de la TÂCHE > texte. La capacité propre d'une phase de
 *   pipeline (agent, phaseId) prime donc sur celle de la tâche.
 * @param {{capability?:string, subclass?:string|null, phaseId?:string|null, agent?:string|null,
 *          text?:string|null, classification?:{capability?:string, subclass?:string|null,
 *          capabilitySubclass?:string|null, tier?:number, signals?:string[]}|null,
 *          creativeFallback?:boolean}} t  `creativeFallback` (lot Q) : repli créatif, défaut `on` ;
 *          `decide` le fixe d'après `routing.creative_fallback`.
 * @returns {{capability:'reasoning'|'creative'|'standard', subclass:string|null, source:string}}
 */
function capabilityOf(t = {}) {
  if (t.capability && CAPABILITY_CLASSES.includes(t.capability)) {
    return { capability: t.capability, subclass: t.capability === 'creative' ? (t.subclass || null) : null, source: 'explicit' }
  }
  const phaseId = t.phaseId || null
  const agent = t.agent || null
  const textFirst = !phaseId || phaseId === 'solo'
  const fb = typeof t.creativeFallback === 'boolean' ? t.creativeFallback : DEFAULT_CREATIVE_FALLBACK
  const fromText = () => (t.text || t.classification) ? capabilityOfText(t.text || '', t.classification || null, fb) : null
  if (textFirst) { const r = fromText(); if (r) return r }
  if (agent && own(AGENT_CAPABILITY, agent)) return { ...splitCap(AGENT_CAPABILITY[agent]), source: 'agent' }
  if (phaseId && own(PHASE_CAPABILITY, phaseId)) return { ...splitCap(PHASE_CAPABILITY[phaseId]), source: 'phase' }
  if (!textFirst) { const r = fromText(); if (r) return r }
  return { capability: 'standard', subclass: null, source: 'default' }
}

// ── Stride ─────────────────────────────────────────────────────────────────────────────────
function strideWeights(weights, pool) {
  const ws = {}
  let total = 0
  for (const e of pool) { const w = isObj(weights) && isNum(weights[e]) && weights[e] > 0 ? weights[e] : 0; ws[e] = w; total += w }
  const eligible = pool.filter(e => ws[e] > 0)
  const strides = {}
  for (const e of eligible) strides[e] = total / ws[e]
  return { ws, eligible, strides }
}
/**
 * Unités de charge d'une exécution : durée moyenne du moteur rapportée à `default_phase_ms`,
 * QUANTIFIÉE en quarts d'octave (2^(k/4), ±9 %) et bornée [1/16, 16]. Fixées à la DÉCISION et
 * reprises telles quelles à `run.done` : l'état du stride ne dépend que de la suite des décisions,
 * jamais de l'ordre ni de la gigue des fins d'exécution (reproductibilité entre redémarrages).
 */
function strideUnits(avgMs, unitMs) {
  const x = isNum(avgMs) && avgMs > 0 && isNum(unitMs) && unitMs > 0 ? avgMs / unitMs : 1
  const q = Math.pow(2, Math.round(Math.log2(x) * 4) / 4)
  return round6(Math.min(16, Math.max(1 / 16, q)))
}
function passOf(pass, e) { return isObj(pass) && isNum(pass[e]) ? pass[e] : 0 }
/** Passe effective (règle de ré-entrée) : jamais plus d'un pas maximal de retard sur les autres. */
function effectivePass(pass, e, pool, strides) {
  const others = pool.filter(f => f !== e)
  if (!others.length) return passOf(pass, e)
  const M = Math.max(...pool.map(f => strides[f]))
  const minOther = Math.min(...others.map(f => passOf(pass, f)))
  return Math.max(passOf(pass, e), minOther - M)
}

/**
 * Comptage à `run.done` : avance la passe du moteur EXÉCUTÉ. Pure : rend une nouvelle table.
 * @param {Record<string,number>|null} pass passes actuelles de la classe
 * @param {{engine:string, units?:number, weights:Record<string,number>, pool:string[]}} o
 *   `pool` = moteurs candidats au moment de la décision (ou de la clôture).
 */
function strideCommit(pass, o) {
  const next = {}
  for (const e of ENGINE_KEYS) if (isObj(pass) && isNum(pass[e])) next[e] = pass[e]
  const pool = sortedEngines([...(o.pool || []), o.engine])
  const { eligible, strides } = strideWeights(o.weights, pool)
  if (!eligible.includes(o.engine)) return next
  const units = isNum(o.units) && o.units > 0 ? o.units : 1
  next[o.engine] = round6(effectivePass(next, o.engine, eligible, strides) + units * strides[o.engine])
  const min = Math.min(...ENGINE_KEYS.filter(e => isNum(next[e])).map(e => next[e]))
  if (min > PASS_RENORM) for (const e of Object.keys(next)) next[e] = round6(next[e] - Math.floor(min))
  return next
}

// ── Décision ───────────────────────────────────────────────────────────────────────────────
/**
 * @param {{
 *   task?: {phaseId?:string, agent?:string, profile?:string, tier?:number, capability?:string,
 *           subclass?:string, text?:string, classification?:object},
 *   config: {configured:boolean, error?:string|null, config:object|null, path?:string},
 *   engines?: Record<string, {ready?:boolean, explicitOk?:boolean, quota?:{kind?:string, resetAt?:string}|null,
 *            active?:number, queued?:number, limit?:number, avgMs?:number, waitMs?:number, reserved?:number,
 *            reason?:string}>,
 *   hint?: string|null, hintSource?: string, fallbackFrom?: string|null,
 *   pins?: Record<string, boolean>, stride?: Record<string, number>|null,
 *   models?: Record<string, string|null>, efforts?: Record<string, string|null>,
 * }} input
 */
function decide(input) {
  const task = input.task || {}
  const st = input.engines || {}
  const cs = input.config || { configured: false, config: null }
  const cfg = cs.configured && isObj(cs.config) ? cs.config : null
  const routing = (cfg && isObj(cfg.routing)) ? cfg.routing : {}
  // Lot Q : le repli créatif suit la configuration (`routing.creative_fallback`), pas la tâche.
  const cap = capabilityOf({ ...task, creativeFallback: creativeFallbackOf(routing) })
  const { rules, overflow } = capabilityRules(cfg)
  const rawHint = isObj(input.hint) ? input.hint.engine : input.hint
  const hint = ENGINE_KEYS.includes(rawHint) ? rawHint : null
  const hintLabel = input.hintSource || 'indice'
  const allowFallback = routing.allow_enabled_engine_fallback === true
  const allowUsage = routing.allow_usage_mode_fallback === true
  const base = { capability: cap.capability, subclass: cap.subclass, capabilitySource: cap.source }
  // Lot SP1 — Super Power : indice explicite (booléen) > configuration.
  const hintObj = isObj(input.hint) ? input.hint : null
  const spRequested = typeof input.superPower === 'boolean' ? input.superPower
    : (hintObj && typeof hintObj.superPower === 'boolean' ? hintObj.superPower : superPowerOf(cfg))
  const spDefaults = defaultSuperPowerModels()
  const spModels = isObj(input.superPowerModels) ? input.superPowerModels : spDefaults.models
  const spFallbacks = isObj(input.superPowerFallbackModels) ? input.superPowerFallbackModels : spDefaults.fallback
  const spBlocked = isObj(input.superPowerBlocked) ? input.superPowerBlocked : {}
  const spValues = Object.values(spModels).filter(isStr1)
  const isSpModel = m => isStr1(m) && spValues.some(v => m === v || m.startsWith(`${v}-`))

  const usageMode = e => (cfg && isObj(cfg.engines) && isObj(cfg.engines[e]) && cfg.engines[e].usage_mode) || 'subscription'
  const limitOf = e => {
    const s = st[e] || {}
    if (isNum(s.limit) && s.limit > 0) return s.limit
    const m = cfg && isObj(cfg.engines) && isObj(cfg.engines[e]) ? cfg.engines[e].max_concurrent_tasks : null
    return isNum(m) && m > 0 ? m : 1
  }
  const busy = e => { const s = st[e] || {}; return (isNum(s.active) ? s.active : 0) + (isNum(s.queued) ? s.queued : 0) }
  const avgMs = e => { const s = st[e] || {}; return isNum(s.avgMs) && s.avgMs > 0 ? s.avgMs : overflow.default_phase_ms }
  const waitOf = e => {
    const s = st[e] || {}
    if (isNum(s.waitMs)) return Math.max(0, s.waitMs)
    const b = busy(e), l = limitOf(e)
    return b < l ? 0 : Math.ceil((b - l + 1) / l) * avgMs(e)
  }
  const isFree = e => busy(e) < limitOf(e)

  // 1. Contraintes dures
  const budget = (cfg && isObj(cfg.api_budget)) ? cfg.api_budget : {}
  const hasBudget = (isNum(budget.daily_usd) && budget.daily_usd > 0) || (isNum(budget.per_task_usd) && budget.per_task_usd > 0)
  const notReadyWhy = {}
  const ready = e => {
    const s = st[e] || {}
    if (cs.error) { notReadyWhy[e] = `configuration moteurs invalide : ${cs.error}`; return false }
    if (!cs.configured) {
      if (e === DEFAULT_ENGINE && s.ready !== false) return true
      if (e === hint && s.explicitOk === true) return true
      notReadyWhy[e] = `engines.yaml absent — seul « ${DEFAULT_ENGINE} » est éligible (compatibilité pré-P6)`
      return false
    }
    const ec = isObj(cfg.engines) ? cfg.engines[e] : null
    if (!isObj(ec) || ec.enabled !== true) { notReadyWhy[e] = 'moteur désactivé (enabled: false)'; return false }
    if (usageMode(e) === 'api' && !hasBudget) { notReadyWhy[e] = "usage_mode: 'api' sans budget (api_budget à 0)"; return false }
    if (s.ready === false) { notReadyWhy[e] = s.reason || 'moteur non prêt (non enregistré, sonde ou authentification en échec)'; return false }
    return true
  }
  const available = ENGINE_KEYS.filter(ready)
  const inQuota = e => !!(st[e] && st[e].quota)
  const candidates = available.filter(e => !inQuota(e))
  const quotaLabel = e => `quota épuisé sur « ${e} » (${(st[e].quota && st[e].quota.kind) || 'quota'}, reset ${(st[e].quota && st[e].quota.resetAt) || 'inconnu'})`
  const earliestReset = () => available.filter(inQuota).map(e => st[e].quota.resetAt).filter(Boolean).sort()[0] || null
  const usagePool = (from, pool) => (allowUsage || usageMode(from) === 'api') ? pool : pool.filter(e => usageMode(e) !== 'api')

  const modelFor = (engine) => {
    const rule = rules[cap.capability]
    const sub = cap.subclass && isObj(rule.subclasses[cap.subclass]) ? rule.subclasses[cap.subclass] : null
    const ruleEngine = sub && sub.engine !== undefined ? sub.engine : rule.engine
    const ruleModel = sub && sub.model !== undefined ? sub.model : rule.model
    if (ruleModel && ruleEngine === engine) return ruleModel
    return (input.models && input.models[engine]) || null
  }
  /** Lot SP1 — modèle final et état Super Power pour le moteur retenu. */
  const superPowerFor = (engine) => {
    const natural = modelFor(engine)
    const explicitSp = isSpModel(natural)
    const normal = explicitSp ? ((isStr1(spFallbacks[engine]) && spFallbacks[engine]) || null) : natural
    if (!spRequested) {
      return explicitSp
        ? { model: normal, superPower: { requested: false, applied: false, reason: 'super_power_off' } }
        : { model: natural, superPower: { requested: false, applied: false } }
    }
    let target = explicitSp ? natural : null
    let notEligible = null
    if (!target) {
      if (task.tier !== 3) notEligible = 'not_tier_3'
      else if (engine === 'codex' && cap.capability !== 'creative') notEligible = 'not_creative'
      else if (!isStr1(spModels[engine])) notEligible = 'no_super_power_model'
      else target = spModels[engine]
    }
    if (!target) return { model: natural, superPower: { requested: true, applied: false, reason: notEligible } }
    const blocked = isStr1(spBlocked[engine]) ? spBlocked[engine] : null
    if (blocked) return { model: normal, superPower: { requested: true, applied: false, reason: blocked, fallbackModel: normal } }
    return { model: target, superPower: { requested: true, applied: true, ...(explicitSp ? { reason: 'explicit_model' } : {}), fallbackModel: normal } }
  }
  const done = (engine, source, reason, extra = {}) => {
    const sp = superPowerFor(engine)
    return {
      status: 'selected', engine, model: sp.model,
      effort: (input.efforts && input.efforts[engine]) || null,
      reason: `${reason} [capacité ${cap.capability}${cap.subclass ? '/' + cap.subclass : ''}]${sp.superPower.applied ? ` [Super Power → ${sp.model}]` : ''}`,
      ...base, fallbackUsed: false, source, candidates, usageMode: usageMode(engine),
      strideKey: null, superPower: sp.superPower, ...extra,
    }
  }
  const refuse = (refusal, engine, reason, extra = {}) => ({
    status: 'refused', refusal, engine, model: null, effort: null, reason, ...base,
    fallbackUsed: false, source: 'refused', candidates, usageMode: null, strideKey: null,
    superPower: { requested: spRequested, applied: false }, ...extra,
  })

  /** Étapes 2 à 6 sur un lot. `useHint` : l'indice compte (faux pour une bascule). */
  const choose = (pool, useHint) => {
    if (useHint && hint && pool.includes(hint)) return done(hint, 'explicit', `moteur demandé « ${hint} » (${hintLabel})`)
    const prefs = isObj(routing.specialization_preferences) ? routing.specialization_preferences : {}
    for (const key of [task.phaseId, task.agent]) {
      if (key && own(prefs, key) && pool.includes(prefs[key])) return done(prefs[key], 'specialty', `spécialité routing.specialization_preferences.${key} = ${prefs[key]}`)
    }
    const pins = input.pins || {}
    const pinned = pool.find(e => pins[e] === true)
    if (pinned) return done(pinned, 'pin', `épingle déclarative engine:${task.phaseId || 'unknown'}:${pinned}`)
    // 3. Affinité de capacité
    const rule = rules[cap.capability]
    const sub = cap.subclass && isObj(rule.subclasses[cap.subclass]) ? rule.subclasses[cap.subclass] : null
    const target = sub && sub.engine !== undefined ? sub.engine : rule.engine
    let preferred = null
    let affinityNote = ''
    if (target && target !== 'weighted') {
      if (pool.includes(target)) preferred = target
      else affinityNote = ` (affinité ${cap.capability} → ${target} indisponible)`
    }
    // 4. Capacité et attente
    if (preferred) {
      const w = waitOf(preferred)
      if (overflow.enabled && !isFree(preferred) && w > overflow.max_wait_ms) {
        const others = usagePool(preferred, pool.filter(e => e !== preferred && isFree(e)))
        if (others.length) {
          const r = weighted(others) || defaultOf(others)
          return { ...r, source: 'overflow', fallbackUsed: true, overflowFrom: preferred,
            reason: `débordement : « ${preferred} » saturé (${busy(preferred)}/${limitOf(preferred)}, attente estimée ${w} ms > ${overflow.max_wait_ms} ms) — « ${r.engine} » libre [capacité ${cap.capability}${cap.subclass ? '/' + cap.subclass : ''}]` }
        }
      }
      return done(preferred, 'affinity', `affinité ${cap.capability}${cap.subclass ? '/' + cap.subclass : ''} → « ${preferred} »${isFree(preferred) ? '' : ` (saturé, attente estimée ${w} ms ≤ ${overflow.max_wait_ms} ms)`}`)
    }
    let sub2 = pool
    let capNote = ''
    if (pool.length > 1) {
      const ok = pool.filter(e => waitOf(e) <= overflow.max_wait_ms)
      if (ok.length && ok.length < pool.length) { sub2 = ok; capNote = ` ; attente > ${overflow.max_wait_ms} ms sur ${pool.filter(e => !ok.includes(e)).join(', ')}` }
      else if (!ok.length) {
        const minW = Math.min(...pool.map(waitOf))
        sub2 = pool.filter(e => waitOf(e) === minW)
        if (sub2.length < pool.length) capNote = ` ; tous saturés, attente minimale ${minW} ms`
      }
    }
    // 5. Poids
    const r = weighted(sub2)
    if (r) {
      const extra = { ...r, reason: `${r.reason}${capNote}${affinityNote}` }
      return affinityNote ? { ...extra, fallbackUsed: true } : extra
    }
    // 6. Repli
    const d = defaultOf(sub2)
    const out = { ...d, reason: `${d.reason}${capNote}${affinityNote}` }
    if (affinityNote) out.fallbackUsed = true
    if (capNote && sub2.length < pool.length && d.source === 'default') out.source = 'capacity'
    return out
  }
  const weighted = (pool) => {
    const alloc = isObj(routing.allocation) ? routing.allocation : null
    if (!alloc || alloc.mode !== 'weighted' || !isObj(alloc.weights) || pool.length < 2) return null
    const { ws, eligible, strides } = strideWeights(alloc.weights, pool)
    if (eligible.length === 0) return null
    if (eligible.length === 1) return done(eligible[0], 'weighted', `départage pondéré : seul « ${eligible[0]} » a un poids > 0`)
    const pass = (isObj(input.stride) && isObj(input.stride[cap.capability])) ? input.stride[cap.capability] : {}
    const virt = {}
    for (const e of eligible) {
      // Réservations en cours = unités déjà engagées (somme des `strideUnits` des décisions non closes).
      const resv = isObj(input.reserved) && isObj(input.reserved[cap.capability]) ? input.reserved[cap.capability] : {}
      const reserved = isNum(resv[e]) ? resv[e] : 0
      virt[e] = round6(effectivePass(pass, e, eligible, strides) + reserved * strides[e])
    }
    const best = [...eligible].sort((a, b) => (virt[a] - virt[b]) || (ws[b] - ws[a]) ||
      (Number(b === DEFAULT_ENGINE) - Number(a === DEFAULT_ENGINE)) || (a < b ? -1 : a > b ? 1 : 0))[0]
    return done(best, 'weighted', `départage pondéré (stride, poids ${eligible.map(e => `${e}=${ws[e]}`).join('/')}, passes ${eligible.map(e => `${e}=${virt[e]}`).join('/')})`)
  }
  const defaultOf = (pool) => pool.includes(DEFAULT_ENGINE)
    ? done(DEFAULT_ENGINE, 'default', `moteur par défaut (${DEFAULT_ENGINE})`)
    : done(sortedEngines(pool)[0], 'default', `premier candidat dans l'ordre déterministe (${DEFAULT_ENGINE} non candidat)`)

  if (candidates.length === 0) {
    if (hint && !available.includes(hint)) return refuse('engine_disabled', hint, `moteur « ${hint} » non activé (${notReadyWhy[hint] || 'indisponible'}) et aucun autre moteur candidat`)
    if (available.some(inQuota)) {
      const natural = hint && available.includes(hint) ? hint : available.find(inQuota)
      return refuse('quota_exhausted', natural, `aucun moteur candidat : ${available.filter(inQuota).map(quotaLabel).join(' ; ')} — attendre le reset`,
        { resetAt: earliestReset(), quotaFallback: { from: natural, kind: (st[natural].quota.kind || 'quota'), resetAt: st[natural].quota.resetAt || null } })
    }
    const why = cs.error ? `configuration moteurs invalide : ${cs.error}` : 'aucun moteur à la fois activé et prêt'
    return refuse('no_candidate', hint, why)
  }

  // Indice explicite non disponible (désactivé / non prêt) : bascule seulement si autorisée.
  if (hint && !available.includes(hint) && !input.fallbackFrom) {
    const why = `moteur demandé « ${hint} » (${hintLabel}) non candidat : ${notReadyWhy[hint] || 'indisponible'}`
    if (!allowFallback) return refuse('engine_disabled', hint, `${why} — bascule interdite (allow_enabled_engine_fallback: false)`)
    const pool = usagePool(hint, candidates)
    if (!pool.length) return refuse('no_candidate', hint, `${why} — seuls des moteurs en mode API restent candidats et la bascule abonnement→API est interdite (allow_usage_mode_fallback: false)`)
    const r = withStride(choose(pool, false))
    return { ...r, source: 'hint_fallback', fallbackUsed: true, fallbackFrom: hint, reason: `${why} — bascule vers « ${r.engine} » (allow_enabled_engine_fallback: true) ; ${r.reason}` }
  }

  // Quota (E13) : le choix naturel sur les disponibles est en quota ⇒ bascule réglementée.
  const naturalPick = input.fallbackFrom && available.includes(input.fallbackFrom)
    ? { engine: input.fallbackFrom } : choose(available, true)
  const natural = naturalPick.engine
  if (natural && inQuota(natural)) {
    const label = quotaLabel(natural)
    const qf = { from: natural, kind: st[natural].quota.kind || 'quota', resetAt: st[natural].quota.resetAt || null }
    if (!allowFallback) return refuse('quota_exhausted', natural, `${label} — bascule interdite (allow_enabled_engine_fallback: false)`, { resetAt: earliestReset(), quotaFallback: qf })
    const pool = usagePool(natural, candidates)
    if (!pool.length) return refuse('quota_exhausted', natural, `${label} — seuls des moteurs en mode API restent candidats et la bascule abonnement→API est interdite (allow_usage_mode_fallback: false)`, { resetAt: earliestReset(), quotaFallback: qf })
    const r = withStride(choose(pool, false))
    return { ...r, source: 'quota_fallback', fallbackUsed: true, quotaFallback: qf, fallbackFrom: natural, reason: `${label} — bascule vers « ${r.engine} » (allow_enabled_engine_fallback: true) ; ${r.reason}` }
  }
  if (input.fallbackFrom) {
    // Re-sélection après quota d'un moteur qui n'est plus disponible (désactivé entre-temps).
    return withStride(choose(candidates, false))
  }
  return withStride(naturalPick)

  /**
   * Classe gouvernée par les poids (`capabilities.<classe>.engine: weighted`, mode `weighted`) :
   * toute exécution non explicite y est comptée à `run.done` (`strideKey`, `stridePool`), y compris
   * un choix contraint par la capacité — sinon le moteur libre serait sur-servi ensuite.
   */
  function withStride(r) {
    if (!r || r.status !== 'selected' || ['explicit', 'pin', 'specialty'].includes(r.source)) return r
    const alloc = isObj(routing.allocation) ? routing.allocation : null
    if (!alloc || alloc.mode !== 'weighted' || !isObj(alloc.weights)) return r
    const rule = rules[cap.capability]
    if (rule.engine !== 'weighted' && r.source !== 'weighted') return r
    const { eligible } = strideWeights(alloc.weights, candidates)
    if (!eligible.includes(r.engine) || eligible.length < 2) return r
    return { ...r, strideKey: cap.capability, stridePool: eligible, strideUnits: strideUnits(avgMs(r.engine), overflow.default_phase_ms) }
  }
}

module.exports = {
  ENGINE_KEYS, DEFAULT_ENGINE, CAPABILITY_CLASSES, DEFAULT_CAPABILITIES, DEFAULT_OVERFLOW,
  AGENT_CAPABILITY, PHASE_CAPABILITY, REASONING_SIGNALS,
  validateEnginesConfig, capabilityRules, capabilityOf, capabilityOfText, normalizeText, creativeFallbackOf,
  superPowerOf, SUPER_POWER_VALUES,
  setTextCapabilityProvider, classificationCapability, legacyCapabilityOfText,
  strideCommit, strideUnits, effectivePass, decide,
}
