'use strict'
/**
 * coordinator/deliverables.js — Mesure FINALE L3 (défaut 2) : un run de pipeline finissait
 * `completed` / code 0 alors que des couches demandées manquaient (pipeline `test` : des tests
 * et un TRANSFERS_SPEC.md, ni migration ni service). Rien ne comparait les livrables à la tâche.
 *
 * À la fin d'un pipeline, `checkDeliverables` compare les livrables ATTENDUS aux fichiers
 * réellement produits (sorties `outputs.files` des phases, cf. phase-context) :
 *   - attendus, déduits (a) des phases terminées qui déclarent `produces` dans pipelines.json,
 *     (b) des artefacts annoncés par la tâche : chemin de fichier cité (`db/migrations/001.sql`,
 *     `src/transfers.js`, `test/x.test.js`) ou verbe de production suivi d'un livrable
 *     (« implémente le service », « crée la migration », « écris les tests ») ;
 *   - catégories : `schema` (schéma/migration), `source` (code source), `tests`.
 * Manque ⇒ le run passe `completed_with_errors` avec la liste dans `state.missingDeliverables`.
 *
 * Vérification impossible (aucune phase n'a rapporté ses sorties — run piloté hors exécuteur)
 * ou pipeline sans phase productrice (revue, audit) ⇒ aucun verdict, jamais de faux manque.
 * Fonctions pures, zéro I/O, zéro LLM.
 */

const KINDS = /** @type {const} */ (['schema', 'source', 'tests'])
const LABELS = { schema: 'schéma / migration', source: 'code source', tests: 'tests' }

const CODE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|py|go|rs|java|kt|kts|rb|php|cs|swift|scala|ex|exs|dart|vue|svelte)$/i

/**
 * Catégorie d'un fichier produit (chemin relatif au projet), ou null (doc, config, autre).
 * @param {string} p
 * @returns {'schema'|'source'|'tests'|null}
 */
function kindOfPath(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')
  if (!s) return null
  const base = s.split('/').pop() || ''
  if (/\.sql$/i.test(s) || /\.prisma$/i.test(s) || /(?:^|\/)migrations?\//i.test(s)) return 'schema'
  if (/(?:^|\/)(?:tests?|__tests__|specs?|e2e)\//i.test(s) || /\.(?:test|spec|e2e-spec)\.[a-z0-9]+$/i.test(base) ||
      /^test_.*\.py$/i.test(base) || /_test\.(?:go|py|rb)$/i.test(base)) return CODE_EXT_RE.test(base) ? 'tests' : null
  if (CODE_EXT_RE.test(base)) return 'source'
  return null
}

function normalize(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
}

// Chemins cités dans la tâche : segment/…/fichier.ext (au moins un « / »), ou fichier.test.ext.
const PATH_RE = /(?:^|[\s`'"(«])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]+|[\w.-]+\.(?:test|spec)\.[A-Za-z0-9]+)(?=$|[\s`'")»,.;:])/g
const VERB_RE = /^(?:implemente\w*|implementer|implement(?:s|ed|ing)?|cree[rz]?|creer|create[sd]?|construi\w*|build(?:s|ing)?|develop\w*|genere[rz]?|generer|generate[sd]?|ajoute[rz]?|add(?:s|ing)?|ecri[st]?|ecrire|write|writes|scaffold\w*)$/
const NOUN_KIND = [
  { kind: 'schema', re: /^(?:migrations?|schemas?|ddl)$/ },
  { kind: 'source', re: /^(?:services?|endpoints?|controllers?|controleurs?|resolvers?|repositor(?:y|ies)|handlers?)$/ },
  { kind: 'tests', re: /^(?:tests?|specs?)$/ },
]

/**
 * Artefacts annoncés par la tâche.
 * @param {string|null|undefined} description
 * @returns {Map<string, string[]>} catégorie → indices (chemins cités ou mot déclencheur)
 */
function announcedByTask(description) {
  /** @type {Map<string, string[]>} */
  const out = new Map()
  const add = (k, why) => { if (!out.has(k)) out.set(k, []); if (!out.get(k).includes(why)) out.get(k).push(why) }
  const text = String(description || '')
  for (const m of text.matchAll(PATH_RE)) {
    const k = kindOfPath(m[1])
    if (k) add(k, m[1])
  }
  const words = normalize(text).split(/[^a-z0-9-]+/).filter(Boolean)
  for (let i = 0; i < words.length; i++) {
    if (!VERB_RE.test(words[i])) continue
    // Premier livrable nommé après le verbe (≤ 8 mots) : « écris les tests du service » ⇒ tests.
    for (const w of words.slice(i + 1, i + 9)) {
      const hit = NOUN_KIND.find(n => n.re.test(w))
      if (hit) { add(hit.kind, `${words[i]} … ${w}`); break }
    }
  }
  return out
}

/**
 * @param {{ state: object, pipelineDef: { phases: Array<{id:string, agent?:string, produces?:string[]}> },
 *           expectsDeliverable?: (o:{agent?:string, phaseId?:string}) => boolean }} o
 * @returns {{ verifiable: boolean, reason?: string, expected: string[], produced: Record<string,string[]>,
 *             missing: Array<{kind:string, label:string, source:string[]}> }}
 */
function checkDeliverables({ state, pipelineDef, expectsDeliverable }) {
  const phases = (state && state.phases) || {}
  const defs = (pipelineDef && Array.isArray(pipelineDef.phases)) ? pipelineDef.phases : []
  const none = reason => ({ verifiable: false, reason, expected: [], produced: {}, missing: [] })

  // Pipeline sans phase productrice (revue, audit…) : aucun livrable à exiger.
  const producer = defs.some(d => Array.isArray(d.produces) && d.produces.length) ||
    (typeof expectsDeliverable === 'function' && defs.some(d => expectsDeliverable({ agent: (phases[d.id] && phases[d.id].agent) || d.agent, phaseId: d.id })))
  if (!producer) return none('aucune phase productrice dans le pipeline')

  // Sorties rapportées : sans aucune, la vérification est impossible (jamais un faux manque).
  const reported = Object.values(phases).filter(p => p && p.status === 'completed' && p.outputs && Array.isArray(p.outputs.files))
  if (!reported.length) return none('aucune phase n\'a rapporté ses fichiers produits')

  /** @type {Record<string,string[]>} */
  const produced = { schema: [], source: [], tests: [] }
  for (const p of reported) {
    for (const f of p.outputs.files) {
      if (!f || f.change === 'deleted') continue
      const k = kindOfPath(f.path)
      if (k && !produced[k].includes(f.path)) produced[k].push(f.path)
    }
  }

  /** @type {Map<string,string[]>} */
  const expected = new Map()
  for (const d of defs) {
    const st = phases[d.id]
    if (!st || st.status !== 'completed' || !Array.isArray(d.produces)) continue
    for (const k of d.produces) if (KINDS.includes(k)) {
      if (!expected.has(k)) expected.set(k, [])
      expected.get(k).push(`phase ${d.id}`)
    }
  }
  const desc = (state.args && state.args.description) || state.description || ''
  for (const [k, why] of announcedByTask(desc)) {
    if (!expected.has(k)) expected.set(k, [])
    expected.get(k).push(...why.map(w => `tâche : ${w}`))
  }

  const missing = KINDS.filter(k => expected.has(k) && produced[k].length === 0)
    .map(k => ({ kind: k, label: LABELS[k], source: expected.get(k).slice(0, 5) }))
  return { verifiable: true, expected: KINDS.filter(k => expected.has(k)), produced, missing }
}

/** Ligne lisible : « schéma / migration (tâche : db/migrations/001.sql), code source (…) ». */
function formatMissing(missing) {
  return (missing || []).map(m => `${m.label}${m.source && m.source.length ? ` (${m.source.join(', ')})` : ''}`).join(' ; ')
}

module.exports = { checkDeliverables, announcedByTask, kindOfPath, formatMissing, KINDS }
