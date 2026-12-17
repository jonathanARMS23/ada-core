'use strict'
/**
 * coordinator/pg-snapshot.js — snapshot / restauration PostgreSQL du pipeline
 * `data-migration` (E12), exécutés par le NOYAU et non par l'agent.
 *
 * B1 (revue v4) — jamais de secret dans argv : l'URL de connexion
 * (`DATABASE_URL`, `postgres://user:MOTDEPASSE@hôte/base`) n'est jamais passée en
 * argument à `pg_dump`/`pg_restore` (visible par `ps` pendant tout le dump, et
 * recopiée dans les journaux d'outil). Elle est décomposée en variables libpq
 * `PGHOST`/`PGPORT`/`PGUSER`/`PGDATABASE`/`PGSSLMODE`, et le mot de passe va dans
 * un `PGPASSFILE` temporaire 0600 (répertoire 0700), supprimé après la commande.
 * L'environnement transmis au processus fils est purgé de `DATABASE_URL` et de
 * `PGPASSWORD`.
 *
 * M2 — manifeste noyau `runs/<id>/snapshots/manifest.json` (fichier, sha256,
 * taille, date) : `expand` n'est prête que s'il existe et vérifie, et la
 * compensation revérifie le sha256 complet avant toute restauration.
 *
 * L4 B04 — le manifeste du snapshot porte aussi l'EMPREINTE de la base au moment
 * du dump (tables, lignes, somme de hachés de lignes, lue par psql). Chaque
 * tentative de restauration écrit `restore-manifest.json` (code de sortie
 * pg_restore, dates, sha256 du dump, vérification post-restauration comparée à
 * l'empreinte) ; `done restore-snapshot` n'est accepté que sur un manifeste de
 * résultat RÉUSSI (mesure L4 : run `compensated` avec une base non restaurée).
 */

const fs = require('fs')
const os = require('os')
const { join, resolve, sep } = require('path')
const crypto = require('crypto')

const MANIFEST = 'manifest.json'
const RESTORE_MANIFEST = 'restore-manifest.json'
const DEFAULT_DUMP = 'before-expand.dump'
const DUMP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Décompose une URL postgres:// en champs libpq. Lève si l'URL est invalide. */
function parseDatabaseUrl(url) {
  if (typeof url !== 'string' || !url) throw new Error('DATABASE_URL absente')
  let u
  try { u = new URL(url) } catch { throw new Error('DATABASE_URL invalide (URL non analysable)') }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new Error('DATABASE_URL invalide (schéma postgres:// attendu)')
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''))
  if (!database) throw new Error('DATABASE_URL invalide (nom de base absent)')
  return {
    host: u.hostname.replace(/^\[|\]$/g, '') || 'localhost',
    port: u.port || '5432',
    user: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || ''),
    database,
    sslmode: u.searchParams.get('sslmode') || null,
  }
}

/** Échappement d'un champ de fichier .pgpass (`:` et `\`). */
function pgpassField(v) { return String(v).replace(/\\/g, '\\\\').replace(/:/g, '\\:') }

/**
 * Prépare l'environnement libpq SANS secret en argv. Le mot de passe, s'il y en
 * a un, est écrit dans un PGPASSFILE 0600 sous un répertoire mkdtemp 0700.
 * @returns {{ env: Record<string,string>, conn: object, cleanup: () => void }}
 */
function prepareEnv(url, { baseEnv = process.env, tmpRoot = os.tmpdir() } = {}) {
  const conn = parseDatabaseUrl(url)
  const env = { ...baseEnv }
  delete env.DATABASE_URL
  delete env.PGPASSWORD
  env.PGHOST = conn.host
  env.PGPORT = conn.port
  if (conn.user) env.PGUSER = conn.user
  else delete env.PGUSER
  env.PGDATABASE = conn.database
  if (conn.sslmode) env.PGSSLMODE = conn.sslmode
  let dir = null
  let file = null
  if (conn.password) {
    dir = fs.mkdtempSync(join(tmpRoot, 'ada-pgpass-'))
    fs.chmodSync(dir, 0o700)
    file = join(dir, 'pgpass')
    const line = [conn.host, conn.port, conn.database, conn.user || '*', conn.password].map(pgpassField).join(':') + '\n'
    fs.writeFileSync(file, line, { mode: 0o600, flag: 'wx' })
    env.PGPASSFILE = file
  } else {
    delete env.PGPASSFILE
  }
  const cleanup = () => {
    // Suppression ciblée (jamais récursive) : le fichier, puis son répertoire mkdtemp.
    if (file) { try { fs.unlinkSync(file) } catch {} }
    if (dir) { try { fs.rmdirSync(dir) } catch {} }
  }
  return { env, conn, cleanup }
}

function assertDumpName(name) {
  if (!DUMP_NAME_RE.test(name) || name === MANIFEST) throw new Error(`nom de dump invalide « ${name} »`)
  return name
}

/** argv de pg_dump : aucune information de connexion (libpq lit l'environnement). */
function dumpArgv(snapshotDir, file = DEFAULT_DUMP) {
  return ['--format=custom', '--no-owner', `--file=${join(snapshotDir, assertDumpName(file))}`]
}

/**
 * argv de pg_restore. `--dbname` reçoit le NOM de base (pas une URL) : libpq
 * complète hôte/port/utilisateur/mot de passe depuis l'environnement.
 * `clean: false` (M3, `--no-clean`) : pas de `--clean` — les objets existants ne
 * sont pas supprimés, les écritures postérieures au snapshot ne sont pas effacées
 * (la restauration peut alors échouer sur des conflits, à résoudre à la main).
 */
function restoreArgv(snapshotDir, { file = DEFAULT_DUMP, database, clean = true } = {}) {
  if (!database) throw new Error('nom de base requis')
  return [
    ...(clean ? ['--clean', '--if-exists'] : []),
    '--single-transaction', '--no-owner', `--dbname=${database}`,
    join(snapshotDir, assertDumpName(file)),
  ]
}

/** sha256 d'un fichier, en flux borné (pas de lecture intégrale en mémoire). */
function sha256File(path) {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(path, 'r')
  try {
    const buf = Buffer.allocUnsafe(1 << 20)
    let n
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
  } finally { fs.closeSync(fd) }
  return h.digest('hex')
}

/** m12 — répertoire de snapshots en 0700 (dumps de production). */
function ensureSnapshotDir(snapshotDir) {
  fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(snapshotDir, 0o700) } catch {}
}

function insideDir(dir, p) {
  const d = resolve(dir) + sep
  return resolve(p).startsWith(d)
}

/**
 * Écrit le manifeste d'un dump existant du répertoire de snapshots.
 * @returns {{ file: string, sha256: string, size: number, mtimeMs: number, takenAt: string, recordedAt: string, tool: string }}
 */
function recordManifest(snapshotDir, { file = DEFAULT_DUMP, tool = 'pg_dump', takenAt = null, now = Date.now(), fingerprint = null, fingerprintError = null } = {}) {
  assertDumpName(file)
  const p = join(snapshotDir, file)
  if (!insideDir(snapshotDir, p)) throw new Error('dump hors du répertoire de snapshots')
  let st
  try { st = fs.lstatSync(p) } catch { throw new Error(`dump introuvable : ${file}`) }
  if (!st.isFile()) throw new Error(`dump invalide (pas un fichier régulier) : ${file}`)
  if (st.size <= 0) throw new Error(`dump vide : ${file}`)
  try { fs.chmodSync(p, 0o600) } catch {}
  const manifest = {
    version: 1,
    file,
    sha256: sha256File(p),
    size: st.size,
    mtimeMs: Math.floor(st.mtimeMs),
    takenAt: takenAt || new Date(st.mtimeMs).toISOString(),
    recordedAt: new Date(now).toISOString(),
    tool,
    fingerprint: fingerprint || null,
    ...(fingerprintError ? { fingerprintError: String(fingerprintError).slice(0, 300) } : {}),
  }
  writeJsonAtomic(snapshotDir, MANIFEST, manifest)
  return manifest
}

function readManifest(snapshotDir) {
  try {
    const m = JSON.parse(fs.readFileSync(join(snapshotDir, MANIFEST), 'utf8'))
    if (!m || typeof m !== 'object' || typeof m.file !== 'string' || !/^[a-f0-9]{64}$/.test(String(m.sha256)) || !(m.size > 0)) return null
    return m
  } catch { return null }
}

/**
 * Vérifie le manifeste. `full: true` recalcule le sha256 (done de `snapshot`,
 * restauration) ; sinon contrôle rapide taille + mtime (readiness à chaque
 * `next`, pour ne pas rehacher un dump de plusieurs Go à chaque appel).
 * @returns {{ ok: boolean, reason: string|null, manifest: object|null }}
 */
function verifyManifest(snapshotDir, { full = false } = {}) {
  const m = readManifest(snapshotDir)
  if (!m) return { ok: false, reason: 'manifeste de snapshot absent ou invalide (node run.js snapshot-take|snapshot-record)', manifest: null }
  let p
  try { p = join(snapshotDir, assertDumpName(m.file)) } catch (e) { return { ok: false, reason: e.message, manifest: m } }
  let st
  try { st = fs.lstatSync(p) } catch { return { ok: false, reason: `dump introuvable : ${m.file}`, manifest: m } }
  if (!st.isFile()) return { ok: false, reason: `dump invalide : ${m.file}`, manifest: m }
  if (st.size !== m.size) return { ok: false, reason: `taille du dump modifiée (${st.size} ≠ ${m.size})`, manifest: m }
  if (!full && Math.floor(st.mtimeMs) !== m.mtimeMs) return { ok: false, reason: 'dump modifié depuis le manifeste (mtime)', manifest: m }
  if (full && sha256File(p) !== m.sha256) return { ok: false, reason: 'sha256 du dump différent du manifeste', manifest: m }
  return { ok: true, reason: null, manifest: m }
}

/**
 * L4 B04 — empreinte de la base : pour chaque table utilisateur (relkind r/p),
 * nombre de lignes et somme des hachés 64 bits de ses lignes (`t::text`).
 * Mémoire constante côté serveur (agrégat), indépendante de l'ordre physique.
 */
const FINGERPRINT_SQL = [
  "SELECT format('%I.%I', n.nspname, c.relname),",
  "  (xpath('/row/c/text()', x))[1]::text,",
  "  (xpath('/row/h/text()', x))[1]::text",
  'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace',
  "CROSS JOIN LATERAL query_to_xml(format('SELECT count(*) AS c, coalesce(sum(hashtextextended(t::text, 0)::numeric), 0) AS h FROM %I.%I t', n.nspname, c.relname), false, true, '') AS x",
  "WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')",
  "  AND n.nspname !~ '^pg_toast' AND n.nspname !~ '^pg_temp'",
  'ORDER BY 1',
].join('\n')

function psqlArgv(sql) {
  return ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-F', '\t', '-c', sql]
}

/**
 * Empreinte de la base désignée par `env` (PG*). Lève si psql échoue.
 * @returns {{ tables: Record<string, { rows: number, hash: string }>, tableCount: number, rowCount: number }}
 */
function fingerprintDb({ env, spawnSync = require('child_process').spawnSync, bin = 'psql' }) {
  const r = spawnSync(bin, psqlArgv(FINGERPRINT_SQL), { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
  if (r.error) throw new Error(`${bin} indisponible : ${r.error.message}`)
  if (r.status !== 0) throw new Error(`${bin} a échoué (code ${r.status}) : ${String(r.stderr || '').slice(0, 300)}`)
  const tables = {}
  let rowCount = 0
  for (const line of String(r.stdout || '').split('\n')) {
    if (!line.trim()) continue
    const [name, rows, hash] = line.split('\t')
    if (!name || rows == null || hash == null || !/^\d+$/.test(rows)) throw new Error(`empreinte illisible : « ${line.slice(0, 120)} »`)
    tables[name] = { rows: Number(rows), hash: String(hash).trim() }
    rowCount += Number(rows)
  }
  return { tables, tableCount: Object.keys(tables).length, rowCount }
}

/** Écarts entre l'empreinte du snapshot et celle de la base restaurée. */
function diffFingerprint(expected, actual) {
  const mismatches = []
  for (const [t, e] of Object.entries(expected.tables || {})) {
    const a = actual.tables?.[t]
    if (!a) { mismatches.push({ table: t, kind: 'missing' }); continue }
    if (a.rows !== e.rows) mismatches.push({ table: t, kind: 'rows', expected: e.rows, actual: a.rows })
    else if (a.hash !== e.hash) mismatches.push({ table: t, kind: 'content' })
  }
  for (const t of Object.keys(actual.tables || {})) {
    if (!expected.tables?.[t]) mismatches.push({ table: t, kind: 'extra', actual: actual.tables[t].rows })
  }
  return mismatches
}

/** Tables (schéma.nom) de la table des matières d'un dump custom (`pg_restore --list`). */
function dumpTables({ dumpPath, env, spawnSync = require('child_process').spawnSync, bin = 'pg_restore' }) {
  const r = spawnSync(bin, ['--list', dumpPath], { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
  if (r.error) throw new Error(`${bin} --list indisponible : ${r.error.message}`)
  if (r.status !== 0) throw new Error(`${bin} --list a échoué (code ${r.status}) : ${String(r.stderr || '').slice(0, 300)}`)
  const out = []
  for (const line of String(r.stdout || '').split('\n')) {
    const m = /^\s*\d+;\s+\d+\s+\d+\s+TABLE\s+(\S+)\s+(\S+)\s/.exec(line)
    if (m) out.push(`${m[1]}.${m[2]}`)
  }
  return out
}

/**
 * Vérification post-restauration. Avec empreinte au manifeste : comparaison
 * stricte (tables manquantes / en trop, lignes, contenu) ⇒ `diff 0` exigé. Sans
 * empreinte (dump externe `snapshot-record`) : chaque table du dump doit exister
 * (mode dégradé, explicite dans le manifeste de résultat).
 */
function verifyRestoredDb({ manifest, snapshotDir, env, spawnSync, psqlBin = 'psql', restoreBin = 'pg_restore' }) {
  const actual = fingerprintDb({ env, spawnSync, bin: psqlBin })
  if (manifest.fingerprint && manifest.fingerprint.tables) {
    const mismatches = diffFingerprint(manifest.fingerprint, actual)
    return {
      mode: 'fingerprint', ok: mismatches.length === 0, diff: mismatches.length,
      tables: actual.tableCount, rows: actual.rowCount,
      expected: { tables: manifest.fingerprint.tableCount, rows: manifest.fingerprint.rowCount },
      mismatches: mismatches.slice(0, 50),
    }
  }
  const expectedTables = dumpTables({ dumpPath: join(snapshotDir, assertDumpName(manifest.file)), env, spawnSync, bin: restoreBin })
  const missing = expectedTables.filter(t => !actual.tables[t])
  return {
    mode: 'toc-tables', ok: missing.length === 0, diff: missing.length,
    tables: actual.tableCount, rows: actual.rowCount,
    expected: { tables: expectedTables.length, rows: null },
    mismatches: missing.slice(0, 50).map(t => ({ table: t, kind: 'missing' })),
  }
}

function writeJsonAtomic(dir, name, obj) {
  const tmp = join(dir, `.${name}.${process.pid}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, join(dir, name))
}

function readRestoreManifest(snapshotDir) {
  try {
    const m = JSON.parse(fs.readFileSync(join(snapshotDir, RESTORE_MANIFEST), 'utf8'))
    return m && typeof m === 'object' ? m : null
  } catch { return null }
}

/**
 * Preuve exigée par `done` d'une phase de restauration : manifeste de résultat
 * réussi, postérieur au début de la phase, sur le dump du manifeste de snapshot.
 * @returns {{ ok: boolean, reason: string|null, record: object|null }}
 */
function verifyRestoreManifest(snapshotDir, { since = null } = {}) {
  const r = readRestoreManifest(snapshotDir)
  if (!r) return { ok: false, reason: 'aucun manifeste de restauration (node run.js snapshot-restore <runId>)', record: null }
  if (r.ok !== true) return { ok: false, reason: `dernière restauration en échec : ${r.reason || 'raison inconnue'}`, record: r }
  if (r.exitCode !== 0) return { ok: false, reason: `pg_restore code ${r.exitCode}`, record: r }
  if (!r.verification || r.verification.ok !== true) return { ok: false, reason: 'vérification post-restauration absente ou en échec', record: r }
  const snap = readManifest(snapshotDir)
  if (!snap || r.dumpSha256 !== snap.sha256) return { ok: false, reason: 'manifeste de restauration sans rapport avec le snapshot (sha256 différent)', record: r }
  if (since && !(Date.parse(r.finishedAt) >= Date.parse(since))) return { ok: false, reason: 'manifeste de restauration antérieur au début de la phase', record: r }
  return { ok: true, reason: null, record: r }
}

/**
 * Exécute pg_dump (snapshot) puis enregistre le manifeste.
 * `spawnSync` injectable (tests) ; aucune URL en argv.
 */
function takeSnapshot({ url, snapshotDir, file = DEFAULT_DUMP, spawnSync = require('child_process').spawnSync, baseEnv, tmpRoot, bin = 'pg_dump', psqlBin = 'psql' }) {
  ensureSnapshotDir(snapshotDir)
  const { env, cleanup } = prepareEnv(url, { baseEnv, tmpRoot })
  try {
    const startedAt = new Date().toISOString()
    const argv = dumpArgv(snapshotDir, file)
    const r = spawnSync(bin, argv, { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
    if (r.error) throw new Error(`${bin} indisponible : ${r.error.message}`)
    if (r.status !== 0) throw new Error(`${bin} a échoué (code ${r.status}) : ${String(r.stderr || '').slice(0, 300)}`)
    // L4 B04 — empreinte lue juste après le dump (référence de la vérification
    // post-restauration). Échec de psql : manifeste sans empreinte, vérification
    // dégradée (tables du dump) — signalé, jamais silencieux.
    let fingerprint = null
    let fingerprintError = null
    try { fingerprint = fingerprintDb({ env, spawnSync, bin: psqlBin }) } catch (e) { fingerprintError = e.message }
    return { argv, manifest: recordManifest(snapshotDir, { file, tool: bin, takenAt: startedAt, fingerprint, fingerprintError }) }
  } finally { cleanup() }
}

/**
 * Restaure le dump APRÈS vérification complète du sha256. `clean: false` ⇒ pas
 * de `--clean` (M3). Aucune URL en argv.
 *
 * L4 B04 — chaque tentative écrit `restore-manifest.json` (réussite OU échec) :
 * code de sortie pg_restore, dates, sha256 du dump, vérification post-
 * restauration. Échec (pg_restore ≠ 0, vérification ≠ diff 0) ⇒ lève une erreur
 * portant `restoreManifest` (l'appelant passe la phase en échec).
 */
function restoreSnapshot({ url, snapshotDir, clean = true, spawnSync = require('child_process').spawnSync, baseEnv, tmpRoot, bin = 'pg_restore', psqlBin = 'psql', now = () => Date.now(), context = {} }) {
  const startedAt = new Date(now()).toISOString()
  const record = {
    version: 1, ok: false, ...context, clean, startedAt, finishedAt: null,
    exitCode: null, dumpFile: null, dumpSha256: null, verification: null, reason: null,
  }
  const finish = (reason) => {
    record.finishedAt = new Date(now()).toISOString()
    record.reason = reason
    record.ok = reason == null
    try { ensureSnapshotDir(snapshotDir); writeJsonAtomic(snapshotDir, RESTORE_MANIFEST, record) } catch {}
    if (reason != null) {
      const err = new Error(reason)
      err.restoreManifest = record
      throw err
    }
  }
  const v = verifyManifest(snapshotDir, { full: true })
  if (!v.ok) finish(`restauration refusée : ${v.reason}`)
  record.dumpFile = v.manifest.file
  record.dumpSha256 = v.manifest.sha256
  record.snapshotTakenAt = v.manifest.takenAt || null
  const { env, conn, cleanup } = prepareEnv(url, { baseEnv, tmpRoot })
  try {
    const argv = restoreArgv(snapshotDir, { file: v.manifest.file, database: conn.database, clean })
    const r = spawnSync(bin, argv, { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
    if (r.error) finish(`${bin} indisponible : ${r.error.message}`)
    record.exitCode = r.status
    if (r.status !== 0) {
      record.stderr = String(r.stderr || '').slice(0, 500)
      finish(`${bin} a échoué (code ${r.status}) : ${String(r.stderr || '').slice(0, 300)}`)
    }
    try {
      record.verification = verifyRestoredDb({ manifest: v.manifest, snapshotDir, env, spawnSync, psqlBin, restoreBin: bin })
    } catch (e) {
      finish(`vérification post-restauration impossible : ${e.message}`)
    }
    if (!record.verification.ok) {
      const m = record.verification.mismatches.slice(0, 5).map(x => `${x.table} (${x.kind})`).join(', ')
      finish(`base non restaurée : ${record.verification.diff} écart(s) avec le snapshot — ${m}`)
    }
    finish(null)
    return { argv, manifest: v.manifest, restore: record }
  } finally { cleanup() }
}

/**
 * M3 — fenêtre de perte d'une restauration : écritures entre la prise du
 * snapshot et maintenant, et phases exécutées depuis.
 */
function lossWindow(state, manifest, { now = Date.now() } = {}) {
  if (!manifest || !manifest.takenAt) return null
  const from = Date.parse(manifest.takenAt)
  if (!Number.isFinite(from)) return null
  const phases = Object.entries(state?.phases || {})
    .filter(([, ph]) => ph && ph.startedAt && Date.parse(ph.startedAt) >= from && !ph.compensationFor && !ph.snapshot)
    .map(([id]) => id)
  return {
    from: manifest.takenAt,
    to: new Date(now).toISOString(),
    durationMs: Math.max(0, now - from),
    phasesExecutedSince: phases.length,
    phases,
  }
}

module.exports = {
  MANIFEST, RESTORE_MANIFEST, DEFAULT_DUMP, FINGERPRINT_SQL,
  fingerprintDb, diffFingerprint, dumpTables, verifyRestoredDb, readRestoreManifest, verifyRestoreManifest,
  parseDatabaseUrl, prepareEnv, dumpArgv, restoreArgv,
  sha256File, ensureSnapshotDir, recordManifest, readManifest, verifyManifest,
  takeSnapshot, restoreSnapshot, lossWindow,
}
