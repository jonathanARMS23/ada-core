'use strict'
/**
 * coordinator/solo-run.js — C08 : `ada run` en mode solo = VRAI run + exécution non interactive.
 *
 * Avant : le mode solo n'affichait qu'un plan. Maintenant :
 *   - un run réel (pipeline intégré `solo`, 1 phase) est initialisé avec l'agent/tier du classifieur ;
 *   - dans une session Claude Code (CLAUDECODE) l'orchestrateur reçoit la consigne de délégation ;
 *   - sinon / avec --execute, l'agent est lancé en headless :
 *       claude -p --output-format stream-json --verbose --model <m> [--append-system-prompt <agent>]
 *       codex exec --json -s workspace-write -C <projet> -c approval_policy="never" [-m <m>] -
 *     puis `run.js done|fail --tokens --cost` avec l'usage lu dans le stream-json (Claude) ou
 *     dans `turn.completed.usage` (Codex, coût via la table Codex de models.js / engines.yaml).
 *
 * `ada launch` est un TUI interactif (backend API Nest) — il ne sait pas exécuter en non
 * interactif ; ce module reprend donc le minimum de l'exécuteur CLI de ada-api-nest
 * (orchestration/cli-executor.ts + stream-parser.ts) : binaire résolu explicitement,
 * shell:false, args en tableau, prompt sur stdin, CLAUDE_CONFIG_DIR épinglé au profil.
 */

const { spawn, spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

const AGENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/

/** Mots-clés → agent (table de routage CLAUDE.md, version solo). Ordre = priorité. */
const AGENT_RULES = [
  [/\b(nestjs)\b/i, 'nestjs'],
  [/\b(drf|django|python)\b/i, 'drf'],
  [/\b(react native|expo)\b/i, 'react-native'],
  [/\b(next\.?js|nextjs|react|frontend|ui)\b/i, 'nextjs'],
  [/\b(android|kotlin)\b/i, 'android'],
  [/\b(swift|ios)\b/i, 'swift'],
  [/\b(docker\w*|deploy\w*|déploi\w*|ci|github actions)\b/i, 'devops'],
  [/\b(review|audit|perf\w*)\b/i, 'reviewer'],
  [/\b(sql|migration|postgres|supabase|schema|schéma)\b/i, 'db'],
  [/\b(test|tests|tdd|coverage)\b/i, 'tester'],
  [/\b(doc|documentation|readme|adr)\b/i, 'doc-writer'],
]

/**
 * Mesure L3 (défaut 7) — « piste d'audit », « table/journal/trigger d'audit », « audit trail/log »,
 * identifiants `xxx_audit` : une FONCTIONNALITÉ de traçabilité à construire, pas une demande de
 * revue. Neutralisés avant le routage (sinon `at-audit-soft-delete-trigger`, tâche SQL, partait
 * chez `reviewer`, agent sans livrable attendu).
 */
const AUDIT_FEATURE_RE = /\b(?:pistes?|tables?|journal|journaux|triggers?|logs?|historiques?|traces?)\s+d['’]\s*audit\b|\baudit[\s_-]*(?:trail|log|table|trigger|history)s?\b|\b[A-Za-z0-9]+_audit\b|\baudit_[A-Za-z0-9_]+\b/gi
/** Demande d'audit de SÉCURITÉ ⇒ `security-auditor` (prioritaire sur la pile technique). */
const SECURITY_AUDIT_RE = /\b(?:audit\w*|revue|review|analyse)\s+(?:de\s+|du\s+|d['’]\s*)?(?:la\s+)?(?:s[ée]curit[ée]|security)(?![A-Za-z])|\b(?:audite\w*|auditer)\s+(?:la\s+)?(?:s[ée]curit[ée]|security)(?![A-Za-z])|\bowasp\b|\bpentest\w*|\b(?:s[ée]curit[ée]|security)\s+(?:audit|review)\b/i

/** Agent solo déduit de la description ; défaut `agent-coder` (implémenteur générique). */
function pickSoloAgent(desc) {
  const text = String(desc || '').replace(AUDIT_FEATURE_RE, ' ')
  if (SECURITY_AUDIT_RE.test(text)) return 'security-auditor'
  for (const [re, agent] of AGENT_RULES) if (re.test(text)) return agent
  return 'agent-coder'
}

function isValidAgent(name) { return typeof name === 'string' && AGENT_RE.test(name) }

/**
 * Mesure L2 (défaut 3a) — les prompts d'agents citent leurs skills en relatif
 * (`skills/db/create-table.md`), introuvables depuis le projet (cwd ≠ profil) : Codex
 * refusait (« skill obligatoire introuvable »). Chaque référence `skills/<chemin>.md`
 * (éventuellement préfixée `./` ou `.claude/`) qui EXISTE dans `<profileDir>/skills` est
 * réécrite en chemin absolu du profil ; une référence absente reste telle quelle.
 * Pas d'inlining : un agent cite jusqu'à 16 skills « à lire seulement si la tâche
 * correspond » — les inliner tous gonflerait chaque prompt.
 * @param {string} text @param {string} profileDir @returns {string}
 */
const SKILL_REF_RE = /(^|[\s`'"(\[|:])((?:\.\/)?(?:\.claude\/)?skills\/([A-Za-z0-9_][A-Za-z0-9_./-]*?\.md))(?=$|[\s`'")\],;:|.])/gm
function resolveSkillRefs(text, profileDir) {
  if (!text || !profileDir) return text
  const root = path.resolve(profileDir, 'skills')
  return String(text).replace(SKILL_REF_RE, (all, lead, _ref, rel) => {
    const abs = path.resolve(root, rel)
    if (!abs.startsWith(root + path.sep)) return all
    try { if (fs.statSync(abs).isFile()) return lead + abs } catch { /* absent : inchangé */ }
    return all
  })
}

/** Corps (sans frontmatter) de `<profileDir>/agents/<agent>.md`, skills en chemins absolus, ou null. */
function loadAgentPrompt(profileDir, agent) {
  if (!isValidAgent(agent)) return null
  try {
    const root = path.join(profileDir, 'agents')
    const flat = path.join(root, `${agent}.md`)
    const file = fs.existsSync(flat) ? flat : path.join(root, agent, 'CLAUDE.md')
    const raw = fs.readFileSync(file, 'utf8')
    return resolveSkillRefs(raw.replace(/^---\n[\s\S]*?\n---\n?/, '').trim(), profileDir) || null
  } catch { return null }
}

/**
 * Mesure L2 (défaut 1) — modèle transmis au moteur. Codex : UNIQUEMENT un modèle du
 * registre Codex (tiers lus de `<profil>/codex/models_cache.json`) ; tiers inconnus
 * (1er run d'un profil vierge) ⇒ `null` = `-m` omis, Codex prend son modèle par défaut.
 * Jamais le modèle Claude du tier (« 400 model not supported »).
 * @param {{engine:string, model?:string|null}} sel @param {string} claudeModel
 * @returns {string|null}
 */
function codexExecModel(sel, claudeModel) {
  if (sel && sel.engine === 'codex') return sel.model && !isClaudeModel(sel.model) ? sel.model : null
  return (sel && sel.model) || claudeModel || null
}
function isClaudeModel(m) { return typeof m === 'string' && /^(claude-|anthropic\/|us\.anthropic\.)/i.test(m) }

/**
 * Modèle RÉELLEMENT utilisé par Codex (défaut 4) : `turn_context.model` du rollout
 * `$CODEX_HOME/sessions/AAAA/MM/JJ/rollout-*-<thread_id>.jsonl` (Codex 0.160) ; sinon
 * `model = "…"` de `$CODEX_HOME/config.toml` ; sinon null. Lecture seule, best-effort.
 */
function codexModelFromRollout(codexHome, threadId) {
  if (!codexHome) return null
  if (threadId && /^[A-Za-z0-9-]{8,64}$/.test(threadId)) {
    const found = []
    const walk = (dir, depth) => {
      if (depth > 4 || found.length) return
      let ents = []
      try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of ents) {
        if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1)
        else if (e.name.startsWith('rollout-') && e.name.includes(threadId) && e.name.endsWith('.jsonl')) found.push(path.join(dir, e.name))
      }
    }
    walk(path.join(codexHome, 'sessions'), 0)
    if (found.length) {
      try {
        let model = null
        for (const line of fs.readFileSync(found[0], 'utf8').split('\n')) {
          if (!line.includes('turn_context')) continue
          try { const o = JSON.parse(line); if (o.type === 'turn_context' && o.payload && typeof o.payload.model === 'string') model = o.payload.model } catch { /* ligne illisible */ }
        }
        if (model) return model
      } catch { /* rollout illisible */ }
    }
  }
  try {
    const m = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m)
    return m ? m[1] : null
  } catch { return null }
}

/**
 * Défaut 3b — un livrable est-il attendu ? Non pour les agents d'analyse/revue
 * (verdict ou rapport en réponse) et en sandbox lecture seule ; oui sinon.
 */
const NO_DELIVERABLE_AGENTS = new Set(['reviewer', 'security-auditor', 'performance-analyst', 'devils-advocate', 'business-researcher', 'financial-analyst', 'onboarding-agent'])
/** Mesure L3 — phases d'analyse d'un pipeline (même liste que le jumeau Nest deliverable-check.ts). */
const ANALYSIS_PHASES = new Set(['diagnose', 'review', 'plan', 'requirements', 'verify', 'profile', 'scan', 'safety', 'diff', 'deps', 'design'])
function expectsDeliverable({ agent, sandbox, phaseId } = {}) {
  if (sandbox === 'read-only') return false
  if (phaseId && ANALYSIS_PHASES.has(String(phaseId))) return false
  return !NO_DELIVERABLE_AGENTS.has(String(agent || '')) && String(agent || '') !== 'orchestrator'
}

/**
 * Mesure L3 (rapport n°7) — la tâche demande souvent de RENDRE le livrable dans la réponse
 * (« Rends UNIQUEMENT un bloc sql ») : un bloc de code non vide dans le message final est un
 * livrable, même sans fichier modifié. Sans fichier ni bloc de code : livrable vide (L2 3b).
 */
function deliverableInMessage(summary) {
  const m = String(summary || '').match(/```[^\n`]*\n([\s\S]*?)```/)
  return !!(m && m[1].trim())
}

/**
 * Mesure L3 (défaut 2) — sorties d'une phase à transmettre aux phases aval : fichiers créés,
 * modifiés ou supprimés (entre deux empreintes `snapshotTree`), avec un extrait borné (diff
 * court `git diff` si le projet est un dépôt git et le fichier suivi, sinon début du fichier).
 * @returns {{finalMessage:string, files:Array<{path:string, change:string, excerpt:string}>}}
 */
function describeChanges(cwd, before, after, { finalMessage = '', maxFiles = 20, excerptChars = 1200, git = true } = {}) {
  const files = []
  const changed = changedFiles(before, after) || []
  const rel = p => path.relative(cwd, p) || p
  for (const abs of changed.slice(0, maxFiles)) {
    const change = !after.has(abs) ? 'deleted' : (before && before.has(abs) ? 'modified' : 'created')
    let excerpt = ''
    if (change === 'modified' && git) {
      const r = spawnSync('git', ['diff', '--no-color', '-U1', '--', rel(abs)], { cwd, encoding: 'utf8', shell: false, timeout: 5000 })
      if (r.status === 0 && r.stdout) excerpt = r.stdout.split('\n').filter(l => !/^(diff --git|index |--- |\+\+\+ )/.test(l)).join('\n')
    }
    if (!excerpt && change !== 'deleted') {
      try {
        const buf = fs.readFileSync(abs)
        excerpt = buf.includes(0) ? '(binaire)' : buf.toString('utf8', 0, Math.min(buf.length, excerptChars * 2))
      } catch { excerpt = '' }
    }
    files.push({ path: rel(abs), change, excerpt: excerpt.slice(0, excerptChars) })
  }
  return { finalMessage: String(finalMessage || '').slice(0, 2000), files }
}

/**
 * Empreinte du projet (chemin → taille:mtime), bornée ; `.git`/`node_modules` ignorés.
 * `null` si la borne est dépassée (détection désactivée plutôt que fausse).
 */
const SNAPSHOT_SKIP = new Set(['.git', 'node_modules', '.next', 'dist', '.turbo', '.venv', '__pycache__'])
function snapshotTree(dir, { maxFiles = 20000 } = {}) {
  const out = new Map()
  let overflow = false
  const walk = (d, depth) => {
    if (overflow || depth > 12) return
    let ents = []
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (overflow) return
      const p = path.join(d, e.name)
      if (e.isDirectory()) { if (!SNAPSHOT_SKIP.has(e.name)) walk(p, depth + 1); continue }
      if (!e.isFile()) continue
      if (out.size >= maxFiles) { overflow = true; return }
      try { const st = fs.statSync(p); out.set(p, `${st.size}:${st.mtimeMs}`) } catch { /* disparu */ }
    }
  }
  walk(dir, 0)
  return overflow ? null : out
}
/** Fichiers créés, modifiés ou supprimés entre deux empreintes ; `null` si indéterminable. */
function changedFiles(before, after) {
  if (!before || !after) return null
  const changed = []
  for (const [p, sig] of after) if (before.get(p) !== sig) changed.push(p)
  for (const p of before.keys()) if (!after.has(p)) changed.push(p)
  return changed
}

/** Consigne de délégation affichée à l'orchestrateur (session Claude Code). */
function delegationInstruction({ runId, agent, model, tier }) {
  return [
    `Orchestrateur : déléguer à 1 SEUL agent « ${agent} » (tier ${tier}, modèle ${model}).`,
    `  1. node coordinator/run.js start ${runId} solo`,
    `  2. spawn l'agent via l'outil Agent (modèle ${model}) avec la description de la tâche`,
    `  3. node coordinator/run.js done ${runId} solo "<résumé>" --tokens <n> --cost <n>`,
    `     (ou: node coordinator/run.js fail ${runId} solo "<erreur>" --tokens <n> --cost <n>)`,
  ].join('\n')
}

/**
 * Parse un flux NDJSON `claude --output-format stream-json`.
 * Retourne { summary, tokens, cost, resultSeen, isError, error }.
 */
function parseStreamJson(text) {
  // Revue v4 M4 — `toolEvents` : nombre d'appels d'outil vus (tool_use). > 0 ⇒ le
  // tour a pu modifier le projet : une bascule sur quota ne le rejoue pas de zéro.
  const out = { summary: '', tokens: 0, cost: 0, resultSeen: false, isError: false, error: null, toolEvents: 0, model: null, inputTokens: 0, outputTokens: 0 }
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    let obj
    try { obj = JSON.parse(line) } catch { continue }
    if (!obj || typeof obj !== 'object') continue
    // Défaut 4 (L2) — modèle réel annoncé par Claude Code (`system/init`).
    if (obj.type === 'system' && obj.subtype === 'init' && typeof obj.model === 'string') out.model = obj.model
    if (obj.type === 'assistant') {
      const content = obj.message && obj.message.content
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b && b.type === 'text' && typeof b.text === 'string') out.summary = b.text
          else if (b && b.type === 'tool_use') out.toolEvents++
        }
      }
    } else if (obj.type === 'result') {
      out.resultSeen = true
      const u = obj.usage || {}
      const n = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
      out.tokens = n(u.input_tokens) + n(u.output_tokens) || n(obj.tokens)
      // Spend-cap (estimation apprise) : entrée TOTALE de la phase, cache lu et écrit compris.
      out.inputTokens = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens)
      out.outputTokens = n(u.output_tokens)
      out.cost = n(obj.total_cost_usd) || n(obj.cost)
      if (typeof obj.result === 'string' && obj.result.trim()) out.summary = obj.result
      if (obj.is_error === true || (typeof obj.subtype === 'string' && obj.subtype.startsWith('error'))) {
        out.isError = true
        out.error = typeof obj.result === 'string' && obj.result.trim() ? obj.result : `result ${obj.subtype || 'error'}`
      }
    }
  }
  return out
}

/**
 * M6 — UNIQUE résolution de CODEX_HOME par profil ADA (même règle que Nest `resolveCodexHome`) :
 * `<profil>/codex` (abonnement) ou `<profil>/codex-api` (clé API, isolée). Jamais le CODEX_HOME ambiant.
 */
function resolveCodexHome(profileDir, mode = 'subscription') {
  return path.join(profileDir, mode === 'api' ? 'codex-api' : 'codex')
}

/**
 * I12E lot 10 — secrets d'authentification locale de Nest, jamais transmis à un moteur d'agent
 * (miroir de `LOCAL_AUTH_SECRET_ENV` de Nest) : `JWT_SECRET` forge un JWT local,
 * `ADA_BOOTSTRAP_SECRET` en obtient un ; l'agent installerait alors des skills sans approbation.
 */
const LOCAL_AUTH_SECRET_ENV = ['JWT_SECRET', 'ADA_BOOTSTRAP_SECRET']
function withoutLocalAuthSecrets(base) {
  const env = { ...base }
  for (const k of LOCAL_AUTH_SECRET_ENV) delete env[k]
  return env
}

/** Environnement de lancement `codex exec` (miroir de `codexSubscriptionEnv`/`codexApiEnv` de Nest). */
function codexEnv(profileDir, mode = 'subscription', base = process.env) {
  const env = withoutLocalAuthSecrets(base)
  if (mode !== 'api') for (const k of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'CODEX_ACCESS_TOKEN']) delete env[k]
  if (profileDir) env.CODEX_HOME = resolveCodexHome(profileDir, mode)
  return env
}

/**
 * M5 — consentement de dépense API, même règle que le gateway (provider-gateway.js) :
 * `providers.allowApiSpend` de ~/.ada.json, sinon `ADA_API_SPEND_OK=1`.
 */
function apiSpendConsent(cfg, env = process.env) {
  const p = cfg && cfg.providers
  if (p && typeof p.allowApiSpend === 'boolean') return p.allowApiSpend
  return env.ADA_API_SPEND_OK === '1'
}

// ── I09 — exécution en mode API (clé facturée) ────────────────────────────────
// Avant : `usage_mode: api` était accepté par `ada engine mode` mais l'exécution partait
// soit en abonnement (Claude, providerMode ignoré), soit sans clé (Codex). Désormais une phase
// en mode API s'exécute avec la clé du trousseau ADA (ou la variable d'environnement), sous
// consentement explicite et garde budget, et sinon est REFUSÉE avec un motif lisible.

/** Même service de trousseau que ada-api-nest (src/ada/api-key.service.ts). */
const KEYCHAIN_SERVICE = 'com.ada.desktop.api-key.v1'
const API_KEY_ENV = { claude_code: 'ANTHROPIC_API_KEY', codex: 'OPENAI_API_KEY' }

/**
 * Clé API d'un moteur : variable d'environnement explicite d'abord, sinon trousseau macOS
 * (compte `<profil>:<moteur>`, celui qu'écrit ADA Desktop). Jamais journalisée.
 * @returns {{key:string, source:string}|null}
 */
function resolveApiKey(engine, { env = process.env, profile = null, platform = process.platform, security = null } = {}) {
  const name = API_KEY_ENV[engine]
  if (!name) return null
  const fromEnv = typeof env[name] === 'string' ? env[name].trim() : ''
  if (fromEnv) return { key: fromEnv, source: `env:${name}` }
  if (platform === 'darwin' && typeof profile === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(profile)) {
    const run = security || (args => spawnSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 10000 }))
    let r = null
    try { r = run(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', `${profile}:${engine}`, '-w']) } catch { r = null }
    const out = r && r.status === 0 ? String(r.stdout || '').trimEnd() : ''
    if (out) return { key: out, source: 'keychain' }
  }
  return null
}

/**
 * Garde `api_budget` (engines.yaml) AVANT une phase en mode API — même sémantique que Nest
 * (`SessionCostService.assertTurnAllowed`) : les deux plafonds à 0 ⇒ aucune dépense autorisée ;
 * plafond journalier atteint (dépense API du jour, tous registres du noyau) ⇒ refus.
 */
function apiBudgetGate(state, { dailyApiSpent = 0 } = {}) {
  const b = (state && state.config && state.config.api_budget) || {}
  const daily = Number(b.daily_usd) || 0
  const perTask = Number(b.per_task_usd) || 0
  if (daily <= 0 && perTask <= 0) {
    return { ok: false, error: 'api_budget non configuré (engines.yaml : daily_usd et per_task_usd à 0) — aucune dépense API autorisée' }
  }
  if (daily > 0 && dailyApiSpent >= daily) {
    return { ok: false, error: `budget API journalier atteint ($${dailyApiSpent.toFixed(4)} / $${daily})` }
  }
  return { ok: true, dailyUsd: daily, perTaskUsd: perTask, remainingUsd: daily > 0 ? daily - dailyApiSpent : null }
}

/**
 * Prépare l'environnement d'une phase en mode API, ou la refuse.
 * Ordre : consentement → budget → clé. Rien n'est lancé si une étape échoue.
 * @param {{engine:'claude_code'|'codex', profileDir:string, profile?:string|null, cfg?:object,
 *          state?:object, env?:object, dailyApiSpent?:number, platform?:string, security?:Function}} o
 * @returns {{ok:true, env:object, keySource:string, budget:object}|{ok:false, error:string, code:string}}
 */
function prepareApiExecution(o) {
  const env = o.env || process.env
  if (!apiSpendConsent(o.cfg || {}, env)) {
    return { ok: false, code: 'consent', error: 'dépense API non consentie — activer explicitement avec ADA_API_SPEND_OK=1 ou ~/.ada.json providers.allowApiSpend=true' }
  }
  const budget = apiBudgetGate(o.state, { dailyApiSpent: o.dailyApiSpent || 0 })
  if (!budget.ok) return { ok: false, code: 'budget', error: budget.error }
  const k = resolveApiKey(o.engine, { env, profile: o.profile || null, platform: o.platform, security: o.security })
  if (!k) {
    return { ok: false, code: 'key', error: `clé API ${o.engine} absente : ${API_KEY_ENV[o.engine]} ou trousseau ADA (compte ${o.profile || '?'}:${o.engine})` }
  }
  const out = o.engine === 'codex' ? codexEnv(o.profileDir, 'api', env) : claudeEnv(o.profileDir, 'api', env)
  out[API_KEY_ENV[o.engine]] = k.key
  return { ok: true, env: out, keySource: k.source, budget }
}

/** Fournisseur OpenAI par clé pour `codex exec` (miroir de CODEX_API_ARGS côté Nest). */
const CODEX_API_CONFIG = [
  '-c', 'model_provider="ada_openai_api"',
  '-c', 'model_providers.ada_openai_api.name="OpenAI API"',
  '-c', 'model_providers.ada_openai_api.base_url="https://api.openai.com/v1"',
  '-c', 'model_providers.ada_openai_api.env_key="OPENAI_API_KEY"',
  '-c', 'model_providers.ada_openai_api.wire_api="responses"',
  '-c', 'model_providers.ada_openai_api.requires_openai_auth=false',
]

/** Arguments `claude` headless (miroir de CliExecutor). */
function buildClaudeArgs({ model, agentPrompt, permissionMode }) {
  const args = ['--permission-mode', permissionMode || 'acceptEdits', '-p', '--output-format', 'stream-json', '--verbose']
  if (model) args.push('--model', model)
  if (agentPrompt) args.push('--append-system-prompt', agentPrompt)
  return args
}

/**
 * Environnement `claude` headless (miroir de CliExecutor Nest) : CLAUDE_CONFIG_DIR épinglé au profil.
 *  - abonnement (`claude-code`) : ANTHROPIC_API_KEY retirée (OAuth forcé) ; CLAUDE_CODE_OAUTH_TOKEN
 *    (jeton longue durée de `claude setup-token`) TRANSMIS s'il est défini — seule façon d'authentifier
 *    un profil temporaire (l'OAuth Keychain est lié au chemin du profil, cf. scripts/real-verify.md) ;
 *  - `api` : CLAUDE_CODE_OAUTH_TOKEN retiré pour que la clé API soit bien celle utilisée.
 */
function claudeEnv(profileDir, providerMode = 'claude-code', base = process.env) {
  const env = withoutLocalAuthSecrets(base)
  if (profileDir) env.CLAUDE_CONFIG_DIR = profileDir
  if (providerMode === 'api') delete env.CLAUDE_CODE_OAUTH_TOKEN
  else delete env.ANTHROPIC_API_KEY
  return env
}

/** Modes de sandbox Codex (`codex exec -s`). */
const CODEX_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access']

/**
 * Arguments `codex exec` headless : prompt lu sur stdin (`-`), jamais en argv.
 *
 * Vérif. réelle 2026-10-09 : le défaut `read-only` de `codex exec` rejetait tout patch
 * (« writing is blocked by read-only sandbox ») ⇒ `workspace-write` par défaut (équivalent
 * de `--permission-mode acceptEdits` côté Claude), racine `-C <projet>`.
 * RISQUE : en headless il n'y a personne pour approuver ⇒ `approval_policy="never"` : Codex
 * écrit dans le projet (et ses sous-dossiers) et exécute des commandes dans le sandbox
 * (réseau coupé, écriture limitée au projet + tmp) SANS confirmation. `ada run --sandbox read-only`
 * (ou ADA_CODEX_SANDBOX) restreint à la lecture seule ; `danger-full-access` n'est jamais un défaut.
 * `--json` : événements JSONL (usage réel dans `turn.completed`).
 */
function buildCodexArgs({ model, cwd, sandbox, usageMode, env = process.env, home = os.homedir() } = {}) {
  // Re-vérif 2026-10-09 (NEW-2) : ADA_CODEX_SANDBOX honoré ici (tous appelants), option explicite prioritaire.
  const mode = sandbox || env.ADA_CODEX_SANDBOX || 'workspace-write'
  if (!CODEX_SANDBOXES.includes(mode)) throw new Error(`sandbox Codex invalide : ${mode} (attendu : ${CODEX_SANDBOXES.join(' | ')})`)
  if (mode === 'danger-full-access' && env.ADA_CODEX_ALLOW_FULL_ACCESS !== '1') {
    throw new Error('sandbox Codex danger-full-access refusé : opt-in explicite ADA_CODEX_ALLOW_FULL_ACCESS=1 requis')
  }
  if (mode !== 'read-only' && cwd) {
    // Écriture sans approbation : refus hors projet ($HOME lui-même, racine, dossiers sensibles).
    const abs = path.resolve(cwd), h = path.resolve(home)
    const rel = path.relative(h, abs)
    const first = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep)[0] : null
    if (abs === h || abs === path.parse(abs).root || (first && /^(?:\.ssh|\.gnupg|\.claude.*|\.ada|\.codex)$/.test(first))) {
      throw new Error(`Codex headless en écriture refusé hors projet : ${abs} (choisir un dossier de projet ou --sandbox read-only)`)
    }
  }
  return [
    'exec', '--json',
    ...(usageMode === 'api' ? CODEX_API_CONFIG : []),
    '-s', mode,
    ...(cwd ? ['-C', cwd] : []),
    '-c', 'approval_policy="never"',
    // Lot 9 (23/10/2026) — boucle locale. `workspace-write` la coupe (prouvé, codex 0.162 / seatbelt :
    // connexion refusée vers 127.0.0.1, localhost, ::1), mais `sandbox_workspace_write.network_access
    // = true` dans la config utilisateur la rouvre (prouvé : `codex exec` atteint alors un serveur
    // local). L'agent pourrait échanger `<profil>/bootstrap.secret` contre un JWT local et installer
    // des skills sans approbation : ADA force le réseau coupé (`-c` prime sur config.toml et `-p`).
    ...(mode === 'workspace-write' ? ['-c', 'sandbox_workspace_write.network_access=false'] : []),
    // Mesure L2 (défaut 1) : jamais un modèle Claude transmis à Codex (défense en profondeur).
    ...(model && !isClaudeModel(model) ? ['-m', model] : []),
    '-',
  ]
}

/**
 * Parse la sortie `codex exec --json` (JSONL, Codex 0.160) :
 *   {"type":"item.completed","item":{"type":"agent_message","text":…}}
 *   {"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens",…}}
 *   {"type":"turn.failed","error":{"message":…}} / {"type":"error","message":…}
 * `input_tokens` inclut les tokens en cache ; tokens = entrée + sortie (cumul de tous les tours).
 */
function parseCodexJson(text) {
  const out = { summary: '', inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, tokens: 0, usageSeen: false, isError: false, error: null, toolEvents: 0, threadId: null,
    // Mesure FINALE L3 (défaut 4) — fils vus dans la sortie (thread.started) et fils dont
    // l'usage y figure (`turn.completed` portant un thread_id), signaux de sous-agent.
    threadIds: [], usageThreadIds: [], spawnSignals: 0 }
  const n = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  // Revue v4 M4 — items d'action (commande, modification de fichier, outil MCP…),
  // comptés une fois par id (item.started puis item.completed).
  const actionIds = new Set()
  const PASSIVE = new Set(['agent_message', 'reasoning', 'todo_list', 'error'])
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    let obj
    try { obj = JSON.parse(line) } catch { continue }
    if (!obj || typeof obj !== 'object') continue
    if ((obj.type === 'item.started' || obj.type === 'item.completed' || obj.type === 'item.updated') && obj.item && typeof obj.item.type === 'string' && !PASSIVE.has(obj.item.type)) {
      actionIds.add(String(obj.item.id ?? `${obj.item.type}:${actionIds.size}`))
    }
    if (obj.type === 'thread.started' && typeof obj.thread_id === 'string') {
      if (!out.threadId) out.threadId = obj.thread_id
      if (!out.threadIds.includes(obj.thread_id)) out.threadIds.push(obj.thread_id)
    }
    if (obj.item && typeof obj.item.type === 'string' && /collab|spawn|sub_?agent/i.test(`${obj.item.type} ${obj.item.tool || ''}`) && obj.type === 'item.started') out.spawnSignals++
    if (obj.type === 'item.completed' && obj.item && obj.item.type === 'agent_message' && typeof obj.item.text === 'string') {
      out.summary = obj.item.text
    } else if (obj.type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
      out.usageSeen = true
      const tid = typeof obj.thread_id === 'string' ? obj.thread_id : null
      if (tid && !out.usageThreadIds.includes(tid)) out.usageThreadIds.push(tid)
      out.inputTokens += n(obj.usage.input_tokens)
      out.cachedInputTokens += n(obj.usage.cached_input_tokens)
      out.outputTokens += n(obj.usage.output_tokens)
    } else if (obj.type === 'turn.failed' || obj.type === 'error') {
      out.isError = true
      const msg = (obj.error && obj.error.message) || obj.message
      out.error = typeof msg === 'string' && msg ? msg : obj.type
    }
  }
  out.tokens = out.inputTokens + out.outputTokens
  out.toolEvents = actionIds.size
  return out
}

/**
 * Mesure FINALE L3 (défaut 4) — usage d'un rollout Codex (`$CODEX_HOME/sessions/…/rollout-*.jsonl`).
 * Fil : `session_meta.payload.id` ; parent : `forked_from_id` / `parent_thread_id`. Usage : dernier
 * `event_msg` `token_count` (`info.total_token_usage`, cumul du fil), sinon somme des
 * `token_usage_record.usage`. `spawnCalls` : appels `spawn_agent` émis par ce fil.
 * `maxRequestInputTokens` : plus grosse REQUÊTE du fil (max de `info.last_token_usage.input_tokens`),
 * base de la bascule long contexte (> 272K) ; null si aucun `last_token_usage` lisible.
 * @param {string} text
 * @returns {{threadId:string|null, parentId:string|null, usageSeen:boolean, inputTokens:number,
 *            cachedInputTokens:number, outputTokens:number, tokens:number, spawnCalls:number,
 *            maxRequestInputTokens:number|null}}
 */
function parseCodexRollout(text) {
  const out = { threadId: null, parentId: null, usageSeen: false, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, tokens: 0, spawnCalls: 0, maxRequestInputTokens: null }
  const n = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  let last = null
  const records = { input: 0, cached: 0, output: 0, seen: false }
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    const p = o && o.payload
    if (!p || typeof p !== 'object') continue
    if (o.type === 'session_meta' && !out.threadId && typeof p.id === 'string') {
      out.threadId = p.id
      const parent = typeof p.forked_from_id === 'string' ? p.forked_from_id : typeof p.parent_thread_id === 'string' ? p.parent_thread_id : null
      out.parentId = parent && parent !== p.id ? parent : null
    } else if (o.type === 'event_msg' && p.type === 'token_count' && p.info && p.info.total_token_usage) {
      last = p.info.total_token_usage
      const lt = p.info.last_token_usage
      if (lt && typeof lt.input_tokens === 'number' && Number.isFinite(lt.input_tokens) && lt.input_tokens >= 0) {
        out.maxRequestInputTokens = Math.max(out.maxRequestInputTokens || 0, lt.input_tokens)
      }
    } else if (o.type === 'token_usage_record' && p.usage && (!out.threadId || p.thread_id === out.threadId)) {
      records.seen = true
      records.input += n(p.usage.input_tokens); records.cached += n(p.usage.cached_input_tokens); records.output += n(p.usage.output_tokens)
    } else if (o.type === 'response_item' && p.type === 'function_call' && p.name === 'spawn_agent') {
      out.spawnCalls++
    }
  }
  if (last) {
    out.usageSeen = true
    out.inputTokens = n(last.input_tokens); out.cachedInputTokens = n(last.cached_input_tokens); out.outputTokens = n(last.output_tokens)
  } else if (records.seen) {
    out.usageSeen = true
    out.inputTokens = records.input; out.cachedInputTokens = records.cached; out.outputTokens = records.output
  }
  out.tokens = out.inputTokens + out.outputTokens
  return out
}

/**
 * Mesure FINALE L3 (défaut 4) — usage des SOUS-FILS d'un fil Codex (sous-agents `spawn_agent`,
 * fils forkés), lu dans les rollouts du CODEX_HOME : `codex exec --json` ne rapporte que le fil
 * principal (mesure : −24 à −26 % sur Docker). Descendants transitifs du fil principal ; seuls
 * les rollouts modifiés depuis `sinceMs` sont lus (borne). `complete` = faux si un sous-fil
 * annoncé (spawn_agent) est introuvable ou si un rollout descendant est illisible.
 * @param {{codexHome?:string|null, threadId?:string|null, sinceMs?:number, excludeThreadIds?:string[]}} o
 * @returns {{found:boolean, subThreads:string[], inputTokens:number, cachedInputTokens:number,
 *            outputTokens:number, tokens:number, complete:boolean, reason:string|null}}
 */
function codexSubThreadUsage(o = {}) {
  const res = { found: false, subThreads: [], inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, tokens: 0, complete: true, reason: null, maxRequestInputTokens: null }
  if (!o.codexHome || !o.threadId || !/^[A-Za-z0-9-]{8,64}$/.test(o.threadId)) return res
  const since = Number(o.sinceMs) > 0 ? Number(o.sinceMs) - 5000 : 0
  const files = []
  const walk = (dir, depth) => {
    if (depth > 4 || files.length > 2000) return
    let ents = []
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const fp = path.join(dir, e.name)
      if (e.isDirectory()) walk(fp, depth + 1)
      else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try { if (!since || fs.statSync(fp).mtimeMs >= since) files.push(fp) } catch { /* disparu */ }
      }
    }
  }
  walk(path.join(o.codexHome, 'sessions'), 0)
  /** @type {Map<string, ReturnType<typeof parseCodexRollout>>} */
  const byId = new Map()
  let unreadable = 0
  for (const f of files) {
    let r
    try { r = parseCodexRollout(fs.readFileSync(f, 'utf8')) } catch { unreadable++; continue }
    if (r.threadId) byId.set(r.threadId, r)
    else unreadable++
  }
  const main = byId.get(o.threadId)
  if (!main) return res
  res.found = true
  // Plus grosse requête (fil principal + sous-fils comptés) ; un fil sans l'information la rend
  // inconnue (null) : le calcul retombe alors sur le cumul (prudent).
  let maxReq = main.maxRequestInputTokens
  let maxKnown = maxReq !== null
  const exclude = new Set(o.excludeThreadIds || [])
  const queue = [o.threadId]
  const seen = new Set(queue)
  const spawnCalls = main.spawnCalls
  let children = 0
  while (queue.length) {
    const parent = queue.shift()
    for (const [id, r] of byId) {
      if (seen.has(id) || r.parentId !== parent) continue
      seen.add(id); queue.push(id)
      if (parent === o.threadId) children++
      res.subThreads.push(id)
      if (exclude.has(id)) continue
      if (!r.usageSeen) { res.complete = false; res.reason = `usage illisible pour le sous-fil ${id}`; continue }
      res.inputTokens += r.inputTokens; res.cachedInputTokens += r.cachedInputTokens; res.outputTokens += r.outputTokens
      if (r.maxRequestInputTokens === null) maxKnown = false
      else maxReq = Math.max(maxReq || 0, r.maxRequestInputTokens)
    }
  }
  if (children < spawnCalls) {
    res.complete = false
    res.reason = `${spawnCalls - children} sous-agent(s) lancé(s) sans rollout lisible${unreadable ? ` (${unreadable} rollout(s) illisible(s))` : ''}`
  }
  res.tokens = res.inputTokens + res.outputTokens
  res.maxRequestInputTokens = maxKnown ? maxReq : null
  return res
}

/**
 * L16 / lot C — choisit le moteur d'un run solo (ou d'une phase de `ada run --execute`) via la
 * décision UNIQUE `engine-decide.decide()` (par `engine-config.selectEngine`) : contraintes dures →
 * choix explicite (--engine, épingle, spécialité) → affinité de capacité → capacité/attente →
 * poids (stride) → repli. Sonde `--version` (cache) des moteurs candidats ; tiers Codex lus du
 * cache de modèles Codex ; charge, épingles et passes lues dans `engine-router-state.json`.
 * Aucune exécution payante.
 * @param {{hint?:string|null, agent?:string|null, tier?:number, env?:object, phaseId?:string|null,
 *          text?:string|null, capability?:string|null, subclass?:string|null, classification?:object|null,
 *          binOf:(engine:'claude_code'|'codex')=>string|undefined, probe?:boolean,
 *          claudeModel?:string, fallbackFrom?:string|null, codexTiers?:Record<string,string>|null,
 *          superPower?:boolean}} o  `fallbackFrom` (E13) : re-sélection après quota ;
 *          `superPower` (lot SP1) : `--super-power` (absent ⇒ engines.yaml `super_power`, défaut off).
 *          `codexTiers` (mesure finale L3, défaut 5) : table tier → modèle Codex figée au démarrage du run.
 * @returns {{engine:string|null, bin?:string, model:string|null, decision:object}}
 */
function resolveSoloEngine(o) {
  const ec = require('./engine-config.js')
  const models = require('./models.js')
  const env = o.env || process.env
  // engine-registry fige son répertoire d'état au premier require (lazy, dans la sonde) :
  // l'épingler au profil résolu pour ne pas écrire dans un autre profil.
  if (env.CLAUDE_CONFIG_DIR && !process.env.CLAUDE_CONFIG_DIR) process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR
  const state = ec.loadEngines(ec.resolveEnginesYamlPath(env))
  // M6 — tiers Codex lus du CODEX_HOME du PROFIL (jamais le CODEX_HOME ambiant).
  const tierEnv = env.CLAUDE_CONFIG_DIR ? { ...env, CODEX_HOME: resolveCodexHome(env.CLAUDE_CONFIG_DIR) } : env
  const probes = {}
  if (o.probe !== false) {
    for (const e of ec.candidatesOf(state)) probes[e] = ec.probeEngine(e, { bin: o.binOf(e), cacheFile: ec.defaultProbeCacheFile(env) })
    // Mesure L3 (rapport n°6) — engines.yaml absent : le moteur demandé (--engine) est sondé.
    if (!state.configured && !state.error && o.hint && !probes[o.hint] && ['claude_code', 'codex'].includes(o.hint)) {
      probes[o.hint] = ec.probeEngine(o.hint, { bin: o.binOf(o.hint), cacheFile: ec.defaultProbeCacheFile(env) })
    }
  }
  // E13 — quotas actifs du registre du PROFIL (expirés ⇒ ignorés : retour automatique à resetAt).
  const quotas = registryQuotas(env)
  // Lot C — charge (réservations vivantes, durées moyennes), épingles et passes du stride du PROFIL.
  const phaseId = o.phaseId || 'solo'
  let inputs = { pins: {}, stride: null, reserved: null, load: {} }
  try { inputs = require('./engine-router.js').routingInputs({ file: routerStateFile(env), phaseType: phaseId }) } catch { /* état illisible : décision sans charge */ }
  // Lot SP1 — pré-contrôle (sans verrou) du sous-plafond Super Power des moteurs en mode API : une
  // montée qui ne tiendrait pas part directement sur le modèle normal (`super_power_cap`). Le
  // contrôle qui fait foi reste la réservation atomique d'`executeWithSpendCap`.
  const spRequested = typeof o.superPower === 'boolean' ? o.superPower
    : require('./engine-decide.js').superPowerOf(state.config)
  const superPowerBlocked = spRequested ? superPowerPrecheck(state, env) : null
  const decision = ec.selectEngine({
    state, hint: o.hint || null, agent: o.agent || null, phaseId, text: o.text || null, capability: o.capability || null,
    subclass: o.subclass || null, classification: o.classification || null, tier: o.tier || 2,
    probes, quotas, fallbackFrom: o.fallbackFrom || null, pins: inputs.pins, stride: inputs.stride, reserved: inputs.reserved, load: inputs.load,
    ...(typeof o.superPower === 'boolean' ? { superPower: o.superPower } : {}),
    ...(superPowerBlocked ? { superPowerBlocked } : {}),
  })
  if (!decision.engine) return { engine: null, model: null, decision }
  const tier = o.tier || 2
  const sp = decision.superPower || { requested: false, applied: false }
  const codexTierModel = () => {
    if (o.codexTiers !== undefined) {
      // Mesure FINALE L3 (défaut 5) — table figée au démarrage du run (state.engineModels.codex) :
      // jamais relue du cache que Codex réécrit pendant le run. null ⇒ défaut Codex (`-m` omis).
      return o.codexTiers ? (o.codexTiers[tier] || o.codexTiers[2] || null) : null
    }
    ec.applyCodexTiers(ec.loadCodexTiers(tierEnv), models)
    return models.modelForTier(tier, 'codex')
  }
  // Modèle NORMAL (sans montée) : Claude ⇒ modèle de la phase / du tier ; Codex ⇒ modèle de la classe de
  // capacité (lot C, engines.yaml `capabilities.creative.model`), sinon tiers Codex.
  let normal
  if (decision.engine === 'codex') {
    const fromDecision = sp.applied ? (sp.fallbackModel || null) : (decision.model || null)
    normal = fromDecision || codexTierModel()
  } else normal = o.claudeModel || models.modelForTier(tier)
  // Lot SP1 — garde : hors montée appliquée, jamais un modèle Super Power (tiers Codex du cache,
  // modèle de phase) ⇒ modèle normal (Opus / Sol).
  let superPower = sp
  if (models.isSuperPowerModel(normal)) {
    const replaced = normal
    normal = models.SUPER_POWER_FALLBACK_MODELS[decision.engine] || null
    if (!sp.applied) superPower = { ...sp, reason: sp.reason || 'super_power_off', replacedModel: replaced }
  }
  // Montée Super Power appliquée (tier 3) : modèle de la décision (Fable / Astra) ; repli = normal.
  const model = sp.applied && decision.model ? decision.model : normal
  const fallbackModel = sp.applied ? normal : null
  const cfgEngines = state.config && state.config.engines
  const codexPricing = (cfgEngines && cfgEngines.codex && cfgEngines.codex.pricing && typeof cfgEngines.codex.pricing === 'object') ? cfgEngines.codex.pricing : null
  return { engine: decision.engine, bin: o.binOf(decision.engine), model, decision, usageMode: decision.usageMode || 'subscription', codexPricing, state,
    superPower, superPowerFallbackModel: fallbackModel }
}

/**
 * Lot SP1 — moteurs en mode API dont la montée Super Power dépasserait le sous-plafond
 * (`spend-cap.superPowerHeadroom`, lecture sans verrou) ⇒ `{ <moteur>: 'super_power_cap' }`, ou null.
 */
function superPowerPrecheck(state, env) {
  const cfgEngines = state && state.config && state.config.engines
  if (!cfgEngines) return null
  let sc, models
  try { sc = require('./spend-cap.js'); models = require('./models.js') } catch { return null }
  const blocked = {}
  for (const e of ['claude_code', 'codex']) {
    if (!cfgEngines[e] || cfgEngines[e].usage_mode !== 'api') continue
    const codexPricing = e === 'codex' && cfgEngines.codex && typeof cfgEngines.codex.pricing === 'object' ? cfgEngines.codex.pricing : null
    let h
    try { h = sc.superPowerHeadroom(e, models.SUPER_POWER_MODELS[e], { env, codexPricing }) } catch { h = null }
    if (h && !h.ok && h.code === 'super_power_cap') blocked[e] = 'super_power_cap'
  }
  return Object.keys(blocked).length ? blocked : null
}

/** Lot C — état de routage du profil (`<CLAUDE_CONFIG_DIR>/coordinator/engine-router-state.json`). */
function routerStateFile(env = process.env) {
  return require('./engine-router.js').stateFileFor(env)
}

/**
 * Lot C — réserve le créneau du moteur retenu (vu par les décisions concurrentes) ; à clôturer
 * par `settleSoloEngine` dans tous les cas. Jamais bloquant pour l'exécution.
 * @returns {{token:string|null, file:string, startedAt:number}}
 */
function reserveSoloEngine(sel, o = {}) {
  const env = o.env || process.env
  const file = routerStateFile(env)
  let token = null
  try { token = require('./engine-router.js').reserveSync({ file, engine: sel.engine, cls: sel.decision && sel.decision.strideKey, units: (sel.decision && sel.decision.strideUnits) || 1, phaseType: o.phaseId || 'solo' }) } catch { token = null }
  return { token, file, startedAt: Date.now() }
}

/**
 * Lot C — clôture : libère la réservation ; succès (`run.done`) ⇒ passe du stride du moteur
 * RÉELLEMENT exécuté (`executedEngine`, après une éventuelle bascule) et durée moyenne.
 */
function settleSoloEngine(resv, o) {
  if (!resv) return false
  const sel = o.sel || {}
  const st = sel.state
  const weights = st && st.config && st.config.routing && st.config.routing.allocation && st.config.routing.allocation.mode === 'weighted'
    ? st.config.routing.allocation.weights : null
  const decision = sel.decision && sel.engine === o.executedEngine ? sel.decision : (o.executedDecision || null)
  try {
    return require('./engine-router.js').settleSync({
      file: resv.file, token: resv.token, decision, executedEngine: o.executedEngine, ok: o.ok === true,
      durationMs: Date.now() - resv.startedAt, weights,
    })
  } catch { return false }
}

/**
 * Lot C × lot E — exécution solo en mode API sous le plafond de dépense DUR (`spend-cap.js`) :
 *  1. réservation du coût MAXIMAL estimé AVANT le lancement (refus `spend_cap_reached` /
 *     `price_unknown`, fail-closed : jamais de lancement sans réservation) ;
 *  2. lancement (`o.run(model)`) ;
 *  3. solde avec le coût RÉEL rapporté ; échec avant tout lancement (aucun token, aucun coût,
 *     ou exception) ⇒ réservation libérée sans imputation.
 * Hors mode API : `o.run(model)` tel quel. Tous les appels de `spend-cap` portent l'env du PROFIL.
 *
 * Lot SP1 — `superPower: true` (montée appliquée par la décision) :
 *  - mode API : réservation marquée Super Power, contrôlée EN PLUS par le sous-plafond
 *    `ADA_SUPER_POWER_CAP_USD`. Refus `super_power_cap` (ou plafond global atteint avec le modèle
 *    monté) ⇒ RETOUR AUTOMATIQUE sur `fallbackModel` (Opus / Sol), réservé normalement ; jamais un
 *    refus de la phase pour cause de Super Power. Résultat : `superPower {requested, applied:false,
 *    reason}` + `superPowerWarning` (message lisible).
 *  - abonnement : aucun sous-plafond (pas de dollar réel) ; coût ÉQUIVALENT journalisé dans
 *    spend-cap.json (`superPower.equivalentUsd`).
 * @param {{apiSpend:boolean, engine:string, model:string|null, codexPricing?:object|null, runId:string,
 *          phaseId?:string, attemptId?:string, env:object, run:(model:string|null)=>Promise<object>, spendCap?:object,
 *          superPower?:boolean, fallbackModel?:string|null}} o
 * @returns {Promise<object>} résultat de `run()` (+ `spendCap`, `superPower`), ou refus `{ok:false, spendCapRefusal}`
 */
async function executeWithSpendCap(o) {
  const sc = o.spendCap || require('./spend-cap.js')
  const ids = { runId: o.runId, phaseId: o.phaseId || 'solo', attemptId: o.attemptId || `${process.pid}-${Date.now().toString(36)}` }
  const spAsked = o.superPower === true
  if (!o.apiSpend) {
    const res = await o.run(o.model)
    if (!spAsked) return res
    let equivalentUsd = Math.max(0, Number(res.cost) || 0)
    try { sc.recordSuperPowerEquivalentSync({ env: o.env, engine: o.engine, ...ids, amountUsd: equivalentUsd, model: res.model || o.model || null }) } catch { equivalentUsd = Math.max(0, Number(res.cost) || 0) }
    return { ...res, superPower: { requested: true, applied: true }, superPowerSpend: { mode: 'subscription', equivalentUsd } }
  }
  const reserveFor = (model, superPower) => {
    try {
      return sc.reserveSync({ env: o.env, engine: o.engine, model: model || null, codexPricing: o.codexPricing || null, ...ids, ...(superPower ? { superPower: true } : {}) })
    } catch (e) {
      return { ok: false, code: 'spend_cap_unavailable', message: `spend_cap : état du plafond illisible (${e.message}) — exécution refusée` }
    }
  }
  let model = o.model
  let spOut = null
  let warning = null
  let r = reserveFor(model, spAsked)
  if (spAsked && !r.ok && (r.code === 'super_power_cap' || r.code === 'spend_cap_reached') && o.fallbackModel) {
    const reason = r.code === 'super_power_cap' ? 'super_power_cap' : 'spend_cap'
    warning = `Super Power non appliqué (${reason}) : ${r.message} — retour sur ${o.fallbackModel}`
    model = o.fallbackModel
    spOut = { requested: true, applied: false, reason }
    r = reserveFor(model, false)
  } else if (spAsked && r.ok) spOut = { requested: true, applied: true }
  if (!r.ok) return { ok: false, summary: '', tokens: 0, cost: 0, error: r.message, spendCapRefusal: r.code, ...(spOut ? { superPower: spOut, superPowerWarning: warning } : {}) }
  let res
  try {
    res = await o.run(model)
  } catch (e) {
    try { await sc.release({ env: o.env, engine: o.engine, key: r.key }) } catch { /* expirera au TTL */ }
    throw e
  }
  const launched = res.ok || (Number(res.tokens) || 0) > 0 || (Number(res.cost) || 0) > 0
  try {
    if (launched) {
      sc.settleSync({ env: o.env, engine: o.engine, key: r.key, actualUsd: Number(res.cost) || 0, model: res.model || model || null,
        // Tokens réels in / out (estimation apprise par modèle) et plus grosse requête (long contexte).
        ...(Number.isFinite(res.inputTokens) && Number.isFinite(res.outputTokens) && (res.inputTokens > 0 || res.outputTokens > 0) ? { inputTokens: res.inputTokens, outputTokens: res.outputTokens } : {}),
        ...(Number.isFinite(res.maxRequestInputTokens) ? { maxRequestInputTokens: res.maxRequestInputTokens } : {}) })
    }
    else await sc.release({ env: o.env, engine: o.engine, key: r.key })
  } catch { /* réservation expirée au TTL ; le coût reste dans budget-log */ }
  return { ...res, spendCap: { key: r.key, reservedUsd: r.amountUsd, settled: launched }, ...(spOut ? { superPower: spOut } : {}), ...(warning ? { superPowerWarning: warning } : {}) }
}

/** Fichier d'état du registre moteur du profil (`<CLAUDE_CONFIG_DIR>/coordinator/engine-registry-state.json`). */
function registryFile(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, 'coordinator', 'engine-registry-state.json') : undefined
}
function registryQuotas(env = process.env) {
  try { return require('./engine-registry.js').quotaSnapshot({ file: registryFile(env) }) } catch { return {} }
}

/**
 * E13 — exécution solo avec UNE bascule sur quota (SPEC-ROUTAGE-MOTEURS §5).
 * Le 1er moteur échoue sur quota/limite de débit ⇒ registre `quota_exhausted` (resetAt rapporté ou
 * TTL par défaut) ; sans `--engine` explicite, le même tour part sur l'autre moteur retenu par
 * `reselect` (mêmes règles que le routeur : `allow_enabled_engine_fallback`, jamais abonnement → API
 * sans `allow_usage_mode_fallback`). Jamais de 3e tentative. Tokens et coûts des deux tentatives cumulés.
 *
 * Revue v4 M4 — la bascule DANS la tentative n'a lieu que si le 1er moteur n'a
 * produit AUCUN événement outil (quota tombé avant tout travail) et que la tâche
 * n'est pas déclarée à effet de bord (`sideEffect`). Sinon : quota marqué, échec
 * `partial` avec consigne de reprise (git status) — jamais de rejeu de zéro qui
 * doublerait une migration ou des écritures.
 * @param {{first:object, hint?:string|null, sideEffect?:boolean, execute:(sel:object)=>Promise<object>,
 *          reselect:(fromEngine:string)=>object|null, markQuota:(signal:object)=>void, log:(msg:string)=>void}} o
 */
async function runSoloWithQuotaFallback(o) {
  const { detectQuota } = require('./engine-registry.js')
  const detect = (engine, r) => (r.ok ? null : detectQuota({ engine, text: `${r.error || ''}`, endReason: r.endReason || null }))
  const r1 = await o.execute(o.first)
  const q1 = detect(o.first.engine, r1)
  const base = { ...r1, engine: o.first.engine, sel: o.first, quota: q1, fallback: null }
  if (!q1) return base
  o.markQuota(q1)
  const resetLabel = q1.resetAt ? new Date(q1.resetAt).toISOString() : 'inconnu (TTL par défaut)'
  if (o.hint) return { ...base, error: `${r1.error} — ${q1.kind} sur « ${o.first.engine} » (reset ${resetLabel}) ; moteur explicite (--engine) : aucune bascule` }
  if ((Number(r1.toolEvents) || 0) > 0 || o.sideEffect === true) {
    const why = o.sideEffect === true ? 'tâche à effet de bord' : `${r1.toolEvents} action(s) déjà exécutée(s)`
    return {
      ...base, partial: true,
      error: `${r1.error} — ${q1.kind} sur « ${o.first.engine} » (reset ${resetLabel}) ; aucune bascule automatique (${why}) : le moteur a pu laisser le projet partiellement modifié — vérifier \`git status\` avant de relancer (--engine pour choisir le moteur)`,
    }
  }
  let next = null
  try { next = o.reselect(o.first.engine) } catch (e) { next = { engine: null, decision: { reason: e.message } } }
  if (!next || !next.engine || next.engine === o.first.engine) {
    return { ...base, error: `${r1.error} — ${q1.kind} sur « ${o.first.engine} » (reset ${resetLabel}) ; aucune bascule : ${(next && next.decision && next.decision.reason) || 'aucun autre moteur'}` }
  }
  o.log(`${q1.kind} sur « ${o.first.engine} » (reset ${resetLabel}) — bascule ${o.first.engine} → ${next.engine} (une seule)`)
  const r2 = await o.execute(next)
  const q2 = detect(next.engine, r2)
  if (q2) o.markQuota(q2)
  return {
    ...r2, tokens: (r1.tokens || 0) + (r2.tokens || 0), cost: (Number(r1.cost) || 0) + (Number(r2.cost) || 0),
    ...(r1.tokensSource === 'partial' || r2.tokensSource === 'partial' ? { tokensSource: 'partial' } : {}),
    engine: next.engine, sel: next, quota: q1,
    fallback: { from: o.first.engine, to: next.engine, kind: q1.kind, resetAt: q1.resetAt },
  }
}

/**
 * Lance l'agent en non interactif.
 * @param {{engine?:'claude_code'|'codex', bin:string, model?:string, agentPrompt?:string|null,
 *          prompt:string, cwd:string, env?:object, timeoutMs?:number, permissionMode?:string,
 *          sandbox?:string, codexPricing?:object|null, usageMode?:'subscription'|'api'}} o
 * @returns {Promise<{ok:boolean, summary:string, tokens:number, cost:number, error:string|null, usageSeen?:boolean}>}
 */
function executeSolo(o) {
  const engine = o.engine || 'claude_code'
  if (!o.bin || !fs.existsSync(o.bin) || !fs.statSync(o.bin).isFile()) {
    return Promise.resolve({ ok: false, summary: '', tokens: 0, cost: 0, error: `binaire ${engine === 'codex' ? 'codex' : 'claude'} introuvable : ${o.bin || '(non défini)'}` })
  }
  // B15 — le prompt n'est JAMAIS en argv (visible dans `ps`, borné par ARG_MAX,
  // fragile sous Windows) : Codex lit `-` = stdin, comme Claude en `-p`.
  let args
  try {
    args = engine === 'codex'
      ? buildCodexArgs({ model: o.model, cwd: o.cwd, sandbox: o.sandbox, usageMode: o.usageMode })
      : buildClaudeArgs({ model: o.model, agentPrompt: o.agentPrompt, permissionMode: o.permissionMode })
  } catch (e) {
    return Promise.resolve({ ok: false, summary: '', tokens: 0, cost: 0, error: e.message })
  }
  // Décision utilisateur du 22/10/2026 : toute installation/modification de skill par un agent
  // exige l'approbation de l'utilisateur. Codex : règles execpolicy `prompt` dans
  // $CODEX_HOME/rules (chargées au démarrage ; en `approval_policy="never"` une règle `prompt`
  // REFUSE la commande). Fail-closed : sans règles en place, Codex n'est pas lancé.
  if (engine === 'codex') {
    try {
      require('./skills-cli-guard.js').ensureCodexSkillsRules((o.env || process.env).CODEX_HOME)
    } catch (e) {
      return Promise.resolve({ ok: false, summary: '', tokens: 0, cost: 0, error: `Codex non lancé : garde d'approbation des skills indisponible (${e.message})` })
    }
  }
  const timeoutMs = o.timeoutMs || parseInt(process.env.ADA_SOLO_TIMEOUT_MS || '1800000', 10)

  const startedAtMs = Date.now()
  return new Promise(resolve => {
    let stdout = '', stderr = '', settled = false, stopReason = null
    // Lot 10 : point de lancement des moteurs — jamais les secrets d'authentification locale (env explicite ou hérité).
    const child = spawn(o.bin, args, { shell: false, cwd: o.cwd, env: withoutLocalAuthSecrets(o.env || process.env), stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { stopReason = `timeout (${timeoutMs}ms)`; child.kill('SIGKILL') }, timeoutMs)
    if (timer.unref) timer.unref()
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.stdin.on('error', () => {})
    child.on('error', err => {
      if (settled) return
      settled = true; clearTimeout(timer)
      resolve({ ok: false, summary: '', tokens: 0, cost: 0, error: `spawn échoué : ${err.message}` })
    })
    child.on('close', code => {
      if (settled) return
      settled = true; clearTimeout(timer)
      if (engine === 'codex') {
        // Vérif. réelle 2026-10-09 : usage RÉEL lu dans `turn.completed` (`--json`), coût via
        // la table Codex (engines.yaml `engines.codex.pricing`, sinon models.CODEX_PRICING).
        const p = parseCodexJson(stdout)
        const tail = p.summary || stdout.trim().split('\n').slice(-20).join('\n').slice(0, 2000)
        const codexHome = (o.env || process.env).CODEX_HOME
        // Défaut 4 — modèle réel : `-m` transmis, sinon celui que Codex a effectivement pris (rollout).
        const realModel = o.model || codexModelFromRollout(codexHome, p.threadId)
        // Mesure FINALE L3 (défaut 4) — sous-fils (sous-agents, forks) : leur usage n'est pas dans
        // la sortie `--json` ; lu dans les rollouts. Illisible ⇒ `partial`, jamais `reported` à tort.
        const sub = codexSubThreadUsage({ codexHome, threadId: p.threadId, sinceMs: startedAtMs, excludeThreadIds: p.usageThreadIds })
        const usage = { ...p }
        if (sub.found && sub.tokens > 0) {
          usage.inputTokens += sub.inputTokens; usage.cachedInputTokens += sub.cachedInputTokens; usage.outputTokens += sub.outputTokens
          usage.tokens = usage.inputTokens + usage.outputTokens
          usage.usageSeen = true
        }
        // Long contexte (> 272K) jugé sur la plus grosse REQUÊTE (rollouts), pas sur le cumul de la phase ;
        // information absente ⇒ cumul (prudent : surestimation possible, jamais sous-estimation).
        if (sub.found && typeof sub.maxRequestInputTokens === 'number') usage.maxRequestInputTokens = sub.maxRequestInputTokens
        const unseenThreads = p.threadIds.filter(t => t !== p.threadId && !p.usageThreadIds.includes(t) && !sub.subThreads.includes(t))
        const partial = (sub.found && !sub.complete) || unseenThreads.length > 0 || (!sub.found && p.spawnSignals > 0)
        const tokensSource = partial ? 'partial' : 'reported'
        const subInfo = { tokensSource, subThreads: sub.subThreads.length, ...(partial ? { tokensPartialReason: sub.reason || (unseenThreads.length ? `${unseenThreads.length} sous-fil(s) sans usage lisible` : 'sous-agent signalé, rollout introuvable') } : {}) }
        const cost = usage.usageSeen
          ? require('./models.js').priceCodexUsage(usage, realModel || null, o.codexPricing || null)
          : 0
        const tokenSplit = usage.usageSeen
          ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, ...(typeof usage.maxRequestInputTokens === 'number' ? { maxRequestInputTokens: usage.maxRequestInputTokens } : {}) }
          : {}
        resolve(code === 0 && !stopReason && !p.isError
          ? { ok: true, summary: tail || 'ok', tokens: usage.tokens, cost, error: null, usageSeen: usage.usageSeen, toolEvents: p.toolEvents, model: realModel || null, ...subInfo, ...tokenSplit }
          : { ok: false, summary: tail, tokens: usage.tokens, cost, error: stopReason || p.error || `codex exit ${code}: ${stderr.slice(0, 300)}`, usageSeen: usage.usageSeen, toolEvents: p.toolEvents, model: realModel || null, ...subInfo, ...tokenSplit })
        return
      }
      const p = parseStreamJson(stdout)
      if (code === 0 && !stopReason && p.resultSeen && !p.isError) {
        resolve({ ok: true, summary: p.summary || 'ok', tokens: p.tokens, cost: p.cost, error: null, toolEvents: p.toolEvents, model: p.model || o.model || null, inputTokens: p.inputTokens, outputTokens: p.outputTokens })
      } else {
        resolve({
          ok: false, summary: p.summary, tokens: p.tokens, cost: p.cost, toolEvents: p.toolEvents, model: p.model || o.model || null, inputTokens: p.inputTokens, outputTokens: p.outputTokens,
          error: stopReason || p.error || (p.resultSeen ? `claude exit ${code}: ${stderr.slice(0, 300)}` : 'claude terminé sans résultat'),
        })
      }
    })
    const input = engine === 'codex' && o.agentPrompt ? `${o.agentPrompt}\n\n---\n${o.prompt}` : o.prompt
    try { child.stdin.write(input); child.stdin.end() } catch { /* géré par close */ }
  })
}

module.exports = {
  pickSoloAgent, isValidAgent, loadAgentPrompt, delegationInstruction,
  parseStreamJson, parseCodexJson, LOCAL_AUTH_SECRET_ENV, withoutLocalAuthSecrets, buildClaudeArgs, buildCodexArgs, claudeEnv, CODEX_SANDBOXES, executeSolo, resolveSoloEngine, resolveCodexHome, codexEnv, apiSpendConsent, AGENT_RE,
  resolveApiKey, apiBudgetGate, prepareApiExecution, KEYCHAIN_SERVICE, API_KEY_ENV, CODEX_API_CONFIG,
  runSoloWithQuotaFallback, registryFile, registryQuotas, reserveSoloEngine, settleSoloEngine, routerStateFile, executeWithSpendCap, superPowerPrecheck,
  resolveSkillRefs, codexExecModel, isClaudeModel, codexModelFromRollout, expectsDeliverable, snapshotTree, changedFiles, NO_DELIVERABLE_AGENTS,
  // Mesure L3
  deliverableInMessage, describeChanges, ANALYSIS_PHASES, AUDIT_FEATURE_RE, SECURITY_AUDIT_RE,
  // Mesure FINALE L3
  parseCodexRollout, codexSubThreadUsage,
}
