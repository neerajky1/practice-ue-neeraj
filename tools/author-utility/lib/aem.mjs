/*
 * AEM author client. Every call to AEM goes through this file. It never builds Cloud Manager,
 * pipeline or Git calls: only Sling reads and writes, replication, page moves, packages and
 * DAM uploads.
 */
import { config, reloadToken } from './config.mjs';

/* ---- Constants ------------------------------------------------------------------------------- */

const NET_RETRIES = 5;
const MOVE_ATTEMPTS = 6;
const MOVE_WAIT_MS = 20000;

/* ---- State ----------------------------------------------------------------------------------- */

/** AEM developer token, read from .env; reloaded when the author presses "Reload token". */
let token = process.env.AEM_LOCAL_TOKEN || '';
/** CSRF token for write calls, fetched once and refreshed on a 403. */
let csrf = '';

/* ---- API: requests --------------------------------------------------------------------------- */

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** fetch to author with the token; a dropped connection is retried, an HTTP answer is not. */
async function aemFetch(url, options = {}) {
  const headers = { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache', ...(options.headers || {}) };
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetch(url.startsWith('http') ? url : config.author + url, { ...options, headers });
    } catch (error) {
      if (attempt >= NET_RETRIES) throw new Error(`Network error talking to AEM: ${error.cause?.code || error.message}`);
      await wait(2000 * attempt);
    }
  }
}

/** Turns a failed answer into a readable error (401 means the token has expired). */
async function fail(response, what) {
  if (response.status === 401) throw new Error('AEM token expired or invalid (401). Put a fresh AEM_LOCAL_TOKEN in .env and press "Reload token".');
  const text = await response.text();
  const message = (text.match(/<div id="Message">([^<]*)/) || [])[1] || text.slice(0, 200);
  throw new Error(`${what} failed: HTTP ${response.status} ${message}`);
}

/** GET JSON, bypassing the author cache; null when the path does not exist. */
export async function getJson(path) {
  const sep = path.includes('?') ? '&' : '?';
  const response = await aemFetch(`${path}${sep}nc=${Date.now()}`);
  if (response.status === 404) return null;
  if (!response.ok) await fail(response, `Read ${path}`);
  const text = await response.text();
  if (text.trim().startsWith('<')) throw new Error(`Read ${path}: AEM answered HTML instead of JSON`);
  return JSON.parse(text);
}

/** CSRF token for writes. */
async function csrfToken(refresh = false) {
  if (csrf && !refresh) return csrf;
  const response = await aemFetch('/libs/granite/csrf/token.json');
  if (!response.ok) await fail(response, 'CSRF token');
  csrf = (await response.json()).token;
  return csrf;
}

/** POST a form (Sling POST, wcmcommand, replicate); retried once with a fresh CSRF token. */
export async function postForm(path, fields, what = `Write ${path}`) {
  const send = async (refresh) => aemFetch(path, {
    method: 'POST',
    headers: { 'CSRF-Token': await csrfToken(refresh), 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: new URLSearchParams({ _charset_: 'utf-8', ...fields }),
  });
  let response = await send(false);
  if (response.status === 403) response = await send(true);
  if (!response.ok) await fail(response, what);
  return response;
}

/* ---- API: operations ------------------------------------------------------------------------- */

/** Re-reads the token from .env; answers whether it is set. */
export function reloadAemToken() {
  token = reloadToken();
  csrf = '';
  return Boolean(token);
}

/** Who the token belongs to; throws when the token does not work. */
export async function whoAmI() {
  if (!token) throw new Error('AEM_LOCAL_TOKEN is not set in .env');
  const me = await getJson('/libs/granite/security/currentuser.json');
  return { user: me?.authorizableId || 'unknown' };
}

/** jcr:content of a page, or null when the page does not exist. */
export const pageContent = (path) => getJson(`${path}/jcr:content.json`);

/** The page with its whole content tree (for backups and FAQ extraction). */
export const pageTree = (path) => getJson(`${path}/jcr:content.infinity.json`);

/** Whether a repository path exists. */
export async function exists(path) {
  return (await getJson(`${path}.json`)) !== null;
}

/** Child pages (one level) of a page. */
export async function childPages(path) {
  const json = await getJson(`${path}.1.json`);
  if (!json) return [];
  return Object.keys(json).filter((k) => json[k]?.['jcr:primaryType'] === 'cq:Page').map((k) => `${path}/${k}`);
}

/** Publish state of a page read from jcr:content (Activate, Deactivate or never). */
export function replicationOf(content) {
  const action = content?.['cq:lastReplicationAction_publish'] || content?.['cq:lastReplicationAction'] || 'never';
  const replicated = content?.['cq:lastReplicated_publish'] || content?.['cq:lastReplicated'] || '';
  const modified = content?.['cq:lastModified'] || content?.['jcr:lastModified'] || '';
  return {
    action,
    published: action === 'Activate',
    replicated,
    modified,
    modifiedBy: content?.['cq:lastModifiedBy'] || '',
    // edited after the last publish: the published page is behind author
    pendingEdits: action === 'Activate' && Boolean(modified && replicated) && new Date(modified) > new Date(replicated),
  };
}

/** Re-reads JSON until ok(json) or time is up (author can serve a stale copy after a write). */
export async function readUntil(path, ok, ms = 20000) {
  const end = Date.now() + ms;
  let json = await getJson(path);
  while (!ok(json) && Date.now() < end) {
    await wait(1500);
    json = await getJson(path);
  }
  return json;
}

/** Sets (or deletes, for null) properties on a node, then reads them back to prove the write. */
export async function setProperties(nodePath, props) {
  const fields = {};
  Object.entries(props).forEach(([key, value]) => {
    if (value === null || value === undefined) fields[`${key}@Delete`] = '';
    else fields[key] = String(value);
  });
  await postForm(nodePath, fields, `Save ${nodePath}`);
  const differs = (back) => Object.entries(props)
    .filter(([key, value]) => (back?.[key] ?? null) !== (value ?? null));
  const back = await readUntil(`${nodePath}.json`, (b) => differs(b).length === 0);
  const wrong = differs(back);
  if (wrong.length) throw Object.assign(new Error(`Saved, but reading back ${nodePath} shows other values for: ${wrong.map(([k]) => k).join(', ')}`), { unconfirmed: true });
  return back;
}

/** Publishes (Activate) or unpublishes (Deactivate) one page. */
export async function replicate(path, action) {
  if (!['Activate', 'Deactivate'].includes(action)) throw new Error(`Unknown action ${action}`);
  await postForm('/bin/replicate.json', { cmd: action, path }, `${action} ${path}`);
}

/** Moves or renames a page; retries while AEM is still adjusting links of an earlier move. */
export async function movePage(src, destParent, destName) {
  const dst = `${destParent}/${destName}`;
  let last = '';
  for (let attempt = 1; attempt <= MOVE_ATTEMPTS; attempt += 1) {
    try {
      await postForm('/bin/wcmcommand', {
        cmd: 'movePage', srcPath: src, destParentPath: destParent, destName, integrity: 'false', isAdjustRef: 'false', isPublishRef: 'false', shallow: 'false',
      }, `Move ${src}`);
    } catch (error) {
      last = error.message;
    }
    for (let i = 0; i < 10; i += 1) {
      if (await exists(dst) && !(await exists(src))) return dst;
      await wait(1500);
    }
    await wait(MOVE_WAIT_MS);
  }
  throw new Error(`Move did not complete: ${last || 'page still at the old address'}`);
}

/** Pages whose content mentions a path (exact check after the fuzzy full-text search). */
export async function pagesReferencing(path, root = config.contentRoot.split('/').slice(0, 3).join('/')) {
  const q = new URLSearchParams({
    path: root, type: 'cq:Page', fulltext: path, 'p.limit': '200', 'p.hits': 'selective', 'p.properties': 'jcr:path',
  });
  const result = await getJson(`/bin/querybuilder.json?${q}`);
  const hits = (result?.hits || []).map((h) => h['jcr:path']).filter((p) => p !== path && !p.startsWith(`${path}/`));
  const exact = [];
  for (const hit of hits) {
    const tree = await pageTree(hit);
    if (tree && new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9-])`).test(JSON.stringify(tree))) exact.push(hit);
  }
  return exact;
}

/* ---- API: packages --------------------------------------------------------------------------- */

/** Creates a package with one filter per root, builds it, returns its repository path. */
export async function buildPackage(name, roots) {
  const group = config.packageGroup;
  const pkg = `/etc/packages/${group}/${name}.zip`;
  await postForm(`/crx/packmgr/service/.json${pkg}?cmd=create`, { packageName: name, groupName: group }, 'Create package');
  const def = `${pkg}/jcr:content/vlt:definition`;
  if (!(await readUntil(`${def}.json`, Boolean))) throw new Error('The package was created but cannot be read yet; try again.');
  for (let i = 0; i < roots.length; i += 1) {
    const fields = {
      'jcr:primaryType': 'nt:unstructured', root: roots[i], mode: 'replace', 'rules@TypeHint': 'String[]', 'rules@Delete': '',
    };
    for (let attempt = 1; ; attempt += 1) {
      try {
        await postForm(`${def}/filter/f${i}`, fields, 'Package filter');
        break;
      } catch (error) {
        // 409 right after create: the new package node is not visible to this request yet
        if (attempt >= 8 || !/HTTP 409/.test(error.message)) throw error;
        await wait(2000);
      }
    }
  }
  const countOf = (f) => Object.keys(f || {}).filter((k) => /^f\d+$/.test(k)).length;
  const count = countOf(await readUntil(`${def}/filter.1.json`, (f) => countOf(f) === roots.length));
  if (count !== roots.length) throw new Error(`Package has ${count} filters, expected ${roots.length}`);
  await postForm(`/crx/packmgr/service/.json${pkg}?cmd=build`, {}, 'Build package');
  return pkg;
}

/** Deletes a package of this tool from author (after it was downloaded). */
export async function deletePackage(pkg) {
  if (!pkg.startsWith(`/etc/packages/${config.packageGroup}/`)) throw new Error('Not a package of this tool.');
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    // right after a build AEM can answer success:false (package still busy), so check and retry
    const response = await postForm(`/crx/packmgr/service/.json${pkg}?cmd=delete`, {}, 'Delete package');
    const answer = await response.json().catch(() => ({}));
    if (answer.success && !(await readUntil(`${pkg}.json`, (j) => j === null, 10000))) return;
    await wait(3000);
  }
  throw new Error(`Could not remove ${pkg} from author; delete it in Package Manager.`);
}

/** Streams a built package (or any binary) from author. */
export async function download(path) {
  const response = await aemFetch(path);
  if (!response.ok) await fail(response, `Download ${path}`);
  return Buffer.from(await response.arrayBuffer());
}

/* ---- API: DAM -------------------------------------------------------------------------------- */

/** Creates a DAM folder when it is missing. */
export async function ensureDamFolder(folder, title) {
  if (await exists(folder)) return;
  await postForm(folder, { 'jcr:primaryType': 'sling:Folder', 'jcr:content/jcr:primaryType': 'nt:unstructured', 'jcr:content/jcr:title': title }, `Create folder ${folder}`);
  if (!(await readUntil(`${folder}.json`, Boolean))) throw new Error(`Folder ${folder} was created but cannot be read yet; try again.`);
}

/** Uploads a file to a DAM folder (Cloud direct binary upload: initiate, PUT, complete). */
export async function uploadToDam(folder, fileName, text, mimeType = 'application/json') {
  const bytes = Buffer.from(text, 'utf8');
  let init;
  for (let attempt = 1; !init; attempt += 1) {
    try {
      init = await postForm(`${folder}.initiateUpload.json`, { fileName, fileSize: String(bytes.length) }, `Upload ${fileName}`);
    } catch (error) {
      // a folder made a moment ago can answer 404 for a few seconds
      if (attempt >= 8 || !/HTTP 404/.test(error.message)) throw error;
      await wait(2000);
    }
  }
  const answer = await init.json();
  const file = answer.files?.[0];
  if (!file?.uploadURIs?.length) throw new Error('DAM upload: AEM gave no upload address');
  const put = await fetch(file.uploadURIs[0], { method: 'PUT', body: bytes, headers: { 'Content-Type': mimeType, 'x-ms-blob-type': 'BlockBlob' } });
  if (!put.ok) throw new Error(`DAM upload: storing the file failed (HTTP ${put.status})`);
  await postForm(answer.completeURI, {
    fileName, mimeType, uploadToken: file.uploadToken, fileSize: String(bytes.length), replace: 'true',
  }, `Complete upload ${fileName}`);
  const assetPath = `${folder}/${fileName}`;
  for (let i = 0; i < 10; i += 1) {
    if (await exists(assetPath)) return assetPath;
    await wait(1000);
  }
  throw new Error(`DAM upload: ${assetPath} did not appear`);
}

/* ---- API: stage (read only) ------------------------------------------------------------------ */

/** HTTP status and body of a stage URL, with the stage basic auth, without following redirects. */
export async function stageGet(url) {
  const auth = Buffer.from(`${process.env.STAGE_USER || ''}:${process.env.STAGE_PASS || ''}`).toString('base64');
  const response = await fetch(url, { redirect: 'manual', headers: { Authorization: `Basic ${auth}`, 'Cache-Control': 'no-cache' } });
  const body = response.status === 200 ? await response.text() : '';
  return {
    status: response.status,
    location: response.headers.get('location') || '',
    robots: response.headers.get('x-robots-tag') || '',
    body,
  };
}
