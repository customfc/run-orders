/**
 * The optimizer's rules (spec §8 R1-R7 + C1) and the planning-side guards (§10 G2-G6).
 *
 * buildPlan(snapshot, opts) is pure: it reads the snapshot (scripts/amazon-ads/data.js) and returns
 * a plan {changes, dropped, deferred, skipped, economics, c1, g2, counts}. Nothing is written here;
 * scripts/amazon-ads/execute.js performs a plan (G1, G7, G8 re-read, G9).
 *
 * A change: {key, rule, kind, entityType, entityId, field, before, after, campaignId, adGroupId,
 *            label, evidence, group, priority, create?}
 *   kind: pause | cut | raise | enable | create | negative | rebase | placement
 *   key (G9): rule:entityId:field; creates: adGroupId:normalizedText:matchType
 *
 * Interpretations where the spec is silent are marked "spec:" in comments and listed in the
 * handback / docs/AMAZON-ADS.md.
 */

const { normalize, round2, clamp, addDays } = require('./util');
const econ = require('./economics');

const POSITIVE_KINDS = new Set(['raise', 'enable', 'create']);
const R7_FLOOR = 0.15;
const REBASE_FLOOR = 0.05;
const MIN_BID = 0.02; // Amazon's SP minimum
const MAX_PLACEMENT_PCT = 900;
const G4_DAYS = 14;
const G4_PLACEMENT_DAYS = 28;
const REVERSAL_DAYS = 28;

function fmtPct(x) { return Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : 'n/a'; }

class Planner {
  constructor(snapshot, config) {
    this.s = snapshot;
    this.cfg = config;
    this.changes = [];
    this.skipped = [];
    this.byEntity = new Map(); // entityId -> [change]
    this.keys = new Set();
  }

  // G5: the entity, its ad group or its campaign is on the hold list (until a date, or forever).
  held(c) {
    const hold = this.cfg.hold || {};
    for (const id of [c.entityId, c.adGroupId, c.campaignId]) {
      if (!id || !hold[id]) continue;
      const h = hold[id];
      if (!h.until || h.until >= this.s.today) return `G5 hold on ${id}${h.why ? ` (${h.why})` : ''}${h.until ? ` until ${h.until}` : ''}`;
    }
    return null;
  }

  // G4: changed by the optimizer or the console in the last 14 days (28 for placement). Rebases don't count.
  recentChange(entityId, field) {
    if (!entityId) return null;
    const days = field === 'placement' ? G4_PLACEMENT_DAYS : G4_DAYS;
    const since = addDays(this.s.today, -days);
    const hits = this.s.changes.filter((ch) => ch.entity_id === String(entityId) && ch.kind !== 'rebase' && ch.day >= since
      && (field !== 'placement' || ch.field === 'placement'));
    return hits.length ? hits[hits.length - 1] : null;
  }

  inPlan(entityId, { includeRebase = false } = {}) {
    const list = this.byEntity.get(String(entityId)) || [];
    return list.find((c) => includeRebase || c.kind !== 'rebase') || null;
  }

  skip(c, reason) {
    this.skipped.push({ key: c.key, rule: c.rule, kind: c.kind, entityId: c.entityId, label: c.label, reason });
    return reason;
  }

  // Returns null when added, else the skip reason.
  add(c, { g4 = true, exclusive = true } = {}) {
    c.key = c.key || `${c.rule}:${c.entityId}:${c.field}`;
    if (this.keys.has(c.key)) return 'duplicate';
    const g6 = g6Violation(c);
    if (g6) return this.skip(c, g6);
    if (exclusive && c.entityId) {
      const prior = this.inPlan(c.entityId);
      if (prior) return this.skip(c, `already in this run's plan (${prior.rule} ${prior.kind})`);
    }
    const h = this.held(c);
    if (h) return this.skip(c, h);
    if (g4 && c.entityId) {
      const rc = this.recentChange(c.entityId, c.field);
      if (rc) return this.skip(c, `G4 changed ${rc.day} by ${rc.source}${rc.rule ? ` (${rc.rule})` : ''}`);
    }
    this.changes.push(c);
    this.keys.add(c.key);
    if (c.entityId) {
      const id = String(c.entityId);
      if (!this.byEntity.has(id)) this.byEntity.set(id, []);
      this.byEntity.get(id).push(c);
    }
    return null;
  }
}

// G6: never create campaigns/ad groups, change bid strategy/targeting type, raise a budget,
// archive/delete, or enable anything paused except R4's EXACT keyword re-enable.
function g6Violation(c) {
  const ok = (() => {
    switch (c.kind) {
      case 'pause': return c.field === 'state' && c.after === 'PAUSED' && (c.entityType === 'target' || c.entityType === 'ad');
      case 'cut': case 'raise': case 'rebase': return c.field === 'bid' && c.entityType === 'target' && Number(c.after) > 0;
      case 'enable': return c.rule === 'R4' && c.entityType === 'target' && c.field === 'state' && c.after === 'ENABLED' && c.matchType === 'EXACT';
      case 'create': return c.rule === 'R4' && c.field === 'create' && c.create && !c.create.negative && c.create.matchType === 'EXACT' && !!c.adGroupId;
      case 'negative': return c.rule === 'R3' && c.field === 'create' && c.create && c.create.negative && c.create.matchType === 'EXACT' && !!c.adGroupId;
      case 'placement': return c.rule === 'R6' && c.entityType === 'campaign' && c.field === 'placement';
      default: return false;
    }
  })();
  return ok ? null : `G6 not allowed automatically (${c.rule} ${c.kind} ${c.entityType}.${c.field})`;
}

/**
 * G2 breaker measure: the share of the last 30 days' ad-group spend this run's pauses remove.
 * Per ad group, paused keywords/targets remove share sT of its target-level spend and paused
 * product ads share sA of its ad-level spend; spend flows through (target x ad) pairs, so the
 * removed share is 1 - (1 - sT)(1 - sA) (independence), times the ad group's ad-level spend.
 * Both sides of the ratio come from the product-ad level, because the report levels can disagree
 * (the 2026-12-04 bulk sheet: campaign rows $1,889.63 vs ad-group rows $2,055.49). A plain sum of
 * paused spend double-counts a paused ad and its paused keywords; it is reported as naiveShare.
 */
function pauseCoverage(s, pauses) {
  const groups = new Map();
  const g = (id) => { if (!groups.has(id)) groups.set(id, { tT: 0, tP: 0, aT: 0, aP: 0 }); return groups.get(id); };
  for (const [id, c] of s.stats.targetLast30) { const t = s.targets.get(id); if (t && t.adGroupId) g(t.adGroupId).tT += c; }
  for (const [id, c] of s.stats.adLast30) { const a = s.ads.get(id); if (a) g(a.adGroupId).aT += c; }
  let naive = 0;
  for (const c of pauses) {
    if (c.entityType === 'ad') { const v = s.stats.adLast30.get(c.entityId) || 0; g(c.adGroupId).aP += v; naive += v; }
    else if (c.adGroupId) { const v = s.stats.targetLast30.get(c.entityId) || 0; g(c.adGroupId).tP += v; naive += v; }
  }
  let removed = 0;
  let total = 0;
  for (const v of groups.values()) {
    const sT = v.tT > 0 ? Math.min(1, v.tP / v.tT) : 0;
    const sA = v.aT > 0 ? Math.min(1, v.aP / v.aT) : 0;
    removed += (1 - (1 - sT) * (1 - sA)) * v.aT;
    total += v.aT;
  }
  return { removed, total, share: total > 0 ? removed / total : 0, naiveShare: s.stats.last30Cost > 0 ? naive / s.stats.last30Cost : 0 };
}

function buildPlan(snapshot, { config, beMap, accountBE, isBrand }) {
  const s = snapshot;
  const tcf = config.taxCostFactor;
  const asinBe = econ.makeAsinBe(beMap, accountBE);
  const zero = { impressions: 0, clicks: 0, cost: 0, purchases: 0, sales: 0 };

  const campaignLive = (id) => (s.campaigns.get(id) || {}).state === 'ENABLED';
  const adGroupLive = (id) => { const g = s.adGroups.get(id); return !!g && g.state === 'ENABLED' && campaignLive(g.campaignId); };
  const targetLive = (t) => t.state === 'ENABLED' && (t.adGroupId ? adGroupLive(t.adGroupId) : campaignLive(t.campaignId));
  const adLive = (a) => a.state === 'ENABLED' && adGroupLive(a.adGroupId);
  const effBid = (t) => (t.bid != null ? t.bid : ((s.adGroups.get(t.adGroupId) || {}).bid ?? null));
  const nameOf = (t) => {
    const c = s.campaigns.get(t.campaignId);
    const g = s.adGroups.get(t.adGroupId);
    return `${c ? c.name : t.campaignId} / ${g ? g.name : (t.adGroupId || 'campaign level')}`;
  };
  const tLabel = (t) => `"${t.keyword}" [${t.matchType || '?'}] in ${nameOf(t)}`;
  const aLabel = (a) => `product ad ${a.asin}${a.sku ? ` (${a.sku})` : ''} in ${nameOf(a)}`;

  const targetsByGroup = new Map();
  for (const t of s.targets.values()) {
    const k = t.adGroupId || `c:${t.campaignId}`;
    if (!targetsByGroup.has(k)) targetsByGroup.set(k, []);
    targetsByGroup.get(k).push(t);
  }
  const keywordsIn = (agId) => (targetsByGroup.get(agId) || []).filter((t) => ['BROAD', 'PHRASE', 'EXACT'].includes(t.matchType));
  const negExactExists = (agId, campaignId, norm) => [...keywordsIn(agId), ...(targetsByGroup.get(`c:${campaignId}`) || [])]
    .some((t) => t.negative && t.matchType === 'EXACT' && t.state === 'ENABLED' && normalize(t.keyword) === norm);

  // G3: per target per week, the bid moves at most x0.75..x1.2 (R6 rebase exempt). The week's
  // base is today's bid undone by any non-rebase bid change of the last 7 days.
  const g3Clamp = (t, base, desired) => {
    const since = addDays(s.today, -7);
    let ratio = 1;
    for (const ch of s.changes) {
      if (ch.entity_id !== t.id || ch.field !== 'bid' || ch.kind === 'rebase' || ch.day < since) continue;
      const b = Number(ch.before); const a = Number(ch.after);
      if (b > 0 && a > 0) ratio *= a / b;
    }
    return clamp(desired, base * (0.75 / ratio), base * (1.2 / ratio));
  };
  const lastBidChange = (targetId) => {
    const hits = s.changes.filter((ch) => ch.entity_id === targetId && ch.field === 'bid' && ch.kind !== 'rebase');
    return hits.length ? hits[hits.length - 1] : null;
  };

  // ── R1 and R5 decide which product ads stay enabled, which the ad-group BE mix needs, so they
  //    run once on a scratch planner first (same guards), then for real in rule order.
  const runR1 = (p) => {
    for (const ad of s.ads.values()) {
      if (!adLive(ad)) continue;
      const a = asinBe(ad.asin);
      if (a.costMissing || !(a.be < 0.06)) continue;
      p.add({
        rule: 'R1', kind: 'pause', entityType: 'ad', entityId: ad.id, field: 'state', before: 'ENABLED', after: 'PAUSED',
        campaignId: ad.campaignId, adGroupId: ad.adGroupId, label: aLabel(ad),
        evidence: { asin: ad.asin, be: a.be, why: `costed BE ${fmtPct(a.be)} < 6%` },
      });
    }
  };
  const runR5 = (p, agAov) => {
    const groups = new Map();
    for (const ad of s.ads.values()) {
      if (!adLive(ad) || p.inPlan(ad.id)) continue;
      if (!groups.has(ad.adGroupId)) groups.set(ad.adGroupId, []);
      groups.get(ad.adGroupId).push(ad);
    }
    for (const [agId, enabled] of groups) {
      const asins = [...new Set(enabled.map((a) => a.asin))];
      if (asins.length < 2) continue; // spec: single-ASIN ad groups are left to R2/R3/R7
      for (const asin of asins) {
        const st = { ...zero };
        for (const ad of s.ads.values()) {
          if (ad.adGroupId !== agId || ad.asin !== asin) continue;
          const w = s.stats.adWin.get(ad.id);
          if (w) for (const k of Object.keys(zero)) st[k] += w[k];
        }
        if (!(st.cost > 0)) continue;
        const a = asinBe(asin);
        const beEff = a.beUsed / tcf;
        const aov = st.purchases > 0 ? st.sales / st.purchases : agAov(agId);
        const cpa = aov > 0 ? aov * 0.8 * beEff : null;
        const ac = econ.acos(st.cost, st.sales);
        if (cpa == null || !(st.cost >= 2 * cpa) || !(ac > 1.5 * beEff)) continue;
        for (const ad of enabled.filter((x) => x.asin === asin)) {
          p.add({
            rule: 'R5', kind: 'pause', entityType: 'ad', entityId: ad.id, field: 'state', before: 'ENABLED', after: 'PAUSED',
            campaignId: ad.campaignId, adGroupId: agId, label: aLabel(ad),
            evidence: {
              asin, spend: round2(st.cost), sales: round2(st.sales), acos: ac, beEff, beCostMissing: a.costMissing, targetCpa: round2(cpa),
              why: `spend $${round2(st.cost)} >= 2 x CPA $${round2(cpa)} and ACoS ${fmtPct(ac)} > 1.5 x BE_eff ${fmtPct(beEff)}`,
            },
          });
        }
      }
    }
  };

  const scratch = new Planner(s, config);
  runR1(scratch);
  const r1Set = new Set(scratch.changes.map((c) => c.entityId));
  const agEcon0 = econ.adGroupEconomics(s, { asinBe, accountBE, taxCostFactor: tcf, pausedAds: r1Set });
  const agAov = (agId) => (agEcon0.get(agId) || {}).aov;
  runR5(scratch, agAov);
  const pausedAds = new Set(scratch.changes.map((c) => c.entityId));
  const agEcon = econ.adGroupEconomics(s, { asinBe, accountBE, taxCostFactor: tcf, pausedAds });
  const campEcon = econ.campaignEconomics(s, agEcon, { accountBE, taxCostFactor: tcf });

  const p = new Planner(s, config);
  const needsYes = [];

  // ── R1 Too thin to advertise
  runR1(p);

  // ── R2 Generic broad containment
  const agTargetClicks = new Map();
  for (const st of s.stats.targetWin.values()) agTargetClicks.set(st.adGroupId, (agTargetClicks.get(st.adGroupId) || 0) + st.clicks);
  let r2Kept = 0;
  for (const t of s.targets.values()) {
    if (t.negative || !['BROAD', 'PHRASE'].includes(t.matchType) || !targetLive(t)) continue;
    const ag = agEcon.get(t.adGroupId);
    if (!ag) continue;
    if (Math.max(ag.clicks, agTargetClicks.get(t.adGroupId) || 0) < 1) continue;
    if (isBrand(t.keyword)) continue;
    const st = s.stats.targetWin.get(t.id) || zero;
    const ac = econ.acos(st.cost, st.sales);
    if (st.purchases >= 2 && ac <= ag.beEff) { r2Kept++; continue; }
    p.add({
      rule: 'R2', kind: 'pause', entityType: 'target', entityId: t.id, field: 'state', before: 'ENABLED', after: 'PAUSED',
      campaignId: t.campaignId, adGroupId: t.adGroupId, label: tLabel(t), matchType: t.matchType,
      evidence: { clicks: st.clicks, spend: round2(st.cost), purchases: st.purchases, sales: round2(st.sales), beEff: ag.beEff, why: `generic ${t.matchType.toLowerCase()} keyword (no brand token)` },
    });
  }

  // ── R4 qualification first: R3 must never negate a term R4 is harvesting.
  const termsByNorm = new Map();
  for (const st of s.stats.searchTerms.values()) {
    if (!termsByNorm.has(st.norm)) termsByNorm.set(st.norm, []);
    termsByNorm.get(st.norm).push(st);
  }
  const harvest = [];
  for (const [norm, rows] of termsByNorm) {
    const best = [...rows].sort((a, b) => (b.purchases - a.purchases) || (b.sales - a.sales) || String(a.adGroupId).localeCompare(String(b.adGroupId)))[0];
    const ag = agEcon.get(best.adGroupId);
    if (!ag || best.purchases < 2) continue;
    const ac = econ.acos(best.cost, best.sales);
    if (!(ac <= 0.8 * ag.beEff)) continue;
    harvest.push({ norm, best, ag, acos: ac });
  }
  // spec: protect every qualifying R4 term, even when its harvest waits (cost_missing / guards).
  const harvestNorms = new Set(harvest.map((h) => h.norm));

  // ── R3 Search-term negatives
  for (const st of s.stats.searchTerms.values()) {
    if (st.purchases > 0 || st.clicks < 20) continue;
    if (!adGroupLive(st.adGroupId)) continue;
    const ag = agEcon.get(st.adGroupId);
    if (!ag) continue;
    const brand = isBrand(st.norm);
    const thr = Math.max(15, ag.targetCpa != null ? 1.5 * ag.targetCpa : 0) * (brand ? 2 : 1);
    if (!(st.cost >= thr)) continue;
    const base = { rule: 'R3', campaignId: st.campaignId, adGroupId: st.adGroupId };
    const label = `"${st.term}" in ${nameOf({ campaignId: st.campaignId, adGroupId: st.adGroupId })}`;
    const key180 = `${st.adGroupId}|${st.norm}`;
    if ((s.stats.termPurchases180.get(key180) || 0) > 0) { p.skip({ ...base, kind: 'negative', label }, 'R3 term had purchases in this ad group in the last 180 days'); continue; }
    if (harvestNorms.has(st.norm)) { p.skip({ ...base, kind: 'negative', label }, 'R3 term is an R4 harvest this run'); continue; }
    const evidence = { clicks: st.clicks, spend: round2(st.cost), threshold: round2(thr), brand, targetCpa: ag.targetCpa == null ? null : round2(ag.targetCpa) };
    if (!negExactExists(st.adGroupId, st.campaignId, st.norm)) {
      p.add({
        ...base, kind: 'negative', entityType: 'target', entityId: null, field: 'create', before: null,
        after: { keyword: st.term, matchType: 'EXACT', negative: true },
        key: `${st.adGroupId}:${st.norm}:NEGATIVE_EXACT`, label: `negative exact ${label}`,
        create: { adGroupId: st.adGroupId, campaignId: st.campaignId, keyword: st.term, matchType: 'EXACT', negative: true },
        evidence: { ...evidence, why: `0 purchases, ${st.clicks} clicks, $${round2(st.cost)} >= $${round2(thr)}` },
      });
    }
    for (const t of keywordsIn(st.adGroupId)) {
      if (t.negative || !targetLive(t) || normalize(t.keyword) !== st.norm) continue;
      p.add({
        ...base, kind: 'pause', entityType: 'target', entityId: t.id, field: 'state', before: 'ENABLED', after: 'PAUSED',
        label: tLabel(t), matchType: t.matchType, evidence: { ...evidence, why: `same text as negated search term "${st.term}"` },
      });
    }
  }

  // ── R4 Harvest
  for (const h of harvest) {
    const { norm, best, ag } = h;
    const label = `"${best.term}" [EXACT] in ${nameOf({ campaignId: best.campaignId, adGroupId: best.adGroupId })}`;
    const group = `R4:${best.adGroupId}:${norm}`;
    const termCpc = best.clicks > 0 ? best.cost / best.clicks : 0;
    const beCpc = econ.breakEvenCpc({ clicks: best.clicks, purchases: best.purchases, sales: best.sales }, ag);
    const desired = beCpc.value != null ? Math.min(termCpc * 1.1, beCpc.value) : termCpc * 1.1;
    const evidence = {
      purchases: best.purchases, sales: round2(best.sales), spend: round2(best.cost), clicks: best.clicks, acos: h.acos, beEff: ag.beEff,
      termCpc: round2(termCpc), breakEvenCpc: beCpc.value == null ? null : round2(beCpc.value), beCpcBasis: beCpc.basis, targetBid: round2(desired),
      why: `${best.purchases} purchases at ACoS ${fmtPct(h.acos)} <= 0.8 x BE_eff ${fmtPct(ag.beEff)}`,
    };
    if (ag.costMissing) {
      const sk = { rule: 'R4', kind: 'create', label, campaignId: best.campaignId, adGroupId: best.adGroupId };
      p.skip(sk, `R4 ad group is cost_missing (${fmtPct(ag.costMissingShare)} of promoted sales have no cost)`);
      needsYes.push({ type: 'harvest-waits-for-cost', label, evidence, why: 'ad group is cost_missing: fix costs (F1/F2) first' });
      continue;
    }
    if (!adGroupLive(best.adGroupId)) { p.skip({ rule: 'R4', kind: 'create', label }, 'R4 ad group or campaign is not enabled (G6)'); continue; }
    if (negExactExists(best.adGroupId, best.campaignId, norm)) { p.skip({ rule: 'R4', kind: 'create', label }, 'R4 an enabled negative exact blocks this term'); continue; }
    const exacts = keywordsIn(best.adGroupId).filter((t) => !t.negative && t.matchType === 'EXACT' && normalize(t.keyword) === norm);
    const enabled = exacts.find((t) => t.state === 'ENABLED');
    const paused = exacts.find((t) => t.state === 'PAUSED');
    const raiseTo = (t, kindGroup) => {
      const cur = effBid(t);
      if (!(desired > cur)) return;
      const nb = round2(g3Clamp(t, cur, desired));
      if (!(nb > cur)) return;
      p.add({
        rule: 'R4', kind: 'raise', entityType: 'target', entityId: t.id, field: 'bid', before: cur, after: nb,
        campaignId: t.campaignId, adGroupId: t.adGroupId, label: tLabel(t), group: kindGroup, priority: best.sales,
        evidence: { ...evidence, g3Capped: nb < round2(desired) },
      }, { exclusive: false });
    };
    if (enabled) {
      if (p.inPlan(enabled.id)) { p.skip({ rule: 'R4', kind: 'raise', entityId: enabled.id, label }, 'already in this run\'s plan'); continue; }
      raiseTo(enabled, group);
    } else if (paused) {
      const err = p.add({
        rule: 'R4', kind: 'enable', entityType: 'target', entityId: paused.id, field: 'state', before: 'PAUSED', after: 'ENABLED',
        campaignId: paused.campaignId, adGroupId: paused.adGroupId, label: tLabel(paused), matchType: 'EXACT', group, priority: best.sales, evidence,
      });
      if (!err) raiseTo(paused, group);
    } else {
      p.add({
        rule: 'R4', kind: 'create', entityType: 'target', entityId: null, field: 'create', before: exacts.length ? 'ARCHIVED' : null,
        after: { keyword: best.term, matchType: 'EXACT', negative: false, bid: Math.max(MIN_BID, round2(desired)) },
        key: `${best.adGroupId}:${norm}:EXACT`, campaignId: best.campaignId, adGroupId: best.adGroupId, label, group, priority: best.sales,
        create: { adGroupId: best.adGroupId, campaignId: best.campaignId, keyword: best.term, matchType: 'EXACT', negative: false, bid: Math.max(MIN_BID, round2(desired)) },
        evidence: { ...evidence, existing: exacts.length ? 'archived exact' : 'none' },
      });
    }
  }

  // ── R5 Product-ad loser
  runR5(p, agAov);

  // ── R6 Placement (one step)
  const rebased = new Map(); // campaignId -> {m, newTos}
  for (const c of s.campaigns.values()) {
    if (c.state !== 'ENABLED') continue;
    const pl = s.stats.placement30.get(c.id) || {};
    const tos = pl.TOP_OF_SEARCH;
    const pp = pl.PRODUCT_PAGE || zero;
    if (!tos || tos.clicks < 30) continue;
    const ce = campEcon.get(c.id);
    const tosAcos = econ.acos(tos.cost, tos.sales);
    if (!(tosAcos <= 0.8 * ce.beEff)) continue;
    const tosCvr = tos.purchases / tos.clicks;
    const ppCvr = pp.clicks > 0 ? pp.purchases / pp.clicks : 0;
    if (!(tosCvr >= 2 * ppCvr)) continue;
    const ppAcos = econ.acos(pp.cost, pp.sales);
    const m = pp.sales > 0 ? clamp((0.8 * ce.beEff) / ppAcos, 0.5, 1) : 0.5;
    if (m >= 0.95) continue;
    const old = Number(((c.placements || {}).TOP_OF_SEARCH) || 0);
    const newTos = Math.min(MAX_PLACEMENT_PCT, Math.round(((1 + old / 100) / m - 1) * 100));
    const err = p.add({
      rule: 'R6', kind: 'placement', entityType: 'campaign', entityId: c.id, field: 'placement',
      before: { TOP_OF_SEARCH: old }, after: { TOP_OF_SEARCH: newTos }, campaignId: c.id, adGroupId: null,
      label: `top-of-search ${old}% -> ${newTos}% in ${c.name}`,
      evidence: {
        m: Math.round(m * 10000) / 10000, beEff: ce.beEff, tosClicks: tos.clicks, tosAcos, tosCvr, ppAcos, ppCvr,
        why: `top of search ACoS ${fmtPct(tosAcos)} / CVR ${fmtPct(tosCvr)} vs product pages ACoS ${fmtPct(ppAcos)} / CVR ${fmtPct(ppCvr)}; bids x ${m.toFixed(3)}`,
      },
    }, { exclusive: true });
    if (err) continue;
    rebased.set(c.id, { m, newTos });
    // spec: every enabled keyword/target in the campaign (paused ad groups included, archived
    // excluded, negatives have no bid). One batched decision: no G3/G4, hold list still applies.
    // A bid R4 set this run is rebased too (TOS stays where R4 put it); targets this run pauses
    // are left alone; R4's re-enabled exacts and creates count as enabled.
    for (const t of s.targets.values()) {
      if (t.campaignId !== c.id || t.negative) continue;
      const g = s.adGroups.get(t.adGroupId);
      if (!g || g.state === 'ARCHIVED') continue;
      const mine = p.byEntity.get(t.id) || [];
      if (mine.some((x) => x.kind === 'pause')) continue;
      if (t.state !== 'ENABLED' && !mine.some((x) => x.kind === 'enable')) continue;
      const bidEntry = mine.find((x) => x.field === 'bid');
      if (bidEntry) {
        bidEntry.rebaseM = m;
        bidEntry.evidence = { ...bidEntry.evidence, preRebaseBid: bidEntry.after, rebaseM: Math.round(m * 10000) / 10000 };
        bidEntry.after = Math.max(REBASE_FLOOR, round2(bidEntry.after * m));
        continue;
      }
      const cur = effBid(t);
      if (!(cur > 0)) continue;
      const nb = Math.max(REBASE_FLOOR, round2(cur * m));
      if (nb === cur) continue;
      p.add({
        rule: 'R6', kind: 'rebase', entityType: 'target', entityId: t.id, field: 'bid', before: cur, after: nb,
        campaignId: c.id, adGroupId: t.adGroupId, label: tLabel(t), group: `R6:${c.id}`, rebaseM: m,
        evidence: { m: Math.round(m * 10000) / 10000, inheritedDefaultBid: t.bid == null },
      }, { g4: false, exclusive: false });
    }
    for (const x of p.changes) {
      if (x.kind !== 'create' || x.campaignId !== c.id) continue;
      const nb = Math.max(MIN_BID, round2(x.create.bid * m));
      x.evidence = { ...x.evidence, preRebaseBid: x.create.bid, rebaseM: Math.round(m * 10000) / 10000 };
      x.create.bid = nb;
      x.after = { ...x.after, bid: nb };
      x.rebaseM = m;
    }
  }

  // ── R7 Target bids
  for (const t of s.targets.values()) {
    if (t.negative || !targetLive(t)) continue;
    if (p.inPlan(t.id)) continue; // a rule skips any entity already in this run's plan (rebases aside)
    const st = s.stats.targetWin.get(t.id);
    if (!st || st.clicks < 15) continue;
    const prev = lastBidChange(t.id);
    const since = s.clicksSince(t.id, prev ? prev.day : null);
    if (since < 10) continue;
    const ag = agEcon.get(t.adGroupId);
    if (!ag) continue;
    const reb = (p.byEntity.get(t.id) || []).find((c) => c.kind === 'rebase') || null;
    const cur = effBid(t);
    if (!(cur > 0)) continue;
    const base = reb ? reb.after : cur;
    const cpa = ag.targetCpa;
    const ac = econ.acos(st.cost, st.sales);
    const inR6 = rebased.get(t.campaignId);
    let action = 'hold';
    let desired = base;
    let why = '';
    if (st.purchases === 0) {
      if (cpa != null && st.cost >= 2 * cpa) { action = 'pause'; why = `0 purchases, $${round2(st.cost)} >= 2 x CPA $${round2(cpa)}`; }
      else if (cpa != null && st.cost >= cpa) { desired = base * 0.75; why = `0 purchases, $${round2(st.cost)} >= CPA $${round2(cpa)}`; }
      else why = '0 purchases, spend under CPA';
    } else if (ac > 0.8 * ag.beEff) {
      desired = base * Math.max(0.75, (0.8 * ag.beEff) / ac); why = `ACoS ${fmtPct(ac)} > 0.8 x BE_eff ${fmtPct(ag.beEff)}`;
    } else if (ac < 0.4 * ag.beEff && st.purchases >= 2 && !ag.costMissing && !inR6) {
      desired = Math.min(base * 1.2, base + 0.15); why = `ACoS ${fmtPct(ac)} < 0.4 x BE_eff ${fmtPct(ag.beEff)}, ${st.purchases} purchases`;
    } else why = 'within range';
    const evidence = { clicks: st.clicks, clicksSinceLastChange: since, spend: round2(st.cost), purchases: st.purchases, sales: round2(st.sales), acos: ac, beEff: ag.beEff, targetCpa: cpa == null ? null : round2(cpa) };
    if (action === 'pause') {
      p.add({
        rule: 'R7', kind: 'pause', entityType: 'target', entityId: t.id, field: 'state', before: 'ENABLED', after: 'PAUSED',
        campaignId: t.campaignId, adGroupId: t.adGroupId, label: tLabel(t), evidence: { ...evidence, why },
      }, { exclusive: false });
      continue;
    }
    // Clamp: bid x (1 + top-of-search %) <= break-even CPC; floor $0.15 (applies to holds too).
    const tosPct = inR6 ? inR6.newTos : Number((((s.campaigns.get(t.campaignId) || {}).placements) || {}).TOP_OF_SEARCH || 0);
    const beCpc = econ.breakEvenCpc(st, ag);
    let nb = desired;
    let clamped = false;
    if (beCpc.value != null) {
      const cap = beCpc.value / (1 + tosPct / 100);
      if (nb > cap) { nb = cap; clamped = true; }
    }
    nb = Math.max(R7_FLOOR, nb);
    nb = round2(g3Clamp(t, base, nb));
    if (nb === round2(base)) continue;
    const dir = nb > base ? 'up' : 'down';
    if (dir === 'up' && inR6) continue; // spec: no R7 raises in a campaign R6 rebased this run
    if (prev && prev.day >= addDays(s.today, -REVERSAL_DAYS)) {
      const pd = Number(prev.after) > Number(prev.before) ? 'up' : (Number(prev.after) < Number(prev.before) ? 'down' : null);
      if (pd && pd !== dir) { p.skip({ rule: 'R7', kind: dir === 'up' ? 'raise' : 'cut', entityId: t.id, label: tLabel(t) }, `R7 would reverse the ${prev.day} change within ${REVERSAL_DAYS} days`); continue; }
    }
    const kind = dir === 'up' ? 'raise' : 'cut';
    const fullWhy = `${why}${clamped ? `; clamped to break-even CPC $${round2(beCpc.value)} / (1 + ${tosPct}% TOS)` : ''}`;
    if (reb) {
      // spec: the rebase and R7 are one write; R7 acts on the rebased bid and counts for G4.
      const rc = p.recentChange(t.id, 'bid');
      const h = p.held(reb);
      if (rc || h) continue;
      reb.rule = 'R7';
      reb.kind = kind;
      reb.key = `R7:${t.id}:bid`;
      reb.after = nb;
      reb.evidence = { ...reb.evidence, ...evidence, rebasedTo: base, breakEvenCpc: beCpc.value == null ? null : round2(beCpc.value), why: `rebased x${reb.rebaseM.toFixed(3)} then ${fullWhy}` };
      continue;
    }
    p.add({
      rule: 'R7', kind, entityType: 'target', entityId: t.id, field: 'bid', before: cur, after: nb,
      campaignId: t.campaignId, adGroupId: t.adGroupId, label: tLabel(t), priority: st.sales,
      evidence: { ...evidence, breakEvenCpc: beCpc.value == null ? null : round2(beCpc.value), tosPct, why: fullWhy },
    });
  }

  // ── C1 Ceiling, G2 breaker and cap
  const pauses = p.changes.filter((c) => c.kind === 'pause');
  const last14 = (c) => (c.entityType === 'ad' ? s.stats.adLast14.get(c.entityId) : s.stats.targetLast14.get(c.entityId)) || 0;
  const runRate = (x) => (x / 14) * 30.4;
  const pausedRunRate = runRate(pauses.reduce((sum, c) => sum + last14(c), 0));
  const projected = runRate(s.stats.last14Cost) - pausedRunRate;
  const c1 = {
    last14Cost: round2(s.stats.last14Cost), runRate: round2(runRate(s.stats.last14Cost)), pausedRunRate: round2(pausedRunRate),
    projected: round2(projected), ceiling: config.monthlyCeiling, over: projected > config.monthlyCeiling,
  };
  const groupOf = (c) => c.group || c.key;
  // A dropped R4/R7 bid that R6 also rebased falls back to the plain rebase, so the campaign's
  // top-of-search raise never lands on an un-rebased bid.
  const keepRebase = (c) => {
    if (!(c.rebaseM && c.field === 'bid' && c.kind !== 'rebase')) return null;
    const t = s.targets.get(String(c.entityId));
    if (!t || t.state !== 'ENABLED') return null;
    return { ...c, rule: 'R6', kind: 'rebase', key: `R6:${c.entityId}:bid`, group: `R6:${c.campaignId}`, after: Math.max(REBASE_FLOOR, round2(Number(c.before) * c.rebaseM)), priority: 0 };
  };
  const dropped = [];
  const deferred = [];
  let changes = p.changes;
  if (c1.over) {
    const drop = new Set(changes.filter((c) => POSITIVE_KINDS.has(c.kind)).map(groupOf));
    dropped.push(...changes.filter((c) => drop.has(groupOf(c))).map((c) => ({ ...c, status: 'skipped', reason: `C1 projected $${c1.projected}/month > ceiling $${c1.ceiling}` })));
    changes = changes.flatMap((c) => (drop.has(groupOf(c)) ? [keepRebase(c)].filter(Boolean) : [c]));
  }
  const cover = pauseCoverage(s, pauses);
  const share = cover.share;
  const posGroups = new Map();
  for (const c of changes) {
    if (!POSITIVE_KINDS.has(c.kind)) continue;
    const g = groupOf(c);
    posGroups.set(g, Math.max(posGroups.get(g) || 0, Number(c.priority || 0)));
  }
  const ranked = [...posGroups.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  const cap = config.maxPositiveWrites;
  const keepGroups = new Set(ranked.slice(0, cap).map((x) => x[0]));
  const waitGroups = new Set(ranked.slice(cap).map((x) => x[0]));
  if (waitGroups.size) {
    deferred.push(...changes.filter((c) => waitGroups.has(groupOf(c))).map((c) => ({ ...c, status: 'skipped', reason: `G2 more than ${cap} raises/creates/re-enables this run; waits for next run` })));
    changes = changes.flatMap((c) => (waitGroups.has(groupOf(c)) ? [keepRebase(c)].filter(Boolean) : [c]));
  }
  const g2 = {
    positiveGroups: posGroups.size, kept: keepGroups.size, deferred: waitGroups.size, cap,
    pausedSpend30: round2(cover.removed), adGroupSpend30: round2(cover.total), last30Cost: round2(s.stats.last30Cost),
    pausedShare: Math.round(share * 10000) / 10000, naiveShare: Math.round(cover.naiveShare * 10000) / 10000,
    breaker: share > config.pauseBreakerShare,
  };
  if (c1.over) needsYes.push({ type: 'ceiling', why: `projected spend $${c1.projected}/month is over the $${c1.ceiling} ceiling: ${dropped.length} raises/creates/re-enables dropped`, count: dropped.length });
  if (deferred.length) needsYes.push({ type: 'g2-cap', why: `${deferred.length} raises/creates/re-enables over the ${cap}-per-run cap wait for next week`, count: deferred.length });
  if (g2.breaker) needsYes.push({ type: 'g2-breaker', why: `pauses would cover ${fmtPct(share)} of the last 30 days' spend (> ${fmtPct(config.pauseBreakerShare)}): nothing written, check for a bug` });

  // Write order (G2): pauses, cuts and negatives first, then rebases/placements, then the rest.
  const order = { negative: 0, pause: 1, cut: 2, placement: 3, rebase: 4, enable: 5, raise: 6, create: 7 };
  changes = [...changes].sort((a, b) => (order[a.kind] - order[b.kind]));

  const counts = { byRule: {}, byKind: {}, writes: changes.length, positiveGroups: keepGroups.size, r2Kept };
  for (const c of changes) {
    counts.byRule[c.rule] = (counts.byRule[c.rule] || 0) + 1;
    counts.byKind[c.kind] = (counts.byKind[c.kind] || 0) + 1;
  }

  const r = (x) => (x == null ? null : Math.round(x * 10000) / 10000);
  const economics = {
    accountBE: r(accountBE),
    adGroups: [...agEcon.values()].filter((g) => g.clicks > 0 || g.enabledAsins.length).map((g) => ({
      adGroupId: g.adGroupId, name: (s.adGroups.get(g.adGroupId) || {}).name, campaign: (s.campaigns.get(g.campaignId) || {}).name,
      be: r(g.be), beEff: r(g.beEff), costMissing: g.costMissing, costMissingShare: r(g.costMissingShare),
      aov: g.aov == null ? null : round2(g.aov), targetCpa: g.targetCpa == null ? null : round2(g.targetCpa),
      clicks: g.clicks, spend: round2(g.cost), sales: round2(g.sales), purchases: g.purchases,
    })),
    campaigns: [...campEcon.values()].map((c) => ({ campaignId: c.campaignId, name: (s.campaigns.get(c.campaignId) || {}).name, be: r(c.be), beEff: r(c.beEff) })),
  };
  economics.costMissingAdGroups = economics.adGroups.filter((g) => g.costMissing && g.clicks > 0).map((g) => `${g.campaign} / ${g.name}`);

  return { changes, dropped, deferred, skipped: p.skipped, needsYes, economics, c1, g2, counts };
}

module.exports = { buildPlan, pauseCoverage, Planner, g6Violation, POSITIVE_KINDS, R7_FLOOR, REBASE_FLOOR };
