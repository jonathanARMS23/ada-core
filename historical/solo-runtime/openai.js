'use strict'

const { execFile } = require('node:child_process')
const { realpathSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')

function openaiKey() {
  const key = process.env.OPENAI_API_KEY?.trim()
  if (!key || !/^[A-Za-z0-9_-]{10,512}$/.test(key)) return null
  return key
}

function invokeOpenai(instruction, key) {
  const worker = realpathSync(join(__dirname, 'openai-worker.js'))
  return new Promise(resolve => {
    const child = execFile(process.execPath, ['--permission', `--allow-fs-read=${worker}`, worker], {
      cwd: tmpdir(),
      // Electron packagé peut servir de binaire Node. Aucun autre réglage, proxy ou secret n'est hérité.
      env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      timeout: 25000,
      killSignal: 'SIGKILL',
      maxBuffer: 65536,
    }, (error, stdout) => {
      if (error) return resolve({ outcome: 'unconfirmed' })
      try { resolve(JSON.parse(stdout)) } catch { resolve({ outcome: 'unconfirmed' }) }
    })
    child.stdin.on('error', () => {}) // A worker that exits early is settled by execFile.
    child.stdin.end(JSON.stringify({ instruction, key }))
  })
}

module.exports = { openaiKey, invokeOpenai }
