#!/usr/bin/env node
/**
 * Shopify return requests (lib/shopify-returns.js, docs/RETURNS.md "Shopify return requests").
 *
 *   node scripts/ops/shopify-returns.js                      SHADOW pass: decides every REQUESTED return, records the
 *                                                            plan in data/shopify-returns.json, sends/changes nothing
 *   node scripts/ops/shopify-returns.js --dry                same, writes no state either
 *   node scripts/ops/shopify-returns.js --order=1481 --as-requested
 *                                                            dry harness: the order's return as it stood when it was
 *                                                            requested (status REQUESTED, later refunds ignored); never live
 *   node scripts/ops/shopify-returns.js --state              what the watcher has recorded
 *   node scripts/ops/shopify-returns.js --live               the real thing; also needs SHOPIFY_RETURNS_LIVE=1
 *   --state-file=PATH                                        keep the state somewhere else (scratch runs)
 * Runs on the Mini (live pickup-state, ops-state, the yourfloors-cs Graph login).
 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });
const sr = require('../../lib/shopify-returns');

const arg = (k) => { const a = process.argv.find((x) => x === `--${k}` || x.startsWith(`--${k}=`)); return a == null ? null : a.includes('=') ? a.slice(a.indexOf('=') + 1) : true; };

(async () => {
  const file = arg('state-file') ? path.resolve(String(arg('state-file'))) : sr.STATE_PATH;
  if (arg('state') === true) {
    const s = sr.loadState(file);
    for (const r of Object.values(s.returns || {})) console.log(`${r.returnName} ${r.order} ${r.stage || '-'} ${r.status || '-'} | ${r.decision ? `${r.decision.action}: ${r.decision.why}` : '-'} | done: ${Object.keys(r.done || {}).join(', ') || '-'}`);
    return;
  }
  const asRequested = arg('as-requested') === true;
  const only = arg('order') ? String(arg('order')).replace(/\D/g, '') : null;
  if (asRequested && !only) throw new Error('--as-requested needs --order=N');
  const isLive = arg('live') === true;
  if (isLive && (asRequested || arg('dry'))) throw new Error('--as-requested / --dry never run live');
  if (isLive && !sr.live()) throw new Error('--live also needs SHOPIFY_RETURNS_LIVE=1');
  const out = await sr.run({ io: sr.createIo(), isLive, file, only, asRequested, save: !(asRequested || arg('dry')) });
  const st = asRequested || arg('dry') ? null : sr.loadState(file);
  console.log(`${isLive ? 'LIVE' : asRequested ? 'DRY HARNESS (as requested)' : 'SHADOW'}: ${out.returns} return(s)`);
  for (const d of out.decisions) {
    console.log(`  ${d.return} ${d.order}: ${d.action.toUpperCase()}, ${d.why} (refund about $${d.estimate.toFixed(2)})`);
  }
  if (out.shadowed.length) console.log(`  would do: ${out.shadowed.join(', ')}`);
  if (out.performed.length) console.log(`  done: ${out.performed.join(', ')}`);
  if (out.stale.length) console.log(`  waiting > 24 h (to Mac): ${out.stale.map((s) => `${s.return} ${s.hours} h`).join(', ')}`);
  if (out.errors.length) console.log(`  errors: ${JSON.stringify(out.errors)}`);
  if (arg('verbose') || asRequested) console.log(JSON.stringify(out.plans || (st && st.returns) || {}, null, 1));
})().catch((e) => { console.error('STOPPED:', e.message); process.exit(1); });
