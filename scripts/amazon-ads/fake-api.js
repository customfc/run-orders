/**
 * Test helper (not a test file): an in-memory stand-in for the Ads API v1 behind a fake fetch, so
 * execute/sync/act tests run the real client (multi-status, read-back, paging) without a network.
 * Knobs: failIds (item error), lagMs (new value visible only after that long), neverIds (write
 * "succeeds" but never shows: read-back must fail).
 */

const api = require('../../lib/amazon-ads-api');

const ID = { targets: 'targetId', ads: 'adId', campaigns: 'campaignId', adGroups: 'adGroupId' };
const FILTER = { targets: 'targetIdFilter', ads: 'adIdFilter', campaigns: 'campaignIdFilter', adGroups: 'adGroupIdFilter' };

function fakeAds({ targets = [], ads = [], campaigns = [], adGroups = [], failIds = [], neverIds = [], lagMs = 0, reports = {} } = {}) {
  const clock = { t: Date.parse('2026-12-14T14:30:00Z') };
  const store = { targets: new Map(), ads: new Map(), campaigns: new Map(), adGroups: new Map() };
  for (const [res, list] of Object.entries({ targets, ads, campaigns, adGroups })) for (const it of list) store[res].set(String(it[ID[res]]), JSON.parse(JSON.stringify(it)));
  const fail = new Set(failIds.map(String));
  const never = new Set(neverIds.map(String));
  const pending = []; // {res, id, patch, at}
  const writes = [];
  let seq = 9000;
  const json = (status, body) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(body), arrayBuffer: async () => Buffer.from(JSON.stringify(body)) });
  const settle = () => {
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (clock.t >= p.at) { Object.assign(store[p.res].get(p.id), p.patch); pending.splice(i, 1); }
    }
  };
  async function fetch(url, opts = {}) {
    if (url === api.TOKEN_URL) return json(200, { access_token: 'tok', expires_in: 3600 });
    if (reports[url]) return reports[url]();
    const m = url.match(/\/adsApi\/v1\/(query|update|create|retrieve)\/(\w+)/);
    if (!m) throw new Error(`fake api: unexpected ${url}`);
    const [, op, res] = m;
    const body = JSON.parse(opts.body || '{}');
    if (res === 'reports' && reports[op]) return reports[op](body);
    settle();
    if (op === 'query') {
      let items = [...store[res].values()];
      const f = body[FILTER[res]];
      if (f) items = items.filter((x) => f.include.includes(String(x[ID[res]])));
      if (body.adGroupIdFilter && res !== 'adGroups') items = items.filter((x) => body.adGroupIdFilter.include.includes(String(x.adGroupId)));
      return json(200, { [res]: items.map((x) => JSON.parse(JSON.stringify(x))) });
    }
    const list = body[res];
    writes.push({ op, res, items: list });
    const success = [];
    const error = [];
    list.forEach((it, index) => {
      if (op === 'create') {
        const id = String(++seq);
        const t = { ...it, targetId: id, targetLevel: 'AD_GROUP', bid: it.bid ? { bid: it.bid.bid, currencyCode: 'CAD' } : undefined };
        store.targets.set(id, t);
        success.push({ index, target: t });
        return;
      }
      const id = String(it[ID[res]]);
      if (fail.has(id) || !store[res].has(id)) { error.push({ index, errors: [{ code: 'INVALID_ARGUMENT', message: `cannot update ${id}` }] }); return; }
      const patch = {};
      if (it.state) patch.state = it.state;
      if (it.bid) patch.bid = { bid: it.bid.bid, currencyCode: 'CAD' };
      if (it.optimizations) patch.optimizations = it.optimizations;
      if (!never.has(id)) pending.push({ res, id, patch, at: clock.t + lagMs });
      success.push({ index, [res.replace(/s$/, '')]: { ...store[res].get(id), ...patch } });
    });
    settle();
    return json(207, { success, error });
  }
  const client = api.createClient({ env: { AMAZON_ADS_CLIENT_ID: 'c', AMAZON_ADS_CLIENT_SECRET: 's', AMAZON_ADS_REFRESH_TOKEN: 'r', AMAZON_ADS_ACCOUNT_ID: 'acct' }, fetch, sleep: async (ms) => { clock.t += ms; }, now: () => clock.t });
  return { fetch, client, store, writes, clock };
}

const T = (id, o = {}) => ({ targetId: id, adGroupId: o.adGroupId || 'g1', campaignId: o.campaignId || 'c1', state: o.state || 'ENABLED', negative: !!o.negative, targetType: 'KEYWORD', targetLevel: 'AD_GROUP', targetDetails: { keywordTarget: { keyword: o.keyword || id, matchType: o.matchType || 'BROAD' } }, ...(o.bid === null ? {} : { bid: { bid: o.bid ?? 0.5, currencyCode: 'CAD' } }) });
const A = (id, o = {}) => ({ adId: id, adGroupId: o.adGroupId || 'g1', campaignId: o.campaignId || 'c1', state: o.state || 'ENABLED', creative: { productCreative: { productCreativeSettings: { advertisedProduct: { productId: o.sku || `SKU-${id}`, productIdType: 'SKU', resolvedProductId: o.asin || 'B000000000', resolvedProductIdType: 'ASIN' } } } } });
const C = (id, o = {}) => ({ campaignId: id, name: o.name || `C${id}`, state: o.state || 'ENABLED', budgets: [{ budgetType: 'MONETARY', recurrenceTimePeriod: 'DAILY', budgetValue: { monetaryBudgetValue: { monetaryBudget: { value: o.budget || 20, currencyCode: 'CAD' } } } }], optimizations: { bidSettings: { bidStrategy: 'SALES_DOWN_AND_UP', bidAdjustments: { placementBidAdjustments: [{ placement: 'TOP_OF_SEARCH', percentage: o.tos || 0 }, { placement: 'PRODUCT_PAGE', percentage: 0 }] } } } });
const G = (id, o = {}) => ({ adGroupId: id, campaignId: o.campaignId || 'c1', name: o.name || `G${id}`, state: o.state || 'ENABLED', bid: { defaultBid: o.defaultBid ?? 0.6, currencyCode: 'CAD' } });

module.exports = { fakeAds, T, A, C, G };
