/*
 * Reads the bulk meta file an author uploads: Excel (.xlsx), CSV or PDF, with the columns
 *   page path | title | description
 * (a first header row is skipped). Excel and CSV are read without libraries (an .xlsx is a zip of
 * XML files); a PDF is read with Mozilla pdf.js, using the x position of the Title and Description
 * headers to split the columns. Also writes the sample files authors can download.
 */
import { inflateRawSync, crc32 } from 'node:zlib';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/* ---- Constants ------------------------------------------------------------------------------- */

const MAX_ROWS = 200;
const XML_ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
// sample rows are refused, so the sample file cannot change real pages by accident
const EXAMPLE = /EXAMPLE:/;
const HEADER_CELL = /^(?:page|page path|path|url|page url)$/i;
const SAMPLE = [
  ['Page path', 'Title', 'Description'],
  ['/en-in/investors/contacts', 'EXAMPLE: your new title', 'EXAMPLE: your new description. Replace every EXAMPLE row before uploading.'],
  ['https://stagenew.tata.cars/en-in/investors/esop', 'EXAMPLE: only the title changes (description cell empty)', ''],
  ['/en-in/investors/disclaimer', '', 'EXAMPLE: only the description changes (title cell empty)'],
];

/* ---- Logic: zip ------------------------------------------------------------------------------ */

/** Files of a zip archive (name -> Buffer), for .xlsx. */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('This is not an .xlsx file (save it from Excel as .xlsx).');
  const files = new Map();
  let p = buf.readUInt32LE(eocd + 16);
  const count = buf.readUInt16LE(eocd + 10);
  for (let n = 0; n < count; n += 1) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const local = buf.readUInt32LE(p + 42);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    files.set(name, method === 8 ? inflateRawSync(data) : data);
    p += 46 + skip;
  }
  return files;
}

/** A zip archive (stored, no compression) from name -> text, for the sample .xlsx. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  entries.forEach(([name, text]) => {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(head, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += head.length + nameBuf.length + data.length;
  });
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

/* ---- Logic: xlsx ----------------------------------------------------------------------------- */

/** Decodes XML text. */
const xmlText = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return XML_ENTITIES.get(e) ?? m;
});

/** Joined text of every <t> element in a piece of XML. */
const textsOf = (xml) => [...xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => xmlText(m[1])).join('');

/** Column index of a cell reference (A1 -> 0, C7 -> 2). */
function columnOf(ref) {
  const letters = ref.replace(/\d/g, '');
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Path of the first worksheet of a workbook. */
function firstSheet(files) {
  const workbook = files.get('xl/workbook.xml')?.toString('utf8') || '';
  const rels = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8') || '';
  const rid = (workbook.match(/<sheet\b[^>]*\br:id="([^"]+)"/) || [])[1];
  const rel = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((r) => r.includes(`Id="${rid}"`));
  const target = (rel?.match(/Target="([^"]+)"/) || [])[1];
  if (target) return target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  return 'xl/worksheets/sheet1.xml';
}

/** Rows (arrays of cell text) of the first sheet of an .xlsx file. */
export function readXlsx(buf) {
  const files = unzip(buf);
  const shared = [...(files.get('xl/sharedStrings.xml')?.toString('utf8') || '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textsOf(m[1]));
  const sheet = files.get(firstSheet(files))?.toString('utf8');
  if (!sheet) throw new Error('The Excel file has no sheet.');
  return [...sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((row) => {
    const cells = [];
    [...row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].forEach(([, attrs, body = '']) => {
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1];
      const type = (attrs.match(/\bt="(\w+)"/) || [])[1];
      const value = (body.match(/<v>([^<]*)<\/v>/) || [])[1];
      let text = '';
      if (type === 's') text = shared[Number(value)] ?? '';
      else if (type === 'inlineStr') text = textsOf(body);
      else if (value !== undefined) text = xmlText(value);
      cells[ref ? columnOf(ref) : cells.length] = text;
    });
    return Array.from(cells, (c) => c ?? '');
  });
}

/** Sample .xlsx with the three columns. */
export function sampleXlsx() {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const rows = SAMPLE.map((r, i) => `<row r="${i + 1}">${r.map((v, c) => `<c r="${'ABC'[c]}${i + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`).join('')}</row>`).join('');
  return zip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Meta tags" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="55" customWidth="1"/><col min="2" max="2" width="60" customWidth="1"/><col min="3" max="3" width="90" customWidth="1"/></cols><sheetData>${rows}</sheetData></worksheet>`],
  ]);
}

/* ---- Logic: csv ------------------------------------------------------------------------------ */

/** Rows of a CSV text (quoted fields, comma, semicolon or tab, chosen from the first line). */
export function readCsv(text) {
  const src = text.replace(/^\uFEFF/, '');
  const first = src.split(/\r?\n/, 1)[0];
  const delimiter = [',', ';', '\t'].map((d) => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Sample CSV with the three columns (UTF-8 with BOM so Excel shows it correctly). */
export const sampleCsv = () => `\uFEFF${SAMPLE.map((r) => r.map((v) => `"${v.replace(/"/g, '""')}"`).join(',')).join('\r\n')}\r\n`;

/* ---- Logic: pdf ------------------------------------------------------------------------------ */

/** Text items of every page of a PDF with their position, top to bottom. */
async function pdfLines(buf) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const require = createRequire(import.meta.url);
  pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
  const options = { data: new Uint8Array(buf), isEvalSupported: false, verbosity: 0 };
  const doc = await pdfjs.getDocument(options).promise;
  const lines = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const page = await doc.getPage(n);
    const { items } = await page.getTextContent();
    const byY = new Map();
    items.filter((it) => it.str.trim()).forEach((it) => {
      const y = Math.round(it.transform[5] / 3) * 3;
      if (!byY.has(y)) byY.set(y, []);
      byY.get(y).push({ x: it.transform[4], text: it.str });
    });
    [...byY.entries()].sort((a, b) => b[0] - a[0])
      .forEach(([, list]) => lines.push(list.sort((a, b) => a.x - b.x)));
  }
  await doc.destroy();
  return lines;
}

/** Whether a cell starts a page address. */
const looksLikePage = (s) => /^(?:\/|https?:\/\/)/i.test(s.trim());

/** Rows of a PDF table: columns split at the x of the Title and Description headers. */
export async function readPdf(buf) {
  const lines = await pdfLines(buf);
  const headerAt = lines.findIndex((l) => l.some((i) => /^title$/i.test(i.text.trim())) && l.some((i) => /^description$/i.test(i.text.trim())));
  if (headerAt < 0) throw new Error('The PDF needs a table with the headers Page path, Title and Description.');
  const titleX = lines[headerAt].find((i) => /^title$/i.test(i.text.trim())).x - 4;
  const descX = lines[headerAt].find((i) => /^description$/i.test(i.text.trim())).x - 4;
  const rows = [];
  lines.slice(headerAt + 1).forEach((line) => {
    const cols = ['', '', ''];
    line.forEach((i) => {
      let c = 2;
      if (i.x < titleX) c = 0;
      else if (i.x < descX) c = 1;
      cols[c] = cols[c] ? `${cols[c]} ${i.text.trim()}` : i.text.trim();
    });
    if (looksLikePage(cols[0]) || !rows.length) {
      rows.push(cols);
      return;
    }
    // a wrapped line of the row above: an address wraps without a space, text with one
    const last = rows[rows.length - 1];
    last[0] += cols[0];
    [1, 2].forEach((c) => { if (cols[c]) last[c] = last[c] ? `${last[c]} ${cols[c]}` : cols[c]; });
  });
  return [['Page path', 'Title', 'Description'], ...rows];
}

/* ---- Logic: rows ----------------------------------------------------------------------------- */

/** Meta rows from a table: first column page, then title, then description; header row skipped. */
export function toMetaRows(table) {
  const rows = [];
  const skipped = [];
  table.forEach((cells, i) => {
    const [page = '', title = '', description = ''] = cells.map((c) => String(c ?? '').replace(/\s+/g, ' ').trim());
    if (i === 0 && HEADER_CELL.test(page)) return;
    if (!page && !title && !description) return;
    if (!page) skipped.push(`Row ${i + 1}: no page path`);
    else if (EXAMPLE.test(title) || EXAMPLE.test(description)) skipped.push(`Row ${i + 1}: still has the sample text EXAMPLE:`);
    else {
      rows.push({
        page, title, description, line: i + 1,
      });
    }
  });
  if (rows.length > MAX_ROWS) throw new Error(`The file has ${rows.length} rows; at most ${MAX_ROWS} at a time.`);
  return { rows, skipped };
}

/** Reads an uploaded file by its extension into meta rows. */
export async function readMetaFile(name, buf) {
  const ext = (String(name).toLowerCase().match(/\.(\w+)$/) || [])[1];
  let table;
  if (ext === 'xlsx') table = readXlsx(buf);
  else if (ext === 'csv' || ext === 'txt') table = readCsv(buf.toString('utf8'));
  else if (ext === 'pdf') table = await readPdf(buf);
  else if (ext === 'xls') throw new Error('Old .xls files are not supported: in Excel use Save As > Excel Workbook (.xlsx), or CSV.');
  else throw new Error('Use an Excel (.xlsx), CSV or PDF file.');
  return { format: ext, ...toMetaRows(table) };
}
