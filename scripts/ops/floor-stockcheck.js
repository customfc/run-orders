#!/usr/bin/env node
// Floor stock check CLI (lib/floor-stockcheck.js). Shadow by default: reads Shopify + hello@, logs what it would send.
//   --live            acts (supplier emails, chases, emails to Mac)
//   --order=N         one order only
//   --status          prints the records
//   --adopt=N --conversation=<graph conversationId> [--asked=<iso>] [--subject=...]
//                     record a stock check already sent by hand for order N, so its reply is watched like any other
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const fsc = require('../../lib/floor-stockcheck');
const args = process.argv.slice(2);
const arg = (k) => (args.find((a) => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=');
(async () => {
  if (args.includes('--status')) {
    for (const r of Object.values(fsc.loadState().orders || {})) {
      console.log(`#${r.orderNumber}${r.done ? ` DONE (${r.doneWhy || ''})` : ''}`);
      for (const l of Object.values(r.legs || {})) console.log(`  ${l.vendorName}: asked ${l.askedAt}${l.chasedAt ? `, chased ${l.chasedAt}` : ''}${l.lastReplyAt ? `, replied ${l.lastReplyAt}` : ''}${l.quietMailedAt ? ', Mac told no answer' : ''}`);
    }
    return;
  }
  if (arg('adopt')) {
    const n = arg('adopt'); const conv = arg('conversation'); const asked = arg('asked') || new Date().toISOString();
    if (!conv) throw new Error('--conversation is required');
    const { graphql } = require('../../lib/shopify-graphql');
    const r = await graphql(`query($q:String!){ orders(first:1, query:$q){ nodes{ id shippingAddress{city provinceCode} lineItems(first:50){ nodes{ title sku quantity unfulfilledQuantity vendor variantTitle product{productType} } } } } }`, { q: `name:#${n}` });
    const o = (r.data || r).orders.nodes[0];
    if (!o) throw new Error(`order ${n} not in Shopify`);
    const lines = o.lineItems.nodes.map((li) => ({ title: li.title, sku: li.sku, qty: li.unfulfilledQuantity ?? li.quantity, vendor: li.vendor, variant: li.variantTitle, productType: li.product?.productType || '' }));
    const { bySupplier } = fsc.groupFlooring(lines);
    const state = fsc.loadState(); state.orders = state.orders || {};
    const rec = state.orders[n] || { orderNumber: n, gid: o.id, dest: o.shippingAddress ? `${o.shippingAddress.city}, ${o.shippingAddress.provinceCode}` : null, createdAt: new Date().toISOString(), legs: {} };
    for (const { vendor, lines: ls } of Object.values(bySupplier)) {
      rec.legs[vendor.key] = { vendorKey: vendor.key, vendorName: vendor.name, to: vendor.to, cc: vendor.cc, lines: ls, subject: arg('subject') || '(sent by hand)',
        askedAt: asked, conversationId: conv, tagged: false, seenIds: [] };
      console.log(`#${n}: adopted the ${vendor.name} stock check sent ${asked}`);
    }
    state.orders[n] = rec; fsc.saveState(state);
    return;
  }
  await fsc.tick({ live: args.includes('--live'), only: arg('order') || undefined });
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
