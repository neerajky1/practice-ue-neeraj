/*
 * Browser side of the author utility. Talks only to the server on this computer (/api/...), also
 * when opened from aem.page / aem.live; the server holds the AEM token, stage login and Claude key.
 * Every text from AEM or Claude is rendered with textContent.
 */

/* ---- Constants ------------------------------------------------------------------------------- */

// the server runs on the author's computer; a page opened from aem.page / aem.live calls it there
const LOCAL = /^(?:localhost|127\.0\.0\.1)$/.test(window.location.hostname);
const SERVER = LOCAL ? '' : 'http://localhost:4600';
const NO_SERVER = 'The author utility is not running on this computer. In tools/author-utility run "npm start", then press Check again. Chrome may ask to allow access to apps on this device: allow it.';

// templates for "Any other schema"; REPLACE_ME marks what the author must fill (blocked on save)
const SCHEMA_TEMPLATES = new Map([
  ['Organization', {
    '@type': 'Organization', '@id': 'https://tata.cars/#organization', name: 'Tata Motors', url: 'https://tata.cars/', logo: 'REPLACE_ME', sameAs: ['REPLACE_ME'],
  }],
  ['WebSite (home page)', {
    '@type': 'WebSite', '@id': 'https://tata.cars/#website', name: 'Tata Motors', url: 'https://tata.cars/', publisher: { '@id': 'https://tata.cars/#organization' },
  }],
  ['Article / news', {
    '@type': 'NewsArticle',
    '@id': '{{url}}#article',
    headline: '{{title}}',
    description: '{{description}}',
    url: '{{url}}',
    mainEntityOfPage: { '@id': '{{url}}#webpage' },
    image: 'REPLACE_ME',
    datePublished: 'REPLACE_ME (2026-12-23)',
    author: { '@type': 'Organization', name: 'Tata Motors' },
    publisher: { '@id': 'https://tata.cars/#organization' },
  }],
  ['Product (car)', {
    '@type': 'Product',
    '@id': '{{url}}#product',
    name: 'REPLACE_ME',
    description: '{{description}}',
    url: '{{url}}',
    image: 'REPLACE_ME',
    brand: { '@type': 'Brand', name: 'Tata Motors' },
    offers: {
      '@type': 'AggregateOffer', priceCurrency: 'INR', lowPrice: 'REPLACE_ME', highPrice: 'REPLACE_ME',
    },
  }],
  ['Video', {
    '@type': 'VideoObject', '@id': '{{url}}#video', name: 'REPLACE_ME', description: 'REPLACE_ME', thumbnailUrl: 'REPLACE_ME', uploadDate: 'REPLACE_ME', embedUrl: 'REPLACE_ME',
  }],
  ['Event', {
    '@type': 'Event', '@id': '{{url}}#event', name: 'REPLACE_ME', startDate: 'REPLACE_ME', endDate: 'REPLACE_ME', eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode', location: { '@type': 'Place', name: 'REPLACE_ME', address: 'REPLACE_ME' }, organizer: { '@id': 'https://tata.cars/#organization' },
  }],
  ['Dealer (AutoDealer)', {
    '@type': 'AutoDealer',
    '@id': '{{url}}#dealer',
    name: 'REPLACE_ME',
    url: '{{url}}',
    telephone: 'REPLACE_ME',
    address: {
      '@type': 'PostalAddress', streetAddress: 'REPLACE_ME', addressLocality: 'REPLACE_ME', postalCode: 'REPLACE_ME', addressCountry: 'IN',
    },
  }],
  ['List of items (ItemList)', {
    '@type': 'ItemList', '@id': '{{url}}#list', itemListElement: [{ '@type': 'ListItem', position: 1, url: 'REPLACE_ME' }],
  }],
]);

/* ---- State ----------------------------------------------------------------------------------- */

/** Latest status from the server. */
let state = { session: null };

/* ---- Helpers --------------------------------------------------------------------------------- */

const $ = (sel) => document.querySelector(sel);

/** Creates an element; strings become text nodes (never HTML). */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v !== undefined && v !== null) el.setAttribute(k, v);
  });
  children.flat().forEach((c) => {
    if (c === null || c === undefined || c === false) return;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  });
  return el;
}

/** Calls the local server (on this computer, also when the page is opened from aem.live). */
async function api(path, body) {
  const options = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Author-Utility': '1' }, body: JSON.stringify(body) };
  let res;
  try {
    res = await fetch(SERVER + path, options);
  } catch {
    throw new Error(NO_SERVER);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

/** Runs an action with the button disabled; errors go to an alert box. */
async function busy(button, fn) {
  const buttons = button ? [button] : [];
  buttons.forEach((b) => { b.disabled = true; });
  document.body.classList.add('busy');
  try {
    return await fn();
  } catch (error) {
    // eslint-disable-next-line no-use-before-define
    showModal('Something went wrong', [h('p', { class: 'err' }, error.message)], [h('button', { value: 'close' }, 'Close')]);
    return null;
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
    document.body.classList.remove('busy');
  }
}

/** Opens the dialog with a title, body nodes and action buttons. */
function showModal(title, body, actions) {
  $('#modal-title').textContent = title;
  $('#modal-body').replaceChildren(...body);
  $('#modal-actions').replaceChildren(...actions);
  const dialog = $('#modal');
  if (!dialog.open) dialog.showModal();
}

const closeModal = () => $('#modal').close();

/** Lines of a textarea. */
const lines = (sel) => $(sel).value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** Pretty JSON text, or the raw text when it does not parse. */
function pretty(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text || '';
  }
}

/* ---- Status ---------------------------------------------------------------------------------- */

/** Draws the connection pills. */
function drawStatus() {
  const { aem, claude, session } = state;
  const pill = (ok, text, title) => h('span', { class: `pill ${ok ? 'ok' : 'bad'}`, title: title || '' }, text);
  $('#status').replaceChildren(
    pill(aem?.ok, aem?.ok ? `AEM: ${aem.user}` : 'AEM: not connected', aem?.error),
    pill(claude?.ok, claude?.ok ? `Claude: ${claude.model}` : 'Claude: not connected', claude?.error),
    pill(Boolean(session && !session.finished), session && !session.finished ? `Session ${session.id}` : 'No session'),
  );
  $('#backup-folder').textContent = state.backupFolder || '';
}

/** Loads the status from the server. */
async function refreshStatus(path = '/api/status', body = undefined) {
  state = await api(path, body);
  drawStatus();
  const out = [];
  if (!state.aem.ok) out.push(h('p', { class: 'err' }, `AEM: ${state.aem.error}`));
  if (!state.claude.ok) out.push(h('p', { class: 'warn' }, `Claude: ${state.claude.error}. ${state.claude.hint || ''}`));
  $('#start-out').replaceChildren(...out);
}

/* ---- Plans ----------------------------------------------------------------------------------- */

/** Shows a before/after value. */
function valueRow(name, before, after) {
  const isLd = name === 'json-ld';
  if (isLd) {
    return h(
      'div',
      {},
      h('details', {}, h('summary', {}, 'JSON-LD now'), h('pre', {}, pretty(before) || '(none)')),
      h('details', { open: true }, h('summary', {}, 'JSON-LD after the change'), h('pre', {}, pretty(after))),
    );
  }
  return h('table', {}, h('tr', {}, h('th', {}, name), h('td', {}, 'now: ', h('code', {}, before ?? '(empty)')), h('td', {}, 'new: ', h('code', {}, after ?? '(remove)'))));
}

/** One plan item. */
function drawItem(plan, item) {
  const box = h('div', { class: `item${item.errors.length ? ' has-errors' : ''}` }, h('h4', {}, item.page, item.dest ? ` → ${item.dest}` : ''));
  item.errors.forEach((e) => box.append(h('p', { class: 'err' }, `✖ ${e}`)));
  item.warnings.forEach((w) => box.append(h('p', { class: 'warn' }, `⚠ ${w}`)));
  if (item.noChange) box.append(h('p', { class: 'hint' }, 'No change needed.'));
  if (item.changes) {
    box.append(h('p', {}, `Schemas kept as they are: ${item.kept - item.changes.filter((c) => c.action !== 'added').length}. `, ...item.changes.map((c) => h('span', { class: c.action === 'added' ? 'ok' : 'warn' }, `${c.action}: ${c.type}${c.id ? ` (${c.id})` : ''}${c.props?.length ? ` [${c.props.join(', ')}]` : ''}. `))));
  }
  if (plan.kind === 'publish') box.append(h('p', {}, `Now: ${item.before.action || '?'} → ${item.action}`));
  if (plan.kind === 'move' && item.references?.length) {
    box.append(h('details', {}, h('summary', {}, `${item.references.length} page(s) link to it`), h('pre', {}, item.references.join('\n'))));
  }
  if (plan.kind === 'move' && item.children?.length) box.append(h('p', { class: 'hint' }, `Moves with ${item.children.length} child page(s).`));
  if (plan.kind === 'jsonld' || plan.kind === 'meta') {
    Object.keys(item.after).forEach((k) => box.append(valueRow(k, item.before[k], item.after[k])));
  }
  return box;
}

/* ---- Jobs (live progress) -------------------------------------------------------------------- */

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Starts a background job on the server and shows its log line by line in the dialog until it
 * ends. Resolves with the finished job (result, error, lines).
 */
async function runJob(title, path, body) {
  const { id } = await api(path, body);
  const list = h('ol', { class: 'log' });
  const closeBtn = h('button', { value: 'close', disabled: true }, 'Working…');
  showModal(title, [h('p', { class: 'hint' }, 'Each step is shown as it happens. Do not close this window.'), list], [closeBtn]);
  let job;
  let shown = 0;
  do {
    // eslint-disable-next-line no-await-in-loop
    await wait(800);
    // eslint-disable-next-line no-await-in-loop
    job = await api('/api/job', { id });
    job.lines.slice(shown).forEach((l) => list.append(h('li', { class: l.level }, l.text)));
    shown = job.lines.length;
    list.lastElementChild?.scrollIntoView({ block: 'nearest' });
  } while (!job.done);
  closeBtn.disabled = false;
  closeBtn.textContent = 'Close';
  return job;
}

/** Download link for a package saved on this computer. */
function downloadLink(file, label) {
  return h(
    'p',
    {},
    h('a', { href: `${SERVER}/api/download?file=${encodeURIComponent(file)}`, download: file, class: 'download' }, `⬇ Download ${label}`),
    h('br'),
    h('span', { class: 'hint' }, `Saved on this computer: tools/author-utility/backups/${state.session?.id}/${file}. It is not kept in AEM.`),
  );
}

/* ---- Report ---------------------------------------------------------------------------------- */

/** One line describing what an item changed. */
function changeText(plan, item) {
  if (plan.kind === 'publish') return `${item.before.action || '?'} → ${item.action}`;
  if (plan.kind === 'move') return `moved to ${item.dest}`;
  if (plan.kind === 'jsonld') {
    return (item.changes || []).filter((c) => c.action !== 'unchanged')
      .map((c) => `${c.action} ${c.type}${c.props?.length && c.action === 'updated' ? ` (${c.props.join(', ')})` : ''}`).join('; ');
  }
  return Object.keys(item.after).map((k) => `${k}: "${item.before[k] ?? ''}" → "${item.after[k]}"`).join('\n');
}

/** Full report of an applied plan, with the confirm and undo buttons. */
function drawReport(plan) {
  const byPage = new Map(plan.items.map((i) => [i.page, i]));
  const rows = plan.results.map((r) => {
    const item = byPage.get(r.page);
    return h(
      'tr',
      {},
      h('td', {}, r.page),
      h('td', { class: 'pre' }, r.status === 'done' ? changeText(plan, item) : ''),
      h('td', { class: (r.status === 'done' && 'ok') || (r.status === 'failed' && 'err') || 'hint' }, r.status, r.reason ? `: ${r.reason}` : ''),
      h('td', {}, r.entry ? `#${r.entry}` : ''),
    );
  });
  const done = plan.results.filter((r) => r.status === 'done').length;
  const failed = plan.results.filter((r) => r.status === 'failed').length;
  const box = h(
    'div',
    { class: 'report' },
    h('h3', {}, 'Report'),
    h('p', {}, `${done} page(s) changed, ${failed} failed, ${plan.results.length - done - failed} skipped.`),
    h('table', {}, h('tr', {}, h('th', {}, 'Page'), h('th', {}, 'What changed'), h('th', {}, 'Result'), h('th', {}, 'Change')), ...rows),
    h('p', { class: 'hint' }, 'Check the pages in Universal Editor or on stage. When everything is right, confirm below; if not, undo.'),
  );
  if (plan.status === 'applied' && done) {
    box.append(h(
      'div',
      { class: 'row' },
      // eslint-disable-next-line no-use-before-define
      ['jsonld', 'meta'].includes(plan.kind) && !plan.publishedBy && !plan.publishAsked ? h('button', {
        type: 'button',
        onclick: async () => {
          const job = await runJob('Publish the changed pages', '/api/plan/publish-results', { id: plan.id });
          if (job.result) {
            plan.publishedBy = job.result.id;
            // eslint-disable-next-line no-use-before-define
            drawPlan(plan);
            $('#plan-out').append(drawReport(job.result));
          }
          // eslint-disable-next-line no-use-before-define
          await drawJournal();
        },
      }, '⇪ Publish these pages now') : '',
      // eslint-disable-next-line no-use-before-define
      h('button', { type: 'button', class: 'primary', onclick: () => finishSession() }, '✔ Everything is good and correct: download the package'),
      h('button', {
        type: 'button',
        class: 'danger',
        onclick: async () => {
          const job = await runJob(`Undo: ${plan.title}`, '/api/plan/undo-all', { id: plan.id });
          plan.status = job.error ? plan.status : 'undone';
          // eslint-disable-next-line no-use-before-define
          drawPlan(plan);
          // eslint-disable-next-line no-use-before-define
          await drawJournal();
        },
      }, '↩ Something is wrong: undo these changes'),
    ));
  }
  if (plan.status === 'undone') box.append(h('p', { class: 'warn' }, 'These changes were undone (see Changes & backups).'));
  return box;
}

/** Draws a plan: the preview while pending, the report once applied. */
function drawPlan(plan) {
  const wrap = $('#plans');
  wrap.hidden = false;
  const head = h('div', {}, h('h3', {}, `${plan.title} `, h('span', { class: 'hint' }, `(${plan.id}, by ${plan.source}, ${plan.status})`)));
  if (plan.note) head.append(h('p', {}, plan.note));
  if (plan.unknown?.length) head.append(h('p', { class: 'warn' }, `Could not read: ${plan.unknown.join(', ')}`));
  const parts = [head];
  if (plan.status === 'pending') {
    head.append(h('p', {}, `${plan.ready} of ${plan.items.length} ready to apply. Nothing is saved until you press Apply.`));
    parts.push(h(
      'div',
      { class: 'row' },
      h('button', {
        type: 'button',
        class: 'primary',
        disabled: plan.ready === 0,
        // eslint-disable-next-line no-use-before-define
        onclick: () => confirmApply(plan),
      }, 'Apply…'),
      h('button', {
        type: 'button',
        onclick: async () => { await api('/api/plan/discard', { id: plan.id }); wrap.hidden = true; },
      }, 'Discard'),
    ));
  }
  if (plan.results) parts.push(drawReport(plan));
  parts.push(h('details', { open: plan.status === 'pending' }, h('summary', {}, 'Details of every page'), ...plan.items.map((i) => drawItem(plan, i))));
  $('#plan-out').replaceChildren(...parts);
  wrap.scrollIntoView({ behavior: 'smooth' });
}

/** The Apply dialog: optional package of the current state, then apply with live progress. */
function confirmApply(plan, memo = {}) {
  const publish = h('input', { type: 'checkbox', id: 'opt-publish', checked: Boolean(memo.publish) });
  const body = [
    h('p', {}, `${plan.ready} change(s) will be saved on AEM author.`),
    h('p', { class: 'hint' }, `Before each change: a full copy of the page is saved on this computer, and the change record (old and new values) in DAM ${state.session?.damFolder || '(start a session first)'}.`),
  ];
  if (plan.kind === 'jsonld' || plan.kind === 'meta') {
    body.push(h('label', { for: 'opt-publish' }, publish, ' Publish the changed pages after saving (or publish later from the report)'));
  }
  if (plan.kind === 'publish' || plan.kind === 'move') body.push(h('p', { class: 'warn' }, 'This changes the live (published) site.'));
  const pkgBtn = h('button', {
    type: 'button',
    onclick: async () => {
      const keep = publish.checked;
      const job = await runJob('Package of the current state', '/api/plan/package-before', { id: plan.id });
      // back to this dialog, with the download link and the same choices
      confirmApply(plan, { publish: keep, file: job.result?.file });
    },
  }, '⬇ Download current state first');
  const applyBtn = h('button', {
    type: 'button',
    class: 'primary',
    onclick: async () => {
      const wantPublish = publish.checked;
      const job = await runJob(`Applying: ${plan.title}`, '/api/plan/apply', { id: plan.id, publish: wantPublish });
      if (job.result) job.result.publishAsked = wantPublish;
      if (job.result) drawPlan(job.result);
      // eslint-disable-next-line no-use-before-define
      await drawJournal();
    },
  }, 'Apply now');
  if (memo.file) body.push(downloadLink(memo.file, 'the pages as they are now'));
  showModal(`Apply: ${plan.title}`, body, [pkgBtn, applyBtn, h('button', { value: 'cancel' }, 'Cancel')]);
}

/** Creates a plan from a server route and shows it. */
async function makePlan(button, path, body) {
  const plan = await busy(button, () => api(path, body));
  if (plan) drawPlan(plan);
}

/* ---- JSON-LD --------------------------------------------------------------------------------- */

/** Selected FAQ item paths per page, from the checkboxes. */
function faqSelection() {
  const picked = {};
  document.querySelectorAll('#ld-faq-out input[data-item]').forEach((box) => {
    const { page } = box.dataset;
    if (!picked[page]) picked[page] = [];
    if (box.checked) picked[page].push(box.dataset.item);
  });
  return picked;
}

/** Draws the accordion blocks found on each page, with checkboxes. */
function drawFaqs(pages) {
  const out = pages.map((p) => {
    const box = h('div', {}, h('h4', {}, p.page));
    if (!p.exists) box.append(h('p', { class: 'err' }, 'Page not found.'));
    else if (!p.blocks.length) box.append(h('p', { class: 'warn' }, 'No accordion questions with answers on this page.'));
    p.blocks.forEach((b) => {
      const items = b.items.map((i) => h('label', {}, h('input', {
        type: 'checkbox', checked: true, 'data-item': i.path, 'data-page': p.page,
      }), ` ${i.question}`));
      const all = h('input', {
        type: 'checkbox',
        checked: true,
        onchange: (e) => items.forEach((l) => { l.querySelector('input').checked = e.target.checked; }),
      });
      box.append(h('div', { class: 'faq-block' }, h('label', {}, all, h('strong', {}, ` Block ${b.block} (${b.items.length})`)), h('p', { class: 'hint' }, 'Untick blocks that are not real FAQs.'), ...items));
    });
    return box;
  });
  $('#ld-faq-out').replaceChildren(...out);
}

/** Schema options ticked on the JSON-LD tab. */
const ldParts = () => [...document.querySelectorAll('input[name="ld-part"]:checked')].map((b) => b.value);

/** Wires the JSON-LD tab. */
function initJsonLd() {
  const sync = () => {
    $('#ld-faq-box').hidden = !ldParts().includes('faq');
    $('#ld-schema-box').hidden = !ldParts().includes('schema');
  };
  document.querySelectorAll('input[name="ld-part"]').forEach((b) => b.addEventListener('change', sync));
  SCHEMA_TEMPLATES.forEach((v, k) => $('#ld-template').append(h('option', { value: k }, k)));
  $('#ld-template').addEventListener('change', (e) => {
    if (!e.target.value) return;
    const add = SCHEMA_TEMPLATES.get(e.target.value);
    let list = [];
    try {
      const now = JSON.parse($('#ld-schema').value || '[]');
      list = Array.isArray(now) ? now : [now];
    } catch {
      list = [];
    }
    $('#ld-schema').value = JSON.stringify(list.length ? [...list, add] : add, null, 2);
    e.target.value = '';
  });
  $('#ld-format').addEventListener('click', () => { $('#ld-schema').value = pretty($('#ld-schema').value); });
  $('#ld-find-faq').addEventListener('click', (e) => busy(e.target, async () => drawFaqs(await api('/api/faqs', { pages: lines('#ld-pages') }))));
  $('#ld-preview').addEventListener('click', (e) => {
    const parts = ldParts();
    if (!parts.length) {
      showModal('Choose a schema', [h('p', {}, 'Tick at least one schema to add (FAQ, Breadcrumb, WebPage or Any other schema).')], [h('button', { value: 'close' }, 'OK')]);
      return;
    }
    const body = { pages: lines('#ld-pages'), parts };
    if (parts.includes('schema')) body.schema = $('#ld-schema').value;
    if (parts.includes('faq') && document.querySelector('#ld-faq-out input[data-item]')) body.faqItems = faqSelection();
    makePlan(e.target, '/api/plan/jsonld', body);
  });
}

/* ---- Meta ------------------------------------------------------------------------------------ */

/** Wires the meta tab. */
function initMeta() {
  const count = (input, out, max) => {
    const update = () => { $(out).textContent = `${$(input).value.length} / ${max}`; };
    $(input).addEventListener('input', update);
    update();
  };
  count('#meta-title', '#meta-title-count', 60);
  count('#meta-desc', '#meta-desc-count', 160);
  $('#meta-load').addEventListener('click', (e) => busy(e.target, async () => {
    const info = await api('/api/page-info', { page: $('#meta-page').value });
    if (!info.exists) throw new Error('Page not found on author.');
    $('#meta-title').value = info.title;
    $('#meta-desc').value = info.description;
    $('#meta-title').dispatchEvent(new Event('input'));
    $('#meta-desc').dispatchEvent(new Event('input'));
  }));
  $('#meta-preview-one').addEventListener('click', (e) => makePlan(e.target, '/api/plan/meta', { rows: [{ page: $('#meta-page').value, title: $('#meta-title').value, description: $('#meta-desc').value }] }));
  $('#meta-file').addEventListener('change', (e) => busy(null, async () => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) throw new Error('The file is larger than 20 MB.');
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.onerror = () => reject(new Error('Could not read the file.'));
      reader.readAsDataURL(file);
    });
    try {
      const r = await api('/api/meta/import', { name: file.name, data });
      $('#meta-bulk').value = r.rows.map((row) => [row.page, row.title, row.description].join('\t')).join('\n');
      $('#meta-file-out').replaceChildren(
        h('p', { class: r.rows.length ? 'ok' : 'err' }, `Read ${r.rows.length} row(s) from ${file.name}. Check them below, then press Preview.`),
        ...r.skipped.map((s) => h('p', { class: 'warn' }, `Skipped: ${s}`)),
      );
    } finally {
      e.target.value = '';
    }
  }));
  $('#meta-preview-bulk').addEventListener('click', (e) => {
    const rows = lines('#meta-bulk').map((l) => l.split(l.includes('\t') ? '\t' : '|').map((c) => c.trim()))
      .filter((c) => !/^(page|url)$/i.test(c[0]))
      .map(([page, title, description]) => ({ page, title, description }));
    makePlan(e.target, '/api/plan/meta', { rows });
  });
}

/* ---- Move, publish, info --------------------------------------------------------------------- */

/** Wires the page path, publish and info tabs. */
function initOthers() {
  $('#move-preview').addEventListener('click', (e) => {
    const moves = lines('#move-list').map((l) => l.split(/\s+/)).map(([from, to]) => ({ from, to }));
    makePlan(e.target, '/api/plan/move', { moves });
  });
  document.querySelectorAll('[data-pub]').forEach((b) => b.addEventListener('click', (e) => makePlan(e.target, '/api/plan/publish', { pages: lines('#pub-pages'), action: b.dataset.pub })));
  $('#info-go').addEventListener('click', (e) => busy(e.target, async () => {
    const info = await api('/api/page-info', { page: $('#info-page').value });
    if (!info.exists) {
      $('#info-out').replaceChildren(h('p', { class: 'err' }, 'Page not found on author.'));
      return;
    }
    const v = info.jsonld.validation;
    $('#info-out').replaceChildren(
      h('table', {}, ...[
        ['Author path', info.path], ['Live URL', info.liveUrl], ['Stage URL', info.stageUrl], ['Title', info.title], ['Description', info.description],
        ['H1', info.h1.join(' | ') || '(none found in content)'], ['Publish state', `${info.replication.action}${info.replication.pendingEdits ? ' (edited after last publish)' : ''}`],
        ['Last modified', `${info.replication.modified} by ${info.replication.modifiedBy}`], ['Child pages', String(info.children.length)],
        ['JSON-LD schemas', info.jsonld.schemas.map((s) => s.type).join(', ') || '(none)'],
        ['JSON-LD check', v.ok ? 'valid' : v.errors.join(' ')], ['FAQ blocks found', String(info.faqBlocks.length)],
      ].map(([k, val]) => h('tr', {}, h('th', {}, k), h('td', {}, val)))),
      ...v.warnings.map((w) => h('p', { class: 'warn' }, `⚠ ${w}`)),
      h('details', {}, h('summary', {}, 'JSON-LD'), h('pre', {}, pretty(info.jsonld.text) || '(none)')),
    );
  }));
  $('#stage-go').addEventListener('click', (e) => busy(e.target, async () => {
    const r = await api('/api/stage-check', { page: $('#info-page').value });
    $('#info-out').replaceChildren(h('h3', {}, `Stage: ${r.url}`), h('pre', {}, JSON.stringify(r, null, 2)));
  }));
  $('#sitemap-go').addEventListener('click', (e) => busy(e.target, async () => {
    const r = await api('/api/sitemap', { prefix: $('#sitemap-prefix').value });
    $('#info-out').replaceChildren(
      h('p', {}, `${r.matching} of ${r.total} sitemap URLs start with the prefix.`),
      h('table', {}, ...r.rows.map((row) => h('tr', {}, h('td', {}, row.url), h('td', { class: row.status === 200 ? 'ok' : 'err' }, String(row.status), row.location ? ` → ${row.location}` : '')))),
    );
  }));
}

/* ---- Claude ---------------------------------------------------------------------------------- */

/** What Claude should know about the screen: the tab and the pages typed on it. */
function screenContext() {
  const tab = document.querySelector('[data-tab][aria-selected="true"]')?.textContent.trim() || '';
  const fields = new Map([['JSON-LD', '#ld-pages'], ['Meta tags', '#meta-bulk'], ['Page path', '#move-list'], ['Publish / unpublish', '#pub-pages'], ['Page info & checks', '#info-page']]);
  const field = fields.get(tab);
  const typed = field ? $(field).value.trim().slice(0, 4000) : '';
  return `[The author is on the "${tab}" tab.${typed ? ` Pages/rows typed there:\n${typed}` : ''}]\n\n`;
}

/** Wires the Claude side panel (on every tab). */
function initClaude() {
  const log = $('#chat-log');
  const toggle = (open) => {
    $('#claude-panel').hidden = !open;
    document.body.classList.toggle('with-claude', open);
    $('#claude-toggle').setAttribute('aria-expanded', String(open));
    if (open) $('#chat-input').focus();
  };
  $('#claude-toggle').addEventListener('click', () => toggle($('#claude-panel').hidden));
  $('#claude-close').addEventListener('click', () => toggle(false));
  const say = (who, text, extra = []) => {
    log.append(h('div', { class: `msg ${who}` }, text, ...extra));
    log.scrollTop = log.scrollHeight;
  };
  $('#chat-send').addEventListener('click', (e) => busy(e.target, async () => {
    const text = $('#chat-input').value.trim();
    if (!text) return;
    if (!state.claude?.ok) throw new Error('Claude is not connected: paste a Claude API key on the Start tab first.');
    say('user', text);
    $('#chat-input').value = '';
    say('bot', 'Working…');
    const r = await api('/api/chat', { text: screenContext() + text });
    log.lastElementChild.remove();
    const buttons = r.plans.map((id) => h('button', {
      type: 'button',
      onclick: async () => drawPlan((await api('/api/plans')).find((p) => p.id === id)),
    }, `Review plan ${id}`));
    say('bot', r.text || '(no text)', buttons.length ? [h('div', { class: 'row' }, ...buttons)] : []);
    if (r.plans.length) drawPlan((await api('/api/plans')).find((p) => p.id === r.plans[r.plans.length - 1]));
  }));
  $('#chat-reset').addEventListener('click', async () => { await api('/api/chat/reset', {}); log.replaceChildren(); });
}

/* ---- Changes & finish ------------------------------------------------------------------------ */

/** Draws the session journal with undo buttons. */
async function drawJournal() {
  const session = await api('/api/session');
  state.session = session;
  drawStatus();
  if (!session) {
    $('#journal-out').replaceChildren(h('p', { class: 'hint' }, 'No session yet. Start one on the Start tab.'));
    return;
  }
  const rows = session.entries.map((e) => h(
    'tr',
    {},
    h('td', {}, `#${e.n}`),
    h('td', {}, e.kind, e.note ? ` (${e.note})` : ''),
    h('td', {}, e.target),
    h('td', { class: (e.status === 'done' && 'ok') || 'err' }, e.status, e.error ? `: ${e.error}` : '', e.undoneBy ? ` (undone by #${e.undoneBy})` : ''),
    h('td', {}, ['done', 'unconfirmed'].includes(e.status) && !e.undoneBy && !session.finished ? h('button', {
      type: 'button',
      onclick: async () => { await runJob(`Undo change #${e.n}`, '/api/undo', { n: e.n }); await drawJournal(); },
    }, 'Undo') : ''),
  ));
  $('#journal-out').replaceChildren(
    h('p', {}, `Session ${session.id} by ${session.user}. Backups: this machine (tools/author-utility/backups/${session.id}) and DAM ${session.damFolder}.`),
    rows.length ? h('table', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Change'), h('th', {}, 'Target'), h('th', {}, 'Status'), h('th', {})), ...rows) : h('p', { class: 'hint' }, 'No changes yet.'),
  );
  const history = await api('/api/history');
  $('#history-out').replaceChildren(h('table', {}, ...history.map((s) => h('tr', {}, h('td', {}, s.id), h('td', {}, `${s.changes} change(s)`), h('td', {}, s.finished ? `finished ${s.finished}` : 'open')))));
}

/** Final step: builds the package of every changed page, saves it on this computer (not in
 * AEM), offers the download, then closes the session. */
async function finishSession() {
  const job = await runJob('Final package', '/api/finish/package', {});
  if (!job.result) return;
  const { file } = job.result;
  const closeBtn = h('button', {
    type: 'button',
    class: 'primary',
    disabled: true,
    onclick: (ev) => busy(ev.target, async () => { await api('/api/finish/close', { file }); closeModal(); await drawJournal(); }),
  }, 'I have the package: close the session');
  const link = downloadLink(file, 'the package of all changed pages');
  link.querySelector('a').addEventListener('click', () => { closeBtn.disabled = false; });
  showModal('Everything is good: download the package', [
    h('p', {}, 'This package holds every page changed in this session, as it is now. It is saved on this computer and was removed from AEM; DAM keeps only the small change records.'),
    link,
  ], [closeBtn, h('button', { value: 'cancel' }, 'Not yet')]);
}

/** Wires the finish button. */
function initFinish() {
  $('#finish').addEventListener('click', () => busy(null, finishSession));
}

/* ---- Block ----------------------------------------------------------------------------------- */

/** Tab switching. */
function initTabs() {
  document.querySelectorAll('[data-tab]').forEach((tab) => tab.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
    document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.id !== `tab-${tab.dataset.tab}`; });
    if (tab.dataset.tab === 'changes') busy(null, drawJournal);
  }));
}

// links to the server (sample files) go to this computer too
document.querySelectorAll('a[href^="/api/"]').forEach((link) => { link.href = SERVER + link.getAttribute('href'); });
initTabs();
initJsonLd();
initMeta();
initOthers();
initClaude();
initFinish();
$('#reload-token').addEventListener('click', (e) => busy(e.target, () => refreshStatus('/api/token/reload', {})));
[['#save-token', '#aem-token', 'AEM_LOCAL_TOKEN', 'aem'], ['#save-key', '#claude-key', 'ANTHROPIC_API_KEY', 'claude']].forEach(([btn, input, name, part]) => {
  $(btn).addEventListener('click', (e) => busy(e.target, async () => {
    await refreshStatus('/api/secret', { name, value: $(input).value });
    $(input).value = '';
    const ok = state[part]?.ok;
    $('#start-out').prepend(h('p', { class: ok ? 'ok' : 'err' }, ok ? 'Saved and connected.' : 'Saved, but the connection still fails (see below).'));
  }));
});
$('#check-again').addEventListener('click', (e) => busy(e.target, () => refreshStatus()));
$('#start-session').addEventListener('click', (e) => busy(e.target, async () => {
  await api('/api/session/start', {});
  await refreshStatus();
  $('#start-out').append(h('p', { class: 'ok' }, `Session ${state.session.id} started. Backups go to ${state.session.damFolder}.`));
}));
busy(null, () => refreshStatus());
