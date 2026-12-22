#!/usr/bin/env node
/**
 * FBA vendor replies (lib/vendor-replies.js): Prosol and Treeco answers to our FBA restock PO emails.
 *
 *   node scripts/ops/vendor-replies.js                     # what the cron runs: Telegram alerts + staged specs
 *                                                          # (the very first run only records "now")
 *   node scripts/ops/vendor-replies.js --since=2026-12-01T00:00:00Z --dry [--out=file.json]
 *                                                          # replay: read and classify, alert and write NOTHING
 *   node scripts/ops/vendor-replies.js --state
 *   node scripts/ops/vendor-replies.js --read-test="Can you send us a UPS label for a 12x12x12 box?"
 *
 * hello@yourfloors.ca is read through the yourfloors-cs mailbox login (Graph, delegated OAuth), the same client
 * scripts/ops/branch-replies.js uses; YF_CS_DIR points at it (default /Users/fred/yourfloors-cs). Runs on the Mac Mini.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const vr = require('../../lib/vendor-replies');

const arg = (k) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
const has = (k) => process.argv.includes(`--${k}`);

let graphMod = null;
function graph() {
  if (graphMod) return graphMod;
  const YF = process.env.YF_CS_DIR || '/Users/fred/yourfloors-cs';
  require(path.join(YF, 'lib', 'env.js')); // Graph client settings; never overrides run-orders' own env
  graphMod = require(path.join(YF, 'lib', 'graph-mail.js'));
  return graphMod;
}
const gjson = async (p, opts) => {
  const r = await graph().graphFetch(p, opts);
  if (!r.ok) throw new Error(`Graph ${r.status} on ${p.slice(0, 80)}`);
  return r.json();
};

async function listMessages(sinceIso) {
  const out = [];
  // All folders (not just Inbox): a desk rule that files vendor mail elsewhere must not hide a reply.
  let next = `/me/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${sinceIso}`)}&$orderby=${encodeURIComponent('receivedDateTime asc')}&$top=100&$select=id,subject,from,receivedDateTime,conversationId,isDraft`;
  for (let page = 0; next && page < 300; page++) {
    const r = await gjson(next);
    out.push(...(r.value || []));
    next = r['@odata.nextLink'] ? r['@odata.nextLink'].replace('https://graph.microsoft.com/v1.0', '') : null;
  }
  return out;
}

async function body(graphId) {
  const r = await gjson(`/me/messages/${encodeURIComponent(graphId)}?$select=body`, { headers: { Prefer: 'outlook.body-content-type="text"' } });
  return graph().bodyText(r.body);
}

const io = {
  listMessages,
  body,
  classify: (x) => vr.classifyWithClaude(x),
  notify: (severity, subject, text) => require('../../lib/telegram').notify(severity, subject, text),
  audit: (e) => require('../../lib/audit').log(e),
  loadDraft: () => require('../../lib/fba-po-drafts').loadCurrent(),
  locations: () => Object.values(require('../shipstation/prosol-location-map.json')),
  sources: () => require('../../lib/fba-inbound-plans').SOURCE_ADDRESSES,
  exists: (f) => fs.existsSync(f),
  writeSpec: (file, spec) => fs.writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`, { flag: 'wx' }),
};

(async () => {
  if (has('state')) {
    const s = vr.loadState();
    console.log(JSON.stringify({ lastSeenAt: s.lastSeenAt, messages: Object.keys(s.messages).length, recent: Object.values(s.messages).slice(-10) }, null, 1));
    return;
  }
  const test = arg('read-test');
  if (test) {
    const r = vr.applyGuard(await vr.classifyWithClaude({ text: test, from: 'test@prosol.ca', subject: 'Re: FBA Replenishment PO', lines: [] }), test);
    console.log(JSON.stringify(r, null, 1));
    return;
  }
  const dry = has('dry');
  const since = arg('since');
  if (dry && !since) throw new Error('--dry needs --since=<ISO>');
  const out = await vr.run({ io, mode: dry ? 'dry' : 'live', since });
  if (out.seeded) { console.log(`first run: state seeded at ${out.seeded}; replies from now on are read`); return; }
  const acted = out.results.filter((e) => e.needsAction);
  console.log(`${dry ? 'DRY ' : ''}since ${out.since}: ${out.seen} vendor message(s), ${out.results.filter((e) => e.route === 'classify').length} read by Opus, ${acted.length} need action, ${out.results.filter((e) => e.error).length} error(s)`);
  for (const e of out.results) {
    if (e.route !== 'classify' && !e.error) continue;
    console.log(`\n${e.at} ${e.from} | ${e.subject}`);
    if (e.error) { console.log(`  ERROR (${e.status}): ${e.error}`); continue; }
    console.log(`  ${e.needsAction ? 'ACTION' : 'no action'} [${e.kind}${e.guarded ? `, guard: ${e.guarded}` : ''}] ${e.summary}`);
    if (e.alert) console.log(e.alert.text.split('\n').map((l) => `    ${l}`).join('\n'));
  }
  const file = arg('out');
  if (file) fs.writeFileSync(file, JSON.stringify(out, null, 1));
})().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
