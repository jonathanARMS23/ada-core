'use strict'
/**
 * coordinator/lib/atomic-json.js — état JSON local robuste (revue de robustesse ada-core
 * 2026-10-12 : R-CORE-05, 07, 08, 12 ; côté CLI de R-APP-12). CommonJS, aucune dépendance.
 *
 * ── PROTOCOLE `~/.ada.json` (commun CLI `ada`, coordinator, Desktop TypeScript) ─────────────
 * Tout écrivain de `~/.ada.json` DOIT suivre exactement ce protocole (le port TypeScript de
 * Desktop en est la copie conforme).
 *
 *  Écriture (toujours sous le verrou ci-dessous)
 *    1. fichier temporaire UNIQUE `~/.ada.json.<pid>.<aléa hex>.tmp` (créé `wx`, mode 0600) ;
 *    2. écriture du JSON (indentation 2, `\n` final) puis `fsync` du fichier temporaire ;
 *    3. copie du fichier ACTUEL vers `~/.ada.json.bak`, seulement s'il se parse correctement
 *       (objet JSON) — copie via un temporaire unique puis `rename` ;
 *    4. `rename(tmp, ~/.ada.json)` (atomique). Un temporaire n'est jamais réutilisé.
 *
 *  Verrou `~/.ada.json.lock`
 *    - créé en mode exclusif (`wx`, 0600) et contient `{"pid":<int>,"token":"<hex>","createdAt":<ms epoch>}`
 *      (`createdAt` peut aussi être lu en chaîne ISO, pour tolérer un autre écrivain) ;
 *    - PÉRIMÉ si son `pid` est mort (`kill(pid, 0)` ⇒ ESRCH), ou si `createdAt` a plus de 30 s
 *      ET que le pid est mort. Un verrou illisible (vide, en cours d'écriture) n'est périmé que si
 *      sa date de modification a plus de 30 s. Un verrou périmé est supprimé après relecture
 *      (contenu inchangé) puis recréé en `wx` ;
 *    - libéré uniquement par son propriétaire (même `token`) ;
 *    - réessais bornés (≈ 2 s, backoff 2→20 ms), puis erreur explicite `ConfigLockTimeoutError`.
 *
 *  Lecture
 *    - absent ⇒ `missing` (premier lancement : l'appelant prend ses valeurs par défaut) ;
 *    - illisible ⇒ on essaie `~/.ada.json.bak` ; s'il se parse, il est RESTAURÉ (sous verrou,
 *      si le verrou est libre) et la lecture continue (`recovered`, avertissement sur stderr) ;
 *    - les deux illisibles ⇒ `ConfigCorruptError` (porte le chemin du fichier). L'appelant sort
 *      avec un code non nul (`CONFIG_EXIT_CODE` = 78, EX_CONFIG) : on n'écrase JAMAIS avec des
 *      valeurs par défaut et on ne bascule jamais en silence sur `~/.claude`.
 *
 *  Mise à jour concurrente (R-CORE-08) : `updateJsonSync(file, fn)` relit sous le verrou et
 *  applique `fn(courant)`. Pour un appelant qui a modifié une copie lue plus tôt (CLI `ada`),
 *  `merge3(base, ours, theirs)` rejoue SES changements (base → ours) sur l'état disque relu
 *  (theirs) : deux commandes concurrentes qui touchent des clés ou éléments différents ne
 *  s'écrasent plus.
 *
 * ── Autres fichiers d'état (state.json d'un run, snapshots) ─────────────────────────────────
 *  `writeJsonAtomic(file, data, {backup:'mirror'})` : tmp unique + fsync + rename, puis miroir
 *  `<fichier>.bak` = dernier état valide écrit. `readJsonTolerant` : principal, sinon miroir.
 */

const fs = require('fs')
const path = require('path')
const { randomBytes } = require('crypto')

const CONFIG_EXIT_CODE = 78
const LOCK_WAIT_MS = 2000
const LOCK_STALE_MS = 30_000

class ConfigCorruptError extends Error {
  constructor(file, cause) {
    super(`fichier de configuration illisible : ${file} (et ${file}.bak absent ou illisible)${cause ? ` — ${cause}` : ''}. ` +
      `Corriger le JSON à la main ou le restaurer ; aucune valeur par défaut n'a été écrite.`)
    this.name = 'ConfigCorruptError'
    this.code = 'EADACONFIGCORRUPT'
    this.file = file
  }
}

class ConfigLockTimeoutError extends Error {
  constructor(lockPath, waitMs) {
    super(`verrou ${lockPath} tenu par un autre processus vivant (attente ${waitMs} ms) — réessayer`)
    this.name = 'ConfigLockTimeoutError'
    this.code = 'EADACONFIGLOCK'
    this.lockPath = lockPath
  }
}

const rand = () => randomBytes(6).toString('hex')
const uniqueTmp = file => `${file}.${process.pid}.${rand()}.tmp`

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return !!e && e.code === 'EPERM' }
}

let sleepCell = null
function sleepSync(ms) {
  if (!sleepCell) sleepCell = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(sleepCell, 0, 0, Math.max(1, ms))
}

// ── Lecture ─────────────────────────────────────────────────────────────────────────────────

/** @returns {{kind:'ok', data:object, raw:string}|{kind:'missing'}|{kind:'corrupt', error:string}} */
function parseFile(file) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e && e.code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'corrupt', error: e.message }
  }
  try {
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { kind: 'corrupt', error: 'racine JSON non objet' }
    return { kind: 'ok', data, raw }
  } catch (e) {
    return { kind: 'corrupt', error: e.message }
  }
}

/**
 * Lecture tolérante : principal, sinon `.bak`.
 * @returns {{status:'ok'|'missing'|'recovered'|'corrupt', data:object|null, error?:string}}
 */
function readJsonTolerant(file) {
  const main = parseFile(file)
  if (main.kind === 'ok') return { status: 'ok', data: main.data }
  if (main.kind === 'missing') return { status: 'missing', data: null }
  const bak = parseFile(`${file}.bak`)
  if (bak.kind === 'ok') return { status: 'recovered', data: bak.data, error: main.error }
  return { status: 'corrupt', data: null, error: main.error }
}

// ── Écriture ────────────────────────────────────────────────────────────────────────────────

/** Écrit `text` dans un temporaire unique + fsync ; `beforeRename()` puis rename atomique. */
function writeFileDurable(target, text, beforeRename, durable = true) {
  const tmp = uniqueTmp(target)
  let fd = null
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeSync(fd, text)
    if (durable) fs.fsyncSync(fd)
    fs.closeSync(fd); fd = null
    if (beforeRename) beforeRename()
    fs.renameSync(tmp, target)
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd) } catch { /* ignore */ }
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw e
  }
}

/**
 * Écriture atomique et durable d'un JSON.
 * @param {string} file
 * @param {object} data
 * @param {{backup?: 'previous'|'mirror'|false}} [opts]
 *   'previous' (protocole ~/.ada.json) : `.bak` = version ACTUELLE si elle se parse ;
 *   'mirror' (state.json) : `.bak` = copie de ce qui vient d'être écrit (dernier état valide).
 */
function writeJsonAtomic(file, data, opts = {}) {
  const backup = opts.backup ?? 'previous'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const text = JSON.stringify(data, null, 2) + '\n'
  // Protocole : tmp + fsync, PUIS copie de l'actuel (s'il se parse) vers .bak, PUIS rename.
  const keepPrevious = () => {
    const cur = parseFile(file)
    if (cur.kind === 'ok') {
      // Sans fsync : la .bak n'est qu'un filet ; le principal, lui, est durable.
      try { writeFileDurable(`${file}.bak`, cur.raw, null, false) } catch { /* sauvegarde best-effort : le principal fait foi */ }
    }
  }
  writeFileDurable(file, text, backup === 'previous' ? keepPrevious : null)
  if (backup === 'mirror') {
    try { writeFileDurable(`${file}.bak`, text, null, false) } catch { /* miroir best-effort */ }
  }
}

// ── Verrou ──────────────────────────────────────────────────────────────────────────────────

function lockIsStale(lockPath, raw, now = Date.now()) {
  let info = null
  try { info = JSON.parse(raw) } catch { info = null }
  const pid = info && Number.isInteger(info.pid) && info.pid > 0 ? info.pid : null
  if (pid === null) {
    // Illisible (vide = création en cours) : périmé seulement après 30 s.
    try { return now - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS } catch { return false }
  }
  if (pid === process.pid) return false
  return !pidAlive(pid)
}

/**
 * Verrou exclusif `<file>.lock` (protocole ci-dessus). Attente SYNCHRONE bornée.
 * @returns {{path:string, token:string, release():void}}
 */
function lockSync(file, opts = {}) {
  const lockPath = `${file}.lock`
  const waitMs = opts.waitMs ?? LOCK_WAIT_MS
  const deadline = Date.now() + waitMs
  const token = randomBytes(16).toString('hex')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), { flag: 'wx', mode: 0o600 })
      let released = false
      return {
        path: lockPath,
        token,
        release() {
          if (released) return
          released = true
          try {
            const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
            if (cur && cur.token === token) fs.unlinkSync(lockPath)
          } catch { /* déjà libéré ou repris */ }
        },
      }
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e
    }
    let raw = null
    try { raw = fs.readFileSync(lockPath, 'utf8') } catch (e) { if (e && e.code === 'ENOENT') continue }
    if (raw !== null && lockIsStale(lockPath, raw)) {
      // Relecture juste avant suppression : on ne supprime que le verrou observé.
      try { if (fs.readFileSync(lockPath, 'utf8') === raw) fs.unlinkSync(lockPath) } catch { /* déjà parti */ }
      continue
    }
    if (Date.now() >= deadline) throw new ConfigLockTimeoutError(lockPath, waitMs)
    sleepSync(Math.min(20, 2 * (attempt + 1), Math.max(1, deadline - Date.now())))
  }
}

// ── API config (~/.ada.json) ───────────────────────────────────────────────────────────────

/**
 * Lecture de `~/.ada.json` selon le protocole : restaure la `.bak` si besoin, lève
 * `ConfigCorruptError` si rien n'est lisible. @returns {{status:'ok'|'missing'|'recovered', data:object|null}}
 */
function readConfig(file, opts = {}) {
  const r = readJsonTolerant(file)
  if (r.status === 'corrupt') throw new ConfigCorruptError(file, r.error)
  if (r.status === 'recovered') {
    let restored = false
    try {
      const l = lockSync(file, { waitMs: 0 })
      try {
        if (parseFile(file).kind === 'corrupt') { writeJsonAtomic(file, r.data, { backup: false }); restored = true }
      } finally { l.release() }
    } catch { /* verrou tenu : un écrivain réécrira le principal */ }
    if (!opts.quiet) process.stderr.write(`[ada] ${file} illisible (${r.error}) — ${restored ? 'restauré depuis' : 'lu depuis'} ${file}.bak\n`)
  }
  return { status: r.status, data: r.data }
}

/**
 * Mise à jour sous verrou : `fn(courant)` rend le nouvel objet (ou `undefined` = aucune écriture).
 * Courant = principal, sinon `.bak`, sinon `opts.initial()` (fichier absent). Illisible ⇒ refus.
 */
function updateJsonSync(file, fn, opts = {}) {
  const l = lockSync(file, opts)
  try {
    const r = readJsonTolerant(file)
    if (r.status === 'corrupt') throw new ConfigCorruptError(file, r.error)
    const current = r.data ?? (opts.initial ? opts.initial() : {})
    const next = fn(JSON.parse(JSON.stringify(current)), r.status)
    if (next === undefined) return current
    // Principal illisible restauré depuis la .bak : ne pas écraser cette .bak par le principal corrompu.
    writeJsonAtomic(file, next, { backup: r.status === 'recovered' ? false : 'previous' })
    return next
  } finally { l.release() }
}

// ── Fusion à trois voies ───────────────────────────────────────────────────────────────────

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))

/**
 * Rejoue les changements `base → ours` sur `theirs` (`undefined` = clé absente).
 * Objets : clé par clé. Tableaux modifiés des deux côtés : éléments retirés par `ours` retirés,
 * éléments ajoutés par `ours` ajoutés (identité = JSON de l'élément). Conflit scalaire : `ours`.
 */
function merge3(base, ours, theirs) {
  if (same(ours, base)) return clone(theirs)
  if (same(theirs, base) || theirs === undefined) return clone(ours)
  if (isObj(ours) && isObj(theirs)) {
    const b = isObj(base) ? base : {}
    const out = {}
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
      const v = merge3(b[k], ours[k], theirs[k])
      if (v !== undefined) out[k] = v
    }
    return out
  }
  if (Array.isArray(ours) && Array.isArray(theirs)) {
    const b = Array.isArray(base) ? base : []
    const key = v => JSON.stringify(v)
    const oursKeys = new Set(ours.map(key))
    const baseKeys = new Set(b.map(key))
    const removed = new Set(b.map(key).filter(k => !oursKeys.has(k)))
    const out = theirs.filter(v => !removed.has(key(v)))
    const outKeys = new Set(out.map(key))
    for (const v of ours) if (!baseKeys.has(key(v)) && !outKeys.has(key(v))) { out.push(clone(v)); outKeys.add(key(v)) }
    return out
  }
  return clone(ours)
}

module.exports = {
  CONFIG_EXIT_CODE,
  LOCK_WAIT_MS,
  LOCK_STALE_MS,
  ConfigCorruptError,
  ConfigLockTimeoutError,
  readJsonTolerant,
  writeJsonAtomic,
  lockSync,
  readConfig,
  updateJsonSync,
  merge3,
  uniqueTmp,
  pidAlive,
}
