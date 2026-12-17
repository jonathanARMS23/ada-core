#!/usr/bin/env node
'use strict'
/**
 * coordinator/provider-gateway.js — Multi-Provider LLM Gateway
 *
 * Abstraction unifiée pour Anthropic, OpenAI, DeepSeek et Ollama.
 * - Sélection par tier (1 cheap → 3 expensive)
 * - Circuit breaker : closed → open (3 failures/60s) → half-open (5min)
 * - Retry automatique (1x) avant comptage circuit breaker
 * - Timeout 10s par appel
 * - Embed : Ollama (free) → OpenAI text-embedding-3-small
 * - Aucune clé hardcodée : process.env[provider.envKey]
 * - Dépense API consentie : les providers payants (anthropic/openai/deepseek) exigent
 *   ADA_API_SPEND_OK=1 ou ~/.ada.json providers.allowApiSpend:true (sinon refus explicite)
 * - Garde budget (budget-guard.js) avant chaque appel payant + journal tokens/coût
 *   avec `source` et `purpose` après
 *
 * Usage :
 *   const { createGateway } = require('./provider-gateway')
 *   const gw = createGateway()
 *   const { content, tokens, provider, costUsd } = await gw.complete(messages, { tier: 2 })
 *   const vector = await gw.embed('text to embed')
 */

const https = require('https')
const http  = require('http')
const { join } = require('path')
const { existsSync, readFileSync } = require('fs')
const { TIER_MODELS, PRICING } = require('./models.js')
const ollamaClient = require('./ollama-client.js')

// Garde budget : chargée à la demande. Un échec de chargement n'est PAS avalé —
// il fait échouer l'appel payant (fail-closed).
let _budget = null
function budget() {
  if (!_budget) _budget = require('./budget-guard.js')
  return _budget
}

// ── Provider catalogue ────────────────────────────────────────────────────────

/** @type {Record<string, ProviderDef>} */
const PROVIDERS = {
  anthropic: {
    tier1: { model: TIER_MODELS[1], inputPrice: PRICING[TIER_MODELS[1]].input, outputPrice: PRICING[TIER_MODELS[1]].output },
    tier2: { model: TIER_MODELS[2], inputPrice: PRICING[TIER_MODELS[2]].input, outputPrice: PRICING[TIER_MODELS[2]].output },
    tier3: { model: TIER_MODELS[3], inputPrice: PRICING[TIER_MODELS[3]].input, outputPrice: PRICING[TIER_MODELS[3]].output },
    baseUrl: 'https://api.anthropic.com/v1',
    envKey: 'ANTHROPIC_API_KEY',
    embedModel: null,
  },
  openai: {
    tier1: { model: 'gpt-4o-mini', inputPrice: 0.15,  outputPrice: 0.60  },
    tier2: { model: 'gpt-4o',      inputPrice: 2.50,  outputPrice: 10.00 },
    tier3: { model: 'o3',          inputPrice: 10.00, outputPrice: 40.00 },
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    embedModel: 'text-embedding-3-small',
  },
  deepseek: {
    tier1: { model: 'deepseek-chat',     inputPrice: 0.27, outputPrice: 1.10 },
    tier2: { model: 'deepseek-chat',     inputPrice: 0.27, outputPrice: 1.10 },
    tier3: { model: 'deepseek-reasoner', inputPrice: 0.55, outputPrice: 2.19 },
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
    embedModel: null,
  },
  ollama: {
    tier1: { model: 'llama3.2:3b',  inputPrice: 0, outputPrice: 0 },
    tier2: { model: 'llama3.1:8b',  inputPrice: 0, outputPrice: 0 },
    tier3: { model: 'llama3.3:70b', inputPrice: 0, outputPrice: 0 },
    // C14 — endpoint résolu par le client Ollama UNIQUE (OLLAMA_HOST → OLLAMA_URL →
    // ~/.ada.json → défaut ; loopback seul sans ALLOW_REMOTE_OLLAMA), à chaque accès.
    get baseUrl() { return ollamaClient.resolveOllamaUrl() },
    envKey: null,
    embedModel: process.env.EMBED_MODEL || 'nomic-embed-text',
  },
}

// Default priority order when no user preference
const DEFAULT_ORDER = ['anthropic', 'openai', 'deepseek', 'ollama']

// ── Circuit breaker constants ─────────────────────────────────────────────────

const CB_WINDOW_MS     = 60_000  // 60s sliding window
const CB_THRESHOLD     = 3       // failures in window to open
const CB_HALF_OPEN_MS  = 5 * 60_000  // 5min before half-open probe

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Load ~/.ada.json providers config (best-effort, never throws).
 * @returns {{ preferred?: string[], disabled?: string[], preferCheap?: boolean }}
 */
function loadAdaConfig() {
  try {
    const adaJson = process.env.ADA_CONFIG_PATH || join(process.env.HOME || '', '.ada.json')
    if (!existsSync(adaJson)) return {}
    const raw = readFileSync(adaJson, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed.providers || {}
  } catch {
    return {}
  }
}

/**
 * Simple JSON-over-HTTPS/HTTP POST with timeout.
 * @param {string} fullUrl
 * @param {object} headers
 * @param {object} body
 * @param {number} timeoutMs
 * @returns {Promise<object>}
 */
function jsonPost(fullUrl, headers, body, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const url = new URL(fullUrl)
    const isHttps = url.protocol === 'https:'
    const lib = isHttps ? https : http
    const payload = JSON.stringify(body)

    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      },
    }

    const req = lib.request(options, (res) => {
      const chunks = []
      res.on('data', (d) => chunks.push(d))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          const json = JSON.parse(text)
          if (res.statusCode >= 400) {
            const err = new Error(`HTTP ${res.statusCode}: ${json.error?.message || text}`)
            err.statusCode = res.statusCode
            err.body = json
            return reject(err)
          }
          resolve(json)
        } catch {
          reject(new Error(`Non-JSON response (${res.statusCode}): ${text.slice(0, 200)}`))
        }
      })
    })

    const timer = setTimeout(() => {
      req.destroy()
      reject(new Error(`Timeout after ${timeoutMs}ms`))
    }, timeoutMs)

    req.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })

    req.on('close', () => clearTimeout(timer))
    req.write(payload)
    req.end()
  })
}

/**
 * Estimate cost in USD for given tokens and provider tier config.
 * Uses 1M-token pricing.
 */
function estimateCost(inputTokens, outputTokens, tierConfig) {
  return (
    (inputTokens  / 1_000_000) * tierConfig.inputPrice +
    (outputTokens / 1_000_000) * tierConfig.outputPrice
  )
}

// ── Provider-specific call adapters ──────────────────────────────────────────

/**
 * Call Anthropic Messages API.
 * @param {string} model
 * @param {object[]} messages
 * @param {string} apiKey
 * @returns {Promise<{ content: string, inputTokens: number, outputTokens: number }>}
 */
async function callAnthropic(model, messages, apiKey, baseUrl = 'https://api.anthropic.com/v1') {
  // Prompt cache optimizer — graceful no-op si module absent
  let optimized = messages
  let pco = null
  try {
    pco = require('./prompt-cache-optimizer')
    optimized = pco.optimizeMessages(messages)
  } catch {}

  const data = await jsonPost(
    `${baseUrl}/messages`,
    {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      // Prompt caching est GA : l'en-tête obsolète `anthropic-beta: prompt-caching-2024-07-31`
      // est retiré ; `cache_control` dans le corps suffit.
    },
    {
      model,
      max_tokens: 4096,
      messages: optimized,
    },
  )
  const content = data.content?.[0]?.text || ''

  // Tracker les économies cache depuis usage (cache_read_input_tokens, cache_creation_input_tokens)
  if (pco && data.usage) {
    try {
      pco.trackCacheMetrics({
        'anthropic-cache-read-input-tokens':     String(data.usage.cache_read_input_tokens    || 0),
        'anthropic-cache-creation-input-tokens': String(data.usage.cache_creation_input_tokens || 0),
      })
    } catch {}
  }

  return {
    content,
    inputTokens:  data.usage?.input_tokens  || 0,
    outputTokens: data.usage?.output_tokens || 0,
  }
}

/**
 * Call OpenAI-compatible Chat Completions API (OpenAI, DeepSeek).
 * @param {string} baseUrl
 * @param {string} model
 * @param {object[]} messages
 * @param {string} apiKey
 * @returns {Promise<{ content: string, inputTokens: number, outputTokens: number }>}
 */
async function callOpenAICompat(baseUrl, model, messages, apiKey) {
  const data = await jsonPost(
    `${baseUrl}/chat/completions`,
    { Authorization: `Bearer ${apiKey}` },
    { model, messages },
  )
  const content = data.choices?.[0]?.message?.content || ''
  return {
    content,
    inputTokens:  data.usage?.prompt_tokens     || 0,
    outputTokens: data.usage?.completion_tokens || 0,
  }
}

/**
 * Call Ollama generate API.
 * @param {string} baseUrl
 * @param {string} model
 * @param {object[]} messages
 * @returns {Promise<{ content: string, inputTokens: number, outputTokens: number }>}
 */
async function callOllama(baseUrl, model, messages) {
  const data = await ollamaClient.postJson(baseUrl, '/api/chat', { model, messages, stream: false }, { timeout: 120_000 })
  const content = data.message?.content || ''
  return {
    content,
    inputTokens:  data.prompt_eval_count || 0,
    outputTokens: data.eval_count        || 0,
  }
}

/**
 * Dispatch a completion call to the right adapter.
 */
async function dispatchComplete(providerName, providerDef, tierConfig, messages, baseUrl = providerDef.baseUrl) {
  const apiKey = providerDef.envKey ? process.env[providerDef.envKey] : null

  switch (providerName) {
    case 'anthropic':
      return callAnthropic(tierConfig.model, messages, apiKey, baseUrl)

    case 'openai':
    case 'deepseek':
      return callOpenAICompat(baseUrl, tierConfig.model, messages, apiKey)

    case 'ollama':
      return callOllama(baseUrl, tierConfig.model, messages)

    default:
      throw new Error(`Unknown provider: ${providerName}`)
  }
}

/**
 * Embed via Ollama (client unique ollama-client.js).
 */
async function embedOllama(baseUrl, model, text) {
  // C14 — même client que bank.js : /api/embed (Ollama ≥ 0.2) puis repli /api/embeddings.
  return ollamaClient.embed(text, { url: baseUrl, model, timeout: 10_000 })
}

/**
 * Embed via OpenAI /v1/embeddings.
 */
async function embedOpenAI(apiKey, model, text, baseUrl = 'https://api.openai.com/v1') {
  const data = await jsonPost(
    `${baseUrl.replace(/\/$/, '')}/embeddings`,
    { Authorization: `Bearer ${apiKey}` },
    { model, input: text },
  )
  const vec = data.data?.[0]?.embedding
  if (!Array.isArray(vec)) throw new Error('OpenAI embed: no embedding in response')
  const tokens = typeof data.usage?.prompt_tokens === 'number' ? data.usage.prompt_tokens : Math.ceil(String(text).length / 4)
  return { vec, tokens }
}

// Tarif text-embedding-3-small : 0,02 $ / 1M tokens (entrée seule).
const OPENAI_EMBED_USD_PER_MTOK = 0.02

// ── Circuit Breaker ───────────────────────────────────────────────────────────

/**
 * @typedef {'closed'|'open'|'half-open'} CBState
 * @typedef {{ state: CBState, failures: number[], openedAt: number|null }} CBEntry
 */

/** @param {Map<string, CBEntry>} cbMap */
function makeCB(cbMap) {
  function getEntry(name) {
    if (!cbMap.has(name)) cbMap.set(name, { state: 'closed', failures: [], openedAt: null })
    return cbMap.get(name)
  }

  function getState(name) {
    const e = getEntry(name)
    if (e.state === 'open') {
      if (Date.now() - e.openedAt >= CB_HALF_OPEN_MS) {
        e.state = 'half-open'
      }
    }
    return e.state
  }

  function recordSuccess(name) {
    const e = getEntry(name)
    e.state    = 'closed'
    e.failures = []
    e.openedAt = null
  }

  function recordFailure(name) {
    const e = getEntry(name)
    const now = Date.now()
    e.failures = e.failures.filter(t => now - t < CB_WINDOW_MS)
    e.failures.push(now)
    if (e.failures.length >= CB_THRESHOLD) {
      e.state    = 'open'
      e.openedAt = now
    }
  }

  return { getState, recordSuccess, recordFailure }
}

// ── createGateway ─────────────────────────────────────────────────────────────

/**
 * @typedef {object} CompleteOptions
 * @property {1|2|3} [tier]          - Model tier (default 2)
 * @property {boolean} [preferCheap] - Sort by inputPrice ascending
 * @property {number}  [maxCostUsd]  - Max estimated cost at 2000 tokens
 */

/**
 * @typedef {object} CompleteResult
 * @property {string}   content
 * @property {{ input: number, output: number }} tokens
 * @property {string}   provider
 * @property {number}   costUsd
 */

/**
 * Creates a gateway instance.
 * @param {object} [config]
 * @param {string[]} [config.preferred]   - Ordered provider names
 * @param {string[]} [config.disabled]    - Disabled provider names
 * @param {boolean}  [config.preferCheap] - Global prefer-cheap flag
 * @returns {GatewayInstance}
 */
function createGateway(config = {}) {
  // Merge config: explicit arg > ~/.ada.json > defaults
  const adaCfg    = loadAdaConfig()
  const preferred = config.preferred  || adaCfg.preferred  || DEFAULT_ORDER
  const disabled  = config.disabled   || adaCfg.disabled   || []
  const gPreferCheap = config.preferCheap ?? adaCfg.preferCheap ?? false
  // Consentement de dépense API : config explicite > ~/.ada.json > env (évalué à la création).
  const allowApiSpend = config.allowApiSpend ?? adaCfg.allowApiSpend ?? (process.env.ADA_API_SPEND_OK === '1')
  const baseUrls = config.baseUrls || {}
  const baseUrlOf = (name) => baseUrls[name] || PROVIDERS[name].baseUrl
  const isPaid = (name) => !!PROVIDERS[name]?.envKey

  /** @type {Map<string, CBEntry>} */
  const cbMap = new Map()
  const cb    = makeCB(cbMap)

  /**
   * Check if a provider has an API key (or doesn't need one).
   */
  function hasCredential(name) {
    const def = PROVIDERS[name]
    if (!def) return false
    if (!def.envKey) return true                 // Ollama — no key needed
    return !!process.env[def.envKey]
  }

  /**
   * Returns provider names that are active (not disabled, have creds, circuit not open).
   * @returns {string[]}
   */
  function getAvailableProviders() {
    return preferred.filter(name => {
      if (!PROVIDERS[name])          return false
      if (disabled.includes(name))   return false
      if (!hasCredential(name))      return false
      const state = cb.getState(name)
      return state === 'closed' || state === 'half-open'
    })
  }

  /**
   * Select and sort candidates for a completion call.
   * @param {CompleteOptions} opts
   * @returns {Array<{ name: string, tierConfig: object, def: object }>}
   */
  function selectCandidates(opts = {}) {
    const tier     = opts.tier       || 2
    const cheap    = opts.preferCheap ?? gPreferCheap
    const maxCost  = opts.maxCostUsd

    const available = getAvailableProviders()

    let candidates = available.map(name => {
      const def        = PROVIDERS[name]
      const tierKey    = `tier${tier}`
      const tierConfig = def[tierKey]
      return { name, tierConfig, def }
    })

    // Filter by maxCostUsd (estimate at 2000 tokens)
    if (maxCost !== undefined) {
      candidates = candidates.filter(({ tierConfig }) => {
        const est = estimateCost(2000, 500, tierConfig)
        return est <= maxCost
      })
    }

    // Sort: cheap first, or by preferred order
    if (cheap) {
      candidates.sort((a, b) => a.tierConfig.inputPrice - b.tierConfig.inputPrice)
    }

    return candidates
  }

  /**
   * Attempt one provider call with 1 automatic retry.
   * Records circuit breaker outcomes.
   */
  async function tryProvider(name, def, tierConfig, messages) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await dispatchComplete(name, def, tierConfig, messages, baseUrlOf(name))
        cb.recordSuccess(name)
        return result
      } catch (err) {
        if (attempt === 0) continue  // one silent retry
        // Second failure → record to circuit breaker
        cb.recordFailure(name)
        throw err
      }
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Garde budget commune (complete ET embed) : plafonds run / jour / session.
   * @param {string} name @param {string} runId @param {string} purpose
   */
  function guardBudget(name, runId, purpose) {
    const bg  = budget()
    const cfg = bg.loadBudgetConfig()
    const cumul = bg._paths.readEntries('budget-log', 2)
      .reduce((sum, e) => (e && e.runId === runId && typeof e.amount === 'number' ? sum + e.amount : sum), 0)
    const sid = bg.currentSessionId()
    const verdict = bg.checkBudget(runId, 0, cumul, cfg, {
      todayCost: bg.getDailyCost(),
      sessionCost: sid ? bg.getSessionCost(sid) : 0,
    })
    if (verdict.action === 'stop' || verdict.action === 'downgrade_tier') {
      const err = new Error(`BudgetExceeded: ${verdict.message} — appel ${name} refusé (purpose=${purpose})`)
      err.code = 'BudgetExceeded'
      throw err
    }
    if (verdict.action === 'warn' && verdict.message) {
      try { process.stderr.write(`[provider-gateway] ${verdict.message}\n`) } catch {}
    }
  }

  /**
   * Run a completion against the best available provider.
   * @param {object[]} messages - Array of { role, content }
   * @param {CompleteOptions} [opts]
   * @returns {Promise<CompleteResult>}
   */
  async function complete(messages, opts = {}) {
    const source  = opts.source  || 'gateway'
    const purpose = opts.purpose || 'unspecified'
    const runId   = opts.runId   || `gateway:${purpose}`

    let candidates = selectCandidates(opts)

    if (candidates.length === 0) {
      const err = new Error('AllProvidersUnavailable: no provider could handle this request')
      err.code = 'AllProvidersUnavailable'
      throw err
    }

    // ── Consentement : aucun appel payant sans opt-in explicite ────────────────
    let notice = null
    if (!allowApiSpend) {
      const refused = candidates.filter(c => isPaid(c.name)).map(c => c.name)
      candidates = candidates.filter(c => !isPaid(c.name))
      if (refused.length && candidates.length === 0) {
        const err = new Error(
          `ApiSpendNotConsented: appel payant refusé (${refused.join(', ')}) — purpose=${purpose}. ` +
          `Activer explicitement avec ADA_API_SPEND_OK=1 ou ~/.ada.json providers.allowApiSpend=true.`,
        )
        err.code = 'ApiSpendNotConsented'
        err.providers = refused
        throw err
      }
      if (refused.length) {
        // Repli sur un provider gratuit/local : jamais silencieux.
        notice = `providers payants ignorés faute de consentement (${refused.join(', ')}) — repli sur ${candidates.map(c => c.name).join(', ')}`
        try { process.stderr.write(`[provider-gateway] ${notice}\n`) } catch {}
      }
    }

    const errors = []
    for (const { name, tierConfig, def } of candidates) {
      const state = cb.getState(name)
      if (state === 'open') continue  // re-check (half-open transitions happen in getState)

      // ── Garde budget (providers payants uniquement) ──────────────────────────
      if (isPaid(name)) guardBudget(name, runId, purpose)

      try {
        const raw = await tryProvider(name, def, tierConfig, messages)
        const costUsd = estimateCost(raw.inputTokens, raw.outputTokens, tierConfig)

        // Journal : tout appel payant est tracé (tokens, coût, source, purpose).
        if (isPaid(name)) {
          try {
            budget().recordCost(runId, costUsd, tierConfig.model, {
              source, purpose, provider: name,
              tokens: { input: raw.inputTokens, output: raw.outputTokens },
            })
          } catch (e) {
            try { process.stderr.write(`[provider-gateway] journal coût échoué: ${e.message}\n`) } catch {}
          }
        }

        return {
          content:  raw.content,
          tokens:   { input: raw.inputTokens, output: raw.outputTokens },
          provider: name,
          model:    tierConfig.model,
          costUsd,
          source,
          purpose,
          ...(notice ? { notice } : {}),
        }
      } catch (err) {
        errors.push(`${name}: ${err.message}`)
        // Continue to next candidate
      }
    }

    const err = new Error(
      `AllProvidersUnavailable: all providers failed — ${errors.join(' | ')}`,
    )
    err.code   = 'AllProvidersUnavailable'
    err.errors = errors
    throw err
  }

  /**
   * Embed text using Ollama (preferred, free) or OpenAI fallback.
   * M1 : le repli OpenAI (payant, le texte quitte le poste) suit les MÊMES gardes que
   * complete() — consentement explicite, garde budget, journal budget-log.
   * @param {string} text
   * @param {{ runId?: string, source?: string, purpose?: string }} [opts]
   * @returns {Promise<number[]>}
   */
  async function embed(text, opts = {}) {
    const source  = opts.source  || 'gateway'
    const purpose = opts.purpose || 'embed'
    const runId   = opts.runId   || `gateway:${purpose}`
    // Try Ollama first (free, local)
    if (!disabled.includes('ollama')) {
      const state = cb.getState('ollama')
      if (state !== 'open') {
        try {
          const ollamaDef = PROVIDERS.ollama
          const vec = await embedOllama(baseUrlOf('ollama'), ollamaDef.embedModel, text)
          cb.recordSuccess('ollama')
          return vec
        } catch {
          cb.recordFailure('ollama')
          // Fall through to OpenAI
        }
      }
    }

    // Fallback: OpenAI text-embedding-3-small — payant : consentement + budget + journal
    if (!disabled.includes('openai') && hasCredential('openai')) {
      if (!allowApiSpend) {
        const err = new Error(
          `ApiSpendNotConsented: embedding OpenAI refusé (Ollama indisponible) — purpose=${purpose}. ` +
          `Activer explicitement avec ADA_API_SPEND_OK=1 ou ~/.ada.json providers.allowApiSpend=true.`,
        )
        err.code = 'ApiSpendNotConsented'
        err.providers = ['openai']
        throw err
      }
      const state = cb.getState('openai')
      if (state !== 'open') {
        guardBudget('openai', runId, purpose)
        try {
          const { vec, tokens } = await embedOpenAI(
            process.env[PROVIDERS.openai.envKey],
            PROVIDERS.openai.embedModel,
            text,
            baseUrlOf('openai'),
          )
          cb.recordSuccess('openai')
          try {
            budget().recordCost(runId, (tokens / 1e6) * OPENAI_EMBED_USD_PER_MTOK, PROVIDERS.openai.embedModel, {
              source, purpose, provider: 'openai', tokens: { input: tokens, output: 0 },
            })
          } catch (e) {
            try { process.stderr.write(`[provider-gateway] journal coût embed échoué: ${e.message}\n`) } catch {}
          }
          return vec
        } catch {
          cb.recordFailure('openai')
        }
      }
    }

    const err = new Error('AllProvidersUnavailable: no embed provider available (tried Ollama, OpenAI)')
    err.code = 'AllProvidersUnavailable'
    throw err
  }

  /**
   * Current circuit breaker state for a provider.
   * @param {string} providerName
   * @returns {CBState}
   */
  function getCircuitState(providerName) {
    return cb.getState(providerName)
  }

  return { complete, embed, getAvailableProviders, getCircuitState }
}

// ── CLI (thin wrapper for quick testing) ─────────────────────────────────────

if (require.main === module) {
  const [,, cmd, ...args] = process.argv

  async function main() {
    const gw = createGateway()

    if (cmd === 'providers') {
      console.log('Available:', gw.getAvailableProviders().join(', '))
      return
    }

    if (cmd === 'complete') {
      const userMsg = args.join(' ') || 'Hello, say hi briefly.'
      const result  = await gw.complete([{ role: 'user', content: userMsg }], { tier: 1, source: 'cli', purpose: 'cli-test' })
      console.log(`[${result.provider}/${result.model}] $${result.costUsd.toFixed(6)}`)
      console.log(result.content)
      return
    }

    if (cmd === 'embed') {
      const text = args.join(' ') || 'test embedding'
      const vec  = await gw.embed(text)
      console.log(`Vector length: ${vec.length}, first 4: ${vec.slice(0, 4).map(v => v.toFixed(4)).join(', ')}`)
      return
    }

    console.error('Usage: node provider-gateway.js <providers|complete [text]|embed [text]>')
    process.exit(1)
  }

  main().catch(err => { console.error(err.message); process.exit(1) })
}

// ── Exports ───────────────────────────────────────────────────────────────────

/**
 * H07 — `ada provider test <name>` / RPC `provider.test` : vérifie un provider.
 *
 * Contrôles TOUJOURS gratuits (`checks`) :
 *   - key      : variable d'environnement de la clé présente (sans objet pour Ollama) ;
 *   - endpoint : l'endpoint répond en HTTP (toute réponse, même 401/404, prouve qu'il
 *                est joignable ; GET sans clé ni corps → jamais facturé).
 * Appel réel minimal (tier 1, 1 message — ou embedding pour Ollama/--embed) UNIQUEMENT
 * si le consentement de dépense est donné (ADA_API_SPEND_OK=1 ou providers.allowApiSpend) ;
 * Ollama (local, gratuit) est toujours appelé. Mêmes gardes budget + journal que le gateway.
 *
 * Codes : ok (appel réel réussi) · config-ok (contrôles verts, appel non consenti) ·
 *         no-key · unreachable · unknown · no-embed · error.
 * @param {string} name
 * @param {{ baseUrl?: string, embed?: boolean, allowApiSpend?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: boolean, code: string, message: string, provider: string, checks: Array<{name:string, ok:boolean, detail:string}>, spent: boolean, model?: string, costUsd?: number, latencyMs?: number, sample?: string }>}
 */
async function testProvider(name, opts = {}) {
  const def = PROVIDERS[name]
  if (!def) return { ok: false, code: 'unknown', provider: name, checks: [], spent: false, message: `provider inconnu : ${name} (attendu : ${Object.keys(PROVIDERS).join(' | ')})` }
  const checks = []
  const paid = !!def.envKey

  if (paid) {
    const has = !!process.env[def.envKey]
    checks.push({ name: 'key', ok: has, detail: has ? `${def.envKey} définie` : `${def.envKey} absente` })
    if (!has) {
      // Clé absente : aucun trafic réseau (l'endpoint n'est pas sondé).
      checks.push({ name: 'endpoint', ok: false, detail: 'non vérifié (clé absente)' })
      return { ok: false, code: 'no-key', provider: name, checks, spent: false, message: `${def.envKey} absente — aucun appel effectué. Exporte la clé puis relance (appel réel opt-in : ADA_API_SPEND_OK=1).` }
    }
  }
  let base
  try { base = opts.baseUrl || def.baseUrl } catch (e) { base = null; checks.push({ name: 'endpoint', ok: false, detail: e.message }) }
  if (base) {
    const probeUrl = name === 'ollama' ? `${base}/api/tags` : base
    const r = await probeEndpoint(probeUrl, opts.timeoutMs || 3000)
    checks.push({ name: 'endpoint', ok: r.ok, detail: r.ok ? `${probeUrl} joignable (HTTP ${r.status})` : `${probeUrl} injoignable (${r.error})` })
  }

  const fail = (code, message, extra = {}) => ({ ok: false, code, provider: name, checks, spent: false, message, ...extra })
  if (!checks.find(c => c.name === 'endpoint')?.ok) return fail('unreachable', `endpoint injoignable — ${checks.find(c => c.name === 'endpoint')?.detail}`)

  const consent = opts.allowApiSpend ?? loadAdaConfig().allowApiSpend ?? (process.env.ADA_API_SPEND_OK === '1')
  if (paid && !consent) {
    return { ok: true, code: 'config-ok', provider: name, checks, spent: false,
      message: 'configuration valide (clé + endpoint) — appel réel non effectué ; ADA_API_SPEND_OK=1 pour un appel minimal payant' }
  }

  const others = Object.keys(PROVIDERS).filter(n => n !== name)
  const gw = createGateway({
    preferred: [name], disabled: others, allowApiSpend: !!consent,
    ...(opts.baseUrl ? { baseUrls: { [name]: opts.baseUrl } } : {}),
  })
  const t0 = Date.now()
  try {
    if (opts.embed || name === 'ollama') {
      if (name !== 'ollama' && name !== 'openai') return fail('no-embed', `${name} n'expose pas d'embedding dans ADA`)
      // embed() tente Ollama d'abord : pour openai, Ollama est dans `disabled` → OpenAI direct.
      const vec = await gw.embed('ada provider test', { source: 'cli', purpose: 'provider-test' })
      checks.push({ name: 'call', ok: true, detail: `embedding ${vec.length} dimensions` })
      return { ok: true, code: 'ok', provider: name, checks, spent: paid, model: def.embedModel, latencyMs: Date.now() - t0, message: `embedding ${vec.length} dimensions` }
    }
    const r = await gw.complete([{ role: 'user', content: 'Reply with the single word: ok' }], { tier: 1, source: 'cli', purpose: 'provider-test' })
    checks.push({ name: 'call', ok: true, detail: `${r.model} a répondu` })
    return { ok: true, code: 'ok', provider: r.provider, checks, spent: paid, model: r.model, costUsd: r.costUsd, latencyMs: Date.now() - t0, sample: String(r.content || '').slice(0, 80), message: 'appel réel réussi' }
  } catch (e) {
    checks.push({ name: 'call', ok: false, detail: e.message })
    return fail(e.code || 'error', e.message, { latencyMs: Date.now() - t0 })
  }
}

/** GET sans authentification ni corps : une réponse HTTP quelconque = joignable. */
function probeEndpoint(url, timeoutMs) {
  return new Promise(resolve => {
    let u
    try { u = new URL(url) } catch { return resolve({ ok: false, error: 'URL invalide' }) }
    const lib = u.protocol === 'https:' ? https : http
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    const req = lib.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'GET' }, res => {
      res.resume(); finish({ ok: true, status: res.statusCode })
    })
    req.setTimeout(timeoutMs, () => { req.destroy(); finish({ ok: false, error: 'timeout' }) })
    req.on('error', e => finish({ ok: false, error: e.code || e.message }))
    req.end()
  })
}

module.exports = { createGateway, PROVIDERS, testProvider }
