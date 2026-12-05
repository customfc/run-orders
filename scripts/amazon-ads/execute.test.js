// execute.js: G7 read-back, G8 re-read, G9 change log + rerun, multi-status, one alert; act.js G1.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { executePlan } = require('./execute');
const { fakeAds, T, A, C, G } = require('./fake-api');
const { openDb } = require('./fixture-load');
const { world } = require('./testkit');
const act = require('./act');

const ch = (o) => ({ campaignId: 'c1', adGroupId: 'g1', label: o.entityId || 'x', evidence: {}, ...o, key: o.key || `${o.rule}:${o.entityId}:${o.field}` });
const RUN = '2026-12-14';

function plan(changes) { return { changes, g2: { breaker: false }, freshness: { ok: true, problems: [] } }; }
function logRows(db) { return db.prepare('SELECT plan_key, status, reason, read_back, entity_id FROM ads_change_log ORDER BY id').all(); }

test('execute: partial failure is per item; read-back mismatch fails; independent changes carry on; one alert', async () => {
  const f = fakeAds({ targets: [T('t1'), T('t2'), T('t3', { bid: 1 })], ads: [A('a1')], adGroups: [G('g1')], failIds: ['t2'], neverIds: ['t3'] });
  const db = openDb();
  const alerts = [];
  const p = plan([
    ch({ rule: 'R2', kind: 'pause', entityType: 'target', entityId: 't1', field: 'state', before: 'ENABLED', after: 'PAUSED' }),
    ch({ rule: 'R2', kind: 'pause', entityType: 'target', entityId: 't2', field: 'state', before: 'ENABLED', after: 'PAUSED' }),
    ch({ rule: 'R7', kind: 'cut', entityType: 'target', entityId: 't3', field: 'bid', before: 1, after: 0.75 }),
    ch({ rule: 'R1', kind: 'pause', entityType: 'ad', entityId: 'a1', field: 'state', before: 'ENABLED', after: 'PAUSED' }),
    ch({ rule: 'R3', kind: 'negative', entityType: 'target', entityId: null, field: 'create', key: 'g1:grout sealer:NEGATIVE_EXACT', before: null, after: { keyword: 'grout sealer', matchType: 'EXACT', negative: true }, create: { adGroupId: 'g1', campaignId: 'c1', keyword: 'grout sealer', matchType: 'EXACT', negative: true } }),
  ]);
  const r = await executePlan({ plan: p, db, client: f.client, runId: RUN, sendAlert: async (a) => alerts.push(a) });
  const st = Object.fromEntries(r.results.map((x) => [x.key, x.status]));
  assert.deepStrictEqual(st, { 'R2:t1:state': 'done', 'R2:t2:state': 'failed', 'R7:t3:bid': 'failed', 'R1:a1:state': 'done', 'g1:grout sealer:NEGATIVE_EXACT': 'done' });
  assert.match(r.results.find((x) => x.key === 'R2:t2:state').reason, /item error: INVALID_ARGUMENT/);
  assert.match(r.results.find((x) => x.key === 'R7:t3:bid').reason, /G7 read-back mismatch/);
  assert.strictEqual(alerts.length, 1, 'one alert for the whole run');
  assert.match(alerts[0].text, /2 change\(s\)/);
  assert.strictEqual(f.store.targets.get('t1').state, 'PAUSED');
  const neg = [...f.store.targets.values()].find((t) => t.negative);
  assert.strictEqual(neg.targetDetails.keywordTarget.keyword, 'grout sealer');
  const rows = logRows(db);
  assert.deepStrictEqual(rows.map((x) => x.status), ['done', 'failed', 'failed', 'done', 'done']);
  assert.strictEqual(rows[4].entity_id, neg.targetId, 'the created target id is written back');
  // Phase order: pauses/negatives before anything else in one run
  assert.deepStrictEqual(f.writes.map((w) => `${w.op}/${w.res}`), ['update/targets', 'update/ads', 'create/targets']);
});

test('execute: a write that shows after 30 s passes read-back; G9 rerun the same week skips done rows', async () => {
  const f = fakeAds({ targets: [T('t1', { bid: 1 })], adGroups: [G('g1')], lagMs: 30_000 });
  const db = openDb();
  const p = plan([ch({ rule: 'R7', kind: 'cut', entityType: 'target', entityId: 't1', field: 'bid', before: 1, after: 0.75 })]);
  const r = await executePlan({ plan: p, db, client: f.client, runId: RUN, readBackOpts: { timeoutMs: 60_000, intervalMs: 5_000 } });
  assert.strictEqual(r.results[0].status, 'done');
  assert.deepStrictEqual(r.results[0].readBack, { state: 'ENABLED', bid: 0.75 });
  const before = f.writes.length;
  const r2 = await executePlan({ plan: p, db, client: f.client, runId: RUN });
  assert.strictEqual(r2.results[0].status, 'done');
  assert.match(r2.results[0].reason, /G9/);
  assert.strictEqual(f.writes.length, before, 'no second write');
});

test('execute: G8 skips an entity changed since the plan, and marks done one that already shows the new value', async () => {
  const f = fakeAds({ targets: [T('t1', { bid: 0.9 }), T('t2', { state: 'PAUSED' }), T('t3', { bid: null })], adGroups: [G('g1', { defaultBid: 0.6 })], campaigns: [C('c1', { tos: 20 })] });
  const db = openDb();
  const p = plan([
    ch({ rule: 'R7', kind: 'cut', entityType: 'target', entityId: 't1', field: 'bid', before: 1, after: 0.75 }),
    ch({ rule: 'R2', kind: 'pause', entityType: 'target', entityId: 't2', field: 'state', before: 'ENABLED', after: 'PAUSED' }),
    ch({ rule: 'R6', kind: 'rebase', entityType: 'target', entityId: 't3', field: 'bid', before: 0.6, after: 0.3 }),
    ch({ rule: 'R6', kind: 'placement', entityType: 'campaign', entityId: 'c1', adGroupId: null, field: 'placement', before: { TOP_OF_SEARCH: 0 }, after: { TOP_OF_SEARCH: 100 } }),
  ]);
  const r = await executePlan({ plan: p, db, client: f.client, runId: RUN });
  const by = Object.fromEntries(r.results.map((x) => [x.key, x]));
  assert.strictEqual(by['R7:t1:bid'].status, 'skipped');
  assert.match(by['R7:t1:bid'].reason, /G8 changed since plan/);
  assert.strictEqual(by['R2:t2:state'].status, 'done');
  assert.strictEqual(by['R6:t3:bid'].status, 'done', 'inherited default bid compared through the ad group');
  assert.strictEqual(f.store.targets.get('t3').bid.bid, 0.3);
  assert.strictEqual(by['R6:c1:placement'].status, 'skipped', 'placement is 20% now, plan expected 0%');
});

test('execute: placement write keeps the other placement adjustments', async () => {
  const f = fakeAds({ campaigns: [C('c1')] });
  const db = openDb();
  const p = plan([ch({ rule: 'R6', kind: 'placement', entityType: 'campaign', entityId: 'c1', adGroupId: null, field: 'placement', before: { TOP_OF_SEARCH: 0 }, after: { TOP_OF_SEARCH: 73 } })]);
  const r = await executePlan({ plan: p, db, client: f.client, runId: RUN });
  assert.strictEqual(r.results[0].status, 'done');
  const list = f.store.campaigns.get('c1').optimizations.bidSettings.bidAdjustments.placementBidAdjustments;
  assert.deepStrictEqual(list, [{ placement: 'PRODUCT_PAGE', percentage: 0 }, { placement: 'TOP_OF_SEARCH', percentage: 73 }]);
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'amzads-'));

test('act G1: fixture runs are dry even with --live; AMZ_ADS_ACT_DISABLED blocks; config.live false stays dry', async () => {
  const out = tmp();
  const quiet = () => {};
  let r = await act.run({ fixture: 'default', today: '2026-12-14', live: true, out }, { log: quiet, env: {} });
  assert.strictEqual(r.mode, 'dry');
  assert.ok(fs.existsSync(path.join(out, '2026-12-14.plan.json')));
  assert.ok(fs.existsSync(path.join(out, '2026-12-14.json')));
  assert.ok(!fs.existsSync(path.join(out, '2026-12-14.done.json')));
  assert.strictEqual(r.weekly.needsYes[0].type, 'go-live');
  const w = world();
  w.campaign('c1').adGroup('g1', 'c1').ad('a1', 'g1', 'c1', { asin: 'A1' });
  r = await act.run({ today: '2026-12-14', live: true, out: tmp() }, { log: quiet, env: { AMZ_ADS_ACT_DISABLED: '1' }, db: w.db, beRows: [{ asin: 'A1', be: 0.15, revenue: 1000, costed: 3, net_profit: 150 }] });
  assert.strictEqual(r.mode, 'blocked');
  r = await act.run({ today: '2026-12-14', live: true, out: tmp() }, { log: quiet, env: {}, db: w.db, beRows: [{ asin: 'A1', be: 0.15, revenue: 1000, costed: 3, net_profit: 150 }] });
  assert.strictEqual(r.mode, 'dry', 'committed config has live: false');
  assert.ok(r.weekly.notes.some((n) => /config.live is false/.test(n)));
});

test('act live: stale data (G8) writes nothing and alerts once; fresh data writes and records done.json', async () => {
  const cfgDir = tmp();
  const cfgFile = path.join(cfgDir, 'amazon-ads.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'amazon-ads.json'), 'utf8')), live: true }));
  const mk = (fresh) => {
    const w = world();
    w.campaign('c1').adGroup('g1', 'c1').ad('a1', 'g1', 'c1', { asin: 'A1' }).ad('a2', 'g1', 'c1', { asin: 'A2' })
      .adStats('a1', 'g1', 'c1', { asin: 'A1', clicks: 40, cost: 10, purchases: 2, sales: 100 })
      .target('t1', 'g1', 'c1', { keyword: 'shower drain', match: 'BROAD', bid: 0.5 }).tStats('t1', 'g1', 'c1', { clicks: 3, cost: 2 })
      .target('t9', 'g1', 'c1', { keyword: 'schluter', match: 'BROAD', bid: 0.5 }).tStats('t9', 'g1', 'c1', { clicks: 30, cost: 8, purchases: 2, sales: 100 })
      .campaignStats('c1', { cost: 10 });
    if (fresh) {
      const d = w.day(-8);
      w.campaignStats('c1', { date: d, cost: 1, clicks: 1 }).placement('c1', 'TOP_OF_SEARCH', { date: d, clicks: 1 }).tStats('t9', 'g1', 'c1', { date: d, clicks: 1 })
        .term('g1', 'c1', 'schluter', { date: d, clicks: 1 }).adStats('a2', 'g1', 'c1', { date: d, asin: 'A2', clicks: 1 });
    }
    return w;
  };
  const be = [{ asin: 'A1', be: 0.15, revenue: 1000, costed: 3, net_profit: 150 }, { asin: 'A2', be: 0.15, revenue: 1000, costed: 3, net_profit: 150 }];
  const now = new Date('2026-12-14T14:30:00Z');
  const env = { AMAZON_ADS_CLIENT_ID: 'c', AMAZON_ADS_CLIENT_SECRET: 's', AMAZON_ADS_REFRESH_TOKEN: 'r' };
  const quiet = () => {};
  let alerts = [];
  const f1 = fakeAds({ targets: [T('t1')], adGroups: [G('g1')] });
  let out = tmp();
  let r = await act.run({ today: '2026-12-14', live: true, out, config: cfgFile }, { now, log: quiet, env, db: mk(false).db, beRows: be, client: f1.client, sendAlert: async (a) => alerts.push(a) });
  assert.strictEqual(r.mode, 'live');
  assert.strictEqual(r.execution, null);
  assert.strictEqual(alerts.length, 1);
  assert.match(alerts[0].text, /stale data/);
  assert.strictEqual(f1.writes.length, 0);
  alerts = [];
  const f2 = fakeAds({ targets: [T('t1'), T('t9')], adGroups: [G('g1')] });
  out = tmp();
  r = await act.run({ today: '2026-12-14', live: true, out, config: cfgFile }, { now, log: quiet, env, db: mk(true).db, beRows: be, client: f2.client, sendAlert: async (a) => alerts.push(a) });
  assert.strictEqual(alerts.length, 0);
  const st = Object.fromEntries(r.execution.results.map((x) => [x.key, x.status]));
  assert.strictEqual(st['R2:t1:state'], 'done');
  assert.ok(Object.values(st).every((s) => s === 'done'));
  const done = JSON.parse(fs.readFileSync(path.join(out, '2026-12-14.done.json'), 'utf8'));
  assert.strictEqual(done.results.find((x) => x.key === 'R2:t1:state').readBack.state, 'PAUSED');
  assert.strictEqual(r.weekly.mode, 'live');
  assert.strictEqual(r.weekly.done.total, r.execution.results.length);
  assert.ok(r.weekly.done.items.some((i) => i.what === 'paused' && /shower drain/.test(i.label) && /PAUSED/.test(i.after)), 'after shows the read-back value');
  // rerun the same week: reuses the live plan, nothing new written (G9)
  const writes = f2.writes.length;
  const r2 = await act.run({ today: '2026-12-14', live: true, out, config: cfgFile }, { now, log: quiet, env, db: r.db, beRows: be, client: f2.client, sendAlert: async (a) => alerts.push(a) });
  assert.ok(r2.execution.results.every((x) => x.status === 'done' && /G9/.test(x.reason)));
  assert.strictEqual(f2.writes.length, writes);
});
