// Offline tests for the returns autopilot policy and state machine. Fake IO,
// temp state file; never loads credentials or touches Amazon/ShipStation/SF.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ap = require('./amazon-returns-autopilot');

const P = ap.policy({});
const NOW = new Date('2026-10-07T18:00:00Z');

function row(over = {}) {
  return {
    'Order ID': '702-0000000-0000001', 'Order Item ID': '11111111111111', 'Merchant SKU': 'O0-WYB0-8Z4R', ASIN: 'B000UOJGME',
    'Item Name': 'Aqua Mix Sealers Choice Gold - Quart', 'Return quantity': '1', 'Return Reason': 'CR-SWITCHEROO',
    'Return request status': 'Approved', 'A-to-Z Claim': 'N', 'Label to be paid by': 'Seller', 'Amazon RMA ID': 'DxRMA1',
    'Tracking ID': ' ', 'Return delivery date': ' ', 'Return request date': '05-Oct-2026', 'Return type': 'C-Returns', ...over,
  };
}

function fakeIo({ rows, totals = {}, quote = { cents: 1800, branch: 'Prosol Burnaby', warehouseId: 1374417 }, refundError, previewError, track = { status: 'AC', scanned: false, delivered: false }, posted = 0, postedError } = {}) {
  const calls = { commit: [], email: [], label: [], branch: [], delivered: [], sf: [], mac: [], preview: [], quote: 0, track: 0, posted: 0 };
  const io = {
    fetchReturns: async () => rows,
    previewRefund: async ({ order, items }) => {
      calls.preview.push(order);
      if (previewError) throw new Error(previewError);
      return { totalCents: totals[order] ?? 9519, full: true, ordered: Object.fromEntries(items.map((i) => [i.id, i.quantity])) };
    },
    commitRefund: async (a) => { if (refundError) throw new Error(refundError); calls.commit.push(a); return { feedId: `F${calls.commit.length}` }; },
    quoteLabel: async () => { calls.quote++; return quote; },
    buyLabel: async (ret) => { calls.label.push(ret.order); return { tracking: '3350000000', labelId: 'se-1', cents: quote.cents, pdf: Buffer.from('%PDF') }; },
    trackLabel: async () => { calls.track++; return track; },
    refundPosted: async () => { calls.posted++; if (postedError) throw new Error(postedError); return posted; },
    notifyBranchDelivered: async (ret) => { calls.delivered.push(ret.order); return { to: 'kaitlyn' }; },
    emailBuyer: async (kind, ret) => { calls.email.push([kind, ret.order]); return { to: 'x@marketplace.amazon.ca' }; },
    notifyBranch: async (ret) => { calls.branch.push(ret.order); return { to: 'kaitlyn' }; },
    logSalesforce: async (ret) => { calls.sf.push(ret.order); return { created: ['Case 1'] }; },
    notifyMac: async (m) => { calls.mac.push(m); },
  };
  return { io, calls };
}

const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'returns-ap-')), 'state.json');

test('cheap consumable: refund without return, tell buyer, log Salesforce', async () => {
  const stateFile = tmpState();
  const { io, calls } = fakeIo({ rows: [row()] });
  const out = await ap.run({ io, live: true, now: NOW, P, stateFile });
  assert.equal(calls.commit.length, 1);
  assert.equal(calls.commit[0].expectedCents, 9519);
  assert.match(calls.commit[0].evidence, /returns-autopilot/);
  assert.deepEqual(calls.email, [['returnless', '702-0000000-0000001']]);
  assert.equal(calls.label.length, 0);
  assert.equal(calls.sf.length, 1);
  assert.equal(ap.loadState(stateFile).orders['702-0000000-0000001'].stage, 'done');
  assert.equal(out.actions[0].do, 'refund');
  // Second run: nothing happens again.
  const again = fakeIo({ rows: [row()] });
  await ap.run({ io: again.io, live: true, now: NOW, P, stateFile });
  assert.equal(again.calls.commit.length + again.calls.preview.length, 0);
});

test('SHADOW changes nothing and writes no state', async () => {
  const stateFile = tmpState();
  const { io, calls } = fakeIo({ rows: [row()] });
  const out = await ap.run({ io, live: false, now: NOW, P, stateFile });
  assert.equal(calls.commit.length + calls.email.length + calls.sf.length + calls.mac.length, 0);
  assert.equal(out.actions[0].shadow, true);
  assert.equal(fs.existsSync(stateFile), false);
});

test('worth recovering: label, buyer email, Prosol heads-up, refund on first scan', async () => {
  const stateFile = tmpState();
  const r = row({ 'Order ID': '702-0000000-0000002', 'Item Name': 'Schluter Kerdi-Line Frameless Grate', 'Merchant SKU': 'KL1DRE90-FBM' });
  const first = fakeIo({ rows: [r], totals: { '702-0000000-0000002': 24457 } });
  await ap.run({ io: first.io, live: true, now: NOW, P, stateFile });
  assert.deepEqual(first.calls.label, ['702-0000000-0000002']);
  assert.deepEqual(first.calls.email, [['label', '702-0000000-0000002']]);
  assert.deepEqual(first.calls.branch, ['702-0000000-0000002']);
  assert.equal(first.calls.commit.length, 0, 'no refund before the carrier has it');
  // Not scanned yet: still waiting.
  const waiting = fakeIo({ rows: [r] });
  await ap.run({ io: waiting.io, live: true, now: NOW, P, stateFile });
  assert.equal(waiting.calls.commit.length, 0);
  // Scanned, and the request has dropped off the report: still refunds.
  const scanned = fakeIo({ rows: [], track: { status: 'IT', scanned: true, delivered: false } });
  await ap.run({ io: scanned.io, live: true, now: NOW, P, stateFile });
  assert.equal(scanned.calls.commit.length, 1);
  assert.equal(scanned.calls.commit[0].expectedCents, 24457);
  assert.equal(scanned.calls.email.length, 0, 'label buyers are not told to keep it');
  assert.equal(scanned.calls.sf.length, 1);
});

test('over $300 waits for delivery, not first scan', async () => {
  const stateFile = tmpState();
  const r = row({ 'Order ID': '702-0000000-0000003', 'Item Name': 'Schluter Kerdi-Line Channel Body 40in' });
  const q = { cents: 2600, branch: 'Prosol Burnaby', warehouseId: 1374417 };
  await ap.run({ io: fakeIo({ rows: [r], totals: { '702-0000000-0000003': 41253 }, quote: q }).io, live: true, now: NOW, P, stateFile });
  const scanned = fakeIo({ rows: [r], track: { status: 'IT', scanned: true, delivered: false } });
  await ap.run({ io: scanned.io, live: true, now: NOW, P, stateFile });
  assert.equal(scanned.calls.commit.length, 0);
  const delivered = fakeIo({ rows: [r], track: { status: 'DE', scanned: true, delivered: true } });
  await ap.run({ io: delivered.io, live: true, now: NOW, P, stateFile });
  assert.equal(delivered.calls.commit.length, 1);
});

test('A-to-Z is held, Mac told once, never refunded', async () => {
  const stateFile = tmpState();
  const r = row({ 'A-to-Z Claim': 'Y' });
  const first = fakeIo({ rows: [r] });
  const out = await ap.run({ io: first.io, live: true, now: NOW, P, stateFile });
  assert.equal(first.calls.commit.length + first.calls.preview.length, 0);
  assert.equal(out.held.length, 1);
  assert.equal(first.calls.mac.length, 1);
  const second = fakeIo({ rows: [r] });
  await ap.run({ io: second.io, live: true, now: NOW, P, stateFile });
  assert.equal(second.calls.mac.length, 0, 'no repeat email for the same hold');
});

test('already refunded in Amazon: settled, no refund', async () => {
  const stateFile = tmpState();
  const { io, calls } = fakeIo({ rows: [row()], previewError: 'RefundEventList already exists; refusing another refund' });
  const out = await ap.run({ io, live: true, now: NOW, P, stateFile });
  assert.equal(calls.commit.length, 0);
  assert.equal(out.settled.length, 1);
  assert.equal(ap.loadState(stateFile).orders['702-0000000-0000001'].stage, 'already_refunded');
});

test('over the $600 auto cap: held with a decision; Mac approves; next run refunds', async () => {
  const stateFile = tmpState();
  const r = row({ 'Order ID': '702-0000000-0000004', 'Item Name': 'Mapei Mapesil T Plus Silicone (case)' });
  const first = fakeIo({ rows: [r], totals: { '702-0000000-0000004': 108460 }, quote: { cents: 2500, branch: 'Prosol Burnaby', warehouseId: 1374417 } });
  const out = await ap.run({ io: first.io, live: true, now: NOW, P, stateFile });
  assert.equal(first.calls.commit.length, 0);
  assert.match(out.held[0].why, /auto cap/);
  ap.approve('702-0000000-0000004', { stateFile, now: NOW });
  const second = fakeIo({ rows: [r], totals: { '702-0000000-0000004': 108460 } });
  await ap.run({ io: second.io, live: true, now: NOW, P, stateFile });
  assert.equal(second.calls.commit.length + second.calls.label.length, 1);
});

test('label economics: over $30 holds, over 35% of refund goes returnless', () => {
  assert.equal(ap.decideLabel(30000, 3500, P).action, 'held');
  assert.equal(ap.decideLabel(9000, 3200, P).action, 'returnless');
  assert.equal(ap.decideLabel(30000, 1800, P).action, 'label');
});

test('daily cap holds the refund that would pass it', async () => {
  const stateFile = tmpState();
  const rows = Array.from({ length: 4 }, (_, i) => row({ 'Order ID': `702-0000000-000001${i}`, 'Order Item ID': `2222222222222${i}` }));
  const totals = Object.fromEntries(rows.map((r) => [r['Order ID'], 14000]));
  const { io, calls } = fakeIo({ rows, totals });
  const out = await ap.run({ io, live: true, now: NOW, P: { ...P, dailyRefundCap: 300 }, stateFile });
  assert.equal(calls.commit.length, 2);
  assert.equal(out.held.filter((h) => /daily cap/.test(h.why)).length, 2);
});

test('a refund that does not confirm is held for Seller Central and never retried', async () => {
  const stateFile = tmpState();
  const first = fakeIo({ rows: [row()], refundError: 'Feed 123 still pending. Check that feed; do not resubmit.' });
  await ap.run({ io: first.io, live: true, now: NOW, P, stateFile });
  const e = ap.loadState(stateFile).orders['702-0000000-0000001'];
  assert.equal(e.stage, 'held');
  assert.equal(e.sticky, true);
  const second = fakeIo({ rows: [row()] });
  await ap.run({ io: second.io, live: true, now: NOW, P, stateFile });
  assert.equal(second.calls.commit.length + second.calls.preview.length, 0);
});

test('two returned lines on one order go in one refund', async () => {
  const stateFile = tmpState();
  const rows = [row(), row({ 'Order Item ID': '11111111111112', 'Merchant SKU': 'C10461', 'Item Name': 'Aqua Mix Grout Haze Clean-Up (Pint)' })];
  const { io, calls } = fakeIo({ rows, totals: { '702-0000000-0000001': 14200 } });
  await ap.run({ io, live: true, now: NOW, P, stateFile });
  assert.equal(calls.commit.length, 1);
});

test('buyer already shipped it on Amazon\'s label: refund, no keep-it email', async () => {
  const stateFile = tmpState();
  const r = row({ 'Item Name': 'Schluter Kerdi Board Niche', 'Tracking ID': '1Z999', 'Order ID': '702-0000000-0000005' });
  const { io, calls } = fakeIo({ rows: [r], totals: { '702-0000000-0000005': 13146 } });
  await ap.run({ io, live: true, now: NOW, P, stateFile });
  assert.equal(calls.commit.length, 1);
  assert.equal(calls.email.length, 0);
  assert.equal(calls.label.length, 0);
});

test('a weeks-old request is held before a label goes out; approve sends it', async () => {
  const stateFile = tmpState();
  const r = row({ 'Order ID': '702-0000000-0000007', 'Item Name': 'Schluter KERDI-Board-SN Shower Niche', 'Return request date': '04-Sep-2026' });
  const first = fakeIo({ rows: [r], totals: { '702-0000000-0000007': 13146 }, quote: { cents: 1167, branch: 'Prosol Saint-Laurent', warehouseId: 1791765 } });
  const out = await ap.run({ io: first.io, live: true, now: NOW, P, stateFile });
  assert.equal(first.calls.label.length, 0);
  assert.match(out.held[0].why, /33 days ago.*label \$11\.67/);
  assert.equal(ap.loadState(stateFile).orders['702-0000000-0000007'].decision, 'label');
  ap.approve('702-0000000-0000007', { stateFile, now: NOW });
  const second = fakeIo({ rows: [r] });
  await ap.run({ io: second.io, live: true, now: NOW, P, stateFile });
  assert.deepEqual(second.calls.label, ['702-0000000-0000007']);
});

test('no Salesforce PO to reverse: noted once, not retried', async () => {
  const stateFile = tmpState();
  const { io, calls } = fakeIo({ rows: [row()] });
  io.logSalesforce = async () => { calls.sf.push('none'); return { none: 'no Salesforce PO' }; };
  await ap.run({ io, live: true, now: NOW, P, stateFile });
  assert.equal(ap.loadState(stateFile).orders['702-0000000-0000001'].stage, 'done');
  assert.equal(calls.mac.length, 1);
});

test('closed and out-of-window requests are ignored', () => {
  const rows = [row({ 'Return request status': 'Closed' }), row({ 'Order ID': '702-0000000-0000006', 'Return request date': '01-Jul-2026' })];
  assert.equal(ap.openReturnsByOrder(rows, NOW, 45).length, 0);
});

test('approve links are order-bound', () => {
  const t = ap.approveToken('702-0000000-0000001', 'secret');
  assert.ok(ap.verifyApprove('702-0000000-0000001', t, 'secret'));
  assert.ok(!ap.verifyApprove('702-0000000-0000002', t, 'secret'));
});

test('the three bottles behind the 1-star reviews all go returnless', () => {
  for (const [name, cents] of [['Aqua Mix Sealers Choice Gold - Quart', 9604], ['Aqua Mix Sealers Choice Gold - Quart', 9519], ["Aquamix Enrich'N'Seal 473ml (1pint)", 9973]]) {
    const ret = { items: [ap.normaliseRow(row({ 'Item Name': name }))] };
    assert.equal(ap.decide(ret, cents, P).action, 'returnless', name);
  }
});

test('an approved refund above the no-return line does not tell the buyer to keep it', async () => {
  const stateFile = tmpState();
  const r = row({ 'Order ID': '702-0000000-0000008', 'Item Name': 'Schluter KERDI-Board-SN Shower Niche 12x28', 'Return request date': '28-Aug-2026' });
  const first = fakeIo({ rows: [r], totals: { '702-0000000-0000008': 17161 } });
  await ap.run({ io: first.io, live: true, now: NOW, P, stateFile });
  const s = ap.loadState(stateFile);
  s.orders['702-0000000-0000008'].decision = 'returnless';
  require('fs').writeFileSync(stateFile, JSON.stringify(s));
  ap.approve('702-0000000-0000008', { stateFile, now: NOW });
  const second = fakeIo({ rows: [r], totals: { '702-0000000-0000008': 17161 } });
  await ap.run({ io: second.io, live: true, now: NOW, P, stateFile });
  assert.equal(second.calls.commit.length, 1);
  assert.equal(second.calls.email.length, 0);
});

test('a Staples drop-off counts as the first scan; label events alone do not', () => {
  const { scanState } = require('./amazon-returns-io');
  const label = [
    { status_code: 'AC', description: 'Label information electronically submitted' },
    { status_code: 'NY', description: 'Shipper created a label' },
  ];
  assert.deepEqual(scanState({ status_code: 'AC', events: label }), { status: 'AC', scanned: false, delivered: false, deliveredAt: null });
  const dropped = [{ status_code: 'AC', description: 'Shipment dropped off at Staples' }, ...label];
  assert.equal(scanState({ status_code: 'AC', events: dropped }).scanned, true);
  assert.equal(scanState({ status_code: 'AC', events: dropped }).delivered, false);
  assert.equal(scanState({ status_code: 'IT', events: [] }).scanned, true);
  assert.equal(scanState(null).scanned, false);
  // Delivery time: Purolator's own date, else the DE event (520820744552, 2026-11-02).
  assert.equal(scanState({ status_code: 'DE', actual_delivery_date: '2026-11-02T10:11:06Z', events: [] }).deliveredAt, '2026-11-02T10:11:06Z');
  assert.equal(scanState({ status_code: 'DE', events: [{ status_code: 'DE', occurred_at: '2026-11-02T10:11:06Z' }, ...label] }).deliveredAt, '2026-11-02T10:11:06Z');
});

test('label cost deducted: delivery holds for Seller Central, never a full refund, approve refuses', async () => {
  const stateFile = tmpState();
  const order = '702-0000000-0000009';
  const r = row({ 'Order ID': order, 'Item Name': 'Schluter Ditra-Heat-Duo-PS', 'Return Reason': 'CR-UNWANTED_ITEM', 'Label to be paid by': 'Customer' });
  const state = { orders: { [order]: {
    stage: 'label_sent', firstSeen: NOW.toISOString(), totalCents: 136186, full: true, refundItems: null, deductCents: 4269, decision: 'label',
    label: { at: NOW.toISOString(), tracking: '520800000001', labelId: 'se-9', cents: 4269, branch: 'Prosol Saint-Laurent', warehouseId: 1791765, status: 'AC' },
  } }, daily: {} };
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const delivered = fakeIo({ rows: [r], track: { status: 'DE', scanned: true, delivered: true } });
  const out = await ap.run({ io: delivered.io, live: true, now: NOW, P, stateFile });
  assert.equal(delivered.calls.commit.length, 0);
  const h = out.held.find((x) => x.order === order);
  assert.ok(h.manual && /refund \$1319\.17 in Seller Central/.test(h.why), h.why);
  assert.equal(ap.approve(order, { stateFile, now: NOW }).stage, 'held');
  const again = fakeIo({ rows: [r], track: { status: 'DE', scanned: true, delivered: true } });
  await ap.run({ io: again.io, live: true, now: NOW, P, stateFile });
  assert.equal(again.calls.commit.length, 0);
});

test('ERP_BACKEND=automayt: refund still happens, Salesforce RMA is skipped, return is done', async () => {
  const prev = process.env.ERP_BACKEND;
  process.env.ERP_BACKEND = 'automayt';
  try {
    const stateFile = tmpState();
    const { io, calls } = fakeIo({ rows: [row()] });
    await ap.run({ io, live: true, now: NOW, P, stateFile });
    assert.equal(calls.commit.length, 1);
    assert.equal(calls.sf.length, 0);
    const e = ap.loadState(stateFile).orders['702-0000000-0000001'];
    assert.equal(e.stage, 'done');
    assert.equal(e.sf.skipped, 'ERP_BACKEND=automayt');
  } finally {
    if (prev == null) delete process.env.ERP_BACKEND; else process.env.ERP_BACKEND = prev;
  }
});

// ── Closing up (Mac 2026-11-02): Prosol hears the return arrived; a Seller Central refund closes itself ─────────

const PON = ap.policy({ RETURNS_BRANCH_DELIVERED_EMAIL: '1' });
const DELIVERED = { status: 'DE', scanned: true, delivered: true, deliveredAt: '2026-10-07T17:00:00Z' };

test('delivered to the branch: Prosol told once, even after the refund went out on first scan and the request closed', async () => {
  const stateFile = tmpState();
  const order = '702-0000000-0000002';
  const r = row({ 'Order ID': order, 'Item Name': 'Schluter Kerdi-Line Frameless Grate', 'Merchant SKU': 'KL1DRE90-FBM' });
  await ap.run({ io: fakeIo({ rows: [r], totals: { [order]: 24457 } }).io, live: true, now: NOW, P: PON, stateFile });
  const scanned = fakeIo({ rows: [], track: { status: 'IT', scanned: true, delivered: false } });
  await ap.run({ io: scanned.io, live: true, now: NOW, P: PON, stateFile });
  assert.equal(scanned.calls.commit.length, 1);
  assert.equal(scanned.calls.track, 1, 'one tracking call per run');
  assert.equal(scanned.calls.delivered.length, 0, 'in transit: nothing to tell Prosol yet');
  assert.equal(ap.loadState(stateFile).orders[order].stage, 'done');
  const arrived = fakeIo({ rows: [], track: DELIVERED });
  await ap.run({ io: arrived.io, live: true, now: NOW, P: PON, stateFile });
  assert.deepEqual(arrived.calls.delivered, [order]);
  assert.equal(arrived.calls.mac.length, 0, 'Mac is cc\'d on the Prosol email, no second email');
  const e = ap.loadState(stateFile).orders[order];
  assert.equal(e.label.deliveredAt, '2026-10-07T17:00:00Z');
  assert.equal(e.label.branchDelivered.to, 'kaitlyn');
  const again = fakeIo({ rows: [], track: DELIVERED });
  await ap.run({ io: again.io, live: true, now: NOW, P: PON, stateFile });
  assert.equal(again.calls.delivered.length + again.calls.track, 0, 'told once, then no longer watched');
});

test('delivered email switch off: delivery recorded, nothing sent; an old delivery is never announced late', async () => {
  const stateFile = tmpState();
  const order = '702-0000000-0000003';
  const r = row({ 'Order ID': order, 'Item Name': 'Schluter Kerdi-Line Channel Body 40in' });
  await ap.run({ io: fakeIo({ rows: [r], totals: { [order]: 41253 }, quote: { cents: 2600, branch: 'Prosol Burnaby', warehouseId: 1374417 } }).io, live: true, now: NOW, P, stateFile });
  const off = fakeIo({ rows: [r], track: DELIVERED });
  await ap.run({ io: off.io, live: true, now: NOW, P, stateFile });
  assert.equal(off.calls.commit.length, 1);
  assert.equal(off.calls.delivered.length, 0);
  assert.equal(ap.loadState(stateFile).orders[order].label.deliveredAt, '2026-10-07T17:00:00Z');
  // Switched on a week later: too old to announce, so it is marked and dropped, not sent.
  const later = new Date('2026-10-14T18:00:00Z');
  const on = fakeIo({ rows: [], track: DELIVERED });
  await ap.run({ io: on.io, live: true, now: later, P: PON, stateFile });
  assert.equal(on.calls.delivered.length, 0);
  assert.match(ap.loadState(stateFile).orders[order].label.branchDelivered.skipped, /too old/);
});

test('label cost deducted: closes itself when the Seller Central refund shows in Amazon, after the request has closed', async () => {
  const stateFile = tmpState();
  const order = '702-0000000-0000009';
  const state = { orders: { [order]: {
    stage: 'held', firstSeen: NOW.toISOString(), totalCents: 136186, full: true, refundItems: null, deductCents: 4269, decision: 'label',
    sticky: true, manual: true, notifiedAt: NOW.toISOString(), why: 'return 520800000001 delivered to Prosol Saint-Laurent: refund $1319.17 in Seller Central ($1361.86 less the $42.69 return label)',
    items: [{ itemId: '172678216556841', sku: 'DHDPS810M', asin: 'B0BN8YQRP1', qty: 2, reason: 'CR-UNWANTED_ITEM', name: 'Schluter Ditra-Heat-Duo-PS' }],
    label: { at: NOW.toISOString(), tracking: '520800000001', labelId: 'se-9', cents: 4269, branch: 'Prosol Saint-Laurent', warehouseId: 1791765, status: 'DE', packageTracking: ['520800000001', '520800000002'] },
  } }, daily: {} };
  fs.writeFileSync(stateFile, JSON.stringify(state));
  // Not refunded yet: stays held, Mac is not emailed again, Prosol is told it arrived.
  const waiting = fakeIo({ rows: [], track: { ...DELIVERED, deliveredAt: NOW.toISOString() }, posted: 0 });
  const w = await ap.run({ io: waiting.io, live: true, now: NOW, P: PON, stateFile });
  assert.equal(waiting.calls.posted, 1);
  assert.equal(waiting.calls.commit.length, 0);
  assert.deepEqual(waiting.calls.delivered, [order]);
  assert.equal(waiting.calls.mac.length, 0);
  assert.ok(w.held.find((h) => h.order === order && h.deduct));
  // Two days on and still no refund: Mac gets the line once more, then quiet.
  const later = new Date(NOW.getTime() + 2 * 864e5);
  const nudge = fakeIo({ rows: [], posted: 0 });
  await ap.run({ io: nudge.io, live: true, now: later, P: PON, stateFile });
  assert.equal(nudge.calls.mac.length, 1);
  assert.equal(nudge.calls.mac[0].held[0].order, order);
  const quiet = fakeIo({ rows: [], posted: 0 });
  await ap.run({ io: quiet.io, live: true, now: later, P: PON, stateFile });
  assert.equal(quiet.calls.mac.length, 0);
  // Mac refunds in Seller Central: next run sees it, closes it, tells him.
  const paid = fakeIo({ rows: [], posted: 131917 });
  const out = await ap.run({ io: paid.io, live: true, now: later, P: PON, stateFile });
  assert.equal(paid.calls.commit.length, 0, 'never refunds a second time');
  const a = out.actions.find((x) => x.do === 'closed');
  assert.equal(a.cents, 131917);
  assert.equal(a.expectedCents, 131917);
  assert.equal(paid.calls.mac.length, 1);
  const e = ap.loadState(stateFile).orders[order];
  assert.equal(e.stage, 'done');
  assert.equal(e.refund.cents, 131917);
  const after = fakeIo({ rows: [], posted: 131917 });
  await ap.run({ io: after.io, live: true, now: later, P: PON, stateFile });
  assert.equal(after.calls.posted + after.calls.mac.length + after.calls.delivered.length, 0);
});

test('a finances outage does not email Mac every run', async () => {
  const stateFile = tmpState();
  const order = '702-0000000-0000010';
  fs.writeFileSync(stateFile, JSON.stringify({ orders: { [order]: {
    stage: 'held', firstSeen: NOW.toISOString(), totalCents: 136186, deductCents: 4269, sticky: true, manual: true, notifiedAt: NOW.toISOString(), why: 'x',
    items: [{ itemId: '1', sku: 'S', qty: 1, reason: 'CR-UNWANTED_ITEM' }],
    label: { at: NOW.toISOString(), tracking: 't', labelId: 'se-1', branch: 'Prosol Saint-Laurent', warehouseId: 1791765, deliveredAt: NOW.toISOString(), branchDelivered: { at: NOW.toISOString(), to: 'kaitlyn' } },
  } }, daily: {} }));
  let emails = 0;
  for (let i = 0; i < 7; i++) {
    const f = fakeIo({ rows: [], postedError: 'Finances API throttled' });
    await ap.run({ io: f.io, live: true, now: NOW, P: PON, stateFile });
    emails += f.calls.mac.length;
  }
  assert.equal(emails, 1, 'one email at the sixth miss');
  assert.equal(ap.loadState(stateFile).orders[order].stage, 'held');
});

test('the arrival note replies in the heads-up thread: short, refund ask, PO, every box', async () => {
  const { branchDeliveredEmail } = require('./amazon-returns-io');
  const order = '702-3245580-4010613';
  const ret = { order, items: [{ order, itemId: '172678216556841', sku: 'DHDPS810M', asin: 'B0BN8YQRP1', itemName: 'Schluter Ditra-Heat-Duo-PS', qty: 2, reason: 'CR-UNWANTED_ITEM' }] };
  const e = { label: {
    tracking: '520820744552', packageTracking: ['520820744552', '520820744560'], warehouseId: 1791765, branch: 'Prosol Saint-Laurent',
    deliveredAt: '2026-11-02T10:11:06Z', po: 'PO-17434, PO-17435',
    headsUp: { messageId: '<9438dccc-a45a-7478-2b6b-bb8dc2d989a8@yourfloors.ca>', subject: 'Return coming in - Saint-Laurent (WGRF)' },
  } };
  const m = await branchDeliveredEmail(ret, e);
  assert.equal(m.subject, 'Re: Return coming in - Saint-Laurent (WGRF)');
  assert.deepEqual(m.headers, { 'In-Reply-To': '<9438dccc-a45a-7478-2b6b-bb8dc2d989a8@yourfloors.ca>', References: '<9438dccc-a45a-7478-2b6b-bb8dc2d989a8@yourfloors.ca>' });
  assert.match(m.text, /This return has now arrived at Saint-Laurent \(WGRF\), delivered Nov\.? 2\. Please process the refund for PO-17434, PO-17435\./);
  assert.match(m.text, /Return tracking: 520820744552, 520820744560 \(2 boxes\)/);
  assert.doesNotMatch(m.text, /DHDPS810M/, 'the thread already has the items');
  assert.equal(m.threaded, true);
});

// Rick 701-3219418-6121847 (2026-11-13): Amazon CS asked for a label, no return request in Seller Central.
test('an Amazon CS return request with no report row is settled by the same policy', async () => {
  const stateFile = tmpState();
  const ORDER = '701-3219418-6121847';
  const base = fakeIo({ rows: [], totals: { [ORDER]: 7343 } });
  const lines = [
    { itemId: '171976653401481', sku: 'CFCB0039ZDMLC', asin: 'B0039ZDMLC', itemName: 'Aqua Mix Sealers Choice Gold Rapid Cure 473mls (US Pint)', qty: 1 },
    { itemId: '99', sku: 'X', asin: 'Y', itemName: 'never shipped line', qty: 0 },
  ];
  const io = { ...base.io, csRequests: async () => ({ [ORDER]: { at: '2026-10-06T18:35:05Z' } }), orderItems: async () => lines };
  const out = await ap.run({ io, live: true, now: NOW, P, stateFile });
  assert.equal(base.calls.commit.length, 1);
  assert.equal(base.calls.commit[0].expectedCents, 7343);
  assert.match(base.calls.commit[0].evidence, /Amazon customer service, no return request/);
  assert.deepEqual(base.calls.email, [['returnless', ORDER]]);
  const e = ap.loadState(stateFile).orders[ORDER];
  assert.equal(e.source, 'amazon_cs');
  assert.deepEqual(e.items.map((i) => i.itemId), ['171976653401481'], 'unshipped lines are not returned');
  assert.equal(out.actions[0].do, 'refund');
  // Next run: settled, not refunded twice.
  const again = fakeIo({ rows: [] });
  await ap.run({ io: { ...again.io, csRequests: async () => ({ [ORDER]: { at: '2026-10-06T18:35:05Z' } }), orderItems: async () => lines }, live: true, now: NOW, P, stateFile });
  assert.equal(again.calls.commit.length + again.calls.preview.length, 0);
});

test('an Amazon CS request on an order with a report row, nothing shipped, or out of window adds nothing', async () => {
  const stateFile = tmpState();
  const base = fakeIo({ rows: [row()] });
  let looked = 0;
  const io = {
    ...base.io,
    csRequests: async () => ({ '702-0000000-0000001': { at: '2026-10-06T00:00:00Z' }, '702-0000000-0000002': { at: '2026-10-06T00:00:00Z' }, '702-0000000-0000003': { at: '2026-07-01T00:00:00Z' } }),
    orderItems: async (o) => { looked++; return o === '702-0000000-0000002' ? [{ itemId: '5', itemName: 'Aqua Mix', qty: 0 }] : []; },
  };
  await ap.run({ io, live: true, now: NOW, P, stateFile });
  assert.equal(base.calls.commit.length, 1, 'only the report row');
  assert.equal(looked, 1, 'report-row order and out-of-window order are not looked up');
  assert.deepEqual(Object.keys(ap.loadState(stateFile).orders), ['702-0000000-0000001']);
});

test('opt-out bounce on the label email: flagged to Mac at once, once, no refund', async () => {
  const stateFile = tmpState();
  const order = '702-0000000-0000011';
  const r = row({ 'Order ID': order, 'Item Name': 'Schluter Ditra-Heat-E-RT Thermostat', 'Return Reason': 'CR-QUALITY_UNACCEPTABLE' });
  const labelAt = new Date(NOW - 2 * 3600e3).toISOString();
  fs.writeFileSync(stateFile, JSON.stringify({ orders: { [order]: {
    stage: 'label_sent', firstSeen: labelAt, totalCents: 27749, full: true, refundItems: null, decision: 'label',
    label: { at: labelAt, tracking: '520953659478', labelId: 'se-7', cents: 1663, branch: 'Prosol Saskatoon', warehouseId: 1, status: 'AC' },
  } }, daily: {} }));
  const bounceAt = new Date(NOW - 2 * 3600e3 + 58e3).toISOString();
  const first = fakeIo({ rows: [r] });
  first.io.bouncedAt = (o) => (o === order ? bounceAt : null);
  const out = await ap.run({ io: first.io, live: true, now: NOW, P, stateFile });
  const h = out.held.find((x) => x.order === order);
  assert.ok(h && h.info && /never reached the buyer: they opted out/.test(h.why), h && h.why);
  assert.equal(first.calls.commit.length, 0);
  const e = ap.loadState(stateFile).orders[order];
  assert.equal(e.label.blockedAt, bounceAt);
  assert.ok(e.label.blockedFlagged);
  const again = fakeIo({ rows: [r] });
  again.io.bouncedAt = first.io.bouncedAt;
  const out2 = await ap.run({ io: again.io, live: true, now: new Date(+NOW + 30 * 864e5), P, stateFile });
  assert.equal(out2.held.filter((x) => x.order === order).length, 0, 'no second flag, and no 21-day unused flag on top');
});

test('a bounce from before the label (an older message) does not flag the label', async () => {
  const stateFile = tmpState();
  const order = '702-0000000-0000012';
  const r = row({ 'Order ID': order });
  fs.writeFileSync(stateFile, JSON.stringify({ orders: { [order]: {
    stage: 'label_sent', firstSeen: NOW.toISOString(), totalCents: 9519, full: true, refundItems: null, decision: 'label',
    label: { at: NOW.toISOString(), tracking: '520000000012', labelId: 'se-8', cents: 1500, branch: 'Prosol Burnaby', warehouseId: 1, status: 'AC' },
  } }, daily: {} }));
  const { io } = fakeIo({ rows: [r] });
  io.bouncedAt = () => new Date(NOW - 864e5).toISOString();
  const out = await ap.run({ io, live: true, now: NOW, P, stateFile });
  assert.equal(out.held.filter((x) => x.order === order).length, 0);
});
