'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.PICKUP_SECRET = 'test-secret';
const R = require('./pickup-runner');
const branches = R.loadBranches();

const line = (o) => ({ id: `gid://shopify/LineItem/${o.n || 1}`, sku: o.sku || '4172', name: o.name || 'KERDI-FIX', quantity: o.q || 1, current: o.q || 1, unfulfilled: o.q || 1, pickupMode: o.mode || 'ok' });
const order = (o = {}) => ({
  id: 'gid://shopify/Order/9', name: o.name || '#1450', paidAt: o.paidAt || '2026-10-05T17:00:00Z', cancelledAt: o.cancelledAt || null,
  financial: 'PAID', fulfillment: o.fulfillment || 'UNFULFILLED', email: 'sam@example.ca', firstName: 'Sam', lastName: 'Tiler',
  ship: o.ship || { provinceCode: 'AB', zip: 'T2P 1B3', city: 'Calgary' },
  shippingLines: { nodes: [{ title: o.title || 'Pickup at our Calgary South trade counter' }] }, customAttributes: [],
  lines: o.lines || [line({})],
  fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/7', status: 'OPEN', methodType: 'SHIPPING', lines: [] }],
});
const keys = (p) => p.actions.map((a) => a.key);

test('classify: counter, Coast, split, ordinary shipping', () => {
  assert.deepStrictEqual(R.classify(order(), branches), { kind: 'branch', branch: 'WCAS' });
  assert.deepStrictEqual(R.classify(order({ title: 'Pickup at our Sechelt warehouse' }), branches), { kind: 'coast', location: 'sechelt' });
  assert.deepStrictEqual(R.classify(order({ title: 'Pickup at our Powell River showroom' }), branches), { kind: 'coast', location: 'powell_river' });
  assert.deepStrictEqual(R.classify(order({ title: 'Shipping', lines: [line({ mode: 'only', sku: 'J60AE', name: 'JOLLY' }), line({ n: 2, mode: null })] }), branches), { kind: 'split' });
  assert.deepStrictEqual(R.classify(order({ title: 'Standard' }), branches), { kind: null });
});

test('branch: NEW sends the PO email (customer pickup, branch cc) and branch_ordered, then waits', () => {
  const p = R.plan({ order: order(), rec: { kind: 'branch', branch: 'WCAS', status: 'NEW', done: {} }, now: '2026-10-05T17:05:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:branch_po', '#1450:branch_ordered']);
  const po = p.actions[0];
  assert.match(po.email.subject, /CUSTOMER PICKUP \(will call\) at Calgary South/);
  assert.match(po.email.body, /Customer: Sam Tiler/);
  assert.doesNotMatch(po.email.body, /sam@example\.ca|T2P/);
  assert.strictEqual(po.cc, 'order.calgary@prosol.ca');
  const msg = R.renderCustomer(p.actions[1]);
  assert.match(msg.text, /our Calgary South trade counter/);
  assert.match(msg.text, /photo ID/);
  assert.deepStrictEqual(p.patch.status, 'PO_SENT');
});

test('branch: no ready reply after 3 business days asks Mac with one-tap links; a ready tap emails the customer', () => {
  // (the branch-thread questions are already in done here; they have their own tests below)
  const rec = { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:00:00Z', done: { '#1450:ask_ready': '2026-10-06T17:00:00Z', '#1450:ask_ready:2': '2026-10-08T17:00:00Z' } };
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec, now: '2026-10-07T17:00:00Z', branches })), []);
  const p = R.plan({ order: order(), rec, now: '2026-10-09T18:00:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:mac_check']);
  assert.match(p.actions[0].html, /\/pickup\/ready\?o=%231450&t=[0-9a-f]{32}/);
  const r2 = R.plan({ order: order(), rec: { ...rec, readyAt: '2026-10-08T17:00:00Z' }, now: '2026-10-08T17:05:00Z', branches });
  assert.deepStrictEqual(keys(r2), ['#1450:ready']);
  assert.strictEqual(r2.patch.status, 'READY');
});

test('branch: a counter that never answers keeps re-asking instead of going quiet after the first ask', () => {
  // The regression this guards: mac_check had one fixed key, so once it was in done it could never fire again
  // and a stuck pickup sat in PO_SENT with nobody told. #1416 (Scarborough, 2026-10-16) is the shape.
  // Rungs are business days off the PO and respect statutory holidays: from 2026-10-05, +7 is Oct 15, not Oct 14,
  // because Thanksgiving falls on the Monday between.
  const rec = { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:00:00Z', done: { '#1450:mac_check': 'x', '#1450:ask_ready': '2026-10-06T17:00:00Z', '#1450:ask_ready:2': '2026-10-08T17:00:00Z' } };
  // 3-day ask already done: quiet until the next rung comes due.
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec, now: '2026-10-09T18:00:00Z', branches })), []);
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec, now: '2026-10-14T18:00:00Z', branches })), []);
  const seven = R.plan({ order: order(), rec, now: '2026-10-15T18:00:00Z', branches });
  assert.deepStrictEqual(keys(seven), ['#1450:mac_check:2']);
  assert.match(seven.actions[0].subject, /still no answer after 7 business days/i);
  assert.match(seven.actions[0].html, /\/pickup\/nudge\?o=%231450&t=[0-9a-f]{32}/);
  // A long gap replays only the newest rung, never a burst of back-dated ones.
  const late = R.plan({ order: order(), rec, now: '2026-11-20T18:00:00Z', branches });
  assert.strictEqual(late.actions.length, 1);
  assert.deepStrictEqual(keys(late), ['#1450:mac_check:7']);
  // A rung already sent is never repeated.
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec: { ...rec, done: { ...rec.done, '#1450:mac_check:2': 'x' } }, now: '2026-10-15T18:00:00Z', branches })), []);
  // The ready reply still wins over any chasing.
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec: { ...rec, readyAt: '2026-10-15T17:00:00Z' }, now: '2026-10-15T18:00:00Z', branches })), ['#1450:ready']);
});



test('branch: a counter that already replied is never chased as if it had gone silent', () => {
  // Mac, 2026-10-20: "why would you send that when they already told us its ready for pickup?" A branch whose
  // reply we could not read as a plain ready has still answered, so the ball is ours. The chase must not call
  // that "no answer", must not offer to re-send the pickup email at them, and must mark itself waitingOn: us
  // so a branch-facing nudge can never attach to it.
  const replied = { from: 'order.calgary@prosol.ca', at: '2026-10-06T18:00:00Z', text: 'It will be ready tomorrow once the account number is confirmed', key: 'abc123' };
  const rec = { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:00:00Z', branchReply: replied, done: { '#1450:ask_ready': '2026-10-06T17:00:00Z', '#1450:ask_ready:2': '2026-10-08T17:00:00Z' } };
  const p = R.plan({ order: order(), rec, now: '2026-10-08T18:00:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:reply_check:abc123', '#1450:mac_check']);
  const ask = p.actions[1];
  assert.strictEqual(ask.waitingOn, 'us');
  assert.doesNotMatch(ask.subject, /no answer/i);
  assert.match(ask.subject, /their reply is still open/i);
  assert.doesNotMatch(ask.html, /\/pickup\/nudge/);
  // With no reply at all the branch is the one being waited on, and the nudge link comes back.
  const silent = R.plan({ order: order(), rec: { ...rec, branchReply: undefined }, now: '2026-10-08T18:00:00Z', branches });
  assert.strictEqual(silent.actions[0].waitingOn, 'branch');
  assert.match(silent.actions[0].html, /\/pickup\/nudge/);
  // A branch that said a plain "ready" leaves PO_SENT entirely, so no chase can reach it at all.
  const ready = R.plan({ order: order(), rec: { ...rec, readyAt: '2026-10-06T18:00:00Z' }, now: '2026-10-08T18:00:00Z', branches });
  assert.deepStrictEqual(keys(ready), ['#1450:ready']);
  assert.strictEqual(ready.patch.status, 'READY');
});

test('branch: reminders at 3 and 7 business days after ready; picked up fulfills and thanks', () => {
  const rec = { kind: 'branch', branch: 'WCAS', status: 'READY', readyAt: '2026-10-05T17:00:00Z', done: {} };
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec, now: '2026-10-09T17:00:00Z', branches })), ['#1450:ask_picked', '#1450:reminder_1']);
  const p = R.plan({ order: order(), rec: { ...rec, pickedUpAt: '2026-10-09T18:00:00Z' }, now: '2026-10-09T18:00:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:fulfill', '#1450:picked_up']);
  const f = R.plan({ order: order({ fulfillment: 'FULFILLED' }), rec, now: '2026-10-09T18:00:00Z', branches });
  assert.deepStrictEqual(keys(f), ['#1450:picked_up'], 'staff fulfilled it in Shopify: just the thank-you');
});

test('coast: ordering_in at once; Coast copy, no distributor', () => {
  const p = R.plan({ order: order({ title: 'Pickup at our Sechelt warehouse', ship: { provinceCode: 'BC', zip: 'V0N 3A0' } }), rec: { kind: 'coast', location: 'sechelt', status: 'NEW', done: {} }, now: '2026-10-05T17:05:00Z', branches });
  assert.deepStrictEqual(p.actions.map((a) => a.message), ['ordering_in']);
  const msg = R.renderCustomer(p.actions[0]);
  assert.doesNotMatch(msg.text, /prosol/i);
});

test('split: asks the customer with counters in their province + refund; refund or no answer refunds the trims', () => {
  const o = order({ title: 'Shipping', lines: [line({ mode: 'only', sku: 'J60AE', name: 'Schluter JOLLY', q: 2 }), line({ n: 2, mode: null, name: 'Bona cleaner' })] });
  const p = R.plan({ order: o, rec: { kind: 'split', status: 'NEW', done: {} }, now: '2026-10-05T17:05:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:split_choice']);
  const ch = p.actions[0].ctx.choices.map((c) => c.code);
  assert.deepStrictEqual(ch.sort(), ['EDMN', 'WCAS']);
  assert.match(p.actions[0].ctx.refundUrl, /^https:\/\/www\.yourfloors\.ca\/pages\/trim-pickup\?o=1450&c=REFUND/);
  assert.match(R.renderCustomer(p.actions[0]).text, /we'll refund the trims/);
  assert.strictEqual(p.patch.deadline, '2026-10-13', '5 business days, Thanksgiving skipped');
  const r = R.plan({ order: o, rec: { kind: 'split', status: 'ASKED', deadline: '2026-10-13', choice: 'REFUND', done: {} }, now: '2026-10-06T17:00:00Z', branches });
  assert.deepStrictEqual(keys(r), ['#1450:refund_trims']);
  assert.deepStrictEqual(r.actions[0].lines.map((l) => [l.quantity, l.name]), [[2, 'Schluter JOLLY']]);
  const late = R.plan({ order: o, rec: { kind: 'split', status: 'ASKED', deadline: '2026-10-13', done: {} }, now: '2026-10-14T17:00:00Z', branches });
  assert.deepStrictEqual(keys(late), ['#1450:refund_trims']);
  assert.strictEqual(late.actions[0].reason, 'no_answer');
});

test('split: a Coast address is offered Sechelt and Powell River first', () => {
  const o = order({ title: 'Shipping', ship: { provinceCode: 'BC', zip: 'V0N 1V0' }, lines: [line({ mode: 'only' }), line({ n: 2, mode: null })] });
  const p = R.plan({ order: o, rec: { kind: 'split', status: 'NEW', done: {} }, now: '2026-10-05T17:05:00Z', branches });
  assert.deepStrictEqual(p.actions[0].ctx.choices.slice(0, 2).map((c) => c.code), ['SECH', 'PRIV']);
});

test('cancelled after the PO went: Mac is told to release it at the branch', () => {
  const p = R.plan({ order: order({ cancelledAt: '2026-10-06T00:00:00Z' }), rec: { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', done: {} }, now: '2026-10-06T17:00:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:cancel_branch']);
});

test('run: SHADOW performs nothing and lists the day; live performs once (idempotent)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const file = path.join(dir, 'state.json');
  const sent = [];
  const raw = { id: 'gid://shopify/Order/9', name: '#1450', createdAt: '2026-10-05T17:00:00Z', processedAt: '2026-10-05T17:00:00Z', cancelledAt: null,
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', email: 'sam@example.ca', customer: { firstName: 'Sam', lastName: 'Tiler', email: 'sam@example.ca' },
    shippingAddress: { firstName: 'Sam', lastName: 'Tiler', city: 'Calgary', provinceCode: 'AB', zip: 'T2P 1B3' },
    shippingLines: { nodes: [{ title: 'Pickup at our Calgary South trade counter' }] }, customAttributes: [],
    lineItems: { nodes: [{ id: 'L1', sku: '4172', name: 'KERDI-FIX', quantity: 1, currentQuantity: 1, unfulfilledQuantity: 1, variant: { product: { productType: 'Sealant', metafield: { value: 'ok' } } } }] },
    fulfillmentOrders: { nodes: [{ id: 'F1', status: 'OPEN', deliveryMethod: { methodType: 'SHIPPING' }, lineItems: { nodes: [] } }] } };
  const calls = { stock: 0, po: 0 };
  const io = { gql: async () => ({ data: { orders: { pageInfo: { hasNextPage: false }, nodes: [raw] } } }), sendEmail: async (m) => sent.push(m), fulfill: async () => {}, refundTrims: async () => ({ amount: 1 }),
    branchStock: async (lines, code) => { calls.stock++; return { [code]: Object.fromEntries(lines.map((l) => [l.prosolSku, 5])) }; }, ensurePo: async () => { calls.po++; return 'PO-16001'; } };
  io.gql = ((g) => async (q, v) => (await g(q, v)).data)(io.gql);
  const now = new Date('2026-10-05T17:05:00Z');
  const s1 = await R.run({ io, now, file, m: 'shadow' });
  assert.deepStrictEqual(s1.performed, []);
  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(calls, { stock: 0, po: 0 }, 'SHADOW never checks stock or makes a PO');
  const st = R.loadState(file);
  assert.strictEqual(st.shadow['2026-10-05'].length, 2);
  assert.ok(R.shadowDigest(st, '2026-10-05').html.includes('CUSTOMER PICKUP'));
  const s2 = await R.run({ io, now, file, m: 'all' });
  assert.deepStrictEqual(s2.performed, ['#1450:branch_po', '#1450:branch_ordered']);
  assert.strictEqual(sent[0].to, 'klazzarotto@prosol.ca');
  assert.match(sent[0].cc, /order\.calgary@prosol\.ca/);
  assert.match(sent[0].subject, /order #1450, PO PO-16001$/);
  assert.match(sent[0].text, /Our PO: PO-16001/);
  assert.strictEqual(sent[1].to, 'sam@example.ca');
  assert.strictEqual(R.loadState(file).orders['#1450'].status, 'PO_SENT');
  assert.strictEqual(R.loadState(file).orders['#1450'].poNumber, 'PO-16001');
  const s3 = await R.run({ io, now, file, m: 'all' });
  assert.deepStrictEqual(s3.performed, []);
  assert.deepStrictEqual(calls, { stock: 1, po: 1 }, 'one stock check and one PO, never again once sent');
});

// #1466 (2026-11-10): branch email went at 7:15 pm with PO-017790, the customer email waited for business hours, and the
// overnight re-check of Prosol stock timed out, paging Mac that the order "hasn't gone to the branch".
test('run: after the branch email goes at night, no re-check, no false "stuck" page, PO kept, customer email next morning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const file = path.join(dir, 'state.json');
  const sent = [];
  const raw = { id: 'gid://shopify/Order/9', name: '#1450', createdAt: '2026-10-06T03:05:00Z', processedAt: '2026-10-06T03:05:00Z', cancelledAt: null,
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', email: 'sam@example.ca', customer: { firstName: 'Sam', lastName: 'Tiler', email: 'sam@example.ca' },
    shippingAddress: { firstName: 'Sam', lastName: 'Tiler', city: 'Calgary', provinceCode: 'AB', zip: 'T2P 1B3' },
    shippingLines: { nodes: [{ title: 'Pickup at our Calgary South trade counter' }] }, customAttributes: [],
    lineItems: { nodes: [{ id: 'L1', sku: '4172', name: 'KERDI-FIX', quantity: 1, currentQuantity: 1, unfulfilledQuantity: 1, variant: { product: { productType: 'Sealant', metafield: { value: 'ok' } } } }] },
    fulfillmentOrders: { nodes: [{ id: 'F1', status: 'OPEN', deliveryMethod: { methodType: 'SHIPPING' }, lineItems: { nodes: [] } }] } };
  const calls = { stock: 0, po: 0 };
  let prosolDown = false;
  const io = { gql: async () => ({ orders: { pageInfo: { hasNextPage: false }, nodes: [raw] } }), sendEmail: async (m) => sent.push(m), fulfill: async () => {}, refundTrims: async () => ({ amount: 1 }),
    branchStock: async (lines, code) => { calls.stock++; if (prosolDown) throw new Error('Navigation timeout of 30000 ms exceeded'); return { [code]: Object.fromEntries(lines.map((l) => [l.prosolSku, 5])) }; },
    ensurePo: async () => { calls.po++; return 'PO-16001'; } };
  const s1 = await R.run({ io, now: new Date('2026-10-06T03:15:00Z'), file, m: 'all' });
  assert.deepStrictEqual(s1.performed, ['#1450:branch_po']);
  assert.strictEqual(sent.length, 1);
  let rec = R.loadState(file).orders['#1450'];
  assert.strictEqual(rec.status, 'NEW');
  assert.strictEqual(rec.poNumber, 'PO-16001', 'PO number kept as soon as the branch email goes');
  prosolDown = true;
  const s2 = await R.run({ io, now: new Date('2026-10-06T07:45:00Z'), file, m: 'all' });
  assert.deepStrictEqual(s2.performed, []);
  assert.deepStrictEqual(s2.errors, []);
  assert.deepStrictEqual(calls, { stock: 1, po: 1 }, 'no stock re-check once the branch has it');
  const s3 = await R.run({ io, now: new Date('2026-10-06T16:30:00Z'), file, m: 'all' });
  assert.deepStrictEqual(s3.performed, ['#1450:branch_ordered']);
  assert.strictEqual(sent[1].to, 'sam@example.ca');
  rec = R.loadState(file).orders['#1450'];
  assert.strictEqual(rec.status, 'PO_SENT');
  assert.strictEqual(rec.poNumber, 'PO-16001');
});

test('plan: branch email already sent, a failed re-check never pages "stuck"', () => {
  const rec = { kind: 'branch', branch: 'REGI', status: 'NEW', firstSeenAt: '2026-10-05T17:00:00Z', done: { '#1405:branch_po': 'x' } };
  const p = R.plan({ order: regina(), rec, now: '2026-10-06T07:45:00Z', branches, facts: { error: 'Prosol down' } });
  assert.deepStrictEqual(keys(p), ['#1405:branch_ordered']);
});

// #1405 (2026-10-02): the branch email went out with no PO, the Mapei code instead of Prosol's, and no stock check
// although Regina had none. Live counter pickups now wait for the stock check and our PO.
const regina = (o = {}) => order({ name: '#1405', title: 'Pickup at our Regina trade counter', ship: { provinceCode: 'SK', zip: 'S4N 5A3', city: 'Regina' }, lines: [line({ sku: '5LA004252', name: 'UltraCare Grout Refresh Mocha' })], ...o });
const facts = (stockMap, poNumber = 'PO-16001') => {
  const lines = [{ sku: '5LA004252', ...R.prosolCodes('5LA004252'), quantity: 1 }];
  return { lines, stock: require('./branch-pickup').checkStock(lines, 'REGI', stockMap), poNumber };
};

test('branch: the PO email carries our PO number and Prosol\'s own code, not the Mapei SKU', () => {
  assert.deepStrictEqual(R.prosolCodes('5LA004252'), { apiSku: '5LA004252', prosolSku: '943854221' });
  const p = R.plan({ order: regina(), rec: { kind: 'branch', branch: 'REGI', status: 'NEW', done: {} }, now: '2026-10-05T17:05:00Z', branches, facts: facts({ REGI: { 943854221: 2 } }) });
  assert.deepStrictEqual(keys(p), ['#1405:branch_po', '#1405:branch_ordered']);
  assert.match(p.actions[0].email.subject, /PO PO-16001/);
  assert.match(p.actions[0].email.body, /943854221 x 1/);
  assert.doesNotMatch(p.actions[0].email.body, /5LA004252|transfer/i);
  assert.match(R.renderCustomer(p.actions[1]).text, /2 to 4 business days/);
  assert.deepStrictEqual(p.patch, { status: 'PO_SENT', poSentAt: '2026-10-05T17:05:00Z', poNumber: 'PO-16001' });
});

test('branch: short at the counter (stock elsewhere) never asks for a transfer: no PO, no emails out, Mac told where it is', () => {
  const p = R.plan({ order: regina(), rec: { kind: 'branch', branch: 'REGI', status: 'NEW', done: {} }, now: '2026-10-05T17:05:00Z', branches, facts: { ...facts({ REGI: { 943854221: 0 }, EDMS: { 943854221: 1 }, BURN: { 943854221: 3 } }), poNumber: undefined } });
  assert.deepStrictEqual(keys(p), ['#1405:stock_hold']);
  assert.match(p.actions[0].subject, /Regina doesn't have it/);
  assert.match(p.actions[0].html, /943854221 x 1: Regina has 0 \(in stock at BURN 3, EDMS 1\)/);
  assert.doesNotMatch(JSON.stringify(p), /transfer in/);
  assert.deepStrictEqual(p.patch, {});
});

test('branch: no stock anywhere sends nothing to the branch or customer, tells Mac once, stays NEW', () => {
  const p = R.plan({ order: regina(), rec: { kind: 'branch', branch: 'REGI', status: 'NEW', done: {} }, now: '2026-10-05T17:05:00Z', branches, facts: { ...facts({ REGI: { 943854221: 0 } }), poNumber: undefined } });
  assert.deepStrictEqual(keys(p), ['#1405:stock_hold']);
  assert.match(p.actions[0].html, /943854221 x 1: Regina has 0<\/li>/);
  assert.deepStrictEqual(p.patch, {});
});

test('branch: a failed stock check or PO waits quietly, then tells Mac after an hour', () => {
  const rec = { kind: 'branch', branch: 'REGI', status: 'NEW', firstSeenAt: '2026-10-05T17:00:00Z', done: {} };
  assert.deepStrictEqual(keys(R.plan({ order: regina(), rec, now: '2026-10-05T17:30:00Z', branches, facts: { error: 'Prosol down' } })), []);
  const p = R.plan({ order: regina(), rec, now: '2026-10-05T18:00:00Z', branches, facts: { error: 'Prosol down' } });
  assert.deepStrictEqual(keys(p), ['#1405:branch_stuck']);
  assert.deepStrictEqual(p.patch, {});
});

test('branchFacts: stock first, no PO when short everywhere; branchStock maps Prosol locations to branch codes', async () => {
  const pio = require('./pickup-io');
  const lines = [{ sku: '5LA004252', apiSku: '5LA004252', prosolSku: '943854221', quantity: 1 }];
  const client = { checkInventory: async (sku) => (sku === '5LA004252' ? { locationStock: { 10037: { quantity: 0 }, 99999: { quantity: 3 } } } : null) };
  const m = await pio.branchStock(client, lines, 'REGI', branches);
  assert.deepStrictEqual(m, { REGI: { 943854221: 0 }, LOC99999: { 943854221: 3 } });
  let po = 0;
  const f = await R.branchFacts(regina(), { branch: 'REGI' }, branches, { branchStock: async () => ({ REGI: {} }), ensurePo: async () => { po++; return 'PO-1'; } });
  assert.strictEqual(f.stock.status, 'HOLD');
  assert.strictEqual(po, 0);
  const g = await R.branchFacts(regina(), { branch: 'REGI' }, branches, { branchStock: async () => ({ REGI: {}, LOC99999: { 943854221: 3 } }), ensurePo: async () => { po++; return 'PO-2'; } });
  assert.strictEqual(g.stock.status, 'NEEDS_TRANSFER');
  assert.strictEqual(po, 0, 'short at the counter makes no PO even when other branches have it');
  const h = await R.branchFacts(regina(), { branch: 'REGI' }, branches, { branchStock: async () => ({ REGI: { 943854221: 2 } }), ensurePo: async () => 'PO-2' });
  assert.strictEqual(h.poNumber, 'PO-2');
});

test('ensurePo: makes the SO + PO, or finds the PO of an SO that already exists', async () => {
  const pio = require('./pickup-io');
  const ssf = (r) => ({ fetchShopifyOrder: async () => ({ orderNumber: '#1405' }), createShopifySoPo: async () => r });
  assert.strictEqual(await pio.ensurePo('#1405', ssf({ poNumber: 'PO-3' }), {}), 'PO-3');
  const sf = { connect: async () => ({}), query: async (c, q) => (q.includes("'SO-022100'") ? [{ PBSI__Purchase_Order__r: { Name: 'PO-4' } }] : []) };
  assert.strictEqual(await pio.ensurePo('#1405', ssf({ skipped: true, skipReason: 'exists', existingCandidates: ['SO-022100 ("Shopify #1405", 2026-10-02, by API)'] }), sf), 'PO-4');
  await assert.rejects(pio.ensurePo('#1405', ssf({ errors: [{ error: 'SF down' }] }), sf), /SF down/);
});

test('signals: only a correctly signed link changes the record', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const file = path.join(dir, 'state.json');
  R.saveState({ orders: { '#1450': { kind: 'split', status: 'ASKED', done: {} }, '#1451': { kind: 'branch', status: 'PO_SENT', done: {} } }, shadow: {} }, file);
  assert.strictEqual(R.applySignal({ action: 'choice', name: '#1450', code: 'WCAS', token: 'bad', file }), null);
  const t = new URL(R.choiceUrl('#1450', 'WCAS', 'Calgary South')).searchParams.get('t');
  assert.strictEqual(R.applySignal({ action: 'choice', name: '#1450', code: 'EDMN', token: t, file }), null, 'token is bound to the code');
  assert.strictEqual(R.applySignal({ action: 'choice', name: '#1450', code: 'WCAS', token: t, file }).choice, 'WCAS');
  const rt = new URL(R.tapUrl('ready', '#1451')).searchParams.get('t');
  assert.ok(R.applySignal({ action: 'ready', name: '#1451', token: rt, file }).readyAt);
});

test('classify: Shopify pickup at a counter location is that counter (native counters, 2026-10-02)', () => {
  const regina = branches.find((b) => b.code === 'REGI');
  assert.ok(regina.shopify_location_id, 'counter rows carry their Shopify location');
  const o = order({ title: 'Regina trade counter' });
  o.fulfillmentOrders = [{ id: 'F1', status: 'OPEN', methodType: 'PICK_UP', locationId: regina.shopify_location_id, lines: [] }];
  assert.deepStrictEqual(R.classify(o, branches), { kind: 'branch', branch: 'REGI' });
  o.fulfillmentOrders[0].locationId = 'gid://shopify/Location/65050771623';
  assert.deepStrictEqual(R.classify(o, branches), { kind: 'coast', location: 'sechelt' });
  o.fulfillmentOrders[0].locationId = 'gid://shopify/Location/1';
  assert.strictEqual(R.classify(o, branches).kind, 'hold');
  assert.deepStrictEqual(R.classify(order(), branches), { kind: 'branch', branch: 'WCAS' }, '"Pickup at our ..." rate orders placed before the switch still resolve');
});

test('Coast pickup-only location ("Shelf only"): a shelf order, the warehouse is told to set it aside, ready email later', () => {
  const sech = branches.find((b) => b.code === 'SECH');
  assert.ok(sech.pickup_location_id, 'the Sechelt row carries its pickup-only location');
  const o = order({ title: 'Sechelt warehouse pickup', ship: { provinceCode: 'BC', zip: 'V0N 3A0', city: 'Sechelt' } });
  o.fulfillmentOrders = [{ id: 'F1', status: 'OPEN', methodType: 'PICK_UP', locationId: sech.pickup_location_id, lines: [] }];
  const c = R.classify(o, branches);
  assert.deepStrictEqual(c, { kind: 'coast', location: 'sechelt', native: true });
  const p = R.plan({ order: o, rec: { kind: 'coast', location: 'sechelt', native: true, status: 'NEW', done: {} }, now: '2026-10-05T17:05:00Z', branches });
  assert.strictEqual(p.actions[0].type, 'internal_email');
  assert.strictEqual(p.actions[0].to, 'warehouse@customfc.ca');
  assert.match(p.actions[0].html, /set it aside/);
  assert.ok(!p.actions.some((a) => a.message === 'ordering_in'), 'no "ordering it in" email for shelf stock');
  const later = R.plan({ order: o, rec: { kind: 'coast', location: 'sechelt', native: true, status: 'NEW', done: { '#1450:set_aside': 'x' } }, now: '2026-10-05T21:30:00Z', branches });
  // Native pickup location: a couple of business hours after payment the runner marks it ready in Shopify, which
  // sends Shopify's own Ready email; none of ours (#1416, 2026-10-19: ours went and Shopify never knew).
  const ready = later.actions.find((a) => a.type === 'shopify_ready');
  assert.ok(ready, 'marked ready in Shopify a couple of business hours after payment');
  assert.deepStrictEqual(ready.fulfillmentOrderIds, ['F1']);
  assert.ok(!later.actions.some((a) => a.ctx && a.message === 'ready_for_pickup'), 'no ready email of ours for a native pickup');
});

test("run: the branch's ready reply sends the customer the ready email on the same tick", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const file = path.join(dir, 'state.json');
  const sent = [];
  const raw = { id: 'gid://shopify/Order/9', name: '#1450', createdAt: '2026-10-05T17:00:00Z', processedAt: '2026-10-05T17:00:00Z', cancelledAt: null,
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', email: 'sam@example.ca', customer: { firstName: 'Sam', lastName: 'Tiler', email: 'sam@example.ca' },
    shippingAddress: { firstName: 'Sam', lastName: 'Tiler', city: 'Calgary', provinceCode: 'AB', zip: 'T2P 1B3' },
    shippingLines: { nodes: [{ title: 'Pickup at our Calgary South trade counter' }] }, customAttributes: [],
    lineItems: { nodes: [{ id: 'L1', sku: '4172', name: 'KERDI-FIX', quantity: 1, currentQuantity: 1, unfulfilledQuantity: 1, variant: { product: { productType: 'Sealant', metafield: { value: 'ok' } } } }] },
    fulfillmentOrders: { nodes: [{ id: 'F1', status: 'OPEN', deliveryMethod: { methodType: 'SHIPPING' }, lineItems: { nodes: [] } }] } };
  R.saveState({ orders: { '#1450': { id: raw.id, kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:05:00Z', poNumber: 'PO-16001', done: { '#1450:branch_po': 'x', '#1450:branch_ordered': 'x' } } }, shadow: {} }, file);
  const subject = 'Re: CUSTOMER PICKUP (will call) at Calgary South (WCAS): order #1450, PO PO-16001';
  let replies = [{ id: 'm1', from: 'order.calgary@prosol.ca', subject, receivedAt: '2026-10-05T19:00:00Z', text: 'Will be ready tomorrow\nFrom: YourFloors Support' }];
  const io = { gql: async () => ({ orders: { pageInfo: { hasNextPage: false }, nodes: [raw] } }), sendEmail: async (m) => sent.push(m), branchReplies: async () => replies };
  const s1 = await R.run({ io, now: new Date('2026-10-05T19:15:00Z'), file, m: 'all' });
  assert.deepStrictEqual(s1.performed, ['#1450:reply_check:' + require('crypto').createHash('sha1').update('m1').digest('hex').slice(0, 10)]);
  assert.match(sent[0].subject, /: the branch replied$/);
  assert.match(sent[0].html, /Will be ready tomorrow/);
  await R.run({ io, now: new Date('2026-10-05T19:30:00Z'), file, m: 'all' });
  assert.strictEqual(sent.length, 1, 'Mac hears about a reply once');
  replies = [...replies, { id: 'm2', from: 'order.calgary@prosol.ca', subject, receivedAt: '2026-10-06T16:00:00Z', text: 'Its ready for pick up' }];
  const s3 = await R.run({ io, now: new Date('2026-10-06T16:15:00Z'), file, m: 'all' });
  assert.deepStrictEqual(s3.performed, ['#1450:ready']);
  assert.strictEqual(sent[1].to, 'sam@example.ca');
  const rec = R.loadState(file).orders['#1450'];
  assert.strictEqual(rec.status, 'READY');
  assert.strictEqual(rec.readyBy.from, 'order.calgary@prosol.ca');
});

test('branch: high fraud risk holds the PO and every email until Mac releases it; medium goes out', () => {
  const risk = (level, extra = {}) => ({ assessed: true, level, recommendation: level === 'HIGH' ? 'CANCEL' : 'INVESTIGATE', against: ["Billing street address doesn't match credit card's registered address"], ...extra });
  const rec = () => ({ kind: 'branch', branch: 'WCAS', status: 'NEW', done: {} });
  const now = '2026-10-05T17:05:00Z';
  const held = R.plan({ order: { ...order(), risk: risk('HIGH') }, rec: rec(), now, branches });
  assert.deepStrictEqual(keys(held), ['#1450:risk_hold']);
  assert.match(held.actions[0].html, /pickup\/release\?o=%231450&amp;t=|pickup\/release\?o=%231450&t=/);
  assert.match(held.actions[0].html, /Billing street address/);
  assert.deepStrictEqual(held.patch, {});
  const released = R.plan({ order: { ...order(), risk: risk('HIGH') }, rec: { ...rec(), riskReleasedAt: now }, now, branches });
  assert.deepStrictEqual(keys(released), ['#1450:branch_po', '#1450:branch_ordered']);
  assert.deepStrictEqual(keys(R.plan({ order: { ...order(), risk: risk('MEDIUM') }, rec: rec(), now, branches })), ['#1450:branch_po', '#1450:branch_ordered']);
});

test('branch: not assessed yet waits up to 30 minutes for Shopify, then goes', () => {
  const o = { ...order(), risk: { assessed: false, level: 'NONE', recommendation: null, against: [] } };
  const rec = { kind: 'branch', branch: 'WCAS', status: 'NEW', done: {} };
  assert.deepStrictEqual(keys(R.plan({ order: o, rec, now: '2026-10-05T17:10:00Z', branches })), []);
  assert.deepStrictEqual(keys(R.plan({ order: o, rec, now: '2026-10-05T17:31:00Z', branches })), ['#1450:branch_po', '#1450:branch_ordered']);
});

test('signals: the release tap clears a risk hold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const file = path.join(dir, 'state.json');
  R.saveState({ orders: { '#1450': { kind: 'branch', branch: 'WCAS', status: 'NEW', done: {} } }, shadow: {} }, file);
  assert.strictEqual(R.applySignal({ action: 'release', name: '#1450', token: 'nope', file }), null);
  const rec = R.applySignal({ action: 'release', name: '#1450', token: R.sign('release|#1450'), file, now: new Date('2026-10-05T18:00:00Z') });
  assert.strictEqual(rec.riskReleasedAt, '2026-10-05T18:00:00.000Z');
});

test("run: the branch's picked-up reply fulfils the order and sends the thank-you", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const file = path.join(dir, 'state.json');
  const sent = [];
  const fulfilled = [];
  const raw = { id: 'gid://shopify/Order/9', name: '#1450', createdAt: '2026-10-05T17:00:00Z', processedAt: '2026-10-05T17:00:00Z', cancelledAt: null,
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', email: 'sam@example.ca', customer: { firstName: 'Sam', lastName: 'Tiler', email: 'sam@example.ca' },
    shippingAddress: { firstName: 'Sam', lastName: 'Tiler', city: 'Calgary', provinceCode: 'AB', zip: 'T2P 1B3' },
    shippingLines: { nodes: [{ title: 'Pickup at our Calgary South trade counter' }] }, customAttributes: [],
    lineItems: { nodes: [{ id: 'L1', sku: '4172', name: 'KERDI-FIX', quantity: 1, currentQuantity: 1, unfulfilledQuantity: 1, variant: { product: { productType: 'Sealant', metafield: { value: 'ok' } } } }] },
    fulfillmentOrders: { nodes: [{ id: 'F1', status: 'OPEN', deliveryMethod: { methodType: 'PICK_UP' }, assignedLocation: null, lineItems: { nodes: [] } }] } };
  R.saveState({ orders: { '#1450': { id: raw.id, kind: 'branch', branch: 'WCAS', status: 'READY', poSentAt: '2026-10-05T17:05:00Z', readyAt: '2026-10-06T16:15:00Z', poNumber: 'PO-16001', done: { '#1450:branch_po': 'x', '#1450:branch_ordered': 'x', '#1450:ready': 'x' } } }, shadow: {} }, file);
  const subject = 'Re: CUSTOMER PICKUP (will call) at Calgary South (WCAS): order #1450, PO PO-16001';
  const replies = [
    { id: 'm2', from: 'order.calgary@prosol.ca', subject, receivedAt: '2026-10-06T16:00:00Z', text: 'Its ready for pick up' },
    { id: 'm3', from: 'order.calgary@prosol.ca', subject, receivedAt: '2026-10-07T18:00:00Z', text: 'Customer picked up\n________________________________\nFrom: YourFloors Support' },
  ];
  const io = { gql: async () => ({ orders: { pageInfo: { hasNextPage: false }, nodes: [raw] } }), sendEmail: async (m) => sent.push(m), fulfill: async (ids) => fulfilled.push(ids), branchReplies: async () => replies };
  const s = await R.run({ io, now: new Date('2026-10-07T18:15:00Z'), file, m: 'all' });
  assert.deepStrictEqual(s.performed, ['#1450:fulfill', '#1450:picked_up']);
  assert.deepStrictEqual(fulfilled, [['F1']]);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].to, 'sam@example.ca');
  const rec = R.loadState(file).orders['#1450'];
  assert.strictEqual(rec.status, 'PICKED_UP');
  assert.strictEqual(rec.pickedUpBy.text, 'Customer picked up');
  await R.run({ io, now: new Date('2026-10-07T18:30:00Z'), file, m: 'all' });
  assert.strictEqual(sent.length, 1, 'never twice');
});

test('branch: native local pickup is marked ready in Shopify instead of our ready email', () => {
  const rec = { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:00:00Z', readyAt: '2026-10-06T18:00:00Z', done: {} };
  const o = order();
  o.fulfillmentOrders = [{ id: 'F1', status: 'OPEN', methodType: 'PICK_UP', locationId: 'gid://shopify/Location/1', lines: [] }];
  const p = R.plan({ order: o, rec, now: '2026-10-08T18:00:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:shopify_ready']);
  assert.deepStrictEqual(p.actions[0].fulfillmentOrderIds, ['F1']);
  assert.strictEqual(p.patch.status, 'READY');
  // Shopify already shows it ready (IN_PROGRESS, e.g. staff marked it): nothing to mark, and no email of ours either.
  o.fulfillmentOrders[0].status = 'IN_PROGRESS';
  const done = R.plan({ order: o, rec, now: '2026-10-08T18:00:00Z', branches });
  assert.deepStrictEqual(keys(done), []);
  assert.strictEqual(done.patch.status, 'READY');
  // READY from before Shopify was told, Shopify untouched, our email never went: catch it up once.
  o.fulfillmentOrders[0].status = 'OPEN';
  const ready = { ...rec, status: 'READY', readyAt: '2026-10-07T17:00:00Z' };
  assert.deepStrictEqual(keys(R.plan({ order: o, rec: ready, now: '2026-10-08T18:00:00Z', branches })), ['#1450:shopify_ready']);
  // Our ready email already went (the old path): never mark Shopify, the customer would get a second Ready email.
  assert.deepStrictEqual(keys(R.plan({ order: o, rec: { ...ready, done: { '#1450:ready': '2026-10-07T17:00:00Z' } }, now: '2026-10-08T18:00:00Z', branches })), []);
});

test('perform: shopify_ready calls io.markReady with the fulfillment order ids', async () => {
  const marked = [];
  const io = { markReady: async (ids) => marked.push(ids), sendEmail: async () => { throw new Error('no email expected'); } };
  await R.perform({ key: '#1450:shopify_ready', type: 'shopify_ready', fulfillmentOrderIds: ['F1'] }, null, order(), io);
  assert.deepStrictEqual(marked, [['F1']]);
});

// ── the questions we ask on the branch's thread (Mac 2026-11-04) ───────────────────────────────────────────────────
const bpx = require('./branch-pickup');
test('branch: asks the counter "is it ready yet?" 1 business day after the PO, again at 3, on the same thread', () => {
  const rec = { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:00:00Z', poNumber: 'PO-17999', done: {} };
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec, now: '2026-10-05T23:00:00Z', branches })), []);
  const p = R.plan({ order: order(), rec, now: '2026-10-06T17:00:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:ask_ready']);
  const a = p.actions[0];
  assert.strictEqual(a.type, 'branch_ask');
  assert.strictEqual(a.to, 'order.calgary@prosol.ca');
  assert.strictEqual(a.subject, 'Re: CUSTOMER PICKUP (will call) at Calgary South (WCAS): order #1450, PO PO-17999');
  assert.strictEqual(a.text, 'Hi Calgary South team,\n\nIs order #1450 (PO-17999) ready for Sam Tiler to pick up yet? A quick "yes" or "not yet" is all we need.\n\nThanks!\nYourFloors');
  const later = R.plan({ order: order(), rec: { ...rec, done: { '#1450:ask_ready': '2026-10-06T17:00:00Z' } }, now: '2026-10-08T18:00:00Z', branches });
  assert.deepStrictEqual(keys(later), ['#1450:ask_ready:2', '#1450:mac_check']);
});

test('branch: "not yet" holds off Mac\'s chase for 2 business days; an unreadable answer stops our questions', () => {
  const done = { '#1450:ask_ready': '2026-10-06T17:00:00Z', '#1450:ask_ready:2': '2026-10-08T17:00:00Z' };
  const rec = { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:00:00Z', notYetAt: '2026-10-08T19:00:00Z', done };
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec, now: '2026-10-09T18:00:00Z', branches })), []);
  const ours = { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:00:00Z', done: {},
    branchReply: { from: 'order.calgary@prosol.ca', at: '2026-10-05T19:00:00Z', text: 'Will be ready Monday', key: 'k1' } };
  assert.ok(!keys(R.plan({ order: order(), rec: ours, now: '2026-10-06T17:00:00Z', branches })).some((k) => k.includes('ask_')));
});

test('branch: once ready, asks "has the customer picked it up yet?" at 2 and 5 business days', () => {
  const rec = { kind: 'branch', branch: 'WCAS', status: 'READY', readyAt: '2026-10-20T17:00:00Z', poNumber: 'PO-17999', done: {} };
  const p = R.plan({ order: order(), rec, now: '2026-10-22T17:00:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1450:ask_picked']);
  assert.match(p.actions[0].text, /^Hi Calgary South team,\n\nHas Sam Tiler picked up order #1450 \(PO-17999\) yet\? A quick "yes" or "not yet" is all we need\./);
  const five = R.plan({ order: order(), rec: { ...rec, done: { '#1450:ask_picked': 'x', '#1450:reminder_1': 'x' } }, now: '2026-10-27T17:00:00Z', branches });
  assert.deepStrictEqual(keys(five), ['#1450:ask_picked:2']);
  // A reply from before it went ready (about the ready) doesn't stop the pickup question.
  const old = { ...rec, branchReply: { at: '2026-10-19T17:00:00Z', text: 'ready Tuesday', key: 'k0' } };
  assert.ok(keys(R.plan({ order: order(), rec: old, now: '2026-10-22T17:00:00Z', branches })).includes('#1450:ask_picked'));
});

test('branch: marked ready in Shopify by hand moves the record to READY with nothing sent', () => {
  const o = order();
  o.fulfillmentOrders = [{ id: 'gid://shopify/FulfillmentOrder/8', status: 'IN_PROGRESS', methodType: 'PICK_UP', lines: [] }];
  const p = R.plan({ order: o, rec: { kind: 'branch', branch: 'WCAS', status: 'PO_SENT', poSentAt: '2026-10-05T17:00:00Z', done: {} }, now: '2026-10-09T17:00:00Z', branches });
  assert.deepStrictEqual(keys(p), []);
  assert.strictEqual(p.patch.status, 'READY');
  assert.strictEqual(p.patch.readyAt, '2026-10-09T17:00:00Z');
});

test('perform: branch_ask emails the branch desk only, as plain text with matching html', async () => {
  const sent = [];
  await R.perform({ type: 'branch_ask', to: 'order.calgary@prosol.ca', subject: 'Re: x', text: 'Hi team,\n\nHas Sam picked up?\n\nThanks!\nYourFloors' }, null, order(), { sendEmail: async (m) => sent.push(m) });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].to, 'order.calgary@prosol.ca');
  assert.strictEqual(sent[0].cc, undefined);
  assert.strictEqual(sent[0].html, '<p>Hi team,</p><p>Has Sam picked up?</p><p>Thanks!<br>YourFloors</p>');
});

test('branch: the question carries Prosol\'s order number once Kaitlyn has posted it', () => {
  const rec = { kind: 'branch', branch: 'WCAS', status: 'READY', readyAt: '2026-10-20T17:00:00Z', poNumber: 'PO-17999', prosolOrder: '6962531', done: {} };
  const p = R.plan({ order: order(), rec, now: '2026-10-22T17:00:00Z', branches });
  assert.match(p.actions[0].text, /Has Sam Tiler picked up order #1450 \(PO-17999, Prosol #6962531\) yet\?/);
});

test('branch: the picked-up question repeats every 5 business days until answered, never 2 within 3 days (#1416)', () => {
  // #1416: ready Oct 19, asked (5-day rung) Nov 4 22:00Z. Same day, the 10-day rung is due but it was just asked.
  const rec = { kind: 'branch', branch: 'WCAS', status: 'READY', readyAt: '2026-10-19T18:43:00Z', poNumber: 'PO-17416',
    done: { '#1450:reminder_1': 'x', '#1450:reminder_2': 'x', '#1450:escalate': 'x', '#1450:ask_picked:2': '2026-11-04T22:00:00Z' } };
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec, now: '2026-11-04T22:15:00Z', branches })), []);
  assert.deepStrictEqual(keys(R.plan({ order: order(), rec, now: '2026-11-06T18:00:00Z', branches })), []);
  const next = R.plan({ order: order(), rec, now: '2026-11-09T18:00:00Z', branches });
  assert.strictEqual(next.actions.length, 1);
  assert.match(next.actions[0].key, /^#1450:ask_picked:\d+$/);
  assert.strictEqual(next.actions[0].type, 'branch_ask');
  // Answered (picked up) = no more questions.
  assert.ok(!keys(R.plan({ order: order(), rec: { ...rec, pickedUpAt: '2026-11-05T15:00:00Z' }, now: '2026-11-20T18:00:00Z', branches })).some((k) => k.includes('ask_')));
});

// #1445 (2026-11-09): the customer wrote back to our midnight reminder that they'd picked it up on Friday, and the
// runner kept going (it only read @prosol.ca replies, searched by PO). And the reminder itself went at 00:00 BC.
const raw1445 = () => ({ id: 'gid://shopify/Order/9', name: '#1450', createdAt: '2026-10-05T17:00:00Z', processedAt: '2026-10-05T17:00:00Z', cancelledAt: null,
  displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', email: 'sam@example.ca', customer: { firstName: 'Sam', lastName: 'Tiler', email: 'sam@example.ca' },
  shippingAddress: { firstName: 'Sam', lastName: 'Tiler', city: 'Calgary', provinceCode: 'AB', zip: 'T2P 1B3' },
  shippingLines: { nodes: [{ title: 'Pickup at our Calgary South trade counter' }] }, customAttributes: [],
  lineItems: { nodes: [{ id: 'L1', sku: '4172', name: 'KERDI-FIX', quantity: 1, currentQuantity: 1, unfulfilledQuantity: 1, variant: { product: { productType: 'Sealant', metafield: { value: 'ok' } } } }] },
  fulfillmentOrders: { nodes: [{ id: 'F1', status: 'OPEN', deliveryMethod: { methodType: 'PICK_UP' }, assignedLocation: null, lineItems: { nodes: [] } }] } });
const ready1450 = (file, done = {}) => R.saveState({ orders: { '#1450': { id: 'gid://shopify/Order/9', kind: 'branch', branch: 'WCAS', status: 'READY', poSentAt: '2026-10-05T17:05:00Z', readyAt: '2026-10-06T16:15:00Z', poNumber: 'PO-16001', done: { '#1450:branch_po': 'x', '#1450:branch_ordered': 'x', '#1450:ready': 'x', ...done } } }, shadow: {} }, file);

test("run: the customer's own \"already picked up\" reply ends it: fulfilled, thanked, no more reminders", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-')), 'state.json');
  ready1450(file, { '#1450:reminder_1': 'x', '#1450:ask_picked': 'x' });
  const sent = [];
  const fulfilled = [];
  const replies = [{ id: 'c1', from: 'Sam@Example.ca', subject: 'Re: Your order #1450 is waiting for you', receivedAt: '2026-10-12T12:36:00Z',
    text: 'Hello,\n\nThe order has already been picked up.\n\nIt was picked up on Friday last week.\n\nRegards,\nSam\n\nFrom: YourFloors Support\nSent: Monday' }];
  const io = { gql: async () => ({ orders: { pageInfo: { hasNextPage: false }, nodes: [raw1445()] } }), sendEmail: async (m) => sent.push(m), fulfill: async (ids) => fulfilled.push(ids), branchReplies: async () => replies };
  const s = await R.run({ io, now: new Date('2026-10-13T16:00:00Z'), file, m: 'all' });
  assert.deepStrictEqual(s.performed, ['#1450:fulfill', '#1450:picked_up']);
  assert.deepStrictEqual(fulfilled, [['F1']]);
  const rec = R.loadState(file).orders['#1450'];
  assert.strictEqual(rec.status, 'PICKED_UP');
  assert.strictEqual(rec.pickedUpBy.customer, true);
  await R.run({ io, now: new Date('2026-10-20T16:00:00Z'), file, m: 'all' });
  assert.strictEqual(sent.length, 1, 'the thank-you only: reminder_2 never goes');
});

test('readCustomerReply: only the order\'s own customer, past tense, nothing still to come', () => {
  const bp = require('./branch-pickup');
  const opts = { orderName: '#1450', customerEmail: 'sam@example.ca' };
  const m = (text, o = {}) => [{ id: 'x', from: 'sam@example.ca', subject: 'Re: Your order #1450 is waiting for you', receivedAt: '2026-10-12T12:00:00Z', text, ...o }];
  assert.ok(bp.readCustomerReply(m('Picked it up yesterday, thanks!'), opts));
  assert.ok(bp.readCustomerReply(m('Collected on Friday.'), opts));
  assert.strictEqual(bp.readCustomerReply(m("I haven't picked it up yet"), opts), null);
  assert.strictEqual(bp.readCustomerReply(m('I have not picked it up'), opts), null);
  assert.strictEqual(bp.readCustomerReply(m('I will get it picked up Tuesday'), opts), null);
  assert.strictEqual(bp.readCustomerReply(m('Can it be picked up Saturday?'), opts), null);
  assert.strictEqual(bp.readCustomerReply(m('When can I come? \n\nOn Mon, YourFloors wrote:\n> picked up'), opts), null, 'quoted text never counts');
  assert.strictEqual(bp.readCustomerReply(m('Picked it up', { from: 'someone@else.ca' }), opts), null, 'not the order\'s customer');
  assert.strictEqual(bp.readCustomerReply(m('Picked it up', { subject: 'Re: Your order #14501 is waiting' }), opts), null, 'another order');
});

test('run: customer and branch emails wait for business hours; Mac\'s go any time', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-')), 'state.json');
  ready1450(file);
  const sent = [];
  const io = { gql: async () => ({ orders: { pageInfo: { hasNextPage: false }, nodes: [raw1445()] } }), sendEmail: async (m) => sent.push(m), branchReplies: async () => [] };
  // Ready Tue 10-06; reminder_1 is due Fri 10-09 (3 business days). 00:00 BC = 07:00Z.
  const s1 = await R.run({ io, now: new Date('2026-10-09T07:00:00Z'), file, m: 'all' });
  assert.ok(!s1.performed.includes('#1450:reminder_1'), 'not at midnight');
  assert.ok(sent.every((x) => x.to !== 'sam@example.ca'));
  const s2 = await R.run({ io, now: new Date('2026-10-09T14:45:00Z'), file, m: 'all' });
  assert.ok(!s2.performed.includes('#1450:reminder_1'), 'not at 7:45');
  const s3 = await R.run({ io, now: new Date('2026-10-09T15:00:00Z'), file, m: 'all' });
  assert.ok(s3.performed.includes('#1450:reminder_1'), 'at 8:00 BC');
  assert.strictEqual(sent.filter((x) => x.to === 'sam@example.ca').length, 1);
});

// ── plan B pickup-checkout orders (lib/pickup-checkout.js) ──────────────────────────────────────────────────────────
const vaughan = branches.find((b) => b.code === 'WCON');
const sechelt = branches.find((b) => b.code === 'SECH');
const pcOrder = (o = {}) => ({
  ...order({ name: '#1500', title: o.title || 'Pickup at Vaughan trade counter', ship: { provinceCode: 'ON', zip: 'L4K 1A1', city: 'Vaughan' } }),
  tags: ['pickup-checkout'],
  customAttributes: o.attrs || [{ key: 'pickup_location', value: 'WCON' }, { key: 'pickup_location_id', value: vaughan.shopify_location_id.split('/').pop() }, { key: 'pickup_counter', value: 'Vaughan trade counter' }],
  fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/77', status: o.foStatus || 'OPEN', methodType: 'SHIPPING', locationId: 'gid://shopify/Location/66861301927', lines: [] }],
});
const withFlag = (fn) => { const prev = process.env.PICKUP_CHECKOUT_B; process.env.PICKUP_CHECKOUT_B = '1'; try { return fn(); } finally { if (prev === undefined) delete process.env.PICKUP_CHECKOUT_B; else process.env.PICKUP_CHECKOUT_B = prev; } };

test('plan B, flag off: a pickup-checkout order runs exactly as today (branch PO, our Ready email, no Shopify writes)', () => {
  delete process.env.PICKUP_CHECKOUT_B;
  assert.deepStrictEqual(R.classify(pcOrder(), branches), { kind: 'branch', branch: 'WCON' });
  const p = R.plan({ order: pcOrder(), rec: { kind: 'branch', branch: 'WCON', status: 'NEW', done: {} }, now: '2026-12-07T17:05:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1500:branch_po', '#1500:branch_ordered']);
  const r = R.plan({ order: pcOrder(), rec: { kind: 'branch', branch: 'WCON', status: 'PO_SENT', poSentAt: '2026-12-07T17:05:00Z', readyAt: '2026-12-08T17:00:00Z', done: {} }, now: '2026-12-08T17:05:00Z', branches });
  assert.deepStrictEqual(keys(r), ['#1500:ready']);
});

test('plan B, flag on: counter order moves to the counter with the PO, ready shows in Shopify and our email goes', () => withFlag(() => {
  assert.deepStrictEqual(R.classify(pcOrder(), branches), { kind: 'branch', branch: 'WCON' });
  const p = R.plan({ order: pcOrder(), rec: { kind: 'branch', branch: 'WCON', status: 'NEW', done: {} }, now: '2026-12-07T17:05:00Z', branches });
  assert.deepStrictEqual(keys(p), ['#1500:move_to_counter', '#1500:branch_po', '#1500:branch_ordered']);
  assert.deepStrictEqual(p.actions[0], { key: '#1500:move_to_counter', type: 'shopify_move', fulfillmentOrderIds: ['gid://shopify/FulfillmentOrder/77'], locationId: vaughan.shopify_location_id });
  assert.strictEqual(p.actions[1].branch, 'WCON');
  const r = R.plan({ order: pcOrder(), rec: { kind: 'branch', branch: 'WCON', status: 'PO_SENT', poSentAt: '2026-12-07T17:05:00Z', readyAt: '2026-12-08T17:00:00Z', done: {} }, now: '2026-12-08T17:05:00Z', branches });
  assert.deepStrictEqual(r.actions.map((a) => [a.key, a.type]), [['#1500:ready', 'customer_email'], ['#1500:shopify_progress', 'shopify_progress']]);
  assert.strictEqual(r.actions[1].note, 'Ready for pickup at Vaughan trade counter');
  // Already moved to the counter: no move. Already IN_PROGRESS: nothing more to report.
  const moved = pcOrder(); moved.fulfillmentOrders[0].locationId = vaughan.shopify_location_id;
  assert.deepStrictEqual(keys(R.plan({ order: moved, rec: { kind: 'branch', branch: 'WCON', status: 'NEW', done: {} }, now: '2026-12-07T17:05:00Z', branches })), ['#1500:branch_po', '#1500:branch_ordered']);
  const rr = R.plan({ order: pcOrder({ foStatus: 'IN_PROGRESS' }), rec: { kind: 'branch', branch: 'WCON', status: 'READY', readyAt: '2026-12-08T17:00:00Z', done: { '#1500:ready': 'x' } }, now: '2026-12-08T18:00:00Z', branches });
  assert.ok(!keys(rr).includes('#1500:shopify_progress'));
  // Picked up: fulfil (IN_PROGRESS fulfillment orders included) and thank.
  const done = R.plan({ order: pcOrder({ foStatus: 'IN_PROGRESS' }), rec: { kind: 'branch', branch: 'WCON', status: 'READY', readyAt: '2026-12-08T17:00:00Z', pickedUpAt: '2026-12-09T17:00:00Z', done: {} }, now: '2026-12-09T17:05:00Z', branches });
  assert.deepStrictEqual(done.actions.map((a) => a.type), ['fulfill', 'customer_email']);
  assert.deepStrictEqual(done.actions[0].fulfillmentOrderIds, ['gid://shopify/FulfillmentOrder/77']);
}));

test('plan B, flag on: a Coast pickup-checkout runs the shelf flow like a native Coast pickup', () => withFlag(() => {
  const o = pcOrder({ title: 'Pickup at Sechelt warehouse', attrs: [{ key: 'pickup_location', value: 'SECH' }, { key: 'pickup_location_id', value: sechelt.pickup_location_id.split('/').pop() }] });
  assert.deepStrictEqual(R.classify(o, branches), { kind: 'coast', location: 'sechelt', native: true });
  const p = R.plan({ order: o, rec: { kind: 'coast', location: 'sechelt', native: true, status: 'NEW', done: {} }, now: '2026-12-07T17:05:00Z', branches });
  assert.ok(keys(p).includes('#1500:move_to_counter'));
  assert.ok(keys(p).includes('#1500:set_aside'));
}));

test('plan B: perform calls the Shopify writes', async () => {
  const calls = [];
  const io = { reportReady: async (ids, note) => calls.push(['ready', ids, note]), moveToCounter: async (ids, loc) => { calls.push(['move', ids, loc]); return [{ moved: true }]; }, log: () => {} };
  const run = R.perform || null;
  if (!run) return; // perform is not exported in older builds
  await run({ type: 'shopify_move', fulfillmentOrderIds: ['F'], locationId: 'L' }, null, { name: '#1500' }, io);
  await run({ type: 'shopify_progress', fulfillmentOrderIds: ['F'], note: 'Ready for pickup at Vaughan trade counter' }, null, { name: '#1500' }, io);
  assert.deepStrictEqual(calls, [['move', ['F'], 'L'], ['ready', ['F'], 'Ready for pickup at Vaughan trade counter']]);
});
