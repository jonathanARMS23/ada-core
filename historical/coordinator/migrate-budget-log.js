#!/usr/bin/env node
/**
 * coordinator/migrate-budget-log.js — F1c : migration d'UN journal (JSON, un
 * tableau réécrit en entier) vers le format append-only shardé par mois
 * utilisé depuis F1b (`<prefix>-YYYY-MM.ndjson`). F1b a converti les DEUX
 * journaux de budget-guard.js selon le même mécanisme — `budget-log.json` ET
 * `delegation-log.json` — et ce script migre l'un ou l'autre indifféremment :
 * le préfixe de shard est dérivé du nom de fichier passé en argument
 * (`basename(sourceFile)` sans `.json`), pas codé en dur sur `budget-log`.
 *
 * Rien ne s'exécute au `require()`. E07 (2026-10-09) : budget-guard.js appelle
 * `migrate()` automatiquement au premier accès à un journal si l'ancien
 * `<prefix>.json` est encore là (verrou O_EXCL, opt-out ADA_NO_BUDGET_MIGRATION=1).
 * Le CLI reste disponible pour une migration manuelle ou un --dry-run.
 *
 *   node .claude/coordinator/migrate-budget-log.js                     # budget-log.json (défaut)
 *   node .claude/coordinator/migrate-budget-log.js <chemin.json>       # ex: delegation-log.json
 *   node .claude/coordinator/migrate-budget-log.js --dry-run           # n'écrit rien
 *
 * Garanties (les trois exigences de F1c) :
 *   (a) la source n'est JAMAIS supprimée ni tronquée — elle est renommée en
 *       `.bak` une fois les shards écrits, et uniquement à ce moment-là ;
 *   (b) fail-closed : le nombre de lignes réellement écrites sur disque est
 *       recompté et comparé au nombre d'entrées source. Au moindre écart, les
 *       fichiers temporaires sont supprimés, rien n'est publié, et une erreur
 *       explicite est levée ;
 *   (c) idempotente : relancée, elle ne duplique rien — soit la source a déjà
 *       été renommée (no-op), soit le `.bak` atteste d'une migration déjà
 *       faite et la relance est refusée.
 */

'use strict'

const { readFileSync, writeFileSync, appendFileSync, existsSync, renameSync, unlinkSync } = require('fs')
const { basename } = require('path')

const { _paths } = require('./budget-guard.js')

/**
 * Convertit un journal JSON en shards NDJSON mensuels.
 *
 * @param {string} [sourceFile]  défaut : le budget-log.json du LOG_DIR courant
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {{ migrated: number, shards: string[], reason?: string }}
 * @throws {Error} source illisible, JSON invalide/tronqué, racine non-tableau,
 *                 écart de comptage, ou migration déjà effectuée.
 */
function migrate(sourceFile = _paths.LOG_FILE, opts = {}) {
  const bak = sourceFile + '.bak'

  // Idempotence, cas 1 : la source a déjà été consommée par un passage
  // précédent (elle est devenue `.bak`). No-op, surtout pas une erreur.
  if (!existsSync(sourceFile)) {
    return { migrated: 0, shards: [], reason: 'source absente — rien à migrer' }
  }

  // Idempotence, cas 2 : un `.bak` existe alors qu'une source est de nouveau
  // en place (restaurée à la main, ou nouveau fichier écrit par une version
  // pré-F1b). Rejouer dupliquerait les entrées déjà présentes dans les shards.
  if (existsSync(bak)) {
    throw new Error(
      `Migration déjà effectuée : ${bak} existe. Refus pour ne pas dupliquer les entrées. ` +
      `Si tu veux vraiment rejouer, déplace ou supprime ce .bak en connaissance de cause.`
    )
  }

  const prefix = basename(sourceFile).replace(/\.json$/, '')

  let raw
  try {
    raw = readFileSync(sourceFile, 'utf8')
  } catch (err) {
    throw new Error(`Lecture impossible de ${sourceFile} : ${err.message}. Rien n'a été écrit.`)
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(
      `JSON invalide ou tronqué dans ${sourceFile} : ${err.message}. ` +
      `Rien n'a été écrit, la source est intacte.`
    )
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Format inattendu dans ${sourceFile} : un tableau JSON était attendu, reçu ${typeof parsed}. ` +
      `Rien n'a été écrit, la source est intacte.`
    )
  }

  // Regroupement par mois UTC. Une entrée au `ts` absent ou invalide part dans
  // le shard du mois courant plutôt que d'être écartée : les agrégats filtrent
  // déjà les ts invalides, donc elle ne fausse aucun total, mais elle n'est
  // pas perdue — le comptage fail-closed l'exige et l'historique la conserve.
  /** @type {Map<string, string[]>} */
  const byShard = new Map()
  for (const entry of parsed) {
    const t = new Date(entry?.ts).getTime()
    const target = _paths.shardPath(prefix, isNaN(t) ? new Date() : new Date(t))
    if (!byShard.has(target)) byShard.set(target, [])
    byShard.get(target).push(JSON.stringify(entry))
  }

  if (opts.dryRun) {
    return { migrated: parsed.length, shards: [...byShard.keys()], reason: 'dry-run — rien écrit' }
  }

  // Phase 1 — préparation dans des temporaires, puis RELECTURE sur disque pour
  // recompter. On ne fait confiance ni au comptage en mémoire ni à l'écriture.
  /** @type {Array<[string, string]>} tmp → shard final */
  const temps = []
  try {
    for (const [target, lines] of byShard) {
      const tmp = `${target}.migrating-${process.pid}`
      writeFileSync(tmp, lines.join('\n') + '\n', 'utf8')
      temps.push([tmp, target])
    }

    const onDisk = temps.reduce(
      (n, [tmp]) => n + readFileSync(tmp, 'utf8').split('\n').filter(l => l.trim()).length,
      0
    )
    if (onDisk !== parsed.length) {
      throw new Error(
        `fail-closed : ${onDisk} lignes préparées sur disque ≠ ${parsed.length} entrées source. ` +
        `Rien n'a été publié, la source est intacte.`
      )
    }
  } catch (err) {
    for (const [tmp] of temps) { try { unlinkSync(tmp) } catch { /* noop */ } }
    throw err
  }

  // Phase 2 — publication. Plafond assumé : un crash entre deux append laisse
  // des shards partiellement remplis avec la source TOUJOURS en place (le
  // rename en .bak est la toute dernière opération). Reprise : supprimer les
  // shards concernés, puis relancer. Acceptable pour un journal local
  // mono-utilisateur ; un vrai commit atomique multi-fichiers imposerait
  // SQLite, écarté par la contre-analyse.
  for (const [tmp, target] of temps) {
    appendFileSync(target, readFileSync(tmp, 'utf8'), 'utf8')
    unlinkSync(tmp)
  }

  // La source n'est jamais supprimée : elle devient le .bak de secours.
  renameSync(sourceFile, bak)

  return { migrated: parsed.length, shards: [...byShard.keys()] }
}

module.exports = { migrate }

// ── CLI ──────────────────────────────────────────────────────────────────────
// Jamais déclenché par un require() : uniquement en exécution directe.
if (require.main === module) {
  const args   = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const source = args.find(a => !a.startsWith('--')) || _paths.LOG_FILE

  try {
    const res = migrate(source, { dryRun })
    if (res.reason) {
      process.stdout.write(`[migrate-budget-log] ${res.reason} (${source})\n`)
    }
    if (res.migrated > 0) {
      process.stdout.write(
        `[migrate-budget-log] ${res.migrated} entrées → ${res.shards.length} shard(s) :\n` +
        res.shards.map(s => `  ${s}\n`).join('') +
        (dryRun ? '' : `[migrate-budget-log] source conservée : ${source}.bak\n`)
      )
    }
  } catch (err) {
    process.stderr.write(`[migrate-budget-log] ÉCHEC : ${err.message}\n`)
    process.exit(1)
  }
}
