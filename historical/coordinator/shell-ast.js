'use strict'
/**
 * shell-ast.js — Analyse d'une ligne de commande shell par un VRAI parseur AST.
 *
 * ── Pourquoi ce module existe ────────────────────────────────────────────────
 * `shell-lexer.js` (state-machine maison, zéro dépendance) a subi 3 rounds de
 * correctifs successifs sur le même sujet — le contournement de la détection
 * d'exécution de code inline par obfuscation shell — chaque round laissant
 * passer une classe entière de vecteurs ou régressant sur une autre :
 *   round 1 : quoting `"-e"` / `'-e'`            → laissait $'…', continuation, imbrication
 *   round 2 : ancrage naïf sur `words[0]`         → laissait TOUS les wrappers (nice, sh -c, …)
 *   round 3 : substitutions récursives            → toujours aucun modèle de grammaire
 * Reconstruire à la main la grammaire shell (quotes, substitutions imbriquées,
 * groupements, blocs composés, wrappers, ré-entrée `sh -c`) est un problème
 * ouvert : Anthropic elle-même ne l'a pas résolu dans Claude Code (issues
 * GitHub #4956 et #48762, toujours ouvertes). Les deux projets communautaires
 * qui traitent correctement ce cas utilisent un vrai parseur — `shfmt` (Go, en
 * sous-processus) pour `oryband/claude-code-auto-approve`, `bashlex` (Python)
 * pour `RoaringFerrum/claude-code-bash-guardian`.
 *
 * ── Choix du parseur : `mvdan-sh` ────────────────────────────────────────────
 * `mvdan-sh` est le build GopherJS de `mvdan/sh` — EXACTEMENT le parseur qui
 * fait tourner `shfmt`, mais en JavaScript pur.
 *   + synchrone           : décisif ici, le hook décide dans un handler stdin
 *                           sous watchdog 5 s ; un parseur WASM asynchrone
 *                           (`sh-syntax`) imposerait de rendre asynchrone tout
 *                           le chemin fail-closed, pour un gain nul.
 *   + zéro dépendance transitive, 1,4 Mo, ~40 ms de chargement, ~5 ms/parse.
 *   + JS pur : pas de binaire Go à installer, donc rien à gérer côté
 *     macOS/Linux/Windows — contrairement à `shfmt`.
 * Alternatives écartées : `sh-syntax` (même parseur en WASM, maintenu, mais API
 * Promise) ; `bash-parser` (abandonné en 2022, ~10 dépendances) ;
 * `tree-sitter-bash` (module natif, node-gyp) ; `shell-quote` (n'est pas un
 * parseur de grammaire, juste un découpeur de mots).
 *
 * ⚠ `mvdan-sh` est marqué DEPRECATED sur npm (mvdan/sh#1145 : « very outdated »,
 * l'auteur oriente vers `sh-syntax`). Assumé sciemment : la dépréciation porte
 * sur la maintenance du binding JS, pas sur la justesse de la grammaire — et la
 * grammaire bash est figée. Le risque résiduel est couvert par la défense en
 * profondeur : `pre-bash.js` conserve en parallèle la détection regex/sous-chaîne
 * historique, et toute défaillance de ce module est fail-closed (blocage).
 * Chemin de migration si nécessaire : `sh-syntax`, même AST, à condition de
 * rendre le hook asynchrone.
 *
 * ── Ce que ce module garantit ────────────────────────────────────────────────
 * `extractCommands(cmd)` rend l'argv RÉSOLU de chaque commande réellement
 * exécutée par la ligne, en traversant :
 *   - les opérateurs composés `&& || ; | & <newline>`
 *   - les substitutions `$(…)`, `` `…` ``, `<(…)`, `>(…)` à toute profondeur
 *   - les groupements `( … )`, `{ …; }` et les blocs `if/for/while/case/function`
 *   - les wrappers (`env`, `nice`, `sudo`, `xargs`, `timeout`…) : l'argv rendu
 *     commence au binaire RÉELLEMENT exécuté, pas au wrapper
 *   - la ré-entrée `sh -c …` / `bash -c …` / `eval …` : le code passé en
 *     argument est RE-PARSÉ comme une ligne de commande à part entière
 * et en résolvant la valeur littérale de chaque mot (quotes simples, doubles,
 * ANSI-C `$'…'` avec hex/octal/unicode, échappements, continuation de ligne,
 * fragments adjacents concaténés).
 *
 * Plafond assumé : aucune VALEUR d'expansion n'est évaluée (pas de valeur de
 * variable, pas de glob, pas d'arithmétique). Un mot entièrement composé d'une
 * expansion non quotée est SUPPRIMÉ (il peut valoir la chaîne vide, auquel cas
 * le shell supprime le mot) ; quoté, il est conservé comme mot vide (il borne
 * le scan de flags, comme le fait le shell). Modèle du pire cas côté sécurité,
 * pas une émulation de bash.
 */

// VENDORÉ dans le dépôt (./vendor/mvdan-sh/), pas une dépendance npm. Deux
// raisons, toutes deux vérifiées dans l'installeur :
//  1. `install.sh` ne lance JAMAIS `npm install` pour `.claude/` : les profils
//     sont peuplés par `rsync --files-from=<manifeste>`, et ce manifeste vient
//     de `git ls-files` (scripts/generate-ada-manifest.js), qui ne voit pas
//     `node_modules/` (gitignoré). Une dépendance npm n'arriverait donc jamais
//     dans une installation client.
//  2. Le chargement étant fail-closed, un module manquant ne dégraderait pas la
//     sécurité en silence : il bloquerait TOUTES les commandes Bash.
// Le dossier vit sous `coordinator/` — et non dans un `.claude/vendor/` — parce
// que seuls les dirs listés dans `system_dirs` (install.sh) / `$SystemDirs`
// (install.ps1) sont synchronisés, et `coordinator` en fait partie : aucun des
// deux installeurs n'a besoin d'être modifié.
// Procédure de mise à jour : ./vendor/mvdan-sh/README.ADA.md
const syntax = require('./vendor/mvdan-sh/index.js').syntax
const { decodeAnsiC } = require('./shell-lexer.js')

/** Profondeur maximale de ré-entrée `sh -c` / `eval` avant fail-closed. */
const MAX_REENTRY_DEPTH = 8

/** Nombre maximal de commandes extraites (garde-fou mémoire/CPU). */
const MAX_COMMANDS = 2000

/** Nombre maximal de wrappers empilés (`nice nice … cmd`) résolus pour UNE commande. */
const MAX_WRAPPERS = 32

/**
 * CRF-01 (contre-revue lot final) — dépassement d'une limite de l'analyseur.
 * Avant : au-delà de MAX_COMMANDS (et de 32 wrappers empilés), l'analyse s'arrêtait EN SILENCE ;
 * la fin de la ligne n'était jamais examinée, donc `echo;`×2000 + `mv x ~/.claude/hooks/…` (ou
 * `nice`×40 + `node -e …`) passait. Toute limite atteinte LÈVE désormais cette erreur, que
 * l'appelant (pre-bash) traduit en refus explicite (fail-closed). Aucune troncature silencieuse.
 */
class ShellTooComplexError extends Error {
  /** @param {string} detail */
  constructor(detail) {
    super(`commande trop complexe pour être analysée (${detail})`)
    this.name = 'ShellTooComplexError'
    this.code = 'ADA_SHELL_TOO_COMPLEX'
  }
}

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?[+]?=/

/**
 * Wrappers qui exécutent une AUTRE commande : le binaire réel suit le wrapper
 * et ses propres options. Sans ce saut, `nice node -e code` présente `nice`
 * comme nom de commande et l'interpréteur passe inaperçu (régression du round 2).
 *
 * `valueFlags` = options dont la valeur est le jeton SUIVANT (forme séparée).
 * Les formes collées (`-I{}`, `-n5`, `--max-args=3`) sont couvertes par la
 * règle générique « un jeton commençant par `-` est une option du wrapper ».
 * `positionals` = nombre d'arguments positionnels du wrapper lui-même avant la
 * commande (`timeout DURÉE cmd`).
 * `assigns` = le wrapper accepte des affectations `NAME=val` avant la commande.
 */
// Plafond ASSUMÉ et important : cette table est une liste NOMMÉE. Un wrapper
// absent (binaire exotique, propre à une distribution) laisse l'interpréteur
// passer inaperçu. C'est structurellement un problème de liste noire — la
// couche regex historique et la deny-list de settings.json restent le filet.
// Ajouter un wrapper ici est la correction attendue quand un cas manque.
const WRAPPERS = {
  env:     { valueFlags: new Set(['-u', '--unset', '-C', '--chdir']), assigns: true },
  nice:    { valueFlags: new Set(['-n', '--adjustment']) },
  nohup:   { valueFlags: new Set() },
  command: { valueFlags: new Set() },
  builtin: { valueFlags: new Set() },
  exec:    { valueFlags: new Set(['-a']) },
  time:    { valueFlags: new Set(['-o', '--output', '-f', '--format']) },
  xargs:   { valueFlags: new Set(['-I', '--replace', '-i', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars', '-L', '-l', '--max-lines', '-d', '--delimiter', '-E', '-e', '--eof', '-a', '--arg-file']) },
  sudo:    { valueFlags: new Set(['-u', '--user', '-g', '--group', '-p', '--prompt', '-C', '--close-from', '-h', '--host', '-R', '--chroot', '-D', '--chdir', '-U', '--other-user', '-T', '--command-timeout']), assigns: true },
  doas:    { valueFlags: new Set(['-u', '-C', '-a']) },
  timeout: { valueFlags: new Set(['-k', '--kill-after', '-s', '--signal']), positionals: 1 },
  stdbuf:  { valueFlags: new Set(['-i', '--input', '-o', '--output', '-e', '--error']) },
  setsid:  { valueFlags: new Set() },
  ionice:  { valueFlags: new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '-u', '-t']) },
  busybox: { valueFlags: new Set() },
  proxychains: { valueFlags: new Set(['-f']) },
  proxychains4: { valueFlags: new Set(['-f']) },
  chroot:  { valueFlags: new Set(['--userspec', '--groups']), positionals: 1 },
  // Ajoutés après la passe adversariale du round 4 (tous exécutent l'argv qui
  // les suit ; sans eux `<wrapper> node -e code` passait).
  runuser: { valueFlags: new Set(['-u', '--user', '-g', '--group', '-G', '--supp-group']) },
  script:  { valueFlags: new Set(['-f', '--logging-format', '-B', '-I', '-O', '-T', '--log-timing']), positionals: 1 },
  watch:   { valueFlags: new Set(['-n', '--interval', '-d', '--differences']) },
  flock:   { valueFlags: new Set(['-w', '--wait', '--timeout', '-E', '--conflict-exit-code']), positionals: 1 },
  taskset: { valueFlags: new Set(['-c', '--cpu-list', '-p', '--pid']), positionals: 1 },
  chrt:    { valueFlags: new Set(['-p', '--pid']), positionals: 1 },
  numactl: { valueFlags: new Set(['--cpunodebind', '--membind', '--physcpubind', '-N', '-m', '-C']) },
  strace:  { valueFlags: new Set(['-e', '-o', '--output', '-p', '-s', '-E']) },
  ltrace:  { valueFlags: new Set(['-e', '-o', '--output', '-p', '-s']) },
  unbuffer:  { valueFlags: new Set(['-p']) },
  catchsegv: { valueFlags: new Set() },
  torsocks:  { valueFlags: new Set(['-u', '-p', '-a', '-P']) },
  eatmydata: { valueFlags: new Set() },
  retry:     { valueFlags: new Set(['-t', '-d', '-s']) },
  cpulimit:  { valueFlags: new Set(['-l', '--limit', '-p', '--pid']) },
  setarch:   { valueFlags: new Set(), positionals: 1 },
  faketime:  { valueFlags: new Set(['-f']), positionals: 1 },
  'xvfb-run': { valueFlags: new Set(['-n', '-s', '--server-args', '-f', '--auth-file']) },
  'systemd-run': { valueFlags: new Set(['-p', '--property', '-u', '--unit', '--slice', '-E', '--setenv']) },
  parallel:  { valueFlags: new Set(['-j', '--jobs', '-N', '--delimiter', '-d']) },
  valgrind:  { valueFlags: new Set() },
  direnv:    { valueFlags: new Set(), positionals: 1 },   // `direnv exec DIR CMD`
}

/** Shells dont l'argument de `-c` est lui-même une ligne de commande. */
const SHELL_C = new Set(['sh', 'bash', 'zsh', 'ksh', 'dash', 'ash', 'mksh', 'yash'])

/** Commandes qui exécutent une ligne de commande passée en ARGUMENT. */
const REENTRY_CMDS = new Set([...SHELL_C, 'eval', 'trap'])

/** Basename d'un mot (`/usr/bin/node` → `node`). */
function baseName(w) {
  const s = String(w)
  return (s.split('/').pop() || s).split('\\').pop() || s
}

/**
 * Retire les échappements `\x` d'un littéral hors quotes.
 * mvdan conserve les backslashes dans `Lit.Value` (`\-e` reste `\-e`) : sans ce
 * traitement, `node \-e code` échapperait à l'ancrage du flag.
 * La continuation de ligne est déjà résolue par le parseur.
 * @param {string} s
 * @returns {string}
 */
function unescapeBare(s) {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) { out += s[i + 1]; i++; continue }
    out += s[i]
  }
  return out
}

/**
 * Retire les échappements valides à l'intérieur de `"…"`.
 * Dans une double-quote bash, `\` n'échappe QUE `$ ` " \` et le saut de ligne ;
 * devant tout autre caractère il reste littéral (`"\q"` vaut `\q`).
 * @param {string} s
 * @returns {string}
 */
function unescapeDouble(s) {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
      if (s[i + 1] !== '\n') out += s[i + 1]
      i++
      continue
    }
    out += s[i]
  }
  return out
}

/**
 * Résout la valeur littérale d'un mot (`Word`) de l'AST.
 * @param {any} word
 * @returns {{ text: string, hasBareExpansion: boolean, hasLiteralPart: boolean }}
 */
function resolveWord(word) {
  let text = ''
  let hasBareExpansion = false
  let hasLiteralPart = false

  for (const part of (word?.Parts || [])) {
    switch (syntax.NodeType(part)) {
      case 'Lit':
        text += unescapeBare(part.Value || '')
        hasLiteralPart = true
        break
      case 'SglQuoted':
        // `$'…'` (ANSI-C) : déquoté ET décodé (hex `\x2d`, octal `\055`, `\u`…).
        text += part.Dollar ? decodeAnsiC(part.Value || '') : (part.Value || '')
        hasLiteralPart = true
        break
      case 'DblQuoted':
        hasLiteralPart = true
        for (const inner of (part.Parts || [])) {
          if (syntax.NodeType(inner) === 'Lit') text += unescapeDouble(inner.Value || '')
          // Une expansion DANS des guillemets ne subit pas de word splitting :
          // elle laisse un argument (fût-il vide) et borne donc le scan de flags.
        }
        break
      default:
        // ParamExp, CmdSubst, ArithmExp, ProcSubst, ExtGlob… hors quotes :
        // valeur inconnue, et le mot entier disparaît si elle est vide.
        hasBareExpansion = true
        break
    }
  }

  return { text, hasBareExpansion, hasLiteralPart }
}

/**
 * Argv littéral d'un `CallExpr`. Les mots entièrement composés d'une expansion
 * non quotée sont retirés : ils peuvent valoir la chaîne vide, auquel cas le
 * shell supprime le mot (`node $UNSET -e x` exécute bien `node -e x`).
 *
 * `anyExpanded` signale qu'au moins un mot portait une expansion : sa VALEUR
 * est inconnue statiquement. Pour une commande de ré-entrée (`eval`, `sh -c`),
 * cela veut dire que le code à exécuter est illisible — l'appelant doit alors
 * refuser d'analyser plutôt que de conclure « rien de dangereux ».
 * @param {any} call
 * @returns {{ words: string[], anyExpanded: boolean }}
 */
function callWords(call) {
  const words = []
  let anyExpanded = false
  for (const w of (call?.Args || [])) {
    const { text, hasBareExpansion, hasLiteralPart } = resolveWord(w)
    if (hasBareExpansion) anyExpanded = true
    if (text === '' && hasBareExpansion && !hasLiteralPart) continue // le mot peut disparaître
    words.push(text)
  }
  return { words, anyExpanded }
}

/**
 * Saute les wrappers connus et les préfixes `VAR=val` pour rendre l'argv qui
 * commence au binaire RÉELLEMENT exécuté.
 * @param {string[]} words
 * @returns {string[]}
 */
function resolveWrappers(words) {
  let i = 0
  // Garde-fou : une ligne ne peut pas empiler indéfiniment de wrappers. CRF-01 : au-delà, ERREUR
  // (fail-closed) — avant, la boucle s'arrêtait en silence et l'argv rendu commençait au 33e
  // wrapper, ce qui masquait le binaire réel (`nice`×40 `node -e …` passait).
  for (let guard = 0; ; guard++) {
    while (i < words.length && ASSIGN_RE.test(words[i])) i++
    if (i >= words.length) break

    const spec = WRAPPERS[baseName(words[i])]
    if (!spec) break
    if (guard >= MAX_WRAPPERS) throw new ShellTooComplexError(`plus de ${MAX_WRAPPERS} wrappers empilés`)
    i++

    let positionals = spec.positionals || 0
    while (i < words.length) {
      const w = words[i]
      if (w === '--') { i++; break }
      if (spec.assigns && ASSIGN_RE.test(w)) { i++; continue }
      if (w.length > 1 && w.startsWith('-')) {
        i += spec.valueFlags.has(w) ? 2 : 1
        continue
      }
      if (positionals > 0) { positionals--; i++; continue }
      break
    }
  }
  return words.slice(i)
}

/**
 * Si l'argv est une ré-entrée (`sh -c <code>`, `eval <code>`), rend le code
 * shell à ré-analyser, sinon null.
 * @param {string[]} argv
 * @returns {string|null}
 */
function reentryCode(argv) {
  if (argv.length === 0) return null
  const name = baseName(argv[0])

  if (name === 'eval') {
    const code = argv.slice(1).join(' ').trim()
    return code || null
  }

  // `trap 'code' SIGNAL…` : le premier opérande est une ligne de commande
  // exécutée à la réception du signal. Même famille que `sh -c`.
  if (name === 'trap') {
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '-l' || argv[i] === '-p') continue
      return argv[i] || null
    }
    return null
  }

  if (SHELL_C.has(name)) {
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]
      if (!a.startsWith('-')) break              // premier non-flag : script, pas du code inline
      if (a === '--') break
      // `-c`, mais aussi groupé (`sh -xc 'code'`). Tiret simple uniquement :
      // un flag long (`--noprofile`) contient un « c » sans être `-c`.
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return argv[i + 1] ?? null
    }
  }

  return null
}

/** Outils dont l'option `-c` prend une LIGNE DE COMMANDE (comme `sh -c`). */
const DASH_C_RUNNERS = new Set(['su', 'runuser', 'script'])

/** Prédicats de `find` dont l'argument est une commande à exécuter. */
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir'])

/**
 * Commandes IMBRIQUÉES qu'un simple saut de wrapper ne peut pas exprimer :
 * l'argv du wrapper contient lui-même une autre commande.
 *   - `env -S "node -e code"`  → chaîne à re-parser (le `-S` découpe la chaîne)
 *   - `su -c 'node -e code'`   → idem (`su`, `runuser`, `script -c`)
 *   - `find … -exec node -e code \;` → argv déjà tokenisé, à scanner tel quel
 *
 * @param {string[]} words argv littéral AVANT saut des wrappers
 * @returns {{ codes: string[], argvs: string[][] }}
 */
function embeddedCommands(words) {
  /** @type {{ codes: string[], argvs: string[][] }} */
  const found = { codes: [], argvs: [] }

  for (let i = 0; i < words.length; i++) {
    const base = baseName(words[i])

    // `env -S <chaîne>` : bash ne découpe pas, c'est env qui le fait.
    if (base === 'env') {
      for (let j = i + 1; j < words.length; j++) {
        const w = words[j]
        if (w === '-S' || w === '--split-string') { if (words[j + 1]) found.codes.push(words[j + 1]); break }
        const m = /^--split-string=([\s\S]*)$/.exec(w)
        if (m) { found.codes.push(m[1]); break }
        if (!w.startsWith('-')) break
      }
    }

    if (DASH_C_RUNNERS.has(base)) {
      for (let j = i + 1; j < words.length; j++) {
        const w = words[j]
        if (w === '-c' || w === '--command') { if (words[j + 1]) found.codes.push(words[j + 1]); break }
        const m = /^--command=([\s\S]*)$/.exec(w)
        if (m) { found.codes.push(m[1]); break }
      }
    }

    if (base === 'find') {
      for (let j = i + 1; j < words.length; j++) {
        if (!FIND_EXEC.has(words[j])) continue
        const seg = []
        // L'argv de -exec court jusqu'au `;` ou `+` terminateur.
        for (let k = j + 1; k < words.length && words[k] !== ';' && words[k] !== '+'; k++) seg.push(words[k])
        if (seg.length) found.argvs.push(seg)
        j += seg.length
      }
    }
  }

  return found
}

/**
 * Extrait l'argv RÉSOLU de chaque commande réellement exécutée par `cmd`.
 *
 * @param {string} cmd ligne de commande shell
 * @returns {string[][]} un argv par commande, wrappers déjà résolus
 * @throws {Error} si la ligne est syntaxiquement invalide, si le parseur est
 *   indisponible, ou (ShellTooComplexError, code ADA_SHELL_TOO_COMPLEX) si une
 *   limite est dépassée : ré-entrée > MAX_REENTRY_DEPTH, plus de MAX_COMMANDS
 *   commandes, plus de MAX_WRAPPERS wrappers empilés — l'appelant
 *   DOIT traiter cela en fail-closed.
 */
function extractCommands(cmd) {
  if (typeof cmd !== 'string' || cmd.trim() === '') return []

  /** @type {string[][]} */
  const out = []
  /** @type {{ src: string, depth: number }[]} */
  const queue = [{ src: cmd, depth: 0 }]

  while (queue.length) {
    const item = queue.shift()
    if (!item) break
    const { src, depth } = item
    if (depth > MAX_REENTRY_DEPTH) {
      throw new ShellTooComplexError(`profondeur de ré-entrée shell > ${MAX_REENTRY_DEPTH}`)
    }

    // Un parseur neuf par source : l'état interne n'est pas réentrant.
    const file = syntax.NewParser(syntax.KeepComments(false), syntax.Variant(syntax.LangBash)).Parse(src, 'cmd')

    // Walk descend dans les substitutions, subshells, blocs et structures de
    // contrôle : chaque commande imbriquée remonte comme son propre CallExpr.
    /**
     * Enregistre un argv résolu et met en file sa éventuelle ré-entrée.
     * @param {string[]} argv
     * @param {boolean} expanded un mot de la commande portait une expansion
     */
    const record = (argv, expanded) => {
      if (argv.length === 0) return
      // CRF-01 — jamais de troncature silencieuse : la commande suivante pourrait être la cible.
      if (out.length >= MAX_COMMANDS) throw new ShellTooComplexError(`plus de ${MAX_COMMANDS} commandes`)
      out.push(argv)
      // `sh -c '…'` / `eval '…'` / `trap '…'` : le code est une CHAÎNE pour le
      // parseur, donc invisible au Walk. On le ré-analyse comme une ligne à
      // part entière.
      const code = reentryCode(argv)
      if (code) { queue.push({ src: code, depth: depth + 1 }); return }

      // Ré-entrée dont le CODE vient d'une expansion (`eval $(…)`,
      // `sh -c "$CMD"`) : sa valeur est inconnue statiquement. Conclure
      // « rien de dangereux » serait un contournement trivial — on refuse
      // d'analyser, ce que l'appelant traite en fail-closed.
      if (expanded && REENTRY_CMDS.has(baseName(argv[0]))) {
        throw new Error(`code de ré-entrée non littéral (${baseName(argv[0])} dont l'argument vient d'une expansion)`)
      }
    }

    syntax.Walk(file, node => {
      if (!node || syntax.NodeType(node) !== 'CallExpr') return true

      const { words: raw, anyExpanded } = callWords(node)
      record(resolveWrappers(raw), anyExpanded)

      // Commandes portées DANS l'argv (`env -S`, `su -c`, `find -exec`).
      const emb = embeddedCommands(raw)
      for (const code of emb.codes) queue.push({ src: code, depth: depth + 1 })
      for (const argv of emb.argvs) record(resolveWrappers(argv), anyExpanded)

      return true
    })
  }

  return out
}

module.exports = { extractCommands, resolveWrappers, resolveWord, reentryCode, embeddedCommands, baseName, WRAPPERS, SHELL_C, ShellTooComplexError, MAX_COMMANDS, MAX_WRAPPERS, MAX_REENTRY_DEPTH }
