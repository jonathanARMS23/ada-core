#!/usr/bin/env node
'use strict'
/**
 * scripts/generate-capability-matrix.js — Matrice de capacités générée (F8b)
 *
 * Finding F8 de l'audit (docs/AUDIT-ADA-2026-09-09.md) : le README affirme des
 * chiffres (agents, skills, hooks, profils, serveurs MCP…) et des versions
 * (Next.js, PostgreSQL…) sans garantie qu'ils reflètent l'état réel du dépôt.
 * F8a (docs/f8a-readme-version-alignment) a corrigé une partie de ces chiffres
 * À LA MAIN, une fois. Ce script rend la correction DURABLE : chaque compteur
 * est calculé depuis les fichiers réels (jamais une valeur écrite en dur), et
 * `--check` échoue si le README a dérivé de l'état réel.
 *
 * Comptage des agents : ce script REIMPLÉMENTE (ne réutilise pas, `ada.js` est
 * hors périmètre de refonte) l'algorithme exact de `listAgents()` dans
 * `.claude/bin/ada.js` (fonction `cmdAgents`) : fichiers .md à la racine de
 * `.claude/agents/` (hors `README-ruflo-agents.md`) + sous-dossiers contenant
 * un `CLAUDE.md`, dédupliqués par nom (le dossier prime sur le fichier), classé
 * ADA/Ruflo par un test de contenu (mention "Ruflo"/"Claude Flow"/"SKILL.md").
 * Vérifié 2026-09-10 par comptage frais : 104 agents (32 ADA + 72 Ruflo), PAS
 * 131 (59+72) comme l'affirmait le README, et PAS non plus les 192 fichiers
 * .md que donne un `find .claude/agents -name '*.md' | wc -l` naïf (ce total
 * inclut les 32 doublons `full/` + 32 `stubs/` du lazy-loading, qui ne sont
 * pas des agents supplémentaires — cf. rapport F8b pour le détail des deux
 * affirmations contradictoires tranchées par ce comptage).
 *
 * Usage :
 *   node scripts/generate-capability-matrix.js               # régénère README.md
 *   node scripts/generate-capability-matrix.js --check        # vérifie sans écrire (CI)
 *   node scripts/generate-capability-matrix.js --root <repo>  # autre racine de dépôt
 *   node scripts/generate-capability-matrix.js --readme <f>   # autre fichier cible
 */

const { existsSync, readFileSync, writeFileSync, readdirSync } = require('node:fs')
const { join } = require('node:path')

const MARK_START = '<!-- CAPABILITY-MATRIX:START -->'
const MARK_END = '<!-- CAPABILITY-MATRIX:END -->'

// ── Comptage : agents ──────────────────────────────────────────────────────────

/**
 * Réimplémentation de `listAgents()` (`.claude/bin/ada.js`, fonction
 * `cmdAgents`) — voir le commentaire d'en-tête. Toute divergence avec le
 * comportement réel de `ada agents list` doit être corrigée ICI ET LÀ-BAS.
 * @param {string} repoRoot
 * @returns {{total:number, ada:number, ruflo:number}}
 */
function countAgents(repoRoot) {
  const agentsDir = join(repoRoot, '.claude', 'agents')
  const entries = readdirSync(agentsDir, { withFileTypes: true })
  const items = []
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'README-ruflo-agents.md') continue
    if (e.isFile() && e.name.endsWith('.md')) {
      const content = readFileSync(join(agentsDir, e.name), 'utf8')
      const isRuflo = /Ruflo|ruflo|Claude Flow|SKILL\.md/.test(content)
      items.push({ name: e.name.replace(/\.md$/, ''), source: isRuflo ? 'ruflo' : 'ada' })
    } else if (e.isDirectory()) {
      const claudeMd = join(agentsDir, e.name, 'CLAUDE.md')
      if (existsSync(claudeMd)) items.push({ name: e.name, source: 'ada' })
    }
  }
  // Dédupliqué par nom : le dossier (CLAUDE.md) prime sur le fichier .md,
  // exactement comme dans ada.js.
  const byName = new Map()
  for (const a of items) {
    const existing = byName.get(a.name)
    if (!existing || a.source === 'ada') byName.set(a.name, a)
  }
  const unique = [...byName.values()]
  return {
    total: unique.length,
    ada: unique.filter((a) => a.source === 'ada').length,
    ruflo: unique.filter((a) => a.source === 'ruflo').length,
  }
}

/**
 * Catalogue lazy-loading (`.claude/agents/full/` et `.claude/agents/stubs/`) —
 * distinct de `countAgents` : ce sont les agents ADA-natifs chargés en version
 * complète ou en stub selon le profil actif. Les deux dossiers doivent
 * contenir le même jeu de noms (sinon avertissement).
 * @param {string} repoRoot
 * @returns {{full:number, stubs:number, mismatch:boolean}}
 */
function countLazyLoadingAgents(repoRoot) {
  const agentsDir = join(repoRoot, '.claude', 'agents')
  const full = readdirSync(join(agentsDir, 'full')).filter((f) => f.endsWith('.md'))
  const stubs = readdirSync(join(agentsDir, 'stubs')).filter((f) => f.endsWith('.md'))
  const sameSet = full.length === stubs.length && full.slice().sort().join(',') === stubs.slice().sort().join(',')
  return { full: full.length, stubs: stubs.length, mismatch: !sameSet }
}

// ── Comptage : skills ────────────────────────────────────────────────────────

/**
 * Une "skill" = un fichier .md directement sous `.claude/skills/<agent>/`
 * (pas de récursion dans les sous-dossiers — exclut délibérément les paquets
 * `lessons/` installés dynamiquement par le Skill Marketplace, qui ne sont pas
 * des recettes du catalogue statique).
 * @param {string} repoRoot
 * @returns {{total:number, folders:number}}
 */
function countSkills(repoRoot) {
  const skillsDir = join(repoRoot, '.claude', 'skills')
  const dirs = readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory())
  let total = 0
  for (const d of dirs) {
    total += readdirSync(join(skillsDir, d.name)).filter((f) => f.endsWith('.md')).length
  }
  return { total, folders: dirs.length }
}

// ── Comptage : slash commands ───────────────────────────────────────────────

/**
 * @param {string} repoRoot
 * @returns {{total:number, saas:number, dev:number}}
 */
function countCommands(repoRoot) {
  const dir = join(repoRoot, '.claude', 'commands')
  const files = readdirSync(dir).filter((f) => f.endsWith('.md'))
  const saas = files.filter((f) => f.startsWith('saas-')).length
  return { total: files.length, saas, dev: files.length - saas }
}

// ── Comptage : hooks ─────────────────────────────────────────────────────────

/**
 * Vrai si `filename` (ex. "skill-cache.js") apparaît comme référence entière
 * dans `src`, pas comme sous-chaîne d'un autre nom — ex. "skill-cache.js" est
 * littéralement contenu dans "session-skill-cache.json", ce qui donnerait un
 * faux positif avec un simple `.includes()`.
 * @param {string} src
 * @param {string} filename
 * @returns {boolean}
 */
function mentionsFilename(src, filename) {
  const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}(?![a-zA-Z0-9])`).test(src)
}

/**
 * Un hook est "câblé" s'il est référencé ailleurs que dans son propre fichier :
 * dans `.claude/settings.json` (bloc `hooks`), dans un slash command
 * (`.claude/commands/*.md`, ex. mark-summarized.js appelé par /summarize), ou
 * requis par un AUTRE hook (ex. session-end.js requis par stop-hook.js).
 * @param {string} repoRoot
 * @returns {{total:number, wired:string[], orphaned:string[]}}
 */
function countHooks(repoRoot) {
  const dir = join(repoRoot, '.claude', 'hooks')
  const files = readdirSync(dir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))
  const settings = JSON.parse(readFileSync(join(repoRoot, '.claude', 'settings.json'), 'utf8'))
  const settingsSrc = JSON.stringify(settings.hooks ?? {})
  const commandsDir = join(repoRoot, '.claude', 'commands')
  const commandsSrc = readdirSync(commandsDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => readFileSync(join(commandsDir, f), 'utf8'))
    .join('\n')

  const wired = []
  const orphaned = []
  for (const f of files) {
    const others = files
      .filter((x) => x !== f)
      .map((x) => readFileSync(join(dir, x), 'utf8'))
      .join('\n')
    const refSrc = `${settingsSrc}\n${commandsSrc}\n${others}`
    if (mentionsFilename(refSrc, f)) wired.push(f); else orphaned.push(f)
  }
  return { total: files.length, wired, orphaned }
}

/**
 * Première ligne substantielle du commentaire d'en-tête d'un hook, utilisée
 * comme "Rôle" quand aucun `statusMessage` de `settings.json` n'existe. Si la
 * ligne est le bandeau "<fichier> — <description>", ne garde que la partie
 * après le tiret (évite de ré-afficher le nom de fichier, déjà en 1re colonne).
 * @param {string} src
 * @param {string} filename
 * @returns {string|null}
 */
function extractHeaderDoc(src, filename) {
  const lines = src.split('\n').slice(0, 15)
  for (const raw of lines) {
    const line = raw.replace(/^\s*(\/\*\*?|\*\/|\*|\/\/)\s?/, '').trim()
    if (!line || line === "'use strict'" || line.startsWith('#!')) continue
    if (/^Rôle\s*:?$/i.test(line) || /^Contenu\b/i.test(line)) continue
    const dashIdx = line.indexOf('—')
    if (line.includes(filename) && dashIdx !== -1) {
      const rest = line.slice(dashIdx + 1).trim()
      if (rest.length > 10) return rest
      continue
    }
    if (line.includes(filename)) continue
    return line
  }
  return null
}

/**
 * Décrit chaque hook réel : Type/Déclencheur/Rôle, calculés depuis
 * `.claude/settings.json` (câblage officiel Claude Code), les slash commands
 * qui l'invoquent directement, ou les autres hooks qui le requièrent — avec
 * repli sur l'en-tête du fichier, jamais une prose écrite en dur.
 * @param {string} repoRoot
 * @returns {{file:string, type:string, trigger:string, role:string}[]}
 */
function describeHooks(repoRoot) {
  const dir = join(repoRoot, '.claude', 'hooks')
  const files = readdirSync(dir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))
  const settings = JSON.parse(readFileSync(join(repoRoot, '.claude', 'settings.json'), 'utf8'))
  const hooks = settings.hooks ?? {}

  /** @type {Map<string, {type:string, trigger:string, role:string}>} */
  const bySettings = new Map()
  for (const [eventType, entries] of Object.entries(hooks)) {
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      const matcher = entry.matcher ?? '—'
      for (const hk of entry.hooks ?? []) {
        const m = String(hk.command ?? '').match(/hooks\/([a-zA-Z0-9_-]+\.js)/)
        if (!m) continue
        bySettings.set(m[1], { type: eventType, trigger: matcher, role: hk.statusMessage ?? '—' })
      }
    }
  }

  const commandsDir = join(repoRoot, '.claude', 'commands')
  const commandFiles = readdirSync(commandsDir).filter((f) => f.endsWith('.md'))

  return files.map((f) => {
    const src = readFileSync(join(dir, f), 'utf8')
    const settingsInfo = bySettings.get(f)
    if (settingsInfo) return { file: f, ...settingsInfo }

    const callingCommand = commandFiles.find((cmdFile) => mentionsFilename(readFileSync(join(commandsDir, cmdFile), 'utf8'), f))
    if (callingCommand) {
      return {
        file: f,
        type: 'Slash command',
        trigger: `/${callingCommand.replace(/\.md$/, '')}`,
        role: extractHeaderDoc(src, f) ?? '—',
      }
    }

    const requiringHook = files.find((other) => other !== f && mentionsFilename(readFileSync(join(dir, other), 'utf8'), f))
    if (requiringHook) {
      return { file: f, type: 'Interne', trigger: `requis par ${requiringHook}`, role: extractHeaderDoc(src, f) ?? '—' }
    }

    return { file: f, type: 'Non câblé', trigger: '—', role: extractHeaderDoc(src, f) ?? '—' }
  })
}

// ── Comptage : team profiles ─────────────────────────────────────────────────

/**
 * `.claude/teams/profiles.json` : `team_profiles` est un objet où les clés
 * `_cluster_*` sont des séparateurs de section (pas des profils) — le premier
 * cluster (`_cluster_native`) regroupe les profils natifs ADA, tous les
 * clusters suivants les profils dérivés de Ruflo. `stack_profiles` est un
 * troisième groupe (raccourcis de stack), ni natif ni Ruflo au même sens.
 * @param {string} repoRoot
 * @returns {{total:number, native:number, ruflo:number, stack:number}}
 */
function countProfiles(repoRoot) {
  const data = JSON.parse(readFileSync(join(repoRoot, '.claude', 'teams', 'profiles.json'), 'utf8'))
  const tp = data.team_profiles ?? {}
  const sp = data.stack_profiles ?? {}
  let native = 0
  let ruflo = 0
  let inNativeCluster = true
  for (const k of Object.keys(tp)) {
    if (k.startsWith('_cluster_')) { inNativeCluster = k === '_cluster_native'; continue }
    if (inNativeCluster) native++; else ruflo++
  }
  const stack = Object.keys(sp).length
  return { total: native + ruflo + stack, native, ruflo, stack }
}

// ── Comptage : serveurs MCP ──────────────────────────────────────────────────

/**
 * Source unique : `.claude/coordinator/mcp-catalog.js` (MCP_CATALOG), servi par
 * la méthode RPC `mcp.registry` au Desktop et à l'UI. L'ancien gabarit
 * `mcp/mcp-servers.json` (jamais installé) y a été fusionné puis supprimé.
 * @param {string} repoRoot
 * @returns {{total:number, servers:{name:string, package:string}[]}}
 */
function countMcpServers(repoRoot) {
  const file = join(repoRoot, '.claude', 'coordinator', 'mcp-catalog.js')
  delete require.cache[require.resolve(file)]
  const { MCP_CATALOG } = require(file)
  const servers = MCP_CATALOG.map((e) => {
    const args = e.args ?? []
    const pkg = args.find((a) => typeof a === 'string' && !a.startsWith('-')) ?? e.command
    return { name: e.id, package: pkg }
  })
  return { total: servers.length, servers }
}

// ── Comptage : workers planifiés par le daemon ──────────────────────────────

/**
 * `DEFAULT_SCHEDULE` dans `.claude/workers/daemon.js` — seule liste réelle des
 * workers exécutés AUTOMATIQUEMENT en tâche de fond. Les autres fichiers sous
 * `.claude/workers/` existent mais sont invoqués à la demande (CLI, CI), pas
 * par le scheduler.
 * @param {string} repoRoot
 * @returns {{total:number, names:string[]}}
 */
function countScheduledWorkers(repoRoot) {
  const src = readFileSync(join(repoRoot, '.claude', 'workers', 'daemon.js'), 'utf8')
  const m = src.match(/const DEFAULT_SCHEDULE = \{([\s\S]*?)\n\}/)
  if (!m) throw new Error("countScheduledWorkers: DEFAULT_SCHEDULE introuvable dans workers/daemon.js — le format a-t-il changé ?")
  const names = [...m[1].matchAll(/^\s*'?([\w-]+)'?\s*:/gm)].map((mm) => mm[1])
  return { total: names.length, names }
}

// ── Comptage : versions (Node, NestJS, Next.js, PostgreSQL) ─────────────────

/**
 * @param {string} repoRoot
 * @returns {{nodeMin:number, nestjsMajor:number, nextjsAdaUiMajor:number, nestjsSaasMajor:number, nextjsSaasMajor:number, postgresMajor:number}}
 */
function readVersions(repoRoot) {
  const installSh = readFileSync(join(repoRoot, 'install.sh'), 'utf8')
  const nodeMatch = installSh.match(/node_major"\s*-lt\s*(\d+)/)
  if (!nodeMatch) throw new Error('readVersions: seuil Node.js introuvable dans install.sh')

  const nestjsPkg = JSON.parse(readFileSync(join(repoRoot, 'ada-api-nest', 'package.json'), 'utf8'))
  const nestjsRaw = nestjsPkg.dependencies?.['@nestjs/core']
  const nestjsMajor = nestjsRaw?.match(/(\d+)/)?.[1]
  if (!nestjsMajor) throw new Error('readVersions: @nestjs/core introuvable dans ada-api-nest/package.json')

  const uiPkg = JSON.parse(readFileSync(join(repoRoot, 'ada-ui', 'package.json'), 'utf8'))
  const nextAdaUiRaw = uiPkg.dependencies?.next
  const nextjsAdaUiMajor = nextAdaUiRaw?.match(/(\d+)/)?.[1]
  if (!nextjsAdaUiMajor) throw new Error('readVersions: next introuvable dans ada-ui/package.json')

  const saasInit = readFileSync(join(repoRoot, '.claude', 'commands', 'saas-init.md'), 'utf8')
  const saasMatch = saasInit.match(/NestJS (\d+(?:\.\d+)?) \+ Next\.js (\d+(?:\.\d+)?)/)
  if (!saasMatch) throw new Error('readVersions: stack NestJS+Next.js introuvable dans commands/saas-init.md')

  const compose = readFileSync(join(repoRoot, 'ada-api-nest', 'docker-compose.yml'), 'utf8')
  const pgMatch = compose.match(/postgres:(\d+)/)
  if (!pgMatch) throw new Error('readVersions: image postgres introuvable dans ada-api-nest/docker-compose.yml')

  return {
    nodeMin: parseInt(nodeMatch[1], 10),
    nestjsMajor: parseInt(nestjsMajor, 10),
    nextjsAdaUiMajor: parseInt(nextjsAdaUiMajor, 10),
    nestjsSaasMajor: parseInt(saasMatch[1], 10),
    nextjsSaasMajor: parseInt(saasMatch[2], 10),
    // Libellés major.minor tels qu'affichés (README, saas-init.md)
    nestjsLabel: (nestjsRaw.match(/(\d+(?:\.\d+)?)/) || [])[1],
    nestjsSaasLabel: saasMatch[1],
    nextjsSaasLabel: saasMatch[2],
    postgresMajor: parseInt(pgMatch[1], 10),
  }
}

// ── Comptage : features intelligence documentées (auto-cohérence README) ────

/**
 * Il n'existe aucun registre de features en code (ni FEATURES.json, ni
 * constante dédiée) : les IDs F<n> ne vivent que dans les deux tableaux du
 * README (§ Features Intelligence — v7). La seule vérification mécanique
 * possible est donc l'AUTO-COHÉRENCE : le total annoncé doit correspondre au
 * nombre de lignes `| Fxx | ... |` réellement présentes dans le README.
 * @param {string} readmeContent
 * @returns {{total:number, min:number, max:number, ids:number[], gaps:number[]}}
 */
function extractFeatureIds(readmeContent) {
  const ids = [...readmeContent.matchAll(/^\|\s*F(\d+)\s*\|/gm)].map((m) => parseInt(m[1], 10))
  const unique = [...new Set(ids)].sort((a, b) => a - b)
  const min = unique[0]
  const max = unique[unique.length - 1]
  const gaps = []
  for (let i = min; i <= max; i++) if (!unique.includes(i)) gaps.push(i)
  return { total: unique.length, min, max, ids: unique, gaps }
}

// ── Capacités majeures : livré / branché / testé / expérimental ────────────

/**
 * Statut mécanique à partir de 3 signaux booléens :
 *  - implemented : le(s) fichier(s) porteur(s) de la capacité existe(nt)
 *  - wired       : la capacité est atteignable depuis un point d'entrée réel
 *                   (dispatch CLI, settings.json, install.sh, slash command…)
 *  - tested      : une suite est enregistrée dans `.claude/tests/run-all.js`
 * @param {{implemented:boolean, wired:boolean, tested:boolean}} signals
 * @returns {'livré'|'branché'|'testé'|'expérimental'}
 */
function statusFor({ implemented, wired, tested }) {
  if (!implemented) return 'expérimental'
  if (wired && tested) return 'livré'
  if (wired) return 'branché'
  if (tested) return 'testé'
  return 'expérimental'
}

/**
 * @param {string} repoRoot
 * @param {ReturnType<typeof computeCounts>} counts
 * @returns {{name:string, status:string, detail:string}[]}
 */
function computeCapabilities(repoRoot, counts) {
  const runAllSrc = readFileSync(join(repoRoot, '.claude', 'tests', 'run-all.js'), 'utf8')
  const hasSuite = (name) => runAllSrc.includes(`'${name}'`)
  const exists = (...parts) => existsSync(join(repoRoot, ...parts))
  const grepAny = (file, needles) => {
    const src = readFileSync(join(repoRoot, ...file), 'utf8')
    return needles.some((n) => src.includes(n))
  }

  const rows = []

  rows.push({
    name: 'Orchestration multi-agents (profils & routing)',
    ...(() => {
      const implemented = exists('.claude', 'coordinator', 'router.js') && exists('.claude', 'teams', 'profiles.json')
      const wired = grepAny(['.claude', 'coordinator', 'run.js'], ["require('./router.js')", 'require("./router.js")'])
      const tested = hasSuite('coordinator/router')
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: `${counts.profiles.total} profils (\`.claude/teams/profiles.json\`), ${counts.agents.total} agents (${counts.agents.ada} ADA + ${counts.agents.ruflo} Ruflo)`,
      }
    })(),
  })

  rows.push({
    name: 'Catalogue agents & skills (lazy loading)',
    ...(() => {
      const implemented = exists('.claude', 'agents', 'full') && exists('.claude', 'agents', 'stubs') && exists('.claude', 'skills')
      const wired = grepAny(['install.sh'], ['content_dirs=(agents skills', 'content_dirs=("agents" "skills"'])
      const tested = hasSuite('scripts/ada-manifest')
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: `${counts.agents.total} agents, ${counts.skills.total} skills ; ${counts.lazyLoading.full} agents ADA en version complète / ${counts.lazyLoading.stubs} en stub`,
      }
    })(),
  })

  rows.push({
    name: 'Marketplace de skills (packs signés Ed25519)',
    ...(() => {
      const implemented = exists('.claude', 'coordinator', 'skill-pack.js') && exists('.claude', 'coordinator', 'skill-registry.js')
      const wired = grepAny(['.claude', 'bin', 'ada.js'], ['registry.installPack(']) &&
        grepAny(['.claude', 'coordinator', 'control-handlers.js'], ["'skills.install'"])
      const tested = hasSuite('coordinator/skill-marketplace') && hasSuite('coordinator/ada-skill-marketplace-cli')
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: '`ada skill` search · install · update · uninstall · pack — index signé (clé éditeur dans plugins/trust.json), sha256, garde SSRF/zip-slip ; packs dans `<profil>/skills/<id>/` (SKILL.md)',
      }
    })(),
  })

  rows.push({
    name: 'Bank / mémoire (ReasoningBank)',
    ...(() => {
      const implemented = exists('.claude', 'coordinator', 'bank.js')
      const wired = grepAny(['.claude', 'bin', 'ada.js'], ["function cmdBank"])
      const tested = hasSuite('coordinator/bank') && hasSuite('coordinator/bank-recall')
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: 'coordinator/bank.js + recall sémantique (Ollama, repli TF-IDF) — voir docs/architecture-memoire.md',
      }
    })(),
  })

  rows.push({
    name: 'Budget / télémétrie',
    ...(() => {
      const implemented = exists('.claude', 'coordinator', 'budget-guard.js')
      const wired = grepAny(['.claude', 'coordinator', 'run.js'], ['budget-guard'])
      const tested = hasSuite('coordinator/budget-guard')
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: 'journal NDJSON shardé par mois (coordinator/budget-guard.js) — la discipline `--tokens/--cost` reste manuelle (CLAUDE.md)',
      }
    })(),
  })

  rows.push({
    name: 'Hooks de sécurité (Claude Code)',
    ...(() => {
      const implemented = counts.hooks.total > 0
      const wired = counts.hooks.wired.length > 0
      const tested = hasSuite('hooks/pre-tool-validator') && hasSuite('hooks/pre-bash')
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: `${counts.hooks.total} fichiers, ${counts.hooks.wired.length} câblés (settings.json / slash command / require interne)`
          + (counts.hooks.orphaned.length > 0 ? `, ${counts.hooks.orphaned.length} orphelin(s) : ${counts.hooks.orphaned.join(', ')}` : ''),
      }
    })(),
  })

  rows.push({
    name: 'Installeur multi-OS',
    ...(() => {
      const implemented = exists('install.sh') && exists('install.ps1')
      const wired = true // install.sh est le point d'entrée documenté du README
      const tested = hasSuite('scripts/install-sh') // couvre install.sh (bash) ; install.ps1 (Windows) n'a pas de suite dédiée
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: 'install.sh (macOS/Linux, testé) + install.ps1 (Windows natif, sans suite de test dédiée)',
      }
    })(),
  })

  rows.push({
    name: 'Daemon worker scheduler',
    ...(() => {
      const implemented = exists('.claude', 'workers', 'daemon.js')
      const wired = grepAny(['.claude', 'bin', 'ada.js'], ['function cmdDaemon'])
      const tested = hasSuite('workers/daemon')
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: `${counts.workers.total} workers planifiés (${counts.workers.names.join(' · ')})`,
      }
    })(),
  })

  rows.push({
    name: 'SaaS Builder (scaffold)',
    ...(() => {
      const implemented = exists('.claude', 'commands', 'saas-init.md')
      const wired = readFileSync(join(repoRoot, '.claude', 'teams', 'profiles.json'), 'utf8').includes('saas-builder')
      const tested = false // flux piloté par prompt (agents LLM) — pas de suite node:test possible
      return {
        status: statusFor({ implemented, wired, tested }),
        detail: `${counts.commands.saas} slash commands \`saas-*\`, stack NestJS ${counts.versions.nestjsSaasLabel} + Next.js ${counts.versions.nextjsSaasLabel}`,
      }
    })(),
  })

  return rows
}

// ── Assemblage du bloc généré ────────────────────────────────────────────────

function computeCounts(repoRoot, readmeContent) {
  return {
    agents: countAgents(repoRoot),
    lazyLoading: countLazyLoadingAgents(repoRoot),
    skills: countSkills(repoRoot),
    commands: countCommands(repoRoot),
    hooks: countHooks(repoRoot),
    hookDetails: describeHooks(repoRoot),
    profiles: countProfiles(repoRoot),
    mcp: countMcpServers(repoRoot),
    workers: countScheduledWorkers(repoRoot),
    versions: readVersions(repoRoot),
    features: extractFeatureIds(readmeContent),
  }
}

function fmtGaps(gaps) {
  return gaps.map((g) => `F${g}`).join('/')
}

/**
 * @param {ReturnType<typeof computeCounts>} counts
 * @param {{name:string,status:string,detail:string}[]} capabilities
 * @returns {string}
 */
function renderMatrixBlock(counts, capabilities) {
  const { agents, skills, commands, hooks, profiles, mcp, workers, features } = counts
  const lines = []
  lines.push(MARK_START)
  lines.push('<!-- Généré par `node .claude/scripts/generate-capability-matrix.js` — NE PAS ÉDITER À LA MAIN.')
  lines.push('     Pour mettre à jour : node .claude/scripts/generate-capability-matrix.js')
  lines.push('     Pour vérifier en CI : node .claude/scripts/generate-capability-matrix.js --check -->')
  lines.push('')
  lines.push('### Chiffres clés')
  lines.push('')
  lines.push('| Composant | Quantité | Source |')
  lines.push('|-----------|----------|--------|')
  lines.push(`| Agents spécialisés | **${agents.total}** (${agents.ada} ADA natifs + ${agents.ruflo} Ruflo) | \`.claude/agents/\` (fichiers .md + dossiers \`CLAUDE.md\`, dédupliqués) |`)
  lines.push(`| Skills (recettes prêtes à l'emploi) | ${skills.total} | \`.claude/skills/*/*.md\` (${skills.folders} dossiers) |`)
  lines.push(`| Slash commands | ${commands.total} (${commands.dev} dev + ${commands.saas} SaaS Builder) | \`.claude/commands/*.md\` |`)
  lines.push(`| Hooks Claude Code | ${hooks.total} (${hooks.wired.length} câblés, ${hooks.orphaned.length} orphelin(s)) | \`.claude/hooks/*.js\` + \`.claude/settings.json\` |`)
  lines.push(`| Team profiles | **${profiles.total}** (${profiles.native} natifs + ${profiles.ruflo} Ruflo dérivés + ${profiles.stack} profils stack) | \`.claude/teams/profiles.json\` |`)
  lines.push(`| Serveurs MCP configurés | ${mcp.total} | \`.claude/coordinator/mcp-catalog.js\` |`)
  lines.push(`| Features intelligence documentées | ${features.total} (F${features.min}–F${features.max}${features.gaps.length ? `, ${fmtGaps(features.gaps)} non attribués` : ''}) | tableaux \`README.md\` § Features Intelligence |`)
  lines.push(`| Workers planifiés (daemon) | ${workers.total} (${workers.names.join(' · ')}) | \`DEFAULT_SCHEDULE\` dans \`.claude/workers/daemon.js\` |`)
  lines.push('')
  lines.push('### Capacités')
  lines.push('')
  lines.push('| Capacité | État | Détail |')
  lines.push('|---|---|---|')
  for (const row of capabilities) {
    lines.push(`| ${row.name} | ${row.status} | ${row.detail} |`)
  }
  lines.push('')
  lines.push(MARK_END)
  return lines.join('\n')
}

// ── Champs scattered (mentions du même chiffre hors du bloc généré) ─────────

/**
 * Chaque champ décrit UNE mention numérique précise dans le README, ancrée
 * sur du texte stable (jamais sur le chiffre lui-même). `build` reconstruit
 * le texte complet à partir des valeurs réelles ; `check` compare les nombres
 * capturés par la regex aux valeurs réelles.
 * @param {ReturnType<typeof computeCounts>} c
 * @returns {{id:string, regex:RegExp, expected:number[], build:string}[]}
 */
function scatteredFields(c) {
  return [
    {
      id: 'intro-summary',
      regex: /un catalogue de \*\*(\d+) agents spécialisés\*\* \((\d+) ADA \+ (\d+) Ruflo\)(?: et |, )(\d+) skills(?: pour couvrir un large éventail de stacks,|,)? (\d+) profils de routing,/,
      expected: [c.agents.total, c.agents.ada, c.agents.ruflo, c.skills.total, c.profiles.total],
      build: `un catalogue de **${c.agents.total} agents spécialisés** (${c.agents.ada} ADA + ${c.agents.ruflo} Ruflo), ${c.skills.total} skills, ${c.profiles.total} profils de routing,`,
    },
    {
      id: 'stack-defaults',
      regex: /\*\*Stack par défaut :\*\* NestJS (\d+(?:\.\d+)?) · Next\.js (\d+(?:\.\d+)?) · PostgreSQL (\d+) · Prisma · Redis/,
      capturedFromMatch: (m) => [m[1], m[2], parseInt(m[3], 10)],
      expected: [c.versions.nestjsLabel, c.versions.nextjsSaasLabel, c.versions.postgresMajor],
      build: `**Stack par défaut :** NestJS ${c.versions.nestjsLabel} · Next.js ${c.versions.nextjsSaasLabel} · PostgreSQL ${c.versions.postgresMajor} · Prisma · Redis`,
    },
    {
      id: 'saas-builder-agents',
      regex: /Il orchestrate automatiquement les (\d+) agents pour produire/,
      expected: [c.agents.ada],
      build: `Il orchestrate automatiquement les ${c.agents.ada} agents pour produire`,
    },
    {
      id: 'agents-list-comment-1',
      regex: /Catalogue des (\d+) agents par catégorie/,
      expected: [c.agents.total],
      build: `Catalogue des ${c.agents.total} agents par catégorie`,
    },
    {
      id: 'agents-list-comment-2',
      regex: /# tous les (\d+) agents$/m,
      expected: [c.agents.total],
      build: `# tous les ${c.agents.total} agents`,
    },
    {
      id: 'hooks-heading',
      regex: /## Système de hooks — (\d+) hooks actifs/,
      expected: [c.hooks.total],
      build: `## Système de hooks — ${c.hooks.total} hooks actifs`,
    },
    {
      id: 'mcp-connectors-page-desc',
      regex: /catalogue (\d+) serveurs, toggle enable\/disable/,
      expected: [c.mcp.total],
      build: `catalogue ${c.mcp.total} serveurs, toggle enable/disable`,
    },
    {
      id: 'tree-full',
      regex: /full\/( +)# (\d+) agents complets/,
      expected: null, // 2e groupe seulement — géré via buildFromMatch
      build: null,
      buildFromMatch: (m) => `full/${m[1]}# ${c.agents.ada} agents complets`,
      expectedFromMatch: (m) => [c.agents.ada],
      capturedFromMatch: (m) => [parseInt(m[2], 10)],
    },
    {
      id: 'tree-stubs',
      regex: /stubs\/( +)# (\d+) stubs/,
      buildFromMatch: (m) => `stubs/${m[1]}# ${c.agents.ada} stubs`,
      expectedFromMatch: () => [c.agents.ada],
      capturedFromMatch: (m) => [parseInt(m[2], 10)],
    },
    {
      id: 'tree-skills',
      regex: /skills\/( +)# (\d+) skills répartis par agent/,
      buildFromMatch: (m) => `skills/${m[1]}# ${c.skills.total} skills répartis par agent`,
      expectedFromMatch: () => [c.skills.total],
      capturedFromMatch: (m) => [parseInt(m[2], 10)],
    },
    {
      id: 'tree-commands',
      regex: /commands\/( +)# (\d+) slash commands/,
      buildFromMatch: (m) => `commands/${m[1]}# ${c.commands.total} slash commands`,
      expectedFromMatch: () => [c.commands.total],
      capturedFromMatch: (m) => [parseInt(m[2], 10)],
    },
    {
      id: 'tree-profiles',
      regex: /profiles\.json( +)# (\d+) profils d'agents/,
      buildFromMatch: (m) => `profiles.json${m[1]}# ${c.profiles.total} profils d'agents`,
      expectedFromMatch: () => [c.profiles.total],
      capturedFromMatch: (m) => [parseInt(m[2], 10)],
    },
    {
      id: 'tree-hooks',
      regex: /hooks\/( +)# (\d+) hooks Node\.js/,
      buildFromMatch: (m) => `hooks/${m[1]}# ${c.hooks.total} hooks Node.js`,
      expectedFromMatch: () => [c.hooks.total],
      capturedFromMatch: (m) => [parseInt(m[2], 10)],
    },
    {
      id: 'f18-workers-row',
      regex: /(\d+) workers tournent automatiquement, schedule configurable, graceful shutdown/,
      expected: [c.workers.total],
      build: `${c.workers.total} workers tournent automatiquement, schedule configurable, graceful shutdown`,
    },
  ]
}

/**
 * Applique (ou vérifie) tous les champs scattered sur `content`.
 * @param {string} content
 * @param {ReturnType<typeof computeCounts>} counts
 * @param {{check:boolean}} opts
 * @returns {{content:string, errors:string[]}}
 */
function applyScatteredFields(content, counts, opts) {
  const errors = []
  let out = content
  for (const field of scatteredFields(counts)) {
    const m = out.match(field.regex)
    if (!m) {
      errors.push(`champ "${field.id}" introuvable dans le README (le texte autour a-t-il changé ? regex à mettre à jour dans generate-capability-matrix.js)`)
      continue
    }
    const captured = field.capturedFromMatch ? field.capturedFromMatch(m) : m.slice(1).map((g) => parseInt(g, 10))
    const expected = field.expectedFromMatch ? field.expectedFromMatch(m) : field.expected
    const drifted = captured.some((v, i) => v !== expected[i])
    const replacement = field.buildFromMatch ? field.buildFromMatch(m) : field.build
    if (opts.check) {
      if (drifted) {
        errors.push(`champ "${field.id}" : README affiche ${JSON.stringify(captured)}, réel = ${JSON.stringify(expected)}`)
      }
    } else if (drifted) {
      out = out.slice(0, m.index) + replacement + out.slice(m.index + m[0].length)
    }
  }
  return { content: out, errors }
}

// ── Sections régénérées ("## Serveurs MCP", "## Système de hooks") ─────────

function renderMcpSection(mcp) {
  const lines = []
  lines.push('## Serveurs MCP')
  lines.push('')
  lines.push('Catalogue tracké dans [`.claude/coordinator/mcp-catalog.js`](.claude/coordinator/mcp-catalog.js) — servi')
  lines.push("par `mcp.registry` au Desktop et à l'UI (distinct des connecteurs activés d'un profil installé,")
  lines.push('`coordinator/mcp-registry.json`, qui n\'est pas versionné).')
  lines.push('')
  lines.push('| Serveur | Paquet |')
  lines.push('|---------|--------|')
  for (const s of mcp.servers) {
    lines.push(`| \`${s.name}\` | \`${s.package}\` |`)
  }
  lines.push('')
  return lines.join('\n')
}

function renderHooksSection(hooks, hookDetails) {
  const lines = []
  lines.push(`## Système de hooks — ${hooks.total} hooks actifs`)
  lines.push('')
  lines.push('| Hook | Type | Déclencheur | Rôle |')
  lines.push('|------|------|-------------|------|')
  for (const h of hookDetails) {
    lines.push(`| \`${h.file}\` | ${h.type} | ${h.trigger} | ${h.role} |`)
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * Remplace la section commençant par `headingPrefix` jusqu'à la ligne à blanc
 * précédant le séparateur `---` suivant (motif `\n\n---`, la convention
 * utilisée partout ailleurs dans ce README). Générique — utilisée pour
 * "## Serveurs MCP" et "## Système de hooks — N hooks actifs" (le heading
 * change avec N, d'où un préfixe plutôt qu'un texte exact).
 * @param {string} content
 * @param {string} headingPrefix
 * @param {string} fresh contenu de la section, sans ligne(s) vide(s) finale(s)
 * @param {{check:boolean}} opts
 * @returns {{content:string, errors:string[]}}
 */
function applySection(content, headingPrefix, fresh, opts) {
  const startIdx = content.indexOf(headingPrefix)
  if (startIdx === -1) return { content, errors: [`section "${headingPrefix}" introuvable dans le README`] }
  const endIdx = content.indexOf('\n\n---', startIdx)
  if (endIdx === -1) return { content, errors: [`fin de la section "${headingPrefix}" (séparateur --- précédé d'une ligne vide) introuvable`] }

  const current = content.slice(startIdx, endIdx)
  const freshTrimmed = fresh.replace(/\n+$/, '')
  const errors = []
  if (opts.check) {
    if (current !== freshTrimmed) {
      errors.push(`section "${headingPrefix}" périmée (régénère avec generate-capability-matrix.js)`)
    }
    return { content, errors }
  }
  if (current === freshTrimmed) return { content, errors }
  return { content: content.slice(0, startIdx) + freshTrimmed + content.slice(endIdx), errors }
}

// ── Bloc marqué : insertion / mise à jour ────────────────────────────────────

/**
 * @param {string} content
 * @param {string} freshBlock
 * @param {{check:boolean}} opts
 * @returns {{content:string, errors:string[]}}
 */
function applyMatrixBlock(content, freshBlock, opts) {
  const startIdx = content.indexOf(MARK_START)
  const endIdx = content.indexOf(MARK_END)

  if (startIdx !== -1 && endIdx !== -1) {
    const current = content.slice(startIdx, endIdx + MARK_END.length)
    if (opts.check) {
      if (current.trim() !== freshBlock.trim()) {
        return { content, errors: ['bloc CAPABILITY-MATRIX périmé (régénère avec generate-capability-matrix.js)'] }
      }
      return { content, errors: [] }
    }
    if (current.trim() === freshBlock.trim()) return { content, errors: [] }
    return { content: content.slice(0, startIdx) + freshBlock + content.slice(endIdx + MARK_END.length), errors: [] }
  }

  // Pas encore de marqueurs : migration depuis l'ancienne section "### Chiffres
  // clés" à la main (premier run de F8b).
  const headingIdx = content.indexOf('### Chiffres clés')
  if (headingIdx === -1) {
    return { content, errors: ['ni marqueurs CAPABILITY-MATRIX ni section "### Chiffres clés" trouvés — insertion impossible sans anchor connu'] }
  }
  // La table se termine à la première ligne vide après le heading.
  const afterHeading = content.indexOf('\n', headingIdx) + 1
  const blankIdx = content.indexOf('\n\n', afterHeading)
  if (blankIdx === -1) {
    return { content, errors: ['fin de la table "### Chiffres clés" introuvable (ligne vide manquante)'] }
  }
  if (opts.check) {
    return { content, errors: ['bloc CAPABILITY-MATRIX absent — lance generate-capability-matrix.js pour l\'insérer'] }
  }
  return { content: content.slice(0, headingIdx) + freshBlock + content.slice(blankIdx), errors: [] }
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { check: false, root: null, readme: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--check') out.check = true
    else if (a === '--root') out.root = argv[++i]
    else if (a === '--readme') out.readme = argv[++i]
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`Option inconnue : ${a}`)
  }
  return out
}

function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (e) {
    console.error(`✗ ${e.message}`)
    return 2
  }
  if (args.help) {
    console.log(readFileSync(__filename, 'utf8').split('\n').slice(2, 25).join('\n'))
    return 0
  }

  const repoRoot = args.root ?? join(__dirname, '..', '..')
  const readmePath = args.readme ?? join(repoRoot, 'README.md')

  let content
  try {
    content = readFileSync(readmePath, 'utf8')
  } catch (e) {
    console.error(`✗ Lecture de ${readmePath} impossible : ${e.message}`)
    return 1
  }

  let counts
  try {
    counts = computeCounts(repoRoot, content)
  } catch (e) {
    console.error(`✗ Calcul des compteurs réels impossible : ${e.message}`)
    return 1
  }

  const capabilities = computeCapabilities(repoRoot, counts)
  const freshBlock = renderMatrixBlock(counts, capabilities)

  const allErrors = []

  const blockResult = applyMatrixBlock(content, freshBlock, { check: args.check })
  allErrors.push(...blockResult.errors)
  content = blockResult.content

  const scatteredResult = applyScatteredFields(content, counts, { check: args.check })
  allErrors.push(...scatteredResult.errors)
  content = scatteredResult.content

  const mcpResult = applySection(content, '## Serveurs MCP', renderMcpSection(counts.mcp), { check: args.check })
  allErrors.push(...mcpResult.errors)
  content = mcpResult.content

  const hooksResult = applySection(
    content, '## Système de hooks — ', renderHooksSection(counts.hooks, counts.hookDetails), { check: args.check },
  )
  allErrors.push(...hooksResult.errors)
  content = hooksResult.content

  if (args.check) {
    if (allErrors.length > 0) {
      console.error(`✗ README.md a dérivé de l'état réel du dépôt (${allErrors.length} écart(s)) :`)
      for (const e of allErrors) console.error(`    - ${e}`)
      console.error('')
      console.error('  Corrige avec : node .claude/scripts/generate-capability-matrix.js')
      return 1
    }
    console.log(`✓ README.md à jour (${Object.keys(counts).length} familles de compteurs vérifiées)`)
    return 0
  }

  if (allErrors.length > 0) {
    console.error(`✗ ${allErrors.length} anchor(s) introuvable(s) — écriture refusée pour ne pas produire un README partiellement à jour :`)
    for (const e of allErrors) console.error(`    - ${e}`)
    return 1
  }

  writeFileSync(readmePath, content)
  console.log(`✓ ${readmePath} régénéré`)
  console.log(`  agents=${counts.agents.total} (${counts.agents.ada} ADA + ${counts.agents.ruflo} Ruflo) · skills=${counts.skills.total} · commands=${counts.commands.total} · hooks=${counts.hooks.total} · profiles=${counts.profiles.total} · mcp=${counts.mcp.total} · workers=${counts.workers.total}`)
  return 0
}

module.exports = {
  MARK_START,
  MARK_END,
  countAgents,
  countLazyLoadingAgents,
  countSkills,
  countCommands,
  countHooks,
  mentionsFilename,
  extractHeaderDoc,
  describeHooks,
  countProfiles,
  countMcpServers,
  countScheduledWorkers,
  readVersions,
  extractFeatureIds,
  statusFor,
  computeCapabilities,
  computeCounts,
  renderMatrixBlock,
  scatteredFields,
  applyScatteredFields,
  renderMcpSection,
  renderHooksSection,
  applySection,
  applyMatrixBlock,
  parseArgs,
  main,
}

if (require.main === module) process.exit(main(process.argv.slice(2)))
