#!/usr/bin/env node
'use strict'
/**
 * coordinator/witness.js — Witness anti-régression (zéro dépendance npm).
 *
 * Adapté du mécanisme ruflo (verification/), SIMPLIFIÉ pour un usage
 * mono-utilisateur : PAS de signature Ed25519. Chaque fix protégé est
 * attesté par un SHA-256 par fichier + un marker (sous-chaîne distinctive
 * CRÉÉE par le fix). Le verify distingue finement :
 *
 *   - pass       marker présent ET sha256 == baseline
 *   - drift      marker présent MAIS sha256 != baseline  → toléré (warning)
 *   - regressed  marker ABSENT                           → bloque (exit 1)
 *   - missing    fichier introuvable                     → bloque (exit 1)
 *
 * Le drift est attendu (le fichier évolue autour du fix) ; seule la
 * disparition du marker signale que la ligne porteuse du fix a été perdue.
 * `regen` recalcule les SHA une fois un drift accepté. Un historique JSONL
 * append-only (last-pass → regressed-at) permet un bisect rapide.
 *
 * Dépendances : uniquement node:crypto, node:fs, node:path, node:child_process.
 *
 * CLI :
 *   node witness.js verify                       exit 0 (pass/drift) | 1 (regressed/missing)
 *   node witness.js regen                        recalcule les SHA (baseline) + snapshot history
 *   node witness.js history [summary|regressions|timeline|list] [--id X] [--json]
 *   node witness.js add <id> <file> <marker> [desc]
 *   node witness.js snapshot --release <tag> [--force]          (E24) instantané daté versionné
 *   node witness.js release-bundle --release <tag> --out <dir> [--manifest <f>]   (E24) job release
 */

const { readFileSync, writeFileSync, existsSync, appendFileSync, realpathSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { createHash } = require('node:crypto')
const { execSync } = require('node:child_process')

// ─── chemins par défaut ────────────────────────────────────────────
const HERE = __dirname
const DEFAULT_FIXES = join(HERE, 'witness-fixes.json')
const DEFAULT_HISTORY = join(HERE, 'witness-history.jsonl')
// __dirname = <repo>/.claude/coordinator → repoRoot = <repo>
const DEFAULT_REPO_ROOT = resolve(HERE, '..', '..')
// install.sh copie coordinator/ vers un profil runtime (ex: ~/.claude-pro/)
// dont le layout n'a PAS le préfixe `.claude/` : witness.js y vit dans
// <runtimeRoot>/coordinator/, donc le parent immédiat de HERE EST la racine
// runtime. En repo (HERE = <repo>/.claude/coordinator), ce même calcul ne
// vaut que <repo>/.claude — inoffensif : ce fallback n'est consulté que si
// le premier essai (repoRoot détecté) échoue, ce qui n'arrive jamais en repo.
const RUNTIME_FALLBACK_ROOT = resolve(HERE, '..')
const SCHEMA = 'ada-witness/v1'
const CLAUDE_PREFIX = '.claude/'

// ─── helpers bas niveau ────────────────────────────────────────────
function fileSha256(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex')
}

function fileContent(absPath) {
  return readFileSync(absPath, 'utf8')
}

/** Compte les occurrences (non chevauchantes) d'un marker dans un texte. */
function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let n = 0
  let i = 0
  while ((i = haystack.indexOf(needle, i)) !== -1) { n++; i += needle.length }
  return n
}

/**
 * Résout le chemin absolu d'un fix avec fallback runtime (deux essais) :
 *   1. tel quel, relatif à repoRoot (comportement historique — repo layout) ;
 *   2. si absent ET que file commence par `.claude/`, on strippe ce préfixe
 *      et on réessaie relatif à fallbackRoot (layout runtime, sans `.claude/`).
 * Ne rapporte `null` (→ missing) que si les DEUX essais échouent.
 * @param {string} repoRoot
 * @param {string} file
 * @param {string} [fallbackRoot] défaut : RUNTIME_FALLBACK_ROOT
 * @returns {string|null}
 */
function resolveFixPath(repoRoot, file, fallbackRoot) {
  const primary = join(repoRoot, file)
  if (existsSync(primary)) return primary
  if (file.startsWith(CLAUDE_PREFIX)) {
    const base = fallbackRoot || RUNTIME_FALLBACK_ROOT
    const fallback = join(base, file.slice(CLAUDE_PREFIX.length))
    if (existsSync(fallback)) return fallback
  }
  return null
}

// ─── layout dépôt / profil runtime (mesure L4) ─────────────────────
/**
 * Dépôt source : witness.js vit dans <racine>/.claude/coordinator ET la racine
 * est un dépôt (.git) ou porte le backend (ada-api-nest). Sinon : profil runtime
 * installé (~/.claude-<nom>/coordinator/witness.js), y compris un profil nommé
 * `~/.claude` (dont la « racine » serait HOME, sans dépôt).
 */
function isRepoLayout(root = DEFAULT_REPO_ROOT, here = HERE) {
  try {
    if (realpathSync(join(root, '.claude', 'coordinator')) !== realpathSync(here)) return false
  } catch { return false }
  return existsSync(join(root, '.git')) || existsSync(join(root, 'ada-api-nest', 'package.json'))
}

/** Fichiers livrés dans le profil (manifeste appliqué par l'installeur, sinon manifeste). @returns {Set<string>|null} */
function installedFiles(profileRoot) {
  for (const name of ['.ada-manifest.applied.json', '.ada-manifest.json']) {
    try {
      const m = JSON.parse(readFileSync(join(profileRoot, name), 'utf8'))
      if (m && m.files && typeof m.files === 'object') return new Set(Object.keys(m.files))
    } catch {}
  }
  return null
}

/**
 * Mesure L4 (D20) — dans un profil runtime, un témoin dont le fichier n'est PAS
 * livré dans le profil (ada-api-nest, ada-ui, .codex : composants du dépôt ; ou
 * fichier `.claude/` absent du manifeste) est « non applicable » : ignoré avec
 * message, jamais `missing`. Un fichier LIVRÉ (listé au manifeste) mais absent
 * reste `missing` (bloquant), comme un marker disparu reste `regressed`.
 * @returns {string|null} raison, ou null si le témoin s'applique au profil
 */
function notApplicableReason(fix, runtime) {
  if (!runtime) return null
  if (!fix.file.startsWith(CLAUDE_PREFIX)) return 'composant du dépôt non installé dans le profil'
  const rel = fix.file.slice(CLAUDE_PREFIX.length)
  if (runtime.installed && !runtime.installed.has(rel)) return 'fichier non livré dans le profil (absent du manifeste)'
  return null
}

// ─── évaluation d'un fix ───────────────────────────────────────────
/**
 * Évalue un fix contre l'arbre courant.
 * @param {string} repoRoot
 * @param {{id:string,file:string,marker:string,sha256?:string}} fix
 * @param {{fallbackRoot?:string}} [opts] fallbackRoot surchargeable (tests / layouts alternatifs)
 * @returns {{id,file,marker,status,markerPresent,markerCount,sha256Match,liveSha256,recordedSha256}}
 */
function evaluateFix(repoRoot, fix, opts = {}) {
  const abs = resolveFixPath(repoRoot, fix.file, opts.fallbackRoot)
  const recordedSha256 = fix.sha256 || null
  const naReason = abs ? null : notApplicableReason(fix, opts.runtime)
  if (naReason) {
    return {
      id: fix.id, file: fix.file, marker: fix.marker,
      status: 'not_applicable', reason: naReason, markerPresent: false, markerCount: 0,
      sha256Match: false, liveSha256: null, recordedSha256,
    }
  }
  if (!abs) {
    return {
      id: fix.id, file: fix.file, marker: fix.marker,
      status: 'missing', markerPresent: false, markerCount: 0,
      sha256Match: false, liveSha256: null, recordedSha256,
    }
  }
  const content = fileContent(abs)
  const markerCount = countOccurrences(content, fix.marker)
  const markerPresent = markerCount > 0
  const liveSha256 = fileSha256(abs)
  // Pas de baseline enregistré → on ne peut pas juger le drift : marker seul fait foi.
  const sha256Match = recordedSha256 ? liveSha256 === recordedSha256 : true
  const status = !markerPresent
    ? 'regressed'
    : (sha256Match ? 'pass' : 'drift')
  return {
    id: fix.id, file: fix.file, marker: fix.marker,
    status, markerPresent, markerCount, sha256Match, liveSha256, recordedSha256,
  }
}

// ─── I/O fixes ─────────────────────────────────────────────────────
function loadFixes(fixesPath) {
  if (!existsSync(fixesPath)) return { schema: SCHEMA, fixes: [] }
  const raw = JSON.parse(readFileSync(fixesPath, 'utf8'))
  return { schema: raw.schema || SCHEMA, fixes: Array.isArray(raw.fixes) ? raw.fixes : [] }
}

function saveFixes(fixesPath, doc) {
  writeFileSync(fixesPath, JSON.stringify({ schema: doc.schema || SCHEMA, fixes: doc.fixes }, null, 2) + '\n')
}

// ─── verify ────────────────────────────────────────────────────────
/**
 * @param {{fixesPath?:string, repoRoot?:string, fallbackRoot?:string}} [opts]
 * @returns {{ok:boolean, summary:{pass,drift,regressed,missing,total}, results:Array}}
 */
function runVerify(opts = {}) {
  const fixesPath = opts.fixesPath || DEFAULT_FIXES
  // Mesure L4 — profil runtime : chemins relatifs au PROFIL (jamais au parent,
  // qui serait HOME), témoins hors profil « non applicables ».
  const runtimeLayout = opts.runtime !== undefined ? !!opts.runtime : (!opts.repoRoot && !isRepoLayout())
  const profileRoot = opts.fallbackRoot || RUNTIME_FALLBACK_ROOT
  const repoRoot = opts.repoRoot || (runtimeLayout ? profileRoot : DEFAULT_REPO_ROOT)
  const runtime = runtimeLayout ? { profileRoot, installed: installedFiles(profileRoot) } : null
  const { fixes } = loadFixes(fixesPath)
  const results = fixes.map(f => evaluateFix(repoRoot, f, { fallbackRoot: opts.fallbackRoot, runtime }))
  const summary = {
    pass: results.filter(r => r.status === 'pass').length,
    drift: results.filter(r => r.status === 'drift').length,
    regressed: results.filter(r => r.status === 'regressed').length,
    missing: results.filter(r => r.status === 'missing').length,
    notApplicable: results.filter(r => r.status === 'not_applicable').length,
    total: results.length,
  }
  const ok = summary.regressed === 0 && summary.missing === 0
  return { ok, summary, results }
}

// ─── regen ─────────────────────────────────────────────────────────
function currentCommit(repoRoot) {
  try { return execSync('git rev-parse HEAD', { cwd: repoRoot }).toString().trim() }
  catch { return 'unknown' }
}
function currentBranch(repoRoot) {
  try { return execSync('git rev-parse --abbrev-ref HEAD', { cwd: repoRoot }).toString().trim() }
  catch { return 'unknown' }
}

/**
 * Recalcule le SHA baseline de chaque fix (fichier présent) et l'écrit
 * dans le fichier de fixes. Append un snapshot dans l'historique JSONL.
 * @param {{fixesPath?,repoRoot?,historyPath?,commit?,branch?,issuedAt?,fallbackRoot?}} [opts]
 */
function runRegen(opts = {}) {
  const fixesPath = opts.fixesPath || DEFAULT_FIXES
  const repoRoot = opts.repoRoot || DEFAULT_REPO_ROOT
  const historyPath = opts.historyPath || DEFAULT_HISTORY
  const doc = loadFixes(fixesPath)

  const evaluated = []
  const updatedFixes = doc.fixes.map(f => {
    const abs = resolveFixPath(repoRoot, f.file, opts.fallbackRoot)
    const present = !!abs
    const sha256 = present ? fileSha256(abs) : (f.sha256 || '')
    const markerVerified = present ? countOccurrences(fileContent(abs), f.marker) > 0 : false
    evaluated.push({ id: f.id, sha256, markerVerified, present })
    return { ...f, sha256 }
  })

  saveFixes(fixesPath, { schema: doc.schema, fixes: updatedFixes })

  const commit = opts.commit || currentCommit(repoRoot)
  const branch = opts.branch || currentBranch(repoRoot)
  const issuedAt = opts.issuedAt || new Date().toISOString()
  const fixesIndex = {}
  for (const e of evaluated) fixesIndex[e.id] = { sha256: e.sha256, markerVerified: e.markerVerified }
  const snapshot = {
    v: 1,
    commit,
    branch,
    issuedAt,
    summary: {
      totalFixes: evaluated.length,
      verified: evaluated.filter(e => e.markerVerified).length,
      missing: evaluated.filter(e => !e.present).length,
    },
    fixes: fixesIndex,
  }
  appendFileSync(historyPath, JSON.stringify(snapshot) + '\n')
  return { fixes: updatedFixes, snapshot }
}

// ─── add ───────────────────────────────────────────────────────────
/**
 * Ajoute un fix au manifeste (sha256 vide tant que non regen).
 * @param {{fixesPath?,id:string,file:string,marker:string,desc?:string}} opts
 */
function addFix(opts) {
  const fixesPath = opts.fixesPath || DEFAULT_FIXES
  if (!opts.id || !opts.file || !opts.marker) {
    throw new Error('addFix requiert id, file et marker')
  }
  const doc = loadFixes(fixesPath)
  if (doc.fixes.some(f => f.id === opts.id)) {
    throw new Error(`fix id déjà présent : ${opts.id}`)
  }
  const entry = { id: opts.id, desc: opts.desc || '', file: opts.file, marker: opts.marker, sha256: '' }
  doc.fixes.push(entry)
  saveFixes(fixesPath, doc)
  return entry
}

// ─── historique (bisect temporel) ──────────────────────────────────
function loadHistory(historyPath) {
  const p = historyPath || DEFAULT_HISTORY
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
}

/**
 * Pour chaque fix actuellement regressed (markerVerified=false dans la
 * dernière entrée), remonte jusqu'au dernier pass. L'entrée suivante = fenêtre
 * d'introduction de la régression.
 */
function findRegressionIntroductions(history) {
  if (!history.length) return []
  const latest = history[history.length - 1]
  const out = []
  for (const [id, state] of Object.entries(latest.fixes)) {
    if (state.markerVerified) continue
    let lastPass = null
    let regressedAt = latest
    for (let i = history.length - 2; i >= 0; i--) {
      const e = history[i]
      const s = e.fixes[id]
      if (s && s.markerVerified) { lastPass = e; break }
      regressedAt = e
    }
    out.push({
      id,
      lastPassCommit: lastPass ? lastPass.commit : null,
      lastPassIssuedAt: lastPass ? lastPass.issuedAt : null,
      regressedAtCommit: regressedAt.commit,
      regressedAtIssuedAt: regressedAt.issuedAt,
    })
  }
  return out
}

/** Timeline de statut d'un fix à travers l'historique (pass|regressed|absent). */
function fixTimeline(history, fixId) {
  return history.map(e => ({
    commit: e.commit,
    issuedAt: e.issuedAt,
    status: e.fixes[fixId]
      ? (e.fixes[fixId].markerVerified ? 'pass' : 'regressed')
      : 'absent',
  }))
}

/** Compare la dernière entrée à la précédente. */
function diffLatest(history) {
  if (history.length < 2) return { newlyRegressed: [], newlyPassing: [], added: [], removed: [] }
  const prev = history[history.length - 2]
  const curr = history[history.length - 1]
  const newlyRegressed = []; const newlyPassing = []; const added = []; const removed = []
  for (const id of Object.keys(curr.fixes)) {
    if (!(id in prev.fixes)) added.push(id)
    else if (prev.fixes[id].markerVerified && !curr.fixes[id].markerVerified) newlyRegressed.push(id)
    else if (!prev.fixes[id].markerVerified && curr.fixes[id].markerVerified) newlyPassing.push(id)
  }
  for (const id of Object.keys(prev.fixes)) {
    if (!(id in curr.fixes)) removed.push(id)
  }
  return { newlyRegressed, newlyPassing, added, removed }
}

// ─── E24 — instantanés par release (piste d'audit des correctifs) ──
//
// `witness-history.jsonl` est local (gitignoré : une entrée par `regen`, bruit de
// diff). La piste d'audit PARTAGÉE est un instantané par release, versionné :
// `witness-releases/<tag>.json` (écrit par `snapshot --release <tag>` avant de
// taguer). Au tag, le job release exécute `release-bundle` : verify bloquant,
// puis archive `witness-history.jsonl` (= historique des releases) et
// `witness-fixes.json`, et référence leurs sha256 dans `release-manifest.json`.
// Contrairement à `regen`, ces commandes ne réécrivent JAMAIS la baseline SHA.

const DEFAULT_RELEASES_DIR = join(HERE, 'witness-releases')
const RELEASE_TAG_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/

function assertReleaseTag(release) {
  if (typeof release !== 'string' || !RELEASE_TAG_RE.test(release)) {
    throw new Error(`tag de release invalide : ${JSON.stringify(release)} (attendu vX.Y.Z[-suffixe])`)
  }
}

/** Instantané daté d'une release (verify, sans écrire la baseline). */
function buildReleaseSnapshot(opts) {
  assertReleaseTag(opts.release)
  const fixesPath = opts.fixesPath || DEFAULT_FIXES
  const repoRoot = opts.repoRoot || DEFAULT_REPO_ROOT
  const v = runVerify({ fixesPath, repoRoot, fallbackRoot: opts.fallbackRoot })
  const fixes = {}
  for (const r of v.results) fixes[r.id] = { status: r.status, sha256: r.liveSha256, markerVerified: r.markerPresent }
  return {
    v: 1,
    kind: 'release',
    release: opts.release,
    commit: opts.commit || currentCommit(repoRoot),
    branch: opts.branch || currentBranch(repoRoot),
    issuedAt: opts.issuedAt || new Date().toISOString(),
    ok: v.ok,
    verify: v.summary,
    fixesFileSha256: existsSync(fixesPath) ? fileSha256(fixesPath) : null,
    summary: { totalFixes: v.summary.total, verified: v.summary.pass + v.summary.drift, missing: v.summary.missing },
    fixes,
  }
}

/**
 * `snapshot --release <tag>` : écrit witness-releases/<tag>.json (versionné) et
 * ajoute l'entrée à l'historique local. Refuse d'écraser l'instantané d'un AUTRE
 * commit sans `force`.
 */
function runSnapshot(opts) {
  const releasesDir = opts.releasesDir || DEFAULT_RELEASES_DIR
  const historyPath = opts.historyPath || DEFAULT_HISTORY
  const snapshot = buildReleaseSnapshot(opts)
  const file = join(releasesDir, `${snapshot.release}.json`)
  if (existsSync(file) && !opts.force) {
    const prev = JSON.parse(readFileSync(file, 'utf8'))
    if (prev.commit !== snapshot.commit) {
      throw new Error(`l'instantané ${snapshot.release} existe déjà pour le commit ${prev.commit} (utiliser --force pour le remplacer)`)
    }
  }
  require('node:fs').mkdirSync(releasesDir, { recursive: true })
  writeFileSync(file, JSON.stringify(snapshot, null, 2) + '\n')
  appendFileSync(historyPath, JSON.stringify(snapshot) + '\n')
  return { ok: snapshot.ok, snapshot, file }
}

/** Instantanés de releases versionnés, triés par date. */
function loadReleaseSnapshots(releasesDir) {
  const dir = releasesDir || DEFAULT_RELEASES_DIR
  if (!existsSync(dir)) return []
  return require('node:fs').readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => { try { return JSON.parse(readFileSync(join(dir, f), 'utf8')) } catch { return null } })
    .filter(e => e && e.kind === 'release' && typeof e.release === 'string')
    .sort((a, b) => String(a.issuedAt).localeCompare(String(b.issuedAt)))
}

/**
 * `release-bundle` (job release) : verify BLOQUANT, puis écrit dans `outDir`
 * witness-history.jsonl (instantanés versionnés + release courante) et
 * witness-fixes.json ; si `manifestPath`, y ajoute `witness` (sha256 des deux).
 */
function runReleaseBundle(opts) {
  const fixesPath = opts.fixesPath || DEFAULT_FIXES
  const current = buildReleaseSnapshot(opts)
  if (!current.ok) {
    throw new Error(`witness verify en échec pour ${current.release} : régression (regressed=${current.verify.regressed}, missing=${current.verify.missing})`)
  }
  const fs = require('node:fs')
  const committed = loadReleaseSnapshots(opts.releasesDir)
  const entries = committed.filter(e => e.release !== current.release)
  // La release courante est TOUJOURS l'état vérifié à l'instant du bundle (commit tagué) ;
  // un instantané versionné antérieur pour ce tag est seulement référencé.
  const own = committed.find(e => e.release === current.release)
  entries.push({ ...current, source: 'release-bundle', ...(own ? { preReleaseSnapshot: { commit: own.commit, issuedAt: own.issuedAt } } : {}) })
  fs.mkdirSync(opts.outDir, { recursive: true })
  const historyOut = join(opts.outDir, 'witness-history.jsonl')
  const fixesOut = join(opts.outDir, 'witness-fixes.json')
  writeFileSync(historyOut, entries.map(e => JSON.stringify(e)).join('\n') + '\n')
  fs.copyFileSync(fixesPath, fixesOut)
  const witness = {
    release: current.release,
    commit: current.commit,
    verifiedAt: current.issuedAt,
    ok: current.ok,
    verify: current.verify,
    history: { file: 'witness-history.jsonl', sha256: fileSha256(historyOut), entries: entries.length },
    fixes: { file: 'witness-fixes.json', sha256: fileSha256(fixesOut) },
  }
  if (opts.manifestPath) {
    const manifest = existsSync(opts.manifestPath) ? JSON.parse(readFileSync(opts.manifestPath, 'utf8')) : {}
    manifest.witness = witness
    writeFileSync(opts.manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  }
  return { ok: true, witness, files: [historyOut, fixesOut] }
}

module.exports = {
  fileSha256, countOccurrences, evaluateFix, resolveFixPath, isRepoLayout, installedFiles,
  loadFixes, saveFixes,
  runVerify, runRegen, addFix,
  // E24
  runSnapshot, runReleaseBundle, buildReleaseSnapshot, loadReleaseSnapshots, DEFAULT_RELEASES_DIR,
  loadHistory, findRegressionIntroductions, fixTimeline, diffLatest,
  DEFAULT_FIXES, DEFAULT_HISTORY, DEFAULT_REPO_ROOT, RUNTIME_FALLBACK_ROOT,
}

// ─── CLI ───────────────────────────────────────────────────────────
if (require.main === module) {
  main(process.argv.slice(2))
}

function parseFlags(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') { out.json = true; continue }
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) { out[key] = next; i++ }
      else out[key] = true
      continue
    }
    out._.push(a)
  }
  return out
}

function main(argv) {
  const flags = parseFlags(argv)
  const cmd = flags._[0]

  if (!cmd || cmd === 'help' || flags.help) {
    printUsage()
    process.exit(cmd ? 0 : 2)
  }

  if (cmd === 'verify') {
    const { ok, summary, results } = runVerify()
    console.log('ADA witness — verify')
    console.log('────────────────────')
    console.log(`Summary: pass=${summary.pass} drift=${summary.drift} regressed=${summary.regressed} missing=${summary.missing}${summary.notApplicable ? ` non-applicable=${summary.notApplicable}` : ''} (total=${summary.total})`)
    const na = results.filter(r => r.status === 'not_applicable')
    if (na.length) {
      console.log('\nNon applicables dans ce profil (ignorés — vérifiés depuis le dépôt) :')
      for (const r of na) console.log(`  · ${r.id}  ${r.file}  — ${r.reason}`)
    }
    const drifts = results.filter(r => r.status === 'drift')
    if (drifts.length) {
      console.log('\nDrift (toléré — SHA changé, marker présent ; lancez `regen` pour rebaser) :')
      for (const r of drifts) console.log(`  ⚠ ${r.id}  ${r.file}`)
    }
    const regressed = results.filter(r => r.status === 'regressed')
    if (regressed.length) {
      console.log('\nRÉGRESSIONS (marker disparu) :')
      for (const r of regressed) console.log(`  ✗ ${r.id}  marker absent dans ${r.file}\n      marker: ${JSON.stringify(r.marker)}`)
    }
    const missing = results.filter(r => r.status === 'missing')
    if (missing.length) {
      console.log('\nFichiers manquants :')
      for (const r of missing) console.log(`  ✗ ${r.id}  ${r.file}`)
    }
    const ambiguous = results.filter(r => r.markerCount > 1)
    if (ambiguous.length) {
      console.log('\nMarkers ambigus (>1 occurrence — envisagez un marker plus distinctif) :')
      for (const r of ambiguous) console.log(`  · ${r.id}  ${r.markerCount}× dans ${r.file}`)
    }
    console.log(`\n${ok ? '✓ OK — aucune régression' : '✗ ÉCHEC — régression/fichier manquant'}`)
    process.exit(ok ? 0 : 1)
  }

  if (cmd === 'regen') {
    const { fixes, snapshot } = runRegen()
    console.log('ADA witness — regen')
    console.log('───────────────────')
    console.log(`commit:   ${snapshot.commit.slice(0, 12)}  (${snapshot.branch})`)
    console.log(`issuedAt: ${snapshot.issuedAt}`)
    console.log(`fixes:    ${fixes.length}  verified=${snapshot.summary.verified}  missing=${snapshot.summary.missing}`)
    console.log(`\nSHA baseline recalculé pour ${fixes.length} fix(es).`)
    console.log(`Snapshot ajouté à ${DEFAULT_HISTORY}`)
    process.exit(0)
  }

  if (cmd === 'history') {
    const sub = flags._[1] || 'list'
    const history = loadHistory()
    if (!history.length) { console.error('historique vide — lancez `regen` d\'abord'); process.exit(1) }
    if (sub === 'list') {
      if (flags.json) return console.log(JSON.stringify(history.map(e => ({ commit: e.commit, issuedAt: e.issuedAt, summary: e.summary })), null, 2))
      for (const e of history) {
        const s = e.summary
        console.log(`${e.issuedAt}  ${String(e.commit).slice(0, 12)}  total=${s.totalFixes} verified=${s.verified} missing=${s.missing}`)
      }
      process.exit(0)
    }
    if (sub === 'summary') {
      const d = diffLatest(history)
      if (flags.json) return console.log(JSON.stringify({ entries: history.length, ...d }, null, 2))
      console.log(`entrées: ${history.length}`)
      console.log(`newly regressed: ${d.newlyRegressed.join(', ') || '(aucune)'}`)
      console.log(`newly passing:   ${d.newlyPassing.join(', ') || '(aucune)'}`)
      console.log(`added:           ${d.added.join(', ') || '(aucun)'}`)
      console.log(`removed:         ${d.removed.join(', ') || '(aucun)'}`)
      process.exit(d.newlyRegressed.length > 0 ? 1 : 0)
    }
    if (sub === 'regressions') {
      const r = findRegressionIntroductions(history)
      if (flags.json) return console.log(JSON.stringify(r, null, 2))
      if (!r.length) { console.log('aucune régression dans le dernier snapshot'); process.exit(0) }
      for (const x of r) {
        console.log(`${x.id}`)
        console.log(`  last pass:    ${x.lastPassCommit ? String(x.lastPassCommit).slice(0, 12) : '(jamais)'}  ${x.lastPassIssuedAt || ''}`)
        console.log(`  regressed at: ${String(x.regressedAtCommit).slice(0, 12)}  ${x.regressedAtIssuedAt}`)
      }
      process.exit(1)
    }
    if (sub === 'timeline') {
      if (!flags.id) { console.error('--id <fixId> requis pour timeline'); process.exit(2) }
      const t = fixTimeline(history, flags.id)
      if (flags.json) return console.log(JSON.stringify(t, null, 2))
      for (const e of t) console.log(`${e.issuedAt}  ${String(e.commit).slice(0, 12)}  ${e.status}`)
      process.exit(0)
    }
    console.error(`sous-commande history inconnue: ${sub}`); process.exit(2)
  }

  // E24 — chemins surchargeables (tests, CI) : --fixes --repo-root --history --releases-dir
  const paths = {
    ...(typeof flags.fixes === 'string' ? { fixesPath: resolve(flags.fixes) } : {}),
    ...(typeof flags['repo-root'] === 'string' ? { repoRoot: resolve(flags['repo-root']) } : {}),
    ...(typeof flags.history === 'string' ? { historyPath: resolve(flags.history) } : {}),
    ...(typeof flags['releases-dir'] === 'string' ? { releasesDir: resolve(flags['releases-dir']) } : {}),
  }

  if (cmd === 'snapshot') {
    if (typeof flags.release !== 'string') { console.error('usage: node witness.js snapshot --release <tag> [--force]'); process.exit(2) }
    try {
      const { ok, snapshot, file } = runSnapshot({ ...paths, release: flags.release, force: flags.force === true })
      if (flags.json) console.log(JSON.stringify({ ok, file, snapshot }, null, 2))
      else {
        console.log(`ADA witness — snapshot ${snapshot.release} (${snapshot.issuedAt})`)
        console.log(`commit ${String(snapshot.commit).slice(0, 12)} · pass=${snapshot.verify.pass} drift=${snapshot.verify.drift} regressed=${snapshot.verify.regressed} missing=${snapshot.verify.missing}`)
        console.log(`→ ${file} (à committer avant le tag)`)
      }
      process.exit(ok ? 0 : 1)
    } catch (e) { console.error(`✗ ${e.message}`); process.exit(1) }
  }

  if (cmd === 'release-bundle') {
    if (typeof flags.release !== 'string' || typeof flags.out !== 'string') {
      console.error('usage: node witness.js release-bundle --release <tag> --out <dir> [--manifest <release-manifest.json>]'); process.exit(2)
    }
    try {
      const r = runReleaseBundle({ ...paths, release: flags.release, outDir: resolve(flags.out),
        ...(typeof flags.manifest === 'string' ? { manifestPath: resolve(flags.manifest) } : {}) })
      if (flags.json) console.log(JSON.stringify(r, null, 2))
      else console.log(`ADA witness — release-bundle ${r.witness.release} : ${r.files.join(', ')} (historique : ${r.witness.history.entries} release(s))`)
      process.exit(0)
    } catch (e) { console.error(`✗ ${e.message}`); process.exit(1) }
  }

  if (cmd === 'add') {
    const [, id, file, marker, ...descParts] = flags._
    if (!id || !file || !marker) {
      console.error('usage: node witness.js add <id> <file> <marker> [desc]'); process.exit(2)
    }
    try {
      const entry = addFix({ id, file, marker, desc: descParts.join(' ') })
      console.log(`✓ fix ajouté : ${entry.id}  (${entry.file})`)
      console.log('Lancez `node witness.js regen` pour enregistrer le SHA baseline.')
      process.exit(0)
    } catch (e) {
      console.error(`✗ ${e.message}`); process.exit(1)
    }
  }

  console.error(`commande inconnue: ${cmd}`)
  printUsage()
  process.exit(2)
}

function printUsage() {
  console.log(`ADA witness — anti-régression (SHA-256 + marker, zéro dépendance)

Usage:
  node witness.js verify                       vérifie l'arbre courant (exit 0 pass/drift | 1 regressed/missing)
  node witness.js regen                         recalcule les SHA baseline + snapshot historique
  node witness.js history [list|summary|regressions|timeline] [--id X] [--json]
  node witness.js add <id> <file> <marker> [desc]
  node witness.js snapshot --release <tag> [--force]   instantané daté versionné (witness-releases/<tag>.json)
  node witness.js release-bundle --release <tag> --out <dir> [--manifest <f>]   (job release : verify bloquant + artefacts)

Statuts:
  pass       marker présent + SHA == baseline
  drift      marker présent + SHA != baseline (toléré — 'regen' pour rebaser)
  regressed  marker absent (BLOQUE)
  missing    fichier introuvable (BLOQUE)`)
}
