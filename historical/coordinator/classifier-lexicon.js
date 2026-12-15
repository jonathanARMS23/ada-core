'use strict'
/**
 * coordinator/classifier-lexicon.js — lexiques du classifieur de tâches (lot K, 2026-10-11).
 *
 * Données PURES (expressions régulières sur texte normalisé : minuscules, sans accents), aucune
 * logique de décision : celle-ci vit dans task-classifier.js. Trois blocs :
 *
 *  1. FAMILLES DE CONCEPTS « raisonnement » (tier 3 / capability reasoning). Chaque famille a des
 *     termes FORTS (poids 2) et FAIBLES (poids `weak`, 1 par défaut). Le score d'une famille est
 *     plafonné (`familyCap`) : un texte qui répète la même idée ne monte pas seul au tier 3, deux
 *     familles faibles distinctes le peuvent. Les termes sont des CONCEPTS (synonymes FR/EN,
 *     formes fléchies), pas une liste blanche de mots exacts.
 *  2. INTENTIONS DE CONTRÔLE (revue, audit sécurité, audit perf, migrations) : un acte (verbe ou
 *     nom d'audit / revue / mesure / migration) + un objet, et les PIÈGES qui les annulent
 *     (piste d'audit à construire, relecture d'un texte, perf review RH, test de charge à écrire,
 *     migration de framework).
 *  3. TRAITS CRÉATIFS (UX / rédaction) et ÉDITIONS TRIVIALES (tier 1).
 */

// ── 1. Familles de concepts « raisonnement » ────────────────────────────────────────────────
const REASONING_FAMILIES = [
  {
    key: 'concurrence',
    strong: /\brace\s+conditions?\b|\ben\s+meme\s+temps\b|\bau\s+meme\s+(?:moment|instant)\b|\bat\s+the\s+same\s+(?:time|moment)\b|\bsimultaneously\b|\bsimultanement\b|\boversell\w*|\bsurvente\b|\bconditions?\s+de\s+(?:course|concurrence)\b|\bconcurren\w*|\bdeadlocks?\b|\binterblocage\w*|\bmutex\w*|\bsemaphore\w*|\bthread-?safe\w*|\batomi\w*|\b(?:lock|verrou)\s+(?:pessimiste|optimiste|distribue|exclusif|pessimistic|optimistic|distributed|exclusive|advisory)\b|\b(?:pessimistic|optimistic|advisory|distributed)\s+lock\w*|\bdouble[-\s](?:reservation|booking|charge|debit|paiement|payment|spend|soumission|submit|traitement|processing)s?\b|\b(?:same|meme)\s+(?:job|message|event|evenement|tache|task)\b|\bout[-\s]of[-\s]order\b|\bdans\s+le\s+desordre\b|\bhors\s+d'?ordre\b|\bverrouill\w*/,
    weak: /\bsimultan\w*|\ben\s+parallele\b|\bparallel\w*|\bthreads?\b|\bworkers?\b|\bverrous?\b|\blocks?\b|\blocking\b|\bfiles?\s+d'?attente\b|\bqueues?\b|\btemps\s+reel\b|\breal[-\s]?time\b/,
  },
  {
    key: 'coherence-distribution',
    strong: /\breconcil\w*|\brapprochement\w*|\bdistributed\b|\b(?:systemes?|verrous?|locks?|caches?|transactions?|traitements?|architectures?|calculs?|jobs?|queues?|files?)\s+distribue\w*|\bdistribue\w*\s+(?:sur|entre)\s+(?:plusieurs|\d+)\b|\bacross\s+(?:\d+|multiple|several|many)\s+(?:\w+\s+)?(?:instances|nodes|servers|replicas|regions|pods)\b|\b(?:plusieurs|\d+)\s+(?:instances|noeuds|serveurs|replicas|pods)\b|\bmulti-?(?:instances?|region|node|replica|master)\b|\breplica\w*|\bconsensus\b|\beventual(?:ly)?\s+consisten\w*|\bcoherence\s+(?:a\s+terme|eventuelle|forte|des\s+donnees)\b|\bconsistency\b|\bidempoten\w*|\bexactly[-\s]?once\b|\bat[-\s]?least[-\s]?once\b|\bdeduplicat\w*|\bdedoublonn\w*|\bconflict\s+resolution\b|\bresolution\s+(?:de|des)\s+conflits\b|\boffline[-\s]?first\b|\bsagas?\b|\boutbox\b|\btwo[-\s]phase\s+commit\b|\b2pc\b|\bisolation\s+level\b|\bniveau\s+d'?isolation\b|\bzero[-\s]?downtime\b|\bsans\s+(?:aucune\s+)?(?:interruption|coupure|downtime)\b|\bwithout\s+(?:any\s+)?downtime\b|\blive\s+table\b|\btable\s+(?:live|en\s+prod\w*)\b|\bwithout\s+locking\b|\bsans\s+verrouill\w*|\bexpand\s*\/?\s*contract\b|\brollback\b|\bretour\s+arriere\b/,
    weak: /\bduplicates?\b|\bdoublons?\b|\bhors[-\s]ligne\b|\boffline\b|\bsync\w*|\bsynchronis\w*|\btransactions?\b|\btransactionnel\w*|\bbackfill\w*|\b\d+\s*m\s+(?:rows|lignes)\b|\b\d+\s*(?:millions?|million)\s+(?:de\s+)?(?:rows|lignes)\b|\bordre\s+des\s+evenements\b|\bordering\b|\bconflits?\b|\bconflicts?\b|\bmulti-?tenant\w*/,
  },
  {
    key: 'cache',
    strong: /\bcache\s+invalidation\b|\binvalidation\s+(?:de|du|des)\s+(?:la\s+)?caches?\b|\binvalidat\w*\s+(?:the\s+|le\s+|la\s+|les\s+)?caches?\b|\bstale\s+(?:data|cache|reads?)\b|\bdonnees\s+perimees\b|\bcache\s+coheren\w*|\bcache\s+stampede\b|\bthundering\s+herd\b/,
    weak: /\bcaches?\b|\bcaching\b|\bperime\w*|\bstale\b|\bttl\b|\binvalidat\w*|\bmemoiz\w*/,
  },
  {
    key: 'algorithmique',
    strong: /\barrondis?\b|\brounding\b|\bvirgule\s+flottante\b|\bfloating[-\s]point\b|\bprecision\s+(?:numerique|decimale|des\s+calculs)\b|\bnumerical\s+precision\b|\balgo\b|\balgos\b|\balgorithm\w*|\bheuristi\w*|\btsp\b|\btraveling\s+salesman\b|\bvoyageur\s+de\s+commerce\b|\bshortest\s+(?:path|routes?)\b|\bplus\s+courts?\s+chemins?\b|\bdijkstra\b|\ba\s*\*\s*search\b|\bcomplexit\w*|\bbig[-\s]?o\b|\bo\s*\(\s*n\b|\bprogrammation\s+dynamique\b|\bdynamic\s+programming\b|\bbacktracking\b|\bbin\s+packing\b|\bknapsack\b|\bsac\s+a\s+dos\b|\bsliding\s+window\b|\bfenetre\s+glissante\b|\btoken\s+bucket\b|\bseau\s+a\s+jetons\b|\bgraph\s+(?:traversal|search)\b|\bparcours\s+de\s+graphe\b|\btri\s+topologique\b|\btopological\s+sort\b|\bparseurs?\b|\bparsers?\b|\bcompilat\w*/,
    weak: /\bgraph(?:e|es|s)?\b|\brecursi\w*|\bscheduling\b|\bplanification\b|\bchevauchement\w*|\boverlap\w*|\bcontraintes?\b|\bconstraints?\b|\brate[-\s]?limit\w*|\blimiteur\s+de\s+debit\b|\bunder\s+\d+\s*(?:ms|s|sec\w*)\b|\ben\s+moins\s+de\s+\d+\s*(?:ms|s|sec\w*)\b|\boptimal\w*|\bcombinatoir\w*|\bmatching\b|\bclustering\b/,
  },
  {
    key: 'debogage-difficile',
    strong: /\bflaky\b|\bintermittent\w*|\bnon[-\s]?determinis\w*|\bsporadi\w*|\bheisenbugs?\b|\b(?:1|one|une\s+fois)\s+(?:in|sur|out\s+of)\s+\d+\b|\bonly\s+(?:on|in)\s+(?:ci|prod\w*|staging)\b|\buniquement\s+(?:sur|en)\s+(?:la\s+)?(?:ci|prod\w*)\b|\bfigure\s+out\s+why\b|\b(?:comprendre|trouve[rz]?|cherche[rz]?|identifie[rz]?)\s+pourquoi\b|\bcause\s+(?:racine|profonde)\b|\broot\s+cause\b|\bmemory\s+leaks?\b|\bfuites?\s+(?:de\s+)?memoire\b|\bsegfault\w*|\bcorruption\b|\bdata\s+loss\b|\bperte\s+de\s+donnees\b/,
    weak: /\bsous\s+charge\b|\bunder\s+(?:heavy\s+)?load\b|\bcrash\w*|\baleatoire\w*|\brandom(?:ly)?\b|\bparfois\b|\bsometimes\b|\bdebug\w*|\bdebogu\w*|\binvestigu\w*|\binvestigat\w*|\banalyse\s+et\s+corrige\b/,
  },
  {
    key: 'securite',
    strong: /\bvulnerab\w*|\bowasp\b|\broles?\s*guards?\b|\bgestion\s+des\s+(?:roles|droits|permissions)\b|\brole[-\s]based\b|\bgating\b|\b@roles\b|\binjections?\b|\bxss\b|\bcsrf\b|\bssrf\b|\bidor\b|\bpentest\w*|\bcve\b|\bauthz\b|\bauthori[sz]ation\b|\bautorisations?\b|\brbac\b|\babac\b|\brls\b|\brow[-\s]level\s+security\b|\brefresh\s+tokens?\b|\b(?:reuse|replay)\s+detection\b|\bdetection\s+de\s+(?:reutilisation|rejeu)\b|\bchiffr\w*|\bencrypt\w*|\bdecrypt\w*|\bcryptograph\w*|\bcross-?tenant\b|\b(?:tenant|inter-?tenants?)\s+isolation\b|\bisolation\s+(?:des|entre(?:\s+les)?)\s+tenants\b|\bfailles?\s+de\s+securite\b|\bsecurity\s+(?:holes?|flaws?|issues?)\b|\bescalad\w*\s+de\s+privileges?\b|\bprivilege\s+escalation\b|\bcontrole\s+d'?acces\b|\baccess\s+control\b|\bsecurit\w*\s+(?:audit|review)\b|\b(?:audit|revue)\s+(?:de\s+)?securit\w*/,
    weak: /\bsecuri\w*|\bsecu\b|\bsecrets?\b|\bpermissions?\b|\bacls?\b|\bpolic(?:y|ies)\b|\bjwt\b|\boauth\w*|\bauthenti\w*|\bauth\b|\bsessions?\b|\btokens?\b|\brotation\b|\bhash\w*|\bcsp\b|\bcors\b|\bfuites?\b|\bleaks?\b|\bsanitiz\w*|\bassaini\w*|\bmulti-?tenant\w*|\bguards?\b|\w+guard\b/,
  },
  {
    key: 'gestion-erreurs',
    strong: /\bcircuit[-\s]?breakers?\b|\bdisjoncteur\w*|\b(?:exponential\s+)?backoff\b|\brecul\s+exponentiel\b|\bpartial\s+failures?\b|\bechecs?\s+partiels?\b|\bcompensat\w*|\bresilien\w*|\bfailover\b|\bbascule\s+automatique\b|\bgraceful\s+degradation\b|\bdegradation\s+gracieuse\b|\bdead[-\s]letter\w*|\bdlq\b|\bpoison\s+messages?\b|\brollback\b/,
    weak: /\bretr(?:y|ies|ying)\b|\bre-?essai\w*|\brejou\w*|\btimeouts?\b|\bdelais?\s+d'?expiration\b|\bgestion\s+(?:des\s+)?erreurs?\b|\berror\s+handling\b|\bfault[-\s]toleran\w*|\btolerance\s+aux\s+pannes\b/,
  },
  {
    key: 'architecture',
    strong: /\barchitectur\w*|\bcircular\s+dependenc\w*|\bdependances?\s+circulaires?\b|\bcycles?\s+de\s+dependances?\b|\bdependency\s+cycles?\b|\bevent[-\s]?driven\b|\bevenementiel\w*|\bdecoupl\w*|\bdecouple[rz]?\b|\bmicro-?services?\b|\bmonolith\w*|\bbounded\s+contexts?\b|\bddd\b|\bcqrs\b|\bevent[-\s]?sourc\w*|\bhexagonal\w*|\bclean\s+architecture\b|\bports?\s+(?:and|et)\s+adapt\w*/,
    weak: /\bscalab\w*|\bpasser?\s+a\s+l'?echelle\b|\bmodulari\w*|\bcouplage\b|\bcoupling\b|\bpatterns?\b|\bdesign\s+patterns?\b|\bmulti-?tenant\w*|\bbus\s+d'?evenements\b|\bevent\s+bus\b|\bmessage\s+broker\b|\bkafka\b|\brabbitmq\b/,
  },
  {
    key: 'performance',
    strong: /\bn\s*\+\s*1\b|\bperf\b|\bperfs\b|\bperformances?\b|\bbottlenecks?\b|\bgoulots?\b|\bp9[59]\b|\bp99\.9\b|\b(?:index|indexes|indices)\s+manquants?\b|\bmissing\s+index\w*|\bbundle\s+size\b|\btaille\s+du\s+bundle\b|\bre-?renders?\b|\brerendus?\b|\blcp\b|\binp\b|\bcore\s+web\s+vitals\b|\bfuites?\s+memoire\b|\bmemory\s+leaks?\b|\bseq\s*scan\b|\bexplain\s+analyze\b/,
    weak: /\boptimi[sz]\w*|\blatenc\w*|\blent(?:e|es|s|eur)?\b|\bslow\w*|\bralenti\w*|\bthroughput\b|\bdebit\b|\breq\/s\b|\brps\b|\btimeouts?\b|\bmet\s+\d+\s*s\b|\btakes\s+\d+\s*s\b|\bchargement\b|\bload\s+time\b|\bindex(?:es)?\b/,
  },
]

/** Contexte « affichage de métriques » (« ajoute un onglet performance avec les p95 ») : le concept
 *  est la DONNÉE affichée, pas un problème à résoudre — la famille performance ne compte pas. */
const METRIC_DISPLAY_RE = /\b(?:tabs?|onglets?|charts?|graphiques?|graphes?|graphs?|dashboards?|tableaux?\s+de\s+bord|widgets?|panels?|panneaux?|cards?|cartes?|kpis?|courbes?)\s+(?:\w+\s+){0,3}?(?:de\s+|des\s+|du\s+|of\s+)?(?:perf\w*|latenc\w*|p9[59])\b|\b(?:perf\w*|latenc\w*|p9[59])\s+(?:\w+\s+){0,2}?(?:tabs?|onglets?|charts?|graphiques?|graphs?|dashboards?|widgets?|panels?|cards?|kpis?|courbes?|metrics?)\b/

// ── 2. Intentions de contrôle ───────────────────────────────────────────────────────────────

/** Verbe de CONSTRUCTION en tête de demande : on construit quelque chose (un outil d'audit, un
 *  bouton « request review », un test de charge), on ne mène pas un contrôle. */
const BUILD_HEAD_RE = /^(?:add|adds|ajoute[rz]?|ajouter|implement\w*|implemente[rz]?|cree[rz]?|creer|create|build|construi\w*|develop\w*|write|ecri[st]|ecrire|ecrivez|code[rz]?|scaffold\w*|genere[rz]?|generate|integre[rz]?|integrate|expose[rz]?|branche[rz]?|set|setup|mets|mettre|monte[rz]?|prepare[rz]?|configure[rz]?|automatise[rz]?|automate)$/

/** Formules de politesse / d'amorce retirées avant de lire le verbe de tête. */
const LEAD_FILLER_RE = /^(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|please\s+|pls\s+|plz\s+|hey\s*,?\s+|ok\s*,?\s+|peux-?tu\s+|pourrais-?tu\s+|tu\s+peux\s+|est-ce\s+que\s+tu\s+peux\s+|merci\s+de\s+|svp\s*,?\s+|stp\s*,?\s+|je\s+(?:veux|voudrais|souhaite)\s+(?:que\s+tu\s+)?|j'aimerais\s+(?:que\s+tu\s+)?|il\s+faut\s+|on\s+doit\s+|on\s+va\s+|we\s+(?:need|have|want)\s+to\s+|i\s+(?:need|want)\s+(?:you\s+)?to\s+|i'?d\s+like\s+(?:you\s+)?to\s+|let'?s\s+|go\s+(?:and\s+)?)+/

/** Explication pure : on n'audite rien, on explique. */
const EXPLAIN_RE = /\bexplique\w*|\bexplain\w*|\bqu'?est-?ce\s+que\b|\bc'?est\s+quoi\b|\bwhat\s+(?:is|are|does)\b|\bhow\s+does\b|\bdifference\s+entre\b|\bdifference\s+between\b/

/** Objet TEXTE (relire un paragraphe, une lettre, un article) : pas une revue de code. */
const TEXT_OBJECT_RE = /\b(?:paragraphes?|textes?|articles?|blog\w*|billets?|posts?|cover\s+letters?|lettres?(?:\s+de\s+motivation)?|letters?|cv|resumes?|essais?|essays?|redactions?|copy|copywriting|wording|e-?mails?|mails?|messages?\s+(?:de|d'|to|for)|annonces?|announcements?|newsletters?|traductions?|translations?|slides?|presentations?|ton|tone|fautes|orthographe|grammaire|grammar|spelling|style\s+d'?ecriture|writing\s+style|readme|documentation|doc|docs|changelog|guide|tutoriel|tutorial|faq|pitch)\b/
/** Objet CODE d'une revue. */
const CODE_OBJECT_RE = /\b(?:diffs?|prs?|pull\s+requests?|merge\s+requests?|mrs?|branch(?:es)?|branches?|commits?|changes|changements|changeset|modifications|patch(?:es)?|code|implementation|implementations?|modules?|refacto\w*|src|services?|controllers?|endpoints?|handlers?|fonctions?|functions?|classes?|composants?|components?)\b|#\d+|\bsrc\b/

/** Revue : acte (nom ou verbe). */
const REVIEW_ACT_RE = /\b(?:code|peer)\s*-?\s*(?:review|revue)s?\b|\breview\w*|\brevue\w*|\brevois\b|\brevoir\b|\brelis\b|\brelire\b|\brelisez\b|\brelecture\b|\bproofread\w*|\bpasse\s+en\s+revue\b|\bmergeable\b/
/** « review » qui n'est pas une revue de code : avis produits, bouton, reviewer assigné, workflow. */
const REVIEW_FEATURE_RE = /\b(?:product|customer|user|client)s?\s+reviews?\b|\breviews?\s+(?:produits?|clients?|utilisateurs?)\b|\bavis\b|\bnotations?\b|\bratings?\b|\brequest\s+(?:a\s+)?review\b|\bdemande\s+de\s+(?:re)?lecture\b|\breviewers?\s+(?:assigne|assigned|designe)\w*|\bbouton\b|\bbutton\b|\bworkflow\s+de\s+validation\b|\bapproval\s+workflow\b/
/** Perf review au sens RH (entretien annuel, grille d'évaluation). */
const HR_REVIEW_RE = /\b(?:perf(?:ormance)?)\s+reviews?\s+(?:annuel\w*|annual|semestriel\w*|de\s+fin\s+d'?annee|cycle|season)\b|\b(?:annual|annuel\w*|yearly|employee|salarie\w*)\s+(?:perf(?:ormance)?\s+)?reviews?\b|\bgrille\s+d'?evaluation\b|\bentretiens?\s+(?:annuels?|individuels?|d'?evaluation)\b|\bself[-\s]review\b|\bauto-?evaluation\b|\b(?:perf(?:ormance)?)\s+reviews?\b[^.]{0,60}\b(?:devs?|developpeurs?|employees?|salaries?|collaborat\w*|equipe|team\s+members?|reports?\s+directs?|managers?|template|grille|evaluation)\b/

/** Audit : acte générique (nom ou verbe). */
const AUDIT_ACT_RE = /\baudit\w*|\bpentest\w*|\bscan\w*|\bcheck(?:s|ing)?\s+(?:whether|if|for|that|our|the|that)\b|\bverifi\w*|\banalys\w*|\banalyz\w*|\bassess\w*|\bevalue[rz]?\s+(?:la|le|les)\b|\binspect\w*|\bhunt\w*|\bthreat\s+model\w*|\bmodele\s+de\s+menace\w*|\bcherche[rz]?\s+(?:les|des)\s+(?:failles|vulnerab\w*|goulots|bottlenecks)\b|\bfind\s+(?:the\s+)?(?:vulnerab\w*|security|bottlenecks?|n\s*\+\s*1|slow)\b|\btrouve[rz]?\s+(?:les\s+)?(?:failles|vulnerab\w*|goulots|n\s*\+\s*1|requetes\s+lentes|index\s+manquants)\b/
/** Piste / journal d'audit À CONSTRUIRE (fonctionnalité). */
const AUDIT_TRAIL_RE = /\bpistes?\s+d'?audit\b|\baudit\s+(?:trail|log|logs|logging|table|events?)\b|\bjournal\w*\s+d'?audit\b|\btables?\s+(?:d'?)?audit\b|\b\w+_audit\b|\baudit_\w+\b|\bauditabilite\b|\bauditable\b/
/** Outil d'audit à écrire (« write a script that audits… »). */
const AUDIT_TOOL_RE = /\b(?:script|tool|outil|cli|cron|job|lambda|bot|linter|regle|rule|check)s?\s+(?:that|which|qui|pour|to)\s+(?:\w+\s+){0,2}(?:audit\w*|scan\w*|verifi\w*|check\w*|detect\w*)/

/** Objet sécurité d'un audit. */
const SECURITY_OBJECT_RE = /\bsecuri\w*|\bsecu\b|\bowasp\b|\bvulnerab\w*|\bfailles?\b|\bcve\w*|\bsecrets?\b|\bdependanc\w*|\bdependenc\w*|\bdeps\b|\bauthz\b|\bauthori[sz]ation\b|\bautorisations?\b|\bpermissions?\b|\bacces\b|\baccess\b|\bleaks?\b|\bfuites?\s+(?:de\s+donnees|entre|inter)\w*|\bcross-?tenant\b|\bacross\s+(?:workspaces|tenants|organi[sz]ations|accounts)\b|\bentre\s+(?:workspaces|tenants|organisations|comptes)\b|\binjections?\b|\bxss\b|\bcsrf\b|\bssrf\b|\bidor\b|\bcors\b|\bjwt\b|\bauthenti\w*|\bsurface\s+d'?attaque\b|\battack\s+surface\b/
/** Formes qui SUFFISENT à une intention d'audit sécurité. */
const SECURITY_AUDIT_STRONG_RE = /\bpentest\w*|\btest\s+d'?intrusion\b|\bpenetration\s+test\w*|\bsecurity\s+(?:audit|review|assessment|scan)\b|\b(?:audit|revue|review|analyse|scan)\w*\s+(?:de\s+|du\s+|of\s+)?(?:la\s+)?securit\w*|\baudit\w*\s+secu\b|\bthreat\s+model\w*|\bmodele\s+de\s+menace\w*/

/** Objet performance d'un audit (symptômes inclus). */
const PERF_OBJECT_RE = /\bperf\b|\bperfs\b|\bperformances?\b|\blent(?:e|es|s|eur)?\b|\bslow\w*|\blatenc\w*|\bp9[59]\b|\blcp\b|\binp\b|\bcls\b|\bcore\s+web\s+vitals\b|\bbundle\b|\bre-?renders?\b|\bn\s*\+\s*1\b|\bindex\s+manquants?\b|\bmissing\s+index\w*|\bgoulots?\b|\bbottlenecks?\b|\btimeouts?\b|\bmet\s+\d+\s*s\b|\btakes\s+\d+\s*s\b|\btemps\s+de\s+(?:chargement|reponse)\b|\bload\s+time\b|\bresponse\s+time\b|\bthroughput\b|\breq\/s\b|\bmemoire\b|\bmemory\b/
/** Acte d'audit perf (au-delà de AUDIT_ACT_RE) : profiler, mesurer, investiguer. */
const PERF_ACT_RE = /\bprofil(?:e|er|ez|age|ing)\b|\bflame\s*graph\w*|\bmesure[rz]?\b|\bmeasure\b|\bbenchmark\w*|\binvestigu\w*|\binvestigate\b|\bdiagnosti\w*|\bdiagnose\b|\btrouve[rz]?\s+pourquoi\b|\bfind\s+out\s+why\b|\bfigure\s+out\s+why\b/
/** Formes qui SUFFISENT à une intention d'audit perf. */
const PERF_AUDIT_STRONG_RE = /\b(?:audit|analyse|analysis|revue)\w*\s+(?:de\s+|des\s+|du\s+|of\s+(?:the\s+)?)?(?:la\s+|les\s+)?perf(?:ormance)?s?\b|\bperf(?:ormance)?\s+(?:audit|analysis|profiling|investigation)\b|\bprofilage\b|\bprofiling\b/
/** Test de charge / benchmark À ÉCRIRE : on construit, on n'audite pas. */
const LOAD_TEST_BUILD_RE = /\b(?:tests?|scripts?|scenarios?)\s+de\s+(?:charge|montee\s+en\s+charge|stress|performance|perf)\b|\b(?:load|stress|perf(?:ormance)?|soak)\s+tests?\b|\bk6\b|\bgatling\b|\blocust\b|\bjmeter\b|\bartillery\b/

/** Migration : nom / verbe. */
const MIGRATION_ACT_RE = /\bmigrations?\b|\bmigre[rz]?\b|\bmigrer\b|\bmigrate[sd]?\b|\bmigrating\b/
/** Objet BASE DE DONNÉES (schéma, tables, colonnes…). */
const DB_OBJECT_RE = /\btables?\b|\bcolonnes?\b|\bcolumns?\b|\bindex(?:es)?\b|\bsql\b|\bschemas?\s+(?:de\s+)?(?:base|bdd|db|sql|prisma|postgres\w*)\b|\bprisma\s+schema\b|\bpostgres\w*|\bpg\b|\bmysql\b|\bmariadb\b|\bsqlite\b|\bbases?\s+de\s+donnees\b|\bdatabases?\b|\bdb\b|\bbdd\b|\brls\b|\bpolic(?:y|ies)\b|\bcontraintes?\b|\bconstraints?\b|\bnot\s+null\b|\bprimary\s+keys?\b|\bcles?\s+primaires?\b|\bpk\b|\bforeign\s+keys?\b|\bcles?\s+etrangeres?\b|\bfk\b|\benums?\b|\btriggers?\b|\bviews?\s+materialis\w*|\bvues?\s+materialis\w*|\bpartition\w*|\blignes\b|\brows\b|\bnumeric\b|\bvarchar\b|\bbigint\b|\buuid\b|\btimestamptz\b|\bjsonb\b/
/** Application d'une migration. */
const MIGRATION_APPLY_RE = /\bapplique[rz]?\b|\bappliquer\b|\bapply\b|\bapplied\b|\brollback\b|\bexecute[rz]?\s+la\s+migration\b|\brun\s+the\s+migration\b|\blance[rz]?\s+la\s+migration\b/
/** Migration de framework / librairie / outil / langage (pas une migration de base). */
const FRAMEWORK_MIGRATION_RE = /\b(?:next(?:\.?js)?|nuxt|react|vue|angular|svelte|webpack|vite|rollup|parcel|esbuild|babel|jest|vitest|mocha|cypress|playwright|typescript|javascript|js|ts|python|node(?:\.?js)?|deno|bun|java|kotlin|spring|django|flask|fastapi|rails|ruby|laravel|php|express|nest(?:\.?js)?|redux|zustand|mobx|moment|dayjs|lodash|tailwind|bootstrap|material(?:-ui)?|mui|chakra|eslint|tslint|prettier|yarn|npm|pnpm|lerna|nx|turborepo|gradle|maven|cra|create-react-app|class\s+components|hooks|app\s+router|pages\s+router|commonjs|esm|es\s?modules|framework|librair\w*|library|libraries|lib|sdk|version|v\d+|\d+(?:\.\d+)+|typeorm|sequelize|mongoose|knex|prisma\s+\d)\b/
/** Transformation / déplacement de DONNÉES existantes (data-migration). */
const DATA_MIGRATION_ACT_RE = /\bmigr\w*\s+(?:(?:les|des|nos|the|our|all|toutes?\s+les)\s+)?(?:donnees|data|enregistrements|records|lignes|rows)\b|\bmigrations?\s+(?:de|des|d')\s*(?:donnees|data)\b|\bdata\s+migrations?\b|\b(?:move|moving|deplace[rz]?|transfer\w*|transfere[rz]?|copie[rz]?|copy|copying|recopie[rz]?|porte[rz]?)\s+(?:(?:les|des|the|all|our|nos|toutes?\s+les)\s+)?(?:\w+\s+){0,2}(?:donnees|data|rows|lignes|records|enregistrements|blobs?|documents|json|historique|history)\b|\bbackfill\w*\s+(?:the|la|le|les|des|a|une|un|all|toutes?|tous)\b|\b(?:split|splitting|scinde[rz]?|decoupe[rz]?|separe[rz]?|eclate[rz]?)\s+(?:the\s+|la\s+|le\s+)?(?:`?[\w.]+`?\s+)?(?:column|colonne|field|champ)\b|\b(?:split|scinde[rz]?|decoupe[rz]?)\b[^.]{0,30}\binto\b|\b(?:merge|merging|fusionne[rz]?)\s+(?:the\s+|les\s+|deux\s+|two\s+)?(?:\w+\s+)?(?:columns|colonnes|tables|fields|champs|accounts|comptes|records|enregistrements)\b|\bnormali[sz]\w*\s+(?:the\s+|les\s+|des\s+)?(?:\w+\s+){0,2}(?:donnees|data|blobs?|json|records|enregistrements)\b|\b(?:into|vers)\s+(?:a\s+|une\s+)?(?:new\s+|nouvelle\s+)?normali[sz]ed\b|\bnormali[sz]ed\s+\w+\s+table\b|\bimport\w*\b[^.]{0,80}\b(?:old|legacy|ancien(?:ne)?s?)\s+(?:[\w-]+\s+)?(?:database|db|crm|erp|system|systeme|base|mysql|oracle|mongodb|export|clients?|customers?)\b|\b(?:import\w*|migr\w*|transfer\w*|copie\w*|copy)\b[^.]{0,80}\b(?:old|legacy|ancien(?:ne)?s?)\b|\betl\b|\bimport(?:er)?\s+(?:massif|en\s+masse|des\s+donnees|les\s+donnees|de\s+donnees)\b|\bbulk\s+(?:import|load|update|migration)\b|\bsnapshot\b[^.]{0,80}\brestaur\w*|\b(?:fusionne\w*|merge\w*|dedoublonn\w*|deduplicat\w*)\b[^.]{0,30}\b(?:doublons|duplicates|comptes|accounts|clients|customers|users|utilisateurs|records|enregistrements)\b|\bdedoublonn\w*\s+(?:les|des)\b|\bdeduplicate\s+(?:the\s+)?(?:existing\s+)?(?:rows|records|accounts|users|customers)\b/
/** Changement de schéma sans interruption (migration expand/contract). */
const ZERO_DOWNTIME_RE = /\bzero[-\s]?downtime\b|\bsans\s+(?:aucune\s+)?(?:interruption|coupure|downtime)\b|\bwithout\s+(?:any\s+)?(?:downtime|interruption)\b|\bexpand\s*\/?\s*contract\b|\bdual[-\s]?write\b|\bdouble[-\s]?ecriture\b|\blive\s+table\b|\btable\s+(?:live|en\s+prod\w*)\b|\bwithout\s+locking\b|\bsans\s+(?:verrouill\w*|bloquer\s+les\s+ecritures|locker)\b|\bonline\s+(?:schema\s+)?migration\b|\bconcurrently\b/
/** Changement de schéma (objet d'une migration expand/contract). */
const SCHEMA_CHANGE_RE = /\brenomm?\w*\s+(?:la\s+)?colonne\b|\brename\s+(?:the\s+)?(?:\w+\s+)?column\b|\bcolonne\b|\bcolumn\b|\btype\b|\bpk\b|\bprimary\s+key\b|\bcle\s+primaire\b|\bnot\s+null\b|\bcontrainte\b|\bconstraint\b|\bindex\b|\bschema\b|\btable\b/
const PROD_RE = /\bproduction\b|\bprod\b|\ben\s+prod\b|\blive\b/

// ── 3. Traits créatifs et éditions triviales ───────────────────────────────────────────────

/** UX / UI design (pas l'implémentation d'un composant). Termes FORTS. */
const UX_STRONG_RE = /\bwireframes?\b|\buser\s+stor(?:y|ies)\b|\brecits?\s+utilisateurs?\b|\barborescence\b|\bsitemap\s+(?:visuel|du\s+site)\b|\bmaquettes?\b|\bmock-?ups?\b|\bzonings?\b|\bstoryboards?\b|\bmoodboards?\b|\bpersonas?\b|\bux\b|\bui\/ux\b|\bux\/ui\b|\buser\s+(?:flows?|journeys?)\b|\bparcours\s+(?:utilisateurs?|clients?|d'?inscription|d'?onboarding|d'?achat)\b|\bdesign\s+system\b|\bcharte\s+graphique\b|\bidentite\s+visuelle\b|\bergonomi\w*|\bexperience\s+utilisateur\b|\buser\s+experience\b|\bempty\s+states?\b|\betats?\s+vides?\b|\bmicro-?copy\b|\bmicro-?textes?\b|\bpalettes?\b|\btypographi\w*|\bhierarchie\s+(?:visuelle|plus\s+claire|de\s+l'?information|claire)\b|\bvisual\s+hierarchy\b|\binformation\s+architecture\b|\barchitecture\s+de\s+l'?information\b|\blook\s+(?:and|&)\s+feel\b|\bcard\s+sorting\b|\bprototype\s+(?:figma|cliquable|interactif|clickable|interactive)\b|\bfigma\b|\bloading\s+skeleton\b|\bsquelette\s+de\s+chargement\b|\bskeleton\s+(?:screen|loader)\b|\binteraction\s+(?:design|specs?)\b|\bspecs?\s+d'?interaction\b|\bstates?\s+and\s+interactions?\b|\betats?\s+et\s+(?:les\s+)?interactions?\b|\bredessine[rz]?\b|\bredesign\w*|\brefonte\s+(?:visuelle|graphique|de\s+(?:la\s+)?(?:navigation|l'?interface|l'?ecran|la\s+page))\b|\bcall[-\s]to[-\s]action\b|\bcta\b|\bdrop[-\s]?offs?\b|\btaux\s+d'?abandon\b/
/** UX : termes FAIBLES (comptent avec un verbe de conception ou d'autres traits). */
const UX_WEAK_RE = /\blayouts?\b|\bmise\s+en\s+page\b|\billustrations?\b|\bcouleurs?\b|\bcolou?rs?\b|\bpolices?\b|\bfonts?\b|\btypos?\b|\bmode\s+sombre\b|\bdark\s+mode\b|\bnavbar\b|\bnavigation\b|\bonboarding\b|\binteractions?\b|\bvisuel\w*|\bvisual\w*|\besthetique\b|\blook\b|\bsobre\b|\bclean\s+look\b|\baccessibilit\w*|\bwcag\b|\bfriendly\b|\bintuiti\w*|\bclair(?:e|es)?\b|\bhierarchie\b|\bhierarchy\b|\bergonomique\b/
/** Verbe de CONCEPTION visuelle / UX en tête (« design the empty state », « propose un user flow »). */
const UX_HEAD_RE = /^(?:design|designe[rz]?|concevoir|concois|dessine[rz]?|redessine[rz]?|redesign|imagine[rz]?|propose[rz]?|suggest|sketch|esquisse[rz]?|improve|ameliore[rz]?|what|que|quel\w*)$/
/** Objet technique d'un « design » (≠ UX) : design an API, a rate limiter, a schema… */
const TECH_DESIGN_OBJECT_RE = /\b(?:api|apis|endpoints?|schemas?|rate[-\s]?limit\w*|limiteur|database|base\s+de\s+donnees|tables?|services?|architecture|algorithm\w*|algo|protocol\w*|protocoles?|systeme|system|pipelines?|queue|cache|module|backend|microservices?|data\s+model|modele\s+de\s+donnees|contrats?|contracts?|sdk|cli)\b/

/** Rédaction / documents. Termes FORTS. */
const DOCS_STRONG_RE = /\bredige\w*|\be-?mails?\s+(?:marketing|de\s+bienvenue|d'?onboarding|de\s+relance)\b|\b(?:welcome|onboarding|marketing|announcement)\s+e-?mails?\b|\brediger\b|\bredaction\w*|\breadme\b|\badrs?\b|\barchitecture\s+decision\s+records?\b|\bchangelog\w*|\brelease\s+notes\b|\bnotes\s+de\s+version\b|\bpost-?mortems?\b|\bcontributing\b|\bguides?\s+de\s+contribution\b|\bcontribution\s+guide\b|\b(?:developer|user|getting\s+started|onboarding|installation|migration)\s+guide\b|\bguides?\s+(?:du\s+)?(?:developpeur|utilisateur|d'?utilisation|de\s+demarrage|d'?installation|d'?onboarding)\b|\bblog\s+posts?\b|\barticles?\s+de\s+blog\b|\bcopywriting\b|\btaglines?\b|\bslogans?\b|\baccroches?\b|\bcover\s+letters?\b|\blettres?\s+de\s+motivation\b|\btemplates?\s+de\s+(?:grille|document|rapport|compte[-\s]rendu)\b|\bgrille\s+d'?evaluation\b|\bwhite\s?papers?\b|\blivres?\s+blancs?\b|\bnewsletters?\b|\btutori(?:el|al)s?\b|\bfaq\b|\bstructure[rz]?\s+(?:the\s+|le\s+|la\s+|un\s+|une\s+|ce\s+|cette\s+)?(?:\w+\s+){0,2}(?:guide|doc|docs|document|documentation|wiki|rapport|report|handbook|manuel)\b|\binto\s+sections\b|\ben\s+sections\b|\b(?:trouve[rz]?|propose[rz]?|suggest|find|brainstorm\w*)\s+(?:\d+\s+|un\s+|une\s+|des\s+|a\s+|some\s+)?(?:bons?\s+|good\s+)?(?:noms?|names?|naming)\b|\bnaming\b|\b\d+\s+propositions\b|\bproofread\w*|\brelecture\b|\btraduction\b|\btraduis\b|\btranslate\b/
/** Rédaction : termes FAIBLES. */
const DOCS_WEAK_RE = /\bdocumentation\b|\be-?mails?\b|\bdocs?\b|\bdocumente[rz]?\b|\bguides?\b|\bwiki\b|\bcopy\b|\bwording\b|\btextes?\b|\bparagraphes?\b|\barticles?\b|\bblog\w*|\bposts?\b|\bannonces?\b|\bannouncing\b|\bannouncement\w*|\bton\b|\btone\b|\bmots\b|\bwords\b|\bsections?\b|\bpropositions?\b|\bnotes\b|\btemplates?\b|\bexplaining\s+why\b|\bexpliquant\s+pourquoi\b|\baudience\b|\blecteurs?\b|\bstyle\b|\bclarte\b|\bclarity\b/
/** Verbe de RÉDACTION en tête. */
const DOCS_HEAD_RE = /^(?:redige[rz]?|rediger|ecri[st]|ecrire|ecrivez|write|draft|drafte[rz]?|relis|relire|review|proofread|corrige[rz]?|reformule[rz]?|rephrase|reword|traduis|translate|documente[rz]?|document|structure[rz]?|trouve[rz]?|find|propose[rz]?|suggest|fais|faire)$/
/** Implémentation (≠ conception) : technologie / stockage / code nommés. */
const IMPLEMENTATION_RE = /\b(?:react|vue|angular|svelte|tailwind|css|scss|html|jsx|tsx|typescript|javascript|hooks?|localstorage|sessionstorage|state\s+management|redux|zustand|props?|api|endpoint|reusable|reutilisable|persist\w*)\b/

/** Édition MÉCANIQUE d'un texte (coquille, renommage, formatage) : pas une tâche créative. */
const MECHANICAL_EDIT_RE = /\btypos?\b|\bfautes?\s+(?:de\s+frappe|d'orthographe)\b|\bcoquilles?\b|\brenomme[rz]?\b|\brenommer\b|\brename[sd]?\b|\breformat\w*|\bformatage\b|\bformatting\b|\bindentation\b|\bprettier\b|\blint\b/

/** Éditions TRIVIALES (tier 1) — la tâche ENTIÈRE est mécanique. */
const TRIVIAL_RE = /\b(?:fix|corrige\w*)\b[^.]{0,30}\btypos?\b|\btypos?\s+(?:in|dans|sur)\b|\bfautes?\s+(?:de\s+frappe|d'orthographe)\b|\bcoquilles?\b|\brenomme[rz]?\b|\brenommer\b|\brename[sd]?\b|\breformat\w*|\bformatte\w*|\bformate[rz]?\b|\bformatage\b|\bformatting\b|\bformat\s+(?:le|la|les|ce|cette|ces|the)\b|\bindentation\b|\bindente[rz]?\b|\bprettier\b|\bpasse\s+(?:le\s+)?lint\b|\b(?:fix|corrige\w*)\s+(?:the\s+|les\s+)?(?:lint|eslint)\b|\blint\s+(?:errors?|warnings?)\b|\b(?:sort|trie[rz]?|organise[rz]?|organize|order)\s+(?:the\s+|les\s+)?imports\b|\bbump\w*|\bpatch\s+version\b|\bversion\s+patch\b|\bgitignore\b|\.gitignore\b|\b(?:change[rz]?|modifie[rz]?|set|mets|passe[rz]?)\s+(?:le|la|the|default)\s+(?:\w+\s+){0,2}(?:port|timeout|valeur\s+par\s+defaut|default\s+value|log\s+level|niveau\s+de\s+log)\b|\b(?:enable|active[rz]?|disable|desactive[rz]?|turn\s+on|turn\s+off)\s+(?:the\s+|le\s+|la\s+)?(?:\w+\s+){0,2}(?:flag|option|mode|rule|regle)\b|\bconfigure[rz]?\s+(?:the\s+|la\s+|le\s+)?(?:eslint|prettier|editorconfig)\b|\b(?:eslint|tslint|prettier)\s+rule\b|\btsconfig\b|\.env\.example\b|\bcommentaires?\b|\b(?:a|an|the)\s+comments?\b|\bcomments?\s+(?:to|on|in)\b|\bjsdoc\b|\bdocstrings?\b|\bchangelog\b|\brelecture\b|\brelis\b|\bproofread\w*|\b(?:review|relis|relire)\b[^.]{0,40}\b(?:cover\s+letter|lettre|paragraphe|texte|article|cv|resume|e-?mail|tone|ton)\b|\b(?:trouve[rz]?|propose[rz]?|find|suggest)\s+(?:\d+\s+|un\s+|une\s+|des\s+|a\s+|some\s+)?(?:bons?\s+|good\s+)?(?:noms?|names?)\b/

// ── 4. Repli créatif (lot Q, 2026-10-11) ───────────────────────────────────────────────────
// Indices FAIBLES, consultés UNIQUEMENT par le repli (`routing.creative_fallback: on`) quand le lot K
// rend `standard` : aucune de ces expressions n'entre dans la décision du lot K (off = lot K à l'identique).
// Familles : verbe de production / d'organisation, livrable d'interface (écran, état, flux, icônes,
// espacements, gestes), livrable rédactionnel (plan, sommaire, RFC, brief, pitch, résumé, message de
// commit, description de PR, libellés, noms, ton), marqueurs de CODE qui annulent le repli.

/** Verbe en tête qui PRODUIT ou ORGANISE un contenu (≠ implémenter). */
const CREATIVE_FB_HEAD_RE = /^(?:imagine[rz]?|imaginer|come|think|brainstorm\w*|invente[rz]?|dessine[rz]?|sketch|esquisse[rz]?|decri[st]|decrire|decrivez|describe|define|definis|definir|lay|organise[rz]?|organize|reorganise[rz]?|reorganize|restructure[rz]?|outline|draft|drafte[rz]?|write|ecri[st]|ecrire|ecrivez|redige[rz]?|propose[rz]?|suggest|summari[sz]e|resume[rz]?|synthetise[rz]?|tighten|shorten|raccourci[st]|condense[rz]?|reformule[rz]?|rephrase|reword|turn|transforme[rz]?|give|donne[rz]?|trouve[rz]?|find|prepare[rz]?|fais|faire|make|create|cree[rz]?|design|designe[rz]?|concevoir|concois|how|comment|what|que|quel\w*)$/
/** Livrable d'INTERFACE (sous-classe ux). */
const CREATIVE_FB_UX_RE = /\becrans?\b|\bscreens?\b|\bpages?\s+d'?accueil\b|\bhome\s?pages?\b|\blanding\s+pages?\b|\bflows?\b|\bflux\b|\benchainements?\b|\bparcours\b|\bjourneys?\b|\betapes\b|\bsteps\b|\betats?\b|\bstates\b|\bicon\w*|\bicones?\b|\biconograph\w*|\bespacements?\b|\bspacing\b|\bgrid\b|\bgrilles?\b|\bgestes?\b|\bgestures?\b|\btransitions?\b|\banimations?\b|\bmicro-?interactions?\b|\bhaptics?\b|\bcomport\w*|\bbehav\w*|\blook\b|\bfeel\b|\bambiance\b|\bconcepts?\b|\bvisually\b|\bmenus?\b|\bwizard\b|\bassistant\s+de\s+configuration\b|\bgamifi\w*/
/** Livrable RÉDACTIONNEL (sous-classe docs). */
const CREATIVE_FB_DOCS_RE = /\bsommaires?\b|\btoc\b|\btable\s+(?:of\s+contents|des\s+matieres)\b|\boutlines?\b|\btrame\b|\bplan\s+(?:d'une?|de\s+la|du|des)\b|\btalks?\b|\babstracts?\b|\bconferences?\b|\bmeetups?\b|\bone-?pagers?\b|\bpitch\w*|\bbrief\b|\bdecks?\b|\bslides?\b|\bpresentations?\b|\brfcs?\b|\bproposals?\b|\bdesign\s+docs?\b|\brunbooks?\b|\bplaybooks?\b|\bprocedures?\b|\bpages?\s+(?:wiki|de\s+(?:doc|faq|support|aide))\b|\btroubleshooting\b|\bresumes?\b|\bsummar\w*|\bsyntheses?\b|\bcomptes?-?rendus?\b|\bminutes\b|\bannouncements?\b|\bcommit\s+messages?\b|\bmessages?\s+de\s+commit\b|\bpr\s+descriptions?\b|\bdescriptions?\b|\blibelles?\b|\blabels?\b|\bplaceholders?\b|\bhelper\s+(?:texts?|messages?)\b|\btooltips?\b|\binfobulles?\b|\bnames?\b|\bnoms?\b|\bnaming\b|\bnommage\b|\bvoice\b|\bvoix\b|\bstyle\s+guides?\b|\bguides?\s+de\s+style\b|\bton\b|\btone\b|\bformations?\b|\bbullet\s+points\b|\b\d+\s+(?:words|mots)\b|\bwords\s+max\b|\bchaleureu\w*|\bclairs?\b|\bclaires?\b/
/** Marqueurs de CODE / d'outillage : la tâche est une implémentation, le repli ne s'applique pas. */
const CREATIVE_FB_CODE_RE = /\b(?:react|native|vue|angular|svelte|next(?:\.?js)?|nuxt|tailwind|css|scss|html|jsx|tsx|typescript|javascript|python|node(?:\.?js)?|framer-motion|storybook|docker\w*|github\s+actions|workflows?|ci|cli|api|apis|endpoints?|routes?|routers?|handlers?|controllers?|services?|components?|composants?|props?|hooks?|functions?|fonctions?|methods?|methodes?|class(?:es)?|modules?|scripts?|seed|tests?|e2e|selectors?|selecteurs?|spinner|toast|localstorage|state\s+management|types?|openapi|schemas?|xml|json|yaml|markdown|fichiers?|files?|dossiers?|folders?|repo|linter|lint|bugs?|fix|pagination|database|db|sql|table\s+\w+_\w+|queries|query|requetes?)\b/

/**
 * Lot U — livrable créatif SUBSTANTIEL (Super Power) : seule une partie énumérée qui en nomme un
 * compte pour « multi-parties ». Les adjectifs (« court, drôle et percutant ») et les formats courts
 * (tweet, slogan, titre, accroche, bio, post, e-mail, message) n'en sont pas.
 */
const SP_DELIVERABLE_RE = /\b(?:wireframes?|maquettes?|mock-?ups?|prototypes?|ecrans?|screens?|parcours|flows?|flux|journeys?|etats?|states|pages?|sites?|textes?|contenus?|guides?|faq|notes\s+de\s+version|release\s+notes|documentation|docs?|tutoriels?|tutorials?|manuels?|manuals?|references?|design\s+system|couleurs|colou?rs|palettes?|typographie|typography|composants|components|articles?|chapitres?|chapters?|sections?|sommaires?|plans?|presentations?|decks?|slides?|personas?|user\s+stor(?:y|ies)|storyboards?|scenarios?|chartes?|onboarding|settings|parametres|tableaux?\s+de\s+bord|dashboards?|icones?|icons?|illustrations?|logos?|rapports?|reports?|livres?\s+blancs?|white\s?papers?|etudes?\s+de\s+cas|case\s+stud(?:y|ies)|newsletters?|menus?|formulaires?|forms?|specifications?|briefs?|campagnes?|campaigns?)\b/

module.exports = {
  SP_DELIVERABLE_RE,
  CREATIVE_FB_HEAD_RE, CREATIVE_FB_UX_RE, CREATIVE_FB_DOCS_RE, CREATIVE_FB_CODE_RE,
  REASONING_FAMILIES, METRIC_DISPLAY_RE,
  BUILD_HEAD_RE, LEAD_FILLER_RE, EXPLAIN_RE, TEXT_OBJECT_RE, CODE_OBJECT_RE,
  REVIEW_ACT_RE, REVIEW_FEATURE_RE, HR_REVIEW_RE,
  AUDIT_ACT_RE, AUDIT_TRAIL_RE, AUDIT_TOOL_RE,
  SECURITY_OBJECT_RE, SECURITY_AUDIT_STRONG_RE,
  PERF_OBJECT_RE, PERF_ACT_RE, PERF_AUDIT_STRONG_RE, LOAD_TEST_BUILD_RE,
  MIGRATION_ACT_RE, DB_OBJECT_RE, MIGRATION_APPLY_RE, FRAMEWORK_MIGRATION_RE, DATA_MIGRATION_ACT_RE,
  ZERO_DOWNTIME_RE, SCHEMA_CHANGE_RE, PROD_RE,
  UX_STRONG_RE, UX_WEAK_RE, UX_HEAD_RE, TECH_DESIGN_OBJECT_RE,
  DOCS_STRONG_RE, DOCS_WEAK_RE, DOCS_HEAD_RE, IMPLEMENTATION_RE,
  TRIVIAL_RE, MECHANICAL_EDIT_RE,
}
