/**
 * Ingestion shared by the nightly sync (scripts/etl/sync-amazon-ads.js) and the backfill
 * (scripts/amazon-ads/backfill.js): spec §6.
 *
 * - Five daily reports (campaign, placement, target, search term, advertised product), field names
 *   from scripts/amazon-ads/fields.json. A report whose required field is still unknown is not
 *   pulled (reported as missing, never guessed).
 * - A date range is restated as a whole: DELETE the range, INSERT the report (attribution restates).
 * - Entity snapshot: every campaign, ad group, ad and target (negatives included) into
 *   ads_entities. Before a row is overwritten, a bid/state/placement difference with no optimizer
 *   change behind it is logged as source='console' (guard G4 treats it as a recent change).
 * - No target id in the reports (fallback, spec §5): target rows are joined to entities on
 *   (ad_group_id, normalised keyword, match type), archived targets excluded.
 */

const fs = require('fs');
const path = require('path');
const { getField } = require('../../lib/amazon-ads-api');
const { normalize, addDays, round2 } = require('./util');

const FIELDS_PATH = path.join(__dirname, 'fields.json');
const MAX_REPORT_DAYS = 120;
const METRICS = ['impressions', 'clicks', 'cost', 'purchases', 'sales'];

const REPORTS = {
  campaign: { table: 'ads_sp_campaign_daily', dims: ['date', 'campaignId', 'campaignName', 'campaignBudget'], metrics: [...METRICS, 'units'], requires: ['date', 'campaignId'] },
  placement: { table: 'ads_sp_placement_daily', dims: ['date', 'campaignId', 'placement'], metrics: METRICS, requires: ['date', 'campaignId', 'placement'] },
  target: { table: 'ads_sp_target_daily', dims: ['date', 'campaignId', 'adGroupId', 'targetId', 'targetValue', 'targetMatchType'], metrics: [...METRICS, 'units'], requires: ['date', 'campaignId', 'adGroupId', 'targetValue', 'targetMatchType'] },
  searchTerm: { table: 'ads_sp_search_term_daily', dims: ['date', 'campaignId', 'adGroupId', 'targetId', 'targetValue', 'targetMatchType', 'searchTerm'], metrics: METRICS, requires: ['date', 'campaignId', 'adGroupId', 'searchTerm'] },
  product: { table: 'ads_sp_product_daily', dims: ['date', 'campaignId', 'adGroupId', 'adId', 'advertisedAsin', 'advertisedSku'], metrics: [...METRICS, 'salesPromoted', 'salesHalo'], requires: ['date', 'campaignId', 'adGroupId', 'adId', 'advertisedAsin'] },
};

function loadFields(file = FIELDS_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).fields;
}

// The Amazon field list for a report, or {missing} when a required field is unknown.
function reportFields(kind, fields) {
  const def = REPORTS[kind];
  const missing = def.requires.filter((k) => !fields[k]);
  if (missing.length) return { missing };
  const names = [...def.dims, ...def.metrics].filter((k) => fields[k]);
  return { names, fields: [...new Set(names.map((k) => fields[k]))] };
}

function adProductFilter(fields) {
  return fields.adProductFilter ? { on: { field: fields.adProductFilter, comparisonOperator: 'EQUALS', not: false, values: ['SPONSORED_PRODUCTS'] } } : undefined;
}

// Amazon's placement labels -> ours. Unknown labels are kept upper-cased (e.g. off-Amazon).
function normPlacement(v) {
  const s = String(v || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (/TOP/.test(s) && /SEARCH/.test(s)) return 'TOP_OF_SEARCH';
  if (/PRODUCT_PAGE|DETAIL_PAGE|PRODUCT_PAGES/.test(s)) return 'PRODUCT_PAGE';
  if (/REST/.test(s) && /SEARCH/.test(s)) return 'REST_OF_SEARCH';
  if (/BUSINESS/.test(s)) return 'SITE_AMAZON_BUSINESS';
  return s || 'UNKNOWN';
}

const n0 = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const s0 = (v) => (v == null ? '' : String(v));
const dateOf = (v) => s0(v).slice(0, 10);

// Report rows -> table rows. `resolveTarget(adGroupId, value, matchType)` maps the fallback key.
function mapRows(kind, rows, fields, { pulledAt, resolveTarget = null } = {}) {
  const g = (row, k) => (fields[k] ? getField(row, fields[k]) : undefined);
  const out = [];
  for (const r of rows) {
    const base = { date: dateOf(g(r, 'date')), campaign_id: s0(g(r, 'campaignId')), pulled_at: pulledAt };
    const m = { impressions: n0(g(r, 'impressions')), clicks: n0(g(r, 'clicks')), cost: n0(g(r, 'cost')), purchases: n0(g(r, 'purchases')), sales: n0(g(r, 'sales')) };
    if (!base.date) continue;
    const targetIdOf = () => {
      const id = s0(g(r, 'targetId'));
      if (id) return id;
      const ag = s0(g(r, 'adGroupId'));
      const val = s0(g(r, 'targetValue'));
      const mt = s0(g(r, 'targetMatchType')).toUpperCase();
      return (resolveTarget && resolveTarget(ag, val, mt)) || (val ? `v:${ag}|${normalize(val)}|${mt}` : '');
    };
    switch (kind) {
      case 'campaign':
        out.push({ ...base, campaign_name: g(r, 'campaignName') ?? null, budget: g(r, 'campaignBudget') == null ? null : n0(g(r, 'campaignBudget')), ...m, units: n0(g(r, 'units')) });
        break;
      case 'placement':
        out.push({ ...base, placement: normPlacement(g(r, 'placement')), ...m });
        break;
      case 'target':
        out.push({ ...base, ad_group_id: s0(g(r, 'adGroupId')), target_id: targetIdOf(), target_value: g(r, 'targetValue') ?? null, match_type: s0(g(r, 'targetMatchType')).toUpperCase() || null, ...m, units: n0(g(r, 'units')) });
        break;
      case 'searchTerm':
        out.push({ ...base, ad_group_id: s0(g(r, 'adGroupId')), target_id: targetIdOf(), search_term: s0(g(r, 'searchTerm')), ...m });
        break;
      case 'product': {
        const promoted = g(r, 'salesPromoted');
        const halo = g(r, 'salesHalo');
        out.push({ ...base, ad_group_id: s0(g(r, 'adGroupId')), ad_id: s0(g(r, 'adId')), asin: g(r, 'advertisedAsin') ?? null, sku: g(r, 'advertisedSku') ?? null, ...m, sales_promoted: promoted == null ? 0 : n0(promoted), sales_halo: halo == null ? 0 : n0(halo) });
        break;
      }
      default: throw new Error(`unknown report ${kind}`);
    }
  }
  // The same key can repeat (e.g. two placements folded into one label): sum them.
  const pk = { campaign: ['date', 'campaign_id'], placement: ['date', 'campaign_id', 'placement'], target: ['date', 'target_id'], searchTerm: ['date', 'ad_group_id', 'target_id', 'search_term'], product: ['date', 'ad_id'] }[kind];
  const merged = new Map();
  for (const row of out) {
    const k = pk.map((c) => row[c]).join('\u0001');
    const cur = merged.get(k);
    if (!cur) { merged.set(k, row); continue; }
    for (const c of ['impressions', 'clicks', 'cost', 'purchases', 'sales', 'units', 'sales_promoted', 'sales_halo']) if (c in row) cur[c] = n0(cur[c]) + n0(row[c]);
  }
  return [...merged.values()];
}

// Restate [start, end] of one table: delete the range, insert the rows, one transaction.
function writeRange(db, table, start, end, rows) {
  const cols = rows.length ? Object.keys(rows[0]) : [];
  db.transaction(() => {
    db.prepare(`DELETE FROM ${table} WHERE date BETWEEN ? AND ?`).run(start, end);
    if (!rows.length) return;
    const ins = db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map((c) => `@${c}`).join(',')})`);
    for (const r of rows) ins.run(r);
  })();
  return rows.length;
}

// ── Entities ─────────────────────────────────────────────────────────────────

function placementsOf(c) {
  const list = ((((c || {}).optimizations || {}).bidSettings || {}).bidAdjustments || {}).placementBidAdjustments || [];
  const out = { TOP_OF_SEARCH: 0, REST_OF_SEARCH: 0, PRODUCT_PAGE: 0 };
  for (const p of list) out[p.placement] = Number(p.percentage) || 0;
  return out;
}

function entityRows({ campaigns = [], adGroups = [], ads = [], targets = [] }, snapshotAt) {
  const rows = [];
  const base = { campaign_id: null, ad_group_id: null, name: null, state: null, bid: null, keyword: null, match_type: null, negative: 0, target_level: null, asin: null, sku: null, budget: null, placement_json: null, snapshot_at: snapshotAt };
  for (const c of campaigns) {
    const b = (((((c.budgets || [])[0] || {}).budgetValue || {}).monetaryBudgetValue || {}).monetaryBudget || {}).value;
    rows.push({ ...base, entity_type: 'campaign', entity_id: String(c.campaignId), campaign_id: String(c.campaignId), name: c.name || null, state: c.state || null, budget: b == null ? null : Number(b), placement_json: JSON.stringify(placementsOf(c)) });
  }
  for (const g of adGroups) {
    rows.push({ ...base, entity_type: 'adGroup', entity_id: String(g.adGroupId), campaign_id: String(g.campaignId), ad_group_id: String(g.adGroupId), name: g.name || null, state: g.state || null, bid: g.bid && g.bid.defaultBid != null ? Number(g.bid.defaultBid) : null });
  }
  for (const a of ads) {
    const p = ((((a.creative || {}).productCreative || {}).productCreativeSettings || {}).advertisedProduct) || {};
    const asin = p.productIdType === 'ASIN' ? p.productId : (p.resolvedProductIdType === 'ASIN' ? p.resolvedProductId : null);
    const sku = p.productIdType === 'SKU' ? p.productId : null;
    rows.push({ ...base, entity_type: 'ad', entity_id: String(a.adId), campaign_id: String(a.campaignId), ad_group_id: String(a.adGroupId), name: sku || asin, state: a.state || null, asin, sku });
  }
  for (const t of targets) {
    const d = t.targetDetails || {};
    let keyword = null;
    let match = t.targetType || null;
    if (d.keywordTarget) { keyword = d.keywordTarget.keyword; match = d.keywordTarget.matchType; }
    else if (d.productTarget) keyword = (d.productTarget.product || {}).productId || null;
    else if (d.productCategoryTarget) keyword = JSON.stringify(d.productCategoryTarget.productCategoryRefinement || {});
    else if (d.themeTarget) keyword = d.themeTarget.matchType || null;
    rows.push({
      ...base, entity_type: 'target', entity_id: String(t.targetId), campaign_id: t.campaignId == null ? null : String(t.campaignId), ad_group_id: t.adGroupId == null ? null : String(t.adGroupId),
      state: t.state || null, bid: t.bid && t.bid.bid != null ? Number(t.bid.bid) : null, keyword, match_type: match, negative: t.negative ? 1 : 0, target_level: t.targetLevel || null,
    });
  }
  return rows;
}

function kindOf(field, before, after) {
  if (field === 'state') return after === 'PAUSED' ? 'pause' : (after === 'ENABLED' ? 'enable' : 'state');
  if (field === 'bid') return Number(after) > Number(before) ? 'raise' : 'cut';
  return 'placement';
}

// Upsert the snapshot; log console edits first. Returns {rows, consoleChanges}.
function saveEntities(db, rows, { now = new Date() } = {}) {
  const ts = now.toISOString();
  const getOld = db.prepare('SELECT * FROM ads_entities WHERE entity_type = ? AND entity_id = ?');
  const optimizerSince = db.prepare("SELECT after FROM ads_change_log WHERE source = 'optimizer' AND entity_id = ? AND field = ? AND status IN ('done','pending') AND ts >= ?");
  const insLog = db.prepare(`INSERT INTO ads_change_log (ts, run_id, source, rule, entity_type, entity_id, field, before, after, status, reason, kind)
    VALUES (?, ?, 'console', NULL, ?, ?, ?, ?, ?, 'done', 'seen by nightly sync', ?)`);
  const ins = db.prepare(`INSERT OR REPLACE INTO ads_entities (entity_type, entity_id, campaign_id, ad_group_id, name, state, bid, keyword, match_type, negative, target_level, asin, sku, budget, placement_json, snapshot_at)
    VALUES (@entity_type, @entity_id, @campaign_id, @ad_group_id, @name, @state, @bid, @keyword, @match_type, @negative, @target_level, @asin, @sku, @budget, @placement_json, @snapshot_at)`);
  let consoleChanges = 0;
  db.transaction(() => {
    for (const r of rows) {
      const old = getOld.get(r.entity_type, r.entity_id);
      if (old) {
        const diffs = [];
        if (String(old.state || '') !== String(r.state || '')) diffs.push(['state', old.state, r.state]);
        if (r.entity_type !== 'campaign' && old.bid != null && r.bid != null && Math.abs(Number(old.bid) - Number(r.bid)) >= 0.005) diffs.push(['bid', old.bid, r.bid]);
        if (r.entity_type === 'campaign' && (old.placement_json || '') !== (r.placement_json || '')) {
          const o = JSON.parse(old.placement_json || '{}');
          const n = JSON.parse(r.placement_json || '{}');
          if (Number(o.TOP_OF_SEARCH || 0) !== Number(n.TOP_OF_SEARCH || 0)) diffs.push(['placement', JSON.stringify({ TOP_OF_SEARCH: Number(o.TOP_OF_SEARCH || 0) }), JSON.stringify({ TOP_OF_SEARCH: Number(n.TOP_OF_SEARCH || 0) })]);
        }
        for (const [field, before, after] of diffs) {
          const ours = optimizerSince.all(r.entity_id, field, old.snapshot_at || '').some((x) => (field === 'bid' ? Math.abs(Number(x.after) - Number(after)) < 0.005 : String(x.after) === String(after)));
          if (ours) continue;
          insLog.run(ts, `sync:${ts.slice(0, 10)}`, r.entity_type, r.entity_id, field, before == null ? null : String(before), after == null ? null : String(after), kindOf(field, before, after));
          consoleChanges++;
        }
      }
      ins.run(r);
    }
  })();
  return { rows: rows.length, consoleChanges };
}

async function snapshotEntities(db, client, { now = new Date() } = {}) {
  const [campaigns, adGroups, ads, targets] = [
    await client.query('campaigns'),
    await client.query('adGroups'),
    await client.query('ads'),
    await client.query('targets'),
  ];
  return saveEntities(db, entityRows({ campaigns, adGroups, ads, targets }, now.toISOString()), { now });
}

// Fallback join for reports without a target id: (ad group, normalised text, match) -> target id.
function targetResolver(db) {
  const map = new Map();
  for (const t of db.prepare("SELECT entity_id, ad_group_id, keyword, match_type FROM ads_entities WHERE entity_type = 'target' AND negative = 0 AND COALESCE(state,'') != 'ARCHIVED'").all()) {
    map.set(`${t.ad_group_id}|${normalize(t.keyword)}|${String(t.match_type || '').toUpperCase()}`, t.entity_id);
  }
  return (ag, val, mt) => map.get(`${ag}|${normalize(val)}|${mt}`) || null;
}

function dateChunks(start, end, maxDays = MAX_REPORT_DAYS) {
  const out = [];
  let s = start;
  while (s <= end) {
    const e = addDays(s, maxDays - 1) < end ? addDays(s, maxDays - 1) : end;
    out.push([s, e]);
    s = addDays(e, 1);
  }
  return out;
}

// Pull one report kind for [start, end] (<= 120 days) and restate it. Returns {rows} or {missing}.
async function pullReport(db, client, kind, start, end, { fields = loadFields(), pulledAt = new Date().toISOString(), waitOpts } = {}) {
  const rf = reportFields(kind, fields);
  if (rf.missing) return { kind, missing: rf.missing };
  const { rows } = await client.runReport({ startDate: start, endDate: end, fields: rf.fields, filter: adProductFilter(fields) }, waitOpts);
  const mapped = mapRows(kind, rows, fields, { pulledAt, resolveTarget: fields.targetId ? null : targetResolver(db) });
  return { kind, rows: writeRange(db, REPORTS[kind].table, start, end, mapped), fallbackTargetKey: !fields.targetId && (kind === 'target' || kind === 'searchTerm') };
}

module.exports = {
  REPORTS, FIELDS_PATH, MAX_REPORT_DAYS,
  loadFields, reportFields, adProductFilter, normPlacement, mapRows, writeRange,
  entityRows, saveEntities, snapshotEntities, targetResolver, dateChunks, pullReport, round2,
};
