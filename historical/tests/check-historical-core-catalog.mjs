import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const archive = resolve(process.argv[2])
const root = mkdtempSync(join(tmpdir(), 'ada-core-catalog-'))
const env = { HOME: root, PATH: dirname(process.execPath) + ':/usr/bin:/bin' }
const installed = join(root, 'node_modules/@byarms/ada-core-historical')
const cli = join(root, 'node_modules/.bin/ada-core-historical')
const adapter = join(root, 'adapter.cjs')
function run(file, args, cwd = root, configuration = env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env: configuration, timeout: 60000 })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
}
function checked(result) {
  assert.equal(result.code, 0, result.stderr || result.stdout)
  return result.stdout
}
async function verify(pipeline, definition) {
  const profile = join(root, pipeline)
  mkdirSync(join(profile, 'coordinator'), { recursive: true })
  const coordinator = join(installed, 'coordinator/run.js')
  const flags = ['--dry-run', '--no-deploy']
  const direct = args => run(process.execPath, [coordinator, ...args], profile, {
    ...env, ADA_CORE_PACKAGED: '1', CLAUDE_CONFIG_DIR: profile, ADA_CONFIG_PATH: join(profile, 'config.json'),
  })
  const plan = JSON.parse(checked(await direct(['plan', pipeline, ...flags])))
  const ids = plan.waves.flat().map(phase => phase.id)
  assert.deepEqual(new Set([...ids, ...plan.skipped.map(phase => phase.id), ...plan.dormant]), new Set(definition.phases.map(phase => phase.id)))
  assert.equal(ids.length, new Set(ids).size)
  const init = checked(await direct(['init', pipeline, 'matrix', ...flags, '--desc', 'Tâche synthétique de recette.']))
  const id = init.match(/^RUN_ID:([a-z0-9-]+)$/m)?.[1]
  assert.ok(id, init)
  const result = await run(cli, ['resume', profile, id, adapter], profile)
  const state = JSON.parse(checked(await run(cli, ['status', profile, id])))
  const log = readFileSync(join(profile, 'phases.log'), 'utf8').trim().split('\n')
  const approvalBoundary = definition.phases.find(phase => phase.snapshot || phase.sideEffect && ids.includes(phase.id))
  if (approvalBoundary) {
    assert.notEqual(result.code, 0)
    assert.deepEqual(log, ids.slice(0, ids.indexOf(approvalBoundary.id)))
    console.log(`${pipeline}: plan complet, ${log.length} phase(s) simulée(s), arrêt à ${approvalBoundary.id}`)
  } else {
    checked(result)
    assert.equal(state.status, 'completed')
    assert.deepEqual(log, ids)
    for (const phase of plan.skipped) assert.equal(state.phases[phase.id].status, 'skipped')
    console.log(`${pipeline}: ${ids.length} phases simulées, ${plan.skipped.length} sautée(s) par les garde-fous`)
  }
}
try {
  checked(await run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', archive]))
  writeFileSync(adapter, `
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs')
const { dirname } = require('node:path')
module.exports = async ({phase, agentPrompt}) => {
  if (phase.sideEffect || phase.snapshot || phase.compensationFor) throw new Error('Phase contrôlée : simulation arrêtée avant tout effet.')
  if (!agentPrompt) throw new Error('Agent absent : ' + phase.agent)
  appendFileSync(process.cwd() + '/phases.log', phase.phaseId + '\\n')
  const paths = {
    schema: 'migrations/example.sql', generate: 'migrations/example.sql',
    backend: 'src/backend.js', frontend: 'src/frontend.js', mobile: 'src/mobile.js',
    fix: 'src/fix.js', fixes: 'src/fixes.js',
    specs: 'test/example.test.js', unit: 'test/unit.test.js', regression: 'test/regression.test.js',
  }
  const file = paths[phase.phaseId]
  if (file) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, file.endsWith('.sql') ? '-- fixture isolée\\n' : '// fixture isolée\\n')
  }
  const files = file ? [{ path: file, change: 'added', excerpt: 'fixture isolée' }] : []
  return { summary: 'Résultat de recette synthétique', outputs: { finalMessage: 'Résultat de recette synthétique', files } }
}
`)
  const catalog = JSON.parse(readFileSync(join(installed, 'coordinator/pipelines.json'), 'utf8'))
  const pipelines = Object.entries(catalog).filter(([, item]) => Array.isArray(item?.phases))
  assert.equal(pipelines.length, 12)
  assert.ok(!Object.hasOwn(catalog, 'saas-bootstrap'))
  for (let offset = 0; offset < pipelines.length; offset += 4) {
    const results = await Promise.allSettled(pipelines.slice(offset, offset + 4).map(([name, definition]) => verify(name, definition)))
    const failures = results.flatMap((result, index) => result.status === 'rejected'
      ? [new Error(pipelines[offset + index][0] + ': ' + result.reason.message)] : [])
    if (failures.length) throw new AggregateError(failures, 'Échec de la matrice')
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
