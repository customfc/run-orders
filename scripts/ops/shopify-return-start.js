#!/usr/bin/env node
/**
 * File a Shopify return request for a customer who asked by email (lib/shopify-return-start.js). Called by the
 * hello@ ticket desk (yourfloors-cs lib/autoreturn.js); prints ONE JSON line.
 *
 *   node scripts/ops/shopify-return-start.js --email a@b.c [--order 1486]
 *        the order and its returnable lines, numbered (read-only)
 *   ... --lines 1:1[,2:3]        line number:quantity (or fulfillmentLineItemId:quantity), plus what the
 *                                return watcher will decide (read-only)
 *   ... --lines 1:1 --commit [--note "customer's words"]
 *                                files the REQUESTED return; shopify-returns' 30-minute watcher does the rest
 *
 * Runs on the Mini (live pickup-state, ops-state). The watcher's own flag (SHOPIFY_RETURNS_LIVE) decides whether
 * anything after the request happens for real.
 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });
const rs = require('../../lib/shopify-return-start');
const sr = require('../../lib/shopify-returns');

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); if (i >= 0) return process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true; const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
const out = (o) => { console.log(JSON.stringify(o)); };

(async () => {
  const email = arg('email');
  const orders = arg('order') && arg('order') !== true ? String(arg('order')).split(',').map((s) => s.trim()).filter(Boolean) : [];
  const commit = arg('commit') === true;
  const note = arg('note') && arg('note') !== true ? String(arg('note')) : '';
  const lineArg = arg('lines') && arg('lines') !== true ? String(arg('lines')) : null;
  if (!email || email === true) throw new Error('--email is required');
  if (commit && !lineArg) throw new Error('--commit needs --lines');

  const io = sr.createIo();
  const lk = await rs.look(io.gql, { email, orders });
  const base = { ok: lk.ok, holds: lk.holds || [], order: lk.order ? { name: lk.order.name, email: lk.order.email, firstName: lk.order.firstName } : null,
    lines: (lk.lines || []).map((l) => ({ line: l.i, fulfillmentLineItemId: l.fulfillmentLineItemId, sku: l.sku, name: l.name, qty: l.qty })),
    existing: lk.existing || null };
  if (!lineArg) return out(base);
  if (!lk.ok) return out({ ...base, committed: false });

  const picks = /^\d+:\d+(,\d+:\d+)*$/.test(lineArg)
    ? lineArg.split(',').map((p) => { const [line, quantity] = p.split(':'); return { line: Number(line), quantity: Number(quantity) }; })
    : lineArg;
  const pv = await rs.preview(lk, picks, { io, note });
  if (!commit) return out({ ...base, preview: pv, committed: false });
  if (pv.action === 'skip') return out({ ...base, preview: pv, committed: false, holds: [`the return watcher would skip it: ${pv.why}`] });

  const filed = await rs.file(io.gql, lk, picks, { note });
  try { require('../../lib/audit').log({ action: 'shopify-return-start', order: lk.order.name, returnName: filed.returnName, items: filed.items, expected: pv.action, why: pv.why }); } catch { /* audit is best effort */ }
  out({ ...base, preview: pv, committed: true, filed, watcherLive: sr.live() });
})().catch((e) => { out({ ok: false, error: e.message }); process.exitCode = 1; });
