#!/usr/bin/env node
/**
 * Nightly Amazon Ads (Sponsored Products) sync — spec §6, step `amazon-ads` in run-all.js.
 *
 * Without AMAZON_ADS_CLIENT_ID / _CLIENT_SECRET / _REFRESH_TOKEN it returns
 * {skipped: 'skipped: no credentials'} and touches nothing, so deploying it before Amazon's
 * approval cannot break the 03:00 ETL.
 *
 * With credentials: entity snapshot first (console edits logged), then the last 14 days of the
 * five daily reports restated (attribution restates), then the reconcile check (campaign vs
 * target totals, same dates; > 5% is noted in the weekly email). etl_sync_state row 'amazon-ads'.
 *
 *   node scripts/etl/sync-amazon-ads.js [--days 14]
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const SOURCE = 'amazon-ads';
const DEFAULT_DAYS = 14;

async function main({ env = process.env, client: givenClient, db: givenDb, now = new Date(), log = console.log, days } = {}) {
  const api = require('../../lib/amazon-ads-api');
  const missing = api.missingCredentials(env);
  if (missing.length) {
    log(`  - ${SOURCE} skipped: no credentials (${missing.join(', ')} not set)`);
    return { skipped: 'skipped: no credentials' };
  }
  const analytics = require('../../lib/analytics-db');
  const ingest = require('../amazon-ads/ingest');
  const { todayVancouver, addDays } = require('../amazon-ads/util');
  const { reconcile } = require('../amazon-ads/weekly');
  const db = givenDb || analytics.open();
  const client = givenClient || api.createClient({ env, log });
  const nDays = Number(days || argDays() || DEFAULT_DAYS);
  const today = todayVancouver(now);
  const end = addDays(today, -1);
  const start = addDays(today, -nDays);
  const pulledAt = now.toISOString();
  const setState = (o) => { try { if (givenDb) setStateOn(givenDb, o); else analytics.setSyncState(SOURCE, o); } catch (e) { log(`  ! sync state: ${e.message}`); } };

  try {
    const ent = await ingest.snapshotEntities(db, client, { now });
    log(`  entities: ${ent.rows} (${ent.consoleChanges} console edits logged)`);
    const fields = ingest.loadFields();
    const result = { entities: ent.rows, consoleChanges: ent.consoleChanges, reports: {}, missing: {} };
    let total = 0;
    for (const kind of Object.keys(ingest.REPORTS)) {
      const r = await ingest.pullReport(db, client, kind, start, end, { fields, pulledAt });
      if (r.missing) { result.missing[kind] = r.missing; log(`  ! ${kind}: not pulled, field(s) unknown: ${r.missing.join(', ')} (run scripts/amazon-ads/fields-probe.js)`); continue; }
      result.reports[kind] = r.rows;
      total += r.rows;
      log(`  ${kind}: ${r.rows} rows ${start}..${end}${r.fallbackTargetKey ? ' (no target id: joined on ad group + keyword + match)' : ''}`);
    }
    result.reconcile = reconcile(db, start, end);
    if (result.reconcile.over5pct) log(`  ! reconcile: campaign $${result.reconcile.campaignSpend} vs target $${result.reconcile.targetSpend} (${(result.reconcile.gap * 100).toFixed(1)}%)`);
    const partial = Object.keys(result.missing).length > 0;
    setState({ cursor: JSON.stringify({ start, end, reconcile: result.reconcile, missing: result.missing }), rowsLastRun: total, status: partial ? 'partial' : 'ok', errorMessage: partial ? `fields unknown: ${JSON.stringify(result.missing)}` : null });
    return result;
  } catch (e) {
    setState({ cursor: null, rowsLastRun: 0, status: 'error', errorMessage: e.message.slice(0, 500) });
    throw e;
  }
}

function setStateOn(db, { cursor, rowsLastRun, status, errorMessage }) {
  db.prepare(`INSERT INTO etl_sync_state (source, last_sync_at, cursor, rows_last_run, status, error_message) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET last_sync_at = excluded.last_sync_at, cursor = excluded.cursor, rows_last_run = excluded.rows_last_run, status = excluded.status, error_message = excluded.error_message`)
    .run(SOURCE, new Date().toISOString(), cursor, rowsLastRun, status, errorMessage || null);
}

function argDays() {
  const i = process.argv.indexOf('--days');
  return i > 0 ? process.argv[i + 1] : null;
}

if (require.main === module) {
  main().then((r) => { if (r && r.skipped) console.log(r.skipped); process.exit(0); }).catch((e) => { console.error('[sync-amazon-ads] ERROR:', e.message); process.exit(1); });
}

module.exports = { main, SOURCE };
