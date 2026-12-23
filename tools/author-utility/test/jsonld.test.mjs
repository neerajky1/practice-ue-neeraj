/* eslint-disable no-console */
import assert from 'node:assert/strict';
import * as ld from '../lib/jsonld.mjs';

const url = 'https://tata.cars/en-in/x';
const cur = JSON.stringify({
  '@context': 'https://schema.org',
  '@graph': [{
    '@type': 'WebPage', '@id': `${url}#webpage`, url, name: 'A',
  }, { '@type': 'BreadcrumbList', '@id': `${url}#breadcrumb`, itemListElement: [] }, { '@type': 'Organization', '@id': 'https://tata.cars/#org', name: 'TM' }],
});
// 1 add FAQ keeps all 3
const faq = ld.faqNode(url, [{ question: 'Q1', answer: 'A1' }]);
const m = ld.mergeJsonLd(cur, [faq]); assert.equal(m.json['@graph'].length, 4); assert.deepEqual(m.changes.map((c) => c.action), ['added']);
// 2 update FAQ again replaces, still 4
const faq2 = ld.faqNode(url, [{ question: 'Q1', answer: 'A1' }, { question: 'Q2', answer: 'A2' }]);
const m2 = ld.mergeJsonLd(m.text, [faq2]); assert.equal(m2.json['@graph'].length, 4); assert.equal(m2.changes[0].action, 'updated'); assert.equal(m2.json['@graph'][3].mainEntity.length, 2);
// 3 author pastes WHOLE graph with only one node -> others kept
const m3 = ld.mergeJsonLd(cur, ld.toNodes(JSON.stringify({ '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage', name: 'B', url }] })));
assert.equal(m3.json['@graph'].length, 3); assert.equal(m3.json['@graph'][0].name, 'B'); assert.equal(m3.json['@graph'][0]['@id'], `${url}#webpage`);
// 4 no existing
const m4 = ld.mergeJsonLd('', [faq]); assert.equal(m4.json['@graph'].length, 1);
// 5 single object existing (no graph) normalised
const m5 = ld.mergeJsonLd(JSON.stringify({ '@context': 'https://schema.org', '@type': 'WebPage', url }), [faq]); assert.equal(m5.json['@graph'].length, 2);
// 6 ambiguous
const amb = JSON.stringify({ '@graph': [{ '@type': 'Question', name: 'a' }, { '@type': 'Question', name: 'b' }] });
assert.throws(() => ld.mergeJsonLd(amb, [{ '@type': 'Question', name: 'c' }]), /already has 2/);
// 7 invalid existing JSON -> throws (no overwrite)
assert.throws(() => ld.mergeJsonLd('{bad', [faq]), /not valid JSON/);
// 8 validation
let v = ld.validateJsonLd(m2.json, url); assert.ok(v.ok, JSON.stringify(v));
v = ld.validateJsonLd(ld.mergeJsonLd(cur, [{ '@type': 'WebSite', url: 'https://stagenew.tata.cars/en-in/x' }]).json, url); assert.ok(!v.ok);
v = ld.validateJsonLd(ld.mergeJsonLd(cur, [{ '@type': 'FAQPage', mainEntity: [] }]).json, url); assert.ok(!v.ok);
// 9 template tokens with quotes stay valid JSON
const t = ld.fillTemplate({ '@type': 'WebPage', name: '{{title}}', url: '{{url}}' }, {
  url, title: 'He said "hi" & <b>', description: '', path: '', sitePath: '',
});
assert.equal(t.name, 'He said "hi" & <b>'); assert.throws(() => ld.fillTemplate({ a: '{{nope}}' }, { url }), /Unknown placeholder/);
// 10 html to text
assert.equal(ld.htmlToText('<p>A &amp; B&nbsp;C</p><p>D\u2028E</p>'), 'A & B C\nD E');
// 11 faq blocks
const tree = { root: { acc: { x: { model: 'accordion-item', title: 'Q?', text: '<p>Ans</p>' }, y: { model: 'accordion-v2-item', title: 'Cat', level: '1' } } } };
const b = ld.findFaqBlocks(tree); assert.equal(b.length, 1); assert.equal(b[0].items[0].path, 'jcr:content/root/acc/x');
console.log('ALL JSON-LD TESTS PASSED');
const cp = JSON.stringify({
  '@graph': [{
    '@type': 'ContactPage', '@id': `${url}#webpage`, url, description: 'D', breadcrumb: { '@id': `${url}#breadcrumb` },
  }],
});
const mc = ld.mergeJsonLd(cp, [{ '@type': 'ContactPage', '@id': `${url}#webpage`, name: 'N' }]);
assert.equal(mc.json['@graph'][0].url, url); assert.equal(mc.json['@graph'][0].description, 'D'); assert.deepEqual(mc.changes[0].props, ['name']);
const mt = ld.mergeJsonLd(cp, [{ '@type': 'WebPage', '@id': `${url}#webpage` }]); assert.ok(mt.changes[0].typeChange);
const same = ld.mergeJsonLd(cp, [{ '@type': 'ContactPage', '@id': `${url}#webpage`, url }]); assert.equal(same.changes[0].action, 'unchanged'); assert.equal(same.text, JSON.stringify({ '@context': 'https://schema.org', '@graph': JSON.parse(cp)['@graph'] }));
console.log('PROPERTY-MERGE TESTS PASSED');

// one breadcrumb / one FAQ per page: an existing one under another @id is updated, never doubled
const oldCrumb = JSON.stringify({ '@context': 'https://schema.org', '@graph': [{ '@type': 'BreadcrumbList', '@id': 'https://tata.cars/en-in/about-us#bc', itemListElement: [1] }, { '@type': 'Product', '@id': 'https://tata.cars/x#p' }] });
const bc = ld.mergeJsonLd(oldCrumb, [{ '@type': 'BreadcrumbList', '@id': 'https://tata.cars/en-in/about-us#breadcrumb', itemListElement: [1, 2] }]);
assert.equal(bc.json['@graph'].length, 2);
assert.equal(bc.json['@graph'][0]['@id'], 'https://tata.cars/en-in/about-us#bc');
assert.deepEqual(bc.json['@graph'][0].itemListElement, [1, 2]);
assert.deepEqual(bc.changes[0].props, ['itemListElement']);
// other types with a different @id are still added (two products on one page is fine)
const p2 = ld.mergeJsonLd(oldCrumb, [{ '@type': 'Product', '@id': 'https://tata.cars/x#p2' }]);
assert.equal(p2.json['@graph'].length, 3);
console.log('ONE-PER-PAGE TESTS PASSED');
