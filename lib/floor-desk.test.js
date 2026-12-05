'use strict';
// Floor desk, every outside system stubbed: a paid 2-box flooring order (+ a sample piece) goes intake -> UPS quotes
// with carton dims -> labels from the Graybar Rd dock -> one UPS pickup -> order email to Unifloor with both labels
// -> Shopify fulfilment with tracking -> ShipStation shipped, with no hand step. Plus: a remote postcode that would
// lose money holds (no label bought) and resumes on Mac's "ship it"; shadow mode buys and sends nothing; pure helpers.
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
const mailed = [];
stub('./emailer', { sendEmail: async (m) => { mailed.push(m); } });

const sent = [];   // hello@ messages: { to, subject, text, files }
let draft = null; let macReply = null;
const graph = {
  bodyText: (b) => String(b?.content || ''),
  graphFetch: async (p, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    const json = (o) => ({ json: async () => o, text: async () => JSON.stringify(o) });
    if (p === '/me/messages' && opts.method === 'POST') { draft = { id: `m${sent.length + 1}`, conversationId: `c${sent.length + 1}`, to: body.toRecipients.map((r) => r.emailAddress.address), subject: body.subject, text: body.body.content, files: [] }; return json({ id: draft.id, conversationId: draft.conversationId }); }
    if (/\/attachments$/.test(p)) { draft.files.push(body.name); return json({}); }
    if (/\?\$select=hasAttachments/.test(p)) return json({ hasAttachments: draft.files.length > 0 });
    if (/\/send$/.test(p)) { sent.push(draft); return json({}); }
    if (p.startsWith('/me/messages?')) return json({ value: macReply ? [macReply] : [] });
    return json({});
  },
};
const fulfils = [];
const gql = async (q, v) => {
  if (/orders\(first: 1/.test(q)) return { data: { orders: { nodes: [{ id: 'gid://shopify/Order/1', name: '#1600', cancelledAt: null, totalShippingPriceSet: { shopMoney: { amount: '98.0' } },
    lineItems: { nodes: [
      { id: 'L1', title: 'AquaFix SPC Smart Tile — Bianco Carrara', sku: '72930', quantity: 2, discountedTotalSet: { shopMoney: { amount: '185.60' } }, customAttributes: [] },
      { id: 'L2', title: 'Order a Sample', sku: null, quantity: 1, discountedTotalSet: { shopMoney: { amount: '0.00' } }, customAttributes: [{ key: 'Sample of', value: 'AquaFix SPC Smart Tile — Loft' }] },
    ] } }] } } };
  if (/fulfillmentOrders/.test(q)) return { data: { order: { fulfillmentOrders: { nodes: [{ id: 'FO1', status: 'OPEN', lineItems: { nodes: [{ id: 'FL1', remainingQuantity: 2, lineItem: { id: 'L1' } }, { id: 'FL2', remainingQuantity: 1, lineItem: { id: 'L2' } }] } }] } } } };
  if (/fulfillmentCreate/.test(q)) { fulfils.push(v.f); return { data: { fulfillmentCreate: { fulfillment: { id: 'F1' }, userErrors: [] } } }; }
  throw new Error('unexpected gql ' + q.slice(0, 60));
};

const fd = require('./floor-desk');
const desk = require('./sample-desk');
const run = (live, extra = {}) => fd.tick({ live, gql, graph, catalogFile, log: () => {}, now: new Date('2026-12-07T18:00:00Z'), ...extra });
const reset = () => { calls.length = 0; sent.length = 0; fulfils.length = 0; mailed.length = 0; try { fs.unlinkSync(process.env.SAMPLE_DESK_STATE_FILE); } catch {} };

test('pure: classify, plan, margin, ship-it', () => {
  const cat = fd.loadCatalog(catalogFile);
  const c = fd.classifyItems([{ sku: '72930', quantity: 1 }, { sku: ' ec8261 ' }, { sku: 'X' }, { name: 'Order a Sample', options: [{ name: 'Sample of', value: 'A' }] }], cat, require('./sample-item').isSampleItem);
  assert.deepStrictEqual([c.floor.length, c.other.length, c.samples.length], [2, 1, 1]);
  const p = fd.planBoxes([{ qty: 3, carton: cat.bySku.get('72930') }]);
  assert.strictEqual(p.boxes.length, 3); assert.strictEqual(p.totalLb, 144);
  assert.strictEqual(fd.orderMargin({ goods: 92.8, shippingCharged: 49, cost: 53, labels: 69.65 }), 14.9);
  assert.ok(fd.saysShipIt('Ship it')); assert.ok(!fd.saysShipIt("don't ship it")); assert.ok(!fd.saysShipIt('hold for now'));
});

test('shadow: quotes only, buys and sends nothing', async () => {
  reset(); quote = 43.68;
  await run(false);
  assert.ok(calls.some((c) => c[2] === '/shipments/getrates'));
  assert.ok(!calls.some((c) => c[2] === '/shipments/createlabel'));
  assert.strictEqual(sent.length, 0); assert.strictEqual(fulfils.length, 0);
});

test('live: 2-box order ships end to end with no hand step', async () => {
  reset(); quote = 43.68; nextLabel = 1;
  const r = await run(true);
  const rates = calls.filter((c) => c[2] === '/shipments/getrates');
  assert.strictEqual(rates.length, 2);
  assert.deepStrictEqual(rates[0][3].dimensions, { units: 'inches', length: 25, width: 13, height: 4 });
  const buys = calls.filter((c) => c[2] === '/shipments/createlabel');
  assert.strictEqual(buys.length, 2);
  assert.strictEqual(buys[0][3].shipFrom.street1, 'Unit 170 - 6333 Graybar Rd');
  assert.deepStrictEqual(buys[0][3].dimensions, { units: 'inches', length: 25, width: 13, height: 4 });
  assert.strictEqual(buys[0][3].weight.value, 48);
  assert.strictEqual(calls.filter((c) => c[0] === 'pickup').length, 1);
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(sent[0].to, ['info@unifloor.ca', 'olivia@unifloor.ca']);
  assert.match(sent[0].subject, /^\[FLOOR-1600\] Order for UPS pickup at Graybar Rd/);
  assert.deepStrictEqual(sent[0].files, ['UPS-label-order-1600-1ZTEST1.pdf', 'UPS-label-order-1600-1ZTEST2.pdf']);
  assert.match(sent[0].text, /sample piece/); assert.match(sent[0].text, /CONF1/); assert.ok(!/—/.test(sent[0].text));
  assert.strictEqual(fulfils.length, 1);
  assert.deepStrictEqual(fulfils[0].trackingInfo, { company: 'UPS', numbers: ['1ZTEST1', '1ZTEST2'] });
  assert.ok(calls.some((c) => c[2] === '/orders/markasshipped'));
  assert.strictEqual(r.state.floor['1600'].status, 'shipped');
  assert.ok(!r.state.floor['1601'], 'mixed order with a non-parcel line is left for the pipeline');
  // a second pass buys nothing more
  const before = calls.filter((c) => c[2] === '/shipments/createlabel').length;
  await run(true);
  assert.strictEqual(calls.filter((c) => c[2] === '/shipments/createlabel').length, before);
});

test('remote postcode that would lose money holds, then ships on "ship it"', async () => {
  reset(); quote = 131.29; nextLabel = 10; macReply = null;
  let r = await run(true);
  assert.strictEqual(r.state.floor['1600'].status, 'held');
  assert.ok(!calls.some((c) => c[2] === '/shipments/createlabel'));
  assert.strictEqual(sent.length, 1); assert.deepStrictEqual(sent[0].to, [desk.MAC]);
  assert.match(sent[0].subject, /\[FLOOR-1600\]/);
  // held again next pass: no second email
  await run(true); assert.strictEqual(sent.length, 1);
  macReply = { id: 'mac1', conversationId: 'c1', subject: 'RE: [FLOOR-1600]', from: { emailAddress: { address: desk.MAC } }, receivedDateTime: new Date(Date.now() + 1000).toISOString(), body: { content: 'Ship it' } };
  r = await run(true);
  assert.strictEqual(r.state.floor['1600'].status, 'shipped');
  assert.strictEqual(calls.filter((c) => c[2] === '/shipments/createlabel').length, 2);
  macReply = null;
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
