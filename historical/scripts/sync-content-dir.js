#!/usr/bin/env node
'use strict'
/**
 * scripts/sync-content-dir.js — Sync par CHECKSUM d'un sous-arbre livré (ADR-024)
 *
 * Remplace le mode `merge` de install.sh (`rsync --update`, basé sur le mtime)
 * pour `agents/ skills/ teams/` et `coordinator/pipelines.json`.
 *
 * Pourquoi le mtime ne pouvait pas marcher (E2-7) : le zip de release est
 * fabriqué par `zip -r` sur un checkout GitHub Actions frais
 * (`.github/workflows/release.yml`) — tous les fichiers de la livraison ont donc
 * un mtime égal à l'instant du build, jamais leur date de commit. Après
 * décompression, TOUT paraît plus récent que le profil du client : `--update`
 * écrasait alors ses personnalisations. La seule comparaison fiable est le
 * contenu, donc le checksum.
 *
 * Principe (fusion 3-way dégradée à 3 hashs, sans jamais stocker de copie) :
 *   nouveau  = hash livré, lu dans `.claude/.ada-manifest.json`
 *   base     = hash livré à la sync précédente, lu dans
 *              `<profil>/.ada-manifest.applied.json`
 *   actuel   = hash du fichier réellement présent dans le profil
 *
 *   actuel absent                       → NOUVEAU FICHIER   → copier
 *   actuel == nouveau                   → DÉJÀ À JOUR       → ne rien faire
 *   actuel == base                      → NON MODIFIÉ       → copier (mise à jour)
 *   actuel != base (ou base inconnue)    → PERSONNALISÉ      → NE PAS écraser, signaler
 *
 *   présent dans base, absent du nouveau (fichier déprécié côté source) :
 *     actuel == base                    → jamais modifié    → supprimer
 *     actuel != base                    → personnalisé      → conserver, signaler
 *
 * Propriété de sûreté centrale : un fichier absent du manifeste ET absent du
 * manifeste appliqué n'est JAMAIS touché — ni copié, ni supprimé. Tout l'état
 * runtime du client (`memory-*.json`, `lessons.json`, `audit.log`, sessions
 * `teams/session-<id>/`) est donc protégé structurellement, sans liste
 * d'exclusions à maintenir.
 *
 * Premier passage sur un profil déjà installé (pas de manifeste appliqué) :
 * `base` est inconnue partout, donc tout fichier divergent est classé
 * PERSONNALISÉ et conservé. C'est volontairement conservateur : on préfère ne
 * pas mettre à jour un fichier plutôt que d'écraser une modification client
 * qu'on ne peut pas distinguer d'une dérive de version. La sync suivante,
 * elle, dispose d'une base fiable.
 *
 * Usage :
 *   node scripts/sync-content-dir.js --mode content \
 *     --src <.claude source> --dst <profil> --prefix agents \
 *     --manifest <.ada-manifest.json> [--applied <.ada-manifest.applied.json>] \
 *     [--report <fichier>] [--dry-run] [--quiet]
 *
 *   node scripts/sync-content-dir.js --mode prune ...   # dirs système
 */

const { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, chmodSync, appendFileSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { createHash } = require('node:crypto')

const { matchesPrefix } = require('./manifest-files-for')

/** Étiquettes des décisions — stables, utilisées par les tests et le rapport. */
const ACTION = {
  NEW: 'new',
  UPDATE: 'update',
  UP_TO_DATE: 'up-to-date',
  CUSTOMIZED: 'customized',
  REMOVE: 'remove',
  DEPRECATED_CUSTOMIZED: 'deprecated-customized',
  ALREADY_GONE: 'already-gone',
  STATE_KEPT: 'state-kept',
}

/**
 * Fichiers d'ÉTAT runtime (chemins relatifs à `.claude/`) : JAMAIS supprimés par une sync, même
 * s'ils figurent dans un ancien manifeste appliqué puis ont disparu du manifeste courant (cas réel :
 * engine-registry-state.json, witness-history.jsonl, flywheel-baseline.json, livrés puis gitignorés).
 * Couvre MANIFEST_MUTABLE (install.sh / install.ps1 — vérifié par test) et l'état gitignoré connu.
 * Limité à la racine de coordinator/ (+ quelques fichiers nommés) : les fixtures de tests/ restent hors champ.
 * Plafond : liste de motifs à tenir à jour quand un nouveau fichier d'état apparaît.
 */
const STATE_PATTERNS = [
  /^coordinator\/pipelines\.json$/,
  /^coordinator\/[^/]+\.(jsonl|ndjson)$/,
  /^coordinator\/[^/]+-state\.json$/,
  /^coordinator\/bank\.db(-[^/]*)?$/,
  /^coordinator\/(memory-[^/]+|lessons[^/]*|bank-hnsw|bank-index|flywheel-baseline|witness-fixes|agent-audit-baseline)\.json$/,
  /^coordinator\/[^/]+\.json\.bak$/,
  /^coordinator\/[^/]+\.corrupt-[^/]*$/,
  /^events\.ndjson$/,
  /^benchmarks\/(results\.json|\.pending\.json|v2\/results-v2\.json)$/,
]

/** @param {string} rel */
function isStatePath(rel) {
  return STATE_PATTERNS.some((re) => re.test(rel))
}

/**
 * sha256 hexadécimal du contenu d'un fichier, ou null si absent/illisible.
 * @param {string} absPath
 * @returns {string|null}
 */
function hashFile(absPath) {
  try {
    return createHash('sha256').update(readFileSync(absPath)).digest('hex')
  } catch {
    return null
  }
}

/**
 * Extrait la table `files` d'un manifeste chargé (tolère null/undefined).
 * @param {object|null|undefined} manifest
 * @returns {Record<string,string>}
 */
function filesOf(manifest) {
  return (manifest && typeof manifest.files === 'object' && manifest.files) || {}
}

/**
 * Charge un manifeste JSON, ou renvoie null s'il est absent/illisible.
 *
 * Un manifeste appliqué illisible est traité comme absent (et non comme une
 * erreur fatale) : le pire cas est alors le comportement conservateur du premier
 * passage — aucune perte de données.
 *
 * @param {string|null|undefined} path
 * @returns {object|null}
 */
function loadJsonOrNull(path) {
  if (!path || !existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * DÉCISION PURE — aucun accès disque, entièrement testable.
 *
 * @param {{
 *   prefix: string,
 *   manifest: object|null,
 *   applied: object|null,
 *   currentHashes: Record<string, string|null>
 * }} input
 * @returns {{
 *   copy: Array<{path: string, reason: string}>,
 *   upToDate: string[],
 *   customized: string[],
 *   remove: string[],
 *   deprecatedCustomized: string[],
 *   alreadyGone: string[],
 *   decisions: Record<string, string>
 * }}
 */
function planContentSync(input) {
  const { prefix } = input
  const next = filesOf(input.manifest)
  const base = filesOf(input.applied)
  const hasBaseManifest = input.applied != null
  const current = input.currentHashes || {}

  const nextPaths = Object.keys(next).filter((p) => matchesPrefix(p, prefix))
  const basePaths = Object.keys(base).filter((p) => matchesPrefix(p, prefix))

  const plan = {
    copy: [],
    upToDate: [],
    customized: [],
    remove: [],
    deprecatedCustomized: [],
    alreadyGone: [],
    stateKept: [],
    decisions: {},
  }

  for (const path of nextPaths.sort()) {
    const cur = current[path] ?? null
    const baseHash = hasBaseManifest && path in base ? base[path] : null

    let action
    if (cur === null) action = ACTION.NEW
    else if (cur === next[path]) action = ACTION.UP_TO_DATE
    else if (baseHash !== null && cur === baseHash) action = ACTION.UPDATE
    else action = ACTION.CUSTOMIZED

    plan.decisions[path] = action
    if (action === ACTION.NEW || action === ACTION.UPDATE) plan.copy.push({ path, reason: action })
    else if (action === ACTION.UP_TO_DATE) plan.upToDate.push(path)
    else plan.customized.push(path)
  }

  // Fichiers dépréciés : livrés autrefois, absents du manifeste courant.
  for (const path of basePaths.sort()) {
    if (path in next) continue
    const cur = current[path] ?? null

    let action
    if (cur === null) action = ACTION.ALREADY_GONE
    else if (isStatePath(path)) action = ACTION.STATE_KEPT
    else if (cur === base[path]) action = ACTION.REMOVE
    else action = ACTION.DEPRECATED_CUSTOMIZED

    plan.decisions[path] = action
    if (action === ACTION.REMOVE) plan.remove.push(path)
    else if (action === ACTION.DEPRECATED_CUSTOMIZED) plan.deprecatedCustomized.push(path)
    else if (action === ACTION.STATE_KEPT) plan.stateKept.push(path)
    else plan.alreadyGone.push(path)
  }

  return plan
}

/**
 * DÉCISION PURE — retrait des fichiers dépréciés d'un dir SYSTÈME.
 *
 * Les dirs système (`coordinator hooks workers tests bin docs scripts
 * plugins-examples lib commands`) sont du code ADA en mode `replace` : la copie
 * est faite par `rsync --files-from` (inconditionnelle), et cette fonction ne
 * gère que le retrait. Un fichier retiré de la source doit disparaître du profil
 * (E3-4 : sinon du code mort s'accumule indéfiniment — et comme le profil EST
 * le runtime, ce code mort est chargeable).
 *
 * Le retrait est INCONDITIONNEL pour ces dirs, contrairement au mode `content` :
 * puisqu'on écrase déjà toute modification client sur un fichier système
 * existant, épargner un fichier système déprécié parce qu'il a été modifié
 * serait incohérent. En revanche il est strictement borné aux fichiers présents
 * dans le manifeste APPLIQUÉ : un fichier qu'ADA n'a jamais livré ne peut pas
 * être supprimé par cette fonction.
 *
 * Conséquence assumée : sur un profil déjà installé sans manifeste appliqué, le
 * premier passage ne retire rien (aucune base de référence). Le nettoyage a lieu
 * à la mise à jour suivante. On préfère ce retard à une suppression devinée.
 *
 * @param {{prefix: string, manifest: object|null, applied: object|null, currentHashes: Record<string,string|null>}} input
 * Exception : un fichier d'ÉTAT (isStatePath) n'est jamais retiré, même livré par l'ancien manifeste.
 *
 * @returns {{remove: string[], alreadyGone: string[], stateKept: string[], decisions: Record<string,string>}}
 */
function planSystemPrune(input) {
  const { prefix } = input
  const next = filesOf(input.manifest)
  const base = filesOf(input.applied)
  const current = input.currentHashes || {}

  const out = { remove: [], alreadyGone: [], stateKept: [], decisions: {} }
  if (input.applied == null) return out

  for (const path of Object.keys(base).filter((p) => matchesPrefix(p, prefix)).sort()) {
    if (path in next) continue
    let action
    if ((current[path] ?? null) === null) action = ACTION.ALREADY_GONE
    else if (isStatePath(path)) action = ACTION.STATE_KEPT
    else action = ACTION.REMOVE
    out.decisions[path] = action
    if (action === ACTION.REMOVE) out.remove.push(path)
    else if (action === ACTION.STATE_KEPT) out.stateKept.push(path)
    else out.alreadyGone.push(path)
  }
  return out
}

/**
 * Collecte les hashs actuels dans le profil pour un ensemble de chemins.
 * Partie IMPURE, isolée de la décision.
 *
 * @param {string} dstRoot racine du profil
 * @param {string[]} paths chemins relatifs à `.claude/`
 * @returns {Record<string, string|null>}
 */
function collectCurrentHashes(dstRoot, paths) {
  /** @type {Record<string, string|null>} */
  const out = {}
  for (const p of paths) out[p] = hashFile(join(dstRoot, p))
  return out
}

/**
 * Union des chemins concernés par un sync (nouveau manifeste + manifeste
 * appliqué), restreinte au préfixe.
 * @param {object|null} manifest
 * @param {object|null} applied
 * @param {string} prefix
 * @returns {string[]}
 */
function relevantPaths(manifest, applied, prefix) {
  const set = new Set([...Object.keys(filesOf(manifest)), ...Object.keys(filesOf(applied))])
  return [...set].filter((p) => matchesPrefix(p, prefix)).sort()
}

/**
 * Exécution IMPURE d'un plan : copies et suppressions.
 * @param {{copy?: Array<{path:string}>, remove?: string[]}} plan
 * @param {{srcRoot: string, dstRoot: string, dryRun?: boolean}} opts
 * @returns {{copied: number, removed: number, errors: Array<{path: string, error: string}>}}
 */
function applyPlan(plan, opts) {
  const { srcRoot, dstRoot, dryRun = false } = opts
  const res = { copied: 0, removed: 0, errors: [] }

  for (const entry of plan.copy || []) {
    const rel = entry.path
    const src = join(srcRoot, rel)
    const dst = join(dstRoot, rel)
    try {
      if (!dryRun) {
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
        // copyFileSync sur un fichier existant conserve le mode de la
        // destination : on réaligne explicitement (bits d'exécution des
        // scripts livrés).
        chmodSync(dst, statSync(src).mode & 0o777)
      }
      res.copied++
    } catch (e) {
      res.errors.push({ path: rel, error: e.message })
    }
  }

  for (const rel of plan.remove || []) {
    try {
      if (!dryRun) rmSync(join(dstRoot, rel), { force: true })
      res.removed++
    } catch (e) {
      res.errors.push({ path: rel, error: e.message })
    }
  }

  return res
}

// ── CLI ────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = {
    mode: 'content',
    src: null,
    dst: null,
    prefix: null,
    manifest: null,
    applied: null,
    report: null,
    reportTag: '',
    label: null,
    dryRun: false,
    quiet: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--mode') out.mode = argv[++i]
    else if (a === '--src') out.src = argv[++i]
    else if (a === '--dst') out.dst = argv[++i]
    else if (a === '--prefix') out.prefix = argv[++i]
    else if (a === '--manifest') out.manifest = argv[++i]
    else if (a === '--applied') out.applied = argv[++i]
    else if (a === '--report') out.report = argv[++i]
    else if (a === '--report-tag') out.reportTag = argv[++i]
    else if (a === '--label') out.label = argv[++i]
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--quiet') out.quiet = true
    else throw new Error(`Option inconnue : ${a}`)
  }
  if (!out.manifest) throw new Error('--manifest requis')
  if (!out.prefix) throw new Error('--prefix requis')
  if (!out.dst) throw new Error('--dst requis')
  if (out.mode === 'content' && !out.src) throw new Error('--src requis en mode content')
  if (out.mode !== 'content' && out.mode !== 'prune') throw new Error(`--mode invalide : ${out.mode}`)
  return out
}

function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (e) {
    console.error(`✗ ${e.message}`)
    return 2
  }

  const manifest = loadJsonOrNull(args.manifest)
  if (manifest == null) {
    console.error(`✗ Manifeste illisible ou absent : ${args.manifest}`)
    return 1
  }
  const applied = loadJsonOrNull(args.applied)

  const paths = relevantPaths(manifest, applied, args.prefix)
  const currentHashes = collectCurrentHashes(args.dst, paths)
  const input = { prefix: args.prefix, manifest, applied, currentHashes }

  const plan = args.mode === 'content' ? planContentSync(input) : planSystemPrune(input)
  const res = applyPlan(plan, { srcRoot: args.src, dstRoot: args.dst, dryRun: args.dryRun })

  const label = args.label ?? args.prefix
  const customized = plan.customized || []
  const deprecatedCustomized = plan.deprecatedCustomized || []

  // Rapport machine (TSV : tag, nature, chemin) consommé par install.sh pour le
  // récapitulatif de fin d'installation.
  if (args.report && (customized.length || deprecatedCustomized.length)) {
    const tag = args.reportTag || ''
    const lines = [
      ...customized.map((p) => `${tag}\tpersonnalise\t${p}`),
      ...deprecatedCustomized.map((p) => `${tag}\tdeprecie-personnalise\t${p}`),
    ]
    try {
      appendFileSync(args.report, lines.join('\n') + '\n')
    } catch {
      /* le rapport est un confort d'affichage, jamais bloquant */
    }
  }

  if (!args.quiet) {
    const dry = args.dryRun ? ' [dry-run]' : ''
    if (args.mode === 'prune') {
      // Le mode prune ne copie rien : silencieux quand il n'y a rien à retirer,
      // pour ne pas noyer la sortie d'install avec 10 lignes « 0 retiré ».
      const bits = []
      if (res.removed) bits.push(`${res.removed} fichier(s) déprécié(s) retiré(s)`)
      if (plan.stateKept.length) bits.push(`${plan.stateKept.length} fichier(s) d'état conservé(s)`)
      if (deprecatedCustomized.length) {
        bits.push(`${deprecatedCustomized.length} déprécié(s) mais personnalisé(s) — conservé(s)`)
      }
      if (bits.length) console.log(`${label} : ${bits.join(' · ')}${dry}`)
    } else {
      const bits = [`${res.copied} copié(s)`]
      if (plan.upToDate && plan.upToDate.length) bits.push(`${plan.upToDate.length} à jour`)
      if (customized.length) bits.push(`${customized.length} personnalisé(s) préservé(s)`)
      if (res.removed) bits.push(`${res.removed} déprécié(s) retiré(s)`)
      if (plan.stateKept.length) bits.push(`${plan.stateKept.length} fichier(s) d'état conservé(s)`)
      if (deprecatedCustomized.length) {
        bits.push(`${deprecatedCustomized.length} déprécié(s) mais personnalisé(s) — conservé(s)`)
      }
      console.log(`${label} : ${bits.join(' · ')}${dry}`)
    }
  }

  if (res.errors.length) {
    for (const e of res.errors.slice(0, 10)) console.error(`  ✗ ${e.path} : ${e.error}`)
    return 1
  }
  return 0
}

module.exports = {
  ACTION,
  STATE_PATTERNS,
  isStatePath,
  hashFile,
  filesOf,
  loadJsonOrNull,
  planContentSync,
  planSystemPrune,
  collectCurrentHashes,
  relevantPaths,
  applyPlan,
  parseArgs,
  main,
}

if (require.main === module) process.exit(main(process.argv.slice(2)))
