'use strict'
/**
 * coordinator/codex-bin.js — détection du binaire Codex (vérif. réelle 2026-10-09).
 *
 * L'ancien chemin par défaut `/Applications/ChatGPT.app/Contents/Resources/codex`
 * n'existe plus : l'app ChatGPT embarque désormais Codex CLI sous
 * `Resources/codex-cli/` (layout décrit par `codex-package.json` :
 * `entrypoint: "bin/codex"`, un script sh qui exécute
 * `CodexCLI.app/Contents/MacOS/codex`).
 *
 * Ordre : `ADA_CODEX_BIN` > `codex` dans le PATH > `~/.local/bin/codex` >
 * binaire embarqué de l'app ChatGPT (entrypoint du package, puis exécutable
 * Mach-O de CodexCLI.app). Aucun lancement ici : simple résolution de chemin.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const CHATGPT_APPS = ['/Applications/ChatGPT.app', path.join('~', 'Applications', 'ChatGPT.app')]

const realFs = {
  isFile: p => { try { return fs.statSync(p).isFile() } catch { return false } },
  readFile: p => { try { return fs.readFileSync(p, 'utf8') } catch { return null } },
}

/** Candidats « binaire embarqué » de l'app ChatGPT (macOS), dans l'ordre. */
function embeddedCandidates(platform = process.platform, home = os.homedir(), xfs = realFs) {
  if (platform !== 'darwin') return []
  const out = []
  for (const app of CHATGPT_APPS) {
    const root = path.join(app.startsWith('~') ? path.join(home, app.slice(2)) : app, 'Contents', 'Resources', 'codex-cli')
    let entry = 'bin/codex'
    try {
      const pkg = JSON.parse(xfs.readFile(path.join(root, 'codex-package.json')) || 'null')
      if (pkg && typeof pkg.entrypoint === 'string' && !pkg.entrypoint.includes('..')) entry = pkg.entrypoint
    } catch { /* package illisible : point d'entrée par défaut */ }
    out.push(path.join(root, entry), path.join(root, 'CodexCLI.app', 'Contents', 'MacOS', 'codex'))
  }
  return [...new Set(out)]
}

/**
 * @param {{env?:object, platform?:string, home?:string, fs?:{isFile:(p:string)=>boolean, readFile:(p:string)=>string|null}}} [o]
 * @returns {string|undefined}
 */
function resolveCodexBin(o = {}) {
  const env = o.env || process.env
  const platform = o.platform || process.platform
  const home = o.home || os.homedir()
  const xfs = o.fs || realFs
  if (env.ADA_CODEX_BIN) return env.ADA_CODEX_BIN
  const exe = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex']
  const sep = platform === 'win32' ? ';' : ':'
  const fromPath = String(env.PATH || '').split(sep).filter(Boolean).flatMap(d => exe.map(n => path.join(d, n)))
  const candidates = [...fromPath, path.join(home, '.local', 'bin', 'codex'), ...embeddedCandidates(platform, home, xfs)]
  return candidates.find(c => xfs.isFile(c))
}

module.exports = { resolveCodexBin, embeddedCandidates }
