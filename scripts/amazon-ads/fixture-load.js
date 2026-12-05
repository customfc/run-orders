/**
 * Maps the spec §14 fixtures into the normalised ads tables of a throwaway SQLite DB:
 *   - bulk-sp-2026-10-05_2026-12-04.csv  (2026-12-04 bulk sheet, SP tab) -> ads_entities + daily rows
 *   - search-terms-2026-09-13_2026-12-01.csv (console search term report)  -> ads_sp_search_term_daily
 *   - breakeven.json (per-ASIN BE, variants as-is / fixed)                 -> returned as rows (the
 *     view v_ads_asin_breakeven needs P&L tables the fixtures don't have)
 *
 * The files hold one aggregate per entity, no daily rows. Each aggregate is spread evenly over the
 * 60 decision days (day -67 .. day -8 of `today`) with an integer spread (counts, and cents for
 * money), so 60-day windows see the whole file, 30-day windows (campaigns, placements) see half
 * of it (same ratios), and C1's last-14-days run-rate sees 6 of 60 days. The search term file's
 * ~80 days are treated as in-window too (as the spec's golden numbers were). Product ad sales have
 * no promoted/halo split in the bulk sheet, so all of it counts as promoted.
 *
 * Time rules (G4, 180-day lookback, 28-day reversal, clicks since change) are tested with
 * synthetic rows on top of this (insertDaily / insertChange).
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { migrate } = require('../../lib/analytics-db');
const { parseCsv, num, addDays } = require('./util');

const FIXTURE_DIR = path.join(__dirname, 'fixtures');
const BULK_FILE = 'bulk-sp-2026-10-05_2026-12-04.csv';
const TERMS_FILE = 'search-terms-2026-09-13_2026-12-01.csv';
const BE_FILE = 'breakeven.json';
const SPREAD_DAYS = 60;

const PLACEMENTS = {
  'placement top': 'TOP_OF_SEARCH',
  'placement product page': 'PRODUCT_PAGE',
  'placement rest of search': 'REST_OF_SEARCH',
  'placement amazon business': 'SITE_AMAZON_BUSINESS',
};
const MATCH = { broad: 'BROAD', phrase: 'PHRASE', exact: 'EXACT', 'negative exact': 'EXACT', 'negative phrase': 'PHRASE' };

const unq = (s) => String(s || '').replace(/^="?/, '').replace(/"$/, '').trim(); // ="123" -> 123
const up = (s) => (s ? String(s).toUpperCase() : null);

// Integer spread: day i gets floor((i+1)T/n) - floor(iT/n); the last half gets ceil(T/2).
function spread(total, n = SPREAD_DAYS) {
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.floor(((i + 1) * total) / n) - Math.floor((i * total) / n);
  return out;
}

function spreadMetrics(metrics, n = SPREAD_DAYS) {
  // metrics: {name: [value, isMoney]}
  const cols = {};
  for (const [k, [v, money]] of Object.entries(metrics)) {
    const total = money ? Math.round(num(v) * 100) : Math.round(num(v));
    cols[k] = spread(total, n).map((x) => (money ? x / 100 : x));
  }
  const days = [];
  for (let i = 0; i < n; i++) {
    const row = {};
    let any = false;
    for (const k of Object.keys(cols)) { row[k] = cols[k][i]; if (row[k]) any = true; }
    days.push(any ? row : null);
  }
  return days;
}

function readBreakeven(dir, variant) {
  const j = JSON.parse(fs.readFileSync(path.join(dir, BE_FILE), 'utf8'));
  const v = j.variants[variant];
  if (!v) throw new Error(`breakeven.json has no variant "${variant}"`);
  const rows = Object.entries(v).map(([asin, r]) => ({ asin, ...r, net_profit: r.be != null ? r.be * r.revenue : null }));
  const accountBE = typeof j.accountBE === 'object' ? j.accountBE[variant] : j.accountBE;
  return { rows, accountBE };
}

function openDb(db) {
  if (db) return db;
  const d = new Database(':memory:');
  migrate(d);
  return d;
}

function loadFixtures({ dir = FIXTURE_DIR, variant = 'fixed', today, db: given } = {}) {
  if (!today) throw new Error('loadFixtures needs today (YYYY-MM-DD)');
  const db = openDb(given);
  const first = addDays(today, -67);
  const dayOf = (i) => addDays(first, i);
  const snapshotAt = `${today}T06:00:00.000Z`;
  const pulledAt = snapshotAt;

  const bulk = parseCsv(fs.readFileSync(path.join(dir, BULK_FILE), 'utf8'));
  const terms = parseCsv(fs.readFileSync(path.join(dir, TERMS_FILE), 'utf8'));

  const insEntity = db.prepare(`INSERT OR REPLACE INTO ads_entities
    (entity_type, entity_id, campaign_id, ad_group_id, name, state, bid, keyword, match_type, negative, target_level, asin, sku, budget, placement_json, snapshot_at)
    VALUES (@entity_type, @entity_id, @campaign_id, @ad_group_id, @name, @state, @bid, @keyword, @match_type, @negative, @target_level, @asin, @sku, @budget, @placement_json, @snapshot_at)`);
  const insCampaign = db.prepare(`INSERT OR REPLACE INTO ads_sp_campaign_daily (date, campaign_id, campaign_name, budget, impressions, clicks, cost, purchases, sales, units, pulled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const insPlacement = db.prepare(`INSERT OR REPLACE INTO ads_sp_placement_daily (date, campaign_id, placement, impressions, clicks, cost, purchases, sales, pulled_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const insTarget = db.prepare(`INSERT OR REPLACE INTO ads_sp_target_daily (date, campaign_id, ad_group_id, target_id, target_value, match_type, impressions, clicks, cost, purchases, sales, units, pulled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insProduct = db.prepare(`INSERT OR REPLACE INTO ads_sp_product_daily (date, campaign_id, ad_group_id, ad_id, asin, sku, impressions, clicks, cost, purchases, sales, sales_promoted, sales_halo, pulled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insTerm = db.prepare(`INSERT OR REPLACE INTO ads_sp_search_term_daily (date, campaign_id, ad_group_id, target_id, search_term, impressions, clicks, cost, purchases, sales, pulled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);

  const metricsOf = (r, { units = false } = {}) => {
    const m = { impressions: [r.Impressions, false], clicks: [r.Clicks, false], cost: [r.Spend, true], purchases: [r.Orders, false], sales: [r.Sales, true] };
    if (units) m.units = [r.Units, false];
    return m;
  };

  const placementsByCampaign = new Map();
  for (const r of bulk) {
    if (r.Entity !== 'Bidding adjustment') continue;
    const pl = PLACEMENTS[String(r.Placement || '').toLowerCase()];
    if (!pl) continue;
    const c = placementsByCampaign.get(r['Campaign ID']) || {};
    c[pl] = Math.round(num(r.Percentage));
    placementsByCampaign.set(r['Campaign ID'], c);
  }

  db.transaction(() => {
    for (const r of bulk) {
      const cid = r['Campaign ID'];
      const agid = r['Ad Group ID'] || null;
      const base = {
        campaign_id: cid, ad_group_id: agid, name: null, state: up(r.State), bid: null, keyword: null, match_type: null, negative: 0,
        target_level: null, asin: null, sku: null, budget: null, placement_json: null, snapshot_at: snapshotAt,
      };
      switch (r.Entity) {
        case 'Campaign': {
          const pl = { TOP_OF_SEARCH: 0, REST_OF_SEARCH: 0, PRODUCT_PAGE: 0, ...(placementsByCampaign.get(cid) || {}) };
          insEntity.run({ ...base, entity_type: 'campaign', entity_id: cid, ad_group_id: null, name: r['Campaign name'], budget: num(r['Daily budget']) || null, placement_json: JSON.stringify(pl) });
          spreadMetrics(metricsOf(r, { units: true })).forEach((d, i) => {
            if (d) insCampaign.run(dayOf(i), cid, r['Campaign name'], num(r['Daily budget']) || null, d.impressions, d.clicks, d.cost, d.purchases, d.sales, d.units, pulledAt);
          });
          break;
        }
        case 'Ad group':
          insEntity.run({ ...base, entity_type: 'adGroup', entity_id: agid, name: r['Ad group name'], bid: num(r['Ad Group Default Bid']) || null });
          break;
        case 'Product ad': {
          const adId = r['Ad ID'];
          const asin = r['ASIN (Informational only)'] || null;
          insEntity.run({ ...base, entity_type: 'ad', entity_id: adId, asin, sku: r.SKU || null, name: r.SKU || asin });
          spreadMetrics(metricsOf(r)).forEach((d, i) => {
            if (d) insProduct.run(dayOf(i), cid, agid, adId, asin, r.SKU || null, d.impressions, d.clicks, d.cost, d.purchases, d.sales, d.sales, 0, pulledAt);
          });
          break;
        }
        case 'Keyword':
        case 'Negative keyword':
        case 'Product targeting': {
          const isKw = r.Entity !== 'Product targeting';
          const id = isKw ? r['Keyword ID'] : r['Product Targeting ID'];
          const expr = r['Product targeting expression'] || '';
          const negative = r.Entity === 'Negative keyword' ? 1 : 0;
          const match = isKw ? (MATCH[String(r['Match type'] || '').toLowerCase()] || up(r['Match type'])) : (/match|keyword-group/i.test(expr) ? 'THEME' : 'PRODUCT');
          insEntity.run({
            ...base, entity_type: 'target', entity_id: id, keyword: isKw ? r['Keyword text'] : expr, match_type: match, negative,
            bid: r.Bid === '' ? null : num(r.Bid), target_level: agid ? 'AD_GROUP' : 'CAMPAIGN',
          });
          if (!negative) {
            spreadMetrics(metricsOf(r, { units: true })).forEach((d, i) => {
              if (d) insTarget.run(dayOf(i), cid, agid || '', id, isKw ? r['Keyword text'] : expr, match, d.impressions, d.clicks, d.cost, d.purchases, d.sales, d.units, pulledAt);
            });
          }
          break;
        }
        case 'Bidding adjustment': {
          const pl = PLACEMENTS[String(r.Placement || '').toLowerCase()];
          if (!pl) break;
          spreadMetrics(metricsOf(r)).forEach((d, i) => {
            if (d) insPlacement.run(dayOf(i), cid, pl, d.impressions, d.clicks, d.cost, d.purchases, d.sales, pulledAt);
          });
          break;
        }
        default:
          break;
      }
    }
    for (const r of terms) {
      const cid = unq(r['Campaign ID']);
      const agid = unq(r['Ad group ID']);
      const term = String(r['Search term'] || '').trim();
      if (!term) continue;
      const m = { impressions: [r.Impressions, false], clicks: [r.Clicks, false], cost: [r['Total cost'], true], purchases: [r.Purchases, false], sales: [r.Sales, true] };
      spreadMetrics(m).forEach((d, i) => {
        if (d) insTerm.run(dayOf(i), cid, agid, '', term, d.impressions, d.clicks, d.cost, d.purchases, d.sales, pulledAt);
      });
    }
  })();

  const be = readBreakeven(dir, variant);
  return { db, beRows: be.rows, accountBE: be.accountBE, variant, today };
}

// ── Synthetic dated rows for time-rule tests ─────────────────────────────────

function insertDaily(db, table, row) {
  const cols = Object.keys(row);
  db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
}

function insertChange(db, row) {
  const r = { ts: row.ts, run_id: row.run_id || 'test', source: row.source || 'optimizer', rule: row.rule || null, entity_type: row.entity_type || 'target', entity_id: String(row.entity_id), field: row.field || 'bid', before: row.before == null ? null : String(row.before), after: row.after == null ? null : String(row.after), status: row.status || 'done', kind: row.kind || null, plan_key: row.plan_key || null };
  db.prepare(`INSERT INTO ads_change_log (ts, run_id, source, rule, entity_type, entity_id, field, before, after, status, kind, plan_key)
    VALUES (@ts, @run_id, @source, @rule, @entity_type, @entity_id, @field, @before, @after, @status, @kind, @plan_key)`).run(r);
}

module.exports = { loadFixtures, readBreakeven, spread, insertDaily, insertChange, openDb, FIXTURE_DIR, BULK_FILE, TERMS_FILE, PLACEMENTS };
