'use strict'
/**
 * coordinator/plugin-sdk.js — SDK pour les plugins AI-Dev-Assistant
 *
 * Fournit :
 *  - validateManifest(manifest) : valide un manifest.json de plugin
 *  - listPlugins() : liste les plugins installés dans CLAUDE_CONFIG_DIR/plugins/
 *  - loadPlugin(name) : charge et valide un plugin par nom
 *  - PLUGIN_EVENTS : liste des événements supportés
 *  - MANIFEST_SCHEMA : schéma de référence pour un manifest valide
 */

const { existsSync, readdirSync, readFileSync, statSync, realpathSync } = require('node:fs')
const { join, resolve, dirname, basename } = require('node:path')
const crypto = require('node:crypto')
const os = require('node:os')

/** Nom de plugin autorisé : sert de nom de dossier, donc strictement contraint. */
const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** @param {unknown} name */
function isValidPluginName(name) {
  return typeof name === 'string' && PLUGIN_NAME_RE.test(name)
}

/**
 * Dossier unique des plugins : AI_DEV_PLUGINS_DIR (override explicite, ex. Desktop)
 * sinon CLAUDE_CONFIG_DIR/plugins ; ~/.claude/plugins uniquement si aucun profil n'est résolu.
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolvePluginsDir(env = process.env) {
  if (env.AI_DEV_PLUGINS_DIR) return env.AI_DEV_PLUGINS_DIR
  const cfg = require('./lib/profile-dir.js').profileDir({ env: env, from: __dirname })
  return join(cfg, 'plugins')
}

/**
 * Chemin d'un plugin sous pluginsDir, ou null si le nom est invalide ou si le chemin
 * (realpath du plus proche ancêtre existant) sort de pluginsDir.
 * @param {string} pluginsDir @param {string} name
 * @returns {string|null}
 */
function safePluginPath(pluginsDir, name) {
  if (!isValidPluginName(name)) return null
  const base = resolve(pluginsDir)
  const target = resolve(base, name)
  if (dirname(target) !== base || basename(target) !== name) return null
  let realBase
  try { realBase = realpathSync(base) } catch { return target } // dossier absent : rien à franchir
  if (existsSync(target)) {
    let realTarget
    try { realTarget = realpathSync(target) } catch { return null }
    if (dirname(realTarget) !== realBase) return null
  }
  return target
}

// ── Signature canonique ────────────────────────────────────────────────────────

/** Sérialisation déterministe (clés triées récursivement). */
function stableStringify(v) {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}'
  }
  return JSON.stringify(v)
}

/**
 * Octets signés d'un manifeste : le manifeste SANS le champ `signature`, clés triées.
 * Utilisé à l'identique pour signer et pour vérifier (sinon la signature ne peut
 * jamais valoir : elle est stockée dans le fichier qu'elle signe).
 * @param {Record<string, unknown>} manifest
 * @returns {Buffer}
 */
function canonicalManifestBytes(manifest) {
  const { signature, ...rest } = manifest || {}
  return Buffer.from(stableStringify(rest), 'utf8')
}

/**
 * @param {Record<string, unknown>} manifest
 * @param {string} key secret HMAC ou clé privée PEM Ed25519
 * @param {'hmac-sha256'|'ed25519'} [algo]
 * @returns {string} "algo:valeur"
 */
function signManifest(manifest, key, algo = 'hmac-sha256') {
  const bytes = canonicalManifestBytes(manifest)
  if (algo === 'ed25519') {
    return 'ed25519:' + crypto.sign(null, bytes, crypto.createPrivateKey(key)).toString('base64')
  }
  if (algo !== 'hmac-sha256') throw new Error(`Algo non supporté: ${algo}`)
  return 'hmac-sha256:' + crypto.createHmac('sha256', key).update(bytes).digest('hex')
}

/**
 * Vérifie manifest.signature sur la forme canonique.
 * @param {Record<string, unknown>} manifest
 * @param {string|undefined} key secret HMAC ou clé publique PEM Ed25519
 * @returns {{ valid: boolean, reason: string }}
 */
function verifyManifestSignature(manifest, key) {
  const sig = manifest && manifest.signature
  if (!sig || typeof sig !== 'string') return { valid: false, reason: 'Signature absente' }
  const i = sig.indexOf(':')
  if (i === -1) return { valid: false, reason: 'Format de signature invalide (attendu algo:valeur)' }
  if (!key) return { valid: false, reason: 'Clé de signature absente' }
  const algo = sig.slice(0, i)
  const value = sig.slice(i + 1)
  const bytes = canonicalManifestBytes(manifest)
  try {
    if (algo === 'hmac-sha256') {
      const a = crypto.createHmac('sha256', key).update(bytes).digest()
      const b = Buffer.from(value, 'hex')
      return a.length === b.length && crypto.timingSafeEqual(a, b)
        ? { valid: true, reason: 'OK' } : { valid: false, reason: 'Signature invalide' }
    }
    if (algo === 'ed25519') {
      const ok = crypto.verify(null, bytes, crypto.createPublicKey(key), Buffer.from(value, 'base64'))
      return ok ? { valid: true, reason: 'OK' } : { valid: false, reason: 'Signature Ed25519 invalide' }
    }
  } catch (e) {
    return { valid: false, reason: `Erreur de vérification: ${e.message}` }
  }
  return { valid: false, reason: `Algo non supporté: ${algo}` }
}

// ── Clés de confiance (B1, revue 2026-10-08) ──────────────────────────────────
//
// La clé qui vérifie un manifeste ne doit JAMAIS être désignée par ce manifeste
// (`signKey: "env:HOME"` = clé publique devinable → signature forgeable → RCE).
// Sources de confiance, décidées par l'installation ADA, et elles seules :
//   1. <pluginsDir>/trust.json        { "keys": [ { "algo": "hmac-sha256", "secret": "…" }
//                                                | { "algo": "ed25519", "publicKey": "-----BEGIN PUBLIC KEY-----…" } ] }
//      (refusé s'il est accessible en écriture au groupe/aux autres)
//   2. ~/.ada.json → "pluginTrust": { "keys": [ … même forme … ] }

const TRUST_FILE = 'trust.json'
const TRUST_ALGOS = new Set(['hmac-sha256', 'ed25519'])

/** @param {unknown} k @returns {{algo:string,key:string}|null} */
function normalizeTrustEntry(k) {
  if (!k || typeof k !== 'object') return null
  const algo = /** @type {any} */ (k).algo
  if (!TRUST_ALGOS.has(algo)) return null
  const key = algo === 'ed25519' ? /** @type {any} */ (k).publicKey : /** @type {any} */ (k).secret
  if (typeof key !== 'string' || key.length < 8) return null
  return { algo, key }
}

/** @param {string} file @returns {unknown} */
function readTrustJson(file, { checkMode = true } = {}) {
  if (!existsSync(file)) return null
  try {
    if (checkMode && process.platform !== 'win32' && (statSync(file).mode & 0o022)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch { return null }
}

/**
 * Clés de confiance de l'installation (jamais du manifeste).
 * @param {{ pluginsDir?: string, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {Array<{algo:string,key:string}>}
 */
function loadTrustedKeys(opts = {}) {
  const env = opts.env || process.env
  const dir = opts.pluginsDir || resolvePluginsDir(env)
  const out = []
  const t = /** @type {any} */ (readTrustJson(join(dir, TRUST_FILE)))
  if (t && Array.isArray(t.keys)) for (const k of t.keys) { const n = normalizeTrustEntry(k); if (n) out.push(n) }
  const home = env.HOME || os.homedir()
  const ada = /** @type {any} */ (readTrustJson(join(home, '.ada.json'), { checkMode: false }))
  const keys = ada && ada.pluginTrust && Array.isArray(ada.pluginTrust.keys) ? ada.pluginTrust.keys : []
  for (const k of keys) { const n = normalizeTrustEntry(k); if (n) out.push(n) }
  return out
}

/**
 * Écrit <pluginsDir>/trust.json (0600). Utilisé par `ada plugins trust` et les tests.
 * @param {string} pluginsDir @param {Array<Record<string,string>>} keys
 */
function writeTrustFile(pluginsDir, keys) {
  const { mkdirSync, writeFileSync, chmodSync } = require('node:fs')
  mkdirSync(pluginsDir, { recursive: true })
  const file = join(pluginsDir, TRUST_FILE)
  // Revue v4 M6 — les autres sections (ex. `skills`, confiance des packs de skills)
  // sont préservées : la confiance plugins ne réécrit jamais celle des skills.
  const prev = /** @type {Record<string, unknown>|null} */ (readTrustJson(file, { checkMode: false }))
  const base = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}
  writeFileSync(file, JSON.stringify({ ...base, keys }, null, 2) + '\n', { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch {}
  return file
}

/**
 * Vérifie la signature d'un manifeste avec les SEULES clés de confiance.
 * Un manifeste qui désigne sa propre clé (`signKey`) est rejeté.
 * @param {Record<string, unknown>} manifest
 * @param {{ pluginsDir?: string, env?: NodeJS.ProcessEnv, keys?: Array<{algo:string,key:string}> }} [opts]
 * @returns {{ valid: boolean, reason: string, code: string }}
 */
function verifyTrustedSignature(manifest, opts = {}) {
  if (!manifest || typeof manifest !== 'object') return { valid: false, reason: 'manifeste invalide', code: 'invalid' }
  if (Object.prototype.hasOwnProperty.call(manifest, 'signKey')) {
    return { valid: false, reason: 'le manifeste désigne sa propre clé (signKey) — interdit, la clé vient de trust.json', code: 'signkey' }
  }
  const sig = manifest.signature
  if (!sig || typeof sig !== 'string') return { valid: false, reason: 'manifeste non signé', code: 'unsigned' }
  const algo = sig.slice(0, Math.max(0, sig.indexOf(':')))
  const keys = (opts.keys || loadTrustedKeys(opts)).filter(k => k.algo === algo)
  if (!keys.length) return { valid: false, reason: `aucune clé de confiance ${algo || '?'} configurée (plugins/trust.json ou ~/.ada.json pluginTrust)`, code: 'no-trust' }
  for (const k of keys) {
    if (verifyManifestSignature(manifest, k.key).valid) return { valid: true, reason: 'OK', code: 'ok' }
  }
  return { valid: false, reason: 'signature invalide pour les clés de confiance', code: 'invalid-signature' }
}

const sha256 = (/** @type {Buffer|string} */ b) => crypto.createHash('sha256').update(b).digest('hex')

/**
 * Contrôle complet d'un lot (manifeste + fichiers exécutables) AVANT installation :
 * schéma, signature de confiance, hash obligatoire de chaque fichier exécutable présent.
 * @param {Record<string, unknown>} manifest
 * @param {{ hook?: Buffer|null, worker?: Buffer|null }} files
 * @param {{ pluginsDir?: string, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {{ ok: boolean, reason: string, code: string }}
 */
function verifyPluginBundle(manifest, files, opts = {}) {
  const v = validateManifest(manifest)
  if (!v.valid) return { ok: false, reason: `manifeste invalide : ${v.errors.join('; ')}`, code: 'invalid' }
  const s = verifyTrustedSignature(manifest, opts)
  if (!s.valid) return { ok: false, reason: s.reason, code: s.code }
  for (const [kind, field] of [['hook', 'hookHash'], ['worker', 'workerHash']]) {
    const buf = /** @type {any} */ (files)[kind]
    if (buf == null) continue
    if (typeof manifest[field] !== 'string') return { ok: false, reason: `${field} manquant pour ${kind}.js`, code: 'tampered' }
    if (sha256(buf) !== manifest[field]) return { ok: false, reason: `${kind}.js ne correspond pas à ${field}`, code: 'tampered' }
  }
  return { ok: true, reason: 'OK', code: 'ok' }
}

/**
 * POINT UNIQUE de chargement d'un plugin installé (hook pre-bash, worker post-bash, cve-scan…).
 * Vérifie : nom, jail realpath (dossier, manifeste, fichier), manifest.name === dossier,
 * signature avec la clé de confiance, hash obligatoire du fichier exécuté.
 * Retourne le contenu VÉRIFIÉ (à exécuter tel quel → pas de TOCTOU entre hash et require).
 * @param {string} name
 * @param {{ kind: 'hook'|'worker', pluginsDir?: string, env?: NodeJS.ProcessEnv }} opts
 * @returns {{ ok: true, manifest: Record<string, any>, path: string, content: Buffer } | { ok: false, reason: string, code: string }}
 */
function loadVerifiedPlugin(name, opts) {
  const env = opts.env || process.env
  const dir = opts.pluginsDir || resolvePluginsDir(env)
  const kind = opts.kind
  if (kind !== 'hook' && kind !== 'worker') return { ok: false, reason: `kind inconnu: ${kind}`, code: 'invalid' }
  const pluginPath = safePluginPath(dir, name)
  if (!pluginPath || !existsSync(pluginPath)) return { ok: false, reason: 'plugin introuvable ou nom invalide', code: 'missing' }
  const file = join(pluginPath, `${kind}.js`)
  const manifestPath = join(pluginPath, 'manifest.json')
  if (!existsSync(file)) return { ok: false, reason: `${kind}.js absent`, code: 'missing' }
  if (!existsSync(manifestPath)) return { ok: false, reason: 'manifeste absent', code: 'unsigned' }
  let realDir, realFile, realManifest
  try {
    realDir = realpathSync(dir); realFile = realpathSync(file); realManifest = realpathSync(manifestPath)
  } catch { return { ok: false, reason: 'chemin non résolvable', code: 'escape' } }
  const realPlugin = join(realDir, name)
  if (dirname(realFile) !== realPlugin || dirname(realManifest) !== realPlugin) {
    return { ok: false, reason: 'symlink hors du dossier du plugin', code: 'escape' }
  }
  let manifest, content
  try {
    manifest = JSON.parse(readFileSync(realManifest, 'utf8'))
    content = readFileSync(realFile)
  } catch (e) { return { ok: false, reason: `lecture impossible: ${/** @type {Error} */ (e).message}`, code: 'invalid' } }
  if (!manifest || manifest.name !== name) return { ok: false, reason: 'manifest.name ≠ dossier du plugin', code: 'invalid' }
  const field = kind === 'hook' ? 'hookHash' : 'workerHash'
  if (!manifest.signature) return { ok: false, reason: 'manifeste non signé', code: 'unsigned' }
  const b = verifyPluginBundle(manifest, { [kind]: content }, { pluginsDir: dir, env })
  if (!b.ok) return { ok: false, reason: b.reason, code: b.code }
  if (typeof manifest[field] !== 'string') return { ok: false, reason: `${field} manquant`, code: 'tampered' }
  return { ok: true, manifest, path: realFile, content }
}

/**
 * Compile un hook vérifié depuis le contenu VÉRIFIÉ (pas de relecture disque).
 * @param {{ path: string, content: Buffer }} verified
 */
function compileVerifiedModule(verified) {
  const Module = require('node:module')
  const m = new Module(verified.path, null)
  m.filename = verified.path
  const anyModule = /** @type {any} */ (Module)
  const anyM = /** @type {any} */ (m)
  m.paths = anyModule._nodeModulePaths(dirname(verified.path))
  anyM._compile(verified.content.toString('utf8'), verified.path)
  return m.exports
}

/**
 * N6 (re-vérif 2026-10-09) — exécute le `check(cmd)` d'un hook VÉRIFIÉ dans un processus
 * enfant : environnement minimal (liste blanche + variables ADA_* non secrètes), délai
 * d'expiration, contenu vérifié passé par stdin (pas de relecture disque).
 * @param {{ path: string, content: Buffer }} verified  résultat ok de loadVerifiedPlugin
 * @param {string} cmd
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 * @returns {{ block?: boolean, warn?: boolean, reason?: string } | null}  null si rien / échec / délai dépassé
 */
function runVerifiedHook(verified, cmd, opts = {}) {
  const { spawnSync } = require('node:child_process')
  const env = opts.env || process.env
  /** @type {Record<string,string>} */
  const ada = {}
  for (const [k, v] of Object.entries(env)) if (k.startsWith('ADA_') && typeof v === 'string') ada[k] = v
  const r = spawnSync(process.execPath, [join(__dirname, 'plugin-hook-runner.js')], {
    input: JSON.stringify({ path: verified.path, content: verified.content.toString('base64'), cmd: String(cmd) }),
    env: minimalPluginEnv(env, ada),
    encoding: 'utf8',
    timeout: Math.max(100, opts.timeoutMs ?? 2000),
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
    windowsHide: true,
  })
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return null
  try {
    const line = r.stdout.trim().split('\n').pop() || 'null'
    const out = JSON.parse(line)
    return out && typeof out === 'object' ? out : null
  } catch { return null }
}

// Environnement minimal d'un plugin : liste blanche, puis filtre des secrets.
const PLUGIN_ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'SHELL',
  'NODE_ENV', 'CLAUDE_CONFIG_DIR', 'ADA_ACTIVE_PROFILE', 'SystemRoot', 'COMSPEC', 'PATHEXT']
const SECRET_ENV_RE = /(_KEY$|_KEY_|_TOKEN$|_TOKEN_|SECRET|PASSWORD|PASSWD|CREDENTIAL|_PAT$|COOKIE|PRIVATE)/i

/**
 * @param {NodeJS.ProcessEnv} env @param {Record<string,string>} [extra]
 * @returns {Record<string,string>}
 */
function minimalPluginEnv(env = process.env, extra = {}) {
  /** @type {Record<string,string>} */
  const out = {}
  for (const k of PLUGIN_ENV_ALLOW) if (typeof env[k] === 'string') out[k] = /** @type {string} */ (env[k])
  for (const [k, v] of Object.entries(extra)) if (typeof v === 'string') out[k] = v
  for (const k of Object.keys(out)) if (SECRET_ENV_RE.test(k)) delete out[k]
  return out
}

const CURRENT_SDK_VERSION = '1.0.0'
const MIN_NODE_VERSION = 22

const PLUGIN_EVENTS = [
  'git-commit', 'git-push',
  'test-js', 'test-py',
  'db-migration', 'docker-build', 'ts-build',
  'dep-install', 'cve-critical'
]

const MANIFEST_SCHEMA = {
  required: ['name', 'version', 'description'],
  optional: ['hooks', 'minSdkVersion', 'minNodeVersion', 'author', 'license', 'categories', 'tags', 'homepage', 'keywords'],
  types: {
    name:           'string',
    version:        'string',
    description:    'string',
    hooks:          'array',
    minSdkVersion:  'string',
    minNodeVersion: 'number',
    author:         'string',
    license:        'string',
    categories:     'array',
    tags:           'array',
    homepage:       'string',
    keywords:       'array',
  }
}

const LIFECYCLE_EVENTS = ['load', 'unload', 'enable', 'disable']

// ── Semver helpers ─────────────────────────────────────────────────────────────

/** @param {string} v */
function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
  if (!m) return null
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)]
}

/**
 * Compare deux versions semver sous la forme "X.Y.Z".
 * @param {string} a
 * @param {string} b
 * @returns {-1|0|1}
 */
function semverCompare(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa[i] < pb[i]) return -1
    if (pa[i] > pb[i]) return  1
  }
  return 0
}

// ── validateManifest ───────────────────────────────────────────────────────────

/**
 * Valide un manifest.json de plugin.
 * @param {Record<string, unknown>} manifest
 * @returns {{ valid: boolean, errors: string[], warnings: string[] }}
 */
function validateManifest(manifest) {
  const errors   = []
  const warnings = []

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { valid: false, errors: ['manifest doit être un objet'], warnings }
  }

  // Champs required
  for (const field of MANIFEST_SCHEMA.required) {
    if (manifest[field] === undefined || manifest[field] === null) {
      errors.push(`Champ requis manquant : "${field}"`)
    }
  }

  // name : sert de nom de dossier → contraint (anti path traversal)
  if (typeof manifest.name === 'string' && !PLUGIN_NAME_RE.test(manifest.name)) {
    errors.push(`"name" invalide : "${manifest.name}" (attendu ${PLUGIN_NAME_RE})`)
  }

  // Types des champs présents
  for (const [field, expectedType] of Object.entries(MANIFEST_SCHEMA.types)) {
    const value = manifest[field]
    if (value === undefined || value === null) continue

    if (expectedType === 'array') {
      if (!Array.isArray(value)) {
        errors.push(`"${field}" doit être un tableau, reçu ${typeof value}`)
      }
    } else if (typeof value !== expectedType) {
      errors.push(`"${field}" doit être de type ${expectedType}, reçu ${typeof value}`)
    }
  }

  // Strings non vides pour les champs required string
  for (const field of MANIFEST_SCHEMA.required) {
    const val = manifest[field]
    if (typeof val === 'string' && val.trim() === '') {
      errors.push(`"${field}" ne peut pas être une chaîne vide`)
    }
  }

  // Validation des hooks
  if (Array.isArray(manifest.hooks)) {
    const unknownHooks = manifest.hooks.filter(h => !PLUGIN_EVENTS.includes(h))
    for (const h of unknownHooks) {
      errors.push(`Hook inconnu : "${h}". Valeurs valides : ${PLUGIN_EVENTS.join(', ')}`)
    }
    if (manifest.hooks.length === 0) {
      warnings.push('Le tableau "hooks" est vide — ce plugin ne sera jamais déclenché')
    }
  }

  // Validation minSdkVersion
  if (manifest.minSdkVersion !== undefined && typeof manifest.minSdkVersion === 'string') {
    if (!parseSemver(manifest.minSdkVersion)) {
      errors.push(`"minSdkVersion" doit respecter le format semver X.Y.Z, reçu "${manifest.minSdkVersion}"`)
    } else if (semverCompare(manifest.minSdkVersion, CURRENT_SDK_VERSION) > 0) {
      warnings.push(`"minSdkVersion" (${manifest.minSdkVersion}) est supérieur à la version SDK courante (${CURRENT_SDK_VERSION})`)
    }
  }

  // Validation minNodeVersion
  if (manifest.minNodeVersion !== undefined && typeof manifest.minNodeVersion === 'number') {
    const currentMajor = parseInt(process.versions.node.split('.')[0], 10)
    if (manifest.minNodeVersion > currentMajor) {
      warnings.push(`"minNodeVersion" (${manifest.minNodeVersion}) supérieur à la version Node.js courante (${currentMajor})`)
    }
  }

  // Warnings qualitatifs
  if (typeof manifest.description === 'string' && manifest.description.trim().length < 10) {
    warnings.push('"description" trop courte (< 10 caractères) — soyez plus explicite')
  }

  if (manifest.hooks === undefined) {
    warnings.push('"hooks" non déclaré — ce plugin ne sera jamais déclenché automatiquement')
  }

  if (!manifest.license) {
    warnings.push('"license" non déclarée — ajoutez un identifiant SPDX (ex: MIT, Apache-2.0)')
  }

  return { valid: errors.length === 0, errors, warnings }
}

// ── listPlugins ────────────────────────────────────────────────────────────────

/**
 * Liste les plugins installés dans pluginsDir (défaut : resolvePluginsDir()).
 * @param {string} [pluginsDir]
 * @returns {Array<{ name: string, manifest: object|null, hasWorker: boolean, hasHook: boolean, path: string }>}
 */
function listPlugins(pluginsDir) {
  const dir = pluginsDir || resolvePluginsDir()

  if (!existsSync(dir)) return []

  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }

  const plugins = []
  for (const entry of entries) {
    const pluginPath = join(dir, entry)
    try {
      const stat = statSync(pluginPath)
      if (!stat.isDirectory()) continue
    } catch {
      continue
    }

    const manifestPath = join(pluginPath, 'manifest.json')
    let manifest = null
    if (existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      } catch {
        manifest = null
      }
    }

    plugins.push({
      name:      entry,
      manifest,
      hasWorker: existsSync(join(pluginPath, 'worker.js')),
      hasHook:   existsSync(join(pluginPath, 'hook.js')),
      path:      pluginPath,
    })
  }

  return plugins
}

// ── loadPlugin ─────────────────────────────────────────────────────────────────

/**
 * Charge et valide un plugin par nom.
 * @param {string} name
 * @param {string} [pluginsDir]
 * @returns {{ manifest: object|null, workerPath: string|null, hookPath: string|null, validation: ReturnType<typeof validateManifest> }}
 */
function loadPlugin(name, pluginsDir) {
  const dir        = pluginsDir || resolvePluginsDir()
  const pluginPath = safePluginPath(dir, name)

  if (!pluginPath || !existsSync(pluginPath)) {
    return {
      manifest:   null,
      workerPath: null,
      hookPath:   null,
      validation: { valid: false, errors: [`Plugin "${name}" introuvable dans ${dir}`], warnings: [] }
    }
  }

  const manifestPath = join(pluginPath, 'manifest.json')
  let manifest = null

  if (!existsSync(manifestPath)) {
    return {
      manifest:   null,
      workerPath: null,
      hookPath:   null,
      validation: { valid: false, errors: [`manifest.json manquant dans ${pluginPath}`], warnings: [] }
    }
  }

  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (err) {
    return {
      manifest:   null,
      workerPath: null,
      hookPath:   null,
      validation: { valid: false, errors: [`manifest.json invalide (JSON malformé) : ${err.message}`], warnings: [] }
    }
  }

  const validation = validateManifest(manifest)
  const workerPath = existsSync(join(pluginPath, 'worker.js')) ? join(pluginPath, 'worker.js') : null
  const hookPath   = existsSync(join(pluginPath, 'hook.js'))   ? join(pluginPath, 'hook.js')   : null

  return { manifest, workerPath, hookPath, validation }
}

// ── PluginBuilder ──────────────────────────────────────────────────────────────

/**
 * Builder pattern fluent pour créer des manifests de plugin.
 */
class PluginBuilder {
  /** @param {string} name */
  constructor(name) {
    this._manifest = { name }
  }

  /** @param {string} v @returns {this} */
  version(v) { this._manifest.version = v; return this }

  /** @param {string} d @returns {this} */
  description(d) { this._manifest.description = d; return this }

  /** @param {string} a @returns {this} */
  author(a) { this._manifest.author = a; return this }

  /** @param {string} l @returns {this} */
  license(l) { this._manifest.license = l; return this }

  /** @param {...string} events @returns {this} */
  hooks(...events) { this._manifest.hooks = events.flat(); return this }

  /** @param {...string} cats @returns {this} */
  categories(...cats) { this._manifest.categories = cats.flat(); return this }

  /** @param {...string} t @returns {this} */
  tags(...t) { this._manifest.tags = t.flat(); return this }

  /** @param {string} v @returns {this} */
  minSdkVersion(v) { this._manifest.minSdkVersion = v; return this }

  /** @param {number} n @returns {this} */
  minNodeVersion(n) { this._manifest.minNodeVersion = n; return this }

  /**
   * Valide et retourne le manifest final.
   * @returns {Record<string, unknown>}
   * @throws {Error} si le manifest est invalide
   */
  build() {
    const result = validateManifest(this._manifest)
    if (!result.valid) {
      throw new Error(`Manifest invalide : ${result.errors.join('; ')}`)
    }
    return { ...this._manifest }
  }
}

// ── createPlugin ───────────────────────────────────────────────────────────────

/**
 * Raccourci pour créer un manifest simple.
 * @param {string} name
 * @param {{ version?: string, description?: string, author?: string, hooks?: string[], categories?: string[] }} [opts]
 * @returns {Record<string, unknown>}
 */
function createPlugin(name, opts = {}) {
  const builder = new PluginBuilder(name)
    .version(opts.version || '1.0.0')
    .description(opts.description || '')

  if (opts.author)     builder.author(opts.author)
  if (opts.hooks)      builder.hooks(...opts.hooks)
  if (opts.categories) builder.categories(...opts.categories)

  return builder.build()
}

// ── searchPlugins ──────────────────────────────────────────────────────────────

/**
 * Recherche des plugins par nom/description et/ou catégorie.
 * @param {string} query
 * @param {{ category?: string, tag?: string, pluginsDir?: string }} [opts]
 * @returns {Array<{ name: string, manifest: object }>}
 */
function searchPlugins(query, opts = {}) {
  const plugins = listPlugins(opts.pluginsDir)
  const q = (query || '').toLowerCase()

  return plugins
    .filter(p => p.manifest !== null)
    .filter(p => {
      if (opts.category) {
        const cats = Array.isArray(p.manifest.categories) ? p.manifest.categories : []
        if (!cats.includes(opts.category)) return false
      }
      if (opts.tag) {
        const tags = Array.isArray(p.manifest.tags) ? p.manifest.tags : []
        if (!tags.includes(opts.tag)) return false
      }
      if (q === '') return true
      const inName = (p.name || '').toLowerCase().includes(q)
      const inDesc = (p.manifest.description || '').toLowerCase().includes(q)
      return inName || inDesc
    })
    .map(p => ({ name: p.name, manifest: p.manifest }))
}

// ── getPluginsByCategory ───────────────────────────────────────────────────────

/**
 * Retourne les plugins dont le manifest contient la catégorie donnée.
 * @param {string} category
 * @param {string} [pluginsDir]
 * @returns {Array<{ name: string, manifest: object }>}
 */
function getPluginsByCategory(category, pluginsDir) {
  return searchPlugins('', { category, pluginsDir })
}

// ── Exports ────────────────────────────────────────────────────────────────────

module.exports = {
  PLUGIN_NAME_RE,
  isValidPluginName,
  resolvePluginsDir,
  safePluginPath,
  canonicalManifestBytes,
  signManifest,
  verifyManifestSignature,
  loadTrustedKeys,
  writeTrustFile,
  normalizeTrustEntry,
  readTrustJson,
  TRUST_FILE,
  verifyTrustedSignature,
  verifyPluginBundle,
  loadVerifiedPlugin,
  compileVerifiedModule,
  runVerifiedHook,
  minimalPluginEnv,
  validateManifest,
  listPlugins,
  loadPlugin,
  semverCompare,
  createPlugin,
  searchPlugins,
  getPluginsByCategory,
  PluginBuilder,
  PLUGIN_EVENTS,
  LIFECYCLE_EVENTS,
  MANIFEST_SCHEMA,
  CURRENT_SDK_VERSION,
}
