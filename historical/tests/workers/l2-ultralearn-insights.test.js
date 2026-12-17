'use strict'
/**
 * Mesure L2 (2026-10-09) — ultralearn :
 *  - `memory/global/insights.md` est écrit mais JAMAIS relu : le bloc de recall était
 *    identique avant/après ultralearn (sha égal sur 3 requêtes) ;
 *  - termes extraits non informatifs (`rence`, `occurre`, `current`) : découpe `\W+` qui
 *    coupe les mots accentués + auto-alimentation par les trajectoires `topic`.
 * Cible : insights écrits dans le bank (trajectoires `insight`) ⇒ le recall change ;
 * tokenisation Unicode ; trajectoires `topic`/`insight` exclues de l'entrée.
 * Profil et HOME jetables ; analyse LLM désactivée (aucun appel de modèle).
 *
 * Re-mesure RM3 (2026-10-09) — ce test amorçait lui-même `bank-state.json`, fichier que
 * `bank.store` n'écrit plus depuis la migration SQLite : il masquait le défaut (ultralearn
 * lisait un fichier jamais écrit ⇒ 0 insight en production). Il part désormais d'un
 * `bank.db` RÉEL alimenté par l'API bank, sans aucun `bank-state.json`.
 */
const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const { join } = require('node:path')

// realpath : le worker vérifie que le projet est sous $HOME par chemin réel (macOS /var → /private/var).
const TMP = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'ada-l2-ul-')))
const PROFILE = join(TMP, '.claude')
const PROJ = join(TMP, 'proj')
fs.mkdirSync(join(PROFILE, 'coordinator'), { recursive: true })
fs.mkdirSync(PROJ, { recursive: true })
process.env.HOME = TMP
process.env.CLAUDE_CONFIG_DIR = PROFILE
process.env.AI_DEV_PROJECT = PROJ
process.env.ADA_CONFIG_PATH = join(TMP, 'ada.json')
process.env.OLLAMA_HOST = 'http://127.0.0.1:9'
fs.writeFileSync(process.env.ADA_CONFIG_PATH, JSON.stringify({ ultralearn: { llm: false } }))

const TRAJ = [
  { phase: 'apply', agent: 'db', verdict: 'failure', summary: 'erreur: relation "outbox" does not exist — fix: créer la table outbox avant le trigger des commandes' },
  { phase: 'apply', agent: 'db', verdict: 'failure', summary: 'erreur: relation "outbox" does not exist pendant la migration orders' },
  { phase: 'schema', agent: 'db', verdict: 'success', summary: 'solution: pagination keyset sur created_at et id pour la table orders' },
  { phase: 'topic', agent: 'wiki', verdict: 'success', summary: 'Domaine récurrent : Architecture (24 occurrences, récurrence élevée, sessions current)' },
  { phase: 'topic', agent: 'wiki', verdict: 'success', summary: 'Domaine récurrent : Memory System (24 occurrences, récurrence élevée, sessions current)' },
]
const BANK_STATE = join(PROFILE, 'coordinator', 'bank-state.json')

const bank = require('../../coordinator/bank.js')
// bank.db réel, alimenté par l'API bank (aucun fichier JSON écrit à la main).
for (const t of TRAJ) bank.store(t.phase, t.agent, t.verdict, t.summary, {})
const ul = require('../../workers/ultralearn.js')

after(() => fs.rmSync(TMP, { recursive: true, force: true }))

describe('L2 — ultralearn : insights relus via le bank', () => {
  test('RM3 — entrée lue dans bank.db (API bank), jamais dans bank-state.json', () => {
    assert.ok(fs.existsSync(join(PROFILE, 'coordinator', 'bank.db')), 'bank.db réel créé par bank.store')
    assert.ok(!fs.existsSync(BANK_STATE), 'aucun bank-state.json (ni écrit par le test, ni par bank.store)')
    const { decisions, errors } = ul.readLearningEntries()
    assert.ok(errors.some(e => /outbox/.test(e)), 'échecs lus depuis bank.db')
    assert.ok(decisions.some(e => /keyset/.test(e)), 'succès lus depuis bank.db')
    assert.ok(ul.readBankInsights(), 'synthèse lue depuis bank.db')
    const src = fs.readFileSync(join(__dirname, '../../workers/ultralearn.js'), 'utf8')
    assert.doesNotMatch(src, /bank-state\.json/, 'ultralearn ne lit plus bank-state.json')
  })

  test('le recall change après ultralearn (trajectoire insight dans le bank)', () => {
    // bank non vide avant (sinon la comparaison est triviale)
    bank.store('apply', 'db', 'success', 'migration orders appliquée avec la table outbox', {})
    const q = 'migration orders table outbox trigger'
    const before = bank.buildRecallBlock(q)
    ul.run()
    const insights = bank.retrieve(q, { phase: 'insight', limit: 10 })
    assert.ok(insights.length >= 1, 'au moins un insight stocké dans le bank')
    assert.ok(insights.every(t => t.agent === 'ultralearn'))
    const after = bank.buildRecallBlock(q)
    assert.notEqual(after, before, 'le bloc de recall doit changer après ultralearn')
    assert.match(after, /outbox/)
  })
  test('ultralearn rejoué : insights non dupliqués', () => {
    const n = bank.retrieve('outbox', { phase: 'insight', limit: 50 }).length
    ul.run()
    assert.equal(bank.retrieve('outbox', { phase: 'insight', limit: 50 }).length, n)
  })
  test('termes extraits : mots entiers (Unicode), jamais de fragments ; topics exclus', () => {
    const { decisions, patterns, errors } = ul.readLearningEntries()
    const all = [...decisions, ...patterns, ...errors]
    assert.ok(!all.some(e => /Domaine récurrent/.test(e)), 'trajectoires topic exclues de l’entrée')
    const terms = ul.extractKeyTerms([...all, 'Récurrence et occurrence : récurrence, occurrence.']).map(t => t.term)
    for (const bad of ['rence', 'occurre', 'current', 'currence']) assert.ok(!terms.includes(bad), `fragment ${bad} : ${terms.join(', ')}`)
    assert.ok(terms.includes('récurrence') || terms.includes('occurrence'), terms.join(', '))
  })
})
