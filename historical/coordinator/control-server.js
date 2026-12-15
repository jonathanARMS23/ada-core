#!/usr/bin/env node
'use strict'
/**
 * coordinator/control-server.js — Control Server du plan de contrôle ADA (P0).
 *
 * Réf : ADR-016 (control-plane-protocol) §1 transport/framing/auth, §2 catalogue
 * de méthodes, §3 events, §7 lifecycle, §8 erreurs, §9 sécurité.
 * Réf : ROADMAP-control-plane (P0) — règle « seul le Control Server mute state.json ».
 *
 * Responsabilités :
 *   - Transport : UDS `<profileDir>/control.sock` (perms 0600 ; repli court
 *     `os.tmpdir()/ada-<hash>.sock` publié dans `control.sock.path` si le chemin
 *     dépasse sun_path) ; fallback TCP
 *     127.0.0.1:<port> si ADA_CONTROL_TCP est défini (jamais 0.0.0.0).
 *   - Framing : JSON-RPC 2.0 sur NDJSON (une frame = une ligne JSON + \n).
 *   - Auth : HMAC par frame via ipc-canonical (octets identiques émetteur/vérif).
 *   - Handshake `hello` obligatoire (protocolVersion semver, profile).
 *   - Méthodes in-process (require) : run.* / router.* / bank.* / provider.* /
 *     cost.* / metrics.* / budget.* / capabilities.* / health.*.
 *   - Events normalisés : écrits dans events.ndjson par ipc-emit.js (le push
 *     `subscribe`/`emitEvent` a été retiré, 2026-10-08 : aucun handler n'émettait).
 *   - PID file `<profileDir>/control.pid`, SIGTERM gracieux (drain).
 *
 * Zéro dépendance externe (net / crypto / fs natifs).
 */

const net  = require('net')
const fs   = require('fs')
const os   = require('os')
const path = require('path')
const { randomUUID } = require('crypto')

const { sign, verify, attachSignature } = require('./ipc-canonical.js')
const ipcAuth = require('./ipc-auth.js')

// ── Constantes protocole (ADR-016 §1, §7) ────────────────────────────────────

const PROTOCOL_VERSION = '1.0.0'

// ── Codes d'erreur (ADR-016 §8) ───────────────────────────────────────────────
// JSON-RPC standard (négatifs) + domaine ADA (1000+).
const ERR = {
  PARSE:            -32700,  // JSON invalide
  INVALID_REQUEST:  -32600,  // frame non conforme JSON-RPC
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS:   -32602,
  INTERNAL:         -32603,
  // Domaine ADA (ADR-016 §8)
  RUN_NOT_FOUND:    1001,    // RUN_NOT_FOUND — runId inconnu
  LOCKED:           1002,    // PHASE_LOCKED — lock runs/<id>.lock détenu
  BUDGET_EXCEEDED:  1003,    // BUDGET_EXCEEDED
  PROFILE_MISMATCH: 1004,    // PROFILE_MISMATCH
  PROTOCOL_INCOMPAT:1005,    // PROTOCOL_VERSION_UNSUPPORTED
  CLAUDE_EXEC_FAILED:1006,   // CLAUDE_EXEC_FAILED (réservé spawn `claude` — P1)
  // Auth HMAC : non listé dans §8 ; surfacé en -32600 (requête invalide au transport).
  AUTH_FAILED:      -32600,
  NOT_HANDSHAKED:   -32600,  // méthode appelée hors séquence (avant `hello`)
}

// ── Résolution profil / chemins ───────────────────────────────────────────────

function resolveProfileDir() {
  return require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname })
}

function profileName(profileDir) {
  // ~/.claude-pro → "claude-pro" ; ~/.claude → "claude"
  return path.basename(profileDir).replace(/^\./, '')
}

// ── Erreur taggée (levée par les handlers, mappée en JSON-RPC error) ──────────

class ControlError extends Error {
  /** @param {number} code @param {string} message @param {unknown} [data] */
  constructor(code, message, data) {
    super(message)
    this.code = code
    this.data = data
  }
}

// ── Harnais run.* CLI : intercepte process.exit + capture stdout ──────────────
//
// Les commandes cmd* de run.js sont orientées CLI : elles appellent process.exit()
// et écrivent sur stdout/stderr. Pour les exécuter in-process sans tuer le daemon,
// on intercepte process.exit (→ throw taggé) et on capture les écritures stdout.
//
// Mappe les messages connus vers les codes ADR-016 §8.

/**
 * @param {() => unknown} fn
 * @returns {{ stdout: string, stderr: string, result: unknown }}
 */
function runCliHarness(fn) {
  const realExit  = process.exit
  const realOut   = process.stdout.write.bind(process.stdout)
  const realErr   = process.stderr.write.bind(process.stderr)
  let stdout = ''
  let stderr = ''
  /** @type {{ code: number } | null} */
  let exitSignal = null

  // @ts-ignore — override volontaire et restauré dans finally
  process.exit = (code = 0) => { exitSignal = { code: code | 0 }; throw new __ExitInterrupt(code | 0) }
  // @ts-ignore
  process.stdout.write = (chunk, ...a) => { stdout += String(chunk); return true }
  // @ts-ignore
  process.stderr.write = (chunk, ...a) => { stderr += String(chunk); return true }

  let result
  try {
    result = fn()
  } catch (e) {
    if (!(e instanceof __ExitInterrupt)) {
      // erreur réelle d'un handler → restaurer puis remonter telle quelle
      process.exit = realExit
      process.stdout.write = realOut
      process.stderr.write = realErr
      throw e
    }
    // process.exit intercepté : décider succès / échec selon le code + le texte
  } finally {
    process.exit = realExit
    process.stdout.write = realOut
    process.stderr.write = realErr
  }

  if (exitSignal && exitSignal.code !== 0) {
    const txt = stdout + '\n' + stderr
    throw mapCliFailure(txt, exitSignal.code)
  }

  return { stdout, stderr, result }
}

class __ExitInterrupt extends Error {
  constructor(code) { super('process.exit(' + code + ')'); this.code = code }
}

/**
 * Mappe un échec CLI (texte stdout+stderr) vers un ControlError ADR-016 §8.
 * @param {string} text
 * @param {number} code
 * @returns {ControlError}
 */
function mapCliFailure(text, code) {
  const t = text || ''
  if (/Run not found/i.test(t))          return new ControlError(ERR.RUN_NOT_FOUND, t.trim() || 'Run not found')
  if (/verrouill|locked/i.test(t))       return new ControlError(ERR.LOCKED, 'Run verrouillé par un autre processus')
  if (/budget/i.test(t) && /STOP|exceed|dépass/i.test(t))
                                         return new ControlError(ERR.BUDGET_EXCEEDED, t.trim() || 'Budget exceeded')
  return new ControlError(ERR.INTERNAL, (t.trim() || 'CLI command failed') + ` (exit ${code})`)
}

// ── Registre des méthodes RPC (ADR-016 §2) ────────────────────────────────────
//
// buildMethodRegistry(deps) vit désormais dans control-handlers.js (axe C3) :
// registre de handlers séparé du transport. Appelé depuis le constructeur de
// ControlServer avec les dépendances (constantes, helpers) injectées.

// Lecture des fichiers d'état du daemon sans dépendre de son CLI (process.exit-free).
function readDaemonPid(daemon) {
  try { return parseInt(fs.readFileSync(daemon.PID_FILE, 'utf8').trim(), 10) || null } catch { return null }
}
function readDaemonState(daemon) {
  try { return JSON.parse(fs.readFileSync(daemon.STATE_FILE, 'utf8')) } catch { return { workers: {} } }
}

// cmdStart est async (await diff-review/ACW) et appelle process.exit/console.* : plutôt que
// de détourner process.stdout/stderr/exit GLOBALEMENT pendant tout le await (H01 — ça aspirait
// les écritures de toutes les autres requêtes et le moindre exit), il tourne dans un
// SOUS-PROCESSUS `node run.js start <runId> <phaseId>` : stdout/stderr capturés, code de sortie
// mappé, timeout (ADA_RUN_START_TIMEOUT_MS, 10 min par défaut). `run` n'est plus utilisé
// (conservé pour la compatibilité de signature).
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const procIdentity = require('./lib/process-identity.js')
const historicalCoreEntry = () => require('./lib/historical-core-entry.js').historicalCoreEntry()
function runStartAsync(_run, p, opts = {}) {
  if (!p || !SAFE_ID_RE.test(String(p.runId || '')) || !SAFE_ID_RE.test(String(p.phaseId || ''))) {
    return Promise.reject(new ControlError(ERR.INVALID_PARAMS, 'run.start requiert { runId, phaseId } (identifiants sûrs)'))
  }
  const { spawn } = require('child_process')
  const nodeBin = process.env.ADA_NODE_BIN || process.execPath
  const timeoutMs = parseInt(process.env.ADA_RUN_START_TIMEOUT_MS || '600000', 10)
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin, [opts.runEntry || historicalCoreEntry(), 'start', p.runId, p.phaseId], {
      shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      // R-PERF-01 — le plan de contrôle (propriétaire de la phase) transmet son identité (pid +
      // date de démarrage, calculée une fois au démarrage) : l'enfant n'appelle plus `ps` (≈ 200 ms).
      env: { ...process.env, ...procIdentity.ownerEnv(), CLAUDE_CONFIG_DIR: opts.profileDir || resolveProfileDir() },
    })
    let stdout = '', stderr = '', timedOut = false, settled = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', e => { if (settled) return; settled = true; clearTimeout(timer); reject(new ControlError(ERR.INTERNAL, `run.start : ${e.message}`)) })
    child.on('close', code => {
      if (settled) return
      settled = true; clearTimeout(timer)
      if (timedOut) return reject(new ControlError(ERR.INTERNAL, `run.start : timeout après ${timeoutMs} ms (processus tué)`))
      if (code !== 0) return reject(mapCliFailure(stdout + '\n' + stderr, code))
      resolve({ ok: true, output: stdout.trim() })
    })
  })
}

/**
 * loadState de run.js appelle process.exit(1) si le run est introuvable.
 * On l'enveloppe pour le traduire en ControlError 1001 sans tuer le daemon.
 */
function safeLoadState(run, runId) {
  const realExit = process.exit
  const realErr  = process.stderr.write.bind(process.stderr)
  let stderr = ''
  let exited = false
  // @ts-ignore
  process.exit = () => { exited = true; throw new __ExitInterrupt(1) }
  // @ts-ignore
  process.stderr.write = (chunk) => { stderr += String(chunk); return true }
  try {
    return run.loadState(runId)
  } catch (e) {
    if (e instanceof __ExitInterrupt) {
      throw new ControlError(ERR.RUN_NOT_FOUND, stderr.trim() || `Run not found: ${runId}`)
    }
    throw e
  } finally {
    process.exit = realExit
    process.stderr.write = realErr
  }
}

// ── Chemin du socket UDS (vérif. réelle 2026-10-09) ──────────────────────────
/** Longueur max d'un chemin UDS en octets (sun_path, NUL exclu). */
const UDS_PATH_MAX = { darwin: 103, linux: 107, default: 103 }

/**
 * `<profil>/control.sock` si sa longueur tient dans `sun_path` ; sinon `<profil>/run/c.sock`
 * (dossier 0700) ; sinon repli dans un dossier PRIVÉ et IMPRÉVISIBLE créé par mkdtemp
 * (`os.tmpdir()/ada-<uid>-<aléa>/c.sock`, puis `/tmp/…`, 0700) — LOW NEW-4 (re-vérif
 * 2026-10-09) : plus de nom déterministe qu'un autre compte pourrait pré-créer (DoS /
 * écoute). Le chemin réel est publié dans `<profil>/control.sock.path` (lu par le client Nest).
 * @returns {{ path: string, fallback: boolean, privateDir?: string }}
 */
function resolveControlSocketPath(profileDir, platform = process.platform) {
  const preferred = path.join(profileDir, 'control.sock')
  const max = UDS_PATH_MAX[platform] || UDS_PATH_MAX.default
  if (platform === 'win32' || Buffer.byteLength(preferred) <= max) return { path: preferred, fallback: false }
  const runDir = path.join(profileDir, 'run')
  if (Buffer.byteLength(path.join(runDir, 'c.sock')) <= max) {
    try {
      fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
      const st = fs.lstatSync(runDir)
      if (st.isDirectory() && !st.isSymbolicLink() && (typeof process.getuid !== 'function' || st.uid === process.getuid())) {
        fs.chmodSync(runDir, 0o700)
        return { path: path.join(runDir, 'c.sock'), fallback: true }
      }
    } catch { /* repli suivant */ }
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u'
  for (const base of [os.tmpdir(), '/tmp']) {
    if (Buffer.byteLength(path.join(base, `ada-${uid}-XXXXXX`, 'c.sock')) > max) continue
    try {
      const dir = fs.mkdtempSync(path.join(base, `ada-${uid}-`))   // créé 0700, nom aléatoire
      fs.chmodSync(dir, 0o700)
      return { path: path.join(dir, 'c.sock'), fallback: true, privateDir: dir }
    } catch { /* base suivante */ }
  }
  throw new Error(`aucun chemin de socket UDS utilisable (profil trop long : ${profileDir})`)
}

// ── Server ────────────────────────────────────────────────────────────────────

class ControlServer {
  /** @param {{ profileDir?: string, tcpPort?: number, secret?: string, transportDir?: string, methods?: object, localOnly?: boolean }} [opts] */
  constructor(opts = {}) {
    this.profileDir = opts.profileDir || resolveProfileDir()
    this.profile    = profileName(this.profileDir)
    // G08 : secret PAR PROFIL (<profil>/ipc.secret) ; le secret partagé ~/.ada/ipc.secret reste
    // accepté en migration douce (ADA_IPC_STRICT_PROFILE_SECRET=1 pour le refuser).
    const loaded = opts.secret
      ? { primary: opts.secret, accepted: [opts.secret] }
      : ipcAuth.loadProfileSecrets({ profileDir: this.profileDir, strictProfile: opts.localOnly || undefined })
    this.secret      = loaded.primary
    this.secrets     = loaded.accepted
    // M5 (re-vérif 2026-10-09) : secret partagé accepté pour la 1re trame authentifiée seulement,
    // puis strictProfile automatique (this.secrets = [secret du profil]).
    this.sharedOnce  = Boolean(loaded.sharedOnce)
    this.replayGuard = ipcAuth.createReplayGuard({ required: opts.localOnly || undefined })
    // M4 — fail-closed : sans secret chargeable (disque RO, fichier vide…), on en GÉNÈRE un.
    // Persisté en 0600 si possible (chemin journalisé) ; sinon gardé en mémoire : aucune trame
    // ne peut alors être signée → plan de contrôle VERROUILLÉ, jamais ouvert sans auth.
    if (!this.secret) {
      const fresh = require('crypto').randomBytes(32).toString('hex')
      const file = path.join(this.profileDir, 'ipc.secret')
      let where = 'mémoire uniquement — plan de contrôle verrouillé'
      try {
        fs.mkdirSync(this.profileDir, { recursive: true })
        fs.writeFileSync(file, fresh, { mode: 0o600, flag: 'wx' })
        where = file
      } catch {}
      this.secret = fresh
      this.secrets = [fresh]
      try { require('./logger').warn('control-server', `⚠ secret IPC absent — secret généré (${where})`) } catch {}
    }
    this.tcpPort    = opts.localOnly ? null : opts.tcpPort ?? (process.env.ADA_CONTROL_TCP ? parseInt(process.env.ADA_CONTROL_TCP, 10) : null)
    const transportDir = opts.transportDir || this.profileDir
    this.transportDir = transportDir
    const sock      = resolveControlSocketPath(transportDir)
    this.sockPath   = sock.path
    this.sockPrivateDir = sock.privateDir || null
    this.sockFallback = sock.fallback
    this.sockPointer  = path.join(transportDir, 'control.sock.path')
    this.pidPath    = path.join(transportDir, 'control.pid')
    this.eventsLog  = process.env.ADA_EVENTS_LOG || path.join(this.profileDir, 'events.ndjson')
    if (opts.methods) {
      this.methods = Object.assign(Object.create(null), opts.methods)
    } else {
      const { buildMethodRegistry } = require('./control-handlers.js')
      const runEntry = historicalCoreEntry()
      this.methods = buildMethodRegistry({
        ERR, PROTOCOL_VERSION, ControlError,
        resolveProfileDir, profileName,
        runCliHarness, runStartAsync, safeLoadState, runEntry,
        readDaemonPid, readDaemonState, isAlive,
      })
    }
    /** @type {Set<net.Socket>} */
    this.clients    = new Set()
    this.server     = null
    this.draining   = false
  }

  start() {
    // R-PERF-01 — identité de ce processus calculée UNE fois, en tâche de fond (hors requêtes).
    procIdentity.primeSelfIdentity().catch(() => { /* ownerEnv() vide : repli sur ps dans l'enfant */ })
    return new Promise((resolve, reject) => {
      fs.mkdirSync(this.transportDir, { recursive: true })

      this.server = net.createServer(sock => this._onConnection(sock))
      this.server.on('error', reject)

      const onListen = () => {
        try { fs.writeFileSync(this.pidPath, String(process.pid)) } catch {}
        this._installSignals()
        resolve(this._endpointInfo())
      }

      if (this.tcpPort) {
        // Fallback TCP — strictement loopback, jamais 0.0.0.0 (ADR-016 §9).
        this.server.listen(this.tcpPort, '127.0.0.1', onListen)
      } else {
        try { if (fs.existsSync(this.sockPath)) fs.unlinkSync(this.sockPath) } catch {}
        this.server.listen(this.sockPath, () => {
          try { fs.chmodSync(this.sockPath, 0o600) } catch {}
          // Chemin réel publié dans le profil (repli court) ; pointeur périmé retiré sinon.
          try {
            if (this.sockFallback) fs.writeFileSync(this.sockPointer, this.sockPath + '\n', { mode: 0o600 })
            else if (fs.existsSync(this.sockPointer)) fs.unlinkSync(this.sockPointer)
          } catch {}
          onListen()
        })
      }
    })
  }

  _endpointInfo() {
    return this.tcpPort
      ? { transport: 'tcp', host: '127.0.0.1', port: this.tcpPort }
      : { transport: 'uds', path: this.sockPath }
  }

  _onConnection(sock) {
    this.clients.add(sock)
    /** @type {{ handshaked: boolean }} */
    const session = { handshaked: false }
    let buffer = ''

    sock.setEncoding('utf8')
    sock.on('data', chunk => {
      buffer += chunk
      let idx
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (line.trim()) this._onFrame(sock, session, line)
      }
    })
    sock.on('error', () => {})
    sock.on('close', () => { this.clients.delete(sock) })
  }

  async _onFrame(sock, session, line) {
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      return this._sendError(sock, null, ERR.PARSE, 'Parse error: invalid JSON frame')
    }

    if (!frame || frame.jsonrpc !== '2.0' || typeof frame.method !== 'string') {
      return this._sendError(sock, frame?.id ?? null, ERR.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request')
    }

    const { id, method, params } = frame

    // ── Auth HMAC par frame (ADR-016 §1) ──────────────────────────────────────
    // G08 : signature (secret du profil, ou secret partagé en migration douce) PUIS
    // fraîcheur/nonce anti-rejeu (ipc-auth). La réponse est signée avec le secret validé.
    // M4 : TOUJOURS vérifiée — un ensemble de secrets vide refuse tout (fail-closed).
    {
      const r = ipcAuth.verifyFrame(frame, this.secrets || [], this.replayGuard)
      if (!r.ok) {
        const msg = r.reason === 'bad-signature'
          ? 'HMAC signature invalide ou absente'
          : `Trame rejetée (${r.reason}) — nonce/horodatage invalide ou rejeu`
        return this._sendError(sock, id ?? null, ERR.AUTH_FAILED, msg)
      }
      sock._adaSecret = r.secret
      if (this.sharedOnce) {
        this.sharedOnce = false
        this.secrets = [this.secret]
        try { require('./logger').warn('control-server', `M5 : fenêtre de migration du secret partagé fermée après la 1re trame (${r.secretIndex === 0 ? 'secret du profil' : 'secret partagé'}) — mode strict`) } catch {}
      }
    }

    // ── Handshake (ADR-016 §7) ────────────────────────────────────────────────
    if (method === 'hello') {
      return this._handleHello(sock, session, id, params || {})
    }

    if (!session.handshaked) {
      return this._sendError(sock, id ?? null, ERR.NOT_HANDSHAKED, 'Handshake `hello` requis avant toute méthode')
    }

    const handler = Object.hasOwn(this.methods, method) ? this.methods[method] : null
    if (!handler) {
      return this._sendError(sock, id ?? null, ERR.METHOD_NOT_FOUND, `Méthode inconnue : ${method}`)
    }

    try {
      const result = await handler(params || {})
      // Notification (pas d'id) → pas de réponse attendue.
      if (id === undefined || id === null) return
      this._sendResult(sock, id, result)
    } catch (e) {
      if (e instanceof ControlError) {
        return this._sendError(sock, id ?? null, e.code, e.message, e.data)
      }
      return this._sendError(sock, id ?? null, ERR.INTERNAL, e?.message || 'Internal error')
    }
  }

  _handleHello(sock, session, id, params) {
    const clientVersion = params.protocolVersion
    if (typeof clientVersion !== 'string' || !isCompatible(clientVersion, PROTOCOL_VERSION)) {
      return this._sendError(sock, id ?? null, ERR.PROTOCOL_INCOMPAT,
        `protocolVersion incompatible : client=${clientVersion} serveur=${PROTOCOL_VERSION}`)
    }
    if (params.profile && params.profile !== this.profile) {
      return this._sendError(sock, id ?? null, ERR.PROFILE_MISMATCH,
        `profil mismatch : hello.profile=${params.profile} serveur=${this.profile}`)
    }
    session.handshaked = true
    session.profile = this.profile
    return this._sendResult(sock, id, {
      protocolVersion: PROTOCOL_VERSION,
      profile: this.profile,
      serverPid: process.pid,
    })
  }

  // ── Émission de frames ──────────────────────────────────────────────────────

  _frame(obj, sock) {
    const secret = (sock && sock._adaSecret) || this.secret
    const out = secret ? attachSignature(obj, secret) : obj
    return JSON.stringify(out) + '\n'
  }

  _sendResult(sock, id, result) {
    try { sock.write(this._frame({ jsonrpc: '2.0', id: id ?? null, result }, sock)) } catch {}
  }

  _sendError(sock, id, code, message, data) {
    const error = { code, message }
    if (data !== undefined) error.data = data
    try { sock.write(this._frame({ jsonrpc: '2.0', id: id ?? null, error }, sock)) } catch {}
  }

  // ── Lifecycle serveur ─────────────────────────────────────────────────────

  _installSignals() {
    if (this._signalsInstalled) return
    this._signalsInstalled = true
    const onTerm = () => { this.stop().then(() => process.exit(0)).catch(() => process.exit(1)) }
    process.on('SIGTERM', onTerm)
    process.on('SIGINT', onTerm)
  }

  /** Arrêt gracieux : refuse les nouvelles connexions, draine puis ferme. */
  stop() {
    return new Promise(resolve => {
      if (this.draining) return resolve()
      this.draining = true
      try { for (const c of this.clients) c.end() } catch {}
      const done = () => {
        try { if (fs.existsSync(this.pidPath)) fs.unlinkSync(this.pidPath) } catch {}
        if (!this.tcpPort) {
          try { if (fs.existsSync(this.sockPath)) fs.unlinkSync(this.sockPath) } catch {}
          try { if (this.sockFallback && fs.existsSync(this.sockPointer)) fs.unlinkSync(this.sockPointer) } catch {}
          try { if (this.sockPrivateDir) fs.rmdirSync(this.sockPrivateDir) } catch {}
        }
        resolve()
      }
      if (this.server) this.server.close(done)
      else done()
    })
  }
}

// ── Compat semver (majeur identique ⇒ compatible) ─────────────────────────────

function isCompatible(clientVersion, serverVersion) {
  const cm = parseInt(String(clientVersion).split('.')[0], 10)
  const sm = parseInt(String(serverVersion).split('.')[0], 10)
  return Number.isInteger(cm) && cm === sm
}

// ── CLI : start | stop | status ───────────────────────────────────────────────

function pidPathFor(profileDir) { return path.join(profileDir, 'control.pid') }

function readPid(profileDir) {
  try {
    const pid = parseInt(fs.readFileSync(pidPathFor(profileDir), 'utf8').trim(), 10)
    return Number.isInteger(pid) ? pid : null
  } catch { return null }
}

function isAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

async function cliMain() {
  const [,, sub] = process.argv
  const profileDir = resolveProfileDir()

  if (sub === 'stop') {
    const pid = readPid(profileDir)
    if (!isAlive(pid)) { console.log('Control server non démarré'); process.exit(0) }
    try { process.kill(pid, 'SIGTERM') } catch {}
    console.log(`Control server (pid ${pid}) arrêté`)
    process.exit(0)
  }

  if (sub === 'status') {
    const pid = readPid(profileDir)
    if (isAlive(pid)) {
      console.log(JSON.stringify({ running: true, pid, profile: profileName(profileDir), profileDir }))
      process.exit(0)
    }
    console.log(JSON.stringify({ running: false, profileDir }))
    process.exit(1)
  }

  // start (défaut)
  const existing = readPid(profileDir)
  if (isAlive(existing)) {
    console.error(`Control server déjà démarré (pid ${existing})`)
    process.exit(1)
  }
  const server = new ControlServer({ profileDir })
  const info = await server.start()
  console.log(JSON.stringify({ started: true, pid: process.pid, profile: server.profile, ...info }))
  // Garder le process vivant — le serveur écoute jusqu'à SIGTERM.
}

module.exports = { ControlServer, ControlError, ERR, PROTOCOL_VERSION, isCompatible, resolveProfileDir, profileName, resolveControlSocketPath, UDS_PATH_MAX }

if (require.main === module) {
  cliMain().catch(e => { console.error('[control-server] ' + (e?.message || e)); process.exit(1) })
}
