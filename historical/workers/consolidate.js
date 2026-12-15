#!/usr/bin/env node
/**
 * workers/consolidate.js — Consolidation de la mémoire longue durée
 *
 * Déclenché par : session-end.js quand la mémoire dépasse CONSOLIDATE_THRESHOLD lignes
 * Args : [projectId]
 *
 * Rôle :
 *  - Dédupliquer les entrées similaires dans decisions.md, patterns.md, errors.md
 *  - Archiver les anciennes entrées (> 30 jours) dans archive/<year>-Q<N>.md
 *  - Mettre à jour context.md avec un résumé condensé
 *  - Écrire un rapport dans logs/consolidate.log
 */

const {
  existsSync, renameSync, rmSync, readFileSync, writeFileSync,
  mkdirSync, appendFileSync
} = require('fs')
const { join } = require('path')
const { uniqueTmp, lockSync } = require('../coordinator/lib/atomic-json.js')

const CONFIG_DIR  = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude')
const PROJECT_ID  = process.argv[2] || process.env.AI_DEV_PROJECT || 'workspace'
const MEMORY_DIR  = join(CONFIG_DIR, 'memory')
const PROJECT_DIR = join(MEMORY_DIR, 'projects', PROJECT_ID)
const LOGS_DIR    = join(CONFIG_DIR, 'logs')

const ARCHIVE_AFTER_DAYS = 30
const MAX_RECENT_ENTRIES = 50
const DUPLICATE_THRESHOLD = 0.8 // similarité Jaccard

function ensureDir(p) { if (!existsSync(p)) mkdirSync(p, { recursive: true }) }
function ts()   { return new Date().toISOString() }

function writeFile(p, content) {
  const tmp = uniqueTmp(p)
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, p)
  } finally {
    rmSync(tmp, { force: true })
  }
}

// Similarité Jaccard sur tokens de mots
function jaccard(a, b) {
  const tokA = new Set(a.toLowerCase().split(/\W+/).filter(w => w.length > 3))
  const tokB = new Set(b.toLowerCase().split(/\W+/).filter(w => w.length > 3))
  const intersection = [...tokA].filter(t => tokB.has(t)).length
  const union = new Set([...tokA, ...tokB]).size
  return union === 0 ? 0 : intersection / union
}

// Séparer un fichier en blocs (## ou ### headings)
function splitBlocks(content) {
  const blocks = []
  const lines  = content.split('\n')
  let current  = []
  let header   = null

  for (const line of lines) {
    if (/^#{1,3}\s/.test(line) && current.length) {
      blocks.push({ header, content: current.join('\n').trim() })
      current = [line]
      header  = line
    } else {
      if (!header && /^#{1,3}\s/.test(line)) header = line
      current.push(line)
    }
  }
  if (current.length) blocks.push({ header, content: current.join('\n').trim() })
  return blocks.filter(b => b.content.trim())
}

// Dédupliquer les blocs par similarité Jaccard
function deduplicate(blocks) {
  const kept = []
  for (const block of blocks) {
    const isDuplicate = kept.some(k => jaccard(k.content, block.content) >= DUPLICATE_THRESHOLD)
    if (!isDuplicate) kept.push(block)
  }
  return kept
}

// Extraire la date d'un bloc (format [YYYY-MM-DD HH:mm])
function extractDate(content) {
  const match = content.match(/\[(\d{4}-\d{2}-\d{2})/)
  return match ? new Date(match[1]) : null
}

// Archiver les anciens blocs
function archiveOldBlocks(blocks) {
  const cutoff = new Date(Date.now() - ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000)
  const recent = []
  const old    = []

  for (const block of blocks) {
    const date = extractDate(block.content)
    if (date && date < cutoff) old.push(block)
    else recent.push(block)
  }

  return { recent, old }
}

function consolidateFile(filePath, archiveDir) {
  if (!existsSync(filePath)) return { removed: 0, archived: 0 }

  const content    = readFileSync(filePath, 'utf8')
  const blocks     = splitBlocks(content)
  const header = blocks.find(b => b.header === null)
  const entries = blocks.filter(b => b !== header)
  const deduped = deduplicate(entries)
  const { recent, old } = archiveOldBlocks(deduped)

  // Archiver les anciens dans archive/YYYY-QN.md
  const archived = old.concat(recent.slice(0, -MAX_RECENT_ENTRIES))
  if (archived.length) {
    const q       = `Q${Math.ceil((new Date().getMonth() + 1) / 3)}`
    const year    = new Date().getFullYear()
    const archPath= join(archiveDir, `${year}-${q}.md`)
    ensureDir(archiveDir)
    const archContent = existsSync(archPath) ? readFileSync(archPath, 'utf8') : `# Archive ${year}-${q}\n\n`
    const existing = new Set(splitBlocks(archContent).map(block => block.content))
    const pending = archived.filter(block => !existing.has(block.content))
    if (pending.length) writeFile(archPath, archContent.trimEnd() + '\n\n' + pending.map(b => b.content).join('\n\n') + '\n')
  }

  // Garder les plus récents (max MAX_RECENT_ENTRIES)
  const finalBlocks = recent.slice(-MAX_RECENT_ENTRIES)

  const headerStr = header ? header.content + '\n\n' : ''
  writeFile(filePath, headerStr + finalBlocks.map(b => b.content).join('\n\n') + '\n')

  return { removed: entries.length - deduped.length, archived: archived.length }
}

function run() {
  ensureDir(LOGS_DIR)

  const stats = { files: 0, removed: 0, archived: 0 }

  // D28 — memory/global/*.md n'est plus lu ni réécrit : ce canal global (alimenté par
  // le hook memory-manager supprimé) mêlait des extraits de projets différents. Seul
  // le context.md du projet est consolidé ; d'éventuels fichiers globaux résiduels
  // restent intacts sur disque (aucune suppression).

  // Consolider le context.md du projet
  const ctxPath    = join(PROJECT_DIR, 'context.md')
  const archiveDir = join(PROJECT_DIR, 'archive')
  if (existsSync(ctxPath)) {
    const lock = lockSync(ctxPath)
    try {
      const result = consolidateFile(ctxPath, archiveDir)
      stats.files++
      stats.removed += result.removed
      stats.archived += result.archived
    } finally {
      lock.release()
    }
  }

  // Logger le résultat
  appendFileSync(
    join(LOGS_DIR, 'consolidate.log'),
    `${ts()} [${PROJECT_ID}] ${stats.files} fichiers — ${stats.removed} doublons supprimés, ${stats.archived} entrées archivées\n`
  )
}

try { run() } catch (e) {
  process.exitCode = 1
  // Même le crash global doit laisser une trace (avant : catch {} muet)
  try {
    appendFileSync(join(CONFIG_DIR, 'logs', 'consolidate.log'),
      `${new Date().toISOString()} [${PROJECT_ID}] CRASH consolidate — ${(e?.message || e).toString().slice(0, 200)}\n`)
  } catch {}
}
