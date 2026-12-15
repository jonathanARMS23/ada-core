#!/usr/bin/env node
/**
 * bin/plugins.js — Gestionnaire de plugins AI-Dev-Assistant
 *
 * Usage :
 *   node bin/plugins.js list                              # liste les plugins installés
 *   node bin/plugins.js validate <dir>                    # valide un plugin depuis un répertoire
 *   node bin/plugins.js install <dir|url>                 # installe un plugin (local ou distant)
 *   node bin/plugins.js remove <name>                     # désinstalle un plugin
 *   node bin/plugins.js search <query>                    # recherche dans le registre local
 *   node bin/plugins.js checksum <name>                   # affiche les SHA256 d'un plugin installé
 *   node bin/plugins.js sign <name> --key env:VAR_NAME     # génère la signature HMAC-SHA256 (clé depuis env)
 *   node bin/plugins.js sign <name> --key <pem> --algo ed25519  # signature Ed25519 du manifest
 *   node bin/plugins.js keygen                            # génère une paire de clés Ed25519
 *   node bin/plugins.js trust --key env:VAR | --pub <pem>  # enregistre la clé de confiance (plugins/trust.json)
 */

'use strict'

const { join }                   = require('node:path')
const { existsSync, readFileSync, mkdirSync, rmSync, cpSync, writeFileSync, readdirSync } = require('node:fs')
const { spawnSync }              = require('node:child_process')
const https                      = require('node:https')
const http                       = require('node:http')
const crypto                     = require('node:crypto')
const os                         = require('node:os')

// PLUGIN_REGISTRY_URLS : liste d'URLs séparées par virgules (fédération)
// Ex: export PLUGIN_REGISTRY_URLS="https://registry1.com,https://registry2.com"
// Compatibilité ascendante : PLUGIN_REGISTRY_URL (singulier) toujours supporté
const REGISTRY_URLS = (process.env.PLUGIN_REGISTRY_URLS || process.env.PLUGIN_REGISTRY_URL || '')
  .split(',')
  .map(u => u.trim())
  .filter(Boolean)

// Alias rétrocompatibilité (premier URL ou null)
const REGISTRY_URL = REGISTRY_URLS[0] || null

const {
  validateManifest, listPlugins, loadPlugin,
  resolvePluginsDir, safePluginPath, signManifest, verifyManifestSignature,
  verifyPluginBundle, writeTrustFile, loadTrustedKeys,
} = require('../coordinator/plugin-sdk.js')
const { isSafeFilename, validatePath } = require('../coordinator/path-validator.js')
const { isPrivateHost } = require('../coordinator/webhook.js')

// SSRF — le loopback reste autorisé par design (install/registry locale, tests),
// mais tout autre hôte privé/interne (RFC-1918, 169.254 metadata, ULA IPv6…) est bloqué.
const LOOPBACK_RE = /^(localhost|127\.\d+\.\d+\.\d+|::1)$/

/**
 * Rejette un hostname privé/interne SAUF loopback. Pure, sans I/O.
 * @param {string} hostname
 * @throws {Error} si l'hôte est privé/interne et non-loopback
 */
function assertSsrfSafeHost(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '')
  if (LOOPBACK_RE.test(h)) return
  if (isPrivateHost(h)) {
    throw new Error(`Adresse privée/interne bloquée (SSRF) : ${hostname}`)
  }
}

/**
 * Lookup DNS épinglé anti-rebinding : valide l'IP réellement résolue.
 * Bloque un domaine public qui résout vers une IP interne (sauf loopback).
 */
function pinnedLookup(hostname, lopts, cb) {
  require('dns').lookup(hostname, lopts, (err, address, family) => {
    if (err) return cb(err)
    const a = String(address)
    if (!LOOPBACK_RE.test(a) && isPrivateHost(a)) {
      return cb(new Error(`SSRF: IP résolue bloquée (${address})`))
    }
    cb(null, address, family)
  })
}

// Dossier unique : AI_DEV_PLUGINS_DIR (override) sinon CLAUDE_CONFIG_DIR/plugins (même règle que les hooks)
const DEFAULT_PLUGINS_DIR = resolvePluginsDir()

// ── ANSI helpers ───────────────────────────────────────────────────────────────

const C = {
  reset:  '\x1b[0m',
  bold:   '\x1b[1m',
  green:  '\x1b[32m',
  red:    '\x1b[31m',
  yellow: '\x1b[33m',
  cyan:   '\x1b[36m',
  gray:   '\x1b[90m',
}

function ok(msg)   { console.log(`${C.green}✓${C.reset}  ${msg}`) }
function err(msg)  { console.error(`${C.red}✗${C.reset}  ${msg}`) }
function warn(msg) { console.log(`${C.yellow}⚠${C.reset}  ${msg}`) }
function info(msg) { console.log(`${C.gray}·${C.reset}  ${msg}`) }

// ── Registry distant ───────────────────────────────────────────────────────────

/**
 * Télécharge et parse un registry distant JSON.
 * Timeout 5s, limite 512KB.
 * @param {string} url
 * @returns {Promise<{ plugins: object[] }>}
 */
function fetchRemoteRegistry(url) {
  return new Promise((resolve, reject) => {
    const MAX_SIZE = 512 * 1024 // 512KB
    let parsedUrl
    try { parsedUrl = new URL(url) } catch { return reject(new Error(`URL invalide : ${url}`)) }
    if (parsedUrl.protocol === 'http:') {
      // Autoriser les adresses loopback (tests, environnements locaux)
      if (!LOOPBACK_RE.test(parsedUrl.hostname)) {
        return reject(new Error(`HTTP non sécurisé interdit pour registry : ${url} — utilisez https://`))
      }
    }
    // SSRF — bloquer les hôtes privés/internes (sauf loopback), URL initiale.
    try { assertSsrfSafeHost(parsedUrl.hostname) } catch (e) { return reject(e) }
    const client = parsedUrl.protocol === 'http:' ? http : https

    const req = client.get(url, { lookup: pinnedLookup }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        if (parsedUrl.protocol === 'http:') {
          return reject(new Error(`Redirections interdites pour les sources HTTP non-HTTPS`))
        }
        return resolve(fetchRemoteRegistry(new URL(res.headers.location, url).href))
      }

      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode} pour registry distant : ${url}`))
      }

      const chunks = []
      let totalSize = 0

      res.on('data', (chunk) => {
        totalSize += chunk.length
        if (totalSize > MAX_SIZE) {
          req.destroy()
          return reject(new Error(`Registry distant trop volumineux (> 512KB) : ${url}`))
        }
        chunks.push(chunk)
      })

      res.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString('utf8')
          const parsed = JSON.parse(body)
          resolve(parsed)
        } catch (e) {
          reject(new Error(`Registry distant invalide (JSON malformé) : ${e.message}`))
        }
      })

      res.on('error', reject)
    })

    req.on('error', reject)
    req.setTimeout(5000, () => {
      req.destroy(new Error(`Timeout (5s) pour registry distant : ${url}`))
    })
  })
}

/**
 * Fusionne deux registres (local + distant), déduplique par name.
 * Les plugins distants qui n'existent pas en local sont marqués [remote].
 * @param {{ plugins: object[] }} local
 * @param {{ plugins: object[] }} remote
 * @returns {{ plugins: object[] }}
 */
function mergeRegistries(local, remote) {
  const localPlugins  = local.plugins  || []
  const remotePlugins = remote.plugins || []

  const byName = new Map()

  for (const p of localPlugins) {
    byName.set(p.name, { ...p })
  }

  for (const p of remotePlugins) {
    if (!byName.has(p.name)) {
      byName.set(p.name, { ...p, _remote: true })
    }
    // Si déjà en local, on ne l'écrase pas (local a priorité)
  }

  return { plugins: Array.from(byName.values()) }
}

/**
 * Fusionne le registre local avec N registres distants.
 * Local prioritaire. Entre remotes : premier trouvé gagne (ordre du tableau).
 * Les plugins issus d'un remote sont marqués `_registry: url`.
 * @param {{ plugins: object[] }} local
 * @param {Array<{ url: string, plugins: object[] }>} remotes
 * @returns {{ plugins: object[] }}
 */
function mergeAllRegistries(local, remotes) {
  const byName = new Map()

  // Local prioritaire
  for (const p of local.plugins || []) {
    byName.set(p.name, { ...p })
  }

  // Remotes par ordre — premier trouvé gagne si doublon
  for (const { url, plugins } of remotes) {
    for (const p of plugins) {
      if (!byName.has(p.name)) {
        byName.set(p.name, { ...p, _registry: url })
      }
    }
  }

  return { plugins: [...byName.values()] }
}

/**
 * Charge tous les registries (local + tous les distants configurés via REGISTRY_URLS).
 * Les registries distants inaccessibles affichent un avertissement et sont ignorés.
 * @returns {Promise<{ plugins: object[] }>}
 */
async function loadAllRegistries() {
  const local = loadRegistry()
  const remotes = []

  for (const url of REGISTRY_URLS) {
    try {
      const remote = await fetchRemoteRegistry(url)
      remotes.push({ url, plugins: remote.plugins || [] })
    } catch (e) {
      warn(`Registry inaccessible (${url}) : ${e.message}`)
    }
  }

  return mergeAllRegistries(local, remotes)
}

// ── Signature HMAC-SHA256 + Ed25519 ───────────────────────────────────────────

/**
 * Génère une paire de clés Ed25519 (Node.js 22+ natif).
 * @returns {{ publicKey: string, privateKey: string }} clés au format PEM
 */
function generateEd25519KeyPair() {
  const { generateKeyPairSync } = crypto
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding:  { type: 'spki',  format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return { publicKey, privateKey }
}

/**
 * Signe un contenu avec une clé privée Ed25519.
 * @param {string|Buffer} content     Contenu à signer
 * @param {string} privateKeyPem      Clé privée au format PEM (PKCS8)
 * @returns {string}                  Format "ed25519:<base64>"
 */
function signWithEd25519(content, privateKeyPem) {
  const key = crypto.createPrivateKey(privateKeyPem)
  const sig = crypto.sign(null, Buffer.from(content), key)
  return `ed25519:${sig.toString('base64')}`
}

/**
 * Vérifie la signature d'un contenu.
 * Supporte deux algorithmes :
 *   - "hmac-sha256:<hex>"    → HMAC-SHA256 (keyOrPem = secret string)
 *   - "ed25519:<base64>"     → Ed25519 (keyOrPem = public key PEM)
 * @param {string|Buffer} content      Contenu à vérifier
 * @param {string} expectedSig         Format "algo:valeur"
 * @param {string|undefined} keyOrPem  Clé HMAC ou clé publique PEM Ed25519
 * @returns {{ valid: boolean, reason: string }}
 */
function verifySignature(content, expectedSig, keyOrPem) {
  if (!expectedSig || typeof expectedSig !== 'string') {
    return { valid: false, reason: 'Signature absente ou invalide' }
  }

  const colonIdx = expectedSig.indexOf(':')
  if (colonIdx === -1) {
    return { valid: false, reason: 'Format de signature invalide (attendu algo:valeur)' }
  }

  const algo     = expectedSig.slice(0, colonIdx)
  const sigValue = expectedSig.slice(colonIdx + 1)

  if (algo === 'hmac-sha256') {
    if (!keyOrPem) {
      return { valid: false, reason: 'Clé de signature absente' }
    }
    const actual = crypto.createHmac('sha256', keyOrPem).update(content).digest('hex')
    let actualBuf, sigBuf
    try {
      actualBuf = Buffer.from(actual, 'hex')
      sigBuf    = Buffer.from(sigValue, 'hex')
    } catch {
      return { valid: false, reason: 'Signature invalide' }
    }
    if (actualBuf.length !== sigBuf.length || !crypto.timingSafeEqual(actualBuf, sigBuf)) {
      return { valid: false, reason: 'Signature invalide' }
    }
    return { valid: true, reason: 'OK' }
  }

  if (algo === 'ed25519') {
    try {
      const pubKey = crypto.createPublicKey(keyOrPem)
      const sigBuf = Buffer.from(sigValue, 'base64')
      const valid  = crypto.verify(null, Buffer.from(content), pubKey, sigBuf)
      return { valid, reason: valid ? 'OK' : 'Signature Ed25519 invalide' }
    } catch (e) {
      return { valid: false, reason: `Erreur Ed25519: ${e.message}` }
    }
  }

  return { valid: false, reason: `Algo non supporté: ${algo}` }
}

// ── Utilitaires ────────────────────────────────────────────────────────────────

/**
 * Détecte si une chaîne est une URL distante (http:// ou https://).
 * @param {string} input
 * @returns {boolean}
 */
function isRemoteUrl(input) {
  if (typeof input !== 'string') return false
  return input.startsWith('http://') || input.startsWith('https://')
}

/**
 * Calcule le SHA256 d'un Buffer ou d'une string.
 * @param {Buffer|string} content
 * @returns {string} hex digest (64 caractères)
 */
function computeChecksum(content) {
  return crypto.createHash('sha256').update(content).digest('hex')
}

/**
 * Télécharge une URL et retourne un Buffer.
 * Suit les redirections 301/302 jusqu'à 5 niveaux.
 * @param {string} url
 * @param {number} [redirects=0]
 * @returns {Promise<{ body: Buffer, contentType: string }>}
 */
function fetchUrl(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) {
      return reject(new Error(`Trop de redirections pour : ${url}`))
    }

    let parsedUrl
    try { parsedUrl = new URL(url) } catch { return reject(new Error(`URL invalide : ${url}`)) }
    if (parsedUrl.protocol === 'http:') {
      if (!LOOPBACK_RE.test(parsedUrl.hostname)) {
        return reject(new Error(`HTTP non sécurisé interdit pour : ${url} — utilisez https://`))
      }
    }
    // SSRF — bloquer les hôtes privés/internes (sauf loopback), URL initiale.
    try { assertSsrfSafeHost(parsedUrl.hostname) } catch (e) { return reject(e) }
    const client = parsedUrl.protocol === 'http:' ? http : https

    const req = client.get(url, { lookup: pinnedLookup }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        // Ne pas suivre les redirects depuis http:// — évite le bypass loopback→externe
        if (parsedUrl.protocol === 'http:') {
          return reject(new Error(`Redirections interdites pour les sources HTTP non-HTTPS`))
        }
        return resolve(fetchUrl(new URL(res.headers.location, url).href, redirects + 1))
      }

      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode} pour : ${url}`))
      }

      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const body = Buffer.concat(chunks)
        const contentType = res.headers['content-type'] || ''
        resolve({ body, contentType })
      })
      res.on('error', reject)
    })

    req.on('error', reject)
    req.setTimeout(15000, () => {
      req.destroy(new Error(`Timeout (15s) pour : ${url}`))
    })
  })
}

/**
 * Télécharge un plugin depuis une URL de base.
 * Télécharge : manifest.json (obligatoire), worker.js (optionnel), hook.js (optionnel).
 * Affiche le SHA256 de chaque fichier téléchargé.
 * @param {string} baseUrl  URL de base (ex: https://example.com/plugins/notify)
 * @param {string} destDir  Répertoire de destination
 * @param {{ pluginsDir?: string }} [opts] dossier plugins (source de trust.json)
 * @returns {Promise<{ manifest: object }>}
 */
async function downloadPlugin(baseUrl, destDir, opts = {}) {
  // Normaliser : supprimer le slash final
  const base = baseUrl.replace(/\/$/, '')

  // 1. Télécharger manifest.json (obligatoire)
  const manifestUrl = `${base}/manifest.json`
  let manifestBody
  let manifestContentType

  try {
    const result = await fetchUrl(manifestUrl)
    manifestBody = result.body
    manifestContentType = result.contentType
  } catch (e) {
    throw new Error(`Impossible de télécharger manifest.json depuis ${manifestUrl} : ${e.message}`)
  }

  if (!manifestContentType.includes('application/json') && !manifestContentType.includes('text/')) {
    throw new Error(
      `Type MIME inattendu pour manifest.json : "${manifestContentType}" — attendu application/json ou text/*`
    )
  }

  let manifest
  try {
    manifest = JSON.parse(manifestBody.toString('utf8'))
  } catch (e) {
    throw new Error(`manifest.json invalide (JSON malformé) : ${e.message}`)
  }

  // Valider le schéma avant tout
  const validation = validateManifest(manifest)
  if (!validation.valid) {
    throw new Error(
      `manifest.json distant invalide :\n  ${validation.errors.join('\n  ')}`
    )
  }

  // Télécharger worker.js / hook.js (optionnels) SANS rien écrire
  /** @param {string} f @returns {Promise<Buffer|null>} */
  const fetchOptional = async (f) => {
    try { return (await fetchUrl(`${base}/${f}`)).body } catch { return null }
  }
  const workerBody = await fetchOptional('worker.js')
  const hookBody   = await fetchOptional('hook.js')

  // B2 : signature OBLIGATOIRE avec une clé de confiance de l'installation (jamais
  // désignée par le manifeste) + workerHash/hookHash obligatoires pour chaque fichier.
  const check = verifyPluginBundle(manifest, { worker: workerBody, hook: hookBody }, { pluginsDir: opts.pluginsDir })
  if (!check.ok) throw new Error(`Installation distante refusée : ${check.reason}`)
  ok('Signature vérifiée (clé de confiance)')

  mkdirSync(destDir, { recursive: true })
  writeFileSync(join(destDir, 'manifest.json'), manifestBody)
  info(`Downloaded manifest.json (sha256: ${computeChecksum(manifestBody)})`)
  if (workerBody) {
    writeFileSync(join(destDir, 'worker.js'), workerBody)
    info(`Downloaded worker.js (sha256: ${computeChecksum(workerBody)})`)
  }
  if (hookBody) {
    writeFileSync(join(destDir, 'hook.js'), hookBody)
    info(`Downloaded hook.js (sha256: ${computeChecksum(hookBody)})`)
  }

  return { manifest, validation }
}

// ── Commands ───────────────────────────────────────────────────────────────────

/**
 * Charge le registry local depuis coordinator/plugin-registry.json.
 * Retourne { plugins: [] } si absent.
 * @returns {{ plugins: object[] }}
 */
function loadRegistry() {
  const registryPath = join(__dirname, '..', 'coordinator', 'plugin-registry.json')
  if (!existsSync(registryPath)) return { plugins: [] }
  try {
    return JSON.parse(readFileSync(registryPath, 'utf8'))
  } catch {
    return { plugins: [] }
  }
}

async function cmdList(pluginsDir) {
  const plugins = listPlugins(pluginsDir)

  // Merger avec tous les registries distants configurés
  if (REGISTRY_URLS.length > 0) {
    try {
      const merged = await loadAllRegistries()
      const remoteCount = merged.plugins.filter(p => p._registry).length
      if (remoteCount > 0) {
        info(`Registries distants (${REGISTRY_URLS.length}) : ${remoteCount} plugin(s) additionnels disponibles`)
      }
    } catch (e) {
      warn(`Erreur lors du chargement des registries : ${e.message}`)
    }
  }

  if (plugins.length === 0) {
    info(`Aucun plugin installé dans ${pluginsDir}`)
    return
  }

  console.log(`\n${C.bold}Plugins installés (${plugins.length})${C.reset}`)
  console.log('─'.repeat(70))

  const COL = { name: 20, version: 10, hooks: 20, files: 14 }
  console.log(
    `  ${'Nom'.padEnd(COL.name)}${'Version'.padEnd(COL.version)}${'Hooks'.padEnd(COL.hooks)}Fichiers`
  )
  console.log('─'.repeat(70))

  for (const p of plugins) {
    const version = p.manifest?.version ?? '—'
    const hooks   = p.manifest?.hooks?.join(', ') || C.gray + '(aucun)' + C.reset
    const files   = [
      p.hasWorker ? `${C.green}worker.js${C.reset}` : null,
      p.hasHook   ? `${C.cyan}hook.js${C.reset}`   : null,
    ].filter(Boolean).join(' ') || C.gray + '—' + C.reset

    console.log(
      `  ${C.bold}${p.name.padEnd(COL.name)}${C.reset}` +
      `${version.padEnd(COL.version)}` +
      `${hooks.padEnd(COL.hooks + (hooks.includes('\x1b') ? 9 : 0))}` +
      `${files}`
    )
  }
  console.log('')
}

function cmdValidate(dir) {
  if (!dir) {
    err('Usage : node bin/plugins.js validate <dir>')
    process.exit(1)
  }

  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    err(`manifest.json introuvable dans : ${dir}`)
    process.exit(1)
  }

  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (e) {
    err(`manifest.json invalide (JSON malformé) : ${e.message}`)
    process.exit(1)
  }

  const result = validateManifest(manifest)

  console.log(`\n${C.bold}Validation du manifest : ${dir}${C.reset}`)
  console.log('─'.repeat(50))

  if (result.valid) {
    ok(`Manifest valide — ${manifest.name}@${manifest.version}`)
  } else {
    err(`Manifest invalide — ${result.errors.length} erreur(s)`)
  }

  if (result.errors.length) {
    console.log(`\n${C.red}Erreurs :${C.reset}`)
    result.errors.forEach(e => console.log(`  ${C.red}✗${C.reset} ${e}`))
  }

  if (result.warnings.length) {
    console.log(`\n${C.yellow}Warnings :${C.reset}`)
    result.warnings.forEach(w => console.log(`  ${C.yellow}⚠${C.reset} ${w}`))
  }

  console.log('')
  if (!result.valid) process.exit(1)
}

async function cmdInstall(arg, pluginsDir) {
  if (!arg) {
    err('Usage : node bin/plugins.js install <dir|url>')
    process.exit(1)
  }

  if (isRemoteUrl(arg)) {
    // ── Installation depuis URL distante ────────────────────────────────────
    console.log(`\n${C.bold}Installation depuis URL : ${arg}${C.reset}`)
    console.log('─'.repeat(50))

    // Téléchargement dans un dossier temporaire HORS du dossier plugins : un segment d'URL
    // ne doit jamais pouvoir écraser/supprimer un plugin installé du même nom.
    mkdirSync(pluginsDir, { recursive: true })
    const tmpRoot = require('node:fs').mkdtempSync(join(os.tmpdir(), 'ada-plugin-dl-'))
    const tmpDest = join(tmpRoot, 'plugin')

    let manifest, validation
    try {
      ;({ manifest, validation } = await downloadPlugin(arg, tmpDest, { pluginsDir }))
    } catch (e) {
      err(`Téléchargement échoué : ${e.message}`)
      rmSync(tmpRoot, { recursive: true, force: true })
      process.exit(1)
    }

    if (validation.warnings.length) {
      validation.warnings.forEach(w => warn(w))
    }

    const realName = manifest.name
    const destDir  = safePluginPath(pluginsDir, realName)
    if (!destDir) {
      err(`Nom de plugin invalide ou hors du dossier plugins : "${realName}"`)
      rmSync(tmpRoot, { recursive: true, force: true })
      process.exit(1)
    }

    if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true })
    cpSync(tmpDest, destDir, { recursive: true })
    rmSync(tmpRoot, { recursive: true, force: true })

    ok(`Plugin "${realName}@${manifest.version}" installé dans ${destDir}`)
    return
  }

  // ── Installation depuis répertoire local ──────────────────────────────────
  const dir = arg

  if (!existsSync(dir)) {
    err(`Répertoire source introuvable : ${dir}`)
    process.exit(1)
  }

  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    err(`manifest.json introuvable dans : ${dir}`)
    process.exit(1)
  }

  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (e) {
    err(`manifest.json invalide (JSON malformé) : ${e.message}`)
    process.exit(1)
  }

  const validation = validateManifest(manifest)
  if (!validation.valid) {
    err(`Installation annulée — manifest invalide :`)
    validation.errors.forEach(e => console.log(`  ${C.red}✗${C.reset} ${e}`))
    process.exit(1)
  }

  if (validation.warnings.length) {
    validation.warnings.forEach(w => warn(w))
  }

  const name    = manifest.name
  const destDir = safePluginPath(pluginsDir, name)
  if (!destDir) {
    err(`Installation annulée — nom de plugin invalide ou hors du dossier plugins : "${name}"`)
    process.exit(1)
  }

  // B2 : signature de confiance OBLIGATOIRE + hash de chaque fichier exécutable.
  const readOpt = (/** @type {string} */ f) => existsSync(join(dir, f)) ? readFileSync(join(dir, f)) : null
  const files = { hook: readOpt('hook.js'), worker: readOpt('worker.js') }
  const check = verifyPluginBundle(manifest, files, { pluginsDir })
  if (!check.ok) {
    err(`Installation annulée — ${check.reason}`)
    if (check.code === 'unsigned' || check.code === 'no-trust') {
      warn('Signez le plugin : ada plugins sign <dir> --key env:VAR --write (clé enregistrée via : ada plugins trust --key env:VAR)')
    }
    process.exit(1)
  }
  ok('Signature vérifiée (clé de confiance)')

  mkdirSync(pluginsDir, { recursive: true })

  // Seuls les fichiers couverts par la signature sont copiés (pas de module annexe non haché).
  try {
    if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true })
    mkdirSync(destDir, { recursive: true })
    writeFileSync(join(destDir, 'manifest.json'), readFileSync(manifestPath))
    if (files.hook)   writeFileSync(join(destDir, 'hook.js'), files.hook)
    if (files.worker) writeFileSync(join(destDir, 'worker.js'), files.worker)
  } catch (e) {
    err(`Erreur lors de la copie : ${e.message}`)
    process.exit(1)
  }

  ok(`Plugin "${name}@${manifest.version}" installé dans ${destDir}`)
}

async function cmdSearch(query) {
  if (!query) {
    err('Usage : node bin/plugins.js search <query>')
    process.exit(1)
  }

  let registry
  if (REGISTRY_URLS.length > 0) {
    registry = await loadAllRegistries()
  } else {
    registry = loadRegistry()
  }

  if ((registry.plugins || []).length === 0 && REGISTRY_URLS.length === 0) {
    // Pas de registry local et pas de REGISTRY_URLS → ancienne erreur
    const registryPath = join(__dirname, '..', 'coordinator', 'plugin-registry.json')
    err(`Registre introuvable : ${registryPath}`)
    process.exit(1)
  }

  const q = query.toLowerCase()
  const matches = (registry.plugins || []).filter(p => {
    return (
      p.name.toLowerCase().includes(q) ||
      (p.description || '').toLowerCase().includes(q) ||
      (p.tags || []).some(tag => tag.toLowerCase().includes(q))
    )
  })

  console.log(`\n${C.bold}Résultats pour "${query}" (${matches.length})${C.reset}`)
  console.log('─'.repeat(70))

  if (matches.length === 0) {
    info('Aucun plugin trouvé dans le registre.')
    console.log('')
    return
  }

  const COL = { name: 20, version: 10, tags: 24 }
  console.log(
    `  ${'Nom'.padEnd(COL.name)}${'Version'.padEnd(COL.version)}${'Tags'.padEnd(COL.tags)}Description`
  )
  console.log('─'.repeat(70))

  for (const p of matches) {
    const tags       = (p.tags || []).join(', ') || C.gray + '—' + C.reset
    const desc       = (p.description || '').slice(0, 40)
    const remoteTag  = (p._remote || p._registry) ? ` ${C.yellow}[remote]${C.reset}` : ''
    console.log(
      `  ${C.bold}${p.name.padEnd(COL.name)}${C.reset}` +
      `${(p.version || '—').padEnd(COL.version)}` +
      `${C.cyan}${tags.padEnd(COL.tags + (tags.includes('\x1b') ? 9 : 0))}${C.reset}` +
      `${C.gray}${desc}${C.reset}${remoteTag}`
    )
  }
  console.log('')
}

function cmdRemove(name, pluginsDir) {
  if (!name) {
    err('Usage : node bin/plugins.js remove <name>')
    process.exit(1)
  }

  const pluginPath = safePluginPath(pluginsDir, name)
  if (!pluginPath) {
    err(`Nom de plugin invalide : "${name}"`)
    process.exit(1)
  }
  if (!existsSync(pluginPath)) {
    err(`Plugin "${name}" introuvable dans ${pluginsDir}`)
    process.exit(1)
  }

  try {
    rmSync(pluginPath, { recursive: true, force: true })
    ok(`Plugin "${name}" désinstallé`)
  } catch (e) {
    err(`Erreur lors de la suppression : ${e.message}`)
    process.exit(1)
  }
}

/**
 * Calcule et affiche le SHA256 de chaque fichier d'un plugin installé.
 * @param {string} name       Nom du plugin
 * @param {string} pluginsDir Répertoire des plugins
 */
function cmdChecksum(name, pluginsDir) {
  if (!name) {
    err('Usage : node bin/plugins.js checksum <name>')
    process.exit(1)
  }

  const pluginPath = safePluginPath(pluginsDir, name)
  if (!pluginPath) {
    err(`Nom de plugin invalide : "${name}"`)
    process.exit(1)
  }
  if (!existsSync(pluginPath)) {
    err(`Plugin "${name}" introuvable dans ${pluginsDir}`)
    process.exit(1)
  }

  // Lister tous les fichiers du plugin (non récursif — un plugin est plat)
  let entries
  try {
    entries = readdirSync(pluginPath)
  } catch (e) {
    err(`Impossible de lire le répertoire du plugin : ${e.message}`)
    process.exit(1)
  }

  const files = entries.filter(f => {
    try {
      const { statSync } = require('node:fs')
      return statSync(join(pluginPath, f)).isFile()
    } catch {
      return false
    }
  }).sort()

  if (files.length === 0) {
    warn(`Plugin "${name}" ne contient aucun fichier.`)
    return
  }

  console.log(`\n${C.bold}Plugin: ${name}${C.reset}`)
  console.log('─'.repeat(60))

  const COL_FILE = 16

  for (const file of files) {
    let content
    try {
      content = readFileSync(join(pluginPath, file))
    } catch (e) {
      console.log(`  ${file.padEnd(COL_FILE)} ${C.red}Erreur lecture : ${e.message}${C.reset}`)
      continue
    }

    const hash = computeChecksum(content)
    console.log(`  ${file.padEnd(COL_FILE)} sha256:${hash}`)
  }
  console.log('')
}

/**
 * Génère et affiche une paire de clés Ed25519.
 * Suggère de sauvegarder dans <CLAUDE_CONFIG_DIR>/plugins/.keys/ sans forcer.
 */
function cmdKeygen() {
  const { publicKey, privateKey } = generateEd25519KeyPair()

  console.log(`\n${C.bold}Paire de clés Ed25519 générée${C.reset}`)
  console.log('─'.repeat(60))
  console.log(`\n${C.bold}${C.cyan}Clé publique${C.reset}  (à partager / mettre dans le registry) :`)
  console.log(publicKey)
  console.log(`${C.bold}${C.yellow}Clé privée${C.reset}   (garder ${C.red}${C.bold}SECRÈTE${C.reset} — ne jamais partager) :`)
  console.log(privateKey)
  console.log(`${C.gray}Suggestion : sauvegarder dans <CLAUDE_CONFIG_DIR>/plugins/.keys/ed25519.pem${C.reset}`)
  console.log('─'.repeat(60))
  console.log('')
}

/**
 * Génère la signature du manifest.json d'un plugin installé.
 * Supporte HMAC-SHA256 (défaut) et Ed25519 (--algo ed25519).
 * @param {string} name       Nom du plugin
 * @param {string} pluginsDir Répertoire des plugins
 * @param {string} key        Clé secrète HMAC ou chemin PEM Ed25519
 * @param {string} [algo]     'hmac-sha256' (défaut) ou 'ed25519'
 */
function cmdSign(name, pluginsDir, key, algo = 'hmac-sha256', write = false) {
  if (!name || !key) {
    err('Usage : node bin/plugins.js sign <name> --key <secret> [--algo hmac-sha256|ed25519]')
    process.exit(1)
  }

  // Cible : un répertoire source (auteur, AVANT install) ou un plugin installé.
  const isDir = /[\\/]/.test(name) && existsSync(join(name, 'manifest.json'))
  const pluginPath = isDir ? name : safePluginPath(pluginsDir, name)
  if (!pluginPath) {
    err(`Nom de plugin invalide : "${name}"`)
    process.exit(1)
  }
  const manifestPath = join(pluginPath, 'manifest.json')

  if (!existsSync(pluginPath)) {
    err(`Plugin "${name}" introuvable dans ${pluginsDir}`)
    process.exit(1)
  }

  if (!existsSync(manifestPath)) {
    err(`manifest.json introuvable dans : ${pluginPath}`)
    process.exit(1)
  }

  // Signature canonique : manifeste SANS `signature`, clés triées (voir plugin-sdk.js)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (e) {
    err(`Impossible de lire manifest.json : ${e.message}`)
    process.exit(1)
  }

  // B1 : la clé de vérification ne peut jamais être désignée par le manifeste.
  if (Object.prototype.hasOwnProperty.call(manifest, 'signKey')) {
    delete manifest.signKey
    warn('Champ "signKey" retiré du manifeste : la clé de vérification vient de plugins/trust.json (ada plugins trust)')
  }
  // Hash des fichiers exécutables : écrits dans le manifeste (couverts par la signature) avec
  // --write ; sinon signalés s'ils manquent ou divergent (le plugin serait refusé au chargement).
  for (const [f, field] of [['hook.js', 'hookHash'], ['worker.js', 'workerHash']]) {
    const fp = join(pluginPath, f)
    if (!existsSync(fp)) continue
    const h = computeChecksum(readFileSync(fp))
    if (write) manifest[field] = h
    else if (manifest[field] !== h) warn(`${field} absent ou périmé (${f}) — relancer avec --write`)
  }

  let signingKey = key
  if (algo === 'ed25519' && existsSync(key)) {
    try {
      signingKey = readFileSync(key, 'utf8')
    } catch (e) {
      err(`Impossible de lire la clé privée : ${e.message}`)
      process.exit(1)
    }
  }
  let sig
  try {
    sig = signManifest(manifest, signingKey, algo === 'ed25519' ? 'ed25519' : 'hmac-sha256')
  } catch (e) {
    err(`Erreur lors de la signature : ${e.message}`)
    process.exit(1)
  }
  console.log(`\n${C.bold}Signature ${algo === 'ed25519' ? 'Ed25519' : 'HMAC-SHA256'} — ${name}${C.reset}`)

  console.log('─'.repeat(60))
  ok(`Signature : ${C.cyan}${sig}${C.reset}`)
  if (write) {
    manifest.signature = sig
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    ok('manifest.json mis à jour (champs "signature", hookHash/workerHash).')
  } else {
    console.log(`\nAjouter dans manifest.json (puis ne plus modifier le manifeste) :`)
    console.log(`  ${C.gray}"signature": "${sig}"${C.reset}`)
  }
  console.log('')
}

/**
 * Enregistre une clé de confiance dans <pluginsDir>/trust.json (0600).
 * HMAC : secret lu depuis env (jamais en argv). Ed25519 : fichier PEM de clé PUBLIQUE.
 * @param {string} pluginsDir @param {{ secret?: string|null, publicKeyFile?: string|null }} o
 */
function cmdTrust(pluginsDir, o) {
  // Clés existantes de trust.json uniquement (HOME neutralisé : ~/.ada.json n'est pas réécrit ici)
  const keys = loadTrustedKeys({ pluginsDir, env: { ...process.env, HOME: join(pluginsDir, '.no-home') } })
    .map(k => k.algo === 'ed25519' ? { algo: k.algo, publicKey: k.key } : { algo: k.algo, secret: k.key })
  if (o.secret) keys.push({ algo: 'hmac-sha256', secret: o.secret })
  else if (o.publicKeyFile) {
    const pem = readFileSync(o.publicKeyFile, 'utf8')
    if (/PRIVATE KEY/.test(pem)) { err('Fournir la clé PUBLIQUE, pas la clé privée'); process.exit(1) }
    try { crypto.createPublicKey(pem) } catch (e) { err(`Clé publique invalide : ${e.message}`); process.exit(1) }
    keys.push({ algo: 'ed25519', publicKey: pem })
  } else {
    err('Usage : plugins trust --key env:VAR  |  plugins trust --pub <fichier.pem>')
    process.exit(1)
  }
  const file = writeTrustFile(pluginsDir, keys)
  ok(`Clé de confiance enregistrée dans ${file} (${keys.length} clé(s))`)
}

// ── CLI dispatcher ─────────────────────────────────────────────────────────────

const [,, command, arg1, ...restArgs] = process.argv
const pluginsDir = DEFAULT_PLUGINS_DIR

switch (command) {
  case 'list':
    cmdList(pluginsDir).catch((e) => {
      err(`Erreur inattendue : ${e.message}`)
      process.exit(1)
    })
    break

  case 'validate':
    cmdValidate(arg1)
    break

  case 'install':
    cmdInstall(arg1, pluginsDir).catch((e) => {
      err(`Erreur inattendue : ${e.message}`)
      process.exit(1)
    })
    break

  case 'remove':
    cmdRemove(arg1, pluginsDir)
    break

  case 'search':
    cmdSearch(arg1).catch((e) => {
      err(`Erreur inattendue : ${e.message}`)
      process.exit(1)
    })
    break

  case 'checksum':
    cmdChecksum(arg1, pluginsDir)
    break

  case 'sign': {
    // Extraire --key <value> et --algo <value>
    const keyFlagIdx  = restArgs.indexOf('--key')
    const algoFlagIdx = restArgs.indexOf('--algo')
    let signKey       = keyFlagIdx  !== -1 ? restArgs[keyFlagIdx  + 1] : null
    const signAlgo    = algoFlagIdx !== -1 ? restArgs[algoFlagIdx + 1] : 'hmac-sha256'
    // Support env:VAR_NAME — évite d'exposer le secret dans ps aux
    if (signKey && signKey.startsWith('env:')) {
      const varName = signKey.slice(4)
      signKey = process.env[varName] ?? null
      if (!signKey) { err(`Variable d'environnement "${varName}" non définie`); process.exit(1) }
    }
    cmdSign(arg1, pluginsDir, signKey, signAlgo, restArgs.includes('--write'))
    break
  }

  case 'keygen':
    cmdKeygen()
    break

  case 'trust': {
    const all = [arg1, ...restArgs].filter(a => a !== undefined)
    const ki = all.indexOf('--key')
    const pi = all.indexOf('--pub')
    let secret = ki !== -1 ? all[ki + 1] : null
    if (secret) {
      if (!secret.startsWith('env:')) { err('--key doit être de la forme env:VAR (jamais le secret en argv)'); process.exit(1) }
      secret = process.env[secret.slice(4)] ?? null
      if (!secret) { err('Variable d\'environnement non définie'); process.exit(1) }
    }
    cmdTrust(pluginsDir, { secret, publicKeyFile: pi !== -1 ? all[pi + 1] : null })
    break
  }

  default:
    console.log(`
${C.bold}bin/plugins.js${C.reset} — Gestionnaire de plugins AI-Dev-Assistant

${C.bold}Commandes :${C.reset}
  list                                       Liste les plugins installés (+ registries distants si PLUGIN_REGISTRY_URLS)
  validate <dir>                             Valide un plugin depuis un répertoire
  install <dir|url>                          Installe un plugin (répertoire local ou URL distante)
  remove <name>                              Désinstalle un plugin
  search <query>                             Recherche dans le registre (local + distants si PLUGIN_REGISTRY_URLS)
  checksum <name>                            Affiche le SHA256 de chaque fichier d'un plugin installé
  sign <name> --key env:VAR_NAME             Génère la signature HMAC-SHA256 (clé depuis env, jamais en argv)
  sign <name> --key <pem> --algo ed25519     Génère la signature Ed25519 du manifest.json
  sign ... --write                           Écrit la signature dans manifest.json (accepte un <dir> source)
  trust --key env:VAR | --pub <pem>          Enregistre la clé de confiance (plugins/trust.json, 0600)
  keygen                                     Génère une paire de clés Ed25519
`)
    if (command) {
      err(`Commande inconnue : "${command}"`)
      process.exit(1)
    }
}

// ── Exports (pour les tests) ────────────────────────────────────────────────────

module.exports = {
  isRemoteUrl,
  computeChecksum,
  fetchUrl,
  downloadPlugin,
  fetchRemoteRegistry,
  mergeRegistries,
  mergeAllRegistries,
  loadAllRegistries,
  verifySignature,
  generateEd25519KeyPair,
  signWithEd25519,
  loadRegistry,
  cmdList,
  cmdValidate,
  cmdInstall,
  cmdSearch,
  cmdRemove,
  cmdChecksum,
  cmdSign,
  cmdKeygen,
  cmdTrust,
  REGISTRY_URL,
  REGISTRY_URLS,
}
