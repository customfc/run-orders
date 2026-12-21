'use strict';
// Floor desk, every outside system stubbed. A paid 2-box flooring order (+ a sample piece): intake -> UPS quotes with
// carton dims -> STOCK CHECK to Unifloor and wait -> on "in stock": labels from the Graybar Rd dock -> one UPS pickup ->
// labels as a reply in the stock thread -> Shopify fulfilment -> ShipStation shipped. On "discontinued": refund in full
// through the auto-cancel engine (order left open) + customer email + Mac told, nothing bought. Out for now, no answer,
// and a remote postcode that would lose money all hold for Mac; "ship it" resumes. Shadow mode buys and sends nothing.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'floor-desk-'));
process.env.SAMPLE_DESK_STATE_FILE = path.join(tmp, 'state.json');
process.env.FLOOR_DESK_LABEL_DIR = path.join(tmp, 'labels');
process.env.FLOOR_DESK_LABEL_GAP_MS = '0';
process.env.FLOOR_DESK_SINCE = '2026-12-01';
const catalogFile = path.join(tmp, 'floor-parcel.json');
fs.writeFileSync(catalogFile, JSON.stringify({ profileName: 'Flooring Parcel', parcelMaxLb: 150, cartons: [
  { sku: '72930', variantId: '47462201720999', title: 'AquaFix SPC Smart Tile Bianco Carrara', vendor: 'Unifloor', supplier: 'unifloor', lb: 48, dimsIn: { length: 25, width: 13, height: 4 }, listCost: 53, price: 92.8 },
  { sku: 'EC8261', variantId: '1', title: 'AquaFix Laminate 7th Heaven', vendor: 'Unifloor', supplier: 'unifloor', lb: 48.5, dimsIn: { length: 61, width: 10, height: 3 }, listCost: 65.03, price: 113.85 },
] }));

const calls = [];
const stub = (rel, exp) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports: exp }; };
let quote = 43.68;   // UPS Standard per box; set high to simulate a remote postcode
let nextLabel = 1;
const shipTo = { name: 'Pat Tester', street1: '800 Robson St', city: 'Kelowna', state: 'BC', postalCode: 'V1Y 9T1', country: 'CA', phone: '2505550000', residential: true };
stub('./shipstation-v2', {
  CARRIER_IDS: { ups_walleted: 'se-1813879' },
  v1Request: async (method, p, body) => {
    calls.push(['ss', method, p.split('?')[0], body]);
    if (p.startsWith('/orders?')) return { status: 200, body: JSON.stringify({ pages: 1, orders: [
      { orderId: 9001, orderNumber: '1600', orderDate: '2026-12-06T10:00:00', shipTo, items: [{ sku: '72930', quantity: 2, name: 'AquaFix SPC Smart Tile — Bianco Carrara' }, { sku: null, name: 'Order a Sample', options: [{ name: 'Sample of', value: 'AquaFix SPC Smart Tile — Loft' }] }] },
      { orderId: 9002, orderNumber: '1601', orderDate: '2026-12-06T10:00:00', shipTo, items: [{ sku: 'SOMETHING-ELSE', quantity: 1, name: 'Mapei bag' }, { sku: '72930', quantity: 1 }] },
    ] }) };
    if (p === '/shipments/getrates') return { status: 200, body: JSON.stringify([{ serviceCode: 'ups_standard', shipmentCost: quote - 3, otherCost: 3 }, { serviceCode: 'ups_2nd_day_air', shipmentCost: 99, otherCost: 0 }]) };
    if (p === '/shipments/createlabel') { const i = nextLabel++; return { status: 200, body: JSON.stringify({ trackingNumber: `1ZTEST${i}`, shipmentId: 500 + i, shipmentCost: quote, insuranceCost: 0, labelData: Buffer.from('%PDF-1.4 test').toString('base64') }) }; }
    if (p === '/orders/markasshipped') return { status: 200, body: '{}' };
    if (p === '/shipments/voidlabel') return { status: 200, body: JSON.stringify({ approved: true }) };
    return { status: 404, body: '' };
  },
  bookPickup: async (a) => { calls.push(['pickup', a]); return { success: true, pickupId: 'pk1', confirmation: 'CONF1' }; },
});
stub('./audit', { log: () => {}, readRecent: () => [] });
const mailed = [];   // emailer (to Mac)
stub('./emailer', { sendEmail: async (m) => { mailed.push(m); } });
const refunds = [];
let refundEligible = true;
stub('./order-autocancel', {
  liveDeps: () => ({}),
  gather: async ({ orderNumbers, sender }) => ({ orderNumbers, sender }),
  evaluate: (facts) => (refundEligible ? { eligible: true, holds: [], plan: [{ type: 'ss_remove' }, { type: 'refund', amount: 283.6 }], facts } : { eligible: false, holds: ['order total $1,200.00 is over the $1,000.00 auto limit'], plan: [] }),
  execute: async (ev, ctx) => { refunds.push({ ev, ctx }); return { ok: true, done: ['ss_remove', 'refund'], refundId: 'R1' }; },
});

const sent = [];   // hello@ messages: { id, to, subject, text, files, replyTo }
let draft = null;
let inbox = [];    // what a thread search returns
const graph = {
  bodyText: (b) => String(b?.content || ''),
  graphFetch: async (p, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    const json = (o) => ({ json: async () => o, text: async () => JSON.stringify(o) });
    if (p === '/me/messages' && opts.method === 'POST') { draft = { id: `m${sent.length + 1}`, conversationId: `c${sent.length + 1}`, to: body.toRecipients.map((r) => r.emailAddress.address), subject: body.subject, text: body.body.content, files: [] }; return json({ id: draft.id, conversationId: draft.conversationId }); }
    const ra = p.match(/^\/me\/messages\/([^/]+)\/createReplyAll$/);
    if (ra) { draft = { id: `r${sent.length + 1}`, replyTo: decodeURIComponent(ra[1]), to: [], subject: 'RE', text: '', files: [] }; return json({ id: draft.id, body: { content: '' } }); }
    if (opts.method === 'PATCH') { draft.to = body.toRecipients.map((r) => r.emailAddress.address); draft.text = body.body.content.replace(/<[^>]+>/g, ''); return json({}); }
    if (/\/attachments$/.test(p)) { draft.files.push(body.name); return json({}); }
    if (/\?\$select=hasAttachments/.test(p)) return json({ hasAttachments: draft.files.length > 0 });
    if (/\/send$/.test(p)) { sent.push(draft); return json({}); }
    if (p.startsWith('/me/messages?')) return json({ value: inbox });
    return json({});
  },
};
const fulfils = [];
const gql = async (q, v) => {
  if (/orders\(first: 1/.test(q)) return { data: { orders: { nodes: [{ id: 'gid://shopify/Order/1', name: '#1600', email: 'pat@example.com', cancelledAt: null,
    totalShippingPriceSet: { shopMoney: { amount: '98.0' } }, totalPriceSet: { shopMoney: { amount: '283.60' } }, customer: { firstName: 'Pat' }, shippingAddress: { firstName: 'Pat' },
    lineItems: { nodes: [
      { id: 'L1', title: 'AquaFix SPC Smart Tile — Bianco Carrara', sku: '72930', quantity: 2, discountedTotalSet: { shopMoney: { amount: '185.60' } }, customAttributes: [] },
      { id: 'L2', title: 'Order a Sample', sku: null, quantity: 1, discountedTotalSet: { shopMoney: { amount: '0.00' } }, customAttributes: [{ key: 'Sample of', value: 'AquaFix SPC Smart Tile — Loft' }] },
    ] } }] } } };
  if (/fulfillmentOrders/.test(q)) return { data: { order: { fulfillmentOrders: { nodes: [{ id: 'FO1', status: 'OPEN', lineItems: { nodes: [{ id: 'FL1', remainingQuantity: 2, lineItem: { id: 'L1' } }, { id: 'FL2', remainingQuantity: 1, lineItem: { id: 'L2' } }] } }] } } } };
  if (/fulfillmentCreate/.test(q)) { fulfils.push(v.f); return { data: { fulfillmentCreate: { fulfillment: { id: 'F1' }, userErrors: [] } } }; }
  throw new Error('unexpected gql ' + q.slice(0, 60));
};
let reading = null;
const anthropic = { beta: { messages: { create: async () => ({ content: [{ type: 'tool_use', name: 'submit_reading', input: reading }] }) } } };

const fd = require('./floor-desk');
const desk = require('./sample-desk');
const MON = new Date('2026-12-07T18:00:00Z');
const run = (live, extra = {}) => fd.tick({ live, gql, graph, anthropic, catalogFile, log: () => {}, now: MON, ...extra });
const reset = () => { calls.length = 0; sent.length = 0; fulfils.length = 0; mailed.length = 0; refunds.length = 0; inbox = []; reading = null; refundEligible = true; try { fs.unlinkSync(process.env.SAMPLE_DESK_STATE_FILE); } catch {} };
const vendorSays = (text, id = 'v1') => { inbox = [{ id, conversationId: 'c1', subject: 'RE: [FLOOR-1600] Stock check', from: { emailAddress: { address: 'info@unifloor.ca' } }, receivedDateTime: '2026-12-07T19:00:00Z', body: { content: text } }]; };
const labelsBought = () => calls.filter((c) => c[2] === '/shipments/createlabel').length;

test('pure: classify, plan, margin, ship-it, stock decisions, customer email', () => {
  const cat = fd.loadCatalog(catalogFile);
  const c = fd.classifyItems([{ sku: '72930', quantity: 1 }, { sku: ' ec8261 ' }, { sku: 'X' }, { name: 'Order a Sample', options: [{ name: 'Sample of', value: 'A' }] }], cat, require('./sample-item').isSampleItem);
  assert.deepStrictEqual([c.floor.length, c.other.length, c.samples.length], [2, 1, 1]);
  const p = fd.planBoxes([{ qty: 3, carton: cat.bySku.get('72930') }]);
  assert.strictEqual(p.boxes.length, 3); assert.strictEqual(p.totalLb, 144);
  assert.strictEqual(fd.orderMargin({ goods: 92.8, shippingCharged: 49, cost: 53, labels: 69.65 }), 14.9);
  assert.ok(fd.saysShipIt('Ship it')); assert.ok(!fd.saysShipIt("don't ship it")); assert.ok(!fd.saysShipIt('hold for now'));
  assert.strictEqual(fd.decideStock({ status: 'in_stock', summary: 'yes', confident: true }).action, 'ship');
  assert.strictEqual(fd.decideStock({ status: 'discontinued', summary: 'gone', confident: true }).action, 'refund');
  assert.strictEqual(fd.decideStock({ status: 'discontinued', summary: 'gone', confident: false }).action, 'hold');
  assert.strictEqual(fd.decideStock({ status: 'temporarily_out', eta: 'mid January', summary: 'x', confident: true }).action, 'hold');
  assert.strictEqual(fd.decideStock({ status: 'partial', summary: 'x', confident: true }).action, 'hold');
  assert.strictEqual(fd.decideStock(null).action, 'hold');
  const e = fd.discontinuedEmail({ firstName: 'Pat', orderNumber: '1600', products: ['AquaFix Windsor'], amount: 283.6 });
  assert.match(e, /^Hi Pat,/); assert.match(e, /AquaFix Windsor has been discontinued/); assert.match(e, /refunded the full \$283\.60/); assert.ok(!/—/.test(e));
});

test('shadow: quotes only, asks nothing, buys and sends nothing', async () => {
  reset(); quote = 43.68;
  await run(false);
  assert.ok(calls.some((c) => c[2] === '/shipments/getrates'));
  assert.strictEqual(labelsBought(), 0);
  assert.strictEqual(sent.length, 0); assert.strictEqual(fulfils.length, 0);
});

test('live, in stock: asks first and buys nothing until Unifloor confirms, then labels go in the same thread', async () => {
  reset(); quote = 43.68; nextLabel = 1;
  let r = await run(true);
  assert.strictEqual(r.state.floor['1600'].status, 'asking');
  assert.strictEqual(labelsBought(), 0, 'no label before the stock answer');
  assert.strictEqual(fulfils.length, 0, 'no tracking to the customer before the stock answer');
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(sent[0].to, ['info@unifloor.ca', 'olivia@unifloor.ca']);
  assert.match(sent[0].subject, /^\[FLOOR-1600\] Stock check: 2 x AquaFix SPC Smart Tile/);
  assert.match(sent[0].text, /confirm you have this in stock/); assert.ok(!/—/.test(sent[0].text));
  assert.ok(!r.state.floor['1601'], 'mixed order with a non-parcel line is left for the pipeline');

  await run(true); // no reply yet: nothing happens, never asks twice
  assert.strictEqual(sent.length, 1); assert.strictEqual(labelsBought(), 0);

  vendorSays('Hi Mac, yes we have it, send the labels. Diane'); reading = { status: 'in_stock', summary: 'They have it.', confident: true };
  r = await run(true);
  const rates = calls.filter((c) => c[2] === '/shipments/getrates');
  assert.deepStrictEqual(rates[0][3].dimensions, { units: 'inches', length: 25, width: 13, height: 4 });
  const buys = calls.filter((c) => c[2] === '/shipments/createlabel');
  assert.strictEqual(buys.length, 2);
  assert.strictEqual(buys[0][3].shipFrom.street1, 'Unit 170 - 6333 Graybar Rd');
  assert.strictEqual(buys[0][3].weight.value, 48);
  assert.strictEqual(calls.filter((c) => c[0] === 'pickup').length, 1);
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[1].replyTo, 'v1', 'labels answer their stock reply');
  assert.deepStrictEqual(sent[1].to, ['info@unifloor.ca', 'olivia@unifloor.ca']);
  assert.deepStrictEqual(sent[1].files, ['UPS-label-order-1600-1ZTEST1.pdf', 'UPS-label-order-1600-1ZTEST2.pdf']);
  assert.match(sent[1].text, /sample piece/); assert.match(sent[1].text, /CONF1/);
  assert.strictEqual(fulfils.length, 1);
  assert.deepStrictEqual(fulfils[0].trackingInfo, { company: 'UPS', numbers: ['1ZTEST1', '1ZTEST2'] });
  assert.ok(calls.some((c) => c[2] === '/orders/markasshipped'));
  assert.strictEqual(r.state.floor['1600'].status, 'shipped');
  await run(true);
  assert.strictEqual(labelsBought(), 2, 'a later pass buys nothing more');
});

test('live, discontinued: refunded in full (order left open), customer emailed, Mac told, nothing bought', async () => {
  reset(); quote = 43.68;
  await run(true);
  vendorSays('Sorry, Bianco Carrara is discontinued and will not be restocked.');
  reading = { status: 'discontinued', discontinued_products: ['AquaFix SPC Smart Tile Bianco Carrara'], summary: 'Discontinued.', confident: true };
  const r = await run(true);
  assert.strictEqual(refunds.length, 1);
  assert.match(refunds[0].ctx.refundNote, /Unifloor discontinued AquaFix SPC Smart Tile Bianco Carrara/);
  assert.match(refunds[0].ctx.refundNote, /order left open/);
  assert.strictEqual(refunds[0].ev.facts.sender, 'pat@example.com');
  assert.strictEqual(labelsBought(), 0); assert.strictEqual(fulfils.length, 0);
  const cust = sent.find((m) => m.to[0] === 'pat@example.com');
  assert.ok(cust, 'customer emailed from hello@');
  assert.strictEqual(cust.subject, 'Your YourFloors order #1600');
  assert.match(cust.text, /Hi Pat,/); assert.match(cust.text, /refunded the full \$283\.60/);
  assert.strictEqual(mailed.length, 1); assert.match(mailed[0].subject, /^Floor order #1600 refunded: Unifloor discontinued it/);
  assert.match(mailed[0].text, /The customer was emailed/);
  assert.strictEqual(r.state.floor['1600'].status, 'refunded'); assert.strictEqual(r.state.floor['1600'].done, true);
  await run(true);
  assert.strictEqual(refunds.length, 1, 'never refunds twice');
});

test('live, discontinued but over the auto limit: holds for Mac, no refund', async () => {
  reset(); quote = 43.68; refundEligible = false;
  await run(true);
  vendorSays('That one is discontinued.'); reading = { status: 'discontinued', summary: 'Discontinued.', confident: true };
  const r = await run(true);
  assert.strictEqual(refunds.length, 0);
  assert.strictEqual(r.state.floor['1600'].status, 'held');
  const toMac = sent.filter((m) => m.to[0] === desk.MAC);
  assert.strictEqual(toMac.length, 1); assert.match(toMac[0].subject, /automatic refund stopped/);
});

test('live, out for now: holds for Mac; his "ship it" buys the labels and they go in the stock thread', async () => {
  reset(); quote = 43.68; nextLabel = 20;
  await run(true);
  vendorSays('Out of stock, more coming mid January.'); reading = { status: 'temporarily_out', eta: 'mid January', summary: 'Out until mid January.', confident: true };
  let r = await run(true);
  assert.strictEqual(r.state.floor['1600'].status, 'held'); assert.strictEqual(labelsBought(), 0);
  assert.match(sent[sent.length - 1].subject, /out of stock for now \(mid January\)/);
  inbox = [{ id: 'mac1', conversationId: 'c2', subject: 'RE: [FLOOR-1600]', from: { emailAddress: { address: desk.MAC } }, receivedDateTime: new Date(Date.now() + 1000).toISOString(), body: { content: 'Ship it' } }];
  r = await run(true);
  assert.strictEqual(r.state.floor['1600'].status, 'shipped');
  assert.strictEqual(labelsBought(), 2);
  assert.strictEqual(sent[sent.length - 1].replyTo, 'v1');
});

test('live, no answer: one chase after 2 business days, Mac after 2 more', async () => {
  reset(); quote = 43.68;
  await run(true);
  inbox = [{ id: 'm1', conversationId: 'c1', subject: '[FLOOR-1600] Stock check', from: { emailAddress: { address: desk.HELLO } }, sentDateTime: '2026-12-07T18:00:00Z', body: { content: 'ask' } }];
  await run(true, { now: new Date('2026-12-08T18:00:00Z') });
  assert.strictEqual(sent.length, 1, 'too soon to chase');
  await run(true, { now: new Date('2026-12-10T18:00:00Z') });
  assert.strictEqual(sent.length, 2); assert.strictEqual(sent[1].replyTo, 'm1'); assert.match(sent[1].text, /following up/);
  await run(true, { now: new Date('2026-12-11T18:00:00Z') });
  assert.strictEqual(sent.length, 2, 'one chase only');
  const r = await run(true, { now: new Date('2026-12-14T18:00:00Z') });
  assert.strictEqual(r.state.floor['1600'].status, 'held');
  assert.strictEqual(sent[2].to[0], desk.MAC); assert.match(sent[2].subject, /has not answered the stock check/);
});

test('remote postcode that would lose money holds before asking; "ship it" then asks for stock', async () => {
  reset(); quote = 131.29; nextLabel = 10;
  let r = await run(true);
  assert.strictEqual(r.state.floor['1600'].status, 'held');
  assert.strictEqual(labelsBought(), 0);
  assert.strictEqual(sent.length, 1); assert.deepStrictEqual(sent[0].to, [desk.MAC]);
  assert.match(sent[0].subject, /\[FLOOR-1600\]/);
  await run(true); assert.strictEqual(sent.length, 1, 'held again next pass: no second email');
  inbox = [{ id: 'mac1', conversationId: 'c1', subject: 'RE: [FLOOR-1600]', from: { emailAddress: { address: desk.MAC } }, receivedDateTime: new Date(Date.now() + 1000).toISOString(), body: { content: 'Ship it' } }];
  r = await run(true);
  assert.strictEqual(r.state.floor['1600'].status, 'asking', 'Mac overrode the cost, the stock check still runs');
  assert.match(sent[sent.length - 1].subject, /Stock check/);
  assert.strictEqual(labelsBought(), 0);
});

test('bag declared weight: 50.04/50.05 lb -> 50, real heavy keeps its weight', () => {
  const { declaredWeight, planPackages } = require('./package-split');
  assert.deepStrictEqual(declaredWeight({ value: 22.7, units: 'kilograms' }), { value: 50, units: 'pounds' });
  assert.deepStrictEqual(declaredWeight({ value: 800.64, units: 'ounces' }), { value: 50, units: 'pounds' });
  assert.strictEqual(declaredWeight(50.05), 50);
  assert.deepStrictEqual(declaredWeight({ value: 52.92, units: 'pounds' }), { value: 52.92, units: 'pounds' });
  assert.deepStrictEqual(declaredWeight({ value: 49, units: 'pounds' }), { value: 49, units: 'pounds' });
  const pk = planPackages([{ sku: '001005021', name: 'Kerabond 50 lb', quantity: 1, weight: { value: 50.05, units: 'pounds' } }], { value: 50.05, units: 'pounds' });
  assert.strictEqual(pk.length, 1); assert.strictEqual(pk[0].totalWeight.value, 50);
});
