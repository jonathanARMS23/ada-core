#!/usr/bin/env node
/**
 * coordinator/router.js — Thompson Sampling Router
 *
 * Routing adaptatif : choisit l'agent optimal pour chaque type de phase
 * en se basant sur l'historique des succès/échecs via Beta distribution.
 *
 * Principe Thompson Sampling :
 *  - Chaque (phaseType, agent) maintient un prior Beta(α, β)
 *  - α = succès + 1 (prior optimiste)   β = échecs + 1
 *  - Pour router : sample θ ~ Beta(α, β) pour chaque candidat → prendre le max
 *  - Sur succès : α++   Sur échec : β++
 *  - Plus on a de données, moins on explore (exploitation naturelle)
 *  - Lot F : contexte = prior (+1α), jamais un veto ; preuve escomptée dans le temps
 *    (demi-vie 14 j) × γ = 0,95 par décision (lot B vague 5), discounted TS sans EWC ;
 *    écritures sous state-lock.
 *
 * CLI :
 *   node router.js recommend <phaseType>            → agent recommandé
 *   node router.js update <phaseType> <agent> <success|failure> [--tokens <n>]
 *   node router.js seed                             → bootstrap depuis runs/ (inclut tokens)
 *   node router.js stats                            → tableau des priors + efficiency
 *   node router.js reset <phaseType> [agent]        → réinitialiser
 *   node router.js model <1|2|3>                   → modèle recommandé pour un tier
 *
 * Module :
 *   const { recommend, update, recommendModel } = require('./router.js')
 */

/**
 * @typedef {{ alpha: number, beta: number, successes: number, failures: number, meanTokens?: number, tokenSamples?: number, meanDurationMs?: number, durationSamples?: number, lastUpdatedAt?: string }} Prior
 * @typedef {{ priors: Record<string, Prior>, totalUpdates: number, lastUpdated?: string, decayAppliedAt?: string }} RouterState
 * @typedef {{ agent: string|null, confidence: 'high'|'medium'|'low'|'none'|'context'|'stack'|number, winRate: number|null, sample: number, efficiencySample?: number, stackSource?: 'context'|'detected'|'default', reason: string }} RecommendResult
 * @typedef {{ candidates?: string[], contextHint?: string|null, cwd?: string }} RecommendOpts
 */

const { readFileSync, existsSync, readdirSync } = require('fs')
const { join } = require('path')
const stateLock = require('./state-lock.js')

const CONFIG_DIR    = require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname })
const COORD_DIR     = join(CONFIG_DIR, 'coordinator')
const RUNS_DIR      = join(CONFIG_DIR, 'runs')
const STATE_FILE    = join(COORD_DIR, 'router-state.json')

// ── Agents candidats par type de phase ───────────────────────────────────────
//
// PHASE_CANDIDATES = choix RÉELLEMENT SUBSTITUABLES, seuls légitimes à être
// arbitrés par Thompson Sampling : plusieurs agents objectivement qualifiés pour
// la même phase, sans dépendance à la stack du projet. Ce que Thompson apprend
// alors est une vraie préférence de qualité.
//
// ⚠ Ce qui N'A RIEN à faire ici (bug B1) : une stack contre une autre. Voir
// STACK_FAMILIES ci-dessous — nestjs↔drf, ios↔android, web↔mobile ne sont pas
// des variantes dont on peut apprendre « laquelle est meilleure » : un projet
// est NestJS OU Django. Ces familles sont résolues DÉTERMINISTEMENT.
//
// Les phases avec un seul candidat sont quand même tracées (routerUpdate écrit
// leur prior) : ces priors ne sont pas morts — ils alimentent
// predictive-estimator (meanTokens/meanDurationMs/successRate), `router stats`,
// `ewc report` et never-worse. Seule l'ARBITRAGE Thompson est réservée aux
// entrées à ≥2 candidats.
//
// ⚠ La table est indexée par phase.id NU, or un même id existe dans plusieurs
// pipelines avec des agents de familles différentes ('review' = reviewer dans
// feature/hotfix, technical-architect dans api-design, performance-analyst dans
// perf-audit). run.js:selectAgentForPhase applique donc un garde-fou : le router
// n'est consulté que si l'agent DÉCLARÉ par le pipeline fait partie des
// candidats — jamais de substitution entre familles d'agents.

/** @type {Record<string, string[]>} */
const PHASE_CANDIDATES = {
  // ── Phases de pipeline (pipelines.json) ─────────────────────────────────────
  // Audit B2 : sur les 13 pipelines / ~50 phases de pipelines.json, la grande
  // majorité n'a qu'UN agent objectivement qualifié (schema→db, specs→tester,
  // deploy→devops, apply→db…). Les 4 phases ci-dessous sont les seules avec un
  // vrai choix substituable — constaté, pas inventé pour gonfler la couverture.
  schema:   ['db'],
  specs:    ['tester'],
  frontend: ['nextjs'],
  coverage: ['tester'],
  deploy:   ['devops'],
  // review (feature/hotfix/bug-fix/review) : un diff peut légitimement être relu
  // par le reviewer généraliste OU par le security-auditor (revue orientée
  // sécurité). Choix indépendant de la stack → Thompson pertinent.
  review:       ['reviewer', 'security-auditor'],
  // deps (security-audit) : audit de dépendances/CVE — reviewer ou security-auditor.
  deps:         ['reviewer', 'security-auditor'],
  // safety (migration) : safety-check d'une migration (idempotence, rollback,
  // index concurrents) — reviewer généraliste ou migration-strategist spécialiste.
  safety:       ['reviewer', 'migration-strategist'],
  // data-model (saas-bootstrap) : modélisation DB — data-modeler ou db.
  'data-model': ['data-modeler', 'db'],
  // Absents volontairement (stack, pas apprentissage — B1) :
  //   backend / fix / mobile → cf. STACK_FAMILIES + run.js:selectAgentForPhase
  // Absents volontairement (un seul agent qualifié) : diff, generate, apply,
  //   unit, integration, diagnose, regression, design, verify, api-contract,
  //   auth, profile, db-audit, fixes, scan, requirements, contract, docs, plan,
  //   expand, migrate-data.
  //
  // ── Types de tâches générales (hors pipeline) ───────────────────────────────
  'task:db':            ['db'],
  'task:review':        ['reviewer', 'security-auditor'],
  'task:devops':        ['devops'],
  'task:test':          ['tester'],
  // Agents spécialisés — spécialiste vs généraliste DANS la même stack : vrai choix
  'task:graphql':       ['graphql', 'nestjs'],
  'task:realtime':      ['realtime'],
  'task:k8s':           ['k8s', 'devops'],
  'task:observability': ['observability'],
  // Agents IA & spécialisés
  'task:ai':            ['ai-engineer', 'agent-architect'],
  'task:ai-backend':    ['python-backend', 'ai-engineer'],
  'task:ai-infra':      ['ml-ops', 'perception-engineer'],
  'task:ai-security':   ['sandbox-security', 'security-auditor'],
  'task:memory':        ['memory-engineer', 'ai-engineer'],
  // Agents design & architecture
  'task:architecture':  ['feature-architect', 'technical-architect'],
  'task:design':        ['ux-designer', 'feature-architect'],
  'task:data':          ['data-modeler', 'db', 'migration-strategist'],
  // Mobile natif — plateforme unique, pas de choix
  'task:ios':           ['swift'],
  'task:android':       ['android'],
  // Business
  'task:business':      ['business-researcher', 'financial-analyst'],
}

// ── Familles de stacks mutuellement exclusives (JAMAIS apprises) ─────────────
//
// B1 — repro du bug corrigé : avec des priors nestjs 30✓ / drf 30✓ et un contexte
// projet 'nestjs' explicite, recommendWithContext routait encore vers drf ~46% du
// temps : le garde-fou contextuel ne s'appliquait qu'en confiance low/none, or dès
// n≥4 la confiance montait à medium/high et écrasait le contexte. Un projet NestJS
// recevait donc un agent Django une fois sur deux.
//
// Règle : dès que TOUS les candidats d'un choix appartiennent à la même famille,
// la sélection est DÉTERMINISTE et l'ordre de priorité est absolu :
//   1. contexte explicite (--backend / state.args.backend)  ← ne peut PAS être écrasé
//   2. stack réellement détectée sur le disque (marqueurs ci-dessous)
//   3. premier candidat déclaré (défaut documenté)
// Thompson n'intervient jamais. Un mélange de familles (ex. ['graphql','nestjs'],
// spécialiste vs généraliste d'une même stack) reste arbitré par Thompson.

/** @type {Array<{ name: string, agents: string[] }>} */
const STACK_FAMILIES = [
  { name: 'backend',       agents: ['nestjs', 'drf'] },
  { name: 'web-vs-mobile', agents: ['nextjs', 'react-native'] },
  { name: 'mobile',        agents: ['react-native', 'android', 'swift'] },
]

/**
 * Choix de stack connus, retirés de PHASE_CANDIDATES pour ne plus être arbitrés
 * par Thompson mais toujours résolvables (recommend / CLI / control plane
 * retournent un agent déterministe au lieu de `null`).
 * @type {Record<string, string[]>}
 */
const STACK_PHASE_CANDIDATES = {
  backend:              ['nestjs', 'drf'],
  fix:                  ['nestjs', 'drf'],
  'task:backend':       ['nestjs', 'drf'],
  'task:frontend':      ['nextjs', 'react-native'],
  'task:mobile':        ['react-native', 'android', 'swift'],
  'task:mobile-native': ['android', 'swift'],
}

/**
 * Retourne la famille de stack d'un agent, ou null.
 * @param {string} agent
 * @returns {{ name: string, agents: string[] }|null}
 */
function stackFamilyOf(agent) {
  if (!agent) return null
  return STACK_FAMILIES.find(f => f.agents.includes(agent)) || null
}

/**
 * Un jeu de candidats est-il exclusivement une famille de stacks ?
 * (≥2 candidats ET tous membres de la MÊME famille)
 * @param {string[]} candidates
 * @returns {{ name: string, agents: string[] }|null}
 */
function stackExclusiveFamily(candidates) {
  if (!Array.isArray(candidates) || candidates.length < 2) return null
  for (const family of STACK_FAMILIES) {
    if (candidates.every(a => family.agents.includes(a))) return family
  }
  return null
}

// Marqueurs de stack sur disque — réutilisés par `ada init` (coordinator/project-init.js).
/** @type {Record<string, { files?: string[], pkgDeps?: string[], pyDeps?: string[] }>} */
const STACK_MARKERS = {
  nestjs:         { files: ['nest-cli.json'], pkgDeps: ['@nestjs/core'] },
  drf:            { files: ['manage.py'],     pyDeps:  ['djangorestframework', 'django'] },
  nextjs:         { files: ['next.config.js', 'next.config.mjs', 'next.config.ts'], pkgDeps: ['next'] },
  'react-native': { files: ['app.json'],      pkgDeps: ['expo', 'react-native'] },
  android:        { files: ['build.gradle', 'build.gradle.kts', 'settings.gradle'] },
  swift:          { files: ['Package.swift'] },
}

/** Cache de dépendances par répertoire (évite de relire package.json N fois). */
const _depsCache = new Map()

/** @param {string} dir @returns {{ pkg: Set<string>, py: Set<string> }} */
function readProjectDeps(dir) {
  if (_depsCache.has(dir)) return _depsCache.get(dir)
  const pkg = new Set(), py = new Set()
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    for (const d of Object.keys({ ...raw.dependencies, ...raw.devDependencies })) pkg.add(d)
  } catch {}
  try {
    for (const line of readFileSync(join(dir, 'requirements.txt'), 'utf8').split('\n')) {
      const name = line.split(/[=<>!;\s]/)[0].trim().toLowerCase()
      if (name && !name.startsWith('#')) py.add(name)
    }
  } catch {}
  const deps = { pkg, py }
  _depsCache.set(dir, deps)
  return deps
}

/**
 * Détecte la stack réellement présente sur le disque parmi une liste de candidats.
 * Best-effort, purement lecture (jamais bloquant) — retourne null si indécidable.
 * @param {string[]} candidates
 * @param {string} [cwd]
 * @returns {string|null}
 */
function detectProjectStack(candidates, cwd = process.cwd()) {
  if (!Array.isArray(candidates)) return null
  const deps = readProjectDeps(cwd)
  for (const agent of candidates) {
    const m = STACK_MARKERS[agent]
    if (!m) continue
    if (m.files?.some(f => existsSync(join(cwd, f))))    return agent
    if (m.pkgDeps?.some(d => deps.pkg.has(d)))           return agent
    if (m.pyDeps?.some(d => deps.py.has(d)))             return agent
  }
  return null
}

/**
 * Résolution DÉTERMINISTE d'un choix de stack. Ne consulte JAMAIS les priors.
 * @param {string[]} candidates
 * @param {string|null} contextHint  stack explicitement déclarée (--backend, state.args.backend)
 * @param {{ cwd?: string }} [opts]
 * @returns {{ agent: string, source: 'context'|'detected'|'default' }}
 */
function resolveStackChoice(candidates, contextHint, opts = {}) {
  // 1. Contexte explicite — ABSOLU (aucun prior ne peut l'écraser)
  if (contextHint && candidates.includes(contextHint)) {
    return { agent: contextHint, source: 'context' }
  }
  // 2. Stack réellement détectée sur disque
  const detected = detectProjectStack(candidates, opts.cwd || process.cwd())
  if (detected) return { agent: detected, source: 'detected' }
  // 3. Défaut documenté = premier candidat déclaré
  return { agent: candidates[0], source: 'default' }
}

/**
 * Construit le RecommendResult déterministe d'un choix de stack.
 * @param {string} phaseType
 * @param {string[]} candidates
 * @param {string|null} contextHint
 * @param {{ cwd?: string }} [opts]
 * @returns {RecommendResult}
 */
function stackRecommendation(phaseType, candidates, contextHint, opts = {}) {
  const { agent, source } = resolveStackChoice(candidates, contextHint, opts)
  const state = loadState()
  const prior = getPrior(state, phaseType, agent)
  const total = prior.successes + prior.failures
  const REASONS = {
    context:  `Stack imposée par le contexte projet (${agent}) — choix déterministe, jamais arbitré par Thompson`,
    detected: `Stack détectée sur le disque (${agent}) — choix déterministe, jamais arbitré par Thompson`,
    default:  `Stack non déclarée et non détectée — défaut documenté ${agent} (candidats: ${candidates.join(', ')})`,
  }
  return {
    agent,
    confidence:  'stack',
    stackSource: source,
    winRate:     total > 0 ? prior.successes / total : null,
    // Déterministe : moyenne du prior, pas un tirage Beta (traçabilité du choix)
    sample:      prior.alpha / (prior.alpha + prior.beta),
    reason:      REASONS[source],
  }
}

// Modèle de coût — 3 tiers (ADR coût LLM — aligné run.js)
// tier 1 : Claude Haiku  (rapide, économique — coverage, vérifications simples)
// tier 2 : Claude Sonnet (équilibré — frontend, specs, migrations)
// tier 3 : Claude Opus   (raisonnement complexe — backend, review, architecture)
// Source unique de vérité : coordinator/models.js (évite la dérive multi-fichiers).
const { TIER_MODELS, DEFAULT_ENGINE, modelForTier } = require('./models.js')

/**
 * Modèle recommandé pour un tier.
 *
 * ⚠ Le tier 0 (codemod déterministe, zéro appel LLM) n'a PAS de modèle par
 * conception : TIER_MODELS[0] n'existe pas et le `|| TIER_MODELS[2]` renvoie
 * silencieusement Sonnet. Les appelants qui partent d'un `classifyTask()` doivent
 * donc traiter le tier 0 AVANT d'appeler cette fonction — soit en exécutant le
 * codemod (ada.js: mode 'codemod'), soit en repliant explicitement sur le tier 2
 * quand le codemod est bypassé (`r.mode === 'codemod' ? 2 : r.tier`, cf. ada.js
 * --pipeline/--solo et bench-v2.routedModel). Bug B5 : bench-v2 facturait un
 * modèle payant pour une tâche tier 0 faute de cette garde.
 *
 * `engine` (P4, plan §4) est optionnel et rétrocompatible : à 1 argument (ou
 * `engine === 'claude_code'`), le résultat est identique à avant. Il n'affecte
 * PAS les priors Thompson (`priorKey` reste `phaseType:agent`, sans dimension
 * moteur) — l'arbitrage moteur vivra dans un espace de clés séparé
 * (`engine:<phaseType>:<engineId>`, cf. plan §4), pas encore câblé ici.
 *
 * @param {number} tier
 * @param {string} [engine]
 * @returns {string}
 */
function recommendModel(tier, engine = DEFAULT_ENGINE) {
  return modelForTier(tier, engine)
}

// ── Statistiques par (phaseType, agent) ──────────────────────────────────────

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m',
  cyan: '\x1b[36m', gray: '\x1b[90m', blue: '\x1b[34m'
}

/**
 * Formate un compteur/paramètre potentiellement fractionnaire pour l'affichage.
 * α/β ET successes/failures deviennent fractionnaires après `decay` (B4) — sans
 * ça les CLI affichent « 9.499999999999998 ».
 * @param {number} n @returns {string}
 */
function fmtCount(n) {
  const v = Number(n) || 0
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

// ── État persistant (lot F, audit multi-moteur RC9/RC12) ─────────────────────
//
// Toutes les écritures de router-state.json passent par state-lock (verrou pid + jeton,
// vol seulement si le détenteur est mort, libération conditionnelle, écriture atomique +
// miroir .bak, quarantaine d'un fichier illisible). Le verrou est `router-state.json.lock`,
// le même chemin que l'ancien verrou O_EXCL : un ancien processus (format « pid seul »)
// reste interopérable (state-lock lit ce format hérité).
//  - mutateState / update / seed / decay / reset : updateSync (CLI : run.js lance
//    `router.js update` par spawnSync) ;
//  - updateAsync : variante asynchrone pour les serveurs (control-server).

/** Attente maximale du verrou d'état (ms). */
const LOCK_WAIT_MS = 5000

function emptyState() { return { priors: {}, totalUpdates: 0 } }

/** @param {any} data @returns {RouterState} */
function normalizeState(data) {
  const st = data && typeof data === 'object' ? data : emptyState()
  if (!st.priors || typeof st.priors !== 'object' || Array.isArray(st.priors)) st.priors = {}
  if (typeof st.totalUpdates !== 'number') st.totalUpdates = 0
  return st
}

/** @returns {RouterState} */
function loadState() {
  const r = stateLock.readState(STATE_FILE)
  if (r.status === 'ok' || r.status === 'recovered') return normalizeState(r.data)
  if (r.status === 'corrupt') process.stderr.write(`[router] router-state.json illisible (${r.error}) — priors neutres en lecture ; la prochaine écriture le met en quarantaine\n`)
  return { priors: {}, lastUpdated: undefined, totalUpdates: 0 }
}

/**
 * Mise à jour atomique de l'état SOUS VERROU (synchrone, CLI). `fn(state, ctx)` modifie
 * `state` en place ; `ctx.skip()` évite l'écriture. Lève LockTimeoutError / StateCorruptError.
 * @template T
 * @param {(state: RouterState, ctx: { skip(): void, status: string }) => T} fn
 * @param {{ waitMs?: number }} [opts]
 * @returns {T}
 */
function mutateState(fn, opts = {}) {
  return stateLock.updateSync(STATE_FILE, (draft, ctx) => {
    const st = normalizeState(draft)
    const out = fn(st, ctx)
    st.lastUpdated = new Date().toISOString()
    return out
  }, { initial: emptyState, waitMs: opts.waitMs ?? LOCK_WAIT_MS })
}

/** Variante asynchrone de mutateState (serveurs : jamais d'Atomics.wait). */
async function mutateStateAsync(fn, opts = {}) {
  return stateLock.update(STATE_FILE, (draft, ctx) => {
    const st = normalizeState(draft)
    const out = fn(st, ctx)
    st.lastUpdated = new Date().toISOString()
    return out
  }, { initial: emptyState, waitMs: opts.waitMs ?? LOCK_WAIT_MS })
}

/**
 * Remplace l'état complet (sous verrou). Conservé pour les outils et les tests ;
 * préférer mutateState (lecture-modification-écriture atomique).
 * @param {RouterState} state @returns {void}
 */
function saveState(state) {
  state.lastUpdated = new Date().toISOString()
  mutateState(draft => {
    for (const k of Object.keys(draft)) delete draft[k]
    Object.assign(draft, JSON.parse(JSON.stringify(state)))
  })
}

/** @param {string} phaseType @param {string} agent @returns {string} */
function priorKey(phaseType, agent) { return `${phaseType}:${agent}` }

/** @param {RouterState} state @param {string} phaseType @param {string} agent */
function getPrior(state, phaseType, agent) {
  const key = priorKey(phaseType, agent)
  return state.priors[key] || { alpha: 1, beta: 1, successes: 0, failures: 0 }
}

// ── Bandit : Thompson escompté + contexte en prior (lot F, RC12) ─────────────
//
// Audit 2026-10-10 §3 : sur le chemin run.js, recommendWithContext imposait l'agent du
// pipeline tant que le gagnant Thompson avait ≤ 3 observations ; l'alternative n'était
// donc jamais jouée (40/40 épisodes sans exploration, regret 90 linéaire sur 300).
// Corrections :
//  1. le contexte est un PRIOR, pas un veto : l'agent indiqué tire dans
//     Beta(α + CONTEXT_PRIOR_ALPHA, β) — préféré à données égales, jamais imposé ;
//  2. discounted TS (Raj & Kalyani 2017) SANS EWC : les priors de tous les bras d'une
//     phase sont ramenés vers Beta(1,1) (α ← 1 + g(α−1), idem β, successes, failures)
//     avant chaque observation, puis le bras joué reçoit sa récompense. Le facteur
//     g = 0,5^(Δt / demi-vie) × γ combine :
//       - un oubli TEMPOREL (défaut, demi-vie 14 j) : l'environnement change avec les
//         modèles et les prompts, pas avec le nombre de runs ; une rafale de décisions
//         n'efface donc pas la preuve, une longue absence la fait douter ;
//       - un oubli PAR DÉCISION γ (ADA_ROUTER_DISCOUNT, défaut 0,95 depuis le lot B de la
//         vague 5 — décision utilisateur 2026-10-11, ADR-001 § « Oubli par décision ») :
//         α ← 1 + γ(α−1), β ← 1 + γ(β−1) sur tous les bras avant chaque observation, d'où une
//         masse effective ≈ 1/(1−γ) = 20 observations. Mesure lot F (300 décisions, 40
//         épisodes, 0,5 contre 0,8, prior +1) : γ = 0,99 → regret 8,0 ; 0,995 → 6,2 ; 1 → 4,6.
//         Le lot F gardait γ = 1 (exploration permanente en régime stationnaire) ; la vague 5
//         préfère suivre un changement de modèle en quelques dizaines d'observations au lieu
//         de jours (re-mesure 2026-10-11, marge 4). γ = 1 rétablit l'oubli temporel seul.
//     L'oubli est aussi appliqué À LA LECTURE (recommend) depuis la dernière observation.
//     EWC n'est plus appliqué : il neutralisait le decay sur les priors à oublier
//     (regret 45,3 contre 29,2) ; decay() ne l'utilise plus que sur demande ;
//  3. le blend MoE ne remplace plus le tirage (il réintroduisait un choix déterministe
//     favorable à l'agent du contexte quand la confiance est basse).

/**
 * Pseudo-succès ajoutés au prior de l'agent indiqué par le contexte. L'audit proposait +2 ;
 * mesuré lot F (sans oubli) : +2 → regret 5,3 (alternative meilleure) / 4,0 (statique
 * meilleur), +1 → 4,6 / 4,7, 0 → 3,5 / 5,3. +1 équilibre les deux cas.
 */
const CONTEXT_PRIOR_ALPHA = 1

/** Demi-vie de la preuve d'un bras (jours). Surcharge : ADA_ROUTER_HALF_LIFE_DAYS (0 = pas d'oubli). */
const DEFAULT_HALF_LIFE_DAYS = 14
/** Oubli par décision γ (lot B vague 5 : 0,95 ; 1 = désactivé). Surcharge : ADA_ROUTER_DISCOUNT ∈ ]0, 1]. */
const DEFAULT_DISCOUNT_GAMMA = 0.95
const MS_PER_DAY = 86_400_000

function envNumber(name, ok, fallback, env = process.env) {
  if (env[name] === undefined || env[name] === '') return fallback
  const v = Number(env[name])
  return Number.isFinite(v) && ok(v) ? v : fallback
}
/** @returns {number} γ par décision */
function discountGamma(env = process.env) {
  return envNumber('ADA_ROUTER_DISCOUNT', v => v > 0 && v <= 1, DEFAULT_DISCOUNT_GAMMA, env)
}
/** @returns {number} demi-vie en jours (0 = pas d'oubli temporel) */
function halfLifeDays(env = process.env) {
  return envNumber('ADA_ROUTER_HALF_LIFE_DAYS', v => v >= 0, DEFAULT_HALF_LIFE_DAYS, env)
}

/** Facteur d'oubli temporel depuis la dernière observation de la phase. */
function timeDiscount(state, phaseType, now) {
  const hl = halfLifeDays()
  const last = state.phaseClock && Number(state.phaseClock[phaseType])
  if (!(hl > 0) || !Number.isFinite(last) || !(now > last)) return 1
  return Math.pow(0.5, (now - last) / (hl * MS_PER_DAY))
}

/** Bras (agents) connus d'une phase : candidats déclarés ∪ priors déjà présents. */
function armKeys(state, phaseType) {
  const prefix = phaseType + ':'
  const keys = new Set((PHASE_CANDIDATES[phaseType] || []).map(a => priorKey(phaseType, a)))
  for (const key of Object.keys(state.priors)) {
    if (key.startsWith(prefix) && !key.slice(prefix.length).includes(':')) keys.add(key)
  }
  return [...keys]
}

/** Prior escompté par g (copie : l'original n'est pas modifié). @param {Prior} p @param {number} g */
function discountedPrior(p, g) {
  if (!(g < 1)) return p
  return {
    ...p,
    alpha: 1 + g * (Math.max(1, Number(p.alpha) || 1) - 1),
    beta:  1 + g * (Math.max(1, Number(p.beta)  || 1) - 1),
    successes: (Number(p.successes) || 0) * g,
    failures:  (Number(p.failures)  || 0) * g,
  }
}

/**
 * Oubli escompté des bras d'une phase, en place. N'agit que sur une phase à ≥ 2 bras : un
 * candidat unique n'est pas arbitré, ses compteurs servent aux estimations
 * (predictive-estimator) et restent cumulatifs.
 * @param {RouterState} state @param {string} phaseType @param {number} g
 */
function discountPhase(state, phaseType, g) {
  if (!(g < 1)) return
  const keys = armKeys(state, phaseType)
  if (keys.length < 2) return
  for (const key of keys) {
    if (state.priors[key]) state.priors[key] = discountedPrior(state.priors[key], g)
  }
}

// ── Cost-efficiency constants ────────────────────────────────────────────────
//
// TOKEN_BASELINE : tokens "normaux" pour une phase tier 2 (Sonnet, tâche moyenne)
// COST_LAMBDA    : sensibilité au coût — 0 = pur Thompson, 1 = forte penalisation
// MIN_COST_SAMPLES : mesures minimales avant d'ajuster (évite le biais sur 1 run)

const TOKEN_BASELINE    = 2000
const COST_LAMBDA       = 0.25
const MIN_COST_SAMPLES  = 5

/**
 * Ajuste un sample Thompson par un facteur de coût log-linéaire.
 * Formula : efficiency = theta / (1 + λ * ln(1 + meanTokens / baseline))
 * Interprétation : un agent 2× plus coûteux doit avoir ~17% de succès en plus pour gagner.
 * @param {Prior} prior
 * @param {number} rawSample  résultat de sampleBeta(α, β)
 * @returns {number}
 */
function computeEfficiencySample(prior, rawSample) {
  if (!prior.meanTokens || (prior.tokenSamples || 0) < MIN_COST_SAMPLES) return rawSample
  const costFactor = 1 + COST_LAMBDA * Math.log1p(prior.meanTokens / TOKEN_BASELINE)
  return rawSample / costFactor
}

/**
 * Met à jour la moyenne de tokens avec l'algorithme de Welford (online, O(1)).
 * @param {Prior} prior
 * @param {number} tokens
 */
function updateTokenMean(prior, tokens) {
  if (typeof tokens !== 'number' || tokens <= 0) return
  prior.tokenSamples = (prior.tokenSamples || 0) + 1
  prior.meanTokens   = (prior.meanTokens || 0) + (tokens - (prior.meanTokens || 0)) / prior.tokenSamples
}

/**
 * Met à jour la durée moyenne d'une phase (Welford online mean).
 * @param {Prior} prior
 * @param {number} durationMs
 */
function updateDurationMean(prior, durationMs) {
  if (typeof durationMs !== 'number' || isNaN(durationMs) || durationMs <= 0) return
  prior.durationSamples = (prior.durationSamples || 0) + 1
  prior.meanDurationMs  = (prior.meanDurationMs || 0) + (durationMs - (prior.meanDurationMs || 0)) / prior.durationSamples
}

// ── Gamma / Beta sampling (Marsaglia-Tsang) ───────────────────────────────────

// Seam RNG injectable — défaut = Math.random (comportement prod IDENTIQUE).
// Permet de seeder un RNG déterministe dans les tests via _setRng / _resetRng.
let _rng = Math.random

/** Injecte un RNG déterministe (tests uniquement). @param {() => number} fn */
function _setRng(fn) { _rng = fn }
/** Restaure le RNG par défaut (Math.random). */
function _resetRng() { _rng = Math.random }

function normalSample() {
  // Box-Muller
  const u1 = _rng(), u2 = _rng()
  return Math.sqrt(-2 * Math.log(u1 + 1e-10)) * Math.cos(2 * Math.PI * u2)
}

/** @param {number} shape @returns {number} */
function sampleGamma(shape) {
  if (shape < 1) {
    return sampleGamma(shape + 1) * Math.pow(_rng() + 1e-10, 1 / shape)
  }
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (let i = 0; i < 1000; i++) {
    const x = normalSample()
    const v = Math.pow(1 + c * x, 3)
    if (v <= 0) continue
    const u = _rng()
    if (u < 1 - 0.0331 * Math.pow(x, 4)) return d * v
    if (Math.log(u + 1e-10) < 0.5 * x * x + d * (1 - v + Math.log(v + 1e-10))) return d * v
  }
  return d // fallback
}

/** @param {number} alpha @param {number} beta @returns {number} */
function sampleBeta(alpha, beta) {
  const x = sampleGamma(alpha)
  const y = sampleGamma(beta)
  return x / (x + y + 1e-10)
}

// ── Core API ──────────────────────────────────────────────────────────────────

/**
 * Recommande l'agent optimal pour un type de phase via Thompson Sampling.
 * @param {string} phaseType  ex: 'backend', 'task:frontend'
 * @param {RecommendOpts} [opts]
 * @returns {RecommendResult}
 */
function recommend(phaseType, opts = {}) {
  const state      = loadState()
  const candidates = opts.candidates || PHASE_CANDIDATES[phaseType] || STACK_PHASE_CANDIDATES[phaseType] || []

  if (!candidates.length) {
    return { agent: null, confidence: 0, sample: 0, reason: `Aucun candidat pour '${phaseType}'` }
  }

  // ── B1 — Choix de stack : déterministe, JAMAIS de tirage Thompson ───────────
  // Intercepte aussi les appels qui passent la paire explicitement via
  // opts.candidates (ex. run.js, control plane) — la garantie est absolue.
  if (stackExclusiveFamily(candidates)) {
    const hint = opts.contextHint || (typeof opts.context === 'string' ? opts.context : null)
    return stackRecommendation(phaseType, candidates, hint, opts)
  }

  if (candidates.length === 1) {
    const prior = getPrior(state, phaseType, candidates[0])
    const total = prior.successes + prior.failures
    const winRate = total > 0 ? prior.successes / total : null
    return {
      agent:      candidates[0],
      confidence: total > 5 ? 'high' : total > 0 ? 'medium' : 'none',
      winRate,
      sample:     sampleBeta(prior.alpha, prior.beta),
      reason:     total > 0
        ? `Seul candidat — ${fmtCount(prior.successes)}✓ ${fmtCount(prior.failures)}✗ (${Math.round((winRate || 0) * 100)}%)`
        : `Seul candidat — pas encore de données`
    }
  }

  // Thompson Sampling + cost-efficiency sur plusieurs candidats.
  // opts.priorBoost = { agent, alpha } : pseudo-succès du contexte (recommendWithContext),
  // ajoutés au TIRAGE seulement — jamais persistés, jamais comptés comme observations.
  const boost = opts.priorBoost && candidates.includes(opts.priorBoost.agent) && opts.priorBoost.alpha > 0
    ? opts.priorBoost : null
  // Oubli temporel appliqué à la lecture (copie en mémoire, jamais persistée ici) : après
  // une longue absence, la preuve ancienne pèse moins et l'exploration se rouvre.
  const readNow = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now()
  discountPhase(state, phaseType, timeDiscount(state, phaseType, readNow))
  /** @type {string|null} */
  let best = null
  let bestEff = -1
  /** @type {Record<string, {sample: number, effSample: number, prior: Prior}>} */
  const samples = {}

  for (const agent of candidates) {
    const prior     = getPrior(state, phaseType, agent)
    const bonus     = boost && boost.agent === agent ? boost.alpha : 0
    const rawSample = sampleBeta(prior.alpha + bonus, prior.beta)
    const effSample = computeEfficiencySample(prior, rawSample)
    samples[agent]  = { sample: rawSample, effSample, prior }
    if (effSample > bestEff) { bestEff = effSample; best = agent }
  }

  const bestPrior = samples[best].prior
  const total     = bestPrior.successes + bestPrior.failures
  const winRate   = total > 0 ? bestPrior.successes / total : null
  const hasCost   = candidates.some(a => (samples[a].prior.tokenSamples || 0) >= MIN_COST_SAMPLES)

  const explanation = candidates.map(a => {
    const { sample, effSample, prior } = samples[a]
    const t = prior.successes + prior.failures
    const costStr = (prior.tokenSamples || 0) >= MIN_COST_SAMPLES
      ? ` ~${Math.round(prior.meanTokens || 0)}tk`
      : ''
    const effStr = hasCost ? ` eff=${effSample.toFixed(3)}` : ''
    const boostStr = boost && boost.agent === a ? ` +${boost.alpha}α(contexte)` : ''
    return `${a}(θ=${sample.toFixed(3)}${effStr}${costStr} α=${fmtCount(prior.alpha)}${boostStr} β=${fmtCount(prior.beta)} n=${fmtCount(t)})`
  }).join(', ')

  // Le MoE (moe-router.js) n'arbitre plus : remplacer le tirage par un score déterministe
  // quand la confiance est basse supprimait l'exploration (audit RC12). Il reste un outil
  // d'analyse (moe-context-bench) ; le coût est déjà pris en compte par l'efficience.
  return {
    agent:            best,
    confidence:       total === 0 ? 'none' : total > 10 ? 'high' : total > 3 ? 'medium' : 'low',
    winRate,
    sample:           samples[best].sample,
    efficiencySample: bestEff,
    reason:           explanation
  }
}

/**
 * Enregistre le résultat d'une phase et met à jour le prior.
 * @param {string} phaseType
 * @param {string} agent
 * @param {'success'|'failure'} outcome
 * @param {{ tokens?: number }} [opts]
 */
function update(phaseType, agent, outcome, opts = {}) {
  if (!['success', 'failure'].includes(outcome)) {
    throw new Error(`outcome doit être 'success' ou 'failure', reçu: '${outcome}'`)
  }

  try {
    return mutateState(state => applyOutcome(state, phaseType, agent, outcome, opts))
  } catch (/** @type {any} */ e) {
    return updateFailed(e)
  }
}

/** Variante asynchrone d'update (serveurs : control-server). Même sémantique. */
async function updateAsync(phaseType, agent, outcome, opts = {}) {
  if (!['success', 'failure'].includes(outcome)) {
    throw new Error(`outcome doit être 'success' ou 'failure', reçu: '${outcome}'`)
  }
  try {
    return await mutateStateAsync(state => applyOutcome(state, phaseType, agent, outcome, opts))
  } catch (/** @type {any} */ e) {
    return updateFailed(e)
  }
}

/** Verrou indisponible ou état illisible : l'observation est perdue, jamais l'état. */
function updateFailed(e) {
  if (e && (e.code === 'ELOCKTIMEOUT' || e.code === 'ESTATECORRUPT')) {
    process.stderr.write(`[router] ${e.message} — update ignoré\n`)
    return null
  }
  throw e
}

/** Corps d'une observation, verrou TENU. */
function applyOutcome(state, phaseType, agent, outcome, opts = {}) {
  // Discounted TS : oubli de tous les bras de la phase (temps écoulé × γ par décision),
  // puis récompense du bras joué.
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now()
  discountPhase(state, phaseType, timeDiscount(state, phaseType, now) * discountGamma())
  if (!state.phaseClock || typeof state.phaseClock !== 'object') state.phaseClock = {}
  state.phaseClock[phaseType] = Math.max(now, Number(state.phaseClock[phaseType]) || 0)
  const key   = priorKey(phaseType, agent)
  const prior = state.priors[key] || { alpha: 1, beta: 1, successes: 0, failures: 0 }

  if (outcome === 'success') {
    prior.alpha++
    prior.successes++
  } else {
    prior.beta++
    prior.failures++
  }

  // Tracking coût (Welford online mean — O(1), sans stocker tous les runs)
  if (typeof opts.tokens === 'number' && opts.tokens > 0) updateTokenMean(prior, opts.tokens)
  if (typeof opts.durationMs === 'number' && opts.durationMs > 0) updateDurationMean(prior, opts.durationMs)

  // Horodatage du dernier renforcement (rapport ewc.js, récence).
  prior.lastUpdatedAt = new Date().toISOString()

  state.priors[key]  = prior
  state.totalUpdates = (state.totalUpdates || 0) + 1
  return { key, prior }
}

/**
 * Bootstrap les priors depuis les fichiers d'état des runs existants.
 */
function seed() {
  if (!existsSync(RUNS_DIR)) return { seeded: 0, runs: 0 }

  let seededCount = 0, runCount = 0
  return mutateState(state => {
  for (const runId of readdirSync(RUNS_DIR)) {
    const statePath = join(RUNS_DIR, runId, 'state.json')
    if (!existsSync(statePath)) continue
    runCount++

    let runState
    try { runState = JSON.parse(readFileSync(statePath, 'utf8')) } catch { continue }
    if (!runState.phases) continue

    for (const [phaseId, phase] of Object.entries(runState.phases)) {
      if (!phase.agent || !['completed', 'failed'].includes(phase.status)) continue

      const outcome = phase.status === 'completed' ? 'success' : 'failure'
      const key     = priorKey(phaseId, phase.agent)
      const prior   = state.priors[key] || { alpha: 1, beta: 1, successes: 0, failures: 0 }

      if (outcome === 'success') { prior.alpha++; prior.successes++ }
      else { prior.beta++; prior.failures++ }

      if (typeof phase.tokens === 'number' && phase.tokens > 0) {
        updateTokenMean(prior, phase.tokens)
      }

      // B3 — récence du prior = date réelle du run importé (pas « maintenant ») :
      // seeder d'anciens runs ne doit pas les faire passer pour récents.
      const runTs = Date.parse(phase.completedAt || phase.startedAt || '')
      const seedTs = Number.isFinite(runTs) ? new Date(runTs).toISOString() : new Date().toISOString()
      if (!prior.lastUpdatedAt || prior.lastUpdatedAt < seedTs) prior.lastUpdatedAt = seedTs

      state.priors[key] = prior
      seededCount++
    }
  }

  state.totalUpdates = (state.totalUpdates || 0) + seededCount
  return { seeded: seededCount, runs: runCount }
  })
}

// ── D29 — seed Thompson depuis git, automatique et idempotent ───────────────
/**
 * Au premier run d'un projet (racine git) jamais seedé, injecte les signaux de
 * son historique git (scripts/seed-from-git.js#extractSignals) dans les priors,
 * puis pose le marqueur `seeded-from-git` : `state.seededFromGit[<racine>]`.
 * Relancé : no-op (marqueur présent). Hors dépôt git : no-op. Opt-out :
 * ADA_NO_GIT_SEED=1. Les priors seedés portent la date du seed (pas de récence
 * artificielle au-delà) et le total est compté dans totalUpdates.
 * @param {string} [cwd]
 * @param {{ limit?: number }} [opts]
 * @returns {{ status: 'seeded'|'already'|'no-git'|'disabled'|'locked'|'error', root?: string, signals?: number, error?: string }}
 */
function ensureSeededFromGit(cwd = process.cwd(), opts = {}) {
  if (process.env.ADA_NO_GIT_SEED === '1') return { status: 'disabled' }
  // Mesure L4 — racine lue dans le système de fichiers (pas de `git` à chaque run.init).
  const g = require('./git-head.js').findGitDir(cwd)
  if (!g) return { status: 'no-git' }
  let root = g.root
  try { root = require('fs').realpathSync(root) } catch {}

  // Lecture sans verrou d'abord : le cas courant (déjà seedé) ne coûte rien.
  const peek = loadState()
  if (peek.seededFromGit && peek.seededFromGit[root]) return { status: 'already', root }

  let ex
  try {
    ex = require('../scripts/seed-from-git.js').extractSignals({ path: root, limit: opts.limit || 200 })
  } catch (e) {
    return { status: 'error', root, error: e.message }
  }
  if (!ex.ok) return { status: 'error', root, error: ex.error }

  try {
    return mutateState((state, ctx) => {
    state.seededFromGit = state.seededFromGit || {}
    if (state.seededFromGit[root]) { ctx.skip(); return { status: 'already', root } }
    const at = new Date().toISOString()
    for (const { phase, agent, verdict } of ex.signals) {
      const key   = priorKey(phase, agent)
      const prior = state.priors[key] || { alpha: 1, beta: 1, successes: 0, failures: 0 }
      if (verdict === 'success') { prior.alpha++; prior.successes++ } else { prior.beta++; prior.failures++ }
      if (!prior.lastUpdatedAt) prior.lastUpdatedAt = at
      state.priors[key] = prior
    }
    state.totalUpdates = (state.totalUpdates || 0) + ex.signals.length
    state.seededFromGit[root] = { marker: 'seeded-from-git', at, commits: ex.commits, signals: ex.signals.length }
    return { status: 'seeded', root, signals: ex.signals.length }
    })
  } catch (/** @type {any} */ e) {
    if (e && e.code === 'ELOCKTIMEOUT') return { status: 'locked', root }
    return { status: 'error', root, error: e && e.message }
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────────

function cmdUpdate(args) {
  // Parse --tokens / --duration flags
  let tokens = null
  let durationMs = null
  const positional = []
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--tokens' || args[i] === '-t') && i + 1 < args.length) {
      const v = parseInt(args[++i], 10)
      if (!isNaN(v) && v > 0) tokens = v
    } else if ((args[i] === '--duration' || args[i] === '-d') && i + 1 < args.length) {
      const v = parseInt(args[++i], 10)
      if (!isNaN(v) && v > 0) durationMs = v
    } else {
      positional.push(args[i])
    }
  }
  const [phaseType, agent, outcome] = positional
  if (!phaseType || !agent || !outcome) {
    console.error('Usage: router.js update <phaseType> <agent> <success|failure> [--tokens <n>]')
    process.exit(1)
  }

  try {
    const { key, prior } = update(phaseType, agent, outcome, { tokens, durationMs })
    const icon = outcome === 'success' ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`
    const costStr = prior.meanTokens ? ` ~${Math.round(prior.meanTokens)}tk(n=${prior.tokenSamples})` : ''
    const durationStr = prior.meanDurationMs ? ` ~${Math.round(prior.meanDurationMs)}ms(n=${prior.durationSamples})` : ''
    console.log(`${icon} Prior mis à jour : ${C.bold}${key}${C.reset} → α=${fmtCount(prior.alpha)} β=${fmtCount(prior.beta)} (${fmtCount(prior.successes)}✓ ${fmtCount(prior.failures)}✗)${costStr}${durationStr}`)
  } catch (/** @type {any} */ err) {
    console.error(err.message)
    process.exit(1)
  }
}

function cmdSeed() {
  console.log(`${C.cyan}→${C.reset} Bootstrap depuis les runs existants...`)
  const { seeded, runs } = seed()
  console.log(`${C.green}✓${C.reset} ${runs} runs analysés, ${seeded} outcomes importés`)

  // Afficher un résumé
  const state = loadState()
  const keys = Object.keys(state.priors)
  if (keys.length) {
    console.log(`\nPriors bootstrap :`)
    for (const key of keys.sort()) {
      const p = state.priors[key]
      const total = p.successes + p.failures
      const rate  = total > 0 ? Math.round(p.successes / total * 100) : '?'
      console.log(`  ${key.padEnd(30)} α=${p.alpha} β=${p.beta}  win=${rate}%  n=${total}`)
    }
  }
}

function cmdStats() {
  const state = loadState()
  const keys  = Object.keys(state.priors).sort()

  console.log(`\n${C.bold}Thompson Sampling — État des priors${C.reset}`)
  console.log(`Total updates : ${state.totalUpdates || 0}`)
  console.log(`Dernière MAJ  : ${state.lastUpdated ? state.lastUpdated.slice(0, 16).replace('T', ' ') : 'jamais'}`)
  console.log('')

  if (!keys.length) {
    console.log(`  Aucune donnée — lancer : node router.js seed`)
    return
  }

  // Grouper par phaseType — gère 'backend:nestjs' et 'task:backend:nestjs'
  const byPhase = {}
  for (const key of keys) {
    const parts = key.split(':')
    const phase = key.startsWith('task:') ? parts.slice(0, 2).join(':') : parts[0]
    const agent = key.startsWith('task:') ? parts[2] : parts[1]
    if (!agent) continue
    ;(byPhase[phase] = byPhase[phase] || {})[agent] = state.priors[key]
  }

  for (const [phase, agents] of Object.entries(byPhase)) {
    console.log(`${C.bold}${phase}${C.reset}`)
    for (const [agent, prior] of Object.entries(agents)) {
      const total   = prior.successes + prior.failures
      const winRate = total > 0 ? Math.round(prior.successes / total * 100) : null
      const bar     = '█'.repeat(Math.round((prior.alpha / (prior.alpha + prior.beta)) * 10))
                    + '░'.repeat(10 - Math.round((prior.alpha / (prior.alpha + prior.beta)) * 10))
      const rateStr = winRate !== null ? `${winRate}%` : ' ? '

      // Efficiency score (moyenne θ ajustée par le coût)
      const hasCost = (prior.tokenSamples || 0) >= MIN_COST_SAMPLES
      const meanTheta = prior.alpha / (prior.alpha + prior.beta)
      const effScore = hasCost ? computeEfficiencySample(prior, meanTheta) : null
      const costStr  = hasCost
        ? ` ${C.cyan}~${Math.round(prior.meanTokens)}tk eff=${effScore.toFixed(2)}${C.reset}`
        : ''

      console.log(
        `  ${agent.padEnd(15)} ${bar} ${C.gray}α=${fmtCount(prior.alpha).padEnd(5)} β=${fmtCount(prior.beta).padEnd(5)} ` +
        `win=${rateStr.padEnd(4)} n=${fmtCount(total)}${C.reset}${costStr}`
      )
    }
    console.log('')
  }
}

function cmdReset(args) {
  const [phaseType, agent] = args
  if (!phaseType) { console.error('Usage: router.js reset <phaseType> [agent]'); process.exit(1) }

  const SAFE_PHASE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
  const SAFE_AGENT_RE = /^[a-z0-9-]{1,32}$/
  if (!SAFE_PHASE_RE.test(phaseType)) {
    console.error(`phaseType invalide : "${phaseType}"`)
    process.exit(1)
  }
  if (agent && !SAFE_AGENT_RE.test(agent)) {
    console.error(`agent invalide : "${agent}"`)
    process.exit(1)
  }

  mutateState(state => {
    if (agent) {
      delete state.priors[priorKey(phaseType, agent)]
    } else {
      const prefix = phaseType + ':'
      for (const key of Object.keys(state.priors)) {
        if (key.startsWith(prefix)) delete state.priors[key]
      }
    }
  })
  console.log(agent ? `Réinitialisé : ${priorKey(phaseType, agent)}` : `Réinitialisé : tous les agents de '${phaseType}'`)
}

// ── Decay des priors (évite le biais des anciennes données) ─────────────────

/**
 * Applique un decay multiplicatif sur tous les priors : α,β *= effectiveFactor (min 1.0)
 * ET, de façon proportionnelle, sur les compteurs successes/failures (min 0).
 * À appeler périodiquement (ex: mensuel) pour réduire le poids des anciens runs.
 *
 * B4 — pourquoi décayer aussi successes/failures : `confidence` (recommend) et
 * `winRate` sont calculés depuis ces compteurs, PAS depuis α/β. Ne décayer que
 * α/β laissait donc la confiance bloquée en 'high' à vie : ni l'exploration
 * Thompson ni le garde-fou contextuel ne pouvaient se rouvrir. Le decay est
 * proportionnel (même effectiveFactor) → winRate (un ratio) est préservé, seule
 * la MASSE de preuve diminue, ce qui est exactement le sens de l'oubli.
 *
 * B3 — protection EWC : basée sur `certitude × récence` (ewc.computeProtectionWeight),
 * pas sur la certitude seule. Un prior avec 500 observations mais silencieux depuis
 * des mois décaie désormais au facteur NOMINAL (avant : il était le plus protégé —
 * effet inversé). Le facteur effectif est en plus borné < 1 : aucun gel possible.
 *
 * @param {number} [factor=0.95]  Facteur de decay nominal ∈ ]0, 1[
 * @param {{ ewc?: boolean, ewcStrength?: number, now?: number, halfLifeDays?: number }} [opts]
 *   opts.ewc          : activer la protection EWC (défaut true)
 *   opts.ewcStrength  : force de la protection ∈ [0,1] (défaut 0.8)
 *   opts.now          : horloge injectable (tests)
 *   opts.halfLifeDays : demi-vie de la récence (défaut ewc.DEFAULT_HALF_LIFE_DAYS)
 * @returns {{ count: number, factor: number, protected: number }}
 */
function decay(factor = 0.95, opts = {}) {
  if (factor <= 0 || factor >= 1) throw new Error('factor doit être dans ]0,1[')

  // Lot F (RC12) : EWC désactivé par défaut. Il ramenait le facteur effectif de 0,9 à
  // ~0,98 sur les priors certains ET récents — exactement ceux à oublier quand
  // l'environnement change (regret 45,3 contre 29,2 sans EWC). Opt-in : { ewc: true }.
  const ewc         = opts.ewc === true
  const ewcStrength = opts.ewcStrength ?? 0.8
  const now         = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now()
  const recencyOpts = { now, halfLifeDays: opts.halfLifeDays }

  // decay réécrit TOUS les priors → même verrou que update() (sinon un update
  // concurrent est écrasé). Le lock est atomique (O_EXCL) et relâché en finally.
  try {
    return mutateState(state => {
    let count = 0, protectedCount = 0

    for (const key of Object.keys(state.priors)) {
      const p = state.priors[key]

      let effectiveFactor = factor
      if (ewc) {
        const protection = computeProtectionWeight(p, recencyOpts)
        effectiveFactor  = computeEffectiveDecayFactor(factor, protection, ewcStrength)
        if (protection > 0.5) protectedCount++
      }

      p.alpha = Math.max(1, p.alpha * effectiveFactor)
      p.beta  = Math.max(1, p.beta  * effectiveFactor)
      // B4 — compteurs décayés au MÊME facteur (plancher 0, pas 1 : ce sont des
      // observations, pas des pseudo-comptes du prior Beta).
      if (typeof p.successes === 'number') p.successes = Math.max(0, p.successes * effectiveFactor)
      if (typeof p.failures  === 'number') p.failures  = Math.max(0, p.failures  * effectiveFactor)
      count++
    }

    state.decayAppliedAt = new Date(now).toISOString()
    return { count, factor, protected: protectedCount }
    })
  } catch (/** @type {any} */ e) {
    if (e && e.code === 'ELOCKTIMEOUT') throw new Error('router-state.json est verrouillé par un autre processus — decay annulé, réessayer')
    throw e
  }
}

function cmdModel(args) {
  const tier = parseInt(args[0], 10)
  if (!tier || tier < 1 || tier > 3) {
    console.error('Usage: router.js model <1|2|3>')
    process.exit(1)
  }
  const model = recommendModel(tier)
  console.log(`Tier ${tier} → ${model}`)
}

function cmdDecay(args) {
  const factorArg    = args.find(a => a.startsWith('--factor='))?.split('=')[1]
                    || (args.includes('--factor') ? args[args.indexOf('--factor') + 1] : null)
  const factor       = factorArg ? parseFloat(factorArg) : 0.95
  // EWC opt-in (`--ewc`) ; `--no-ewc` reste accepté (défaut).
  const noEwc        = !args.includes('--ewc') || args.includes('--no-ewc')
  const ewcStrengthArg = args.find(a => a.startsWith('--ewc-strength='))?.split('=')[1]
                      || (args.includes('--ewc-strength') ? args[args.indexOf('--ewc-strength') + 1] : null)
  const ewcStrength  = ewcStrengthArg ? parseFloat(ewcStrengthArg) : 0.8

  try {
    const result = decay(factor, { ewc: !noEwc, ewcStrength })
    console.log(`${C.green}✓${C.reset} Decay ×${factor} appliqué sur ${result.count} priors`)
    if (!noEwc) {
      console.log(`  ${C.cyan}EWC actif (force=${ewcStrength}) — ${result.protected} priors protégés${C.reset}`)
    }
    console.log(`  Les anciennes données pèsent moins — exploration relancée si données faibles`)
  } catch (/** @type {any} */ err) {
    console.error(err.message); process.exit(1)
  }
}

// ── Routing contextuel (hint sur stack du projet) ────────────────────────────

/**
 * Étend la recommandation avec un bonus contextuel.
 *
 * Deux régimes STRICTEMENT distincts :
 *  - choix de stack (tous les candidats d'une même STACK_FAMILY) → déterministe,
 *    le contexte est ABSOLU et ne peut jamais être écrasé par les priors (B1) ;
 *  - choix réellement substituable → le contexte est un PRIOR (lot F, RC12) : l'agent
 *    indiqué tire dans Beta(α + CONTEXT_PRIOR_ALPHA, β). Il est préféré à données
 *    égales mais l'alternative reste explorée ; l'ancien veto (« contexte imposé tant
 *    que n ≤ 3 ») verrouillait le bandit sur l'agent statique (regret linéaire).
 *
 * @param {string} phaseType
 * @param {string|null} contextHint
 * @param {RecommendOpts} [opts]
 * @returns {RecommendResult}
 */
function recommendWithContext(phaseType, contextHint, opts = {}) {
  const candidates = opts.candidates || PHASE_CANDIDATES[phaseType] || STACK_PHASE_CANDIDATES[phaseType] || []
  if (!candidates.length) return recommend(phaseType, opts)

  // ── B1 — choix de stack : contexte absolu, aucun arbitrage probabiliste ─────
  if (stackExclusiveFamily(candidates)) {
    return stackRecommendation(phaseType, candidates, contextHint, opts)
  }

  // Si contextHint n'est pas un candidat valide → Thompson normal
  if (!contextHint || !candidates.includes(contextHint)) {
    return recommend(phaseType, opts)
  }

  const r = recommend(phaseType, { ...opts, priorBoost: { agent: contextHint, alpha: CONTEXT_PRIOR_ALPHA } })
  // Traçabilité : l'agent du contexte retenu avec peu de preuves locales est un choix
  // « porté par le contexte » (même libellé qu'avant pour les consommateurs).
  if (r.agent === contextHint && (r.confidence === 'none' || r.confidence === 'low')) {
    return { ...r, confidence: 'context', reason: `Prior de contexte +${CONTEXT_PRIOR_ALPHA}α pour ${contextHint} — ${r.reason}` }
  }
  return r
}

function cmdRecommend(args) {
  const flags = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      flags[args[i].slice(2)] = args[i+1] || true; i++
    } else positional.push(args[i])
  }

  const [phaseType, ...candidatesArg] = positional
  if (!phaseType) { console.error('Usage: router.js recommend <phaseType> [--context <agent>]'); process.exit(1) }

  const candidates = candidatesArg.length ? candidatesArg : undefined
  const context    = flags.context || null
  const result     = context
    ? recommendWithContext(phaseType, context, { candidates })
    : recommend(phaseType, { candidates })

  if (!result.agent) {
    console.log(`Aucun candidat pour '${phaseType}'`)
    process.exit(1)
  }

  // Fallback = second meilleur candidat (hors agent recommandé). Aucun fallback
  // proposé pour un choix de stack : l'autre stack n'est pas un repli valide.
  const allCandidates = candidates || PHASE_CANDIDATES[phaseType] || []
  const fallback = result.confidence === 'stack'
    ? null
    : allCandidates.filter(a => a !== result.agent)[0] || null

  console.log(`\n${C.bold}Recommandation — ${phaseType}${C.reset}`)
  console.log(`  Agent     : ${C.green}${C.bold}${result.agent}${C.reset}`)
  if (fallback) console.log(`  Fallback  : ${C.gray}${fallback}${C.reset}`)
  console.log(`  Confiance : ${result.confidence}`)
  if (result.winRate !== null) {
    console.log(`  Win rate  : ${Math.round(result.winRate * 100)}%`)
  }
  console.log(`  Sampling  : ${result.reason}`)
  console.log(`\n${result.agent}`)
}

// ── Exports (mode module) ─────────────────────────────────────────────────────

const { computeFisherImportance, computeProtectionWeight, computeEffectiveDecayFactor } = require('./ewc.js')
module.exports = {
  recommend, recommendWithContext, update, updateAsync, seed, decay, loadState, saveState, mutateState, mutateStateAsync, ensureSeededFromGit,
  STATE_FILE, CONTEXT_PRIOR_ALPHA, DEFAULT_DISCOUNT_GAMMA, DEFAULT_HALF_LIFE_DAYS, discountGamma, halfLifeDays, timeDiscount, discountPhase,
  PHASE_CANDIDATES, STACK_PHASE_CANDIDATES, STACK_FAMILIES,
  stackFamilyOf, stackExclusiveFamily, resolveStackChoice, detectProjectStack,
  recommendModel, TIER_MODELS,
  computeFisherImportance, computeProtectionWeight, computeEffectiveDecayFactor,
  computeEfficiencySample, updateTokenMean, updateDurationMean,
  TOKEN_BASELINE, COST_LAMBDA, MIN_COST_SAMPLES, _setRng, _resetRng,
}

// ── Dispatch CLI ──────────────────────────────────────────────────────────────

if (require.main === module) {
  const [,, cmd, ...args] = process.argv

  switch (cmd) {
    case 'recommend': cmdRecommend(args); break
    case 'update':    cmdUpdate(args);    break
    case 'seed':      cmdSeed();          break
    case 'stats':     cmdStats();         break
    case 'reset':     cmdReset(args);     break
    case 'decay':     cmdDecay(args);     break
    case 'model':     cmdModel(args);     break
    default:
      console.log(`\n${C.bold}coordinator/router.js — Thompson Sampling Router${C.reset}\n`)
      console.log('  recommend <phaseType> [--context <agent>]   Agent recommandé')
      console.log('  update <phaseType> <agent> <outcome>        Enregistrer un résultat')
      console.log('  decay [--factor 0.95] [--ewc]               Réduire poids anciennes données (EWC opt-in)')
      console.log('  seed                                        Bootstrap depuis runs/')
      console.log('  stats                                        Tableau des priors')
      console.log('  reset <phaseType> [agent]                   Réinitialiser')
      console.log('  model <1|2|3>                               Modèle recommandé pour un tier')
      console.log('')
      console.log(`Phases arbitrées par Thompson : ${Object.keys(PHASE_CANDIDATES).join(', ')}`)
      console.log('')
      console.log(`Phases résolues DÉTERMINISTEMENT (stack, jamais apprise) : ${Object.keys(STACK_PHASE_CANDIDATES).join(', ')}`)
      console.log('')
  }
}
