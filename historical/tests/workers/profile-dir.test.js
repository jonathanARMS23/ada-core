'use strict'
/** E04 — résolution du profil pour cost-report / metrics / dashboard (jamais ~/.claude en dur). */
const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')

const WORKERS = join(__dirname, '..', '..', 'workers')
const { resolveConfigDir } = require(join(WORKERS, 'profile-dir.js'))

let home
before(() => { home = mkdtempSync(join(tmpdir(), 'ada-profile-dir-')) })
after(() => rmSync(home, { recursive: true, force: true }))

describe('resolveConfigDir', () => {
  test('CLAUDE_CONFIG_DIR gagne', () => assert.equal(resolveConfigDir({ CLAUDE_CONFIG_DIR: '/x/y', ADA_ACTIVE_PROFILE: 'p' }, home), '/x/y'))
  test('ADA_ACTIVE_PROFILE ensuite', () => assert.equal(resolveConfigDir({ ADA_ACTIVE_PROFILE: 'claude-demo' }, home), join(home, '.claude-demo')))
  test('~/.ada.json activeProfile ensuite', () => {
    writeFileSync(join(home, '.ada.json'), JSON.stringify({ activeProfile: 'claude-zed' }))
    assert.equal(resolveConfigDir({}, home), join(home, '.claude-zed'))
  })
  test('nom de profil dangereux ignoré → repli ~/.claude', () => {
    assert.equal(resolveConfigDir({ ADA_ACTIVE_PROFILE: '../../etc' }, join(home, 'vide')), join(home, 'vide', '.claude'))
    assert.equal(resolveConfigDir({}, join(home, 'vide')), join(home, 'vide', '.claude'))
  })
})

describe('metrics.js dans un HOME sans CLAUDE_CONFIG_DIR', () => {
  test('lit les runs du profil actif de ~/.ada.json, pas ~/.claude', () => {
    const h = mkdtempSync(join(home, 'm-'))
    writeFileSync(join(h, '.ada.json'), JSON.stringify({ activeProfile: 'claude-zed' }))
    mkdirSync(join(h, '.claude-zed', 'runs', 'r1'), { recursive: true })
    writeFileSync(join(h, '.claude-zed', 'runs', 'r1', 'state.json'), JSON.stringify({ pipeline: 'feature', phases: {} }))
    mkdirSync(join(h, '.claude', 'runs', 'autre'), { recursive: true })
    writeFileSync(join(h, '.claude', 'runs', 'autre', 'state.json'), JSON.stringify({ pipeline: 'feature', phases: {} }))
    const script = join(h, 'probe.js')
    writeFileSync(script, `const m=require(${JSON.stringify(join(WORKERS, 'metrics.js'))});process.stdout.write(JSON.stringify(m.loadRuns().map(r=>r.id)))`)
    const env = { PATH: process.env.PATH, HOME: h }
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), ['r1'])
  })
})

describe('plus de ~/.claude en dur', () => {
  for (const f of ['metrics.js', 'cost-report.js', 'dashboard.js']) {
    test(f, () => {
      const src = readFileSync(join(WORKERS, f), 'utf8')
      assert.ok(!/join\([^)]*'\.claude'\)/.test(src), `${f} : join(..., '.claude') littéral`)
      assert.ok(!/'\.claude', 'coordinator'/.test(src))
      assert.match(src, /profile-dir\.js/)
    })
  }
})
