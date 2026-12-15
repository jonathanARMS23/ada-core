'use strict'
/**
 * coordinator/skills-cli-guard.js — garde « installation de skills par un agent ».
 *
 * Décision utilisateur n°1 du 22 octobre 2026 (I12E-EXTENSIONS-CADRAGE.md) : toute
 * installation de skill lancée par un agent — Claude Code OU Codex — exige une
 * approbation explicite de l'utilisateur montrant la source et le nom du skill. Jamais
 * d'installation silencieuse, même avec `-y` (qui supprime toutes les confirmations du
 * CLI `skills` de Vercel Labs, et que `find-skills` fait systématiquement passer).
 *
 * Ce module est PUR (aucun effet de bord au chargement) et sert deux consommateurs :
 *   - `hooks/pre-bash.js` (Claude Code) : `detectSkillsMutation(argv)` sur l'argv résolu
 *     de chaque commande (couche AST + couche historique), puis `approvalReason(...)` dans
 *     un `permissionDecision: "ask"` ;
 *   - `coordinator/solo-run.js` (Codex lancé par ADA) : `ensureCodexSkillsRules(codexHome)`
 *     écrit des règles execpolicy `prompt` dans `$CODEX_HOME/rules/` avant chaque
 *     `codex exec`.
 *
 * Sous-commandes du CLI `skills` (docs/commands.md, CLI 1.7.4) :
 *   - LIBRES (lecture seule) : find, list/ls, check, init, help, `add -l/--list`.
 *   - SOUMISES À APPROBATION (modifient ou activent des skills) : add, remove/rm, update,
 *     use (exécute un skill tiers sans l'installer), experimental_sync/sync,
 *     experimental_install. Toute sous-commande inconnue est traitée comme soumise
 *     (refus prudent : ce n'est qu'une demande de confirmation).
 */
const fs = require('fs')
const path = require('path')

const FREE_SUBCOMMANDS = new Set(['find', 'search', 'list', 'ls', 'check', 'init', 'help'])
/** Libellé lisible des sous-commandes soumises à approbation connues. */
const MUTATING_LABELS = {
  add: 'installation', install: 'installation', i: 'installation', a: 'installation',
  remove: 'retrait', rm: 'retrait', r: 'retrait',
  update: 'mise à jour', upgrade: 'mise à jour',
  use: 'exécution d\'un skill tiers sans installation',
  experimental_sync: 'synchronisation (installe/retire)', sync: 'synchronisation (installe/retire)',
  experimental_install: 'installation (lockfile)',
}
const INSTALL_LIKE = new Set(['add', 'install', 'i', 'a', 'use', 'experimental_install'])

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Options des lanceurs de paquets qui consomment la valeur suivante. */
const RUNNER_VALUE_FLAGS = new Set(['-p', '--package', '--cache', '--registry', '--userconfig', '-w', '--workspace', '--prefix', '--cwd', '--dir', '-C'])
/** Options des lanceurs dont la valeur est une LIGNE DE COMMANDE (`npx -c 'skills add x'`). */
const RUNNER_CALL_FLAGS = new Set(['-c', '--call', '--shell-mode'])
/** Options du CLI `skills` qui consomment UNE valeur ou PLUSIEURS (variadiques). */
const SKILLS_VARIADIC = new Set(['-a', '--agent', '-s', '--skill', '--include', '--exclude'])

function baseName(w) { return (String(w).split('/').pop() || String(w)).split('\\').pop() || String(w) }

/** Noms du binaire du CLI (`package.json` 1.x : `skills` et l'alias `add-skill`, même programme). */
const SKILLS_BIN_NAMES = new Set(['skills', 'add-skill'])

/**
 * Lot 9 (23/10/2026) — script du CLI installé en dépendance, lancé directement :
 * `…/skills/bin/cli.mjs` ou `…/skills/dist/cli.mjs` (`node_modules/skills/…`, store pnpm,
 * cache `_npx`, chemin absolu ou relatif, séparateurs `\\` Windows, casse indifférente).
 */
const CLI_SCRIPT_RE = /(?:^|\/)(?:skills|add-skill)\/(?:bin|dist)\/cli\.[cm]?js$/i
/** Forme nue `bin/cli.mjs` / `./dist/cli.mjs` (depuis `node_modules/skills`) : seulement si la sous-commande est connue comme mutante. */
const BARE_CLI_RE = /^(?:\.\/)?(?:bin|dist)\/cli\.[cm]?js$/i
/** Runtimes JS qui exécutent le script passé en premier argument non-option. */
const JS_RUNTIMES = new Set(['node', 'nodejs', 'bun'])
/** Options de node/bun qui consomment la valeur suivante. */
const NODE_VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--env-file-if-exists', '--input-type', '--title', '--watch-path', '--inspect-port', '--test-reporter', '--test-reporter-destination', '--preload', '--cwd'])
/** Options qui n'exécutent PAS le script (vérification, version, aide) ou exécutent du code inline (refusé ailleurs). */
const NODE_NO_RUN_FLAGS = new Set(['-c', '--check', '-v', '--version', '-h', '--help', '-e', '--eval', '-p', '--print', '--v8-options'])

function normPath(w) { return String(w || '').replace(/\\/g, '/') }

/** Le jeton est-il le script du CLI `skills` (`…/skills/bin/cli.mjs`, `…/skills/dist/cli.mjs`) ? */
function isSkillsCliScript(tok) { return CLI_SCRIPT_RE.test(normPath(tok)) }

/**
 * Le jeton désigne-t-il le paquet / binaire `skills` ? Accepte `skills`, `skills@1.7.4`,
 * `skills@latest`, `vercel-labs/skills`, `github:vercel-labs/skills#main`, `@scope/skills@x`
 * et un chemin `…/node_modules/.bin/skills`.
 * @param {string} tok
 */
function isSkillsPackage(tok) {
  let t = String(tok || '')
  if (!t || t.startsWith('-')) return false
  t = t.replace(/^(?:npm|github|git\+https?|https?):/, '').replace(/#.*$/, '')
  if (t.startsWith('@') && !t.includes('/')) return false
  // Dernier segment sans sa version (`skills@1.7.4`, `@scope/skills@1`) ; `add-skill` : alias du même CLI.
  return SKILLS_BIN_NAMES.has((t.split('/').pop() || '').replace(/@.*$/, ''))
}

/**
 * `node [options] <script> …` / `bun [run] [options] <script> …` : script du CLI `skills` ?
 * @param {string[]} words argv sans préfixes `VAR=` / `env`
 */
function detectJsRuntimeCli(words) {
  let k = 1
  if (baseName(words[0]).toLowerCase().replace(/\.exe$/, '') === 'bun' && words[1] === 'run') k = 2
  for (; k < words.length; k++) {
    const w = words[k]
    if (w === '--') { k++; break }
    if (NODE_NO_RUN_FLAGS.has(w)) return null
    if (NODE_VALUE_FLAGS.has(w)) { k++; continue }
    if (w.startsWith('-')) continue
    break
  }
  const script = words[k]
  if (!script) return null
  const runner = baseName(words[0])
  if (isSkillsCliScript(script)) return analyzeSkillsArgs(words.slice(k + 1), runner)
  if (BARE_CLI_RE.test(normPath(script))) {
    const d = analyzeSkillsArgs(words.slice(k + 1), runner)
    return d && Object.prototype.hasOwnProperty.call(MUTATING_LABELS, d.action) ? d : null
  }
  return null
}

/**
 * Découpe naïve d'une ligne passée à `npx -c` quand aucun parseur n'est fourni.
 * @param {string} code
 * @returns {string[][]}
 */
function naiveSplit(code) {
  return String(code).split(/\s*(?:&&|\|\||;|\||\n)\s*/).map(s => s.trim().split(/\s+/).filter(Boolean)).filter(a => a.length)
}

/**
 * Analyse les arguments qui suivent le paquet `skills`.
 * @param {string[]} rest
 * @param {string} runner
 */
function analyzeSkillsArgs(rest, runner) {
  let i = 0
  while (i < rest.length && rest[i].startsWith('-')) {
    if (rest[i] === '--help' || rest[i] === '-h' || rest[i] === '--version' || rest[i] === '-v' || rest[i] === '-V') return null
    i++
  }
  if (i >= rest.length) return null            // `npx skills` seul : aide / menu, aucun effet
  const sub = rest[i]
  if (FREE_SUBCOMMANDS.has(sub)) return null
  const args = rest.slice(i + 1)
  if (args.includes('--help') || args.includes('-h')) return null
  if ((sub === 'add' || sub === 'a') && args.some(a => a === '-l' || a === '--list')) return null

  /** @type {string[]} */ const positionals = []
  /** @type {string[]} */ const skills = []
  /** @type {string[]} */ const agents = []
  let global = false, yes = false
  for (let k = 0; k < args.length; k++) {
    const a = args[k]
    if (a === '--') { positionals.push(...args.slice(k + 1)); break }
    const eq = /^(--[a-z-]+)=([\s\S]*)$/.exec(a)
    if (eq) {
      if (eq[1] === '--skill') skills.push(eq[2])
      else if (eq[1] === '--agent') agents.push(eq[2])
      continue
    }
    if (a === '-g' || a === '--global') { global = true; continue }
    if (a === '-y' || a === '--yes' || a === '--all') { yes = true; if (a === '--all') skills.push('*'); continue }
    if (SKILLS_VARIADIC.has(a)) {
      const into = (a === '-s' || a === '--skill') ? skills : (a === '-a' || a === '--agent') ? agents : null
      while (k + 1 < args.length && !args[k + 1].startsWith('-')) { k++; if (into) into.push(args[k]) }
      continue
    }
    if (/^-[a-zA-Z]{2,}$/.test(a)) {          // groupe de flags courts : -gy
      if (a.includes('g')) global = true
      if (a.includes('y')) yes = true
      continue
    }
    if (a.startsWith('-')) continue
    positionals.push(a)
  }

  let source = null
  if (INSTALL_LIKE.has(sub) || !(sub in MUTATING_LABELS)) {
    source = positionals[0] || null
    // `owner/repo@skill` : le nom du skill suit le dernier `@` (hors scope `@org/…` en tête).
    const m = source && /^([^@][^@]*)@([^@/]+)$/.exec(source)
    if (m && m[1].includes('/')) { source = m[1]; skills.push(m[2]) }
  } else {
    skills.push(...positionals)               // remove/update : positionnels = noms de skills
  }
  return {
    action: sub,
    label: MUTATING_LABELS[sub] || 'sous-commande inconnue (traitée comme une modification)',
    runner,
    source,
    skills: [...new Set(skills)],
    agents: [...new Set(agents)],
    global,
    yes,
  }
}

/**
 * Détecte une invocation du CLI `skills` qui modifie / active des skills.
 *
 * @param {string[]} argv argv résolu d'UNE commande (wrappers déjà sautés par shell-ast ;
 *   les préfixes `VAR=val` et `env …` sont de toute façon sautés ici pour la couche historique).
 * @param {{ parseCode?: (code: string) => string[][] }} [opts] parseur de ligne de commande
 *   pour `npx -c '<ligne>'` (shell-ast.extractCommands dans le hook) ; défaut : découpe naïve.
 * @returns {null | { action:string, label:string, runner:string, source:string|null,
 *   skills:string[], agents:string[], global:boolean, yes:boolean }}
 */
function detectSkillsMutation(argv, opts = {}, depth = 0) {
  if (!Array.isArray(argv) || argv.length === 0 || depth > 4) return null
  let i = 0
  for (;;) {
    while (i < argv.length && ASSIGN_RE.test(argv[i])) i++
    if (i < argv.length && baseName(argv[i]) === 'env') {
      i++
      while (i < argv.length && (argv[i].startsWith('-') || ASSIGN_RE.test(argv[i]))) i++
      continue
    }
    break
  }
  const words = argv.slice(i)
  if (words.length === 0) return null
  const cmd = baseName(words[0])

  if (SKILLS_BIN_NAMES.has(cmd)) return analyzeSkillsArgs(words.slice(1), cmd)
  // Lot 9 : CLI installé en dépendance — script lancé directement (shebang) ou par node/bun.
  if (isSkillsCliScript(words[0])) return analyzeSkillsArgs(words.slice(1), 'cli.mjs')
  if (JS_RUNTIMES.has(cmd.toLowerCase().replace(/\.exe$/, ''))) {
    const d = detectJsRuntimeCli(words)
    if (d || cmd !== 'bun') return d             // `bun x skills …` : lanceur, traité plus bas
  }

  /** Index du premier argument APRÈS le lanceur (`npx`, `pnpm dlx`, `npm exec`…), sinon -1. */
  let start = -1
  if (cmd === 'npx' || cmd === 'pnpx' || cmd === 'bunx') start = 1
  else {
    const verbs = cmd === 'npm' ? ['exec', 'x'] : cmd === 'pnpm' ? ['dlx', 'exec'] : cmd === 'yarn' ? ['dlx', 'exec'] : cmd === 'bun' ? ['x'] : null
    if (!verbs) return null
    for (let k = 1; k < words.length; k++) {
      if (verbs.includes(words[k])) { start = k + 1; break }
      if (!words[k].startsWith('-')) break    // autre sous-commande (`npm run`, `pnpm install`…)
    }
    if (start < 0) return null
  }

  let pkgSeen = false
  for (let k = start; k < words.length; k++) {
    const w = words[k]
    if (w === '--') continue
    if (RUNNER_CALL_FLAGS.has(w)) {
      const code = words[k + 1]
      if (!code) return null
      const parse = typeof opts.parseCode === 'function' ? opts.parseCode : naiveSplit
      for (const inner of parse(code)) {
        const d = detectSkillsMutation(inner, opts, depth + 1)
        if (d) return d
      }
      return null
    }
    const eqPkg = /^--package=(.+)$/.exec(w)
    if (eqPkg) { if (isSkillsPackage(eqPkg[1])) pkgSeen = true; continue }
    if (w === '-p' || w === '--package') { if (isSkillsPackage(words[k + 1])) pkgSeen = true; k++; continue }
    if (RUNNER_VALUE_FLAGS.has(w)) { k++; continue }
    if (w.startsWith('-')) continue
    // Premier jeton non-option : le paquet / binaire exécuté.
    if (isSkillsPackage(w) || (pkgSeen && baseName(w) === 'skills')) return analyzeSkillsArgs(words.slice(k + 1), words.slice(0, start).map(baseName).join(' '))
    return null
  }
  return null
}

/**
 * Raison affichée dans la demande d'approbation (Claude Code : `permissionDecisionReason`).
 * @param {NonNullable<ReturnType<typeof detectSkillsMutation>>[]} detections
 * @param {string} cmd
 */
function approvalReason(detections, cmd) {
  const lines = ['[Skills] Un agent veut modifier les skills actifs — approbation explicite requise.']
  for (const d of detections) {
    lines.push(`• skills ${d.action} — ${d.label}${d.global ? ' · portée GLOBALE (-g)' : ' · portée projet'}`)
    lines.push(`  Source : ${d.source || '(non indiquée)'}`)
    lines.push(`  Skill(s) : ${d.skills.length ? d.skills.join(', ') : (INSTALL_LIKE.has(d.action) ? 'tous ceux proposés par la source (aucun --skill)' : '(tous / non précisé)')}`)
    if (d.agents.length) lines.push(`  Agents ciblés : ${d.agents.join(', ')}`)
  }
  if (detections.some(d => d.yes)) lines.push('Le flag -y/--yes/--all supprime les confirmations du CLI : cette demande est la seule validation.')
  lines.push('N\'approuver que si la source et le skill sont connus et voulus (le CLI ne vérifie aucune signature).')
  lines.push(`Commande : ${String(cmd).slice(0, 300)}`)
  return lines.join('\n')
}

// ── Codex — règles execpolicy ($CODEX_HOME/rules/*.rules) ─────────────────────

const CODEX_RULES_FILE = 'ada-skills-approval.rules'
/** Paquets reconnus dans les règles Codex (préfixes EXACTS : execpolicy n'a pas de joker). */
const CODEX_PACKAGES = ['skills', 'skills@latest', 'skills@1', 'skills@1.7.4', 'vercel-labs/skills']
const CODEX_SUBCOMMANDS = ['add', 'remove', 'rm', 'update', 'use', 'experimental_sync', 'sync', 'experimental_install']
/** Préfixes de lanceurs (chaque élément : jeton exact ou liste d'alternatives). */
const CODEX_RUNNERS = [
  [],
  [['npx', 'pnpx', 'bunx']],
  ['npx', ['-y', '--yes']],
  ['npx', ['-y', '--yes'], ['-q', '--quiet']],
  ['bunx', '--bun'],
  [['pnpm', 'yarn'], 'dlx'],
  ['npm', ['exec', 'x']],
  ['npm', ['exec', 'x'], ['-y', '--yes']],
  ['npm', ['exec', 'x'], '--'],
  ['npm', ['exec', 'x'], ['-y', '--yes'], '--'],
  ['bun', 'x'],
]

function starlark(v) { return Array.isArray(v) ? `[${v.map(starlark).join(', ')}]` : JSON.stringify(v) }

/** Contenu du fichier de règles Codex (déterministe, versionné par son en-tête). */
function buildCodexSkillsRules() {
  const head = [
    '# Généré par ADA (coordinator/skills-cli-guard.js) — NE PAS MODIFIER À LA MAIN : réécrit avant chaque `codex exec` lancé par ADA.',
    '# Décision utilisateur du 22/10/2026 : toute installation / modification de skill par un agent exige l\'approbation explicite',
    '# de l\'utilisateur (source + nom du skill visibles dans la commande). `prompt` : Codex interactif demande ; Codex headless',
    '# (approval_policy="never", mode d\'ADA) REFUSE la commande (« approval required by policy, but AskForApproval is set to Never »).',
    '# Libres : skills find / list / ls / check / init.',
    '',
  ]
  const rules = CODEX_RUNNERS.map((runner, idx) => {
    const pattern = runner.length === 0
      ? ['skills', CODEX_SUBCOMMANDS]
      : [...runner, CODEX_PACKAGES, CODEX_SUBCOMMANDS]
    const example = (runner.length === 0 ? ['skills'] : runner.map(t => Array.isArray(t) ? t[0] : t).concat('skills'))
      .concat('add', 'owner/repo', '--skill', 'x', '-g', '-y').join(' ')
    const neg = (runner.length === 0 ? ['skills'] : runner.map(t => Array.isArray(t) ? t[0] : t).concat('skills')).concat('find', 'react').join(' ')
    return [
      `# règle ${idx + 1}`,
      'prefix_rule(',
      `    pattern = ${starlark(pattern)},`,
      '    decision = "prompt",',
      '    justification = "ADA : installation/modification de skill par un agent — approbation explicite de l\'utilisateur requise (vérifier source et nom du skill)",',
      `    match = [${JSON.stringify(example)}],`,
      `    not_match = [${JSON.stringify(neg)}],`,
      ')',
      '',
    ].join('\n')
  })
  return head.join('\n') + rules.join('\n')
}

/**
 * Écrit (ou rafraîchit) `$CODEX_HOME/rules/ada-skills-approval.rules`. Idempotent.
 * Lève une erreur si l'écriture échoue : l'appelant refuse alors de lancer Codex (fail-closed).
 * @param {string} codexHome
 * @param {{ fs?: typeof fs }} [o]
 * @returns {{ file: string, written: boolean }}
 */
function ensureCodexSkillsRules(codexHome, o = {}) {
  const xfs = o.fs || fs
  if (!codexHome || typeof codexHome !== 'string') throw new Error('CODEX_HOME non défini — règles d\'approbation des skills impossibles à installer')
  const dir = path.join(codexHome, 'rules')
  const file = path.join(dir, CODEX_RULES_FILE)
  const content = buildCodexSkillsRules()
  let current = null
  try { current = xfs.readFileSync(file, 'utf8') } catch { /* absent */ }
  if (current === content) return { file, written: false }
  xfs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  xfs.writeFileSync(tmp, content, { mode: 0o644 })
  xfs.renameSync(tmp, file)
  return { file, written: true }
}

module.exports = {
  detectSkillsMutation, approvalReason, isSkillsPackage, isSkillsCliScript,
  buildCodexSkillsRules, ensureCodexSkillsRules, CODEX_RULES_FILE,
  FREE_SUBCOMMANDS, MUTATING_LABELS,
}
