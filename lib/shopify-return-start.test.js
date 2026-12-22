'use strict';
const test = require('node:test');
const assert = require('node:assert');
const rs = require('./shopify-return-start');

// #1486 as it stood on 2026-12-21, made-up customer: one tile cutter shipped from Prosol Downsview, $430 + $55.89 HST.
const ORDER = {
  id: 'gid://shopify/Order/1486', name: '#1486', email: 'pat@example.com', createdAt: new Date(Date.now() - 28 * 864e5).toISOString(), cancelledAt: null,
  displayFinancialStatus: 'PAID', customer: { firstName: 'Pat', lastName: 'Tester' }, shippingAddress: { firstName: 'Pat' },
  refunds: [], disputes: [], returns: { nodes: [] }, lineItems: { nodes: [{ id: 'gid://shopify/LineItem/1', currentQuantity: 1 }] },
};
const RETURNABLE = (qty = 1, productType = 'Tile Tools') => ({ returnableFulfillments: { nodes: [{ returnableFulfillmentLineItems: { nodes: [{
  quantity: qty, fulfillmentLineItem: { id: 'gid://shopify/FulfillmentLineItem/111', lineItem: {
    id: 'gid://shopify/LineItem/1', sku: '2B3', name: 'Sigma Tecnica 2B3 Tile Cutter', quantity: 1, refundableQuantity: 1, product: { productType },
    discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '430.00' } }, taxLines: [{ priceSet: { shopMoney: { amount: '55.89' } } }] } } }] } }] } });

function fakeGql({ order = ORDER, returnable = RETURNABLE(), calls = [] } = {}) {
  return async (q, v) => {
    calls.push({ q, v });
    if (/returnRequest\(/.test(q)) return { returnRequest: { return: { id: 'gid://shopify/Return/9', name: '#1486-R1', status: 'REQUESTED' }, userErrors: [] } };
    if (/returnableFulfillments/.test(q)) return returnable;
    if (/orders\(/.test(q)) return { orders: { nodes: order ? [order] : [] } };
    throw new Error(`unexpected query ${q.slice(0, 40)}`);
  };
}

test('finds the order by number and lists its returnable lines, numbered', async () => {
  const lk = await rs.look(fakeGql(), { email: 'Pat@Example.com', orders: ['1486'] });
  assert.strictEqual(lk.ok, true, lk.holds.join('; '));
  assert.strictEqual(lk.lines.length, 1);
  assert.strictEqual(lk.lines[0].i, 1);
  assert.strictEqual(lk.lines[0].sku, '2B3');
});

test('no order number: the one recent shipped order for that email', async () => {
  const lk = await rs.look(fakeGql(), { email: 'pat@example.com', orders: [] });
  assert.strictEqual(lk.ok, true);
  assert.strictEqual(lk.order.name, '#1486');
});

test('holds: another sender, two orders named, a return already open, nothing shipped, flooring', async () => {
  assert.match((await rs.look(fakeGql(), { email: 'other@example.com', orders: ['1486'] })).holds.join(), /not the order's email/);
  assert.match((await rs.look(fakeGql(), { email: 'pat@example.com', orders: ['1486', '1490'] })).holds.join(), /more than one order/);
  const open = { ...ORDER, returns: { nodes: [{ id: 'R', name: '#1486-R1', status: 'REQUESTED' }] } };
  assert.match((await rs.look(fakeGql({ order: open }), { email: 'pat@example.com', orders: ['1486'] })).holds.join(), /already requested.*watcher has it/);
  assert.match((await rs.look(fakeGql({ returnable: RETURNABLE(0) }), { email: 'pat@example.com', orders: ['1486'] })).holds.join(), /nothing on #1486 can be returned/);
  assert.match((await rs.look(fakeGql({ returnable: RETURNABLE(1, 'Vinyl Plank Flooring') }), { email: 'pat@example.com', orders: ['1486'] })).holds.join(), /is flooring/);
  assert.match((await rs.look(fakeGql({ order: null }), { email: 'pat@example.com', orders: ['1486'] })).holds.join(), /no order #1486/);
});

test('picks: line number or fulfillment line id, never more than returnable', async () => {
  const lk = await rs.look(fakeGql(), { email: 'pat@example.com', orders: ['1486'] });
  assert.strictEqual(rs.pickLines(lk.lines, [{ line: 1, quantity: 1 }])[0].qty, 1);
  assert.strictEqual(rs.pickLines(lk.lines, '111:1')[0].sku, '2B3');
  assert.throws(() => rs.pickLines(lk.lines, [{ line: 1, quantity: 2 }]), /2 asked, 1 returnable/);
  assert.throws(() => rs.pickLines(lk.lines, [{ line: 3, quantity: 1 }]), /not returnable/);
});

test('preview runs the watcher\'s own decide(): a $430 cutter shipped from Downsview mails back to Downsview', async () => {
  const lk = await rs.look(fakeGql(), { email: 'pat@example.com', orders: ['1486'] });
  const DOWN = { code: 'DOWN', pickup_label: 'Toronto Downsview', shipstation_warehouse_id: 555, address: { street: '1 Test Rd', city: 'Toronto', province: 'ON', postal_code: 'M3J 0A1' } };
  const io = { branches: [DOWN], locMap: {},
    gather: async () => ({ facts: { order: {}, shipstation: { labels: [{ warehouseId: 555, voided: false }] } }, cancel: { eligible: false, holds: ['shipped'] } }) };
  const realShipped = require('./shopify-returns').shippedState;
  const sr = require('./shopify-returns');
  sr.shippedState = () => ({ state: 'moved', why: 'delivered' });
  try {
    const pv = await rs.preview(lk, [{ line: 1, quantity: 1 }], { io, state: { daily: {} } });
    assert.strictEqual(pv.action, 'mailback', pv.why);
    assert.strictEqual(pv.branch.code, 'DOWN');
    assert.strictEqual(pv.quote.refund, 437.3); // $485.89 less 10%, what the mail-back email quotes
  } finally { sr.shippedState = realShipped; }
});

test('file sends one returnRequest with the 10% restocking fee and the customer\'s words', async () => {
  const calls = [];
  const gql = fakeGql({ calls });
  const lk = await rs.look(gql, { email: 'pat@example.com', orders: ['1486'] });
  const f = await rs.file(gql, lk, [{ line: 1, quantity: 1 }], { note: 'too small to cut well' });
  assert.strictEqual(f.returnName, '#1486-R1');
  const m = calls.filter((c) => /returnRequest\(/.test(c.q));
  assert.strictEqual(m.length, 1);
  const li = m[0].v.input.returnLineItems[0];
  assert.deepStrictEqual(li, { fulfillmentLineItemId: 'gid://shopify/FulfillmentLineItem/111', quantity: 1, restockingFee: { percentage: 10 }, customerNote: 'too small to cut well' });
});
