// Golden plan from the spec §14 fixtures (2026-12-04 bulk sheet + search term report + breakeven.json).
// Where the rules, implemented as specified, differ from the spec's expectation the test pins the
// real result and says why (see the "differs from spec" notes).
const test = require('node:test');
const assert = require('node:assert');
const { loadFixtures } = require('./fixture-load');
const { loadSnapshot } = require('./data');
const { buildPlan } = require('./rules');
const econ = require('./economics');
const U = require('./util');

const TODAY = '2026-12-12'; // window end (day -8) = 2026-12-04, the bulk sheet's last day
const config = U.loadConfig();
const isBrand = U.brandMatcher(config.brandTokens);
const plans = {};
function planFor(variant) {
  if (!plans[variant]) {
    const fx = loadFixtures({ variant, today: TODAY });
    plans[variant] = buildPlan(loadSnapshot(fx.db, { today: TODAY }), { config, beMap: econ.beMapFrom(fx.beRows), accountBE: fx.accountBE, isBrand });
  }
  return plans[variant];
}
const PRESETS = 'Campaign with presets - B000CCOHCS - 2025-01-13 15:29:46';
const inGroup = (c, campaign, group) => c.label.endsWith(`in ${campaign} / ${group}`);
const kw = (c) => (c.label.match(/^"(.*)" \[/) || [])[1];

test('golden fixed: R2 pauses the 32 generics in the presets campaign and keeps its brand keyword', () => {
  const p = planFor('fixed');
  const r2 = p.changes.filter((c) => c.rule === 'R2' && inGroup(c, PRESETS, 'Ad group - 2025-01-13 15:29:46'));
  assert.strictEqual(r2.length, 32);
  assert.ok(!r2.some((c) => /aqua mix/.test(kw(c))), 'brand keyword kept');
  assert.strictEqual(p.counts.r2Kept, 0, 'no generic broad/phrase qualifies for the R2 exception');
});

test('golden fixed: R2 pauses the floor protector generics, "waterproofing sheet" and "shower drain" broad', () => {
  const p = planFor('fixed');
  const r2 = p.changes.filter((c) => c.rule === 'R2');
  for (const t of ['non slip floor protector', 'paint drop cloth', 'floor protection roll', 'carpet protector runner']) {
    assert.ok(r2.some((c) => kw(c) === t && inGroup(c, 'FLOOR PROTECTOR', 'FLOOR PROTECTOR ONE')), t);
  }
  assert.ok(r2.some((c) => kw(c) === 'waterproofing sheet' && inGroup(c, 'SCHLUTER', 'MEMBRANE')));
  assert.ok(r2.some((c) => kw(c) === 'shower drain' && /\[BROAD\]/.test(c.label) && inGroup(c, 'SCHLUTER', 'KD2ABSE')));
  for (const g of ['BONA / ', 'SCHLUTER DITRA HEAT', 'PL MASTER', 'SCHLUTER / Shelf']) {
    assert.ok(!p.changes.some((c) => c.rule === 'R2' && c.label.includes(g)), `nothing in zero-click ${g}`);
  }
});

test('golden fixed: R3 negates "grout sealer" in Sealers & Gloss and pauses its exact; not the 10-11 click cleaner terms', () => {
  const p = planFor('fixed');
  const neg = p.changes.filter((c) => c.rule === 'R3' && c.kind === 'negative');
  assert.ok(neg.some((c) => c.after.keyword === 'grout sealer' && c.label.endsWith('Aqua Mix / Sealers & Gloss')));
  assert.ok(p.changes.some((c) => c.rule === 'R3' && c.kind === 'pause' && kw(c) === 'grout sealer' && /\[EXACT\]/.test(c.label)));
  for (const t of ['zep grout cleaner', 'ceramic grout cleaner', 'grout cleaner for floor tiles']) {
    assert.ok(!neg.some((c) => c.after.keyword === t), t);
  }
  // Also negated (not named in the spec, consistent with R3): "floor protector", "waterproofing membrane".
  assert.deepStrictEqual(neg.map((c) => c.after.keyword).sort(), ['floor protector', 'grout sealer', 'waterproofing membrane']);
});

test('golden fixed: R1 pauses product ad B07PMLHBJ3 (BE 4.5%)', () => {
  const p = planFor('fixed');
  assert.deepStrictEqual(p.changes.filter((c) => c.rule === 'R1').map((c) => c.evidence.asin), ['B07PMLHBJ3']);
});

test('golden fixed: R4 harvests', () => {
  const p = planFor('fixed');
  const r4 = p.changes.filter((c) => c.rule === 'R4');
  const has = (kind, term, group) => r4.find((c) => c.kind === kind && (kw(c) === term || (c.after && c.after.keyword === term)) && c.label.includes(group));
  assert.ok(has('enable', 'kerdi membrane', 'SCHLUTER / MEMBRANE'));
  assert.ok(has('enable', 'ditra heat thermostat', 'SCHLUTER / Smart Thermostat'));
  const drain = has('raise', 'schluter drain', 'SCHLUTER / KD2ABSE');
  assert.ok(drain);
  // differs from spec: G3 caps a raise at x1.2 a week, so $0.81 goes to $0.97, not min(CPC x 1.1, BE CPC) = $1.29;
  // R6 then rebases it x0.578 in the same write ($0.56; $0.97 at top of search with +73%).
  assert.strictEqual(drain.before, 0.81);
  assert.strictEqual(drain.evidence.targetBid, 1.29);
  assert.strictEqual(drain.evidence.preRebaseBid, 0.97);
  assert.strictEqual(drain.after, 0.56);
  const kd = has('create', 'kerdi drain', 'SCHLUTER / KD2ABSE');
  assert.ok(kd);
  assert.strictEqual(kd.before, 'ARCHIVED', 'its exact is archived');
  assert.ok(has('create', 'tile cleaner', PRESETS));
  // The search term keeps the shopper's "&"; normalised it is "aqua mix heavy duty tile grout cleaner".
  const am = has('create', 'aqua mix heavy duty tile & grout cleaner', PRESETS);
  assert.ok(am);
  assert.strictEqual(am.key.split(':')[1], 'aqua mix heavy duty tile grout cleaner');
});

test('golden as-is: R4 still re-enables "ditra heat thermostat" (differs from spec)', () => {
  // differs from spec: Smart Thermostat is cost_missing only if > 50% of its promoted sales are
  // cost_missing ASINs. In the bulk sheet B01EB8K754 is $3,036.85 of $6,513.49 = 46.6% (the sheet
  // has no promoted/halo split), so the ad group is not cost_missing and the harvest goes ahead.
  const p = planFor('as-is');
  const st = p.economics.adGroups.find((g) => g.name === 'Smart Thermostat');
  assert.strictEqual(st.costMissing, false);
  assert.strictEqual(st.costMissingShare, 0.4662);
  assert.ok(p.changes.some((c) => c.rule === 'R4' && c.kind === 'enable' && kw(c) === 'ditra heat thermostat'));
  const sg = p.economics.adGroups.find((g) => g.name === 'Sealers & Gloss');
  assert.strictEqual(sg.costMissing, true, 'Aqua Mix / Sealers & Gloss is cost_missing in both variants');
});

test('golden: R5 pauses B07PVZ93TW, B087HM7R5F, B01HU3ITMK, not B000CCOHCS (plus two the spec did not list)', () => {
  const asins = (v) => planFor(v).changes.filter((c) => c.rule === 'R5').map((c) => c.evidence.asin).sort();
  // differs from spec: B018A1IG4M (KERDI-BAND) is paused too. as-is its BE 72.8% is > 35%, so it is
  // cost_missing and uses account BE (Fable's run used 72.8%); fixed (F1: per-foot cost x 98.4 ft) it is
  // 9.0%. Either way ACoS 38.4% > 1.5 x BE_eff. fixed also pauses B0039ZDMLC: its real BE is 8.5%
  // (F1/F2) and its ACoS is 12.9% > 1.5 x 7.9%.
  assert.deepStrictEqual(asins('as-is'), ['B018A1IG4M', 'B01HU3ITMK', 'B07PVZ93TW', 'B087HM7R5F']);
  assert.deepStrictEqual(asins('fixed'), ['B0039ZDMLC', 'B018A1IG4M', 'B01HU3ITMK', 'B07PVZ93TW', 'B087HM7R5F']);
  assert.ok(!asins('fixed').includes('B000CCOHCS'), 'its ad group has one ASIN');
});

test('golden fixed: R6 raises top of search in SCHLUTER and Aqua Mix with bids x m; presets does not qualify', () => {
  const p = planFor('fixed');
  const pl = Object.fromEntries(p.changes.filter((c) => c.kind === 'placement').map((c) => [c.label.split(' in ')[1], c]));
  assert.deepStrictEqual(Object.keys(pl).sort(), ['Aqua Mix', 'SCHLUTER']);
  // differs from spec (slightly): SCHLUTER's campaign BE is 15.0% (BE_eff 14.1%), so m = 0.578 and
  // the new top of search is +73%, just under the spec's "roughly +75% to +90%".
  assert.strictEqual(pl.SCHLUTER.after.TOP_OF_SEARCH, 73);
  assert.ok(Math.abs(pl.SCHLUTER.evidence.ppAcos - 0.194) < 0.002, 'product pages 19.4% ACoS');
  assert.strictEqual(pl['Aqua Mix'].after.TOP_OF_SEARCH, 100);
  assert.strictEqual(pl['Aqua Mix'].evidence.m, 0.5, 'm floors at 0.5 (186% product-page ACoS)');
  const reb = p.changes.filter((c) => c.kind === 'rebase' && c.campaignId === pl.SCHLUTER.entityId);
  assert.ok(reb.length > 100);
  assert.ok(reb.every((c) => Math.abs(c.after - Math.max(0.05, U.round2(c.before * 0.5781))) < 0.011));
});

test('golden: raises + creates + re-enables <= 40 and the 85% breaker does not trip', () => {
  for (const v of ['fixed', 'as-is']) {
    const p = planFor(v);
    assert.ok(p.g2.kept <= 40, v);
    assert.strictEqual(p.g2.deferred, 0, v);
    assert.strictEqual(p.g2.breaker, false, v);
    assert.strictEqual(p.c1.over, false, v);
  }
  // Measured on product-ad-level spend with overlap removed (rules.js pauseCoverage). It is close:
  assert.strictEqual(planFor('fixed').g2.pausedShare, 0.7274);
  assert.strictEqual(planFor('as-is').g2.pausedShare, 0.6572);
});

test('golden fixed: plan summary (counts per rule, total writes)', () => {
  const p = planFor('fixed');
  assert.deepStrictEqual(p.counts.byRule, { R1: 1, R2: 145, R3: 5, R4: 13, R5: 5, R6: 600, R7: 14 });
  assert.strictEqual(p.counts.writes, 783);
  assert.deepStrictEqual(p.counts.byKind, { negative: 3, pause: 154, cut: 13, placement: 2, rebase: 598, enable: 2, raise: 7, create: 4 });
  // every change carries a G9 plan key and passes G6
  assert.ok(p.changes.every((c) => typeof c.key === 'string' && c.key.length > 3));
  assert.strictEqual(new Set(p.changes.map((c) => c.key)).size, p.changes.length);
});
