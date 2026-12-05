/**
 * Amazon Ads API v1 client (Sponsored Products) — docs/AMAZON-ADS-OPTIMIZER-SPEC-2026-12-04.md §3.
 *
 * Coded against Amazon's OpenAPI files committed in scripts/amazon-ads/openapi/:
 *   - AmazonAdsAPIALLReportsContract_prod_3p.json  (POST /adsApi/v1/{create,retrieve}/reports)
 *   - AmazonAdsAPISPMerged_prod_3p.json            (POST /adsApi/v1/{query,create,update}/{campaigns,adGroups,ads,targets})
 *
 * - LWA token refresh (same shape as lib/sp-api.js refreshAccessToken/getToken), cached until 60 s
 *   before expiry; a 401 drops the token and retries once.
 * - Headers: Authorization Bearer, Amazon-Ads-ClientId (required), Amazon-Ads-AccountId and
 *   Amazon-Advertising-API-Scope (optional, only sent when the env names are set).
 * - 429 / 5xx: honour Retry-After (seconds or HTTP date), else exponential backoff 10 s -> 60 s
 *   (the getItemOffersBatch loop in lib/sp-api.js).
 * - create/update answer 207 multi-status: every item is checked on its own (`results[i].ok`),
 *   never the HTTP code.
 * - Reports are async: create -> poll retrieve about once a minute -> download every
 *   completedReportParts[] URL WITHOUT Amazon auth headers (pre-signed), gunzip, parse.
 *
 * Everything takes injectable fetch/sleep/now so tests run on recorded responses only.
 *
 * Env: AMAZON_ADS_CLIENT_ID, AMAZON_ADS_CLIENT_SECRET, AMAZON_ADS_REFRESH_TOKEN,
 *      AMAZON_ADS_ACCOUNT_ID, AMAZON_ADS_PROFILE_ID (optional), AMAZON_ADS_ENDPOINT (optional).
 */

const zlib = require('zlib');

const DEFAULT_ENDPOINT = 'https://advertising-api.amazon.com';
const TOKEN_URL = 'https://api.amazon.com/auth/o2/token';
const AD_PRODUCT = 'SPONSORED_PRODUCTS';
const REQUIRED_ENV = ['AMAZON_ADS_CLIENT_ID', 'AMAZON_ADS_CLIENT_SECRET', 'AMAZON_ADS_REFRESH_TOKEN'];

// Per resource: the list key in query responses / request bodies, the item key in a
// multi-status success entry, the id field, and the id filter name used by query.
const RESOURCES = {
  campaigns: { listKey: 'campaigns', itemKey: 'campaign', idKey: 'campaignId', idFilter: 'campaignIdFilter', idFilterMax: 1000 },
  adGroups: { listKey: 'adGroups', itemKey: 'adGroup', idKey: 'adGroupId', idFilter: 'adGroupIdFilter', idFilterMax: 1000 },
  ads: { listKey: 'ads', itemKey: 'ad', idKey: 'adId', idFilter: 'adIdFilter', idFilterMax: 100 },
  targets: { listKey: 'targets', itemKey: 'target', idKey: 'targetId', idFilter: 'targetIdFilter', idFilterMax: 100 },
};
const WRITE_BATCH = 1000; // maxItems on every create/update request

class AdsApiError extends Error {
  constructor(message, { status, body, errors, code } = {}) {
    super(message);
    this.name = 'AdsApiError';
    this.status = status;
    this.body = body;
    this.errors = errors || [];
    this.code = code;
  }
}

function missingCredentials(env = process.env) {
  return REQUIRED_ENV.filter((k) => !env[k] || !String(env[k]).trim());
}
function hasCredentials(env = process.env) {
  return missingCredentials(env).length === 0;
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry-After is either delay-seconds or an HTTP date.
function retryAfterMs(value, now = Date.now()) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const k = Object.keys(headers).find((h) => h.toLowerCase() === name.toLowerCase());
  return k ? headers[k] : null;
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// Map a multi-status body ({success:[{index, <itemKey>}], error:[{index, errors}]}) back onto the
// request items. An item with neither entry is a failure too (never assume success).
function alignMultiStatus(body, items, itemKey) {
  const results = items.map((input) => ({ ok: false, input, errors: [{ code: 'NO_STATUS', message: 'no status returned for this item' }] }));
  for (const s of (body && body.success) || []) {
    if (s && Number.isInteger(s.index) && results[s.index]) results[s.index] = { ok: true, input: items[s.index], item: s[itemKey] };
  }
  for (const e of (body && body.error) || []) {
    if (e && Number.isInteger(e.index) && results[e.index]) results[e.index] = { ok: false, input: items[e.index], errors: e.errors || [] };
  }
  return results;
}

// A report row may come back flat ({"campaign.id": ...}) or nested ({campaign:{id}}).
function getField(row, field) {
  if (!row) return undefined;
  if (Object.prototype.hasOwnProperty.call(row, field)) return row[field];
  let cur = row;
  for (const part of field.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

// Parse one downloaded report part: gzip or plain, JSON array / {rows|data|report} / JSON lines.
function parseReportPart(buf) {
  let b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) b = zlib.gunzipSync(b);
  const text = b.toString('utf8').trim();
  if (!text) return [];
  try {
    const j = JSON.parse(text);
    if (Array.isArray(j)) return j;
    for (const k of ['rows', 'data', 'report', 'records']) if (Array.isArray(j[k])) return j[k];
    return [j];
  } catch {
    return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  }
}

function createClient({
  env = process.env,
  fetch: fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  now = Date.now,
  log = () => {},
  maxRetries = 5,
  backoffStartMs = 10_000,
  backoffMaxMs = 60_000,
} = {}) {
  let accessToken = null;
  let tokenExpiresAt = 0;
  const endpoint = (env.AMAZON_ADS_ENDPOINT || DEFAULT_ENDPOINT).replace(/\/+$/, '');

  async function refreshAccessToken() {
    const missing = missingCredentials(env);
    if (missing.length) throw new AdsApiError(`Missing Amazon Ads credentials in env: ${missing.join(', ')}`, { code: 'NO_CREDENTIALS' });
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: env.AMAZON_ADS_REFRESH_TOKEN,
        client_id: env.AMAZON_ADS_CLIENT_ID,
        client_secret: env.AMAZON_ADS_CLIENT_SECRET,
      }),
    });
    const text = await res.text();
    if (res.status !== 200) throw new AdsApiError(`LWA token refresh failed: ${res.status} — ${text.slice(0, 300)}`, { status: res.status, body: text });
    let data;
    try { data = JSON.parse(text); } catch (e) { throw new AdsApiError(`LWA parse error: ${e.message}`); }
    accessToken = data.access_token;
    tokenExpiresAt = now() + ((data.expires_in || 3600) - 60) * 1000;
    return accessToken;
  }

  async function getToken() {
    if (accessToken && now() < tokenExpiresAt) return accessToken;
    return refreshAccessToken();
  }

  function buildHeaders(token) {
    const h = {
      Authorization: `Bearer ${token}`,
      'Amazon-Ads-ClientId': env.AMAZON_ADS_CLIENT_ID,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (env.AMAZON_ADS_ACCOUNT_ID) h['Amazon-Ads-AccountId'] = env.AMAZON_ADS_ACCOUNT_ID;
    if (env.AMAZON_ADS_PROFILE_ID) h['Amazon-Advertising-API-Scope'] = env.AMAZON_ADS_PROFILE_ID;
    return h;
  }

  // POST a JSON body; returns the parsed body for 200/207. Retries 429 and 5xx.
  async function post(path, body) {
    let attempt = 0;
    let wait = backoffStartMs;
    let authRetried = false;
    for (;;) {
      const token = await getToken();
      const res = await fetchImpl(endpoint + path, { method: 'POST', headers: buildHeaders(token), body: JSON.stringify(body) });
      const text = await res.text();
      if (res.status === 200 || res.status === 207) {
        try { return text ? JSON.parse(text) : {}; } catch (e) { throw new AdsApiError(`${path}: bad JSON (${e.message})`, { status: res.status, body: text }); }
      }
      if (res.status === 401 && !authRetried) { // token revoked/expired early: refresh once
        authRetried = true; accessToken = null; tokenExpiresAt = 0;
        continue;
      }
      const retryable = res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504;
      if (retryable && attempt < maxRetries) {
        attempt++;
        const ra = retryAfterMs(headerGet(res.headers, 'retry-after'), now());
        const ms = ra != null ? ra : wait;
        log(`[amazon-ads-api] ${path} ${res.status}, retry ${attempt}/${maxRetries} in ${Math.round(ms / 1000)}s`);
        await sleep(ms);
        if (ra == null) wait = Math.min(wait * 2, backoffMaxMs);
        continue;
      }
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      const msg = parsed && (parsed.message || (parsed.errors && parsed.errors[0] && parsed.errors[0].message));
      throw new AdsApiError(`${path} failed: ${res.status}${msg ? ` — ${msg}` : ` — ${text.slice(0, 300)}`}`, {
        status: res.status, body: text, code: parsed && parsed.code, errors: parsed && parsed.errors,
      });
    }
  }

  // ── Campaign management ───────────────────────────────────────────────────

  // Every page of a query. `filters` are merged into the body (e.g. {stateFilter:{include:['ENABLED']}}).
  async function query(resource, filters = {}) {
    const r = RESOURCES[resource];
    if (!r) throw new Error(`unknown resource ${resource}`);
    const out = [];
    let nextToken;
    do {
      const body = { adProductFilter: { include: [AD_PRODUCT] }, maxResults: 1000, ...filters };
      if (nextToken) body.nextToken = nextToken;
      const res = await post(`/adsApi/v1/query/${resource}`, body);
      out.push(...((res && res[r.listKey]) || []));
      nextToken = res && res.nextToken;
    } while (nextToken);
    return out;
  }

  async function queryByIds(resource, ids, filters = {}) {
    const r = RESOURCES[resource];
    const out = [];
    for (const part of chunk([...new Set(ids)], r.idFilterMax)) {
      out.push(...await query(resource, { ...filters, [r.idFilter]: { include: part } }));
    }
    return out;
  }

  async function write(op, resource, items) {
    const r = RESOURCES[resource];
    if (!r) throw new Error(`unknown resource ${resource}`);
    const results = [];
    for (const part of chunk(items, WRITE_BATCH)) {
      const body = await post(`/adsApi/v1/${op}/${resource}`, { [r.listKey]: part });
      results.push(...alignMultiStatus(body, part, r.itemKey));
    }
    return results;
  }
  const update = (resource, items) => write('update', resource, items);
  const create = (resource, items) => write('create', resource, items);

  // G7 read-back: re-query `ids` until `expect(id, item)` holds for each, for up to timeoutMs.
  // Returns {ok: [id], mismatched: [{id, item}], items: Map}.
  async function readBack(resource, ids, expect, { timeoutMs = 60_000, intervalMs = 5_000 } = {}) {
    const r = RESOURCES[resource];
    const deadline = now() + timeoutMs;
    let pending = [...new Set(ids)];
    const items = new Map();
    const ok = [];
    for (;;) {
      const got = pending.length ? await queryByIds(resource, pending) : [];
      for (const it of got) items.set(String(it[r.idKey]), it);
      pending = pending.filter((id) => {
        if (expect(id, items.get(String(id)))) { ok.push(id); return false; }
        return true;
      });
      if (!pending.length || now() >= deadline) break;
      await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
    }
    return { ok, mismatched: pending.map((id) => ({ id, item: items.get(String(id)) || null })), items };
  }

  // ── Reports ───────────────────────────────────────────────────────────────

  function reportBody({ accountId, startDate, endDate, fields, filter, format = 'GZIP_JSON' }) {
    const acct = accountId || env.AMAZON_ADS_ACCOUNT_ID;
    if (!acct) throw new AdsApiError('AMAZON_ADS_ACCOUNT_ID is needed for reports', { code: 'NO_ACCOUNT' });
    const query = { fields };
    if (filter) query.filter = filter;
    return {
      accessRequestedAccounts: [{ advertiserAccountId: acct }],
      reports: [{ format, periods: [{ datePeriod: { startDate, endDate } }], query }],
    };
  }

  // Returns the Report object. An item-level error (e.g. an unknown field) throws with .errors set.
  async function createReport(spec) {
    const res = await post('/adsApi/v1/create/reports', reportBody(spec));
    const ok = res && res.success && res.success[0];
    if (ok && ok.report) return ok.report;
    const err = res && res.error && res.error[0];
    const errors = (err && err.errors) || [];
    throw new AdsApiError(`create report rejected: ${errors.map((e) => `${e.code}: ${e.message}`).join('; ') || 'no report returned'}`, { errors, code: errors[0] && errors[0].code });
  }

  async function retrieveReport(reportId) {
    const res = await post('/adsApi/v1/retrieve/reports', { reportIds: [reportId] });
    const ok = res && res.success && res.success[0];
    if (ok && ok.report) return ok.report;
    const err = res && res.error && res.error[0];
    const errors = (err && err.errors) || [];
    throw new AdsApiError(`retrieve report ${reportId} failed: ${errors.map((e) => e.message).join('; ') || 'no report returned'}`, { errors });
  }

  async function waitForReport(reportId, { pollMs = 60_000, timeoutMs = 3 * 3600_000 } = {}) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const rep = await retrieveReport(reportId);
      if (rep.status === 'COMPLETED') return rep;
      if (rep.status === 'FAILED') {
        throw new AdsApiError(`report ${reportId} FAILED: ${rep.failureCode || ''} ${rep.failureReason || ''}`.trim(), { code: rep.failureCode || 'REPORT_FAILED' });
      }
      if (now() >= deadline) throw new AdsApiError(`report ${reportId} still ${rep.status} after ${Math.round(timeoutMs / 60000)} min`, { code: 'REPORT_TIMEOUT' });
      await sleep(pollMs);
    }
  }

  // Part URLs are pre-signed: no Amazon auth headers.
  async function downloadReport(report) {
    const rows = [];
    for (const part of report.completedReportParts || []) {
      const res = await fetchImpl(part.url, { method: 'GET' });
      if (res.status !== 200) throw new AdsApiError(`report part download failed: ${res.status}`, { status: res.status });
      const buf = Buffer.from(await res.arrayBuffer());
      rows.push(...parseReportPart(buf));
    }
    return rows;
  }

  async function runReport(spec, waitOpts) {
    const rep = await createReport(spec);
    const done = rep.status === 'COMPLETED' ? rep : await waitForReport(rep.reportId, waitOpts);
    return { report: done, rows: await downloadReport(done) };
  }

  return {
    endpoint,
    getToken,
    refreshAccessToken,
    post,
    query,
    queryByIds,
    update,
    create,
    readBack,
    createReport,
    retrieveReport,
    waitForReport,
    downloadReport,
    runReport,
    reportBody,
    _resetToken() { accessToken = null; tokenExpiresAt = 0; },
  };
}

// Pull a sales-attribution aware state out of an API entity ("ENABLED"/"PAUSED"/"ARCHIVED").
function stateOf(entity) {
  return entity && entity.state ? String(entity.state).toUpperCase() : null;
}

module.exports = {
  createClient,
  hasCredentials,
  missingCredentials,
  alignMultiStatus,
  parseReportPart,
  getField,
  retryAfterMs,
  stateOf,
  AdsApiError,
  RESOURCES,
  REQUIRED_ENV,
  AD_PRODUCT,
  DEFAULT_ENDPOINT,
  TOKEN_URL,
};
