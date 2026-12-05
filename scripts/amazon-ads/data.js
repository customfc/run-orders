/**
 * Loads everything the rules need from analytics.sqlite into one in-memory snapshot:
 * entities (ads_entities), window sums of the five daily tables, the change log, freshness.
 * Windows per spec §7 (util.windowsFor). Pure reads.
 */

const { windowsFor, normalize, addDays } = require('./util');

const TABLES = ['ads_sp_campaign_daily', 'ads_sp_placement_daily', 'ads_sp_target_daily', 'ads_sp_search_term_daily', 'ads_sp_product_daily'];

const up = (s) => (s == null ? null : String(s).toUpperCase());

function entityFromRow(r) {
  return {
    type: r.entity_type,
    id: String(r.entity_id),
    campaignId: r.campaign_id == null ? null : String(r.campaign_id),
    adGroupId: r.ad_group_id == null ? null : String(r.ad_group_id),
    name: r.name,
    state: up(r.state),
    bid: r.bid == null ? null : Number(r.bid),
    keyword: r.keyword,
    matchType: up(r.match_type),
    negative: !!r.negative,
    targetLevel: up(r.target_level),
    asin: r.asin,
    sku: r.sku,
    budget: r.budget,
    placements: r.placement_json ? JSON.parse(r.placement_json) : null,
    snapshotAt: r.snapshot_at,
  };
}

function metricsRow(r) {
  return {
    impressions: Number(r.impressions || 0),
    clicks: Number(r.clicks || 0),
    cost: Number(r.cost || 0),
    purchases: Number(r.purchases || 0),
    sales: Number(r.sales || 0),
  };
}

function loadSnapshot(db, { today, changeLookbackDays = 90 } = {}) {
  const w = windowsFor(today);
  const campaigns = new Map();
  const adGroups = new Map();
  const ads = new Map();
  const targets = new Map();
  for (const r of db.prepare('SELECT * FROM ads_entities').all()) {
    const e = entityFromRow(r);
    if (e.type === 'campaign') campaigns.set(e.id, e);
    else if (e.type === 'adGroup') adGroups.set(e.id, e);
    else if (e.type === 'ad') ads.set(e.id, e);
    else if (e.type === 'target') targets.set(e.id, e);
  }

  const byKey = (rows, key, map = (r) => r) => new Map(rows.map((r) => [String(r[key]), map(r)]));
  const metricsSql = 'SUM(impressions) impressions, SUM(clicks) clicks, SUM(cost) cost, SUM(purchases) purchases, SUM(sales) sales';

  const targetWin = byKey(db.prepare(`SELECT target_id, ad_group_id, campaign_id, ${metricsSql} FROM ads_sp_target_daily WHERE date BETWEEN ? AND ? GROUP BY target_id`).all(w.targetStart, w.end), 'target_id', (r) => ({ ...metricsRow(r), adGroupId: String(r.ad_group_id), campaignId: String(r.campaign_id) }));
  const costBy = (table, key, start, end) => byKey(db.prepare(`SELECT ${key}, SUM(cost) cost FROM ${table} WHERE date BETWEEN ? AND ? GROUP BY ${key}`).all(start, end), key, (r) => Number(r.cost || 0));
  const targetLast14 = costBy('ads_sp_target_daily', 'target_id', w.last14Start, w.yesterday);
  const targetLast30 = costBy('ads_sp_target_daily', 'target_id', w.last30Start, w.yesterday);

  const adWin = byKey(db.prepare(`SELECT ad_id, ad_group_id, campaign_id, MAX(asin) asin, MAX(sku) sku, ${metricsSql}, SUM(sales_promoted) sales_promoted, SUM(sales_halo) sales_halo FROM ads_sp_product_daily WHERE date BETWEEN ? AND ? GROUP BY ad_id`).all(w.targetStart, w.end), 'ad_id', (r) => ({
    ...metricsRow(r), adGroupId: String(r.ad_group_id), campaignId: String(r.campaign_id), asin: r.asin, sku: r.sku,
    salesPromoted: Number(r.sales_promoted || 0), salesHalo: Number(r.sales_halo || 0),
  }));
  const adLast14 = costBy('ads_sp_product_daily', 'ad_id', w.last14Start, w.yesterday);
  const adLast30 = costBy('ads_sp_product_daily', 'ad_id', w.last30Start, w.yesterday);

  const adGroupWin = byKey(db.prepare(`SELECT ad_group_id, ${metricsSql} FROM ads_sp_product_daily WHERE date BETWEEN ? AND ? GROUP BY ad_group_id`).all(w.targetStart, w.end), 'ad_group_id', metricsRow);
  const adGroupAov = byKey(db.prepare(`SELECT ad_group_id, ${metricsSql} FROM ads_sp_product_daily WHERE date BETWEEN ? AND ? GROUP BY ad_group_id`).all(w.aovStart, w.end), 'ad_group_id', metricsRow);
  const adGroup30 = byKey(db.prepare(`SELECT ad_group_id, ${metricsSql} FROM ads_sp_product_daily WHERE date BETWEEN ? AND ? GROUP BY ad_group_id`).all(w.campaignStart, w.end), 'ad_group_id', metricsRow);

  // Search terms: summed per (ad group, raw term) in SQL, then folded per normalised term.
  const searchTerms = new Map();
  for (const r of db.prepare(`SELECT ad_group_id, campaign_id, search_term, ${metricsSql} FROM ads_sp_search_term_daily WHERE date BETWEEN ? AND ? GROUP BY ad_group_id, campaign_id, search_term`).all(w.targetStart, w.end)) {
    const norm = normalize(r.search_term);
    if (!norm) continue;
    const key = `${r.ad_group_id}|${norm}`;
    const cur = searchTerms.get(key) || { adGroupId: String(r.ad_group_id), campaignId: String(r.campaign_id), norm, term: r.search_term, impressions: 0, clicks: 0, cost: 0, purchases: 0, sales: 0 };
    const m = metricsRow(r);
    for (const k of Object.keys(m)) cur[k] += m[k];
    searchTerms.set(key, cur);
  }
  const termPurchases180 = new Map();
  for (const r of db.prepare('SELECT ad_group_id, search_term, SUM(purchases) purchases FROM ads_sp_search_term_daily WHERE date >= ? GROUP BY ad_group_id, search_term').all(w.lookback180Start)) {
    const key = `${r.ad_group_id}|${normalize(r.search_term)}`;
    termPurchases180.set(key, (termPurchases180.get(key) || 0) + Number(r.purchases || 0));
  }

  const placement30 = new Map();
  for (const r of db.prepare(`SELECT campaign_id, placement, ${metricsSql} FROM ads_sp_placement_daily WHERE date BETWEEN ? AND ? GROUP BY campaign_id, placement`).all(w.campaignStart, w.end)) {
    const c = placement30.get(String(r.campaign_id)) || {};
    c[r.placement] = metricsRow(r);
    placement30.set(String(r.campaign_id), c);
  }
  const campaign30 = byKey(db.prepare(`SELECT campaign_id, ${metricsSql} FROM ads_sp_campaign_daily WHERE date BETWEEN ? AND ? GROUP BY campaign_id`).all(w.campaignStart, w.end), 'campaign_id', metricsRow);
  const totalCost = (start, end) => Number(db.prepare('SELECT COALESCE(SUM(cost),0) c FROM ads_sp_campaign_daily WHERE date BETWEEN ? AND ?').get(start, end).c);

  const changeSince = addDays(today, -changeLookbackDays);
  const changes = db.prepare(`
    SELECT * FROM ads_change_log
     WHERE ts >= ? AND ((source = 'optimizer' AND status = 'done') OR source = 'console')
     ORDER BY ts`).all(changeSince).map((r) => ({
    ...r,
    entity_id: r.entity_id == null ? null : String(r.entity_id),
    day: String(r.ts).slice(0, 10),
  }));

  const freshness = {
    windowEnd: w.end,
    maxDates: Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT MAX(date) d FROM ${t}`).get().d || null])),
    snapshotAt: db.prepare('SELECT MAX(snapshot_at) s FROM ads_entities').get().s || null,
  };

  const clicksSinceStmt = db.prepare('SELECT COALESCE(SUM(clicks),0) c FROM ads_sp_target_daily WHERE target_id = ? AND date > ?');
  const clicksAllStmt = db.prepare('SELECT COALESCE(SUM(clicks),0) c FROM ads_sp_target_daily WHERE target_id = ?');
  const clicksSince = (targetId, day) => Number((day ? clicksSinceStmt.get(targetId, day) : clicksAllStmt.get(targetId)).c);

  return {
    today,
    windows: w,
    campaigns,
    adGroups,
    ads,
    targets,
    stats: {
      targetWin, targetLast14, targetLast30,
      adWin, adLast14, adLast30,
      adGroupWin, adGroupAov, adGroup30,
      searchTerms, termPurchases180,
      placement30, campaign30,
      last14Cost: totalCost(w.last14Start, w.yesterday),
      last30Cost: totalCost(w.last30Start, w.yesterday),
    },
    changes,
    freshness,
    clicksSince,
  };
}

// G8 (first half): every daily table has rows through the window end and the entity
// snapshot is < 24 h old. Returns {ok, problems}.
function checkFreshness(snapshot, { now = new Date() } = {}) {
  const f = snapshot.freshness;
  const problems = [];
  for (const [t, d] of Object.entries(f.maxDates)) {
    if (!d || d < f.windowEnd) problems.push(`${t} has rows only through ${d || 'never'} (needs ${f.windowEnd})`);
  }
  if (!f.snapshotAt) problems.push('ads_entities has never been snapshotted');
  else {
    const ageH = (now.getTime() - Date.parse(f.snapshotAt)) / 3600000;
    if (!(ageH < 24)) problems.push(`entity snapshot is ${Number.isFinite(ageH) ? Math.round(ageH) : '?'} h old (needs < 24 h)`);
  }
  return { ok: problems.length === 0, problems };
}

module.exports = { loadSnapshot, checkFreshness, TABLES };
