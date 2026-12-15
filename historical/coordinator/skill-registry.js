'use strict'
/**
 * coordinator/skill-registry.js — Skills ADA : catalogue local + marketplace de packs signés.
 *
 * Catalogue (lecture) :
 *   - skills embarqués : `.claude/skills/<nom>/skill.json` (distribués avec ADA) ;
 *   - packs installés  : `<profil>/skills/<id>/` (skill.json + SKILL.md), suivis dans
 *     `<profil>/skills-installed.json`. `<profil>/skills/` est le dossier que Claude Code
 *     parcourt pour découvrir les skills (chargement paresseux de SKILL.md) et que
 *     l'installeur synchronise par checksum sans toucher aux fichiers hors manifeste.
 *
 * Marketplace (reconstruite 2026-10-09, contre-analyse E21) — modèle « licence
 * perpétuelle » : des packs vendus ou réservés hors produit, publiés par un éditeur
 * qui signe son index. AUCUN paiement ni licensing dans le produit.
 *   - sources : `~/.ada.json` → `skills.sources[]`
 *       { "name": "acme", "url": "https://packs.acme.dev/index.json" }
 *       { "name": "agence", "github": "owner/repo", "tag": "v1" }   (API Releases + ADA_GITHUB_TOKEN)
 *     `skills.allowedHosts[]` étend l'allowlist. raw.githubusercontent.com est refusé.
 *   - réseau : HTTPS seul, allowlist d'hôtes, garde SSRF de webhook.js (URL de départ,
 *     chaque redirection, IP résolue à la connexion = anti DNS-rebinding), Authorization
 *     jamais transmis à un autre hôte, tailles bornées.
 *   - confiance (revue v4 M6) : index.json signé Ed25519. Clé ÉPINGLÉE par source
 *     (`skills.sources[].publicKey`, PEM) sinon section `skills` de
 *     `<profil>/plugins/trust.json` (`ada skill trust --pub`) — SÉPARÉE de la confiance
 *     des plugins. Un pack installé n'est mis à jour que depuis sa source d'origine et
 *     par la même clé (empreinte enregistrée) ; un id présent dans plusieurs sources
 *     exige `--source` à la première installation.
 *   - intégrité : sha256 de l'archive pris dans l'index SIGNÉ ; extraction tar en JS
 *     (skill-pack.js) avec garde zip-slip, écriture dans un dossier de staging puis bascule.
 */

const crypto = require('node:crypto')
const fs     = require('node:fs')
const http   = require('node:http')
const https  = require('node:https')
const os     = require('node:os')
const path   = require('node:path')

const { isSafeFilename } = require('./path-validator')
const { isPrivateHost, makeSafeLookup } = require('./webhook')
const { resolvePluginsDir, semverCompare, normalizeTrustEntry, readTrustJson, TRUST_FILE } = require('./plugin-sdk.js')
const pack = require('./skill-pack.js')

// Répertoire de skills locaux embarqués (distribués avec ADA)
const LOCAL_SKILLS_DIR = path.join(__dirname, '..', 'skills')

const REGISTRY_FILE = 'skills-installed.json'
const LOCK_FILE = '.ada-skills.lock'
const DEFAULT_GITHUB_API = 'https://api.github.com'
const GITHUB_ASSET_HOSTS = ['objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com']
const FORBIDDEN_HOSTS = new Set(['raw.githubusercontent.com', 'gist.githubusercontent.com'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MAX_INDEX_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5
const SOURCE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const ORPHAN_MAX_AGE_MS = 10 * 60 * 1000
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/

// ── Contexte (profil, config, trust) ─────────────────────────────────────────

/**
 * @typedef {{ profileDir?: string, adaConfig?: Record<string, any>, env?: NodeJS.ProcessEnv,
 *             resolver?: Function, timeoutMs?: number, totalTimeoutMs?: number, allowLoopback?: boolean,
 *             now?: () => Date }} RegistryOpts
 * @typedef {{ profileDir: string, skillsDir: string, registryPath: string, pluginsDir: string,
 *             env: NodeJS.ProcessEnv, adaConfig: Record<string, any>, resolver?: Function,
 *             timeoutMs: number, totalTimeoutMs: number, allowLoopback: boolean, now: () => Date }} Ctx
 */

/** @param {NodeJS.ProcessEnv} env */
function homeOf(env) { return env.HOME || os.homedir() }

/** @param {NodeJS.ProcessEnv} env @returns {Record<string, any>} */
function readAdaConfig(env) {
  const p = env.ADA_CONFIG_PATH || path.join(homeOf(env), '.ada.json')
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return {} }
}

/** @param {RegistryOpts} [opts] @returns {Ctx} */
function context(opts = {}) {
  const env = opts.env || process.env
  const profileDir = path.resolve(opts.profileDir || require('./lib/profile-dir.js').profileDir({ env: env, from: __dirname }))
  return {
    profileDir,
    skillsDir: path.join(profileDir, 'skills'),
    registryPath: path.join(profileDir, REGISTRY_FILE),
    pluginsDir: resolvePluginsDir({ ...env, CLAUDE_CONFIG_DIR: profileDir }),
    env,
    adaConfig: opts.adaConfig || readAdaConfig(env),
    resolver: opts.resolver,
    timeoutMs: opts.timeoutMs || 15000,
    // Revue v4 m4 — délai TOTAL d'une requête (le timeout de socket ne borne que l'inactivité).
    totalTimeoutMs: opts.totalTimeoutMs || 120000,
    allowLoopback: opts.allowLoopback === true,
    now: opts.now || (() => new Date()),
  }
}

/**
 * Revue v4 M6 — clés de confiance des SKILLS : section `skills` de
 * `<profil>/plugins/trust.json` (0600). La confiance des plugins (`keys`,
 * `~/.ada.json pluginTrust`) n'est PAS reprise.
 * @param {Ctx} ctx @returns {Array<{ algo: string, key: string }>}
 */
function trustedKeys(ctx) {
  const t = /** @type {{ skills?: { keys?: unknown[] } }|null} */ (readTrustJson(path.join(ctx.pluginsDir, TRUST_FILE)))
  const keys = t && t.skills && Array.isArray(t.skills.keys) ? t.skills.keys : []
  return keys.map((k) => normalizeTrustEntry(k)).filter((k) => k && k.algo === 'ed25519').map((k) => /** @type {{ algo: string, key: string }} */ (k))
}

/**
 * Inventaire v4 m-43 — empreintes de clés RÉVOQUÉES (section `skills.revoked[]` de
 * trust.json) : refusées même épinglées sur une source ou encore listées en confiance.
 * @param {Ctx} ctx @returns {Set<string>}
 */
function revokedFingerprints(ctx) {
  const t = /** @type {{ skills?: { revoked?: unknown[] } }|null} */ (readTrustJson(path.join(ctx.pluginsDir, TRUST_FILE)))
  const list = t && t.skills && Array.isArray(t.skills.revoked) ? t.skills.revoked : []
  return new Set(list.filter((x) => typeof x === 'string' && /^[0-9a-f]{16}$/.test(x)))
}

/**
 * `ada skill trust --revoke <empreinte>` : révoque une clé d'éditeur (ajoutée à
 * `skills.revoked` ; tout index qu'elle signe est refusé avec le code `revoked`).
 * @param {string} fingerprint @param {RegistryOpts} [opts]
 */
function revokeSkillKey(fingerprint, opts = {}) {
  const ctx = context(opts)
  const fp = String(fingerprint || '').toLowerCase()
  if (!/^[0-9a-f]{16}$/.test(fp)) throw new pack.SkillPackError('bad-key', 'empreinte attendue : 16 caractères hexadécimaux (ada skill search affiche « clé … »)')
  const file = path.join(ctx.pluginsDir, TRUST_FILE)
  const prev = /** @type {Record<string, any>|null} */ (readTrustJson(file, { checkMode: false }))
  const base = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}
  const skills = base.skills || {}
  // La clé reste listée : la signature se vérifie encore, puis le refus est explicite (`revoked`)
  // au lieu d'un `no-trust` ambigu.
  const keys = Array.isArray(skills.keys) ? skills.keys : []
  const revoked = [...new Set([...(Array.isArray(skills.revoked) ? skills.revoked : []), fp])].sort()
  fs.mkdirSync(ctx.pluginsDir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ ...base, skills: { ...skills, keys, revoked } }, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch {}
  return { file, keyFingerprint: fp, revoked: revoked.length }
}

/**
 * `ada skill trust --pub <pem>` : ajoute une clé publique Ed25519 d'éditeur à la
 * section `skills` de trust.json (les clés de plugins sont préservées).
 * @param {string} publicKeyPem @param {RegistryOpts} [opts]
 * @returns {{ file: string, keyFingerprint: string, count: number }}
 */
function trustSkillKey(publicKeyPem, opts = {}) {
  const ctx = context(opts)
  const pem = String(publicKeyPem || '')
  if (/PRIVATE KEY/.test(pem)) throw new pack.SkillPackError('bad-key', 'fournir la clé PUBLIQUE de l’éditeur, pas la clé privée')
  let k
  try { k = crypto.createPublicKey(pem) } catch (e) { throw new pack.SkillPackError('bad-key', `clé publique invalide : ${e instanceof Error ? e.message : String(e)}`) }
  if (k.asymmetricKeyType !== 'ed25519') throw new pack.SkillPackError('bad-key', 'clé publique Ed25519 requise')
  const file = path.join(ctx.pluginsDir, TRUST_FILE)
  const prev = /** @type {Record<string, any>|null} */ (readTrustJson(file, { checkMode: false }))
  const base = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}
  const fp = pack.keyFingerprint(pem)
  const current = Array.isArray(base.skills && base.skills.keys) ? base.skills.keys : []
  const keys = current.filter((/** @type {any} */ e) => { try { return pack.keyFingerprint(e.publicKey) !== fp } catch { return false } })
  keys.push({ algo: 'ed25519', publicKey: pem })
  fs.mkdirSync(ctx.pluginsDir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ ...base, skills: { ...(base.skills || {}), keys } }, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch {}
  return { file, keyFingerprint: fp, count: keys.length }
}

// ── Registre des packs installés ─────────────────────────────────────────────

/**
 * @typedef {{ id: string, version: string, description: string, tags: string[], agent?: string,
 *             source: string, sourceRef: string, sha256: string, keyFingerprint: string,
 *             installedAt: string, files: string[], fileHashes?: Record<string, string> }} InstalledEntry
 * @typedef {Record<string, { indexVersion?: number, keyFingerprint?: string }>} SourcesState
 */

/** Revue v4 m2 — état par source (indexVersion maximale vue) dans skills-installed.json. @param {Ctx} ctx @returns {SourcesState} */
function readSourcesState(ctx) {
  try {
    const raw = JSON.parse(fs.readFileSync(ctx.registryPath, 'utf8'))
    return raw && raw.sources && typeof raw.sources === 'object' ? raw.sources : {}
  } catch { return {} }
}

/** @param {Ctx} ctx @returns {Record<string, InstalledEntry>} */
function readRegistry(ctx) {
  try {
    const raw = JSON.parse(fs.readFileSync(ctx.registryPath, 'utf8'))
    const skills = raw && typeof raw.skills === 'object' && raw.skills ? raw.skills : {}
    /** @type {Record<string, InstalledEntry>} */
    const out = {}
    for (const [id, e] of Object.entries(skills)) if (pack.isValidSkillId(id) && e && typeof e === 'object') out[id] = /** @type {InstalledEntry} */ (e)
    return out
  } catch { return {} }
}

/** @param {Ctx} ctx @param {Record<string, InstalledEntry>} skills */
function writeRegistry(ctx, skills, sources = readSourcesState(ctx)) {
  fs.mkdirSync(ctx.profileDir, { recursive: true })
  const tmp = `${ctx.registryPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ schema: 1, skills, sources }, null, 2) + '\n', { mode: 0o644 })
  fs.renameSync(tmp, ctx.registryPath)
}

/**
 * Verrou inter-processus (CLI ↔ Control Server) autour des mutations.
 * @template T @param {Ctx} ctx @param {() => Promise<T>} fn @returns {Promise<T>}
 */
async function withLock(ctx, fn) {
  fs.mkdirSync(ctx.skillsDir, { recursive: true })
  const lock = path.join(ctx.skillsDir, LOCK_FILE)
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
      break
    } catch (e) {
      // Revue v4 m1 — seule une contention (EEXIST) se réessaie ; EACCES/ENOSPC/…
      // remontent (avant : statSync levait ⇒ « stale » ⇒ boucle infinie à 100 % CPU).
      if (!e || /** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') throw e
      if (attempt > 50) throw new pack.SkillPackError('busy', 'une autre opération sur les skills est en cours')
      const stale = (() => { try { return Date.now() - fs.statSync(lock).mtimeMs > 10 * 60 * 1000 } catch { return true } })()
      if (stale) { try { fs.unlinkSync(lock) } catch {} continue }
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  try {
    sweepOrphans(ctx)
    return await fn()
  } finally { try { fs.unlinkSync(lock) } catch {} }
}

/**
 * Revue v4 m5 — staging/corbeille orphelins (crash entre deux renommages) de plus
 * de 10 min : supprimés sous verrou. Best-effort.
 * @param {Ctx} ctx
 */
function sweepOrphans(ctx) {
  let names = []
  try { names = fs.readdirSync(ctx.skillsDir) } catch { return }
  for (const n of names) {
    if (!/^\.ada-(staging|trash)-/.test(n)) continue
    try {
      if (Date.now() - fs.lstatSync(path.join(ctx.skillsDir, n)).mtimeMs > ORPHAN_MAX_AGE_MS) removeChildDir(ctx.skillsDir, n)
    } catch {}
  }
}

/**
 * Supprime un enfant DIRECT de skillsDir (dossier de pack, staging ou corbeille).
 * Jamais un chemin arbitraire : nom contraint + parent réel vérifié.
 * @param {string} skillsDir @param {string} name
 */
function removeChildDir(skillsDir, name) {
  if (!pack.isValidSkillId(name) && !/^\.ada-(staging|trash)-[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error(`nom de dossier refusé : ${name}`)
  const target = path.join(skillsDir, name)
  let st
  try { st = fs.lstatSync(target) } catch { return }
  if (st.isSymbolicLink()) { fs.unlinkSync(target); return }
  if (fs.realpathSync(path.dirname(target)) !== fs.realpathSync(skillsDir)) throw new Error(`dossier hors de ${skillsDir} : ${name}`)
  fs.rmSync(target, { recursive: true, force: true })
}

// ── Sources ───────────────────────────────────────────────────────────────────

/**
 * @typedef {{ name: string, type: 'index', url: string, allowedHosts: Set<string>, publicKey: string|null }
 *          | { name: string, type: 'github', repo: string, tag: string|null, apiBase: string,
 *              tokenEnv: string, allowedHosts: Set<string>, publicKey: string|null }} Source
 */

/**
 * Revue v4 m7 — bouclage/HTTP réservé aux tests : option `allowLoopback` (injection
 * directe) ou `ADA_SKILLS_ALLOW_LOOPBACK=1` AVEC `NODE_ENV=test` (jamais une seule
 * variable héritée en production).
 * @param {Ctx} ctx
 */
function loopbackAllowed(ctx) {
  return ctx.allowLoopback === true || (ctx.env.ADA_SKILLS_ALLOW_LOOPBACK === '1' && ctx.env.NODE_ENV === 'test')
}

/** @param {string} host */
function normHost(host) { return String(host || '').toLowerCase().replace(/^\[|\]$/g, '') }

/**
 * Valide une URL de source/redirection : schéma, hôte interdit, SSRF statique.
 * @param {Ctx} ctx @param {string} raw @returns {URL}
 */
function checkUrl(ctx, raw) {
  let u
  try { u = new URL(raw) } catch { throw new pack.SkillPackError('url-invalid', `URL invalide : ${raw}`) }
  const host = normHost(u.hostname)
  const loop = loopbackAllowed(ctx) && LOOPBACK_HOSTS.has(host)
  if (u.protocol !== 'https:' && !(loop && u.protocol === 'http:')) throw new pack.SkillPackError('insecure', `HTTPS obligatoire : ${raw}`)
  if (u.username || u.password) throw new pack.SkillPackError('url-invalid', 'identifiants dans l’URL interdits')
  if (FORBIDDEN_HOSTS.has(host)) throw new pack.SkillPackError('host-forbidden', `${host} interdit (utiliser un index signé hébergé ou l’API Releases)`)
  if (!loop && isPrivateHost(host)) throw new pack.SkillPackError('ssrf', `adresse privée ou interne bloquée (SSRF) : ${host}`)
  return u
}

/**
 * Normalise `skills.sources[]`. Une source invalide est signalée, pas fatale.
 * @param {Ctx} ctx @returns {{ sources: Source[], errors: Array<{ source: string, code: string, reason: string }> }}
 */
function loadSources(ctx) {
  const cfg = (ctx.adaConfig && ctx.adaConfig.skills) || {}
  const extra = Array.isArray(cfg.allowedHosts) ? cfg.allowedHosts.filter((/** @type {unknown} */ h) => typeof h === 'string').map(normHost) : []
  /** @type {Source[]} */
  const sources = []
  const errors = []
  const list = Array.isArray(cfg.sources) ? cfg.sources : []
  for (const [i, s] of list.entries()) {
    const name = s && typeof s.name === 'string' ? s.name : `#${i}`
    try {
      if (!SOURCE_NAME_RE.test(name)) throw new pack.SkillPackError('source-invalid', 'name requis (a-z0-9_-)')
      if (sources.some((x) => x.name === name)) throw new pack.SkillPackError('source-invalid', 'nom de source en double')
      const own = Array.isArray(s.allowedHosts) ? s.allowedHosts.filter((/** @type {unknown} */ h) => typeof h === 'string').map(normHost) : []
      // Revue v4 M6 — clé publique épinglée pour CETTE source (seule clé acceptée).
      let publicKey = null
      if (s.publicKey !== undefined) {
        let k = null
        try { k = crypto.createPublicKey(String(s.publicKey)) } catch {}
        if (!k || k.asymmetricKeyType !== 'ed25519' || /PRIVATE KEY/.test(String(s.publicKey))) throw new pack.SkillPackError('source-invalid', 'publicKey doit être une clé publique Ed25519 PEM')
        publicKey = String(s.publicKey)
      }
      if (typeof s.url === 'string') {
        const u = checkUrl(ctx, s.url)
        sources.push({ name, type: 'index', url: u.href, allowedHosts: new Set([normHost(u.hostname), ...own, ...extra]), publicKey })
      } else if (typeof s.github === 'string') {
        if (!REPO_RE.test(s.github) || s.github.includes('..')) throw new pack.SkillPackError('source-invalid', 'github doit être « owner/repo »')
        const apiBase = String(s.apiBase || ctx.env.ADA_GITHUB_API || DEFAULT_GITHUB_API).replace(/\/+$/, '')
        const api = checkUrl(ctx, apiBase)
        const tag = s.tag == null ? null : String(s.tag)
        if (tag !== null && !/^[A-Za-z0-9._-]{1,100}$/.test(tag)) throw new pack.SkillPackError('source-invalid', 'tag invalide')
        const tokenEnv = typeof s.tokenEnv === 'string' && /^[A-Z_][A-Z0-9_]{0,63}$/.test(s.tokenEnv) ? s.tokenEnv : 'ADA_GITHUB_TOKEN'
        sources.push({ name, type: 'github', repo: s.github, tag, apiBase, tokenEnv, allowedHosts: new Set([normHost(api.hostname), ...GITHUB_ASSET_HOSTS, ...own, ...extra]), publicKey })
      } else {
        throw new pack.SkillPackError('source-invalid', 'url ou github requis')
      }
    } catch (e) {
      errors.push({ source: name, code: e instanceof pack.SkillPackError ? e.code : 'source-invalid', reason: e instanceof Error ? e.message : String(e) })
    }
  }
  return { sources, errors }
}

// ── Téléchargement durci ─────────────────────────────────────────────────────

/**
 * GET avec allowlist d'hôtes, garde SSRF à chaque saut et à la résolution DNS,
 * Authorization limité à l'hôte d'origine, taille bornée.
 * @param {Ctx} ctx @param {string} url
 * @param {{ allowedHosts: Set<string>, headers?: Record<string, string>, maxBytes: number, authHost?: string }} o
 * @param {number} [hops]
 * @returns {Promise<Buffer>}
 */
function secureGet(ctx, url, o, hops = 0) {
  return new Promise((resolve, reject) => {
    let u
    try { u = checkUrl(ctx, url) } catch (e) { reject(e); return }
    const host = normHost(u.hostname)
    if (!o.allowedHosts.has(host)) { reject(new pack.SkillPackError('host-not-allowed', `hôte hors allowlist : ${host}`)); return }
    const loop = loopbackAllowed(ctx) && LOOPBACK_HOSTS.has(host)
    /** @type {Record<string, string>} */
    const headers = { 'user-agent': 'ada-skills', ...(o.headers || {}) }
    if (o.authHost && host !== o.authHost) delete headers.authorization
    const lib = u.protocol === 'https:' ? https : http
    /** @type {import('node:https').RequestOptions} */
    const reqOpts = { method: 'GET', headers, timeout: ctx.timeoutMs }
    if (!loop) reqOpts.lookup = /** @type {import('node:net').LookupFunction} */ (makeSafeLookup(ctx.resolver))
    // Revue v4 m4 — délai TOTAL (un serveur qui distille 1 octet / 14 s ne bloque plus l'installation).
    const total = setTimeout(() => req.destroy(new pack.SkillPackError('network', `délai total dépassé pour ${host} (${ctx.totalTimeoutMs} ms)`)), ctx.totalTimeoutMs)
    if (total.unref) total.unref()
    const settle = (/** @type {(v: any) => void} */ fn) => (/** @type {any} */ v) => { clearTimeout(total); fn(v) }
    resolve = settle(resolve)
    reject = settle(reject)
    const req = lib.request(u, reqOpts, (res) => {
      const status = res.statusCode || 0
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume()
        if (hops >= MAX_REDIRECTS) { reject(new pack.SkillPackError('network', 'trop de redirections')); return }
        let next
        try { next = new URL(res.headers.location, u).href } catch { reject(new pack.SkillPackError('url-invalid', 'redirection invalide')); return }
        resolve(secureGet(ctx, next, o, hops + 1))
        return
      }
      if (status !== 200) { res.resume(); reject(new pack.SkillPackError('network', `HTTP ${status} pour ${u.origin}${u.pathname}`)); return }
      const declared = Number(res.headers['content-length'] || 0)
      if (declared > o.maxBytes) { res.destroy(); reject(new pack.SkillPackError('too-large', `réponse trop volumineuse (${declared} o)`)); return }
      /** @type {Buffer[]} */
      const chunks = []
      let size = 0
      res.on('data', (/** @type {Buffer} */ c) => {
        size += c.length
        if (size > o.maxBytes) { res.destroy(); reject(new pack.SkillPackError('too-large', 'réponse trop volumineuse')); return }
        chunks.push(c)
      })
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', (e) => reject(e instanceof pack.SkillPackError ? e : new pack.SkillPackError('network', `${host} : ${e.message}`)))
    })
    req.on('timeout', () => req.destroy(new pack.SkillPackError('network', `délai dépassé pour ${host}`)))
    req.on('error', (e) => reject(e instanceof pack.SkillPackError ? e
      : /SSRF/.test(e.message) ? new pack.SkillPackError('ssrf', `IP résolue privée bloquée pour ${host} (SSRF / DNS rebinding)`)
      : new pack.SkillPackError('network', `${host} : ${e.message}`)))
    req.end()
  })
}

/**
 * @typedef {{ source: Source, index: import('./skill-pack.js').SkillIndex, keyFingerprint: string,
 *             assets?: Map<string, number> }} FetchedIndex
 */

/** @param {Ctx} ctx @param {Source & { type: 'github' }} s @param {string} accept */
function githubHeaders(ctx, s, accept) {
  const token = ctx.env[s.tokenEnv]
  if (!token) throw new pack.SkillPackError('no-token', `${s.tokenEnv} requis pour la source GitHub « ${s.name} »`)
  return { authorization: `Bearer ${token}`, accept, 'x-github-api-version': '2022-11-28' }
}

/**
 * Récupère ET vérifie l'index d'une source. Throw SkillPackError si refus.
 * @param {Ctx} ctx @param {Source} s @returns {Promise<FetchedIndex>}
 */
async function fetchIndex(ctx, s) {
  let raw
  /** @type {Map<string, number>|undefined} */
  let assets
  if (s.type === 'index') {
    raw = await secureGet(ctx, s.url, { allowedHosts: s.allowedHosts, maxBytes: MAX_INDEX_BYTES, headers: { accept: 'application/json' } })
  } else {
    const authHost = normHost(new URL(s.apiBase).hostname)
    const relPath = s.tag ? `releases/tags/${encodeURIComponent(s.tag)}` : 'releases/latest'
    const relBuf = await secureGet(ctx, `${s.apiBase}/repos/${s.repo}/${relPath}`, {
      allowedHosts: s.allowedHosts, maxBytes: MAX_INDEX_BYTES, authHost, headers: githubHeaders(ctx, s, 'application/vnd.github+json'),
    })
    let rel
    try { rel = JSON.parse(relBuf.toString('utf8')) } catch { throw new pack.SkillPackError('index-invalid', 'réponse Releases illisible') }
    assets = new Map()
    for (const a of Array.isArray(rel && rel.assets) ? rel.assets : []) {
      if (a && typeof a.name === 'string' && Number.isSafeInteger(a.id)) assets.set(a.name, a.id)
    }
    const indexId = assets.get('index.json')
    if (!indexId) throw new pack.SkillPackError('index-invalid', `asset index.json absent de la release (${s.repo})`)
    raw = await secureGet(ctx, `${s.apiBase}/repos/${s.repo}/releases/assets/${indexId}`, {
      allowedHosts: s.allowedHosts, maxBytes: MAX_INDEX_BYTES, authHost, headers: githubHeaders(ctx, s, 'application/octet-stream'),
    })
  }
  let index
  try { index = JSON.parse(raw.toString('utf8')) } catch { throw new pack.SkillPackError('index-invalid', 'index.json n’est pas un JSON valide') }
  // Revue v4 M6 — clé épinglée de la source si déclarée, sinon confiance `skills`.
  const keys = s.publicKey ? [{ algo: 'ed25519', key: s.publicKey }] : trustedKeys(ctx)
  const v = pack.verifyIndex(index, keys)
  if (!v.ok) throw new pack.SkillPackError(v.code, `source « ${s.name} » : ${v.reason}`)
  if (revokedFingerprints(ctx).has(v.keyFingerprint)) {
    throw new pack.SkillPackError('revoked', `source « ${s.name} » : index signé par une clé révoquée (${v.keyFingerprint})`)
  }
  // Revue v4 m2 — index expiré (gel) ou rejoué (indexVersion inférieure à la dernière vue).
  if (typeof index.expiresAt === 'string' && Date.parse(index.expiresAt) <= ctx.now().getTime()) {
    throw new pack.SkillPackError('index-expired', `source « ${s.name} » : index expiré depuis ${index.expiresAt} (serveur figé ou rejeu)`)
  }
  // État indexé par l'EMPLACEMENT de l'index (sourceRef) : changer l'URL d'une source repart de zéro.
  const seen = readSourcesState(ctx)[sourceRef(s)]
  if (seen && Number.isSafeInteger(seen.indexVersion) && (!Number.isSafeInteger(index.indexVersion) || index.indexVersion < Number(seen.indexVersion))) {
    throw new pack.SkillPackError('index-rollback', `source « ${s.name} » : indexVersion ${index.indexVersion ?? 'absente'} < ${seen.indexVersion} déjà vue (index rejoué)`)
  }
  return { source: s, index, keyFingerprint: v.keyFingerprint, assets }
}

/**
 * @param {Ctx} ctx @param {FetchedIndex} f @param {import('./skill-pack.js').PackEntry} entry
 * @returns {Promise<Buffer>}
 */
async function fetchArchive(ctx, f, entry) {
  const s = f.source
  const o = { allowedHosts: s.allowedHosts, maxBytes: pack.LIMITS.maxArchiveBytes }
  if (s.type === 'index') return secureGet(ctx, new URL(entry.archive, s.url).href, o)
  const id = f.assets && f.assets.get(entry.archive)
  if (!id) throw new pack.SkillPackError('not-found', `asset ${entry.archive} absent de la release`)
  return secureGet(ctx, `${s.apiBase}/repos/${s.repo}/releases/assets/${id}`, {
    ...o, authHost: normHost(new URL(s.apiBase).hostname), headers: githubHeaders(ctx, s, 'application/octet-stream'),
  })
}

/** @param {Source} s */
function sourceRef(s) { return s.type === 'index' ? s.url : `github:${s.repo}@${s.tag || 'latest'}` }

/** @param {unknown} e */
function failure(e) {
  if (e instanceof pack.SkillPackError) return { ok: /** @type {false} */ (false), code: e.code, reason: e.message }
  return { ok: /** @type {false} */ (false), code: 'error', reason: e instanceof Error ? e.message : String(e) }
}

/**
 * Indexes vérifiés de toutes les sources (ou d'une seule).
 * @param {Ctx} ctx @param {string} [only]
 */
async function fetchAll(ctx, only) {
  const { sources, errors } = loadSources(ctx)
  /** @type {FetchedIndex[]} */
  const fetched = []
  const errs = only ? errors.filter((e) => e.source === only) : [...errors]
  const selected = only ? sources.filter((s) => s.name === only) : sources
  if (only && !selected.length && !errs.length) errs.push({ source: only, code: 'source-missing', reason: `source « ${only} » absente de ~/.ada.json skills.sources` })
  for (const s of selected) {
    try { fetched.push(await fetchIndex(ctx, s)) } catch (e) { const f = failure(e); errs.push({ source: s.name, code: f.code, reason: f.reason }) }
  }
  return { fetched, errors: errs, sources: selected }
}

// ── Catalogue local (embarqués + installés) ──────────────────────────────────

/**
 * Skills embarqués (`.claude/skills/<nom>/skill.json`), hors packs installés.
 * @param {RegistryOpts} [opts] @returns {object[]}
 */
function loadLocalSkills(opts = {}) {
  if (!fs.existsSync(LOCAL_SKILLS_DIR)) return []
  const installed = new Set(Object.keys(readRegistry(context(opts))))
  // À l'exécution, LOCAL_SKILLS_DIR EST <profil>/skills : exclure aussi ses packs installés.
  try {
    const sib = JSON.parse(fs.readFileSync(path.join(LOCAL_SKILLS_DIR, '..', REGISTRY_FILE), 'utf8'))
    for (const id of Object.keys((sib && sib.skills) || {})) installed.add(id)
  } catch {}
  const skills = []
  try {
    for (const entry of fs.readdirSync(LOCAL_SKILLS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isSafeFilename(entry.name) || entry.name.startsWith('.') || installed.has(entry.name)) continue
      const manifestPath = path.join(LOCAL_SKILLS_DIR, entry.name, 'skill.json')
      if (!fs.existsSync(manifestPath)) continue
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        skills.push({ ...manifest, _local: true, _localPath: path.join(LOCAL_SKILLS_DIR, entry.name) })
      } catch {}
    }
  } catch {}
  return skills
}

/**
 * Packs installés, avec l'état de résolution : `resolved` = le dossier existe et
 * SKILL.md (frontmatter name = id) est découvrable par Claude Code.
 * @param {RegistryOpts} [opts]
 */
function loadInstalledSkills(opts = {}) {
  const ctx = context(opts)
  return Object.values(readRegistry(ctx)).map((e) => {
    const dir = path.join(ctx.skillsDir, e.id)
    let resolved = false
    try {
      const fm = pack.parseFrontmatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'))
      resolved = fm.name === e.id && fs.existsSync(path.join(dir, 'skill.json'))
    } catch {}
    // Revue v4 m3 — contenu re-vérifié (sha256 par fichier) : une modification locale
    // n'est plus présentée comme « verified ». Entrée antérieure sans empreintes : « unchecked ».
    const modifiedFiles = []
    let status = 'unchecked'
    if (e.fileHashes && typeof e.fileHashes === 'object') {
      for (const [rel, h] of Object.entries(e.fileHashes)) {
        const v = pack.validateEntryPath(rel)
        let cur = null
        try { if (v.ok) cur = pack.sha256(fs.readFileSync(path.join(dir, ...v.path.split('/')))) } catch {}
        if (cur !== h) modifiedFiles.push(rel)
      }
      status = modifiedFiles.length ? 'modified' : 'verified'
    }
    return {
      name: e.id, id: e.id, version: e.version, description: e.description, tags: e.tags || [],
      ...(e.agent ? { agent: e.agent } : {}),
      source: e.source, sourceRef: e.sourceRef, sha256: e.sha256, installedAt: e.installedAt,
      signature: { status, algo: 'ed25519', keyFingerprint: e.keyFingerprint },
      ...(modifiedFiles.length ? { modifiedFiles: modifiedFiles.sort() } : {}),
      resolved, entry: path.join(dir, 'SKILL.md'),
      _installed: true, _localPath: dir,
    }
  })
}

/** @param {object} s @param {string} q */
function matches(s, q) {
  const x = /** @type {Record<string, unknown>} */ (s)
  return String(x.name || x.id || '').toLowerCase().includes(q) ||
    String(x.description || '').toLowerCase().includes(q) ||
    (Array.isArray(x.tags) && x.tags.some((t) => String(t).toLowerCase().includes(q)))
}

/**
 * Catalogue local (embarqués + installés), filtré par nom / description / tag.
 * @param {string} [query] @param {RegistryOpts} [opts] @returns {Promise<object[]>}
 */
async function searchSkills(query = '', opts = {}) {
  const all = [...loadLocalSkills(opts), ...loadInstalledSkills(opts)]
  if (!query) return all
  const q = query.toLowerCase()
  return all.filter((s) => matches(s, q))
}

/**
 * Détail d'un skill (embarqué ou installé).
 * @param {string} skillName @param {RegistryOpts} [opts] @returns {Promise<object|null>}
 */
async function getSkillInfo(skillName, opts = {}) {
  if (!isSafeFilename(skillName)) return null
  const all = await searchSkills('', opts)
  return all.find((s) => /** @type {{ name?: string }} */ (s).name === skillName) || null
}

// ── Marketplace : recherche ──────────────────────────────────────────────────

/**
 * Recherche dans les index signés des sources configurées.
 * @param {string} [query] @param {RegistryOpts} [opts]
 */
async function searchPacks(query = '', opts = {}) {
  const ctx = context(opts)
  const { fetched, errors } = await fetchAll(ctx)
  const installed = readRegistry(ctx)
  const q = String(query || '').toLowerCase()
  /** @type {Map<string, any>} */
  const best = new Map()
  /** @type {Map<string, Set<string>>} */
  const seenIn = new Map()
  for (const f of fetched) {
    for (const p of f.index.packs) {
      if (q && !matches({ name: p.id, description: p.description, tags: p.tags }, q)) continue
      const where = seenIn.get(p.id) || new Set()
      where.add(f.source.name)
      seenIn.set(p.id, where)
      // Revue v4 M6 — un pack installé n'est comparé qu'à SA source d'origine :
      // une autre source (même avec une version plus haute) ne le masque pas.
      const inst = installed[p.id]
      if (inst && f.source.name !== inst.source) continue
      const cur = best.get(p.id)
      if (cur && semverCompare(p.version, cur.version) <= 0) continue
      best.set(p.id, {
        id: p.id, version: p.version, description: p.description, tags: p.tags || [], ...(p.agent ? { agent: p.agent } : {}),
        source: f.source.name, publisher: f.index.publisher, size: p.size ?? null,
        signature: { status: 'verified', algo: 'ed25519', keyFingerprint: f.keyFingerprint },
      })
    }
  }
  const packs = [...best.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map((p) => {
    const inst = installed[p.id]
    const alsoIn = [...(seenIn.get(p.id) || [])].filter((n) => n !== p.source).sort()
    return {
      ...p, installedVersion: inst ? inst.version : null, updateAvailable: !!inst && semverCompare(p.version, inst.version) > 0,
      ...(alsoIn.length ? { alsoIn } : {}),
    }
  })
  return {
    packs, errors,
    sources: fetched.map((f) => ({ name: f.source.name, type: f.source.type, publisher: f.index.publisher, keyFingerprint: f.keyFingerprint, packs: f.index.packs.length })),
  }
}

// ── Marketplace : installation ───────────────────────────────────────────────

/** @param {string} spec @returns {{ id: string, version: string|null }} */
function parseSpec(spec) {
  const s = String(spec || '')
  const at = s.lastIndexOf('@')
  const id = at > 0 ? s.slice(0, at) : s
  const version = at > 0 ? s.slice(at + 1) : null
  if (!pack.isValidSkillId(id)) throw new pack.SkillPackError('invalid', `identifiant de skill invalide « ${id} » (a-z0-9_-, 2 à 64 caractères)`)
  if (version !== null && !pack.isValidVersion(version)) throw new pack.SkillPackError('invalid', `version invalide « ${version} » (X.Y.Z)`)
  return { id, version }
}

/**
 * Écrit les fichiers dans un staging sous skillsDir puis bascule atomiquement.
 * @param {Ctx} ctx @param {string} id @param {Array<{ path: string, data: Buffer }>} files
 */
function materialize(ctx, id, files) {
  fs.mkdirSync(ctx.skillsDir, { recursive: true })
  const staging = fs.mkdtempSync(path.join(ctx.skillsDir, `.ada-staging-${id}-`))
  const root = fs.realpathSync(staging)
  try {
    for (const f of files) {
      const v = pack.validateEntryPath(f.path)
      if (!v.ok) throw new pack.SkillPackError('zip-slip', v.reason)
      const target = path.resolve(root, ...v.path.split('/'))
      if (!target.startsWith(root + path.sep)) throw new pack.SkillPackError('zip-slip', `chemin hors du dossier du pack : ${f.path}`)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      if (fs.realpathSync(path.dirname(target)) !== path.dirname(target)) throw new pack.SkillPackError('zip-slip', `parent inattendu : ${f.path}`)
      fs.writeFileSync(target, f.data, { mode: 0o644, flag: 'wx' })
    }
    const final = path.join(ctx.skillsDir, id)
    let trash = null
    if (fs.existsSync(final)) {
      trash = `.ada-trash-${id}-${crypto.randomBytes(4).toString('hex')}`
      fs.renameSync(final, path.join(ctx.skillsDir, trash))
    }
    try {
      fs.renameSync(staging, final)
    } catch (e) {
      if (trash) fs.renameSync(path.join(ctx.skillsDir, trash), final)
      throw e
    }
    if (trash) removeChildDir(ctx.skillsDir, trash)
    return final
  } catch (e) {
    removeChildDir(ctx.skillsDir, path.basename(staging))
    throw e
  }
}

/**
 * Installe (ou met à jour) un pack : index signé → archive → sha256 → extraction sûre.
 * Ne throw pas : rend { ok:false, code, reason } sur refus.
 * @param {string} spec `id` ou `id@X.Y.Z`
 * @param {RegistryOpts & { source?: string }} [opts]
 */
async function installPack(spec, opts = {}) {
  const ctx = context(opts)
  try {
    const { id, version } = parseSpec(spec)
    return await withLock(ctx, async () => {
      const registry = readRegistry(ctx)
      const previous = registry[id] || null
      if (!previous) {
        if (fs.existsSync(path.join(LOCAL_SKILLS_DIR, id)) || fs.existsSync(path.join(ctx.skillsDir, id))) {
          throw new pack.SkillPackError('conflict', `« ${id} » existe déjà (skill embarqué ou dossier non géré) — refus d’écraser`)
        }
      }
      // Revue v4 M6 — un pack installé ne se met à jour QUE depuis sa source d'origine.
      if (previous && opts.source && opts.source !== previous.source) {
        throw new pack.SkillPackError('source-mismatch', `« ${id} » a été installé depuis « ${previous.source} » : mise à jour refusée depuis « ${opts.source} » (désinstaller d’abord pour changer de source)`)
      }
      const sourceName = opts.source || (previous ? previous.source : undefined)
      const { fetched, errors } = await fetchAll(ctx, sourceName)
      /** @type {{ f: FetchedIndex, entry: import('./skill-pack.js').PackEntry }|null} */
      let pick = null
      const offering = new Set()
      for (const f of fetched) {
        for (const p of f.index.packs) {
          if (p.id !== id || (version && p.version !== version)) continue
          offering.add(f.source.name)
          if (!pick || semverCompare(p.version, pick.entry.version) > 0) pick = { f, entry: p }
        }
      }
      // Revue v4 M6 — même id proposé par plusieurs sources : jamais de choix implicite
      // (« dependency confusion » entre éditeurs de confiance).
      if (!sourceName && offering.size > 1) {
        throw new pack.SkillPackError('ambiguous', `« ${id} » est proposé par plusieurs sources (${[...offering].sort().join(', ')}) : préciser --source <nom>`)
      }
      if (!pick) {
        const why = errors.length ? ` — sources en échec : ${errors.map((e) => `${e.source} (${e.code})`).join(', ')}` : ''
        const code = errors.length && !fetched.length ? errors[0].code : 'not-found'
        throw new pack.SkillPackError(code, `pack « ${spec} » introuvable dans les index signés${why}`)
      }
      // Rejeu d'un ancien index signé : jamais de rétrogradation implicite (seulement avec @version explicite).
      if (previous && !version && semverCompare(pick.entry.version, previous.version) < 0) {
        throw new pack.SkillPackError('conflict', `rétrogradation ${previous.version} → ${pick.entry.version} refusée (précisez ${id}@${pick.entry.version} pour la forcer)`)
      }
      // Revue v4 M6 — même clé que lors de l'installation (empreinte épinglée, TOFU).
      if (previous && previous.keyFingerprint && pick.f.keyFingerprint !== previous.keyFingerprint) {
        throw new pack.SkillPackError('key-changed', `clé de signature de « ${previous.source} » changée (${previous.keyFingerprint} → ${pick.f.keyFingerprint}) : mise à jour refusée — vérifier auprès de l’éditeur, puis désinstaller/réinstaller`)
      }
      const archive = await fetchArchive(ctx, pick.f, pick.entry)
      const digest = pack.sha256(archive)
      if (digest !== pick.entry.sha256) throw new pack.SkillPackError('sha256-mismatch', `sha256 de l’archive ≠ index signé (attendu ${pick.entry.sha256.slice(0, 12)}…, reçu ${digest.slice(0, 12)}…)`)
      const files = pack.tarUnpack(archive)
      const manifest = pack.validatePackFiles(files, { id, version: pick.entry.version })
      const dir = materialize(ctx, id, files)
      /** @type {InstalledEntry} */
      const rec = {
        id, version: manifest.version, description: manifest.description, tags: manifest.tags,
        ...(manifest.agent ? { agent: manifest.agent } : {}),
        source: pick.f.source.name, sourceRef: sourceRef(pick.f.source), sha256: digest,
        keyFingerprint: pick.f.keyFingerprint, installedAt: ctx.now().toISOString(),
        files: files.map((f) => f.path).sort(),
        // Revue v4 m3 — empreinte par fichier (re-vérifiée par le catalogue).
        fileHashes: Object.fromEntries(files.map((f) => [f.path, pack.sha256(f.data)]).sort()),
      }
      // Revue v4 m2 — plus haute indexVersion vue pour cette source (anti-rejeu).
      const sources = readSourcesState(ctx)
      const iv = pick.f.index.indexVersion
      if (Number.isSafeInteger(iv)) {
        const prevIv = sources[rec.sourceRef] && sources[rec.sourceRef].indexVersion
        sources[rec.sourceRef] = { ...(sources[rec.sourceRef] || {}), indexVersion: Math.max(Number(iv), Number.isSafeInteger(prevIv) ? Number(prevIv) : 0) }
      }
      writeRegistry(ctx, { ...readRegistry(ctx), [id]: rec }, sources)
      return {
        ok: /** @type {true} */ (true), id, version: rec.version, previousVersion: previous ? previous.version : null,
        source: rec.source, sha256: digest, keyFingerprint: rec.keyFingerprint, path: dir, files: rec.files,
        // Revue v4 M5 — fichiers non Markdown (scripts…) affichés à l'utilisateur.
        nonMarkdownFiles: rec.files.filter((f) => !/\.md$/i.test(f) && f !== 'skill.json'),
      }
    })
  } catch (e) {
    return { ...failure(e) }
  }
}

/**
 * Désinstalle un pack installé (jamais un skill embarqué).
 * @param {string} id @param {RegistryOpts} [opts]
 */
async function uninstallPack(id, opts = {}) {
  const ctx = context(opts)
  try {
    if (!pack.isValidSkillId(id)) throw new pack.SkillPackError('invalid', `identifiant invalide « ${id} »`)
    return await withLock(ctx, async () => {
      const registry = readRegistry(ctx)
      const entry = registry[id]
      if (!entry) {
        const bundled = fs.existsSync(path.join(LOCAL_SKILLS_DIR, id))
        throw new pack.SkillPackError('not-installed', bundled ? `« ${id} » est un skill embarqué (non désinstallable)` : `« ${id} » n’est pas installé`)
      }
      removeChildDir(ctx.skillsDir, id)
      delete registry[id]
      writeRegistry(ctx, registry)
      return { ok: /** @type {true} */ (true), id, version: entry.version }
    })
  } catch (e) {
    return { ...failure(e) }
  }
}

/**
 * Met à jour un pack (ou tous) depuis sa source d'origine, si une version plus
 * récente figure dans l'index signé.
 * @param {string|null|undefined} id @param {RegistryOpts} [opts]
 */
async function updatePacks(id, opts = {}) {
  const ctx = context(opts)
  const registry = readRegistry(ctx)
  if (id && !pack.isValidSkillId(id)) return { ok: false, code: 'invalid', reason: `identifiant invalide « ${id} »`, results: [] }
  const targets = id ? [id] : Object.keys(registry).sort()
  if (id && !registry[id]) return { ok: false, code: 'not-installed', reason: `« ${id} » n’est pas installé`, results: [] }
  /** @type {Map<string, Promise<{ fetched: FetchedIndex[], errors: any[] }>>} */
  const cache = new Map()
  const results = []
  for (const t of targets) {
    const cur = registry[t]
    if (!cache.has(cur.source)) cache.set(cur.source, fetchAll(ctx, cur.source))
    const { fetched, errors } = await /** @type {Promise<{ fetched: FetchedIndex[], errors: any[] }>} */ (cache.get(cur.source))
    if (!fetched.length) {
      const e = errors[0] || { code: 'source-missing', reason: 'source indisponible' }
      results.push({ id: t, status: 'error', from: cur.version, code: e.code, reason: e.reason })
      continue
    }
    const latest = fetched[0].index.packs.filter((p) => p.id === t).sort((a, b) => semverCompare(b.version, a.version))[0]
    if (!latest) { results.push({ id: t, status: 'error', from: cur.version, code: 'not-found', reason: 'absent de l’index de la source' }); continue }
    if (semverCompare(latest.version, cur.version) <= 0) { results.push({ id: t, status: 'up-to-date', from: cur.version, to: cur.version }); continue }
    const r = await installPack(`${t}@${latest.version}`, { ...opts, source: cur.source })
    results.push(r.ok
      ? { id: t, status: 'updated', from: cur.version, to: latest.version }
      : { id: t, status: 'error', from: cur.version, code: r.code, reason: r.reason })
  }
  return { ok: results.every((r) => r.status !== 'error'), results }
}

/**
 * Vue de synthèse pour `ada skill list` / RPC skills.list.
 * @param {RegistryOpts} [opts]
 */
function listAll(opts = {}) {
  const local = loadLocalSkills(opts)
  const installed = loadInstalledSkills(opts)
  return { local, installed }
}

module.exports = {
  LOCAL_SKILLS_DIR,
  REGISTRY_FILE,
  // catalogue
  loadLocalSkills,
  loadInstalledSkills,
  searchSkills,
  getSkillInfo,
  listAll,
  // marketplace
  loadSources,
  trustSkillKey,
  revokeSkillKey,
  searchPacks,
  installPack,
  uninstallPack,
  updatePacks,
  parseSpec,
  // éditeur (ré-export)
  buildPack: pack.buildPack,
  generatePublisherKeys: pack.generatePublisherKeys,
  // interne, exposé pour les tests
  _secureGet: (/** @type {RegistryOpts} */ opts, /** @type {string} */ url, /** @type {{ allowedHosts: Set<string>, maxBytes: number }} */ o) => secureGet(context(opts), url, o),
}
