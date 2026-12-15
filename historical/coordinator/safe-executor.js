'use strict'
/**
 * coordinator/safe-executor.js — Validation sécurisée des commandes
 *
 * Fournit validateCommand(cmd) et sanitizeArg(arg) pour les commandes
 * exécutées par les workers via spawnSync/spawn.
 *
 * Quoting (BACKLOG-SECURITE-2026-09-10, résolu) : contrairement à
 * hooks/pre-bash.js, ce module ne voit JAMAIS de chaîne de commande — il reçoit
 * l'argv déjà séparé, transmis tel quel à spawnSync SANS `shell: true` (seuls
 * appelants : run.js routerUpdate/bankStore). Aucun shell n'intervient pour
 * retirer des guillemets : un argument `"-e"` reste littéralement `"-e"` pour
 * execve et node le prend pour un chemin de script, pas pour un flag. Le
 * déquotage n'a donc pas lieu d'être ici — il le deviendrait le jour où un
 * appelant passerait par un shell (verrouillé par un test).
 */

// Caractères interdits dans les arguments (shell injection)
const FORBIDDEN_CHARS = /[;&|`$<>\\!]/
// Séquences de traversal de chemin
const PATH_TRAVERSAL  = /\.\.[/\\]/

const EMPTY_SET = new Set()

// S5 — flags d'exécution de code arbitraire des binaires autorisés.
// (FORBIDDEN_CHARS n'attrape pas `node -e "..."`, `python -c "..."`, `git -c alias=!sh`.)
const DANGEROUS_FLAGS = {
  node:    new Set(['-e', '--eval', '-p', '--print']),
  python:  new Set(['-c']),
  python3: new Set(['-c']),
  git:     new Set(['-c', '--upload-pack', '--receive-pack', '--exec']),
}

// F7 — flags courts qui CONSOMMENT une valeur : dans un groupe collé
// (`-r./setup.js`), tout ce qui suit la lettre est sa valeur, pas d'autres
// flags. Le scan s'y arrête, sinon les lettres de la valeur produiraient des
// faux positifs (`-rpreload.js` contient un « p »).
const VALUE_TAKING_SHORT = {
  node:    new Set(['e', 'p', 'r']),
  python:  new Set(['c', 'm', 'W', 'X', 'Q']),
  python3: new Set(['c', 'm', 'W', 'X', 'Q']),
  git:     new Set(['c', 'C']),
}

// F7-followup — flags dont la VALEUR est le jeton suivant (`node -r fs`). Ce
// jeton doit être sauté : ce n'est pas le chemin du script, donc le scan des
// flags continue après lui.
// Plafond assumé : un flag à valeur absent de cette liste fait prendre sa
// valeur pour le chemin du script → le scan s'arrête un cran trop tôt (faux
// négatif). Correction = ajouter le flag ici.
const VALUE_TAKING_SEPARATE = {
  node:    new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '--env-file']),
  python:  new Set(['-m', '-W', '-X', '-Q']),
  python3: new Set(['-m', '-W', '-X', '-Q']),
  git:     new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path']),
}

/**
 * F7 — un flag dangereux s'écrit de plusieurs façons équivalentes : isolée
 * (`-e code`), avec `=` (`--eval=code`), collée (`-ecode`, acceptée par
 * python/perl) ou groupée avec d'autres flags courts (`-pe code`, `-Bc code`,
 * acceptées par node/python). Ne reconnaître que la forme isolée laisse un
 * contournement trivial.
 *
 * @param {string} arg
 * @param {Set<string>} danger flags dangereux (`-e`, `--eval`, …)
 * @param {Set<string>} valueTaking lettres de flags courts consommant une valeur
 * @returns {boolean}
 */
function matchesDangerousFlag(arg, danger, valueTaking) {
  // Formes isolée et `=` (couvre aussi les flags longs : `--eval=code`)
  if (danger.has(arg) || danger.has(arg.split('=')[0])) return true

  // Formes collée et groupée : uniquement sur un groupe à tiret simple
  // (`-pe`, `-ecode`) — un flag long (`--experimental-vm-modules`) n'a pas de
  // sémantique de groupe et ne doit pas être scanné lettre à lettre.
  if (/^-[^-]/.test(arg)) {
    for (let i = 1; i < arg.length; i++) {
      const ch = arg[i]
      if (!/[a-zA-Z]/.test(ch)) break        // début d'une valeur collée
      if (danger.has(`-${ch}`)) return true
      if (valueTaking.has(ch)) break         // le reste du groupe est sa valeur
    }
  }

  return false
}

/**
 * Valide une commande avant exécution.
 * @param {string} cmd
 * @param {string[]} args
 * @returns {{ safe: boolean, reason?: string }}
 */
function validateCommand(cmd, args = []) {
  if (!cmd || typeof cmd !== 'string') return { safe: false, reason: 'Commande vide ou invalide' }

  // Commandes autorisées pour les workers internes
  const ALLOWED_COMMANDS = new Set(['node', 'git', 'npm', 'npx', 'python', 'python3', 'pip', 'pip3', 'uv', 'ruff', 'tsc'])
  const basecmd = (cmd.split('/').pop() || cmd).split('\\').pop() || cmd
  if (!ALLOWED_COMMANDS.has(basecmd)) {
    return { safe: false, reason: `Commande non autorisée: ${basecmd}` }
  }

  // S5/F7 — bloquer les flags d'exécution de code arbitraire, sous toutes leurs
  // formes d'écriture. Les usages légitimes des workers (node <script>,
  // git commit, npm run) n'utilisent pas ces flags.
  const danger = DANGEROUS_FLAGS[basecmd]
  if (danger) {
    const valueTaking = VALUE_TAKING_SHORT[basecmd] || EMPTY_SET
    const separate    = VALUE_TAKING_SEPARATE[basecmd] || EMPTY_SET
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (typeof arg !== 'string') continue
      // F7-followup — premier jeton non-flag = chemin du script (ou
      // sous-commande git). Tout ce qui suit appartient au SCRIPT, pas à
      // l'interpréteur : `node app.js -p 3000` passe `-p` au script.
      if (!arg.startsWith('-')) break
      if (matchesDangerousFlag(arg, danger, valueTaking)) {
        return { safe: false, reason: `Flag d'exécution inline interdit pour ${basecmd}: ${arg}` }
      }
      if (separate.has(arg)) i++   // le jeton suivant est la valeur de ce flag
    }
  }

  for (const arg of args) {
    if (typeof arg !== 'string') continue
    if (FORBIDDEN_CHARS.test(arg)) return { safe: false, reason: `Argument dangereux: ${arg}` }
    if (arg.includes('\0')) return { safe: false, reason: 'Null byte détecté dans argument' }
    if (PATH_TRAVERSAL.test(arg)) return { safe: false, reason: `Path traversal détecté dans l'argument: "${arg}"` }
  }

  return { safe: true }
}

/**
 * Nettoie un argument en retirant les caractères dangereux.
 * @param {string} arg
 * @returns {string}
 */
function sanitizeArg(arg) {
  if (typeof arg !== 'string') return ''
  return arg.replace(FORBIDDEN_CHARS, '').replace(/\0/g, '').slice(0, 1000)
}

/**
 * Valide un verdict pour le ReasoningBank.
 * @param {string} verdict
 * @returns {boolean}
 */
function isValidVerdict(verdict) {
  return ['success', 'failure', 'partial'].includes(verdict)
}

/**
 * Valide une phase pour le router Thompson Sampling.
 * @param {string} phase
 * @returns {boolean}
 */
function isValidPhase(phase) {
  return typeof phase === 'string' && /^[a-z0-9_:\-]{1,64}$/.test(phase)
}

/**
 * Valide un agent name.
 * @param {string} agent
 * @returns {boolean}
 */
function isValidAgent(agent) {
  return typeof agent === 'string' && /^[a-z0-9\-]{1,32}$/.test(agent)
}

module.exports = { validateCommand, sanitizeArg, isValidVerdict, isValidPhase, isValidAgent, matchesDangerousFlag }
