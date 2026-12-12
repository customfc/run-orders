'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sr = require('./shopify-returns');
const cr = require('./counter-returns');

const P = sr.policy({});
const NOW = new Date('2026-12-03T18:00:00Z');
const WCON = { code: 'WCON', pickup_label: 'Vaughan', shipstation_warehouse_id: 1791764, email: 'order.vaughan@prosol.ca',
  address: { street: '161 Cidermill Ave', city: 'Vaughan', province: 'ON', postal_code: 'L4K 4G5' } };
const MONC = { code: 'MONC', pickup_label: 'Moncton', shipstation_warehouse_id: 1852856, email: 'moncton@prosol.ca',
  address: { street: '400 Edinburgh Dr', city: 'Moncton', province: 'NB', postal_code: 'E1E 2L1' } };
const BRANCHES = [{ code: 'SECH', pickup_label: 'Sechelt', shipstation_warehouse_id: 147654 }, WCON, MONC];

// #1481-R1 as it stood on 2026-12-02 (made-up customer): one Mapei Grout Refresh, $28.81 + $4.03 HST, 10% fee $2.89.
function ret1481(over = {}) {
  return {
    id: 'gid://shopify/Return/1', name: '#1481-R1', status: 'REQUESTED', createdAt: '2026-12-02T18:15:21Z',
    order: { id: 'gid://shopify/Order/1', name: '#1481', email: 'sam@example.com', firstName: 'Sam', lastName: 'Tester', financial: 'PAID', cancelledAt: null,
      refunds: [], disputes: [], lineItems: [{ id: 'L1', qty: 1 }] },
    lines: [{ returnLineItemId: 'RLI1', qty: 1, lineItemId: 'L1', sku: 'MAP-GR', name: 'Mapei Grout Refresh - Warm Gray', lineQty: 1, refundableQty: 1,
      unitPrice: 28.81, lineTax: 4.03, feePct: 10, feeAmount: 2.89, reason: 'OTHER', reasonHandle: 'incompatible', reasonName: 'Incompatible', reasonNote: '', customerNote: '' }],
    ...over,
  };
}
const MOVED = { state: 'moved', why: 'label 520930594384 DE' };
const tile = (over = {}) => ret1481({ lines: [{ ...ret1481().lines[0], name: 'Porcelain Tile 24x48 Matte', sku: 'TILE', unitPrice: 300, lineTax: 39, feeAmount: 30 }], ...over });

test('#1481: $29.95 estimate (paid $32.84 less Shopify\'s $2.89 fee) and returnless under the Amazon policy', () => {
  assert.deepStrictEqual(sr.estimate(ret1481().lines), { gross: 32.84, fee: 2.89, refund: 29.95 });
  const d = sr.decide({ ret: ret1481(), ship: MOVED, branch: { branch: MONC } }, P, NOW);
  assert.strictEqual(d.action, 'returnless');
  assert.match(d.why, /\$29\.95 is at or under the \$60\.00 no-return line/);
});

test('consumable up to $150 is returnless; non-consumable over $60 comes back to the branch that shipped it', () => {
  const grout = ret1481({ lines: [{ ...ret1481().lines[0], unitPrice: 110, lineTax: 14.3, feeAmount: 11 }] });
  assert.strictEqual(sr.decide({ ret: grout, ship: MOVED, branch: { branch: WCON } }, P, NOW).action, 'returnless');
  const d = sr.decide({ ret: tile(), ship: MOVED, branch: { branch: WCON } }, P, NOW);
  assert.strictEqual(d.action, 'mailback');
  assert.match(d.why, /Vaughan \(WCON\)/);
});

test('mail-back email is the #1476 shape and counter-returns\' findMailBack picks it up', () => {
  const r = tile();
  const quote = cr.refundAmount(r.lines);
  const text = sr.mailbackText(r, WCON, quote);
  assert.match(text, /CFC RETURNS #1481\nc\/o Prosol Vaughan\n161 Cidermill Ave\nVaughan, ON L4K 4G5/);
  assert.match(text, /your refund will be \$305\.10 \(the \$339\.00 you paid, less the \$30\.00 restocking fee and the tax on it\)/);
  assert.match(text, /\n\nThanks,\nMac$/);
  assert.ok(!/[–—]/.test(text));
  const sent = { id: 'x', from: 'hello@yourfloors.ca', to: ['sam@example.com'], subject: 'Your YourFloors return for order #1481', receivedAt: '2026-12-03T18:00:05Z', text };
  assert.deepStrictEqual(cr.findMailBack([sent], { email: 'sam@example.com', since: r.createdAt, branches: BRANCHES }), { at: sent.receivedAt, code: 'WCON' });
});

test('nothing scanned: the order-autocancel path when it is eligible and the request covers the whole order, else held', () => {
  const ship = { state: 'unmoved', why: '1 label with no carrier scan' };
  assert.strictEqual(sr.decide({ ret: tile(), ship, cancel: { eligible: true, holds: [] } }, P, NOW).action, 'cancel');
  const held = sr.decide({ ret: tile(), ship, cancel: { eligible: false, holds: ['order total $1,200.00 is over the $1,000.00 auto limit'] } }, P, NOW);
  assert.strictEqual(held.action, 'held');
  assert.match(held.why, /auto-cancel holds: order total/);
  const part = tile({ order: { ...tile().order, lineItems: [{ id: 'L1', qty: 1 }, { id: 'L2', qty: 3 }] } });
  assert.match(sr.decide({ ret: part, ship, cancel: { eligible: true, holds: [] } }, P, NOW).why, /only part of the order/);
});

test('holds: damage / wrong item, refund since the request, dispute, caps, unknown movement, pickup, no branch', () => {
  const dmg = ret1481({ lines: [{ ...ret1481().lines[0], reason: 'DEFECTIVE', reasonHandle: 'defective', reasonName: 'Defective' }] });
  assert.match(sr.decide({ ret: dmg, ship: MOVED }, P, NOW).why, /customer says Defective/);
  const note = ret1481({ lines: [{ ...ret1481().lines[0], customerNote: 'arrived cracked' }] });
  assert.strictEqual(sr.decide({ ret: note, ship: MOVED }, P, NOW).action, 'held');
  const refunded = ret1481({ order: { ...ret1481().order, refunds: [{ id: 'R', createdAt: '2026-12-02T20:00:00Z', amount: 5 }] } });
  assert.match(sr.decide({ ret: refunded, ship: MOVED }, P, NOW).why, /already has a refund since the request/);
  assert.match(sr.decide({ ret: ret1481({ order: { ...ret1481().order, disputes: [{ id: 'D' }] } }), ship: MOVED }, P, NOW).why, /chargeback/);
  const big = ret1481({ lines: [{ ...ret1481().lines[0], name: 'Tile', unitPrice: 700, lineTax: 91, feeAmount: 70 }] });
  assert.match(sr.decide({ ret: big, ship: MOVED, branch: { branch: WCON } }, P, NOW).why, /over the \$600\.00 auto cap/);
  assert.match(sr.decide({ ret: ret1481(), ship: MOVED, spentTodayCents: 99000 }, P, NOW).why, /daily cap/);
  assert.strictEqual(sr.decide({ ret: ret1481(), ship: MOVED, refundsThisRun: 6 }, P, NOW).action, 'wait');
  assert.match(sr.decide({ ret: ret1481(), ship: { state: 'unknown', why: 'no label of ours found' } }, P, NOW).why, /can't tell whether it shipped/);
  assert.match(sr.decide({ ret: tile(), ship: MOVED, pickupKind: 'branch' }, P, NOW).why, /branch pickup/);
  assert.match(sr.decide({ ret: tile(), ship: MOVED, branch: { error: 'it shipped from Sechelt' } }, P, NOW).why, /Sechelt/);
  // the Amazon policy's own stale-label hold: a non-consumable request older than 14 days waits for Mac
  assert.match(sr.decide({ ret: tile(), ship: MOVED, branch: { branch: WCON } }, P, new Date('2026-12-20T00:00:00Z')).why, /requested 17 days ago/);
});

test('skips: not REQUESTED, already refunded', () => {
  assert.strictEqual(sr.decide({ ret: ret1481({ status: 'CLOSED' }), ship: MOVED }, P, NOW).action, 'skip');
  assert.strictEqual(sr.decide({ ret: ret1481({ lines: [{ ...ret1481().lines[0], refundableQty: 0 }] }), ship: MOVED }, P, NOW).why, 'already refunded');
});

test('shippedState: a scan = moved, label-only = unmoved, foreign or missing labels = unknown', () => {
  const order = { fulfillments: [{ id: 'F', status: 'SUCCESS', displayStatus: 'FULFILLED', tracking: ['520930594384'], methods: ['SHIPPING'] }] };
  const lab = (unmoved, st) => ({ shipmentId: 1, trackingNumber: '520930594384', voided: false, warehouseId: 1852856, unmoved, trackStatus: st, events: [] });
  assert.strictEqual(sr.shippedState({ order, shipstation: { labels: [lab(false, 'DE')] } }).state, 'moved');
  assert.strictEqual(sr.shippedState({ order, shipstation: { labels: [lab(true, 'AC')] } }).state, 'unmoved');
  assert.strictEqual(sr.shippedState({ order, shipstation: { labels: [] } }).state, 'unknown');
  assert.strictEqual(sr.shippedState({ order, shipstation: { labels: [] }, extraLabels: [lab(false, 'IT')] }).state, 'moved');
  assert.strictEqual(sr.shippedState({ order: { fulfillments: [{ ...order.fulfillments[0], methods: ['PICK_UP'] }] }, shipstation: { labels: [] } }).state, 'moved');
});

test('shippingBranch: ShipStation warehouseId, old ids through the location map, Sechelt and two warehouses refused', () => {
  const f = (ids) => ({ shipstation: { labels: ids.map((w, i) => ({ shipmentId: i, voided: false, warehouseId: w })), orders: [] } });
  assert.strictEqual(sr.shippingBranch(f([1852856]), BRANCHES).branch.code, 'MONC');
  assert.strictEqual(sr.shippingBranch(f([1837638]), BRANCHES, { old_1837638: { code: 'WCON', shipstation_warehouse_id: 1837638 } }).branch.code, 'WCON');
  assert.match(sr.shippingBranch(f([147654]), BRANCHES).error, /not a Prosol branch/);
  assert.match(sr.shippingBranch(f([1852856, 1791764]), BRANCHES).error, /more than one warehouse/);
  assert.strictEqual(sr.shippingBranch({ shipstation: { labels: [], orders: [{ warehouseId: 1791764 }] } }, BRANCHES).branch.code, 'WCON');
});

test('customer emails: plain text, signed Mac, no em dashes', () => {
  const t = sr.returnlessText(ret1481(), 29.95);
  assert.match(t, /^Hi Sam,\n\nYour return for order #1481 is approved\. There's no need to send the Mapei Grout Refresh back: we've refunded \$29\.95/);
  for (const x of [t, sr.cancelText(ret1481(), 50.54)]) { assert.match(x, /\n\nThanks,\nMac$/); assert.ok(!/[–—]/.test(x)); }
});

// ── run(): journal, shadow, live, crash safety ─────────────────────────────────────────────────────────────────
function fakeIo(ret, { ship = MOVED, branch = { branch: MONC }, refundThrows = false } = {}) {
  const calls = [];
  const cur = JSON.parse(JSON.stringify(ret));
  const io = {
    calls, cur, branches: BRANCHES, locMap: {},
    requestedIds: async () => (cur.status === 'REQUESTED' ? [cur.id] : []),
    fetchReturn: async () => JSON.parse(JSON.stringify(cur)),
    gather: async () => ({ facts: { order: {}, shipstation: { labels: [{ voided: false, warehouseId: branch.branch ? branch.branch.shipstation_warehouse_id : 1, unmoved: ship.state !== 'moved', trackStatus: 'DE', trackingNumber: 'T' }] } }, cancel: { eligible: true, holds: [] } }),
    approve: async () => { calls.push('approve'); cur.status = 'OPEN'; },
    decline: async () => { calls.push('decline'); cur.status = 'DECLINED'; },
    suggested: async () => { calls.push('suggested'); return { status: cur.status, amount: 29.95, parentId: 'gid://shopify/OrderTransaction/9', txCount: 1 }; },
    refund: async () => { calls.push('refund'); cur.order.refunds.push({ id: 'gid://shopify/Refund/7', createdAt: new Date().toISOString(), amount: 29.95 }); if (refundThrows) throw new Error('socket hang up'); return 'gid://shopify/Refund/7'; },
    close: async () => { calls.push('close'); cur.status = 'CLOSED'; },
    autocancel: async () => { calls.push('autocancel'); return { committed: true, refundAmount: 50.54 }; },
    sendCustomer: async (m) => { calls.push(`customer:${m.subject}`); },
    sendMac: async (m) => { calls.push(`mac:${m.subject}`); },
    log: () => {},
  };
  return io;
}
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sr-')), 'state.json');

test('SHADOW: plans approve, refund, close, email for #1481 and touches nothing', async () => {
  const io = fakeIo(ret1481());
  const file = tmp();
  const out = await sr.run({ io, now: NOW, file, isLive: false, P });
  assert.deepStrictEqual(io.calls, []);
  assert.deepStrictEqual(out.shadowed, ['#1481:approve', '#1481:refund', '#1481:close', '#1481:customer_email']);
  const rec = sr.loadState(file).returns[io.cur.id];
  assert.strictEqual(rec.shadow.refund.amount, 29.95);
  assert.match(rec.shadow.customer_email.text, /refunded \$29\.95/);
});

test('LIVE: approve, refund Shopify\'s exact suggestion, close, one email; a re-run does nothing again', async () => {
  const io = fakeIo(ret1481());
  const file = tmp();
  const out = await sr.run({ io, now: NOW, file, isLive: true, P });
  assert.deepStrictEqual(io.calls, ['approve', 'suggested', 'refund', 'close', 'customer:Your return for order #1481']);
  assert.deepStrictEqual(out.errors, []);
  const st = sr.loadState(file);
  assert.strictEqual(st.returns[io.cur.id].stage, 'done');
  assert.strictEqual(st.returns[io.cur.id].refund.amount, 29.95);
  assert.strictEqual(Object.values(st.daily)[0], 2995);
  io.calls.length = 0;
  await sr.run({ io, now: new Date(NOW.getTime() + 1800e3), file, isLive: true, P });
  assert.deepStrictEqual(io.calls, []);
});

test('LIVE: a refund whose answer was lost is found on the order next run, never refunded twice', async () => {
  const io = fakeIo(ret1481(), { refundThrows: true });
  const file = tmp();
  const a = await sr.run({ io, now: NOW, file, isLive: true, P });
  assert.strictEqual(a.errors.length, 1);
  assert.ok(sr.loadState(file).returns[io.cur.id].pending.refund);
  io.calls.length = 0;
  await sr.run({ io, now: new Date(NOW.getTime() + 1800e3), file, isLive: true, P });
  assert.ok(!io.calls.includes('refund'));
  assert.deepStrictEqual(io.calls, ['close', 'customer:Your return for order #1481']);
});

test('LIVE: a refund that started and left no trace stops for Mac and is never retried', async () => {
  const io = fakeIo(ret1481(), { refundThrows: true });
  io.refund = async () => { io.calls.push('refund'); throw new Error('socket hang up'); };
  const file = tmp();
  await sr.run({ io, now: NOW, file, isLive: true, P });
  io.calls.length = 0;
  const b = await sr.run({ io, now: new Date(NOW.getTime() + 1800e3), file, isLive: true, P });
  assert.deepStrictEqual(io.calls, ['mac:Shopify return #1481-R1: check it by hand']);
  assert.match(b.held[0].why, /refund step started .* never confirmed/);
  io.calls.length = 0;
  await sr.run({ io, now: new Date(NOW.getTime() + 3600e3), file, isLive: true, P });
  assert.deepStrictEqual(io.calls, []);
});

test('LIVE: mail-back approves and sends one email; cancel declines first, then order-autocancel, then the customer', async () => {
  const io = fakeIo(tile(), { branch: { branch: WCON } });
  await sr.run({ io, now: NOW, file: tmp(), isLive: true, P });
  assert.deepStrictEqual(io.calls, ['approve', 'customer:Your YourFloors return for order #1481']);
  const io2 = fakeIo(tile(), { ship: { state: 'unmoved' } });
  io2.gather = async () => ({ facts: { order: { fulfillments: [{ id: 'F', status: 'SUCCESS', tracking: ['T'], methods: ['SHIPPING'] }] }, shipstation: { labels: [{ voided: false, unmoved: true, trackingNumber: 'T', warehouseId: 1791764 }] } }, cancel: { eligible: true, holds: [], summary: 'void 1 label, refund $339.00 in full' } });
  await sr.run({ io: io2, now: NOW, file: tmp(), isLive: true, P });
  assert.deepStrictEqual(io2.calls, ['decline', 'autocancel', 'customer:Your order #1481 is cancelled and refunded']);
});

test('holds email Mac once per reason; still REQUESTED after 24 h is listed once a day', async () => {
  const dmg = ret1481({ lines: [{ ...ret1481().lines[0], reason: 'DEFECTIVE' }] });
  const io = fakeIo(dmg);
  const file = tmp();
  await sr.run({ io, now: NOW, file, isLive: true, P });
  assert.deepStrictEqual(io.calls, ['mac:Shopify return #1481-R1: needs you']);
  io.calls.length = 0;
  const later = new Date('2026-12-03T19:00:00Z'); // 24.7 h after the request
  const out = await sr.run({ io, now: later, file, isLive: true, P });
  assert.deepStrictEqual(io.calls, ['mac:Shopify returns waiting: #1481-R1']);
  assert.strictEqual(out.stale[0].return, '#1481-R1');
  io.calls.length = 0;
  await sr.run({ io, now: new Date(later.getTime() + 3600e3), file, isLive: true, P });
  assert.deepStrictEqual(io.calls, []);
  io.cur.status = 'OPEN'; // approved by hand: drops off the list
  io.calls.length = 0;
  await sr.run({ io, now: new Date(later.getTime() + 2 * 86400e3), file, isLive: true, P });
  assert.deepStrictEqual(io.calls, []);
});

test('two lines of the same item read as one: "the 2 Mapei Kerapoxy Kit"', () => {
  const l = { ...ret1481().lines[0], name: 'Mapei Kerapoxy Kit' };
  assert.match(sr.returnlessText(ret1481({ lines: [l, { ...l, returnLineItemId: 'RLI2' }] }), 10), /send the 2 Mapei Kerapoxy Kit back/);
});
