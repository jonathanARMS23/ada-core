'use strict'
/**
 * coordinator/pipeline-policy.js — politique de LANCEMENT des pipelines (décision D-1,
 * docs/SUIVI-ADA.md §5, appliquée le 2026-10-09 ; ADR-033).
 *
 * SOURCE UNIQUE partagée par le noyau (`ada run`, task-classifier.js) et l'API Nest
 * (`POST /tasks` en mode auto, `POST /tasks/classify` — chargée depuis le coordinator du
 * profil, même mécanisme que task-classifier.js). Fonctions pures, zéro I/O.
 *
 * Mesure finale L3 (T1, 2026-10-09) : sur une tâche 3 couches, le pipeline par défaut a
 * obtenu C 89,2 (solo) vs D 29,2 (pipeline), 0/5 essais gagnés, coût ×1,85. La
 * décomposition d'une tâche qui PRODUIT du code n'améliore pas la qualité : le défaut est
 * donc un seul agent ; le pipeline de code reste disponible sur demande explicite.
 *
 * Deux classes, chaque pipeline de pipelines.json est classé EXPLICITEMENT (test dédié) :
 *  - `code`    : la valeur attendue est le code produit → jamais lancé par défaut ; le
 *                classifieur le SUGGÈRE (`suggestedPipeline`), `--pipeline <nom>` le lance ;
 *  - `control` : la valeur est un CONTRÔLE (snapshot + approbation humaine, safety check
 *                avec mandat, garde « base cible » d'un effet de bord sur base, revue / audit)
 *                → lancé automatiquement quand le classifieur le choisit.
 * Un pipeline inconnu est traité comme du code (jamais lancé automatiquement).
 */

/** @type {Readonly<Record<string, 'code'|'control'>>} */
const PIPELINE_KINDS = Object.freeze({
  // ── Génération de code : solo par défaut, pipeline sur demande ──
  feature: 'code',
  test: 'code',
  'saas-bootstrap': 'code',
  'api-design': 'code',
  'bug-fix': 'code',
  hotfix: 'code',
  mobile: 'code',
  // ── Contrôle : lancés automatiquement ──
  // Règle (test dédié) : tout pipeline dont une phase à effet de bord est confiée à l'agent `db`
  // est de contrôle — une tâche qui touche une base garde la garde « base cible » (RM1,
  // TARGET_DATABASE_REQUIRED, jamais la DATABASE_URL/PG* de l'API), jamais dégradée en solo.
  'db-migrate': 'control',     // phase `apply` à effet de bord sur la base cible
  'data-migration': 'control', // snapshot pris par le noyau + compensation soumise à approbation
  migration: 'control',        // safety check (mandat de revue) AVANT l'application
  review: 'control',           // diff en lecture seule + revue sous mandat
  'security-audit': 'control', // audit sous mandat
  'perf-audit': 'control',     // audit (profilage) puis validation
})

/** Pipelines lancés automatiquement quand le classifieur les choisit (constante unique). */
const AUTO_LAUNCH_PIPELINES = Object.freeze(Object.keys(PIPELINE_KINDS).filter(k => PIPELINE_KINDS[k] === 'control'))

/** @param {string|null|undefined} name @returns {'code'|'control'} */
function pipelineKind(name) {
  return (typeof name === 'string' && PIPELINE_KINDS[name]) || 'code'
}

/** @param {string|null|undefined} name */
function isAutoLaunchPipeline(name) {
  return typeof name === 'string' && AUTO_LAUNCH_PIPELINES.includes(name)
}

/**
 * Décision de lancement PAR DÉFAUT (sans choix explicite de l'utilisateur) à partir d'une
 * classification `{ mode, pipeline }`.
 * @param {{ mode?: string, pipeline?: string|null }} classification
 * @returns {{ launch: 'solo'|'pipeline', pipeline: string|null, suggestedPipeline: string|null, pipelineKind: 'code'|'control'|null }}
 */
function defaultLaunch(classification) {
  const c = classification || {}
  const suggested = c.mode === 'pipeline' && typeof c.pipeline === 'string' && c.pipeline ? c.pipeline : null
  if (!suggested) return { launch: 'solo', pipeline: null, suggestedPipeline: null, pipelineKind: null }
  const kind = pipelineKind(suggested)
  return kind === 'control'
    ? { launch: 'pipeline', pipeline: suggested, suggestedPipeline: suggested, pipelineKind: kind }
    : { launch: 'solo', pipeline: null, suggestedPipeline: suggested, pipelineKind: kind }
}

/** Message affiché quand un pipeline de code est suggéré mais NON lancé. */
function suggestionText(pipeline) {
  return `un pipeline ${pipeline} existe, --pipeline ${pipeline} pour l'utiliser (non lancé par défaut : décision D-1, ADR-033)`
}

module.exports = { PIPELINE_KINDS, AUTO_LAUNCH_PIPELINES, pipelineKind, isAutoLaunchPipeline, defaultLaunch, suggestionText }
