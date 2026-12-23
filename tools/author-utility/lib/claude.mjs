/*
 * Claude panel. Claude gets read tools and "propose" tools. A propose tool only creates a plan
 * (preview); it never writes to AEM. The author reviews the plan in the UI and presses Apply.
 * Credentials: ANTHROPIC_API_KEY in .env, or `ant auth login` on this machine.
 */
import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.mjs';
import * as ops from './ops.mjs';
import * as journal from './journal.mjs';

/* ---- Constants ------------------------------------------------------------------------------- */

const MAX_TURNS = 15;
const MAX_RESULT_CHARS = 30000;

const SYSTEM = `You help authors of the Tata Motors website (AEM Edge Delivery, Universal Editor) with SEO page settings on AEM author.
Page addresses: author paths look like ${config.contentRoot}/investors/contacts; the live URL is ${config.liveHost}${config.localePrefix}/investors/contacts; stage is ${config.stageHost}${config.localePrefix}/... Any of these forms is accepted by the tools.

Rules you must follow:
- You can READ with the tools, and you can PROPOSE changes. A proposal only creates a plan the author reviews; nothing is saved until the author presses Apply in the UI. Never claim that something was changed or published; say you prepared a plan, and give its id.
- JSON-LD: each page holds ONE object {"@context":"https://schema.org","@graph":[...]} in its json-ld property. Proposals are MERGED: a node with the same @id (or the only node of the same @type) is updated, anything else is added, and nothing is ever removed. So propose only the nodes to add or update, never the whole graph and never to drop a node.
- Use live URLs (${config.liveHost}${config.localePrefix}/...) inside JSON-LD, never stage, author or aem.page addresses. Use the page's own URL for url and @id (e.g. <url>#faq, <url>#webpage).
- propose_jsonld takes parts: any of faq, breadcrumb, webpage, schema, in one plan. For FAQs that are authored on the page, use the part "faq": the tool reads the questions and answers from the page itself. Use find_faqs first and tell the author which accordion blocks look like real FAQs; pass faq_items to pick them when a page has accordions that are not FAQs.
- For a schema that should go on many pages, write one template with the placeholders {{url}}, {{title}}, {{description}}, {{sitePath}} and propose it once with all the pages.
- Titles: about 60 characters or fewer; descriptions about 160 or fewer.
- Moving pages changes live URLs; propose a move only when the author asks for it, and remind them about redirects.
- When something is unclear (which pages, which schema), ask the author instead of guessing.
Keep answers short and concrete.`;

const pagesProp = { type: 'array', items: { type: 'string' }, description: 'Page addresses (author path, site path, stage or live URL).' };

const TOOLS = [
  {
    name: 'get_page_info',
    description: 'Reads one page on author: title, description, H1, publish state, its JSON-LD (text, schemas, validation), the accordion/FAQ blocks found on it and its child pages.',
    input_schema: { type: 'object', properties: { page: { type: 'string' } }, required: ['page'] },
  },
  {
    name: 'find_faqs',
    description: 'Lists the accordion blocks of each page with their question/answer items and item paths.',
    input_schema: { type: 'object', properties: { pages: pagesProp }, required: ['pages'] },
  },
  {
    name: 'stage_check',
    description: 'Reads the page on the stage site: HTTP status, title, description, H1 count, JSON-LD scripts.',
    input_schema: { type: 'object', properties: { page: { type: 'string' } }, required: ['page'] },
  },
  {
    name: 'sitemap_check',
    description: 'Lists the stage sitemap URLs that start with a site path prefix (like /en-in/investors), with the HTTP status of each.',
    input_schema: { type: 'object', properties: { prefix: { type: 'string' } }, required: ['prefix'] },
  },
  {
    name: 'session_journal',
    description: 'The changes made in this session (what was changed, old and new values, undo state).',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'propose_jsonld',
    description: 'Creates a JSON-LD plan (preview only). source "schema": schema is a JSON template (one node, an array, or a @graph object) merged into every page. source "faq": builds a FAQPage from the accordion items authored on each page.',
    input_schema: {
      type: 'object',
      properties: {
        pages: pagesProp,
        source: { type: 'string', enum: ['schema', 'faq'], description: 'Old form; prefer parts.' },
        parts: { type: 'array', items: { type: 'string', enum: ['faq', 'breadcrumb', 'webpage', 'schema'] }, description: 'Schemas to build per page: faq (from the accordions), breadcrumb (from the path), webpage (from title/description), schema (your JSON). Any combination.' },
        schema: { type: 'string', description: 'JSON text, for source "schema". May use {{url}} {{title}} {{description}} {{sitePath}}.' },
        faq_items: { type: 'object', description: 'Optional, for source "faq": author path of a page -> list of item paths to include. Leave out to include every accordion item.', additionalProperties: { type: 'array', items: { type: 'string' } } },
        note: { type: 'string', description: 'One line for the author on what the plan does.' },
      },
      required: ['pages'],
    },
  },
  {
    name: 'propose_meta',
    description: 'Creates a plan (preview only) to set page title and/or description. A blank field is left unchanged.',
    input_schema: {
      type: 'object',
      properties: { rows: { type: 'array', items: { type: 'object', properties: { page: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' } }, required: ['page'] } } },
      required: ['rows'],
    },
  },
  {
    name: 'propose_publish',
    description: 'Creates a plan (preview only) to publish (Activate) or unpublish (Deactivate) pages.',
    input_schema: { type: 'object', properties: { pages: pagesProp, action: { type: 'string', enum: ['Activate', 'Deactivate'] } }, required: ['pages', 'action'] },
  },
  {
    name: 'propose_move',
    description: 'Creates a plan (preview only) to move or rename pages. Only when the author asked for it.',
    input_schema: {
      type: 'object',
      properties: { moves: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } } },
      required: ['moves'],
    },
  },
].map((tool) => ({ ...tool, eager_input_streaming: true }));

/* ---- State ----------------------------------------------------------------------------------- */

/** Conversation history (full assistant content kept, as the API requires). */
let messages = [];
/** Anthropic client, created on first use. */
let client = null;

/* ---- Logic: tools ---------------------------------------------------------------------------- */

/** Short summary of a plan for Claude. */
const planSummary = (plan) => ({
  plan_id: plan.id,
  title: plan.title,
  ready: plan.ready,
  items: plan.items.map((i) => ({
    page: i.page,
    errors: i.errors,
    warnings: i.warnings,
    no_change: Boolean(i.noChange),
    changes: i.changes,
  })),
  note: 'Plan created. Nothing is saved until the author presses Apply.',
});

/** Checks that required inputs are present (eager streaming can deliver a cut-off input). */
function requireInput(input, names) {
  if (!input || typeof input !== 'object') throw new Error('Invalid tool input.');
  const missing = names.filter((n) => input[n] === undefined || input[n] === null || input[n] === '');
  if (missing.length) throw new Error(`Missing input: ${missing.join(', ')}`);
}

const HANDLERS = new Map([
  ['get_page_info', async (i) => { requireInput(i, ['page']); return ops.pageInfo(ops.toPath(i.page)); }],
  ['find_faqs', async (i) => { requireInput(i, ['pages']); return ops.findFaqs(i.pages); }],
  ['stage_check', async (i) => { requireInput(i, ['page']); return ops.stageCheck(ops.toPath(i.page)); }],
  ['sitemap_check', async (i) => { requireInput(i, ['prefix']); return ops.sitemapCheck(i.prefix); }],
  ['session_journal', async () => journal.currentSession() || { note: 'No session started yet.' }],
  ['propose_jsonld', async (i) => {
    requireInput(i, ['pages']);
    return planSummary(await ops.planJsonLd({
      pages: i.pages,
      source: i.source,
      parts: i.parts,
      schema: i.schema,
      faqItems: i.faq_items,
      note: i.note,
    }, 'claude'));
  }],
  ['propose_meta', async (i) => { requireInput(i, ['rows']); return planSummary(await ops.planMeta(i.rows, 'claude')); }],
  ['propose_publish', async (i) => { requireInput(i, ['pages', 'action']); return planSummary(await ops.planPublish(i.pages, i.action, 'claude')); }],
  ['propose_move', async (i) => { requireInput(i, ['moves']); return planSummary(await ops.planMove(i.moves, 'claude')); }],
]);

/** Runs one tool call and returns its tool_result block. */
async function runTool(block, created) {
  const handler = HANDLERS.get(block.name);
  try {
    if (!handler) throw new Error(`Unknown tool ${block.name}`);
    const result = await handler(block.input);
    if (result?.plan_id) created.push(result.plan_id);
    let text = JSON.stringify(result);
    if (text.length > MAX_RESULT_CHARS) text = `${text.slice(0, MAX_RESULT_CHARS)} ... [cut: ${text.length} characters]`;
    return { type: 'tool_result', tool_use_id: block.id, content: text };
  } catch (error) {
    return {
      type: 'tool_result', tool_use_id: block.id, content: error.message, is_error: true,
    };
  }
}

/* ---- API: requests --------------------------------------------------------------------------- */

/** Anthropic client (credentials from ANTHROPIC_API_KEY or an `ant auth login` profile). */
function getClient() {
  if (!client) client = new Anthropic();
  return client;
}

/** One model turn, streamed so long answers do not time out. */
async function modelTurn() {
  const stream = getClient().beta.messages.stream({
    model: config.model,
    max_tokens: 32000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium' },
    system: SYSTEM,
    tools: TOOLS,
    messages,
  });
  return stream.finalMessage();
}

/* ---- API: operations ------------------------------------------------------------------------- */

/** Whether Claude can be reached with the configured credentials. */
export async function claudeStatus() {
  try {
    const model = await getClient().models.retrieve(config.model);
    return { ok: true, model: model.id };
  } catch (error) {
    client = null;
    const hint = 'Set ANTHROPIC_API_KEY in .env (Claude Console > API keys) or run `ant auth login`, then press "Check again".';
    return { ok: false, error: `${error.status ? `HTTP ${error.status}: ` : ''}${error.message.split('\n')[0]}`, hint };
  }
}

/** Sends the author's message, runs the tool loop, returns Claude's text and its plans. */
export async function chat(text) {
  messages.push({ role: 'user', content: text });
  const created = [];
  const tools = [];
  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const response = await modelTurn();
    messages.push({ role: 'assistant', content: response.content });
    if (response.stop_reason === 'refusal') return { text: 'Claude declined this request.', plans: created, tools };
    if (response.stop_reason === 'pause_turn') {
      // eslint-disable-next-line no-continue
      continue;
    }
    const calls = response.content.filter((b) => b.type === 'tool_use');
    const answer = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    if (response.stop_reason !== 'tool_use' || !calls.length) {
      const cut = response.stop_reason === 'max_tokens' ? '\n\n(The answer was cut off: ask Claude to continue.)' : '';
      return { text: answer + cut, plans: created, tools };
    }
    calls.forEach((c) => tools.push(c.name));
    const results = await Promise.all(calls.map((c) => runTool(c, created)));
    messages.push({ role: 'user', content: results });
  }
  return { text: 'Stopped after many steps. Ask again with a narrower request.', plans: created, tools };
}

/** Drops the client so a new key is used on the next call. */
export function resetClient() {
  client = null;
}

/** Forgets the conversation. */
export function resetChat() {
  messages = [];
}
