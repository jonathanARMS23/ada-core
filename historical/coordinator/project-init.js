'use strict'
/**
 * coordinator/project-init.js — I14 : `ada init [dossier] [--codex] [--project-id <id>] [--dry-run]`.
 *
 * Remplace l'ancien stub `bin/create.js` (`create-ada init`, qui promettait des commandes
 * inexistantes et écrivait dans un `.claude` codé en dur). Prépare UN projet cible :
 *   - `.ada/project.json`  : { projectId, stack[], initializedBy, initializedAt } — créé seulement
 *                            s'il est absent (l'identité mémoire d'un projet ne change jamais) ;
 *   - `.ada/engines.yaml`  : copie de `.ada/engines.yaml.example` du dépôt ADA, si absent ;
 *   - `CLAUDE.md`          : gabarit projet minimal, si absent (jamais écrasé) ;
 *   - `--codex`            : délègue à `scripts/install-codex-pack.js` (pack mémoire Codex) ;
 *                            `--trust` (opt-in) : trust du projet + approbation du hook ADA dans Codex.
 * La stack est détectée par `router.detectProjectStack` (mêmes marqueurs que le routage).
 * Aucun lien symbolique suivi sous la racine du projet (même règle que le pack Codex).
 */
const fs = require('fs')
const path = require('path')

const STACK_CANDIDATES = ['nestjs', 'nextjs', 'drf', 'react-native', 'android', 'swift']
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

function slug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'projet'
}

/** Stacks présentes sur le disque (ordre de STACK_CANDIDATES). */
function detectStacks(dir) {
  const { detectProjectStack } = require('./router.js')
  return STACK_CANDIDATES.filter(agent => detectProjectStack([agent], dir) === agent)
}

function assertNoSymlink(root, file) {
  const rel = path.relative(root, file)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`cible hors du projet : ${file}`)
  let cur = root
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part)
    let st
    try { st = fs.lstatSync(cur) } catch { return }
    if (st.isSymbolicLink()) throw new Error(`lien symbolique refusé dans le projet : ${cur}`)
  }
}

/** Écrit `file` seulement s'il n'existe pas. Retourne 'created' | 'kept'. */
function createIfAbsent(root, file, content, dryRun) {
  assertNoSymlink(root, file)
  if (fs.existsSync(file)) return 'kept'
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    assertNoSymlink(root, file)
    fs.writeFileSync(file, content, { flag: 'wx' })
  }
  return 'created'
}

function claudeMdTemplate(name, stacks) {
  return [
    `# ${name}`,
    '',
    '> Initialisé par `ada init`. Ce fichier appartient au projet : complétez-le librement.',
    '',
    '## Stack',
    stacks.length ? stacks.map(s => `- ${s}`).join('\n') : '- (non détectée — à compléter)',
    '',
    '## Conventions',
    '- Tests avant implémentation (TDD).',
    '- Conventional Commits.',
    '- Aucun secret dans le code.',
    '',
    '## Commandes ADA utiles',
    '- `ada run "<tâche>"` — classe la tâche et l’exécute (solo par défaut).',
    '- `ada bank recall "<sujet>"` — conventions et mémoire du projet.',
    '- `ada engine status` — moteurs (Claude Code, Codex) activés pour ce projet.',
    '',
  ].join('\n')
}

/**
 * @param {{target:string, repoRoot:string, projectId?:string, codex?:boolean, coordinator?:string,
 *          codexHome?:string, dryRun?:boolean, spawn?:Function, nodeBin?:string}} o
 * @returns {{target:string, projectId:string, stacks:string[], files:Array<{file:string,status:string}>, codex:null|{status:number}}}
 */
function initProject(o) {
  const target = path.resolve(o.target || '.')
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new Error(`dossier cible introuvable : ${target}`)
  if (o.projectId !== undefined && !PROJECT_ID_RE.test(o.projectId)) {
    throw new Error(`--project-id invalide : "${o.projectId}" (attendu : [a-z0-9][a-z0-9-]{0,63})`)
  }
  const dryRun = !!o.dryRun
  const stacks = detectStacks(target)
  const files = []
  const rec = (file, status) => files.push({ file: path.relative(target, file), status })

  const pj = path.join(target, '.ada', 'project.json')
  let projectId = o.projectId || slug(path.basename(target))
  if (fs.existsSync(pj)) {
    try { projectId = JSON.parse(fs.readFileSync(pj, 'utf8')).projectId || projectId } catch { /* conservé tel quel */ }
  }
  rec(pj, createIfAbsent(target, pj, JSON.stringify({
    projectId, stack: stacks, initializedBy: 'ada init', initializedAt: new Date().toISOString(),
  }, null, 2) + '\n', dryRun))

  const example = path.join(o.repoRoot, '.ada', 'engines.yaml.example')
  if (!fs.existsSync(example)) throw new Error(`gabarit introuvable : ${example}`)
  const ey = path.join(target, '.ada', 'engines.yaml')
  rec(ey, createIfAbsent(target, ey, fs.readFileSync(example, 'utf8'), dryRun))

  const md = path.join(target, 'CLAUDE.md')
  rec(md, createIfAbsent(target, md, claudeMdTemplate(path.basename(target), stacks), dryRun))

  let codex = null
  if (o.codex) {
    const script = path.join(o.repoRoot, 'scripts', 'install-codex-pack.js')
    if (!fs.existsSync(script)) throw new Error(`scripts/install-codex-pack.js introuvable : ${script}`)
    const args = [script, target, '--project-id', projectId]
    if (o.coordinator) args.push('--coordinator', o.coordinator)
    if (o.codexHome) args.push('--codex-home', o.codexHome)
    if (o.trust) args.push('--trust')
    if (dryRun) args.push('--dry-run')
    const spawn = o.spawn || require('child_process').spawnSync
    const r = spawn(o.nodeBin || process.execPath, args, { stdio: 'inherit', env: process.env })
    codex = { status: r.status ?? 1 }
  }
  return { target, projectId, stacks, files, codex }
}

/** Analyse `ada init` : [dossier] [--codex [--trust]] [--project-id <id>] [--codex-home <dir>] [--dry-run]. */
function parseInitArgs(argv) {
  const o = { target: '.', codex: false, dryRun: false }
  let positional = 0
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--codex') o.codex = true
    else if (a === '--dry-run') o.dryRun = true
    else if (a === '--trust') o.trust = true
    else if (a === '--project-id') o.projectId = argv[++i]
    else if (a === '--codex-home') o.codexHome = argv[++i]
    else if (a.startsWith('--')) throw new Error(`option inconnue : ${a}`)
    else if (positional++ === 0) o.target = a
    else throw new Error(`argument en trop : ${a}`)
  }
  return o
}

module.exports = { initProject, parseInitArgs, detectStacks, claudeMdTemplate, STACK_CANDIDATES }
