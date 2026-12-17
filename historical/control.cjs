'use strict'

const { readFileSync, readdirSync } = require('node:fs')
const { join } = require('node:path')
const { ControlServer, ControlError, ERR } = require('./coordinator/control-server.js')
const { lockSync } = require('./coordinator/lib/atomic-json.js')
const { listAll } = require('./coordinator/skill-registry.js')
const catalog = require('./coordinator/pipelines.json')

async function serve({ profile, env, runJs }) {
  const transportDir = join(profile, 'core-control')
  const lock = lockSync(join(profile, 'core-control'), { waitMs: 0 })
  const runs = join(profile, 'runs')
  const validId = /^[a-z0-9-]+$/
  function status(id) {
    if (typeof id !== 'string' || !validId.test(id) || id.length > 128) {
      throw new ControlError(ERR.INVALID_PARAMS, 'Identifiant de run invalide')
    }
    try {
      return { state: JSON.parse(readFileSync(join(runs, id, 'state.json'), 'utf8')) }
    } catch (error) {
      if (error.code === 'ENOENT') throw new ControlError(ERR.RUN_NOT_FOUND, 'Run introuvable')
      throw error
    }
  }
  const methods = {
    'health.probe': () => ({ ok: true }),
    'capabilities.list': () => ({ methods: Object.keys(methods) }),
    'pipelines.list': () => ({ pipelines: ['solo', ...Object.keys(catalog).filter(id => Array.isArray(catalog[id]?.phases))] }),
    'skills.list': () => listAll({ profileDir: profile, env }),
    'run.status': ({ runId }) => status(runId),
    'run.next': ({ runId }) => {
      status(runId)
      const result = runJs(['next', runId, '--json', '--inspect'])
      if (result.status !== 0) throw new ControlError(ERR.INTERNAL, 'État du coordinateur indisponible')
      return JSON.parse(result.stdout)
    },
    'run.list': () => {
      try {
        return { runs: readdirSync(runs, { withFileTypes: true })
          .filter(item => item.isDirectory() && validId.test(item.name)).map(item => item.name) }
      } catch (error) {
        if (error.code === 'ENOENT') return { runs: [] }
        throw error
      }
    },
  }
  try {
    const server = new ControlServer({ profileDir: profile, transportDir, methods, localOnly: true })
    const endpoint = await server.start()
    process.once('exit', lock.release)
    console.log(JSON.stringify({ started: true, ...endpoint }))
  } catch (error) {
    lock.release()
    throw error
  }
}

module.exports = { serve }
