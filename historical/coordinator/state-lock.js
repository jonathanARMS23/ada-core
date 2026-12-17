#!/usr/bin/env node
'use strict'
/**
 * coordinator/state-lock.js — verrou de fichier et écriture d'état JSON partagés (lot D,
 * audit multi-moteur 2026-10-10 §5 RC9). CommonJS, aucune dépendance.
 *
 * Remplace les verrous recopiés (`engine-registry.js`, `engine-quota.ts`, `engine-router*.js`,
 * `router.js`) qui étaient volables sur la seule `mtime`, supprimés sans vérifier leur
 * propriétaire, créés vides (`openSync('wx')`) et attendus par `Atomics.wait` sur le thread
 * principal. Port TypeScript strictement équivalent côté Nest :
 * `ada-api-nest/src/orchestration/state-lock.ts` (l'image Docker de Nest n'embarque pas
 * `.claude/`, d'où un port testé contre les mêmes vecteurs :
 * `.claude/tests/fixtures/state-lock-vectors.json`). Les deux sont interopérables sur disque.
 *
 * ── Protocole du verrou `<fichier>.lock` ──────────────────────────────────────────────────
 *  - Contenu : `{"v":1,"pid":…,"host":…,"token":…,"at":…}`. Création ATOMIQUE AVEC CONTENU :
 *    fichier temporaire privé puis `link(tmp, lock)` (EEXIST ⇒ tenu). Un lecteur ne voit donc
 *    jamais un verrou vide ou à moitié écrit.
 *  - Vol : uniquement si le `pid` détenteur est MORT sur le même hôte (`kill(pid, 0)` ⇒ ESRCH).
 *    Jamais sur la `mtime` : un détenteur lent mais vivant n'est jamais dépossédé. Seule
 *    exception : un verrou SANS propriétaire lisible (format hérité vide ou illisible — jamais
 *    produit par ce module) est repris après `legacyStaleMs` (30 s), sinon un ancien processus
 *    mort laisserait un verrou éternel.
 *  - Vol sans TOCTOU : le voleur prend d'abord le verrou de reprise propre au jeton observé,
 *    `<lock>.takeover-<id>` (même protocole, récursif), RELIT le verrou sous ce mutex et ne le
 *    supprime que s'il porte toujours le même identifiant et reste volable. Un jeton mort ne
 *    réapparaît jamais (aléatoire 128 bits), donc deux voleurs ne peuvent pas supprimer chacun
 *    un verrou différent (preuve par model checking : tests/coordinator/state-lock.test.js).
 *  - Libération conditionnelle : on ne supprime le verrou que s'il porte notre jeton.
 *  - Attente : `lock()`/`withLock()`/`update()` sont ASYNCHRONES (setTimeout, backoff avec
 *    jitter). Les variantes `*Sync` utilisent `Atomics.wait` et sont réservées aux CLI
 *    (`ada run`, scripts) : ne jamais les appeler depuis un serveur (control-server, Nest).
 *
 * ── Fichier d'état JSON ────────────────────────────────────────────────────────────────────
 *  - Écriture : `<fichier>.<pid>.<rand>.tmp` + `rename` atomique, puis même chose pour
 *    le miroir `<fichier>.bak` (dernier état valide écrit par ce module).
 *  - Lecture : `ok` | `missing` | `recovered` (principal illisible, miroir valide) | `corrupt`.
 *  - Mise à jour sous verrou (`update`/`updateSync`/`tryUpdate`) : un principal illisible part
 *    en quarantaine `<fichier>.corrupt-<ts>` (jamais lu comme vide puis écrasé). Si le miroir est
 *    valide, la mise à jour repart de lui ; sinon elle est REFUSÉE (`StateCorruptError`).
 *
 * ── API (lots C et F : engine-router.js, engine-router.service.ts, router.js) ─────────────
 *  lockPathFor(file)                       → `${file}.lock`
 *  tryLock(file, opts?)                    → Lock | null    (une tentative, sans attente)
 *  lock(file, {waitMs})                    → Promise<Lock>  (LockTimeoutError au-delà)
 *  lockSync(file, {waitMs})                → Lock           (CLI uniquement)
 *  withLock(file, fn, opts) / withLockSync → valeur de fn, verrou toujours libéré
 *  readState(file)                         → {status, data, error?}
 *  writeState(file, data)                  → écriture atomique + miroir (appelant SOUS verrou)
 *  update(file, mutate, opts)              → Promise<résultat de mutate(draft, ctx)>
 *  updateSync(file, mutate, opts)          → idem, CLI uniquement
 *  tryUpdate(file, mutate, opts)           → {done:true, result} | {done:false} (sans attente)
 *     `mutate(draft, ctx)` est SYNCHRONE, modifie `draft` en place ; `ctx.skip()` évite
 *     l'écriture ; `ctx.status` = statut de lecture. opts : {waitMs, initial(), onEvent(e)}.
 *  Lock = { file, path, token, release() }
 *  Garde : sous un runner de test, writeState, update, updateSync, tryUpdate hors tmpdir ⇒ RealProfileWriteInTestError.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { randomBytes } = require('crypto')

const LOCK_FORMAT_VERSION = 1
const DEFAULT_WAIT_MS = 2000
/** Verrou sans propriétaire lisible (format hérité) : repris au-delà de ce délai. */
const LEGACY_STALE_MS = 30_000
/** Profondeur maximale de reprise imbriquée (verrou de reprise d'un verrou de reprise…). */
const MAX_TAKEOVER_DEPTH = 3
const HOST = os.hostname()

class LockTimeoutError extends Error {
  constructor(lockPath, waitMs) {
    super(`verrou ${lockPath} tenu par un autre processus vivant (attente ${waitMs} ms)`)
    this.name = 'LockTimeoutError'
    this.code = 'ELOCKTIMEOUT'
    this.lockPath = lockPath
  }
}

/**
 * Garde anti-fuite des tests : sous un runner de test (VITEST, NODE_TEST_CONTEXT, JEST_WORKER_ID,
 * ADA_TEST=1), toute écriture d'état hors de `os.tmpdir()` et des répertoires de
 * `ADA_TEST_ALLOW_DIR` (séparés par `path.delimiter`) est refusée. Aucun effet hors runner.
 * Motif : trois fuites de tests vers un profil réel (~/.claude-pro, ~/.claude-perso).
 */
class RealProfileWriteInTestError extends Error {
  constructor(target) {
    super(`écriture d'état refusée sous un runner de test hors du répertoire temporaire : ${target} (isoler CLAUDE_CONFIG_DIR/HOME par mkdtemp, ou ADA_TEST_ALLOW_DIR)`)
    this.name = 'RealProfileWriteInTestError'
    this.code = 'EREALPROFILEWRITE'
    this.target = target
  }
}

function underTestRunner(env = process.env) {
  return !!(env.VITEST || env.NODE_TEST_CONTEXT || env.JEST_WORKER_ID || env.ADA_TEST === '1')
}

/** Chemin réel du plus proche ancêtre existant (résout /var → /private/var sur macOS). */
function realish(p) {
  let cur = path.resolve(p)
  const rest = []
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()) } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return path.resolve(p)
      rest.push(path.basename(cur)); cur = parent
    }
  }
}

function isUnder(target, base) {
  const rel = path.relative(base, target)
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

function assertTestWriteAllowed(file, env = process.env) {
  if (!underTestRunner(env)) return
  const bases = [os.tmpdir(), ...String(env.ADA_TEST_ALLOW_DIR || '').split(path.delimiter).filter(Boolean)]
  const allowed = bases.flatMap(b => [path.resolve(b), realish(b)])
  // Le chemin demandé ET son chemin réel (liens symboliques résolus) doivent être autorisés :
  // un profil tmp dont `coordinator/` pointe vers le dépôt n'est pas un tmp (fuite lot C, 2026-10-11).
  const ok = t => allowed.some(base => isUnder(t, base))
  if (ok(path.resolve(file)) && ok(realish(file))) return
  throw new RealProfileWriteInTestError(realish(file))
}

class StateCorruptError extends Error {
  constructor(file, quarantinedTo, cause) {
    super(`fichier d'état illisible ${file} : mis en quarantaine (${quarantinedTo}), écriture refusée${cause ? ` — ${cause}` : ''}`)
    this.name = 'StateCorruptError'
    this.code = 'ESTATECORRUPT'
    this.file = file
    this.quarantinedTo = quarantinedTo
  }
}

// ── Algorithme (pur : générateurs d'opérations) ─────────────────────────────────────────────
// Chaque `yield` est une opération atomique sur le système de fichiers. Le même générateur est
// exécuté par le driver réel (`realOps`) et par le model checker en mémoire des tests.
//   {op:'create', path, content} → {ok}        création exclusive avec contenu (link)
//   {op:'read', path}            → null | {raw, ino, mtimeMs, size}
//   {op:'unlink', path}          → undefined
//   {op:'alive', pid}            → boolean
//   {op:'now'}                   → ms epoch

function lockPathFor(file) { return `${file}.lock` }

/** Analyse le contenu d'un verrou. `id` identifie CETTE instance de verrou (jeton, ou inode+mtime hérité). */
function parseLock(rec) {
  const legacyId = `legacy-${rec.ino}-${Math.floor(rec.mtimeMs)}-${rec.size}`
  const raw = String(rec.raw ?? '').trim()
  if (/^\d+$/.test(raw)) {
    // Format hérité (`engine-router.js`, `router.js`) : le pid seul.
    return { id: legacyId, pid: Number(raw), host: null, token: null, at: null, ownerless: false, legacy: true, mtimeMs: rec.mtimeMs }
  }
  let o = null
  try { o = JSON.parse(raw) } catch { o = null }
  if (!o || typeof o !== 'object' || Array.isArray(o)) {
    return { id: legacyId, pid: null, host: null, token: null, at: null, ownerless: true, legacy: true, mtimeMs: rec.mtimeMs }
  }
  const pid = Number.isInteger(o.pid) && o.pid > 0 ? o.pid : null
  const token = typeof o.token === 'string' && o.token ? o.token : null
  return {
    id: token ? `t-${token}` : legacyId,
    pid,
    host: typeof o.host === 'string' && o.host ? o.host : null,
    token,
    at: typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : null,
    ownerless: pid === null && token === null,
    legacy: token === null,
    mtimeMs: rec.mtimeMs,
  }
}

function takeoverPathFor(lockPath, id) {
  return `${lockPath}.takeover-${String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)}`
}

function lockContent(me, now) {
  return JSON.stringify({ v: LOCK_FORMAT_VERSION, pid: me.pid, host: me.host, token: me.token, at: now })
}

/**
 * Le verrou observé peut-il être volé ?
 * policy : { pid, host, legacyStaleMs, leaseMs (null = pas de bail : vol seulement si pid mort) }
 */
function* stealableSteps(info, policy) {
  const now = yield { op: 'now' }
  if (info.ownerless) return now - info.mtimeMs > policy.legacyStaleMs
  if (policy.leaseMs != null) {
    const at = info.at ?? info.mtimeMs
    if (now - at > policy.leaseMs) return true
  }
  if (info.pid === null) return false
  if (info.host && info.host !== policy.host) return false // pid d'un autre hôte : invérifiable ⇒ jamais volé
  if (info.pid === policy.pid) return false // notre propre processus est vivant
  return !(yield { op: 'alive', pid: info.pid })
}

/** Une tentative d'acquisition (sans attente). Rend true si `me` détient `lockPath`. */
function* acquireSteps(lockPath, me, policy, depth = 0) {
  const content = lockContent(me, yield { op: 'now' })
  if ((yield { op: 'create', path: lockPath, content }).ok) return true
  const cur = yield { op: 'read', path: lockPath }
  if (!cur) return (yield { op: 'create', path: lockPath, content }).ok // libéré entre-temps
  const info = parseLock(cur)
  if (!(yield* stealableSteps(info, policy))) return false
  if (depth >= MAX_TAKEOVER_DEPTH) return false
  const tk = takeoverPathFor(lockPath, info.id)
  if (!(yield* acquireSteps(tk, me, policy.takeover || policy, depth + 1))) return false
  try {
    const again = yield { op: 'read', path: lockPath }
    if (again) {
      const ai = parseLock(again)
      // Compare-and-delete sous le mutex propre à ce jeton : même instance ET toujours volable.
      if (ai.id === info.id && (yield* stealableSteps(ai, policy))) yield { op: 'unlink', path: lockPath }
    }
  } finally {
    yield* releaseSteps(tk, me)
  }
  return (yield { op: 'create', path: lockPath, content }).ok
}

/** Libération conditionnelle : supprime le verrou seulement s'il porte notre jeton. */
function* releaseSteps(lockPath, me) {
  const cur = yield { op: 'read', path: lockPath }
  if (cur && parseLock(cur).token === me.token) yield { op: 'unlink', path: lockPath }
}

// ── Driver réel ─────────────────────────────────────────────────────────────────────────────

function rand() { return randomBytes(6).toString('hex') }

function ensureDir(file) {
  const dir = path.dirname(file)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return !!e && e.code === 'EPERM' }
}

const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'])

function createExclusive(p, content) {
  const tmp = `${p}.${process.pid}.${rand()}.tmp`
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
  try {
    fs.linkSync(tmp, p)
    return { ok: true }
  } catch (e) {
    if (e && e.code === 'EEXIST') return { ok: false }
    if (e && LINK_UNSUPPORTED.has(e.code)) {
      // FS sans liens physiques : création O_EXCL puis écriture. La fenêtre « verrou vide » est
      // alors tenue pour OCCUPÉE (sans propriétaire ⇒ jamais volée avant legacyStaleMs).
      try { fs.writeFileSync(p, content, { flag: 'wx', mode: 0o600 }); return { ok: true } } catch (e2) {
        if (e2 && e2.code === 'EEXIST') return { ok: false }
        throw e2
      }
    }
    throw e
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* déjà retiré */ }
  }
}

function readRecord(p) {
  let fd
  try { fd = fs.openSync(p, 'r') } catch (e) { if (e && e.code === 'ENOENT') return null; throw e }
  try {
    const st = fs.fstatSync(fd)
    const raw = fs.readFileSync(fd, 'utf8')
    return { raw, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size }
  } finally { fs.closeSync(fd) }
}

function realOps(nowFn) {
  return {
    create: o => createExclusive(o.path, o.content),
    read: o => readRecord(o.path),
    unlink: o => { try { fs.unlinkSync(o.path) } catch (e) { if (!e || e.code !== 'ENOENT') throw e } },
    alive: o => pidAlive(o.pid),
    now: () => (nowFn ? nowFn() : Date.now()),
  }
}

function run(gen, ops) {
  let r = gen.next()
  while (!r.done) r = gen.next(ops[r.value.op](r.value))
  return r.value
}

function statePolicy(opts = {}) {
  return { pid: process.pid, host: HOST, legacyStaleMs: opts.legacyStaleMs ?? LEGACY_STALE_MS, leaseMs: null }
}

function newOwner() { return { pid: process.pid, host: HOST, token: randomBytes(16).toString('hex') } }

/** Une tentative non bloquante. Rend un `Lock` ou `null` (tenu par un processus vivant). */
function tryLock(file, opts = {}) {
  ensureDir(file)
  const lp = lockPathFor(file)
  const me = newOwner()
  const ops = realOps(opts.now)
  if (!run(acquireSteps(lp, me, statePolicy(opts)), ops)) return null
  let released = false
  return {
    file, path: lp, token: me.token,
    release() {
      if (released) return
      released = true
      run(releaseSteps(lp, me), ops)
    },
  }
}

function backoff(attempt) {
  const base = Math.min(2 * 2 ** attempt, 20)
  return Math.max(1, Math.round(base * (0.5 + Math.random())))
}

/** Acquisition avec attente ASYNCHRONE (jamais de blocage du thread). */
async function lock(file, opts = {}) {
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS
  const deadline = Date.now() + waitMs
  for (let attempt = 0; ; attempt++) {
    const l = tryLock(file, opts)
    if (l) return l
    if (Date.now() >= deadline) throw new LockTimeoutError(lockPathFor(file), waitMs)
    await new Promise(r => setTimeout(r, Math.min(backoff(attempt), Math.max(1, deadline - Date.now()))))
  }
}

let sleepCell = null
/** Acquisition avec attente SYNCHRONE (`Atomics.wait`) — réservée aux CLI. */
function lockSync(file, opts = {}) {
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS
  const deadline = Date.now() + waitMs
  for (let attempt = 0; ; attempt++) {
    const l = tryLock(file, opts)
    if (l) return l
    if (Date.now() >= deadline) throw new LockTimeoutError(lockPathFor(file), waitMs)
    if (!sleepCell) sleepCell = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(sleepCell, 0, 0, Math.min(backoff(attempt), Math.max(1, deadline - Date.now())))
  }
}

async function withLock(file, fn, opts = {}) {
  const l = await lock(file, opts)
  try { return await fn() } finally { l.release() }
}

function withLockSync(file, fn, opts = {}) {
  const l = lockSync(file, opts)
  try { return fn() } finally { l.release() }
}

// ── État JSON ───────────────────────────────────────────────────────────────────────────────

function backupPathFor(file) { return `${file}.bak` }

function readJson(p) {
  let raw
  try { raw = fs.readFileSync(p, 'utf8') } catch (e) {
    if (e && e.code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'corrupt', error: e.message }
  }
  try {
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { kind: 'corrupt', error: 'racine JSON non objet' }
    return { kind: 'ok', data }
  } catch (e) {
    return { kind: 'corrupt', error: e.message }
  }
}

/**
 * Lecture sans verrou (les écritures sont atomiques : jamais de fichier à moitié écrit par ce module).
 * @returns {{status:'ok'|'missing'|'recovered'|'corrupt', data:object|null, error?:string}}
 */
function readState(file) {
  const main = readJson(file)
  if (main.kind === 'ok') return { status: 'ok', data: main.data }
  if (main.kind === 'missing') return { status: 'missing', data: null }
  const bak = readJson(backupPathFor(file))
  if (bak.kind === 'ok') return { status: 'recovered', data: bak.data, error: main.error }
  return { status: 'corrupt', data: null, error: main.error }
}

function atomicWrite(p, text) {
  const tmp = `${p}.${process.pid}.${rand()}.tmp`
  let fd = null
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeSync(fd, text)
    // Pas de fsync : il coûte ~5 ms par écriture sous verrou (débit 6b ÷ 30). Une perte de
    // courant peut laisser un principal vide ; il est alors lu depuis le miroir `.bak`.
    fs.closeSync(fd); fd = null
    fs.renameSync(tmp, p)
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd) } catch { /* ignore */ }
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw e
  }
}

/** Écriture atomique + miroir. À appeler SOUS verrou (ou via update*). */
function writeState(file, data) {
  assertTestWriteAllowed(file)
  ensureDir(file)
  const text = JSON.stringify(data, null, 2) + '\n'
  atomicWrite(file, text)
  try { atomicWrite(backupPathFor(file), text) } catch { /* miroir best-effort : le principal fait foi */ }
}

/** Déplace un fichier illisible en `<fichier>.corrupt-<ts>` (jamais écrasé ni supprimé). */
function quarantine(file) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = `${file}.corrupt-${ts}-${rand()}`
  fs.renameSync(file, dest)
  return dest
}

/** Corps d'une mise à jour, verrou TENU par l'appelant. */
function applyUpdate(file, mutate, opts = {}) {
  const r = readState(file)
  let base
  if (r.status === 'ok') base = r.data
  else if (r.status === 'missing') base = opts.initial ? opts.initial() : {}
  else {
    let q = null
    try { q = quarantine(file) } catch (e) { if (!e || e.code !== 'ENOENT') throw e }
    if (opts.onEvent) opts.onEvent({ type: 'quarantined', file, quarantinedTo: q, recovered: r.status === 'recovered', error: r.error })
    if (r.status === 'corrupt') throw new StateCorruptError(file, q, r.error)
    base = r.data
  }
  const draft = JSON.parse(JSON.stringify(base))
  let skip = false
  const result = mutate(draft, { status: r.status, skip() { skip = true } })
  // Principal restauré depuis le miroir : toujours réécrit (sinon il resterait « absent »).
  if (!skip || r.status === 'recovered') writeState(file, draft)
  return result
}

async function update(file, mutate, opts = {}) {
  assertTestWriteAllowed(file)
  const l = await lock(file, opts)
  try { return applyUpdate(file, mutate, opts) } finally { l.release() }
}

function updateSync(file, mutate, opts = {}) {
  assertTestWriteAllowed(file)
  const l = lockSync(file, opts)
  try { return applyUpdate(file, mutate, opts) } finally { l.release() }
}

/** Mise à jour en une tentative, sans attente : `{done:false}` si le verrou est tenu. */
function tryUpdate(file, mutate, opts = {}) {
  assertTestWriteAllowed(file)
  const l = tryLock(file, opts)
  if (!l) return { done: false }
  try { return { done: true, result: applyUpdate(file, mutate, opts) } } finally { l.release() }
}

module.exports = {
  DEFAULT_WAIT_MS,
  LEGACY_STALE_MS,
  MAX_TAKEOVER_DEPTH,
  LockTimeoutError,
  StateCorruptError,
  RealProfileWriteInTestError,
  assertTestWriteAllowed,
  underTestRunner,
  lockPathFor,
  backupPathFor,
  tryLock,
  lock,
  lockSync,
  withLock,
  withLockSync,
  readState,
  writeState,
  quarantine,
  update,
  updateSync,
  tryUpdate,
  // Internes exposés pour le model checking et le port Nest (mêmes vecteurs de test).
  _internals: { parseLock, takeoverPathFor, lockContent, stealableSteps, acquireSteps, releaseSteps, statePolicy, run, pidAlive },
}
