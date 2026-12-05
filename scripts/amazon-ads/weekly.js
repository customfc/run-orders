/**
 * Builds <monday>.json for the Monday marketing email (spec §11): last 7 / 28 days of spend, sales
 * and ACoS vs break-even, brand vs generic split, "done this week" (before -> after as read back),
 * "needs your yes", the nightly reconcile gap and the cost_missing ad groups.
 * cfc-marketing-report renders it (report.js amazonAdsOf, template.js amazonSection).
 */

const { addDays, normalize, round2 } = require('./util');

const SCHEMA = 'amazon-ads-weekly/1';
const MAX_ITEMS = 15;

function totals(db, start, end) {
  const r = db.prepare('SELECT COALESCE(SUM(cost),0) cost, COALESCE(SUM(sales),0) sales, COALESCE(SUM(purchases),0) purchases, COALESCE(SUM(clicks),0) clicks FROM ads_sp_campaign_daily WHERE date BETWEEN ? AND ?').get(start, end);
  return { from: start, to: end, spend: round2(r.cost), sales: round2(r.sales), purchases: Math.round(r.purchases), clicks: Math.round(r.clicks), acos: r.sales > 0 ? Math.round((r.cost / r.sales) * 10000) / 10000 : null };
}

function brandSplit(db, start, end, isBrand) {
  const out = { brand: { spend: 0, sales: 0, purchases: 0 }, generic: { spend: 0, sales: 0, purchases: 0 } };
  for (const r of db.prepare('SELECT search_term, SUM(cost) cost, SUM(sales) sales, SUM(purchases) purchases FROM ads_sp_search_term_daily WHERE date BETWEEN ? AND ? GROUP BY search_term').all(start, end)) {
    const k = isBrand(normalize(r.search_term)) ? 'brand' : 'generic';
    out[k].spend += r.cost || 0; out[k].sales += r.sales || 0; out[k].purchases += r.purchases || 0;
  }
  for (const k of ['brand', 'generic']) {
    const v = out[k];
    v.spend = round2(v.spend); v.sales = round2(v.sales); v.purchases = Math.round(v.purchases);
    v.acos = v.sales > 0 ? Math.round((v.spend / v.sales) * 10000) / 10000 : null;
  }
  return { from: start, to: end, ...out };
}

// Nightly reconcile (spec §6): campaign totals vs target totals for the same dates.
function reconcile(db, start, end) {
  const c = db.prepare('SELECT COALESCE(SUM(cost),0) v FROM ads_sp_campaign_daily WHERE date BETWEEN ? AND ?').get(start, end).v;
  const t = db.prepare('SELECT COALESCE(SUM(cost),0) v FROM ads_sp_target_daily WHERE date BETWEEN ? AND ?').get(start, end).v;
  const gap = c > 0 ? Math.abs(c - t) / c : (t > 0 ? 1 : 0);
  return { from: start, to: end, campaignSpend: round2(c), targetSpend: round2(t), gap: Math.round(gap * 10000) / 10000, over5pct: gap > 0.05 };
}

function fmtVal(v) {
  if (v == null) return '-';
  if (typeof v === 'object') return v.TOP_OF_SEARCH != null ? `TOS ${v.TOP_OF_SEARCH}%` : (v.keyword ? `"${v.keyword}"${v.bid ? ` @ $${v.bid}` : ''}` : (v.state ? `${v.state}${v.bid != null ? ` $${v.bid}` : ''}` : JSON.stringify(v)));
  return typeof v === 'number' ? `$${v.toFixed(2)}` : String(v);
}

function line(c, after) {
  const what = { pause: 'paused', cut: 'bid cut', raise: 'bid raised', enable: 're-enabled', create: 'added exact', negative: 'negative exact', rebase: 'bid rebased', placement: 'placement' }[c.kind] || c.kind;
  return { rule: c.rule, kind: c.kind, what, label: c.label, before: fmtVal(c.before), after: fmtVal(after), why: (c.evidence && c.evidence.why) || null };
}

// Rebases are one decision per campaign: shown as one line each, not 600.
function summarise(changes, afterOf) {
  const rebases = changes.filter((c) => c.kind === 'rebase');
  const rest = changes.filter((c) => c.kind !== 'rebase');
  const byCampaign = new Map();
  for (const c of rebases) {
    const k = c.campaignId;
    const cur = byCampaign.get(k) || { n: 0, m: c.rebaseM, campaign: c.label.split(' in ')[1] ? c.label.split(' in ')[1].split(' / ')[0] : k };
    cur.n++;
    byCampaign.set(k, cur);
  }
  const items = rest.slice(0, MAX_ITEMS).map((c) => line(c, afterOf(c)));
  const groups = [...byCampaign.values()].map((g) => ({ rule: 'R6', kind: 'rebase', what: 'bids rebased', label: `${g.n} keyword/target bids x ${Number(g.m).toFixed(3)} in ${g.campaign}`, before: '', after: '', why: 'top of search raised, so product pages and rest of search cost less' }));
  const counts = {};
  for (const c of changes) counts[c.rule] = (counts[c.rule] || 0) + 1;
  return { total: changes.length, counts, items: [...items, ...groups], more: Math.max(0, rest.length - MAX_ITEMS) };
}

// "145 keywords paused, 13 bids cut, ..." in Mac's words, biggest first.
function plainCounts(changes) {
  const words = { pause: 'paused', cut: 'bids cut', raise: 'bids raised', enable: 'exact keywords turned back on', create: 'exact keywords added', negative: 'negative keywords added', rebase: 'bids lowered so top-of-search raises stay level', placement: 'top-of-search settings raised' };
  const n = {};
  for (const c of changes) n[c.kind] = (n[c.kind] || 0) + 1;
  const pausedAds = changes.filter((c) => c.kind === 'pause' && c.entityType === 'ad').length;
  const parts = Object.entries(n).sort((a, b) => b[1] - a[1]).map(([k, v]) => {
    if (k === 'pause') return [pausedAds && `${pausedAds} product ads paused`, v - pausedAds && `${v - pausedAds} keywords paused`].filter(Boolean).join(', ');
    return `${v} ${words[k] || k}`;
  });
  return parts.join(', ');
}

function buildWeekly({ db, today, monday, plan, execution, config, isBrand, mode, accountBE, notes = [] }) {
  const y = addDays(today, -1);
  const out = {
    schema: SCHEMA,
    monday,
    generatedAt: new Date().toISOString(),
    mode, // live | dry | blocked
    breakEven: { account: accountBE == null ? null : Math.round(accountBE * 10000) / 10000, accountEff: accountBE == null ? null : Math.round((accountBE / config.taxCostFactor) * 10000) / 10000 },
    last7: totals(db, addDays(y, -6), y),
    last28: totals(db, addDays(y, -27), y),
    brandVsGeneric: brandSplit(db, addDays(y, -27), y, isBrand),
    reconcile: reconcile(db, addDays(y, -29), y),
    costMissingAdGroups: (plan && plan.economics.costMissingAdGroups) || [],
    done: null,
    needsYes: [],
    notes: [...notes],
  };
  if (execution) {
    const done = execution.results.filter((r) => r.status === 'done').map((r) => r.change);
    const rbOf = new Map(execution.results.map((r) => [r.key, r.readBack]));
    out.done = summarise(done, (c) => (rbOf.get(c.key) != null ? rbOf.get(c.key) : c.after));
    out.failed = execution.results.filter((r) => r.status === 'failed').map((r) => ({ label: r.change.label, reason: r.reason }));
    out.skippedAtWrite = execution.results.filter((r) => r.status === 'skipped').length;
  }
  if (plan) {
    if (mode !== 'live') {
      const s = summarise(plan.changes, (c) => c.after);
      out.needsYes.push({ type: 'go-live', why: `Not switched on yet, so nothing changed on Amazon. It would make ${plan.changes.length} changes: ${plainCounts(plan.changes)}. Your yes switches it on.`, planned: s });
    }
    for (const n of plan.needsYes) {
      if (n.type === 'harvest-waits-for-cost') continue;
      out.needsYes.push({ type: n.type, why: n.why });
    }
    const waits = plan.needsYes.filter((n) => n.type === 'harvest-waits-for-cost');
    if (waits.length) out.needsYes.push({ type: 'harvest-waits-for-cost', why: `${waits.length} search terms that sell well wait for product costs before they get their own exact keyword`, terms: waits.slice(0, 4).map((w) => w.label.replace(/ \[EXACT\] in .*$/, '')) });
    if (plan.freshness && !plan.freshness.ok) out.needsYes.push({ type: 'stale-data', why: `nothing written: ${plan.freshness.problems.join('; ')}` });
  }
  if (out.reconcile.over5pct) out.notes.push(`Campaign and keyword totals differ by ${(out.reconcile.gap * 100).toFixed(1)}% over 30 days ($${out.reconcile.campaignSpend} vs $${out.reconcile.targetSpend}).`);
  return out;
}

module.exports = { buildWeekly, plainCounts, totals, brandSplit, reconcile, summarise, SCHEMA };
