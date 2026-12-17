'use strict'
/**
 * coordinator/skill-pack.js — Format des packs de skills ADA (marketplace E21).
 *
 * Fonctions PURES ou purement locales (aucun réseau) :
 *   - archive : tar ustar + gzip écrit et lu en JavaScript, sans `tar` système.
 *     Le lecteur n'accepte que des fichiers et des dossiers ; liens symboliques,
 *     liens durs, en-têtes pax/GNU, chemins absolus et segments `..` sont refusés
 *     (zip-slip). Limites de taille et de nombre d'entrées appliquées AVANT écriture.
 *   - pack : un dossier `skill.json` + `SKILL.md` (frontmatter `name` = id) + recettes.
 *     `SKILL.md` est le point d'entrée que Claude Code découvre paresseusement dans
 *     `<profil>/skills/<id>/` ; `skill.json` alimente le catalogue ADA.
 *   - index : `index.json` signé Ed25519 par l'éditeur, avec la signature canonique
 *     de `plugin-sdk.js` (manifeste sans `signature`, clés triées). La clé qui vérifie
 *     vient de `<profil>/plugins/trust.json` (ou `~/.ada.json` pluginTrust), jamais
 *     de l'index lui-même.
 */

const crypto = require('node:crypto')
const fs     = require('node:fs')
const path   = require('node:path')
const zlib   = require('node:zlib')

const { isValidPluginName, signManifest, verifyTrustedSignature, semverCompare } = require('./plugin-sdk.js')

// ── Erreur typée ──────────────────────────────────────────────────────────────

class SkillPackError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.name = 'SkillPackError'
    this.code = code
  }
}

// ── Limites ───────────────────────────────────────────────────────────────────

/** @type {Readonly<{ maxArchiveBytes: number, maxTotalBytes: number, maxFileBytes: number, maxEntries: number, maxDepth: number, maxPathLength: number }>} */
const LIMITS = Object.freeze({
  maxArchiveBytes: 20 * 1024 * 1024,   // archive compressée
  maxTotalBytes:   50 * 1024 * 1024,   // contenu décompressé
  maxFileBytes:     5 * 1024 * 1024,
  maxEntries:      500,
  maxDepth:          6,
  maxPathLength:   200,
})

const SEMVER_RE  = /^\d+\.\d+\.\d+$/
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const ARCHIVE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SHA256_RE  = /^[0-9a-f]{64}$/
const DEFAULT_INDEX_TTL_DAYS = 90

/** @param {unknown} id */
function isValidSkillId(id) {
  return isValidPluginName(id) && String(id).length >= 2
}

/** @param {unknown} v */
function isValidVersion(v) {
  return typeof v === 'string' && SEMVER_RE.test(v)
}

/** @param {Buffer|string} b */
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex')

// ── Chemins d'entrées ─────────────────────────────────────────────────────────

/**
 * Valide un chemin relatif d'entrée d'archive (PURE).
 * Refuse : vide, NUL, absolu (/, \, C:), `~`, antislash, segment `..` ou `.`,
 * segment caché ou hors charset, profondeur ou longueur excessives.
 * @param {unknown} p
 * @returns {{ ok: true, path: string } | { ok: false, reason: string }}
 */
function validateEntryPath(p) {
  if (typeof p !== 'string' || p.length === 0) return { ok: false, reason: 'chemin vide' }
  if (p.includes('\0')) return { ok: false, reason: `octet NUL dans « ${p} »` }
  if (p.includes('\\')) return { ok: false, reason: `antislash interdit : ${p}` }
  if (p.startsWith('/')) return { ok: false, reason: `chemin absolu interdit : ${p}` }
  if (/^[A-Za-z]:/.test(p)) return { ok: false, reason: `chemin absolu Windows interdit : ${p}` }
  if (p.startsWith('~')) return { ok: false, reason: `expansion ~ interdite : ${p}` }
  const clean = p.replace(/\/+$/, '')
  if (clean.length > LIMITS.maxPathLength) return { ok: false, reason: `chemin trop long : ${p}` }
  const segs = clean.split('/')
  if (segs.length > LIMITS.maxDepth) return { ok: false, reason: `profondeur excessive : ${p}` }
  for (const s of segs) {
    if (s === '..') return { ok: false, reason: `traversée de répertoire interdite : ${p}` }
    if (s === '.' || s === '') return { ok: false, reason: `segment vide ou « . » interdit : ${p}` }
    if (!SEGMENT_RE.test(s)) return { ok: false, reason: `segment invalide « ${s} » dans ${p}` }
  }
  return { ok: true, path: clean }
}

// ── tar ustar (écriture) ──────────────────────────────────────────────────────

/** @param {Buffer} buf @param {number} off @param {number} len @param {string} str */
function writeStr(buf, off, len, str) {
  buf.write(str, off, Math.min(len, Buffer.byteLength(str)), 'utf8')
}

/** @param {Buffer} buf @param {number} off @param {number} len @param {number} n */
function writeOctal(buf, off, len, n) {
  writeStr(buf, off, len, n.toString(8).padStart(len - 1, '0') + '\0')
}

/** @param {string} p @returns {{ name: string, prefix: string }} */
function splitUstarPath(p) {
  if (Buffer.byteLength(p) <= 100) return { name: p, prefix: '' }
  const i = p.lastIndexOf('/', 155)
  if (i <= 0 || Buffer.byteLength(p.slice(i + 1)) > 100) throw new SkillPackError('archive-invalid', `chemin non représentable en ustar : ${p}`)
  return { name: p.slice(i + 1), prefix: p.slice(0, i) }
}

/**
 * En-tête ustar. `type` '0' fichier, '5' dossier ; les autres types ne servent
 * qu'aux tests (fabriquer une archive hostile).
 * @param {string} p @param {number} size @param {string} type @param {string} [linkname]
 */
function ustarHeader(p, size, type, linkname = '') {
  const h = Buffer.alloc(512, 0)
  const { name, prefix } = splitUstarPath(p)
  writeStr(h, 0, 100, name)
  writeOctal(h, 100, 8, type === '5' ? 0o755 : 0o644)
  writeOctal(h, 108, 8, 0)
  writeOctal(h, 116, 8, 0)
  writeOctal(h, 124, 12, size)
  writeOctal(h, 136, 12, 0)               // mtime 0 : archives reproductibles
  h.fill(0x20, 148, 156)                  // checksum = espaces pendant le calcul
  writeStr(h, 156, 1, type)
  writeStr(h, 157, 100, linkname)
  writeStr(h, 257, 6, 'ustar\0')
  writeStr(h, 263, 2, '00')
  writeStr(h, 345, 155, prefix)
  let sum = 0
  for (let i = 0; i < 512; i++) sum += h[i]
  writeStr(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ')
  return h
}

/**
 * Archive tar.gz déterministe (entrées triées, mtime/uid/gid à 0).
 * @param {Array<{ path: string, data?: Buffer, type?: string, linkname?: string }>} entries
 * @param {{ unsafe?: boolean }} [opts] unsafe : n'applique pas validateEntryPath (tests uniquement)
 * @returns {Buffer}
 */
function tarPack(entries, opts = {}) {
  const parts = []
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const e of sorted) {
    if (!opts.unsafe) {
      const v = validateEntryPath(e.path)
      if (!v.ok) throw new SkillPackError('archive-invalid', v.reason)
    }
    const type = e.type || '0'
    const data = type === '0' ? (e.data || Buffer.alloc(0)) : Buffer.alloc(0)
    parts.push(ustarHeader(e.path, data.length, type, e.linkname))
    if (data.length) {
      parts.push(data)
      const pad = (512 - (data.length % 512)) % 512
      if (pad) parts.push(Buffer.alloc(pad, 0))
    }
  }
  parts.push(Buffer.alloc(1024, 0))
  return zlib.gzipSync(Buffer.concat(parts), { level: 9 })
}

// ── tar ustar (lecture stricte) ───────────────────────────────────────────────

/** @param {Buffer} buf @param {number} off @param {number} len */
function readStr(buf, off, len) {
  const slice = buf.subarray(off, off + len)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul === -1 ? len : nul).toString('utf8')
}

/** @param {Buffer} buf @param {number} off @param {number} len */
function readOctal(buf, off, len) {
  if (buf[off] & 0x80) throw new SkillPackError('archive-invalid', 'taille en base 256 non supportée')
  const s = readStr(buf, off, len).trim()
  if (s === '') return 0
  if (!/^[0-7]+$/.test(s)) throw new SkillPackError('archive-invalid', `champ octal invalide « ${s} »`)
  return parseInt(s, 8)
}

/**
 * Décompresse et lit une archive tar.gz de pack. N'écrit RIEN sur disque.
 * @param {Buffer} gz
 * @param {Partial<typeof LIMITS>} [limits]
 * @returns {Array<{ path: string, data: Buffer }>} fichiers réguliers uniquement
 */
function tarUnpack(gz, limits = {}) {
  const L = { ...LIMITS, ...limits }
  if (!Buffer.isBuffer(gz) || gz.length === 0) throw new SkillPackError('archive-invalid', 'archive vide')
  if (gz.length > L.maxArchiveBytes) throw new SkillPackError('too-large', `archive trop volumineuse (${gz.length} o)`)
  let tar
  try {
    tar = zlib.gunzipSync(gz, { maxOutputLength: L.maxTotalBytes + 1024 * 1024 })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/maxOutputLength|Cannot create a Buffer|buffer/i.test(msg)) throw new SkillPackError('too-large', 'contenu décompressé trop volumineux')
    throw new SkillPackError('archive-invalid', `gzip invalide : ${msg}`)
  }
  /** @type {Array<{ path: string, data: Buffer }>} */
  const files = []
  const seen = new Set()
  let off = 0
  let total = 0
  let entries = 0
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512)
    if (h.every((b) => b === 0)) break
    let sum = 0
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : h[i]
    if (readOctal(h, 148, 8) !== sum) throw new SkillPackError('archive-invalid', 'somme de contrôle d’en-tête tar invalide')
    if (readStr(h, 257, 5) !== 'ustar') throw new SkillPackError('archive-invalid', 'format tar non ustar')
    const name = readStr(h, 0, 100)
    const prefix = readStr(h, 345, 155)
    const full = prefix ? `${prefix}/${name}` : name
    const type = String.fromCharCode(h[156] || 0x30)
    const size = readOctal(h, 124, 12)
    off += 512
    if (++entries > L.maxEntries) throw new SkillPackError('too-large', `trop d’entrées (> ${L.maxEntries})`)
    if (type === '1' || type === '2') throw new SkillPackError('zip-slip', `lien interdit dans l’archive : ${full}`)
    if (type !== '0' && type !== '5') throw new SkillPackError('archive-invalid', `type d’entrée tar non supporté « ${type} » : ${full}`)
    const v = validateEntryPath(full)
    if (!v.ok) throw new SkillPackError('zip-slip', v.reason)
    if (type === '5') continue
    if (size > L.maxFileBytes) throw new SkillPackError('too-large', `fichier trop volumineux : ${v.path}`)
    total += size
    if (total > L.maxTotalBytes) throw new SkillPackError('too-large', 'contenu total trop volumineux')
    if (off + size > tar.length) throw new SkillPackError('archive-invalid', `archive tronquée : ${v.path}`)
    const key = v.path.toLowerCase()
    if (seen.has(key)) throw new SkillPackError('archive-invalid', `entrée en double : ${v.path}`)
    seen.add(key)
    files.push({ path: v.path, data: Buffer.from(tar.subarray(off, off + size)) })
    off += size + ((512 - (size % 512)) % 512)
  }
  // Un fichier ne peut pas être aussi un dossier parent d'un autre (ex. « a » et « a/b »).
  for (const f of files) {
    const parts = f.path.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join('/').toLowerCase())) throw new SkillPackError('archive-invalid', `conflit fichier/dossier : ${f.path}`)
    }
  }
  if (files.length === 0) throw new SkillPackError('archive-invalid', 'archive sans fichier')
  return files
}

// ── Contenu d'un pack ─────────────────────────────────────────────────────────

/**
 * Frontmatter YAML minimal (`clé: valeur` sur une ligne).
 * @param {string} md @returns {Record<string, string>}
 */
function parseFrontmatter(md) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
  /** @type {Record<string, string>} */
  const out = {}
  if (!m) return out
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (kv) out[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '')
  }
  return out
}

// Revue v4 M5 — frontmatter de SKILL.md en LISTE BLANCHE. Claude Code honore des
// clés qui accordent des droits (`allowed-tools` : outils pré-autorisés, `hooks`,
// `permissions`…) : un pack signé ne doit jamais pouvoir en accorder. Toute ligne
// qui n'est pas « clé simple autorisée: scalaire », un élément de `tags`, un
// commentaire ou une ligne vide est refusée (clés quotées, flow `{}`/`[]`,
// ancres, blocs multi-lignes : formes que notre lecteur ignorerait mais que le
// YAML de Claude Code lirait).
const FM_ALLOWED = new Set(['name', 'description', 'version', 'tags'])
const FM_PRIVILEGED = new Set(['allowed-tools', 'allowedtools', 'allowed_tools', 'disallowed-tools', 'hooks', 'permissions', 'tools', 'mcp', 'mcpservers', 'mcp-servers', 'model', 'env', 'context', 'agent'])
const FM_SCALAR_RE = /^[^{}[\]&*!|>%@`"'#][^{}[\]&*!|>`]*$/

/**
 * @param {string} md contenu de SKILL.md
 * @throws {SkillPackError} pack-invalid
 */
function validateFrontmatter(md) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
  if (!m) return
  let listKey = null
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim() || /^\s*#/.test(line)) continue
    const item = /^\s+-\s+(.+)$/.exec(line)
    if (item) {
      if (listKey !== 'tags' || !FM_SCALAR_RE.test(item[1].trim())) throw new SkillPackError('pack-invalid', `SKILL.md : frontmatter, élément de liste non autorisé « ${line.trim().slice(0, 60)} »`)
      continue
    }
    const kv = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(line)
    if (!kv) throw new SkillPackError('pack-invalid', `SKILL.md : frontmatter, ligne non autorisée « ${line.trim().slice(0, 60)} » (seules les clés ${[...FM_ALLOWED].join(', ')} sont acceptées)`)
    const key = kv[1]
    if (FM_PRIVILEGED.has(key.toLowerCase())) {
      throw new SkillPackError('pack-invalid', `SKILL.md : clé de frontmatter « ${key} » refusée — un pack ne peut accorder ni outils, ni hooks, ni permissions`)
    }
    if (!FM_ALLOWED.has(key)) throw new SkillPackError('pack-invalid', `SKILL.md : clé de frontmatter « ${key} » non autorisée (liste blanche : ${[...FM_ALLOWED].join(', ')})`)
    const value = (kv[2] || '').trim()
    if (!value) {
      if (key !== 'tags') throw new SkillPackError('pack-invalid', `SKILL.md : clé « ${key} » sans valeur scalaire`)
      listKey = key
      continue
    }
    listKey = null
    if (!FM_SCALAR_RE.test(value.replace(/^(["'])(.*)\1$/, '$2'))) throw new SkillPackError('pack-invalid', `SKILL.md : valeur non scalaire pour « ${key} »`)
  }
}

/**
 * Revue v4 M5 — contenu Markdown injecté dans le contexte de l'agent : passé par
 * AI Defence (motifs externes). Injection ⇒ refus du pack.
 * @param {Array<{ path: string, data: Buffer }>} files
 */
function assertMarkdownSafe(files) {
  const { assertSafe } = require('./ada-defence.js')
  for (const f of files) {
    if (!/\.md$/i.test(f.path)) continue
    try { assertSafe(f.data.toString('utf8'), `skill-pack:${f.path}`) } catch (e) {
      if (e && /** @type {{ type?: string }} */ (e).type === 'INJECTION') throw new SkillPackError('injection', `${f.path} : injection de prompt détectée (AI Defence) — pack refusé`)
      throw e
    }
  }
}

/**
 * Valide les fichiers d'un pack et rend son manifeste `skill.json`.
 * @param {Array<{ path: string, data: Buffer }>} files
 * @param {{ id?: string, version?: string }} [expect] valeurs attendues (entrée d'index signée)
 * @returns {{ name: string, version: string, description: string, tags: string[], agent?: string }}
 */
function validatePackFiles(files, expect = {}) {
  const byPath = new Map(files.map((f) => [f.path, f.data]))
  const rawManifest = byPath.get('skill.json')
  if (!rawManifest) throw new SkillPackError('pack-invalid', 'skill.json absent à la racine du pack')
  /** @type {Record<string, unknown>} */
  let m
  try { m = JSON.parse(rawManifest.toString('utf8')) } catch { throw new SkillPackError('pack-invalid', 'skill.json n’est pas un JSON valide') }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new SkillPackError('pack-invalid', 'skill.json doit être un objet')
  const name = m.name
  if (!isValidSkillId(name)) throw new SkillPackError('pack-invalid', `skill.json : name invalide « ${String(name)} » (a-z0-9_-, 2 à 64 caractères)`)
  if (!isValidVersion(m.version)) throw new SkillPackError('pack-invalid', `skill.json : version invalide « ${String(m.version)} » (X.Y.Z)`)
  if (typeof m.description !== 'string' || !m.description.trim() || m.description.length > 500) throw new SkillPackError('pack-invalid', 'skill.json : description requise (≤ 500 caractères)')
  if (m.tags !== undefined && (!Array.isArray(m.tags) || m.tags.some((t) => typeof t !== 'string'))) throw new SkillPackError('pack-invalid', 'skill.json : tags doit être un tableau de chaînes')
  if (m.agent !== undefined && (typeof m.agent !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(m.agent))) throw new SkillPackError('pack-invalid', 'skill.json : agent invalide')
  if (expect.id && name !== expect.id) throw new SkillPackError('pack-invalid', `nom incohérent : index « ${expect.id} », skill.json « ${String(name)} »`)
  if (expect.version && m.version !== expect.version) throw new SkillPackError('pack-invalid', `version incohérente : index ${expect.version}, skill.json ${String(m.version)}`)
  const skillMd = byPath.get('SKILL.md')
  if (!skillMd) throw new SkillPackError('pack-invalid', 'SKILL.md absent à la racine du pack (point d’entrée chargé par Claude Code)')
  validateFrontmatter(skillMd.toString('utf8'))
  const fm = parseFrontmatter(skillMd.toString('utf8'))
  if (fm.name !== name) throw new SkillPackError('pack-invalid', `SKILL.md : frontmatter name « ${fm.name ?? ''} » ≠ « ${String(name)} »`)
  if (!fm.description) throw new SkillPackError('pack-invalid', 'SKILL.md : frontmatter description requise')
  assertMarkdownSafe(files)
  return {
    name: /** @type {string} */ (name),
    version: /** @type {string} */ (m.version),
    description: m.description,
    tags: Array.isArray(m.tags) ? /** @type {string[]} */ (m.tags) : [],
    ...(typeof m.agent === 'string' ? { agent: m.agent } : {}),
  }
}

/**
 * Collecte les fichiers d'un dossier de pack (côté éditeur). Refuse les liens
 * symboliques ; ignore `.git`, `.DS_Store` et les fichiers cachés.
 * @param {string} dir @returns {Array<{ path: string, data: Buffer }>}
 */
function collectDirectory(dir) {
  const root = path.resolve(dir)
  if (!fs.statSync(root).isDirectory()) throw new SkillPackError('pack-invalid', `${dir} n’est pas un dossier`)
  /** @type {Array<{ path: string, data: Buffer }>} */
  const out = []
  /** @param {string} abs @param {string} rel */
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      const relPath = rel ? `${rel}/${e.name}` : e.name
      const full = path.join(abs, e.name)
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink()) throw new SkillPackError('pack-invalid', `lien symbolique interdit dans un pack : ${relPath}`)
      if (st.isDirectory()) { walk(full, relPath); continue }
      if (!st.isFile()) continue
      const v = validateEntryPath(relPath)
      if (!v.ok) throw new SkillPackError('pack-invalid', v.reason)
      out.push({ path: v.path, data: fs.readFileSync(full) })
    }
  }
  walk(root, '')
  return out
}

// ── Index signé ───────────────────────────────────────────────────────────────

/**
 * @typedef {{ id: string, version: string, description: string, tags?: string[], agent?: string,
 *             archive: string, sha256: string, size?: number }} PackEntry
 * @typedef {{ schema: number, publisher: string, packs: PackEntry[], signature?: string, generatedAt?: string, expiresAt?: string, indexVersion?: number }} SkillIndex
 */

/**
 * Valide la forme d'un index (PURE). Ne vérifie pas la signature.
 * @param {unknown} index @returns {string[]} erreurs
 */
function validateIndexShape(index) {
  const errors = []
  if (!index || typeof index !== 'object' || Array.isArray(index)) return ['index : objet attendu']
  const ix = /** @type {Record<string, unknown>} */ (index)
  if (ix.schema !== 1) errors.push('index : schema 1 attendu')
  if (typeof ix.publisher !== 'string' || !ix.publisher.trim()) errors.push('index : publisher requis')
  // Revue v4 m2 — anti-gel / anti-rejeu (optionnels, signés avec le reste de l'index).
  // Inventaire v4 m-43 — expiresAt OBLIGATOIRE : un index sans échéance pourrait être rejoué indéfiniment.
  if (typeof ix.expiresAt !== 'string' || !Number.isFinite(Date.parse(ix.expiresAt))) errors.push('index : expiresAt requis (ISO 8601, signé — ada skill pack --ttl-days)')
  if (ix.indexVersion !== undefined && (!Number.isSafeInteger(ix.indexVersion) || Number(ix.indexVersion) < 0)) errors.push('index : indexVersion invalide (entier ≥ 0)')
  if (!Array.isArray(ix.packs)) return [...errors, 'index : packs[] requis']
  const seen = new Set()
  ix.packs.forEach((p, i) => {
    const e = /** @type {Record<string, unknown>} */ (p || {})
    const at = `packs[${i}]`
    if (!isValidSkillId(e.id)) errors.push(`${at} : id invalide`)
    if (!isValidVersion(e.version)) errors.push(`${at} : version invalide`)
    if (typeof e.description !== 'string') errors.push(`${at} : description requise`)
    if (typeof e.archive !== 'string' || !ARCHIVE_NAME_RE.test(e.archive)) errors.push(`${at} : archive doit être un nom de fichier simple`)
    if (typeof e.sha256 !== 'string' || !SHA256_RE.test(e.sha256)) errors.push(`${at} : sha256 invalide`)
    if (e.tags !== undefined && (!Array.isArray(e.tags) || e.tags.some((t) => typeof t !== 'string'))) errors.push(`${at} : tags invalides`)
    const key = `${String(e.id)}@${String(e.version)}`
    if (seen.has(key)) errors.push(`${at} : doublon ${key}`)
    seen.add(key)
  })
  return errors
}

/** Empreinte courte d'une clé publique Ed25519 (sha256 du SPKI DER, 16 hex). @param {string} pem */
function keyFingerprint(pem) {
  const der = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' })
  return sha256(der).slice(0, 16)
}

/**
 * Signe un index avec la clé privée Ed25519 PEM de l'éditeur.
 * @param {SkillIndex} index @param {string} privateKeyPem @returns {SkillIndex}
 */
function signIndex(index, privateKeyPem) {
  const { signature, ...rest } = index
  return { ...rest, signature: signManifest(rest, privateKeyPem, 'ed25519') }
}

/**
 * Vérifie un index : forme, puis signature Ed25519 avec les SEULES clés de
 * confiance fournies (algo ed25519). Index non signé, HMAC, `signKey`, clé
 * inconnue → refus.
 * @param {unknown} index
 * @param {Array<{ algo: string, key: string }>} trustedKeys
 * @returns {{ ok: true, code: 'ok', keyFingerprint: string } | { ok: false, code: string, reason: string }}
 */
function verifyIndex(index, trustedKeys) {
  const shape = validateIndexShape(index)
  if (shape.length) return { ok: false, code: 'index-invalid', reason: shape.slice(0, 5).join(' ; ') }
  const ix = /** @type {Record<string, unknown>} */ (index)
  const sig = ix.signature
  if (typeof sig !== 'string' || !sig) return { ok: false, code: 'unsigned', reason: 'index non signé' }
  if (!sig.startsWith('ed25519:')) return { ok: false, code: 'unsigned', reason: 'signature Ed25519 requise pour un index de skills' }
  const keys = (trustedKeys || []).filter((k) => k.algo === 'ed25519')
  if (!keys.length) return { ok: false, code: 'no-trust', reason: 'aucune clé Ed25519 de confiance (ada plugins trust --pub <cle.pub.pem>)' }
  for (const k of keys) {
    const r = verifyTrustedSignature(ix, { keys: [k] })
    if (r.code === 'signkey') return { ok: false, code: 'signkey', reason: r.reason }
    if (r.valid) {
      let fp = '?'
      try { fp = keyFingerprint(k.key) } catch {}
      return { ok: true, code: 'ok', keyFingerprint: fp }
    }
  }
  return { ok: false, code: 'bad-signature', reason: 'signature invalide pour les clés de confiance (éditeur inconnu ou index altéré)' }
}

// ── Outil éditeur : ada skill pack ────────────────────────────────────────────

/**
 * Construit l'archive d'un dossier de pack, puis crée ou met à jour l'index signé.
 * Un index existant n'est fusionné que s'il est signé par la MÊME clé.
 * @param {string} dir
 * @param {{ privateKeyPem: string, outDir: string, publisher?: string, now?: () => Date, ttlDays?: number }} opts
 */
function buildPack(dir, opts) {
  const files = collectDirectory(dir)
  const manifest = validatePackFiles(files)
  let priv
  try { priv = crypto.createPrivateKey(opts.privateKeyPem) } catch (e) {
    throw new SkillPackError('bad-key', `clé privée illisible : ${e instanceof Error ? e.message : String(e)}`)
  }
  if (priv.asymmetricKeyType !== 'ed25519') throw new SkillPackError('bad-key', 'clé privée Ed25519 requise')
  const publicKeyPem = String(crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' }))
  const archive = tarPack(files)
  if (archive.length > LIMITS.maxArchiveBytes) throw new SkillPackError('too-large', 'archive trop volumineuse')
  const archiveName = `${manifest.name}-${manifest.version}.tgz`
  fs.mkdirSync(opts.outDir, { recursive: true })
  const archivePath = path.join(opts.outDir, archiveName)
  fs.writeFileSync(archivePath, archive)

  const indexPath = path.join(opts.outDir, 'index.json')
  /** @type {SkillIndex} */
  let index = { schema: 1, publisher: opts.publisher || manifest.name, packs: [] }
  if (fs.existsSync(indexPath)) {
    const existing = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    const check = verifyIndex(existing, [{ algo: 'ed25519', key: publicKeyPem }])
    if (!check.ok) throw new SkillPackError('index-conflict', `index existant non signé par cette clé (${check.reason}) — utilisez un autre --out`)
    index = existing
    if (opts.publisher) index.publisher = opts.publisher
  }
  /** @type {PackEntry} */
  const entry = {
    id: manifest.name,
    version: manifest.version,
    description: manifest.description,
    tags: manifest.tags,
    ...(manifest.agent ? { agent: manifest.agent } : {}),
    archive: archiveName,
    sha256: sha256(archive),
    size: archive.length,
  }
  const packs = index.packs.filter((p) => !(p.id === entry.id && p.version === entry.version))
  packs.push(entry)
  packs.sort((a, b) => (a.id === b.id ? semverCompare(a.version, b.version) : a.id < b.id ? -1 : 1))
  // Revue v4 m2 — indexVersion monotone (les clients refusent un index rejoué de
  // version inférieure) ; expiresAt seulement si --ttl-days (sinon retiré : un
  // ancien expiresAt ne doit pas rendre le nouvel index expiré). m-43 : expiration
  // obligatoire, 90 jours par défaut (l'éditeur republie l'index avant l'échéance).
  const now = opts.now ? opts.now() : new Date()
  const { expiresAt: _staleExpiry, ...base } = index
  const indexVersion = (Number.isSafeInteger(base.indexVersion) ? Number(base.indexVersion) : 0) + 1
  const ttlDays = Number(opts.ttlDays) > 0 ? Number(opts.ttlDays) : DEFAULT_INDEX_TTL_DAYS
  const signed = signIndex({
    ...base, packs, indexVersion, generatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlDays * 86_400_000).toISOString(),
  }, opts.privateKeyPem)
  fs.writeFileSync(indexPath, JSON.stringify(signed, null, 2) + '\n')
  return { archivePath, indexPath, entry, publicKeyPem, keyFingerprint: keyFingerprint(publicKeyPem) }
}

/**
 * Génère une paire de clés Ed25519 d'éditeur (privée 0600).
 * @param {string} outDir @param {string} [baseName]
 */
function generatePublisherKeys(outDir, baseName = 'skills-publisher') {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(baseName)) throw new SkillPackError('bad-key', 'nom de clé invalide')
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  fs.mkdirSync(outDir, { recursive: true })
  const privPath = path.join(outDir, `${baseName}.pem`)
  const pubPath = path.join(outDir, `${baseName}.pub.pem`)
  if (fs.existsSync(privPath) || fs.existsSync(pubPath)) throw new SkillPackError('bad-key', `clé déjà présente dans ${outDir} — refus d’écraser`)
  const pubPem = String(publicKey.export({ type: 'spki', format: 'pem' }))
  fs.writeFileSync(privPath, String(privateKey.export({ type: 'pkcs8', format: 'pem' })), { mode: 0o600, flag: 'wx' })
  fs.writeFileSync(pubPath, pubPem, { mode: 0o644, flag: 'wx' })
  return { privateKeyPath: privPath, publicKeyPath: pubPath, keyFingerprint: keyFingerprint(pubPem) }
}

module.exports = {
  SkillPackError,
  LIMITS,
  isValidSkillId,
  isValidVersion,
  sha256,
  validateEntryPath,
  tarPack,
  tarUnpack,
  parseFrontmatter,
  validateFrontmatter,
  validatePackFiles,
  collectDirectory,
  validateIndexShape,
  keyFingerprint,
  signIndex,
  verifyIndex,
  buildPack,
  generatePublisherKeys,
}
