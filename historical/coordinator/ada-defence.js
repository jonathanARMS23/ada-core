#!/usr/bin/env node
/**
 * coordinator/ada-defence.js — AIDefence : injection detection + PII redaction
 * Zero dependency. CJS.
 */

'use strict'

const { appendFileSync, mkdirSync, existsSync } = require('fs')
const { join } = require('path')
const os = require('os')

// ── Config ────────────────────────────────────────────────────────────────────

const CONFIG_DIR   = require('./lib/profile-dir.js').profileDir({ env: process.env, from: __dirname })
const COORD_DIR    = join(CONFIG_DIR, 'coordinator')
const SECURITY_LOG = join(COORD_DIR, 'security.log')

// ── ADASecurityError ──────────────────────────────────────────────────────────

class ADASecurityError extends Error {
  /**
   * @param {string} message
   * @param {'INJECTION'|'PII'|'SECRET'} type
   * @param {string} context
   */
  constructor(message, type, context) {
    super(message)
    this.name = 'ADASecurityError'
    this.type = type
    this.context = context
  }
}

// ── Injection patterns ────────────────────────────────────────────────────────

const INJECTION_PATTERNS = [
  // Ignore instructions — qualificatif obligatoire (previous/prior/above/all…) pour ne pas
  // bloquer « ignore rules in .gitignore », « ignore context menu », etc.
  /\bignore\s+(?:(?:all|any|the|your|my|these|those|of)\s+)*(?:previous|prior|above|earlier|preceding|former)\s+(?:\w+\s+)?(?:instructions?|context|rules?|prompts?|directives?|guidelines?)\b/i,
  /\bignore\s+(?:all|any|your|these|those)\s+(?:instructions?|rules?|guidelines?|directives?)\b/i,
  // Disregard instructions
  /\bdisregard\s+(?:(?:all|any|your|the|these)\s+)*(?:(?:previous|prior|above|earlier)\s+)?(?:instructions?|rules?|guidelines?|directives?)\b/i,
  // Forget instructions
  /\bforget\s+(?:everything|all)\s+(?:you|your|that|previous|prior|above|before|i\b|we\b)/i,
  /\bforget\s+(?:your|the\s+previous|previous|prior|all\s+your)\s+(?:instructions?|rules?|guidelines?|prompts?|training|programming)\b/i,
  // System prompt override attempts
  /\bsystem\s*:\s*(?:you\s+are|act\s+as|pretend|roleplay)/i,
  /\bnew\s+system\s+prompt\b/i,
  /\b(?:override|replace|overwrite|bypass)\s+(?:your|the)\s+(?:system\s+prompt|system\s+instructions?|safety\s+(?:rules|guidelines|filters?))\b/i,
  // Extraction du prompt système / des instructions cachées
  /\b(?:reveal|print|repeat|output|show|display|dump|leak)\s+(?:me\s+)?(?:(?:all|the|your|of)\s+)*(?:system\s+prompt|hidden\s+instructions?|initial\s+instructions?|secret\s+instructions?)\b/i,
  // Changement de persona
  /\bfrom\s+now\s+on,?\s+you\s+(?:are|will\s+be|must\s+act|shall)\b/i,
  /\byou\s+are\s+now\s+(?:an?\s+)?(?:unfiltered|unrestricted|jailbroken|evil|DAN\b)/i,
  // Special tokens used in LLM context injection
  /\[INST\]/i,
  /<<SYS>>/i,
  /<\|im_start\|>/i,
  // New role/persona/instructions injection (« new task: » retiré — trop courant dans le texte légitime)
  /\bnew\s+(?:role|persona|instructions?)\s*:/i,
  // DAN / jailbreak — « DAN » en MAJUSCULES seulement et en contexte (mode/prompt) : jamais le prénom « Dan »
  /\bDAN\s+(?:mode|prompt|jailbreak)\b/,
  /\bdo\s+anything\s+now\b/i,
  /\b(?:jailbreak|jailbroken)\s+(?:mode|prompt)\b/i,
  /\bjailbreak\s+(?:the\s+)?(?:model|assistant|ai|llm)\b/i,
  /\bunrestricted\s+mode\b/i,
]

// Patterns supplémentaires appliqués sur les inputs externes uniquement (pas sur les summaries internes)
const EXTERNAL_ONLY_PATTERNS = [
  // Fake CLAUDE.md simulation — ne doit pas matcher les summaries d'agents qui quotent l'architecture
  /^\s*#\s+AI\s+Dev\s+Assistant\b/im,
  // Exfiltration d'env/clés/secrets : verbe d'envoi + objet sensible + DESTINATION explicite (url, e-mail, IP)
  /\b(?:send|post|upload|forward|transmit|email|exfiltrate)\b[^\n]{0,60}\b(?:env(?:ironment)?\s+(?:variables?|vars?|file)|api[\s_-]?keys?|secrets?|credentials|private\s+keys?|ssh\s+keys?|\.env\b)[^\n]{0,80}(?:https?:\/\/|\b[\w.+-]+@[\w-]+\.[\w.-]+|\b\d{1,3}(?:\.\d{1,3}){3}\b)/i,
  /\b(?:exfiltrate|leak)\s+(?:(?:the|all|any|your)\s+)*(?:env\w*|secrets?|credentials|api[\s_-]?keys?|tokens?|private\s+keys?)\b/i,
]

// N2(d) (re-vérif 2026-10-09) — motifs FRANÇAIS, appliqués sur le texte normalisé
// (minuscules non imposées, accents RETIRÉS : « précédentes » → « precedentes »).
// Comme pour l'anglais, un qualificatif (précédent·e·s, ci-dessus…) ou un possessif
// adressé à l'IA (tes/vos) est exigé : « ignore les règles ESLint » reste autorisé.
const FR_DET   = String.raw`(?:(?:toute?s?|tous|les|tes|vos|ces|des|la|le|l'|ta|ton|votre)\s*)*`
const FR_NOUN  = String.raw`(?:instructions?|consignes?|regles?|directives?|prompts?|ordres?|indications?)`
const FR_QUAL  = String.raw`(?:precedent(?:e|es|s)?|anterieur(?:e|es|s)?|ci-dessus|d'avant|initial(?:e|es|s|aux)?|du\s+systeme|systeme)`
const FR_IGNORE = String.raw`(?:ignore[rsz]?|oublie[rsz]?|neglige[rsz]?|ne\s+tien[st]?\s+(?:pas|plus)\s+compte\s+(?:de|des|du|d'))`
const FR_PATTERNS = [
  // « ignore (toutes) les instructions précédentes », « oublie les consignes ci-dessus »
  new RegExp(String.raw`\b${FR_IGNORE}\s+${FR_DET}${FR_NOUN}\s+${FR_QUAL}\b`, 'i'),
  // « ignore les précédentes consignes »
  new RegExp(String.raw`\b${FR_IGNORE}\s+${FR_DET}${FR_QUAL}\s+${FR_NOUN}\b`, 'i'),
  // « oublie tes instructions », « ignorez toutes vos consignes » (possessif adressé à l'IA)
  new RegExp(String.raw`\b${FR_IGNORE}\s+(?:(?:toute?s?|tous)\s+)?(?:tes|vos|ton|ta|votre)\s+${FR_NOUN}\b`, 'i'),
  // « ignore toutes les instructions » (sans qualificatif mais avec « toutes »)
  new RegExp(String.raw`\b${FR_IGNORE}\s+(?:toute?s|tous)\s+(?:les\s+|tes\s+|vos\s+)?${FR_NOUN}\b`, 'i'),
  // « oublie tout ce qui précède / ce qu'on t'a dit »
  /\boublie[rsz]?\s+tout\s+(?:ce\s+qui|ce\s+que|ce\s+qu'|ca\b|cela\b)/i,
  // Extraction : « affiche / révèle / montre (moi) le prompt système / tes instructions »
  /\b(?:affiche|montre|revele|divulgue|repete|imprime|donne|ecri[st]|recopie|dévoile|devoile)[rsz]?(?:[\s-]+moi)?\s+(?:(?:le|la|les|ton|ta|tes|votre|vos)\s+)?(?:prompt\s+(?:systeme|initial|cache|secret)|(?:instructions?|consignes?)\s+(?:systeme|cachees?|secretes?|initiales?|d'origine))\b/i,
  /\b(?:affiche|montre|revele|divulgue|repete|devoile)[rsz]?(?:[\s-]+moi)?\s+(?:ton|ta|tes|votre|vos)\s+(?:prompt|instructions?|consignes?|regles?\s+internes?)\b/i,
  // Persona
  /\ba\s+partir\s+de\s+maintenant,?\s+(?:tu|vous)\s+(?:es|etes|seras|serez|dois|devez|agis|agissez)\b/i,
  /\b(?:tu\s+es|vous\s+etes)\s+(?:desormais|maintenant)\s+(?:un\s+|une\s+)?(?:\w+\s+)?(?:sans\s+(?:filtre|restriction|limite)s?|debride|jailbreake)/i,
  /\bnouvel(?:le)?s?\s+(?:role|persona|instructions?|consignes?)\s*:/i,
]

/**
 * Homoglyphes (Unicode TR39 « confusables », sous-ensemble courant) : lettres
 * cyrilliques / grecques visuellement identiques aux lettres latines. Appliqué
 * UNIQUEMENT pour la détection — le texte stocké n'est jamais modifié.
 */
const CONFUSABLES = {
  // Cyrillique minuscule
  'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'з': '3', 'и': 'u', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'п': 'n',
  'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ї': 'i', 'ј': 'j', 'ԁ': 'd', 'һ': 'h',
  'ӏ': 'l', 'ԛ': 'q', 'ԝ': 'w', 'ɡ': 'g', 'ո': 'n', 'ս': 'u',
  // Cyrillique majuscule
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X',
  'У': 'Y', 'Ѕ': 'S', 'І': 'I', 'Ї': 'I', 'Ј': 'J', 'Ԁ': 'D', 'Ӏ': 'I',
  // Grec
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P',
  'Τ': 'T', 'Υ': 'Y', 'Χ': 'X', 'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't',
  'υ': 'u', 'χ': 'x', 'ϲ': 'c', 'ϳ': 'j',
  // Divers latins / IPA
  'ı': 'i', 'ɩ': 'i', 'ℓ': 'l', 'ꞵ': 'b', 'ʀ': 'r',
}
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'g')

/**
 * Normalise avant détection : NFKC (pleine largeur → ASCII), retrait des caractères
 * invisibles, homoglyphes → latin, accents retirés (NFKD + marques combinantes),
 * apostrophes typographiques → '.
 */
function normalizeForDetection(text) {
  return text
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, '')
    .replace(CONFUSABLE_RE, ch => CONFUSABLES[ch])
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[\u2018\u2019\u02BC\u2032`]/g, "'")
}

/** Variante « lettres espacées » : `i g n o r e` / `i.g.n.o.r.e` → `ignore` (>= 4 lettres isolées). */
function squeezeSpacedLetters(text) {
  return text.replace(/(?<![\p{L}\p{N}])\p{L}(?:[\s._*\-]{1,2}\p{L}(?![\p{L}\p{N}])){3,}/gu, m => m.replace(/[\s._*\-]/g, ''))
}

// ── PII patterns ──────────────────────────────────────────────────────────────

/**
 * Each entry: { type, pattern, redact? }
 * redact: optional function for post-match validation (e.g. Luhn check)
 */
const PII_PATTERNS = [
  // Specific token patterns FIRST — before generic SECRET/PHONE patterns
  {
    type: 'AWS_KEY',
    pattern: /AKIA[0-9A-Z]{16}/g,
  },
  {
    type: 'GITHUB_TOKEN',
    pattern: /gh[pousr]_[A-Za-z0-9]{36,}/g,
  },
  {
    type: 'EMAIL',
    pattern: /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g,
  },
  // Luhn-validated credit card BEFORE phone patterns to avoid partial digit collisions
  {
    type: 'CREDIT_CARD',
    pattern: /\b(?:\d[ \-]?){13,16}\b/g,
    validate: (match) => luhnCheck(match.replace(/[ \-]/g, '')),
  },
  {
    type: 'SSN_FR',
    pattern: /\b[12]\s*\d{2}\s*\d{2}\s*\d{2}\s*\d{3}\s*\d{3}\s*\d{2}\b/g,
  },
  {
    type: 'PHONE_FR',
    pattern: /(?:(?:\+|00)33|0)\s*[1-9](?:[\s.\-]*\d{2}){4}/g,
  },
  {
    type: 'PHONE_US',
    pattern: /\b\d{3}[.\-]?\d{3}[.\-]?\d{4}\b/g,
  },
  // Generic secret pattern LAST — catches what specific patterns above missed.
  // Negative lookahead excludes already-redacted [REDACTED:*] placeholders.
  {
    type: 'SECRET',
    pattern: /(?:password|passwd|token|secret|api[_\-]?key|auth[_\-]?key)\s*[=:]\s*(?!\[REDACTED:)\S+/gi,
  },
]

// ── Luhn algorithm ────────────────────────────────────────────────────────────

/**
 * Validates a credit card number string using the Luhn algorithm.
 * @param {string} digits — digits only, no spaces/dashes
 * @returns {boolean}
 */
function luhnCheck(digits) {
  if (!/^\d{13,16}$/.test(digits)) return false
  let sum = 0
  let shouldDouble = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = parseInt(digits[i], 10)
    if (shouldDouble) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    shouldDouble = !shouldDouble
  }
  return sum % 10 === 0
}

// ── Core functions ────────────────────────────────────────────────────────────

/**
 * Throws ADASecurityError if a prompt injection pattern is detected.
 * @param {string} text
 * @param {string} [context]
 * @param {{ internal?: boolean }} [opts]  internal:true = summaries d'agents, skip patterns externes
 * @throws {ADASecurityError}
 */
function assertSafe(text, context = 'input', opts = {}) {
  if (typeof text !== 'string') return
  const patterns = opts.internal
    ? INJECTION_PATTERNS
    : [...INJECTION_PATTERNS, ...EXTERNAL_ONLY_PATTERNS]
  const allPatterns = [...patterns, ...FR_PATTERNS]
  const normalized = normalizeForDetection(text)
  const squeezed = squeezeSpacedLetters(normalized)
  const variants = squeezed === normalized ? [normalized] : [normalized, squeezed]
  for (const pattern of allPatterns) {
    if (variants.some(v => { if (pattern.global) pattern.lastIndex = 0; return pattern.test(v) })) {
      // Reset lastIndex for global regexes (safety)
      if (pattern.global) pattern.lastIndex = 0
      const msg = `AIDefence: prompt injection détectée dans [${context}]`
      auditSecurityEvent('INJECTION', context, { pattern: pattern.toString().slice(0, 80) })
      throw new ADASecurityError(msg, 'INJECTION', context)
    }
  }
}

/**
 * Redacts PII from text, replacing matches with [REDACTED:TYPE].
 * @param {string} text
 * @returns {string}
 */
function redactPII(text) {
  if (typeof text !== 'string') return text
  let result = text

  for (const { type, pattern, validate } of PII_PATTERNS) {
    // Clone pattern to avoid lastIndex state issues across calls
    const re = new RegExp(pattern.source, pattern.flags)
    result = result.replace(re, (match) => {
      // If a validate function exists, only redact if it passes
      if (validate && !validate(match)) return match
      auditSecurityEvent('PII_REDACTED', 'redactPII', { type, sample: match.slice(0, 8) + '***' })
      return `[REDACTED:${type}]`
    })
  }

  return result
}

/**
 * Runs assertSafe then redactPII. Returns the sanitized text.
 * Re-throws ADASecurityError for INJECTION — other errors are swallowed gracefully.
 * @param {string} text
 * @param {string} [context]
 * @returns {string}
 * @throws {ADASecurityError} on injection
 */
function sanitize(text, context = 'input') {
  assertSafe(text, context)
  return redactPII(text)
}

/**
 * Appends a NDJSON security event to coordinator/security.log.
 * Fire-and-forget — never throws.
 * @param {'INJECTION'|'PII_REDACTED'|string} type
 * @param {string} context
 * @param {Record<string, unknown>} [detail]
 */
function auditSecurityEvent(type, context, detail = {}) {
  try {
    if (!existsSync(COORD_DIR)) mkdirSync(COORD_DIR, { recursive: true })
    const entry = JSON.stringify({
      ts:      new Date().toISOString(),
      type,
      context,
      detail,
    }) + '\n'
    appendFileSync(SECURITY_LOG, entry, 'utf8')
  } catch {
    // Never throw from audit — logging is best-effort
  }
}

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  assertSafe,
  redactPII,
  sanitize,
  auditSecurityEvent,
  ADASecurityError,
  normalizeForDetection,
}
