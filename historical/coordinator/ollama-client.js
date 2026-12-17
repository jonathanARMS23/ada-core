'use strict'
/**
 * ollama-client.js — D03 : client Ollama UNIQUE (bank.js, benchmark.js).
 *
 * Endpoint résolu une seule fois, dans cet ordre :
 *   env OLLAMA_HOST → env OLLAMA_URL → ~/.ada.json (ADA_CONFIG_PATH) `ollama.url`
 *   → défaut unique http://localhost:11434.
 * Seules les adresses loopback sont acceptées sans ALLOW_REMOTE_OLLAMA=true.
 * Embeddings : /api/embed (Ollama ≥ 0.2) puis repli /api/embeddings (ancien).
 * Mode dégradé (Ollama injoignable) signalé UNE fois par process (stderr),
 * ré-armé après un succès.
 */
const http = require('http')
const https = require('https')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DEFAULT_URL = 'http://localhost:11434'
const MAX_RESPONSE = 2 * 1024 * 1024
const LOOPBACK_RE = /^(127\.\d+\.\d+\.\d+|::1|\[::1\]|localhost)$/i

function readAdaOllamaUrl() {
  try {
    const p = process.env.ADA_CONFIG_PATH || path.join(os.homedir(), '.ada.json')
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'))
    const v = cfg && cfg.ollama && (cfg.ollama.url || cfg.ollama.host)
    return typeof v === 'string' && v ? v : null
  } catch { return null }
}

function withScheme(raw) {
  return /^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`
}

/** @returns {string} URL de base sans slash final. Lève si distante non autorisée. */
function resolveOllamaUrl() {
  const raw = process.env.OLLAMA_HOST || process.env.OLLAMA_URL || readAdaOllamaUrl() || DEFAULT_URL
  let u
  try { u = new URL(withScheme(raw)) } catch { return DEFAULT_URL }
  if (!LOOPBACK_RE.test(u.hostname) && process.env.ALLOW_REMOTE_OLLAMA !== 'true') {
    process.stderr.write(`[ollama] endpoint non-loopback détecté : ${u.hostname} — requiert ALLOW_REMOTE_OLLAMA=true\n`)
    throw new Error('Remote OLLAMA_URL non autorisé sans ALLOW_REMOTE_OLLAMA=true')
  }
  return withScheme(raw).replace(/\/+$/, '')
}

let degradedWarned = false
function noteDegraded(err) {
  if (degradedWarned) return
  degradedWarned = true
  process.stderr.write(`[ollama] indisponible (${err && err.message ? err.message : err}) — mode dégradé (TF-IDF / pas de juge LLM)\n`)
}
function noteOk() { degradedWarned = false }

function postJson(baseUrl, apiPath, payload, { timeout = 2000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    let u
    try { u = new URL(baseUrl + apiPath) } catch (e) { return reject(e) }
    const isHttps = u.protocol === 'https:'
    const client = isHttps ? https : http
    let settled = false
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v) } }
    const req = client.request({
      signal, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (isHttps ? 443 : 80), path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let data = ''
      res.on('data', chunk => {
        data += chunk
        if (data.length > MAX_RESPONSE) { req.destroy(); done(reject, new Error('response too large')) }
      })
      res.on('end', () => {
        if (res.statusCode >= 400) { const e = new Error(`HTTP ${res.statusCode}`); e.status = res.statusCode; return done(reject, e) }
        try { done(resolve, JSON.parse(data)) } catch { done(reject, new Error('parse error')) }
      })
    })
    const timer = setTimeout(() => { req.destroy(); done(reject, new Error('timeout')) }, timeout)
    req.on('error', e => done(reject, e))
    req.write(body)
    req.end()
  })
}

/** Embedding. Rejette si Ollama indisponible / réponse invalide. */
async function embed(text, { timeout = 2000, model = 'nomic-embed-text', url } = {}) {
  const base = url || resolveOllamaUrl()
  const input = String(text).slice(0, 512)
  try {
    let vec = null
    try {
      const r = await postJson(base, '/api/embed', { model, input }, { timeout })
      vec = r.embeddings && r.embeddings[0]
    } catch (e) {
      if (e.status !== 404) throw e
    }
    if (!Array.isArray(vec) || !vec.length) {
      const r = await postJson(base, '/api/embeddings', { model, prompt: input }, { timeout })
      vec = r.embedding
    }
    if (!Array.isArray(vec) || !vec.length) throw new Error('no embedding')
    noteOk()
    return vec
  } catch (e) {
    noteDegraded(e)
    throw e
  }
}

/** Génération (juge). Rejette si indisponible. */
async function generate(payload, { timeout = 180000, url, signal } = {}) {
  try {
    const r = await postJson(url || resolveOllamaUrl(), '/api/generate', payload, { timeout, signal })
    noteOk()
    return r
  } catch (e) { noteDegraded(e); throw e }
}

function _resetForTests() { degradedWarned = false }

module.exports = { resolveOllamaUrl, embed, generate, postJson, DEFAULT_URL, _resetForTests }
