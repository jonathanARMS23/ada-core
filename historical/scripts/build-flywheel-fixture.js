#!/usr/bin/env node
'use strict'
/**
 * scripts/build-flywheel-fixture.js — D19 : construit la fixture CI du flywheel.
 *
 *   node .claude/scripts/build-flywheel-fixture.js [--out <dir>] [--check]
 *
 * Écrit (reproductible, contenu figé ci-dessous) dans tests/fixtures/flywheel-bank/ :
 *   - trajectories.json : 8 entrées (6 conventions/leçons pertinentes + 2 distracteurs)
 *   - anchors.json      : 6 ancres (mêmes requêtes que flywheel-anchors.json, markers
 *                         ancrés sur le texte de la fixture)
 *   - baseline.json     : score obtenu en reconstruisant le bank dans un sandbox
 *                         (flywheel.runFixtureCheck → fixture-eval) — refusé si < 100 %.
 * --check : n'écrit rien ; échoue si les fichiers versionnés diffèrent du contenu figé.
 * Ne touche JAMAIS le bank réel (sandbox CLAUDE_CONFIG_DIR/HOME temporaire).
 */
const fs = require('fs')
const path = require('path')

const FIXTURE_TRAJECTORIES = [
  { kind: 'convention', summary: 'Toute table métier SaaS a un uuid PK, des timestamps et une colonne workspace_id (multi-tenant).' },
  { kind: 'convention', summary: 'Activer RLS sur chaque table exposée ; policies par workspace_id.' },
  { kind: 'convention', summary: 'Jamais de secrets dans le code : variables d\'environnement et gestionnaire de secrets uniquement.' },
  { kind: 'convention', summary: 'Les montants financiers sont stockés en entiers _cents (minor units), jamais en float.' },
  { kind: 'trajectory', phase: 'schema', agent: 'db', verdict: 'success', summary: 'users table avec RLS et uuid PK créée, policies par workspace_id.' },
  { kind: 'trajectory', phase: 'backend', agent: 'nestjs', verdict: 'success', summary: 'Pagination keyset/cursor des listes : réponse { items, nextCursor }, jamais OFFSET.' },
  { kind: 'trajectory', phase: 'frontend', agent: 'nextjs', verdict: 'success', summary: 'Page de connexion Next.js avec formulaire accessible et état de chargement.' },
  { kind: 'trajectory', phase: 'deploy', agent: 'devops', verdict: 'success', summary: 'Image Docker multi-stage et workflow GitHub Actions de build.' },
]

const FIXTURE_ANCHORS = {
  _note: 'Fixture CI du flywheel (D19) — générée par scripts/build-flywheel-fixture.js. Ne pas éditer à la main : modifier le script puis le relancer.',
  frozen: true,
  k: 5,
  anchors: [
    { id: 'schema-users-rls', query: 'créer la table users avec RLS et UUID PK', expectedMarkers: ['RLS', 'uuid', 'users table avec RLS'] },
    { id: 'secrets-env', query: "gérer les secrets et variables d'environnement", expectedMarkers: ['secrets'] },
    { id: 'workspace-tenant', query: 'workspace_id multi-tenant table métier SaaS', expectedMarkers: ['workspace_id', 'uuid PK'] },
    { id: 'pagination-cursor', query: 'pagination des listes avec curseur cursor keyset', expectedMarkers: ['keyset/cursor', 'nextCursor'] },
    { id: 'money-cents', query: 'stockage des montants financiers argent prix', expectedMarkers: ['_cents', 'minor units'] },
    { id: 'login-page', query: 'page de connexion login Next.js formulaire', expectedMarkers: ['Page de connexion'] },
  ],
}

const json = (o) => JSON.stringify(o, null, 2) + '\n'

function main(argv) {
  const oi = argv.indexOf('--out')
  const out = path.resolve(oi >= 0 ? argv[oi + 1] : path.join(__dirname, '..', 'tests', 'fixtures', 'flywheel-bank'))
  const files = { 'trajectories.json': json(FIXTURE_TRAJECTORIES), 'anchors.json': json(FIXTURE_ANCHORS) }

  if (argv.includes('--check')) {
    const drift = Object.entries(files).filter(([f, c]) => { try { return fs.readFileSync(path.join(out, f), 'utf8') !== c } catch { return true } })
    if (drift.length) { console.error(`fixture désynchronisée : ${drift.map(([f]) => f).join(', ')} — relancer build-flywheel-fixture.js`); return 1 }
    console.log('fixture à jour')
    return 0
  }

  fs.mkdirSync(out, { recursive: true })
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(out, f), c)

  // Baseline : mesure réelle dans un sandbox (baseline provisoire = 0 pour lancer le check).
  const fw = require('../coordinator/flywheel.js')
  fs.writeFileSync(path.join(out, 'baseline.json'), json({ score: 0, k: FIXTURE_ANCHORS.k, ts: null, anchors: {} }))
  const r = fw.runFixtureCheck(out)
  if (!r.result) { console.error(`évaluation impossible : ${r.error}`); return 1 }
  const anchors = Object.fromEntries(r.result.anchors.map((a) => [a.id, a.recall]))
  if (r.result.score < 1 - 1e-9 && !argv.includes('--force')) {
    const miss = r.result.anchors.filter((a) => a.recall < 1).map((a) => `${a.id} (manque ${a.missing.join(', ')})`)
    console.error(`fixture non verte (${(r.result.score * 100).toFixed(1)} %) : ${miss.join(' ; ')} — corriger le contenu ou --force`)
    return 1
  }
  fs.writeFileSync(path.join(out, 'baseline.json'), json({ score: r.result.score, k: r.result.k, ts: null, anchors }))
  console.log(`fixture écrite : ${out} — ${FIXTURE_TRAJECTORIES.length} trajectoires, ${FIXTURE_ANCHORS.anchors.length} ancres, score ${(r.result.score * 100).toFixed(1)} %`)
  return 0
}

if (require.main === module) process.exit(main(process.argv.slice(2)))
module.exports = { FIXTURE_TRAJECTORIES, FIXTURE_ANCHORS, main }
