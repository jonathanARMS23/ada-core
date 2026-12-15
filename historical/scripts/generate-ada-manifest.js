#!/usr/bin/env node
'use strict'
/**
 * scripts/generate-ada-manifest.js — Manifeste de livraison ADA (ADR-024)
 *
 * Produit `.claude/.ada-manifest.json` : la liste exhaustive des fichiers qui
 * APPARTIENNENT à ADA, avec le sha256 de la version livrée.
 *
 * Pourquoi un manifeste plutôt qu'une denylist ?
 *  - E2-1 : la denylist énumérée à la main dans install.sh avait déjà raté
 *    5 familles de fichiers d'état runtime (memory-semantic.json, lessons.json,
 *    audit.log, coordinator/logs/, sessions d'équipe). Une allowlist dérivée de
 *    `git ls-files` inverse la charge de la preuve : « si ce n'est pas tracké,
 *    ADA n'y touche jamais, dans aucun sens ».
 *  - E2-7 / E3-1 : le zip de release est fabriqué par `zip -r` sur un checkout
 *    GitHub Actions frais (.github/workflows/release.yml) — tous les fichiers y
 *    ont un mtime quasi identique (l'instant du build), pas leur date de commit.
 *    Toute comparaison source↔profil doit donc se faire par CHECKSUM, jamais
 *    par mtime (le mode `rsync --update` était faux par construction).
 *
 * Contrat des chemins : les clés de `files` sont relatives à `.claude/`
 * (`coordinator/bench-v2.js`, pas `.claude/coordinator/bench-v2.js`), pour être
 * utilisables directement comme `--files-from` avec `.claude/` comme source.
 *
 * Usage :
 *   node scripts/generate-ada-manifest.js                    # écrit .claude/.ada-manifest.json
 *   node scripts/generate-ada-manifest.js --date <iso>        # date figée (tests, CI reproductible)
 *   node scripts/generate-ada-manifest.js --root <repo>       # autre racine de dépôt
 *   node scripts/generate-ada-manifest.js --out <fichier>     # autre destination
 *   node scripts/generate-ada-manifest.js --check             # vérifie sans écrire (CI release) ; échoue aussi si des fichiers sous .claude/ ne sont ni suivis ni ignorés (à `git add` AVANT de générer)
 *   node scripts/generate-ada-manifest.js --allow-missing      # tolère un index git désynchronisé
 */

const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

/** Préfixe des chemins renvoyés par `git ls-files` depuis la racine du dépôt. */
const CLAUDE_PREFIX = '.claude/'

/** Nom du manifeste livré (tracké par git, lu par install.sh même sans .git). */
const MANIFEST_BASENAME = '.ada-manifest.json'

/** Nom de la copie déposée dans un profil après un sync réussi (jamais tracké). */
const APPLIED_BASENAME = '.ada-manifest.applied.json'

/**
 * Garde-fou EXPLICITE (E3-5) : les sessions d'équipe vivantes ne doivent jamais
 * entrer dans le manifeste. `.claude/teams/session-<id>/` n'est de fait pas tracké
 * par git (vérifié : seuls `teams/profiles.json` et `teams/routing.md` le sont),
 * donc `git ls-files` ne les remonte déjà pas. Ce filtre est là pour que la
 * protection soit une DÉCISION documentée et non un heureux hasard : si
 * quelqu'un committait un jour une session de test, elle ne serait pas livrée
 * aux clients et, surtout, `--delete`/prune ne pourrait jamais toucher les
 * sessions d'un client.
 */
const SESSION_PATH_RE = /^teams\/session-[^/]*(\/|$)/

/**
 * Fichiers exclus du manifeste par nature (auto-référence).
 * Le manifeste ne peut pas contenir son propre hash (il changerait à chaque
 * écriture), et la copie « appliquée » est un artefact local du profil.
 */
const SELF_EXCLUDED = new Set([MANIFEST_BASENAME, APPLIED_BASENAME])

/**
 * Liste les fichiers trackés par git sous `.claude/`, en chemins relatifs à
 * `.claude/`.
 *
 * NB : aucun filtrage `.gitignore` n'est appliqué ici — c'est inutile par
 * construction, `git ls-files` ne remonte pas les fichiers ignorés (vérifié :
 * `bank.db`, `memory-episodic.json`, `benchmarks/results.json`… sont absents de
 * sa sortie). Ajouter un second filtrage donnerait la fausse impression que
 * `git ls-files` ne suffit pas.
 *
 * @param {string} repoRoot racine du dépôt (contenant `.claude/` et `VERSION`)
 * @param {{exec?: Function}} [deps] injection pour les tests
 * @returns {string[]} chemins triés, relatifs à `.claude/`
 */
function listTrackedFiles(repoRoot, deps = {}) {
  const exec = deps.exec ?? execFileSync
  // -z : séparateur NUL, seul format sûr si un nom de fichier contient un
  // espace ou un caractère exotique (aucun aujourd'hui — vérifié — mais le
  // manifeste ne doit pas se casser au premier fichier « mon agent.md »).
  const raw = exec('git', ['ls-files', '-z', '--', '.claude'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })

  return String(raw)
    .split('\0')
    .filter(Boolean)
    .filter((p) => p.startsWith(CLAUDE_PREFIX))
    .map((p) => p.slice(CLAUDE_PREFIX.length))
    .filter((p) => p.length > 0)
    .filter((p) => !SESSION_PATH_RE.test(p))
    .filter((p) => !SELF_EXCLUDED.has(p))
    .sort()
}

/**
 * Fichiers sous `.claude/` ni suivis ni ignorés par git (relatifs à `.claude/`).
 * Un tel fichier est absent du manifeste généré localement mais y figurera en CI
 * dès qu'il sera committé (run 37858533438) : `--check` le refuse donc d'emblée.
 * Mêmes exclusions que listTrackedFiles (sessions d'équipe, manifeste lui-même).
 *
 * @param {string} repoRoot
 * @param {{exec?: Function}} [deps]
 * @returns {string[]}
 */
function listUntrackedFiles(repoRoot, deps = {}) {
  const exec = deps.exec ?? execFileSync
  const raw = exec('git', ['ls-files', '-z', '--others', '--exclude-standard', '--', '.claude'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return String(raw)
    .split('\0')
    .filter((p) => p.startsWith(CLAUDE_PREFIX))
    .map((p) => p.slice(CLAUDE_PREFIX.length))
    .filter((p) => p.length > 0)
    .filter((p) => !SESSION_PATH_RE.test(p))
    .filter((p) => !SELF_EXCLUDED.has(p))
    .sort()
}

/**
 * sha256 hexadécimal du contenu d'un fichier.
 * @param {string} absPath
 * @returns {string}
 */
function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex')
}

/**
 * Lit le fichier VERSION à la racine du dépôt.
 * @param {string} repoRoot
 * @returns {string} version, ou 'inconnue' si absente/illisible
 */
function readVersion(repoRoot) {
  try {
    return readFileSync(join(repoRoot, 'VERSION'), 'utf8').trim() || 'inconnue'
  } catch {
    return 'inconnue'
  }
}

/**
 * Construit le manifeste. Fonction pure vis-à-vis de l'horloge : la date est
 * TOUJOURS un paramètre, jamais `new Date()` — c'est ce qui rend le manifeste
 * reproductible et les tests déterministes.
 *
 * @param {{repoRoot: string, date: string, files?: string[], exec?: Function}} opts
 * @returns {{manifest: {generatedAt: string, version: string, files: Record<string,string>}, missing: string[]}}
 */
function computeManifest(opts) {
  const { repoRoot, date } = opts
  if (!repoRoot) throw new Error('computeManifest: repoRoot requis')
  if (!date) throw new Error('computeManifest: date requise (pas de Date.now() implicite)')

  const files = opts.files ?? listTrackedFiles(repoRoot, { exec: opts.exec })
  const claudeDir = join(repoRoot, '.claude')

  /** @type {Record<string,string>} */
  const hashes = {}
  /** @type {string[]} */
  const missing = []

  for (const rel of files) {
    const abs = join(claudeDir, rel)
    if (!existsSync(abs)) {
      // Tracké dans l'index mais absent du worktree → dépôt dans un état
      // incohérent. On ne devine pas : on le remonte à l'appelant.
      missing.push(rel)
      continue
    }
    hashes[rel] = sha256File(abs)
  }

  return {
    manifest: {
      generatedAt: date,
      version: readVersion(repoRoot),
      files: hashes,
    },
    missing,
  }
}

/**
 * Compare deux manifestes en ignorant `generatedAt` (qui change à chaque run).
 *
 * Orientation : `a` est le manifeste NOUVEAU (fraîchement calculé), `b` l'ANCIEN
 * (celui trouvé sur disque). `added` = présent dans le nouveau seulement,
 * `removed` = présent dans l'ancien seulement.
 *
 * @param {object} a manifeste nouveau
 * @param {object} b manifeste ancien
 * @returns {{equal: boolean, added: string[], removed: string[], changed: string[], versionChanged: boolean}}
 */
function diffManifests(a, b) {
  const fa = (a && a.files) || {}
  const fb = (b && b.files) || {}
  const keys = new Set([...Object.keys(fa), ...Object.keys(fb)])
  const added = []
  const removed = []
  const changed = []
  for (const k of [...keys].sort()) {
    if (!(k in fb)) added.push(k)
    else if (!(k in fa)) removed.push(k)
    else if (fa[k] !== fb[k]) changed.push(k)
  }
  const versionChanged = (a && a.version) !== (b && b.version)
  return {
    equal: added.length === 0 && removed.length === 0 && changed.length === 0 && !versionChanged,
    added,
    removed,
    changed,
    versionChanged,
  }
}

/**
 * Sérialisation canonique : clés de `files` triées, newline finale.
 * @param {object} manifest
 * @returns {string}
 */
function serializeManifest(manifest) {
  const sorted = {}
  for (const k of Object.keys(manifest.files).sort()) sorted[k] = manifest.files[k]
  return JSON.stringify({ ...manifest, files: sorted }, null, 2) + '\n'
}

// ── CLI ────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { date: null, root: null, out: null, check: false, allowMissing: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--date') out.date = argv[++i]
    else if (a === '--root') out.root = argv[++i]
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--check') out.check = true
    else if (a === '--allow-missing') out.allowMissing = true
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`Option inconnue : ${a}`)
  }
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

  if (args.help) {
    console.log(readFileSync(__filename, 'utf8').split('\n').slice(2, 33).join('\n'))
    return 0
  }

  const repoRoot = args.root ?? join(__dirname, '..', '..')
  const outPath = args.out ?? join(repoRoot, '.claude', MANIFEST_BASENAME)
  // La date réelle n'est utilisée qu'en usage CLI direct — jamais dans un test,
  // qui passe toujours --date (ou appelle computeManifest avec une date figée).
  const date = args.date ?? new Date().toISOString()

  let result
  try {
    result = computeManifest({ repoRoot, date })
  } catch (e) {
    console.error(`✗ Génération du manifeste impossible : ${e.message}`)
    console.error('  (git est-il disponible et le répertoire est-il un dépôt git ?)')
    return 1
  }

  if (result.missing.length > 0 && !args.allowMissing) {
    console.error(`✗ ${result.missing.length} fichier(s) tracké(s) par git mais absent(s) du worktree :`)
    for (const m of result.missing.slice(0, 20)) console.error(`    ${m}`)
    console.error('  Le dépôt est dans un état incohérent — un manifeste généré maintenant')
    console.error('  livrerait une image fausse. Corrige le worktree, ou --allow-missing.')
    return 1
  }
  if (result.missing.length > 0) {
    console.warn(`⚠ ${result.missing.length} fichier(s) tracké(s) absent(s) du worktree — ignoré(s)`)
  }

  const count = Object.keys(result.manifest.files).length

  if (args.check) {
    let untracked
    try {
      untracked = listUntrackedFiles(repoRoot)
    } catch (e) {
      console.error(`✗ Liste des fichiers non suivis impossible : ${e.message}`)
      return 1
    }
    if (untracked.length > 0) {
      console.error(`✗ ${untracked.length} fichier(s) non suivi(s) par git (et non ignoré(s)) sous .claude/ :`)
      for (const f of untracked) console.error(`    ? ${f}`)
      console.error('  Le manifeste ne liste que les fichiers suivis : ces fichiers en seraient absents')
      console.error('  ici mais présents en CI après commit. `git add` (ou .gitignore) PUIS régénère :')
      console.error('    node .claude/scripts/generate-ada-manifest.js')
      return 1
    }
    if (!existsSync(outPath)) {
      console.error(`✗ ${outPath} absent — lance : node .claude/scripts/generate-ada-manifest.js`)
      return 1
    }
    let existing
    try {
      existing = JSON.parse(readFileSync(outPath, 'utf8'))
    } catch (e) {
      console.error(`✗ ${outPath} illisible : ${e.message}`)
      return 1
    }
    const d = diffManifests(result.manifest, existing)
    if (d.equal) {
      console.log(`✓ Manifeste à jour (${count} fichiers, v${result.manifest.version})`)
      return 0
    }
    console.error('✗ Manifeste périmé — régénère-le et committe-le avant la release :')
    console.error('    node .claude/scripts/generate-ada-manifest.js')
    if (d.versionChanged) console.error(`    version : ${existing.version} → ${result.manifest.version}`)
    for (const f of d.added.slice(0, 20)) console.error(`    + ${f}`)
    for (const f of d.removed.slice(0, 20)) console.error(`    - ${f}`)
    for (const f of d.changed.slice(0, 20)) console.error(`    ~ ${f}`)
    const extra = d.added.length + d.removed.length + d.changed.length - 60
    if (extra > 0) console.error(`    … et ${extra} autre(s)`)
    return 1
  }

  writeFileSync(outPath, serializeManifest(result.manifest))
  console.log(`✓ ${outPath}`)
  console.log(`  ${count} fichiers · version ${result.manifest.version} · generatedAt ${date}`)
  return 0
}

module.exports = {
  CLAUDE_PREFIX,
  MANIFEST_BASENAME,
  APPLIED_BASENAME,
  SESSION_PATH_RE,
  listTrackedFiles,
  listUntrackedFiles,
  sha256File,
  readVersion,
  computeManifest,
  diffManifests,
  serializeManifest,
  parseArgs,
  main,
}

if (require.main === module) process.exit(main(process.argv.slice(2)))
