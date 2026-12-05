#!/usr/bin/env node
/**
 * Amazon Ads optimizer, Monday run (spec §8, §10, §11).
 *
 *   node scripts/amazon-ads/act.js [--live] [--today YYYY-MM-DD] [--fixture DIR] [--variant fixed|as-is] [--out DIR]
 *
 * Dry by default (G1): writes need --live AND config/amazon-ads.json live:true, and
 * AMZ_ADS_ACT_DISABLED=1 blocks every write. --fixture runs on the spec §14 fixtures in a
 * throwaway DB and can never write.
 *
 * Outputs in data/amazon-ads/out/ (or --out): <monday>.plan.json, <monday>.done.json (live),
 * <monday>.json (the marketing email's Amazon section). A live rerun the same week reuses the
 * plan file and skips changes already done (G9).
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const fs = require('fs');
const path = require('path');
const U = require('./util');
const econ = require('./economics');
const { loadSnapshot, checkFreshness } = require('./data');
const { buildPlan } = require('./rules');
const { buildWeekly } = require('./weekly');

function parseArgs(argv) {
  const a = { live: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--live') a.live = true;
    else if (k === '--today') a.today = argv[++i];
    else if (k === '--fixture') a.fixture = argv[++i];
    else if (k === '--variant') a.variant = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--config') a.config = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
}

// Brands we advertise, from sku_map_canonical (spec §9), minus generic house names.
function skuMapBrands(db, config) {
  try {
    const deny = new Set((config.brandTokensFromSkuMapDeny || []).map(U.normalize));
    return db.prepare(`SELECT DISTINCT sm.brand FROM sku_map_canonical sm JOIN ads_entities e ON e.entity_type = 'ad' AND e.asin = sm.asin WHERE sm.brand IS NOT NULL AND sm.brand != ''`).all()
      .map((r) => U.normalize(r.brand)).filter((b) => b && b.length >= 3 && !deny.has(b));
  } catch { return []; }
}

function defaultAlert() {
  return async ({ subject, text }) => {
    const { sendEmail } = require('../../lib/emailer');
    const to = process.env.REPORT_ALERT_TO || process.env.MAC_CC_EMAIL || 'mac@customfc.ca';
    await sendEmail({ to, subject, text, priority: 'high' });
  };
}

async function run(args, { now = new Date(), client: givenClient, sendAlert = defaultAlert(), log = console.log, env = process.env, db: givenDb, beRows: givenBeRows } = {}) {
  const config = U.loadConfig(args.config || U.CONFIG_PATH);
  const today = args.today || U.todayVancouver(now);
  if (!U.isYmd(today)) throw new Error(`--today must be YYYY-MM-DD, got ${today}`);
  const monday = U.mondayOf(today);
  const outDir = args.out || U.OUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });

  // G1
  const notes = [];
  let mode = 'dry';
  if (args.live) {
    if (args.fixture) notes.push('--live ignored: fixture runs never write');
    else if (env.AMZ_ADS_ACT_DISABLED === '1') { mode = 'blocked'; notes.push('AMZ_ADS_ACT_DISABLED=1: nothing written'); }
    else if (!config.live) notes.push('config.live is false: dry run (needs Mac\'s yes)');
    else mode = 'live';
  }

  let db;
  let beRows;
  let accountBE;
  let fixtureInfo = null;
  if (args.fixture) {
    const { loadFixtures } = require('./fixture-load');
    const fx = loadFixtures({ dir: args.fixture === 'default' ? undefined : args.fixture, variant: args.variant || 'fixed', today });
    db = fx.db; beRows = fx.beRows; accountBE = fx.accountBE;
    fixtureInfo = { dir: args.fixture, variant: fx.variant };
  } else {
    db = givenDb || require('../../lib/analytics-db').open();
    beRows = givenBeRows || db.prepare('SELECT * FROM v_ads_asin_breakeven').all();
    accountBE = econ.accountBeFrom(beRows);
  }
  if (accountBE == null) throw new Error('no costed P&L rows: account break-even unknown');

  const isBrand = U.brandMatcher([...config.brandTokens, ...skuMapBrands(db, config)]);
  const snapshot = loadSnapshot(db, { today });
  const freshness = fixtureInfo ? { ok: true, problems: [] } : checkFreshness(snapshot, { now });

  const planFile = path.join(outDir, `${monday}.plan.json`);
  let plan = null;
  if (mode === 'live' && fs.existsSync(planFile)) {
    const prev = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    if (prev.live && prev.monday === monday) { plan = prev; log(`[amazon-ads] reusing this week's live plan ${planFile} (G9)`); }
  }
  if (!plan) {
    plan = buildPlan(snapshot, { config, beMap: econ.beMapFrom(beRows), accountBE, isBrand });
    Object.assign(plan, {
      version: 1, monday, today, runId: monday, generatedAt: now.toISOString(), live: mode === 'live', mode, fixture: fixtureInfo,
      config: { monthlyCeiling: config.monthlyCeiling, taxCostFactor: config.taxCostFactor, live: config.live }, windows: snapshot.windows, freshness,
    });
    const target = mode !== 'live' && fs.existsSync(planFile) && JSON.parse(fs.readFileSync(planFile, 'utf8')).live
      ? path.join(outDir, `${monday}.dry-plan.json`) : planFile; // never overwrite a live plan with a dry one
    fs.writeFileSync(target, JSON.stringify(plan, null, 1));
  }

  let execution = null;
  if (mode === 'live') {
    const stop = plan.g2.breaker ? `G2 breaker: pauses cover ${(plan.g2.pausedShare * 100).toFixed(1)}% of 30-day spend` : (!freshness.ok ? `G8 stale data: ${freshness.problems.join('; ')}` : null);
    const api = require('../../lib/amazon-ads-api');
    const missing = api.missingCredentials(env);
    if (stop || missing.length) {
      const why = stop || `missing ${missing.join(', ')}`;
      notes.push(`nothing written: ${why}`);
      try { await sendAlert({ subject: `Amazon ads: nothing written (${monday})`, text: `The Monday optimizer run wrote nothing: ${why}.\nPlan: ${planFile}` }); } catch (e) { log(`[amazon-ads] alert failed: ${e.message}`); }
    } else {
      const { executePlan } = require('./execute');
      const client = givenClient || api.createClient({ env, log });
      execution = await executePlan({ plan, db, client, runId: monday, sendAlert, log });
      fs.writeFileSync(path.join(outDir, `${monday}.done.json`), JSON.stringify({ monday, finishedAt: new Date().toISOString(), results: execution.results.map((r) => ({ key: r.key, status: r.status, reason: r.reason, readBack: r.readBack, label: r.change.label, rule: r.change.rule, kind: r.change.kind, before: r.change.before, after: r.change.after })) }, null, 1));
    }
  }

  const weekly = buildWeekly({ db, today, monday, plan, execution, config, isBrand, mode, accountBE, notes });
  if (fixtureInfo) weekly.fixture = fixtureInfo;
  fs.writeFileSync(path.join(outDir, `${monday}.json`), JSON.stringify(weekly, null, 1));
  log(`[amazon-ads] ${mode} ${monday}: ${plan.changes.length} changes planned ${JSON.stringify(plan.counts.byRule)}; out ${outDir}`);
  return { plan, execution, weekly, mode, monday, outDir, db };
}

if (require.main === module) {
  run(parseArgs(process.argv)).then(() => process.exit(0)).catch((e) => { console.error('[amazon-ads] ERROR:', e.message); process.exit(1); });
}

module.exports = { run, parseArgs, skuMapBrands };
