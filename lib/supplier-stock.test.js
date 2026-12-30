'use strict';
const test = require('node:test');
const assert = require('node:assert');
const S = require('./supplier-stock');

const limestone = { sku: 'EC6634', title: 'Smart Tile (Dryback) - Limestone', status: 'ACTIVE', sqftPerBox: 36 };
const said = 'Current stock of Dryback Limestone is 6400sf.';
const count = (o = {}) => ({ sku: 'EC6634', quantity: 6400, unit: 'sqft', kind: 'total', warehouse: 'not said', quote: said, ...o });
const judge = (c, o = {}) => S.judgeCount(c, { text: said, product: limestone, ...o });

test('the Limestone email: 6400 sq ft at 36 a box is 177 full boxes in Richmond', () => {
  assert.deepStrictEqual(judge(count()), { ok: true, boxes: 177, sqft: 6372, warehouse: 'vancouver' });
});

test('only their own words count, not the signature or the quoted thread', () => {
  const body = `${said}\n\nWarm regards,\n\nShania\n\nTel: 604.276.0833\nFrom: Olivia Chen <olivia@unifloor.ca>\nDate: Tuesday, December 29, 2026\nwe have 900 boxes`;
  assert.strictEqual(S.newText(body), said);
  assert.strictEqual(S.newText('Yes we have 4 boxes\nFrom: x\nSent: Monday\nold'), 'Yes we have 4 boxes');
});

test('"yes we have 4 boxes" for an order of 4 never becomes the stock count', () => {
  const quote = 'yes we have 4 boxes';
  assert.match(judge(count({ quantity: 4, unit: 'box', kind: 'enough_for_order', quote }), { text: quote }).why, /not a total/);
});

test('a number or a sentence that is not in the email is refused', () => {
  assert.match(judge(count({ quote: 'Current stock is 6400sf in Calgary.' })).why, /not in the email/);
  assert.match(judge(count({ quantity: 64000 })).why, /not in the quoted/);
  assert.match(judge(count({ quantity: 400 })).why, /not in the quoted/);
});

test('no unit, wrong unit, no product, draft product, no box size, silly size: nothing changes', () => {
  const quote = 'we have 6400 of those';
  assert.match(judge(count({ quote }), { text: quote }).why, /square feet or boxes/);
  assert.match(judge(count({ unit: 'box' })).why, /square feet or boxes/);
  assert.match(judge(count(), { product: undefined }).why, /no product/);
  assert.match(judge(count(), { product: { ...limestone, status: 'DRAFT' } }).why, /not on sale/);
  assert.match(judge(count(), { product: { ...limestone, sqftPerBox: null } }).why, /per box/);
  assert.match(judge(count(), { product: { ...limestone, sqftPerBox: 1 } }).why, /too many/);
  assert.match(judge(count({ quantity: 20, quote: '20 sf left' }), { text: '20 sf left' }).why, /less than one box/);
});

test('the ways they write numbers', () => {
  assert.deepStrictEqual(S.numbersIn('We have 5.5k sft for Limestone LVP (5.0mm)'), [5500, 5]);
  assert.deepStrictEqual(S.numbersIn('6,400 sf'), [6400]);
  assert.deepStrictEqual(S.numbersIn('6400sf'), [6400]);
  assert.deepStrictEqual(S.numbersIn('40 kg'), [40]);
  const q = 'We have 5.5k sft for Limestone LVP (5.0mm)';
  assert.strictEqual(judge(count({ quantity: 5500, quote: q }), { text: q, product: { ...limestone, sqftPerBox: 20 } }).boxes, 275);
  assert.strictEqual(judge(count({ quantity: 40, unit: 'box', quote: '40 ctn' }), { text: '40 ctn' }).boxes, 40);
});

test('a real count clears the Calgary placeholder and leaves our own shelves alone', () => {
  const levels = [{ location: 'Sechelt Warehouse', locationId: 's', available: 12 }, { location: 'Calgary Warehouse', locationId: 'c', available: 2000 }, { location: 'Vancouver Warehouse', locationId: 'v', available: 2000 }];
  assert.deepStrictEqual(S.planWrites([{ boxes: 177, warehouse: 'vancouver' }], levels).writes,
    [{ location: 'Vancouver Warehouse', locationId: 'v', from: 2000, to: 177 }, { location: 'Calgary Warehouse', locationId: 'c', from: 2000, to: 0 }]);
  assert.deepStrictEqual(S.planWrites([{ boxes: 177, warehouse: 'vancouver' }, { boxes: 30, warehouse: 'calgary' }], levels).writes.map((w) => w.to), [177, 30]);
});

test('already right: no write. Not stocked there: said, not created', () => {
  assert.deepStrictEqual(S.planWrites([{ boxes: 177, warehouse: 'vancouver' }], [{ location: 'Vancouver Warehouse', locationId: 'v', available: 177 }]), { writes: [], missing: [] });
  assert.deepStrictEqual(S.planWrites([{ boxes: 177, warehouse: 'vancouver' }], []).missing, ['Vancouver Warehouse']);
});

test('two different counts for one warehouse is a conflict', () => {
  assert.strictEqual(S.conflicting([{ boxes: 10, warehouse: 'vancouver' }, { boxes: 12, warehouse: 'vancouver' }]), true);
  assert.strictEqual(S.conflicting([{ boxes: 10, warehouse: 'vancouver' }, { boxes: 12, warehouse: 'calgary' }]), false);
});

test('only unifloor.ca senders', () => {
  assert.strictEqual(S.supplierFrom('info@unifloor.ca').key, 'unifloor');
  assert.strictEqual(S.supplierFrom('info@unifloor.ca.evil.com'), null);
  assert.strictEqual(S.supplierFrom('someone@notunifloor.ca'), null);
});
