#!/usr/bin/env node
'use strict'
/**
 * task-classifier.js — Axe B : classifieur de complexité (solo vs pipeline).
 *
 * Décide AVANT toute délégation si une tâche justifie une décomposition
 * (pipeline multi-agents) ou si UN SEUL agent suffit (solo). Tue le surcoût
 * de décomposition (~2,5× tokens) quand la tâche est ciblée.
 *
 * Fonction PURE, déterministe, FR + EN, zéro dépendance, zéro LLM.
 *
 *   classifyTask(description, opts={}) →
 *     { mode:'solo'|'pipeline'|'codemod', pipeline:string|null, tier:0|1|2|3,
 *       signals:string[], reason:string,
 *       suggestedPipeline:string|null, pipelineKind:'code'|'control'|null, autoLaunch:boolean }
 *
 *   `mode`/`pipeline` = complexité de la tâche. Lancement par défaut (D-1, ADR-033,
 *   pipeline-policy.js) : `autoLaunch` vrai seulement pour un pipeline de CONTRÔLE ;
 *   un pipeline de code n'est que suggéré (`suggestedPipeline`).
 *
 * Lot K (2026-10-11) — structure de décision (lexiques : classifier-lexicon.js) :
 *   1. intention de CONTRÔLE (`detectControl`) : acte d'audit / revue / mesure / migration + objet,
 *      avec ses pièges (piste d'audit, relecture d'un texte, perf review RH, test de charge à écrire,
 *      migration de framework) — décision PRIORITAIRE, plus pesée contre les signaux solo ;
 *   2. sinon pesée solo / pipeline de CODE (inchangée : D-13, C1-C8) ;
 *   3. tier 3 = score de FAMILLES DE CONCEPTS (concurrence, cohérence/distribution, cache,
 *      algorithmique, débogage difficile, sécurité, gestion d'erreurs, architecture, performance)
 *      ≥ seuil — plus de liste blanche de mots exacts ;
 *   4. capability calculée ici (plus dérivée de engine-decide) : `creative` par ses propres traits
 *      (UX, rédaction) quand ils dominent, sinon `reasoning` si score ≥ seuil, sinon `standard`.
 *   Paramètres numériques : DEFAULT_PARAMS (grille TUNABLE_PARAMS, validation croisée
 *   scripts/measure/classifier-cv-v3.mjs).
 *
 * CLI :
 *   node task-classifier.js "<description>"   → affiche le JSON
 */

const { defaultLaunch, suggestionText } = require('./pipeline-policy.js')
const LX = require('./classifier-lexicon.js')

// ── Normalisation ───────────────────────────────────────────────────────────
// Minuscule + suppression des accents pour un matching robuste FR/EN.
function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
}

function wordCount(s) {
  const t = String(s || '').trim()
  return t ? t.split(/\s+/).length : 0
}

// ── Lexiques (sur texte normalisé sans accents) ─────────────────────────────

// Livrables techniques distincts. ≥2 reliés par et/+/,/avec → signal pipeline.
const DELIVERABLES = [
  { key: 'migration',  re: /\bmigrations?\b/ },
  { key: 'schema',     re: /\bsch[ée]ma\b|\bschema\b/ },
  { key: 'service',    re: /\bservices?\b/ },
  { key: 'endpoint',   re: /\bendpoints?\b/ },
  { key: 'dto',        re: /\bdtos?\b/ },
  { key: 'validation', re: /\bvalidations?\b/ },
  { key: 'tests',      re: /\btests?\b|\bspecs?\b/ },
  { key: 'frontend',   re: /\bfrontend\b|\bfront-?end\b/ },
  { key: 'ui',         re: /\bui\b|\binterface\b|\b[ée]cran?s?\b|\bpages?\b/ },
  { key: 'controller', re: /\bcontrollers?\b|\bcontroleurs?\b/ },
  { key: 'api',        re: /\bapi\b/ },
]

// Connecteurs de composition (« migration + service + tests »).
// C1 : la ponctuation SEULE (`,` `;` `:`) ne suffit pas — « documentation : mets
// à jour les specs de l'api » n'est pas une composition multi-livrables. Une
// énumération réelle (≥2 séparateurs) reste acceptée via ENUM_PUNCT_RE.
const CONNECTOR_RE = /\bet\b|\+|\bavec\b|\bpuis\b|\bainsi que\b|\bainsi qu'\b/
const ENUM_PUNCT_RE = /[,;]/g
// C1 : un connecteur ne suffit pas non plus — il faut un vrai faisceau de
// livrables distincts (3+) pour justifier une décomposition multi-agents.
const MIN_DELIVERABLES = 3
// Livrables « neutres » : présents dans presque toute tâche, ils ne suffisent
// pas à sortir d'un pipeline mono-domaine (cf. db-migrate).
const MIGRATION_NEUTRAL_KEYS = new Set(['migration', 'tests'])

// Multi-couches / stack complète → décomposer.
// NB : "saas" seul est EXCLU d'ici (C8, ADR-021 point 2) — "pour mon SaaS multi-tenant"
// est la formulation de contexte la plus courante de ce corpus pour une tâche mono-domaine
// (schéma SQL, endpoint isolé…), pas une demande de construire un SaaS complet. "saas" ne
// compte comme signal multi-couches que couplé à un verbe de construction (cf.
// SAAS_BUILD_RE plus bas) — "bootstrap" seul reste un signal fort (rarement du contexte).
// Lot K : + « from scratch » / « de zéro » / « de A à Z » (construction complète d'une application).
const MULTILAYER_RE = /\bfull-?stack\b|\bde bout en bout\b|\bend-?to-?end\b|\bfeature compl[èe]te\b|\bbootstrap\b|\bcrud complet\b|\bback-?end et front-?end\b|\bbackend\s*\+\s*frontend\b|\bfrom scratch\b|\bde zero\b|\bde a a z\b/
// D-13 : le verbe de construction doit GOUVERNER « saas » (« lance un nouveau SaaS »),
// hors phrase de contexte à la 1re personne. « Je construis une application SaaS.
// Écris le SQL de la table invoices » n'est pas un bootstrap (constat L2) ; « pour
// mon SaaS, crée le schéma » non plus (le verbe porte sur le schéma).
const SAAS_BUILD_RE = /\b(?:cree[rz]?|construi(?:s|re|sez)|lance[rz]?|demarre[rz]?|monte[rz]?|bootstrap\w*|build|create|launch|start|scaffold\w*|spin\s+up|kick\s+off)\s+(?:(?:un|une|le|la|mon|ma|notre|nos|a|an|the|my|our|new|nouveau|nouvelle|complet|complete|full)\s+){0,3}(?:[\w-]+\s+)?saas\b/

function hasSaasBuild(n) {
  return SAAS_BUILD_RE.test(dropContextSentences(n))
}

/** "saas" ne compte comme multi-couches que gouverné par un verbe de construction (C8, D-13). */
function hasMultilayerSignal(n) {
  return MULTILAYER_RE.test(n) || hasSaasBuild(n)
}
const STACK_PAIR_RE = /\bnestjs\b[\s\S]*\bnext\b|\bnext\b[\s\S]*\bnestjs\b|\bdrf\b[\s\S]*\bnext\b|\bdjango\b[\s\S]*\breact\b/

// Verbes d'action : voir ACTION_VERB_GROUPS (un lemme = un verbe, D-13).

// Édition ciblée / question → 1 agent.
const SOLO_RE = /\bcorrige\b|\bcorriger\b|\bfix\b|\brenomme\b|\brename\b|\bmodifie\b|\bmodifier\b|\bsupprime\b|\bsupprimer\b|\bexplique\b|\bexplain\b|\bpourquoi\b|\bwhy\b|\bqu'?est-?ce\b|\bwhat\b|\bcomment\b|\bbug\b|\bbugfix\b/
// C2 : une question pure ne se décompose jamais — signal solo FORT.
const QUESTION_RE = /\bexplique\b|\bexpliquer\b|\bexplain\b|\bpourquoi\b|\bwhy\b|\bqu'?est-?ce\b|\bc'?est quoi\b|\bdifference\b|\bcomment\s+(?:fonctionne|marche|faire|ca)\b|\bhow\s+(?:does|do|to)\b|\?/
const SINGLE_FIELD_RE = /\bajoute\s+(un|une)\s+champ\b|\bajoute\s+(un|une)\s+attribut\b|\badd\s+(a|an)\s+field\b|\bajoute\s+(un|une)\s+\w+\s+au?\s+(dto|model|modele|entite|entity)\b/

// ── Noms de fichiers (C4) ───────────────────────────────────────────────────
// L'intention métier ne se déduit JAMAIS d'un nom de fichier : `lock.ts`,
// `security.ts`, `perf.js` ne sont pas des tâches de verrouillage / sécurité /
// performance. On neutralise ces tokens avant tout calcul de tier ou de
// pipeline (le reste du classifieur, dont detectCodemod, voit le texte brut).
// D-13 : « Next.js », « Nest.js », « Node.js »… sont des frameworks, pas des fichiers.
const FILE_TOKEN_RE = /\b(?!(?:next|nest|node|nuxt|vue|express|chart|three)\.js\b)[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|go|rs|rb|php|java|kt|swift|sql|ya?ml|toml|md|mdx|css|scss|less|html|sh|bash|env|lock|txt|csv|xml|ini|cfg)\b/g
function stripFileNames(s) {
  return String(s || '').replace(FILE_TOKEN_RE, ' ')
}

// ── Intentions réelles (C4) ─────────────────────────────────────────────────
// Un mot nu (« review », « sécurité », « lock », « perf ») ne prouve rien : il
// faut la forme grammaticale d'une VRAIE demande de review / sécurité / perf.
const REVIEW_INTENT_RE = /\b(?:code|peer)\s*-?\s*(?:review|revue)\b|\b(?:review|revue|relecture|audit)s?\s+(?:complet|complete|approfondi|approfondie|technique|de|du|des|d'|sur|global|globale)\b|\b(?:fais|faire|fait|effectue|effectuer|lance|lancer|realise|realiser|mene|mener|do|run|perform|conduct)\s+(?:un|une|le|la|l')?\s*(?:review|revue|relecture|audit)\b|\b(?:revois|revoir|relis|relire|audite|auditer|reviewer)\b|\breview\s+(?:the|this|my|our|a|an)\s+(?:\w+\s+)?(?:pull requests?|prs?|diffs?|branch(?:es)?|changes|changeset|commits?|merge requests?)\b/
const SECURITY_STRONG_RE = /\bowasp\b|\bfailles?\b|\bvulnerabilit\w*|\binjection\b|\bxss\b|\bcsrf\b|\bssrf\b|\bidor\b|\bsecuris\w*|\bhardening\b|\bdurciss?\w*|\bpentest\w*/
const SECURITY_CONTEXT_RE = /\b(?:securit[ée]|security)\s+(?:de|du|des|d'|sur|dans|applicative|api|web)\b|\b(?:audit|revue|review|analyse|test|tests|controle|verification)\w*\s+(?:de\s+|du\s+)?(?:securit[ée]|security)\b|\b(?:securit[ée]|security)\s+(?:audit|review)\b/
const LOCKFILE_RE = /\bpackage[-\s]?lock\b|\byarn\s*\.?\s*lock\b|\block[-\s]?file\b|\bfichier\s+lock\b/
// Workflow migration : le mot « migration » n'est pas obligatoire — un
// expand/contract sans interruption EST une migration multi-phases.
const MIGRATION_WORKFLOW_RE = /\bmigrations?\b|\bexpand\s*\/?\s*contract\b|\bsans (?:aucune )?interruption\b|\bzero-?downtime\b|\bsans downtime\b/
const MIGRATION_APPLY_RE = /\bapplique\b|\bappliquer\b|\bapply\b|\brollback\b|\bbackfill\w*|\bbascule\b/
// Concept de verrouillage, y compris conjugué FR (« qui locke la table »).
const LOCK_CONCEPT_RE = /\block(?:s|ing|e|es|er|ee|ees|ent)?\b|\bverrou\w*|\bmutex\b/
const PERF_ABBREV_RE = /\bperfs?\b/
const PERF_CONTEXT_RE = /\boptimis\w*|\blent\w*|\bralenti\w*|\bdegradation\b|\bbottleneck\b|\bgoulot\b|\bprofil\w*|\blatence\b|\bp9[59]\b|\bcharge\b|\bscalab\w*/

// ── D-13 : structure de la demande (remplace le signal de longueur) ─────────
// Mesure L1 du 2026-10-09 : « > 40 mots » envoyait en pipeline 7 des 11 demandes
// réelles mono-agent. La décomposition se décide désormais sur la STRUCTURE :
// couches distinctes réellement demandées, workflows canoniques explicites.

// Phrases de CONTEXTE à la 1re personne (« Je construis une application SaaS… ») :
// elles décrivent le projet, pas la demande (constat L2 : une table SQL routée
// saas-bootstrap). Ignorées pour les couches, le tier et le signal SaaS.
const FIRST_PERSON_CONTEXT_RE = /^\s*(?:(?:je|nous|on)\s+(?:suis\s+en\s+train\s+de\s+|sommes\s+en\s+train\s+de\s+)?(?:construis|construisons|construit|developpe|developpons|cree|creons|bosse|bossons|travaille|travaillons|monte|montons|lance|lancons)|(?:i'?m|i\s+am|we'?re|we\s+are)\s+(?:currently\s+)?(?:building|developing|working\s+on|creating))\b/
// Marqueur de contexte hors périmètre : le reste de la phrase ne fait pas partie de la demande.
const OFF_SCOPE_RE = /\bsans rapport\b|\bunrelated\b|\bhors (?:scope|perimetre|sujet)\b|\bpour info\b|\bfyi\b|\bnot related\b/
// Clause conditionnelle, existante, à vérifier, future ou NIÉE : elle ne demande
// pas de livrable (« étendre si nécessaire », « endpoint existant », « pas de
// changement de schéma ni d'endpoint »). Écartée du comptage des couches.
const CLAUSE_DISCOUNT_RE = /\bexistant\w*|\bexisting\b|\bdeja\b|\balready\b|\bsi (?:necessaire|besoin|requis)\b|\bif (?:needed|necessary|required)\b|\bsinon\b|\botherwise\b|\bverifi\w*|\bcheck (?:whether|if)\b|\bevalue[rz]? si\b|\bpas de\b|\bpas d'|\bni\b|\bno\s+(?:\w+\s+){0,2}(?:change|changes|schema|endpoint|api|backend|frontend|db|database|migration)\b|\bwithout (?:changing|touching|any)\b|\bsans (?:changer|toucher|modifier|rien)\b|\bne pas\b|\bdo not\b|\bdon'?t\b|\bfutur\w*|\bfuture\b|\bplus tard\b|\blater\b|\bpreparer le terrain\b/
const SENTENCE_SPLIT_RE = /[.!?]+(?=\s|$)|\n+/
const CLAUSE_SPLIT_RE = /[,;:()[\]]|\s[-–—]+\s|--|\s\+\s|\bet\b|\band\b|\bpuis\b|\bthen\b/

/** Phrases de contexte retirées (1re personne) — base du signal SaaS. */
function dropContextSentences(n) {
  return n.split(SENTENCE_SPLIT_RE).filter(s => !FIRST_PERSON_CONTEXT_RE.test(s)).join(' . ')
}

/**
 * Texte EFFECTIF de la demande : sans phrases de contexte, sans la fin de phrase
 * hors périmètre, sans clauses conditionnelles / existantes / niées.
 */
function effectiveText(n) {
  const kept = []
  for (const sentence of n.split(SENTENCE_SPLIT_RE)) {
    if (!sentence || FIRST_PERSON_CONTEXT_RE.test(sentence)) continue
    for (const clause of sentence.split(CLAUSE_SPLIT_RE)) {
      if (!clause || !clause.trim()) continue
      if (OFF_SCOPE_RE.test(clause)) break            // reste de la phrase = contexte
      if (CLAUSE_DISCOUNT_RE.test(clause)) continue
      kept.push(clause.trim())
    }
  }
  return kept.join(' ; ')
}

// Chemins : `apps/web/...` / `apps/api/...` désignent une couche ; les autres
// chemins (`/listings/[id]`, `src/app/api/route.ts`) ne prouvent rien (un dossier
// `api/` dans une app Next.js n'est pas une 2e couche).
const PATH_TOKEN_RE = /\S*\/\S*/g
function stripPaths(s) {
  return s.replace(PATH_TOKEN_RE, (tok) => {
    const t = tok.replace(/^[^\w/@]+/, '')
    if (/^apps\/(?:web|front\w*|admin|dashboard|site|www)\b/.test(t)) return ' apps_web '
    if (/^apps\/(?:api|back\w*|server)\b/.test(t)) return ' apps_api '
    if (/^apps\/mobile\b/.test(t)) return ' apps_mobile '
    if (/^\/|[.@[\]:*]|^apps\/|^src\//.test(t)) return ' '
    return ` ${t.replace(/\//g, ' ')} `                // « backend/frontend » → deux mots
  })
}

// Couches techniques distinctes. ≥ 2 couches DEMANDÉES = livrables indépendants.
const LAYERS = [
  { key: 'db', re: /\bmigrations?\b|\bcolonnes?\b|\bcolumns?\b|\bindex(?:es)?\b|\btsvector\b|\btrigrams?\b|\brls\b|\ben base\b|\bsql\b|\bschema (?:prisma|sql|db|de (?:la )?base)\b|\bprisma schema\b/ },
  { key: 'api', re: /\bendpoints?\b|\bcontroll?eurs?\b|\bcontrollers?\b|\bnest\.?js\b|\bnestjs\b|\bback-?end\b|\bcote serveur\b|\bserver[-\s]side\b|\bapps_api\b|\bl'\s?api\b|\b(?:the|our|notre|votre|your|cote|rest)\s+api\b|\bapi\s+(?:rest|nestjs|backend)\b|\bwebhooks?\b|\bresolvers?\b|\bdrf\b|\bdjango\b|\bfastapi\b/ },
  { key: 'web', re: /\bfront-?end\b|\bfront\b|\bnext\.?js\b|\bpages?\b|\becrans?\b|\bscreens?\b|\bui\b|\binterface\s+(?:utilisateur|admin|d'administration|web|next\.?js)\b|\bl'\s?interface\b|\bcomposants?\b|\bcomponents?\b|\bboutons?\b|\bbuttons?\b|\bformulaires?\b|\bforms?\b|\bmodal\w*|\bdashboard\b|\bapps_web\b|\bbarre de recherche\b|\bsearch bar\b|\bchamp de recherche\b|\bonglets?\b/ },
  { key: 'mobile', re: /\bmobile\b|\breact native\b|\bexpo\b|\bios\b|\bandroid\b|\bapps_mobile\b/ },
]
// Une app mobile a ses propres écrans : le web ne compte alors que s'il est explicite.
const WEB_EXPLICIT_RE = /\bnext\.?js\b|\bapps_web\b|\bfront-?end web\b|\bsite web\b|\bweb app\b|\bnavigateur\b|\bbrowser\b/
function detectLayers(eff) {
  const t = stripPaths(eff)
  const found = LAYERS.filter(l => l.re.test(t)).map(l => l.key)
  if (found.includes('mobile') && found.includes('web') && !WEB_EXPLICIT_RE.test(t)) {
    return found.filter(k => k !== 'web')
  }
  return found
}

// Mono-couche EXPLICITE (« travail purement frontend », « juste le SQL ») → solo fort.
const MONO_LAYER_RE = /\bpurement (?:front|back|frontend|backend|sql|ui)\w*|\buniquement (?:cote |le |la )?(?:front|back|frontend|backend|sql|ui)\w*|\b(?:frontend|backend|front-end|back-end) only\b|\bonly (?:the )?(?:frontend|backend|sql)\b|\bjuste le sql\b|\brends uniquement un bloc\b|\breturn only (?:a|one) (?:code )?block\b/

// Workflows canoniques multi-phases (règles d'étiquetage b, d, e) — sur le texte complet.
const AUDIT_ACT_RE = /\baudit\w*|\breview\b|\brevue\b|\bverifie\w*|\bcheck\b|\bscan\w*|\breport\b|\bpentest\w*|\bpar severite\b|\bby severity\b/
const ISOLATION_LEAK_RE = /\bcross-?tenant\b|\bfuites?\s+(?:de donnees|entre tenants|inter-?tenants?)\b/
const PERF_WORKFLOW_RE = /\baudit\w*\s+(?:de\s+|des\s+|les\s+|la\s+|the\s+)?perf\w*|\bperf(?:ormance)?\s+audit\b|\bprofil(?:e|er|ez)\s+(?:les|la|le|the|ces|these|this|our|nos)\s+(?:requetes|queries|endpoints?|api|app|application|rendu|render\w*|code|service|base|pages?)\b|\bprofilage\b|\bprofiling\b|\bflame\s*graph\b/
const ZERO_DOWNTIME_RE = /\bsans (?:aucune )?interruption\b|\bzero[-\s]?downtime\b|\bwithout downtime\b|\bsans downtime\b|\bexpand\s*\/?\s*contract\b|\bdual[-\s]?write\b|\bdouble[-\s]?ecriture\b/
const PROD_RE = /\bproduction\b|\bprod\b|\bmise en prod\b|\blive\b/
const INCIDENT_STRONG_RE = /\bincident\b|\bdown\b|\bpanne\b|\bhotfix\b|\burgen\w*|\brollback\b|\bretour arriere\b|\b50[0-9]\b|\bechou\w*|\bfailing\b|\boutage\b/
const API_CONTRACT_RE = /\bopenapi\b|\bswagger\b|\bcontrats?\b|\bcontracts?\b/
const TEST_KINDS = [/\bunit(?:aires?)?\b/, /\bintegration\b/, /\be2e\b|\bend-?to-?end\b|\bplaywright\b|\bcypress\b/]

// Verbes d'action regroupés par lemme (« ajoute » et « ajouter » = 1 verbe).
const ACTION_VERB_GROUPS = [
  /\bcree[rz]?\b|\bcreate\b/, /\bconstrui(?:s|re|sez)\b|\bbuild\b/, /\bimplemente[rz]?\b|\bimplement\b/,
  /\bajoute[rz]?\b|\badd\b/, /\bgenere[rz]?\b|\bgenerate\b/, /\bdeveloppe[rz]?\b|\bdevelop\b/,
  /\bscaffolde[rz]?\b/, /\bmets en place\b|\bmettre en place\b|\bset up\b/, /\bdesign\b|\bconcoi[st]\b|\bconcevoir\b/,
  /\brefactor\w*/, /\bmigre[rz]?\b/, /\bteste[rz]?\b/, /\bdeploie[rz]?\b|\bdeployer\b/,
]

// ── Tiers ───────────────────────────────────────────────────────────────────
// tier 3 : raisonnement complexe. tier 1 : trivial. tier 2 : standard.
// D-13 : + multi-tenant, guards / contrôle d'accès, authentification, cause
// racine, index / seq scan, rollback (erreurs de tier relevées sur le corpus L1).
const TIER3_ALWAYS_RE = /\barchitecture\b|\bconcurrence\b|\bconcurrent\b|\brace\b|\batomique\b|\batomic\b|\bmigrations?\b|\boptimis|\boptimize\b|\bsans downtime\b|\bzero[-\s]?downtime\b|\bsans (?:aucune )?interruption\b|\bexpand\s*\/?\s*contract\b|\bbackfill\w*|\bdouble[-\s]?ecriture\b|\bn\s*\+\s*1\b|\bidempoten|\bdeadlock\b|\bperformances?\b|\bdistribu|\bmulti-?tenant\b|\w+guard\b|\bguards?\b|\bcontrole d'?acces\b|\baccess control\b|\bgating\b|\bauthenti\w*|\bcause racine\b|\broot cause\b|\bindex(?:es)?\b|\bseq\s*scan\b|\brollback\b/
// D-13 : « comment » FR (= how) n'est pas un commentaire ; + faute de frappe, README.
const TIER1_RE = /\btypo\b|\bfautes? de frappe\b|\bfautes? d'orthographe\b|\bcoquilles?\b|\brenomme\b|\brenommer\b|\brename\b|\bcommentaires?\b|\b(?:a|an|the)\s+comments?\b|\bcomments?\s+(?:to|on|in)\b|\bjsdoc\b|\bdocstrings?\b|\breadme\b|\bdoc\b|\bdocs\b|\bdocumentation\b|\bformatte\w*|\bformater\b|\bformatage\b|\bformatting\b|\breformat\w*|\bformat\s+(?:le|la|les|ce|cette|ces|the)\b|\blint\b|\blinter\b|\bprettier\b/

// ── Familles de complexité réelle (C3) ──────────────────────────────────────
// Un prompt long n'est décomposable que s'il croise PLUSIEURS problèmes durs
// distincts. Deux familles ou plus = vraie surface multi-phases.
const COMPLEXITY_FAMILIES = [
  { key: 'concurrence',  re: /\bconcurren\w*|\brace\b|\bsimultan\w*|\bthreads?\b/ },
  { key: 'verrouillage', re: LOCK_CONCEPT_RE },
  { key: 'idempotence',  re: /\bidempoten\w*|\bexactly[-\s]?once\b|\bdeduplicat\w*|\bdedup\w*|\breplays?\b/ },
  { key: 'migration',    re: /\bmigrations?\b|\bbackfill\w*|\bexpand\s*\/?\s*contract\b|\bsans (?:aucune )?interruption\b/ },
  { key: 'performance',  re: /\bperformances?\b|\boptimis\w*|\bscalab\w*|\blatence\b|\bn\s*\+\s*1\b/ },
  { key: 'securite',     re: /\bowasp\b|\bfailles?\b|\bvulnerabilit\w*|\binjection\b|\bxss\b|\bcsrf\b|\bssrf\b|\bidor\b|\bfuite\w*|\bisolation\b|\bmulti-?tenant\b/ },
  { key: 'architecture', re: /\barchitecture\b|\bdistribu\w*|\bcheckpoint\w*|\bsaga\b|\bevent[-\s]?sourc\w*/ },
]

/**
 * isTier3 — raisonnement complexe, sur texte déjà débarrassé des noms de fichiers.
 * Chaque terme ambigu (review / sécurité / lock / perf) exige son contexte (C4).
 */
function isTier3(nf) {
  if (TIER3_ALWAYS_RE.test(nf)) return true
  if (REVIEW_INTENT_RE.test(nf)) return true
  if (SECURITY_STRONG_RE.test(nf) || SECURITY_CONTEXT_RE.test(nf)) return true
  if (LOCK_CONCEPT_RE.test(nf) && !LOCKFILE_RE.test(nf)) return true
  if (PERF_ABBREV_RE.test(nf) && PERF_CONTEXT_RE.test(nf)) return true
  return false
}

// ── Détection Tier 0 (codemod déterministe, $0) ───────────────────────────────
// Tâches PUREMENT mécaniques correspondant aux 3 intents sûrs de codemod.js.
// Conservateur : uniquement des demandes courtes et sans jugement (types /
// gestion d'erreurs / archi / async → routées vers un modèle, jamais codemod).
const CODEMOD_REMOVE_VERB = /retire|retirer|supprim|enlev|elimin|remove|strip|nettoi|clean|efface|delete/
const CODEMOD_CONV_VERB   = /remplac|replac|convert|convertis|convertir|transform|change|passe|migrate|switch/
const CODEMOD_JUDGMENT_RE = /\btypes?\b|\btypage\b|error handling|gestion d'?erreurs?|\barchitecture\b|\basync\b|\bawait\b|refactor/

function detectCodemod(n, words) {
  if (words > 15) return null                      // tâche trop large pour être mécanique
  if (CODEMOD_JUDGMENT_RE.test(n)) return null     // besoin de jugement → modèle

  // remove-console — pas un remplacement (« remplace les console.log par le logger » exige un jugement).
  if (!/\b(?:remplac\w*|replac\w*|swap\w*)\b[^\n]{0,60}?\b(?:par|with|by)\b/.test(n) &&
      /\bconsole\b/.test(n) && (CODEMOD_REMOVE_VERB.test(n) || /\bconsole\.logs?\b/.test(n))) {
    return 'remove-console'
  }
  // var-to-const
  if (/\bvar\b/.test(n) && /\bconst\b/.test(n) &&
      (CODEMOD_CONV_VERB.test(n) || /var\s*(->|=>|→|par|en|to|vers)\s*const|en const|par const|to const/.test(n))) {
    return 'var-to-const'
  }
  // strip-trailing-whitespace
  const wsTarget = /trailing|whitespace|espaces?\s*(en|de)\s*fin|fin de ligne|espaces?\s*(superflus|inutiles)/
  if (wsTarget.test(n) && (CODEMOD_REMOVE_VERB.test(n) || /normalis/.test(n))) {
    return 'strip-trailing-whitespace'
  }
  return null
}

// Signaux d'incident réels : seuls eux justifient un hotfix (C5).
const INCIDENT_RE = /\bhotfix\b|\burgen\w*|\bincident\b|\bpanne\b|\bdown\b|\bcass[ée]\w*|\bregression\b|\bcritique\b|\bp0\b|\bprod\s+ko\b|\brollback\b/

// C07 : signaux lexicaux (FR/EN) des 5 pipelines jusque-là jamais atteints.
// N'agissent QUE dans selectPipeline (mode déjà décidé « pipeline ») : une tâche
// simple reste solo, ces regex ne changent pas la décision solo/pipeline.
// D-13 : + « migre les données », import depuis un système ancien / legacy (P18, P34).
const DATA_MIGRATION_RE = /\bmigrations?\s+(?:de|des|d')\s*(?:donnees|data)\b|\bdata\s+migrations?\b|\bmigr\w*\s+(?:les|des|nos|the)\s+(?:donnees|data)\b|\bmigrate\s+(?:the\s+)?data\b|\b(?:import\w*|migr\w*|transfer\w*|copie\w*|copy)\b[\s\S]{0,80}?\b(?:old|legacy|ancien(?:ne)?)\s+(?:[\w-]+\s+)?(?:database|db|crm|erp|system|systeme|base|mysql|oracle|mongodb|export)\b|\betl\b|\bimport(?:er)?\s+(?:massif|en masse|des donnees|les donnees|de donnees)\b|\bbulk\s+(?:import|load)\b/
const PERF_AUDIT_RE = /\baudit\w*\s+(?:de\s+|des\s+|les\s+|la\s+|the\s+)?perf\w*|\bperf(?:ormance)?\s+audit\b|\bprofil(?:e|er|age|ing)\b|\bgoulots?\b|\bbottlenecks?\b|\bflame\s*graph\b|\bn\s*\+\s*1\b|\bpourquoi.*\blent\b|\bslow\s+(?:queries|endpoints?|page)\b|\brequetes?\s+lentes?\b/
// D-13 : article + un qualificatif admis (« design the public API », « conçois le contrat d'API »).
const API_DESIGN_RE = /\b(?:conception|conceptualis\w*|design|concois|concevoir|definis|definir|define)\s+(?:de\s+|d'\s*|du\s+|the\s+|l'\s*|le\s+|la\s+|une?\s+|an?\s+|nos\s+|les\s+)?(?:[\w-]+\s+)?(?:contrats?\s+(?:de\s+l'\s*|de\s+|d'\s*)?)?(?:api|apis|endpoints?|routes?)\b|\bcontrats?\s+(?:de\s+l'\s*|d'\s*|de\s+)?api\b|\bopenapi\b|\bswagger\b|\bapi\s+(?:design|contract|first)\b|\bversionnement\s+(?:de\s+l'?\s*|d'\s*)?api\b/
const TEST_PIPELINE_RE = /\bcouverture\b|\bcoverage\b|\b(?:ecris|ecrire|ajoute|ajouter|write|add|complete|completer)\s+(?:des\s+|les\s+|de\s+|the\s+|more\s+)?(?:nouveaux\s+)?(?:tests?|specs?)\b|\btests?\s+(?:unitaires?|d'integration|e2e|manquants?)\b|\b(?:unit|integration)\s+tests?\b|\btdd\b|\bsuite de tests\b|\btest\s+suite\b/
const BUG_FIX_RE = /\bbugs?\b|\bbugfix\b|\bcorrige\b|\bcorriger\b|\bcorrection\s+(?:du|de|d')\b|\bregressions?\b|\bcrash\w*|\bstack\s*trace\b|\bfix\b|\bne\s+fonctionne\s+(?:plus|pas)\b|\bnot\s+working\b|\breproduis\w*|\bcause\s+(?:racine|profonde)\b|\broot\s+cause\b/

// Mesure finale L3 (défaut 1) — la demande exige-t-elle de PRODUIRE du code de production ?
// Un verbe de production dont le PREMIER livrable nommé ensuite (≤ 8 mots) est un livrable de
// production (« implémente la feature », « crée le schéma », « write the orders service ») ⇒ oui.
// « Écris la suite de tests du module… », « ajoute des tests au service… » : le premier livrable
// est un test ⇒ non (tests d'un code existant).
const PROD_VERB_RE = /^(?:implemente\w*|implementer|implement(?:s|ed|ing)?|cree[rz]?|creer|create[sd]?|creating|construi\w*|build(?:s|ing)?|develop\w*|genere[rz]?|generer|generate[sd]?|ajoute[rz]?|add(?:s|ing)?|ecri[st]?|ecrire|ecrivez|write|writes|writing|scaffold\w*)$/
const PROD_NOUN_RE = /^(?:migrations?|schemas?|services?|endpoints?|dtos?|controllers?|controleurs?|features?|fonctionnalites?|tables?|api|apis|routes?|composants?|components?|ecrans?|pages?|repositor(?:y|ies)|resolvers?|handlers?)$/
const TEST_NOUN_RE = /^(?:tests?|specs?|couverture|coverage|suite|suites)$/
function requiresProductionCode(n) {
  const words = n.split(/[^a-z0-9-]+/).filter(Boolean)
  for (let i = 0; i < words.length; i++) {
    if (!PROD_VERB_RE.test(words[i])) continue
    for (const w of words.slice(i + 1, i + 9)) {
      if (TEST_NOUN_RE.test(w)) break
      if (PROD_NOUN_RE.test(w)) return true
    }
  }
  return false
}

// ── Sélection de pipeline (best-fit par mots-clés) ───────────────────────────
// C5 : l'ordre compte. `production` NU ne capture plus tout (il masquait
// db-migrate et mobile) — il faut un signal d'incident pour router en hotfix.
// Lot K : appelée seulement quand le mode est déjà « pipeline » SANS intention de contrôle
// reconnue (ou pour `selectPipeline`). Les branches de contrôle restent un repli permissif, sauf
// pour une famille dont `detectControl` a reconnu un PIÈGE (`vetoes`).
function selectCodePipeline(n, vetoes = {}) {
  if (!vetoes.security && (SECURITY_STRONG_RE.test(n) || SECURITY_CONTEXT_RE.test(n))) return 'security-audit'
  if (!vetoes.perf && PERF_AUDIT_RE.test(n)) return 'perf-audit'
  if (!vetoes.review && REVIEW_INTENT_RE.test(n)) return 'review'
  if (API_DESIGN_RE.test(n)) return 'api-design'
  if (!vetoes.migration && (ZERO_DOWNTIME_RE.test(n) || /\bexpand\b|\bcontract\b/.test(n))) return 'migration'
  if (!vetoes.migration && DATA_MIGRATION_RE.test(n)) return 'data-migration'
  // Migration (+ ses tests, livrable neutre) sans autre livrable → mono-domaine.
  if (!vetoes.migration && /\bmigrations?\b/.test(n) &&
      !DELIVERABLES.some(d => !MIGRATION_NEUTRAL_KEYS.has(d.key) && d.re.test(n))) return 'db-migrate'
  if (/\bmobile\b|\breact native\b|\bexpo\b/.test(n)) return 'mobile'
  if (/\bhotfix\b/.test(n) || (/\bproduction\b|\bprod\b/.test(n) && INCIDENT_RE.test(n))) return 'hotfix'
  if (/\burgen\w*/.test(n)) return 'hotfix'
  // Mesure finale L3 (défaut 1) — `test` = 3 phases `tester` : jamais pour une demande qui
  // exige du code de production (schéma, service…) ; seulement pour tester du code existant.
  if (TEST_PIPELINE_RE.test(n) && !requiresProductionCode(n)) return 'test'
  if (BUG_FIX_RE.test(n)) return 'bug-fix'
  // "saas" seul (contexte : "pour mon SaaS multi-tenant") ne route plus ici (C8) —
  // seulement couplé à un verbe de construction, ou "bootstrap" qui reste un signal fort.
  if (/\bbootstrap\b/.test(n) || hasSaasBuild(n)) return 'saas-bootstrap'
  return 'feature'
}

/** Best-fit d'un pipeline pour une demande (intention de contrôle d'abord, puis code). */
function selectPipeline(input) {
  const n = stripFileNames(normalize(input))
  const control = detectControl(n)
  if (control.pipeline) return control.pipeline
  return selectCodePipeline(n, control.vetoes)
}

// ── Pondération de la décision (C2) ─────────────────────────────────────────
// Un signal solo FORT doit pouvoir gagner contre un signal pipeline FAIBLE.
// D-13 : « scope-long » n'est plus déclenché par la longueur seule (voir classifyTask).
// Lot K : les workflows de CONTRÔLE (revue, sécurité, perf, migrations) ne sont plus pesés ici —
// `detectControl` tranche en priorité. Restent pesés les signaux des pipelines de CODE.
const PIPELINE_WEIGHTS = {
  'livrables-multiples': 2,
  'couches-multiples': 2,
  'multi-couches': 2,
  'stack-double': 2,
  'workflow-incident': 2,
  'workflow-contrat-api': 2,
  'tests-transverses': 2,
  'scope-long': 1,
  'verbes-multiples': 1,
}
const SOLO_WEIGHTS = {
  'question-pure': 3,
  'ajout-champ-simple': 2,
  'mono-couche-explicite': 2,
  'edition-ciblee': 1,
  'description-courte': 0,
}
const PIPELINE_SIGNAL_KEYS = Object.keys(PIPELINE_WEIGHTS)
function weigh(signals, table) {
  return signals.reduce((sum, s) => {
    const key = Object.keys(table).find(k => s === k || s.startsWith(`${k}(`))
    return sum + (key ? table[key] : 0)
  }, 0)
}

// ── Lot K : paramètres numériques (ajustés par validation croisée, scripts/measure/classifier-cv-v3.mjs) ──
// tier3Threshold : score de raisonnement minimal du tier 3 ; weak : poids d'un terme faible ;
// familyCap : plafond du score d'une famille ; creativeMin : score créatif minimal d'une tâche créative.
// creativeFallbackMin (lot Q) : score minimal du repli créatif (sans effet quand le repli est coupé).
const DEFAULT_PARAMS = Object.freeze({ tier3Threshold: 2, weak: 1, familyCap: 2, creativeMin: 2, creativeFallbackMin: 2 })
/** Grille finie explorée par la validation croisée (jamais par le holdout). */
const TUNABLE_PARAMS = Object.freeze({ tier3Threshold: [2, 3], weak: [0.5, 1], familyCap: [2, 3], creativeMin: [2, 3], creativeFallbackMin: [2, 3] })
/**
 * Lot Q — repli créatif par défaut (`routing.creative_fallback` d'engines.yaml, défaut `on`). Coupé
 * (`classifyTask(t, { creativeFallback: false })`), la sortie est celle du lot K à l'identique.
 */
const DEFAULT_CREATIVE_FALLBACK = true
/** Taille maximale analysée par les détecteurs du lot K (linéarité garantie sur une entrée géante). */
const ANALYSIS_MAX_CHARS = 4000

// ── Lot K : texte de la DEMANDE (contexte, hors-périmètre et clauses niées retirés) ────────────
// Plus large que `effectiveText` : garde les clauses « existant » / « vérifier » (« check whether our
// API leaks data » est une demande d'audit) ; retire les phrases de contexte à la 1re personne, la fin
// de phrase hors périmètre et les clauses NIÉES (« pas de migration », « no schema change »).
const NEGATED_CLAUSE_RE = /\bpas de\b|\bpas d'|\bni\b|\bno\s+(?:\w+\s+){0,2}(?:change|changes|schema|endpoint|api|backend|frontend|db|database|migration)s?\b|\bwithout (?:changing|touching)\b|\bsans (?:changer|toucher|modifier)\b|\bne pas\b|\bdo not\b|\bdon'?t\b/
const VERIFY_RE = /\bverifi\w*|\bcheck\w*|\bensure\b|\bmake\s+sure\b|\bassure[rz]?-?(?:toi|vous)?\b|\bcontrole[rz]?\b/
const SEGMENT_SPLIT_RE = /[.!?;:\n]+(?=\s|$)|\s[-–—]+\s|\s*:\s+/
function requestText(nf) {
  const src = nf.length > ANALYSIS_MAX_CHARS ? nf.slice(0, ANALYSIS_MAX_CHARS) : nf
  const kept = []
  for (const sentence of src.split(SENTENCE_SPLIT_RE)) {
    if (!sentence || !sentence.trim() || FIRST_PERSON_CONTEXT_RE.test(sentence)) continue
    const clauses = []
    for (const clause of sentence.split(/[,;()[\]]|\s[-–—]+\s/)) {
      if (!clause || !clause.trim()) continue
      if (OFF_SCOPE_RE.test(clause)) break
      // « vérifie qu'il n'y a pas de fuite » : la négation porte sur l'objet de la vérification.
      if (NEGATED_CLAUSE_RE.test(clause) && !VERIFY_RE.test(clause)) continue
      clauses.push(clause.trim())
    }
    if (clauses.length) kept.push(clauses.join(', '))
  }
  return kept.join(' . ')
}

/** Premier « verbe » reconnu des segments (tête de phrase, après les formules d'amorce). */
const CONTROL_HEAD_RE = /^(?:review\w*|revue|revois|revoir|relis|relire|audit\w*|fais|faire|fait|effectue[rz]?|lance[rz]?|run|perform|conduct|do|check|verifie[rz]?|analyse[rz]?|analyze|profile[rz]?|scan\w*|inspect\w*|assess|evalue[rz]?|investigu\w*|investigate|diagnostique[rz]?|trouve[rz]?|find|cherche[rz]?|pentest\w*|mesure[rz]?|measure|passe)$/
function segmentHeads(t) {
  const heads = []
  for (const seg of t.split(SEGMENT_SPLIT_RE)) {
    let s = (seg || '').trim().replace(/^[^a-z0-9#]+/, '')
    s = s.replace(LX.LEAD_FILLER_RE, '')
    if (/^code\s*-?\s*review\b/.test(s)) { heads.push('review'); continue }
    const m = s.match(/^[a-z][a-z'-]*/)
    if (m) heads.push(m[0].replace(/'.*$/, ''))
  }
  return heads
}
/** 'build' (on construit) | 'control' (on contrôle) | null — le premier verbe reconnu l'emporte. */
function leadingAct(heads) {
  for (const h of heads) {
    if (CONTROL_HEAD_RE.test(h)) return 'control'
    if (LX.BUILD_HEAD_RE.test(h)) return 'build'
  }
  return null
}

// ── Lot K : intention de CONTRÔLE (décision prioritaire) ─────────────────────────────────────
/**
 * Reconnaît une demande de contrôle : acte (audit / revue / mesure / migration) + objet. Gère les
 * pièges : piste d'audit à construire, outil d'audit à écrire, relecture d'un texte, perf review RH,
 * test de charge à écrire, « reviews » produits ou bouton « request review », migration de framework,
 * explication pure.
 * @param {string} nf texte normalisé sans noms de fichiers
 * @returns {{pipeline:string|null, signal:string|null, why:string|null, vetoes:{review?:boolean,security?:boolean,perf?:boolean,migration?:boolean}}}
 */
function detectControl(nf) {
  const t = requestText(nf)
  const none = (vetoes, why = null) => ({ pipeline: null, signal: null, why, vetoes })
  if (!t.trim()) return none({})
  const heads = segmentHeads(t)
  const lead = leadingAct(heads)
  const build = lead === 'build'
  const hr = LX.HR_REVIEW_RE.test(t)
  const textObject = LX.TEXT_OBJECT_RE.test(t) && !LX.CODE_OBJECT_RE.test(t)
  const docsLead = heads.some(h => /^(?:redige[rz]?|rediger|documente[rz]?|document|draft|traduis|translate|reformule[rz]?|proofread)$/.test(h))
  // Tâche de TEXTE (relire / écrire un texte) : jamais un contrôle de code ou de base.
  const textTask = (textObject && (LX.REVIEW_ACT_RE.test(t) || LX.DOCS_HEAD_RE.test(heads[0] || '') || docsLead)) || docsLead || hr
  const vetoes = {}
  if (LX.EXPLAIN_RE.test(t)) return none({ review: true, security: true, perf: true, migration: true }, 'explication')
  if (textTask) return none({ review: true, security: true, perf: true, migration: true }, hr ? 'perf-review-rh' : 'texte')

  // 1. Audit de sécurité.
  const auditTrail = LX.AUDIT_TRAIL_RE.test(t)
  const auditTool = LX.AUDIT_TOOL_RE.test(t)
  const strongAct = /\baudit\w*|\bpentest\w*|\bscan\w*/.test(t)
  const securityStrongObject = /\bsecuri\w*|\bsecu\b|\bowasp\b|\bvulnerab\w*|\bfailles?\b|\bcve\w*|\bsecrets?\b|\bdependanc\w*|\bdependenc\w*|\bdeps\b|\bauthz\b|\bauthori[sz]ation\b|\bautorisations?\b|\bleaks?\b|\bfuites?\b|\bcross-?tenant\b|\bacross\s+(?:workspaces|tenants|organi[sz]ations|accounts)\b|\binjections?\b|\bxss\b|\bcsrf\b|\bssrf\b|\bidor\b|\bsurface\s+d'?attaque\b|\battack\s+surface\b/.test(t)
  if (auditTrail || auditTool || build) {
    vetoes.security = true
  } else if (LX.SECURITY_AUDIT_STRONG_RE.test(t) ||
             (strongAct && LX.SECURITY_OBJECT_RE.test(t)) ||
             (LX.AUDIT_ACT_RE.test(t) && securityStrongObject)) {
    return { pipeline: 'security-audit', signal: 'workflow-securite', why: 'audit de sécurité', vetoes }
  }

  // 2. Revue de code.
  if (build || LX.REVIEW_FEATURE_RE.test(t)) {
    vetoes.review = true
  } else if (LX.REVIEW_ACT_RE.test(t) && !/\bperf(?:ormance)?\s+reviews?\b/.test(t)) {
    return { pipeline: 'review', signal: 'workflow-review', why: 'revue de code', vetoes }
  }

  // 3. Audit de performance.
  if (build || (LX.LOAD_TEST_BUILD_RE.test(t) && lead !== 'control') || LX.METRIC_DISPLAY_RE.test(t)) {
    vetoes.perf = true
  } else if ((LX.PERF_AUDIT_STRONG_RE.test(t) && !/\bperf(?:ormance)?\s+reviews?\b/.test(t)) ||
             ((/\baudit\w*|\banalys\w*|\banalyz\w*/.test(t) || LX.PERF_ACT_RE.test(t)) && LX.PERF_OBJECT_RE.test(t) && !auditTrail)) {
    return { pipeline: 'perf-audit', signal: 'workflow-perf', why: 'audit de performance', vetoes }
  }

  // 4. Migrations de base (données > schéma sans interruption > migration SQL simple).
  const hasMig = LX.MIGRATION_ACT_RE.test(t)
  const db = LX.DB_OBJECT_RE.test(t)
  const dataMove = LX.DATA_MIGRATION_ACT_RE.test(t) ||
    /\bmigr\w*\b[^.]{0,40}\b(?:de|from)\s+(?:mysql|mariadb|mongo\w*|oracle|sqlite|sql\s+server|dynamo\w*|firebase|firestore)\b/.test(t)
  const zeroDowntime = LX.ZERO_DOWNTIME_RE.test(t)
  const framework = hasMig && !db && !dataMove && LX.FRAMEWORK_MIGRATION_RE.test(t)
  if (framework) {
    vetoes.migration = true
  } else if (dataMove && (db || hasMig || LX.PROD_RE.test(t) || /\bdonnees\b|\bdata\b/.test(t))) {
    return { pipeline: 'data-migration', signal: 'workflow-donnees', why: 'migration de données', vetoes }
  } else if (zeroDowntime && (hasMig || LX.SCHEMA_CHANGE_RE.test(t))) {
    return { pipeline: 'migration', signal: 'workflow-migration', why: 'migration sans interruption', vetoes }
  } else if (hasMig && (db || LX.MIGRATION_APPLY_RE.test(t))) {
    return { pipeline: 'db-migrate', signal: 'workflow-db-migrate', why: 'migration SQL', vetoes }
  }
  return none(vetoes)
}

// ── Lot K : score de RAISONNEMENT par familles de concepts ───────────────────────────────────
/** @returns {{score:number, families:string[]}} */
function reasoningScore(t, p = DEFAULT_PARAMS) {
  let score = 0
  const families = []
  const hr = LX.HR_REVIEW_RE.test(t)
  for (const f of LX.REASONING_FAMILIES) {
    // Perf affichée (onglet, graphique) ou perf review RH : la donnée, pas le problème.
    if (f.key === 'performance' && (hr || LX.METRIC_DISPLAY_RE.test(t))) continue
    let s = 0
    const strong = (t.match(new RegExp(f.strong.source, 'g')) || []).length
    const weak = (t.match(new RegExp(f.weak.source, 'g')) || []).length
    s = strong * 2 + weak * p.weak
    if (s > 0) {
      families.push(f.key)
      score += Math.min(p.familyCap, s)
    }
  }
  return { score, families }
}

// ── Lot K : traits CRÉATIFS (UX / rédaction) ─────────────────────────────────────────────────
function countRe(re, t) { return (t.match(new RegExp(re.source, 'g')) || []).length }
/**
 * @returns {{score:number, ux:number, docs:number, subclass:'ux'|'docs'|null, trivial:boolean}}
 */
function creativeTraits(t, p = DEFAULT_PARAMS) {
  const heads = segmentHeads(t)
  const lead = heads.find(h => LX.UX_HEAD_RE.test(h) || LX.DOCS_HEAD_RE.test(h) || LX.BUILD_HEAD_RE.test(h) || CONTROL_HEAD_RE.test(h)) || ''
  const uxStrong = countRe(LX.UX_STRONG_RE, t)
  const uxWeak = countRe(LX.UX_WEAK_RE, t)
  const docsStrong = countRe(LX.DOCS_STRONG_RE, t)
  const docsWeak = countRe(LX.DOCS_WEAK_RE, t)
  const techDesign = LX.TECH_DESIGN_OBJECT_RE.test(t)
  let ux = uxStrong * 2 + uxWeak * p.weak
  let docs = docsStrong * 2 + docsWeak * p.weak
  // Verbe de conception / rédaction en tête : la tâche PRODUIT un design ou un texte.
  if (LX.UX_HEAD_RE.test(lead) && ux > 0 && !(techDesign && uxStrong === 0)) ux += 1
  if (LX.DOCS_HEAD_RE.test(lead) && (docs > 0 || LX.TEXT_OBJECT_RE.test(t))) docs += 1
  // Implémentation d'UI (« implémente le toggle dark mode en persistant dans localStorage ») : du code.
  const implementing = LX.BUILD_HEAD_RE.test(lead) && !LX.DOCS_HEAD_RE.test(lead) && LX.IMPLEMENTATION_RE.test(t)
  if (implementing && uxStrong === 0) ux = 0
  if (implementing && docsStrong === 0) docs = 0
  // Coquille, renommage, formatage d'un document : édition mécanique, pas une tâche créative.
  // (« typo » au sens typographie — « une palette et une typo » — n'est pas visé : UX fort présent.)
  if (LX.MECHANICAL_EDIT_RE.test(t) && uxStrong === 0 && !/\brelecture\b|\brelis\b|\bproofread\w*|\bton\b|\btone\b/.test(t)) { ux = 0; docs = 0 }
  const score = ux + docs
  return {
    score, ux, docs,
    subclass: score > 0 ? (ux > docs ? 'ux' : 'docs') : null,
    trivial: docs > ux && LX.TRIVIAL_RE.test(t),
  }
}

// ── Lot SP1 : créatif COMPLEXE (montée Super Power) ──────────────────────────────────────────
/** Seuils du créatif complexe (lot SP1, resserrés lot U) : livrables énumérés, longueur de la consigne. */
const CREATIVE_COMPLEX = Object.freeze({ minParts: 3, minWords: 40, minLongParts: 2 })
/** Séparateurs d'énumération : virgule, point-virgule, retour ligne, « et » / « and », « + », puce. */
const PART_SEP_RE = /[,;\n+]|\s(?:et|and|puis|then)\s|^\s*(?:[-*•]|\d+[.)])\s/gm
/**
 * Tâche créative (traits propres, non triviale) jugée COMPLEXE : livrable MULTI-PARTIES (≥ 3 parties
 * énumérées qui nomment chacune un livrable substantiel : « wireframes, textes et parcours ») ou brief
 * LONG (≥ 40 mots) qui en nomme au moins 2. Lot U — faux positifs écartés : énumération d'adjectifs
 * (« tweet court, drôle et percutant »), formats courts (titre, accroche, bio, post, e-mail), brief
 * long sur un livrable unique, et toute consigne d'implémentation (marqueurs de code : le créatif
 * complexe vise un design ou un texte, pas un composant à coder). Consommé SEULEMENT quand
 * Super Power est demandé (`classifyTask(t, { superPower: true })`) : la tâche passe alors tier 3.
 * Sans Super Power, la sortie du classifieur n'en dépend pas (non-régression bit à bit).
 * @param {{score:number, trivial:boolean}} creative  `creativeTraits()`
 * @param {string} raw  consigne brute
 * @returns {{complex:boolean, why:string|null}}
 */
function creativeComplexity(creative, raw) {
  if (!creative || creative.trivial || !(creative.score > 0)) return { complex: false, why: null }
  const text = String(raw || '')
  const n = normalize(text)
  // Lot U — implémentation (code, fichiers, API) : jamais un créatif complexe. « composants » d'un
  // design system reste un livrable de design.
  if (LX.IMPLEMENTATION_RE.test(n) || LX.CREATIVE_FB_CODE_RE.test(n.replace(/\bcomposants?\b|\bcomponents?\b/g, ' '))) return { complex: false, why: null }
  const parts = n.split(PART_SEP_RE).filter(s => LX.SP_DELIVERABLE_RE.test(s)).length
  const words = wordCount(text)
  if (words >= CREATIVE_COMPLEX.minWords && parts >= CREATIVE_COMPLEX.minLongParts) return { complex: true, why: `brief long (${words} mots, ${parts} livrables)` }
  if (parts >= CREATIVE_COMPLEX.minParts) return { complex: true, why: `multi-parties (${parts} livrables)` }
  return { complex: false, why: null }
}

// ── Lot Q : REPLI créatif (zone incertaine du lot K) ─────────────────────────────────────────
/**
 * Appelé seulement quand le lot K rend `standard` pour une tâche solo hors contrôle. Rend `creative`
 * si la capacité est INCERTAINE — aucun terme de raisonnement fort, score de raisonnement sous le
 * seuil, ni édition triviale, ni explication, ni marqueur de code / d'implémentation — et qu'au moins
 * un livrable créatif faible est nommé (écran, état, flux, plan, sommaire, RFC, brief, noms, ton…),
 * le verbe de tête (imaginer, décrire, organiser, rédiger, proposer…) ajoutant 1.
 * @returns {{score:number, ux:number, docs:number, subclass:'ux'|'docs'}|null}
 */
function creativeFallbackTraits(t, p, rs) {
  if (rs.score >= p.tier3Threshold) return null
  if (LX.REASONING_FAMILIES.some(f => f.strong.test(t))) return null
  if (LX.TRIVIAL_RE.test(t) || LX.MECHANICAL_EDIT_RE.test(t) || LX.EXPLAIN_RE.test(t)) return null
  if (LX.CREATIVE_FB_CODE_RE.test(t) || LX.IMPLEMENTATION_RE.test(t)) return null
  const ux = countRe(LX.CREATIVE_FB_UX_RE, t)
  const docs = countRe(LX.CREATIVE_FB_DOCS_RE, t)
  if (ux + docs === 0) return null
  const head = LX.CREATIVE_FB_HEAD_RE.test(segmentHeads(t)[0] || '') ? 1 : 0
  const score = head + ux + docs
  if (score < p.creativeFallbackMin) return null
  return { score, ux, docs, subclass: ux > docs ? 'ux' : 'docs' }
}

// ── Classifieur ───────────────────────────────────────────────────────────────
/**
 * Structure de décision (lot K) :
 *  0. tier 0 codemod (inchangé) ;
 *  1. intention de CONTRÔLE (`detectControl`) → pipeline de contrôle, décision prioritaire
 *     (db-migrate cède à une demande multi-couches) ;
 *  2. sinon pesée solo / pipeline de CODE (livrables, couches, multi-couches…) — D-13, C1-C8 ;
 *  3. tier : contrôle (hors db-migrate) ⇒ 3 ; sinon score de familles de concepts ≥ seuil ⇒ 3 ;
 *     édition triviale ⇒ 1 ; tâche créative ⇒ ≤ 2 ;
 *  4. capability : `creative` si les traits créatifs dominent (sous-classe ux / docs), sinon
 *     `reasoning` si le score de raisonnement atteint le seuil (ou contrôle de raisonnement),
 *     sinon `standard` ;
 *  5. lot Q — repli créatif (`opts.creativeFallback`, défaut DEFAULT_CREATIVE_FALLBACK) : une tâche
 *     solo hors contrôle restée `standard` passe `creative` si `creativeFallbackTraits` la reconnaît ;
 *     le tier n'est pas modifié ; la sortie porte alors `capabilityFallback: true` et le signal
 *     `repli-creatif(score)`. Repli coupé : sortie du lot K à l'identique.
 * @param {string} description
 * @param {{params?:Partial<typeof DEFAULT_PARAMS>, creativeFallback?:boolean, superPower?:boolean}} [opts]
 *   `superPower` (lot SP1) : un créatif complexe (`creativeComplexity`) passe tier 3 ; absent/faux ⇒ sortie inchangée.
 */
function classifyTask(description, opts = {}) {
  const p = { ...DEFAULT_PARAMS, ...((opts && opts.params) || {}) }
  const raw = String(description || '')
  const n = normalize(raw)
  const words = wordCount(raw)
  const signals = []

  // ── Tier 0 : codemod déterministe ($0) — court-circuite tout le reste ─────────
  const codemodIntent = detectCodemod(n, words)
  if (codemodIntent) {
    return {
      mode: 'codemod',
      pipeline: null,
      tier: 0,
      codemod: codemodIntent,
      suggestedPipeline: null,
      pipelineKind: null,
      autoLaunch: false,
      capability: 'standard',
      capabilitySubclass: null,
      signals: [`codemod:${codemodIntent}`],
      reason: `Tier 0 (codemod déterministe, $0, ~1ms) : ${codemodIntent}. Exécuté par codemod.js, aucun agent.`,
    }
  }

  // Texte sans noms de fichiers : base de toute déduction d'intention (C4).
  const nf = stripFileNames(n)
  // D-13 : texte EFFECTIF (sans contexte, clauses conditionnelles / existantes /
  // niées) — base du comptage des couches et livrables.
  const eff = effectiveText(nf)
  const effOrAll = eff.trim() ? eff : nf
  const effNoPaths = stripPaths(effOrAll)
  // Lot K : texte de la demande (contexte, hors-périmètre, négations retirés) — tier et capacité.
  const req = requestText(nf)

  // ── Signaux PIPELINE (code) ────────────────────────────────────────────────
  // 1. ≥MIN_DELIVERABLES livrables distincts reliés par un connecteur (C1).
  const matchedDeliverables = DELIVERABLES.filter(d => d.re.test(effNoPaths)).map(d => d.key)
  const uniqueDeliverables = [...new Set(matchedDeliverables)]
  const enumSeparators = (n.match(ENUM_PUNCT_RE) || []).length
  const hasConnector = CONNECTOR_RE.test(n) || enumSeparators >= 2
  if (uniqueDeliverables.length >= MIN_DELIVERABLES && hasConnector) {
    signals.push(`livrables-multiples(${uniqueDeliverables.join('+')})`)
  }

  // Intention de CONTRÔLE (lot K), calculée tôt : une migration de framework (veto) ne compte pas
  // comme couche base de données.
  let control = detectControl(nf)

  // 2. Couches distinctes DEMANDÉES (D-13) — db / api / web / mobile.
  const layers = detectLayers(control.vetoes.migration ? effOrAll.replace(/\bmigrations?\b/g, ' ') : effOrAll)
  if (layers.length >= 2) signals.push(`couches-multiples(${layers.join('+')})`)

  // 3. Multi-couches déclaré / stack complète.
  if (hasMultilayerSignal(effOrAll)) signals.push('multi-couches')
  if (STACK_PAIR_RE.test(effOrAll)) signals.push('stack-double')

  // 4. Scope large (C3 + D-13) : la longueur SEULE ne décompose plus rien. « scope-long »
  //    exige > 40 mots ET ≥ 3 familles de problèmes durs distinctes.
  const verbsFound = ACTION_VERB_GROUPS.filter(re => re.test(effOrAll)).length
  const families = COMPLEXITY_FAMILIES.filter(f => f.re.test(nf)).map(f => f.key)
  if (words > 40 && families.length >= 3) signals.push('scope-long')
  if (verbsFound >= 3) signals.push(`verbes-multiples(${verbsFound})`)

  // 5. Workflows de code multi-phases.
  if (PROD_RE.test(nf) && INCIDENT_STRONG_RE.test(nf)) signals.push('workflow-incident')
  if (API_DESIGN_RE.test(nf) && API_CONTRACT_RE.test(nf)) signals.push('workflow-contrat-api')
  if (TEST_KINDS.filter(re => re.test(nf)).length >= 2) signals.push('tests-transverses')

  // ── Intention de CONTRÔLE (lot K) : décision prioritaire ─────────────────────
  if (control.pipeline === 'db-migrate') {
    // Une migration noyée dans une demande multi-couches (« index + migration, endpoint, champ de
    // recherche dans le front ») est une feature : le pipeline db-migrate ne s'applique pas.
    const otherLayers = layers.filter(l => l !== 'db')
    if (otherLayers.length > 0 || signals.some(s => s.startsWith('livrables-multiples') || s === 'multi-couches' || s === 'stack-double')) {
      signals.push('db-migrate-multicouche')
      control = { pipeline: null, signal: null, why: null, vetoes: control.vetoes }
    }
  }
  if (control.signal) signals.push(control.signal)
  if (!control.pipeline && control.why) signals.push(`piege-controle(${control.why})`)

  const isPipelineSignal = s => PIPELINE_SIGNAL_KEYS.some(k => s === k || s.startsWith(`${k}(`))
  const pipelineSignals = signals.filter(isPipelineSignal)

  // ── Signaux SOLO ─────────────────────────────────────────────────────────────
  const isQuestion = QUESTION_RE.test(n)
  if (SOLO_RE.test(n) || isQuestion) signals.push('edition-ciblee')
  if (isQuestion) signals.push('question-pure')
  if (SINGLE_FIELD_RE.test(n)) signals.push('ajout-champ-simple')
  if (MONO_LAYER_RE.test(n)) signals.push('mono-couche-explicite')
  if (words > 0 && words < 15 && pipelineSignals.length === 0 && !control.pipeline) signals.push('description-courte')

  const soloSignals = signals.filter(s => s in SOLO_WEIGHTS ||
    Object.keys(SOLO_WEIGHTS).some(k => s.startsWith(`${k}(`)))

  // ── Décision mode ────────────────────────────────────────────────────────────
  // Contrôle reconnu ⇒ pipeline de contrôle (tranche, n'est plus pesé). Sinon C2 : poids pipeline
  // vs poids solo (égalité → solo, CLAUDE.md : « Défaut = 1 agent »).
  const pipelineWeight = weigh(pipelineSignals, PIPELINE_WEIGHTS)
  const soloWeight = weigh(soloSignals, SOLO_WEIGHTS)
  const mode = control.pipeline ? 'pipeline' : (pipelineWeight > soloWeight ? 'pipeline' : 'solo')
  const pipeline = control.pipeline || (mode === 'pipeline' ? selectCodePipeline(n, control.vetoes) : null)

  // ── Tier (lot K : score de familles de concepts) ─────────────────────────────
  const rs = reasoningScore(req || nf, p)
  const creative = creativeTraits(req || nf, p)
  const reasoningByScore = rs.score >= p.tier3Threshold
  const reasoningControl = ['review', 'security-audit', 'perf-audit', 'migration', 'data-migration'].includes(control.pipeline)
  const creativePrimary = !control.pipeline && mode === 'solo' &&
    creative.score >= p.creativeMin && creative.score > rs.score
  let tier = 2
  let tierReason = 'standard'
  if (reasoningControl) {
    tier = 3; tierReason = `contrôle (${control.pipeline})`
  } else if (creativePrimary) {
    if (creative.trivial) { tier = 1; tierReason = 'rédaction triviale' } else { tier = 2; tierReason = 'créatif' }
    // Lot SP1 — Super Power demandé : un créatif complexe monte au tier 3 (sinon plafond 2 inchangé).
    if (opts && opts.superPower === true) {
      const cx = creativeComplexity(creative, raw)
      if (cx.complex) { tier = 3; tierReason = `créatif complexe — ${cx.why} (Super Power)` }
    }
  } else if (LX.TRIVIAL_RE.test(req || nf) && !reasoningByScore) {
    tier = 1; tierReason = 'trivial'
  } else if (reasoningByScore) {
    tier = 3; tierReason = `raisonnement complexe (${rs.families.join('+')})`
  }
  // Construire un SaaS ou concevoir un contrat d'API public : décisions d'architecture.
  const designsApi = /\b(?:design\w*|concevoir|concois|conception|conceptualis\w*|definis|definir|define|architect\w*)\b/.test(req || nf)
  if (mode === 'pipeline' && (pipeline === 'saas-bootstrap' || (pipeline === 'api-design' && designsApi))) { tier = 3; tierReason = `architecture (${pipeline})` }
  // Un pipeline reste au moins tier 2 (jamais 1).
  if (mode === 'pipeline' && tier === 1) { tier = 2; tierReason = 'standard' }
  signals.push(`score-raisonnement(${rs.score})`)
  if (creative.score > 0) signals.push(`score-creatif(${creative.score})`)

  // ── Capability (lot K) : traits créatifs propres > raisonnement > standard ───
  let capability = 'standard'
  let capabilitySubclass = null
  if (creativePrimary) {
    capability = 'creative'; capabilitySubclass = creative.subclass || 'docs'
  } else if (reasoningControl || tier === 3) {
    capability = 'reasoning'
  }
  // ── Lot Q : repli créatif (capacité incertaine) ──────────────────────────────
  const fallbackOn = (opts && typeof opts.creativeFallback === 'boolean') ? opts.creativeFallback : DEFAULT_CREATIVE_FALLBACK
  let capabilityFallback = false
  if (fallbackOn && capability === 'standard' && mode === 'solo' && !control.pipeline) {
    const fb = creativeFallbackTraits(req || nf, p, rs)
    if (fb) {
      capability = 'creative'; capabilitySubclass = fb.subclass; capabilityFallback = true
      signals.push(`repli-creatif(${fb.score})`)
    }
  }

  // ── D-1 (ADR-033) : suggestion vs lancement ──────────────────────────────────
  // `mode`/`pipeline` décrivent la COMPLEXITÉ ; le lancement par défaut suit
  // pipeline-policy.js : un pipeline de code est SUGGÉRÉ (jamais lancé sans
  // `--pipeline`), un pipeline de contrôle est lancé automatiquement.
  const launch = defaultLaunch({ mode, pipeline })

  // ── Raison lisible ───────────────────────────────────────────────────────────
  let reason
  if (mode === 'pipeline') {
    const why = control.pipeline ? `intention de contrôle (${control.why})` : pipelineSignals.join(', ')
    reason = `Décomposition (${pipeline}) : ${why}. Tier ${tier} (${tierReason}).`
    if (!launch.pipeline) reason += ` Lancement par défaut : solo — ${suggestionText(pipeline)}.`
  } else {
    const why = signals.length ? signals.join(', ') : 'tâche ciblée'
    reason = `Solo (1 agent) : ${why}. Tier ${tier} (${tierReason}).`
  }
  reason += ` Capacité ${capability}${capabilitySubclass ? `:${capabilitySubclass}` : ''}${capabilityFallback ? ' (repli créatif)' : ''}.`

  return {
    mode, pipeline, tier, codemod: null, signals, reason,
    suggestedPipeline: launch.suggestedPipeline,
    pipelineKind: launch.pipelineKind,
    autoLaunch: launch.launch === 'pipeline',
    capability, capabilitySubclass,
    // Lot Q : présent seulement quand le repli a tranché (sortie du lot K inchangée sinon).
    ...(capabilityFallback ? { capabilityFallback: true } : {}),
  }
}

/**
 * Lot K — classe de capacité d'après le TEXTE seul, pour le repli de `engine-decide.capabilityOfText`
 * (aucune classification fournie). Source unique : la même décision que `classifyTask`.
 * `standard` n'est décisif que pour une édition triviale (coquille, renommage, formatage) ; sinon
 * `null` (« non décisif ») laisse l'agent / la phase trancher, comme avant.
 * Lot Q : `opts.creativeFallback` (booléen, défaut DEFAULT_CREATIVE_FALLBACK) — passé par engine-decide
 * d'après `routing.creative_fallback` ; un repli appliqué est signalé par la source `text-creative-fallback`.
 * @param {string} text
 * @param {{creativeFallback?:boolean}} [opts]
 * @returns {{capability:'reasoning'|'creative'|'standard', subclass:string|null, source:string}|null}
 */
function capabilityFromText(text, opts = {}) {
  const raw = String(text || '')
  if (!raw.trim()) return null
  const r = classifyTask(raw, (opts && typeof opts.creativeFallback === 'boolean') ? { creativeFallback: opts.creativeFallback } : {})
  if (r.capability === 'standard') {
    const nf = stripFileNames(normalize(raw))
    return (LX.TRIVIAL_RE.test(nf) || LX.MECHANICAL_EDIT_RE.test(nf)) ? { capability: 'standard', subclass: null, source: 'text-trivial' } : null
  }
  return { capability: r.capability, subclass: r.capability === 'creative' ? (r.capabilitySubclass || null) : null, source: r.capabilityFallback ? 'text-creative-fallback' : 'text' }
}

module.exports = { classifyTask, capabilityFromText, normalize, selectPipeline, stripFileNames, detectControl, reasoningScore, creativeTraits, creativeFallbackTraits, creativeComplexity, CREATIVE_COMPLEX, DEFAULT_PARAMS, TUNABLE_PARAMS, DEFAULT_CREATIVE_FALLBACK }

// ── CLI ───────────────────────────────────────────────────────────────────────
if (require.main === module) {
  const desc = process.argv.slice(2).join(' ')
  if (!desc.trim()) {
    console.error('Usage : node task-classifier.js "<description de la tâche>"')
    process.exit(1)
  }
  console.log(JSON.stringify(classifyTask(desc), null, 2))
}
