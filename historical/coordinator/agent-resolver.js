'use strict'
/**
 * coordinator/agent-resolver.js — Résolution des agents d'un profil d'équipe.
 *
 * Un slug d'agent est résolu dans `<agentsDir>` avec la même précédence que
 * Claude Code et `scripts/generate-agent-manifest.mjs` :
 *   1. `<slug>.md` au premier niveau ;
 *   2. sinon `<slug>/CLAUDE.md`.
 * `full/` et `stubs/` ne sont PAS des emplacements de résolution (variantes
 * de lazy-loading) : un agent qui n'y vit que là est introuvable.
 *
 * `checkProfiles()` vérifie chaque profil de `teams/profiles.json` et rend la
 * liste des agents absents, avec un indice de repli explicite (ex. bundle SEO
 * non installé → `ada seo install`). Consommé par `ada doctor` et `ada status`.
 */
const { existsSync, readFileSync, statSync } = require('node:fs')
const { join } = require('node:path')

/** Bundles optionnels : préfixe de slug → commande qui les installe. */
const OPTIONAL_BUNDLES = [
  { prefix: 'seo-', bundle: 'claude-seo', install: 'ada seo install' },
]

function isFile(p) {
  try { return statSync(p).isFile() } catch { return false }
}

/**
 * @param {string} agentsDir
 * @param {string} slug
 * @returns {string|null} chemin résolu, ou null
 */
function resolveAgent(agentsDir, slug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(slug || ''))) return null
  const top = join(agentsDir, `${slug}.md`)
  if (isFile(top)) return top
  const sub = join(agentsDir, slug, 'CLAUDE.md')
  if (isFile(sub)) return sub
  return null
}

/** Indice de repli pour un agent absent. */
function hintFor(slug) {
  const b = OPTIONAL_BUNDLES.find((x) => slug.startsWith(x.prefix))
  if (b) return { optional: true, bundle: b.bundle, fix: b.install }
  return { optional: false, bundle: null, fix: 'réinstaller ADA (install.sh) — agent natif manquant' }
}

/**
 * @param {string} profilesPath chemin de teams/profiles.json
 * @returns {Record<string, {description?:string, agents:string[]}>}
 */
function loadProfiles(profilesPath) {
  if (!existsSync(profilesPath)) return {}
  const raw = JSON.parse(readFileSync(profilesPath, 'utf8'))
  const out = {}
  for (const [name, p] of Object.entries(raw.team_profiles || {})) {
    if (name.startsWith('_') || !p || !Array.isArray(p.agents)) continue
    out[name] = p
  }
  return out
}

/**
 * @param {{agentsDir:string, profilesPath:string}} opts
 * @returns {{total:number, ok:string[], broken:Array<{profile:string, missing:string[], optional:boolean, fix:string}>}}
 */
function checkProfiles({ agentsDir, profilesPath }) {
  const profiles = loadProfiles(profilesPath)
  const ok = []
  const broken = []
  for (const [name, p] of Object.entries(profiles)) {
    const missing = p.agents.filter((a) => !resolveAgent(agentsDir, a))
    if (missing.length === 0) { ok.push(name); continue }
    const hints = missing.map(hintFor)
    const optional = hints.every((h) => h.optional)
    const fix = [...new Set(hints.map((h) => h.fix))].join(' ; ')
    broken.push({ profile: name, missing, optional, fix })
  }
  return { total: Object.keys(profiles).length, ok, broken }
}

/** Formate un résumé une ligne par profil incomplet. */
function formatBroken(broken) {
  return broken.map((b) =>
    `profil ${b.profile} : agents absents ${b.missing.join(', ')} → ${b.fix}` +
    (b.optional ? ' (repli : solo sans agent spécialisé)' : ''))
}

module.exports = { resolveAgent, checkProfiles, loadProfiles, formatBroken, OPTIONAL_BUNDLES }

if (require.main === module) {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(__dirname, '..')
  const agentsDir = join(configDir, 'agents')
  let profilesPath = join(configDir, 'teams', 'profiles.json')
  if (!existsSync(profilesPath)) profilesPath = join(__dirname, '..', 'teams', 'profiles.json')
  const r = checkProfiles({ agentsDir, profilesPath })
  if (process.argv.includes('--json')) { console.log(JSON.stringify(r, null, 2)) } else {
    console.log(`${r.ok.length}/${r.total} profils résolus`)
    for (const l of formatBroken(r.broken)) console.log(`  ⚠ ${l}`)
  }
  process.exit(r.broken.some((b) => !b.optional) ? 1 : 0)
}
