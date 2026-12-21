#!/usr/bin/env node
/**
 * Dry run of a plan B pickup-checkout order through run-orders, on a synthetic order. No network, no state file,
 * no email: Shopify reads are faked, and plan() is pure.
 *   1. the label guard (lib/local-fulfillment.js localVerdict, what scripts/shipstation/run-orders.js calls before
 *      any order can reach a courier label)
 *   2. the pickup runner (lib/pickup-runner.js classify + plan) across the whole life of the order:
 *      paid -> PO to the branch -> branch asked "ready yet?" -> ready -> "picked up yet?" -> picked up
 * It runs each step with PICKUP_CHECKOUT_B off and on.
 * The synthetic order is what Shopify sends for a paid draft from ~/daddy-dev/yf-pickup (see lib/pickup-checkout.js).
 *
 *   node scripts/ops/pickup-checkout-dryrun.js [--counter WCON|SECH|...] [--mixed]
 *
 * --mixed: a mixed order instead (Mac 2026-12-21): trims picked up at the counter, a box of flooring shipped, one
 * payment. The trims are a custom line with no shipping on their own NONE fulfillment order (ShipStation never imports
 * it); the flooring is on a SHIPPING fulfillment order with the rate the buyer chose.
 */
'use strict';

const path = require('path');
process.env.PICKUP_SECRET = process.env.PICKUP_SECRET || 'dry-run';
const lf = require(path.join(__dirname, '..', '..', 'lib', 'local-fulfillment'));
const R = require(path.join(__dirname, '..', '..', 'lib', 'pickup-runner'));

const branches = R.loadBranches();
const code = (process.argv.includes('--counter') ? process.argv[process.argv.indexOf('--counter') + 1] : 'WCON').toUpperCase();
const b = branches.find((x) => x.code === code);
if (!b) throw new Error(`no branch ${code}`);
// A pickup_checkout_only branch (2026-12-21) is no Shopify location: the endpoint sends no *_location_id for it.
const locGid = (b.coast ? b.pickup_location_id : b.shopify_location_id) || null;
const counterName = b.coast ? (code === 'SECH' ? 'Sechelt warehouse' : 'Powell River showroom') : `${b.pickup_label} trade counter`;

// Raw Shopify order, as the runner's ORDER_FIELDS query returns it for a paid pickup-checkout draft.
const FO = 'gid://shopify/FulfillmentOrder/900000001';
const MIXED = process.argv.includes('--mixed');
const FO_SHIP = 'gid://shopify/FulfillmentOrder/900000002';
// The mixed order: what Shopify makes of a mixed yf-pickup draft once paid.
const rawMixed = (trimFo = 'OPEN', shipFo = 'OPEN') => ({
  id: 'gid://shopify/Order/900000001', name: '#9001', createdAt: '2026-12-07T16:58:00Z', processedAt: '2026-12-07T16:58:00Z', cancelledAt: null,
  displayFinancialStatus: 'PAID', displayFulfillmentStatus: shipFo === 'CLOSED' ? 'PARTIALLY_FULFILLED' : 'UNFULFILLED', email: 'pat.example@example.com',
  tags: ['pickup-checkout', 'pickup-checkout-mixed'],
  risk: { recommendation: 'ACCEPT', assessments: [{ riskLevel: 'LOW', facts: [] }] },
  customer: { firstName: 'Pat', lastName: 'Example', email: 'pat.example@example.com' },
  shippingAddress: { firstName: 'Pat', lastName: 'Example', city: 'Toronto', provinceCode: 'ON', zip: 'M5V 1A1' },
  shippingLines: { nodes: [{ title: 'Standard' }] },
  customAttributes: [{ key: 'pickup_lines_location', value: code }, ...(locGid ? [{ key: 'pickup_lines_location_id', value: locGid.split('/').pop() }] : []), { key: 'pickup_lines_counter', value: counterName }, { key: 'pickup_lines', value: 'J100AE x 2' }],
  lineItems: { nodes: [
    { id: 'gid://shopify/LineItem/1', sku: 'J100AE', name: 'Schluter JOLLY 10 mm', quantity: 2, currentQuantity: 2, unfulfilledQuantity: trimFo === 'CLOSED' ? 0 : 2, requiresShipping: false,
      customAttributes: [{ key: 'Pick up at', value: counterName }, { key: '_pickup_location', value: code }, { key: '_variant_id', value: '1' }], variant: null },
    { id: 'gid://shopify/LineItem/2', sku: '01476', name: 'Liberty HydroGen 5 Click Vinyl Plank', quantity: 1, currentQuantity: 1, unfulfilledQuantity: shipFo === 'CLOSED' ? 0 : 1, requiresShipping: true,
      customAttributes: [], variant: { product: { productType: 'Vinyl Plank', metafield: null } } },
  ] },
  fulfillmentOrders: { nodes: [
    { id: FO, status: trimFo, deliveryMethod: { methodType: 'NONE' }, assignedLocation: { location: { id: 'gid://shopify/Location/66861301927' } }, lineItems: { nodes: [{ id: 'gid://shopify/FulfillmentOrderLineItem/1', remainingQuantity: 2, lineItem: { id: 'gid://shopify/LineItem/1' } }] } },
    { id: FO_SHIP, status: shipFo, deliveryMethod: { methodType: 'SHIPPING' }, assignedLocation: { location: { id: 'gid://shopify/Location/66861301927' } }, lineItems: { nodes: [{ id: 'gid://shopify/FulfillmentOrderLineItem/2', remainingQuantity: 1, lineItem: { id: 'gid://shopify/LineItem/2' } }] } },
  ] },
});
const raw = (foStatus = 'OPEN', foLoc = 'gid://shopify/Location/66861301927', fulfilled = false) => (MIXED ? rawMixed(fulfilled ? 'CLOSED' : 'OPEN') : {
  id: 'gid://shopify/Order/900000001', name: '#9001', createdAt: '2026-12-07T16:58:00Z', processedAt: '2026-12-07T16:58:00Z', cancelledAt: null,
  displayFinancialStatus: 'PAID', displayFulfillmentStatus: fulfilled ? 'FULFILLED' : 'UNFULFILLED', email: 'pat.example@example.com',
  tags: ['pickup-checkout'],
  risk: { recommendation: 'ACCEPT', assessments: [{ riskLevel: 'LOW', facts: [] }] },
  customer: { firstName: 'Pat', lastName: 'Example', email: 'pat.example@example.com' },
  shippingAddress: { firstName: 'Pat', lastName: 'Example', city: 'Toronto', provinceCode: 'ON', zip: 'M5V 1A1' },
  shippingLines: { nodes: [{ title: `Pickup at ${counterName}` }] },
  customAttributes: [{ key: 'pickup_location', value: code }, ...(locGid ? [{ key: 'pickup_location_id', value: locGid.split('/').pop() }] : []), { key: 'pickup_counter', value: counterName }],
  lineItems: { nodes: [
    { id: 'gid://shopify/LineItem/1', sku: 'J100AE', name: 'Schluter JOLLY 10 mm', quantity: 2, currentQuantity: 2, unfulfilledQuantity: 2, variant: { product: { productType: 'Schluter Profile', metafield: { value: 'only' } } } },
    { id: 'gid://shopify/LineItem/2', sku: '1462500021', name: 'MAPEI ECO 185 5 gal', quantity: 1, currentQuantity: 1, unfulfilledQuantity: 1, variant: { product: { productType: 'Adhesive', metafield: { value: 'ok' } } } },
  ] },
  fulfillmentOrders: { nodes: [{ id: FO, status: foStatus, deliveryMethod: { methodType: 'SHIPPING' }, assignedLocation: { location: { id: foLoc } }, lineItems: { nodes: [] } }] },
});

// The label guard's own lookup, faked: Shopify answers the FulfillmentOrder node query with the same order.
const fakeGql = async (q, vars = {}) => {
  const o = raw();
  const fo = o.fulfillmentOrders.nodes.find((f) => f.id === vars.id) || o.fulfillmentOrders.nodes[0];
  if (MIXED) {
    return { data: { node: { deliveryMethod: fo.deliveryMethod, assignedLocation: { name: 'Ontario Warehouse' }, status: fo.status,
      order: { id: o.id, name: o.name, tags: o.tags, customAttributes: o.customAttributes, shippingLines: o.shippingLines, cancelledAt: null,
        lineItems: { nodes: o.lineItems.nodes.map((l) => ({ quantity: l.quantity, currentQuantity: l.currentQuantity })), pageInfo: { hasNextPage: false } },
        transactions: [{ kind: 'SALE', status: 'SUCCESS', amountSet: { shopMoney: { amount: '150.00' } } }],
        fulfillmentOrders: { nodes: o.fulfillmentOrders.nodes.map((f) => ({ deliveryMethod: f.deliveryMethod, assignedLocation: { name: 'Ontario Warehouse' }, status: f.status })) } } } } };
  }
  return { data: { node: { deliveryMethod: { methodType: 'SHIPPING' }, assignedLocation: { name: 'Ontario Warehouse' }, status: 'OPEN',
    order: { id: o.id, name: o.name, tags: o.tags, customAttributes: o.customAttributes, shippingLines: o.shippingLines, cancelledAt: null,
      lineItems: { nodes: o.lineItems.nodes.map((l) => ({ quantity: l.quantity, currentQuantity: l.currentQuantity })), pageInfo: { hasNextPage: false } },
      transactions: [{ kind: 'SALE', status: 'SUCCESS', amountSet: { shopMoney: { amount: '150.00' } } }],
      fulfillmentOrders: { nodes: [{ deliveryMethod: { methodType: 'SHIPPING' }, assignedLocation: { name: 'Ontario Warehouse' }, status: 'OPEN' }] } } } } };
};

const show = (label, p) => {
  console.log(`  ${label}`);
  if (!p.actions.length) console.log('      (nothing)');
  for (const a of p.actions) {
    const to = a.type === 'branch_po' ? `PO email To Prosol (Kaitlyn), cc ${a.cc}` : a.type === 'branch_ask' ? `to ${a.to}: "${a.text.split('\n\n')[1]}"`
      : a.type === 'customer_email' ? `${a.message} to the customer` : a.type === 'shopify_move' ? `fulfillmentOrderMove -> ${a.locationId}`
        : a.type === 'shopify_progress' ? `fulfillmentOrderReportProgress IN_PROGRESS "${a.note}"` : a.type === 'fulfill' ? `fulfillmentCreate ${a.fulfillmentOrderIds.join(',')} (no Shopify email)`
          : a.subject || '';
    console.log(`      ${a.type.padEnd(16)} ${to}`);
  }
  if (Object.keys(p.patch || {}).length) console.log(`      -> ${JSON.stringify(p.patch)}`);
};

(async () => {
  for (const flag of ['off', 'on']) {
    if (flag === 'on') process.env.PICKUP_CHECKOUT_B = '1'; else delete process.env.PICKUP_CHECKOUT_B;
    if (MIXED) {
      console.log(`\n=== PICKUP_CHECKOUT_B ${flag}: synthetic mixed #9001, trims J100AE x 2 at ${counterName} + flooring 01476 x 1 shipped "Standard"`);
      for (const [fo, what] of [[FO_SHIP, 'flooring (SHIPPING fulfillment order, the one ShipStation imports)'], [FO, 'trims (NONE fulfillment order, ShipStation never imports it)']]) {
        const v = await lf.localVerdict({ orderKey: `900000001-${fo.split('/').pop()}`, orderNumber: '9001' }, fakeGql);
        console.log(`  label guard, ${what}: action=${v.action} kind=${v.kind} -> ${v.action === 'ship' ? 'ships: label, vendor PO email, tracking, as any order' : 'no courier label'}${v.reason ? ` (${v.reason})` : ''}`);
      }
    } else {
      console.log(`\n=== PICKUP_CHECKOUT_B ${flag}: synthetic #9001, "Pickup at ${counterName}", tag pickup-checkout, pickup_location=${code}`);
      const v = await lf.localVerdict({ orderKey: `900000001-900000001`, orderNumber: '9001' }, fakeGql);
      console.log(`  label guard: action=${v.action} kind=${v.kind} -> ${v.action === 'ship' ? 'WOULD BUY A COURIER LABEL' : 'no courier label'} (${v.reason})`);
    }

    let order = R.normalize(raw());
    const c = R.classify(order, branches);
    console.log(`  runner classify: ${JSON.stringify(c)}`);
    if (!c.kind) { console.log('  (the runner leaves it alone; with the flag off a mixed order is held from the label path, so nothing ships wrong)'); continue; }
    const pc = require(path.join(__dirname, '..', '..', 'lib', 'pickup-checkout'));
    const view = (o) => (c.part ? pc.pickupPart(o) : o);
    order = view(order);
    if (c.part) console.log(`  the runner works on the trims only: lines ${order.lines.map((l) => `${l.sku} x ${l.current}`).join(', ')}; fulfillment orders ${order.fulfillmentOrders.map((f) => f.id.split('/').pop()).join(', ')}`);
    const base = { ...(c.kind === 'coast' ? { kind: 'coast', location: c.location, ...(c.native ? { native: true } : {}) } : { kind: 'branch', branch: c.branch }), ...(c.part ? { part: c.part } : {}) };
    const facts = { lines: order.lines.map((l) => ({ sku: l.sku, name: l.name, prosolSku: l.sku, quantity: l.current })), stock: { status: 'READY', lines: [] }, poNumber: 'PO-099001' };

    let rec = { ...base, status: 'NEW', firstSeenAt: '2026-12-07T17:00:00Z', done: {} };
    const step = (label, now, ord = order, f = null) => {
      const p = R.plan({ order: ord, rec, now, branches, facts: f });
      show(label, p);
      for (const a of p.actions) { rec.done[a.key] = now; if (a.marks) Object.assign(rec, a.marks); }
      Object.assign(rec, p.patch);
    };
    if (base.kind === 'branch') {
      step('paid (Mon 10:05):', '2026-12-07T17:05:00Z', order, facts);
      step('1 business day, no answer (Tue 10:05):', '2026-12-08T17:05:00Z');
      rec.readyAt = '2026-12-08T20:00:00Z';
      step('branch replies "yes, ready" (Tue 13:00):', '2026-12-08T20:05:00Z');
      if (MIXED) {
        step('the flooring ships (Wed 11:00): its own fulfillment order closes:', '2026-12-09T18:05:00Z', view(R.normalize(rawMixed('OPEN', 'CLOSED'))));
      }
      step('2 business days after ready (Thu 13:05):', '2026-12-10T20:05:00Z', MIXED ? view(R.normalize(rawMixed('OPEN', 'CLOSED'))) : R.normalize(raw(flag === 'on' ? 'IN_PROGRESS' : 'OPEN', locGid)));
      rec.pickedUpAt = '2026-12-10T22:00:00Z';
      step('branch replies "yes, picked up" (Thu 15:00):', '2026-12-10T22:05:00Z', MIXED ? view(R.normalize(rawMixed('OPEN', 'CLOSED'))) : R.normalize(raw(flag === 'on' ? 'IN_PROGRESS' : 'OPEN', locGid)));
    } else {
      step('paid (Mon 10:05):', '2026-12-07T17:05:00Z');
      step('later that day (Mon 13:05):', '2026-12-07T20:05:00Z');
      step('next day (Tue 10:05):', '2026-12-08T17:05:00Z');
    }
  }
})().catch((e) => { console.error(e); process.exit(1); });
