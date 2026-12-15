'use strict'
/**
 * coordinator/compensation.js — compensation des phases à effet de bord (E12).
 *
 * Contrat déclaratif (pipelines.json) :
 *   { id: 'migrate-data', sideEffect: true,
 *     compensation: { phase: 'restore-snapshot', on: 'failure' } }
 *
 * Une phase référencée par `compensation.phase` est une PHASE DE COMPENSATION :
 *  - à l'init elle est `dormant` (jamais `pending`) : elle n'est donc JAMAIS prête
 *    à l'initialisation, même si ses dépendances sont satisfaites. C'était le bug
 *    de l'ancienne `rollback-expand` (`depends: []` ⇒ prête dès l'init, donc un
 *    rollback de schéma pouvait partir avant ou pendant l'`expand`) ;
 *  - elle ne se déclenche que sur ÉCHEC DÉFINITIF de la phase compensée (pas sur
 *    un échec suivi d'un retry) : statut `awaiting_approval` + échéance ;
 *  - elle exige une APPROBATION HUMAINE : `approve` ⇒ `pending` (exécutable par
 *    le DAG normal) ; `skip` (refus) ou échéance dépassée ⇒ `needs_decision`.
 *
 * Module PUR : aucune I/O. run.js (CLI), control-handlers.js (RPC) et les tests
 * l'utilisent ; la persistance et le verrou restent dans run.js.
 */

const { join } = require('path')

const DEFAULT_APPROVAL_TIMEOUT_MS = 30 * 60_000
const DECISIONS = new Set(['approve', 'skip'])

/** @returns {Set<string>} ids des phases référencées comme compensation. */
function compensationPhaseIds(pipelineDef) {
  const out = new Set()
  for (const p of pipelineDef?.phases || []) {
    if (p && p.compensation && typeof p.compensation.phase === 'string') out.add(p.compensation.phase)
  }
  return out
}

function isCompensationPhase(pipelineDef, phaseId) {
  return compensationPhaseIds(pipelineDef).has(phaseId)
}

/** Statut initial d'une phase : `dormant` pour une compensation, sinon `pending`. */
function initialStatus(pipelineDef, phaseId) {
  return isCompensationPhase(pipelineDef, phaseId) ? 'dormant' : 'pending'
}

/**
 * Délai d'approbation : env ADA_COMPENSATION_APPROVAL_TIMEOUT_MS > ~/.ada.json
 * `compensation.approvalTimeoutMs` > 30 min.
 */
function approvalTimeoutMs({ env = process.env, config = {} } = {}) {
  const fromEnv = Number(env.ADA_COMPENSATION_APPROVAL_TIMEOUT_MS)
  if (env.ADA_COMPENSATION_APPROVAL_TIMEOUT_MS != null && Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv
  const fromCfg = Number(config?.compensation?.approvalTimeoutMs)
  if (config?.compensation?.approvalTimeoutMs != null && Number.isFinite(fromCfg) && fromCfg >= 0) return fromCfg
  return DEFAULT_APPROVAL_TIMEOUT_MS
}

/** Répertoire des snapshots d'un run (jamais hors de runs/<id>/). */
function snapshotDir(runsDir, runId) {
  return join(runsDir, runId, 'snapshots')
}

/**
 * Déclenche la compensation de `failedPhaseId` (échec DÉFINITIF). Mute `state`.
 * @returns {{ phaseId: string, compensationFor: string, approvalDeadline: string } | null}
 */
function triggerOnFailure(state, pipelineDef, failedPhaseId, { now = Date.now(), timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS } = {}) {
  const def = (pipelineDef?.phases || []).find(p => p.id === failedPhaseId)
  const target = def?.compensation?.phase
  if (!target || def.compensation.on !== 'failure') return null
  const ph = state.phases?.[target]
  // Une compensation ne se déclenche qu'une fois (dormant → awaiting_approval).
  if (!ph || ph.status !== 'dormant') return null
  const approvalDeadline = new Date(now + timeoutMs).toISOString()
  ph.status = 'awaiting_approval'
  ph.compensationFor = failedPhaseId
  ph.compensationReason = state.phases[failedPhaseId]?.error || null
  ph.triggeredAt = new Date(now).toISOString()
  ph.approvalDeadline = approvalDeadline
  ph.approval = null
  state.status = 'awaiting_approval'
  return { phaseId: target, compensationFor: failedPhaseId, approvalDeadline }
}

/**
 * Décision humaine sur une compensation en attente (ou déjà en `needs_decision` :
 * approbation tardive). Mute `state`.
 * @param {'approve'|'skip'} decision
 */
function decide(state, phaseId, decision, { now = Date.now(), by = null, reason = null, force = false } = {}) {
  if (!DECISIONS.has(decision)) throw new Error(`décision invalide « ${decision} » (attendu : approve | skip)`)
  const ph = state.phases?.[phaseId]
  if (!ph) throw new Error(`phase inconnue : ${phaseId}`)
  if (ph.status !== 'awaiting_approval' && ph.status !== 'needs_decision') {
    throw new Error(`la phase ${phaseId} n'attend pas d'approbation de compensation (statut ${ph.status})`)
  }
  // Revue v4 m9 — un refus EXPLICITE est définitif : seule une décision forcée
  // (CLI `--force`, tracée) le renverse. Une échéance dépassée (`timeout`) reste
  // approuvable tardivement.
  if (ph.approval?.decision === 'skip' && !force) {
    throw new Error(`compensation ${phaseId} refusée par ${ph.approval.by || 'un humain'} : refus définitif (--force pour le renverser)`)
  }
  ph.approval = { decision, by: by || null, reason: reason || null, at: new Date(now).toISOString(), ...(force ? { forced: true } : {}) }
  if (decision === 'approve') {
    ph.status = 'pending'
    state.status = 'running'
  } else {
    ph.status = 'needs_decision'
    state.status = 'needs_decision'
  }
  return { phaseId, status: ph.status }
}

/** Échéances dépassées ⇒ `needs_decision` (résolu par timeout). @returns {string[]} */
function sweepExpired(state, { now = Date.now() } = {}) {
  const expired = []
  for (const [id, ph] of Object.entries(state.phases || {})) {
    if (ph?.status !== 'awaiting_approval' || !ph.approvalDeadline) continue
    if (Date.parse(ph.approvalDeadline) > now) continue
    ph.status = 'needs_decision'
    ph.approval = { decision: 'timeout', by: null, reason: 'aucune approbation avant l\'échéance', at: new Date(now).toISOString() }
    expired.push(id)
  }
  if (expired.length) state.status = 'needs_decision'
  return expired
}

/**
 * Remet en `dormant` une compensation NON exécutée (ou exécutée en échec) quand
 * la phase compensée est relancée (run.js retry / reset-status) : la nouvelle
 * tentative peut réussir, et la compensation ne doit redevenir exécutable QUE sur
 * un nouvel échec définitif (revue v4 M1 — jamais prête en même temps que la
 * phase qu'elle compense). Une compensation `running`/`completed` n'est pas
 * touchée. @returns {string[]}
 */
const REARMABLE = new Set(['awaiting_approval', 'needs_decision', 'pending', 'failed', 'retrying'])
function rearm(state, pipelineDef, compensatedPhaseId) {
  const def = (pipelineDef?.phases || []).find(p => p.id === compensatedPhaseId)
  const target = def?.compensation?.phase
  const ph = target ? state.phases?.[target] : null
  if (!ph || ph.compensationFor !== compensatedPhaseId) return []
  if (!REARMABLE.has(ph.status)) return []
  ph.status = 'dormant'
  for (const k of ['compensationFor', 'compensationReason', 'triggeredAt', 'approvalDeadline', 'approval', 'error', 'startedAt', 'completedAt', 'retryAt', 'retryReason']) delete ph[k]
  ph.retries = 0
  return [target]
}

/**
 * M1 — statut bloquant de la phase compensée : une compensation ne peut ni
 * démarrer ni être relancée tant que la phase qu'elle compense est encore
 * exécutable ou en cours. @returns {string|null} statut bloquant, sinon null.
 */
const ACTIVE = new Set(['pending', 'running', 'retrying'])
function compensatedPhaseBlocking(state, compensationPhaseId) {
  const forId = state.phases?.[compensationPhaseId]?.compensationFor
  if (!forId) return null
  const st = state.phases?.[forId]?.status
  return ACTIVE.has(st) ? st : null
}

/**
 * Vue pour `next --json` / RPC `run.next`.
 * M2/M3 — `snapshot` (manifeste noyau : date, sha256, taille) et fenêtre de perte :
 * restaurer le dump efface les écritures faites depuis sa prise (`--clean`).
 */
function view(state, pipelineDef, { now = Date.now(), snapshot = null } = {}) {
  const awaitingApproval = []
  const needsDecision = []
  for (const id of compensationPhaseIds(pipelineDef)) {
    const ph = state.phases?.[id]
    if (!ph) continue
    const base = {
      phaseId: id,
      agent: ph.agent,
      compensationFor: ph.compensationFor ?? null,
      reason: ph.compensationReason ?? null,
      triggeredAt: ph.triggeredAt ?? null,
    }
    if (ph.status === 'awaiting_approval') {
      const deadlineMs = Date.parse(ph.approvalDeadline)
      awaitingApproval.push({
        ...base, kind: 'compensation', approvalDeadline: ph.approvalDeadline, remainingMs: Math.max(0, deadlineMs - now),
        ...restoreImpact(state, snapshot, now),
      })
    } else if (ph.status === 'needs_decision') {
      needsDecision.push({ ...base, kind: 'compensation', approval: ph.approval ?? null, ...restoreImpact(state, snapshot, now) })
    }
  }
  return { awaitingApproval, needsDecision }
}

/** M3 — impact d'une restauration : snapshot, fenêtre de perte, avertissement. */
function restoreImpact(state, manifest, now) {
  const { lossWindow } = require('./pg-snapshot.js')
  const lw = lossWindow(state, manifest, { now })
  const snap = manifest && manifest.sha256
    ? { file: manifest.file, takenAt: manifest.takenAt, sha256: manifest.sha256, size: manifest.size }
    : null
  return { snapshot: snap, lossWindow: lw, restoreMode: 'clean', warning: lossWarning(lw) }
}

/** Texte d'avertissement affiché/approuvé par l'humain (dialogue, CLI). */
function lossWarning(lw) {
  if (!lw) return 'Snapshot introuvable ou non vérifié : la restauration sera refusée par le noyau.'
  const hhmm = lw.from.slice(11, 16)
  const min = Math.round(lw.durationMs / 60_000)
  // RM1 — l'approbation déclenche la restauration par le noyau (toujours --clean) :
  // plus de suggestion `--no-clean` (suivie par un agent en mesure, elle échoue).
  return `Approuver = restauration immédiate par le noyau du snapshot de ${hhmm} UTC (pg_restore --clean) : toutes les écritures faites depuis ${hhmm} UTC (${min} min, ${lw.phasesExecutedSince} phase(s) exécutée(s) : ${lw.phases.join(', ') || 'aucune'}) seront perdues.`
}

/**
 * Validation de schéma propre à la compensation (appelée par schema-validator).
 * @returns {string[]}
 */
function validateCompensation(phases, path) {
  const errors = []
  if (!Array.isArray(phases)) return errors
  const ids = new Set(phases.map(p => p?.id))
  const comps = compensationPhaseIds({ phases })
  phases.forEach((p, j) => {
    const c = p?.compensation
    const at = `${path}.phases[${j}]`
    if (c !== undefined && c !== null) {
      if (typeof c !== 'object' || Array.isArray(c)) { errors.push(`${at}.compensation: expected object`); return }
      if (typeof c.phase !== 'string' || !ids.has(c.phase)) errors.push(`${at}.compensation.phase: phase inconnue « ${c.phase} »`)
      if (c.on !== 'failure') errors.push(`${at}.compensation.on: seule la valeur « failure » est supportée`)
      if (p.sideEffect !== true) errors.push(`${at}.compensation: déclarée sur une phase sans sideEffect: true`)
      if (c.phase === p.id) errors.push(`${at}.compensation: une phase ne peut pas se compenser elle-même`)
      if (comps.has(p.id)) errors.push(`${at}.compensation: une phase de compensation ne peut pas être elle-même compensée`)
    }
    for (const dep of p?.depends || []) {
      if (comps.has(dep)) errors.push(`${at}.depends: « ${dep} » est une phase de compensation — aucune phase ne peut en dépendre`)
    }
  })
  return errors
}

module.exports = {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  compensationPhaseIds,
  isCompensationPhase,
  initialStatus,
  approvalTimeoutMs,
  snapshotDir,
  triggerOnFailure,
  decide,
  sweepExpired,
  rearm,
  compensatedPhaseBlocking,
  view,
  lossWarning,
  validateCompensation,
}
