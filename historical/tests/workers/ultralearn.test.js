'use strict'
/**
 * tests/workers/ultralearn.test.js — D28
 * Worker avec gateway SIMULÉ : aucun appel réel. Config dir jetable.
 */
const assert = require('assert')
const { test, describe, before, after, beforeEach } = require('node:test')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-ul-'))
process.env.CLAUDE_CONFIG_DIR = TMP
process.env.ADA_CONFIG_PATH = path.join(TMP, 'ada.json')
const WORKER = path.join(__dirname, '../../workers/ultralearn.js')
const { runGatewayAnalysis, buildAnalysisMessages } = require(WORKER)

after(() => fs.rmSync(TMP, { recursive: true, force: true }))

const entries = ['## [2026-10-01] décision A\nfix: erreur bug bug', '## patterns B\nsolution: use cache']
const terms = [{ term: 'cache', count: 3 }]

function fakeGateway(over = {}) {
  const calls = []
  return {
    calls,
    getAvailableProviders: () => ['anthropic'],
    complete: async (messages, opts) => {
      calls.push({ messages, opts })
      if (over.reject) throw Object.assign(new Error(over.reject.message), { code: over.reject.code })
      return { content: '- point 1', provider: 'anthropic', costUsd: 0.001, tokens: { input: 10, output: 5 } }
    },
  }
}

beforeEach(() => {
  fs.rmSync(path.join(TMP, 'logs'), { recursive: true, force: true })
  fs.rmSync(path.join(TMP, 'memory'), { recursive: true, force: true })
  fs.mkdirSync(path.join(TMP, 'memory', 'global'), { recursive: true })
  try { fs.rmSync(process.env.ADA_CONFIG_PATH) } catch {}
})

describe('D28 ultralearn — analyse LLM', () => {
  test('dryRun : retourne le prompt, 0 appel gateway, 0 état écrit', async () => {
    const gw = fakeGateway()
    const r = await runGatewayAnalysis(entries, terms, [], [], { dryRun: true, gateway: gw })
    assert.strictEqual(r.status, 'dry-run')
    assert.strictEqual(r.messages[0].role, 'user')
    assert.match(r.messages[0].content, /cache×3/)
    assert.strictEqual(gw.calls.length, 0)
    assert.ok(!fs.existsSync(path.join(TMP, 'logs', 'ultralearn-llm-state.json')))
  })

  test('appel via gateway avec purpose=ultralearn et source=worker:ultralearn', async () => {
    const gw = fakeGateway()
    const r = await runGatewayAnalysis(entries, terms, [], [], { gateway: gw })
    assert.strictEqual(r.status, 'done')
    assert.strictEqual(gw.calls.length, 1)
    assert.strictEqual(gw.calls[0].opts.purpose, 'ultralearn')
    assert.strictEqual(gw.calls[0].opts.source, 'worker:ultralearn')
    assert.match(fs.readFileSync(path.join(TMP, 'memory', 'global', 'insights.md'), 'utf8'), /Analyse LLM/)
  })

  test('cadence : 2e appel dans l\'intervalle → throttled, pas d\'appel', async () => {
    const gw = fakeGateway()
    const t0 = 1_000_000_000_000
    await runGatewayAnalysis(entries, terms, [], [], { gateway: gw, nowMs: t0, config: { llmIntervalMinutes: 60 } })
    const r2 = await runGatewayAnalysis(entries, terms, [], [], { gateway: gw, nowMs: t0 + 30 * 60_000, config: { llmIntervalMinutes: 60 } })
    assert.strictEqual(r2.status, 'throttled')
    const r3 = await runGatewayAnalysis(entries, terms, [], [], { gateway: gw, nowMs: t0 + 61 * 60_000, config: { llmIntervalMinutes: 60 } })
    assert.strictEqual(r3.status, 'done')
    assert.strictEqual(gw.calls.length, 2)
  })

  test('cadence lue depuis ~/.ada.json (ultralearn.llmIntervalMinutes)', async () => {
    fs.writeFileSync(process.env.ADA_CONFIG_PATH, JSON.stringify({ ultralearn: { llmIntervalMinutes: 0 } }))
    const gw = fakeGateway()
    await runGatewayAnalysis(entries, terms, [], [], { gateway: gw })
    await runGatewayAnalysis(entries, terms, [], [], { gateway: gw })
    assert.strictEqual(gw.calls.length, 2)
  })

  test('ultralearn.llm=false : désactivé, 0 appel', async () => {
    const gw = fakeGateway()
    const r = await runGatewayAnalysis(entries, terms, [], [], { gateway: gw, config: { llm: false } })
    assert.strictEqual(r.status, 'disabled')
    assert.strictEqual(gw.calls.length, 0)
  })

  test('refus de consentement : erreur loggée, pas de crash, pas d\'état de cadence', async () => {
    const gw = fakeGateway({ reject: { code: 'ApiSpendNotConsented', message: 'ApiSpendNotConsented: refusé' } })
    const r = await runGatewayAnalysis(entries, terms, [], [], { gateway: gw })
    assert.strictEqual(r.status, 'error')
    assert.strictEqual(r.code, 'ApiSpendNotConsented')
    assert.match(fs.readFileSync(path.join(TMP, 'logs', 'ultralearn.log'), 'utf8'), /ApiSpendNotConsented/)
    assert.ok(!fs.existsSync(path.join(TMP, 'logs', 'ultralearn-llm-state.json')))
  })

  test('D28 — les entrées viennent du ReasoningBank, plus de memory/global/*.md', () => {
    const { readLearningEntries } = require(WORKER)
    // Un fichier memory/global/decisions.md (ancien canal) est IGNORÉ.
    fs.writeFileSync(path.join(TMP, 'memory', 'global', 'decisions.md'), '## [2026-10-09] fuite\nsecret-client-xyz\n')
    // RM3 — bank.db RÉEL alimenté par l'API bank (aucun bank-state.json écrit à la main :
    // ce fichier n'est plus produit par bank.store et masquait le défaut).
    const bank = require('../../coordinator/bank.js')
    bank.store('backend', 'nestjs', 'success', 'module cache redis livré', {})
    bank.store('schema', 'db', 'failure', 'index manquant sur workspace_id', {})
    assert.ok(!fs.existsSync(path.join(TMP, 'coordinator', 'bank-state.json')))
    // Fenêtre de récence : une trajectoire ancienne (date non posable via store) est ajoutée à la lecture.
    const origRecent = bank.getRecent
    bank.getRecent = (n) => [...origRecent(n), { phase: 'old', agent: 'db', verdict: 'success', summary: 'trop ancien', ts: '2020-01-01T00:00:00Z' }]
    let r
    try { r = readLearningEntries() } finally { bank.getRecent = origRecent }
    const all = [...r.decisions, ...r.patterns, ...r.errors].join('\n')
    assert.doesNotMatch(all, /secret-client-xyz/)
    assert.doesNotMatch(all, /trop ancien/)
    assert.match(r.decisions.join('\n'), /module cache redis/)
    assert.match(r.errors.join('\n'), /erreur.*index manquant/)
  })

  test('D28 — le worker ne lit jamais memory/global (aucune référence de lecture)', () => {
    const src = fs.readFileSync(WORKER, 'utf8')
    assert.doesNotMatch(src, /extractRecentEntries\(join\(GLOBAL_DIR/)
  })

  test('CLI --dry-run : imprime le prompt JSON, aucun fichier insights écrit', () => {
    const r = spawnSync(process.execPath, [WORKER, 'proj', '--dry-run'], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: TMP, ADA_CONFIG_PATH: process.env.ADA_CONFIG_PATH, AI_DEV_PROJECT: '' },
      encoding: 'utf8',
    })
    assert.strictEqual(r.status, 0, r.stderr)
    const parsed = JSON.parse(r.stdout)
    assert.strictEqual(parsed[0].role, 'user')
    assert.ok(!fs.existsSync(path.join(TMP, 'memory', 'global', 'insights.md')))
  })

  test('buildAnalysisMessages est pur et borné', () => {
    const m = buildAnalysisMessages(entries, terms, ['a'], ['b'])
    assert.strictEqual(m.length, 1)
    assert.match(m[0].content, /À faire/)
  })
})
