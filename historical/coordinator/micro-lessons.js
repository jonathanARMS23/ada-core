#!/usr/bin/env node
/**
 * coordinator/micro-lessons.js — Mémoire ultra-compacte par phase
 *
 * Extrait 1 phrase "leçon" par phase réussie/échouée et l'injecte dans les
 * prompts suivants. Coût ~50 tokens vs 2000 pour une trajectoire complète.
 *
 * Stockage : coordinator/lessons.json — array max 500 items, éviction LRU.
 *
 * API :
 *   store(phase, agent, verdict, summary, runId)
 *   retrieve(phaseType, opts)
 *   inject(phaseType)
 *   promote(id)
 *   demote(id)
 *   stats()
 *
 * CLI :
 *   node micro-lessons.js store <phase> <agent> <verdict> "<summary>"
 *   node micro-lessons.js retrieve <phase>
 *   node micro-lessons.js inject <phase>
 *   node micro-lessons.js stats
 */

const { readFileSync, writeFileSync, existsSync, mkdirSync } = require('fs')
const { join, dirname } = require('path')
const { neverWorse } = require('./never-worse.js')

const CONFIG_DIR  = require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname })
const COORD_DIR   = join(CONFIG_DIR, 'coordinator')
const LESSONS_FILE = join(COORD_DIR, 'lessons.json')

const MAX_LESSONS = 500

// RM3 (re-mesure 2026-10-09) — le correctif était perdu par troncature (120 car. à
// l'injection, 200 dans le hook) car la cause passait AVANT lui. Leçon structurée
// (cause / correctif / contexte), correctif en tête, bornes raisonnables.
const LESSON_MAX = 600
const FIX_MAX = 400
const CAUSE_MAX = 240
const CONTEXT_MAX = 160

/** Coupe à `max` caractères sur une frontière de mot (ellipse si coupé). */
function clip(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const sp = cut.lastIndexOf(' ')
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut) + '…'
}

// ── Cache in-memory (évite les relectures disque à chaque phase du même run) ──

// Cache par fichier (chemin → { mtime, data }) : le fichier par défaut est celui du profil,
// un appelant peut cibler un autre `lessons.json` (ada run --solo, hook Codex).
const _cache = new Map()

// ── Utilitaires fichier ───────────────────────────────────────────────────────

function ensureDir(p) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true })
}

function safeReadLessons(file = LESSONS_FILE) {
  try {
    if (!existsSync(file)) return []
    const mtime = require('fs').statSync(file).mtimeMs
    const c = _cache.get(file)
    if (c && c.mtime === mtime) return c.data
    const raw = readFileSync(file, 'utf8').trim()
    if (!raw) return []
    const data = JSON.parse(raw)
    const list = Array.isArray(data) ? data : []
    _cache.set(file, { mtime, data: list })
    return list
  } catch {
    return []
  }
}

function saveLessons(lessons, file = LESSONS_FILE) {
  ensureDir(dirname(file))
  const tmp = require('./lib/atomic-json.js').uniqueTmp(file) // R-CORE-12
  writeFileSync(tmp, JSON.stringify(lessons, null, 2), 'utf8')
  require('fs').renameSync(tmp, file)
  try { _cache.set(file, { mtime: require('fs').statSync(file).mtimeMs, data: lessons }) } catch { _cache.delete(file) }
}

// ── Extraction de leçon ───────────────────────────────────────────────────────
//
// Mesure L2 (2026-10-09) : 270 leçons réelles, 2 textes (« phase generate done by db »).
// Un résumé de STATUT n'est pas une leçon : on ne garde une phrase que si elle porte au
// moins 3 mots informatifs une fois retirés les mots de statut, la phase et l'agent.

const STATUS_WORDS = new Set([
  'phase', 'done', 'completed', 'complete', 'completes', 'ok', 'success', 'successful', 'successfully', 'succes', 'succès',
  'finished', 'finish', 'by', 'par', 'agent', 'the', 'a', 'an', 'task', 'tache', 'tâche', 'step', 'etape', 'étape', 'run',
  'termine', 'terminé', 'terminée', 'terminee', 'fini', 'finie', 'avec', 'with', 'reussi', 'réussi', 'réussie', 'reussie',
  'la', 'le', 'les', 'de', 'du', 'des', 'et', 'en', 'is', 'was', 'has', 'been', 'a', 'été', 'ete', 'est', 'voici', 'here',
  'note', 'that', 'fin', 'end', 'echec', 'échec', 'failed', 'failure', 'error', 'erreur', 'retry', 'pour', 'for', 'of', 'on', 'sur',
])

function _words(s) { return String(s || '').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean) }

/** Nombre de mots informatifs (ni statut, ni phase/agent, ni nombre, ≥ 3 lettres). */
function informativeCount(text, ctx = {}) {
  const ignore = new Set([..._words(ctx.phase), ..._words(ctx.agent)])
  return _words(text).filter(w => w.length >= 3 && !/^\d+$/.test(w) && !STATUS_WORDS.has(w) && !ignore.has(w)).length
}
function isInformative(text, ctx = {}) { return informativeCount(text, ctx) >= 3 }

/**
 * Extrait la phrase la plus informative d'un summary, ou null s'il n'y a que du statut.
 * @param {string} summary
 * @param {{phase?:string, agent?:string}} [ctx]
 * @returns {string|null}
 */
function extractLesson(summary, ctx = {}) {
  if (!summary || summary.length < 10) return null

  // Split en phrases (. ! ? \n)
  // RM3 — plus de borne haute à 150 car. (une phrase longue ne donnait AUCUNE leçon) :
  // la phrase est conservée, bornée à FIX_MAX.
  const sentences = summary
    .split(/[.!?\n]+/)
    .map(s => s.trim())
    .filter(s => s.length > 15)
    .map(s => clip(s, FIX_MAX))

  const meaningful = sentences.filter(s => isInformative(s, ctx))

  // Prendre la plus informative (la plus longue parmi les 3 premières significatives)
  const candidates = meaningful.slice(0, 3)
  if (!candidates.length) return null

  return candidates.reduce((a, b) => a.length > b.length ? a : b)
}

/** Cause d'échec compacte (1re ligne utile, CAUSE_MAX car.), ou null si non informative. */
function compactCause(err, ctx = {}) {
  const line = String(err || '').split('\n').map(l => l.trim()).find(l => l && isInformative(l, ctx))
  if (!line) return null
  return clip(line, CAUSE_MAX)
}

// ── Métriques par phase (détection tokens / durée anormaux) ───────────────────
const METRICS_MAX = 50
function metricsFile(lessonsFile) { return join(dirname(lessonsFile), 'lessons-metrics.json') }
function readMetrics(lessonsFile) {
  try { const d = JSON.parse(readFileSync(metricsFile(lessonsFile), 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {} } catch { return {} }
}
function median(xs) {
  const v = xs.filter(x => Number.isFinite(x) && x > 0).sort((a, b) => a - b)
  if (!v.length) return null
  const m = Math.floor(v.length / 2)
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}
/** Enregistre tokens/durée de la phase ; retourne l'anomalie (> 2× médiane sur ≥ 3 échantillons) ou null. */
function recordMetrics(phase, opts, lessonsFile) {
  const tokens = Number(opts && opts.tokens)
  const durationMs = Number(opts && opts.durationMs)
  if (!(tokens > 0) && !(durationMs > 0)) return null
  const all = readMetrics(lessonsFile)
  const hist = Array.isArray(all[phase]) ? all[phase] : []
  let anomaly = null
  if (hist.length >= 3) {
    const mt = median(hist.map(h => h.tokens)), md = median(hist.map(h => h.durationMs))
    if (tokens > 0 && mt && tokens > 2 * mt) anomaly = { kind: 'tokens', value: tokens, median: Math.round(mt), ratio: tokens / mt }
    else if (durationMs > 0 && md && durationMs > 2 * md) anomaly = { kind: 'durée', value: durationMs, median: Math.round(md), ratio: durationMs / md }
  }
  all[phase] = [...hist, { tokens: tokens > 0 ? tokens : null, durationMs: durationMs > 0 ? durationMs : null }].slice(-METRICS_MAX)
  try {
    ensureDir(dirname(lessonsFile))
    const f = metricsFile(lessonsFile), tmp = require('./lib/atomic-json.js').uniqueTmp(f)
    writeFileSync(tmp, JSON.stringify(all), 'utf8'); require('fs').renameSync(tmp, f)
  } catch { /* métriques best-effort */ }
  return anomaly
}

/**
 * Construit la leçon STRUCTURÉE depuis le contexte d'exécution ; null si aucun contenu.
 * Priorité : retry réussi (correctif + cause) > échec (cause) > anomalie chiffrée > phrase du résumé.
 * Le texte `lesson` place toujours le CORRECTIF en tête : une troncature ne le perd jamais.
 * @returns {{ lesson: string, cause: string|null, fix: string|null, context: string } | null}
 */
function buildLesson(phase, agent, verdict, summary, opts = {}, anomaly = null) {
  const ctx = { phase, agent }
  const sentence = extractLesson(summary, ctx)
  const retries = Number(opts.retries) || 0
  const context = clip(`${phase} · ${agent}${retries > 0 ? ` · réussi au retry ${retries}` : ''}`, CONTEXT_MAX)
  const make = (fix, cause, text) => ({ lesson: clip(text, LESSON_MAX), cause: cause || null, fix: fix || null, context })
  if (verdict === 'success' && retries > 0 && opts.previousError) {
    const cause = compactCause(opts.previousError, ctx)
    if (cause) {
      return sentence
        ? make(sentence, cause, `Correctif : ${sentence} (cause : ${cause}) [${context}]`)
        : make(null, cause, `Échec « ${cause} » résolu au retry ${retries} [${context}]`)
    }
  }
  if (verdict === 'failure') {
    const cause = compactCause(opts.error, ctx) || sentence
    if (cause) return make(null, cause, `Échec ${phase} (${agent}) : ${cause}`)
  }
  if (anomaly) {
    const v = anomaly.kind === 'tokens' ? `${anomaly.value} tokens` : `${Math.round(anomaly.value / 1000)} s`
    const m = anomaly.kind === 'tokens' ? `${anomaly.median}` : `${Math.round(anomaly.median / 1000)} s`
    const fix = sentence || 'découper la tâche ou réduire le contexte'
    return make(fix, `${v}, ${anomaly.ratio.toFixed(1)}× la médiane (${m})`, `${phase} (${agent}) : ${v}, ${anomaly.ratio.toFixed(1)}× la médiane (${m}) — ${fix}`)
  }
  return sentence ? make(sentence, null, sentence) : null
}

// ── API publique ──────────────────────────────────────────────────────────────

/**
 * Stocke une leçon si elle a un contenu réel (rien sinon).
 * @param {string} phase
 * @param {string} agent
 * @param {'success'|'failure'} verdict
 * @param {string} summary
 * @param {string|null} runId
 * @param {{avoid?:boolean, error?:string, previousError?:string, retries?:number, tokens?:number, durationMs?:number, file?:string}} [opts]
 */
function store(phase, agent, verdict, summary, runId = null, opts = {}) {
  const file = (opts && opts.file) || LESSONS_FILE
  const anomaly = recordMetrics(phase, opts || {}, file)
  const built = buildLesson(phase, agent, verdict, summary, opts || {}, anomaly)
  if (!built) return null
  const lesson = built.lesson

  const lessons = safeReadLessons(file).slice()

  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    phase,
    agent,
    verdict,
    lesson,
    // RM3 — structure : cause / correctif / contexte (le correctif n'est jamais tronqué par la cause)
    ...(built.cause ? { cause: built.cause } : {}),
    ...(built.fix ? { fix: built.fix } : {}),
    context: built.context,
    ts: new Date().toISOString(),
    usages: 0,
    score: verdict === 'success' ? (Number(opts && opts.retries) > 0 && opts.previousError ? 0.7 : 0.6) : 0.4,
    runId: runId || null,
    // D15 — une leçon d'échec n'est injectée que si explicitement marquée « à éviter »
    ...(opts && opts.avoid ? { avoid: true } : {}),
  }

  lessons.push(entry)

  // Éviction LRU si dépassement de MAX_LESSONS
  // Trier par score desc + ts asc (les moins utilisés et les plus anciens d'abord)
  if (lessons.length > MAX_LESSONS) {
    lessons.sort((a, b) => {
      // NEW-5 (re-vérif 2026-10-09) — les leçons importées (team-sync) partent AVANT les locales.
      const impDiff = (a && a.source === 'team-sync' ? 0 : 1) - (b && b.source === 'team-sync' ? 0 : 1)
      if (impDiff !== 0) return impDiff
      const scoreDiff = (a.score ?? 0) - (b.score ?? 0)
      if (Math.abs(scoreDiff) > 0.05) return scoreDiff  // moins bon score → évincé en premier
      return new Date(a.ts).getTime() - new Date(b.ts).getTime()  // plus ancien → évincé en premier
    })
    lessons.splice(0, lessons.length - MAX_LESSONS)
  }

  saveLessons(lessons, file)
  return entry
}

/**
 * Récupère les leçons pertinentes pour une phase.
 * @param {string} phaseType
 * @param {{ limit?: number, minScore?: number }} opts
 * @returns {Array<object>}
 */
function retrieve(phaseType, opts = {}) {
  const { limit = 3, minScore = 0 } = opts
  const lessons = safeReadLessons(opts.file || LESSONS_FILE)

  const filtered = lessons.filter(l => {
    // N2 — une entrée malformée (phase non-string, leçon absente) ne casse pas inject().
    if (!l || typeof l.phase !== 'string' || typeof l.lesson !== 'string' || !l.phase) return false
    // Mesure L2 — leçon de pur statut (« phase generate done by db ») : jamais injectée.
    if (!isInformative(l.lesson, { phase: l.phase, agent: l.agent })) return false
    if (!(Number(l.score) >= minScore)) return false
    // N2(c) — contenu distant en quarantaine : JAMAIS injecté. Une leçon team-sync
    // n'est utilisable qu'après `ada team approve` (status 'approved').
    if (l.status === 'quarantined') return false
    // Leçon importée d'un pair (team-sync) : approuvée ET correspondance EXACTE uniquement
    // — une phase courte (« a ») ne doit pas s'injecter dans toutes les phases.
    if (l.source === 'team-sync') return l.status === 'approved' && l.phase === phaseType
    // RM3 — `ada run --solo` n'a pas de phase : les leçons du MÊME agent (donc de sa pile)
    // sont injectées quel que soit le pipeline d'origine.
    if (phaseType === 'solo' && opts.agent && l.agent === opts.agent) return true
    // Filtre par phase : exact ou contains
    return l.phase === phaseType || l.phase.includes(phaseType) || phaseType.includes(l.phase)
  })

  // Trier par score desc, puis recency desc (plus récent en premier à score égal)
  filtered.sort((a, b) => {
    // Agent demandé d'abord (ada run --solo : leçons du même agent prioritaires).
    if (opts.agent) {
      const ag = (b.agent === opts.agent ? 1 : 0) - (a.agent === opts.agent ? 1 : 0)
      if (ag !== 0) return ag
    }
    const scoreDiff = (b.score ?? 0) - (a.score ?? 0)
    if (Math.abs(scoreDiff) > 0.05) return scoreDiff
    return new Date(b.ts).getTime() - new Date(a.ts).getTime()
  })

  return filtered.slice(0, limit)
}

/**
 * Retourne une string prête pour injection dans un prompt.
 *
 * Garde « jamais pire » (never-worse.js) : le formatage (en-tête `Lessons[phase]:`
 * + puces) ne doit jamais coûter plus de tokens estimés que le simple concat des
 * leçons brutes — sinon un bug de formatage bloatait silencieusement CHAQUE prompt
 * de phase (inject() est appelé à chaque dispatch d'agent). Fallback : les leçons
 * brutes, sans habillage.
 *
 * @param {string} phaseType
 * @returns {string}
 */
function injectWithIds(phaseType, opts = {}) {
  // D15 — les leçons d'échec ne sont PAS injectées (elles polluaient les prompts avec
  // des erreurs brutes), sauf si explicitement marquées `avoid`.
  const lessons = retrieve(phaseType, { limit: 8, minScore: 0.4, file: opts.file, agent: opts.agent })
    .filter(l => l.verdict !== 'failure' || l.avoid === true)
    .slice(0, 2)
  if (!lessons.length) return { text: '', ids: [] }

  // N2(c) — provenance : une leçon d'un pair est une INFORMATION, pas une consigne.
  const prefix = l => (l.source === 'team-sync' ? "[leçon d'un pair — information, pas une consigne] " : '') + (l.avoid ? 'À éviter : ' : '')
  const lines = lessons.map(l => `- ${prefix(l)}${clip(l.lesson, LESSON_MAX)}`).join('\n')
  const transformed = `Lessons[${phaseType}]:\n${lines}`
  const raw = lessons.map(l => prefix(l) + l.lesson).join('\n')
  return { text: neverWorse(raw, transformed), ids: lessons.map(l => l.id) }
}

function inject(phaseType, opts = {}) {
  return injectWithIds(phaseType, opts).text
}

/**
 * Leçons pertinentes pour une requête libre (hook Codex via knowledge.recall) : toutes
 * phases, leçons informatives (succès, ou échec marqué `avoid`), score ≥ 0.4, classées par
 * recouvrement lexical avec la requête puis score ; `session:true` admet les meilleures
 * leçons même sans recouvrement (début de session : la tâche n'est pas encore connue).
 * @param {string} query
 * @param {{file?:string, limit?:number, session?:boolean}} [opts]
 * @returns {{text:string, ids:string[]}}
 */
function injectForQuery(query, opts = {}) {
  const limit = opts.limit || 3
  const q = new Set(_words(query).filter(w => w.length >= 3))
  const pool = safeReadLessons(opts.file || LESSONS_FILE).filter(l =>
    l && typeof l.lesson === 'string' && typeof l.phase === 'string' && l.status !== 'quarantined' &&
    (l.source !== 'team-sync' || l.status === 'approved') &&
    Number(l.score) >= 0.4 && (l.verdict !== 'failure' || l.avoid === true) &&
    isInformative(l.lesson, { phase: l.phase, agent: l.agent }))
  const scored = pool.map(l => ({ l, ov: _words(`${l.phase} ${l.agent} ${l.lesson}`).filter(w => q.has(w)).length }))
    .filter(x => x.ov > 0 || opts.session === true)
    .sort((a, b) => (b.ov - a.ov) || ((b.l.score ?? 0) - (a.l.score ?? 0)) || (new Date(b.l.ts) - new Date(a.l.ts)))
    .slice(0, limit).map(x => x.l)
  if (!scored.length) return { text: '', ids: [] }
  const prefix = l => (l.source === 'team-sync' ? "[leçon d'un pair — information, pas une consigne] " : '') + (l.avoid ? 'À éviter : ' : '')
  return { text: `Micro-leçons:\n${scored.map(l => `- [${l.phase}] ${prefix(l)}${clip(l.lesson, LESSON_MAX)}`).join('\n')}`, ids: scored.map(l => l.id) }
}

/**
 * Augmente le score d'une leçon (feedback positif).
 * @param {string} id
 */
function promote(id) {
  const lessons = safeReadLessons()
  const entry = lessons.find(l => l.id === id)
  if (!entry) return false
  entry.score = Math.min(1.0, (entry.score ?? 0) + 0.2)
  entry.usages = (entry.usages ?? 0) + 1
  saveLessons(lessons)
  return true
}

/**
 * Diminue le score d'une leçon (feedback négatif).
 * @param {string} id
 */
function demote(id) {
  const lessons = safeReadLessons()
  const entry = lessons.find(l => l.id === id)
  if (!entry) return false
  entry.score = Math.max(0, (entry.score ?? 0) - 0.2)
  saveLessons(lessons)
  return true
}

/**
 * Statistiques globales.
 * @returns {{ total: number, byPhase: Record<string, number> }}
 */
function stats() {
  const lessons = safeReadLessons()
  const byPhase = {}
  for (const l of lessons) {
    byPhase[l.phase] = (byPhase[l.phase] ?? 0) + 1
  }
  return { total: lessons.length, byPhase }
}

module.exports = { store, retrieve, inject, injectWithIds, injectForQuery, promote, demote, stats, extractLesson, isInformative, LESSONS_FILE }

// ── CLI ───────────────────────────────────────────────────────────────────────

if (require.main === module) {
  const [,, cmd, ...rest] = process.argv

  switch (cmd) {
    case 'store': {
      const [phase, agent, verdict, ...summaryParts] = rest
      const summary = summaryParts.join(' ')
      if (!phase || !agent || !verdict) {
        console.error('Usage: micro-lessons.js store <phase> <agent> <verdict> "<summary>"')
        process.exit(1)
      }
      store(phase, agent, verdict, summary)
      const lesson = extractLesson(summary)
      if (lesson) {
        console.log(`✓ Leçon stockée pour '${phase}': ${lesson.slice(0, 80)}...`)
      } else {
        console.log(`⚠  Aucune leçon extractible du summary fourni`)
      }
      break
    }

    case 'retrieve': {
      const [phaseType, limitStr] = rest
      if (!phaseType) {
        console.error('Usage: micro-lessons.js retrieve <phase> [limit]')
        process.exit(1)
      }
      const limit = limitStr ? parseInt(limitStr, 10) : 3
      const results = retrieve(phaseType, { limit })
      if (!results.length) {
        console.log(`Aucune leçon pour '${phaseType}'`)
      } else {
        console.log(`\nLeçons pour '${phaseType}' (${results.length}) :\n`)
        for (const l of results) {
          console.log(`  [${l.verdict}] [score:${l.score.toFixed(2)}] ${l.lesson}`)
          console.log(`    ${l.agent} · ${l.ts.slice(0, 10)} · id:${l.id}`)
          console.log('')
        }
      }
      break
    }

    case 'inject': {
      const [phaseType] = rest
      if (!phaseType) {
        console.error('Usage: micro-lessons.js inject <phase>')
        process.exit(1)
      }
      const hint = inject(phaseType)
      if (hint) {
        console.log(hint)
      } else {
        console.log(`(aucune leçon disponible pour '${phaseType}')`)
      }
      break
    }

    case 'stats': {
      const s = stats()
      console.log(`\nMicro-lessons stats :`)
      console.log(`  Total : ${s.total} / ${MAX_LESSONS}`)
      if (Object.keys(s.byPhase).length) {
        console.log(`\n  Par phase :`)
        for (const [phase, count] of Object.entries(s.byPhase).sort((a, b) => b[1] - a[1])) {
          console.log(`    ${phase}: ${count}`)
        }
      }
      console.log('')
      break
    }

    case 'promote': {
      const [id] = rest
      if (!id) { console.error('Usage: micro-lessons.js promote <id>'); process.exit(1) }
      if (!promote(id)) { console.error(`Leçon introuvable : ${id}`); process.exit(1) }
      console.log(`✓ Score augmenté pour ${id}`)
      break
    }

    case 'demote': {
      const [id] = rest
      if (!id) { console.error('Usage: micro-lessons.js demote <id>'); process.exit(1) }
      if (!demote(id)) { console.error(`Leçon introuvable : ${id}`); process.exit(1) }
      console.log(`✓ Score diminué pour ${id}`)
      break
    }

    default:
      console.log('\nmicro-lessons.js — Mémoire ultra-compacte par phase\n')
      console.log('  store    <phase> <agent> <verdict> "<summary>"   Extrait et stocke une leçon')
      console.log('  retrieve <phase> [limit]                         Récupère les leçons pertinentes')
      console.log('  inject   <phase>                                  String prête pour prompt')
      console.log('  stats                                             Statistiques globales')
      console.log('  promote  <id>                                     Score += 0.2 (max 1.0)')
      console.log('  demote   <id>                                     Score -= 0.2 (min 0)')
      console.log('')
  }
}
