'use strict'
/**
 * coordinator/git-head.js — lecture de HEAD (commit, branche, racine) SANS lancer
 * `git`, directement dans le répertoire `.git`.
 *
 * Mesure L4 (latence `POST /tasks` → 1re phase : 1 364 ms, seuil 1 s) : `run.init`
 * lançait trois `git` synchrones (`log -1`, `rev-parse --abbrev-ref HEAD`,
 * `rev-parse --show-toplevel` du seed du routeur), ~200 ms chacun dans le
 * control-server. La lecture des fichiers coûte < 1 ms. Repli sur `git` si la
 * forme n'est pas reconnue (ref absente des fichiers, objet inattendu).
 */

const fs = require('fs')
const path = require('path')

const HASH_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/

/**
 * Remonte depuis `cwd` jusqu'au répertoire contenant `.git` (dossier, ou fichier
 * `gitdir:` d'un worktree / sous-module).
 * @returns {{ root: string, gitDir: string, commonDir: string } | null}
 */
function findGitDir(cwd = process.cwd()) {
  let dir = path.resolve(cwd)
  for (;;) {
    const dotGit = path.join(dir, '.git')
    let st = null
    try { st = fs.statSync(dotGit) } catch {}
    if (st && st.isDirectory()) return { root: dir, gitDir: dotGit, commonDir: dotGit }
    if (st && st.isFile()) {
      const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))
      if (!m) return null
      const gitDir = path.resolve(dir, m[1].trim())
      let commonDir = gitDir
      try { commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()) } catch {}
      return { root: dir, gitDir, commonDir }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function readRef(g, ref) {
  for (const base of [g.gitDir, g.commonDir]) {
    try {
      const v = fs.readFileSync(path.join(base, ref), 'utf8').trim()
      if (HASH_RE.test(v)) return v
    } catch {}
  }
  try {
    for (const line of fs.readFileSync(path.join(g.commonDir, 'packed-refs'), 'utf8').split('\n')) {
      const [hash, name] = line.trim().split(' ')
      if (name === ref && HASH_RE.test(hash)) return hash
    }
  } catch {}
  return null
}

/**
 * HEAD du dépôt contenant `cwd`.
 * @returns {{ root: string, commit: string|null, branch: string|null } | null} null hors dépôt
 */
function readHead(cwd = process.cwd()) {
  const g = findGitDir(cwd)
  if (!g) return null
  let head
  try { head = fs.readFileSync(path.join(g.gitDir, 'HEAD'), 'utf8').trim() } catch { return { root: g.root, commit: null, branch: null } }
  const m = /^ref:\s*(\S+)$/.exec(head)
  if (m) {
    const ref = m[1]
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    return { root: g.root, commit: readRef(g, ref), branch }
  }
  // HEAD détachée : même convention que `git rev-parse --abbrev-ref HEAD`.
  return { root: g.root, commit: HASH_RE.test(head) ? head : null, branch: 'HEAD' }
}

/** Repli `git` (forme non reconnue). @returns {{ commit: string|null, branch: string|null }} */
function readHeadWithGit(cwd = process.cwd()) {
  const { spawnSync } = require('child_process')
  const r = spawnSync('git', ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' })
  if (r.status !== 0) return { commit: null, branch: null }
  const [commit, branch] = r.stdout.trim().split('\n')
  return { commit: commit || null, branch: branch || null }
}

/**
 * Commit (12 caractères) et branche pour `state.json` : fichiers d'abord,
 * `git` seulement si la ref n'a pas pu être résolue.
 */
function headInfo(cwd = process.cwd()) {
  const h = readHead(cwd)
  if (!h) return { commitHash: null, branch: null }
  let { commit, branch } = h
  if (!commit) {
    const g = readHeadWithGit(cwd)
    commit = g.commit
    branch = branch || g.branch
  }
  return { commitHash: commit ? commit.slice(0, 12) : null, branch }
}

module.exports = { findGitDir, readHead, headInfo }
