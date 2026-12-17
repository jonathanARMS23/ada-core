#!/usr/bin/env node
/**
 * coordinator/webhook.js — Dispatch webhook ADA (partagé run.js + session-end.js)
 *
 * Utilisation :
 *   const { dispatchWebhook } = require('./webhook.js')
 *   dispatchWebhook('run.complete', { runId, pipeline, totalCost })
 *
 * Config lue depuis ~/.ada.json :
 *   { webhook: { url: "https://...", events: ["run.complete", "run.fail", "session.end"] } }
 *
 * Sécurité :
 *   - SSRF guard : bloque localhost, LAN, loopback, link-local, Unique-Local IPv6
 *   - Pas de redirect suivi
 *   - Timeout 5s
 *   - Échoue silencieusement (fire-and-forget)
 */

'use strict'

const { existsSync, readFileSync } = require('fs')
const { join } = require('path')
const os = require('os')

// ── SSRF guard ─────────────────────────────────────────────────────────────────
// Couvre : localhost, 127.x, 0.0.0.0, ::1, ::ffff:, ULA IPv6 (fd…),
//          RFC-1918 (10., 172.16-31., 192.168.), link-local (169.254.), octal 0177.
const BLOCKED_HOSTS = /^(localhost|127\.|0\.0\.0\.0|::1$|::ffff:|fd[0-9a-f]{2}:|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|0177\.)/i

// ── Classification d'adresses IP (G07) ──────────────────────────────────────────

const net = require('net')

function v4ToInt(ip) {
  const p = ip.split('.').map(Number)
  return ((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3]
}
// [base, préfixe] — plages IPv4 privées/réservées/spéciales (RFC 6890 & co.)
const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([b, n]) => ({ base: v4ToInt(b), size: 2 ** (32 - n) }))

function isPrivateV4(ip) {
  const n = v4ToInt(ip)
  return V4_BLOCKS.some(({ base, size }) => n >= base && n < base + size)
}

/** Parse une IPv6 en 8 groupes de 16 bits (gère `::` et la queue IPv4 pointée). null si invalide. */
function parseV6(ip) {
  let s = ip.replace(/^\[|\]$/g, '').split('%')[0]
  if (!net.isIPv6(s)) return null
  const dot = s.lastIndexOf('.')
  if (dot !== -1) {
    const i = s.lastIndexOf(':')
    const p = s.slice(i + 1).split('.').map(Number)
    s = s.slice(0, i + 1) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16)
  }
  const [head, tail] = s.split('::')
  const h = head ? head.split(':') : []
  const t = tail !== undefined && tail ? tail.split(':') : []
  const fill = tail === undefined ? [] : new Array(8 - h.length - t.length).fill('0')
  const groups = [...h, ...fill, ...t].map(x => parseInt(x, 16))
  return groups.length === 8 && groups.every(g => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null
}
const v4FromGroups = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`

/**
 * true si l'adresse IP (v4/v6) est privée, réservée, loopback, lien-local, CGNAT,
 * multicast, ULA, ou embarque une IPv4 de ce type (::ffff:, NAT64, 6to4).
 * Toute valeur non-IP → true (fail-closed). Fonction PURE.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateIp(ip) {
  if (typeof ip !== 'string' || !ip) return true
  const raw = ip.replace(/^\[|\]$/g, '').split('%')[0]
  if (net.isIPv4(raw)) return isPrivateV4(raw)
  const g = parseV6(raw)
  if (!g) return true
  const zero5 = g.slice(0, 5).every(x => x === 0)
  if (zero5 && g[5] === 0xffff) return isPrivateV4(v4FromGroups(g[6], g[7]))   // ::ffff:a.b.c.d
  if (g.slice(0, 6).every(x => x === 0)) return true                          // ::, ::1, ::a.b.c.d (compat)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return isPrivateV4(v4FromGroups(g[6], g[7])) // NAT64
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true             // 64:ff9b:1::/48 (local-use NAT64)
  if ((g[0] & 0xffc0) === 0xfe80) return true                                 // fe80::/10 lien-local
  if ((g[0] & 0xffc0) === 0xfec0) return true                                 // fec0::/10 site-local (déprécié)
  if ((g[0] & 0xfe00) === 0xfc00) return true                                 // fc00::/7 ULA
  if ((g[0] & 0xff00) === 0xff00) return true                                 // multicast
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return true         // documentation, Teredo
  if (g[0] === 0x2002) return isPrivateV4(v4FromGroups(g[1], g[2]))           // 6to4
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true   // 100::/64 discard
  return false
}

/**
 * Fonction `lookup` sûre pour http(s).request : résout via `resolver` (dns.lookup par défaut),
 * refuse si UNE adresse résolue est privée — y compris avec `all:true` (Node ≥ 20 / autoSelectFamily
 * passe alors un TABLEAU, que `String(address)` rendait inopérant). Appelée à CHAQUE connexion,
 * donc ré-évalue le DNS (anti-rebinding) ; les adresses validées sont celles utilisées pour se connecter.
 * @param {Function} [resolver]
 */
function makeSafeLookup(resolver) {
  return function safeLookup(hostname, lopts, cb) {
    if (typeof lopts === 'function') { cb = lopts; lopts = {} }
    const res = resolver || require('dns').lookup
    res(hostname, lopts, (err, address, family) => {
      if (err) return cb(err)
      const list = Array.isArray(address) ? address.map(a => (a && a.address) || a) : [address]
      if (list.length === 0 || list.some(isPrivateIp)) return cb(new Error('SSRF: IP résolue bloquée'))
      cb(null, address, family)
    })
  }
}

/**
 * Vérifie qu'une URL webhook est sûre (non-SSRF).
 * @param {string} urlStr
 * @returns {boolean}
 */
function isWebhookUrlSafe(urlStr) {
  try {
    const u = new URL(urlStr)
    if (!['http:', 'https:'].includes(u.protocol)) return false
    // URL.hostname returns "[::1]" for IPv6 — strip brackets before regex test
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (BLOCKED_HOSTS.test(host)) return false
    if (/(^|\.)localhost\.?$/i.test(host)) return false
    if (net.isIP(host) && isPrivateIp(host)) return false
    // Bloquer les hostnames purement numériques (ex: "2130706433" = 127.0.0.1 en décimal)
    if (/^\d+$/.test(host)) return false
    return true
  } catch { return false }
}

// Formes IPv6 que BLOCKED_HOSTS ne couvre pas explicitement : loopback ::1,
// IPv4-mapped ::ffff:, ULA fc00::/7 (fc.. en plus de fd..).
const EXTRA_PRIVATE_RE = /^(::1|::ffff:|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:)/i

/**
 * Détermine si un hostname pointe vers une cible privée/interne (anti-SSRF).
 * Fonction PURE (pas d'I/O réseau) — testable en isolation. Foyer unique de la
 * garde, réutilisé par skill-registry et plugins (DRY).
 * @param {string} hostname — hostname brut (peut être bracketé pour IPv6)
 * @returns {boolean} true si l'hôte est privé/interne (donc à bloquer)
 */
function isPrivateHost(hostname) {
  if (!hostname || typeof hostname !== 'string') return true
  const h = hostname.replace(/^\[|\]$/g, '') // dé-bracket IPv6
  if (!isWebhookUrlSafe(`https://${h}/`)) return true
  if (EXTRA_PRIVATE_RE.test(h)) return true
  return false
}

/**
 * Dispatche un événement webhook de façon fire-and-forget.
 * Lit la config depuis ~/.ada.json.
 *
 * @param {string} event     Identifiant de l'événement (ex: "run.complete", "session.end")
 * @param {object} payload   Données additionnelles sérialisées dans le body JSON
 * @param {object|null} [adaCfg]  Contenu de ~/.ada.json déjà lu (évite double I/O)
 */
function dispatchWebhook(event, payload, adaCfg) {
  try {
    let cfg = adaCfg
    if (!cfg) {
      const cfgPath = join(os.homedir(), '.ada.json')
      if (!existsSync(cfgPath)) return
      cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    }

    const wh = cfg && cfg.webhook
    if (!wh || !wh.url || !Array.isArray(wh.events) || !wh.events.includes(event)) return
    if (!isWebhookUrlSafe(wh.url)) return

    const body = JSON.stringify({ event, ts: new Date().toISOString(), ...payload })
    const url  = new URL(wh.url)
    const headers = {
      'Content-Type':   'application/json',
      'Content-Length': Buffer.byteLength(body),
    }
    // S3 — signature HMAC du body (style GitHub) si un secret est configuré.
    // Permet au récepteur de vérifier l'authenticité/intégrité du payload.
    if (wh.secret) {
      try {
        const sig = require('crypto').createHmac('sha256', String(wh.secret)).update(body).digest('hex')
        headers['X-ADA-Signature'] = `sha256=${sig}`
      } catch {}
    }
    const options = {
      hostname: url.hostname,
      port:     url.port || (url.protocol === 'https:' ? 443 : 80),
      path:     url.pathname + url.search,
      method:   'POST',
      headers,
      timeout: 5000,
      // S4 — anti DNS-rebinding : on valide l'IP RÉSOLUE (pas seulement le hostname) et
      // on épingle cette IP pour la connexion. Bloque un domaine qui résout vers une IP
      // interne (127.x, RFC-1918, link-local 169.254, metadata cloud…).
      lookup: makeSafeLookup(),
    }

    const mod = url.protocol === 'https:' ? require('https') : require('http')
    const req = mod.request(options)
    req.on('timeout', () => req.destroy())
    req.on('error', () => {})
    // Consommer la réponse pour éviter les memory leaks
    req.on('response', res => res.resume())
    req.write(body)
    req.end()
  } catch {
    // Fire-and-forget — ne jamais laisser un webhook crasher l'appelant
  }
}

module.exports = { dispatchWebhook, isWebhookUrlSafe, isPrivateHost, isPrivateIp, makeSafeLookup }
