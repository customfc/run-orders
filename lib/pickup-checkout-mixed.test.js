// Plan B mixed pickup-checkout orders (lib/pickup-checkout.js, Mac 2026-12-21): one Shopify order, the full-length trims
// picked up at a counter, the rest shipped. The trims follow the counter flow, the rest the normal label path.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.PICKUP_SECRET = process.env.PICKUP_SECRET || 'test-secret';
const pc = require('./pickup-checkout');
const lf = require('./local-fulfillment');
const R = require('./pickup-runner');
const fd = require('./floor-desk');

const branches = R.loadBranches();
const vaughan = branches.find((b) => b.code === 'WCON');
const sechelt = branches.find((b) => b.code === 'SECH');
const FO_TRIMS = 'gid://shopify/FulfillmentOrder/801';
const FO_SHIP = 'gid://shopify/FulfillmentOrder/802';

const withFlag = (fn) => async () => {
  const prev = process.env.PICKUP_CHECKOUT_B;
  process.env.PICKUP_CHECKOUT_B = '1';
  try { return await fn(); } finally { if (prev === undefined) delete process.env.PICKUP_CHECKOUT_B; else process.env.PICKUP_CHECKOUT_B = prev; }
};
const flagOff = (fn) => async () => {
  const prev = process.env.PICKUP_CHECKOUT_B;
  delete process.env.PICKUP_CHECKOUT_B;
  try { return await fn(); } finally { if (prev !== undefined) process.env.PICKUP_CHECKOUT_B = prev; }
};

/** The paid order as the runner's ORDER_FIELDS query returns it: what Shopify makes of a mixed yf-pickup draft. */
function raw(o = {}) {
  const counter = o.counter || { code: 'WCON', id: vaughan.shopify_location_id.split('/').pop(), name: 'Vaughan trade counter' };
  const trim = { current: 2, unfulfilled: 2, ...(o.trim || {}) };
  const ship = { unfulfilled: 1, ...(o.ship || {}) };
  return {
    id: 'gid://shopify/Order/1600', name: '#1600', createdAt: '2026-12-07T16:58:00Z', processedAt: '2026-12-07T16:58:00Z', cancelledAt: null,
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: o.display || 'UNFULFILLED', email: 'sam@example.ca',
    tags: ['pickup-checkout', 'pickup-checkout-mixed'],
    risk: { recommendation: 'ACCEPT', assessments: [{ riskLevel: 'LOW', facts: [] }] },
    customer: { firstName: 'Sam', lastName: 'Lee', email: 'sam@example.ca' },
    shippingAddress: { firstName: 'Sam', lastName: 'Lee', city: 'Toronto', provinceCode: 'ON', zip: 'M5V 1A1' },
    shippingLines: { nodes: [{ title: 'Standard' }] },
    customAttributes: [{ key: 'pickup_lines_location', value: counter.code }, { key: 'pickup_lines_location_id', value: counter.id },
      { key: 'pickup_lines_counter', value: counter.name }, { key: 'pickup_lines', value: 'J60BW x 2' }],
    lineItems: { nodes: [
      { id: 'gid://shopify/LineItem/1', sku: 'J60BW', name: 'Schluter JOLLY Edge Trim (Bright White / 1/4" (6 mm))', quantity: 2, currentQuantity: trim.current, unfulfilledQuantity: trim.unfulfilled,
        requiresShipping: false, customAttributes: [{ key: 'Pick up at', value: counter.name }, { key: '_pickup_location', value: counter.code }, { key: '_variant_id', value: '51434674585767' }], variant: null },
      { id: 'gid://shopify/LineItem/2', sku: '01476', name: 'Liberty HydroGen 5 Click Vinyl Plank', quantity: 1, currentQuantity: 1, unfulfilledQuantity: ship.unfulfilled,
        requiresShipping: true, customAttributes: [], variant: { product: { productType: 'Vinyl Plank', metafield: null } } },
    ] },
    fulfillmentOrders: { nodes: [
      { id: FO_TRIMS, status: o.trimFo || 'OPEN', deliveryMethod: { methodType: 'NONE' }, assignedLocation: { location: { id: 'gid://shopify/Location/66861301927' } },
        lineItems: { nodes: [{ id: 'gid://shopify/FulfillmentOrderLineItem/11', remainingQuantity: trim.unfulfilled, lineItem: { id: 'gid://shopify/LineItem/1' } }] } },
      { id: FO_SHIP, status: o.shipFo || 'OPEN', deliveryMethod: { methodType: o.shipMethod || 'SHIPPING' }, assignedLocation: { location: { id: 'gid://shopify/Location/66861301927' } },
        lineItems: { nodes: [{ id: 'gid://shopify/FulfillmentOrderLineItem/12', remainingQuantity: ship.unfulfilled, lineItem: { id: 'gid://shopify/LineItem/2' } }] } },
    ] },
  };
}
const keys = (p) => p.actions.map((a) => a.key);

// ── lib/pickup-checkout.js ──────────────────────────────────────────────────────────────────────────────────────────
test('pickup-checkout: mixed vs whole-cart, pickup lines, counter, REST shape', () => {
  const o = R.normalize(raw());
  assert.strictEqual(pc.isMixed(o), true);
  assert.strictEqual(pc.isPickupCheckout(o), false, 'a mixed order is not a whole-cart pickup');
  assert.strictEqual(pc.isPickupCheckout({ tags: ['pickup-checkout'] }), true);
  assert.deepStrictEqual(o.lines.filter(pc.isPickupLine).map((l) => l.sku), ['J60BW']);
  // A shipped line carrying the marker, or a non-shipping line without it, is not a pickup line.
  assert.strictEqual(pc.isPickupLine({ requiresShipping: true, attrs: [{ key: '_pickup_location', value: 'WCON' }] }), false);
  assert.strictEqual(pc.isPickupLine({ requiresShipping: false, attrs: [] }), false);
  assert.deepStrictEqual(pc.mixedCounter(o), { code: 'WCON', locationId: vaughan.shopify_location_id, name: 'Vaughan trade counter' });
  // fetchShopifyOrder's REST shape (tags as a string, note_attributes as noteAttributes).
  assert.strictEqual(pc.isMixed({ tags: 'pickup-checkout, pickup-checkout-mixed', noteAttributes: [] }), true);
  assert.strictEqual(pc.isMixed({ tags: 'pickup-checkout', noteAttributes: [{ key: 'pickup_lines_location', value: 'WCON' }] }), true);
  assert.strictEqual(pc.isMixed({ tags: 'pickup-checkout', noteAttributes: [{ key: 'pickup_location', value: 'WCON' }] }), false);
});

test('pickupPart: only the trims and their own fulfillment order; fulfilled means the trims are', () => {
  const p = pc.pickupPart(R.normalize(raw()));
  assert.deepStrictEqual(p.lines.map((l) => l.sku), ['J60BW']);
  assert.deepStrictEqual(p.fulfillmentOrders.map((f) => f.id), [FO_TRIMS]);
  assert.strictEqual(p.fulfillment, 'UNFULFILLED');
  assert.strictEqual(p.part, 'pickup_lines');
  // The shipped part going out doesn't make the trims picked up; the trims' own fulfilment does.
  assert.strictEqual(pc.pickupPart(R.normalize(raw({ ship: { unfulfilled: 0 }, shipFo: 'CLOSED', display: 'PARTIALLY_FULFILLED' }))).fulfillment, 'UNFULFILLED');
  assert.strictEqual(pc.pickupPart(R.normalize(raw({ trim: { unfulfilled: 0 }, trimFo: 'CLOSED', display: 'PARTIALLY_FULFILLED' }))).fulfillment, 'FULFILLED');
  assert.strictEqual(pc.pickupPart(R.normalize(raw({ trim: { unfulfilled: 1 } }))).fulfillment, 'PARTIALLY_FULFILLED');
});

test('needsPoLookup: only a mixed order, flag on, with a tracking number, whose SO exists without a PO- candidate', withFlag(() => {
  const mixed = { tags: 'pickup-checkout, pickup-checkout-mixed' };
  assert.strictEqual(pc.needsPoLookup({ skipped: true, existingCandidates: ['SO-123 ("#1600", ...)'] }, mixed, '1Z9'), true);
  assert.strictEqual(pc.needsPoLookup({ skipped: true, existingCandidates: ['PO-555'] }, mixed, '1Z9'), false);
  assert.strictEqual(pc.needsPoLookup({ skipped: true, existingCandidates: ['SO-1'] }, mixed, null), false);
  assert.strictEqual(pc.needsPoLookup({ skipped: false }, mixed, '1Z9'), false);
  assert.strictEqual(pc.needsPoLookup({ skipped: true, existingCandidates: ['SO-1'] }, { tags: 'pickup-checkout' }, '1Z9'), false);
  delete process.env.PICKUP_CHECKOUT_B;
  assert.strictEqual(pc.needsPoLookup({ skipped: true, existingCandidates: ['SO-1'] }, mixed, '1Z9'), false);
}));

// ── label guard (lib/local-fulfillment.js) ──────────────────────────────────────────────────────────────────────────
// The signal for the ShipStation order of one fulfillment order, as localSignalFor builds it.
const sig = (methodType, fos = [['SHIPPING', 'OPEN'], ['NONE', 'OPEN']], extra = {}) => ({
  orderName: '#1600', methodType, location: 'Ontario Warehouse', tags: ['pickup-checkout', 'pickup-checkout-mixed'],
  customAttributes: raw().customAttributes, shippingLines: ['Standard'], cancelledAt: null,
  lineItems: [{ quantity: 2, currentQuantity: 2 }, { quantity: 1, currentQuantity: 1 }], lineItemsComplete: true, transactions: [],
  fulfillmentOrders: fos.map(([t, s]) => ({ methodType: t, location: 'Ontario Warehouse', status: s })), ...extra,
});

test('label guard, flag off: a mixed order is held (SHIPPING + NONE is unknown), nothing ships wrong', flagOff(() => {
  const v = lf.classifyLocal(sig('SHIPPING'));
  assert.strictEqual(v.action, 'hold');
  assert.strictEqual(v.kind, 'UNKNOWN');
}));

test('label guard, flag on: the shipped part ships, a NONE part never gets a label, native pickup is held', withFlag(() => {
  assert.deepStrictEqual(lf.classifyLocal(sig('SHIPPING')), { action: 'ship', kind: 'SHIPPING', location: null, reason: null });
  // Trims already picked up (their fulfillment order closed): the tag must not turn the shipped part into a pickup.
  assert.strictEqual(lf.classifyLocal(sig('SHIPPING', [['SHIPPING', 'OPEN'], ['NONE', 'CLOSED']])).action, 'ship');
  const none = lf.classifyLocal(sig('NONE'));
  assert.strictEqual(none.action, 'local');
  assert.strictEqual(none.kind, 'PICKUP_LINES');
  const native = lf.classifyLocal(sig('PICK_UP', [['PICK_UP', 'OPEN'], ['NONE', 'OPEN']]));
  assert.strictEqual(native.action, 'hold');
  assert.strictEqual(native.kind, 'MIXED');
  // A whole-cart pickup-checkout order is still a pickup (the 2026-12-04 behaviour).
  const whole = lf.classifyLocal({ ...sig('SHIPPING', [['SHIPPING', 'OPEN']]), tags: ['pickup-checkout'], customAttributes: [], shippingLines: ['Pickup at Vaughan trade counter'] });
  assert.strictEqual(whole.action, 'local');
  assert.strictEqual(whole.kind, 'MARKER');
}));

test('label guard, flag on: localVerdict through the FulfillmentOrder lookup of the ShipStation order key', withFlag(async () => {
  const o = raw();
  const gql = async (q, vars) => {
    const fo = o.fulfillmentOrders.nodes.find((f) => f.id === vars.id);
    return { data: { node: { deliveryMethod: fo.deliveryMethod, assignedLocation: { name: 'Ontario Warehouse' }, status: fo.status,
      order: { id: o.id, name: o.name, tags: o.tags, customAttributes: o.customAttributes, shippingLines: o.shippingLines, cancelledAt: null,
        lineItems: { nodes: o.lineItems.nodes.map((l) => ({ quantity: l.quantity, currentQuantity: l.currentQuantity })), pageInfo: { hasNextPage: false } },
        transactions: [{ kind: 'SALE', status: 'SUCCESS', amountSet: { shopMoney: { amount: '142.75' } } }],
        fulfillmentOrders: { nodes: o.fulfillmentOrders.nodes.map((f) => ({ deliveryMethod: f.deliveryMethod, assignedLocation: { name: 'Ontario Warehouse' }, status: f.status })) } } } } };
  };
  assert.strictEqual((await lf.localVerdict({ orderKey: '1600-802', orderNumber: '1600' }, gql)).action, 'ship');
  assert.strictEqual((await lf.localVerdict({ orderKey: '1600-801', orderNumber: '1600' }, gql)).kind, 'PICKUP_LINES');
}));

// ── pickup runner (lib/pickup-runner.js) ────────────────────────────────────────────────────────────────────────────
test('runner classify: flag off ignores a mixed order; flag on makes the trims a counter pickup', async () => {
  await flagOff(() => assert.deepStrictEqual(R.classify(R.normalize(raw()), branches), { kind: null }))();
  await withFlag(() => {
    assert.deepStrictEqual(R.classify(R.normalize(raw()), branches), { kind: 'branch', branch: 'WCON', part: 'pickup_lines' });
    const coast = R.classify(R.normalize(raw({ counter: { code: 'SECH', id: sechelt.pickup_location_id.split('/').pop(), name: 'Sechelt warehouse' } })), branches);
    assert.deepStrictEqual(coast, { kind: 'coast', location: 'sechelt', native: true, part: 'pickup_lines' });
    assert.strictEqual(R.classify(R.normalize(raw({ counter: { code: 'ZZZZ', id: '1', name: 'x' } })), branches).kind, 'hold');
    assert.strictEqual(R.classify(R.normalize(raw({ shipMethod: 'PICK_UP' })), branches).kind, 'hold');
  })();
});

test('runner plan on the trims: PO and emails for the trims only, no Shopify move or progress, fulfils only their order', withFlag(() => {
  const rec = { kind: 'branch', branch: 'WCON', part: 'pickup_lines', status: 'NEW', done: {} };
  const view = pc.pickupPart(R.normalize(raw()));
  const facts = { lines: view.lines.map((l) => ({ sku: l.sku, name: l.name, prosolSku: l.sku, quantity: l.current })), stock: { status: 'READY', lines: [] }, poNumber: 'PO-099600' };
  const p = R.plan({ order: view, rec, now: '2026-12-07T17:05:00Z', branches, facts });
  assert.deepStrictEqual(keys(p), ['#1600:branch_po', '#1600:branch_ordered']);
  const po = p.actions[0];
  assert.deepStrictEqual(po.poSlipData.items.map((i) => i.sku), ['J60BW']);
  assert.match(po.email.body, /J60BW/);
  assert.doesNotMatch(po.email.body, /01476|Vinyl Plank/);
  // Ready: our email, and nothing Shopify-side (the trims' fulfillment order is NONE, not a pickup).
  const r = R.plan({ order: view, rec: { ...rec, status: 'PO_SENT', poSentAt: '2026-12-07T17:05:00Z', readyAt: '2026-12-08T17:00:00Z' }, now: '2026-12-08T17:05:00Z', branches });
  assert.deepStrictEqual(r.actions.map((a) => [a.key, a.type]), [['#1600:ready', 'customer_email']]);
  // The shipped part goes out: the trims are not picked up because of it.
  const shipped = pc.pickupPart(R.normalize(raw({ ship: { unfulfilled: 0 }, shipFo: 'CLOSED', display: 'PARTIALLY_FULFILLED' })));
  const s = R.plan({ order: shipped, rec: { ...rec, status: 'READY', readyAt: '2026-12-08T17:00:00Z', done: { '#1600:ready': 'x' } }, now: '2026-12-08T18:00:00Z', branches });
  assert.deepStrictEqual(s.patch, {});
  assert.ok(!s.actions.some((a) => a.type === 'fulfill' || a.message === 'counter_picked_up'));
  // Picked up (branch reply or Mac's tap): fulfil the trims' fulfillment order only, then thank.
  const d = R.plan({ order: view, rec: { ...rec, status: 'READY', readyAt: '2026-12-08T17:00:00Z', pickedUpAt: '2026-12-09T17:00:00Z' }, now: '2026-12-09T17:05:00Z', branches });
  assert.deepStrictEqual(d.actions.map((a) => a.type), ['fulfill', 'customer_email']);
  assert.deepStrictEqual(d.actions[0].fulfillmentOrderIds, [FO_TRIMS]);
  // Staff fulfilled the trims in Shopify themselves: picked up, thank-you, no second fulfilment.
  const staff = pc.pickupPart(R.normalize(raw({ trim: { unfulfilled: 0 }, trimFo: 'CLOSED', display: 'PARTIALLY_FULFILLED' })));
  const t = R.plan({ order: staff, rec: { ...rec, status: 'READY', readyAt: '2026-12-08T17:00:00Z' }, now: '2026-12-09T17:05:00Z', branches });
  assert.deepStrictEqual(t.actions.map((a) => a.message || a.type), ['counter_picked_up']);
  assert.strictEqual(t.patch.status, 'PICKED_UP');
}));

test('runner plan: trims removed from the order after the PO went out: Mac is told, the pickup ends; before: it just ends', withFlag(() => {
  const gone = pc.pickupPart(R.normalize(raw({ trim: { current: 0, unfulfilled: 0 } })));
  const after = R.plan({ order: gone, rec: { kind: 'branch', branch: 'WCON', part: 'pickup_lines', status: 'PO_SENT', poSentAt: '2026-12-07T17:05:00Z', done: {} }, now: '2026-12-08T17:05:00Z', branches });
  assert.deepStrictEqual(keys(after), ['#1600:trims_removed']);
  assert.strictEqual(after.patch.status, 'CANCELLED');
  const before = R.plan({ order: gone, rec: { kind: 'branch', branch: 'WCON', part: 'pickup_lines', status: 'NEW', done: {} }, now: '2026-12-08T17:05:00Z', branches });
  assert.deepStrictEqual(before, { actions: [], patch: { status: 'CANCELLED' } });
}));

test('runner run(): stock check and PO email cover the trims only; the record keeps to the trims with the flag off later', withFlag(async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-mixed-')), 'state.json');
  let shopify = raw();
  const stockAsked = [];
  const sent = [];
  const fulfilled = [];
  const io = {
    gql: async (q) => (q.includes('orders(first') ? { orders: { pageInfo: { hasNextPage: false }, nodes: [shopify] } } : { order: shopify }),
    branchStock: async (lines, code) => { stockAsked.push(lines.map((l) => l.sku)); return { [code]: { J60BW: 50 } }; },
    ensurePo: async () => 'PO-099600',
    sendEmail: async (m) => { sent.push(m); },
    fulfill: async (ids) => { fulfilled.push(ids); },
    log: () => {},
  };
  // Monday 10:05 Pacific: business hours, so customer emails go too.
  const out = await R.run({ io, now: new Date('2026-12-07T18:05:00Z'), file, branches, m: 'all' });
  assert.deepStrictEqual(out.errors, []);
  assert.deepStrictEqual(stockAsked, [['J60BW']]);
  const poMail = sent.find((m) => /klazzarotto|prosol/i.test(String(m.to)));
  assert.ok(poMail, 'the branch PO email went');
  assert.match(poMail.text, /J60BW/);
  assert.doesNotMatch(poMail.text, /01476/);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8')).orders['#1600'];
  assert.strictEqual(rec.part, 'pickup_lines');
  assert.strictEqual(rec.status, 'PO_SENT');
  // Later the flag is switched off and the branch says it was picked up: still only the trims are fulfilled.
  delete process.env.PICKUP_CHECKOUT_B;
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.orders['#1600'].pickedUpAt = '2026-12-09T17:00:00Z';
  fs.writeFileSync(file, JSON.stringify(st));
  shopify = raw({ ship: { unfulfilled: 0 }, shipFo: 'CLOSED', display: 'PARTIALLY_FULFILLED' });
  await R.run({ io, now: new Date('2026-12-09T18:05:00Z'), file, branches, m: 'all' });
  assert.deepStrictEqual(fulfilled, [[FO_TRIMS]]);
}));

// ── floor desk (lib/floor-desk.js) ──────────────────────────────────────────────────────────────────────────────────
test('floor desk: a mixed order\'s trims are not the desk\'s lines with the flag on', async () => {
  const o = raw();
  const gql = async () => ({ data: { orders: { nodes: [{ id: o.id, name: o.name, cancelledAt: null, displayFulfillmentStatus: 'UNFULFILLED', totalShippingPriceSet: { shopMoney: { amount: '39.99' } },
    lineItems: { nodes: o.lineItems.nodes.map((l) => ({ id: l.id, title: l.name, sku: l.sku, quantity: l.quantity, requiresShipping: l.requiresShipping, discountedTotalSet: { shopMoney: { amount: '10.00' } }, customAttributes: l.customAttributes })) } }] } } });
  await flagOff(async () => assert.deepStrictEqual((await fd.shopifyFloorOrder('1600', gql)).lines.map((l) => l.sku), ['J60BW', '01476']))();
  await withFlag(async () => assert.deepStrictEqual((await fd.shopifyFloorOrder('1600', gql)).lines.map((l) => l.sku), ['01476']))();
});
