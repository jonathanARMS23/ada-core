#!/usr/bin/env node
/**
 * workers/topic-wiki.js — Générateur de pages wiki Obsidian par topic
 *
 * Lit le frontmatter topics:[] des sessions Obsidian et génère :
 *   - _obsidian/topics/<slug>.md  (une page par topic, avec liens de sessions)
 *   - _obsidian/wiki/index.md    (index maître par domaine)
 *
 * Déclenchement : fire-and-forget depuis ultralearn.js (run()).
 * Arguments :  node topic-wiki.js [CONFIG_DIR]
 *
 * Règles :
 *   - Aucune dépendance npm externe
 *   - Tout dans try/catch — aucune exception qui remonte
 *   - Écriture atomique tmp → rename
 *   - Ne touche PAS à graph-state.json
 */

'use strict'

const { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, appendFileSync } = require('fs')
const { join, basename } = require('path')
const os = require('os')

// ── Configuration ──────────────────────────────────────────────────────────────
const CONFIG_DIR = process.argv[2] || process.env.CLAUDE_CONFIG_DIR || join(os.homedir(), '.claude')
const LOGS_DIR   = join(CONFIG_DIR, 'logs')

const MIN_SESSIONS = 1  // seuil minimum de sessions pour générer une page topic

// Promotion sélective Obsidian → bank (un topic mature devient un insight agent)
const PROMOTION_MIN_SESSIONS = 5     // volume minimal
const PROMOTION_COHERENCE_MIN = 0.4  // fraction des sessions partageant le top companion

// ── Domaines par topic ─────────────────────────────────────────────────────────
const TOPIC_DOMAINS = {
  'NestJS':        'backend',
  'Next.js':       'frontend',
  'FastAPI':       'backend',
  'React Native':  'mobile',
  'DB Migration':  'data',
  'Auth':          'security',
  'DevOps':        'infra',
  'GraphQL':       'api',
  'AI/Agent':      'ai',
  'Memory':        'ai',
  'Testing':       'quality',
  'UI':            'frontend',
  'Architecture':  'strategy',
  'Database':      'data',
  'Security':      'security',
}

const DOMAIN_EMOJI = {
  backend:  '🔧',
  frontend: '🎨',
  mobile:   '📱',
  data:     '🗄️',
  security: '🔐',
  infra:    '🚀',
  api:      '🔌',
  ai:       '🤖',
  quality:  '✅',
  strategy: '🏗️',
  other:    '📝',
}

// ── Utilitaires ────────────────────────────────────────────────────────────────
function ensureDir(p) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true })
}

function safeRead(p) {
  try { return readFileSync(p, 'utf8') } catch { return '' }
}

function atomicWrite(p, content) {
  const tmp = p + '.tmp'
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, p)
}

function log(msg) {
  try {
    ensureDir(LOGS_DIR)
    appendFileSync(join(LOGS_DIR, 'topic-wiki.log'), `${new Date().toISOString()} ${msg}\n`)
  } catch {}
}

// ── Résolution du vault ────────────────────────────────────────────────────────
function getProfileName() {
  const base  = basename(CONFIG_DIR)
  const match = base.match(/^\.claude-(.+)$/)
  return match ? match[1] : 'default'
}

function resolveVaultDir() {
  try {
    const adaPath = join(os.homedir(), '.ada.json')
    if (!existsSync(adaPath)) return join(CONFIG_DIR, '_obsidian')
    const ada = JSON.parse(readFileSync(adaPath, 'utf8'))
    const obs = ada.obsidian
    if (!obs?.enabled) return null
    if (!obs.mode || obs.mode === 'per-profile') {
      return join(CONFIG_DIR, '_obsidian')
    }
    if (obs.vaultPath) {
      const profile = getProfileName()
      return join(obs.vaultPath.replace(/^~/, os.homedir()), 'profiles', profile)
    }
    return join(CONFIG_DIR, '_obsidian')
  } catch {
    return join(CONFIG_DIR, '_obsidian')
  }
}

// ── Parsing des sessions ───────────────────────────────────────────────────────
function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return {}
  const fm = {}
  for (const line of match[1].split('\n')) {
    const sep = line.indexOf(':')
    if (sep < 0) continue
    const key = line.slice(0, sep).trim()
    const val = line.slice(sep + 1).trim()
    fm[key] = val
  }
  return fm
}

function parseTopicsFromFrontmatter(fm) {
  const raw = fm.topics || ''
  if (!raw) return []
  // Format: ["Topic A", "Topic B"] or [Topic A, Topic B]
  const cleaned = raw.replace(/^\[/, '').replace(/\]$/, '')
  return cleaned
    .split(',')
    .map(t => t.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
}

function slugify(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

// ── Lecture des sessions ───────────────────────────────────────────────────────
function readAllSessions(sessDir) {
  const sessions = []
  if (!existsSync(sessDir)) return sessions
  try {
    const files = readdirSync(sessDir).filter(f => f.endsWith('.md')).sort()
    for (const file of files) {
      try {
        const content = safeRead(join(sessDir, file))
        const fm      = parseFrontmatter(content)
        const topics  = parseTopicsFromFrontmatter(fm)
        if (!topics.length) continue
        sessions.push({
          file,
          date:      fm.date     || '',
          project:   fm.project  || 'workspace',
          profile:   fm.profile  || 'default',
          exchanges: parseInt(fm.exchanges || '0', 10),
          topics,
        })
      } catch {}
    }
  } catch {}
  return sessions
}

// ── Construction de l'index topics ────────────────────────────────────────────
/**
 * @returns {Map<string, { topic, slug, domain, sessions[] }>}
 */
function buildTopicsIndex(sessions) {
  const index = new Map()
  for (const sess of sessions) {
    for (const topic of sess.topics) {
      const slug = slugify(topic)
      if (!index.has(slug)) {
        const domain = TOPIC_DOMAINS[topic] || 'other'
        index.set(slug, { topic, slug, domain, sessions: [] })
      }
      index.get(slug).sessions.push(sess)
    }
  }
  return index
}

// ── Génération d'une page topic ────────────────────────────────────────────────
function generateTopicPage(entry, vaultDir) {
  const { topic, slug, domain, sessions } = entry
  const emoji   = DOMAIN_EMOJI[domain] || DOMAIN_EMOJI.other
  const dateNow = new Date().toISOString().slice(0, 10)

  const lines = [
    '---',
    `topic: "${topic}"`,
    `slug: ${slug}`,
    `domain: ${domain}`,
    `sessions_count: ${sessions.length}`,
    `updated: ${dateNow}`,
    'tags: [wiki, topic, ada]',
    '---',
    '',
    `# ${emoji} ${topic}`,
    '',
    `**Domaine :** ${domain}  `,
    `**Sessions :** ${sessions.length}  `,
    `**Mis à jour :** ${dateNow}`,
    '',
    '## Sessions',
    '',
  ]

  for (const sess of sessions.sort((a, b) => b.date.localeCompare(a.date))) {
    const dateLabel = sess.date ? sess.date.slice(0, 16).replace('T', ' ') : sess.file.replace('.md', '')
    const sessLink  = `[[sessions/${sess.file.replace('.md', '')}]]`
    lines.push(`- ${sessLink} — \`${sess.project}\` (${dateLabel}, ${sess.exchanges} échanges)`)
  }

  lines.push('')
  lines.push('## Liens')
  lines.push('')
  lines.push(`- [[wiki/index|Index wiki]]`)
  lines.push('')

  return lines.join('\n')
}

// ── Génération de l'index maître ───────────────────────────────────────────────
function generateIndex(topicsIndex, vaultDir) {
  const dateNow = new Date().toISOString().slice(0, 10)

  // Grouper par domaine
  const byDomain = {}
  for (const entry of topicsIndex.values()) {
    if (entry.sessions.length < MIN_SESSIONS) continue
    const d = entry.domain
    if (!byDomain[d]) byDomain[d] = []
    byDomain[d].push(entry)
  }

  const lines = [
    '---',
    `updated: ${dateNow}`,
    'tags: [wiki, index, ada]',
    '---',
    '',
    '# Index Wiki — Topics ADA',
    '',
    `> Généré automatiquement par \`topic-wiki.js\` le ${dateNow}.`,
    `> ${topicsIndex.size} topics · ${[...topicsIndex.values()].reduce((s, e) => s + e.sessions.length, 0)} entrées de sessions`,
    '',
  ]

  const domainOrder = ['ai', 'backend', 'frontend', 'mobile', 'api', 'data', 'security', 'infra', 'quality', 'strategy', 'other']
  for (const domain of domainOrder) {
    const entries = byDomain[domain]
    if (!entries || !entries.length) continue
    const emoji = DOMAIN_EMOJI[domain] || DOMAIN_EMOJI.other
    lines.push(`## ${emoji} ${domain.charAt(0).toUpperCase() + domain.slice(1)}`)
    lines.push('')
    // Trier par nombre de sessions desc
    entries.sort((a, b) => b.sessions.length - a.sessions.length)
    for (const entry of entries) {
      lines.push(`- [[topics/${entry.slug}|${entry.topic}]] — ${entry.sessions.length} session${entry.sessions.length > 1 ? 's' : ''}`)
    }
    lines.push('')
  }

  return lines.join('\n')
}

// ── Promotion sélective Obsidian → bank ─────────────────────────────────────────
/**
 * Cohérence d'un topic = fraction de ses sessions qui partagent son topic-compagnon
 * le plus fréquent. Élevée = domaine stable (ex: Auth toujours avec NestJS/Security).
 * @returns {{ coherence: number, companions: Array<[string, number]> }}
 */
function computeCoherence(entry) {
  const n = entry.sessions.length
  if (n === 0) return { coherence: 0, companions: [] }
  const freq = {}
  for (const sess of entry.sessions) {
    for (const t of sess.topics) {
      if (t === entry.topic) continue
      freq[t] = (freq[t] || 0) + 1
    }
  }
  const companions = Object.entries(freq).sort((a, b) => b[1] - a[1])
  const topCount   = companions.length ? companions[0][1] : 0
  return { coherence: topCount / n, companions: companions.slice(0, 3) }
}

/**
 * Promeut les topics matures (≥ seuil sessions + cohérence) en insights bank.
 * Signal de sélection = Obsidian (maturité du topic) ; contenu = bank (trajectoires).
 * @param {Map} topicsIndex
 * @returns {Promise<number>} nombre d'insights promus
 */
async function promoteRichTopics(topicsIndex) {
  let bank = null
  try {
    bank = require(join(CONFIG_DIR, 'coordinator', 'bank.js'))
    if (typeof bank.upsertTopicInsight !== 'function') return 0
  } catch { return 0 }

  let promoted = 0
  for (const entry of topicsIndex.values()) {
    if (entry.sessions.length < PROMOTION_MIN_SESSIONS) continue
    const { coherence, companions } = computeCoherence(entry)
    if (coherence < PROMOTION_COHERENCE_MIN) continue

    // Contenu : récupère les trajectoires bank pertinentes pour ce topic
    let bankPatterns = []
    try {
      const hits = bank.retrieve(entry.topic, { limit: 4 }) || []
      bankPatterns = hits
        .filter(h => h.verdict === 'success' && h.summary)
        .map(h => h.summary.slice(0, 80))
        .slice(0, 3)
    } catch {}

    const companionStr = companions.map(([t]) => t).join(', ') || '—'
    const summary = [
      `Domaine récurrent: ${entry.topic} — ${entry.sessions.length} sessions, cohérence ${Math.round(coherence * 100)}%.`,
      `Co-occurre avec: ${companionStr}.`,
      bankPatterns.length ? `Patterns liés (bank): ${bankPatterns.join(' ; ')}.` : '',
    ].filter(Boolean).join(' ')

    const distilled = {
      do:   bankPatterns[0] || `Réutiliser le contexte établi du domaine ${entry.topic}`,
      dont: null,
    }

    try {
      await bank.upsertTopicInsight(entry.slug, entry.topic, summary, {
        tags: companions.map(([t]) => slugify(t)),
        distilled,
        project: 'workspace',
      })
      promoted++
      log(`[promote] ${entry.slug} → bank (sessions=${entry.sessions.length}, cohérence=${Math.round(coherence * 100)}%)`)
    } catch (err) {
      log(`[promote] échec ${entry.slug}: ${err.message}`)
    }
  }
  if (promoted) log(`[promote] ${promoted} topic(s) promu(s) en insights bank`)
  return promoted
}

// ── Point d'entrée ─────────────────────────────────────────────────────────────
async function run() {
  const vaultDir = resolveVaultDir()
  if (!vaultDir) {
    log('[topic-wiki] vault non configuré — skip')
    return
  }

  const sessDir = join(vaultDir, 'sessions')
  if (!existsSync(sessDir)) {
    log('[topic-wiki] dossier sessions absent — skip')
    return
  }

  const sessions = readAllSessions(sessDir)
  if (!sessions.length) {
    log('[topic-wiki] aucune session avec topics — skip')
    return
  }

  const topicsIndex = buildTopicsIndex(sessions)
  if (!topicsIndex.size) {
    log('[topic-wiki] aucun topic extrait — skip')
    return
  }

  // Créer les répertoires cibles
  const topicsDir = join(vaultDir, 'topics')
  const wikiDir   = join(vaultDir, 'wiki')
  ensureDir(topicsDir)
  ensureDir(wikiDir)

  let pagesWritten = 0

  // Générer les pages topics
  for (const entry of topicsIndex.values()) {
    if (entry.sessions.length < MIN_SESSIONS) continue
    try {
      const pagePath    = join(topicsDir, `${entry.slug}.md`)
      const pageContent = generateTopicPage(entry, vaultDir)
      atomicWrite(pagePath, pageContent)
      pagesWritten++
    } catch (err) {
      log(`[topic-wiki] erreur page "${entry.topic}": ${err.message}`)
    }
  }

  // Générer l'index maître
  try {
    const indexPath    = join(wikiDir, 'index.md')
    const indexContent = generateIndex(topicsIndex, vaultDir)
    atomicWrite(indexPath, indexContent)
  } catch (err) {
    log(`[topic-wiki] erreur index: ${err.message}`)
  }

  log(`[topic-wiki] ${pagesWritten} pages topics + index générés (${sessions.length} sessions, ${topicsIndex.size} topics)`)

  // Promotion sélective des topics matures vers le bank (savoir agent)
  try { await promoteRichTopics(topicsIndex) } catch (err) { log(`[topic-wiki] promotion échec: ${err.message}`) }
}

// ── Exécution ──────────────────────────────────────────────────────────────────
;(async () => {
  try { await run() } catch (err) {
    try { log(`[topic-wiki] erreur fatale: ${err.message}`) } catch {}
  }
})()
