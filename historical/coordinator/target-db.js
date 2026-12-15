'use strict'
/**
 * coordinator/target-db.js — base CIBLE d'un pipeline à effet de bord (snapshot,
 * migration, restauration).
 *
 * Re-mesure RM1 (défaut 4) : en mode Tâche, la phase héritait de la
 * `DATABASE_URL` de l'API Nest — snapshot et restauration visaient la base de
 * l'API. La base cible n'est donc JAMAIS lue dans `DATABASE_URL` : elle vient
 *   1. de `ADA_TARGET_DATABASE_URL` (environnement — posée par Nest pour une
 *      phase, à partir du projet du workspace, ou par l'utilisateur en CLI) ;
 *   2. du projet : `<projet>/.ada/project.json` (`targetDatabaseUrl`), puis
 *      `<projet>/.env` (ligne `ADA_TARGET_DATABASE_URL=…`).
 * Absente ⇒ `null` : l'appelant refuse explicitement (jamais de repli).
 *
 * Module sans dépendance (le même contrat est réimplémenté côté Nest :
 * `ada-api-nest/src/orchestration/phase-env.ts`).
 */

const fs = require('fs')
const { join, isAbsolute } = require('path')

const TARGET_ENV = 'ADA_TARGET_DATABASE_URL'
const MISSING_HINT = `base cible absente : définir ${TARGET_ENV} (environnement), « targetDatabaseUrl » dans <projet>/.ada/project.json ou ${TARGET_ENV}=… dans <projet>/.env — la DATABASE_URL ambiante (celle de l'API) n'est jamais utilisée`

function isPgUrl(v) {
  return typeof v === 'string' && /^postgres(ql)?:\/\/\S+$/.test(v.trim())
}

/** Valeur d'une clé dans un fichier .env (KEY=val, guillemets simples/doubles, `export` toléré). */
function readDotenvValue(file, key) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch { return null }
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line)
    if (!m || m[1] !== key) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    else v = v.replace(/\s+#.*$/, '')
    return v || null
  }
  return null
}

/**
 * @param {{ env?: Record<string, string|undefined>, projectDir?: string|null }} [opts]
 * @returns {{ url: string|null, source: string|null }}
 */
function resolveTargetDatabaseUrl({ env = process.env, projectDir = null } = {}) {
  const fromEnv = env[TARGET_ENV]
  if (isPgUrl(fromEnv)) return { url: fromEnv.trim(), source: 'env' }
  if (projectDir && isAbsolute(projectDir)) {
    try {
      const pj = JSON.parse(fs.readFileSync(join(projectDir, '.ada', 'project.json'), 'utf8'))
      if (pj && isPgUrl(pj.targetDatabaseUrl)) return { url: pj.targetDatabaseUrl.trim(), source: '.ada/project.json' }
    } catch { /* absent ou illisible : source suivante */ }
    const v = readDotenvValue(join(projectDir, '.env'), TARGET_ENV)
    if (isPgUrl(v)) return { url: v.trim(), source: '.env' }
  }
  return { url: null, source: null }
}

module.exports = { TARGET_ENV, MISSING_HINT, resolveTargetDatabaseUrl, readDotenvValue, isPgUrl }
