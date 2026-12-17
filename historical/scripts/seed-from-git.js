#!/usr/bin/env node
'use strict'
/**
 * scripts/seed-from-git.js — Alimente Thompson Sampling depuis l'historique git
 *
 * Extrait des signaux de performance (phase, agent, verdict) depuis les commits git
 * et les injecte dans le Thompson Sampling via coordinator/router.js.
 *
 * Heuristiques :
 *  - Phase/Agent : depuis le scope du commit conventionnel et les fichiers modifiés
 *  - Verdict     : 'failure' si le commit suivant est un revert ou fix immédiat
 *
 * Usage :
 *   node scripts/seed-from-git.js                # projet courant
 *   node scripts/seed-from-git.js --limit 50     # 50 commits max
 *   node scripts/seed-from-git.js --dry-run      # affiche sans écrire
 *   node scripts/seed-from-git.js --path /autre/projet
 */

const { execSync } = require('child_process')
const { join }     = require('path')

// Chargement PARESSEUX du router (router.js requiert ce module pour le seed
// automatique D29 — un require au chargement créerait un cycle).
function loadRouter() {
  try { return require('../coordinator/router') } catch { return null }
}

// ── Tables de mapping ──────────────────────────────────────────────────────────

/**
 * Mapping extension/nom de fichier → [phase, agent]
 * La clé peut être une extension (avec point) ou un fragment de nom de fichier.
 * @type {Record<string, [string, string]|null>}
 */
const PHASE_FROM_FILE = {
  '.ts':           ['backend',    'nestjs'],
  '.tsx':          ['frontend',   'nextjs'],
  '.py':           ['backend',    'drf'],
  '.sql':          ['db-migrate', 'db'],
  'migration':     ['db-migrate', 'db'],
  'test':          ['test',       'tester'],
  'spec':          ['test',       'tester'],
  'Dockerfile':    ['deploy',     'devops'],
  'docker-compose':['deploy',     'devops'],
  '.yml':          ['deploy',     'devops'],
  '.yaml':         ['deploy',     'devops'],
  '.md':           null,  // ignorer
}

/**
 * Mapping scope de commit conventionnel → agent
 * @type {Record<string, string>}
 */
const AGENT_FROM_SCOPE = {
  'nestjs':    'nestjs',
  'nest':      'nestjs',
  'next':      'nextjs',
  'frontend':  'nextjs',
  'django':    'drf',
  'drf':       'drf',
  'db':        'db',
  'postgres':  'db',
  'sql':       'db',
  'test':      'tester',
  'spec':      'tester',
  'tester':    'tester',
  'docker':    'devops',
  'deploy':    'devops',
  'ci':        'devops',
  'devops':    'devops',
  'review':    'reviewer',
  'audit':     'reviewer',
  'reviewer':  'reviewer',
}

/**
 * Mapping scope de commit conventionnel → phase
 * @type {Record<string, string>}
 */
const PHASE_FROM_SCOPE = {
  'nestjs':    'backend',
  'nest':      'backend',
  'next':      'frontend',
  'frontend':  'frontend',
  'django':    'backend',
  'drf':       'backend',
  'db':        'db-migrate',
  'postgres':  'db-migrate',
  'sql':       'db-migrate',
  'test':      'test',
  'spec':      'test',
  'tester':    'test',
  'docker':    'deploy',
  'deploy':    'deploy',
  'ci':        'deploy',
  'devops':    'deploy',
  'review':    'review',
  'audit':     'review',
  'reviewer':  'review',
}

// ── Parsing ────────────────────────────────────────────────────────────────────

/**
 * Parse le git log formaté "%H|||%s|||%ae" avec fichiers modifiés.
 * Retourne un tableau de commits.
 * @param {string} raw
 * @returns {Array<{ hash: string, subject: string, email: string, type: string, scope: string, files: string[] }>}
 */
function parseCommits(raw) {
  const commits = []
  const lines   = raw.split('\n')

  let current = null

  for (const line of lines) {
    if (line.includes('|||')) {
      // Sauvegarder le commit précédent
      if (current) commits.push(current)

      const [hash, subject, email] = line.split('|||')
      if (!hash || !subject) continue

      // Parser le type et scope du conventional commit
      // Ex: feat(nestjs): add auth → type=feat, scope=nestjs
      const ccMatch = /^(\w+)(?:\(([^)]+)\))?(?:!)?\s*:/.exec(subject.trim())
      const type    = ccMatch ? ccMatch[1].toLowerCase() : ''
      const scope   = ccMatch && ccMatch[2] ? ccMatch[2].toLowerCase() : ''

      current = {
        hash:    (hash    || '').trim(),
        subject: (subject || '').trim(),
        email:   (email   || '').trim(),
        type,
        scope,
        files: [],
      }
    } else if (current && line.trim()) {
      // Ligne de fichier modifié (après l'en-tête)
      current.files.push(line.trim())
    }
  }

  // Sauvegarder le dernier commit
  if (current) commits.push(current)

  return commits
}

/**
 * Détermine la phase et l'agent à partir du commit.
 * Priorité : scope du commit > fichiers modifiés.
 * @param {{ type: string, scope: string, files: string[] }} commit
 * @returns {{ phase: string, agent: string }|null}
 */
function inferPhaseAgent(commit) {
  // 1. Depuis le scope du commit conventionnel
  if (commit.scope && AGENT_FROM_SCOPE[commit.scope]) {
    return {
      phase: PHASE_FROM_SCOPE[commit.scope] || commit.scope,
      agent: AGENT_FROM_SCOPE[commit.scope],
    }
  }

  // 2. Depuis les fichiers modifiés — chercher le signal le plus fort
  for (const file of commit.files) {
    // Vérifier les fragments de nom (Dockerfile, migration, test, spec, docker-compose)
    for (const [fragment, mapping] of Object.entries(PHASE_FROM_FILE)) {
      if (mapping === null) continue // extensions à ignorer
      if (!fragment.startsWith('.') && file.toLowerCase().includes(fragment.toLowerCase())) {
        return { phase: mapping[0], agent: mapping[1] }
      }
    }

    // Vérifier les extensions
    const dotIdx = file.lastIndexOf('.')
    if (dotIdx !== -1) {
      const ext = file.slice(dotIdx)
      if (PHASE_FROM_FILE[ext] !== undefined) {
        if (PHASE_FROM_FILE[ext] === null) continue // extension ignorée (.md)
        return { phase: PHASE_FROM_FILE[ext][0], agent: PHASE_FROM_FILE[ext][1] }
      }
    }
  }

  // 3. Uniquement des fichiers .md → null
  if (commit.files.length > 0) {
    const nonMd = commit.files.filter(f => !f.endsWith('.md'))
    if (nonMd.length === 0) return null
  }

  // 4. Depuis le type de commit seul (hors scope)
  if (commit.type === 'test' || commit.type === 'spec') {
    return { phase: 'test', agent: 'tester' }
  }

  return null
}

/**
 * Détermine le verdict d'un commit en regardant les commits précédents (plus récents).
 * @param {{ hash: string, subject: string }} commit
 * @param {Array<{ subject: string }>} preceding  Commits plus récents (index 0 = plus récent)
 * @returns {'success'|'failure'}
 */
function inferVerdict(commit, preceding) {
  // Vérifier si l'un des commits précédents réverte ce commit ou le corrige immédiatement
  for (const prev of preceding.slice(0, 3)) {
    const subj = (prev.subject || '').toLowerCase()
    // "revert: feat(nestjs)..." ou "revert feat..." suivi du hash ou d'un fragment du sujet
    if (subj.startsWith('revert')) {
      // Vérifier si c'est un revert de notre commit (par hash ou par sujet)
      if (
        subj.includes(commit.hash.slice(0, 7)) ||
        subj.includes(commit.subject.toLowerCase().slice(0, 20))
      ) {
        return 'failure'
      }
    }
  }

  return 'success'
}

// ── Seed principal ─────────────────────────────────────────────────────────────

/**
 * Extrait les signaux de l'historique git et alimente le Thompson Sampling.
 * @param {{ limit?: number, dryRun?: boolean, path?: string }} opts
 * @returns {Array<{ phase: string, agent: string, verdict: 'success'|'failure' }>}
 */
/**
 * Extraction PURE (aucune écriture, aucun log) des signaux d'un dépôt git.
 * @param {{ limit?: number, path?: string }} opts
 * @returns {{ ok: boolean, error?: string, commits: number, signals: Array<{ phase: string, agent: string, verdict: 'success'|'failure' }> }}
 */
function extractSignals(opts = {}) {
  const limit = Math.max(1, Math.min(parseInt(opts.limit, 10) || 100, 5000))
  const cwd   = opts.path || process.cwd()
  try {
    execSync('git rev-parse --is-inside-work-tree', { cwd, encoding: 'utf8', stdio: 'pipe' })
  } catch {
    return { ok: false, error: `Pas de repository git dans : ${cwd}`, commits: 0, signals: [] }
  }
  let raw
  try {
    raw = execSync(`git log --format="%H|||%s|||%ae" --name-only -${limit}`, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) {
    return { ok: false, error: `Erreur git log : ${e.message}`, commits: 0, signals: [] }
  }
  const commits = parseCommits(raw)
  const signals = []
  for (let i = 0; i < commits.length; i++) {
    const inferred = inferPhaseAgent(commits[i])
    if (!inferred) continue
    // preceding = commits plus récents (index 0..i-1 dans le tableau trié du plus récent au plus ancien)
    const verdict = inferVerdict(commits[i], commits.slice(0, i))
    signals.push({ phase: inferred.phase, agent: inferred.agent, verdict })
  }
  return { ok: true, commits: commits.length, signals }
}

function seedFromGit(opts = {}) {
  const dryRun = opts.dryRun || false
  const ex = extractSignals(opts)
  if (!ex.ok) {
    if (!dryRun || !/Pas de repository/.test(ex.error)) console.error(ex.error)
    return []
  }
  const signals = ex.signals
  console.log(`\n${signals.length} signaux extraits depuis ${ex.commits} commits`)

  const router = dryRun ? null : loadRouter()
  if (!dryRun) {
    if (!router) {
      console.error('coordinator/router.js introuvable — impossible d\'alimenter le Thompson Sampling')
      return signals
    }
    for (const { phase, agent, verdict } of signals) {
      try {
        router.update(phase, agent, verdict)
      } catch {
        // Ignorer les erreurs d'update individuelles (phase inconnue, etc.)
      }
    }
    console.log(`✓ Thompson Sampling alimenté : ${signals.length} updates`)
  } else {
    console.log('(dry-run — aucune écriture)')
    if (signals.length > 0) {
      const sample = signals.slice(0, 5)
      for (const s of sample) {
        console.log(`  ${s.phase} / ${s.agent} → ${s.verdict}`)
      }
      if (signals.length > 5) console.log(`  ... et ${signals.length - 5} autres`)
    }
  }

  return signals
}

// ── CLI ────────────────────────────────────────────────────────────────────────

function parseCliArgs(argv) {
  const opts = {}
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--limit' && argv[i + 1]) {
      opts.limit = parseInt(argv[i + 1], 10)
      i++
    } else if (argv[i].startsWith('--limit=')) {
      opts.limit = parseInt(argv[i].split('=')[1], 10)
    } else if (argv[i] === '--dry-run' || argv[i] === '--dry') {
      opts.dryRun = true
    } else if (argv[i] === '--path' && argv[i + 1]) {
      opts.path = argv[i + 1]
      i++
    } else if (argv[i].startsWith('--path=')) {
      opts.path = argv[i].split('=').slice(1).join('=')
    }
  }
  return opts
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv)
  seedFromGit(opts)
}

// ── Exports ────────────────────────────────────────────────────────────────────

module.exports = {
  parseCommits,
  extractSignals,
  inferPhaseAgent,
  inferVerdict,
  seedFromGit,
  PHASE_FROM_FILE,
  AGENT_FROM_SCOPE,
  PHASE_FROM_SCOPE,
}
