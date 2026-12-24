#!/usr/bin/env node
/**
 * Own-stock sync: YourFloors Shopify stock for the products we stock ourselves, from Automayt (rules: lib/own-stock.js).
 *
 *   node scripts/trade/own-stock-sync.js                 dry run: reads everything, prints the plan, writes nothing
 *   node scripts/trade/own-stock-sync.js --apply         also writes Shopify
 *   ... --max-zero N                                     halt past N sellable variants going to 0 (default 25)
 *
 * Runs from the Mini's crontab twice a day. Silent when all is well (audit 'own-stock-sync' + a snapshot in
 * data/trade/own-stock/); emails Mac only when it halts or a write fails.
 * Reads: Shopify (active variants), Automayt (item list cached by cfc-instock-sync nightly; live per-location stock),
 * the latest counter-stock snapshot (which SKUs Prosol stocks). Writes: Shopify inventory only. Never Automayt.
 */
'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const fs = require('fs');
const path = require('path');
const { graphql } = require('../../lib/shopify-graphql');
const am = require('../../lib/automayt');
const audit = require('../../lib/audit');
const own = require('../../lib/own-stock');

const ROOT = path.join(__dirname, '..', '..');
const APPLY = process.argv.includes('--apply');
const argN = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const MAX_ZERO = argN('--max-zero', Number(process.env.OWN_STOCK_MAX_ZERO || 25));
const ITEMS_FILE = process.env.OWN_STOCK_ITEMS_FILE || '/Users/fred/cfc-instock-sync/data/automayt-items.json';
const CS_DIR = path.join(ROOT, 'data', 'trade', 'counter-stock');
const SNAP_DIR = path.join(ROOT, 'data', 'trade', 'own-stock');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hoursSince = (iso) => (Date.now() - Date.parse(iso)) / 3600e3;
// lib/shopify-graphql throws on THROTTLED and does not retry: back off and try again (cost refills ~100/s).
async function gql(q, v) {
  for (let t = 0; ; t++) {
    try { return await graphql(q, v); } catch (e) { if (t < 8 && /Throttled/i.test(e.message)) { await sleep(2000 * (t + 1)); continue; } throw e; }
  }
}

async function shopifyVariants() {
  const out = []; let after = null;
  do {
    const r = await gql(`query($a:String){ productVariants(first:50, after:$a, query:"product_status:active"){ pageInfo{ hasNextPage endCursor }
      nodes{ id sku inventoryPolicy product{ title status } title inventoryItem{ id tracked
        inventoryLevels(first:10){ nodes{ location{ id } quantities(names:["available","committed"]){ name quantity } } } } } } }`, { a: after });
    const pv = r.data.productVariants;
    for (const n of pv.nodes) {
      const levels = new Map(n.inventoryItem.inventoryLevels.nodes.map((l) => {
        const q = Object.fromEntries(l.quantities.map((x) => [x.name, x.quantity]));
        return [l.location.id, { available: q.available ?? 0, committed: q.committed ?? 0 }];
      }));
      out.push({ id: n.id, sku: String(n.sku || '').trim(), inventoryPolicy: n.inventoryPolicy, productStatus: n.product.status,
        name: `${n.product.title}${n.title && n.title !== 'Default Title' ? ` - ${n.title}` : ''}`, itemId: n.inventoryItem.id, tracked: n.inventoryItem.tracked, levels });
    }
    after = pv.pageInfo.hasNextPage ? pv.pageInfo.endCursor : null;
    if (after) await sleep(300);
  } while (after);
  return out;
}

function counterStock() {
  const f = fs.existsSync(CS_DIR) ? fs.readdirSync(CS_DIR).filter((x) => x.endsWith('.json')).sort().pop() : null;
  if (!f) return { at: null, prosolFound: () => false };
  const s = JSON.parse(fs.readFileSync(path.join(CS_DIR, f), 'utf8'));
  const codeBySku = new Map();
  for (const p of s.products || []) for (const v of p.variants || []) if (v.sku) codeBySku.set(String(v.sku).trim(), v.prosolSku);
  const lookups = s.lookups || {};
  return { at: s.at, prosolFound: (sku) => { const c = codeBySku.get(sku); return !!(c && lookups[c] && lookups[c].status === 'ok'); } };
}

async function availability(items) {
  const by = new Map();
  for (let i = 0; i < items.length; i += 500) {
    if (i) await sleep(2100); // batch rate class: 30 calls a minute
    const { data } = await am.post('/items/availability', { items: items.slice(i, i + 500).map((x) => ({ item_id: x.id })) });
    for (const row of (data && data.results) || []) for (const it of row.items || []) if (it.item_id) by.set(it.item_id, it.locations || []);
  }
  return by;
}

async function notifyMac(subject, text) {
  try {
    await require('../../lib/emailer').sendEmail({ to: process.env.OWN_STOCK_EMAIL || process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject, text, fromName: 'YourFloors ops' });
  } catch (e) { console.error('[own-stock] email failed:', e.message); }
}

async function main() {
  const started = Date.now();
  const itemsData = JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8'));
  const byNumber = new Map((itemsData.items || []).map((i) => [i.item_number, i]));
  const map = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'shipstation', 'sku-map.json'), 'utf8')).mappings;
  const cs = counterStock();
  const variants = await shopifyVariants();

  const why = {}; const scope = []; const nameMismatches = [];
  for (const variant of variants) {
    const item = byNumber.get(own.itemNumberFor(variant.sku));
    const r = own.excludeReason({ variant, item, mapEntry: map[variant.sku], prosolFound: cs.prosolFound(variant.sku) });
    if (r) { why[r] = (why[r] || 0) + 1; if (/name\/colour/.test(r)) nameMismatches.push({ sku: variant.sku, name: variant.name, automayt: `${item.item_number} ${item.description}` }); continue; }
    scope.push({ variant, item });
  }
  const stockById = await availability(scope.map((s) => s.item));

  const changes = []; const unstocked = []; let missing = 0; let toZero = 0;
  for (const { variant, item } of scope) {
    const locs = stockById.get(item.id);
    if (!locs) { missing++; continue; }
    const stock = own.ourStock(locs);
    const { writes, unstocked: u } = own.planVariant({ levels: variant.levels, stock });
    if (u.length) unstocked.push({ sku: variant.sku, name: variant.name, stock });
    if (!writes.length) continue;
    const main = writes.find((w) => w.locationId === own.LOC.sechelt);
    if (main && main.from > 0 && main.to === 0) toZero++;
    changes.push({ sku: variant.sku, name: variant.name, itemId: variant.itemId, stock, writes });
  }

  const halt = own.haltReason({ inScope: scope.length, toZero, maxZero: MAX_ZERO, itemsAgeH: hoursSince(itemsData.fetchedAt),
    snapshotAgeH: cs.at ? hoursSince(cs.at) : Infinity, availMissing: missing });

  let written = 0; const writeErrors = [];
  if (APPLY && !halt) {
    const qs = changes.flatMap((c) => c.writes.map((w) => ({ inventoryItemId: c.itemId, locationId: w.locationId, quantity: w.to })));
    for (let i = 0; i < qs.length; i += 250) {
      try {
        const r = await gql(`mutation($in: InventorySetQuantitiesInput!) { inventorySetQuantities(input: $in) { userErrors { field message } } }`,
          { in: { name: 'available', reason: 'correction', ignoreCompareQuantity: true, referenceDocumentUri: 'gid://yourfloors/OwnStockSync/automayt', quantities: qs.slice(i, i + 250) } });
        const ue = r.data.inventorySetQuantities.userErrors;
        if (ue.length) writeErrors.push(JSON.stringify(ue).slice(0, 400)); else written += qs.slice(i, i + 250).length;
      } catch (e) { writeErrors.push(e.message.slice(0, 400)); }
    }
  }

  const summary = { mode: APPLY ? (halt ? 'halted' : 'apply') : 'dry-run', variants: variants.length, inScope: scope.length, changedVariants: changes.length,
    levels: changes.reduce((t, c) => t + c.writes.length, 0), written, toZero, missing, unstocked: unstocked.length, halt, writeErrors: writeErrors.length,
    excluded: why, runtimeSec: Math.round((Date.now() - started) / 1000) };
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  const snap = path.join(SNAP_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(snap, JSON.stringify({ at: new Date().toISOString(), summary, changes, unstocked, nameMismatches, writeErrors }, null, 1));
  for (const f of fs.readdirSync(SNAP_DIR).filter((x) => x.endsWith('.json')).sort().slice(0, -60)) fs.unlinkSync(path.join(SNAP_DIR, f));
  audit.log({ action: 'own-stock-sync', ...summary, snapshot: path.basename(snap) });

  const name = (loc) => Object.keys(own.LOC).find((k) => own.LOC[k] === loc) || loc;
  console.log(JSON.stringify(summary, null, 1));
  for (const c of changes) console.log(`${c.sku} ${c.name.slice(0, 60)} | Automayt Sechelt ${c.stock.sechelt}, PR ${c.stock.powell} | ${c.writes.map((w) => `${name(w.locationId)} ${w.from}->${w.to}`).join(', ')}`);
  if (nameMismatches.length) console.log(`\nYF SKU and Automayt item disagree (left alone):\n${nameMismatches.map((x) => `  ${x.sku} ${x.name.slice(0, 55)}  <>  ${x.automayt.slice(0, 70)}`).join('\n')}`);
  if (unstocked.length) console.log(`\nAutomayt has stock, variant not stocked at that YF location (left alone): ${unstocked.map((u) => u.sku).join(' ')}`);

  if (APPLY && (halt || writeErrors.length)) {
    await notifyMac(`YourFloors own-stock sync ${halt ? 'stopped' : 'had write errors'}`,
      `${halt ? `Nothing was written: ${halt}.` : `${writeErrors.length} write batch(es) failed: ${writeErrors.join(' | ')}`}\n\n${summary.inScope} own-stock variants checked, ${summary.changedVariants} differ from Automayt.\nSnapshot on the Mini: ${snap}\nRe-run by hand: node scripts/trade/own-stock-sync.js --apply${halt && /go to 0/.test(halt) ? ' --max-zero <higher>' : ''}`);
  }
  if (halt || writeErrors.length) process.exitCode = 1;
}

main().catch(async (e) => {
  console.error('[own-stock]', e);
  audit.log({ action: 'own-stock-sync', error: e.message.slice(0, 500) });
  if (APPLY) await notifyMac('YourFloors own-stock sync failed', `${e.message}\n\nNothing (or only part) was written. Re-run: node scripts/trade/own-stock-sync.js --apply`);
  process.exit(1);
});
