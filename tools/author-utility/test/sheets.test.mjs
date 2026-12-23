/* eslint-disable no-console */
import assert from 'node:assert/strict';
import {
  readXlsx, sampleXlsx, readCsv, sampleCsv, readPdf, toMetaRows, readMetaFile,
} from '../lib/sheets.mjs';

/** A one-page PDF with text drawn at the given positions (no compression). */
function makePdf(texts) {
  const stream = texts.map(([x, y, t]) => `BT /F1 9 Tf ${x} ${y} Td (${t.replace(/[()\\]/g, '\\$&')}) Tj ET`).join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

// 1. sample xlsx round trip
const sampleTable = readXlsx(sampleXlsx());
assert.equal(sampleTable.length, 4);
assert.equal(sampleTable[1][0], '/en-in/investors/contacts');
assert.equal(sampleTable[2][2], '');
const fromSample = toMetaRows(sampleTable);
assert.equal(fromSample.rows.length, 0);
assert.equal(fromSample.skipped.length, 3);

// 2. csv: BOM, quotes, comma and newline inside a field, semicolon file
const csv = toMetaRows(readCsv('\uFEFFPage path,Title,Description\r\n/en-in/a,"Title, with comma","Line one\nline ""two"""\r\n,No page,x\r\n'));
assert.deepEqual(csv.rows[0], {
  page: '/en-in/a', title: 'Title, with comma', description: 'Line one line "two"', line: 2,
});
assert.equal(csv.skipped.length, 1);
assert.equal(toMetaRows(readCsv('page;title;description\n/en-in/b;T;D\n')).rows[0].description, 'D');
assert.equal(readCsv(sampleCsv()).length, 4);
assert.equal(toMetaRows(readCsv(sampleCsv())).skipped.length, 3);

// 3. pdf table with a wrapped description and a wrapped long address
const pdf = makePdf([
  [40, 560, 'Page path'], [300, 560, 'Title'], [520, 560, 'Description'],
  [40, 540, '/en-in/investors/contacts'], [300, 540, 'Contact | Tata Motors'], [520, 540, 'First part of the'],
  [520, 530, 'description wraps here.'],
  [40, 510, '/en-in/investors/financial-information/'], [300, 510, 'Quarterly results'], [520, 510, 'Q text'],
  [40, 500, 'quarterly-results'],
]);
const fromPdf = toMetaRows(await readPdf(pdf));
assert.equal(fromPdf.rows.length, 2, JSON.stringify(fromPdf));
assert.equal(fromPdf.rows[0].description, 'First part of the description wraps here.');
assert.equal(fromPdf.rows[1].page, '/en-in/investors/financial-information/quarterly-results');
assert.equal(fromPdf.rows[1].title, 'Quarterly results');

// 4. wrong types
await assert.rejects(readMetaFile('a.xls', Buffer.from('x')), /xlsx/);
await assert.rejects(readMetaFile('a.docx', Buffer.from('x')), /Excel/);
await assert.rejects(readPdf(makePdf([[40, 560, 'no table']])), /headers/);
console.log('ALL SHEET TESTS PASSED');
