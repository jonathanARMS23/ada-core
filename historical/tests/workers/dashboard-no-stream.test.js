'use strict'
/** La route /stream (retrieveStream supprimé) est retirée du dashboard. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const { join } = require('node:path')
const { spawn } = require('node:child_process')

const SCRIPT = join(__dirname, '../../workers/dashboard.js')

test('source sans /stream ni retrieveStream', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8')
  assert.ok(!/retrieveStream|\/stream/.test(src))
})

test('GET /stream répond 404', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const home = fs.mkdtempSync(join(os.tmpdir(), 'ada-dash-'))
  const child = spawn('node', [SCRIPT, '--port', String(port)], {
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: home }, stdio: 'ignore',
  })
  try {
    let status = 0
    for (let i = 0; i < 40 && !status; i++) {
      await new Promise(r => setTimeout(r, 150))
      status = await new Promise(resolve => {
        http.get({ host: '127.0.0.1', port, path: '/stream' }, res => { res.resume(); resolve(res.statusCode) })
          .on('error', () => resolve(0))
      })
    }
    assert.equal(status, 404)
  } finally {
    child.kill()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
