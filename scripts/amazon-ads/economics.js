/**
 * Spec §7 economics: ASIN break-even, account BE, ad-group BE / AOV / target CPA, campaign BE,
 * break-even CPC. BE values are fractions (0.15 = 15%). BE_eff = BE / taxCostFactor, because our
 * ACoS is computed on pre-tax spend while 7% of the ad charge (BC PST) is a real cost.
 */

const COST_MISSING_MIN_REVENUE = 300;
const COST_MISSING_MAX_BE = 0.35;

// Rows from v_ads_asin_breakeven (or the fixture's breakeven.json) -> Map asin -> row.
function beMapFrom(rows) {
  const m = new Map();
  for (const r of rows || []) {
    if (!r || !r.asin) continue;
    m.set(String(r.asin), {
      asin: String(r.asin),
      be: r.be == null ? null : Number(r.be),
      revenue: Number(r.revenue || 0),
      aov: r.aov == null ? null : Number(r.aov),
      costed: Number(r.costed || 0),
      assumed: !!r.assumed,
      why: r.why || null,
    });
  }
  return m;
}

// Account BE = costed blended BE over the same window (sum net_profit / sum revenue).
function accountBeFrom(rows) {
  let np = 0;
  let rev = 0;
  for (const r of rows || []) {
    if (!r || !(Number(r.costed) > 0)) continue;
    np += Number(r.net_profit || 0);
    rev += Number(r.revenue || 0);
  }
  return rev > 0 ? np / rev : null;
}

// Per-ASIN BE with the cost_missing test: no costed rows, revenue < $300, or BE > 35%.
function makeAsinBe(beMap, accountBE) {
  return function asinBe(asin) {
    const r = beMap.get(String(asin || ''));
    let reason = null;
    if (!r || !(r.costed > 0) || r.be == null) reason = 'no costed P&L rows';
    else if (r.revenue < COST_MISSING_MIN_REVENUE) reason = `revenue $${Math.round(r.revenue)} < $${COST_MISSING_MIN_REVENUE}`;
    else if (r.be > COST_MISSING_MAX_BE) reason = `BE ${(r.be * 100).toFixed(1)}% > 35% (implausible)`;
    return {
      asin,
      be: r && r.be != null ? r.be : null,
      costMissing: !!reason,
      reason,
      beUsed: reason ? accountBE : r.be,
      aov: r ? r.aov : null,
      revenue: r ? r.revenue : 0,
      assumed: !!(r && r.assumed),
    };
  };
}

// Product-ad sales split. Without a promoted/halo split (fixture, or a field the API lacks)
// every sale counts as promoted.
function splitSales(st) {
  const promoted = Number(st.salesPromoted || 0);
  const halo = Number(st.salesHalo || 0);
  if (promoted + halo > 0) return { promoted, halo };
  return { promoted: Number(st.sales || 0), halo: 0 };
}

/**
 * Ad-group economics. `pausedAds` = product ads R1/R5 pause this run (excluded from the BE mix).
 * Returns Map adGroupId -> {be, beEff, costMissing, costMissingShare, aov, targetCpa, clicks, cost,
 * purchases, sales, enabledAsins}.
 */
function adGroupEconomics(snapshot, { asinBe, accountBE, taxCostFactor, pausedAds = new Set() }) {
  const out = new Map();
  const adsByGroup = new Map();
  for (const ad of snapshot.ads.values()) {
    if (!adsByGroup.has(ad.adGroupId)) adsByGroup.set(ad.adGroupId, []);
    adsByGroup.get(ad.adGroupId).push(ad);
  }
  for (const ag of snapshot.adGroups.values()) {
    const all = adsByGroup.get(ag.id) || [];
    const enabled = all.filter((a) => a.state === 'ENABLED' && !pausedAds.has(a.id));
    let num = 0;
    let total = 0;
    let promotedAll = 0;
    let promotedMissing = 0;
    for (const ad of enabled) {
      const st = snapshot.stats.adWin.get(ad.id);
      if (!st) continue;
      const { promoted, halo } = splitSales(st);
      const a = asinBe(ad.asin);
      num += promoted * a.beUsed + halo * accountBE;
      total += promoted + halo;
      promotedAll += promoted;
      if (a.costMissing) promotedMissing += promoted;
    }
    const enabledAsins = [...new Set(enabled.map((a) => a.asin).filter(Boolean))];
    let be;
    let costMissingShare;
    if (total > 0) {
      be = num / total;
      costMissingShare = promotedAll > 0 ? promotedMissing / promotedAll : 0;
    } else {
      // No sales in the window: mean BE of its enabled ASINs; cost_missing when most are.
      const infos = enabledAsins.map((x) => asinBe(x));
      be = infos.length ? infos.reduce((s, i) => s + i.beUsed, 0) / infos.length : accountBE;
      costMissingShare = infos.length ? infos.filter((i) => i.costMissing).length / infos.length : 1;
    }
    const win = snapshot.stats.adGroupWin.get(ag.id) || { clicks: 0, cost: 0, purchases: 0, sales: 0 };
    const aovWin = snapshot.stats.adGroupAov.get(ag.id) || { purchases: 0, sales: 0 };
    let aov = aovWin.purchases > 0 ? aovWin.sales / aovWin.purchases : null;
    let aovSource = 'ad group 90-day sales / purchases';
    if (!(aov > 0)) {
      const prices = enabledAsins.map((x) => asinBe(x).aov).filter((p) => p > 0);
      aov = prices.length ? prices.reduce((s, p) => s + p, 0) / prices.length : null;
      aovSource = 'mean price of its ASINs';
    }
    const beEff = be / taxCostFactor;
    out.set(ag.id, {
      adGroupId: ag.id,
      campaignId: ag.campaignId,
      be,
      beEff,
      costMissing: costMissingShare > 0.5,
      costMissingShare,
      aov,
      aovSource,
      targetCpa: aov > 0 ? aov * 0.8 * beEff : null,
      clicks: win.clicks,
      cost: win.cost,
      purchases: win.purchases,
      sales: win.sales,
      enabledAsins,
    });
  }
  return out;
}

// Campaign BE for R6: ad-group BE weighted by each ad group's 30-day sales (else plain mean).
function campaignEconomics(snapshot, agEcon, { accountBE, taxCostFactor }) {
  const out = new Map();
  for (const c of snapshot.campaigns.values()) {
    const groups = [...agEcon.values()].filter((g) => g.campaignId === c.id);
    let wsum = 0;
    let w = 0;
    for (const g of groups) {
      const s = (snapshot.stats.adGroup30.get(g.adGroupId) || { sales: 0 }).sales;
      wsum += s * g.be;
      w += s;
    }
    const live = groups.filter((g) => g.enabledAsins.length);
    const be = w > 0 ? wsum / w : (live.length ? live.reduce((s, g) => s + g.be, 0) / live.length : accountBE);
    out.set(c.id, { campaignId: c.id, be, beEff: be / taxCostFactor });
  }
  return out;
}

// Spec §7: (target sales / clicks) x BE_eff with >= 3 purchases, else the ad group's.
function breakEvenCpc(targetStats, ag) {
  const t = targetStats || { clicks: 0, purchases: 0, sales: 0 };
  if (t.purchases >= 3 && t.clicks > 0) return { value: (t.sales / t.clicks) * ag.beEff, basis: 'target' };
  if (ag.clicks > 0) return { value: (ag.sales / ag.clicks) * ag.beEff, basis: 'ad group' };
  return { value: null, basis: 'no clicks' };
}

const acos = (cost, sales) => (sales > 0 ? cost / sales : (cost > 0 ? Infinity : 0));

module.exports = {
  beMapFrom,
  accountBeFrom,
  makeAsinBe,
  splitSales,
  adGroupEconomics,
  campaignEconomics,
  breakEvenCpc,
  acos,
  COST_MISSING_MIN_REVENUE,
  COST_MISSING_MAX_BE,
};
