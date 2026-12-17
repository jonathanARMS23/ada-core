#!/usr/bin/env node
'use strict'

/**
 * .claude/coordinator/knowledge.js — Façade connaissance
 * (plan `docs/PLAN-IMPL-MOTEUR-AGNOSTIQUE-2026-09-11.md` §5, P10)
 *
 * Zéro duplication de stockage : `bank.db` reste l'unique magasin ; cette
 * façade n'est qu'une frontière d'ACCÈS (recall) et d'ÉCRITURE BORNÉE
 * (propose), pensée pour être appelée par un moteur tiers (Codex, etc.),
 * jamais uniquement par Claude Code.
 *
 * Deux règles non négociables (risque §6, sévérité Moyenne) :
 *  1. `recall()` ne bypasse JAMAIS le gate d'injection (`_applyInjectionGate`,
 *     interne à bank.js) — aucun paramètre exposé ici ne l'atteint ou ne le
 *     désactive. Le seul bypass existant (`ADA_INJECTION_GATE=off`) est une
 *     variable d'environnement globale à bank.js, hors périmètre de cette
 *     façade : on n'y touche pas et on ne la relaie pas depuis `opts`.
 *  2. `propose()` ne PROMEUT jamais une convention active : elle appelle
 *     UNIQUEMENT `bank.storeCandidate` (file candidats, invisible à
 *     l'injection tant qu'un humain n'a pas promu via `ada knowledge promote
 *     <id>`). `bank.storeConvention` n'est JAMAIS appelé depuis ce fichier.
 */

const fs = require('fs')
const path = require('path')
const bank = require('./bank.js')

// ── Identité projet ───────────────────────────────────────────────────────────
//
// Chaîne actuelle de bank.js (interne, store()) :
//   opts.project || process.env.AI_DEV_PROJECT || detectProject()
// (dérivée du cwd / package.json — donc DIFFÉRENTE par worktree/moteur).
//
// La façade la remplace, pour tout appelant recall()/propose(), par :
//   opts.projectId || lireADAProjectJson() || process.env.ADA_PROJECT_ID ||
//   process.env.AI_DEV_PROJECT || bank.detectProject()
//
// Conséquence voulue : deux moteurs, deux cwd, deux worktrees → le même
// `.ada/project.json` (versionné, indépendant du cwd) → le même `projectId`
// → la même mémoire. Aucun profil Claude n'entre dans la clé.

/**
 * Chemin résolu de `.ada/project.json` à la racine du dépôt.
 *
 * Ce fichier vit dans `.claude/coordinator/` : la racine du dépôt est donc
 * DEUX niveaux plus haut (`coordinator` → `.claude` → racine) — même
 * principe que `resolveEnginesConfigPath()`
 * (`ada-api-nest/src/config/engines.config.ts`, trois niveaux dans ce cas
 * car ce fichier-là vit plus profond : `config` → `src` → `ada-api-nest` →
 * racine). Profondeur vérifiée ici, pas supposée.
 *
 * @returns {string}
 */
function resolveProjectFilePath() {
  return path.join(__dirname, '..', '..', '.ada', 'project.json')
}

/**
 * Lecture défensive d'un fichier `project.json` arbitraire — extrait en
 * fonction pure (chemin en paramètre) pour être testable sans dépendre du
 * vrai `.ada/project.json` du dépôt ni de `__dirname`. Fichier absent,
 * illisible, JSON invalide, ou `projectId` absent/vide → `null` (jamais un
 * throw) — même posture que `loadEnginesConfig()` (P5).
 *
 * @param {string} filePath
 * @returns {string|null}
 */
function _readProjectIdFromFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const projectId = raw && typeof raw.projectId === 'string' ? raw.projectId.trim() : ''
    return projectId || null
  } catch {
    return null
  }
}

/**
 * Candidats de `.ada/project.json`, par ordre de priorité (D18/L12) :
 *   1. projet courant : `.ada/project.json` en remontant depuis `opts.cwd` (ou `process.cwd()`) ;
 *   2. profil actif : `$CLAUDE_CONFIG_DIR/.ada/project.json` ;
 *   3. installation : `.ada/project.json` voisin de ce coordinateur (dépôt source).
 * Le premier qui donne un `projectId` valide gagne.
 * @param {{cwd?:string, env?:object}} [o]
 * @returns {string[]}
 */
function projectFileCandidates(o = {}) {
  const env = o.env || process.env
  const out = []
  let dir = path.resolve(o.cwd || process.cwd())
  for (let i = 0; i < 64; i++) {
    out.push(path.join(dir, '.ada', 'project.json'))
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  if (env.CLAUDE_CONFIG_DIR) out.push(path.join(env.CLAUDE_CONFIG_DIR, '.ada', 'project.json'))
  out.push(resolveProjectFilePath())
  return out
}

/**
 * Lecture défensive de `.ada/project.json` selon l'ordre de `projectFileCandidates`.
 * @param {{cwd?:string, env?:object}} [o]
 * @returns {string|null}
 */
function lireADAProjectJson(o) {
  for (const f of projectFileCandidates(o)) {
    const id = _readProjectIdFromFile(f)
    if (id) return id
  }
  return null
}

/**
 * Résout le `projectId` effectif pour un appel recall()/propose().
 * @param {{ projectId?: string }} [opts]
 * @returns {string}
 */
function _resolveProjectId(opts) {
  return (
    (opts && opts.projectId) ||
    lireADAProjectJson({ cwd: opts && opts.cwd }) ||
    process.env.ADA_PROJECT_ID ||
    process.env.AI_DEV_PROJECT ||
    bank.detectProject()
  )
}

// ── recall ────────────────────────────────────────────────────────────────────

/**
 * Dérive `kind` depuis les tags d'une trajectoire — cohérent avec
 * `CONVENTION_TAG`/`isConv` de bank.js (tag `'convention'` ⇒ convention,
 * sinon leçon).
 * @param {{ tags?: string[] }} t
 * @returns {'convention'|'lesson'}
 */
function _kindOf(t) {
  return Array.isArray(t.tags) && t.tags.includes('convention') ? 'convention' : 'lesson'
}

/**
 * recall — lecture. Voie sémantique (Ollama) puis TF-IDF ; dégradation
 * TOUJOURS remontée (jamais un fallback silencieux), via `bank.buildRecallBlockAsync`.
 *
 * `items` est construit par un SECOND appel de lecture (`bank.retrieveAsync`,
 * même query/limit) plutôt que par extraction depuis `buildRecallBlockAsync` :
 * ce dernier ne retourne que `{block, degraded}` et fusionne en interne
 * conventions + résultats + gate. Dupliquer cet appel évite de dupliquer la
 * logique de gating/fusion (source unique de vérité : bank.js) — le coût est
 * un second passage de CALCUL (pas de duplication de STOCKAGE), jugé
 * acceptable pour la taille actuelle du bank (cf. commentaires ROI de
 * bank.js). `items` ne contient jamais le texte (`summary`) des trajectoires :
 * ce n'est donc pas un chemin de contournement du gate d'injection, qui ne
 * protège que le CONTENU injecté dans `block`.
 *
 * Mesure L2 (2026-10-09) — options additives :
 *  - `readOnly`     : aucune écriture dans bank.db (usage_count, meta) — hook de session ;
 *  - `session`      : début de session (tâche inconnue) ⇒ TOUTES les conventions applicables
 *                     (globales ET de domaine, projet + profil), sans gate de contenu ;
 *  - `microLessons` : ajoute les micro-leçons pertinentes (lessons.json du coordinateur).
 *
 * @param {string} query
 * @param {{ projectId?: string, engine?: string, limit?: number, readOnly?: boolean, session?: boolean, microLessons?: boolean }} [opts]
 * @returns {Promise<{ block: string, degraded: boolean, projectId: string, items: Array<{id: string, kind: 'convention'|'lesson', score: number|null}>, lessonIds?: string[] }>}
 */
async function recall(query, opts = {}) {
  const limit = opts.limit || 6
  const projectId = _resolveProjectId(opts)
  const readOnly = opts.readOnly === true

  // Voie de lecture principale — gate d'injection appliqué EN INTERNE par
  // bank.js, non contournable depuis cette façade (aucun paramètre relayé
  // ici ne l'atteint).
  let block = ''
  let degraded = true
  try {
    const res = await bank.buildRecallBlockAsync(query, { limit, project: projectId, readOnly, allConventions: opts.session === true })
    block = res && typeof res.block === 'string' ? res.block : ''
    degraded = !!(res && res.degraded)
  } catch {
    // Dégradation défensive : ne jamais throw depuis recall() vers un moteur
    // tiers appelant. `degraded:true` reste le signal honnête ici.
    block = ''
    degraded = true
  }

  let items = []
  try {
    const results = (await bank.retrieveAsync(query, { limit, project: projectId, readOnly })) || []
    items = results.map((t) => ({
      id: t.id,
      kind: _kindOf(t),
      score: typeof t._score === 'number' ? t._score : null,
    }))
  } catch {
    items = []
  }

  // Micro-leçons (défaut 6) : même façade, fichier du coordinateur qui porte cette façade.
  let lessonIds = []
  if (opts.microLessons === true) {
    try {
      const ml = require('./micro-lessons.js')
      const inj = ml.injectForQuery(query, { file: path.join(__dirname, 'lessons.json'), session: opts.session === true })
      if (inj.text) {
        block = block ? `${block}\n${inj.text}` : `[CONNAISSANCE PROJET — ReasoningBank]\n${inj.text}`
        lessonIds = inj.ids
      }
    } catch { /* micro-leçons best-effort */ }
  }

  return { block, degraded, projectId, items, lessonIds }
}

// ── propose ───────────────────────────────────────────────────────────────────

/**
 * propose — écriture bornée. Un moteur PROPOSE, il ne promeut jamais :
 * seul `bank.storeCandidate` est appelé (file candidats, phase
 * `convention-candidate` ≠ `convention` — EXCLUE du boost et de
 * `buildRecallBlock(Async)` tant qu'un humain n'a pas promu via
 * `ada knowledge promote <id>`). `bank.storeConvention` n'est JAMAIS appelé
 * depuis cette fonction.
 *
 * Traduction de `{id, skipped}` (bank.storeCandidate) vers
 * `{id, status, warnings}` :
 *  - texte vide/invalide (après trim) → validé ICI avant tout appel à
 *    `storeCandidate`, `status:'rejected'` + warning explicite (on ne laisse
 *    pas `storeCandidate` retourner un `{id:null,skipped:true}` ambigu entre
 *    « vide » et « doublon »).
 *  - `storeCandidate` lève une erreur AIDefence `e.type === 'INJECTION'` →
 *    catch, `status:'rejected'` + warning (jamais un throw qui remonte au
 *    moteur tiers appelant).
 *  - `skipped:true` (candidat ou convention active déjà identique) →
 *    `status:'duplicate'`.
 *  - `skipped:false` → `status:'candidate'`.
 *
 * `warnings` est toujours un tableau (jamais `undefined`).
 *
 * @param {string} text
 * @param {{ projectId?: string, engine?: string, attemptId?: string, evidence?: unknown }} [opts]
 * @returns {{ id: string|null, status: 'candidate'|'duplicate'|'rejected', warnings: string[] }}
 */
function propose(text, opts = {}) {
  const projectId = _resolveProjectId(opts)
  const summary = String(text || '').trim()
  const warnings = []

  if (!summary) {
    warnings.push('texte vide — proposition rejetée')
    return { id: null, status: 'rejected', warnings }
  }

  // Traçabilité moteur/tentative — purement informatif (tags), n'influence
  // ni le gate d'injection ni la phase de stockage (toujours candidate).
  const tags = []
  if (opts.engine) tags.push(`engine:${opts.engine}`)
  if (opts.attemptId) tags.push(`attempt:${opts.attemptId}`)

  try {
    const { id, skipped } = bank.storeCandidate(summary, { project: projectId, tags })
    return { id, status: skipped ? 'duplicate' : 'candidate', warnings }
  } catch (e) {
    if (e && e.type === 'INJECTION') {
      warnings.push('texte rejeté par AIDefence (détection d\'injection)')
      return { id: null, status: 'rejected', warnings }
    }
    throw e // erreur inattendue (hors contrat) : ne pas l'avaler silencieusement
  }
}

module.exports = {
  recall,
  propose,
  // Exposés pour les tests (identité projet, cf. knowledge-facade.test.js)
  lireADAProjectJson,
  resolveProjectFilePath,
  projectFileCandidates,
  _readProjectIdFromFile,
}
