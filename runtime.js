'use strict'

const { randomUUID } = require('node:crypto')
const { mkdirSync } = require('node:fs')
const { join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { DatabaseSync } = require('node:sqlite')

const { invokeOpenai, openaiKey } = require('./openai.js')

const CORE_VERSION = require('./package.json').version
const OPENAI_MODE = 'solo-openai-v1'
const MODE = 'solo-preview-v1'
const isSoloRun = id => typeof id === 'string' && /^solo-(?:preview|openai)-[a-f0-9-]{36}$/.test(id)

class SoloError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// The only simulated effect is stored in the same transaction as checkpoint 2.
// A resumed runner can repeat the wait for a checkpoint, never the committed effect.
function openRuntime(directory, { provider = invokeOpenai, readKey = openaiKey } = {}) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, 'runs.sqlite'))
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS solo_runs (
        id TEXT PRIMARY KEY,
        instruction TEXT NOT NULL,
        workspace_id TEXT,
        status TEXT NOT NULL,
        checkpoint INTEGER NOT NULL DEFAULT 0,
        effect_count INTEGER NOT NULL DEFAULT 0 CHECK (effect_count BETWEEN 0 AND 1),
        result TEXT
      );
      CREATE TABLE IF NOT EXISTS solo_openai_runs (
        id TEXT PRIMARY KEY,
        instruction TEXT NOT NULL,
        workspace_id TEXT,
        status TEXT NOT NULL,
        result TEXT,
        response_id TEXT
      );
    `)
  } catch (error) {
    db.close()
    throw error
  }
  const select = db.prepare('SELECT * FROM solo_runs WHERE id = ?')
  const insert = db.prepare("INSERT INTO solo_runs (id, instruction, workspace_id, status) VALUES (?, ?, ?, 'running')")
  const advance = db.prepare(`
    UPDATE solo_runs SET checkpoint = checkpoint + 1,
      effect_count = effect_count + CASE WHEN checkpoint = 1 THEN 1 ELSE 0 END,
      result = CASE WHEN checkpoint = 1 THEN 'Exécution solo simulée.' ELSE result END,
      status = CASE WHEN checkpoint = 2 THEN 'completed' ELSE status END
    WHERE id = ? AND status = 'running' AND checkpoint = ?
  `)
  const stop = db.prepare("UPDATE solo_runs SET status = 'cancelled' WHERE id = ? AND status = 'running'")

  const providerSelect = db.prepare('SELECT * FROM solo_openai_runs WHERE id = ?')
  const providerInsert = db.prepare("INSERT INTO solo_openai_runs (id, instruction, workspace_id, status) VALUES (?, ?, ?, 'ready')")
  const claim = db.prepare("UPDATE solo_openai_runs SET status = 'in_flight' WHERE id = ? AND status = 'ready'")
  const finish = db.prepare("UPDATE solo_openai_runs SET status = ?, result = ?, response_id = ? WHERE id = ? AND status = 'in_flight'")
  const providerStop = db.prepare(`
    UPDATE solo_openai_runs SET status = CASE WHEN status = 'ready' THEN 'cancelled' ELSE 'uncertain' END
    WHERE id = ? AND status IN ('ready', 'in_flight')
  `)
  const isOpenai = id => id.startsWith('solo-openai-')

  function get(runId) {
    const real = isSoloRun(runId) && isOpenai(runId)
    const row = isSoloRun(runId) ? (real ? providerSelect : select).get(runId) : undefined
    if (!row) throw new SoloError('RUN_NOT_FOUND', 'Run solo introuvable.')
    if (real) {
      const { id, instruction, workspace_id: workspaceId, status, result, response_id: responseId } = row
      const unresolved = status === 'in_flight' || status === 'uncertain'
      return { coreVersion: CORE_VERSION, runId: id, instruction, workspaceId, status, result, responseId,
        phases: { solo: { status: unresolved ? 'needs_decision' : status, summary: result } } }
    }
    const { id, instruction, workspace_id: workspaceId, status, checkpoint, effect_count: effectCount, result } = row
    return { coreVersion: CORE_VERSION, runId: id, instruction, workspaceId, status, checkpoint, effectCount, result,
      phases: { solo: { status, summary: result } } }
  }

  function submit({ mode, instruction, workspaceId = null, allowNetwork = false }) {
    if (![MODE, OPENAI_MODE].includes(mode) || typeof instruction !== 'string' || instruction.trim().length < 3 || instruction.length > 2000) {
      throw new SoloError('INVALID_SOLO_REQUEST', 'Demande de simulation solo invalide.')
    }
    if (mode === OPENAI_MODE) {
      if (allowNetwork !== true) throw new SoloError('NETWORK_DENIED', 'Autorisez explicitement l’envoi du texte à OpenAI, sans joindre de projet.')
      if (!readKey()) throw new SoloError('OPENAI_KEY_REQUIRED', 'OPENAI_API_KEY est requise.')
      const runId = 'solo-openai-' + randomUUID()
      providerInsert.run(runId, instruction, workspaceId)
      return { coreVersion: CORE_VERSION, runId, pipeline: 'solo', strategy: 'solo', decidedBy: 'explicit', rationale: 'OpenAI texte' }
    }
    const runId = 'solo-preview-' + randomUUID()
    insert.run(runId, instruction, workspaceId)
    return { coreVersion: CORE_VERSION, runId, pipeline: 'solo', strategy: 'solo', decidedBy: 'explicit', rationale: 'Simulation solo v1' }
  }

  async function resume(runId, { onProgress = () => {} } = {}) {
    const initial = get(runId)
    if (isOpenai(runId)) {
      if (initial.status === 'completed' || initial.status === 'cancelled') return initial
      if (initial.status !== 'ready') throw new SoloError('OUTCOME_UNCERTAIN', 'Envoi déjà journalisé. Aucun nouvel appel ne sera effectué.')
      const key = readKey()
      if (!key) throw new SoloError('OPENAI_KEY_REQUIRED', 'OPENAI_API_KEY est requise.')
      if (claim.run(runId).changes !== 1) {
        const current = get(runId)
        if (current.status === 'completed' || current.status === 'cancelled') return current
        throw new SoloError('OUTCOME_UNCERTAIN', 'Envoi déjà journalisé. Aucun nouvel appel ne sera effectué.')
      }
      onProgress(get(runId))
      let result
      try { result = await provider(initial.instruction, key) } catch { result = null }
      const completed = result?.outcome === 'completed' && typeof result.text === 'string' && typeof result.responseId === 'string'
      finish.run(completed ? 'completed' : 'uncertain', completed ? result.text : null, completed ? result.responseId : null, runId)
      const final = get(runId)
      onProgress(final)
      if (final.status === 'uncertain') throw new SoloError('OUTCOME_UNCERTAIN', 'Réponse non confirmée. Aucun nouvel appel ne sera effectué.')
      return final
    }
    const delayMs = Number(process.env.ADA_SOLO_STEP_MS ?? 400)
    if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 10000) throw new SoloError('INVALID_DELAY', 'ADA_SOLO_STEP_MS invalide.')
    let state = get(runId)
    while (state.status === 'running') {
      await wait(delayMs)
      advance.run(runId, state.checkpoint)
      const next = get(runId)
      if (next.checkpoint !== state.checkpoint || next.status !== state.status) onProgress(next)
      state = next
    }
    return state
  }

  function cancel(runId) {
    get(runId)
    if (isOpenai(runId)) {
      providerStop.run(runId)
      const state = get(runId)
      if (state.status === 'cancelled' || state.status === 'uncertain') return state
      throw new SoloError('RUN_NOT_ACTIVE', 'Le run solo est déjà terminé.')
    }
    stop.run(runId)
    const state = get(runId)
    if (state.status !== 'cancelled') throw new SoloError('RUN_NOT_ACTIVE', 'Le run solo est déjà terminé.')
    return state
  }

  return { submit, get, resume, cancel, close: () => db.close() }
}

module.exports = { MODE, OPENAI_MODE, SoloError, isSoloRun, openRuntime }
