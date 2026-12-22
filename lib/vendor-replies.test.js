const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vr = require('./vendor-replies');

const line = (o) => ({ vendor: 'prosol', state: 'awaiting-dims', ...o });
const L17754 = [
  line({ lineId: 'a', sku: 'C030882-01-FBA', qty: 50, sfPoNumber: 'PO-017754', prosolBranch: 'WCAS', sentAt: '2026-11-09T17:00:00Z' }),
  line({ lineId: 'b', sku: 'SES2D6MGS-FBA', qty: 12, sfPoNumber: 'PO-017754', prosolBranch: 'WCAS', sentAt: '2026-11-09T17:00:00Z' }),
  line({ lineId: 'c', sku: 'C030881-05-FBA', qty: 24, sfPoNumber: 'PO-017754', prosolBranch: 'WCAS', sentAt: '2026-11-09T17:00:00Z' }),
];
const L18580 = line({ lineId: 'd', sku: 'DHERT105BW-FBA', qty: 24, sfPoNumber: 'PO-018580', prosolBranch: 'WCON', sentAt: '2026-12-21T09:09:03.108Z', prosolStock: { prosolSku: 'DHERT105/BW' } });
const SOURCES = { prosol_wcon: {}, prosol_wcas: {}, treeco_delta: {}, treeco_calgary: {} };
const LOCS = [{ code: 'WCON', contact_email: ['order.vaughan@prosol.ca'] }, { code: 'WCAS', contact_email: ['order.calgary@prosol.ca'] }];
const msg = (id, from, subject, at) => ({ id, subject, from: { emailAddress: { address: from } }, receivedDateTime: at, isDraft: false });

test('PO numbers in the ways Prosol and Treeco write them', () => {
  assert.deepEqual(vr.poRefs('Re: PO-018580 Bona Mega restock'), ['18580']);
  assert.deepEqual(vr.poRefs('PO - 17888 has not been picked up yet'), ['17888']);
  assert.deepEqual(vr.poRefs('PO; PO-01774 / ord 7118163'), ['1774']);
  assert.deepEqual(vr.poRefs('PO#17497 and PO: PO-018378'), ['17497', '18378']);
  assert.deepEqual(vr.poRefs('order #7078230, Amazon 702-6905446-0162622'), []);
});

test('the send date in our FBA PO subject', () => {
  assert.strictEqual(vr.subjectSendDate('Re: FBA Replenishment PO — 2026-11-09 — need carton dims + ETA — 3 lines'), '2026-11-09');
  assert.strictEqual(vr.subjectSendDate('RE: FBA Bona Replenishment PO (READY) — 2026-12-01 — need carton dims + ETA — 1 line'), '2026-12-01');
  assert.strictEqual(vr.subjectSendDate('Re: Order - Concord (WCON)'), null);
});

test('Order threads are left to branch-replies unless they name an open FBA PO', () => {
  const open = [L18580];
  assert.strictEqual(vr.route(msg('1', 'klazzarotto@prosol.ca', 'Re: Order - Kingston (KING)'), '@Order Kingston please see the waybill attached', open), 'order-thread');
  assert.strictEqual(vr.route(msg('2', 'order.vaughan@prosol.ca', 'Re: Order - Concord (WCON)'), 'PO-018580 is packed, please send the label', open), 'classify');
  assert.strictEqual(vr.route(msg('3', 'order.vaughan@prosol.ca', 'Re: FBA Replenishment PO — 2026-12-21 — need carton dims + ETA — 1 line'), 'hi', open), 'classify');
});

test('a reply matches its PO by number, else by the subject send date and sender branch', () => {
  const lines = [...L17754, L18580];
  const concord = msg('1', 'order.vaughan@prosol.ca', 'Re: FBA Replenishment PO — 2026-12-21 — need carton dims + ETA — 1 line');
  assert.deepEqual(vr.matchLines(concord, 'send us a label', lines, LOCS), { lines: [L18580], how: 'subject date' });
  const kaitlyn = msg('2', 'klazzarotto@prosol.ca', 'Re: FBA Replenishment PO — 2026-11-09 — need carton dims + ETA — 3 lines');
  assert.strictEqual(vr.matchLines(kaitlyn, '50 x C030882-01 - 3 boxes total', lines, LOCS).lines.length, 3);
  assert.deepEqual(vr.matchLines(msg('3', 'klazzarotto@prosol.ca', 'Question'), 'about PO-018580', lines, LOCS).lines, [L18580]);
  assert.deepEqual(vr.matchLines(msg('4', 'briannam@treeco.ca', 'Re: FBA Bona Replenishment PO — 2026-12-21'), '', lines, LOCS).lines, []);
});

test('the guard: carton numbers, stock words or a question always need action', () => {
  const quiet = { needsAction: false, kind: 'ack', summary: '', action: '', eta: null, cartons: [] };
  assert.strictEqual(vr.applyGuard(quiet, 'Awesome! They are ready to go!').needsAction, false);
  assert.strictEqual(vr.applyGuard(quiet, 'Can you please send us UPS label for 12x12x12 box please ?').guarded, 'a question to us');
  assert.strictEqual(vr.applyGuard(quiet, 'we are short on the 7078230').guarded, 'stock words');
  assert.strictEqual(vr.applyGuard({ ...quiet, cartons: [{ boxes: 1, l: 12 }] }, 'ok').guarded, 'carton numbers');
  assert.strictEqual(vr.applyGuard(quiet, 'Please advise that orders for next day delivery must be submitted by 2:00 PM').needsAction, false);
  assert.strictEqual(vr.applyGuard(quiet, 'Yes this is good for pick up.\nThanks,\nShahid\nHave you checked out our new online web shop? New online ordering').needsAction, false);
});

test("Kaitlyn's PO-17754 box list builds the same spec we shipped by hand", () => {
  const cartons = [
    { sku: 'C030882-01', boxes: 2, unitsPerBox: 16, l: 22, w: 14, h: 21, lb: 40 },
    { sku: 'C030882-01', boxes: 1, unitsPerBox: 18, l: 22, w: 14, h: 21, lb: 45 },
    { sku: 'SES2D6MGS', boxes: 1, unitsPerBox: null, l: 13, w: 10, h: 10, lb: 21 },
    { sku: 'C030881-05', boxes: 2, unitsPerBox: 12, l: 13, w: 9, h: 7, lb: 18 },
  ];
  const b = vr.buildSpec({ po: 'PO-017754', lines: L17754, cartons, vendor: 'prosol', from: 'klazzarotto@prosol.ca', at: '2026-12-11', summary: 'box sizes', sources: SOURCES });
  assert.deepEqual(b.missing, []);
  assert.strictEqual(b.spec.source, 'prosol_wcas');
  assert.ok(b.spec.name.length <= 40);
  assert.deepEqual(b.spec.boxes, [
    { msku: 'C030882-01-FBA', quantity: 16, l: 22, w: 14, h: 21, lb: 40 },
    { msku: 'C030882-01-FBA', quantity: 16, l: 22, w: 14, h: 21, lb: 40 },
    { msku: 'C030882-01-FBA', quantity: 18, l: 22, w: 14, h: 21, lb: 45 },
    { msku: 'SES2D6MGS-FBA', quantity: 12, l: 13, w: 10, h: 10, lb: 21 },
    { msku: 'C030881-05-FBA', quantity: 12, l: 13, w: 9, h: 7, lb: 18 },
    { msku: 'C030881-05-FBA', quantity: 12, l: 13, w: 9, h: 7, lb: 18 },
  ]);
});

test("Concord's one 12x12x12 box with no weight stages a draft that says what's missing", () => {
  const b = vr.buildSpec({ po: 'PO-018580', lines: [L18580], cartons: [{ sku: null, boxes: 1, unitsPerBox: null, l: 12, w: 12, h: 12, lb: null }], vendor: 'prosol', from: 'order.vaughan@prosol.ca', at: '2026-12-22', summary: 'label please', sources: SOURCES });
  assert.deepEqual(b.missing, ['weight for DHERT105BW-FBA']);
  assert.deepEqual(b.spec.boxes, [{ msku: 'DHERT105BW-FBA', quantity: 24, l: 12, w: 12, h: 12, lb: null }]);
  assert.strictEqual(b.spec.source, 'prosol_wcon');
});

test('units that do not add up, an unknown SKU and an oversize box are all called out', () => {
  const b = vr.buildSpec({ po: 'PO-017754', lines: L17754, vendor: 'prosol', from: 'x', at: 'y', summary: 'z', sources: SOURCES, cartons: [
    { sku: 'C030882-01', boxes: 2, unitsPerBox: 20, l: 30, w: 14, h: 21, lb: 55 },
    { sku: 'KP27-01', boxes: 1, unitsPerBox: 5, l: 10, w: 10, h: 10, lb: 5 },
  ] });
  assert.ok(b.missing.includes('KP27-01 is not a line on PO-017754'));
  assert.ok(b.missing.includes('C030882-01-FBA boxes hold 40, the PO line is 50'));
  assert.ok(b.missing.includes('no boxes for SES2D6MGS-FBA (12 on the PO)'));
  assert.ok(b.warnings.some((w) => /over 25 in/.test(w)) && b.warnings.some((w) => /over 50 lb/.test(w)));
});

test('spec files never overwrite, and alert tags survive the digit-stripping dedupe', () => {
  const exists = (f) => f.endsWith('inbound-po18580.json');
  assert.match(vr.specPath({ po: 'PO-018580', draft: false, tag: 'abcdef', exists, dir: '/d' }), /inbound-po18580\.abcdef\.json$/);
  assert.match(vr.specPath({ po: 'PO-018580', draft: true, tag: 'abcdef', exists, dir: '/d' }), /inbound-po18580\.draft\.json$/);
  assert.doesNotMatch(vr.tagOf('0123456789abcdef'), /\d/);
});

function fakeIo({ msgs, bodies, readings, fail = new Set() }) {
  const calls = { notify: [], specs: [], audit: [], list: [] };
  return {
    calls,
    io: {
      listMessages: async (since) => { calls.list.push(since); return msgs; },
      body: async (id) => bodies[id],
      classify: async ({ text }) => { if (fail.has(text)) throw new Error('Anthropic 529'); return readings[text]; },
      notify: async (sev, subject, text) => { calls.notify.push({ sev, subject, text }); },
      audit: (e) => calls.audit.push(e),
      loadDraft: () => ({ lines: [...L17754, L18580] }),
      locations: () => LOCS,
      sources: () => SOURCES,
      exists: () => false,
      writeSpec: (file, spec) => calls.specs.push({ file, spec }),
    },
  };
}

const R = (o) => ({ needsAction: false, kind: 'ack', summary: 's', action: '', eta: null, cartons: [], ...o });
const CONCORD = msg('g1', 'order.vaughan@prosol.ca', 'Re: FBA Replenishment PO — 2026-12-21 — need carton dims + ETA — 1 line', '2026-12-22T17:02:36Z');
const ROUTING = msg('g2', 'klazzarotto@prosol.ca', 'Re: Order - Kingston (KING)', '2026-12-22T17:30:00Z');
const ACK = msg('g3', 'klazzarotto@prosol.ca', 'Re: FBA Replenishment PO — 2026-11-09 — need carton dims + ETA — 3 lines', '2026-12-22T18:00:00Z');
const OURS = msg('g4', 'mac@customfc.ca', 'Re: FBA Replenishment PO — 2026-12-21', '2026-12-22T18:30:00Z');
const BODIES = {
  g1: 'Good afternoon,\n\nYour order is confirmed, please find confirmation attached.\n\nCan you please send us UPS label for 12x12x12 box please ?\n\nThank you\nHarpreet',
  g2: '@Order Kingston please see the waybill attached and have order #7123456 ready for pick up',
  g3: 'Awesome! They are ready to go!',
  g4: 'Labels attached.',
};
const READINGS = {
  [BODIES.g1.replace(/\n{3,}/g, '\n\n')]: R({ needsAction: true, kind: 'carton_dims', summary: 'Order confirmed; wants one UPS label for a 12x12x12 box', action: 'Build the shipment for PO-018580 and send one label', cartons: [{ sku: null, boxes: 1, unitsPerBox: null, l: 12, w: 12, h: 12, lb: null }] }),
  [BODIES.g3]: R({ kind: 'ack', summary: 'Ready to go' }),
};

test('first run only seeds the state and reads nothing', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vr-')), 's.json');
  const f = fakeIo({ msgs: [CONCORD], bodies: BODIES, readings: READINGS });
  const out = await vr.run({ io: f.io, stateFile: file, now: () => new Date('2026-12-22T12:00:00Z') });
  assert.strictEqual(out.seeded, '2026-12-22T12:00:00.000Z');
  assert.strictEqual(f.calls.list.length, 0);
  assert.strictEqual(vr.loadState(file).lastSeenAt, '2026-12-22T12:00:00.000Z');
});

test('live pass: one alert and a staged draft for Concord, routing and acks stay quiet, nothing repeats', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vr-')), 's.json');
  vr.saveState({ lastSeenAt: '2026-12-22T12:00:00Z', messages: {} }, file);
  const f = fakeIo({ msgs: [CONCORD, ROUTING, ACK, OURS], bodies: BODIES, readings: READINGS });
  const out = await vr.run({ io: f.io, stateFile: file, now: () => new Date('2026-12-22T19:00:00Z') });
  assert.strictEqual(f.calls.list[0], '2026-12-22T11:45:00.000Z');
  assert.strictEqual(out.seen, 3);
  assert.deepEqual(out.results.map((e) => e.route), ['classify', 'order-thread', 'classify']);
  assert.strictEqual(f.calls.notify.length, 1);
  assert.match(f.calls.notify[0].subject, /^FBA vendor box sizes: PO-018580 from Prosol WCON \([a-z]{6}\)$/);
  assert.match(f.calls.notify[0].text, /Missing: weight for DHERT105BW-FBA/);
  assert.strictEqual(f.calls.specs.length, 1);
  assert.match(f.calls.specs[0].file, /data\/fba\/inbound-po18580\.draft\.json$/);
  assert.strictEqual(f.calls.audit.length, 2);
  const s = vr.loadState(file);
  assert.strictEqual(s.lastSeenAt, '2026-12-22T18:00:00Z');
  assert.strictEqual(Object.keys(s.messages).length, 3);

  await vr.run({ io: f.io, stateFile: file, now: () => new Date('2026-12-22T19:15:00Z') });
  assert.strictEqual(f.calls.notify.length, 1);
  assert.strictEqual(f.calls.specs.length, 1);
});

test('a reply Opus could not read is retried, holds lastSeenAt, and alerts after 3 tries', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vr-')), 's.json');
  vr.saveState({ lastSeenAt: '2026-12-22T12:00:00Z', messages: {} }, file);
  const f = fakeIo({ msgs: [ACK], bodies: BODIES, readings: READINGS, fail: new Set([BODIES.g3]) });
  for (let i = 1; i <= 3; i++) {
    const out = await vr.run({ io: f.io, stateFile: file, now: () => new Date('2026-12-22T19:00:00Z') });
    assert.strictEqual(out.results[0].attempts, i);
    if (i < 3) assert.ok(vr.loadState(file).lastSeenAt < ACK.receivedDateTime);
  }
  assert.strictEqual(f.calls.notify.length, 1);
  assert.match(f.calls.notify[0].subject, /^FBA vendor reply unread/);
  await vr.run({ io: f.io, stateFile: file, now: () => new Date('2026-12-22T19:30:00Z') });
  assert.strictEqual(f.calls.notify.length, 1);
});

test('dry replay writes, alerts and saves nothing', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vr-')), 's.json');
  const f = fakeIo({ msgs: [CONCORD], bodies: BODIES, readings: READINGS });
  const out = await vr.run({ io: f.io, mode: 'dry', since: '2026-12-21T00:00:00Z', stateFile: file });
  assert.strictEqual(out.results[0].needsAction, true);
  assert.ok(out.results[0].alert.subject.includes('PO-018580'));
  assert.strictEqual(f.calls.notify.length + f.calls.specs.length + f.calls.audit.length, 0);
  assert.strictEqual(fs.existsSync(file), false);
});
