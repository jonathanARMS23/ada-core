'use strict'
/**
 * coordinator/lib/run-protocol.js — version du CONTRAT CLI/JSON de run.js (R-CORE-14).
 *
 * Le binaire `ada` du dépôt et Nest pilotent la COPIE runtime `<profil>/coordinator/run.js`
 * (synchronisée par install.sh) : sans poignée de main, un runtime en retard échouait en erreurs
 * opaques (« run.js next --json illisible »). `node run.js protocol` rend
 * `{"protocol": RUN_PROTOCOL, "exitCodes": {...}}` ; l'appelant compare avec SA copie de ce module.
 *
 * Incrémenter RUN_PROTOCOL à chaque changement incompatible des arguments, des sorties JSON
 * (`next --json`, `RUN_ID:`) ou des codes de sortie de run.js.
 *   1 — 2026-10-12 : `start` sort en 3 si la phase est déjà exécutée par un processus vivant ;
 *       phases `running` porteuses de `owner`/`ownerPid`/`attemptId` ; verrou à propriétaire.
 */
const RUN_PROTOCOL = 1
const EXIT_CODES = { ok: 0, error: 1, alreadyRunning: 3, configCorrupt: 78 }
module.exports = { RUN_PROTOCOL, EXIT_CODES }
