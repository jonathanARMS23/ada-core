'use strict'
/**
 * coordinator/ipc-auth.js — Auth du plan de contrôle : anti-rejeu + secret par profil (G08).
 *
 * S'appuie sur ipc-canonical (HMAC sur la charge canonique, `_sig` exclu). Ajoute :
 *  - `_ts` (ms epoch) et `_nonce` dans la charge SIGNÉE → une trame capturée ne peut être
 *    ni modifiée ni rejouée (fenêtre `windowMs`, défaut 30 s, nonce à usage unique).
 *  - secret PAR PROFIL (`<profileDir>/ipc.secret`, 0600) ; le secret partagé historique
 *    `~/.ada/ipc.secret` n'est accepté (jamais pour signer) que lors du démarrage qui crée le
 *    secret du profil, sauf `strictProfile` / ADA_IPC_STRICT_PROFILE_SECRET=1 (jamais).
 *
 * M5 (revue 2026-10-08) : nonce OBLIGATOIRE par défaut (opt-out ADA_IPC_REQUIRE_NONCE=0) ;
 * le secret partagé n'est accepté que pendant le démarrage qui crée le secret du profil.
 *
 * Zéro dépendance. Aucune I/O hors lecture/écriture des fichiers de secret.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { randomBytes } = require('crypto')
const { attachSignature, verify } = require('./ipc-canonical.js')

const DEFAULT_WINDOW_MS = 30_000
const DEFAULT_MAX_ENTRIES = 10_000
const MIN_NONCE_LEN = 16

/**
 * @param {{ windowMs?: number, maxEntries?: number, required?: boolean }} [opts]
 */
function createReplayGuard(opts = {}) {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
  // M5 : nonce OBLIGATOIRE par défaut (tous les clients signent avec signFrame) ;
  // opt-out explicite ADA_IPC_REQUIRE_NONCE=0 pour une migration.
  const required = opts.required ?? (process.env.ADA_IPC_REQUIRE_NONCE !== '0')
  /** @type {Map<string, number>} nonce → expiration (ms) */
  const seen = new Map()

  function prune(now) {
    for (const [n, exp] of seen) if (exp <= now) seen.delete(n)
  }

  /** @returns {{ok:true}|{ok:false, reason:string}} */
  function check(frame, now = Date.now()) {
    const hasNonce = frame._nonce !== undefined || frame._ts !== undefined
    if (!hasNonce) return required ? { ok: false, reason: 'missing-nonce' } : { ok: true }
    if (typeof frame._nonce !== 'string' || frame._nonce.length < MIN_NONCE_LEN || frame._nonce.length > 128) {
      return { ok: false, reason: 'bad-nonce' }
    }
    if (typeof frame._ts !== 'number' || !Number.isFinite(frame._ts)) return { ok: false, reason: 'bad-nonce' }
    if (Math.abs(now - frame._ts) > windowMs) return { ok: false, reason: 'stale' }
    prune(now)
    if (seen.has(frame._nonce)) return { ok: false, reason: 'replayed' }
    if (seen.size >= maxEntries) return { ok: false, reason: 'overloaded' }   // fail-closed
    // Le nonce doit être retenu tant que sa trame pourrait encore passer le test de fraîcheur.
    seen.set(frame._nonce, Math.max(now, frame._ts) + windowMs)
    return { ok: true }
  }

  return { check, size: () => seen.size, windowMs, required }
}

/**
 * Signe une trame en y ajoutant `_ts` et `_nonce` (inclus dans la charge signée).
 * @param {object} payload
 * @param {string} secret
 * @param {{ now?: number, nonce?: string }} [opts]
 */
function signFrame(payload, secret, opts = {}) {
  return attachSignature({
    ...payload,
    _ts: opts.now ?? Date.now(),
    _nonce: opts.nonce ?? randomBytes(16).toString('hex'),
  }, secret)
}

/**
 * Vérifie signature (contre chaque secret accepté) PUIS fraîcheur/nonce.
 * L'ordre évite qu'une trame non authentifiée remplisse le magasin de nonces.
 *
 * @param {object} frame
 * @param {string[]} secrets   secrets acceptés (le premier = primaire)
 * @param {ReturnType<typeof createReplayGuard>} guard
 * @param {{ now?: number }} [opts]
 * @returns {{ok:true, secret:string, secretIndex:number}|{ok:false, reason:string}}
 */
function verifyFrame(frame, secrets, guard, opts = {}) {
  let idx = -1
  for (let i = 0; i < secrets.length; i++) {
    if (secrets[i] && verify(frame, secrets[i])) { idx = i; break }
  }
  if (idx === -1) return { ok: false, reason: 'bad-signature' }
  const r = guard.check(frame, opts.now ?? Date.now())
  if (!r.ok) return r
  return { ok: true, secret: secrets[idx], secretIndex: idx }
}

function readSecretFile(file) {
  try { const s = fs.readFileSync(file, 'utf8').trim(); return s || null } catch { return null }
}

/**
 * Charge les secrets du plan de contrôle.
 *  1. ADA_IPC_HMAC_SECRET (override explicite)         → source 'env'
 *  2. `<profileDir>/ipc.secret` (créé 0600 si absent)  → source 'profile'
 *  3. `~/.ada/ipc.secret` si pas de profileDir          → source 'legacy-shared'
 *
 * Secret partagé `~/.ada/ipc.secret` avec un profil (M5, re-vérif 2026-10-09) :
 *  - accepté pour UNE SEULE trame, et seulement au démarrage qui CRÉE le secret du profil
 *    (`sharedOnce: true` → le control-server repasse en strict après la 1re trame authentifiée) ;
 *  - `ADA_IPC_ALLOW_SHARED=1` : migration explicite, accepté durablement (`sharedOnce: false`) ;
 *  - `ADA_IPC_STRICT_PROFILE_SECRET=1` / `strictProfile:true` : jamais accepté ;
 *  - secret du profil illisible/vide et non réinscriptible : JAMAIS de repli sur le partagé
 *    (source 'none' → le control-server génère un secret et se verrouille, M4).
 *
 * @param {{ profileDir?: string|null, home?: string, strictProfile?: boolean }} [opts]
 * @returns {{ primary: string|null, accepted: string[], source: 'env'|'profile'|'legacy-shared'|'none', sharedOnce: boolean }}
 */
function loadProfileSecrets(opts = {}) {
  const home = opts.home || os.homedir()
  const strict = opts.strictProfile ?? (process.env.ADA_IPC_STRICT_PROFILE_SECRET === '1')
  const allowShared = !strict && process.env.ADA_IPC_ALLOW_SHARED === '1'
  const legacy = readSecretFile(path.join(home, '.ada', 'ipc.secret'))

  if (process.env.ADA_IPC_HMAC_SECRET) {
    return { primary: process.env.ADA_IPC_HMAC_SECRET, accepted: [process.env.ADA_IPC_HMAC_SECRET], source: 'env', sharedOnce: false }
  }

  if (opts.profileDir) {
    const file = path.join(opts.profileDir, 'ipc.secret')
    let secret = readSecretFile(file)
    let createdNow = false
    if (!secret) {
      try {
        const fresh = randomBytes(32).toString('hex')
        fs.mkdirSync(opts.profileDir, { recursive: true })
        fs.writeFileSync(file, fresh, { mode: 0o600, flag: 'wx' })   // wx : course entre processus
        secret = fresh
        createdNow = true
      } catch {
        secret = readSecretFile(file)
      }
    }
    if (secret) {
      const withShared = legacy && !strict && legacy !== secret && (createdNow || allowShared)
      return {
        primary: secret,
        accepted: withShared ? [secret, legacy] : [secret],
        source: 'profile',
        // Fenêtre d'UNE trame (création du secret du profil), sauf migration explicite.
        sharedOnce: Boolean(withShared && !allowShared),
      }
    }
    // Profil configuré mais secret inutilisable : pas de repli sur le partagé (sauf opt-in).
    if (allowShared && legacy) return { primary: legacy, accepted: [legacy], source: 'legacy-shared', sharedOnce: false }
    return { primary: null, accepted: [], source: 'none', sharedOnce: false }
  }

  if (legacy) return { primary: legacy, accepted: [legacy], source: 'legacy-shared', sharedOnce: false }
  return { primary: null, accepted: [], source: 'none', sharedOnce: false }
}

module.exports = { createReplayGuard, signFrame, verifyFrame, loadProfileSecrets, DEFAULT_WINDOW_MS }
