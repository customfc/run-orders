#!/usr/bin/env node
/**
 * Supplier stock sync: a stock count Unifloor writes in any email to hello@yourfloors.ca goes on the shop (rules: lib/supplier-stock.js).
 *
 *   node scripts/trade/supplier-stock-sync.js                      dry run: reads the mail, prints what it would do, writes nothing
 *   node scripts/trade/supplier-stock-sync.js --apply              also writes Shopify stock and remembers what it read
 *   ... --since 2026-09-01                                         look further back (dry run only)
 *
 * Runs from the Mini's crontab every 30 minutes. Silent when there is nothing to do. Mac gets one email per message,
 * only when the supplier says something still for sale is out or discontinued, or a count was given but can't be placed.
 * Reads: hello@ (Graph), Shopify, Claude. Writes: Shopify inventory only, plus its own state and the audit log.
 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });
const fs = require('fs');
const S = require('../../lib/supplier-stock');

const APPLY = process.argv.includes('--apply');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const STATE_FILE = process.env.SUPPLIER_STOCK_STATE || path.join(ROOT, 'data', 'supplier-stock.json');
const START = '2026-12-29T20:00:00Z'; // just after the Limestone count, which was set by hand on 2026-12-30
const MODEL = 'claude-opus-5-6';
const MAX_READS = 20; // per run

const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return { seen: {}, confirmed: {} }; throw e; } };
function saveState(st) { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(st, null, 1)); fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE); }

async function supplierProducts(gql, supplier) {
  const out = []; let after = null;
  do {
    const r = await gql(`query($q:String!,$a:String){ products(first:60, after:$a, query:$q){ pageInfo{ hasNextPage endCursor } nodes{ id title handle status
      sqft: metafield(namespace:"my_fields", key:"sq_ft_per_carton"){ value } size: metafield(namespace:"custom", key:"size"){ value }
      variants(first:5){ nodes{ sku inventoryItem{ id inventoryLevels(first:12){ nodes{ location{ id name } quantities(names:["available"]){ quantity } } } } } } } } }`,
    { q: `(${supplier.vendors.map((v) => `vendor:"${v}"`).join(' OR ')}) AND (status:active OR status:draft)`, a: after });
    const page = r.data.products;
    for (const p of page.nodes) for (const v of p.variants.nodes) {
      if (!v.sku) continue;
      out.push({ sku: v.sku.trim(), title: p.title, handle: p.handle, status: p.status, size: p.size?.value || '', sqftPerBox: Number(p.sqft?.value) || null, itemId: v.inventoryItem.id,
        levels: v.inventoryItem.inventoryLevels.nodes.map((l) => ({ location: l.location.name, locationId: l.location.id, available: l.quantities[0]?.quantity ?? 0 })) });
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return out;
}

async function mail(g, since) {
  const get = async (p) => (await g.graphFetch(p)).json();
  const sel = '$select=id,subject,from,receivedDateTime,conversationId,body,isDraft';
  const shape = (m) => ({ id: m.id, subject: m.subject || '', from: (m.from?.emailAddress?.address || '').toLowerCase(), at: m.receivedDateTime, conversationId: m.conversationId, text: g.bodyText(m.body), draft: m.isDraft });
  const found = []; let next = `/me/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}&$orderby=${encodeURIComponent('receivedDateTime asc')}&$top=50&${sel}`;
  for (let i = 0; i < 40 && next; i++) {
    const r = await get(next);
    for (const m of r.value || []) if (!m.isDraft && S.supplierFrom(m.from?.emailAddress?.address)) found.push(shape(m));
    next = r['@odata.nextLink'] ? r['@odata.nextLink'].replace('https://graph.microsoft.com/v1.0', '') : null;
  }
  if (next) throw new Error(`more than 2000 emails since ${since}: use a later --since`); // never skip the newest ones quietly
  const thread = async (m) => ((await get(`/me/messages?$filter=${encodeURIComponent(`conversationId eq '${m.conversationId}'`)}&$top=50&${sel}`)).value || [])
    .map(shape).filter((x) => !x.draft && x.id !== m.id && x.at < m.at).sort((a, b) => a.at.localeCompare(b.at));
  return { found, thread };
}

async function read(anthropic, content) {
  const messages = [{ role: 'user', content }];
  for (let turn = 0; turn < 3; turn++) {
    const res = await anthropic.messages.create({ model: MODEL, max_tokens: 4000, system: S.READ, tools: [S.READ_TOOL], messages });
    const use = res.content.find((b) => b.type === 'tool_use' && b.name === 'submit_stock');
    if (use) return use.input;
    if (res.stop_reason === 'refusal') return null;
    messages.push({ role: 'assistant', content: res.content }, { role: 'user', content: 'Call submit_stock now.' });
  }
  return null;
}

async function main() {
  const since = arg('--since');
  if (APPLY && since) throw new Error('--since is for dry runs only');
  const { graphql: gql } = require('../../lib/shopify-graphql');
  const audit = require('../../lib/audit');
  const g = require('../../lib/sample-desk').graph();
  const Anthropic = require('@anthropic-ai/sdk'); const anthropic = new Anthropic();
  const st = loadState(); st.seen = st.seen || {}; st.confirmed = st.confirmed || {};

  // Look back 3 days every run (late mail), never before START; `seen` keeps each message to one read.
  const from = since ? new Date(since).toISOString() : new Date(Math.max(Date.parse(START), Date.now() - 3 * 864e5)).toISOString();
  const { found, thread } = await mail(g, from.replace(/\.\d+Z$/, 'Z'));
  const fresh = found.filter((m) => since || !st.seen[m.id]).slice(0, since ? 60 : MAX_READS);
  if (!fresh.length) return;

  const catalogue = {}; let failed = 0;
  for (const m of fresh) {
    try {
      const supplier = S.supplierFrom(m.from); const text = S.newText(m.text);
      const done = (what) => { if (APPLY) { st.seen[m.id] = { at: m.at, what }; saveState(st); } };
      if (!S.mightBeStock(text)) { done('nothing about stock'); continue; }
      const products = catalogue[supplier.key] = catalogue[supplier.key] || await supplierProducts(gql, supplier);
      const reading = await read(anthropic, S.readContext({ message: m, text, earlier: await thread(m), products }));
      if (!reading) throw new Error('no reading came back');
      console.log(`\n${m.at} ${m.from} | ${m.subject}`);
      const bySku = new Map(products.map((p) => [p.sku.toUpperCase(), p]));
      const tell = []; const did = [];

      const groups = {};
      for (const c of reading.counts || []) {
        const product = bySku.get(String(c.sku).trim().toUpperCase());
        const v = reading.confident ? S.judgeCount(c, { text, product }) : { ok: false, why: 'the reader was not sure' };
        console.log(`  count ${c.sku} ${c.quantity} ${c.unit} (${c.kind}, ${c.warehouse}) "${c.quote}" -> ${v.ok ? `${v.boxes} boxes, ${v.warehouse}` : v.why}`);
        if (v.ok) (groups[product.sku] = groups[product.sku] || { product, accepted: [], quote: c.quote }).accepted.push(v);
        else if (c.kind === 'total' && !/not on sale/.test(v.why)) tell.push(`They gave a count I couldn't place: "${c.quote}" (${v.why}).`);
      }
      for (const { product, accepted, quote } of Object.values(groups)) {
        if (S.conflicting(accepted)) { tell.push(`Two different counts for ${product.title}: ${accepted.map((a) => a.boxes).join(' and ')} boxes. Nothing changed.`); continue; }
        const { writes, missing } = S.planWrites(accepted, product.levels);
        for (const w of writes) console.log(`  ${APPLY ? 'SET' : 'would set'} ${product.sku} ${product.title}: ${w.location} ${w.from} -> ${w.to}`);
        if (missing.length) tell.push(`${product.title} isn't stocked at ${missing.join(', ')} on the shop, so that count wasn't set.`);
        if (!APPLY) continue;
        if (writes.length) {
          const r = await gql(`mutation($in:InventorySetQuantitiesInput!){ inventorySetQuantities(input:$in){ userErrors{ field message } } }`, { in: { name: 'available', reason: 'correction',
            referenceDocumentUri: `gid://yourfloors/SupplierStock/${supplier.key}`, quantities: writes.map((w) => ({ inventoryItemId: product.itemId, locationId: w.locationId, quantity: w.to, compareQuantity: w.from })) } });
          const errors = r.data.inventorySetQuantities.userErrors; if (errors.length) throw new Error(`Shopify: ${JSON.stringify(errors).slice(0, 300)}`);
          for (const w of writes) product.levels.find((l) => l.locationId === w.locationId).available = w.to;
        }
        const boxes = accepted.reduce((t, a) => t + a.boxes, 0);
        st.confirmed[product.sku] = { sku: product.sku, title: product.title, handle: product.handle, supplier: supplier.key, boxes, sqft: product.sqftPerBox ? Math.round(boxes * product.sqftPerBox) : null, saidAt: m.at, saidBy: m.from, quote, setAt: new Date().toISOString() };
        audit.log({ action: 'supplier-stock-set', supplier: supplier.key, sku: product.sku, writes: writes.map((w) => ({ location: w.location, from: w.from, to: w.to })), quote, said: `${m.from} ${m.at}` });
        did.push(product.sku);
      }

      const out = (reading.out || []).map((o) => ({ ...o, product: bySku.get(String(o.sku).trim().toUpperCase()) }))
        .filter((o) => o.product && o.product.status === 'ACTIVE' && o.quote && S.saidIt(text, o.quote));
      for (const o of out) console.log(`  OUT ${o.sku} ${o.product.title}${o.discontinued ? ' (discontinued)' : ''}${o.eta ? ` back ${o.eta}` : ''} "${o.quote}"`);
      if (out.length) tell.push(`They say ${out.length === 1 ? 'this is' : 'these are'} out, and ${out.length === 1 ? "it's" : "they're"} still for sale on the shop:\n${out.map((o) => `  ${o.product.title} (${o.product.sku})${o.discontinued ? ', discontinued' : ''}${o.eta ? `, back ${o.eta}` : ''}`).join('\n')}\nI haven't changed them. Taking them off sale means setting them to draft.`);

      if (tell.length && APPLY) {
        await require('../../lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', fromName: 'YourFloors ops', subject: `${supplier.name} stock: ${out.length ? `${out.length} still for sale but out` : 'a count needs a look'}`,
          text: `${tell.join('\n\n')}\n\nWhat ${m.from} wrote (${m.subject}):\n${text.slice(0, 1200)}` });
      } else if (tell.length) console.log(`  would email Mac:\n    ${tell.join('\n').replace(/\n/g, '\n    ')}`);
      done(did.length ? `set ${did.join(', ')}` : tell.length ? 'told Mac' : 'no change');
    } catch (e) {
      failed++; console.error(`${new Date().toISOString()} ${m.subject}: ${e.message}`);
      if (APPLY) { // tried again next run; Mac hears once if one message fails 4 times
        st.failing = st.failing || {}; const n = st.failing[m.id] = (st.failing[m.id] || 0) + 1; saveState(st);
        audit.log({ action: 'supplier-stock-error', subject: m.subject, error: String(e.message).slice(0, 400), tries: n });
        if (n === 4) await require('../../lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', fromName: 'YourFloors ops', subject: 'Supplier stock: one email keeps failing', text: `"${m.subject}" from ${m.from} has failed 4 times: ${e.message}\n\nThe shop's stock was not changed from it.` }).catch(() => {});
      }
    }
  }
  if (failed) process.exitCode = 1;
}

if (require.main === module) main().then(() => process.exit(process.exitCode || 0), (e) => { console.error(new Date().toISOString(), 'ERR', e.message); process.exit(1); });
