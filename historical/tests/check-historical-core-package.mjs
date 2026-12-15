import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const archive = resolve(process.argv[2])
const liveCodex = process.argv.includes('--live-codex')
const root = mkdtempSync(join(tmpdir(), 'ada-core-installed-'))
const home = join(root, 'home')
const env = {
  HOME: liveCodex ? process.env.HOME : home,
  PATH: dirname(process.execPath) + ':' + (liveCodex ? process.env.PATH : '/usr/bin:/bin'),
  ...(liveCodex && process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}),
}
const cli = join(root, 'node_modules/.bin/ada-core-historical')
const adapter = join(root, 'adapter.cjs')
const processes = new Set()
function invoke(bin, args, config = env, input) {
  const result = spawnSync(bin, args, { env: config, input, cwd: root, encoding: 'utf8', timeout: 20000 })
  if (result.error) throw result.error
  return result
}
function checked(result, code = 0) {
  assert.equal(result.status, code, result.stderr || result.stdout)
  return result.stdout
}
function runUntilPause(profile, mode, effectFile) {
  const child = spawn(cli, ['run', profile, 'api-design', adapter, 'Concevoir une API fictive'], {
    cwd: root, env: { ...env, CHECK_MODE: mode, CHECK_EFFECTS: effectFile },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  processes.add(child)
  const closed = once(child, 'exit')
  child.once('exit', () => processes.delete(child))
  return new Promise((resolvePause, reject) => {
    let id
    const timer = setTimeout(() => reject(new Error('Phase contract non atteinte')), liveCodex ? 120000 : 15000)
    closed.then(([code, signal]) => {
      clearTimeout(timer)
      reject(new Error(`Sortie avant checkpoint : ${code ?? signal}`))
    }, reject)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      if (line.startsWith('{"runId"')) id = JSON.parse(line).runId
      if (line === 'PAUSED contract') {
        clearTimeout(timer)
        resolvePause({ child, closed, id })
      }
    })
  })
}
const effects = path => readFileSync(path, 'utf8').trim().split('\n')
try {
  mkdirSync(home)
  checked(invoke('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', archive]))
  writeFileSync(adapter, `
const { appendFileSync } = require('node:fs')
const live = ${liveCodex}
const codex = live && require('./node_modules/@byarms/ada-core-historical/codex.cjs')
module.exports = async ({phase, agentPrompt, signal, recordCompletion}) => {
  if (!agentPrompt) throw new Error('Agent absent du paquet')
  appendFileSync(process.env.CHECK_EFFECTS, phase.phaseId + '\\n')
  const completion = { summary: 'Livrable simulé', outputs: { finalMessage: 'Livrable simulé', files: [] } }
  if (phase.phaseId !== 'contract' || !process.env.CHECK_MODE) return completion
  if (live && process.env.CHECK_MODE !== 'uncertain') {
    const result = await codex({
      phase, prompt: 'Recette fictive de fournisseur : réponds seulement « confirmé ». Aucun outil.',
      signal, onStarted: process.env.CHECK_MODE === 'cancel' ? () => console.log('PAUSED contract') : undefined,
    })
    recordCompletion(result)
  } else if (process.env.CHECK_MODE === 'receipt') recordCompletion(completion)
  console.log('PAUSED contract')
  if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  return completion
}
`)
  const metadata = JSON.parse(readFileSync(join(root, 'node_modules/@byarms/ada-core-historical/package.json'), 'utf8'))
  assert.equal(checked(invoke(cli, ['version'])).trim(), metadata.version)
  const previewProfile = join(root, 'preview')
  const preview = (...args) => checked(invoke(cli, ['solo-preview', previewProfile, ...args], {
    ...env, ADA_SOLO_STEP_MS: '10',
  }))
  const previewDone = JSON.parse(preview('run', 'Recette locale').trim().split('\n').at(-1))
  assert.equal(previewDone.coreVersion, metadata.version)
  assert.equal(previewDone.status, 'completed')
  assert.equal(previewDone.effectCount, 1)
  assert.deepEqual(JSON.parse(preview('status', previewDone.runId)), previewDone)

  assert.match(checked(invoke(cli, ['help'])), /classify/)
  assert.ok(JSON.parse(checked(invoke(cli, ['agents']))).includes('api-designer'))
  const codemodFixture = join(root, 'format.js')
  writeFileSync(codemodFixture, 'const value = 1;  ' + String.fromCharCode(10))
  const codemodArgs = ['codemod', 'strip-trailing-whitespace', codemodFixture, '--json']
  const change = JSON.parse(checked(invoke(cli, [...codemodArgs, '--dry-run'])))
  assert.equal(change.changed, 1)
  assert.ok(readFileSync(codemodFixture, 'utf8').includes(';  '))
  checked(invoke(cli, codemodArgs))
  assert.equal(readFileSync(codemodFixture, 'utf8'), 'const value = 1;\n')
  const benchProfile = join(root, 'bench')
  assert.match(checked(invoke(cli, ['bench', benchProfile, 'catalog'])), /ts-invoice-total-banker-rounding/)
  assert.match(checked(invoke(cli, ['bench', benchProfile, 'plan', '--tasks', 'recall-saas-table', '--json'])), /recall-saas-table/)
  const classification = JSON.parse(checked(invoke(cli, ['classify', 'Rédiger un test unitaire'])))
  assert.equal(typeof classification.pipelineAvailable, 'boolean')
  checked(invoke(cli, ['classify']), 1)
  assert.match(checked(invoke(cli, ['plan', join(root, 'plan'), 'api-design'])), /requirements/)
  checked(invoke(cli, ['plan', join(root, 'plan'), 'saas-bootstrap']), 1)
  const soloProfile = join(root, 'solo')
  assert.match(checked(invoke(cli, ['plan', soloProfile, 'solo'])), /Tâche solo/)
  const soloEnv = { ...env, CHECK_EFFECTS: join(root, 'solo-effects.log') }
  checked(invoke(cli, ['run', soloProfile, 'solo', adapter]), 1)
  const soloOutput = checked(invoke(cli, ['run', soloProfile, 'solo', adapter, 'Rédiger la documentation'], soloEnv))
  const soloId = JSON.parse(soloOutput.split('\n')[0]).runId
  const soloState = JSON.parse(checked(invoke(cli, ['status', soloProfile, soloId])))
  assert.equal(soloState.status, 'completed')
  assert.deepEqual(Object.keys(soloState.phases), ['solo'])
  assert.equal(soloState.phases.solo.agent, 'doc-writer')
  const loaded = createRequire(join(root, 'package.json'))
  const catalog = loaded('@byarms/ada-core-historical/agents/manifest.json')
  const { loadAgentPrompt } = loaded('@byarms/ada-core-historical/coordinator/solo-run.js')
  assert.deepEqual(JSON.parse(checked(invoke(cli, ['agents']))), catalog.map(item => item.slug).sort())
  for (const { slug } of catalog) assert.ok(loadAgentPrompt(dirname(loaded.resolve('@byarms/ada-core-historical/package.json')), slug), slug)
  const consolidation = loaded.resolve('@byarms/ada-core-historical/workers/consolidate.js')
  const memory = join(root, 'worker-profile', 'memory', 'projects', 'fixture')
  mkdirSync(memory, { recursive: true })
  const entries = Array.from({ length: 60 }, (_, i) => `## Entry${i}\nDetail${i}`)
  const contextFile = join(memory, 'context.md')
  entries.splice(58, 2, '## Temporisation\nAttendre 15 secondes.', '## Temporisation\nAttendre 60 secondes.')
  writeFileSync(contextFile, [...entries, entries.at(-1)].join('\n\n'))
  const workerEnv = { ...env, CLAUDE_CONFIG_DIR: join(root, 'worker-profile') }
  for (let pass = 0; pass < 2; pass++) {
    checked(invoke(process.execPath, [consolidation, 'fixture'], workerEnv))
    assert.deepEqual(readFileSync(contextFile, 'utf8').trim().split('\n\n'), entries.slice(10))
    const archiveDir = join(memory, 'archive')
    const [quarter] = readdirSync(archiveDir)
    assert.deepEqual(readFileSync(join(archiveDir, quarter), 'utf8').trim().split('\n\n').slice(1), entries.slice(0, 10))
  }

  const client = loaded.resolve('@byarms/ada-core-historical/coordinator/ollama-client.js')
  for (const consent of [undefined, 'false', '0', 'true']) {
    const config = { ...env, OLLAMA_HOST: 'https://example.invalid' }
    if (consent !== undefined) config.ALLOW_REMOTE_OLLAMA = consent
    const decision = invoke(process.execPath, ['-e', 'console.log(require(process.argv[1]).resolveOllamaUrl())', client], config)
    if (consent === 'true') assert.equal(checked(decision).trim(), config.OLLAMA_HOST)
    else {
      checked(decision, 1)
      assert.match(decision.stderr, /Remote OLLAMA_URL non autorisé/)
    }
  }

  const hookProfile = join(root, 'hook-profile')
  const runDir = join(hookProfile, 'runs', 'fixture')
  const hookLogs = join(hookProfile, 'logs')
  mkdirSync(runDir, { recursive: true })
  mkdirSync(hookLogs)
  writeFileSync(join(hookLogs, '.session-state.json'), JSON.stringify({ responseCount: 29 }))
  writeFileSync(join(runDir, 'state.json'), JSON.stringify({
    id: 'fixture', status: 'running', activePhase: 'build',
    phases: { review: { status: 'completed', agent: 'api-designer', summary: 'Review fixture' } },
  }))
  const hook = loaded.resolve('@byarms/ada-core-historical/hooks/stop-hook.js')
  const transient = join(root, 'transient.cjs')
  writeFileSync(transient, `
    const bank = require('@byarms/ada-core-historical/coordinator/bank.js')
    const store = bank.store.bind(bank)
    let attempts = 0
    bank.store = (...args) => {
      attempts++
      if (attempts === 1) throw new Error('Transient write failure')
      const result = store(...args)
      if (attempts === 2) throw new Error('Lost acknowledgement')
      return result
    }
  `)
  const transcript = join(root, 'transcript.jsonl')
  writeFileSync(transcript, JSON.stringify({ message: { usage: { input_tokens: 15, output_tokens: 5 } } }) + '\n')
  const hookEnv = { ...env, CLAUDE_CONFIG_DIR: hookProfile, OLLAMA_HOST: 'http://127.0.0.1:1' }
  async function stop() {
    const child = spawn(process.execPath, ['--require', transient, hook], {
      cwd: root, env: hookEnv, stdio: ['pipe', 'ignore', 'inherit'],
    })
    const exit = once(child, 'exit')
    child.stdin.end(JSON.stringify({ session_id: 'fixture', transcript_path: transcript }))
    assert.equal((await exit)[0], 0)
  }
  await Promise.all([stop(), stop()])
  assert.equal(JSON.parse(readFileSync(join(hookProfile, 'session-state.json'))).exchanges, 2)
  assert.equal(JSON.parse(readFileSync(join(hookLogs, '.session-state.json'))).responseCount, 31)
  assert.ok(JSON.parse(readFileSync(join(hookLogs, '.session-state.json'))).bankedPhases['fixture:review'])
  assert.equal(JSON.parse(readFileSync(join(hookLogs, 'token-telemetry.json'))).sessions.fixture._raw.input, 15)
  assert.ok(JSON.parse(readFileSync(join(hookProfile, 'coordinator', 'router-state.json'))).decayAppliedAt)
  const { DatabaseSync } = await import('node:sqlite')
  const bank = new DatabaseSync(join(hookProfile, 'coordinator', 'bank.db'), { readOnly: true })
  try {
    assert.match(bank.prepare('SELECT id FROM trajectories WHERE phase = ?').get('review').id, /^traj-/)
    assert.deepEqual(bank.prepare('SELECT summary FROM trajectories WHERE phase = ?').all('review').map(row => row.summary), ['Review fixture'])
  } finally { bank.close() }
  assert.match(readFileSync(join(hookLogs, 'workers.log'), 'utf8'), /bank-promote promoted=/)
  const { signFrame } = loaded('@byarms/ada-core-historical/coordinator/ipc-auth.js')
  const rpcProfile = join(root, 'rpc')
  const server = spawn(cli, ['control', rpcProfile, 'serve'], {
    cwd: root, env: { ...env, ADA_CONTROL_TCP: '19439', ADA_IPC_REQUIRE_NONCE: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  processes.add(server)
  const serverExit = once(server, 'exit')
  const startup = createInterface({ input: server.stdout })
  const timer = setTimeout(() => server.kill('SIGKILL'), 10000)
  try {
    const first = await startup[Symbol.asyncIterator]().next()
    assert.ok(!first.done, 'Serveur RPC démarré')
    const endpoint = JSON.parse(first.value)
    assert.equal(endpoint.transport, 'uds')
    const secret = readFileSync(join(rpcProfile, 'ipc.secret'), 'utf8').trim()
    const socket = createConnection(endpoint.path)
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    try {
      await once(socket, 'connect')
      const request = async frame => {
        socket.write(JSON.stringify(frame) + '\n')
        return JSON.parse((await lines.next()).value)
      }
      const frame = (id, method, params) => ({ jsonrpc: '2.0', id, method, params })
      assert.ok((await request(frame(1, 'hello', { protocolVersion: '1.0.0' }))).error)
      assert.equal((await request(signFrame(frame(2, 'hello', { protocolVersion: '1.0.0' }), secret))).result.profile, 'rpc')
      const probe = signFrame(frame(3, 'health.probe'), secret)
      assert.equal((await request(probe)).result.ok, true)
      assert.ok((await request(probe)).error)
      assert.equal((await request(signFrame(frame(4, 'schedules.list'), secret))).error.code, -32601)
      assert.equal((await request(signFrame(frame(5, 'constructor'), secret))).error.code, -32601)
      assert.deepEqual((await request(signFrame(frame(6, 'run.list'), secret))).result.runs, [])
      const pipelines = (await request(signFrame(frame(7, 'pipelines.list'), secret))).result.pipelines
      assert.ok(pipelines.includes('api-design'))
      assert.ok(!pipelines.includes('saas-bootstrap'))
      const output = checked(invoke(cli, ['run', rpcProfile, 'api-design', adapter], {
        ...env, CHECK_EFFECTS: join(root, 'rpc-effects.log'),
      })).trim().split('\n')
      const { runId } = JSON.parse(output[0])
      const params = { runId }
      assert.equal((await request(signFrame(frame(8, 'run.status', params), secret))).result.state.status, 'completed')
      assert.deepEqual((await request(signFrame(frame(9, 'run.next', params), secret))).result.ready, [])
      assert.deepEqual((await request(signFrame(frame(10, 'run.list'), secret))).result.runs, [runId])

    } finally {
      socket.destroy()
    }
  } finally {
    clearTimeout(timer)
    server.kill('SIGTERM')
    await serverExit
    processes.delete(server)
  }
  const localProfile = join(root, 'local-tools')
  const local = (command, ...args) => invoke(cli, [command, localProfile, ...args])
  assert.match(checked(local('bank', 'stats')), /ReasoningBank/)
  checked(local('bank', 'store', 'requirements', 'api-designer', 'success', 'fixture locale aurore'))
  assert.match(checked(local('bank', 'list')), /fixture locale aurore/)
  checked(local('memory', 'search', 'fixture locale aurore'))
  assert.match(checked(invoke(cli, ['bank', join(root, 'other-profile'), 'stats'])), /ReasoningBank vide/)
  const skills = JSON.parse(checked(local('skill', 'list')))
  assert.ok(skills.local.length > 0)
  assert.deepEqual(skills.installed, [])
  const skill = JSON.parse(checked(local('skill', 'info', skills.local[0].name)))
  assert.equal(skill.name, skills.local[0].name)
  assert.ok(JSON.parse(checked(local('control', 'protocol'))).protocol > 0)
  checked(local('control', 'list'))
  checked(local('control', 'start'), 1)

  const plugin = join(root, 'local-plugin')
  mkdirSync(plugin)
  writeFileSync(join(plugin, 'manifest.json'), JSON.stringify({
    name: 'fixture-core', version: '1.0.0', description: 'Plugin de recette autonome',
  }))
  checked(local('plugins', 'validate', plugin))
  checked(local('plugins', 'install', plugin), 1)
  const keys = generateKeyPairSync('ed25519')
  const privateKey = join(root, 'private.pem')
  const publicKey = join(root, 'public.pem')
  writeFileSync(privateKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  writeFileSync(publicKey, keys.publicKey.export({ type: 'spki', format: 'pem' }))
  checked(local('plugins', 'sign', plugin, '--key', privateKey, '--algo', 'ed25519', '--write'))
  checked(local('plugins', 'trust', '--pub', publicKey))
  checked(local('plugins', 'install', plugin))
  assert.match(checked(local('plugins', 'list')), /fixture-core/)
  checked(local('plugins', 'remove', 'fixture-core'))
  assert.doesNotMatch(checked(local('plugins', 'list')), /fixture-core/)

  for (const mode of ['cancel', 'receipt', 'uncertain']) {
    const profile = join(root, mode)
    const effectFile = join(root, `${mode}.log`)
    const { child, closed, id } = await runUntilPause(profile, mode, effectFile)
    assert.ok(id)
    const status = () => JSON.parse(checked(invoke(cli, ['status', profile, id])))
    assert.equal(status().phases.contract.status, 'running')
    assert.deepEqual(effects(effectFile), ['requirements', 'contract'])
    const concurrent = invoke(cli, ['resume', profile, id, adapter], { ...env, CHECK_EFFECTS: effectFile })
    assert.equal(concurrent.status, 1)
    assert.deepEqual(effects(effectFile), ['requirements', 'contract'])
    if (mode === 'cancel') {
      checked(invoke(cli, ['cancel', profile, id]))
      assert.deepEqual(await closed, [130, null])
      checked(invoke(cli, ['resume', profile, id, adapter], { ...env, CHECK_EFFECTS: effectFile }), 130)
      assert.equal(status().cancellationRequested, true)
    } else {
      child.kill('SIGKILL')
      assert.deepEqual(await closed, [null, 'SIGKILL'])
      const resume = () => invoke(cli, ['resume', profile, id, adapter], { ...env, CHECK_EFFECTS: effectFile })
      if (mode === 'receipt') {
        checked(resume())
        checked(resume())
        assert.equal(status().status, 'completed')
        assert.deepEqual(effects(effectFile), ['requirements', 'contract', 'review', 'docs'])
        continue
      }
      const blocked = resume()
      assert.equal(blocked.status, 1)
      assert.match(blocked.stderr, /issue incertaine.*aucun rejeu/)
      assert.equal(status().phases.contract.status, 'running')
    }
    assert.deepEqual(effects(effectFile), ['requirements', 'contract'])
  }
  console.log('Archive installée hors ligne : annulation durable, reprise sur reçu, arrêt sur issue incertaine, aucun rejeu.')
} finally {
  for (const child of processes) child.kill('SIGKILL')
  rmSync(root, { recursive: true, force: true })
}
