'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const f = require('./pickup-stock-feed');

const branches = [
  { code: 'WCON', map_key: '10001', enabled: true, rate_title: 'Pickup at our Vaughan trade counter', shopify_location_id: 'gid://shopify/Location/87453860007' },
  { code: 'ABBY', map_code: 'ABBY', map_key: '10007', enabled: true, pickup_checkout_only: true },
  { code: 'LETH', map_code: 'LETH', map_key: '10057', enabled: true, pickup_checkout_only: true },
  { code: 'KAML', map_key: '10022', enabled: false },
  { code: 'SECH', coast: true, enabled: true },
];
const snap = (o = {}) => ({
  at: '2026-12-21T13:39:52.511Z',
  summary: { aborted: null },
  products: [
    { id: 'p1', variants: [{ id: 'gid://shopify/ProductVariant/111', prosolSku: 'A' }, { id: 'gid://shopify/ProductVariant/112', prosolSku: 'B' }] },
    { id: 'p2', variants: [{ id: 'gid://shopify/ProductVariant/113', prosolSku: 'C' }, { id: 'gid://shopify/ProductVariant/114', prosolSku: null }, { id: 'gid://shopify/ProductVariant/111', prosolSku: 'A' }] },
  ],
  lookups: {
    A: { status: 'ok', stock: { 10001: 3, 10007: 2.7, 10022: 9, 10057: 0 } },
    B: { status: 'failed' },
    C: { status: 'not_found' },
  },
  ...o,
});

test('buildFeed: every enabled Prosol branch by its stock key, floored like the Shopify counts; failed, not-at-Prosol and no-code left out', () => {
  const { feed, stats } = f.buildFeed(snap(), branches);
  assert.deepEqual(feed.branches, { WCON: { 111: 3 }, ABBY: { 111: 2 }, LETH: {} });
  assert.equal(feed.generatedAt, '2026-12-21T13:39:52.511Z');
  assert.deepEqual({ variants: stats.variants, ok: stats.ok, failed: stats.failed, notAtProsol: stats.notAtProsol, noCode: stats.noCode, rows: stats.rows, branches: stats.branches },
    { variants: 4, ok: 1, failed: 1, notAtProsol: 1, noCode: 1, rows: 2, branches: 3 });
  // Monday 06:30 BC run -> next run 11:00 BC (18:00Z) + 6 h.
  assert.equal(feed.validUntil, '2026-12-22T00:00:00.000Z');
});

test('buildFeed refuses an aborted run or something that is not a snapshot', () => {
  assert.throws(() => f.buildFeed(snap({ summary: { aborted: '600 of 5489 lookups failed' } }), branches), /aborted/);
  assert.throws(() => f.buildFeed({ at: 'x' }, branches), /snapshot/);
  assert.throws(() => f.buildFeed(snap(), [{ code: 'KAML', map_key: '1', enabled: false }]), /no enabled/);
});

test('nextRun: weekdays at the sync times in BC (UTC-7); Friday 15:00 runs on to Monday 06:30', () => {
  const at = (s) => Date.parse(s);
  assert.equal(new Date(f.nextRun(at('2026-12-21T13:40:00Z'))).toISOString(), '2026-12-21T18:00:00.000Z'); // Mon 06:40 -> 11:00
  assert.equal(new Date(f.nextRun(at('2026-12-21T22:10:00Z'))).toISOString(), '2026-12-22T13:30:00.000Z'); // Mon 15:10 -> Tue 06:30
  assert.equal(new Date(f.nextRun(at('2026-12-18T22:09:13Z'))).toISOString(), '2026-12-21T13:30:00.000Z'); // Fri 15:09 -> Mon 06:30
  assert.equal(new Date(f.nextRun(at('2026-12-19T20:00:00Z'))).toISOString(), '2026-12-21T13:30:00.000Z'); // Sat -> Mon
  assert.equal(new Date(f.nextRun(at('2026-12-21T13:40:00Z'), '15:00')).toISOString(), '2026-12-21T22:00:00.000Z');
  assert.equal(f.nextRun(Date.now(), 'nope'), null);
});

test('publishSnapshot: dry builds from the latest file; a real run POSTs with the bearer and fails loudly on a non-200', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psf-'));
  fs.writeFileSync(path.join(dir, '2026-12-20T13-39-00-000Z.json'), JSON.stringify(snap({ at: '2026-12-20T13:39:00.000Z' })));
  fs.writeFileSync(path.join(dir, '2026-12-21T13-39-52-511Z.json'), JSON.stringify(snap()));
  const bf = path.join(dir, 'branches.json');
  fs.writeFileSync(bf, JSON.stringify({ branches }));
  assert.equal(path.basename(f.latestSnapshot(dir)), '2026-12-21T13-39-52-511Z.json');
  const dry = await f.publishSnapshot(f.latestSnapshot(dir), { branchesFile: bf, dry: true });
  assert.equal(dry.generatedAt, '2026-12-21T13:39:52.511Z');
  assert.equal(dry.stats.rows, 2);
  const sent = [];
  const ok = async (url, init) => { sent.push({ url, init }); return { status: 200, json: async () => ({ ok: true, fresh: true, branches: 3, rows: 2, missing: [], bytes: 99 }) }; };
  const r = await f.publishSnapshot(f.latestSnapshot(dir), { branchesFile: bf, url: 'https://example.test/api/stock-feed', secret: 'k'.repeat(40), fetchImpl: ok });
  assert.equal(r.stored.rows, 2);
  assert.equal(sent[0].init.headers.Authorization, `Bearer ${'k'.repeat(40)}`);
  assert.deepEqual(JSON.parse(sent[0].init.body).branches.ABBY, { 111: 2 });
  const bad = async () => ({ status: 400, json: async () => ({ error: 'bad_feed' }) });
  await assert.rejects(f.publishSnapshot(f.latestSnapshot(dir), { branchesFile: bf, url: 'https://x', secret: 'k'.repeat(40), fetchImpl: bad }), /400/);
  await assert.rejects(f.post({}, { url: '', secret: 'x' }), /PICKUP_FEED_URL/);
});

test('the real branch table: 42 enabled Prosol branches with a stock key go in the feed; KELN and the vendors never', () => {
  const real = require('../data/trade/pickup-branches.json').branches;
  const { feed } = f.buildFeed(snap(), real);
  assert.equal(Object.keys(feed.branches).length, 42);
  assert.ok(!('KELN' in feed.branches) && !('SECH' in feed.branches) && !('PRIV' in feed.branches));
  assert.ok('LETH' in feed.branches && 'GRPR' in feed.branches && 'WCON' in feed.branches);
});
