/* eslint-disable no-console */
/*
 * Author utility: a local web app for AEM author (JSON-LD, meta tags, page moves, bulk publish,
 * stage and sitemap checks) with Claude.
 *   cd tools/author-utility && npm install && npm start   ->  http://localhost:4600
 * The page also works from the site (aem.page / aem.live, public/ only): it then calls this server
 * on the author's computer. The server listens on 127.0.0.1 only, answers only its own page and
 * the site origins in APP_ORIGINS (custom header + Host + Origin checks), and keeps the AEM token,
 * the stage login and the Claude key on this computer.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { config, APP_DIR, saveSecret } from './lib/config.mjs';
import * as aem from './lib/aem.mjs';
import * as ops from './lib/ops.mjs';
import * as journal from './lib/journal.mjs';
import * as claude from './lib/claude.mjs';
import { readMetaFile, sampleCsv, sampleXlsx } from './lib/sheets.mjs';

/* ---- Constants ------------------------------------------------------------------------------- */

const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
]);
const ALLOWED_HOSTS = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`]);
// site pages that may call this server: any branch of these repos on aem.page / aem.live
const APP_ORIGINS = /^https:\/\/[a-z0-9-]+--(?:practice-ue-neeraj--neerajky1|pv-ev-website-adobe-eds--tmlconnected)\.aem\.(?:page|live)$/;
// more origins, comma separated (e.g. a team host): EXTRA_APP_ORIGINS in .secrets.env
const EXTRA_ORIGINS = new Set(String(process.env.EXTRA_APP_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean));
// a 20 MB upload arrives base64-encoded (about 27 MB)
const MAX_BODY = 30 * 1024 * 1024;

/* ---- Logic ----------------------------------------------------------------------------------- */

/** Reads a JSON request body. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) reject(new Error('Request too large'));
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('Body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** Sends JSON. */
function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** Status of AEM, Claude and the session. */
async function status() {
  let aemStatus;
  try {
    aemStatus = { ok: true, ...(await aem.whoAmI()) };
  } catch (error) {
    aemStatus = { ok: false, error: error.message };
  }
  return {
    aem: { ...aemStatus, author: config.author },
    claude: await claude.claudeStatus(),
    session: journal.currentSession(),
    backupFolder: config.backupFolder,
    stage: config.stageHost,
  };
}

/* ---- Routes ---------------------------------------------------------------------------------- */

const ROUTES = new Map([
  ['GET /api/status', () => status()],
  ['POST /api/token/reload', async () => ({ set: aem.reloadAemToken(), ...(await status()) })],
  ['POST /api/secret', async (b) => {
    saveSecret(b.name, b.value);
    if (b.name === 'AEM_LOCAL_TOKEN') aem.reloadAemToken();
    else claude.resetClient();
    return status();
  }],
  ['POST /api/session/start', async () => journal.startSession((await aem.whoAmI()).user)],
  ['GET /api/session', () => journal.currentSession()],
  ['GET /api/history', () => journal.localSessions()],
  ['POST /api/page-info', (b) => ops.pageInfo(ops.toPath(b.page))],
  ['POST /api/stage-check', (b) => ops.stageCheck(ops.toPath(b.page))],
  ['POST /api/sitemap', (b) => ops.sitemapCheck(b.prefix)],
  ['POST /api/faqs', (b) => ops.findFaqs(b.pages)],
  ['POST /api/plan/jsonld', (b) => ops.planJsonLd(b)],
  ['POST /api/plan/meta', (b) => ops.planMeta(b.rows)],
  ['POST /api/meta/import', (b) => readMetaFile(b.name, Buffer.from(String(b.data || ''), 'base64'))],
  ['POST /api/plan/publish', (b) => ops.planPublish(b.pages, b.action)],
  ['POST /api/plan/move', (b) => ops.planMove(b.moves)],
  ['GET /api/plans', () => ops.listPlans()],
  ['POST /api/plan/apply', (b) => ops.startApply(b.id, { publish: Boolean(b.publish), only: b.only })],
  ['POST /api/plan/undo-all', (b) => ops.startUndoPlan(b.id)],
  ['POST /api/plan/publish-results', (b) => ops.startPublishResults(b.id)],
  ['POST /api/job', (b) => ops.getJob(b.id)],
  ['POST /api/plan/discard', (b) => { ops.discardPlan(b.id); return { ok: true }; }],
  ['POST /api/plan/package-before', (b) => ops.startPackageBefore(b.id)],
  ['POST /api/undo', (b) => ops.startUndo(b.n)],
  ['POST /api/finish/package', () => ops.startPackageFinal()],
  ['POST /api/finish/close', (b) => { ops.localPackage(b.file); return journal.closeSession(b.file); }],
  ['POST /api/chat', (b) => claude.chat(String(b.text || '').slice(0, 20000))],
  ['POST /api/chat/reset', () => { claude.resetChat(); return { ok: true }; }],
]);

/** Sends a package saved on this computer (session folder) to the browser as a download. */
function downloadPackage(res, url) {
  const file = ops.localPackage(url.searchParams.get('file'));
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${path.basename(file)}"` });
  res.end(readFileSync(file));
}

/** Sends the sample bulk meta file (csv or xlsx) as a download. */
function sendSample(res, format) {
  const xlsx = format === 'xlsx';
  res.writeHead(200, {
    'Content-Type': xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="meta-tags-sample.${xlsx ? 'xlsx' : 'csv'}"`,
  });
  res.end(xlsx ? sampleXlsx() : sampleCsv());
}

/** True for the utility's own page or an allowed site page; false for any other website. */
function originAllowed(origin) {
  if (!origin) return true;
  if (ALLOWED_HOSTS.has(origin.replace(/^http:\/\//, ''))) return true;
  return APP_ORIGINS.test(origin) || EXTRA_ORIGINS.has(origin);
}

/** CORS headers for a site page that calls this server (Chrome local network access included). */
function allowSitePage(req, res) {
  const { origin } = req.headers;
  if (!origin || ALLOWED_HOSTS.has(origin.replace(/^http:\/\//, ''))) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Author-Utility');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '600');
}

/** Handles one request. */
async function handle(req, res) {
  if (!ALLOWED_HOSTS.has(req.headers.host)) {
    send(res, 403, { error: `Open the utility at http://localhost:${config.port}` });
    return;
  }
  if (!originAllowed(req.headers.origin)) {
    send(res, 403, { error: 'This website may not use the author utility.' });
    return;
  }
  allowSitePage(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'GET' && STATIC.has(url.pathname)) {
    const [file, type] = STATIC.get(url.pathname);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(readFileSync(path.join(APP_DIR, 'public', file)));
    return;
  }
  if (req.method === 'POST' && req.headers['x-author-utility'] !== '1') {
    send(res, 403, { error: 'Missing app header' });
    return;
  }
  try {
    if (req.method === 'GET' && url.pathname === '/api/sample') {
      sendSample(res, url.searchParams.get('format'));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/download') {
      downloadPackage(res, url);
      return;
    }
    const route = ROUTES.get(`${req.method} ${url.pathname}`);
    if (!route) {
      send(res, 404, { error: 'Not found' });
      return;
    }
    const body = req.method === 'POST' ? await readBody(req) : {};
    send(res, 200, (await route(body)) ?? null);
  } catch (error) {
    send(res, 400, { error: error.message });
  }
}

/* ---- Block ----------------------------------------------------------------------------------- */

http.createServer((req, res) => {
  handle(req, res).catch((error) => send(res, 500, { error: error.message }));
}).listen(config.port, '127.0.0.1', () => {
  console.log(`Author utility on http://localhost:${config.port}  (AEM ${config.author})`);
  console.log('Writes need: a session (backups to DAM) and the author\'s Apply. Ctrl+C to stop.');
});
