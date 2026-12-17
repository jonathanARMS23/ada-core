#!/usr/bin/env node
/**
 * workers/audit.js — Scan de sécurité léger sur les fichiers récents
 *
 * Déclenché par : post-bash.js après git commit
 * Args : [--quick] (mode rapide = fichiers 30min, mode complet = 4h)
 *
 * Rôle :
 *  - Scanner les fichiers source récemment modifiés
 *  - Détecter des patterns de sécurité critiques (OWASP Top 10)
 *  - Écrire un rapport dans memory/projects/<project>/audit.md
 *  - NE PAS bloquer — informatif uniquement
 */

const { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } = require('fs')
const { join, extname, basename } = require('path')

const CONFIG_DIR  = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude')
const PROJECT_ID  = process.env.AI_DEV_PROJECT || 'workspace'
const QUICK_MODE  = process.argv.includes('--quick')
const MEMORY_DIR  = join(CONFIG_DIR, 'memory', 'projects', PROJECT_ID)
const OUTPUT_FILE = join(MEMORY_DIR, 'audit.md')
const WINDOW_MS   = QUICK_MODE ? 30 * 60 * 1000 : 4 * 60 * 60 * 1000

function ensureDir(p) { if (!existsSync(p)) mkdirSync(p, { recursive: true }) }
function now() { return new Date().toISOString().slice(0, 16).replace('T', ' ') }

// ── Règles OWASP / sécurité ───────────────────────────────────────────────────

const SECURITY_RULES = [
  // Injection SQL
  {
    id: 'SQL_INJECTION',
    severity: 'CRITICAL',
    pattern: /\$\{[^}]+\}|`.*WHERE.*\$\{|query\s*\+\s*(?:req\.|user\.|input)/,
    label: 'Injection SQL potentielle',
    description: 'Concaténation de chaîne dans une requête SQL — utiliser des paramètres bindés'
  },
  // Secrets hardcodés
  {
    id: 'HARDCODED_SECRET',
    severity: 'CRITICAL',
    pattern: /(?:password|secret|api_key|apikey|token|private_key)\s*[=:]\s*['"][^'"]{8,}['"]/i,
    label: 'Secret potentiellement hardcodé',
    description: 'Valeur littérale affectée à une variable de type secret — utiliser process.env ou .env'
  },
  // JWT non vérifié
  {
    id: 'JWT_NO_VERIFY',
    severity: 'HIGH',
    pattern: /jwt\.decode\s*\((?!.*verify)/,
    label: 'JWT décodé sans vérification',
    description: 'jwt.decode() ne vérifie pas la signature — utiliser jwt.verify()'
  },
  // eval / exec
  {
    id: 'UNSAFE_EVAL',
    severity: 'HIGH',
    pattern: /\beval\s*\(|exec\s*\(\s*(?:f['"]|['"].*\{)/,
    label: 'eval() ou exec() dynamique',
    description: 'Exécution dynamique de code — risque d\'injection de commande'
  },
  // Math.random pour sécurité
  {
    id: 'WEAK_RANDOM',
    severity: 'HIGH',
    pattern: /Math\.random\s*\(\s*\)\s*.*(?:token|secret|password|salt|key)/i,
    label: 'Math.random() pour génération de secret',
    description: 'Math.random() n\'est pas cryptographiquement sûr — utiliser crypto.randomBytes()'
  },
  // console.log avec données sensibles
  {
    id: 'SENSITIVE_LOG',
    severity: 'MEDIUM',
    pattern: /console\.\w+\s*\(.*(?:password|token|secret|credit_card|ssn)/i,
    label: 'Données sensibles dans les logs',
    description: 'Données potentiellement sensibles loggées — risque de fuite dans les logs'
  },
  // CORS wildcard
  {
    id: 'CORS_WILDCARD',
    severity: 'MEDIUM',
    pattern: /(?:cors|origin)\s*[=:]\s*['"][*]['"]|allowedOrigins.*['"]\*['"]/,
    label: 'CORS avec wildcard (*)',
    description: 'Toutes les origines autorisées — restreindre aux domaines connus'
  },
  // innerHTML non sanitisé
  {
    id: 'XSS_INNERHTML',
    severity: 'HIGH',
    pattern: /\.innerHTML\s*=\s*(?!['"])/,
    label: 'innerHTML avec valeur dynamique',
    description: 'Risque XSS — utiliser textContent ou DOMPurify.sanitize()'
  },
  // Chemin de fichier non validé
  {
    id: 'PATH_TRAVERSAL',
    severity: 'HIGH',
    pattern: /(?:readFile(?:Sync)?|writeFile(?:Sync)?|appendFile(?:Sync)?|createReadStream)\s*\([^)]*(?:req\.|params\.|query\.)/,
    label: 'Chemin de fichier depuis input utilisateur',
    description: 'Risque de path traversal — valider et sanitiser le chemin'
  },
  // RLS manquante (Supabase)
  {
    id: 'RLS_MISSING',
    severity: 'MEDIUM',
    pattern: /create\s+table\s+(?!.*public\s*\.)(\w+)(?![\s\S]*enable row level security)/i,
    label: 'Table sans RLS Supabase',
    description: 'Table créée sans activer Row Level Security — données potentiellement exposées'
  }
]

const SKIP_DIRS = ['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', 'coverage', '.claude']
const SOURCE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.py', '.sql']

// Strip /* ... */ block comments, preserving newlines for accurate line numbers
function stripBlockComments(source) {
  let out = ''
  let i = 0
  const len = source.length
  while (i < len) {
    if (source[i] === '/' && i + 1 < len && source[i + 1] === '*') {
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

function scanFiles(rootDir) {
  const findings = []
  if (!existsSync(rootDir)) return findings

  function walk(dir, depth = 0) {
    if (depth > 8) return
    let entries
    try { entries = readdirSync(dir) } catch { return }

    for (const entry of entries) {
      if (SKIP_DIRS.includes(entry)) continue
      const fullPath = join(dir, entry)
      try {
        const stat = statSync(fullPath)
        if (stat.isDirectory()) { walk(fullPath, depth + 1); continue }
        if (!SOURCE_EXTS.includes(extname(entry))) continue
        if (Date.now() - stat.mtimeMs > WINDOW_MS) continue

        const raw     = readFileSync(fullPath, 'utf8')
        // Strip block comments before scanning — preserves line numbers via \n retention
        const content = extname(entry) !== '.py' ? stripBlockComments(raw) : raw
        const lines   = content.split('\n')

        for (const rule of SECURITY_RULES) {
          const re = new RegExp(rule.pattern.source, rule.pattern.flags)
          lines.forEach((line, i) => {
            // Ignorer les commentaires (single-line // # et lignes de bloc *)
            const trimmed = line.trim()
            if (!trimmed) return
            if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) return
            if (re.test(line)) {
              findings.push({
                file:    fullPath.replace(process.cwd() + '/', ''),
                line:    i + 1,
                lineStr: trimmed.slice(0, 120),
                rule
              })
            }
          })
        }
      } catch {}
    }
  }

  walk(rootDir)
  return findings
}

function run() {
  ensureDir(MEMORY_DIR)

  const cwd      = process.cwd()
  const findings = scanFiles(cwd)

  const bySeverity = { CRITICAL: [], HIGH: [], MEDIUM: [] }
  for (const f of findings) {
    ;(bySeverity[f.rule.severity] || []).push(f)
  }

  const lines = [
    `# Audit Sécurité — ${now()}`,
    ``,
    `**Projet :** ${PROJECT_ID}  **Mode :** ${QUICK_MODE ? 'rapide (30min)' : 'complet (4h)'}`,
    `**Fichiers analysés :** tous les fichiers source modifiés`,
    `**Total findings :** ${findings.length}`,
    ``
  ]

  for (const severity of ['CRITICAL', 'HIGH', 'MEDIUM']) {
    const items = bySeverity[severity]
    if (!items.length) continue
    const icon = severity === 'CRITICAL' ? '🔴' : severity === 'HIGH' ? '🟠' : '🟡'
    lines.push(`## ${icon} ${severity} (${items.length})`)
    lines.push('')
    for (const { file, line, lineStr, rule } of items.slice(0, 10)) {
      lines.push(`### [${rule.id}] ${rule.label}`)
      lines.push(`**Fichier :** \`${file}:${line}\``)
      lines.push(`**Code :** \`${lineStr}\``)
      lines.push(`**Fix :** ${rule.description}`)
      lines.push('')
    }
    if (items.length > 10) lines.push(`_… et ${items.length - 10} autres findings ${severity}_\n`)
  }

  if (!findings.length) {
    lines.push(`## ✅ Aucun finding`)
    lines.push('')
    lines.push(`Scan des fichiers modifiés dans les ${QUICK_MODE ? '30' : '240'} dernières minutes : RAS.`)
  }

  lines.push('')
  lines.push(`---`)
  lines.push(`_Généré par le worker audit — ${now()}_`)
  lines.push(`_Ce scan est automatique et non exhaustif. Lancer \`/review --focus security\` pour une review complète._`)

  writeFileSync(OUTPUT_FILE, lines.join('\n'))
}

try { run() } catch {}
