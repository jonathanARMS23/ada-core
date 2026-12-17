'use strict'
/**
 * coordinator/safe-fs.js — Écritures de fichiers dont le NOM ou le CONTENU vient de
 * données non fiables (dépôt team-sync distant, inbox ada-bridge, dépôt cible de
 * install-codex-pack). N1 (re-vérif 2026-10-09).
 *
 * Règles :
 *  1. Un nom de fichier dérivé d'une donnée est un SLUG strict
 *     (`^[a-z0-9][a-z0-9-]{0,63}$`) — jamais la donnée brute.
 *  2. Le dossier de destination, une fois résolu par realpath, reste DANS la racine
 *     autorisée (realpath elle aussi) : un dossier intermédiaire symlinké hors racine
 *     est refusé.
 *  3. La destination n'est jamais un lien symbolique (lstat) ; l'écriture passe par un
 *     tmp au nom aléatoire créé en O_EXCL (`wx`, qui échoue aussi sur un lien pendant),
 *     puis rename atomique.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const SAFE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

class UnsafePathError extends Error {
  constructor(message) { super(message); this.name = 'UnsafePathError'; this.code = 'UNSAFE_PATH' }
}

/** true si `s` est déjà un slug strict. */
function isSafeName(s) {
  return typeof s === 'string' && SAFE_NAME_RE.test(s)
}

/**
 * Dérive un slug strict depuis une donnée quelconque. Retourne null si rien
 * d'exploitable ne reste (aucun caractère [a-z0-9]).
 * @param {unknown} s
 * @returns {string|null}
 */
function toSafeSlug(s) {
  if (typeof s !== 'string') return null
  const slug = s.toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 64)
    .replace(/-+$/, '')
  return SAFE_NAME_RE.test(slug) ? slug : null
}

function isInside(child, parent) {
  return child === parent || child.startsWith(parent + path.sep)
}

/** lstat sans lever si absent. */
function lstatOrNull(p) {
  try { return fs.lstatSync(p) } catch (e) { if (e.code === 'ENOENT') return null; throw e }
}

/**
 * Résout `<dir>/<name><ext>` en garantissant : nom = slug strict, dossier réel
 * dans `root` réel, destination non symlink. Crée `dir` si absent (après avoir
 * vérifié que son plus proche ancêtre existant est dans la racine).
 * @param {string} root  racine autorisée (doit exister)
 * @param {string} dir   dossier cible (dans root)
 * @param {string} name  nom SANS extension (slug strict exigé)
 * @param {string} [ext]
 * @returns {string} chemin absolu sûr
 */
function safeChildPath(root, dir, name, ext = '') {
  if (!isSafeName(name)) throw new UnsafePathError(`nom de fichier refusé : ${JSON.stringify(String(name)).slice(0, 80)}`)
  if (ext && !/^\.[a-z0-9]{1,8}$/.test(ext)) throw new UnsafePathError(`extension refusée : ${ext}`)
  return assertWritableTarget(root, path.join(dir, name + ext))
}

/**
 * Vérifie qu'une cible d'écriture est sûre (jail realpath + pas de symlink) et
 * retourne son chemin absolu. Crée le dossier parent si besoin.
 * @param {string} root
 * @param {string} target
 * @returns {string}
 */
function assertWritableTarget(root, target) {
  const realRoot = fs.realpathSync(root)
  const absTarget = path.resolve(target)
  const lexicalRoot = path.resolve(root)
  if (!isInside(absTarget, lexicalRoot) && !isInside(absTarget, realRoot)) {
    throw new UnsafePathError(`cible hors racine : ${absTarget}`)
  }
  const dir = path.dirname(absTarget)
  // Plus proche ancêtre existant : son realpath doit rester dans la racine.
  let probe = dir
  while (!fs.existsSync(probe)) {
    const up = path.dirname(probe)
    if (up === probe) break
    probe = up
  }
  // existsSync suit les liens : c'est le realpath de l'ancêtre qui tranche.
  const realProbe = fs.realpathSync(probe)
  if (!isInside(realProbe, realRoot)) throw new UnsafePathError(`dossier hors racine (lien symbolique ?) : ${probe}`)
  fs.mkdirSync(dir, { recursive: true })
  const realDir = fs.realpathSync(dir)
  if (!isInside(realDir, realRoot)) throw new UnsafePathError(`dossier hors racine (lien symbolique ?) : ${dir}`)
  const finalPath = path.join(realDir, path.basename(absTarget))
  const tst = lstatOrNull(finalPath)
  if (tst && tst.isSymbolicLink()) throw new UnsafePathError(`destination est un lien symbolique : ${finalPath}`)
  if (tst && !tst.isFile()) throw new UnsafePathError(`destination n'est pas un fichier régulier : ${finalPath}`)
  return finalPath
}

/**
 * Écriture atomique sans suivre de lien : tmp aléatoire en O_EXCL puis rename.
 * @param {string} root
 * @param {string} target
 * @param {string|Buffer} data
 * @param {{ mode?: number }} [opts]
 * @returns {string} chemin écrit
 */
function writeFileNoFollow(root, target, data, opts = {}) {
  const finalPath = assertWritableTarget(root, target)
  const realRoot = fs.realpathSync(root)
  if (typeof opts._beforeOpen === 'function') opts._beforeOpen()   // tests : simulation de course
  const tmp = path.join(path.dirname(finalPath), `.${path.basename(finalPath)}.${crypto.randomBytes(8).toString('hex')}.tmp`)
  // N5/NEW-8 — O_EXCL + O_NOFOLLOW via descripteur ; puis VÉRIFICATION APRÈS ÉCRITURE :
  // le dossier du tmp doit toujours résoudre dans la racine et le tmp être le fichier
  // ouvert (même inode). Sinon (dossier substitué par un lien pendant la fenêtre), le tmp
  // est supprimé et rien n'est renommé : aucun fichier extérieur n'est jamais écrasé.
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0)
  const fd = fs.openSync(tmp, flags, opts.mode ?? 0o600)
  let renamed = false
  try {
    fs.writeSync(fd, typeof data === 'string' ? data : Buffer.from(data))
    const fst = fs.fstatSync(fd)
    const realDir = fs.realpathSync(path.dirname(tmp))
    if (!isInside(realDir, realRoot)) throw new UnsafePathError(`dossier hors racine pendant l'écriture (lien symbolique ?) : ${path.dirname(tmp)}`)
    const lst = lstatOrNull(tmp)
    if (!lst || !lst.isFile() || lst.ino !== fst.ino || lst.dev !== fst.dev) throw new UnsafePathError(`fichier temporaire substitué : ${tmp}`)
    const tst = lstatOrNull(finalPath)
    if (tst && tst.isSymbolicLink()) throw new UnsafePathError(`destination est un lien symbolique : ${finalPath}`)
    fs.renameSync(tmp, finalPath)
    renamed = true
  } finally {
    fs.closeSync(fd)
    if (!renamed) { try { fs.unlinkSync(tmp) } catch {} }
  }
  return finalPath
}

function writeJsonNoFollow(root, target, obj, opts) {
  return writeFileNoFollow(root, target, JSON.stringify(obj, null, 2), opts)
}

/**
 * Lecture JSON qui refuse les liens symboliques et les fichiers hors racine.
 * Retourne `fallback` si absent / invalide / refusé.
 */
function readJsonNoFollow(root, target, fallback = null) {
  try {
    const st = lstatOrNull(target)
    if (!st || st.isSymbolicLink() || !st.isFile()) return fallback
    const realRoot = fs.realpathSync(root)
    if (!isInside(fs.realpathSync(target), realRoot)) return fallback
    return JSON.parse(fs.readFileSync(target, 'utf8'))
  } catch { return fallback }
}

module.exports = {
  SAFE_NAME_RE,
  UnsafePathError,
  isSafeName,
  toSafeSlug,
  safeChildPath,
  assertWritableTarget,
  writeFileNoFollow,
  writeJsonNoFollow,
  readJsonNoFollow,
  lstatOrNull,
}
