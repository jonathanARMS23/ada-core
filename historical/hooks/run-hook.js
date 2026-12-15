#!/usr/bin/env node
'use strict'
/**
 * hooks/run-hook.js — lanceur de hooks PORTABLE (sans shell POSIX).
 *
 * Les commandes de hooks de settings.json étaient écrites en `sh` (H=...; [ -f ]; $?; exit).
 * Sous Windows (cmd/PowerShell) cette syntaxe n'est pas exécutable : comme les hooks de
 * sécurité sont fail-closed, Bash serait bloqué en totalité. Ce lanceur porte la même
 * logique en Node ; la commande installée devient simplement :
 *
 *     node "<profil>/hooks/run-hook.js" <nom-du-hook> <closed|open|stop>
 *
 * Résolution du hook (R-CORE-10, revue de robustesse 2026-10-12) : le hook du PROFIL fait foi.
 *   1. le dossier de ce lanceur (le profil, désigné par chemin absolu), sinon
 *      $CLAUDE_CONFIG_DIR/hooks/<nom>.js en repli (CR1-CORE-06 : jamais l'inverse) ;
 *   2. un hook de PROJET ($CLAUDE_PROJECT_DIR/.claude/hooks/<nom>.js) ne remplace JAMAIS celui du
 *      profil : il ne fait que s'AJOUTER, et seulement sur opt-in explicite `ADA_PROJECT_HOOKS=1`
 *      (développement du dépôt ADA). Les deux hooks reçoivent le même stdin ; en mode closed/stop
 *      le plus strict l'emporte (un 2 de l'un bloque). Avant : un dépôt cloné non fiable
 *      neutralisait pre-bash avec un `.claude/hooks/pre-bash.js` qui sortait en 0.
 *   Le dépôt ADA ouvert comme projet reste fonctionnel : ses commandes `sh` de projet
 *   (`.claude/settings.json`) s'abstiennent quand le settings.json du profil câble déjà le hook via
 *   ce lanceur (sinon double déclenchement), et prennent le relais sans profil ADA installé.
 *
 * Modes (codes de sortie du hook enfant `c`) :
 *   closed  fail-closed : c==0 → 0 ; c==2 → 2 ; tout autre cas (échec, hook absent) → message + 2
 *   open    fail-open   : toujours 0 (`|| true`)
 *   stop    c==2 → 2 (bloque l'arrêt), sinon 0
 *
 * Un seul hook : stdin/stdout/stderr sont hérités (le hook lit le JSON de l'événement sur stdin).
 * Deux hooks (opt-in) : stdin relu et transmis à chacun, stdout de chacun capturé puis réémis en
 * UNE sortie valide (`combineHookResults`, CR3-CORE-01), stderr hérité ; un refus (code 2 ou JSON
 * deny/block) ⇒ code 2 en mode closed/stop. Les deux hooks tournent EN PARALLÈLE sous UNE échéance
 * commune (HOOK_TIMEOUT_MS, CRF-02) ; seul le profil peut émettre une sortie non restrictive
 * (CRF-03) ; `continue:false` est réémis en JSON avec le code 0 (CRF-04).
 */
const { existsSync, readFileSync, writeSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { spawnSync, spawn } = require('node:child_process')

const MODES = new Set(['closed', 'open', 'stop'])
/** Délai maximal d'un hook (< 15 s, le timeout des hooks dans settings.json). */
const HOOK_TIMEOUT_MS = 10_000

/**
 * Hook du PROFIL à lancer (jamais celui du projet), ou null. PURE (env/fs injectables).
 * CR1-CORE-06 — le dossier de CE lanceur fait foi : la commande installée le désigne par chemin
 * absolu (`node "<profil>/hooks/run-hook.js"`), alors que `CLAUDE_CONFIG_DIR` peut être hérité ou
 * redéfini par l'`env` de réglages de projet. Il n'est consulté qu'en repli, si le hook manque ici.
 */
function resolveHook(name, env = process.env, exists = existsSync, here = __dirname) {
  const ownHook = join(here, `${name}.js`)
  if (exists(ownHook)) return ownHook
  const configHook = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, 'hooks', `${name}.js`) : null
  return configHook && exists(configHook) ? configHook : null
}

/**
 * Délai effectif d'un hook. `ADA_HOOK_TIMEOUT_MS` ne peut que le RACCOURCIR : borné à
 * HOOK_TIMEOUT_MS (10 s < 15 s de Claude Code, au-delà duquel le hook est traité en fail-open —
 * CR1-CORE-06 / R-CORE-15). PURE.
 * CR2-CORE-02 : toujours un ENTIER ≥ 1 (spawnSync lève ERR_OUT_OF_RANGE sur 1500.5) ; une valeur
 * < 1 après troncature (0.5) retombe sur le défaut (timeout 0 = aucun délai).
 */
function hookTimeout(env = process.env) {
  const v = Math.floor(Number(env.ADA_HOOK_TIMEOUT_MS))
  return Number.isSafeInteger(v) && v >= 1 ? Math.min(v, HOOK_TIMEOUT_MS) : HOOK_TIMEOUT_MS
}

/** Hook de projet ADDITIONNEL (opt-in ADA_PROJECT_HOOKS=1), distinct du hook du profil, ou null. PURE. */
function resolveProjectHook(name, profileHook, env = process.env, exists = existsSync) {
  if (env.ADA_PROJECT_HOOKS !== '1') return null
  const projectHook = join(env.CLAUDE_PROJECT_DIR || '.', '.claude', 'hooks', `${name}.js`)
  if (!exists(projectHook)) return null
  return profileHook && resolve(profileHook) === resolve(projectHook) ? null : projectHook
}

/** Combine deux codes de sortie : le plus strict l'emporte (2 > échec > 0). PURE. */
function strictest(a, b) {
  if (a === 2 || b === 2) return 2
  if (a !== 0) return a
  return b
}

/** JSON d'un stdout de hook (objet), ou null (vide, texte libre, invalide). PURE. */
function parseHookJson(out) {
  const s = String(out || '').trim()
  if (!s) return null
  try { const j = JSON.parse(s); return j && typeof j === 'object' && !Array.isArray(j) ? j : null } catch { return null }
}

/**
 * Refus porté par un JSON de décision (formats Claude Code) : `permissionDecision: "deny"`
 * (PreToolUse), `decision: "block"` (Stop, PostToolUse…). PURE.
 * CRF-04 — `continue: false` (arrêt total) n'est PAS un refus au sens du code 2 : sur Stop, le code
 * 2 force la poursuite et Claude Code ignore alors stdout (la demande d'arrêt était inversée). Il
 * est traité à part (`isHaltJson`) et réémis en JSON avec le code 0.
 */
function isRefusalJson(j) {
  if (!j) return false
  const hso = j.hookSpecificOutput
  return Boolean((hso && typeof hso === 'object' && hso.permissionDecision === 'deny') || j.decision === 'block')
}

/** Demande d'arrêt total de Claude (`continue: false`). PURE. */
function isHaltJson(j) {
  return Boolean(j && j.continue === false)
}

const joinReason = (a, b) => [a, b].filter(x => typeof x === 'string' && x).join(' | ') || undefined

/**
 * CR3-CORE-01 — combine les sorties de DEUX hooks (profil puis projet) en UNE seule sortie valide.
 * Avant : les deux écrivaient sur le même stdout ⇒ `{deny}{deny}` (JSON invalide, ignoré par
 * Claude Code) + code 0 ⇒ refus perdu. Règles (le plus strict l'emporte) :
 *   - refus = code 2 OU JSON de décision refusant (`isRefusalJson`) ;
 *   - un refus ⇒ stdout = UN JSON fusionné des refus (raisons jointes), `refused: true` ;
 *     aucun JSON de refus (refus par code 2 seulement) ⇒ stdout vide (le code 2 et stderr font foi) ;
 *   - aucun refus ni arrêt ⇒ stdout du PROFIL uniquement (CRF-03 : le hook de projet ne fait que
 *     s'AJOUTER — il peut durcir, jamais assouplir ; un `allow`, un `updatedInput` ou toute autre
 *     sortie non restrictive du projet n'est jamais réémis, même si le profil est muet). Jamais de
 *     concaténation : deux JSON concaténés ne sont pas un JSON ;
 *   - `continue: false` (de l'un ou l'autre : arrêter Claude durcit toujours) ⇒ JSON fusionné,
 *     `halted: true` ; l'appelant le réémet avec le code 0 (CRF-04). Si un refus existe aussi et que
 *     l'événement est PreToolUse, le JSON porte en plus un `deny` explicite.
 * `results` : [{ code, stdout }] dans l'ordre profil, projet. `event` : hook_event_name (facultatif).
 * PURE.
 * @returns {{ code: number|null, stdout: string, refused: boolean, halted: boolean, reasons: string[] }}
 */
function combineHookResults(results, event) {
  const code = results.map(r => r.code).reduce((a, b) => strictest(a, b))
  const parsed = results.map(r => parseHookJson(r.stdout))
  const refused = results.some(r => r.code === 2) || parsed.some(isRefusalJson)
  const halted = parsed.some(isHaltJson)
  const restrictive = parsed.filter(j => isRefusalJson(j) || isHaltJson(j))
  if (!restrictive.length) {
    // Refus par code 2 seulement ⇒ stdout vide (le code 2 et stderr font foi) ; sinon le profil seul.
    const prof = results[0]
    const stdout = !refused && prof && String(prof.stdout || '').trim() ? String(prof.stdout) : ''
    return { code, stdout, refused, halted: false, reasons: [] }
  }
  // Base : le JSON du PROFIL s'il est lui-même restrictif (le profil fait foi pour ses champs
  // annexes) ; sinon un objet vide — seuls les champs RESTRICTIFS du projet sont repris.
  const profileBase = isRefusalJson(parsed[0]) || isHaltJson(parsed[0])
  const merged = profileBase ? { ...parsed[0] } : {}
  if (merged.hookSpecificOutput) merged.hookSpecificOutput = { ...merged.hookSpecificOutput }
  for (const j of profileBase ? restrictive.slice(1) : restrictive) {
    const hso = j.hookSpecificOutput
    if (hso && hso.permissionDecision === 'deny') {
      const cur = merged.hookSpecificOutput && merged.hookSpecificOutput.permissionDecision === 'deny' ? merged.hookSpecificOutput : null
      merged.hookSpecificOutput = { ...(merged.hookSpecificOutput || {}), hookEventName: (cur && cur.hookEventName) || hso.hookEventName, permissionDecision: 'deny', permissionDecisionReason: joinReason(cur && cur.permissionDecisionReason, hso.permissionDecisionReason) }
    }
    if (j.decision === 'block') { merged.reason = merged.decision === 'block' ? joinReason(merged.reason, j.reason) : j.reason; merged.decision = 'block' }
    if (j.continue === false) { merged.stopReason = merged.continue === false ? joinReason(merged.stopReason, j.stopReason) : j.stopReason; merged.continue = false }
  }
  // CRF-04 — arrêt + refus sur PreToolUse : le JSON (réémis en code 0) doit AUSSI bloquer l'outil.
  if (halted && refused && event === 'PreToolUse' && !(merged.hookSpecificOutput && merged.hookSpecificOutput.permissionDecision === 'deny')) {
    merged.hookSpecificOutput = { ...(merged.hookSpecificOutput || {}), hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: joinReason(merged.stopReason, 'refus d’un hook (code 2)') }
  }
  const hso = merged.hookSpecificOutput
  const reasons = [hso && hso.permissionDecision === 'deny' && hso.permissionDecisionReason, merged.decision === 'block' && merged.reason, merged.continue === false && merged.stopReason]
    .filter(x => typeof x === 'string' && x)
  return { code, stdout: JSON.stringify(merged), refused, halted, reasons }
}

/** Plafond de stdout capturé par hook (au-delà : hook tué, résultat « échec » ⇒ fail-closed). */
const MAX_HOOK_STDOUT = 16 * 1024 * 1024

/**
 * CRF-02 — lance les hooks EN PARALLÈLE sous UNE échéance commune `timeout` (≤ HOOK_TIMEOUT_MS).
 * Avant : deux spawnSync séquentiels de 10 s chacun ⇒ jusqu'à 20 s > 15 s de Claude Code, qui
 * abandonne alors le hook en NON bloquant (fail-closed perdu). Un hook encore vivant à l'échéance
 * est tué (SIGKILL) ⇒ code null (échec ⇒ 2 en mode closed). stdout > MAX_HOOK_STDOUT ⇒ tué, null.
 * @param {string[]} hooks @param {Buffer|string} input @param {number} timeout
 * @returns {Promise<{ code: number|null, stdout: string }[]>}
 */
function runHooksParallel(hooks, input, timeout) {
  const children = []
  const finishers = []
  const runs = hooks.map(h => new Promise(done => {
    const chunks = []
    let size = 0
    let failed = false
    let settled = false
    const finish = (code) => { if (!settled) { settled = true; done({ code: failed ? null : code, stdout: Buffer.concat(chunks).toString('utf8') }) } }
    // Échéance dépassée : résultat forcé à « échec » (null), même si un petit-enfant garde le tube ouvert.
    finishers.push(() => { failed = true; finish(null) })
    let child
    try {
      child = spawn(process.execPath, [h], { stdio: ['pipe', 'pipe', 'inherit'] })
    } catch { failed = true; finish(null); return }
    children.push(child)
    child.on('error', () => { failed = true; try { child.kill('SIGKILL') } catch { /* déjà mort */ } finish(null) })
    child.stdout.on('data', d => {
      size += d.length
      if (size > MAX_HOOK_STDOUT) { failed = true; try { child.kill('SIGKILL') } catch { /* déjà mort */ } return }
      chunks.push(d)
    })
    child.on('close', (status, signal) => finish(signal ? null : status))
    child.stdin.on('error', () => { /* EPIPE : le hook n'a pas lu stdin, sa sortie fait foi */ })
    child.stdin.end(input)
  }))
  // UNE échéance pour tous : à `timeout`, tout hook encore actif est tué et compté en échec.
  const timer = setTimeout(() => {
    for (const c of children) { try { c.kill('SIGKILL') } catch { /* déjà mort */ } }
    for (const f of finishers) f() // sans effet sur un hook déjà terminé
  }, timeout)
  return Promise.all(runs).finally(() => clearTimeout(timer))
}

/** Traduit le code de sortie du hook selon le mode. PURE. */
function decide(mode, code) {
  if (mode === 'open') return { exit: 0 }
  if (mode === 'stop') return { exit: code === 2 ? 2 : 0 }
  if (code === 0) return { exit: 0 }
  if (code === 2) return { exit: 2 }
  return { exit: 2, message: `exit ${code === null || code === undefined ? 'inconnu' : code}` }
}

function main(argv) {
  const [name, mode] = argv
  if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name) || !MODES.has(mode)) {
    process.stderr.write('usage: run-hook.js <nom-du-hook> <closed|open|stop>\n')
    return mode === 'open' ? 0 : 2 // un lanceur mal configuré ne doit jamais ouvrir un hook de sécurité
  }
  const hook = resolveHook(name)
  const extra = resolveProjectHook(name, hook)
  let code = null
  // R-CORE-15 — un hook bloqué dans une analyse synchrone est TUÉ avant le délai de Claude Code
  // (15 s, traité en fail-open) : timeout ⇒ code null ⇒ 2 en mode closed.
  const timeout = hookTimeout()
  const finalize = c => {
    const d = decide(mode, c)
    if (d.message) {
      process.stderr.write(`[Securite] hook ${name} indisponible ou en echec (${d.message}) - commande bloquee (fail-closed)\n`)
    }
    return d.exit
  }
  if (hook && extra) {
    // Deux hooks : le même événement (stdin) est transmis à chacun ; le stdout de CHACUN est
    // capturé puis réémis en UNE sortie valide (CR3-CORE-01) ; stderr reste hérité. CRF-02 : les
    // deux tournent en PARALLÈLE sous UNE échéance commune (≤ HOOK_TIMEOUT_MS < 15 s de Claude Code).
    let input = ''
    try { input = readFileSync(0) } catch { input = '' }
    let event
    try {
      const e = parseHookJson(input)
      // Sans hook_event_name : un payload d'outil sans `tool_response` est un PreToolUse.
      event = e && typeof e.hook_event_name === 'string' ? e.hook_event_name
        : e && typeof e.tool_name === 'string' && !('tool_response' in e) ? 'PreToolUse' : undefined
    } catch { event = undefined }
    return runHooksParallel([hook, extra], input, timeout).then(results => {
      const c = combineHookResults(results, event)
      let combined = c.code
      if (c.halted && mode !== 'open') {
        // CRF-04 — `continue:false` : réémis en JSON avec le code 0 (Claude Code l'applique ; un
        // code 2 l'aurait fait ignorer, et sur Stop aurait FORCÉ la poursuite). Un hook en échec
        // ou hors délai reste fail-closed (code null ⇒ 2 en mode closed).
        if (combined === 0 || combined === 2) combined = 0
      } else if (c.refused && mode !== 'open') {
        // Un refus (code 2 OU JSON deny/block) ⇒ sortie 2 : blocage dur, indépendant du parsing
        // de stdout. Avec le code 2, Claude Code lit la raison sur stderr : on l'y recopie.
        combined = 2
        if (c.reasons.length) process.stderr.write(`[Securite] hook ${name} : ${c.reasons.join(' | ')}\n`)
      }
      if (c.stdout) writeSync(1, c.stdout)
      return finalize(combined)
    })
  }
  if (hook) {
    const r = spawnSync(process.execPath, [hook], { stdio: 'inherit', timeout, killSignal: 'SIGKILL' })
    code = r.error || r.signal ? null : r.status
  }
  return finalize(code)
}

/**
 * CR2-CORE-02 — toute exception interne du lanceur est fail-closed : 2 (bloquant pour Claude Code),
 * jamais 1 (non bloquant). Seul le mode `open` explicite rend 0.
 */
function safeMain(argv) {
  const mode = argv[1]
  const onError = e => {
    try { process.stderr.write(`[Securite] lanceur de hook en erreur (${e && e.message}) - ${mode === 'open' ? 'ignore (mode open)' : 'commande bloquee (fail-closed)'}\n`) } catch { /* stderr fermé */ }
    return mode === 'open' ? 0 : 2
  }
  try {
    const r = main(argv)
    // Mode deux hooks (CRF-02) : décision asynchrone ; une rejection reste fail-closed.
    return r && typeof r.then === 'function' ? r.then(x => x, onError) : r
  } catch (e) {
    return onError(e)
  }
}

module.exports = { resolveHook, resolveProjectHook, hookTimeout, strictest, combineHookResults, isRefusalJson, isHaltJson, runHooksParallel, decide, main, safeMain, MODES, HOOK_TIMEOUT_MS }

if (require.main === module) {
  // Chemin asynchrone (deux hooks) : une exception dans un gestionnaire d'événement sortirait en 1
  // (NON bloquant pour Claude Code) — elle est ramenée au fail-closed comme dans safeMain.
  process.on('uncaughtException', e => {
    const open = process.argv[3] === 'open'
    try { process.stderr.write(`[Securite] lanceur de hook en erreur (${e && e.message}) - ${open ? 'ignore (mode open)' : 'commande bloquee (fail-closed)'}\n`) } catch { /* stderr fermé */ }
    process.exit(open ? 0 : 2)
  })
  const r = safeMain(process.argv.slice(2))
  if (typeof r === 'number') process.exit(r)
  else r.then(c => process.exit(c), () => process.exit(process.argv[3] === 'open' ? 0 : 2))
}
