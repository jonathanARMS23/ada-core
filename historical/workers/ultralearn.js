#!/usr/bin/env node
/**
 * workers/ultralearn.js — Extraction de learnings depuis l'activité de session
 *
 * Inspiré du mode "ultralearn" de ruflo (deep knowledge acquisition).
 * Déclenché par : session-end.js toutes les 20 réponses, post-bash.js après git push
 * Args : [projectId]
 *
 * Rôle :
 *  1. Lire les trajectoires récentes du ReasoningBank (D28 : plus de memory/global/*.md en entrée)
 *  2. Extraire les patterns récurrents et les insights clés
 *  3. Mettre à jour memory/global/insights.md avec les apprentissages distillés
 *  4. Générer une liste de "prochaines fois" (do/don't)
 */

const { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, realpathSync } = require('fs')
const { join } = require('path')
const os = require('os')

// Prompt Cache Optimizer — structures messages to maximise Anthropic cache hits
const { optimizeMessages, trackCacheMetrics } = require('../coordinator/prompt-cache-optimizer')

// Gateway LLM — optionnel, ne bloque jamais l'exécution heuristique principale
let _gateway = null
function getGateway() {
  if (_gateway) return _gateway
  try {
    const { createGateway } = require('../coordinator/provider-gateway')
    _gateway = createGateway()
  } catch {
    _gateway = null
  }
  return _gateway
}

const CONFIG_DIR    = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME ?? os.homedir(), '.claude')

// Sanitiser PROJECT_ID dès le départ — empêche path traversal et injection de nom de fichier
const PROJECT_ID    = (process.argv[2] || process.env.AI_DEV_PROJECT || 'workspace')
  .replace(/[^a-z0-9_\-]/gi, '-')
  .slice(0, 128)

const GLOBAL_DIR    = join(CONFIG_DIR, 'memory', 'global')
const LOGS_DIR      = join(CONFIG_DIR, 'logs')
const INSIGHTS_FILE = join(GLOBAL_DIR, 'insights.md')
const PROJECT_CLAUDE_MD = join(process.env.AI_DEV_PROJECT || process.cwd(), 'CLAUDE.md')

// Validation du périmètre AI_DEV_PROJECT — empêche la traversée hors $HOME
{
  const home       = os.homedir()
  const projectDir = require('path').dirname(PROJECT_CLAUDE_MD)
  if (existsSync(projectDir)) {
    try {
      const resolved = realpathSync(projectDir)
      if (!resolved.startsWith(home + require('path').sep)) {
        process.stderr.write(`[ultralearn] AI_DEV_PROJECT hors périmètre : ${resolved}\n`)
        process.exit(0)  // sortie silencieuse — pas d'erreur fatale
      }
    } catch {
      // Chemin non résolvable (symlink brisé, etc.) → sortie silencieuse
      process.exit(0)
    }
  }
}
// RM3 (re-mesure 2026-10-09) — l'entrée est lue dans bank.db VIA L'API BANK. L'ancien
// fichier JSON de l'état du bank n'est plus écrit par bank.store depuis la migration
// SQLite : le lire donnait « aucune entrée récente » et 0 insight en production.
const BANK_READ_LIMIT = 500
function bankApi() {
  try { return require('../coordinator/bank.js') } catch { return null }
}
/** Trajectoires récentes (bank.db, conventions archivées exclues). */
function bankTrajectories() {
  const bank = bankApi()
  if (!bank || typeof bank.getRecent !== 'function') return []
  try { return bank.getRecent(BANK_READ_LIMIT) || [] } catch { return [] }
}

const RAG_MAX_CHARS = 2000  // ~500 tokens — limite stricte

const RECENT_WINDOW_DAYS = 7

function ensureDir(p) { if (!existsSync(p)) mkdirSync(p, { recursive: true }) }
function now()  { return new Date().toISOString().slice(0, 16).replace('T', ' ') }
function ts()   { return new Date().toISOString() }

function readFile(p, fallback = '') {
  try { return readFileSync(p, 'utf8') } catch { return fallback }
}


// Extraire les patterns récurrents par fréquence de termes
function extractKeyTerms(entries) {
  const termFreq = {}
  const STOP_WORDS = new Set([
    'the', 'a', 'an', 'de', 'le', 'la', 'les', 'du', 'des', 'un', 'une',
    'et', 'ou', 'en', 'pour', 'par', 'sur', 'dans', 'avec', 'sans', 'from',
    'to', 'of', 'in', 'is', 'it', 'be', 'as', 'at', 'this', 'that', 'on',
    // Mesure L2 — gabarit des entrées (`## [date] phase · agent`, `solution:`, `erreur:`) : pas des termes.
    'solution', 'erreur', 'phase', 'agent', 'after', 'avant', 'après', 'apres', 'entre', 'aussi', 'cette', 'these', 'those',
    'there', 'their', 'which', 'where', 'while', 'would', 'could', 'should', 'about', 'other', 'autre', 'autres', 'toute', 'toutes',
    'leurs', 'notre', 'votre', 'comme', 'depuis', 'encore', 'alors', 'ainsi', 'chaque',
  ])

  for (const entry of entries) {
    // Mesure L2 — découpe Unicode : `\W+` coupait les mots accentués (« récurrence » → `rence`).
    const words = entry.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(w => w.length > 4 && !/^\d+$/.test(w) && !STOP_WORDS.has(w))
    for (const word of words) {
      termFreq[word] = (termFreq[word] || 0) + 1
    }
  }

  return Object.entries(termFreq)
    .filter(([, count]) => count > 1)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 15)
    .map(([term, count]) => ({ term, count }))
}

/**
 * Mesure L2 (2026-10-09) — insights.md était écrit mais jamais relu : le recall restait
 * identique avant/après ultralearn. Les apprentissages distillés (À éviter / À reproduire)
 * sont désormais stockés dans le ReasoningBank en trajectoires `insight` (agent
 * `ultralearn`), donc restitués par `bank recall` / knowledge.recall comme des leçons
 * (gate de pertinence lexicale inclus). Idempotent : un texte déjà présent n'est pas restocké.
 * @param {{dos?:string[], donts?:string[]}} learnings
 * @returns {number} insights ajoutés
 */
function storeInsightsInBank({ dos = [], donts = [] } = {}) {
  let bank
  try { bank = require('../coordinator/bank.js') } catch { return 0 }
  const norm = t => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim()
  let existing = new Set()
  try { existing = new Set(bank.retrieve('', { phase: 'insight', limit: 500, readOnly: true }).map(t => norm(t.summary))) } catch { /* bank vide */ }
  const items = [
    ...donts.map(d => `À éviter : ${d}`),
    ...dos.map(d => `À reproduire : ${d}`),
  ]
  let added = 0
  for (const text of items) {
    const clean = text.replace(/^(À éviter|À reproduire) : (?:erreur|solution|fix|bug|pattern|résolu)\s*:\s*/i, '$1 : ')
    if (existing.has(norm(clean))) continue
    try {
      bank.store('insight', 'ultralearn', 'success', clean, { tags: ['insight', 'ultralearn'] })
      existing.add(norm(clean)); added++
    } catch { /* insight rejeté (AIDefence) : ignoré */ }
  }
  return added
}

// Extraire les patterns DO/DON'T depuis errors.md
function extractDosDonts(errorsEntries) {
  const donts = []
  const dos   = []

  for (const entry of errorsEntries) {
    const lines = entry.split('\n').filter(l => l.trim())
    for (const line of lines) {
      const l = line.toLowerCase()
      // Patterns "à éviter" → DON'T
      if (l.includes('fix:') || l.includes('bug:') || l.includes('hotfix') || l.includes('erreur')) {
        const cleaned = line.replace(/^[-*#>\s]+/, '').trim()
        if (cleaned.length > 20) donts.push(cleaned.slice(0, 120))
      }
      // Patterns "à reproduire" → DO
      if (l.includes('pattern:') || l.includes('solution:') || l.includes('résolu:')) {
        const cleaned = line.replace(/^[-*#>\s]+/, '').trim()
        if (cleaned.length > 20) dos.push(cleaned.slice(0, 120))
      }
    }
  }

  return { dos: dos.slice(0, 8), donts: donts.slice(0, 8) }
}

/**
 * Extrait les topics métier depuis les entrées mémoire récentes.
 * Retourne un tableau de { topic, count, domain } trié par count desc.
 * Zéro appel LLM — heuristique pure basée sur un mapping statique + fréquence.
 *
 * @param {string[]} allEntries — blocs de texte des 3 fichiers mémoire
 * @param {string} projectId
 * @returns {Array<{topic: string, count: number, domain: string}>}
 */
function extractTopics(allEntries, projectId) {
  // Mapping domaine → topics reconnus
  const DOMAIN_PATTERNS = [
    // Backend
    { re: /nestjs|nest\.js|module|controller|service|guard|interceptor|decorator/i, topic: 'NestJS', domain: 'backend' },
    { re: /fastapi|uvicorn|pydantic|asyncio|python/i, topic: 'FastAPI/Python', domain: 'backend' },
    { re: /drf|django|django rest/i, topic: 'Django REST', domain: 'backend' },
    { re: /graphql|resolver|subscription|dataloader/i, topic: 'GraphQL', domain: 'backend' },
    { re: /websocket|sse|server-sent|socket\.io|realtime/i, topic: 'Realtime/WebSocket', domain: 'backend' },
    // Frontend
    { re: /next\.?js|nextjs|app router|server component|rsc/i, topic: 'Next.js', domain: 'frontend' },
    { re: /react|component|hook|useState|useEffect|tsx/i, topic: 'React', domain: 'frontend' },
    { re: /tailwind|shadcn|radix|ui component/i, topic: 'UI/Design System', domain: 'frontend' },
    { re: /react.native|expo|mobile|navigation/i, topic: 'React Native', domain: 'mobile' },
    // Data
    { re: /migration|prisma|schema|alter table|create table|supabase|rls/i, topic: 'Database Migration', domain: 'data' },
    { re: /postgresql|postgres|sql|query|index/i, topic: 'PostgreSQL', domain: 'data' },
    { re: /redis|cache|invalidat/i, topic: 'Redis/Cache', domain: 'data' },
    // Auth / Security
    { re: /auth|jwt|oauth|session|passphrase|rbac|permission/i, topic: 'Auth/Security', domain: 'security' },
    // DevOps
    { re: /docker|dockerfile|compose|container/i, topic: 'Docker', domain: 'devops' },
    { re: /github.actions|ci\/cd|workflow|deploy/i, topic: 'CI/CD', domain: 'devops' },
    { re: /kubernetes|k8s|helm|ingress/i, topic: 'Kubernetes', domain: 'devops' },
    // AI
    { re: /llm|openai|anthropic|claude|prompt|embedding|rag/i, topic: 'LLM/AI', domain: 'ai' },
    { re: /agent|orchestrat|coordinator|pipeline/i, topic: 'Agent Architecture', domain: 'ai' },
    { re: /obsidian|vault|wiki|memory/i, topic: 'Memory System', domain: 'ai' },
    // Tests
    { re: /test|spec|jest|playwright|coverage|tdd/i, topic: 'Testing', domain: 'quality' },
    // Architecture
    { re: /architecture|adr|decision|refactor|pattern/i, topic: 'Architecture', domain: 'strategy' },
    { re: /performance|bottleneck|n\+1|index|bundle/i, topic: 'Performance', domain: 'quality' },
    { re: /api|rest|endpoint|route|openapi|swagger/i, topic: 'API Design', domain: 'backend' },
  ]

  const combined = [projectId, ...allEntries].join('\n')
  const topicFreq = {}

  for (const { re, topic, domain } of DOMAIN_PATTERNS) {
    const matches = (combined.match(new RegExp(re, 'gi')) || []).length
    if (matches > 0) {
      if (!topicFreq[topic]) topicFreq[topic] = { count: 0, domain }
      topicFreq[topic].count += matches
    }
  }

  return Object.entries(topicFreq)
    .map(([topic, { count, domain }]) => ({ topic, count, domain }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8) // max 8 topics par session
}

/**
 * Stockait les topics extraits dans le semantic store (module typed-memory, supprimé 2026-10-08).
 *
 * RETIRÉ (2026-08-28, audit ROI Tier F) : typed-memory.js n'a jamais eu de
 * lecteur nulle part dans le repo (grep exhaustif : 0 appelant de
 * tm.retrieve()/tm.search()) — cet appel écrivait pour rien à chaque session.
 * No-op conservé (signature/export/call-site intacts) pour ne rien casser en
 * amont ; à réactiver seulement si un vrai consommateur est câblé ET mesuré.
 */
function storeTopicsInSemanticMemory(_topics, _projectId) {
  // no-op — voir commentaire ci-dessus
}

/**
 * Met à jour la section "## Topics récurrents" dans context.md.
 * Crée la section si elle n'existe pas.
 * N'écrase pas les autres sections.
 */
function updateContextTopics(topics) {
  try {
    const contextPath = join(CONFIG_DIR, 'memory', 'context.md')
    if (!existsSync(contextPath)) return

    const content  = readFile(contextPath)
    const dateStr  = now()
    const topLines = topics
      .map(({ topic, domain, count }) => `- **${topic}** (\`${domain}\`) × ${count}`)
      .join('\n')

    const sectionHeader = '## Topics récurrents'
    const newSection    = `${sectionHeader}\n\n> Mis à jour : ${dateStr}\n\n${topLines}\n`

    let newContent
    if (content.includes(sectionHeader)) {
      // Remplace section existante jusqu'à la prochaine ## ou EOF
      const start    = content.indexOf(sectionHeader)
      const after    = content.slice(start + sectionHeader.length)
      const nextSec  = after.search(/\n## /)
      if (nextSec === -1) {
        newContent = content.slice(0, start) + newSection
      } else {
        newContent = content.slice(0, start) + newSection + '\n' + after.slice(nextSec + 1)
      }
    } else {
      // Ajoute la section à la fin
      newContent = content.trimEnd() + '\n\n' + newSection
    }

    const tmp = contextPath + '.tmp'
    writeFileSync(tmp, newContent, 'utf8')
    require('fs').renameSync(tmp, contextPath)
  } catch {}
}

// ── RAG Context injection ─────────────────────────────────────────────────────

/**
 * Lire bank.db (API bank) et construire un résumé des trajectoires récentes.
 * Retourne null si le fichier est absent ou vide.
 */
/**
 * D28 — entrées d'apprentissage lues dans le ReasoningBank (trajectoires des
 * RECENT_WINDOW_DAYS derniers jours), au lieu de memory/global/*.md : ce canal
 * n'est plus alimenté (hook memory-manager supprimé) et mélangeait des extraits
 * de code de projets différents dans un espace global (E11). Succès ⇒ décisions
 * (« solution: … »), échecs ⇒ erreurs (« erreur: … »), format compatible avec
 * extractKeyTerms / extractDosDonts.
 * @returns {{ decisions: string[], patterns: string[], errors: string[] }}
 */
function readLearningEntries() {
  const out = { decisions: [], patterns: [], errors: [] }
  try {
    const cutoff = Date.now() - RECENT_WINDOW_DAYS * 24 * 60 * 60 * 1000
    for (const t of bankTrajectories()) {
      const at = new Date(t.ts || 0).getTime()
      if (!Number.isFinite(at) || at < cutoff || !t.summary) continue
      // Mesure L2 — les agrégats produits par ultralearn/topic-wiki eux-mêmes (`topic`, `insight`)
      // ne sont pas des apprentissages : les relire auto-alimentait les « termes fréquents ».
      if (t.phase === 'topic' || t.phase === 'insight' || t.phase === 'convention' || t.phase === 'convention-candidate') continue
      const day = new Date(at).toISOString().slice(0, 10)
      const head = `## [${day}] ${t.phase || 'phase'} · ${t.agent || 'agent'}`
      const summary = String(t.summary).slice(0, 300)
      if (t.verdict === 'failure') out.errors.push(`${head}\nerreur: ${summary}`)
      else out.decisions.push(`${head}\nsolution: ${summary}`)
    }
  } catch { /* bank illisible : aucune entrée */ }
  return out
}

function readBankInsights() {
  try {
    const trajectories = bankTrajectories()
    if (!trajectories.length) return null

    // Garder les 20 trajectoires les plus récentes
    const recent = trajectories
      .slice()
      .sort((a, b) => new Date(b.ts || 0) - new Date(a.ts || 0))
      .slice(0, 20)

    // Regrouper succès/échecs par phase
    const byPhase = {}
    for (const t of recent) {
      if (!byPhase[t.phase]) byPhase[t.phase] = { wins: 0, total: 0, agents: {}, summaries: [] }
      byPhase[t.phase].total++
      if (t.verdict === 'success') byPhase[t.phase].wins++
      if (t.agent) byPhase[t.phase].agents[t.agent] = (byPhase[t.phase].agents[t.agent] || 0) + 1
      if (t.summary) byPhase[t.phase].summaries.push(t.summary.slice(0, 80))
    }

    // Patterns DO/DON'T depuis insights existants du bank (si distillés)
    const bankInsights = (() => { try { return bankApi()?.getInsights?.() || {} } catch { return {} } })()
    const dos   = []
    const donts = []
    for (const [phase, insight] of Object.entries(bankInsights)) {
      if (Array.isArray(insight.do))   insight.do.slice(0, 2).forEach(d => dos.push(`[${phase}] ${d.slice(0, 100)}`))
      if (Array.isArray(insight.dont)) insight.dont.slice(0, 2).forEach(d => donts.push(`[${phase}] ${d.slice(0, 100)}`))
    }

    return { byPhase, dos, donts, total: trajectories.length, updatedAt: recent[0]?.ts || null }
  } catch {
    return null
  }
}

/**
 * Construire le bloc RAG markdown à partir des insights bank + memory.
 */
function buildRagBlock(bankInsights, keyTerms, patternsEntries, opts = {}) {
  const lines = []
  const dateStr = now()

  lines.push(`## RAG Context (auto-generated — do not edit)`)
  lines.push(`<!-- Mis à jour : ${dateStr} -->`)
  lines.push(``)

  // Topics si disponibles (passés via opts)
  if (opts && opts.topics && opts.topics.length) {
    const topicLines = opts.topics.slice(0, 5).map(t => `\`${t.topic}\` (${t.domain})`).join(' · ')
    lines.splice(2, 0, `**Topics actifs :** ${topicLines}`, ``)
  }

  // Patterns depuis le bank (bank.db)
  if (bankInsights && Object.keys(bankInsights.byPhase).length) {
    lines.push(`### Agents performants`)
    const phases = Object.entries(bankInsights.byPhase)
      .sort(([, a], [, b]) => b.wins / b.total - a.wins / a.total)
      .slice(0, 6)
    for (const [phase, data] of phases) {
      const winRate = data.total ? Math.round((data.wins / data.total) * 100) : 0
      const topAgent = Object.entries(data.agents).sort(([, a], [, b]) => b - a)[0]
      const agentStr = topAgent ? ` → ${topAgent[0]}` : ''
      lines.push(`- ${phase}${agentStr} (win rate ${winRate}%, ${data.total} runs)`)
    }
    lines.push(``)
  }

  // DO/DON'T depuis bank insights distillés
  if (bankInsights && (bankInsights.dos.length || bankInsights.donts.length)) {
    if (bankInsights.dos.length) {
      lines.push(`### Patterns clés`)
      bankInsights.dos.slice(0, 5).forEach(d => lines.push(`- ${d}`))
      lines.push(``)
    }
    if (bankInsights.donts.length) {
      lines.push(`### À éviter`)
      bankInsights.donts.slice(0, 5).forEach(d => lines.push(`- ${d}`))
      lines.push(``)
    }
  }

  // Termes récurrents depuis memory (si pas assez de données bank)
  if (keyTerms.length && (!bankInsights || !bankInsights.dos.length)) {
    lines.push(`### Termes fréquents (7j)`)
    keyTerms.slice(0, 8).forEach(({ term, count }) => lines.push(`- \`${term}\` × ${count}`))
    lines.push(``)
  }

  // Patterns récents depuis patterns.md
  if (patternsEntries.length) {
    lines.push(`### Patterns récents`)
    patternsEntries.slice(-4).forEach(e => {
      const line = e.split('\n')[0].replace(/^#+\s*/, '').trim().slice(0, 100)
      if (line) lines.push(`- ${line}`)
    })
    lines.push(``)
  }

  let block = lines.join('\n')

  // Tronquer à RAG_MAX_CHARS si nécessaire (garder l'entête + tronquer les dernières lignes)
  if (block.length > RAG_MAX_CHARS) {
    block = block.slice(0, RAG_MAX_CHARS - 30) + '\n<!-- tronqué -->\n'
  }

  return block
}

/**
 * Injecter le bloc RAG dans le CLAUDE.md projet.
 * Remplace tout ce qui se trouve entre '## RAG Context' et la prochaine section '## ' (ou EOF).
 */
function injectRagContext(bankInsights, keyTerms, patternsEntries, topics) {
  try {
    if (!existsSync(PROJECT_CLAUDE_MD)) return

    const content = readFile(PROJECT_CLAUDE_MD)
    if (!content.includes('## RAG Context')) return

    const ragBlock = buildRagBlock(bankInsights, keyTerms, patternsEntries, { topics })

    // Remplacer depuis '## RAG Context' jusqu'à la prochaine section '## ' ou EOF
    const ragStart = content.indexOf('## RAG Context')
    const afterRag = content.slice(ragStart + '## RAG Context'.length)
    const nextSection = afterRag.search(/\n## /)

    let newContent
    if (nextSection === -1) {
      // RAG Context est la dernière section
      newContent = content.slice(0, ragStart) + ragBlock + '\n'
    } else {
      const rest = afterRag.slice(nextSection)
      newContent = content.slice(0, ragStart) + ragBlock + '\n' + rest
    }

    const claudeMdTmp = PROJECT_CLAUDE_MD + '.tmp'
    writeFileSync(claudeMdTmp, newContent)
    require('fs').renameSync(claudeMdTmp, PROJECT_CLAUDE_MD)
    appendFileSync(
      join(LOGS_DIR, 'ultralearn.log'),
      `${ts()} [${PROJECT_ID}] RAG context injecté dans CLAUDE.md (${ragBlock.length} chars)\n`
    )
  } catch (err) {
    try {
      appendFileSync(join(LOGS_DIR, 'ultralearn.log'), `${ts()} [${PROJECT_ID}] RAG inject error: ${err.message}\n`)
    } catch {}
  }
}

function run() {
  ensureDir(LOGS_DIR)

  // D28 — source : trajectoires récentes du ReasoningBank (memory/global/*.md n'est plus lu).
  const { decisions: decisionsEntries, patterns: patternsEntries, errors: errorsEntries } = readLearningEntries()

  const allEntries = [...decisionsEntries, ...patternsEntries, ...errorsEntries]
  if (!allEntries.length) {
    appendFileSync(join(LOGS_DIR, 'ultralearn.log'), `${ts()} [${PROJECT_ID}] aucune entrée récente\n`)
    return
  }

  const keyTerms    = extractKeyTerms(allEntries)
  const { dos, donts } = extractDosDonts(errorsEntries)

  // Phase 1 — Topic Memory : extraction + stockage + context.md
  const topics = extractTopics(allEntries, PROJECT_ID)
  if (topics.length) {
    storeTopicsInSemanticMemory(topics, PROJECT_ID)
    updateContextTopics(topics)
    appendFileSync(
      join(LOGS_DIR, 'ultralearn.log'),
      `${ts()} [${PROJECT_ID}] topics extraits: ${topics.map(t => t.topic).join(', ')}\n`
    )
  }

  // Mesure L2 — insights relus : stockés dans le bank (trajectoires `insight`).
  const storedInsights = storeInsightsInBank({ dos, donts })
  if (storedInsights) appendFileSync(join(LOGS_DIR, 'ultralearn.log'), `${ts()} [${PROJECT_ID}] ${storedInsights} insight(s) stocké(s) dans le bank\n`)

  // Injecter le RAG Context dans le CLAUDE.md projet
  const bankInsights = readBankInsights()
  injectRagContext(bankInsights, keyTerms, patternsEntries, topics)

  // Construire le rapport insights.md
  const existing  = readFile(INSIGHTS_FILE, `# Insights — AI Dev Assistant\n\n`)
  const separator = `\n---\n`

  const newInsight = [
    `## Session — ${now()}  [project: ${PROJECT_ID}]`,
    ``,
    `### Termes récurrents (7 derniers jours)`,
    keyTerms.length
      ? keyTerms.map(({ term, count }) => `- \`${term}\` × ${count}`).join('\n')
      : '_Pas assez de données_',
    ``,
    `### Décisions récentes (${decisionsEntries.length})`,
    decisionsEntries.length
      ? decisionsEntries.slice(-3).map(e => `- ${e.split('\n')[0].replace(/^#+\s*/, '').slice(0, 100)}`).join('\n')
      : '_Aucune_',
    ``,
    `### Patterns identifiés (${patternsEntries.length})`,
    patternsEntries.length
      ? patternsEntries.slice(-3).map(e => `- ${e.split('\n')[0].replace(/^#+\s*/, '').slice(0, 100)}`).join('\n')
      : '_Aucun_',
    ``
  ]

  if (dos.length || donts.length) {
    newInsight.push(`### À retenir`)
    if (dos.length)   dos.forEach(d   => newInsight.push(`✅ ${d}`))
    if (donts.length) donts.forEach(d => newInsight.push(`❌ ${d}`))
    newInsight.push('')
  }

  // Limiter la taille d'insights.md (garder les 10 dernières sessions)
  const existingSessions = existing.split('\n---\n').filter(s => s.includes('## Session'))
  const recentSessions   = existingSessions.slice(-9) // garder 9 + 1 nouveau = 10

  const header = existing.split('\n---\n')[0] || `# Insights — AI Dev Assistant\n`
  ensureDir(GLOBAL_DIR) // dossier de SORTIE d'insights.md uniquement (jamais relu en entrée, D28)
  const insightsTmp = INSIGHTS_FILE + '.tmp'
  writeFileSync(
    insightsTmp,
    header + separator + recentSessions.join(separator) + separator + newInsight.join('\n') + '\n'
  )
  require('fs').renameSync(insightsTmp, INSIGHTS_FILE)

  appendFileSync(
    join(LOGS_DIR, 'ultralearn.log'),
    `${ts()} [${PROJECT_ID}] ${allEntries.length} entrées analysées, ${keyTerms.length} termes clés, ${dos.length + donts.length} learnings\n`
  )
}

/**
 * Phase LLM — analyse approfondie des insights via gateway multi-provider.
 * - Tier 2, preferCheap: true → sélectionne le modèle le moins cher disponible
 * - Log usage : provider, coût, tokens (input/output/cache)
 * - Ne bloque jamais : toute erreur est capturée et loggée silencieusement
 */
/** Config `ultralearn` de ~/.ada.json (ADA_CONFIG_PATH en test) — best-effort. */
function loadUltralearnConfig() {
  try {
    const p = process.env.ADA_CONFIG_PATH || join(process.env.HOME ?? os.homedir(), '.ada.json')
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    return (raw && typeof raw.ultralearn === 'object' && raw.ultralearn) || {}
  } catch { return {} }
}

const DEFAULT_LLM_INTERVAL_MIN = 360  // 6 h

/** Construit le prompt envoyé au LLM (pur — sert aussi au --dry-run). */
function buildAnalysisMessages(allEntries, keyTerms, dos, donts) {
  const summaryLines = [
    `Termes récurrents : ${keyTerms.slice(0, 10).map(k => `${k.term}×${k.count}`).join(', ')}`,
    dos.length   ? `À faire    : ${dos.slice(0, 5).join(' | ')}`   : null,
    donts.length ? `À éviter   : ${donts.slice(0, 5).join(' | ')}` : null,
    `Entrées analysées : ${allEntries.length}`,
    `Échantillon :\n${allEntries.slice(-3).map(e => e.split('\n')[0].slice(0, 120)).join('\n')}`,
  ].filter(Boolean).join('\n')

  return [
    {
      role: 'user',
      content: [
        `Tu es un assistant de développement. Voici les apprentissages récents de la session :`,
        `\n\`\`\`\n${summaryLines}\n\`\`\`\n`,
        `En 3 à 5 points concis, identifie les patterns de fond et les recommandations prioritaires.`,
        `Format : liste markdown, 1 ligne par point, sans introduction.`,
      ].join('\n'),
    },
  ]
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun]   produit le prompt, aucun appel, aucune écriture d'état
 * @param {object}  [opts.gateway]  gateway injectée (tests)
 * @param {object}  [opts.config]   config `ultralearn` injectée (tests)
 * @param {number}  [opts.nowMs]
 * @returns {Promise<{status:string, messages?:object[]}>}
 *   status: dry-run | disabled | throttled | no-gateway | no-provider | done | error
 */
async function runGatewayAnalysis(allEntries, keyTerms, dos, donts, opts = {}) {
  const messages = buildAnalysisMessages(allEntries, keyTerms, dos, donts)
  const logLine = (m) => {
    try { ensureDir(LOGS_DIR); appendFileSync(join(LOGS_DIR, 'ultralearn.log'), `${ts()} [${PROJECT_ID}] ${m}\n`) } catch {}
  }

  if (opts.dryRun) return { status: 'dry-run', messages }

  const cfg = opts.config || loadUltralearnConfig()
  if (cfg.llm === false) { logLine('[gateway] analyse LLM désactivée (ultralearn.llm=false)'); return { status: 'disabled' } }

  // Cadence : au plus une analyse LLM par intervalle (défaut 6 h, ultralearn.llmIntervalMinutes).
  const intervalMin = typeof cfg.llmIntervalMinutes === 'number' && cfg.llmIntervalMinutes >= 0
    ? cfg.llmIntervalMinutes : DEFAULT_LLM_INTERVAL_MIN
  const stateFile = join(LOGS_DIR, 'ultralearn-llm-state.json')
  const nowMs = opts.nowMs ?? Date.now()
  try {
    const last = JSON.parse(readFileSync(stateFile, 'utf8')).lastRunAt
    if (typeof last === 'number' && nowMs - last < intervalMin * 60_000) {
      logLine(`[gateway] analyse LLM ignorée (cadence ${intervalMin} min)`)
      return { status: 'throttled' }
    }
  } catch {}

  const gw = opts.gateway || getGateway()
  if (!gw) return { status: 'no-gateway' }
  const available = gw.getAvailableProviders()
  if (!available.length) return { status: 'no-provider' }

  try {
    // Le gateway applique consentement (ADA_API_SPEND_OK / providers.allowApiSpend),
    // garde budget et journal de coût — purpose/source tracés.
    const result = await gw.complete(optimizeMessages(messages), {
      tier: 2, preferCheap: true, purpose: 'ultralearn', source: 'worker:ultralearn',
    })
    try { ensureDir(LOGS_DIR); writeFileSync(stateFile, JSON.stringify({ lastRunAt: nowMs })) } catch {}

    // Track prompt-cache savings when the gateway surfaces raw response headers.
    // result.headers is populated by provider-gateway if/when it forwards them.
    if (result.headers) trackCacheMetrics(result.headers)

    appendFileSync(
      join(LOGS_DIR, 'ultralearn.log'),
      `${ts()} [${PROJECT_ID}] [gateway] ultralearn via ${result.provider} — $${result.costUsd.toFixed(4)} ` +
      `(in:${result.tokens.input} out:${result.tokens.output})\n`,
    )

    // Persister l'analyse LLM dans insights.md — section dédiée
    if (result.content && result.content.trim()) {
      appendFileSync(
        INSIGHTS_FILE,
        `\n### Analyse LLM — ${now()} [${result.provider}]\n${result.content.trim()}\n`,
      )
    }
    return { status: 'done', provider: result.provider }
  } catch (err) {
    logLine(`[gateway] error: ${err.message}`)
    return { status: 'error', code: err.code, message: err.message }
  }
}

if (require.main === module) {
  // --dry-run : produit le prompt LLM sur stdout, sans appel ni écriture.
  if (process.argv.includes('--dry-run') || process.env.ADA_ULTRALEARN_DRY_RUN === '1') {
    const { decisions: d, patterns: p, errors: e } = readLearningEntries()
    const all = [...d, ...p, ...e]
    const { dos, donts } = extractDosDonts(e)
    process.stdout.write(JSON.stringify(buildAnalysisMessages(all, extractKeyTerms(all), dos, donts), null, 2) + '\n')
    process.exit(0)
  }
  try { run() } catch (err) {
    process.stderr.write(`[ultralearn] fatal: ${err.message}\n`)
    process.exit(1)
  }

  // Phase LLM — analyse approfondie via gateway (async, non bloquant)
  try {
    const { decisions: decisionsE, patterns: patternsE, errors: errorsE } = readLearningEntries()
    const allE       = [...decisionsE, ...patternsE, ...errorsE]
    if (allE.length) {
      const kTerms       = extractKeyTerms(allE)
      const { dos, donts } = extractDosDonts(errorsE)
      runGatewayAnalysis(allE, kTerms, dos, donts).catch(() => {})
    }
  } catch {}

  // Phase 2 — Déclencher le wiki worker
  try {
    const wikiWorkerLocal = join(__dirname, 'topic-wiki.js')
    // Resolve via __dirname only — avoids CONFIG_DIR/../ traversal when CONFIG_DIR has unusual depth
    const wikiPath = existsSync(wikiWorkerLocal) ? wikiWorkerLocal : null
    if (wikiPath && existsSync(wikiPath)) {
      const { spawn } = require('child_process')
      const child = spawn('node', [wikiPath, CONFIG_DIR], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR }
      })
      child.unref()
    }
  } catch {}
}

module.exports = { buildRagBlock, injectRagContext, readBankInsights, readLearningEntries, extractTopics, storeTopicsInSemanticMemory, updateContextTopics, runGatewayAnalysis, buildAnalysisMessages, run, extractKeyTerms, extractDosDonts, storeInsightsInBank }
