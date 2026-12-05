/**
 * Test helpers (not a test file): a throwaway analytics DB with synthetic, dated ads rows, and
 * a one-call planner. Used by rules/execute/ingest tests for the time rules the fixtures can't
 * show (G4, 180-day lookback, clicks since change, reversal).
 */

const { openDb, insertChange } = require('./fixture-load');
const { loadSnapshot } = require('./data');
const { buildPlan } = require('./rules');
const econ = require('./economics');
const U = require('./util');

const BRANDS = ['schluter', 'ditra', 'kerdi', 'aqua mix'];

function world({ today = '2026-12-14' } = {}) {
  const db = openDb();
  const day = (n) => U.addDays(today, n);
  const inWin = day(-20); // inside the 60- and 30-day windows, outside the last 14 days
  const snap = `${today}T06:00:00.000Z`;
  const ent = (o) => db.prepare(`INSERT OR REPLACE INTO ads_entities (entity_type, entity_id, campaign_id, ad_group_id, name, state, bid, keyword, match_type, negative, target_level, asin, sku, budget, placement_json, snapshot_at)
    VALUES (@entity_type, @entity_id, @campaign_id, @ad_group_id, @name, @state, @bid, @keyword, @match_type, @negative, @target_level, @asin, @sku, @budget, @placement_json, @snapshot_at)`).run({
    campaign_id: null, ad_group_id: null, name: null, state: 'ENABLED', bid: null, keyword: null, match_type: null, negative: 0, target_level: null, asin: null, sku: null, budget: null, placement_json: null, snapshot_at: snap, ...o,
  });
  const ins = (table, row) => {
    const cols = Object.keys(row);
    db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
  };
  const m = (o) => ({ impressions: o.impressions || 0, clicks: o.clicks || 0, cost: o.cost || 0, purchases: o.purchases || 0, sales: o.sales || 0 });
  const w = {
    db, today, day, inWin,
    campaign(id, { state = 'ENABLED', tos = 0, name = `C${id}` } = {}) { ent({ entity_type: 'campaign', entity_id: id, campaign_id: id, name, state, placement_json: JSON.stringify({ TOP_OF_SEARCH: tos, REST_OF_SEARCH: 0, PRODUCT_PAGE: 0 }) }); return w; },
    adGroup(id, campaignId, { state = 'ENABLED', bid = 0.5, name = `G${id}` } = {}) { ent({ entity_type: 'adGroup', entity_id: id, campaign_id: campaignId, ad_group_id: id, name, state, bid }); return w; },
    ad(id, adGroupId, campaignId, { asin, sku = null, state = 'ENABLED' } = {}) { ent({ entity_type: 'ad', entity_id: id, campaign_id: campaignId, ad_group_id: adGroupId, asin, sku, state, name: sku || asin }); return w; },
    target(id, adGroupId, campaignId, { keyword, match = 'EXACT', bid = 0.5, state = 'ENABLED', negative = false } = {}) {
      ent({ entity_type: 'target', entity_id: id, campaign_id: campaignId, ad_group_id: adGroupId, keyword, match_type: match, bid, state, negative: negative ? 1 : 0, target_level: 'AD_GROUP' }); return w;
    },
    tStats(id, adGroupId, campaignId, o) { ins('ads_sp_target_daily', { date: o.date || inWin, campaign_id: campaignId, ad_group_id: adGroupId, target_id: id, target_value: o.keyword || null, match_type: o.match || null, ...m(o), units: o.purchases || 0, pulled_at: snap }); return w; },
    adStats(id, adGroupId, campaignId, o) { ins('ads_sp_product_daily', { date: o.date || inWin, campaign_id: campaignId, ad_group_id: adGroupId, ad_id: id, asin: o.asin || null, sku: null, ...m(o), sales_promoted: o.promoted ?? o.sales ?? 0, sales_halo: o.halo || 0, pulled_at: snap }); return w; },
    term(adGroupId, campaignId, text, o) { ins('ads_sp_search_term_daily', { date: o.date || inWin, campaign_id: campaignId, ad_group_id: adGroupId, target_id: o.targetId || '', search_term: text, ...m(o), pulled_at: snap }); return w; },
    placement(campaignId, placement, o) { ins('ads_sp_placement_daily', { date: o.date || inWin, campaign_id: campaignId, placement, ...m(o), pulled_at: snap }); return w; },
    campaignStats(campaignId, o) { ins('ads_sp_campaign_daily', { date: o.date || inWin, campaign_id: campaignId, campaign_name: null, budget: null, ...m(o), units: 0, pulled_at: snap }); return w; },
    change(o) { insertChange(db, o); return w; },
    snapshot() { return loadSnapshot(db, { today }); },
    plan({ be = {}, accountBE = 0.15, config = {}, brands = BRANDS } = {}) {
      const beRows = Object.entries(be).map(([asin, v]) => (typeof v === 'number' ? { asin, be: v, revenue: 1000, costed: 3, aov: null } : { asin, ...v }));
      const cfg = { ...U.CONFIG_DEFAULTS, ...config };
      return buildPlan(w.snapshot(), { config: cfg, beMap: econ.beMapFrom(beRows), accountBE, isBrand: U.brandMatcher(brands) });
    },
  };
  return w;
}

const byRule = (plan, rule, kind) => plan.changes.filter((c) => c.rule === rule && (!kind || c.kind === kind));
const findChange = (plan, pred) => plan.changes.find(pred);

module.exports = { world, byRule, findChange, BRANDS };
