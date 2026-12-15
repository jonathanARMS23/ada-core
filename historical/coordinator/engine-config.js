'use strict'
/**
 * coordinator/engine-config.js — L16 : le noyau lit engines.yaml et choisit le moteur.
 *
 * Lot C (audit multi-moteur 2026-10-10, RC4) — plus aucune règle de routage ici : la décision
 * est celle de `engine-decide.js#decide` (module pur partagé avec Nest, port prouvé équivalent),
 * la validation celle de `engine-decide.js#validateEnginesConfig` (même règle que Nest).
 *  - chemin : `$CLAUDE_CONFIG_DIR/engines.yaml` dès qu'un profil est désigné (fichier absent ⇒
 *    « non configuré », JAMAIS de repli silencieux sur `<dépôt>/.ada/engines.yaml`, audit 7c/S8) ;
 *    sans profil : `<dépôt>/.ada/engines.yaml`. L'exemple `.ada/engines.yaml.example` n'est JAMAIS chargé.
 *  - fichier absent → compat : claude_code seul (+ le moteur demandé par `--engine` s'il a été sondé
 *    avec succès, en abonnement). Fichier invalide → aucun candidat (jamais permissif).
 *  - ordre de décision, classe de capacité, stride : voir l'en-tête de `engine-decide.js`.
 *  - sonde légère `<bin> --version` (timeout court, cache TTL) → engine-registry.recordProbe.
 *  - tiers Codex : lus dans `$CODEX_HOME/models_cache.json` (visibility=list, tri priority) ; tier 3 =
 *    meilleure priorité, tier 2 = `model` de config.toml s'il est listé sinon 2e, tier 1 = dernier listé.
 *    Cache absent → null (aucune table inventée).
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const ENGINE_KEYS = ['claude_code', 'codex']
const DEFAULT_ENGINE = 'claude_code'

// ── YAML minimal (maps imbriquées, scalaires, maps inline `{a: 1}`, commentaires) ──
function stripComment(line) {
  let q = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (q) { if (ch === q) q = null } else if (ch === '"' || ch === "'") q = ch
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}
function scalar(s) {
  const t = s.trim()
  if (t === '') return null
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null' || t === '~') return null
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t)
  if (/^(".*"|'.*')$/.test(t)) return t.slice(1, -1)
  if (t[0] === '{' && t[t.length - 1] === '}') {
    const out = {}
    const inner = t.slice(1, -1).trim()
    if (!inner) return out
    for (const part of inner.split(',')) {
      const i = part.indexOf(':')
      if (i < 0) continue
      out[safeYamlKey(part.slice(0, i).trim().replace(/^["']|["']$/g, ''))] = scalar(part.slice(i + 1))
    }
    return out
  }
  return t
}
/** NEW-7 (re-vérif 2026-10-09) — aucune clé ne peut remplacer un prototype. */
function safeYamlKey(key) {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error(`YAML : clé interdite « ${key} »`)
  return key
}
function parseSimpleYaml(text) {
  const root = {}
  const stack = [{ indent: -1, obj: root }]
  for (const raw of String(text).split(/\r?\n/)) {
    const line = stripComment(raw).replace(/\s+$/, '')
    if (!line.trim()) continue
    const indent = line.match(/^ */)[0].length
    const m = line.trim().match(/^([^:]+?):(?:\s+(.*))?$/)
    if (!m) throw new Error(`YAML non supporté : « ${line.trim()} »`)
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1].obj
    const key = safeYamlKey(m[1].trim().replace(/^["']|["']$/g, ''))
    if (m[2] === undefined || m[2].trim() === '') {
      const child = {}
      parent[key] = child
      stack.push({ indent, obj: child })
    } else parent[key] = scalar(m[2])
  }
  return root
}

// ── Chargement / validation ───────────────────────────────────────────────────
function repoRoot() { return path.join(__dirname, '..', '..') }

/** Racine du dépôt contenant `.ada/` : copie source (coordinator/../..) puis `sourceDir` de ~/.ada.json (profil installé). Jamais `~/.ada/`. */
function repoRootWithAda(env = process.env) {
  const home = path.resolve(os.homedir())
  const cands = [repoRoot()]
  try {
    const cfgPath = env.ADA_CONFIG_PATH || path.join(os.homedir(), '.ada.json')
    const sd = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).sourceDir
    if (typeof sd === 'string' && sd) cands.push(path.resolve(sd, '..'), path.resolve(sd))
  } catch { /* ~/.ada.json absent ou illisible */ }
  for (const c of cands) {
    if (path.resolve(c) === home) continue // HOME/.ada n'est pas un dépôt
    if (fs.existsSync(path.join(c, '.ada'))) return c
  }
  return repoRoot()
}

/**
 * Même règle que Nest (`resolveEnginesConfigPath`) : profil désigné (`CLAUDE_CONFIG_DIR`) ⇒
 * `<profil>/engines.yaml`, présent ou non (absent = non configuré, jamais un repli silencieux sur
 * la configuration du dépôt : audit 7c/S8) ; sans profil ⇒ `<dépôt>/.ada/engines.yaml`.
 */
function resolveEnginesYamlPath(env = process.env) {
  if (env.CLAUDE_CONFIG_DIR) return path.join(env.CLAUDE_CONFIG_DIR, 'engines.yaml')
  return path.join(repoRootWithAda(env), '.ada', 'engines.yaml')
}

/** Validateur PARTAGÉ (lot C) : même règle que Nest. Lève une erreur lisible. */
function validate(raw) {
  const r = require('./engine-decide.js').validateEnginesConfig(raw)
  if (!r.ok) throw new Error(r.errors.join(' ; '))
  return r.config
}

/**
 * Mesure L4 — un engines.yaml invalide était ignoré SANS LOG (routage ensuite en
 * `no_candidate`). Avertissement explicite sur stderr + journal, une seule fois
 * par version du fichier (chemin + mtime + taille) pour ne pas inonder les logs.
 */
const warnedInvalid = new Set()
function warnInvalidEngines(filePath, message) {
  let sig = filePath
  try { const st = fs.statSync(filePath); sig = `${filePath}:${st.mtimeMs}:${st.size}` } catch {}
  if (warnedInvalid.has(sig)) return
  warnedInvalid.add(sig)
  const text = `[engines] ⚠ ${message} — fichier ignoré : aucun moteur activé tant qu'il n'est pas corrigé (ada doctor)`
  try { process.stderr.write(text + '\n') } catch {}
  try { require('./logger').warn('engines', 'engines.yaml invalide — aucun moteur activé', { path: filePath, error: message }) } catch {}
}

/** @returns {{configured:boolean, path:string, config:object|null, error?:string}} */
function loadEngines(filePath = resolveEnginesYamlPath()) {
  if (!fs.existsSync(filePath)) return { configured: false, path: filePath, config: null }
  try {
    const config = validate(parseSimpleYaml(fs.readFileSync(filePath, 'utf8')))
    return { configured: true, path: filePath, config }
  } catch (e) {
    const error = `engines.yaml invalide (${filePath}) : ${e.message}`
    warnInvalidEngines(filePath, error)
    return { configured: false, path: filePath, config: null, error }
  }
}

/**
 * Moteurs activés et prêts — même sémantique que Nest (`computeReadiness`) : fichier absent ou invalide
 * ⇒ AUCUN moteur (jamais de défaut permissif) ; `usage_mode: api` reste candidat mais seulement avec un
 * budget API non nul (`api_budget.daily_usd` ou `per_task_usd` > 0).
 */
function candidatesOf(state) {
  if (!state.configured) return []
  const budget = (state.config && state.config.api_budget) || {}
  const hasBudget = Number(budget.daily_usd) > 0 || Number(budget.per_task_usd) > 0
  return ENGINE_KEYS.filter(k => {
    const e = state.config.engines[k]
    if (!e || e.enabled !== true) return false
    return (e.usage_mode || 'subscription') !== 'api' || hasBudget
  })
}

/** `usage_mode` d'un moteur dans la config (défaut subscription). */
function usageModeOf(state, engine) {
  const e = state && state.config && state.config.engines && state.config.engines[engine]
  return (e && e.usage_mode) || 'subscription'
}

// ── Sélection ─────────────────────────────────────────────────────────────────────────────
/**
 * Adaptateur noyau de `engine-decide.decide()` (lot C) : traduit sondes, quotas et charge du
 * noyau en entrée de la décision unique, puis rend la forme historique de `selectEngine`.
 * @param {{state:object, hint?:string|null, agent?:string|null, phaseType?:string|null, phaseId?:string|null,
 *          text?:string|null, capability?:string|null, subclass?:string|null, classification?:object|null,
 *          tier?:number, probes?:Record<string,{available:boolean}>,
 *          quotas?:Record<string,{state:string, kind?:string, resetAt?:string}|null>, fallbackFrom?:string|null,
 *          pins?:Record<string,boolean>, stride?:object|null, reserved?:object|null,
 *          load?:Record<string,{active?:number, queued?:number, avgMs?:number}>, models?:Record<string,string|null>,
 *          superPower?:boolean, superPowerBlocked?:Record<string,string>|null}} o  `superPower` (lot SP1) : indice explicite.
 *   `quotas` (E13) : quotas actifs du registre ; `fallbackFrom` : moteur dont on sort sur quota.
 * @returns {{engine:string|null, source:string, reason:string, candidates:string[], usageMode:string|null,
 *            capability:string, subclass:string|null, fallbackUsed:boolean, model:string|null,
 *            strideKey:string|null, stridePool?:string[], excludedByQuota?:string[], resetAt?:string|null,
 *            fallbackFrom?:string, refusal?:string}}
 */
function selectEngine(o) {
  const { decide } = require('./engine-decide.js')
  if (o.hint && !ENGINE_KEYS.includes(o.hint)) {
    return { engine: null, source: 'refused', reason: `moteur demandé inconnu « ${o.hint} » (attendu : ${ENGINE_KEYS.join(' | ')})`, candidates: [], usageMode: null,
      capability: 'standard', subclass: null, fallbackUsed: false, model: null, strideKey: null, refusal: 'engine_disabled' }
  }
  const probes = o.probes || {}
  const quotas = o.quotas || {}
  const load = o.load || {}
  const engines = {}
  for (const e of ENGINE_KEYS) {
    const q = quotas[e] && quotas[e].state === 'quota_exhausted' ? { kind: quotas[e].kind || 'quota', resetAt: quotas[e].resetAt || null } : null
    engines[e] = {
      ready: !(probes[e] && probes[e].available === false),
      explicitOk: !!(probes[e] && probes[e].available === true),
      quota: q,
      ...(load[e] || {}),
      ...(probes[e] && probes[e].available === false ? { reason: `sonde en échec (${probes[e].error || 'indisponible'})` } : {}),
    }
  }
  const phaseId = o.phaseId || o.phaseType || null
  const d = decide({
    task: { phaseId, agent: o.agent || null, tier: o.tier, text: o.text || null, capability: o.capability || null,
      subclass: o.subclass || null, classification: o.classification || null },
    config: { configured: !!o.state.configured, error: o.state.error || null, config: o.state.config || null },
    engines, hint: o.hint || null, hintSource: '--engine', fallbackFrom: o.fallbackFrom || null,
    pins: o.pins || {}, stride: o.stride || null, reserved: o.reserved || null, models: o.models || null,
    // Lot SP1 — Super Power : indice explicite (--super-power) > engines.yaml `super_power` ; montée
    // bloquée par moteur (pré-contrôle du sous-plafond).
    ...(typeof o.superPower === 'boolean' ? { superPower: o.superPower } : {}),
    ...(o.superPowerBlocked ? { superPowerBlocked: o.superPowerBlocked } : {}),
  })
  const available = candidatesOf(o.state).filter(e => !(probes[e] && probes[e].available === false))
  const excludedByQuota = available.filter(e => engines[e].quota)
  const resets = excludedByQuota.map(e => engines[e].quota.resetAt).filter(Boolean).sort()
  const quotaInfo = excludedByQuota.length ? { excludedByQuota, resetAt: resets[0] || null } : {}
  const absentHint = !o.state.configured && !o.state.error && d.status === 'selected' && d.engine !== DEFAULT_ENGINE && d.source === 'explicit'
  return {
    engine: d.status === 'selected' ? d.engine : null,
    source: d.status === 'selected' ? (d.source === 'explicit' ? 'hint' : d.source) : 'refused',
    reason: absentHint ? `${d.reason} — engines.yaml absent (${o.state.path}) : choix explicite --engine, mode abonnement` : d.reason,
    candidates: d.candidates,
    usageMode: d.status === 'selected' ? (absentHint ? 'subscription' : d.usageMode) : null,
    capability: d.capability, subclass: d.subclass, fallbackUsed: d.fallbackUsed, model: d.model || null,
    strideKey: d.strideKey || null, ...(d.stridePool ? { stridePool: d.stridePool, strideUnits: d.strideUnits } : {}),
    ...(d.refusal ? { refusal: d.refusal } : {}),
    ...(d.fallbackFrom ? { fallbackFrom: d.fallbackFrom } : {}),
    superPower: d.superPower || { requested: false, applied: false },
    ...quotaInfo,
    ...(d.status === 'refused' && d.resetAt ? { resetAt: d.resetAt } : {}),
  }
}

// ── Sonde ─────────────────────────────────────────────────────────────────────
function defaultProbeCacheFile(env = process.env) {
  const dir = require('./lib/profile-dir.js').profileDir({ env: env, from: __dirname })
  return path.join(dir, 'coordinator', 'engine-probe-cache.json')
}

/**
 * `<bin> --version`, timeout court, résultat mis en cache (TTL) et enregistré via recordProbe.
 * @param {string} engine
 * @param {{bin?:string, timeoutMs?:number, ttlMs?:number, now?:number, cacheFile?:string,
 *          recordProbe?:Function}} [o]
 */
function probeEngine(engine, o = {}) {
  const now = o.now ?? Date.now()
  const ttl = o.ttlMs ?? 10 * 60 * 1000
  const cacheFile = o.cacheFile || defaultProbeCacheFile()
  let cache = {}
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) } catch { /* cache absent */ }
  const hit = cache[engine]
  // Mesure L3 (rapport n°6) — seul un SUCCÈS est resservi depuis le cache : une sonde en échec
  // (binaire absent, timeout) est refaite à chaque sélection (sinon 10 min de refus après un
  // `codex` installé ou réparé entre-temps).
  if (hit && typeof hit.at === 'number' && now - hit.at < ttl && hit.bin === (o.bin || null) &&
      hit.result && hit.result.available === true) return hit.result

  let result
  if (!o.bin || !fs.existsSync(o.bin)) result = { available: false, version: null, error: 'binaire introuvable' }
  else {
    const r = spawnSync(o.bin, ['--version'], { shell: false, encoding: 'utf8', timeout: o.timeoutMs ?? 3000, stdio: ['ignore', 'pipe', 'pipe'] })
    if (r.error) result = { available: false, version: null, error: r.error.code === 'ETIMEDOUT' ? 'timeout' : r.error.message }
    else if (r.status !== 0) result = { available: false, version: null, error: `exit ${r.status}` }
    else result = { available: true, version: String(r.stdout || '').trim().split('\n')[0].slice(0, 100), error: null }
  }
  try {
    const record = o.recordProbe || require('./engine-registry.js').recordProbe
    record(engine, { verified: result.available, probedAt: new Date(now).toISOString() })
  } catch { /* le cache d'état ne doit jamais casser la sélection */ }
  try {
    cache[engine] = { at: now, bin: o.bin || null, result }
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
    fs.writeFileSync(cacheFile, JSON.stringify(cache))
  } catch { /* cache best-effort */ }
  return result
}

// ── Tiers Codex ───────────────────────────────────────────────────────────────
function codexHome(env = process.env) { return env.CODEX_HOME || path.join(os.homedir(), '.codex') }

/**
 * Environnement de lecture des tiers Codex hors exécution (C13) : le CODEX_HOME
 * du PROFIL (`<CLAUDE_CONFIG_DIR>/codex`, règle M6) s'il porte un cache de
 * modèles, sinon l'environnement tel quel (CODEX_HOME puis ~/.codex).
 */
function codexTierEnv(env = process.env) {
  if (env.CLAUDE_CONFIG_DIR) {
    const prof = path.join(env.CLAUDE_CONFIG_DIR, 'codex')
    if (fs.existsSync(path.join(prof, 'models_cache.json'))) return { ...env, CODEX_HOME: prof }
  }
  return env
}

function loadCodexTiers(env = process.env) {
  const home = codexHome(env)
  let models
  try { models = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8')).models } catch { return null }
  if (!Array.isArray(models)) return null
  const listed = models.filter(m => m && m.visibility === 'list' && typeof m.slug === 'string')
    .sort((a, b) => (a.priority ?? 1e9) - (b.priority ?? 1e9)).map(m => m.slug)
  if (listed.length === 0) return null
  let configured = null
  try {
    const m = fs.readFileSync(path.join(home, 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m)
    configured = m ? m[1] : null
  } catch { /* pas de config.toml */ }
  const mid = configured && listed.includes(configured) ? configured : (listed[1] || listed[0])
  return { 1: listed[listed.length - 1], 2: mid, 3: listed[0] }
}

/** Peuple ENGINES.codex.tiers (in place) ; `tiers` null → inchangé. */
function applyCodexTiers(tiers, models = require('./models.js')) {
  if (!tiers) return false
  Object.assign(models.ENGINES.codex.tiers, tiers)
  models.ENGINES.codex.verified = true
  return true
}

module.exports = {
  ENGINE_KEYS, DEFAULT_ENGINE, parseSimpleYaml, resolveEnginesYamlPath, loadEngines, candidatesOf, usageModeOf,
  selectEngine, probeEngine, defaultProbeCacheFile, loadCodexTiers, applyCodexTiers, codexTierEnv,
}
