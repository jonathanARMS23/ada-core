#!/usr/bin/env node
'use strict'
/**
 * scripts/ada-config-install.js — mise à jour de `~/.ada.json` par les installeurs
 * (install.sh `write_ada_config`, install.ps1 `Write-AdaConfig`).
 *
 * CR1-CORE-01 (contre-revue 2026-10-15) : les installeurs écrivaient `~/.ada.json` hors protocole
 * (`catch {}` ⇒ `{}` puis `writeFileSync` direct) : une config illisible était REMPLACÉE en silence
 * (budget, providers.allowApiSpend, schedules, sources de skills perdus). Ce helper applique le
 * protocole commun (`coordinator/lib/atomic-json.js` → `updateJsonSync` : verrou `wx`, tmp unique
 * + fsync + `.bak` + rename) et ne réimplémente rien côté shell/PowerShell.
 *
 * Entrées (variables d'environnement, jamais interpolées dans du code) :
 *   ADA_CFG_PATH            chemin de ~/.ada.json (obligatoire)
 *   ADA_BOOTSTRAP_PROFILE   activeProfile si aucun n'est encore défini
 *   ADA_SOURCE_DIR_ENV      sourceDir
 *   ADA_UI_DIR_ENV          uiDir (optionnel)
 *   ADA_NEW_PROFILES_JSON   tableau JSON des profils de la sélection en cours
 *   ADA_VERSION_ENV         version installée
 *
 * Sorties : 0 = écrit ; 78 (EX_CONFIG) = principal ET `.bak` illisibles, RIEN n'est écrit ;
 * 75 (EX_TEMPFAIL) = verrou tenu par un autre processus vivant ; 64 = usage.
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const atomicJson = require('../coordinator/lib/atomic-json.js')

/** Applique la mise à jour de l'installeur à `cfg` (même logique que l'ancien bloc inline). PURE hors fs.existsSync. */
function applyInstall(cfg, env = process.env, home = os.homedir()) {
  if (!cfg.activeProfile) cfg.activeProfile = env.ADA_BOOTSTRAP_PROFILE
  cfg.sourceDir = env.ADA_SOURCE_DIR_ENV
  if (env.ADA_UI_DIR_ENV) cfg.uiDir = env.ADA_UI_DIR_ENV
  const newProfiles = JSON.parse(env.ADA_NEW_PROFILES_JSON || '[]')
  // Union puis élagage : un profil supprimé du disque ne doit pas rester listé.
  cfg.installedProfiles = [...new Set([...(cfg.installedProfiles ?? []), ...newProfiles])]
    .filter(n => fs.existsSync(path.join(home, '.' + n)))
  cfg.installedAt = new Date().toISOString()
  cfg.version = env.ADA_VERSION_ENV
  return cfg
}

function main(env = process.env) {
  const cfgPath = env.ADA_CFG_PATH
  if (!cfgPath) { process.stderr.write('ada-config-install : ADA_CFG_PATH manquant\n'); return 64 }
  try {
    atomicJson.updateJsonSync(cfgPath, cfg => applyInstall(cfg, env))
    return 0
  } catch (e) {
    if (e instanceof atomicJson.ConfigCorruptError) {
      process.stderr.write(`✗ ${e.message}\n  L'installeur n'a PAS modifié ${cfgPath}.\n`)
      return atomicJson.CONFIG_EXIT_CODE
    }
    if (e instanceof atomicJson.ConfigLockTimeoutError) {
      process.stderr.write(`✗ ${e.message}\n`)
      return 75
    }
    process.stderr.write(`✗ écriture de ${cfgPath} impossible : ${e && e.message}\n`)
    return 1
  }
}

module.exports = { applyInstall, main }

if (require.main === module) process.exit(main())
