'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fsc = require('./floor-stockcheck');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'floor-stockcheck-')), 's.json');
const windsor = { title: 'AquaFix Luxury Vinyl Series - Windsor', sku: 'EC842', qty: 4, vendor: 'Unifloor', variant: 'Default Title', productType: 'Vinyl Plank' };
const order1524 = { name: '#1524', id: 'gid://shopify/Order/1524', createdAt: '2026-12-19T19:01:47Z', cancelledAt: null,
  shippingAddress: { city: 'St. Catharines', provinceCode: 'ON' }, shippingLine: { title: 'Standard' },
  lineItems: { nodes: [{ title: windsor.title, sku: 'EC842', quantity: 4, unfulfilledQuantity: 4, vendor: 'Unifloor', variantTitle: 'Default Title', product: { productType: 'Vinyl Plank' } }] } };
const gqlWith = (orders) => async () => ({ data: { orders: { pageInfo: { hasNextPage: false }, nodes: orders } } });

test('groupFlooring: flooring by supplier, samples and accessories left out, unknown supplier named', () => {
  const r = fsc.groupFlooring([
    windsor,
    { title: 'Order a Sample', qty: 1, vendor: 'Unifloor', productType: 'Vinyl Plank' },
    { title: 'Bona Mega', qty: 1, vendor: 'Bona', productType: 'Floor Coating' },
    { title: 'Kennedy T-mould', qty: 2, vendor: 'Kennedy Floorings', productType: 'Transition & Trim' },
    { title: 'AquaFix SPC', qty: 1, vendor: 'AquaFix', productType: 'Vinyl Plank' },
  ]);
  assert.deepStrictEqual(Object.keys(r.bySupplier), ['unifloor']);
  assert.strictEqual(r.bySupplier.unifloor.lines.length, 2);
  assert.deepStrictEqual(r.noContact, ['Kennedy Floorings']);
});

test('floorDeskOwns: only a live floor desk inside the parcel band, or an existing floor-desk record', () => {
  const catalog = { maxLb: 150, bySku: new Map([['EC842', { lb: 48.5, supplier: 'unifloor' }]]) };
  const base = { orderNumber: '1524', floorState: {}, catalog };
  assert.strictEqual(fsc.floorDeskOwns({ ...base, lines: [windsor], floorDeskLive: true }), false); // 194 lb: pallet
  assert.strictEqual(fsc.floorDeskOwns({ ...base, lines: [{ ...windsor, qty: 2 }], floorDeskLive: true }), true);
  assert.strictEqual(fsc.floorDeskOwns({ ...base, lines: [{ ...windsor, qty: 2 }], floorDeskLive: false }), false); // shadow desk ships nothing
  assert.strictEqual(fsc.floorDeskOwns({ ...base, floorState: { 1524: {} }, lines: [windsor], floorDeskLive: false }), true);
});

test('ask email: tagged subject, boxes, destination, no customer name', () => {
  const leg = { vendor: fsc.VENDORS[0], lines: [windsor] };
  assert.strictEqual(fsc.askSubject('1524', leg), '[STOCK-1524] Stock check: 4 boxes of AquaFix Luxury Vinyl Series - Windsor');
  const t = fsc.askText('1524', leg, 'St. Catharines, ON');
  assert.match(t, /4 boxes of AquaFix Luxury Vinyl Series - Windsor \(item EC842\)/);
  assert.match(t, /our order 1524, going to St\. Catharines, ON/);
  assert.doesNotMatch(t, /Default Title/);
});

test('nextNudge: chase after 2 business days, Mac after 2 more, nothing once they answered', () => {
  const bd = (from, now) => Math.floor((now - new Date(from)) / 864e5); // calendar days stand in for business days
  const now = new Date('2026-12-24T18:00:00Z');
  assert.strictEqual(fsc.nextNudge({ askedAt: '2026-12-23T18:00:00Z' }, now, bd), null);
  assert.strictEqual(fsc.nextNudge({ askedAt: '2026-12-21T18:00:00Z' }, now, bd), 'chase');
  assert.strictEqual(fsc.nextNudge({ askedAt: '2026-12-18T18:00:00Z', chasedAt: '2026-12-21T18:00:00Z' }, now, bd), 'quiet');
  assert.strictEqual(fsc.nextNudge({ askedAt: '2026-12-18T18:00:00Z', lastReplyAt: '2026-12-19T18:00:00Z' }, now, bd), null);
});

function fakeGraph(threadMsgs = []) {
  const calls = { posts: [] };
  const res = (j) => ({ json: async () => j, text: async () => JSON.stringify(j) });
  return { calls, bodyText: (b) => b.content, graphFetch: async (p, o) => {
    if (o && o.method === 'POST' && p === '/me/messages') { calls.posts.push(JSON.parse(o.body)); return res({ id: 'm1', conversationId: 'conv1' }); }
    if (o && o.method === 'POST') return res({});
    return res({ value: threadMsgs });
  } };
}
const quietAudit = { log: () => {} };

test('tick shadow: logs the ask, sends and writes nothing', async () => {
  const file = tmp(); const g = fakeGraph(); const logs = [];
  await fsc.tick({ live: false, gql: gqlWith([order1524]), graph: g, stateFile: file, floorState: {}, catalog: null, floorDeskLive: false, log: (s) => logs.push(s), audit: quietAudit, sendEmail: async () => { throw new Error('no'); } });
  assert.match(logs.join('\n'), /#1524: ask Unifloor \(info@unifloor\.ca cc paul@unifloor\.ca, olivia@unifloor\.ca\)/);
  assert.strictEqual(g.calls.posts.length, 0);
  assert.strictEqual(fs.existsSync(file), false);
});

test('tick live: asks once, a supplier reply goes to Mac once, closes when the order ships', async () => {
  const file = tmp(); const g = fakeGraph(); const mails = [];
  const base = { live: true, graph: g, stateFile: file, floorState: {}, catalog: null, floorDeskLive: false, log: () => {}, audit: quietAudit, sendEmail: async (m) => mails.push(m) };
  await fsc.tick({ ...base, gql: gqlWith([order1524]), now: new Date('2026-12-21T15:10:00Z') });
  assert.strictEqual(g.calls.posts.length, 1);
  const sent = g.calls.posts[0];
  assert.deepStrictEqual(sent.toRecipients.map((r) => r.emailAddress.address), ['info@unifloor.ca']);
  assert.deepStrictEqual(sent.ccRecipients.map((r) => r.emailAddress.address), ['paul@unifloor.ca', 'olivia@unifloor.ca']);
  await fsc.tick({ ...base, gql: gqlWith([order1524]), now: new Date('2026-12-21T15:40:00Z') });
  assert.strictEqual(g.calls.posts.length, 1, 'never asks twice');

  const reply = { id: 'r1', subject: 'RE: [STOCK-1524] Stock check', from: { emailAddress: { address: 'info@unifloor.ca' } }, receivedDateTime: '2099-01-01T00:00:00Z', body: { content: 'Hi Mac, we have 30 boxes of Windsor in Richmond. Diane' } };
  const anthropic = { beta: { messages: { create: async () => ({ content: [{ type: 'tool_use', name: 'submit_reading', input: { in_stock: ['Windsor 30 boxes'], out_of_stock: [], summary: 'Unifloor has 30 boxes of Windsor in Richmond.', confident: true } }] }) } } };
  const g2 = fakeGraph([reply]);
  await fsc.tick({ ...base, graph: g2, anthropic, gql: gqlWith([order1524]), now: new Date('2026-12-21T16:10:00Z') });
  await fsc.tick({ ...base, graph: g2, anthropic, gql: gqlWith([order1524]), now: new Date('2026-12-21T16:40:00Z') });
  assert.strictEqual(mails.length, 1, 'one email to Mac per reply');
  assert.match(mails[0].subject, /^Stock check #1524: Unifloor replied, IN STOCK/);
  assert.match(mails[0].text, /30 boxes of Windsor/);

  await fsc.tick({ ...base, graph: g2, anthropic, gql: gqlWith([]), now: new Date('2026-12-22T16:10:00Z') });
  assert.strictEqual(fsc.loadState(file).orders['1524'].done, true);
});

test('tick live: flooring with no supplier contact tells Mac once', async () => {
  const file = tmp(); const mails = [];
  const o = { ...order1524, name: '#1530', lineItems: { nodes: [{ title: 'Kennedy T-mould', sku: 'K1', quantity: 2, unfulfilledQuantity: 2, vendor: 'Kennedy Floorings', variantTitle: null, product: { productType: 'Transition & Trim' } }] } };
  const base = { live: true, graph: fakeGraph(), stateFile: file, floorState: {}, catalog: null, floorDeskLive: false, log: () => {}, audit: quietAudit, sendEmail: async (m) => mails.push(m), gql: gqlWith([o]) };
  await fsc.tick(base); await fsc.tick(base);
  assert.strictEqual(mails.length, 1);
  assert.match(mails[0].subject, /^Stock check #1530: no supplier contact for Kennedy Floorings/);
});
