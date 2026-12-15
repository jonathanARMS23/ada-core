#!/usr/bin/env node
'use strict'
/**
 * coordinator/flywheel.js — NOYAU « flywheel » : boucle fermée anti-régression du recall.
 *
 * PROBLÈME : un changement de paramètres de retrieval/gate/ranking peut dégrader la
 * qualité d'injection SANS que rien ne bloque (c'est arrivé : « ADA pire en qualité/$
 * que naked-haiku » avant les fixes 2026-06). Les frameworks bench existants (benchmark.js,
 * bench-v2.js) MESURENT mais ne FERMENT pas la boucle.
 *
 * NOYAU (porté de ruflo harness-flywheel-runtime, réduit au mono-machine mono-user —
 * PAS de propagation multi-install, canary, ni distribué) :
 *   1. Un jeu d'ANCRES FIGÉ (flywheel-anchors.json) : requêtes de recall représentatives
 *      + markers attendus dans le top-k. Évalué en recall@k.
 *   2. Une BASELINE monotone (flywheel-baseline.json) : le meilleur score authentifié.
 *      Ne se réécrit qu'à la hausse (≥).
 *   3. `check` : eval + compare → FAIL-CLOSED (exit 1) sur régression, montée à la hausse sinon.
 *   4. `policy apply` : applique un jeu de params NOMMÉ, lance check ; régression →
 *      REVERT AUTOMATIQUE (pointeur `previous`), idempotent et réversible.
 *
 * Zéro dépendance npm. Le recall est évalué via bank.js `buildRecallBlock` (voie sync
 * TF-IDF, gate d'injection ACTIF = config de prod).
 */

const { readFileSync, writeFileSync, existsSync, rmSync } = require('fs')
const { join } = require('path')
const { loadPolicy, resetPolicyCache, DEFAULTS, POLICY_PATH } = require('./flywheel-policy.js')

const ANCHORS_PATH  = join(__dirname, 'flywheel-anchors.json')
// D19 — fixture versionnée pour la CI (bank minimal reconstruit à chaque check) :
// trajectories.json + anchors.json + baseline.json, générés par
// scripts/build-flywheel-fixture.js. Le bank RÉEL de l'utilisateur n'est jamais lu en CI.
const FIXTURE_DIR   = join(__dirname, '..', 'tests', 'fixtures', 'flywheel-bank')
const BASELINE_PATH = join(__dirname, 'flywheel-baseline.json')
const EPS = 1e-9

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m',
}

/** Horodatage ISO (CLI — Date autorisé hors scripts de workflow). */
function nowIso() { return new Date().toISOString() }

// ── Recall@k (pur) ─────────────────────────────────────────────────────────────

/**
 * recall@k d'une ancre : fraction des markers attendus présents (sous-chaîne,
 * insensible à la casse) dans le bloc recall.
 * @param {string} block
 * @param {string[]} expectedMarkers
 * @returns {{ recall: number, found: string[], missing: string[] }}
 */
function computeRecallAtK(block, expectedMarkers) {
  const markers = Array.isArray(expectedMarkers) ? expectedMarkers : []
  if (!markers.length) return { recall: 1, found: [], missing: [] }
  const hay = String(block || '').toLowerCase()
  const found = [], missing = []
  for (const m of markers) {
    if (hay.includes(String(m).toLowerCase())) found.push(m)
    else missing.push(m)
  }
  return { recall: found.length / markers.length, found, missing }
}

/**
 * Évalue toutes les ancres. `recallFn(query, k) → blockString` est INJECTÉ
 * (testabilité + override de policy hypothétique). Score global = moyenne des recall@k.
 * @param {{ anchors: object[], k?: number, recallFn: Function }} args
 * @returns {{ k: number, score: number, anchors: object[] }}
 */
function evalAnchors({ anchors, k = 5, recallFn }) {
  const list = Array.isArray(anchors) ? anchors : []
  const rows = list.map((a) => {
    const block = recallFn(a.query, k) || ''
    const r = computeRecallAtK(block, a.expectedMarkers || [])
    return {
      id: a.id, query: a.query,
      recall: r.recall, found: r.found, missing: r.missing,
      expected: (a.expectedMarkers || []).length,
    }
  })
  const score = rows.length ? rows.reduce((s, r) => s + r.recall, 0) / rows.length : 0
  return { k, score, anchors: rows }
}

// ── recallFn concrets (bank.js chargé en lazy) ──────────────────────────────────

function _bank() { return require('./bank.js') }

/** recallFn de prod : buildRecallBlock avec la policy ACTIVE (gate actif). */
function defaultRecallFn(query, k) {
  try { return _bank().buildRecallBlock(query, { limit: k }) || '' }
  catch { return '' }
}

/**
 * recallFn avec des seuils de gate HYPOTHÉTIQUES (eval d'une policy sans l'appliquer).
 * Accepte le VOCABULAIRE POLICY (gateScoreThreshold / gateMinSharedTokens) et le traduit
 * vers le vocabulaire du gate (scoreThreshold / minSharedTokens) attendu par bank.js.
 * @param {{ gateScoreThreshold?: number, gateMinSharedTokens?: number }} policyParams
 */
function makeRecallFn(policyParams = {}) {
  const gateParams = {
    scoreThreshold: policyParams.gateScoreThreshold,
    minSharedTokens: policyParams.gateMinSharedTokens,
  }
  return (query, k) => {
    try { return _bank().buildRecallBlock(query, { limit: k, gateParams }) || '' }
    catch { return '' }
  }
}

/**
 * D19 — le contrôle est-il APPLICABLE sur ce bank ? Les ancres sont bâties sur le bank
 * local du développeur : sur une installation neuve / en CI, elles ne peuvent pas être
 * retrouvées, ce qui n'est PAS une régression. Lecture seule (ne touche jamais au bank).
 *  - bank vide → non applicable ;
 *  - mode CI (--ci | ADA_FLYWHEEL_CI=1) et score 0 (aucune ancre retrouvée) → non applicable.
 * Hors CI, un score 0 sur un bank peuplé reste une vraie régression (fail-closed).
 */
function checkApplicability({ trajectoryCount, result, ci }) {
  if (!trajectoryCount) return { applicable: false, reason: 'bank vide (installation neuve) — ancres non applicables' }
  if (ci && (!result || !(result.score > EPS))) {
    return { applicable: false, reason: 'mode CI : aucune ancre retrouvée dans ce bank (bank du développeur absent) — non applicable' }
  }
  return { applicable: true, reason: '' }
}

function _trajectoryCount() {
  try { return _bank().getRecent(1000000).length } catch { return 0 }
}

function _isCi(flags) {
  return flags.ci === true || process.env.ADA_FLYWHEEL_CI === '1'
}

// ── D19 — fixture CI ───────────────────────────────────────────────────────────

/** Charge la fixture dans le bank du CLAUDE_CONFIG_DIR COURANT (sandbox uniquement). */
function loadFixtureIntoBank(dir = FIXTURE_DIR) {
  const items = JSON.parse(readFileSync(join(dir, 'trajectories.json'), 'utf8'))
  const bank = _bank()
  let n = 0
  for (const t of items) {
    if (t.kind === 'convention') bank.storeConvention(t.summary)
    else bank.store(t.phase, t.agent, t.verdict, t.summary, { tags: t.tags || [] })
    n++
  }
  return n
}

/**
 * Évalue la fixture dans un bank NEUF (CLAUDE_CONFIG_DIR/HOME temporaires, process
 * enfant) avec les seuils de gate par DÉFAUT (indépendant de toute policy locale),
 * puis compare à la baseline de la fixture. Strict : échec si le score global OU
 * une ancre régresse. Ne réécrit jamais la baseline.
 * @returns {{ ok: boolean, result?: object, check?: object, error?: string }}
 */
function runFixtureCheck(dir = FIXTURE_DIR) {
  const { mkdtempSync } = require('fs')
  const { tmpdir } = require('os')
  const { spawnSync } = require('child_process')
  if (!existsSync(join(dir, 'trajectories.json')) || !existsSync(join(dir, 'anchors.json'))) {
    return { ok: false, error: `fixture incomplète : ${dir}` }
  }
  const baseline = readBaseline(join(dir, 'baseline.json'))
  if (!baseline) return { ok: false, error: `baseline de fixture absente : ${join(dir, 'baseline.json')} (scripts/build-flywheel-fixture.js)` }
  const sandbox = mkdtempSync(join(tmpdir(), 'ada-flywheel-fixture-'))
  const env = { ...process.env, CLAUDE_CONFIG_DIR: sandbox, HOME: sandbox, USERPROFILE: sandbox, ADA_FLYWHEEL_FIXTURE_SANDBOX: sandbox }
  delete env.ADA_PROJECT_ID; delete env.AI_DEV_PROJECT; delete env.ADA_INJECTION_GATE
  const r = spawnSync(process.execPath, [__filename, 'fixture-eval', '--fixture', dir], { env, encoding: 'utf8', timeout: 120000 })
  try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* temp */ }
  if (r.status !== 0) return { ok: false, error: `évaluation de la fixture échouée : ${(r.stderr || '').slice(0, 500)}` }
  let result
  try { result = JSON.parse(r.stdout) } catch { return { ok: false, error: 'sortie fixture-eval illisible' } }
  const check = checkAgainstBaseline(result, baseline)
  return { ok: check.ok && check.regressions.length === 0, result, check }
}

function _cmdFixtureEval(flags) {
  // Garde : ne JAMAIS peupler un bank réel — uniquement le sandbox posé par runFixtureCheck.
  const sb = process.env.ADA_FLYWHEEL_FIXTURE_SANDBOX
  if (!sb || process.env.CLAUDE_CONFIG_DIR !== sb) {
    console.error('fixture-eval : réservé au sandbox de runFixtureCheck (refus de toucher un bank réel)')
    return 2
  }
  const dir = typeof flags.fixture === 'string' ? flags.fixture : FIXTURE_DIR
  loadFixtureIntoBank(dir)
  const { anchors, k } = loadAnchors(join(dir, 'anchors.json'))
  const result = evalAnchors({ anchors, k, recallFn: makeRecallFn(DEFAULTS) })
  console.log(JSON.stringify(result))
  return 0
}

// ── Ancres & baseline ────────────────────────────────────────────────────────

function loadAnchors(path = ANCHORS_PATH) {
  const obj = JSON.parse(readFileSync(path, 'utf8'))
  return { frozen: obj.frozen === true, k: obj.k || 5, anchors: Array.isArray(obj.anchors) ? obj.anchors : [] }
}

function readBaseline(path = BASELINE_PATH) {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch { return null }
}

/** Normalise le champ `anchors` d'un résultat (array evalAnchors OU map id→recall). */
function _anchorMap(anchors) {
  if (Array.isArray(anchors)) return Object.fromEntries(anchors.map((a) => [a.id, a.recall]))
  return anchors && typeof anchors === 'object' ? anchors : {}
}

/**
 * Écrit la baseline de façon MONOTONE : refuse un score strictement inférieur au
 * courant (sauf `--force`). C'est le garde-fou qui empêche de « figer » une régression.
 * @returns {{ written: boolean, reason?: string }}
 */
function writeBaseline(path = BASELINE_PATH, result, opts = {}) {
  const existing = readBaseline(path)
  if (existing && !opts.force && result.score < existing.score - EPS) {
    return { written: false, reason: `monotone: score ${result.score.toFixed(4)} < baseline ${existing.score.toFixed(4)} — régression refusée (utiliser --force pour outrepasser)` }
  }
  const payload = {
    score: result.score,
    k: result.k,
    ts: nowIso(),
    anchors: _anchorMap(result.anchors),
  }
  writeFileSync(path, JSON.stringify(payload, null, 2) + '\n')
  return { written: true }
}

/**
 * Compare un résultat d'éval à la baseline. FAIL-CLOSED : `ok=false` dès que le score
 * global régresse. `regressions` = ancres dont le recall a chuté (détail par ancre).
 * @returns {{ ok: boolean, firstRun?: boolean, delta: number, regressions: object[], score: number, baselineScore: number|null }}
 */
function checkAgainstBaseline(result, baseline) {
  if (!baseline) {
    return { ok: true, firstRun: true, delta: result.score, regressions: [], score: result.score, baselineScore: null }
  }
  const delta = result.score - baseline.score
  const ok = delta >= -EPS
  const baseAnchors = baseline.anchors || {}
  const regressions = []
  for (const a of (result.anchors || [])) {
    const prev = baseAnchors[a.id]
    if (typeof prev === 'number' && a.recall < prev - EPS) {
      regressions.push({ id: a.id, was: prev, now: a.recall, missing: a.missing || [] })
    }
  }
  return { ok, delta, regressions, score: result.score, baselineScore: baseline.score }
}

// ── Policy : apply / revert (fail-closed, idempotent, réversible) ───────────────

/** Ne conserve que les clés policy connues, valeurs numériques finies. */
function _sanitizeParams(params) {
  const out = {}
  const src = params && typeof params === 'object' ? params : {}
  for (const k of Object.keys(DEFAULTS)) {
    const v = src[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}

function _sameParams(a, b) {
  const ka = Object.keys(a || {}).sort(), kb = Object.keys(b || {}).sort()
  if (ka.length !== kb.length) return false
  return ka.every((k, i) => k === kb[i] && a[k] === b[k])
}

function _readActive(policyPath) {
  try { return JSON.parse(readFileSync(policyPath, 'utf8')) }
  catch { return null }
}

/** Restaure `previous` (objet policy complet) OU supprime le fichier (retour aux défauts). */
function _restore(policyPath, previous) {
  if (previous) writeFileSync(policyPath, JSON.stringify(previous, null, 2) + '\n')
  else if (existsSync(policyPath)) rmSync(policyPath)
  resetPolicyCache()
}

/** check IN-PROCESS après écriture de la policy (bank relit via mtime + resetPolicyCache). */
function _defaultCheckFn() {
  resetPolicyCache()
  const { anchors, k } = loadAnchors()
  const result = evalAnchors({ anchors, k, recallFn: defaultRecallFn })
  return checkAgainstBaseline(result, readBaseline())
}

/**
 * Applique une policy : sauvegarde la courante dans `previous`, écrit la nouvelle,
 * lance `check`. Régression → REVERT AUTOMATIQUE (fail-closed). Re-apply identique = no-op.
 * @param {{ policyPath?: string, params: object, checkFn?: Function }} args
 * @returns {{ ok: boolean, noop?: boolean, reverted: boolean, check?: object }}
 */
function applyPolicy({ policyPath = POLICY_PATH, params, checkFn }) {
  const newParams = _sanitizeParams(params)
  const current = _readActive(policyPath)

  if (current && _sameParams(current.params || {}, newParams)) {
    return { ok: true, noop: true, reverted: false }
  }

  const previous = current || null
  const next = { params: newParams, previous, appliedAt: nowIso() }
  writeFileSync(policyPath, JSON.stringify(next, null, 2) + '\n')
  resetPolicyCache()

  const check = (checkFn || _defaultCheckFn)()
  if (check && check.ok === false) {
    _restore(policyPath, previous)
    return { ok: false, reverted: true, check }
  }
  return { ok: true, reverted: false, check }
}

/**
 * Restaure la policy précédente (`previous`). Sans `previous` → supprime le fichier
 * (retour aux défauts). Sans policy active → no-op.
 * @param {{ policyPath?: string }} [args]
 */
function revertPolicy({ policyPath = POLICY_PATH } = {}) {
  const current = _readActive(policyPath)
  if (!current) return { ok: true, noop: true }
  const previous = current.previous || null
  _restore(policyPath, previous)
  return { ok: true, restoredTo: previous ? (previous.params || {}) : null }
}

module.exports = {
  computeRecallAtK, evalAnchors,
  defaultRecallFn, makeRecallFn,
  checkApplicability, loadAnchors, readBaseline, writeBaseline, checkAgainstBaseline,
  applyPolicy, revertPolicy,
  runFixtureCheck, loadFixtureIntoBank,
  ANCHORS_PATH, BASELINE_PATH, FIXTURE_DIR,
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function _fmtPct(x) { return `${(x * 100).toFixed(1)}%` }

function _printEval(result) {
  console.log(`\n${C.bold}Flywheel — recall@${result.k} sur ${result.anchors.length} ancres${C.reset}`)
  console.log('─'.repeat(60))
  for (const a of result.anchors) {
    const ok = a.recall >= 1 - EPS
    const icon = ok ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`
    const detail = ok ? '' : ` ${C.dim}(manque: ${a.missing.join(', ')})${C.reset}`
    console.log(`  ${icon} ${a.id.padEnd(22)} ${_fmtPct(a.recall).padStart(6)}${detail}`)
  }
  console.log('─'.repeat(60))
  console.log(`  ${C.bold}Score global : ${_fmtPct(result.score)}${C.reset}\n`)
}

function _cmdEval(flags) {
  const { anchors, k } = loadAnchors()
  const kk = flags.k ? parseInt(flags.k, 10) : k
  const result = evalAnchors({ anchors, k: kk, recallFn: defaultRecallFn })
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return 0 }
  _printEval(result)
  return 0
}

function _cmdBaseline(flags) {
  const { anchors, k } = loadAnchors()
  const result = evalAnchors({ anchors, k, recallFn: defaultRecallFn })
  const r = writeBaseline(BASELINE_PATH, result, { force: !!flags.force })
  if (!r.written) {
    console.error(`${C.red}✗ baseline refusée${C.reset} — ${r.reason}`)
    return 1
  }
  console.log(`${C.green}✓ baseline figée${C.reset} : score=${_fmtPct(result.score)} (k=${result.k}, ${result.anchors.length} ancres)`)
  return 0
}

function _cmdCheck(flags) {
  // D19 — en CI (--ci / ADA_FLYWHEEL_CI=1) : évaluation RÉELLE de la fixture versionnée.
  if (_isCi(flags) || typeof flags.fixture === 'string') {
    const dir = typeof flags.fixture === 'string' ? flags.fixture : FIXTURE_DIR
    const r = runFixtureCheck(dir)
    if (flags.json) { console.log(JSON.stringify({ mode: 'fixture', fixture: dir, ...r }, null, 2)); return r.ok ? 0 : 1 }
    if (r.error) { console.error(`${C.red}✗ flywheel (fixture)${C.reset} — ${r.error}`); return 1 }
    if (r.ok) {
      console.log(`${C.green}✓ flywheel (fixture CI)${C.reset} — score=${_fmtPct(r.result.score)} vs baseline=${_fmtPct(r.check.baselineScore)} (${r.result.anchors.length} ancres, bank minimal reconstruit)`)
      return 0
    }
    console.error(`${C.red}✗ RÉGRESSION (fixture CI)${C.reset} — score=${_fmtPct(r.result.score)} < baseline=${_fmtPct(r.check.baselineScore)}`)
    for (const x of r.check.regressions) console.error(`    ${C.red}•${C.reset} ${x.id}: ${_fmtPct(x.was)} → ${_fmtPct(x.now)} ${C.dim}(manque: ${(x.missing || []).join(', ')})${C.reset}`)
    return 1
  }
  resetPolicyCache()
  const { anchors, k } = loadAnchors()
  const result = evalAnchors({ anchors, k, recallFn: defaultRecallFn })
  const app = checkApplicability({ trajectoryCount: _trajectoryCount(), result, ci: _isCi(flags) })
  if (!app.applicable) {
    if (flags.json) console.log(JSON.stringify({ ok: true, status: 'not-applicable', reason: app.reason, result }, null, 2))
    else console.log(`${C.yellow}⊘ flywheel non applicable${C.reset} — ${app.reason} (exit 0, baseline inchangée)`)
    return 0
  }
  const baseline = readBaseline()
  const c = checkAgainstBaseline(result, baseline)

  if (flags.json) {
    console.log(JSON.stringify({ ...c, result }, null, 2))
    return c.ok ? 0 : 1
  }

  if (c.firstRun) {
    console.log(`${C.yellow}⚠ aucune baseline${C.reset} — score courant=${_fmtPct(result.score)}. Fige-la : flywheel.js baseline`)
    return 0
  }
  if (c.ok) {
    console.log(`${C.green}✓ check OK${C.reset} — score=${_fmtPct(result.score)} vs baseline=${_fmtPct(c.baselineScore)} (Δ=${(c.delta * 100).toFixed(1)}pts)`)
    if (c.delta > EPS) {
      writeBaseline(BASELINE_PATH, result, { force: true })
      console.log(`  ${C.cyan}↑ baseline montée à ${_fmtPct(result.score)}${C.reset}`)
    }
    return 0
  }
  console.error(`${C.red}✗ RÉGRESSION${C.reset} — score=${_fmtPct(result.score)} < baseline=${_fmtPct(c.baselineScore)} (Δ=${(c.delta * 100).toFixed(1)}pts)`)
  for (const r of c.regressions) {
    console.error(`    ${C.red}•${C.reset} ${r.id}: ${_fmtPct(r.was)} → ${_fmtPct(r.now)} ${C.dim}(manque: ${(r.missing || []).join(', ')})${C.reset}`)
  }
  return 1
}

function _cmdPolicy(args) {
  const sub = args[0]
  if (sub === 'apply') {
    const file = args[1]
    if (!file || !existsSync(file)) { console.error('Usage: flywheel.js policy apply <file.json>'); return 1 }
    let raw
    try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { console.error(`JSON invalide: ${e.message}`); return 1 }
    const params = raw && raw.params ? raw.params : raw
    const res = applyPolicy({ params })
    if (res.noop) { console.log(`${C.dim}= policy déjà active (no-op)${C.reset}`); return 0 }
    if (res.ok) {
      console.log(`${C.green}✓ policy appliquée${C.reset} — ${JSON.stringify(_sanitizeParams(params))} ; check OK`)
      return 0
    }
    console.error(`${C.red}✗ policy REVERT automatique${C.reset} — régression détectée (Δ=${(res.check.delta * 100).toFixed(1)}pts), policy précédente restaurée`)
    for (const r of (res.check.regressions || [])) {
      console.error(`    ${C.red}•${C.reset} ${r.id}: ${_fmtPct(r.was)} → ${_fmtPct(r.now)}`)
    }
    return 1
  }
  if (sub === 'revert') {
    const res = revertPolicy({})
    if (res.noop) { console.log(`${C.dim}= aucune policy active${C.reset}`); return 0 }
    console.log(`${C.green}✓ policy revert${C.reset} → ${res.restoredTo ? JSON.stringify(res.restoredTo) : 'défauts (fichier supprimé)'}`)
    return 0
  }
  if (sub === 'show') {
    const active = _readActive(POLICY_PATH)
    console.log(JSON.stringify({ active: active ? active.params : null, effective: loadPolicy({ fresh: true }), defaults: DEFAULTS }, null, 2))
    return 0
  }
  console.error('Usage: flywheel.js policy <apply <file>|revert|show>')
  return 1
}

function _parseFlags(args) {
  const flags = {}, rest = []
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const key = args[i].slice(2)
      const next = args[i + 1]
      if (next === undefined || next.startsWith('--')) flags[key] = true
      else { flags[key] = next; i++ }
    } else rest.push(args[i])
  }
  return { flags, rest }
}

function main(argv) {
  const cmd = argv[0]
  const { flags, rest } = _parseFlags(argv.slice(1))
  let code = 0
  switch (cmd) {
    case 'eval':     code = _cmdEval(flags); break
    case 'baseline': code = _cmdBaseline(flags); break
    case 'check':    code = _cmdCheck(flags); break
    case 'fixture-eval': code = _cmdFixtureEval(flags); break
    case 'policy':   code = _cmdPolicy(rest); break
    default:
      console.log(`flywheel.js — boucle fermée anti-régression du recall

Usage:
  flywheel.js eval [--json] [--k N]     évalue le recall@k sur les ancres figées
  flywheel.js baseline [--force]         fige le score courant (monotone : refuse une régression)
  flywheel.js check [--json]             eval du bank RÉEL + compare à la baseline (exit 1 si régression)
  flywheel.js check --ci [--fixture <d>] CI : bank minimal versionné (tests/fixtures/flywheel-bank) reconstruit
                                          dans un sandbox, comparé à SA baseline (exit 1 si régression)
  flywheel.js policy apply <file.json>   applique une policy ; régression → revert auto (fail-closed)
  flywheel.js policy revert              restaure la policy précédente
  flywheel.js policy show                affiche la policy active / effective / défauts`)
      code = cmd ? 1 : 0
  }
  process.exit(code)
}

if (require.main === module) main(process.argv.slice(2))
