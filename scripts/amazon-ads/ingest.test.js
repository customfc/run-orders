// Ingestion: nightly sync (incl. the no-credentials skip), report mapping, entity snapshot with
// console-edit detection, backfill resume, fields probe, LWA consent helpers.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const ingest = require('./ingest');
const { fakeAds, T, A, C, G } = require('./fake-api');
const { openDb } = require('./fixture-load');
const sync = require('../etl/sync-amazon-ads');
const runAll = require('../etl/run-all');
const oauth = require('./oauth');
const { probe } = require('./fields-probe');
const { backfill } = require('./backfill');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'amzads-ing-'));
const quiet = () => {};

test('sync: no AMAZON_ADS_* credentials -> skipped, nothing opened or called', async () => {
  const lines = [];
  const r = await sync.main({ env: {}, log: (l) => lines.push(l), client: { query: () => { throw new Error('must not call'); } } });
  assert.deepStrictEqual(r, { skipped: 'skipped: no credentials' });
  assert.match(lines[0], /amazon-ads skipped: no credentials \(AMAZON_ADS_CLIENT_ID, AMAZON_ADS_CLIENT_SECRET, AMAZON_ADS_REFRESH_TOKEN not set\)/);
});

test('run-all: amazon-ads is a step, and its self-skip is reported ok (not a page)', async () => {
  assert.ok(runAll.STEPS.some((s) => s.name === 'amazon-ads' && s.mod === './sync-amazon-ads'));
  const telegram = require('../../lib/telegram');
  const notes = [];
  const realNotify = telegram.notify;
  const realArgv = process.argv;
  const realLog = console.log;
  const saved = {};
  for (const k of ['AMAZON_ADS_CLIENT_ID', 'AMAZON_ADS_CLIENT_SECRET', 'AMAZON_ADS_REFRESH_TOKEN']) { saved[k] = process.env[k]; delete process.env[k]; }
  telegram.notify = async (...a) => { notes.push(a); };
  process.argv = [realArgv[0], 'run-all.js', '--only', 'amazon-ads'];
  console.log = () => {};
  try { await runAll.main(); } finally {
    telegram.notify = realNotify; process.argv = realArgv; console.log = realLog;
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
  assert.strictEqual(notes[0][0], 'ok');
  assert.match(notes[0][2], /- amazon-ads skipped: no credentials/);
  assert.notStrictEqual(process.exitCode, 1);
});

const FIELDS = { ...JSON.parse(fs.readFileSync(ingest.FIELDS_PATH, 'utf8')).fields };

test('reportFields: a report with an unknown required field is not pulled; known ones list Amazon names', () => {
  assert.deepStrictEqual(ingest.reportFields('placement', FIELDS), { missing: ['placement'] });
  assert.deepStrictEqual(ingest.reportFields('product', FIELDS).missing, ['adId', 'advertisedAsin']);
  const c = ingest.reportFields('campaign', FIELDS);
  assert.deepStrictEqual(c.fields, ['date.value', 'campaign.id', 'campaign.name', 'campaign.budgetAmount', 'metric.impressions', 'metric.clicks', 'metric.totalCost', 'metric.purchases', 'metric.sales', 'metric.unitsSold']);
  assert.strictEqual(ingest.adProductFilter(FIELDS), undefined);
  assert.deepStrictEqual(ingest.adProductFilter({ ...FIELDS, adProductFilter: 'adProduct.value' }).on.values, ['SPONSORED_PRODUCTS']);
});

test('mapRows: flat and nested rows, placement labels, target fallback join, repeated keys summed', () => {
  const f = { ...FIELDS, placement: 'placementClassification.value' };
  const pl = ingest.mapRows('placement', [
    { 'date.value': '2026-12-01', 'campaign.id': 1, 'placementClassification.value': 'Top of Search', 'metric.clicks': '3', 'metric.totalCost': 1.5 },
    { date: { value: '2026-12-01' }, campaign: { id: 1 }, placementClassification: { value: 'TOP_OF_SEARCH' }, metric: { clicks: 2, totalCost: 1 } },
    { 'date.value': '2026-12-01', 'campaign.id': 1, 'placementClassification.value': 'Detail Page on-Amazon', 'metric.clicks': 1 },
    { 'date.value': '2026-12-01', 'campaign.id': 1, 'placementClassification.value': 'Amazon Business', 'metric.clicks': 1 },
  ], f, { pulledAt: 'x' });
  assert.deepStrictEqual(pl.map((r) => [r.placement, r.clicks, r.cost]), [['TOP_OF_SEARCH', 5, 2.5], ['PRODUCT_PAGE', 1, 0], ['SITE_AMAZON_BUSINESS', 1, 0]]);
  const tg = ingest.mapRows('target', [{ 'date.value': '2026-12-01T00:00:00Z', 'campaign.id': 'c1', 'adGroup.id': 'g1', 'target.value': 'Kerdi Drain', 'target.matchType': 'exact', 'metric.clicks': 4 }], FIELDS, {
    pulledAt: 'x', resolveTarget: (ag, v, mt) => (ag === 'g1' && v === 'Kerdi Drain' && mt === 'EXACT' ? 't42' : null),
  });
  assert.deepStrictEqual([tg[0].date, tg[0].target_id, tg[0].match_type], ['2026-12-01', 't42', 'EXACT']);
  const unresolved = ingest.mapRows('target', [{ 'date.value': '2026-12-01', 'campaign.id': 'c1', 'adGroup.id': 'g1', 'target.value': 'x y', 'target.matchType': 'BROAD' }], FIELDS, { pulledAt: 'x', resolveTarget: () => null });
  assert.strictEqual(unresolved[0].target_id, 'v:g1|x y|BROAD');
});

test('entityRows: API shapes -> ads_entities (ASIN from the resolved id, SKU, default bid, placements, negatives)', () => {
  const rows = ingest.entityRows({ campaigns: [C('c1', { tos: 25 })], adGroups: [G('g1', { defaultBid: 0.6 })], ads: [A('a1', { sku: 'NX-1', asin: 'B01EB8K754' })], targets: [T('t1', { matchType: 'EXACT', keyword: 'kerdi' }), T('n1', { negative: true, matchType: 'EXACT', bid: null })] }, 'S');
  const by = Object.fromEntries(rows.map((r) => [r.entity_id, r]));
  assert.deepStrictEqual(JSON.parse(by.c1.placement_json), { TOP_OF_SEARCH: 25, REST_OF_SEARCH: 0, PRODUCT_PAGE: 0 });
  assert.strictEqual(by.c1.budget, 20);
  assert.strictEqual(by.g1.bid, 0.6);
  assert.deepStrictEqual([by.a1.asin, by.a1.sku], ['B01EB8K754', 'NX-1']);
  assert.deepStrictEqual([by.t1.keyword, by.t1.match_type, by.t1.bid, by.t1.negative], ['kerdi', 'EXACT', 0.5, 0]);
  assert.deepStrictEqual([by.n1.negative, by.n1.bid], [1, null]);
});

test('entity snapshot: a console edit is logged (G4 sees it); the optimizer\'s own write is not', async () => {
  const db = openDb();
  const t0 = new Date('2026-12-13T10:00:00Z');
  const f = fakeAds({ targets: [T('t1', { bid: 0.5 }), T('t2', { bid: 0.5 })], campaigns: [C('c1')], adGroups: [G('g1')], ads: [A('a1')] });
  assert.deepStrictEqual(await ingest.snapshotEntities(db, f.client, { now: t0 }), { rows: 5, consoleChanges: 0 });
  f.store.targets.get('t1').bid.bid = 0.8; // Mac in the console
  f.store.targets.get('t2').bid.bid = 0.38; // the optimizer
  f.store.campaigns.get('c1').optimizations.bidSettings.bidAdjustments.placementBidAdjustments[0].percentage = 50;
  db.prepare("INSERT INTO ads_change_log (ts, run_id, source, rule, entity_type, entity_id, field, before, after, status, kind) VALUES ('2026-12-14T06:31:00Z','2026-12-14','optimizer','R7','target','t2','bid','0.5','0.38','done','cut')").run();
  const r = await ingest.snapshotEntities(db, f.client, { now: new Date('2026-12-14T10:00:00Z') });
  assert.strictEqual(r.consoleChanges, 2);
  const logged = db.prepare("SELECT entity_id, field, before, after, kind FROM ads_change_log WHERE source = 'console' ORDER BY entity_id").all();
  assert.deepStrictEqual(logged.map((x) => [x.entity_id, x.field, x.after, x.kind]), [['c1', 'placement', '{"TOP_OF_SEARCH":50}', 'placement'], ['t1', 'bid', '0.8', 'raise']]);
  assert.strictEqual(db.prepare("SELECT bid FROM ads_entities WHERE entity_id = 't1'").get().bid, 0.8);
});

// Fake async reports: one completed report per create, rows from `rowsFor(fields)`.
function withReports(f, rowsFor) {
  const made = [];
  f.reports = f.reports || {};
  const handlers = {
    create: (body) => {
      const id = `r${made.length + 1}`;
      made.push({ id, body });
      return { status: 207, headers: { get: () => null }, text: async () => JSON.stringify({ success: [{ index: 0, report: { reportId: id, status: 'PENDING' } }] }) };
    },
    retrieve: (body) => {
      const id = body.reportIds[0];
      return { status: 207, headers: { get: () => null }, text: async () => JSON.stringify({ success: [{ index: 0, report: { reportId: id, status: 'COMPLETED', completedReportParts: [{ url: `https://dl.example/${id}`, sizeInBytes: 1, urlExpirationDateTime: 'x' }] } }] }) };
    },
  };
  const realFetch = f.fetch;
  const fetch = async (url, opts) => {
    if (url.endsWith('/adsApi/v1/create/reports')) return handlers.create(JSON.parse(opts.body));
    if (url.endsWith('/adsApi/v1/retrieve/reports')) return handlers.retrieve(JSON.parse(opts.body));
    if (url.startsWith('https://dl.example/')) {
      const rep = made.find((m) => url.endsWith(m.id));
      const gz = zlib.gzipSync(JSON.stringify(rowsFor(rep.body.reports[0].query.fields, rep.body.reports[0].periods[0].datePeriod)));
      return { status: 200, headers: { get: () => null }, arrayBuffer: async () => gz, text: async () => '' };
    }
    return realFetch(url, opts);
  };
  const api = require('../../lib/amazon-ads-api');
  const client = api.createClient({ env: { AMAZON_ADS_CLIENT_ID: 'c', AMAZON_ADS_CLIENT_SECRET: 's', AMAZON_ADS_REFRESH_TOKEN: 'r', AMAZON_ADS_ACCOUNT_ID: 'acct' }, fetch, sleep: async () => {}, now: () => Date.now() });
  return { client, made };
}

test('sync with credentials: entities, campaign/target/search-term rows restated for 14 days, unknown fields reported partial', async () => {
  const db = openDb();
  const f = fakeAds({ targets: [T('t1', { keyword: 'kerdi drain', matchType: 'EXACT' })], campaigns: [C('c1')], adGroups: [G('g1')], ads: [A('a1')] });
  const { client, made } = withReports(f, (fields, period) => {
    const row = { 'date.value': period.endDate, 'campaign.id': 'c1', 'adGroup.id': 'g1', 'metric.clicks': 5, 'metric.totalCost': 2.5, 'metric.purchases': 1, 'metric.sales': 80 };
    if (fields.includes('target.value')) Object.assign(row, { 'target.value': 'kerdi drain', 'target.matchType': 'EXACT' });
    if (fields.includes('searchTerm.value')) row['searchTerm.value'] = 'kerdi drain';
    return [row];
  });
  db.prepare("INSERT INTO ads_sp_campaign_daily (date, campaign_id, cost, pulled_at) VALUES ('2026-12-05','c1',99,'old')").run(); // inside the range: replaced
  db.prepare("INSERT INTO ads_sp_campaign_daily (date, campaign_id, cost, pulled_at) VALUES ('2026-11-01','c1',7,'old')").run(); // outside: kept
  const r = await sync.main({ env: { AMAZON_ADS_CLIENT_ID: 'c', AMAZON_ADS_CLIENT_SECRET: 's', AMAZON_ADS_REFRESH_TOKEN: 'r' }, client, db, now: new Date('2026-12-14T11:00:00Z'), log: quiet });
  assert.deepStrictEqual(r.reports, { campaign: 1, target: 1, searchTerm: 1 });
  assert.deepStrictEqual(Object.keys(r.missing).sort(), ['placement', 'product']);
  assert.deepStrictEqual(made[0].body.reports[0].periods[0].datePeriod, { startDate: '2026-11-30', endDate: '2026-12-13' });
  assert.deepStrictEqual(db.prepare('SELECT date, cost FROM ads_sp_campaign_daily ORDER BY date').all().map((x) => [x.date, x.cost]), [['2026-11-01', 7], ['2026-12-13', 2.5]]);
  assert.strictEqual(db.prepare('SELECT target_id FROM ads_sp_target_daily').get().target_id, 't1', 'no target id field: joined on ad group + keyword + match');
  const st = db.prepare("SELECT status, error_message FROM etl_sync_state WHERE source = 'amazon-ads'").get();
  assert.strictEqual(st.status, 'partial');
  assert.match(st.error_message, /placement/);
});

test('backfill: 120-day chunks, resumable from its state file', async () => {
  const db = openDb();
  const dir = tmp();
  const stateFile = path.join(dir, 'state.json');
  const f = fakeAds({ campaigns: [C('c1')] });
  let calls = 0;
  const { client } = withReports(f, (fields, period) => { calls++; return [{ 'date.value': period.startDate, 'campaign.id': 'c1', 'metric.totalCost': 1 }]; });
  const env = { AMAZON_ADS_CLIENT_ID: 'c', AMAZON_ADS_CLIENT_SECRET: 's', AMAZON_ADS_REFRESH_TOKEN: 'r' };
  const s1 = await backfill({ days: 200, only: ['campaign'], env, client, db, now: new Date('2026-12-14T11:00:00Z'), log: quiet, stateFile });
  assert.strictEqual(s1.chunks, 2);
  assert.deepStrictEqual(s1.pulled, ['campaign:2026-05-28:2026-09-24', 'campaign:2026-09-25:2026-12-13']);
  const s2 = await backfill({ days: 200, only: ['campaign'], env, client, db, now: new Date('2026-12-14T11:00:00Z'), log: quiet, stateFile });
  assert.strictEqual(s2.pulled.length, 0);
  assert.strictEqual(s2.skipped.length, 2);
  assert.strictEqual(calls, 2);
  await assert.rejects(backfill({ days: 800, env, client, db, stateFile }), /1..730/);
});

test('fields-probe: records only the fields Amazon accepted; the rest stay null with a STOP note', async () => {
  const dir = tmp();
  const file = path.join(dir, 'fields.json');
  fs.copyFileSync(ingest.FIELDS_PATH, file);
  const accepted = new Set(['target.targetId', 'placementClassification.value']);
  const client = {
    reportBody: (x) => x,
    runReport: async (spec) => {
      const bad = spec.fields.find((x) => !['date.value', 'campaign.id', 'adGroup.id'].includes(x) && !accepted.has(x));
      if (bad || spec.filter) { const e = new Error(`Unknown field ${bad || 'filter'}`); e.code = 'INVALID_ARGUMENT'; throw e; }
      return { rows: [{ 'target.targetId': 't1' }] };
    },
  };
  const lines = [];
  const r = await probe({ date: '2026-12-12', client, file, log: (l) => lines.push(l), only: ['targetId', 'placement', 'adId'] });
  assert.deepStrictEqual(r.accepted, { targetId: 'target.targetId', placement: 'placementClassification.value' });
  assert.deepStrictEqual(r.stillMissing, ['adId']);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(doc.fields.targetId, 'target.targetId');
  assert.strictEqual(doc.fields.adId, null);
  assert.ok(doc.probeLog.some((x) => x.field === 'target.id' && x.ok === false));
  assert.ok(lines.some((l) => /^STOP: no accepted field for adId/.test(l)));
});

test('oauth: authorize URL, code exchange, .env upsert without echoing the token', async () => {
  const u = new URL(oauth.authorizeUrl({ clientId: 'cid', redirectUri: 'http://localhost:8790/cb', state: 's1' }));
  assert.strictEqual(u.origin + u.pathname, 'https://www.amazon.com/ap/oa');
  assert.deepStrictEqual([u.searchParams.get('scope'), u.searchParams.get('response_type'), u.searchParams.get('redirect_uri'), u.searchParams.get('state')], ['advertising::campaign_management', 'code', 'http://localhost:8790/cb', 's1']);
  let sent;
  const tok = await oauth.exchangeCode({ code: 'abc', clientId: 'cid', clientSecret: 'sec', redirectUri: 'http://localhost:8790/cb', fetch: async (url, opts) => { sent = { url, body: new URLSearchParams(opts.body) }; return { status: 200, text: async () => JSON.stringify({ refresh_token: 'Atzr|x', access_token: 'a' }) }; } });
  assert.strictEqual(tok.refresh_token, 'Atzr|x');
  assert.strictEqual(sent.body.get('grant_type'), 'authorization_code');
  assert.strictEqual(oauth.upsertEnv('A=1\nAMAZON_ADS_REFRESH_TOKEN=\nB=2\n', 'AMAZON_ADS_REFRESH_TOKEN', 'new'), 'A=1\nAMAZON_ADS_REFRESH_TOKEN=new\nB=2\n');
  assert.strictEqual(oauth.upsertEnv('A=1', 'AMAZON_ADS_REFRESH_TOKEN', 'new'), 'A=1\nAMAZON_ADS_REFRESH_TOKEN=new\n');
  await assert.rejects(oauth.exchangeCode({ code: 'x', clientId: 'c', clientSecret: 's', redirectUri: 'r', fetch: async () => ({ status: 400, text: async () => '{"error":"invalid_grant"}' }) }), /400/);
});
