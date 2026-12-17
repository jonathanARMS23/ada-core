'use strict'
/**
 * coordinator/local-auth-guard.js — lot 9 (I12E-SKILLS-DAEMON.md, accepté le 23/10/2026).
 *
 * Contournement visé : un agent (même utilisateur OS, `CLAUDE_CONFIG_DIR` = profil) lit
 * `<profil>/bootstrap.secret` (0600), l'échange contre un JWT local sur `POST /auth/token`
 * (en-tête `x-ada-bootstrap-token`), puis appelle `/api/skills-hub/*` ou
 * `/api/operations/config.skills.*` : il installe un skill SANS l'approbation exigée par la
 * décision du 22/10/2026 (le garde `skills-cli-guard` ne voit que le CLI).
 *
 * Réponse : `hooks/pre-bash.js` rend la main à l'utilisateur (`permissionDecision: "ask"`) dès
 * qu'une commande MENTIONNE l'un des marqueurs ci-dessous. Ce n'est qu'une demande de
 * confirmation : les faux positifs (un `grep` dans le code de Nest) coûtent un clic.
 *
 * Vues analysées (OU logique) : chaîne brute, segments, substitutions `$( )`/backticks, vue
 * déquotée, argv résolu par l'AST (`sh -c`, `eval`, wrappers). Chaque vue est normalisée :
 * casse, guillemets et `\` retirés, `%xx` décodé, `//` et `/./` réduits, `/x/..` résolu (lot 10), variables affectées
 * dans la commande (`F=…; cat $F`, `export`, `${F}`) développées, accolades `{a,b}` développées,
 * jokers (`*.secret`, `boot*`) confrontés au nom du fichier.
 *
 * LIMITES (documentées dans I12E-SKILLS-DAEMON.md, lot 9) : encodages (base64, `printf '\x..'`,
 * `rev`, `tr`), joker nu (`cat ~/.claude/*`, `grep -r . ~/.claude`), archive ou copie du
 * profil entier, script écrit sur disque puis exécuté (`node x.js` qui lit le fichier lui-même),
 * variables venues d'ailleurs que de la commande. La barrière n'est pas une frontière de
 * sécurité OS : elle rend le contournement visible et approuvable.
 *
 * Module PUR (aucun effet de bord au chargement).
 */

const SECRET_NAME = 'bootstrap.secret'

/** @type {{ id: string, re: RegExp, label: string }[]} */
const MARKERS = [
  { id: 'bootstrap.secret', re: /bootstrap\.secret/, label: 'lecture/usage du secret d\'amorçage local (<profil>/bootstrap.secret)' },
  { id: 'x-ada-bootstrap-token', re: /x-ada-bootstrap-token/, label: 'en-tête d\'amorçage du JWT local (x-ada-bootstrap-token)' },
  { id: '/auth/token', re: /\/auth\/token/, label: 'route d\'émission du JWT local (/auth/token)' },
  { id: '/api/skills-hub', re: /\/api\/skills-hub/, label: 'routes Desktop d\'installation de skills (/api/skills-hub)' },
  { id: '/api/operations/config.skills', re: /\/api\/operations\/config\.skills/, label: 'opérations Remote des skills (/api/operations/config.skills.*)' },
]

const ASSIGN_RE = /(?:^|[\s;&|(`{])(?:(?:export|local|readonly|declare|typeset)\s+(?:-[A-Za-z]+\s+)*)?([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|(?:\\.|[^\s;&|)`])*)/g
const MAX_EXPANSIONS = 4

function decodePercent(s) {
  return s.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
}

/** Normalisation commune : casse, guillemets, échappements, encodage URL, chemins. */
function normalize(s) {
  let t = String(s).toLowerCase()
  t = decodePercent(t)
  t = t.replace(/\\/g, '').replace(/["']/g, '')
  t = t.replace(/\/(?:\.\/)+/g, '/').replace(/\/{2,}/g, '/')
  return t
}

/**
 * Lot 10 — segments `..` résolus comme curl et wget le font avant l'envoi (`/api/x/../skills-hub`
 * ⇒ `/api/skills-hub`). La forme non résolue reste aussi analysée (`--path-as-is`).
 */
const DOT_DOT_RE = /\/(?!\.\.(?:[/\s?#]|$))[^/\s?#]+\/\.\.(?=[/\s?#]|$)/g
function resolveDotSegments(t) {
  let out = t
  for (let i = 0; i < 16; i++) {
    const next = out.replace(DOT_DOT_RE, '')
    if (next === out) break
    out = next
  }
  return out
}

/** Affectations `NOM=valeur` présentes dans la commande (toutes vues confondues). */
function collectAssignments(views) {
  /** @type {Map<string, string>} */ const vars = new Map()
  for (const v of views) {
    ASSIGN_RE.lastIndex = 0
    let m
    while ((m = ASSIGN_RE.exec(String(v))) !== null) {
      vars.set(m[1], m[2].replace(/^(["'])([\s\S]*)\1$/, '$2'))
    }
  }
  return vars
}

/** Développe `$NOM`, `${NOM}`, `${NOM:-…}` pour les variables connues (point fixe borné). */
function expandVars(s, vars) {
  if (!vars.size) return s
  let out = String(s)
  for (let i = 0; i < MAX_EXPANSIONS; i++) {
    const next = out
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:[:#%/^,][^}]*)?\}/g, (all, n) => (vars.has(n) ? vars.get(n) : all))
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, n) => (vars.has(n) ? vars.get(n) : all))
    if (next === out) break
    out = next
  }
  return out
}

/** Développe un niveau d'accolades `{a,b}` (borné à 64 variantes). */
function expandBraces(s) {
  let out = [s]
  for (let round = 0; round < 3; round++) {
    const next = []
    let changed = false
    for (const x of out) {
      const m = /\{([^{}]*,[^{}]*)\}/.exec(x)
      if (!m) { next.push(x); continue }
      changed = true
      for (const alt of m[1].split(',')) next.push(x.slice(0, m.index) + alt + x.slice(m.index + m[0].length))
    }
    out = next.slice(0, 64)
    if (!changed) break
  }
  return out
}

/** Un joker (dernier segment de chemin) désigne-t-il `bootstrap.secret` ? ≥ 3 caractères littéraux. */
function globHitsSecret(token) {
  const seg = token.split('/').pop() || ''
  if (!/[*?[]/.test(seg)) return false
  const literal = seg.replace(/\[[^\]]*\]|[*?]/g, '')
  if (literal.length < 3) return false
  let re = ''
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]
    if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '[') {
      const end = seg.indexOf(']', i + 1)
      if (end < 0) { re += '\\['; continue }
      re += '[' + seg.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'
      i = end
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  try { return new RegExp(`^${re}$`).test(SECRET_NAME) } catch { return false }
}

/**
 * @param {string[]} views représentations de la commande (brute, segments, déquotée, argv AST joints)
 * @returns {{ id: string, label: string }[]} marqueurs trouvés (dédoublonnés, ordre de MARKERS)
 */
function detectLocalAuthMarkers(views) {
  const list = (Array.isArray(views) ? views : [views]).map(v => String(v ?? '')).filter(Boolean)
  if (!list.length) return []
  const vars = collectAssignments(list)
  /** @type {Set<string>} */ const found = new Set()
  for (const raw of list) {
    for (const variant of expandBraces(expandVars(raw, vars))) {
      const t = normalize(variant)
      const resolved = resolveDotSegments(t)
      for (const mk of MARKERS) if (mk.re.test(t) || mk.re.test(resolved)) found.add(mk.id)
      if (!found.has('bootstrap.secret')) {
        for (const tok of t.split(/[\s=<>|;&()`,:]+/)) {
          if (tok && globHitsSecret(tok)) { found.add('bootstrap.secret'); break }
        }
      }
    }
  }
  return MARKERS.filter(m => found.has(m.id)).map(m => ({ id: m.id, label: m.label }))
}

/**
 * Raison affichée dans l'invite d'approbation (Claude Code : `permissionDecisionReason`).
 * @param {{ id: string, label: string }[]} markers
 * @param {string} cmd
 */
function approvalReason(markers, cmd) {
  return [
    '[Sécurité] JWT local — un agent veut accéder à l\'authentification locale d\'ADA ou aux routes d\'installation de skills : approbation explicite requise.',
    ...markers.map(m => `• ${m.label}`),
    'Le secret d\'amorçage donne un jeton local qui installe des skills SANS la demande d\'approbation (contournement du garde `skills`).',
    'N\'approuver que si vous avez demandé cette action vous-même. Pour installer un skill : Desktop ou Remote, qui montrent l\'aperçu.',
    `Commande : ${String(cmd).slice(0, 300)}`,
  ].join('\n')
}

module.exports = { detectLocalAuthMarkers, approvalReason, MARKERS, globHitsSecret }
