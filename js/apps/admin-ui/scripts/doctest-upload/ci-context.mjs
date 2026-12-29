/**
 * Détection du contexte CI : provider, groupe de run (pour fusionner les shards),
 * shard courant, tentative, numéro de PR et URL du run.
 * Module pur (pas d'effets de bord) : testé par `node --test`.
 */
import { createHash } from 'node:crypto';

/** "2/4" → { shardIndex: 2, shardTotal: 4 } ; invalide → null. */
export function parseShard(value) {
  const m = String(value ?? '').trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return null;
  const shardIndex = Number(m[1]);
  const shardTotal = Number(m[2]);
  if (shardIndex < 1 || shardTotal < 1 || shardIndex > shardTotal) return null;
  return { shardIndex, shardTotal };
}

function int(value) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function detectCiContext(env = process.env) {
  if (env.GITHUB_ACTIONS === 'true') {
    const pr = env.GITHUB_REF?.match(/^refs\/pull\/(\d+)\//)?.[1];
    const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
    return {
      provider: 'github',
      runGroup: env.GITHUB_RUN_ID ? `gh-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT ?? '1'}` : undefined,
      attempt: int(env.GITHUB_RUN_ATTEMPT),
      prNumber: int(pr),
      runUrl:
        env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
          ? `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
          : undefined,
      workflow: env.GITHUB_WORKFLOW,
      repository: env.GITHUB_REPOSITORY,
      job: env.GITHUB_JOB,
      branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
      sha: env.GITHUB_SHA,
    };
  }
  if (env.GITLAB_CI === 'true') {
    return {
      provider: 'gitlab',
      runGroup: env.CI_PIPELINE_ID ? `gl-${env.CI_PIPELINE_ID}` : undefined,
      prNumber: int(env.CI_MERGE_REQUEST_IID),
      runUrl: env.CI_PIPELINE_URL,
      workflow: env.CI_PIPELINE_NAME,
      repository: env.CI_PROJECT_PATH,
      job: env.CI_JOB_NAME,
      branch: env.CI_COMMIT_BRANCH ?? env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME,
      sha: env.CI_COMMIT_SHA,
      // GitLab `parallel: N` expose CI_NODE_INDEX / CI_NODE_TOTAL
      shard:
        int(env.CI_NODE_INDEX) && int(env.CI_NODE_TOTAL)
          ? { shardIndex: int(env.CI_NODE_INDEX), shardTotal: int(env.CI_NODE_TOTAL) }
          : undefined,
    };
  }
  if (env.CIRCLECI === 'true') {
    const node = env.CIRCLE_NODE_INDEX != null ? Number(env.CIRCLE_NODE_INDEX) : NaN;
    return {
      provider: 'circleci',
      runGroup: env.CIRCLE_WORKFLOW_ID ? `cc-${env.CIRCLE_WORKFLOW_ID}` : undefined,
      prNumber: int(env.CIRCLE_PR_NUMBER ?? env.CIRCLE_PULL_REQUEST?.split('/').pop()),
      runUrl: env.CIRCLE_BUILD_URL,
      repository:
        env.CIRCLE_PROJECT_USERNAME && env.CIRCLE_PROJECT_REPONAME
          ? `${env.CIRCLE_PROJECT_USERNAME}/${env.CIRCLE_PROJECT_REPONAME}`
          : undefined,
      job: env.CIRCLE_JOB,
      branch: env.CIRCLE_BRANCH,
      sha: env.CIRCLE_SHA1,
      shard:
        Number.isInteger(node) && int(env.CIRCLE_NODE_TOTAL)
          ? { shardIndex: node + 1, shardTotal: int(env.CIRCLE_NODE_TOTAL) }
          : undefined,
    };
  }
  if (env.TF_BUILD === 'True' || env.TF_BUILD === 'true') {
    return {
      provider: 'azure',
      runGroup: env.BUILD_BUILDID ? `az-${env.BUILD_BUILDID}` : undefined,
      prNumber: int(env.SYSTEM_PULLREQUEST_PULLREQUESTID ?? env.SYSTEM_PULLREQUEST_PULLREQUESTNUMBER),
      repository: env.BUILD_REPOSITORY_NAME,
      job: env.SYSTEM_JOBNAME,
      branch: env.BUILD_SOURCEBRANCHNAME,
      sha: env.BUILD_SOURCEVERSION,
      shard:
        int(env.SYSTEM_JOBPOSITIONINPHASE) && int(env.SYSTEM_TOTALJOBSINPHASE)
          ? { shardIndex: int(env.SYSTEM_JOBPOSITIONINPHASE), shardTotal: int(env.SYSTEM_TOTALJOBSINPHASE) }
          : undefined,
    };
  }
  if (env.JENKINS_URL) {
    return {
      provider: 'jenkins',
      runGroup: env.BUILD_TAG,
      prNumber: int(env.CHANGE_ID),
      runUrl: env.BUILD_URL,
      job: env.JOB_NAME,
      branch: env.BRANCH_NAME ?? env.GIT_BRANCH,
      sha: env.GIT_COMMIT,
    };
  }
  return { provider: env.CI ? 'other' : 'local' };
}

/** Un job relancé à la main y garde son groupe : son nouveau rapport ne doit pas s'ajouter au premier. */
const RELANCE_DANS_LE_GROUPE = new Set(['gitlab', 'azure']);

/**
 * Clé stable par (groupe, job, shard) : un retry réseau ou un re-run du même job ne double pas le run.
 * Shard inconnu, ou 1/1 (CircleCI l'annonce pour tout job) : les jobs d'une matrice GitHub portent tous le même nom. Le contenu du rapport (`contenu`) les
 * sépare, sinon l'Observer garde le premier et écarte les autres.
 */
export function defaultIdempotencyKey(ctx, shard, contenu) {
  if (!ctx.runGroup) return undefined;
  const morceau = shard && shard.shardTotal > 1
    ? `${shard.shardIndex}/${shard.shardTotal}`
    : contenu && !RELANCE_DANS_LE_GROUPE.has(ctx.provider)
      ? createHash('sha256').update(contenu).digest('hex')
      : '';
  const raw = [ctx.provider, ctx.runGroup, ctx.job ?? '', morceau].join('|');
  return `dt-${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
}

/** Ce que la CI n'a pas dit, et le réglage qui le donne. Une CI reconnue (GitHub, GitLab, CircleCI, Azure, Jenkins) le dit seule. */
export function contexteManquant({ gitSha, branch, runGroup, shard }) {
  return [
    ...(gitSha ? [] : ['commit inconnu, l’Observer ne pourra pas prouver qu’un test est instable : poser DOCTEST_SHA.']),
    ...(branch ? [] : ['branche inconnue, ce run ne comptera pas dans la branche suivie : poser DOCTEST_BRANCH.']),
    ...(shard?.shardTotal > 1 && !runGroup ? ['morceaux non reliés entre eux, chacun comptera pour un run : poser DOCTEST_RUN_GROUP, la même valeur pour tous.'] : []),
  ];
}

export const ZERO_TEST = 'aucun test dans ce rapport : si ce morceau devait en jouer, vérifier la commande et le chemin du rapport.';

/** 4xx (sauf 408/429) : erreur de config, inutile de réessayer. */
export function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

// Tout ce qui suit reste dans ce fichier : `pnpm onboarding ci` ne copie chez le client que `cli.mjs` et `ci-context.mjs`.

// ---------- Ce qui part ----------
// Liste permise (J122) : l'envoyeur recopie les champs que l'API lit (`parse-report-json.ts`, `parse-junit.ts`,
// `parse-allure-results.ts` dans `packages/flakiness`), et rien d'autre. Un champ nouveau dans un rapport ne part donc pas.
// `packages/flakiness/src/envoyeur-equivalence.test.ts` vérifie que l'API en lit la même chose que du rapport entier.

const liste = (v) => (Array.isArray(v) ? v : []);
const objet = (v) => (typeof v === 'object' && v !== null ? v : {});

/** Ne garde que les champs nommés, s'ils sont un texte ou un nombre. */
const garder = (source, champs) => Object.fromEntries(champs.filter((c) => ['string', 'number'].includes(typeof source?.[c])).map((c) => [c, source[c]]));
/** Retire les champs vides. */
const sansVide = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const nonVide = (o) => (Object.keys(o).length > 0 ? o : undefined);

const MASQUE = '(masqué)';
/** Guillemet, simple ou double, échappé ou non, ou écrit en XML. */
const G = String.raw`(?:\\{0,8}["'\x60]|&quot;|&#34;|&apos;|&#39;)`;
const ENTETES = String.raw`(?:proxy-)?authorization|(?:set-)?cookie2?|x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token`;
/**
 * Suite de « token » dans « tokenizer », qui découpe un texte et n'est pas un secret : seul, ou suivi de mots de cette liste
 * fermée (`tokenizer_config`). Avec tout autre mot, `tokenizer_key` par exemple, la valeur est masquée.
 */
const DECOUPEUR = String.raw`izers?(?:[_-](?:config|path|name|file|dir|type|class|mode|model|version|url|size|fast|json|vocab|parallelism|id|or|max|min|length|padding|truncation|side|backend|revision|kwargs|args|options|params|settings|threads|count|lang|language|encoding|input|output))*(?![\w-])`;
const SENSIBLES = String.raw`[\w-]{0,40}(?:password|passwd|pwd|passphrase|mots?[ _-]?de[ _-]?passe|mdp|secret|token(?!${DECOUPEUR})|jeton|jwt|api[-_ ]?key|private[-_]?key|signature|credential|session[-_]?id)[\w-]{0,40}`;
/** Guillemet ouvrant, puis la valeur jusqu'au même guillemet : un guillemet échappé dedans ne la termine pas. */
const OUVRE = `(?<g>${G})`;
/** Après le nom : `:`, `=`, `==`, `===`, `!=`, `!==` ou `=>`. */
const SEP = '(?::|!?={1,3}>?)';
/**
 * Dans `getByText('Password:')`, le guillemet après « : » ferme le texte ; il n'ouvre pas une valeur. Il faut que la suite
 * ressemble à du code (`)`, `).first()`, `, {`) : dans `'password:',X'` et `'password:')X'`, il ouvre une valeur.
 */
const FERMANT = String.raw`(?<=(?:^|[\s(,=:\[{])\k<g>[^"'\x60\n]{0,200}[:=]\s*\k<g>)(?=\s*(?:[)\]};]+(?:[\s.,]|$)|,(?:\s|$)|$))`;
/** `#password:visible`, `.token:not(.x)` : nom de classe ou d'identifiant, puis un pseudo-sélecteur entier, sans blanc. */
const PSEUDO = String.raw`(?<=[#.][\w-]{1,80}:)(?:visible|hidden|enabled|disabled|checked|empty|required|optional|valid|invalid|focus|focus-visible|focus-within|hover|active|before|after|not|is|where|has|has-text|has-not|has-not-text|text|text-is|text-matches|(?:first|last|only)-(?:child|of-type)|nth-(?:child|last-child|of-type|last-of-type|match))(?=[(\s"'\x60)\]>+~,.:]|$)`;
/**
 * Phrase de contrôle de saisie : « This field is required. », « 8 caractères minimum ». Au moins deux mots, tous de cette liste
 * fermée : un mot de passe n'y passe que s'il n'est fait que de ces mots.
 */
const MOTS = [
  'this that the a an is are was be been may must should cannot can[’\\x27]t not no field value password passwords',
  'token tokens key username email required missing empty blank null invalid incorrect wrong expired malformed',
  'revoked unknown too short long weak common at least most more than of or and in to for with contain contains',
  'include match matches do does don[’\\x27]t character characters letter letters digit digits number numbers',
  'symbol symbols uppercase lowercase special minimum maximum already used provided found please enter your has',
  'have jwt signature ce cet cette le la les un une des champ valeur mot mots de du passe jeton est sont doit',
  'doivent être ne pas peut vide requis requise obligatoire invalide incorrecte expiré expirée manquant manquante',
  'trop court courte longue au moins plus caractère caractères lettre lettres chiffre chiffres majuscule minuscule',
  'spécial contenir correspond correspondent déjà utilisé saisir votre et ou',
].join(' ').replaceAll(' ', '|');
const MOT = String.raw`(?:${MOTS})(?![\wà-ÿ])`;
const PHRASE = `(?:\\d{1,3} )?${MOT}(?:,? (?:${MOT}|\\d{1,3}(?![\\w])))+[.!]?`;
/** Liste de telles phrases, crochet ouvrant passé. */
const PHRASES = `\\s*${G}${PHRASE}${G}(?:\\s*,\\s*${G}${PHRASE}${G})*\\s*\\]`;
/** Dans une comparaison ou une affectation : une valeur absente, ou le nom d'une variable de comparaison. */
const COMPARE = String.raw`(?:(?:null|undefined|true|false)|(?<=[!=]=\s?)(?:expected|actual|received))(?=[)\]};,]*(?:\s|$)|\)+\.(?:not\.)?to[A-Z][A-Za-z]{1,40}\()`;
/** Variable d'environnement au nom de clé ou de session, en majuscules ; une clé de base de données n'en est pas une. */
const VARIABLE = '(?!(?:PRIMARY|FOREIGN|UNIQUE|SORT|CACHE|PARTITION)_KEY)(?:[A-Z][A-Z0-9]{0,30}_){0,5}(?:[A-Z][A-Z0-9]{0,30}_KEY|SESSION|SESSID|J?SESSIONID|PHPSESSID|SID)';
/** Nom de cookie de session : `sid`, `connect.sid`, `PHPSESSID`, `__Secure-session`… */
const COOKIE = String.raw`(?:[\w.-]{0,40}(?:sess(?:ion|id)?|jwt|auth(?!or))[\w.-]{0,40}|(?:[\w-]{1,40}\.)?sid)`;

/** Après « : », ce qui n'est pas un secret : rien, un guillemet (vu à part), une valeur absente seule, un pseudo-sélecteur. */
const SANS_VALEUR = String.raw`(?!\s|${G}|\(masqué\)|(?:null|undefined|true|false)(?=[ \t]*(?:[,}\])"'\x60\n]|$))|${PHRASE}(?=["'\x60)}\]\t ]*[,;.]?[ \t]*(?:$|\n))|\[${PHRASES}(?=\s*(?:[,}\])]|$))|${PSEUDO})`;
const VALEUR = String.raw`(?:(?!(?<!\\)\k<g>).)*`;

/** Début d'une ligne que Playwright écrit après une saisie, ou d'une ligne de pile. */
const LIGNE_CONNUE = String.raw`\n[ \t]*(?:- (?:waiting|attempting|locator resolved|elements?\b|scrolling|performing|retrying|forcing|done|navigat|unexpected|\d+ ×|(?:fill|type|pressSequentially)\()|at \S.*:\d+:\d+\)?[ \t]*(?:\n|$)|Retry #\d)`;

/** Dans l'ordre : le cas précis avant le cas large. */
const FORMES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASQUE],
  // { name: 'Cookie', value: '…' }
  [new RegExp(`(${G}?name${G}?\\s*:\\s*${G}(?:${ENTETES}|${SENSIBLES})${G}\\s*,\\s*${G}?value${G}?\\s*:\\s*${OUVRE})${VALEUR}`, 'gi'), `$1${MASQUE}`],
  // { name: 'sid', value: '…' }, et tout cookie reconnu à ses autres champs.
  [new RegExp(`(\\bname${G}?\\s*:\\s*${G}${COOKIE}${G}\\s*,\\s*${G}?value${G}?\\s*:\\s*${OUVRE})${VALEUR}`, 'gi'), `$1${MASQUE}`],
  [new RegExp(`(\\bname${G}?\\s*:\\s*${G}[\\w.-]{1,80}${G}\\s*,\\s*${G}?value${G}?\\s*:\\s*${OUVRE})${VALEUR}(?=\\k<g>\\s*,[^{}]{0,300}?\\b(?:domain|httpOnly|sameSite)\\b)`, 'gi'), `$1${MASQUE}`],
  // headers.set('Authorization', '…'), localStorage.setItem('token', '…')
  [new RegExp(`(\\b(?:set|append|add|setHeader|setRequestHeader|setItem)\\(\\s*${G}(?:${ENTETES}|${SENSIBLES})${G}\\s*,\\s*${OUVRE})${VALEUR}`, 'gi'), `$1${MASQUE}`],
  // Invalid token "…", jeton invalide "…" : quatre signes au moins, `Invalid token "<"` vient d'un analyseur de code.
  [new RegExp(`(\\b(?:invalid|incorrect|wrong|bad|expired|unknown|revoked)\\s${SENSIBLES}\\s${OUVRE})(?=(?:(?!\\k<g>).){4})${VALEUR}`, 'gi'), `$1${MASQUE}`],
  [new RegExp(`(\\b${SENSIBLES}\\s(?:invalide?|incorrecte?|expirée?|inconnue?|refusée?)\\s${OUVRE})(?=(?:(?!\\k<g>).){4})${VALEUR}`, 'gi'), `$1${MASQUE}`],
  // "password": "…", 'x-api-key': '…', authorization: "…"
  [new RegExp(`(${G}(?:${ENTETES}|${SENSIBLES})${G}\\s*${SEP}\\s*${OUVRE})(?!${PHRASE}\\k<g>)${VALEUR}`, 'gi'), `$1${MASQUE}`],
  [new RegExp(`(\\b(?:${ENTETES}|${SENSIBLES})\\s*${SEP}\\s*${OUVRE})(?!${FERMANT}|${PHRASE}\\k<g>)${VALEUR}`, 'gim'), `$1${MASQUE}`],
  // "Authorization: …", getByText('Password: …') : jusqu'au guillemet qui ferme le texte ; la suite de la ligne reste.
  [new RegExp(`((?:^|[\\s(,=:\\[{])(?<g>["'\`])[^"'\`\\n]{0,200}?\\b(?:${ENTETES}|${SENSIBLES})\\s*:[ \\t]*)${SANS_VALEUR}(?:(?!(?<!\\\\)\\k<g>(?:[\\s)\\],;}.]|$)).){1,2000}(?=\\k<g>)`, 'gim'), `$1${MASQUE}`],
  // "token": 12345
  [new RegExp(`(${G}(?:${ENTETES}|${SENSIBLES})${G}\\s*:\\s*)(?!\\[)${SANS_VALEUR}[^,}\\]\\n]+`, 'gi'), `$1${MASQUE}`],
  // "cookies": [ … ], "password": ["…"] : toute la liste ; un crochet entre guillemets ne la ferme pas.
  [new RegExp(`(${G}?\\b(?:cookies|${ENTETES}|${SENSIBLES})${G}?\\s*${SEP}\\s*\\[)(?!\\(masqué\\)|${PHRASES})(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\]])+`, 'gi'), `$1${MASQUE}`],
  // En-tête sans guillemet : toute la ligne.
  [new RegExp(`(\\b(?:${ENTETES})\\s*(?=(?<e>${SEP}))\\k<e>[ \\t]*)(?!\\s|${G}|\\(masqué\\)).*`, 'gi'), `$1${MASQUE}`],
  // Password: … sans guillemet : toute la ligne aussi, la valeur peut contenir des espaces.
  [new RegExp(`(\\b${SENSIBLES}\\s*:[ \\t]*)${SANS_VALEUR}.+`, 'gi'), `$1${MASQUE}`],
  [/(\bcurl\b[\s\S]{0,2000}?\s(?:-u|-U|--user|--proxy-user)(?:\s+|=)?)(?:"[^"\n]*"|'[^'\n]*'|\S+)/g, `$1${MASQUE}`],
  [/\b(Bearer\s+)(?!(?:token|auth|authentication)(?=[\s"'`,;)]|$)|\(masqué\))[^\s"'`,;)<>&\\]+/gi, `$1${MASQUE}`],
  [/\b(Basic\s+)(?=[A-Za-z0-9+/]*(?:[0-9=]|[a-z][A-Z]))[A-Za-z0-9+/]{8,}=*/g, `$1${MASQUE}`],
  [/(:\/\/)[^\s/?#"'`]+@/g, `$1${MASQUE}@`],
  [/([?&#;](?:code|key|sig|auth|state|sid|session|otp|magic)=)(?!\(masqué\))[^\s&#"'`<>)]+/gi, `$1${MASQUE}`],
  // /reset/<jeton> : seize signes au moins, dont un chiffre et une lettre ; `/reset/password` reste.
  [/(\/(?:reset|reset-password|password-reset|magic|magic-link|invite|invitation|verify|confirm|activate)\/)(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{16,}/gi, `$1${MASQUE}`],
  // Variables d'environnement, en majuscules : STRIPE_KEY=…, SESSION=…
  [new RegExp(`(\\b${VARIABLE}=(["']))(?!\\(masqué\\))(?:(?!\\2).)+`, 'g'), `$1${MASQUE}`],
  [new RegExp(`(\\b${VARIABLE}=)(?!["'\\s]|\\(masqué\\))\\S+`, 'g'), `$1${MASQUE}`],
  // Dans une adresse, la valeur finit à `&` ou `#` ; ailleurs, au premier blanc.
  [new RegExp(`([?&#;]${SENSIBLES}=)(?!\\(masqué\\))[^\\s&#"'\`<>]+`, 'gi'), `$1${MASQUE}`],
  [new RegExp(`((?<![?&#;][\\w-]{0,80})\\b${SENSIBLES}\\s?(?=(?<e>!?={1,3}>?))\\k<e>\\s?)(?!\\s|${G}|\\(masqué\\)|${COMPARE})\\S+`, 'gi'), `$1${MASQUE}`],
  // Playwright écrit la valeur saisie dans son journal d'appel, et le champ avec sa valeur.
  // La valeur peut contenir `")` et des retours à la ligne : elle est masquée jusqu'à la prochaine ligne reconnue du journal
  // ou de la pile, ou jusqu'à la fin du message.
  [new RegExp(`(\\b(?:fill|type|pressSequentially)\\((["'\`]))(?:(?!${LIGNE_CONNUE})[\\s\\S])*`, 'g'), `$1${MASQUE}$2)`],
  // Titre d'étape de Playwright : Fill "…" getByLabel('Email'). Le champ reste.
  [/(\b(?:Fill|Type) (["'`]))(?:(?!\2\s+(?:getBy[A-Z]|locator\(|frameLocator\())[\s\S]){0,500}(?=\2\s+(?:getBy[A-Z]|locator\(|frameLocator\())/g, `$1${MASQUE}`],
  [/(\bFill (["'`]))(?!\(masqué\))(?:(?!\2(?:[\s.,;:)]|$))[\s\S])*/g, `$1${MASQUE}`],
  [/(<[^<>]*\svalue=)(?:"[^"]*"|'[^']*'|&quot;.*?&quot;)/gi, `$1"${MASQUE}"`],
  // Jetons reconnaissables à leur forme.
  // En-tête borné : sans borne, `-eyJaaaa` répété coûte le carré de la longueur.
  [/\beyJ[\w-]{5,4000}\.[\w-]{5,}(?:\.[\w-]*)?/g, MASQUE],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|sk-|(?:sk|rk|pk)_(?:live|test)_|whsec_|xox[a-z]-|xapp-|npm_|hf_|shp[a-z]{2}_|dt_[a-z]+_)[\w-]{8,}/gi, MASQUE],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{12,}|\bAIza[\w-]{20,}|\bSG\.[\w-]{10,}\.[\w-]{10,}/g, MASQUE],
];

// eslint-disable-next-line no-control-regex -- codes de couleur du terminal
const COULEURS = /\u001b\[[0-9;]*m/g;

/** Masque les secrets de forme connue. Un secret sans forme (une valeur de formulaire recopiée) reste lisible. */
export function masquerSecrets(texte) {
  return FORMES.reduce((t, [forme, par]) => t.replace(forme, par), String(texte).replace(COULEURS, ''));
}

/** L'API garde 4 000 signes d'une erreur. */
const ERREUR_MAX = 8000;

/**
 * Texte d'une erreur : sans les en-têtes qui suivent une requête (`→ GET …`) ou une réponse (`← 401 …`) dans le journal
 * d'appel, sans le code source du test recopié autour de l'échec, sans les pièces jointes ; puis secrets masqués.
 */
function texteErreur(texte) {
  const gardees = [];
  let apresEchange = false;
  let pieceJointe = false;
  let brut = String(texte).replace(COULEURS, '');
  // Coupé sur un blanc : un secret coupé ne se reconnaîtrait plus.
  if (brut.length > ERREUR_MAX * 4) brut = brut.slice(0, ERREUR_MAX * 4).replace(/\S*$/, '');
  for (const ligne of brut.split('\n')) {
    if (/^\s*attachment #\d+:/.test(ligne)) pieceJointe = true;
    else if (/^\s*Retry #\d+/.test(ligne)) pieceJointe = false;
    if (pieceJointe || /^\s*Error Context: /.test(ligne)) continue;
    if (/^\s*(?:>\s*)?\d+ \|/.test(ligne) || /^\s*\|[\s^]*$/.test(ligne)) continue;
    if (/^\s*(?:- )?[→←] /.test(ligne)) apresEchange = true;
    else if (apresEchange && /^\s*(?:- )?:?[\w!#$%&'*+.^`|~-]+:(?:\s|$)/.test(ligne)) continue;
    else apresEchange = false;
    gardees.push(ligne);
  }
  return masquerSecrets(gardees.join('\n')).slice(0, ERREUR_MAX);
}

/** De la pile, seules les lignes d'appel : le début répète le message. */
const pile = (texte) => masquerSecrets(String(texte).replace(COULEURS, '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 50).map((l) => l.slice(0, 1000)).join('\n'));

/** Dernière étape en échec, comme l'API la cherche. Son titre entre dans l'empreinte de l'erreur ; les autres ne partent pas. */
function etapeEnEchec(steps) {
  for (const step of [...liste(steps)].reverse()) {
    if (step?.error) return typeof step.title === 'string' ? step.title : undefined;
    const dedans = etapeEnEchec(step?.steps);
    if (dedans) return dedans;
  }
  return undefined;
}

function resultat(r, lireEtapes) {
  const erreur = [r?.error, ...liste(r?.errors)].find((e) => typeof e?.message === 'string' && e.message.trim());
  const etape = lireEtapes ? etapeEnEchec(r?.steps) : undefined;
  return sansVide({
    ...garder(r, ['status', 'duration']),
    error: erreur && sansVide({
      message: texteErreur(erreur.message),
      stack: erreur.stack ? pile(erreur.stack) || undefined : undefined,
      location: nonVide(garder(erreur.location, ['file', 'line'])),
    }),
    steps: etape === undefined ? undefined : [{ title: masquerSecrets(etape), error: {} }],
  });
}

const etiquettes = (t) => (Array.isArray(t?.tags) ? t.tags.filter((x) => typeof x === 'string') : undefined);

function unTest(t) {
  const resultats = Array.isArray(t?.results) ? t.results : undefined;
  // L'API ne lit que les étapes du premier passage qui en a.
  const premier = resultats?.findIndex((r) => r?.steps);
  return sansVide({
    ...garder(t, ['title', 'projectName', 'expectedStatus']),
    tags: etiquettes(t),
    results: resultats?.map((r, i) => resultat(r, i === premier)),
  });
}

function suite(s) {
  return sansVide({
    ...garder(s, ['title', 'file']),
    suites: Array.isArray(s?.suites) ? s.suites.map(suite) : undefined,
    specs: Array.isArray(s?.specs) ? s.specs.map((x) => sansVide({ ...garder(x, ['title', 'file']), tags: etiquettes(x), tests: liste(x?.tests).map(unTest) })) : undefined,
    tests: Array.isArray(s?.tests) ? s.tests.map(unTest) : undefined,
  });
}

/**
 * Rapport JSON de Playwright, réduit à ce que l'API lit, et au commit.
 * - `{ banc: true }` : rapport du banc (`doctestBanc`), joué avec des pannes ; il ne doit jamais partir ;
 * - `{ illisible: true }` : ce n'est pas un rapport JSON, rien ne peut en être tiré ;
 * - `{ json, rootDir }` : le texte à envoyer, et le dossier des tests.
 */
export function preparerRapport(texte) {
  let rapport;
  try {
    rapport = JSON.parse(texte.replace(/^﻿/, ''));
  } catch {
    // Un rapport du banc coupé reste un rapport du banc.
    return texte.includes('"doctestBanc"') ? { banc: true } : { illisible: true };
  }
  if (typeof rapport !== 'object' || rapport === null || Array.isArray(rapport)) return { illisible: true };
  if (Object.hasOwn(rapport, 'doctestBanc')) return { banc: true };
  // Avec `captureGitInfo`, Playwright y met aussi le nom, le courriel et le message de l'auteur.
  const gitCommit = nonVide(garder(objet(rapport.config).metadata?.gitCommit, ['hash', 'branch']));
  const config = sansVide({ ...garder(rapport.config, ['rootDir']), metadata: gitCommit && { gitCommit } });
  return { json: JSON.stringify({ config, suites: liste(rapport.suites).map(suite) }), rootDir: config.rootDir };
}

/** Attribut entre guillemets d'une balise, tel qu'écrit (déjà échappé). */
const attribut = (balise, nom) => new RegExp(`(?:^|\\s)${nom}="([^"]*)"`, 'i').exec(balise)?.[1];
const contenu = (xml, balise) => new RegExp(`<${balise}[^>]*>([\\s\\S]*?)</${balise}>`, 'i').exec(xml)?.[1];

/** Rapport JUnit réécrit avec ce que l'API lit : test, durée, ignoré ou non joué, texte de l'erreur. `null` s'il est illisible. */
export function preparerJunit(texte) {
  if (!/<testsuites?\b|<testcase\b/i.test(texte)) return null;
  const cas = [];
  // Même découpe que `parse-junit.ts`.
  for (const [, balise, dedans = ''] of texte.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi)) {
    const corps = dedans.replace(/<(system-out|system-err)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    const attributs = ['classname', 'name', 'time'].flatMap((a) => (attribut(balise, a) === undefined ? [] : [`${a}="${attribut(balise, a)}"`]));
    const morceaux = [];
    if (/<skipped/i.test(corps)) {
      // Un test ignoré exprès se distingue d'un test non joué ; la raison écrite ne part pas.
      const expres = /<property\b[^>]*name="(?:skip|fixme)"/i.test(corps) || /<skipped\b[^>]*message=/i.test(corps);
      morceaux.push(expres ? '<skipped message=""/>' : '<skipped/>');
    }
    if (/<(?:failure|error)\b/i.test(corps)) {
      const erreur = contenu(corps, 'failure') ?? contenu(corps, 'error') ?? '';
      const cdata = /<!\[CDATA\[/i.test(erreur);
      const net = texteErreur(cdata ? erreur.replace(/<!\[CDATA\[/gi, '').replace(/\]\]>/g, '') : erreur);
      morceaux.push(`<failure>${cdata ? `<![CDATA[${net}]]>` : net}</failure>`);
    }
    cas.push(`<testcase ${attributs.join(' ')}>${morceaux.join('')}</testcase>`);
  }
  return `<testsuites>${cas.join('\n')}</testsuites>`;
}

/** Résultats Allure (`*-result.json`) réduits à ce que l'API lit ; un fichier illisible est laissé de côté, comme par l'API. */
export function preparerAllure(textes) {
  const etape = (steps) => {
    for (const s of liste(steps)) {
      if (s?.status === 'failed' || s?.status === 'broken') return s;
      const dedans = etape(s?.steps);
      if (dedans) return dedans;
    }
    return undefined;
  };
  const fichiers = textes.flatMap((texte) => {
    let r;
    try {
      r = objet(JSON.parse(texte));
    } catch {
      return [];
    }
    const { message, trace } = objet(r.statusDetails);
    const erreur = typeof message === 'string' && message.trim() ? message : typeof trace === 'string' ? trace.split('\n')[0] : undefined;
    const enEchec = etape(r.steps);
    return [
      sansVide({
        ...garder(r, ['name', 'fullName', 'status', 'start', 'stop']),
        labels: liste(r.labels).filter((l) => ['testClass', 'suite', 'feature'].includes(l?.name)).map((l) => garder(l, ['name', 'value'])),
        statusDetails: erreur === undefined ? undefined : { message: texteErreur(erreur) },
        steps: enEchec && [{ ...garder(enEchec, ['status']), ...(typeof enEchec.name === 'string' ? { name: masquerSecrets(enEchec.name) } : {}) }],
      }),
    ];
  });
  return JSON.stringify(fichiers.map((f) => JSON.stringify(f)));
}

/**
 * Hors CI, un chemin absolu porte souvent le nom de la personne : celui du dépôt devient `./…`, un dossier personnel `~/…`.
 * `./` et non un chemin nu : l'API calcule encore le chemin d'un fichier depuis le dossier des tests.
 */
export function sansCheminPersonnel(texte, racine) {
  let net = texte;
  if (racine && !/^[/\\.]*$/.test(racine)) {
    const echappee = racine.replace(/[/\\]+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    net = net.replace(new RegExp(`${echappee}(?=[/\\\\]|[\\s"'\`)\\],:]|$)`, 'g'), '.');
  }
  return net
    .replace(/(^|[\s("'`=,>[]|file:\/\/)\/(?:Users|home)\/[^/\s"'`<>():,\\]+/g, '$1~')
    .replace(/\b[A-Za-z]:(\\+)Users\1[^\\\s"'`<>():,]+/g, '~');
}

// ---------- La clé, l'adresse et le journal ----------
// Les scripts du générateur (packages/generator) portent aussi cette section, seule : ni accent grave ni gabarit ici.

/** Retire la clé d'un texte à afficher : la clé donnée, et toute clé Doctests (dt_<rôle>_…) venue d'ailleurs. */
export function masquerCles(texte, cle) {
  const sansCle = cle ? String(texte).split(cle).join('(clé masquée)') : String(texte);
  return sansCle.replace(/dt_[a-z]+_[\w-]{8,}/gi, '(clé masquée)');
}

/** Une seule ligne, sans commande pour le lanceur de GitHub : « :: » en tête de ligne, « ##[ » n'importe où. */
export function uneLigne(texte) {
  // Caractères de contrôle, retours à la ligne compris.
  return String(texte).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/##\[/g, '## [');
}

/** Ce qui empêche d'envoyer avec cette clé, ou undefined. Seule une API locale peut tourner sans clé. */
export function refusCle(cle, local) {
  if (!cle) return local ? undefined : 'clé d’envoi absente, rien n’est envoyé : ajouter le secret DOCTEST_INGEST_KEY (la clé dt_ing_… de ce projet).';
  if (/^[\x21-\x7e]+$/.test(cle)) return undefined;
  return 'clé d’envoi mal écrite (espace, retour à la ligne ou caractère non permis), rien n’est envoyé : vérifier le secret DOCTEST_INGEST_KEY.';
}

/** Adresse de l'API sans barre finale : { url, local }, ou { refus } avec la raison, sans recopier la valeur. */
export function adresseApi(valeur) {
  let url;
  try {
    url = new URL(String(valeur ?? '').trim());
  } catch {
    url = null;
  }
  // Ni identifiants ni paramètres : ils porteraient une clé dans le journal.
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return { refus: 'api-url (DOCTEST_API_URL) n’est pas une adresse http(s) simple, sans identifiants ni paramètres. Sa valeur n’est pas recopiée ici.' };
  }
  const local = /^(?:(?:.+\.)?localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname);
  if (url.protocol === 'http:' && !local) {
    return { refus: 'api-url (DOCTEST_API_URL) est en http:// vers une autre machine : la clé et le rapport partiraient en clair. Donne une adresse https://.' };
  }
  return { url: (url.origin + url.pathname).replace(/\/+$/, ''), local };
}
