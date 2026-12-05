// Amazon Ads API client: recorded/fake responses only (no credentials exist, no network).
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const api = require('./amazon-ads-api');

const ENV = {
  AMAZON_ADS_CLIENT_ID: 'amzn1.application-oa2-client.test',
  AMAZON_ADS_CLIENT_SECRET: 'secret',
  AMAZON_ADS_REFRESH_TOKEN: 'Atzr|refresh',
  AMAZON_ADS_ACCOUNT_ID: 'amzn1.ads-account.g.test',
};

function res(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(text);
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (k) => h[k.toLowerCase()] ?? null }, text: async () => buf.toString('utf8'), arrayBuffer: async () => buf };
}

// A fake world: a clock moved by sleep(), a scripted fetch, and a log of calls.
function world(handler, env = ENV) {
  const calls = [];
  const sleeps = [];
  let t = Date.parse('2026-12-07T14:30:00Z');
  const fetch = async (url, opts = {}) => {
    calls.push({ url, opts, body: opts.body ? JSON.parse(opts.body) : null });
    if (url === api.TOKEN_URL) return res(200, { access_token: `tok${calls.filter((c) => c.url === api.TOKEN_URL).length}`, expires_in: 3600 });
    return handler(url, opts, calls);
  };
  const client = api.createClient({ env, fetch, sleep: async (ms) => { sleeps.push(ms); t += ms; }, now: () => t });
  return { client, calls, sleeps, advance: (ms) => { t += ms; } };
}

test('credentials: missing env names are listed by name, never values', () => {
  assert.deepStrictEqual(api.missingCredentials({}), api.REQUIRED_ENV);
  assert.strictEqual(api.hasCredentials(ENV), true);
  assert.deepStrictEqual(api.missingCredentials({ ...ENV, AMAZON_ADS_REFRESH_TOKEN: ' ' }), ['AMAZON_ADS_REFRESH_TOKEN']);
});

test('token refresh: LWA once, cached, refreshed after expiry, and on a 401', async () => {
  let n = 0;
  const w = world(() => { n++; return n === 3 ? res(401, { code: 'UNAUTHORIZED', message: 'expired' }) : res(200, { campaigns: [] }); });
  await w.client.query('campaigns');
  await w.client.query('campaigns');
  const tokenCalls = () => w.calls.filter((c) => c.url === api.TOKEN_URL).length;
  assert.strictEqual(tokenCalls(), 1, 'second call reuses the token');
  const lwa = w.calls.find((c) => c.url === api.TOKEN_URL).body;
  assert.deepStrictEqual(Object.keys(lwa).sort(), ['client_id', 'client_secret', 'grant_type', 'refresh_token']);
  assert.strictEqual(lwa.grant_type, 'refresh_token');
  await w.client.query('campaigns'); // 401 -> refresh -> retry
  assert.strictEqual(tokenCalls(), 2);
  w.advance(3600_000);
  await w.client.query('campaigns');
  assert.strictEqual(tokenCalls(), 3, 'expired token refreshed');
});

test('token refresh: no credentials -> NO_CREDENTIALS error before any request', async () => {
  const w = world(() => res(200, {}), {});
  await assert.rejects(w.client.query('campaigns'), (e) => e.code === 'NO_CREDENTIALS' && /AMAZON_ADS_CLIENT_ID/.test(e.message));
  assert.strictEqual(w.calls.length, 0);
});

test('headers: bearer, client id, account id; the scope header only when a profile id is set', async () => {
  const w = world(() => res(200, { targets: [] }));
  await w.client.query('targets', { stateFilter: { include: ['ENABLED'] } });
  const call = w.calls.find((c) => c.url.endsWith('/adsApi/v1/query/targets'));
  assert.strictEqual(call.url, 'https://advertising-api.amazon.com/adsApi/v1/query/targets');
  assert.strictEqual(call.opts.headers.Authorization, 'Bearer tok1');
  assert.strictEqual(call.opts.headers['Amazon-Ads-ClientId'], ENV.AMAZON_ADS_CLIENT_ID);
  assert.strictEqual(call.opts.headers['Amazon-Ads-AccountId'], ENV.AMAZON_ADS_ACCOUNT_ID);
  assert.ok(!('Amazon-Advertising-API-Scope' in call.opts.headers));
  assert.deepStrictEqual(call.body.adProductFilter, { include: ['SPONSORED_PRODUCTS'] });
  assert.deepStrictEqual(call.body.stateFilter, { include: ['ENABLED'] });
  const w2 = world(() => res(200, { targets: [] }), { ...ENV, AMAZON_ADS_PROFILE_ID: '123', AMAZON_ADS_ENDPOINT: 'https://x.example/' });
  await w2.client.query('targets');
  const c2 = w2.calls.find((c) => c.url.includes('/query/'));
  assert.strictEqual(c2.opts.headers['Amazon-Advertising-API-Scope'], '123');
  assert.strictEqual(c2.url, 'https://x.example/adsApi/v1/query/targets');
});

test('429 then success: honours Retry-After seconds, else backs off 10 s, 20 s', async () => {
  let n = 0;
  const w = world(() => {
    n++;
    if (n === 1) return res(429, { code: 'TOO_MANY_REQUESTS', message: 'slow down' }, { 'Retry-After': '2' });
    if (n === 2 || n === 3) return res(429, { code: 'TOO_MANY_REQUESTS', message: 'slow down' });
    return res(200, { ads: [{ adId: '1' }] });
  });
  const ads = await w.client.query('ads');
  assert.deepStrictEqual(ads, [{ adId: '1' }]);
  assert.deepStrictEqual(w.sleeps, [2000, 10000, 20000]);
});

test('429 forever: gives up after maxRetries with the status in the error', async () => {
  const w = world(() => res(429, { code: 'TOO_MANY_REQUESTS', message: 'slow down' }));
  await assert.rejects(w.client.query('ads'), (e) => e.status === 429 && /slow down/.test(e.message));
  assert.strictEqual(w.sleeps.length, 5);
  assert.deepStrictEqual(w.sleeps.slice(-2), [60000, 60000], 'backoff capped at 60 s');
});

test('query: follows nextToken across pages', async () => {
  const w = world((url, opts) => {
    const b = JSON.parse(opts.body);
    return b.nextToken ? res(200, { targets: [{ targetId: 'b' }] }) : res(200, { targets: [{ targetId: 'a' }], nextToken: 'p2' });
  });
  const all = await w.client.query('targets');
  assert.deepStrictEqual(all.map((t) => t.targetId), ['a', 'b']);
});

test('multi-status: a partial failure is reported per item, never by the HTTP code', async () => {
  const w = world(() => res(207, {
    success: [{ index: 0, target: { targetId: 't1', state: 'PAUSED' } }, { index: 2, target: { targetId: 't3', state: 'PAUSED' } }],
    error: [{ index: 1, errors: [{ code: 'INVALID_ARGUMENT', message: 'target is archived' }] }],
  }));
  const items = [{ targetId: 't1', state: 'PAUSED' }, { targetId: 't2', state: 'PAUSED' }, { targetId: 't3', state: 'PAUSED' }, { targetId: 't4', state: 'PAUSED' }];
  const r = await w.client.update('targets', items);
  assert.deepStrictEqual(r.map((x) => x.ok), [true, false, true, false]);
  assert.strictEqual(r[1].errors[0].message, 'target is archived');
  assert.strictEqual(r[3].errors[0].code, 'NO_STATUS', 'no entry for an item is a failure');
  assert.strictEqual(r[0].item.targetId, 't1');
  const body = w.calls.find((c) => c.url.endsWith('/update/targets')).body;
  assert.deepStrictEqual(body, { targets: items });
});

test('writes: batches of 1,000 per call', async () => {
  const w = world((url, opts) => {
    const b = JSON.parse(opts.body);
    return res(207, { success: b.targets.map((t, i) => ({ index: i, target: t })) });
  });
  const items = Array.from({ length: 2500 }, (_, i) => ({ targetId: String(i), bid: { bid: 0.5 } }));
  const r = await w.client.update('targets', items);
  assert.strictEqual(r.length, 2500);
  assert.ok(r.every((x) => x.ok));
  assert.deepStrictEqual(w.calls.filter((c) => c.url.endsWith('/update/targets')).map((c) => c.body.targets.length), [1000, 1000, 500]);
});

test('reports: create -> poll about once a minute -> download parts without Amazon auth headers', async () => {
  const rows = [{ 'date.value': '2026-12-01', 'campaign.id': '1', 'metric.clicks': 3 }, { date: { value: '2026-12-02' }, campaign: { id: '1' }, metric: { clicks: 4 } }];
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(rows)));
  let polls = 0;
  const w = world((url) => {
    if (url.endsWith('/create/reports')) return res(207, { success: [{ index: 0, report: { reportId: 'r1', status: 'PENDING' } }] });
    if (url.endsWith('/retrieve/reports')) {
      polls++;
      return polls < 3
        ? res(207, { success: [{ index: 0, report: { reportId: 'r1', status: 'PROCESSING' } }] })
        : res(207, { success: [{ index: 0, report: { reportId: 'r1', status: 'COMPLETED', completedReportParts: [{ url: 'https://s3.example/part1.json.gz', sizeInBytes: gz.length, urlExpirationDateTime: 'x' }] } }] });
    }
    if (url.startsWith('https://s3.example/')) return res(200, gz);
    throw new Error(`unexpected ${url}`);
  });
  const out = await w.client.runReport({ startDate: '2026-12-01', endDate: '2026-12-02', fields: ['date.value', 'campaign.id', 'metric.clicks'] });
  assert.strictEqual(out.rows.length, 2);
  assert.strictEqual(api.getField(out.rows[0], 'campaign.id'), '1');
  assert.strictEqual(api.getField(out.rows[1], 'metric.clicks'), 4);
  assert.deepStrictEqual(w.sleeps, [60000, 60000]);
  const create = w.calls.find((c) => c.url.endsWith('/create/reports')).body;
  assert.deepStrictEqual(create.accessRequestedAccounts, [{ advertiserAccountId: ENV.AMAZON_ADS_ACCOUNT_ID }]);
  assert.deepStrictEqual(create.reports[0].periods, [{ datePeriod: { startDate: '2026-12-01', endDate: '2026-12-02' } }]);
  assert.strictEqual(create.reports[0].format, 'GZIP_JSON');
  const dl = w.calls.find((c) => c.url.startsWith('https://s3.example/'));
  assert.ok(!dl.opts.headers || !dl.opts.headers.Authorization, 'no auth header on the pre-signed part URL');
});

test('reports: an unknown field comes back as an item error with its code', async () => {
  const w = world(() => res(207, { error: [{ index: 0, errors: [{ code: 'INVALID_ARGUMENT', message: 'Unknown field target.id', fieldLocation: 'reports[0].query.fields[3]' }] }] }));
  await assert.rejects(w.client.createReport({ startDate: '2026-12-01', endDate: '2026-12-01', fields: ['target.id'] }), (e) => e.code === 'INVALID_ARGUMENT' && /Unknown field/.test(e.message));
});

test('reports: FAILED status throws with the failure code', async () => {
  const w = world((url) => (url.endsWith('/create/reports')
    ? res(207, { success: [{ index: 0, report: { reportId: 'r2', status: 'PENDING' } }] })
    : res(207, { success: [{ index: 0, report: { reportId: 'r2', status: 'FAILED', failureCode: 'INTERNAL', failureReason: 'boom' } }] })));
  await assert.rejects(w.client.runReport({ startDate: '2026-12-01', endDate: '2026-12-01', fields: ['date.value'] }), (e) => e.code === 'INTERNAL');
});

test('read-back: old value for 30 s then the new one -> passes', async () => {
  let t0 = null;
  const w = world((url, opts, calls) => {
    const now = Date.parse('2026-12-07T14:30:00Z') + (w.sleeps || []).reduce((a, b) => a + b, 0);
    if (t0 == null) t0 = now;
    const bid = now - t0 >= 30_000 ? 0.62 : 0.81;
    return res(200, { targets: [{ targetId: 't1', bid: { bid, currencyCode: 'CAD' }, state: 'ENABLED' }] });
  });
  const r = await w.client.readBack('targets', ['t1'], (id, it) => it && it.bid.bid === 0.62, { timeoutMs: 60_000, intervalMs: 5_000 });
  assert.deepStrictEqual(r.ok, ['t1']);
  assert.deepStrictEqual(r.mismatched, []);
  assert.ok(w.sleeps.reduce((a, b) => a + b, 0) >= 30_000);
});

test('read-back: never changes -> mismatched after 60 s with the last value seen', async () => {
  const w = world(() => res(200, { targets: [{ targetId: 't1', bid: { bid: 0.81, currencyCode: 'CAD' }, state: 'ENABLED' }] }));
  const r = await w.client.readBack('targets', ['t1'], (id, it) => it && it.bid.bid === 0.62, { timeoutMs: 60_000, intervalMs: 5_000 });
  assert.deepStrictEqual(r.ok, []);
  assert.strictEqual(r.mismatched.length, 1);
  assert.strictEqual(r.mismatched[0].item.bid.bid, 0.81);
  assert.strictEqual(w.sleeps.reduce((a, b) => a + b, 0), 60_000);
});

test('parseReportPart: gzip JSON array, wrapped rows, and JSON lines', () => {
  assert.deepStrictEqual(api.parseReportPart(zlib.gzipSync('[{"a":1}]')), [{ a: 1 }]);
  assert.deepStrictEqual(api.parseReportPart(Buffer.from('{"rows":[{"a":2}]}')), [{ a: 2 }]);
  assert.deepStrictEqual(api.parseReportPart(Buffer.from('{"a":3}\n{"a":4}\n')), [{ a: 3 }, { a: 4 }]);
});

test('retryAfterMs: seconds or an HTTP date', () => {
  assert.strictEqual(api.retryAfterMs('3'), 3000);
  assert.strictEqual(api.retryAfterMs('Mon, 07 Dec 2026 14:30:10 GMT', Date.parse('2026-12-07T14:30:00Z')), 10000);
  assert.strictEqual(api.retryAfterMs(null), null);
});
