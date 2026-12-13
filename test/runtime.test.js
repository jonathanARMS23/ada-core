'use strict'
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { MODE, OPENAI_MODE, openRuntime } = require('../runtime')
const { requestText } = require('../openai-worker')

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ada-core-review-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('la simulation persiste son résultat et la reprise ne le répète pas', async t => {
  const dir = scratch(t)
  const first = openRuntime(dir)
  const { runId } = first.submit({ mode: MODE, instruction: 'Instruction de recette.' })
  const completed = await first.resume(runId)
  first.close()
  const reopened = openRuntime(dir)
  try {
    assert.equal(completed.status, 'completed')
    assert.equal(completed.effectCount, 1)
    assert.deepEqual(await reopened.resume(runId), completed)
    const cancelled = reopened.submit({ mode: MODE, instruction: 'Autre instruction de recette.' })
    reopened.cancel(cancelled.runId)
    assert.equal((await reopened.resume(cancelled.runId)).effectCount, 0)
  } finally { reopened.close() }
})

test('le consentement réseau est obligatoire et l’interface fournisseur reste texte uniquement', async t => {
  const runtime = openRuntime(scratch(t), { readKey: () => 'fixture' })
  try {
    assert.throws(() => runtime.submit({ mode: OPENAI_MODE, instruction: 'Texte de recette.' }), { code: 'NETWORK_DENIED' })
  } finally { runtime.close() }
  const result = await requestText({ instruction: 'Texte de recette.', key: 'fixture' }, async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    assert.equal(init.redirect, 'error')
    const request = JSON.parse(init.body)
    assert.deepEqual(request.tools, [])
    assert.equal(request.store, false)
    assert.equal(request.max_output_tokens, 256)
    return new Response(JSON.stringify({
      status: 'completed', id: 'fixture',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
    }))
  })
  assert.equal(result.text, 'OK')
})

test('un arrêt forcé après envoi laisse la reprise sans accès au fournisseur', { timeout: 5000 }, async t => {
  const dir = scratch(t)
  const initial = openRuntime(dir, { readKey: () => 'fixture' })
  const { runId } = initial.submit({ mode: OPENAI_MODE, instruction: 'Texte de recette.', allowNetwork: true })
  initial.close()
  const child = spawn(process.execPath, ['-e', `
    const runtime = require(process.argv[1]).openRuntime(process.argv[2], {
      readKey: () => 'fixture',
      provider: () => {
        process.stdout.write('engagé');
        return new Promise(resolve => setTimeout(resolve, 10000));
      }
    });
    runtime.resume(process.argv[3]);
  `, require.resolve('../runtime'), dir, runId], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  try {
    const [signal] = await once(child.stdout, 'data')
    assert.equal(String(signal), 'engagé')
    child.kill('SIGKILL')
    assert.deepEqual(await exited, [null, 'SIGKILL'])
    let calls = 0
    const restarted = openRuntime(dir, { readKey: () => 'fixture', provider: () => { calls++ } })
    try {
      await assert.rejects(restarted.resume(runId), { code: 'OUTCOME_UNCERTAIN' })
      assert.equal(calls, 0)
    } finally { restarted.close() }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
})
