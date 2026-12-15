'use strict'
const { spawn } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { homedir, tmpdir } = require('node:os')
const { join } = require('node:path')
const { createInterface } = require('node:readline')

const MAX_EVENT_BYTES = 1024 * 1024
const PHASE_TIMEOUT_MS = 120000

// Provider for text deliverables. The installed Codex CLI supplies authentication
// and enforces read-only execution. An ambiguous provider exit is never retried here.
module.exports = async function codexText({ phase, prompt, agentPrompt, signal, onStarted }) {
  if (phase.sideEffect || phase.snapshot || phase.compensationFor) throw new Error('Phase à effet de bord refusée par l’adaptateur Codex en lecture seule')
  signal.throwIfAborted()
  const cwd = mkdtempSync(join(tmpdir(), 'ada-codex-phase-'))
  try {
    return await new Promise((resolve, reject) => {
      const binary = process.env.ADA_CODEX_BIN || 'codex'
      const input = [
        'Réponds uniquement en texte. Ne lance aucun outil ni commande et ne lis aucun fichier.',
        agentPrompt || '', prompt,
      ].join('\n\n')
      const child = spawn(binary, [
        '-a', 'never', 'exec', '--sandbox', 'read-only', '--ephemeral',
        '--ignore-user-config', '--skip-git-repo-check', '--json', '-',
      ], {
        cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { HOME: homedir(), PATH: process.env.PATH, ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}) },
      })
      let failure, killTimer, bytes = 0, result = '', usage, completed = false
      const kill = signalName => {
        if (!child.pid) return
        try { process.kill(-child.pid, signalName) } catch (error) {
          if (error.code !== 'ESRCH') failure ||= error
        }
      }
      const stop = error => {
        if (failure) return
        failure = error
        kill('SIGTERM')
        killTimer = setTimeout(() => kill('SIGKILL'), 1500)
      }
      const abort = () => stop(new Error('Demande Codex annulée, issue distante non confirmée'))
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      const timeout = setTimeout(() => stop(new Error('Délai Codex dépassé, issue distante non confirmée')), PHASE_TIMEOUT_MS)
      child.stdout.on('data', chunk => {
        bytes += chunk.length
        if (bytes > MAX_EVENT_BYTES) stop(new Error('Réponse Codex trop volumineuse'))
      })
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      lines.on('line', line => {
        if (failure) return
        let event
        try { event = JSON.parse(line) } catch { stop(new Error('Flux Codex invalide')); return }
        if (event.type === 'turn.started') onStarted?.()
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') result = event.item.text
        if (event.type === 'turn.completed') { completed = true; usage = event.usage }
        if (event.type === 'turn.failed') stop(new Error('Tour Codex non confirmé'))
      })
      child.stdin.on('error', () => stop(new Error('Envoi à Codex interrompu')))
      child.on('error', error => stop(error))
      child.on('close', code => {
        clearTimeout(timeout)
        clearTimeout(killTimer)
        signal.removeEventListener('abort', abort)
        if (failure || code !== 0 || !completed || typeof result !== 'string' || !result.trim()) {
          reject(failure || new Error(`Résultat Codex non confirmé (code ${code})`))
          return
        }
        resolve({
          summary: result,
          tokens: (Number(usage?.input_tokens) || 0) + (Number(usage?.output_tokens) || 0),
          outputs: { finalMessage: result.slice(0, 2000), files: [] },
        })
      })
      child.stdin.end(input)
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
