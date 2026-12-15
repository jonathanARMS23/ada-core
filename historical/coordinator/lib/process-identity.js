'use strict'
/**
 * coordinator/lib/process-identity.js — identité d'un processus (ppid, date de démarrage, nom)
 * via `ps`, pour le propriétaire d'une phase `running` (R-CORE-03/04 : pid + date de démarrage
 * détectent un pid réutilisé).
 *
 * R-PERF-01 — `ps` est un binaire setuid : 3–4 ms depuis un shell, mais ≈ 200 ms par appel
 * mesurés dans le plan de contrôle (banc e2e `task-latency-codex`), soit +200 ms sur CHAQUE
 * `run.start`. Le plan de contrôle calcule donc SA propre identité une seule fois, en tâche de
 * fond au démarrage (`primeSelfIdentity`), et la transmet au sous-processus `run.js start`
 * (`ownerEnv` → ADA_RUN_OWNER_PID + ADA_RUN_OWNER_START) : plus aucun `ps` sur le chemin chaud,
 * même garantie (pid + date de démarrage enregistrés).
 */
const { spawnSync, execFile } = require('child_process')

/**
 * CR1-CORE-04 (contre-revue 2026-10-15) — `lstart` est rendu dans le fuseau (et la langue) du
 * processus qui appelle `ps` : un propriétaire enregistré sous un TZ et vérifié sous un autre
 * était déclaré « pid réutilisé » ⇒ phase vivante relancée (double exécution). `ps` est donc
 * TOUJOURS appelé avec `TZ=UTC LC_ALL=C`, et la date enregistrée porte le suffixe ` UTC` :
 * « Tue Oct 13 13:12:03 2026 UTC » (format v2, auto-descriptif).
 * Format antérieur (sans suffixe, heure locale d'un fuseau inconnu) : INDÉCIDABLE (`sameStart`
 * ⇒ null, jamais un faux « mort »). CR2-CORE-03 : la tolérance « multiple de 15 min » est
 * supprimée (un pid réutilisé sur 300 était pris pour le propriétaire vivant) ; `lib/` n'a jamais
 * été publié, seuls des états de développement antérieurs à CR1 portent l'ancien format.
 */
const LSTART_RE = /^\S+ \S+ \d+ [\d:]+ \d{4}( UTC)?$/
const PS_ARGS = pid => ['-o', 'ppid=,lstart=,comm=', '-p', String(pid)]
const PS_ENV = () => ({ ...process.env, TZ: 'UTC', LC_ALL: 'C', LANG: 'C' })

/** Sortie de `ps` lancé sous TZ=UTC (PS_ENV) ⇒ date suffixée ` UTC`. @returns {{ppid:number, start:string, comm:string}|null} */
function parsePs(stdout, { utc = true } = {}) {
  const m = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(String(stdout || '').trim())
  return m ? { ppid: Number(m[1]), start: m[2].replace(/\s+/g, ' ') + (utc ? ' UTC' : ''), comm: m[3].trim() } : null
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Date `lstart` ⇒ {ms (champs lus comme UTC), utc (format v2)} ; null si illisible (autre locale). PURE. */
function startEpoch(s) {
  const m = /^\S+ (\S+) +(\d+) (\d+):(\d+):(\d+) (\d{4})( UTC)?$/.exec(String(s || '').trim().replace(/\s+/g, ' '))
  if (!m) return null
  const mon = MONTHS.indexOf(m[1])
  if (mon < 0) return null
  const ms = Date.UTC(Number(m[6]), mon, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]))
  return Number.isFinite(ms) ? { ms, utc: !!m[7] } : null
}

/**
 * La date enregistrée `recorded` désigne-t-elle le processus démarré à `actual` ?
 * true / false (pid réutilisé) / null (indécidable : format illisible ⇒ l'appelant ne conclut
 * JAMAIS à la mort). Seules deux dates v2 (UTC) sont comparées : égalité à 1 s près. Toute
 * date hors format v2 (ancien format sans suffixe, autre locale) ⇒ null (CR2-CORE-03). PURE.
 */
function sameStart(recorded, actual) {
  if (!recorded || !actual) return null
  const r = startEpoch(recorded)
  const a = startEpoch(actual)
  if (!r || !a || !r.utc || !a.utc) return null
  return Math.abs(r.ms - a.ms) / 1000 <= 1
}

function supported(pid) {
  return process.platform !== 'win32' && Number.isInteger(pid) && pid > 0
}

/** Synchrone. @returns {{ppid:number, start:string, comm:string}|null} (null : ps indisponible ou pid absent) */
function processInfo(pid) {
  if (!supported(pid)) return null
  try {
    const r = spawnSync('ps', PS_ARGS(pid), { encoding: 'utf8', timeout: 3000, env: PS_ENV() })
    if (r.status !== 0 || !r.stdout) return null
    return parsePs(r.stdout)
  } catch { return null }
}

/** Asynchrone (n'occupe pas la boucle d'événements). @returns {Promise<{ppid,start,comm}|null>} */
function processInfoAsync(pid) {
  if (!supported(pid)) return Promise.resolve(null)
  return new Promise(resolve => {
    try {
      execFile('ps', PS_ARGS(pid), { encoding: 'utf8', timeout: 3000, env: PS_ENV() }, (err, stdout) => resolve(err ? null : parsePs(stdout)))
    } catch { resolve(null) }
  })
}

// ── Identité de CE processus (immuable pendant sa vie : calculée une fois) ──────────────────
let selfStartCache = null
let selfPriming = null

/** Lance (une fois) le calcul asynchrone de la date de démarrage de ce processus. */
function primeSelfIdentity() {
  if (selfStartCache || selfPriming) return selfPriming || Promise.resolve(selfStartCache)
  selfPriming = processInfoAsync(process.pid).then(info => {
    if (info && LSTART_RE.test(info.start)) selfStartCache = info.start
    return selfStartCache
  }).finally(() => { selfPriming = null })
  return selfPriming
}

/** Date de démarrage de ce processus si déjà connue (jamais de `ps` ici), sinon null. */
function selfStart() { return selfStartCache }

/**
 * Variables à transmettre à un `run.js start` enfant dont CE processus est le propriétaire.
 * Vide tant que l'identité n'est pas connue : l'enfant retombe alors sur `ps` (comportement initial).
 */
function ownerEnv() {
  return selfStartCache ? { ADA_RUN_OWNER_PID: String(process.pid), ADA_RUN_OWNER_START: selfStartCache } : {}
}

module.exports = { LSTART_RE, parsePs, startEpoch, sameStart, processInfo, processInfoAsync, primeSelfIdentity, selfStart, ownerEnv }
