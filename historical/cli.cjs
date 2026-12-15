#!/usr/bin/env node
'use strict'
const { spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } = require('node:fs')
const { hostname } = require('node:os')
const { join, resolve } = require('node:path')
const { lockSync, pidAlive, writeJsonAtomic } = require('./coordinator/lib/atomic-json.js')
const { executePipeline } = require('./coordinator/pipeline-exec.js')
const { loadAgentPrompt, pickSoloAgent } = require('./coordinator/solo-run.js')
const catalog = require('./coordinator/pipelines.json')
const { classifyTask } = require('./coordinator/task-classifier.js')

function read(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function checked(result) {
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || 'Commande du coordinateur refusée')
  return result.stdout
}

function resultFlags(result) {
  return [
    '--tokens', String(Math.max(0, Math.round(Number(result.tokens) || 0))),
    '--cost', String(Math.max(0, Number(result.cost) || 0)),
    ...(result.outputs ? ['--outputs-json', JSON.stringify(result.outputs)] : []),
  ]
}

const usage = 'ada-core-historical <plan|run|resume|status|cancel> <profil> <pipeline|runId> [codex|ollama|adaptateur.cjs] [description]'

async function main([command, directory, target, adapterPath, description, ...rest]) {
  if (command === 'help' || command === '--help') { console.log(usage + '\nCommandes locales : version, agents, classify, bank, memory, skill, plugins, control, bench, codemod, solo-preview'); return }
  if (command === 'version' || command === '--version') { console.log(require('./package.json').version); return }
  if (command === 'agents') {
    console.log(JSON.stringify(readdirSync(join(__dirname, 'agents'), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => entry.name.slice(0, -3)).sort()))
    return
  }
  if (command === 'classify') {
    const instruction = [directory, target, adapterPath, description, ...rest].filter(Boolean).join(' ')
    if (!instruction.trim()) throw new Error('Description requise')
    const result = classifyTask(instruction)
    console.log(JSON.stringify({ ...result, pipelineAvailable: Object.hasOwn(catalog, result.pipeline) }))
    return
  }
  if (command === 'solo-preview') {
    if (!directory) throw new Error('Profil requis pour solo-preview')
    const args = [target, adapterPath, description, ...rest].filter(value => value !== undefined)
    return require('./solo-runtime/cli.js').run(args, join(resolve(directory), 'solo-preview'))
  }
  if (command === 'codemod') {
    const args = [directory, target, adapterPath, description, ...rest].filter(value => value !== undefined)
    process.stdout.write(checked(spawnSync(process.execPath, [join(__dirname, 'coordinator/codemod.js'), ...args], {
      encoding: 'utf8', timeout: 15000,
    })))
    return
  }
  const local = ['bank', 'memory', 'skill', 'plugins', 'control', 'bench'].includes(command)
  if ((!local && !['plan', 'run', 'resume', 'status', 'cancel'].includes(command)) || !directory || !target) {
    throw new Error(usage)
  }
  const profile = resolve(directory)
  mkdirSync(join(profile, 'coordinator'), { recursive: true, mode: 0o700 })
  const env = {
    ...process.env, CLAUDE_CONFIG_DIR: profile, ADA_CONFIG_PATH: join(profile, 'config.json'),
    ADA_LOG_DIR: join(profile, 'logs'), AI_DEV_PLUGINS_DIR: join(profile, 'plugins'),
    BENCH_V2_RESULTS_FILE: join(profile, 'coordinator', 'bench-results.json'),
    ADA_CORE_PACKAGED: '1', ADA_RUN_OWNER_PID: String(process.pid), ADA_RUN_OWNER_START: '',
  }
  const invoke = (file, args) => spawnSync(process.execPath, [join(__dirname, file), ...args], {
    env, encoding: 'utf8', timeout: command === 'bench' ? 300000 : 15000,
  })
  const runJs = args => invoke('coordinator/run.js', args)
  if (local) {
    const args = [adapterPath, description, ...rest].filter(value => value !== undefined)
    const commands = {
      bank: ['store', 'stats', 'health', 'list', 'retrieve', 'recall', 'consolidate', 'reindex', 'graph-build', 'graph-stats'],
      memory: ['search', 'graph'],
      skill: ['list', 'info'],
      plugins: ['list', 'validate', 'checksum', 'sign', 'keygen', 'trust', 'install', 'remove'],
      control: ['protocol', 'list', 'next', 'serve'],
      bench: ['catalog', 'plan', 'score', 'report', 'reset'],
    }
    if (!commands[command].includes(target)) throw new Error(`Sous-commande ${command} inconnue. Disponibles : ${commands[command].join(', ')}`)
    if (command === 'skill') {
      const registry = require('./coordinator/skill-registry.js')
      const options = { profileDir: profile, env }
      const skills = target === 'list' ? registry.listAll(options) : await registry.getSkillInfo(args[0], options)
      if (skills === null) throw new Error('Skill introuvable')
      console.log(JSON.stringify(skills))
      return
    }
    if (command === 'control' && target === 'serve') {
      await require('./control.cjs').serve({ profile, env, runJs })
      return
    }
    if (command === 'control' && target === 'next' && !/^[a-z0-9-]+$/.test(args[0] || '')) throw new Error('Identifiant de run invalide')
    if (command === 'plugins' && target === 'install') {
      if (!args[0]) throw new Error('Chemin du plugin local requis')
      args[0] = realpathSync(resolve(args[0]))
    }
    const file = command === 'bench' ? 'coordinator/bench-v2.js'
      : command === 'control' ? 'coordinator/run.js'
      : command === 'plugins' ? 'bin/plugins.js' : 'coordinator/bank.js'
    const operation = command === 'memory' ? (target === 'search' ? 'retrieve' : 'graph-stats') : target
    process.stdout.write(checked(invoke(file, [operation, ...args])))
    return
  }
  if (command === 'plan' || command === 'run') {
    if (target !== 'solo' && (!Object.hasOwn(catalog, target) || !Array.isArray(catalog[target]?.phases))) throw new Error('Pipeline inconnu')
    if (command === 'plan') { console.log(checked(runJs(['plan', target]))); return }
  }
  const executes = command === 'run' || command === 'resume'
  if (executes && !adapterPath) throw new Error('Chemin de l’adaptateur local requis')
  const builtin = ['codex', 'ollama'].includes(adapterPath)
  const adapter = !executes ? null : builtin ? require('./' + adapterPath + '.cjs')
    : require(realpathSync(resolve(adapterPath)))
  if (adapter && typeof adapter !== 'function') throw new Error('L’adaptateur doit exporter une fonction')
  const instruction = [description, ...rest].filter(Boolean).join(' ')
  const soloOptions = []
  if (command === 'run' && target === 'solo') {
    if (!instruction.trim()) throw new Error('Description de la tâche solo requise')
    const { tier } = classifyTask(instruction)
    soloOptions.push('--agent', pickSoloAgent(instruction), '--tier', String(Math.max(1, tier)))
  }
  const runId = command === 'run'
    ? checked(runJs(['init', target, 'cli', ...soloOptions, '--desc', instruction])).match(/^RUN_ID:([a-z0-9-]+)$/m)?.[1]
    : target
  if (!/^[a-z0-9-]+$/.test(runId || '')) throw new Error('Identifiant de run invalide')
  const runDirectory = join(profile, 'runs', runId)
  const readState = () => read(join(runDirectory, 'state.json'))
  const phaseDefinition = id => catalog[readState().pipeline]?.phases?.find(phase => phase.id === id)
  const controlledPhase = phase => phase && (phase.sideEffect || phase.snapshot || phase.compensationFor || phase.isCompensation)
  const cancellation = join(runDirectory, 'cli-cancel.json')
  const readStatus = () => ({ ...readState(), ...(existsSync(cancellation) ? { cancellationRequested: true } : {}) })
  readState()
  if (command === 'status') { console.log(JSON.stringify(readStatus())); return }
  if (command === 'cancel') {
    if (['completed', 'completed_with_errors'].includes(readState().status)) throw new Error('Run déjà terminé')
    writeJsonAtomic(cancellation, { requested: true }, { backup: false })
    console.log(JSON.stringify({ runId, cancellationRequested: true }))
    return
  }

  const lock = lockSync(join(runDirectory, 'cli-execution'), { waitMs: 0 })
  const aborter = new AbortController()
  const stop = () => {
    writeJsonAtomic(cancellation, { requested: true }, { backup: false })
    aborter.abort()
  }
  const watch = setInterval(() => { if (existsSync(cancellation)) aborter.abort() }, 50)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const receiptPath = (id, attempt) => {
    if (!/^[a-z0-9-]+$/.test(id) || !/^[a-zA-Z0-9_-]+$/.test(attempt || '')) throw new Error('Tentative invalide')
    return join(runDirectory, `receipt-${id}-${attempt}.json`)
  }
  try {
    console.log(JSON.stringify({ runId }))
    if (existsSync(cancellation)) { process.exitCode = 130; return }
    for (const [phaseId, phase] of Object.entries(readState().phases)) {
      if (phase.status !== 'running') continue
      if (!phase.owner?.pid || phase.owner.host !== hostname() || pidAlive(phase.owner.pid)) {
        throw new Error(`Phase ${phaseId} encore active ou propriétaire invérifiable`)
      }
      const receipt = receiptPath(phaseId, phase.attemptId)
      if (!existsSync(receipt)) throw new Error(`Phase ${phaseId} à l’issue incertaine : intervention requise, aucun rejeu`)
      const result = read(receipt)
      checked(runJs(['done', runId, phaseId, result.summary, '--attempt-id', phase.attemptId, ...resultFlags(result)]))
    }
    const result = await executePipeline({
      runId, pipeline: readState().pipeline, readState, concurrency: 1,
      runJs: args => {
        if (args[0] === 'start') {
          if (existsSync(cancellation)) return { status: 130, stdout: '', stderr: 'Annulation demandée' }
          if (builtin && controlledPhase(phaseDefinition(args[2]))) {
            return { status: 1, stdout: '', stderr: 'Phase contrôlée refusée avant exécution par le fournisseur en lecture seule' }
          }
        }
        return runJs(args)
      },
      async executePhase(phase, prompt) {
        const attempt = readState().phases[phase.phaseId].attemptId
        const receipt = receiptPath(phase.phaseId, attempt)
        const recordCompletion = result => {
          if (existsSync(receipt)) throw new Error('Reçu déjà enregistré')
          if (!result || typeof result.summary !== 'string') throw new Error('Résumé de phase requis')
          const completion = { summary: result.summary.slice(0, 1900), tokens: result.tokens, cost: result.cost, outputs: result.outputs }
          writeJsonAtomic(receipt, completion, { backup: false })
        }
        try {
          const returned = await adapter({
            phase: { ...phaseDefinition(phase.phaseId), ...phase }, prompt, agentPrompt: loadAgentPrompt(__dirname, phase.agent),
            signal: aborter.signal, runId, attemptId: attempt, recordCompletion,
          })
          if (!existsSync(receipt) && !aborter.signal.aborted && !existsSync(cancellation)) recordCompletion(returned)
          if (existsSync(receipt)) {
            return { ...read(receipt), ok: true, doneFlags: ['--attempt-id', attempt] }
          }
        } catch (error) {
          if (existsSync(receipt)) return { ...read(receipt), ok: true, doneFlags: ['--attempt-id', attempt] }
          return { ok: false, retryable: false, error: error.message }
        }
        return { ok: false, retryable: false, error: 'Phase annulée sans reçu de fin' }
      },
    })
    const cancelled = existsSync(cancellation)
    console.log(JSON.stringify({ ...result, ...(cancelled ? { cancellationRequested: true } : {}) }))
    process.exitCode = cancelled ? 130 : result.exitCode
  } finally {
    clearInterval(watch)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    lock.release()
  }
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
