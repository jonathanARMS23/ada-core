#!/usr/bin/env node
/**
 * workers/testgaps.js — Analyse des gaps de couverture de tests
 *
 * Déclenché par : post-bash.js après un test run avec failures
 * Args : [projectId, failedCount]
 *
 * Rôle :
 *  - Scanner les fichiers sources récemment modifiés
 *  - Identifier ceux qui n'ont pas de fichier de test correspondant
 *  - Signaler les fonctions/classes sans test évident
 *  - Écrire un rapport dans memory/projects/<project>/testgaps.md
 */

const { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } = require('fs')
const { join, basename, extname, dirname } = require('path')

const CONFIG_DIR  = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude')
const PROJECT_ID  = process.argv[2] || process.env.AI_DEV_PROJECT || 'workspace'
const FAILED_COUNT= parseInt(process.argv[3]) || 0
const MEMORY_DIR  = join(CONFIG_DIR, 'memory', 'projects', PROJECT_ID)
const OUTPUT_FILE = join(MEMORY_DIR, 'testgaps.md')

const RECENT_WINDOW_MS = 2 * 60 * 60 * 1000 // 2 heures

function ensureDir(p) { if (!existsSync(p)) mkdirSync(p, { recursive: true }) }
function now() { return new Date().toISOString().slice(0, 16).replace('T', ' ') }

// Strip comments to avoid extracting names from commented-out code
function stripComments(source, ext) {
  if (ext === 'py') {
    // Strip triple-quoted docstrings (preserve newline count)
    let out = source.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, m =>
      '\n'.repeat((m.match(/\n/g) || []).length)
    )
    // Strip # line comments
    return out.split('\n').map(line => {
      const idx = line.indexOf('#')
      return idx >= 0 ? line.slice(0, idx) : line
    }).join('\n')
  }
  // JS/TS: strip // single-line and /* */ block comments, preserve newlines
  let out = ''
  let i = 0
  const len = source.length
  while (i < len) {
    if (source[i] === '/' && i + 1 < len && source[i + 1] === '/') {
      while (i < len && source[i] !== '\n') i++
    } else if (source[i] === '/' && i + 1 < len && source[i + 1] === '*') {
      i += 2
      while (i < len) {
        if (source[i] === '\n') out += '\n'
        if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') { i += 2; break }
        i++
      }
    } else {
      out += source[i]
      i++
    }
  }
  return out
}

// Patterns qui indiquent une fonction/classe publique testable
const TESTABLE_PATTERNS = {
  ts: [
    /export\s+(?:async\s+)?function\s+(\w+)/g,
    /export\s+class\s+(\w+)/g,
    /async\s+(\w+)\s*\([^)]*\)\s*(?::\s*\S+)?\s*\{/g
  ],
  py: [
    /^def\s+(\w+)\s*\(/mg,
    /^class\s+(\w+)\s*[:(]/mg,
    /^\s{4}def\s+(\w+)\s*\(/mg
  ]
}

const LIFECYCLE_HOOKS = new Set([
  'constructor', 'ngOnInit', 'ngOnDestroy', 'ngOnChanges', 'ngAfterViewInit',
  'ngAfterContentInit', 'setUp', 'tearDown', 'beforeEach', 'afterEach',
  'componentDidMount', 'componentWillUnmount', 'render'
])

function extractTestables(content, ext) {
  const stripped = stripComments(content, ext)
  const patterns = TESTABLE_PATTERNS[ext] || []
  const names = new Set()
  for (const pattern of patterns) {
    const re = new RegExp(pattern.source, pattern.flags)
    let match
    while ((match = re.exec(stripped)) !== null) {
      const name = match[1]
      if (!name) continue
      if (name.length < 3) continue           // single-char or two-char noise
      if (name.startsWith('_')) continue       // private by convention
      if (LIFECYCLE_HOOKS.has(name)) continue
      names.add(name)
    }
  }
  return [...names]
}

function findRecentSourceFiles(rootDir) {
  const results = []
  if (!existsSync(rootDir)) return results

  function walk(dir, depth = 0) {
    if (depth > 6) return
    let entries
    try { entries = readdirSync(dir) } catch { return }

    for (const entry of entries) {
      if (['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', 'coverage'].includes(entry)) continue
      const fullPath = join(dir, entry)
      try {
        const stat = statSync(fullPath)
        if (stat.isDirectory()) {
          walk(fullPath, depth + 1)
        } else if (stat.isFile()) {
          const ext = extname(entry)
          if (!['.ts', '.tsx', '.js', '.py'].includes(ext)) continue
          if (entry.includes('.spec.') || entry.includes('.test.') || entry.includes('_test')) continue
          if (entry.startsWith('index.') || entry.endsWith('.d.ts')) continue
          // Fichiers modifiés dans la fenêtre récente
          if (Date.now() - stat.mtimeMs < RECENT_WINDOW_MS) {
            results.push({ path: fullPath, ext: ext.slice(1), mtime: stat.mtimeMs })
          }
        }
      } catch {}
    }
  }

  walk(rootDir)
  return results.sort((a, b) => b.mtime - a.mtime).slice(0, 30)
}

function findTestFile(sourcePath) {
  const dir  = dirname(sourcePath)
  const base = basename(sourcePath, extname(sourcePath))
  const candidates = [
    join(dir, '__tests__', `${base}.test.ts`),
    join(dir, '__tests__', `${base}.spec.ts`),
    join(dir, `${base}.test.ts`),
    join(dir, `${base}.spec.ts`),
    join(dir, `test_${base}.py`),
    join(dir, `${base}_test.py`),
    join(dir, 'tests', `test_${base}.py`)
  ]
  return candidates.find(c => existsSync(c)) || null
}

function run() {
  ensureDir(MEMORY_DIR)

  // Chercher le répertoire source du projet depuis cwd
  const cwd = process.cwd()
  const srcDir = existsSync(join(cwd, 'src'))  ? join(cwd, 'src')
               : existsSync(join(cwd, 'app'))  ? join(cwd, 'app')
               : cwd

  const recentFiles = findRecentSourceFiles(srcDir)
  if (!recentFiles.length) {
    writeFileSync(OUTPUT_FILE,
      `# Test Gaps — ${now()}\n\nAucun fichier source modifié récemment détecté.\n`
    )
    return
  }

  const gaps = []
  const covered = []

  for (const { path, ext } of recentFiles) {
    const testFile = findTestFile(path)
    const relPath  = path.replace(cwd + '/', '')
    const content  = readFileSync(path, 'utf8')
    const testables= extractTestables(content, ext)

    if (!testFile) {
      gaps.push({ file: relPath, testables, hasTest: false })
    } else {
      covered.push({ file: relPath, testFile: testFile.replace(cwd + '/', '') })
    }
  }

  // Générer le rapport
  const lines = [
    `# Test Gaps — ${now()}`,
    ``,
    `**Projet :** ${PROJECT_ID}  **Tests échoués :** ${FAILED_COUNT}`,
    `**Fichiers analysés :** ${recentFiles.length} modifiés dans les 2h`,
    ``
  ]

  if (gaps.length) {
    lines.push(`## Fichiers sans tests (${gaps.length})`)
    lines.push('')
    for (const { file, testables } of gaps) {
      lines.push(`### \`${file}\``)
      if (testables.length) {
        lines.push(`Fonctions/classes sans test :`)
        for (const name of testables.slice(0, 8)) lines.push(`- \`${name}\``)
        if (testables.length > 8) lines.push(`- … et ${testables.length - 8} autres`)
      } else {
        lines.push(`_Aucun export/fonction public détecté_`)
      }
      lines.push('')
    }
  } else {
    lines.push(`## Tous les fichiers récents ont des tests ✅`)
    lines.push('')
  }

  if (covered.length) {
    lines.push(`## Fichiers avec tests (${covered.length})`)
    lines.push('')
    for (const { file, testFile } of covered) {
      lines.push(`- \`${file}\` → \`${testFile}\``)
    }
  }

  lines.push('')
  lines.push(`---`)
  lines.push(`_Généré automatiquement par le worker testgaps — ${now()}_`)

  writeFileSync(OUTPUT_FILE, lines.join('\n'))
}

try { run() } catch {}
