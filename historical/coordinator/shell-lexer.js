'use strict'
/**
 * shell-lexer.js — State-machine de tokenisation shell (zéro dépendance).
 *
 * But sécurité : découper une commande composée en segments AUX BONNES
 * frontières (opérateurs hors-quotes) pour que les règles de blocage
 * s'appliquent à CHAQUE segment, et pas seulement à la chaîne brute.
 *
 * Pattern porté de rtk (src/discover/lexer.rs, src/hooks/permissions.rs) :
 *  - parcours caractère par caractère
 *  - suivi de l'état des quotes simples/doubles et des échappements (\)
 *  - ne coupe QUE sur les opérateurs hors-quotes : && || ; | & \n
 *  - les substitutions $()/backticks et les redirections sont détectées
 *    comme des constructions (flags), jamais coupées
 *
 * États gérés par la machine :
 *   - escaped        : le caractère suivant est littéral (hors single-quote)
 *   - inSingle       : dans une chaîne '...'
 *   - inDouble       : dans une chaîne "..."
 *   - inBacktick     : dans une substitution `...`
 *   - parenDepth     : profondeur d'imbrication d'une substitution $( ... )
 *
 * Exports :
 *   - splitCompoundCommand(cmd) → string[]  (segments hors-quotes)
 *   - tokenizeWords(segment)    → string[]  (mots DÉQUOTÉS = argv réel)
 *   - analyzeCommand(cmd)       → { segments, substitutions,
 *                                   hasSubstitution, hasBackticks,
 *                                   hasEval, hasRedirection }
 */

/**
 * Scan principal : produit les segments (découpe hors-quotes) et le flag
 * de redirection. Les substitutions $()/backticks restent opaques (non
 * coupées) — leur contenu est extrait séparément par scanSubstitutions().
 *
 * @param {string} cmd
 * @returns {{ segments: string[], hasRedirection: boolean }}
 */
function splitScan(cmd) {
  const out = { segments: [], hasRedirection: false }
  if (typeof cmd !== 'string' || cmd.length === 0) return out

  const chars = Array.from(cmd)
  let seg = ''
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let parenDepth = 0
  let escaped = false

  const push = () => {
    const s = seg.trim()
    if (s) out.segments.push(s)
    seg = ''
  }

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    const next = i + 1 < chars.length ? chars[i + 1] : ''

    // 1. Caractère échappé → littéral
    if (escaped) { seg += c; escaped = false; continue }
    if (c === '\\' && !inSingle) { escaped = true; seg += c; continue }

    // 2. Dans une single-quote : tout est littéral jusqu'à la fermeture
    if (inSingle) { seg += c; if (c === "'") inSingle = false; continue }

    // 3. Dans une substitution backtick : opaque jusqu'à la fermeture
    if (inBacktick) { seg += c; if (c === '`') inBacktick = false; continue }

    // 4. Dans une substitution $( ... ) : opaque, on suit la profondeur
    if (parenDepth > 0) {
      if (c === '(') parenDepth++
      else if (c === ')') parenDepth--
      seg += c
      continue
    }

    // 5. Ouverture de quotes / substitutions (valides aussi dans "..." )
    if (c === "'" && !inDouble) { inSingle = true; seg += c; continue }
    if (c === '"') { inDouble = !inDouble; seg += c; continue }
    if (c === '`') { inBacktick = true; seg += c; continue }
    if (c === '$' && next === '(') { parenDepth++; seg += '$('; i++; continue }

    // 6. Dans une double-quote : littéral (pas de coupe sur opérateur)
    if (inDouble) { seg += c; continue }

    // 7. Opérateurs hors-quotes → frontières de segment
    if (c === '\n' || c === '\r' || c === ';') { push(); continue }
    if (c === '&') {
      if (next === '&') { push(); i++; continue }        // && logique
      if (next === '>') { out.hasRedirection = true; seg += c; continue } // &> redir
      if (next && /[0-9-]/.test(next)) { seg += c; continue }             // >&1 / >&- fd-dup
      push(); continue                                    // & background
    }
    if (c === '|') {
      if (next === '&') { push(); i++; continue }         // |& (pipe + stderr)
      if (next === '|') { push(); i++; continue }         // || logique
      push(); continue                                    // | pipe
    }

    // 8. Redirections (flag ; restent dans le segment)
    if (c === '>' || c === '<') { out.hasRedirection = true; seg += c; continue }

    // 9. Caractère ordinaire
    seg += c
  }

  push()
  return out
}

/**
 * Extrait le contenu des substitutions $( ... ) et `...`, en respectant
 * les quotes de premier niveau (une substitution en single-quote est
 * littérale et n'est donc PAS extraite — bash ne l'exécute pas).
 *
 * @param {string} cmd
 * @returns {{ substitutions: string[], hasSubstitution: boolean, hasBackticks: boolean }}
 */
function scanSubstitutions(cmd) {
  const out = { substitutions: [], hasSubstitution: false, hasBackticks: false }
  if (typeof cmd !== 'string' || cmd.length === 0) return out

  const chars = Array.from(cmd)
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    const next = i + 1 < chars.length ? chars[i + 1] : ''

    if (escaped) { escaped = false; continue }
    if (c === '\\' && !inSingle) { escaped = true; continue }
    if (c === "'" && !inDouble) { inSingle = !inSingle; continue }
    if (c === '"' && !inSingle) { inDouble = !inDouble; continue }
    if (inSingle) continue // substitution littérale → ignorée

    // Backtick : capture jusqu'au prochain backtick non échappé
    if (c === '`') {
      out.hasBackticks = true
      out.hasSubstitution = true
      let j = i + 1
      let buf = ''
      while (j < chars.length && chars[j] !== '`') {
        if (chars[j] === '\\' && j + 1 < chars.length) { buf += chars[j + 1]; j += 2; continue }
        buf += chars[j]; j++
      }
      out.substitutions.push(buf)
      i = j // la boucle incrémentera au-delà du backtick fermant
      continue
    }

    // $( ... ) : capture en suivant la profondeur de parenthèses
    if (c === '$' && next === '(') {
      out.hasSubstitution = true
      let depth = 1
      let j = i + 2
      let buf = ''
      while (j < chars.length && depth > 0) {
        const cj = chars[j]
        if (cj === '(') depth++
        else if (cj === ')') { depth--; if (depth === 0) break }
        buf += cj
        j++
      }
      out.substitutions.push(buf)
      i = j // positionné sur le ')' fermant
      continue
    }
  }

  return out
}

/**
 * Décode le contenu d'un quote ANSI-C `$'…'` selon la sémantique bash :
 * `\n \t \r \a \b \f \v \e \\ \' \" \?`, octal `\NNN` (1-3 chiffres) et hex
 * `\xHH` (1-2 chiffres). Un échappement inconnu conserve le backslash (`\q`
 * → `\q`, comme bash). Sans ce décodage, `$'\x2de'` (== `-e`) laisserait un
 * mot brut qui casse l'ancrage des règles de flags.
 *
 * @param {string} s contenu entre les quotes (backslashes non résolus)
 * @returns {string}
 */
function decodeAnsiC(s) {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\' || i + 1 >= s.length) { out += s[i]; continue }
    const n = s[i + 1]
    switch (n) {
      case 'n': out += '\n'; i++; break
      case 't': out += '\t'; i++; break
      case 'r': out += '\r'; i++; break
      case 'a': out += '\x07'; i++; break
      case 'b': out += '\b'; i++; break
      case 'f': out += '\f'; i++; break
      case 'v': out += '\v'; i++; break
      case 'e': case 'E': out += '\x1b'; i++; break
      case '\\': out += '\\'; i++; break
      case "'": out += "'"; i++; break
      case '"': out += '"'; i++; break
      case '?': out += '?'; i++; break
      case 'x': {
        let j = i + 2, hex = ''
        while (j < s.length && hex.length < 2 && /[0-9A-Fa-f]/.test(s[j])) { hex += s[j]; j++ }
        if (hex) { out += String.fromCharCode(parseInt(hex, 16)); i = j - 1 }
        else { out += n; i++ }
        break
      }
      case 'u': case 'U': {
        // \uHHHH / \UHHHHHHHH — décodés par bash ≥ 4.2. On les gère aussi
        // (défense : `$'-e'` == `-e` sur un bash moderne).
        const max = n === 'u' ? 4 : 8
        let j = i + 2, hex = ''
        while (j < s.length && hex.length < max && /[0-9A-Fa-f]/.test(s[j])) { hex += s[j]; j++ }
        if (hex) { out += String.fromCodePoint(parseInt(hex, 16)); i = j - 1 }
        else { out += n; i++ }
        break
      }
      default: {
        if (n >= '0' && n <= '7') {
          let j = i + 1, oct = ''
          while (j < s.length && oct.length < 3 && s[j] >= '0' && s[j] <= '7') { oct += s[j]; j++ }
          out += String.fromCharCode(parseInt(oct, 8) & 0xff)
          i = j - 1
        } else {
          out += '\\' + n; i++   // échappement inconnu : bash garde le backslash
        }
      }
    }
  }
  return out
}

/**
 * Découpe un segment en MOTS DÉQUOTÉS — ce que l'interpréteur reçoit
 * réellement dans son argv, une fois le shell passé.
 *
 * splitScan conserve les guillemets (il découpe, il ne déquote pas) : une
 * règle ancrée sur la frontière d'un flag (`\s+-e`) ne matche donc jamais
 * `node "-e" …`, alors que node reçoit bien `-e`. Cette fonction ferme ce
 * contournement (BACKLOG-SECURITE-2026-09-10).
 *
 * Règles appliquées (mêmes états de quotes que splitScan) :
 *  - `'…'` littéral, `"…"` déquoté, `\x` → `x` hors single-quote
 *  - fragments adjacents concaténés : `''-e` → `-e`, `--"eval"` → `--eval`
 *  - expansion NON quotée (`$VAR`, `${…}`, `$(…)`, backticks) → retirée : elle
 *    peut valoir la chaîne vide, auquel cas le shell supprime le mot entier
 *    (`node $UNSET -e x` lance bien `node -e x`). Le contenu des substitutions
 *    reste analysé à part par scanSubstitutions().
 *  - expansion À L'INTÉRIEUR de guillemets → conservée littéralement : elle ne
 *    subit pas de word splitting et laisse un argument (même vide), donc elle
 *    borne le scan de flags au lieu de disparaître.
 *
 *  - quoting ANSI-C `$'…'` déquoté + décodé (hex/octal/\n…), `$"…"` ≡ `"…"`,
 *    continuation de ligne `\<newline>` entièrement supprimée (sémantique bash).
 *
 * Ceiling assumé : aucune expansion de VALEUR n'est évaluée (pas de valeur de
 * variable, pas de glob). Le modèle est celui du pire cas côté sécurité, pas
 * une émulation complète de bash.
 *
 * @param {string} segment
 * @returns {string[]} mots non vides
 */
function tokenizeWords(segment) {
  /** @type {string[]} */
  const words = []
  if (typeof segment !== 'string' || segment.length === 0) return words

  const chars = Array.from(segment)
  let word = ''
  let inSingle = false
  let inDouble = false

  const push = () => { if (word) words.push(word); word = '' }

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    const next = i + 1 < chars.length ? chars[i + 1] : ''

    if (inSingle) { if (c === "'") inSingle = false; else word += c; continue }

    if (c === '\\') {
      // Continuation de ligne : bash supprime ENTIÈREMENT `\` + saut de ligne
      // (backslash ET newline), hors single-quote. Sans ça, `node -\<nl>e`
      // laissait un newline littéral dans le mot et cassait l'ancrage du flag.
      if (next === '\n') { i++; continue }
      if (next === '\r' && chars[i + 2] === '\n') { i += 2; continue }
      // Hors quotes : `\x` → `x`. Dans "…" : seuls " $ ` \ sont échappables.
      if (!inDouble) { if (next) { word += next; i++ } continue }
      if (next && '"$`\\'.includes(next)) { word += next; i++; continue }
      word += c
      continue
    }

    // ANSI-C quoting `$'…'` (hors quotes) : déquoté ET décodé (hex/octal/\n…).
    // `$'-e'`, `$'\x2de'`, `$'\055e'` valent tous le mot `-e`. Placé avant le
    // traitement générique de `$` (sinon le `$` résiduel casse l'ancrage).
    if (c === '$' && next === "'" && !inDouble) {
      let j = i + 2, buf = ''
      while (j < chars.length && chars[j] !== "'") {
        if (chars[j] === '\\' && j + 1 < chars.length) { buf += chars[j] + chars[j + 1]; j += 2; continue }
        buf += chars[j]; j++
      }
      word += decodeAnsiC(buf)
      i = j   // positionné sur le ' fermant (la boucle passe au-delà)
      continue
    }
    // `$"…"` (traduction locale) ≡ `"…"` : on retire le `$`, le `"` suivant
    // est traité normalement au tour suivant (bascule inDouble).
    if (c === '$' && next === '"' && !inDouble) { continue }

    if (c === "'" && !inDouble) { inSingle = true; continue }
    if (c === '"') { inDouble = !inDouble; continue }

    // Expansions hors quotes : retirées (peuvent valoir la chaîne vide).
    if (!inDouble) {
      if (c === '`') {
        let j = i + 1
        while (j < chars.length && chars[j] !== '`') j++
        i = j
        continue
      }
      if (c === '$' && next === '(') {
        let depth = 1
        let j = i + 2
        while (j < chars.length && depth > 0) {
          if (chars[j] === '(') depth++
          else if (chars[j] === ')') depth--
          j++
        }
        i = j - 1
        continue
      }
      if (c === '$' && next === '{') {
        let j = i + 2
        while (j < chars.length && chars[j] !== '}') j++
        i = j
        continue
      }
      if (c === '$' && /[A-Za-z_]/.test(next)) {
        let j = i + 1
        while (j < chars.length && /[A-Za-z0-9_]/.test(chars[j])) j++
        i = j - 1
        continue
      }
      if (/\s/.test(c)) { push(); continue }
    }

    word += c
  }

  push()
  return words
}

/** Premier mot significatif d'un segment (ignore les préfixes VAR=val). */
function firstWord(segment) {
  const toks = segment.split(/\s+/).filter(Boolean)
  for (const t of toks) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue // affectation d'env
    return t
  }
  return ''
}

/**
 * Découpe une commande composée en segments hors-quotes.
 * @param {string} cmd
 * @returns {string[]}
 */
function splitCompoundCommand(cmd) {
  return splitScan(cmd).segments
}

/**
 * Analyse complète d'une commande shell.
 * @param {string} cmd
 * @returns {{
 *   segments: string[],
 *   substitutions: string[],
 *   hasSubstitution: boolean,
 *   hasBackticks: boolean,
 *   hasEval: boolean,
 *   hasRedirection: boolean
 * }}
 */
function analyzeCommand(cmd) {
  const { segments, hasRedirection } = splitScan(cmd)
  const { substitutions, hasSubstitution, hasBackticks } = scanSubstitutions(cmd)

  let hasEval = false
  for (const s of segments) {
    if (firstWord(s) === 'eval') { hasEval = true; break }
  }
  if (!hasEval) {
    for (const sub of substitutions) {
      if (/(^|[\s;&|])eval([\s"'`$(]|$)/.test(sub)) { hasEval = true; break }
    }
  }

  return { segments, substitutions, hasSubstitution, hasBackticks, hasEval, hasRedirection }
}

// decodeAnsiC est exporté pour shell-ast.js : le parseur AST rend le contenu
// BRUT d'un `$'…'` (échappements non résolus), la sémantique de décodage est
// donc partagée entre les deux couches plutôt que dupliquée.
module.exports = { splitCompoundCommand, analyzeCommand, tokenizeWords, decodeAnsiC }
