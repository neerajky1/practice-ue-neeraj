/*
 * Every change works in two steps: PREVIEW builds a plan (old value, new value, checks) and saves
 * nothing; APPLY runs an approved plan item by item, each one: re-read the page, stop when it
 * changed since the preview, back up, write, read back. Apply, undo and packages run as a
 * background job whose log the UI shows line by line. Claude can only create plans; only the
 * author's Apply button runs them.
 */
import { writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import * as aem from './aem.mjs';
import * as ld from './jsonld.mjs';
import * as journal from './journal.mjs';
import {
  parsePageList, toLiveUrl, toStageUrl, toSitePath,
} from './paths.mjs';
import { config } from './config.mjs';

/* ---- Constants ------------------------------------------------------------------------------- */

const TITLE_MAX = 60;
const DESCRIPTION_MAX = 160;
const MAX_PAGES = 200;

/* ---- State ----------------------------------------------------------------------------------- */

/** Plans waiting for the author, by id. */
const plans = new Map();
/** Counter for plan ids. */
let planCounter = 0;
/** The running (or last) background job: apply, undo or package, with its live log. */
let job = null;
/** Counter for job ids. */
let jobCounter = 0;

/* ---- Logic: plans ---------------------------------------------------------------------------- */

/** Stores a plan and returns it. */
function savePlan(kind, title, items, extra = {}) {
  planCounter += 1;
  const plan = {
    id: `p${planCounter}`, kind, title, items, created: new Date().toISOString(), source: extra.source || 'author', status: 'pending', ...extra,
  };
  plan.ready = items.filter((i) => !i.errors.length && !i.noChange).length;
  plans.set(plan.id, plan);
  return plan;
}

/** All plans, newest first. */
export const listPlans = () => [...plans.values()].reverse();

/** One plan. */
export function getPlan(id) {
  const plan = plans.get(id);
  if (!plan) throw new Error(`No plan ${id}`);
  return plan;
}

/** Discards a pending plan. */
export function discardPlan(id) {
  getPlan(id).status = 'discarded';
}

/** Reads a pasted list, refusing an empty or very long one. */
function pagesFrom(list) {
  const { paths, unknown } = Array.isArray(list) ? parsePageList(list.join('\n')) : parsePageList(list);
  if (!paths.length) throw new Error(`No page addresses found${unknown.length ? ` (could not read: ${unknown.slice(0, 5).join(', ')})` : ''}.`);
  if (paths.length > MAX_PAGES) throw new Error(`At most ${MAX_PAGES} pages at a time.`);
  return { paths, unknown };
}

/** One page address to its author path; throws when it cannot be read. */
export function toPath(input) {
  const [first] = parsePageList(String(input || '')).paths;
  if (!first) throw new Error(`Cannot read the page address "${input}".`);
  return first;
}

/* ---- Logic: page info ------------------------------------------------------------------------ */

/** H1 texts authored on a page (title components set to h1, or <h1> in rich text). */
function h1Of(tree) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.titleType === 'h1' && node.title) out.push(ld.htmlToText(node.title));
    Object.values(node).forEach((v) => {
      if (typeof v === 'string' && v.includes('<h1')) (v.match(/<h1[^>]*>[\s\S]*?<\/h1>/gi) || []).forEach((h) => out.push(ld.htmlToText(h)));
      else if (v && typeof v === 'object') walk(v);
    });
  };
  walk(tree);
  return out;
}

/** Everything an author wants to know about one page. */
export async function pageInfo(pagePath) {
  const tree = await aem.pageTree(pagePath);
  if (!tree) return { path: pagePath, exists: false };
  const url = toLiveUrl(pagePath);
  const jsonText = tree['json-ld'] || '';
  let validation = { ok: true, errors: [], warnings: [] };
  if (jsonText) {
    try {
      validation = ld.validateJsonLd(JSON.parse(jsonText), url);
    } catch (error) {
      validation = { ok: false, errors: [`Not valid JSON: ${error.message}`], warnings: [] };
    }
  }
  const children = await aem.childPages(pagePath);
  return {
    path: pagePath,
    exists: true,
    sitePath: toSitePath(pagePath),
    liveUrl: url,
    stageUrl: toStageUrl(pagePath),
    title: tree['jcr:title'] || '',
    description: tree['jcr:description'] || '',
    template: tree['cq:template'] || '',
    h1: h1Of(tree),
    replication: aem.replicationOf(tree),
    jsonld: {
      present: Boolean(jsonText),
      schemas: jsonText ? ld.summarize(jsonText) : [],
      validation,
      text: jsonText,
    },
    faqBlocks: ld.findFaqBlocks(tree),
    children,
  };
}

/** Stage check of one page: status, title, description, JSON-LD, H1 count. */
export async function stageCheck(pagePath) {
  const url = toStageUrl(pagePath);
  const res = await aem.stageGet(url);
  const out = {
    path: pagePath, url, status: res.status, location: res.location,
  };
  if (res.status !== 200) return out;
  const html = res.body;
  out.title = ld.htmlToText((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '');
  out.description = ld.htmlToText((html.match(/<meta\s+name="description"\s+content="([^"]*)"/i) || [])[1] || '');
  out.h1Count = (html.match(/<h1[\s>]/gi) || []).length;
  const scripts = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  out.jsonld = scripts.map((s) => {
    try {
      return { ok: true, schemas: ld.summarize(s) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  return out;
}

/** Pages of the stage sitemap under a site path prefix, with their HTTP status. */
export async function sitemapCheck(prefix) {
  const res = await aem.stageGet(`${config.stageHost}/sitemap-new.xml`);
  if (res.status !== 200) throw new Error(`Sitemap answered HTTP ${res.status}`);
  const urls = [...res.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  const wanted = urls.filter((u) => new URL(u).pathname.startsWith(prefix || '/'));
  const rows = [];
  for (const u of wanted) {
    const stageUrl = config.stageHost + new URL(u).pathname;
    const r = await aem.stageGet(stageUrl);
    rows.push({ url: u, status: r.status, location: r.location });
  }
  return { total: urls.length, matching: rows.length, rows };
}

/* ---- Logic: JSON-LD plans -------------------------------------------------------------------- */

/** Tokens a schema template can use for one page. */
const tokensOf = (pagePath, content, url = toLiveUrl(pagePath)) => ({
  url, path: pagePath, sitePath: toSitePath(pagePath), title: content['jcr:title'] || '', description: content['jcr:description'] || '',
});

/** Crumb name from its URL part, as on the site (quarterly-results -> Quarterly Results). */
const crumbName = (segment) => segment.split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

/** Stage answers already read: site path -> state (kept 10 minutes). */
const stageCache = new Map();

/** The site's breadcrumb-vanity placeholder, read from stage: { map, at }. */
let vanityCache = null;

/** Content of every robots / googlebot meta tag in the head, in any attribute order. */
function robotsMeta(head) {
  return (head.match(/<meta\b[^>]*>/gi) || [])
    .filter((tag) => /\bname\s*=\s*["']?(?:robots|googlebot)["'\s>]/i.test(tag))
    .map((tag) => (tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i) || [])[1] || '')
    .join(' ');
}

/**
 * How a site path looks on stage: status, and whether it is a page a breadcrumb may link to.
 * Not linkable: any status but 200 (404, redirect, error), robots noindex, nofollow or none (meta
 * or X-Robots-Tag),
 * a canonical that points to another URL, or an empty <main> (a group-only page).
 */
async function stageState(sitePath) {
  const hit = stageCache.get(sitePath);
  if (hit && Date.now() - hit.at < 600000) return hit;
  const r = await aem.stageGet(config.stageHost + sitePath)
    .catch(() => ({ status: 0, body: '', robots: '' }));
  const head = (r.body.match(/<head[\s\S]*?<\/head>/) || [''])[0];
  const robots = `${robotsMeta(head)} ${r.robots}`.toLowerCase();
  const canonical = (head.match(/<link[^>]*rel="canonical"[^>]*href="([^"]*)"/i) || [])[1] || '';
  let canonicalPath = '';
  try {
    canonicalPath = canonical ? new URL(canonical).pathname.replace(/\/$/, '') : '';
  } catch {
    canonicalPath = '';
  }
  const main = (r.body.match(/<main[\s\S]*?<\/main>/) || [''])[0]
    .replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').trim();
  const reasons = [];
  if (r.status !== 200) reasons.push(r.status ? `${r.status}${r.location ? ` to ${r.location}` : ''}` : 'no answer');
  const blocked = ['noindex', 'nofollow', 'none']
    .filter((w) => new RegExp(`\\b${w}\\b`).test(robots));
  if (blocked.length) reasons.push(`robots ${blocked.join(', ')}`);
  if (r.status === 200 && canonicalPath && canonicalPath !== sitePath) reasons.push(`canonical is ${canonicalPath}`);
  if (r.status === 200 && !main) reasons.push('empty page');
  const state = {
    status: r.status, linkable: reasons.length === 0, reasons, at: Date.now(),
  };
  stageCache.set(sitePath, state);
  return state;
}

/** breadcrumb-vanity ("segment|path||..."): segment -> path ('' leaves the segment out). */
async function breadcrumbVanity() {
  if (vanityCache && Date.now() - vanityCache.at < 600000) return vanityCache.map;
  const r = await aem.stageGet(`${config.stageHost}/placeholders.json`).catch(() => ({ body: '' }));
  let value = '';
  try {
    value = (JSON.parse(r.body).data || []).find((row) => row.Key === 'breadcrumb-vanity')?.Value || '';
  } catch {
    value = '';
  }
  const map = new Map(value.split('||').map((e) => e.split('|').map((p) => p.trim()))
    .filter(([seg]) => seg).map(([seg, p = '']) => [seg.toLowerCase(), p]));
  vanityCache = { map, at: Date.now() };
  return map;
}

/** Site path of a live URL (https://tata.cars/en-in/x#y -> /en-in/x). */
const sitePathOf = (url) => {
  try {
    const u = new URL(url);
    return u.origin === config.liveHost ? u.pathname.replace(/\/$/, '') : '';
  } catch {
    return '';
  }
};

/**
 * The page's live URL. Some pages are served at a shorter URL set in the site config (author
 * organisation/about-us = /en-in/about-us), so: the URL from the author path when stage serves it,
 * else the page URL its current JSON-LD already uses when stage serves that, else an error.
 * A page never published yet keeps the URL from its author path, with a warning.
 */
async function pageUrlOf(pagePath, tree) {
  const derived = toLiveUrl(pagePath);
  if ((await stageState(toSitePath(pagePath))).status === 200) return { url: derived };
  const used = [...new Set(ld.toNodes(tree['json-ld'] || '[]')
    .flatMap((n) => [n.url, n['@id'], n.mainEntityOfPage?.['@id']])
    .filter((v) => typeof v === 'string').map(sitePathOf)
    .filter(Boolean))];
  const served = [];
  for (const p of used) if ((await stageState(p)).status === 200) served.push(p);
  if (served.length === 1) {
    return { url: config.liveHost + served[0], warning: `This page is served at ${served[0]} (not ${toSitePath(pagePath)}), as its current JSON-LD says; that URL is used.` };
  }
  if (aem.replicationOf(tree).published) {
    throw new Error(`Cannot tell this page's site URL: ${toSitePath(pagePath)} does not open on stage and the current JSON-LD names no other URL that does. Nothing was changed.`);
  }
  return { url: derived, warning: 'The page is not published yet, so its URL could not be checked on stage.' };
}

/**
 * BreadcrumbList from the page's site URL, the way the site's breadcrumb block builds it (URL
 * parts, the breadcrumb-vanity placeholder), keeping only parents a search engine may follow:
 * each one is checked on stage and left out when it is 404, a redirect, noindex, canonical to
 * another URL or an empty group page. Works on every section. Returns the node and what was
 * left out.
 */
async function breadcrumbNode(url) {
  const vanity = await breadcrumbVanity();
  const items = [{ name: 'Home', item: `${config.liveHost}/` }];
  const skipped = [];
  const parts = sitePathOf(url).slice(config.localePrefix.length).split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i += 1) {
    const segment = parts[i - 1];
    let target = `${config.localePrefix}/${parts.slice(0, i).join('/')}`;
    if (vanity.has(segment.toLowerCase())) {
      const mapped = vanity.get(segment.toLowerCase());
      target = mapped ? `${config.localePrefix}/${mapped.replace(/^\/+/, '')}`.replace(/\/$/, '') : '';
    }
    const item = target ? config.liveHost + target : '';
    if (!target) skipped.push(`${segment} (breadcrumb-vanity)`);
    else if (!items.some((it) => it.item === item)) {
      const state = await stageState(target);
      if (state.linkable) items.push({ name: crumbName(target.split('/').pop()), item });
      else skipped.push(`${target} (${state.reasons.join(', ')})`);
    }
  }
  if (parts.length) items.push({ name: crumbName(parts[parts.length - 1]), item: url });
  const node = {
    '@type': 'BreadcrumbList',
    '@id': `${url}#breadcrumb`,
    itemListElement: items.map((it, i) => ({
      '@type': 'ListItem', position: i + 1, name: it.name, item: it.item,
    })),
  };
  return { node, skipped };
}

/** Problems of an existing breadcrumb: crumbs that are 404, redirect, noindex... on stage. */
async function crumbProblems(crumbs, url) {
  const problems = [];
  for (const el of crumbs.itemListElement || []) {
    const p = sitePathOf(typeof el.item === 'string' ? el.item : el.item?.['@id'] || '');
    if (p && `${config.liveHost}${p}` !== url) {
      const state = await stageState(p);
      if (!state.linkable) problems.push(`${el.name} ${p} (${state.reasons.join(', ')})`);
    }
  }
  return problems;
}

/** WebPage node from the page's title and description; keeps the type of an existing page node. */
function webPageNode(url, tree, withBreadcrumb) {
  const existing = ld.toNodes(tree['json-ld'] || '[]').find((n) => n['@id'] === `${url}#webpage`
    || [].concat(n['@type'] || []).some((t) => /Page$/.test(t) && t !== 'FAQPage'));
  const node = {
    '@type': existing?.['@type'] || 'WebPage',
    '@id': existing?.['@id'] || `${url}#webpage`,
    url,
    name: tree['jcr:title'] || '',
    description: tree['jcr:description'] || '',
    inLanguage: 'en-IN',
  };
  // fill only what is missing: never replace a value already there, never write an empty one
  Object.keys(node).filter((k) => !k.startsWith('@')).forEach((k) => {
    const had = existing?.[k];
    if (node[k] === '' || (had !== undefined && had !== '')) delete node[k];
  });
  if (withBreadcrumb && !existing?.breadcrumb) {
    // point at the breadcrumb already on the page, which the merge keeps under its own @id
    const crumbs = ld.toNodes(tree['json-ld'] || '[]').find((n) => [].concat(n['@type'] || []).includes('BreadcrumbList'));
    node.breadcrumb = { '@id': crumbs?.['@id'] || `${url}#breadcrumb` };
  }
  return node;
}

/** FAQPage from the accordion items authored on the page (the picked ones, or all). */
function faqFromPage(request, pagePath, tree, url) {
  const picked = request.faqItems?.[pagePath];
  const items = ld.findFaqBlocks(tree).flatMap((b) => b.items)
    .filter((i) => !picked || picked.includes(i.path));
  return items.length ? ld.faqNode(url, items) : null;
}

/** The author's own schema (JSON template) for one page. */
function customNodes(request, pagePath, tree, url) {
  let template;
  try {
    template = JSON.parse(request.schema || '');
  } catch (error) {
    throw new Error(`Your schema is not valid JSON: ${error.message}`);
  }
  return ld.toNodes(ld.fillTemplate(template, tokensOf(pagePath, tree, url)), 'Your schema');
}

/** Which schema parts a request asks for (old requests: source 'faq' or 'schema'). */
function partsOf(request) {
  const parts = Array.isArray(request.parts) && request.parts.length ? request.parts : [request.source === 'faq' ? 'faq' : 'schema'];
  const unknown = parts.filter((p) => !['faq', 'breadcrumb', 'webpage', 'schema'].includes(p));
  if (unknown.length) throw new Error(`Unknown schema option: ${unknown.join(', ')}`);
  return parts;
}

/** Incoming schema nodes for one page from every chosen part; warnings for parts with nothing. */
async function incomingFor(request, pagePath, tree, url) {
  const parts = partsOf(request);
  const nodes = [];
  const warnings = [];
  if (parts.includes('webpage')) nodes.push(webPageNode(url, tree, parts.includes('breadcrumb')));
  if (parts.includes('breadcrumb')) {
    const { node: built, skipped } = await breadcrumbNode(url);
    const had = ld.toNodes(tree['json-ld'] || '[]')
      .find((n) => [].concat(n['@type'] || []).includes('BreadcrumbList'));
    const names = (b) => (b.itemListElement || []).map((x) => x.name).join(' > ');
    if (skipped.length) warnings.push(`Breadcrumb: left out ${skipped.join('; ')}.`);
    // the same breadcrumb already there: hand it back so the page shows as unchanged
    if (!had || JSON.stringify(had.itemListElement) === JSON.stringify(built.itemListElement)) {
      nodes.push(had ? { ...had } : built);
    }
    if (had) {
      if (JSON.stringify(had.itemListElement) !== JSON.stringify(built.itemListElement)) {
        warnings.push(`Breadcrumb: the page already has one (${names(had)}), so it is kept. Built from the URL it would be: ${names(built)}. To replace it, paste the new BreadcrumbList in "Any other schema".`);
      }
      const bad = await crumbProblems(had, url);
      if (bad.length) warnings.push(`Breadcrumb: the existing one links to pages search engines should not follow: ${bad.join('; ')}.`);
    }
  }
  if (parts.includes('faq')) {
    const faq = faqFromPage(request, pagePath, tree, url);
    if (faq) nodes.push(faq);
    else warnings.push('FAQ: no accordion questions with answers on this page (or none picked), so no FAQ was added.');
  }
  if (parts.includes('schema')) nodes.push(...customNodes(request, pagePath, tree, url));
  // nothing new but notes to show (an existing breadcrumb kept): a no-change item, not an error
  if (!nodes.length && !warnings.length) throw new Error('Nothing to add on this page.');
  return { nodes, warnings };
}

/** True when the page shows the site breadcrumb (page property or an authored Breadcrumb block). */
function showsSiteBreadcrumb(tree) {
  if (String(tree.breadcrumb) === 'true') return true;
  return /"sling:resourceType":"[^"]*breadcrumb"|"model":"breadcrumb"/.test(JSON.stringify(tree));
}

/** Plan item for the JSON-LD of one page. */
async function jsonldItem(request, pagePath) {
  const item = {
    page: pagePath, node: `${pagePath}/jcr:content`, errors: [], warnings: [], before: {}, after: {},
  };
  try {
    const tree = await aem.pageTree(pagePath);
    if (!tree) throw new Error('Page not found on author.');
    const current = tree['json-ld'] || '';
    item.before = { 'json-ld': current || null };
    const { url, warning } = await pageUrlOf(pagePath, tree);
    const incoming = await incomingFor(request, pagePath, tree, url);
    if (warning) incoming.warnings.unshift(warning);
    const self = await stageState(sitePathOf(url));
    if (self.status === 200 && !self.linkable) {
      incoming.warnings.push(`This page itself is ${self.reasons.join(', ')} on stage, so search engines will not use its JSON-LD.`);
    }
    if (partsOf(request).includes('breadcrumb') && showsSiteBreadcrumb(tree)) {
      incoming.warnings.push('This page also shows the site breadcrumb, which adds its own BreadcrumbList in the browser: search engines may see two. Keep one of them.');
    }
    const merged = ld.mergeJsonLd(current, incoming.nodes);
    const check = ld.validateJsonLd(merged.json, url);
    check.warnings.unshift(...incoming.warnings);
    merged.changes.filter((c) => c.typeChange).forEach((c) => check.warnings.push(`The schema ${c.id} changes type: ${c.typeChange}. Use its current type to keep it.`));
    Object.assign(item, {
      after: { 'json-ld': merged.text },
      changes: merged.changes,
      kept: merged.kept,
      errors: check.errors,
      warnings: check.warnings,
      noChange: merged.text === current,
      published: aem.replicationOf(tree).published,
    });
  } catch (error) {
    item.errors.push(error.message);
  }
  return item;
}

/** JSON-LD plan. request: { pages, parts (faq, breadcrumb, webpage, schema), schema, faqItems }. */
export async function planJsonLd(request, source = 'author') {
  const { paths, unknown } = pagesFrom(request.pages);
  const items = [];
  for (const p of paths) items.push(await jsonldItem(request, p));
  const names = new Map([['faq', 'FAQ'], ['breadcrumb', 'Breadcrumb'], ['webpage', 'WebPage'], ['schema', 'your schema']]);
  const what = partsOf(request).map((p) => names.get(p)).join(' + ');
  return savePlan('jsonld', `JSON-LD (${what}) on ${paths.length} page(s)`, items, { unknown, source, note: request.note || '' });
}

/** FAQ blocks of a list of pages (step 1 of "FAQ from page"). */
export async function findFaqs(pages) {
  const { paths } = pagesFrom(pages);
  const out = [];
  for (const p of paths) {
    const tree = await aem.pageTree(p);
    out.push({ page: p, exists: Boolean(tree), blocks: tree ? ld.findFaqBlocks(tree) : [] });
  }
  return out;
}

/* ---- Logic: meta plans ----------------------------------------------------------------------- */

/** Plan item for title/description of one page (a blank value leaves the field as it is). */
async function metaItem(row) {
  const item = {
    page: row.page, node: `${row.page}/jcr:content`, errors: [], warnings: [], before: {}, after: {},
  };
  const content = await aem.pageContent(row.page);
  if (!content) {
    item.errors.push('Page not found on author.');
    return item;
  }
  [['title', 'jcr:title', TITLE_MAX], ['description', 'jcr:description', DESCRIPTION_MAX]].forEach(([field, prop, max]) => {
    const value = typeof row[field] === 'string' ? row[field].trim() : '';
    if (!value) return;
    item.before[prop] = content[prop] ?? null;
    item.after[prop] = value;
    if (value.length > max) item.warnings.push(`${field} is ${value.length} characters (aim for ${max} or fewer).`);
  });
  if (!Object.keys(item.after).length) item.errors.push('Nothing to change: give a title and/or a description.');
  item.noChange = Object.keys(item.after).every((k) => item.before[k] === item.after[k]);
  item.published = aem.replicationOf(content).published;
  return item;
}

/** Builds a meta plan. rows: [{ page (any address), title, description }]. */
export async function planMeta(rows, source = 'author') {
  if (!Array.isArray(rows) || !rows.length) throw new Error('No rows.');
  if (rows.length > MAX_PAGES) throw new Error(`At most ${MAX_PAGES} pages at a time.`);
  const items = [];
  for (const row of rows) {
    const { paths } = parsePageList(row.page || '');
    if (paths.length === 1) items.push(await metaItem({ ...row, page: paths[0] }));
    else {
      items.push({
        page: row.page || '(empty)', errors: [`Cannot read the page address "${row.page || ''}".`], warnings: [], before: {}, after: {},
      });
    }
  }
  return savePlan('meta', `Meta tags on ${items.length} page(s)`, items, { source });
}

/* ---- Logic: publish plans -------------------------------------------------------------------- */

/** Builds a publish or unpublish plan for a list of pages. */
export async function planPublish(pages, action, source = 'author') {
  if (!['Activate', 'Deactivate'].includes(action)) throw new Error('Action must be Activate (publish) or Deactivate (unpublish).');
  const { paths, unknown } = pagesFrom(pages);
  const items = [];
  for (const p of paths) {
    const item = {
      page: p, action, errors: [], warnings: [], before: {}, after: { action },
    };
    const content = await aem.pageContent(p);
    if (!content) item.errors.push('Page not found on author.');
    else {
      const rep = aem.replicationOf(content);
      item.before = { action: rep.action };
      item.noChange = action === 'Deactivate' && !rep.published;
      if (action === 'Activate' && rep.published && !rep.pendingEdits) item.warnings.push('Already published with no edits since; publishing again is harmless.');
      if (action === 'Deactivate') {
        const kids = await aem.childPages(p);
        if (kids.length) item.warnings.push(`Has ${kids.length} child page(s); they stay published. Add them to the list to unpublish them too.`);
      }
    }
    items.push(item);
  }
  return savePlan('publish', `${action === 'Activate' ? 'Publish' : 'Unpublish'} ${paths.length} page(s)`, items, { unknown, source });
}

/* ---- Logic: move plans ----------------------------------------------------------------------- */

/** Builds a move/rename plan. moves: [{ from, to }] with any page address. */
export async function planMove(moves, source = 'author') {
  if (!Array.isArray(moves) || !moves.length) throw new Error('No moves.');
  const items = [];
  for (const m of moves) {
    const from = parsePageList(m.from || '').paths[0];
    const to = parsePageList(m.to || '').paths[0];
    const item = {
      page: from || m.from, dest: to || m.to, errors: [], warnings: [], before: {}, after: {},
    };
    items.push(item);
    if (!from || !to) {
      item.errors.push('Cannot read the old or the new address.');
      // eslint-disable-next-line no-continue
      continue;
    }
    const destParent = to.slice(0, to.lastIndexOf('/'));
    const destName = to.slice(to.lastIndexOf('/') + 1);
    const content = await aem.pageContent(from);
    if (!content) item.errors.push('The page to move does not exist.');
    if (await aem.exists(to)) item.errors.push('The new address is already taken.');
    if (!(await aem.exists(destParent))) item.errors.push(`The new parent page ${destParent} does not exist. Create it first.`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(destName)) item.errors.push('The new page name may only use lowercase letters, digits and hyphens.');
    if (to.startsWith(`${from}/`)) item.errors.push('A page cannot move inside itself.');
    if (content) {
      const children = await aem.childPages(from);
      const references = await aem.pagesReferencing(from);
      const rep = aem.replicationOf(content);
      Object.assign(item, {
        destParent, destName, children, references,
      });
      item.before = { path: from, published: rep.published };
      item.after = { path: to };
      if (rep.pendingEdits) item.warnings.push('The page has edits that are not published yet; they will go live when it is republished at the new address.');
      if (references.length) item.warnings.push(`${references.length} page(s) link to it. AEM rewrites those links after the move; republish them (listed below) to update the live site.`);
      item.warnings.push('Add a redirect from the old address in the redirect sheet.');
    }
  }
  return savePlan('move', `Move ${items.length} page(s)`, items, { source });
}

/* ---- Logic: progress ------------------------------------------------------------------------- */

/** Adds a line to the running job's log (shown live in the UI). */
function say(text, level = 'info') {
  if (job) job.lines.push({ at: new Date().toISOString(), level, text });
}

/** Short page label for the log. */
const short = (p) => toSitePath(p.replace(/\/jcr:content$/, ''));

/* ---- Logic: apply ---------------------------------------------------------------------------- */

/** Applies one publish/unpublish item. */
async function applyPublish(item) {
  const entry = await journal.backup('replicate', item.page, item.before, null, item.action);
  say(`  Change #${entry.n} recorded in DAM (was: ${item.before?.action || 'unknown'})`);
  try {
    await aem.replicate(item.page, item.action);
    await journal.finishEntry(entry, { action: item.action });
    say(`  ${item.action === 'Activate' ? 'Published' : 'Unpublished'} ${short(item.page)}`, 'ok');
  } catch (error) {
    await journal.finishEntry(entry, null, error.message);
    throw error;
  }
  return entry.n;
}

/** Applies one property item: re-check, back up, save, read back, optional publish. */
async function applyProps(item, options) {
  say('  Reading the page again to check nobody changed it since the preview');
  const current = await aem.pageContent(item.page);
  const changed = Object.keys(item.before).filter((k) => (current?.[k] ?? null) !== item.before[k]);
  if (changed.length) throw new Error(`Changed on author since the preview (${changed.join(', ')}). Preview again.`);
  const snapshot = await aem.pageTree(item.page);
  const entry = await journal.backup('props', item.node, item.before, snapshot, item.note || '');
  say(`  Backup saved: full page copy on this computer, change #${entry.n} record in DAM`);
  try {
    await aem.setProperties(item.node, item.after);
    await journal.finishEntry(entry, item.after);
    say(`  Saved and read back: ${Object.keys(item.after).join(', ')}`, 'ok');
  } catch (error) {
    // unconfirmed: saved, but the read-back differs; keep the new values so it can be undone
    if (error.unconfirmed) await journal.finishEntry(entry, item.after, error.message, 'unconfirmed');
    else await journal.finishEntry(entry, null, error.message);
    throw error;
  }
  if (options.publish) await applyPublish({ page: item.page, action: 'Activate', before: { action: aem.replicationOf(current).action } });
  return entry.n;
}

/** Applies one move: unpublish the old address, move, publish the new address if it was live. */
async function applyMove(item) {
  const { page: from, destParent, destName } = item;
  if (await aem.exists(item.dest)) throw new Error('The new address is taken now. Preview again.');
  const content = await aem.pageContent(from);
  if (!content) throw new Error('The page is gone. Preview again.');
  const { published } = aem.replicationOf(content);
  const children = await aem.childPages(from);
  const entry = await journal.backup('move', from, { path: from, published, children }, await aem.pageTree(from));
  say(`  Backup saved: full page copy on this computer, change #${entry.n} record in DAM`);
  try {
    if (published) {
      for (const p of [...children, from]) await aem.replicate(p, 'Deactivate');
      say(`  Unpublished the old address (${children.length + 1} page(s))`);
    }
    let dst;
    try {
      say('  Moving (AEM can take a while when it is still updating links)');
      dst = await aem.movePage(from, destParent, destName);
    } catch (error) {
      if (published) for (const p of [from, ...children]) await aem.replicate(p, 'Activate');
      if (published) say('  Move failed: the old address is published again', 'err');
      throw error;
    }
    say(`  Moved to ${short(dst)}`, 'ok');
    if (published) {
      for (const p of [dst, ...children.map((c) => c.replace(from, dst))]) await aem.replicate(p, 'Activate');
      say('  Published at the new address', 'ok');
    }
    await journal.finishEntry(entry, { path: dst, republished: published });
  } catch (error) {
    await journal.finishEntry(entry, null, error.message);
    throw error;
  }
  return entry.n;
}

/** Runs one item of a plan by kind. */
function applyItem(plan, item, options) {
  if (plan.kind === 'publish') return applyPublish(item);
  if (plan.kind === 'move') return applyMove(item);
  return applyProps(item, options);
}

/** Runs the ready items of a plan one by one; a failed item is reported and the rest continue. */
async function applyPlan(plan, options) {
  const results = [];
  let index = 0;
  for (const item of plan.items) {
    index += 1;
    const notPicked = options.only && !options.only.includes(item.page);
    if (item.errors.length || item.noChange || notPicked) {
      const reason = item.errors[0] || (item.noChange ? 'no change needed' : 'not selected');
      say(`[${index}/${plan.items.length}] Skipped ${short(item.page)}: ${reason}`, 'warn');
      results.push({ page: item.page, status: 'skipped', reason });
    } else {
      say(`[${index}/${plan.items.length}] ${short(item.page)}`);
      try {
        const n = await applyItem(plan, item, options);
        results.push({ page: item.page, status: 'done', entry: n });
      } catch (error) {
        say(`  FAILED: ${error.message}`, 'err');
        results.push({ page: item.page, status: 'failed', reason: error.message });
      }
    }
  }
  return results;
}

/** Runs a job in the background; the UI polls its log. Only one job at a time. */
function runJob(title, work) {
  if (job && !job.done) throw new Error(`Wait: "${job.title}" is still running.`);
  jobCounter += 1;
  job = {
    id: `j${jobCounter}`, title, lines: [], done: false, error: '', result: null,
  };
  const current = job;
  work().then((result) => { current.result = result; }, (error) => {
    current.error = error.message;
    say(`Stopped: ${error.message}`, 'err');
  }).finally(() => { current.done = true; });
  return { id: current.id };
}

/** The running or last job (its log and, when done, its result). */
export function getJob(id) {
  if (!job || job.id !== id) throw new Error('No such job.');
  return job;
}

/** Starts applying an approved plan; progress is read with getJob. */
export function startApply(id, options = {}) {
  const plan = getPlan(id);
  if (plan.status !== 'pending') throw new Error(`Plan ${id} is ${plan.status}.`);
  if (!journal.currentSession()) throw new Error('Start a session first (it creates the backup folder).');
  return runJob(plan.title, async () => {
    plan.status = 'running';
    say(`Applying: ${plan.title}`);
    plan.results = await applyPlan(plan, options);
    plan.status = 'applied';
    const done = plan.results.filter((r) => r.status === 'done').length;
    const failed = plan.results.filter((r) => r.status === 'failed').length;
    say(`Finished: ${done} changed, ${failed} failed, ${plan.results.length - done - failed} skipped.`, failed ? 'err' : 'ok');
    return plan;
  });
}

/** Starts publishing the pages an applied plan changed (from the report). */
export function startPublishResults(id) {
  const plan = getPlan(id);
  const pages = (plan.results || []).filter((r) => r.status === 'done').map((r) => r.page);
  if (!pages.length) throw new Error('This plan changed no page.');
  return runJob(`Publish ${pages.length} changed page(s)`, async () => {
    const publish = await planPublish(pages, 'Activate');
    say(`Publishing ${pages.length} page(s) that were changed by: ${plan.title}`);
    publish.status = 'running';
    publish.results = await applyPlan(publish, {});
    publish.status = 'applied';
    plan.publishedBy = publish.id;
    const done = publish.results.filter((r) => r.status === 'done').length;
    say(`Finished: ${done} of ${pages.length} published. Stage shows it after about 1 to 2 minutes.`, done === pages.length ? 'ok' : 'err');
    return publish;
  });
}

/* ---- Logic: undo ----------------------------------------------------------------------------- */

/** Undoes one journal entry, with its own backup. */
async function undoEntry(n) {
  const session = journal.currentSession();
  const entry = session?.entries.find((e) => e.n === Number(n));
  if (!entry) throw new Error(`No change #${n} in this session.`);
  if (!['done', 'unconfirmed'].includes(entry.status) || entry.undoneBy) throw new Error(`Change #${n} cannot be undone (${entry.undoneBy ? `already undone by #${entry.undoneBy}` : entry.status}).`);
  say(`Undo change #${n}: ${entry.kind} ${short(entry.target)}`);
  let undoN;
  if (entry.kind === 'props') {
    const page = entry.target.replace(/\/jcr:content$/, '');
    const editedOf = (c) => Object.keys(entry.after)
      .filter((k) => (c?.[k] ?? null) !== entry.after[k]);
    const edited = editedOf(await aem.readUntil(`${entry.target}.json`, (c) => editedOf(c).length === 0));
    if (edited.length) throw new Error(`Edited again since change #${n} (${edited.join(', ')}); undo by hand.`);
    const item = {
      page, node: entry.target, before: entry.after, after: entry.before, note: `undo of #${n}`,
    };
    undoN = await applyProps(item, {});
  } else if (entry.kind === 'replicate') {
    const action = entry.before.action === 'Activate' ? 'Activate' : 'Deactivate';
    undoN = await applyPublish({ page: entry.target, action, before: entry.after });
  } else if (entry.kind === 'move') {
    const back = entry.before.path;
    undoN = await applyMove({
      page: entry.after.path, dest: back, destParent: back.slice(0, back.lastIndexOf('/')), destName: back.slice(back.lastIndexOf('/') + 1),
    });
  }
  await journal.markUndone(entry, undoN);
  return undoN;
}

/** Starts undoing one change. */
export const startUndo = (n) => runJob(`Undo change #${n}`, async () => ({ entry: await undoEntry(n) }));

/** Starts undoing every change an applied plan made, newest first. */
export function startUndoPlan(id) {
  const plan = getPlan(id);
  const entries = (plan.results || []).filter((r) => r.status === 'done').map((r) => r.entry).reverse();
  if (!entries.length) throw new Error('This plan changed nothing.');
  return runJob(`Undo: ${plan.title}`, async () => {
    const out = [];
    for (const n of entries) {
      try {
        out.push({ entry: n, undoneBy: await undoEntry(n) });
        say(`  Change #${n} undone`, 'ok');
      } catch (error) {
        say(`  Change #${n} NOT undone: ${error.message}`, 'err');
        out.push({ entry: n, error: error.message });
      }
    }
    plan.status = 'undone';
    return out;
  });
}

/* ---- Logic: packages ------------------------------------------------------------------------- */

/** Package name: author-utility-<session>-<label>. */
const packageName = (label) => `author-utility-${journal.currentSession().id}-${label}`;

/**
 * Builds a package on author, saves it on this computer (session folder), and deletes it from
 * author again, so nothing heavy stays in AEM. Returns the local file name.
 */
async function packageToLocal(label, roots) {
  const name = packageName(label);
  say(`Building package ${name} on author (${roots.length} root(s))`);
  const pkg = await aem.buildPackage(name, roots);
  const bytes = await aem.download(pkg);
  const file = `${name}.zip`;
  writeFileSync(path.join(journal.sessionDir(), file), bytes);
  say(`Saved on this computer: ${file} (${Math.round(bytes.length / 1024)} KB)`, 'ok');
  try {
    await aem.deletePackage(pkg);
    say('Package removed from author again (nothing heavy left in AEM)', 'ok');
  } catch (error) {
    say(`${error.message} (your local copy is saved)`, 'warn');
  }
  return { file, size: bytes.length };
}

/** Starts a package of a plan's pages as they are now (before a change). */
export function startPackageBefore(id) {
  const plan = getPlan(id);
  if (!journal.currentSession()) throw new Error('Start a session first.');
  const roots = [...new Set(plan.items.filter((i) => !i.errors.length).map((i) => (plan.kind === 'move' ? i.page : `${i.page}/jcr:content`)))];
  if (!roots.length) throw new Error('Nothing in this plan to package.');
  return runJob('Package of the current state', () => packageToLocal(`before-${plan.id}`, roots));
}

/** Starts the final package: every changed page as it is now. */
export function startPackageFinal() {
  if (!journal.currentSession()) throw new Error('No session.');
  const roots = journal.changedRoots();
  if (!roots.length) throw new Error('No page content was changed in this session, so there is nothing to package.');
  return runJob('Final package', () => packageToLocal('final', roots));
}

/** Full path of a package file of the current session, refusing anything else. */
export function localPackage(file) {
  if (!journal.currentSession() || !/^author-utility-[\w.-]+\.zip$/.test(file || '')) throw new Error('Not a package of this session.');
  const full = path.join(journal.sessionDir(), file);
  if (!existsSync(full)) throw new Error('Package file not found.');
  return full;
}
