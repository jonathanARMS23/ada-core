#!/usr/bin/env node
'use strict'

const { homedir } = require('node:os')
const { join } = require('node:path')
const { MODE, OPENAI_MODE, openRuntime } = require('./runtime.js')

async function main(args, stateDirectory) {
  const [action, ...rest] = args
  if (action === '--help' || !action) {
    console.log('Usage : ada solo-preview run "instruction" | run-openai --allow-network "instruction" | status RUN_ID | cancel RUN_ID | resume RUN_ID')
    return
  }
  if (!['run', 'run-openai', 'status', 'cancel', 'resume'].includes(action) || !rest.length || (!['run', 'run-openai'].includes(action) && rest.length !== 1)) {
    throw new Error('Commande invalide. Consultez ada solo-preview --help.')
  }
  const directory = stateDirectory || process.env.ADA_SOLO_STATE_DIR || join(homedir(), '.ada', 'solo-preview')
  const runtime = openRuntime(directory)
  try {
    if (action === 'status' || action === 'cancel') {
      console.log(JSON.stringify(runtime[action === 'status' ? 'get' : 'cancel'](rest[0])))
      return
    }
    const real = action === 'run-openai'
    const allowNetwork = real && rest[0] === '--allow-network'
    const runId = action === 'run' || real
      ? runtime.submit({
        mode: real ? OPENAI_MODE : MODE,
        allowNetwork,
        instruction: (allowNetwork ? rest.slice(1) : rest).join(' ').trim(),
      }).runId
      : rest[0]
    console.log(JSON.stringify(runtime.get(runId)))
    // Each line is a durable snapshot, including the final state.
    await runtime.resume(runId, { onProgress: state => console.log(JSON.stringify(state)) })
  } finally {
    runtime.close()
  }
}

function run(args, stateDirectory) {
  return main(args, stateDirectory).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { run }
if (require.main === module) void run(process.argv.slice(2))
