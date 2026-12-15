#!/usr/bin/env node
'use strict'
/**
 * scripts/manifest-files-for.js — Extrait d'un manifeste la liste des fichiers
 * d'un sous-arbre, au format attendu par `rsync --files-from`.
 *
 * Sert de pont entre le manifeste (JSON) et install.sh (bash) : le bash n'a
 * jamais à parser du JSON, il reçoit une liste de chemins, un par ligne,
 * relatifs à `.claude/`.
 *
 * Pourquoi `--files-from` (ADR-024, E2-1) : avec cette option rsync ne
 * considère QUE les fichiers listés. Il les copie/met à jour, et `--delete` ne
 * peut supprimer qu'un fichier lui-même présent dans la liste. Un fichier qui
 * existe dans le profil mais pas dans la liste — tout l'état runtime du client :
 * `memory-*.json`, `lessons.json`, `audit.log`, `coordinator/logs/`, sessions
 * `teams/session-<id>/` — n'est JAMAIS touché, ni copié ni supprimé. La protection
 * devient structurelle au lieu de reposer sur une liste d'exclusions tenue à la
 * main (qui avait déjà raté 5 familles de fichiers).
 *
 * Usage :
 *   node scripts/manifest-files-for.js <manifest.json> <prefixe> [--exclude <chemin>]...
 *
 * Exemples :
 *   node scripts/manifest-files-for.js .claude/.ada-manifest.json coordinator \
 *        --exclude coordinator/pipelines.json
 *   node scripts/manifest-files-for.js .claude/.ada-manifest.json agents
 *
 * Sortie : un chemin par ligne sur stdout (relatif à `.claude/`), trié.
 * Code de sortie : 0 si au moins un fichier, 3 si la liste est vide,
 * 1 en cas d'erreur (manifeste absent/illisible).
 */

const { readFileSync } = require('node:fs')

/**
 * Un chemin appartient-il au sous-arbre `prefix` ?
 *
 * Le préfixe peut désigner un répertoire (`coordinator`) ou un fichier précis
 * (`coordinator/pipelines.json`) — c'est ce qui permet de réutiliser la même
 * mécanique pour `pipelines.json` (ADR-024, E3-2).
 *
 * La comparaison se fait sur des segments complets : `coordinator` ne matche
 * pas `coordinator-old/x.js`.
 *
 * @param {string} path chemin relatif à `.claude/`
 * @param {string} prefix
 * @returns {boolean}
 */
function matchesPrefix(path, prefix) {
  if (!prefix || prefix === '.') return true
  const p = prefix.replace(/\/+$/, '')
  return path === p || path.startsWith(p + '/')
}

/**
 * Filtre les entrées d'un manifeste.
 * @param {{files?: Record<string,string>}} manifest
 * @param {string} prefix
 * @param {string[]} [excludes] chemins exacts à retirer (relatifs à `.claude/`)
 * @returns {string[]} chemins triés
 */
function filesFor(manifest, prefix, excludes = []) {
  const skip = new Set(excludes)
  return Object.keys((manifest && manifest.files) || {})
    .filter((p) => matchesPrefix(p, prefix))
    .filter((p) => !skip.has(p))
    .sort()
}

/**
 * Charge un manifeste depuis le disque.
 * @param {string} path
 * @returns {{files: Record<string,string>}}
 */
function loadManifest(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (!parsed || typeof parsed.files !== 'object' || parsed.files === null) {
    throw new Error(`manifeste invalide (clé "files" absente) : ${path}`)
  }
  return parsed
}

// ── CLI ────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const positional = []
  const excludes = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--exclude') {
      const v = argv[++i]
      if (!v) throw new Error('--exclude attend un chemin')
      excludes.push(v)
    } else if (argv[i].startsWith('--')) {
      throw new Error(`Option inconnue : ${argv[i]}`)
    } else {
      positional.push(argv[i])
    }
  }
  if (positional.length < 2) throw new Error('usage : manifest-files-for.js <manifest.json> <prefixe> [--exclude <chemin>]...')
  return { manifestPath: positional[0], prefix: positional[1], excludes }
}

function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (e) {
    console.error(`✗ ${e.message}`)
    return 1
  }

  let manifest
  try {
    manifest = loadManifest(args.manifestPath)
  } catch (e) {
    console.error(`✗ ${e.message}`)
    return 1
  }

  const list = filesFor(manifest, args.prefix, args.excludes)
  if (list.length === 0) return 3
  process.stdout.write(list.join('\n') + '\n')
  return 0
}

module.exports = { matchesPrefix, filesFor, loadManifest, parseArgs, main }

if (require.main === module) process.exit(main(process.argv.slice(2)))
