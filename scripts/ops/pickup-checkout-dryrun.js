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
 *   node scripts/ops/pickup-checkout-dryrun.js [--counter WCON|SECH|...]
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
const locGid = b.coast ? b.pickup_location_id : b.shopify_location_id;
const counterName = b.coast ? (code === 'SECH' ? 'Sechelt warehouse' : 'Powell River showroom') : `${b.pickup_label} trade counter`;

// Raw Shopify order, as the runner's ORDER_FIELDS query returns it for a paid pickup-checkout draft.
const FO = 'gid://shopify/FulfillmentOrder/900000001';
const raw = (foStatus = 'OPEN', foLoc = 'gid://shopify/Location/66861301927', fulfilled = false) => ({
  id: 'gid://shopify/Order/900000001', name: '#9001', createdAt: '2026-12-07T16:58:00Z', processedAt: '2026-12-07T16:58:00Z', cancelledAt: null,
  displayFinancialStatus: 'PAID', displayFulfillmentStatus: fulfilled ? 'FULFILLED' : 'UNFULFILLED', email: 'pat.example@example.com',
  tags: ['pickup-checkout'],
  risk: { recommendation: 'ACCEPT', assessments: [{ riskLevel: 'LOW', facts: [] }] },
  customer: { firstName: 'Pat', lastName: 'Example', email: 'pat.example@example.com' },
  shippingAddress: { firstName: 'Pat', lastName: 'Example', city: 'Toronto', provinceCode: 'ON', zip: 'M5V 1A1' },
  shippingLines: { nodes: [{ title: `Pickup at ${counterName}` }] },
  customAttributes: [{ key: 'pickup_location', value: code }, { key: 'pickup_location_id', value: locGid.split('/').pop() }, { key: 'pickup_counter', value: counterName }],
  lineItems: { nodes: [
    { id: 'gid://shopify/LineItem/1', sku: 'J100AE', name: 'Schluter JOLLY 10 mm', quantity: 2, currentQuantity: 2, unfulfilledQuantity: 2, variant: { product: { productType: 'Schluter Profile', metafield: { value: 'only' } } } },
    { id: 'gid://shopify/LineItem/2', sku: '1462500021', name: 'MAPEI ECO 185 5 gal', quantity: 1, currentQuantity: 1, unfulfilledQuantity: 1, variant: { product: { productType: 'Adhesive', metafield: { value: 'ok' } } } },
  ] },
  fulfillmentOrders: { nodes: [{ id: FO, status: foStatus, deliveryMethod: { methodType: 'SHIPPING' }, assignedLocation: { location: { id: foLoc } }, lineItems: { nodes: [] } }] },
});

// The label guard's own lookup, faked: Shopify answers the FulfillmentOrder node query with the same order.
const fakeGql = async () => {
  const o = raw();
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
    console.log(`\n=== PICKUP_CHECKOUT_B ${flag}: synthetic #9001, "Pickup at ${counterName}", tag pickup-checkout, pickup_location=${code}`);
    const v = await lf.localVerdict({ orderKey: `900000001-900000001`, orderNumber: '9001' }, fakeGql);
    console.log(`  label guard: action=${v.action} kind=${v.kind} -> ${v.action === 'ship' ? 'WOULD BUY A COURIER LABEL' : 'no courier label'} (${v.reason})`);

    const order = R.normalize(raw());
    const c = R.classify(order, branches);
    console.log(`  runner classify: ${JSON.stringify(c)}`);
    const base = c.kind === 'coast' ? { kind: 'coast', location: c.location, ...(c.native ? { native: true } : {}) } : { kind: 'branch', branch: c.branch };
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
      step('2 business days after ready (Thu 13:05):', '2026-12-10T20:05:00Z', R.normalize(raw(flag === 'on' ? 'IN_PROGRESS' : 'OPEN', locGid)));
      rec.pickedUpAt = '2026-12-10T22:00:00Z';
      step('branch replies "yes, picked up" (Thu 15:00):', '2026-12-10T22:05:00Z', R.normalize(raw(flag === 'on' ? 'IN_PROGRESS' : 'OPEN', locGid)));
    } else {
      step('paid (Mon 10:05):', '2026-12-07T17:05:00Z');
      step('later that day (Mon 13:05):', '2026-12-07T20:05:00Z');
      step('next day (Tue 10:05):', '2026-12-08T17:05:00Z');
    }
  }
})().catch((e) => { console.error(e); process.exit(1); });
