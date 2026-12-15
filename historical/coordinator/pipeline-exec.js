'use strict'
/**
 * coordinator/pipeline-exec.js — mesure réelle L3 (2026-10-09, défaut 1) : exécution HEADLESS
 * d'un pipeline côté noyau. Avant, `ada run --pipeline <p> --execute` initialisait le run puis
 * affichait « piloté par Claude Code » : hors de la boucle Nest, rien ne déroulait un pipeline.
 *
 * Boucle (même contrat que la boucle Nest `orchestration-loop.service.ts`) :
 *   run.js next --json
 *     → compensation en attente (`awaitingApproval`) / décision requise : arrêt propre, consigne ;
 *     → aucune phase prête mais `retryPending` : run.js wait-retry (backoff), puis next ;
 *     → phases prêtes : parallèle borné si la topologie est parallel_mesh (ou adaptive sur une
 *       base parallel_mesh), sinon une à une ; chaque phase :
 *         run.js start → executePhase (moteur/modèle/agent de la phase) →
 *         run.js done --tokens --cost --outputs-json | run.js fail --retry --tokens --cost
 *   jusqu'à épuisement ; statut final lu dans state.json.
 *
 * Le prompt de chaque phase porte la description de la tâche, les consignes de phase, le
 * mandat de revue en topologie adaptive (défaut 3) et les sorties des phases amont (défaut 2).
 * Toutes les dépendances d'I/O sont injectées (`runJs`, `readState`, `executePhase`) : testable
 * sans moteur, et `ada.js` ne fait que brancher les vraies implémentations.
 */

const { renderUpstreamContext } = require('./phase-context.js')
const { formatMissing } = require('./deliverables.js')
const { RUN_PROTOCOL } = require('./lib/run-protocol.js')

const TERMINAL_STOP = new Set(['awaiting_approval', 'needs_decision'])
/** R-CORE-17 — réessais d'un `run.js fail` refusé (backoff 0,5 s, 1 s, 2 s). */
const FAIL_RETRIES = 3
const EXIT = { completed: 0, completed_with_errors: 4, failed: 1, awaiting_approval: 5, needs_decision: 5 }

/** Prompt utilisateur d'une phase (jumeau noyau de `AgentPromptService.buildPhasePrompt`). */
function buildPhasePrompt({ description, pipeline, runId, phase, maxSection = 4000 }) {
  const parts = [
    `Tâche: ${description || '(aucune description — voir les sorties amont)'}`,
    `Pipeline: ${pipeline} · Run: ${runId}`,
    `Phase courante: ${phase.phaseId} (agent: ${phase.agent})${phase.label ? ` — ${phase.label}` : ''}`,
    'Exécute le rôle de cette phase pour la tâche ci-dessus.',
  ]
  if (typeof phase.phaseContext === 'string' && phase.phaseContext) parts.push('', `Consignes de la phase:\n${phase.phaseContext.slice(0, maxSection)}`)
  if (phase.retryContext) {
    let rc = ''
    try { rc = JSON.stringify(phase.retryContext).slice(0, 2000) } catch { rc = '' }
    if (rc) parts.push('', `Contexte de relance (échec précédent):\n${rc}`)
  }
  if (phase.reviewMandate && typeof phase.reviewMandate.text === 'string') parts.push('', phase.reviewMandate.text.slice(0, maxSection * 2))
  const up = renderUpstreamContext(phase.upstreamContext)
  if (up) parts.push('', up)
  return parts.join('\n')
}

function parseJson(text) {
  try { return JSON.parse(String(text || '').trim()) } catch { return null }
}

async function mapBounded(items, limit, fn) {
  const out = new Array(items.length)
  let i = 0
  const worker = async () => { for (;;) { const k = i++; if (k >= items.length) return; out[k] = await fn(items[k]) } }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return out
}

function baseTopology(next) {
  return next.topology === 'adaptive' ? next.adaptive?.baseTopology : next.topology
}

// The host owns I/O, receipts and approval policy. The coordinator owns the
// bounded iteration and supplies the same topology to both hosts.
async function drivePhases({ maxIterations, signal, readNext, step }) {
  for (let i = 0; i < maxIterations; i++) {
    if (signal?.aborted) return { reason: 'aborted' }
    const next = await readNext()
    const outcome = await step(next, baseTopology(next ?? {}))
    if (outcome?.done) return { reason: 'stopped', value: outcome.value }
  }
  return { reason: signal?.aborted ? 'aborted' : 'limit' }
}

/** Message d'arrêt sur compensation en attente / décision requise. */
function stopMessage(runId, next, status) {
  const lines = []
  for (const a of (next && next.awaitingApproval) || []) {
    lines.push(`Compensation « ${a.phaseId} » (pour « ${a.compensationFor} ») en attente d'approbation humaine${a.approvalDeadline ? ` — échéance ${a.approvalDeadline}` : ''}.`)
    if (a.warning) lines.push(`  ${a.warning}`)
    lines.push(`  Approuver : node coordinator/run.js compensation ${runId} ${a.phaseId} approve`)
    lines.push(`  Refuser   : node coordinator/run.js compensation ${runId} ${a.phaseId} skip`)
  }
  for (const d of (next && next.needsDecision) || []) {
    lines.push(`Compensation « ${d.phaseId} » : décision humaine requise (${(d.approval && d.approval.decision) || 'inconnue'}).`)
  }
  if (!lines.length) lines.push(`Run ${runId} en ${status} — décision humaine requise (node coordinator/run.js status ${runId}).`)
  return lines.join('\n')
}

/**
 * @param {{runId:string, pipeline:string, description?:string|null,
 *          runJs:(args:string[])=>{status:number|null, stdout:string, stderr?:string},
 *          readState:()=>object,
 *          executePhase:(phase:object, prompt:string)=>Promise<{ok:boolean, summary?:string, tokens?:number, cost?:number,
 *            error?:string|null, retryable?:boolean, doneFlags?:string[], failFlags?:string[], outputs?:object|null}>,
 *          concurrency?:number, maxWaitMs?:number, maxIterations?:number, log?:(m:string)=>void}} o
 * @returns {Promise<{status:string, exitCode:number, message:string, phasesRun:string[], missingDeliverables?:object[]}>}
 */
async function executePipeline(o) {
  const log = o.log || (() => {})
  const phasesRun = []
  const concurrency = Math.max(1, Number(o.concurrency) || 2)
  const maxWaitMs = Number(o.maxWaitMs) > 0 ? Number(o.maxWaitMs) : 10 * 60_000
  const end = (status, message) => ({ status, exitCode: EXIT[status] ?? 1, message, phasesRun })

  const runOne = async (phase, next) => {
    const st = o.runJs(['start', o.runId, phase.phaseId])
    // R-CORE-04 — code 3 : la phase est déjà exécutée par un autre processus vivant (jamais 2 fois).
    if (st.status === 3) return { stop: end('failed', `phase « ${phase.phaseId} » déjà exécutée par un autre processus vivant — exécution concurrente refusée`) }
    if (st.status !== 0) return { stop: end('failed', `start refusé pour « ${phase.phaseId} » (code ${st.status}) ${String(st.stderr || st.stdout || '').trim().slice(0, 300)}`) }
    log(`→ phase ${phase.phaseId} (agent ${phase.agent})`)
    phasesRun.push(phase.phaseId)
    let r
    try {
      r = await o.executePhase(phase, buildPhasePrompt({ description: o.description ?? next.description, pipeline: o.pipeline, runId: o.runId, phase }))
    } catch (e) {
      r = { ok: false, error: `exécuteur : ${e && e.message ? e.message : String(e)}`, tokens: 0, cost: 0 }
    }
    const tokens = String(Math.max(0, Math.round(Number(r.tokens) || 0)))
    const cost = String(Math.max(0, Number(r.cost) || 0))
    if (r.ok) {
      const outFlags = r.outputs ? ['--outputs-json', JSON.stringify(r.outputs)] : []
      const d = o.runJs(['done', o.runId, phase.phaseId, String(r.summary || 'ok').slice(0, 1900), '--tokens', tokens, '--cost', cost, ...(r.doneFlags || []), ...outFlags])
      if (d.status !== 0) return { stop: end('failed', `done refusé pour « ${phase.phaseId} » (code ${d.status}) — budget ou garde noyau : ${String(d.stderr || d.stdout || '').trim().slice(0, 300)}`) }
      log(`✓ phase ${phase.phaseId} — ${tokens} tokens, $${cost}`)
      return {}
    }
    // Le noyau décide du retry (pipelines.json maxRetries) — lot T : seulement pour un échec
    // rejouable ; un refus déterministe (`retryable: false` : plafond de dépense, aucun moteur
    // éligible, mode API non pris en charge) n'est jamais relancé.
    // R-CORE-17 — un `fail` refusé (verrou tenu, état illisible) n'est plus ignoré : réessais
    // bornés avec backoff, puis arrêt `failed` avec le message du noyau (jamais de run zombie).
    const failArgs = ['fail', o.runId, phase.phaseId, String(r.error || 'échec').slice(0, 2000), ...(r.retryable === false ? [] : ['--retry']), '--tokens', tokens, '--cost', cost, ...(r.failFlags || [])]
    let fr = o.runJs(failArgs)
    for (let k = 0; fr.status !== 0 && k < FAIL_RETRIES; k++) {
      await new Promise(res => setTimeout(res, (o.failBackoffMs ?? 500) * 2 ** k))
      fr = o.runJs(failArgs)
    }
    log(`✗ phase ${phase.phaseId} : ${String(r.error || 'échec').slice(0, 300)}`)
    if (fr.status !== 0) return { stop: end('failed', `fail refusé pour « ${phase.phaseId} » après ${FAIL_RETRIES + 1} essais (code ${fr.status}) : ${String(fr.stderr || fr.stdout || '').trim().slice(0, 300)} — phase restée running : node coordinator/run.js reset-status ${o.runId} ${phase.phaseId}`) }
    return {}
  }

  // R-CORE-14 — poignée de main : le run.js piloté (copie runtime du profil) parle-t-il le même
  // contrat que cet exécuteur (copie du dépôt) ? Version différente ⇒ refus explicite ; runtime
  // antérieur à la poignée de main (aucune réponse JSON) ⇒ avertissement seulement.
  const proto = parseJson((o.runJs(['protocol']) || {}).stdout)
  if (proto && typeof proto.protocol === 'number' && proto.protocol !== RUN_PROTOCOL) {
    return end('failed', `run.js du profil au contrat ${proto.protocol}, exécuteur au contrat ${RUN_PROTOCOL} — resynchroniser le runtime (install.sh) avant d'exécuter`)
  }
  if (!proto) log(`⚠ run.js du profil sans poignée de main (contrat < ${RUN_PROTOCOL}) — runtime probablement en retard sur le dépôt (install.sh)`)

  const maxIterations = Number(o.maxIterations) || 500
  const stopped = value => ({ done: true, value })
  let nextCode
  const outcome = await drivePhases({
    maxIterations,
    readNext: () => {
      const result = o.runJs(['next', o.runId, '--json'])
      nextCode = result.status
      return result.status === 0 ? parseJson(result.stdout) : null
    },
    async step(next, topology) {
      if (!next) return stopped(end('failed', `run.js next --json illisible (code ${nextCode})`))
      const state = o.readState()
      if (state && TERMINAL_STOP.has(state.status)) return stopped(end(state.status, stopMessage(o.runId, next, state.status)))
      if ((next.awaitingApproval || []).length) return stopped(end('awaiting_approval', stopMessage(o.runId, next, 'awaiting_approval')))
      if ((next.needsDecision || []).length) return stopped(end('needs_decision', stopMessage(o.runId, next, 'needs_decision')))
      const failedRequired = Object.entries((state && state.phases) || {}).find(([, ph]) => ph && ph.status === 'failed' && ph.required !== false)
      if (failedRequired) return stopped(end('failed', `phase requise « ${failedRequired[0]} » en échec : ${String(failedRequired[1].error || '').slice(0, 300)}`))

      const ready = Array.isArray(next.ready) ? next.ready : []
      if (ready.length === 0) {
        if (!(next.retryPending || []).length) return stopped()
        const pendingIds = next.retryPending.map(p => p.phaseId).join(', ')
        log(`… attente du backoff de retry (${pendingIds})`)
        const wait = o.runJs(['wait-retry', o.runId, '--max-ms', String(maxWaitMs), '--json'])
        if (wait.status === 4) return stopped(end('failed', `retry : échéance au-delà de ${maxWaitMs} ms (${pendingIds})`))
        return
      }

      const batch = topology === 'parallel_mesh' ? ready : [ready[0]]
      const results = await mapBounded(batch, concurrency, phase => runOne(phase, next))
      const stop = results.find(result => result?.stop)
      if (stop) return stopped(stop.stop)
    },
  })
  if (outcome.value) return outcome.value

  const final = o.readState() || {}
  const status = final.status || 'failed'
  if (TERMINAL_STOP.has(status)) {
    const nr = o.runJs(['next', o.runId, '--json'])
    return end(status, stopMessage(o.runId, nr.status === 0 ? parseJson(nr.stdout) : null, status))
  }
  if (status === 'completed' || status === 'completed_with_errors') {
    // Mesure FINALE L3 (défaut 2) — livrables attendus absents : listés, code de sortie non nul.
    const missing = Array.isArray(final.missingDeliverables) ? final.missingDeliverables : []
    const r = end(status, `Run ${o.runId} ${status}${missing.length ? ` — livrables attendus absents : ${formatMissing(missing)}` : ''}`)
    return missing.length ? { ...r, missingDeliverables: missing } : r
  }
  const pending = Object.entries(final.phases || {}).filter(([, ph]) => ph && ['pending', 'running', 'retrying'].includes(ph.status)).map(([id]) => id)
  return end('failed', `Run ${o.runId} arrêté en ${status}${pending.length ? ` — phases non exécutées : ${pending.join(', ')}` : ''}`)
}

module.exports = { executePipeline, buildPhasePrompt, mapBounded, drivePhases, EXIT }
