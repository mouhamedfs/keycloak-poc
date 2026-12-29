#!/usr/bin/env node
/**
 * @doctest/upload-report — CLI Node.js
 *
 * Usage:
 *   doctest-upload \
 *     --project-token <token> \
 *     --junit-path ./playwright-report/junit.xml \
 *     --report-path ./playwright-report/report.json \
 *     --allure-results-dir ./allure-results \
 *     --api-url <adresse de l'API> \
 *     --branch main \
 *     --sha abc1234
 *
 * All params can also be set via environment variables:
 *   DOCTEST_PROJECT_TOKEN, DOCTEST_API_URL, DOCTEST_BRANCH, DOCTEST_SHA,
 *   DOCTEST_INGEST_KEY (Authorization: Bearer), DOCTEST_SHARD ("2/4"),
 *   DOCTEST_RUN_GROUP, DOCTEST_IDEMPOTENCY_KEY, DOCTEST_UPLOAD_STRICT=true
 *
 * Contexte CI auto-détecté (GitHub, GitLab, CircleCI, Azure, Jenkins) : PR, URL du run,
 * groupe de run pour fusionner les shards, clé d'idempotence stable par shard.
 *
 * Codes de sortie (détail et messages : README.md) :
 *   1 : cet outil refuse d'envoyer, le montage est à corriger : pas d'adresse d'API utilisable, `http://` vers une autre
 *       machine, rapport du banc, aucun rapport lisible.
 *   0 : envoyé ; ou pas envoyé, avec un avertissement (annotation dans GitHub Actions) : clé absente ou refusée, rapport trop gros, API
 *       en panne ou redirigée, pas de jeton de projet, pas de rapport. L'envoi ne bloque pas la CI du client. --strict → 1
 *       dans ces cas.
 *
 * Seuls les champs que l'API lit partent (README.md, « Ce qui part »). Aucune clé ni aucune réponse du serveur n'est
 * recopiée dans la sortie.
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  ZERO_TEST,
  adresseApi,
  contexteManquant,
  defaultIdempotencyKey,
  detectCiContext,
  isRetryableStatus,
  masquerCles,
  parseShard,
  preparerAllure,
  preparerJunit,
  preparerRapport,
  refusCle,
  sansCheminPersonnel,
  uneLigne,
} from './ci-context.mjs';

const { values } = parseArgs({
  options: {
    'project-token': { type: 'string' },
    'junit-path': { type: 'string' },
    'report-path': { type: 'string' },
    'allure-results-dir': { type: 'string' },
    'api-url': { type: 'string' },
    branch: { type: 'string' },
    sha: { type: 'string' },
    environment: { type: 'string' },
    browser: { type: 'string' },
    'ingest-key': { type: 'string' },
    shard: { type: 'string' },
    'run-group': { type: 'string' },
    'idempotency-key': { type: 'string' },
    strict: { type: 'boolean' },
  },
  strict: false,
});

/** Inputs de la GitHub Action (`with:`) exposés en INPUT_<NAME>. */
function actionInput(name) {
  const v = process.env[`INPUT_${name.toUpperCase()}`];
  return v && v.trim() ? v.trim() : undefined;
}
function opt(name, ...envNames) {
  const cli = values[name];
  if (typeof cli === 'string' && cli) return cli;
  const fromAction = actionInput(name);
  if (fromAction) return fromAction;
  for (const e of envNames) if (process.env[e]) return process.env[e];
  return undefined;
}

const ci = detectCiContext();
const strict =
  values.strict === true ||
  opt('strict') === 'true' ||
  process.env['DOCTEST_UPLOAD_STRICT'] === 'true';
const ingestKey = opt('ingest-key', 'DOCTEST_INGEST_KEY')?.trim();
const shard = parseShard(opt('shard', 'DOCTEST_SHARD')) ?? ci.shard ?? null;
const runGroup = opt('run-group', 'DOCTEST_RUN_GROUP') ?? ci.runGroup;

/** Toute la sortie passe par ces deux fonctions : aucune clé ne s'écrit. */
const net = (message) => uneLigne(masquerCles(message, ingestKey));
const dire = (message) => console.log(net(message));
const annoter = (niveau, ligne) => {
  if (process.env['GITHUB_ACTIONS'] === 'true') console.log(`::${niveau} title=Doctest upload failed::${ligne}`);
};
const avertir = (message) => console.warn(net(message));

function arreter(message, niveau, code) {
  const ligne = net(message);
  console.error(`[doctest-upload] ERROR: ${ligne}`);
  annoter(niveau, ligne);
  process.exit(code);
}
/** Pas envoyé, à cause du réseau, de l'API ou d'un réglage absent : ne casse pas la CI du client, sauf en mode strict. */
const fail = (message) => arreter(message, 'warning', strict ? 1 : 0);
/** Refus de l'outil lui-même, une erreur de montage ou d'usage : la CI le montre. */
const refuser = (message) => arreter(`Envoi refusé : ${message}`, 'error', 1);

const projectToken = opt('project-token', 'DOCTEST_PROJECT_TOKEN') ?? '';
const apiDonnee = opt('api-url', 'DOCTEST_API_URL')?.trim();
const { url: apiUrl, local: apiLocale, refus: refusAdresse } = adresseApi(apiDonnee);
const branch = opt('branch', 'DOCTEST_BRANCH') ?? ci.branch;
const gitSha = opt('sha', 'DOCTEST_SHA') ?? ci.sha;
const environment = opt('environment', 'DOCTEST_ENVIRONMENT');
const browser = opt('browser', 'DOCTEST_BROWSER');

if (!projectToken) {
  // Avant les refus : une PR de fork ne reçoit aucun secret, sa CI ne doit pas échouer pour autant.
  fail('--project-token (or DOCTEST_PROJECT_TOKEN) is required');
}
if (!apiDonnee) {
  refuser('adresse de l’API absente. Donne --api-url, l’entrée api-url de l’action ou DOCTEST_API_URL ; il n’y a pas d’adresse par défaut.');
}
if (refusAdresse) refuser(refusAdresse);
const manqueCle = refusCle(ingestKey, apiLocale);
if (manqueCle) fail(manqueCle);

/** Rapports donnés mais inutilisables (coupés, d'un autre format, un dossier à la place d'un fichier). */
const illisibles = [];
/** Lit un rapport avec `lire` ; `undefined` s'il est absent ou illisible. */
function charger(nom, chemin, lire) {
  if (!chemin) return undefined;
  if (!existsSync(chemin)) {
    avertir(`[doctest-upload] WARN: ${nom} not found: ${chemin}`);
    return undefined;
  }
  let lu;
  try {
    lu = lire(chemin);
  } catch {
    lu = null; // Un dossier, ou un fichier sans droit de lecture.
  }
  if (lu === null) illisibles.push(chemin);
  else if (lu !== undefined) dire(`[doctest-upload] Loaded ${nom}: ${chemin}`);
  return lu ?? undefined;
}

const junitLu = charger('JUnit XML', opt('junit-path'), (chemin) => preparerJunit(readFileSync(chemin, 'utf8')));
const rapport = charger('report.json', opt('report-path'), (chemin) => {
  const lu = preparerRapport(readFileSync(chemin, 'utf8'));
  return lu.illisible ? null : { ...lu, chemin };
});
if (rapport?.banc) {
  refuser(`${rapport.chemin} est un rapport du banc (doctestBanc), joué avec des pannes injectées. Il fausserait l’historique du projet : envoie le rapport d’un vrai run de la suite.`);
}
const allureLu = charger('Allure results', opt('allure-results-dir', 'DOCTEST_ALLURE_RESULTS_DIR'), (dossier) => {
  const fichiers = readdirSync(dossier).filter((f) => f.endsWith('-result.json'));
  if (fichiers.length > 0) return preparerAllure(fichiers.map((f) => readFileSync(join(dossier, f), 'utf8')));
  avertir(`[doctest-upload] WARN: No *-result.json files found in: ${dossier}`);
  return undefined;
});

/** Dossier du dépôt : le premier qui porte `.git` en remontant. */
function depotDe(depart) {
  for (let d = depart; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d;
    if (dirname(d) === d) return undefined;
  }
}
/** Hors CI seulement : en CI, un chemin absolu ne nomme personne. */
const dossierTests = rapport?.rootDir && isAbsolute(rapport.rootDir) ? rapport.rootDir : undefined;
const racine = ci.provider === 'local' ? (depotDe(dossierTests ?? process.cwd()) ?? (dossierTests ? dirname(dossierTests) : process.cwd())) : undefined;
const pret = (texte) => (texte && racine ? sansCheminPersonnel(texte, racine) : texte);
const junitXml = pret(junitLu);
const reportJson = pret(rapport?.json);
const allureResults = pret(allureLu);

if (!junitXml && !reportJson && !allureResults) {
  if (illisibles.length > 0) refuser(`rapport illisible (coupé, d’un autre format, ou un dossier à la place d’un fichier) : ${illisibles.join(', ')}. Vérifier le chemin et le reporter de Playwright.`);
  fail('At least one of --junit-path, --report-path, or --allure-results-dir is required');
}
for (const chemin of illisibles) {
  const message = net(`${chemin} est illisible, il ne part pas ; les autres rapports partent. Vérifier le chemin et le reporter de Playwright.`);
  avertir(`[doctest-upload] WARN: ${message}`);
  annoter('warning', message);
}

/** Sans ces valeurs, le run part mais l'Observer en tire moins : dit avant l'envoi. */
for (const manque of contexteManquant({ gitSha, branch, runGroup, shard })) avertir(`[doctest-upload] WARN: ${manque}`);

const idempotencyKey =
  opt('idempotency-key', 'DOCTEST_IDEMPOTENCY_KEY') ??
  defaultIdempotencyKey({ ...ci, runGroup }, shard, [junitXml, reportJson, allureResults].filter(Boolean).join('\n'));

const ciMeta = {
  ...(ci.provider ? { provider: ci.provider } : {}),
  ...(runGroup ? { runGroup } : {}),
  ...(shard ?? {}),
  ...(ci.attempt ? { attempt: ci.attempt } : {}),
  ...(ci.prNumber ? { prNumber: ci.prNumber } : {}),
  ...(ci.runUrl ? { runUrl: ci.runUrl } : {}),
  ...(ci.workflow ? { workflow: ci.workflow } : {}),
  ...(ci.repository ? { repository: ci.repository } : {}),
};

const payload = {
  projectToken,
  ...(gitSha ? { gitSha } : {}),
  ...(branch ? { branch } : {}),
  ...(environment ? { environment } : {}),
  ...(browser ? { browser } : {}),
  ...(junitXml ? { junitXml } : {}),
  ...(reportJson ? { reportJson } : {}),
  ...(allureResults ? { allureResults } : {}),
  ...(idempotencyKey ? { idempotencyKey } : {}),
  ci: ciMeta,
};

const headers = {
  'Content-Type': 'application/json',
  ...(ingestKey ? { Authorization: `Bearer ${ingestKey}` } : {}),
  ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
};

const ESSAIS = 3;
const ATTENTE_MS = [2000, 5000];
/** Délai de chaque essai, réponse comprise : la CI du client n'attend jamais plus de 97 s en tout. */
const DELAI_MS = 30_000;

/** Un nombre venu du serveur, ou `undefined` : aucun texte du serveur ne s'écrit. */
const nombre = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Hôte vers lequel l'API redirige : lui seul s'écrit, jamais l'adresse entière. */
function hoteDe(adresse) {
  try {
    const { host } = new URL(adresse, apiUrl);
    return host && !host.includes(projectToken.toLowerCase()) ? host : 'une autre adresse';
  } catch {
    return 'une autre adresse';
  }
}

/** Un essai : la réponse de l'Observer, ou `{ panne }` si un autre essai peut réussir. Tout le reste arrête l'outil. */
async function essayer() {
  let res;
  let texte;
  try {
    // Jamais suivie : une redirection enverrait le jeton du projet et le rapport à un autre hôte.
    res = await fetch(`${apiUrl}/v1/runs`, { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual', signal: AbortSignal.timeout(DELAI_MS) });
    texte = res.ok ? await res.text() : '';
  } catch (err) {
    return { panne: err?.name === 'TimeoutError' ? `pas de réponse en ${DELAI_MS / 1000} s` : `connexion impossible${/^[A-Z_]+$/.test(err?.cause?.code) ? ` (${err.cause.code})` : ''}` };
  }
  const { status } = res;
  if (status >= 300 && status < 400) {
    fail(`l’adresse de l’API redirige vers ${hoteDe(res.headers.get('location') ?? '')} (HTTP ${status}) ; rien n’y est envoyé : corrige api-url (DOCTEST_API_URL).`);
  }
  if (isRetryableStatus(status)) return { panne: `HTTP ${status}` };
  if (status === 401 || status === 403) {
    fail(`clé refusée par l’Observer (HTTP ${status}) : vérifier le secret DOCTEST_INGEST_KEY, et qu’il est bien celui de ce projet.`);
  }
  if (status === 413) fail('rapport trop gros pour l’Observer (HTTP 413) : réduire le rapport (répartir les tests en plusieurs shards), ou demander une limite plus haute.');
  if (status === 422) fail('envoi refusé par l’Observer (HTTP 422) : aucun test dans le rapport, rien n’est gardé. Vérifier que la suite a bien tourné, et le chemin du rapport.');
  if (!res.ok) fail(`envoi refusé par l’Observer (HTTP ${status}) : transmettre ce code à Doctests, avec la version de l’envoyeur.`);
  let data;
  try {
    data = JSON.parse(texte);
  } catch {
    data = null;
  }
  if (typeof data?.runId !== 'string') {
    fail(`la réponse reçue (HTTP ${status}) n’est pas celle de l’Observer, le run n’est sans doute pas enregistré : vérifier api-url (DOCTEST_API_URL).`);
  }
  return { data };
}

async function envoyer() {
  for (let essai = 1; ; essai++) {
    dire(`[doctest-upload] Uploading to ${apiUrl}/v1/runs (attempt ${essai}/${ESSAIS})...`);
    const { data, panne } = await essayer();
    if (data) return data;
    if (essai === ESSAIS) fail(`l’Observer ne répond pas après ${ESSAIS} essais (${panne}), ce run n’est pas envoyé : vérifier api-url, ou relancer cette étape plus tard.`);
    const attente = ATTENTE_MS[essai - 1];
    avertir(`[doctest-upload] Upload failed (${panne}), retrying in ${attente}ms...`);
    await new Promise((r) => setTimeout(r, attente));
  }
}

const data = await envoyer();
const [tests, nonJoues, instables, instablesDuRun, aReparer, shards] = [data.testsIngested, data.notRun, data.flakyDetected, data.flakyInRun, data.autoRepairCandidates, data.shardsMerged].map(nombre);
dire('[doctest-upload] Upload successful!');
dire(`[doctest-upload]    Run ID      : ${/^[\w-]{1,100}$/.test(data.runId) ? data.runId : '(non affiché)'}`);
if (data.deduplicated === true) dire('[doctest-upload]    Deduplicated: already ingested (same idempotency key)');
if (shards > 1) dire(`[doctest-upload]    Shards      : ${shards} merged into this run`);
dire(`[doctest-upload]    Tests       : ${tests ?? '?'}`);
if (tests === 0) {
  avertir(`[doctest-upload] WARN: ${ZERO_TEST}`);
  annoter('warning', ZERO_TEST);
}
if (nonJoues > 0) dire(`[doctest-upload]    Not run     : ${nonJoues}`);
// Même compte que la page du projet ; les instables de ce run même sont dits à part (retour #84).
dire(`[doctest-upload]    Known flaky : ${instables ?? '?'}${instablesDuRun === undefined ? '' : ` (${instablesDuRun} in this run)`}`);
if (aReparer > 0) dire(`[doctest-upload] ${aReparer} systematic failure(s) on main -> Auto-repair queue (B6)`);
if (instables > 0) dire(`[doctest-upload] ${instables} known flaky test(s) in this project — check your dashboard`);
