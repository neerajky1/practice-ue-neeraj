/*
 * JSON-LD rules of the site. A page keeps ONE JSON-LD object in its `json-ld` page property:
 *   {"@context":"https://schema.org","@graph":[ node, node, ... ]}
 * Authors only ever ADD or UPDATE nodes. Nothing here removes a node of the graph:
 *   - an incoming node with an @id replaces the node with the same @id
 *   - otherwise it replaces the one node of the same @type (FAQPage, BreadcrumbList ...)
 *   - an update is per property: properties of the existing node that are not given stay
 *   - otherwise it is added at the end
 *   - two existing nodes of the same @type and no @id is ambiguous: the merge stops and says so
 */

/* ---- Constants ------------------------------------------------------------------------------- */

const CONTEXT = 'https://schema.org';
const FAQ_MODELS = new Set(['accordion-item', 'accordion-item-subtitle', 'accordion-v2-item']);
const ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' '], ['#39', "'"]]);
const FORBIDDEN_HOSTS = ['stagenew.', 'adobeaemcloud.com', 'localhost', '.aem.page', '.aem.live'];
const TOKEN = /\{\{\s*(\w+)\s*\}\}/g;

/* ---- Logic: parse ---------------------------------------------------------------------------- */

/** Type list of a node (@type may be a string or an array). */
const typesOf = (node) => [].concat(node?.['@type'] || []).map(String);

/** Reads JSON-LD text (graph, object or array) into a list of nodes; throws on bad JSON. */
export function toNodes(text, label = 'JSON-LD') {
  if (text === undefined || text === null || String(text).trim() === '') return [];
  let value;
  try {
    value = typeof text === 'string' ? JSON.parse(text) : text;
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
  let nodes;
  if (Array.isArray(value)) nodes = value;
  else if (Array.isArray(value?.['@graph'])) nodes = value['@graph'];
  else nodes = [value];
  return nodes.map((node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(`${label}: every schema must be a JSON object`);
    const { '@context': ignored, ...rest } = node;
    return rest;
  });
}

/* ---- Logic: merge ---------------------------------------------------------------------------- */

/** Schema types a page has only one of. */
const ONE_PER_PAGE = new Set(['BreadcrumbList', 'FAQPage']);

/** Index of the node an incoming node updates, -1 to add it; throws when ambiguous. */
function matchIndex(graph, node) {
  if (node['@id']) {
    const byId = graph.findIndex((n) => n['@id'] === node['@id']);
    if (byId >= 0) return byId;
  }
  const types = typesOf(node);
  const sameType = graph
    .map((n, i) => (typesOf(n).some((t) => types.includes(t)) ? i : -1))
    .filter((i) => i >= 0);
  if (sameType.length === 0) return -1;
  // a page has one breadcrumb and one FAQ: update the one there, whatever its @id
  const single = types.some((t) => ONE_PER_PAGE.has(t));
  if (!single && node['@id'] && sameType.every((i) => graph[i]['@id'] && graph[i]['@id'] !== node['@id'])) return -1;
  if (sameType.length > 1) {
    throw new Error(`The page already has ${sameType.length} "${types.join('/')}" schemas. Give the new one the @id of the one to update.`);
  }
  return sameType[0];
}

/**
 * Merges incoming nodes into the page's existing JSON-LD. Returns the new text, the change list and
 * the validation result. Existing nodes are never removed.
 */
export function mergeJsonLd(existingText, incoming) {
  const graph = toNodes(existingText, 'The page\'s current JSON-LD');
  const before = graph.length;
  const changes = [];
  incoming.forEach((node) => {
    const index = matchIndex(graph, node);
    const label = { type: typesOf(node).join('/') || '(no @type)', id: node['@id'] || '' };
    if (index < 0) {
      graph.push(node);
      changes.push({ action: 'added', ...label });
      return;
    }
    // property-level update: every existing property stays, the given ones are replaced
    const old = graph[index];
    const merged = { ...old, ...node };
    // keep the existing @id so references to it keep working
    const onePerPage = typesOf(node).some((t) => ONE_PER_PAGE.has(t));
    if (old['@id'] && (!node['@id'] || onePerPage)) merged['@id'] = old['@id'];
    const props = Object.keys(merged)
      .filter((k) => JSON.stringify(old[k]) !== JSON.stringify(merged[k]));
    graph[index] = merged;
    const change = {
      action: props.length ? 'updated' : 'unchanged', ...label, id: merged['@id'] || '', props,
    };
    if (props.includes('@type')) change.typeChange = `${typesOf(old).join('/')} -> ${typesOf(node).join('/')}`;
    changes.push(change);
  });
  if (graph.length < before) throw new Error('Internal check: the merge would remove a schema, stopped.');
  const result = { '@context': CONTEXT, '@graph': graph };
  return {
    text: JSON.stringify(result), json: result, changes, kept: before,
  };
}

/* ---- Logic: validate ------------------------------------------------------------------------- */

/** Collects every {"@id": x} reference (objects holding only @id) of a value. */
function collectRefs(value, out) {
  if (Array.isArray(value)) value.forEach((v) => collectRefs(v, out));
  else if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '@id') out.push(value['@id']);
    else keys.forEach((k) => collectRefs(value[k], out));
  }
  return out;
}

/** Checks one FAQPage node. */
function checkFaq(node, errors) {
  const questions = [].concat(node.mainEntity || []);
  if (!questions.length) errors.push('FAQPage has no questions (mainEntity is empty).');
  questions.forEach((q, i) => {
    if (!q?.name) errors.push(`FAQ question ${i + 1} has no "name".`);
    if (!q?.acceptedAnswer?.text) errors.push(`FAQ question ${i + 1} has no acceptedAnswer.text.`);
  });
}

/** Validates the JSON-LD a page will get. errors block the save; warnings are shown. */
export function validateJsonLd(json, pageUrl) {
  const errors = [];
  const warnings = [];
  const graph = json?.['@graph'];
  if (json?.['@context'] !== CONTEXT) errors.push('@context must be https://schema.org');
  if (!Array.isArray(graph) || !graph.length) errors.push('@graph is empty.');
  const ids = new Set();
  (graph || []).forEach((node, i) => {
    if (!typesOf(node).length) errors.push(`Schema ${i + 1} has no @type.`);
    if (node['@id']) {
      if (ids.has(node['@id'])) errors.push(`Two schemas share the @id ${node['@id']}.`);
      ids.add(node['@id']);
    }
    if (typesOf(node).includes('FAQPage')) checkFaq(node, errors);
    if (typeof node.url === 'string' && pageUrl && typesOf(node).some((t) => /Page$/.test(t)) && node.url !== pageUrl) {
      warnings.push(`${typesOf(node).join('/')} url is ${node.url}, the page is ${pageUrl}.`);
    }
  });
  const text = JSON.stringify(json);
  if (text.includes('REPLACE_ME')) errors.push('The schema still has REPLACE_ME values from the template: fill them in.');
  FORBIDDEN_HOSTS.filter((h) => text.includes(h)).forEach((h) => errors.push(`Contains a non-live address (${h}). Use ${pageUrl ? new URL(pageUrl).origin : 'the live domain'}.`));
  collectRefs(graph, []).filter((ref) => ref && !ids.has(ref) && ref.startsWith(pageUrl || '\u0000'))
    .forEach((ref) => warnings.push(`Reference to ${ref}, but no schema on this page has that @id.`));
  if (text.length > 100000) warnings.push(`JSON-LD is large (${text.length} characters).`);
  return { ok: errors.length === 0, errors, warnings };
}

/* ---- Logic: FAQ from the page ---------------------------------------------------------------- */

/** HTML of an authored field to plain text. */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|div|h\d)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#?\w+);/g, (m, name) => {
      if (ENTITIES.has(name)) return ENTITIES.get(name);
      if (/^#\d+$/.test(name)) return String.fromCodePoint(Number(name.slice(1)));
      if (/^#x[0-9a-f]+$/i.test(name)) return String.fromCodePoint(parseInt(name.slice(2), 16));
      return m;
    })
    .replace(/[\u2028\u2029]/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Walks the page tree and returns every accordion block with its question/answer items. */
export function findFaqBlocks(tree) {
  const blocks = new Map();
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (FAQ_MODELS.has(node.model)) {
      const question = htmlToText(node.title);
      const answer = htmlToText(node.text);
      if (question && answer) {
        const parent = path.slice(0, path.lastIndexOf('/'));
        if (!blocks.has(parent)) blocks.set(parent, { block: parent, items: [] });
        blocks.get(parent).items.push({ path, question, answer });
      }
    }
    Object.entries(node).forEach(([key, child]) => {
      if (child && typeof child === 'object' && !Array.isArray(child)) walk(child, `${path}/${key}`);
    });
  };
  walk(tree, 'jcr:content');
  return [...blocks.values()];
}

/** FAQPage node from question/answer pairs. */
export function faqNode(pageUrl, items) {
  return {
    '@type': 'FAQPage',
    '@id': `${pageUrl}#faq`,
    url: pageUrl,
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: { '@type': 'Answer', text: item.answer },
    })),
  };
}

/* ---- Logic: templates ------------------------------------------------------------------------ */

/** Fills {{url}} {{title}} {{description}} {{path}} {{sitePath}} in a parsed template. */
export function fillTemplate(value, tokens) {
  if (typeof value === 'string') {
    return value.replace(TOKEN, (m, name) => {
      if (!(name in tokens)) throw new Error(`Unknown placeholder {{${name}}}. Use: ${Object.keys(tokens).map((k) => `{{${k}}}`).join(' ')}`);
      return tokens[name];
    });
  }
  if (Array.isArray(value)) return value.map((v) => fillTemplate(v, tokens));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTemplate(v, tokens)]));
  }
  return value;
}

/** Short list of the schemas of a JSON-LD text, for display. */
export function summarize(text) {
  try {
    return toNodes(text).map((n) => ({ type: typesOf(n).join('/'), id: n['@id'] || '' }));
  } catch (error) {
    return [{ type: 'INVALID JSON', id: error.message }];
  }
}
