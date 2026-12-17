'use strict'
/**
 * coordinator/phase-context.js — mesures réelles L3 (2026-10-09, rapport-mesure-L3.md
 * « Défauts produit ») : fonctions PURES (aucune I/O) partagées par `run.js` (next --json,
 * RPC `run.next`), l'exécuteur de pipeline headless (`pipeline-exec.js`) et, en jumeau
 * TypeScript, la boucle Nest (`agent-prompt.service.ts`).
 *
 *  - défaut 2 : aucune phase ne recevait le travail de la précédente (chaque phase
 *    régénérait tout). `sanitizeOutputs` borne les sorties déclarées au `done`
 *    (fichiers + extrait/diff court + message final) ; `upstreamContextFor` assemble,
 *    pour une phase prête, les sorties de ses phases AMONT (dépendances transitives),
 *    bornées en taille ; `renderUpstreamContext` les rend pour un prompt.
 *  - défaut 4 : la checklist `sql-rls` était renvoyée pour un Dockerfile ou un fichier TS.
 *    `detectReviewDomains` déduit la pile du livrable (sql / docker / ts / autre) ;
 *    `mandateApplies` filtre les mandats de `review-mandates.json` par `stacks`.
 *  - défaut 3 : `topology: adaptive` n'était lu par aucun exécuteur. `renderReviewMandate`
 *    produit le bloc « Mandat de revue (ADR-023) » que les exécuteurs injectent dans les
 *    phases de revue — depuis D-5 (ADR-033) aussi en topologie figée, avec la consigne
 *    `REVIEW_FIX_CONSIGNE` pour les phases `reviewFixes`.
 */

const FILE_CHANGES = new Set(['created', 'modified', 'deleted', 'touched'])
const LIMITS = { files: 30, path: 300, excerpt: 1500, finalMessage: 2000, outputKey: 80 }
/** Phases de revue (repli si review-mandates.json ne les déclare pas). */
const DEFAULT_REVIEW_PHASE_IDS = ['safety', 'review', 'verify', 'fixes', 'deps', 'scan', 'diagnose']

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')

/**
 * Sorties déclarées d'une phase (`run.js done --outputs-json`), validées et bornées.
 * @param {unknown} raw objet ou chaîne JSON
 * @returns {{finalMessage:string, files:Array<{path:string, change:string, excerpt:string}>}|null}
 */
function sanitizeOutputs(raw) {
  let o = raw
  if (typeof o === 'string') { try { o = JSON.parse(o) } catch { return null } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const files = Array.isArray(o.files) ? o.files.slice(0, LIMITS.files).map(f => {
    if (!f || typeof f !== 'object') return null
    const p = str(f.path, LIMITS.path)
    if (!p) return null
    return { path: p, change: FILE_CHANGES.has(f.change) ? f.change : 'touched', excerpt: str(f.excerpt, LIMITS.excerpt) }
  }).filter(Boolean) : []
  const finalMessage = str(o.finalMessage, LIMITS.finalMessage)
  if (!files.length && !finalMessage) return null
  return { finalMessage, files }
}

/** Ancêtres (dépendances transitives) d'une phase, dans l'ordre du pipeline. */
function ancestorsOf(pipelineDef, phaseId) {
  const phases = (pipelineDef && pipelineDef.phases) || []
  const byId = new Map(phases.map(p => [p.id, p]))
  const seen = new Set()
  const stack = [...((byId.get(phaseId) || {}).depends || [])]
  while (stack.length) {
    const id = stack.pop()
    if (seen.has(id) || id === phaseId) continue
    seen.add(id)
    stack.push(...((byId.get(id) || {}).depends || []))
  }
  return phases.filter(p => seen.has(p.id)).map(p => p.id)
}

/**
 * Contexte inter-phases d'une phase prête : sorties des phases amont TERMINÉES
 * (fichiers + extrait, `outputKey` si déclaré, message final), borné à `maxChars`
 * (JSON sérialisé). `null` si aucune phase amont n'a produit de sortie.
 */
function upstreamContextFor(state, pipelineDef, phaseId, { maxChars = 8000 } = {}) {
  const defs = new Map(((pipelineDef && pipelineDef.phases) || []).map(p => [p.id, p]))
  const phases = []
  for (const id of ancestorsOf(pipelineDef, phaseId)) {
    const ph = state && state.phases && state.phases[id]
    if (!ph || ph.status !== 'completed') continue
    const out = ph.outputs || null
    const finalMessage = str((out && out.finalMessage) || ph.summary || '', LIMITS.finalMessage)
    const files = out && Array.isArray(out.files) ? out.files.map(f => ({ ...f })) : []
    if (!finalMessage && !files.length) continue
    const def = defs.get(id) || {}
    phases.push({
      phaseId: id, agent: ph.agent || def.agent || null, label: def.label || null,
      ...(typeof def.outputKey === 'string' && def.outputKey ? { outputKey: def.outputKey.slice(0, LIMITS.outputKey) } : {}),
      finalMessage, files,
    })
  }
  if (!phases.length) return null
  const ctx = { phases, truncated: false }
  // Borne : on divise par deux extraits et messages (les plus anciens d'abord touchés
  // au même rythme), puis on retire des fichiers, jusqu'à tenir dans `maxChars`.
  for (let i = 0; i < 24 && JSON.stringify(ctx).length > maxChars; i++) {
    ctx.truncated = true
    let shrunk = false
    for (const p of ctx.phases) {
      for (const f of p.files) if (f.excerpt.length > 60) { f.excerpt = f.excerpt.slice(0, Math.floor(f.excerpt.length / 2)) + '…'; shrunk = true }
      if (p.finalMessage.length > 200) { p.finalMessage = p.finalMessage.slice(0, Math.floor(p.finalMessage.length / 2)) + '…'; shrunk = true }
    }
    if (!shrunk) {
      const biggest = ctx.phases.reduce((a, b) => (b.files.length > a.files.length ? b : a))
      if (biggest.files.length > 1) biggest.files.pop()
      else { for (const p of ctx.phases) for (const f of p.files) f.excerpt = ''; if (JSON.stringify(ctx).length > maxChars) ctx.phases.shift() }
      if (!ctx.phases.length) return null
    }
  }
  return ctx
}

/** Rend le contexte amont pour un prompt d'agent (texte). */
function renderUpstreamContext(ctx) {
  if (!ctx || !Array.isArray(ctx.phases) || !ctx.phases.length) return ''
  const lines = ['Sorties des phases amont (travail déjà fait : réutilise-le, ne le régénère pas) :']
  for (const p of ctx.phases) {
    lines.push('', `### Phase ${p.phaseId}${p.agent ? ` (agent ${p.agent})` : ''}${p.outputKey ? ` — sortie « ${p.outputKey} »` : ''}`)
    if (p.finalMessage) lines.push(`Message final : ${p.finalMessage}`)
    if (p.files && p.files.length) {
      lines.push('Fichiers :')
      for (const f of p.files) {
        lines.push(`- ${f.change} ${f.path}`)
        if (f.excerpt) lines.push('```', f.excerpt, '```')
      }
    }
  }
  if (ctx.truncated) lines.push('', '(contexte tronqué — lire les fichiers du projet pour le détail)')
  return lines.join('\n')
}

const DOMAIN_PATTERNS = [
  ['sql', /\.sql\b|\b(?:sql|postgres(?:ql)?|supabase|rls|row[- ]level security|plpgsql)\b|\b(?:create|alter)\s+table\b/i],
  ['docker', /\bdockerfile\b|\bdocker(?:-compose)?\b|\.dockerignore\b|\bcontainerfile\b/i],
  ['ts', /\.tsx?\b|\btypescript\b|\btsconfig\b/i],
]
/**
 * Pile(s) du livrable examiné, déduite(s) des textes fournis (description de la tâche,
 * messages et CHEMINS des fichiers amont — jamais leur contenu). `['autre']` si aucune.
 * @param {string[]} texts
 */
function detectReviewDomains(texts) {
  const blob = (texts || []).filter(t => typeof t === 'string').join('\n')
  const found = DOMAIN_PATTERNS.filter(([, re]) => re.test(blob)).map(([d]) => d)
  return found.length ? found : ['autre']
}

/** Textes servant à la détection de domaine d'un run (description + sorties amont). */
function domainTextsFor(state, upstream) {
  const texts = [state && state.args && (state.args.description || state.args.name)]
  for (const p of (upstream && upstream.phases) || []) {
    texts.push(p.finalMessage)
    for (const f of p.files || []) texts.push(f.path)
  }
  return texts
}

/** Un mandat de domaine s'applique-t-il aux piles détectées ? (sans `stacks` : toujours). */
function mandateApplies(def, domains) {
  if (!def || !Array.isArray(def.stacks) || !def.stacks.length) return true
  return def.stacks.some(s => (domains || []).includes(s))
}

/**
 * D-5 (ADR-033) — consigne intégrée aux phases de revue correctrices (`reviewFixes: true` dans
 * pipelines.json) des pipelines FIGÉS. Mesure finale L3 : le gain attribué à l'adaptatif venait
 * de la consigne « revois et corrige » (FIXED 100 = ADAPTIVE 100 dès que les deux l'ont).
 * Jamais pour une phase `diffOnly` (lecture seule).
 */
const REVIEW_FIX_CONSIGNE = 'Revois et corrige (D-5, ADR-033) : ne te contente pas de signaler. Pour chaque défaut réel trouvé dans le périmètre de la tâche, applique toi-même le correctif dans les fichiers du projet, puis vérifie-le (tests, build ou relecture). Ne modifie jamais un élément que la tâche spécifie nommément : signale-le dans le verdict. Termine par ton verdict et la liste des corrections appliquées.'

/**
 * Bloc « Mandat de revue (ADR-023) » injecté dans une phase de revue (topologie figée ou
 * adaptive depuis D-5) : consigne « revois et corrige » si `fixes`, addendum générique (mandat
 * large, interdiction de réécrire ce que le prompt nomme) + checklists des seuls domaines
 * correspondant au livrable.
 */
function renderReviewMandate({ statement, mandates, domains, topology = 'adaptive', fixes = false }) {
  const lines = [`Mandat de revue (ADR-023) — Topologie : ${topology} ; domaine(s) du livrable : ${(domains || ['autre']).join(', ')}`]
  if (fixes) lines.push(REVIEW_FIX_CONSIGNE)
  if (statement) lines.push(statement)
  for (const m of mandates || []) {
    if (!m || !Array.isArray(m.checklist) || !m.checklist.length) continue
    lines.push('', `Checklist « ${m.domain} » :`)
    for (const it of m.checklist) if (it && !it.superseded) lines.push(`- [${it.id}] ${it.statement}`)
  }
  return lines.join('\n')
}

module.exports = {
  sanitizeOutputs, ancestorsOf, upstreamContextFor, renderUpstreamContext,
  detectReviewDomains, domainTextsFor, mandateApplies, renderReviewMandate,
  DEFAULT_REVIEW_PHASE_IDS, LIMITS, REVIEW_FIX_CONSIGNE,
}
