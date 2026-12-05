#!/usr/bin/env node
/**
 * One-time (resumable) backfill of the five daily Sponsored Products tables — spec §6.
 *
 *   node scripts/amazon-ads/backfill.js [--days 120] [--only campaign,target,...]
 *
 * 120-day chunks (Amazon's max per report), oldest first; each finished kind+chunk is recorded in
 * data/amazon-ads/backfill-state.json so a rerun skips it. --days up to 730 (24 months of
 * date.value retention). Takes the entity snapshot first so the target fallback join works.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const fs = require('fs');
const path = require('path');
const { todayVancouver, addDays, ROOT } = require('./util');

const STATE = path.join(ROOT, 'data', 'amazon-ads', 'backfill-state.json');

async function backfill({ days = 120, only = null, env = process.env, client: givenClient, db: givenDb, now = new Date(), log = console.log, stateFile = STATE } = {}) {
  if (!(days >= 1 && days <= 730)) throw new Error('--days must be 1..730');
  const api = require('../../lib/amazon-ads-api');
  const missing = api.missingCredentials(env);
  if (missing.length) throw new Error(`no credentials: ${missing.join(', ')} not set (run scripts/amazon-ads/oauth.js first)`);
  const ingest = require('./ingest');
  const db = givenDb || require('../../lib/analytics-db').open();
  const client = givenClient || api.createClient({ env, log });
  const today = todayVancouver(now);
  const chunks = ingest.dateChunks(addDays(today, -days), addDays(today, -1));
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { done: {} };
  const save = () => { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(state, null, 1)); };
  const fields = ingest.loadFields();
  const ent = await ingest.snapshotEntities(db, client, { now });
  log(`entities: ${ent.rows}`);
  const summary = { chunks: chunks.length, pulled: [], skipped: [], missing: {} };
  for (const kind of Object.keys(ingest.REPORTS)) {
    if (only && !only.includes(kind)) continue;
    for (const [s, e] of chunks) {
      const key = `${kind}:${s}:${e}`;
      if (state.done[key]) { summary.skipped.push(key); continue; }
      const r = await ingest.pullReport(db, client, kind, s, e, { fields, pulledAt: now.toISOString() });
      if (r.missing) { summary.missing[kind] = r.missing; log(`! ${kind}: field(s) unknown: ${r.missing.join(', ')}`); break; }
      state.done[key] = { rows: r.rows, at: new Date().toISOString() };
      save();
      summary.pulled.push(key);
      log(`${key}: ${r.rows} rows`);
    }
  }
  return summary;
}

if (require.main === module) {
  const argv = process.argv;
  const get = (k) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : null; };
  backfill({ days: Number(get('--days') || 120), only: get('--only') ? get('--only').split(',') : null })
    .then((s) => { console.log(JSON.stringify({ chunks: s.chunks, pulled: s.pulled.length, skipped: s.skipped.length, missing: s.missing })); process.exit(0); })
    .catch((e) => { console.error('[backfill] ERROR:', e.message); process.exit(1); });
}

module.exports = { backfill, STATE };
