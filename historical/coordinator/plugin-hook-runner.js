#!/usr/bin/env node
'use strict'
/**
 * coordinator/plugin-hook-runner.js — N6 (re-vérif 2026-10-09).
 *
 * Exécute le `check(cmd)` d'un hook de plugin VÉRIFIÉ dans un processus enfant lancé par
 * plugin-sdk.runVerifiedHook() avec un environnement minimal (aucune clé API, aucun secret)
 * et un délai d'expiration. Le contenu vérifié (hash + signature) arrive par stdin : le
 * fichier n'est pas relu sur disque (pas de TOCTOU entre vérification et exécution).
 *
 * stdin  : { path: string, content: base64, cmd: string }
 * stdout : une ligne JSON { block?: boolean, warn?: boolean, reason?: string } ou `null`
 */
const Module = require('node:module')
const { dirname } = require('node:path')

function readStdin() {
  return require('node:fs').readFileSync(0, 'utf8')
}

function main() {
  const input = JSON.parse(readStdin())
  const m = new Module(input.path, null)
  m.filename = input.path
  m.paths = Module._nodeModulePaths(dirname(input.path))
  m._compile(Buffer.from(input.content, 'base64').toString('utf8'), input.path)
  const exp = m.exports
  const check = typeof exp === 'function' ? exp : (exp && typeof exp.check === 'function' ? exp.check : null)
  if (!check) { process.stdout.write('null\n'); return }
  const r = check(String(input.cmd))
  const out = r && typeof r === 'object'
    ? { block: r.block === true, warn: r.warn === true, reason: typeof r.reason === 'string' ? r.reason.slice(0, 500) : '' }
    : null
  process.stdout.write(JSON.stringify(out) + '\n')
}

try { main() } catch (e) {
  process.stderr.write(`plugin-hook-runner: ${e && e.message ? e.message : String(e)}\n`)
  process.exitCode = 1
}
