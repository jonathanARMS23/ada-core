'use strict'
const net  = require('net')
const fs   = require('fs')
const path = require('path')
const os   = require('os')
const { randomUUID } = require('crypto')
const { attachSignature } = require('./ipc-canonical.js')

// B12 — le push socket est OPT-IN : plus de chemin en dur /tmp/ada-api.sock (personne
// n'y écoutait → un connect raté + timeout par événement). events.ndjson est la source
// de vérité (le control-server la relit). Le push n'a lieu que si ADA_API_IPC_PATH ou
// ADA_API_IPC_HOST est défini explicitement ; il reste non bloquant (unref, fire-and-forget).
const IPC_PATH    = process.env.ADA_API_IPC_PATH || null
const IPC_HOST    = process.env.ADA_API_IPC_HOST || null
const IPC_PORT    = parseInt(process.env.ADA_API_IPC_PORT || '3002', 10)
const IPC_TIMEOUT = parseInt(process.env.ADA_IPC_TIMEOUT  || '500',  10)

const CONFIG_DIR  = require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname })
const EVENTS_LOG  = process.env.ADA_EVENTS_LOG || path.join(CONFIG_DIR, 'events.ndjson')

// ─── HMAC secret ─────────────────────────────────────────────────────────────
// S2 — fail-CLOSED : si aucun secret n'existe, on en génère un (0600) au lieu de
// tourner sans auth. Ainsi this.secret n'est jamais null → l'auth HMAC du control
// server reste toujours active (avant : secret absent = toutes les méthodes mutatives
// accessibles sans authentification).
function loadIpcSecret() {
  if (process.env.ADA_IPC_HMAC_SECRET) return process.env.ADA_IPC_HMAC_SECRET
  const secretFile = path.join(os.homedir(), '.ada', 'ipc.secret')
  try { return fs.readFileSync(secretFile, 'utf8').trim() } catch {}
  // Auto-génération atomique (wx) — gère la race entre processus concurrents.
  try {
    const secret = require('crypto').randomBytes(32).toString('hex')
    fs.mkdirSync(path.dirname(secretFile), { recursive: true })
    fs.writeFileSync(secretFile, secret, { mode: 0o600, flag: 'wx' })
    return secret
  } catch {
    try { return fs.readFileSync(secretFile, 'utf8').trim() } catch {}
    return null
  }
}

// G08 — secret PAR PROFIL : si `<profil>/ipc.secret` existe (créé par le control-server),
// il signe les événements ; sinon repli sur le secret partagé historique (migration douce).
function loadEmitSecret() {
  if (process.env.ADA_IPC_HMAC_SECRET) return process.env.ADA_IPC_HMAC_SECRET
  try {
    const s = fs.readFileSync(path.join(CONFIG_DIR, 'ipc.secret'), 'utf8').trim()
    if (s) return s
  } catch {}
  return loadIpcSecret()
}

const IPC_SECRET = loadEmitSecret()

/**
 * Signe un objet événement via la sérialisation canonique (ipc-canonical).
 * Retourne la ligne NDJSON (terminée par \n) prête à être émise / journalisée.
 *
 * Correctif racine du bug HMAC : la signature est calculée sur la représentation
 * canonique (clés triées, _sig exclu), pas sur la ligne brute. Émetteur et
 * vérificateur produisent donc les mêmes octets, peu importe l'ordre des clés.
 *
 * Si aucun secret n'est disponible, émet l'objet non signé.
 * @param {object} evt
 * @returns {string} ligne NDJSON signée (\n inclus)
 */
function signEvent(evt) {
  const out = IPC_SECRET ? attachSignature(evt, IPC_SECRET) : evt
  return JSON.stringify(out) + '\n'
}

// ─── Log ─────────────────────────────────────────────────────────────────────
function appendEventLog(line) {
  try {
    fs.mkdirSync(path.dirname(EVENTS_LOG), { recursive: true })
    fs.appendFileSync(EVENTS_LOG, line, { encoding: 'utf8' })
  } catch {}
}

// ─── Emit ─────────────────────────────────────────────────────────────────────
function emitIPC(type, payload) {
  const line = signEvent({ id: randomUUID(), ts: Date.now(), type, payload })
  appendEventLog(line)
  if (!IPC_PATH && !IPC_HOST) return
  try {
    const socket = IPC_HOST
      ? net.createConnection({ host: IPC_HOST, port: IPC_PORT })
      : net.createConnection({ path: IPC_PATH })
    socket.unref()
    socket.setTimeout(IPC_TIMEOUT)
    socket.on('connect', () => { socket.write(line, () => { socket.destroy() }) })
    socket.on('timeout', () => { socket.destroy() })
    socket.on('error',   () => { socket.destroy() })
  } catch {}
}

module.exports = { emitIPC, signEvent, loadIpcSecret }
