#!/usr/bin/env node

require('dotenv').config();

const express = require('express');
const path = require('path');
const audit = require('./lib/audit');
const { runOrders } = require('./scripts/shipstation/run-orders');
const { scanShippedLabels, bookPickupForBucket } = require('./lib/pickups');
const { fetchShopifyOrder } = require('./lib/shopify-sf');
const { findMostRecentAmazonSO } = require('./lib/amazon-po');
// SO/PO writes go through the ERP_BACKEND switch (Salesforce by default).
const { createShopifySoPo, createAmazonPOs } = require('./lib/erp-backend');
const sfLib = require('./lib/salesforce');
const { scanStaleShipments } = require('./lib/stale-tracker');
const { runPipeline, PHASES: PIPELINE_PHASES } = require('./lib/pipeline');
const opsState = require('./lib/ops-state');
const telegram = require('./lib/telegram');
const heldRebuys = require('./lib/held-rebuys');
const largeReleases = require('./lib/large-order-releases');
const { createGhostPickup, trackOrphanGhost, processPendingVoids, loadPending: loadPendingVoids, ghostStatus, reconcileGhostLedger } = require('./lib/ghost-pickup');
const fsRaw = require('fs');
const httpsRaw = require('https');
const cryptoRaw = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
// Audit line for every tap-link page opened and button pressed (lib/tap-log.js).
app.use(require('./lib/tap-log').middleware(audit.log));

const PORT = process.env.PORT || 3456;

// Track active SSE connections so we don't run two at once
let runOrdersActive = false;
let pipelineActive = false;

// ── Run Orders (SSE stream) ─────────────────────────────────────────────────

app.get('/api/run-orders/stream', (req, res) => {
  if (runOrdersActive) {
    res.status(409).json({ error: 'Run-orders is already in progress' });
    return;
  }
  runOrdersActive = true;

  const dryRun = req.query.dryRun === 'true';

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('status', { message: `Starting run-orders (${dryRun ? 'dry run' : 'staging'})...` });

  runOrders({
    dryRun,
    onProgress: (ev) => send('progress', ev),
  }).then((result) => {
    audit.log({
      action: 'run-orders',
      dryRun,
      success: result.errors.length === 0,
      summary: result.summary,
      assignmentCount: result.assignments.length,
      manualReviewCount: result.manualReview.length,
      errorCount: result.errors.length,
    });
    send('complete', result);
    res.end();
  }).catch((err) => {
    audit.log({
      action: 'run-orders',
      dryRun,
      success: false,
      error: err.message,
    });
    send('error', { error: err.message });
    res.end();
  }).finally(() => {
    runOrdersActive = false;
  });

  req.on('close', () => {
    runOrdersActive = false;
  });
});

// ── Single Order Retry ───────────────────────────────────────────────────────

app.get('/api/run-orders/single', (req, res) => {
  const orderNumber = req.query.orderNumber;
  const dryRun = req.query.dryRun === 'true';
  if (!orderNumber) {
    res.status(400).json({ error: 'orderNumber is required' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('status', { message: `Processing single order ${orderNumber} (${dryRun ? 'dry run' : 'staging'})...` });

  runOrders({
    dryRun,
    filterOrderNumber: orderNumber,
    onProgress: (ev) => send('progress', ev),
  }).then((result) => {
    audit.log({
      action: 'run-orders-single',
      orderNumber,
      dryRun,
      success: result.errors.length === 0,
      assignmentCount: result.assignments.length,
    });
    send('complete', result);
    res.end();
  }).catch((err) => {
    send('error', { error: err.message });
    res.end();
  });
});

// ── Shopify OAuth handler (one-time use to mint a fresh shpat_ token) ────────

const SHOPIFY_OAUTH_SCOPES = 'read_orders,read_customers,read_products,read_inventory,read_draft_orders,write_orders';
let pendingOAuthState = null;

function writeEnvVar(key, value) {
  const envPath = path.join(__dirname, '.env');
  let lines = [];
  try { lines = fsRaw.readFileSync(envPath, 'utf8').split('\n'); } catch {}
  const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
  const newLine = `${key}=${value}`;
  if (idx >= 0) lines[idx] = newLine;
  else lines.push(newLine);
  fsRaw.writeFileSync(envPath, lines.join('\n'));
  process.env[key] = value;
}

app.get('/oauth/shopify/start', (req, res) => {
  const store = process.env.SHOPIFY_STORE;
  const clientId = process.env.SHOPIFY_CLIENT_ID;
  if (!store || !clientId) {
    return res.status(500).send('SHOPIFY_STORE or SHOPIFY_CLIENT_ID not set in .env');
  }
  pendingOAuthState = cryptoRaw.randomBytes(16).toString('hex');
  const redirectUri = `http://localhost:${PORT}/oauth/shopify/callback`;
  const url = `https://${store}/admin/oauth/authorize?client_id=${clientId}&scope=${encodeURIComponent(SHOPIFY_OAUTH_SCOPES)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${pendingOAuthState}`;
  res.redirect(url);
});

app.get('/oauth/shopify/callback', (req, res) => {
  const { code, state, shop } = req.query;
  if (!pendingOAuthState || state !== pendingOAuthState) {
    return res.status(400).send('OAuth state mismatch — start flow again at /oauth/shopify/start');
  }
  pendingOAuthState = null;
  if (!code) return res.status(400).send('Missing code in callback');

  const store = shop || process.env.SHOPIFY_STORE;
  const body = JSON.stringify({
    client_id: process.env.SHOPIFY_CLIENT_ID,
    client_secret: process.env.SHOPIFY_CLIENT_SECRET,
    code,
  });

  const exchangeReq = httpsRaw.request({
    hostname: store,
    path: '/admin/oauth/access_token',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, (r) => {
    let d = '';
    r.on('data', (c) => { d += c; });
    r.on('end', () => {
      try {
        const parsed = JSON.parse(d);
        if (!parsed.access_token) return res.status(500).send(`<pre>OAuth exchange failed:\n${d}</pre>`);
        writeEnvVar('SHOPIFY_ACCESS_TOKEN', parsed.access_token);
        writeEnvVar('SHOPIFY_STORE', store);
        telegram.notify('ok', 'Shopify OAuth complete', `Token saved. Scopes: ${parsed.scope || SHOPIFY_OAUTH_SCOPES}`).catch(() => {});
        audit.log({ action: 'shopify-oauth', success: true, scope: parsed.scope });
        res.send(`<html><body style="font-family:sans-serif;padding:40px"><h1>✅ Shopify token saved</h1><p>Scopes: ${parsed.scope || ''}<br>Store: ${store}</p><p>You can close this tab. The new token is live (no restart needed).</p><p><a href="/api/shopify/order/1242">→ Test by fetching order #1242</a></p></body></html>`);
      } catch (err) {
        res.status(500).send(`<pre>OAuth parse error: ${err.message}\nResponse: ${d}</pre>`);
      }
    });
  });
  exchangeReq.on('error', (err) => res.status(500).send('Exchange request error: ' + err.message));
  exchangeReq.write(body);
  exchangeReq.end();
});

// ── Pipeline Orchestrator ────────────────────────────────────────────────────

app.post('/api/pipeline/run', (req, res) => {
  if (pipelineActive) {
    res.status(409).json({ error: 'Pipeline is already running' });
    telegram.notify('attn', 'Pipeline collision', `Attempt rejected while another run is in progress.`).catch(() => {});
    return;
  }
  pipelineActive = true;

  const { phases, dryRun } = req.body || {};
  const source = req.get('X-Pipeline-Source') || 'api';

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('status', { message: `Starting pipeline (${source})...` });

  runPipeline({
    phases: Array.isArray(phases) && phases.length ? phases : undefined,
    dryRun: !!dryRun,
    source,
    onProgress: (ev) => send('progress', ev),
  }).then((result) => {
    send('complete', result);
    res.end();
  }).catch((err) => {
    send('error', { error: err.message });
    telegram.notify('halt', 'Pipeline exception', err.message).catch(() => {});
    res.end();
  }).finally(() => { pipelineActive = false; });

  req.on('close', () => { pipelineActive = false; });
});

app.post('/api/pipeline/run-phase', async (req, res) => {
  if (pipelineActive) return res.status(409).json({ error: 'Pipeline is already running' });
  const { phase } = req.body || {};
  if (!PIPELINE_PHASES.includes(phase)) return res.status(400).json({ error: `phase must be one of: ${PIPELINE_PHASES.join(', ')}` });
  pipelineActive = true;
  try {
    const result = await runPipeline({ phases: [phase], source: req.get('X-Pipeline-Source') || 'api-phase' });
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally { pipelineActive = false; }
});

app.get('/api/pipeline/today', (req, res) => {
  const date = req.query.date || opsState.today();
  const state = opsState.load(date);
  res.json({ success: true, date, state, summary: opsState.summarize(state) });
});

// Per-label breakdown for a given date. Returns one row per label with
// order#, warehouse, carrier/service, labelCost, estimatedCost, Δ%, plus
// per-carrier and overall totals. Answers "why is today's avg label cost
// higher than usual."
app.get('/api/reports/labels', (req, res) => {
  const date = req.query.date || opsState.today();
  const state = opsState.load(date);
  const LOCATION_MAP = require(path.join(__dirname, 'scripts', 'shipstation', 'prosol-location-map.json'));
  const WHBY = {};
  for (const loc of Object.values(LOCATION_MAP)) {
    if (loc.shipstation_warehouse_id) WHBY[String(loc.shipstation_warehouse_id)] = loc;
  }
  const labels = Object.entries(state.phases.buy.labels || {}).map(([orderId, l]) => {
    const loc = l.warehouseId ? WHBY[String(l.warehouseId)] : null;
    const warehouseName = loc ? `${loc.city} (${loc.code})` : (l.warehouseId ? `Warehouse ${l.warehouseId}` : null);
    const deltaPct = (Number.isFinite(l.estimatedCost) && l.estimatedCost > 0 && Number.isFinite(l.labelCost))
      ? Number(((l.labelCost - l.estimatedCost) / l.estimatedCost * 100).toFixed(1))
      : null;
    return {
      orderId: Number(orderId),
      orderNumber: l.orderNumber,
      trackingNumber: l.trackingNumber,
      shipmentId: l.shipmentId,
      warehouseId: l.warehouseId,
      warehouseName,
      carrierCode: l.carrierCode,
      serviceCode: l.serviceCode,
      labelCost: Number.isFinite(l.labelCost) ? Number(l.labelCost) : null,
      estimatedCost: l.estimatedCost,
      deltaPct,
      costWarning: !!l.costWarning,
      at: l.at,
    };
  });
  const byCarrier = {};
  for (const l of labels) {
    const key = l.carrierCode || 'unknown';
    if (!byCarrier[key]) byCarrier[key] = { carrierCode: key, count: 0, totalCost: 0, totalEstimated: 0, costWarnings: 0 };
    byCarrier[key].count += 1;
    if (Number.isFinite(l.labelCost)) byCarrier[key].totalCost += l.labelCost;
    if (Number.isFinite(l.estimatedCost)) byCarrier[key].totalEstimated += l.estimatedCost;
    if (l.costWarning) byCarrier[key].costWarnings += 1;
  }
  const carriers = Object.values(byCarrier).map((c) => ({
    ...c,
    totalCost: Number(c.totalCost.toFixed(2)),
    totalEstimated: Number(c.totalEstimated.toFixed(2)),
    avgCost: c.count ? Number((c.totalCost / c.count).toFixed(2)) : null,
  })).sort((a, b) => b.totalCost - a.totalCost);
  const totalCost = labels.reduce((s, l) => s + (Number.isFinite(l.labelCost) ? l.labelCost : 0), 0);
  const totals = {
    labelCount: labels.length,
    totalCost: Number(totalCost.toFixed(2)),
    avgCost: labels.length ? Number((totalCost / labels.length).toFixed(2)) : null,
    costWarnings: labels.filter((l) => l.costWarning).length,
  };
  res.json({ success: true, date, totals, carriers, labels });
});

app.post('/api/pipeline/test-telegram', async (req, res) => {
  const sev = req.body?.severity || 'debug';
  const msg = req.body?.message || 'Ping from YourFloors ops';
  const r = await telegram.notify(sev, msg, 'This is a test message.');
  res.json(r);
});

// ── Buy Labels ───────────────────────────────────────────────────────────────

// Core single-order label buy. Shared by the dashboard endpoint and the /buy
// Telegram approve command. Returns a result object (never throws for expected
// failures). Does NOT route through phaseBuy, so it never re-trips the
// void→rebuy hold — that's intentional: this IS the approved-buy path.
async function buyLabelForOrder({ orderId, carrierCode, serviceCode, packageCode, weight, estimatedCost, internalNotes, orderNumber }) {
  if (!orderId || !carrierCode || !serviceCode) {
    return { success: false, error: 'orderId, carrierCode, serviceCode required' };
  }
  const { v1Request, getLabelUrl, ensureValidShipTo } = require('./lib/shipstation-v2');
  const { orderSource } = require('./scripts/shipstation/run-orders');

  // Pickup / local-delivery belt (lib/local-fulfillment.js), before anything can write to ShipStation: a Shopify
  // order picked up in Sechelt or Powell River, or delivered by CFC's truck, never gets a courier label here either.
  // Same lookup carries the refund guard: cancelled, refunded in full or emptied in Shopify means no label.
  // Fails closed when the order or its delivery method can't be read.
  {
    const { localVerdict } = require('./lib/local-fulfillment');
    const { isShopifyOrder } = require('./scripts/shipstation/run-orders');
    let verdict = null;
    try {
      const r = await v1Request('GET', `/orders/${encodeURIComponent(orderId)}`);
      if (r.status !== 200) throw new Error(`ShipStation GET /orders/${orderId} -> ${r.status}`);
      const ssOrder = JSON.parse(r.body);
      if (isShopifyOrder(ssOrder)) verdict = await localVerdict(ssOrder);
    } catch (e) {
      verdict = { action: 'hold', reason: `pickup check failed: ${e.message}` };
    }
    if (verdict && verdict.action !== 'ship') {
      audit.log({ action: 'buy-label', orderId, success: false, error: `local-fulfillment guard: ${verdict.reason}` });
      return { success: false, error: verdict.reason, code: ['CANCELLED', 'REFUNDED', 'REMOVED'].includes(verdict.kind) ? 'REFUNDED' : 'LOCAL_FULFILLMENT' };
    }
  }

  // Pre-buy address guard — without this a malformed CA province burns a UPS
  // rejection. ensureValidShipTo throws a structured BAD_ADDRESS_* error, and
  // also normalizes the order's stored dims cm→in so createlabelfororder (which
  // rates on stored dims, ignoring payload dims) doesn't over-charge.
  try {
    await ensureValidShipTo(orderId, orderNumber || `orderId=${orderId}`);
  } catch (e) {
    audit.log({ action: 'buy-label', orderId, success: false, error: `pre-buy guard: ${e.message}` });
    return { success: false, error: e.message, code: e.code || 'BAD_ADDRESS' };
  }

  const payload = {
    orderId,
    carrierCode,
    serviceCode,
    packageCode: packageCode || 'package',
    confirmation: 'none',
    shipDate: new Date().toISOString().slice(0, 10),
    weight: weight || { value: 1, units: 'pounds' },
  };

  const labelRes = await v1Request('POST', '/orders/createlabelfororder', payload);
  if (labelRes.status !== 200) {
    const errBody = labelRes.body.slice(0, 500);
    audit.log({ action: 'buy-label', orderId, success: false, error: `HTTP ${labelRes.status}: ${errBody}` });
    return { success: false, error: `ShipStation ${labelRes.status}: ${errBody}` };
  }

  const data = JSON.parse(labelRes.body);
  const shipmentId = data.shipmentId;
  const trackingNumber = data.trackingNumber;
  const labelCost = data.shipmentCost;

  let labelUrl = null;
  if (shipmentId) {
    try { labelUrl = await getLabelUrl(shipmentId); } catch {}
  }

  const costWarning = estimatedCost && labelCost > estimatedCost * 1.5;

  // Record into opsState so the email + pos phases pick this label up just like
  // a cron-driven buy. Best-effort: a failure here doesn't roll back the label.
  try {
    const orderRes = await v1Request('GET', `/orders/${orderId}`);
    if (orderRes.status === 200) {
      const order = JSON.parse(orderRes.body);
      const state = opsState.load(opsState.today());
      opsState.recordLabelBought(state, {
        orderId,
        orderNumber: order.orderNumber,
        source: orderSource(order),
        shipmentId,
        trackingNumber,
        labelCost,
        costWarning,
        carrierCode,
        serviceCode,
        estimatedCost,
        warehouseId: order.advancedOptions?.warehouseId || null,
        packages: [{
          shipmentId,
          trackingNumber,
          labelCost,
          weight: payload.weight,
          shape: null,
          items: (order.items || []).map((it) => ({ sku: it.sku, name: require('./lib/sample-item').itemDisplayName(it), quantity: it.quantity })),
        }],
        internalNotes: internalNotes || null,
      });
    }
  } catch (e) {
    console.error('[buy-label] opsState record failed (label still bought):', e.message);
    audit.log({ action: 'buy-label-opsstate-fail', orderId, error: e.message });
  }

  audit.log({ action: 'buy-label', orderId, success: true, shipmentId, trackingNumber, labelCost, estimatedCost, costWarning });
  return { success: true, shipmentId, trackingNumber, labelCost, labelUrl, costWarning };
}

app.post('/api/labels/buy', async (req, res) => {
  const { orderId, carrierCode, serviceCode, packageCode, weight, estimatedCost, internalNotes, orderNumber } = req.body;
  try {
    const r = await buyLabelForOrder({ orderId, carrierCode, serviceCode, packageCode, weight, estimatedCost, internalNotes, orderNumber });
    if (!r.success && r.error === 'orderId, carrierCode, serviceCode required') return res.status(400).json(r);
    res.json(r);
  } catch (err) {
    audit.log({ action: 'buy-label', orderId, success: false, error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── SKU resolver: one-tap approve for an Opus mapping proposal ──────────────
// The proposal email links here. GET only shows a confirm page (mail scanners
// pre-open links, so a GET must never change anything); the button POSTs.
// The token is an HMAC over sku + the exact proposed entry (lib/sku-resolver.js).

function skuApprovePage(title, body) {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:640px;margin:24px auto;padding:0 16px;color:#111}pre{background:#f4f4f5;padding:12px;border-radius:8px;white-space:pre-wrap;font-size:13px}button{font-size:17px;padding:12px 20px;border-radius:8px;border:0;background:#111;color:#fff}</style></head><body>${body(esc)}</body></html>`;
}

app.get('/sku-resolver/approve', (req, res) => {
  const skuResolver = require('./lib/sku-resolver');
  const { sku, t } = req.query;
  const rec = skuResolver.verifyApprove(String(sku || ''), String(t || ''));
  if (!rec) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This approve link is not valid or has expired.</h2>'));
  if (rec.status === 'applied') return res.send(skuApprovePage('Already applied', (e) => `<h2>SKU ${e(sku)} is already mapped.</h2>`));
  res.send(skuApprovePage(`Approve ${sku}`, (e) => `
<h2>Map SKU ${e(sku)}?</h2>
<p>Order ${e(rec.orders.join(', '))}: ${e(rec.itemName)}</p>
<p>${e(rec.proposal?.explanation)}</p>
<pre>${e(JSON.stringify(rec.entry, null, 2))}</pre>
<form method="post" action="/sku-resolver/approve">
<input type="hidden" name="sku" value="${e(sku)}"><input type="hidden" name="t" value="${e(t)}">
<button type="submit">Approve and map</button></form>`));
});

app.post('/sku-resolver/approve', express.urlencoded({ extended: false }), (req, res) => {
  const skuResolver = require('./lib/sku-resolver');
  const { liveAddMapping, resolveMappedEntry } = require('./scripts/shipstation/run-orders');
  const sku = String(req.body?.sku || '');
  const rec = skuResolver.verifyApprove(sku, String(req.body?.t || ''));
  if (!rec) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This approve link is not valid or has expired.</h2>'));
  if (resolveMappedEntry(sku)) {
    skuResolver.markApplied(sku, { by: 'approve-link (already mapped)' });
    return res.send(skuApprovePage('Already mapped', (e) => `<h2>SKU ${e(sku)} was already mapped. Nothing changed.</h2>`));
  }
  try {
    liveAddMapping(sku, rec.entry);
    skuResolver.markApplied(sku);
    audit.log({ action: 'sku-resolver-approved', sku, entry: rec.entry, orders: rec.orders });
    res.send(skuApprovePage('Mapped', (e) => `<h2>Mapped ${e(sku)}.</h2><p>Order ${e(rec.orders.join(', '))} ships on the next staging pass. The change is in sku-map.json on the Mini; it gets committed with the next deploy.</p>`));
  } catch (err) {
    audit.log({ action: 'sku-resolver-approve-failed', sku, error: err.message });
    res.status(500).send(skuApprovePage('Failed', (e) => `<h2>Mapping failed</h2><pre>${e(err.message)}</pre>`));
  }
});

// ── Discontinued desk taps (lib/discontinued.js) ─────────────────────────────
// Offer the swap / Refund / Ship the swap / Mark discontinued. GET shows exactly
// what will happen, including the customer email; only the button POSTs.
app.get('/discontinued/act', (req, res) => {
  const desk = require('./lib/discontinued');
  const o = String(req.query.o || '');
  const a = String(req.query.a || '');
  const t = String(req.query.t || '');
  const rec = desk.verifyAction(o, a, t);
  if (!rec) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid or has expired.</h2>'));
  const d = desk.describeAction(rec, a);
  const title = { offer: 'Offer the swap', refund: 'Refund', ship: 'Ship the swap', halt: 'Mark discontinued' }[a];
  if (d.blocked) return res.status(409).send(skuApprovePage(title, (e) => `<h2>${e(d.blocked)}</h2>`));
  res.send(skuApprovePage(`${title}: order ${rec.orderNumber}`, (e) => `
<h2>${e(title)}: order ${e(rec.orderNumber)}?</h2>
<p>${e(rec.itemName)} (SKU ${e(rec.sku)})${rec.substitute ? `<br>Substitute: ${e(rec.substitute.name)}` : ''}</p>
<ul>${d.steps.map((s) => `<li>${e(s)}</li>`).join('')}</ul>
${d.email ? `<p><b>${e(d.email.subject)}</b></p><pre>${e(d.email.text)}</pre>` : ''}
<form method="post" action="/discontinued/act">
<input type="hidden" name="o" value="${e(o)}"><input type="hidden" name="a" value="${e(a)}"><input type="hidden" name="t" value="${e(t)}">
<button type="submit">${e(title)}</button></form>`));
});

app.post('/discontinued/act', express.urlencoded({ extended: false }), async (req, res) => {
  const desk = require('./lib/discontinued');
  const o = String(req.body?.o || '');
  const a = String(req.body?.a || '');
  try {
    const r = await desk.act(o, a, String(req.body?.t || ''));
    if (!r.ok) return res.status(r.status || 400).send(skuApprovePage('Not done', (e) => `<h2>${e(r.message)}</h2>`));
    res.send(skuApprovePage('Done', (e) => `<h2>Done.</h2><ul>${r.done.map((s) => `<li>${e(s)}</li>`).join('')}</ul>`));
  } catch (err) {
    res.locals.tapError = err.message;
    audit.log({ action: 'discontinued-act-failed', orderNumber: o, tap: a, error: err.message });
    res.status(500).send(skuApprovePage('Failed', (e) => `<h2>That did not finish</h2><pre>${e(err.message)}</pre><p>Nothing after the failing step ran.</p>`));
  }
});

// ── Amazon returns one-tap approve (lib/amazon-returns-autopilot.js, docs/RETURNS.md) ──
// Mac's hold email links here. GET shows what will happen; POST marks it approved and kicks a run.
app.get('/returns/approve', (req, res) => {
  const ap = require('./lib/amazon-returns-autopilot');
  const order = String(req.query.order || '');
  const t = String(req.query.t || '');
  if (!ap.verifyApprove(order, t)) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This approve link is not valid.</h2>'));
  const e = ap.loadState().orders?.[order];
  if (!e) return res.status(404).send(skuApprovePage('Not found', (x) => `<h2>No return on file for ${x(order)}.</h2>`));
  if (e.stage !== 'held') return res.send(skuApprovePage('Nothing to approve', (x) => `<h2>${x(order)} is ${x(e.stage)}.</h2>`));
  if (e.manual || !e.decision) return res.send(skuApprovePage('Needs Seller Central', (x) => `<h2>${x(order)} can't be settled with a tap.</h2><p>${x(e.why)}</p>`));
  const what = e.decision === 'label'
    ? `Buy a ${ap.money(e.quote?.cents)} Purolator return label to ${e.quote?.branch || 'the branch'}, email it to the buyer, and refund ${ap.money(e.totalCents)} when Purolator scans it.`
    : `Refund ${ap.money(e.totalCents)} now and tell the buyer to keep it.`;
  res.send(skuApprovePage(`Approve ${order}`, (x) => `
<h2>Amazon return ${x(order)}</h2>
<p>${(e.items || []).map((i) => `${x(i.qty)}x ${x(i.name)}`).join('<br>')}</p>
<p>Held because: ${x(e.why)}</p>
<p><strong>${x(what)}</strong></p>
<form method="post" action="/returns/approve">
<input type="hidden" name="order" value="${x(order)}"><input type="hidden" name="t" value="${x(t)}">
<button type="submit">Approve</button></form>`));
});

app.post('/returns/approve', express.urlencoded({ extended: false }), (req, res) => {
  const ap = require('./lib/amazon-returns-autopilot');
  const order = String(req.body?.order || '');
  if (!ap.verifyApprove(order, String(req.body?.t || ''))) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This approve link is not valid.</h2>'));
  const cur = ap.loadState().orders?.[order];
  if (!cur || cur.stage !== 'held' || cur.manual || !cur.decision) return res.send(skuApprovePage('Nothing to approve', (x) => `<h2>${x(order)} is ${x(cur?.stage || 'not on file')}.</h2>`));
  try {
    const e = ap.approve(order);
    audit.log({ action: 'returns-approved', order, decision: e.decision, cents: e.totalCents });
    setImmediate(() => runReturnsAutopilot('approve-link'));
    res.send(skuApprovePage('Approved', (x) => `<h2>Approved ${x(order)}.</h2><p>It goes out within a few minutes. You'll get the usual returns email when it's done.</p>`));
  } catch (err) {
    res.locals.tapError = err.message;
    res.status(500).send(skuApprovePage('Failed', (x) => `<h2>Approve failed</h2><pre>${x(err.message)}</pre>`));
  }
});

// ── Amazon buyer messages: Mac's Send link (lib/amazon-inbox.js, docs/AMAZON-INBOX.md) ──
// GET shows the buyer's message, the facts and the draft in an editable box; POST sends it into the Amazon thread
// from hello@. The send runs as a child process so the yourfloors-cs mailbox login never loads into this server.
function runAmazonInboxCli(args) {
  return new Promise((resolve, reject) => {
    require('child_process').execFile(process.execPath, [path.join(__dirname, 'scripts', 'ops', 'amazon-inbox.js'), ...args],
      { cwd: __dirname, timeout: 15 * 60 * 1000, maxBuffer: 8e6 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).slice(-600))) : resolve(stdout)));
  });
}
app.get('/amazon-inbox/send', (req, res) => {
  const inbox = require('./lib/amazon-inbox');
  const k = String(req.query.k || ''), t = String(req.query.t || '');
  if (!inbox.verifySend(k, t)) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const e = inbox.loadState().messages?.[k];
  if (!e) return res.status(404).send(skuApprovePage('Not found', () => '<h2>Message not found.</h2>'));
  if (e.status === 'sent' || e.status === 'auto_sent') return res.send(skuApprovePage('Already sent', (x) => `<h2>${e.sentVia === 'seller_central' ? 'You already answered this in Seller Central,' : 'Already sent'} ${x(e.sentAt || '')}.</h2><pre>${x(e.reply)}</pre>`));
  res.send(skuApprovePage(`Reply ${e.orderId || ''}`, (x) => `
<h2>Amazon ${x(e.orderId || '')} ${x(e.name || '')}</h2>
<p><strong>They wrote:</strong> ${x(e.said)}</p>
${inbox.attachmentLine(e) ? `<p>${x(inbox.attachmentLine(e))}</p>` : ''}
<pre>${x(e.facts)}</pre>
${e.action ? (inbox.refundNeeded(e) ? `<p><strong>Do this first, Send does not do it:</strong> ${x(e.action)}</p>` : `<p><strong>Needs your OK:</strong> ${x(e.action)}</p>`) : ''}
<form method="post" action="/amazon-inbox/send">
<input type="hidden" name="k" value="${x(k)}"><input type="hidden" name="t" value="${x(t)}">
<textarea name="text" rows="12" style="width:100%;font:15px/1.4 -apple-system,system-ui,sans-serif">${x(e.reply)}</textarea>
${inbox.refundNeeded(e) || inbox.claimsRefund(e.reply) ? '<p><label><input type="checkbox" name="refund_done" value="1"> The refund is done (only needed if Amazon doesn\'t show it yet)</label></p>' : ''}
<p><button type="submit">Send to buyer</button></p></form>`));
});
app.post('/amazon-inbox/send', express.urlencoded({ extended: false }), async (req, res) => {
  const inbox = require('./lib/amazon-inbox');
  const k = String(req.body?.k || ''), t = String(req.body?.t || '');
  if (!inbox.verifySend(k, t)) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).send(skuApprovePage('Empty', () => '<h2>The reply is empty.</h2>'));
  try {
    await runAmazonInboxCli([`--send=${k}`, `--text-b64=${Buffer.from(text, 'utf8').toString('base64')}`, ...(req.body?.refund_done === '1' ? ['--refund-done'] : [])]);
    res.send(skuApprovePage('Sent', (x) => `<h2>Sent.</h2><pre>${x(text)}</pre>`));
  } catch (err) {
    res.locals.tapError = err.message;
    // checkRefund (lib/amazon-inbox.js): the reply says refunded but Amazon shows no refund. Nothing was sent.
    const notDone = /No (new )?refund on Amazon order/.test(err.message);
    res.status(notDone ? 409 : 500).send(skuApprovePage(notDone ? 'Refund first' : 'Failed', (x) => notDone
      ? `<h2>Not sent: no refund yet</h2><p>${x((err.message.match(/No (new )?refund on Amazon order[\s\S]*?and Send\./) || [err.message])[0])}</p><p><a href="javascript:history.back()">Back to the reply</a></p>`
      : `<h2>Send failed</h2><pre>${x(err.message)}</pre>`));
  }
});

// ── Prosol branch replies: Mac's Send link (lib/branch-replies.js, docs/BRANCH-REPLIES.md) ──
// GET shows the branch's words, the tied orders and the draft to Kaitlyn in an editable box; POST sends it into the
// branch's thread from hello@ (to Kaitlyn only, CC Mac), as a child process like the Amazon inbox.
function runBranchRepliesCli(args) {
  return new Promise((resolve, reject) => {
    require('child_process').execFile(process.execPath, [path.join(__dirname, 'scripts', 'ops', 'branch-replies.js'), ...args],
      { cwd: __dirname, timeout: 10 * 60 * 1000, maxBuffer: 8e6 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).slice(-600))) : resolve(stdout)));
  });
}
app.get('/branch-replies/send', (req, res) => {
  const br = require('./lib/branch-replies');
  const k = String(req.query.k || ''), t = String(req.query.t || '');
  if (!br.verifySend(k, t)) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const e = br.loadState().messages?.[k];
  if (!e || !e.graphId) return res.status(404).send(skuApprovePage('Not found', () => '<h2>Reply not found.</h2>'));
  if (e.status === 'sent') return res.send(skuApprovePage('Already sent', (x) => `<h2>Already sent ${x(e.sentAt || '')}.</h2><pre>${x(e.sentText || e.draft || '')}</pre>`));
  const card = br.cardText(e, null);
  res.send(skuApprovePage(`Reply to ${e.warehouse}`, (x) => `
<h2>${x(card.subject)}</h2>
<pre style="white-space:pre-wrap">${x(card.text.split('\nDraft to Kaitlyn')[0])}</pre>
${e.lastSendError ? `<p><strong>Last send failed:</strong> ${x(e.lastSendError)}</p>` : ''}
<form method="post" action="/branch-replies/send">
<input type="hidden" name="k" value="${x(k)}"><input type="hidden" name="t" value="${x(t)}">
<p>To Prosol (${x(require('./lib/prosol-desk').to())}) only, CC you, in this thread:</p>
<textarea name="text" rows="12" style="width:100%;font:15px/1.4 -apple-system,system-ui,sans-serif">${x(e.draft || '')}</textarea>
<p><button type="submit">Send to Prosol</button></p></form>`));
});
app.post('/branch-replies/send', express.urlencoded({ extended: false }), async (req, res) => {
  const br = require('./lib/branch-replies');
  const k = String(req.body?.k || ''), t = String(req.body?.t || '');
  if (!br.verifySend(k, t)) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).send(skuApprovePage('Empty', () => '<h2>The reply is empty.</h2>'));
  try {
    await runBranchRepliesCli([`--send=${k}`, `--text-b64=${Buffer.from(text, 'utf8').toString('base64')}`]);
    res.send(skuApprovePage('Sent', (x) => `<h2>Sent to Prosol.</h2><pre>${x(text)}</pre>`));
  } catch (err) {
    res.locals.tapError = err.message;
    res.status(500).send(skuApprovePage('Failed', (x) => `<h2>Send failed</h2><pre>${x(err.message)}</pre>`));
  }
});

// ── ProZone one-tap approve (lib/trade-applications.js, lib/trade-accounts.js) ──
// The YourFloors CS agent on this Mini hands each ProZone application in (loopback only); Mac gets an email with a
// signed Review link; the page shows the applicant and the welcome email; Approve turns their pricing on and sends it.
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

app.post('/api/prozone/applications', async (req, res) => {
  if (!isLoopback(req)) return res.status(403).json({ error: 'loopback only' });
  const apps = require('./lib/trade-applications');
  try {
    const app0 = apps.parseApplication(req.body?.text, req.body?.replyTo || null);
    if (!app0.email) return res.status(400).json({ error: 'no applicant email' });
    const verify = await require('./lib/trade-verify').verifyBusiness(app0);
    const { rec, isNew } = apps.recordApplication({ ...app0, verify, raw: String(req.body?.text || '').slice(0, 4000) });
    audit.log({ action: 'prozone-application', id: rec.id, email: app0.email, business: app0.business, isNew });
    // Tell Meta an application happened, so a campaign can be bid toward applications instead of cheap clicks.
    // Only the first one per applicant: a repeat form fill is the same person, not a second lead. The event id is
    // the application id, so a retry deduplicates. Never let this hold up the record or Mac's email.
    if (isNew) {
      const capi = require('./lib/meta-capi');
      const r = await capi.sendEvents(capi.prozoneLead(rec.app, { id: rec.id }));
      audit.log({ action: 'prozone-lead-event', id: rec.id, sent: r.sent, reason: r.reason || null });
      // Carried into Mac's approval email so a quietly broken pixel (an expired token, say) shows up on the next
      // application instead of weeks later. Applications are rare: this is never noise.
      rec.leadEvent = r;
      apps.setStatus(rec.id, { leadEvent: r });
    }
    if (rec.status === 'pending' && isNew) {
      const { subject, html } = apps.macEmail(rec);
      await require('./lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject, html });
      apps.setStatus(rec.id, { notifiedAt: new Date().toISOString() });
    }
    res.json({ ok: true, id: rec.id, status: rec.status, isNew });
  } catch (err) {
    audit.log({ action: 'prozone-application-failed', error: err.message });
    res.status(500).json({ error: err.message });
  }
});

function proZoneRec(req) {
  const apps = require('./lib/trade-applications');
  const id = String(req.query?.id || req.body?.id || '');
  const t = String(req.query?.t || req.body?.t || '');
  if (!apps.verify(id, t)) return null;
  const rec = apps.loadState().apps[id];
  return rec ? { rec, id, t } : null;
}

app.get('/prozone/approve', (req, res) => {
  const apps = require('./lib/trade-applications');
  const hit = proZoneRec(req);
  if (!hit) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const { rec, id, t } = hit;
  if (rec.status !== 'pending') {
    return res.send(skuApprovePage(`Already ${rec.status}`, (e) => `<h2>${e(rec.app.business || rec.app.email)} is already ${e(rec.status)}.</h2>${rec.result?.code ? `<p>Client code ${e(rec.result.code)}.</p>` : ''}`));
  }
  const w = apps.welcomeEmail(rec.app, { code: '(their code)' });
  const deal = rec.app.national ? '20% on accessories, trims included (national)' : '20%/25% on accessories, trims included (Coast)';
  res.send(skuApprovePage(`Approve ${rec.app.business || rec.app.email} (ProZone ${apps.programName(rec.app)})`, (e) => `
<h2>Approve ${e(rec.app.business || rec.app.name)} for ProZone ${e(apps.programName(rec.app))}?</h2>
${apps.detailsHtml(rec.app)}
<p>Approve turns on ${e(deal)} for ${e(rec.app.email)}, makes their client code, and sends them this email from hello@yourfloors.ca:</p>
<pre>${e(w.text)}</pre>
${rec.app.verify?.level === 'invalid' ? '<p><b>Approve is off: the GST/HST number is not a real CRA number.</b></p>' : `<form method="post" action="/prozone/approve"><input type="hidden" name="id" value="${e(id)}"><input type="hidden" name="t" value="${e(t)}"><button type="submit">Approve and send</button></form>`}
<form method="post" action="/prozone/decline" style="margin-top:16px"><input type="hidden" name="id" value="${e(id)}"><input type="hidden" name="t" value="${e(t)}"><button type="submit" style="background:#fff;color:#111;border:1px solid #ccc">Decline (no email sent)</button></form>`));
});

app.post('/prozone/approve', express.urlencoded({ extended: false }), async (req, res) => {
  const apps = require('./lib/trade-applications');
  const { approveAccount } = require('./lib/trade-accounts');
  const hit = proZoneRec(req);
  if (!hit) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const { rec } = hit;
  if (rec.status === 'approved') return res.send(skuApprovePage('Already approved', (e) => `<h2>Already approved.</h2><p>Client code ${e(rec.result?.code)}.</p>`));
  if (rec.app.verify?.level === 'invalid') return res.status(409).send(skuApprovePage('Not approved', (e) => `<h2>Not approved: the GST/HST number isn't a real CRA number.</h2><p>${e(rec.app.verify.summary)}</p>`));
  let result;
  try {
    result = await approveAccount({ ...rec.app, business: rec.app.business || rec.app.name || rec.app.email });
    apps.setStatus(rec.id, { status: 'approved', approvedAt: new Date().toISOString(), result });
    audit.log({ action: 'prozone-approved', id: rec.id, email: rec.app.email, result });
  } catch (err) {
    audit.log({ action: 'prozone-approve-failed', id: rec.id, error: err.message });
    return res.status(500).send(skuApprovePage('Failed', (e) => `<h2>Approve failed. Nothing was emailed.</h2><pre>${e(err.message)}</pre>`));
  }
  try {
    const w = apps.welcomeEmail(rec.app, result);
    await require('./lib/emailer').sendEmail({ to: rec.app.email, subject: w.subject, html: w.html, text: w.text });
    apps.setStatus(rec.id, { welcomedAt: new Date().toISOString() });
    audit.log({ action: 'prozone-welcome-sent', id: rec.id, email: rec.app.email });
    res.send(skuApprovePage('Approved', (e) => `<h2>${e(rec.app.business || rec.app.email)} is approved.</h2><p>Pricing is on for ${e(rec.app.email)}. Client code ${e(result.code)}. Welcome email sent.</p>`));
  } catch (err) {
    audit.log({ action: 'prozone-welcome-failed', id: rec.id, error: err.message });
    res.status(500).send(skuApprovePage('Approved, email failed', (e) => `<h2>Approved, but the welcome email failed.</h2><p>Pricing is on. Email error:</p><pre>${e(err.message)}</pre>`));
  }
});

app.post('/prozone/decline', express.urlencoded({ extended: false }), (req, res) => {
  const apps = require('./lib/trade-applications');
  const hit = proZoneRec(req);
  if (!hit) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  if (hit.rec.status === 'approved') return res.send(skuApprovePage('Already approved', () => '<h2>Already approved; nothing changed.</h2>'));
  apps.setStatus(hit.rec.id, { status: 'declined', declinedAt: new Date().toISOString() });
  audit.log({ action: 'prozone-declined', id: hit.rec.id, email: hit.rec.app.email });
  res.send(skuApprovePage('Declined', (e) => `<h2>Declined ${e(hit.rec.app.business || hit.rec.app.email)}.</h2><p>No email was sent.</p>`));
});

// ── ProZone earnings: Mac's weekly one-tap (lib/trade-earnings-run.js, scripts/trade/earnings.js --propose emails it).
// Opening the link changes nothing; the POST issues the store credit for the current batch only.
app.get('/prozone/earnings', (req, res) => {
  const er = require('./lib/trade-earnings-run');
  const b = String(req.query.b || '');
  const t = String(req.query.t || '');
  if (!er.verify(b, t)) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const batch = er.loadState().batch;
  if (!batch || batch.id !== b) return res.send(skuApprovePage('Out of date', () => "<h2>This is not the current list. Use the latest ProZone earnings email.</h2>"));
  res.send(skuApprovePage(`ProZone earnings ${b}`, () => er.reviewPage(batch, t)));
});

app.post('/prozone/earnings', express.urlencoded({ extended: false }), async (req, res) => {
  const er = require('./lib/trade-earnings-run');
  const b = String(req.body?.b || '');
  const t = String(req.body?.t || '');
  if (!er.verify(b, t)) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  try {
    const { graphql } = require('./lib/shopify-graphql');
    const { results } = await er.withLock(() => er.apply(graphql, b, { rate: require('./lib/trade-rules').earnRate() }));
    audit.log({ action: 'prozone-earnings-applied', batch: b, results });
    res.send(skuApprovePage('Earnings issued', () => `<h2>Done</h2>${er.resultsTable(results)}`));
  } catch (err) {
    audit.log({ action: 'prozone-earnings-failed', batch: b, error: err.message });
    res.status(500).send(skuApprovePage('Not issued', (e) => `<h2>Nothing more was issued.</h2><pre>${e(err.message)}</pre>`));
  }
});

// ── Pickup runner one-taps (Mac) and the customer's trim choice (via the CS agent, loopback only) ──
const PICKUP_ACTIONS = { release: 'Send the PO to the branch and email the customer', ready: 'Mark it ready and email the customer', 'picked-up': 'Mark it picked up and send the thank-you', nudge: 'Re-send the pickup email to the branch' };
app.get('/pickup/:action', (req, res) => {
  const pr = require('./lib/pickup-runner');
  const action = req.params.action;
  const name = String(req.query.o || '');
  if (!PICKUP_ACTIONS[action] || !pr.verify(`${action}|${name}`, String(req.query.t || ''))) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const rec = pr.loadState().orders[name];
  res.send(skuApprovePage(PICKUP_ACTIONS[action], (e) => `<h2>${e(name)}: ${e(PICKUP_ACTIONS[action])}?</h2><p>${e(rec ? `${rec.kind} pickup, ${rec.branch || rec.location || ''}, status ${rec.status}` : 'not in the pickup runner')}</p>
<form method="post" action="/pickup/${e(action)}"><input type="hidden" name="o" value="${e(name)}"><input type="hidden" name="t" value="${e(req.query.t)}"><button type="submit">${e(PICKUP_ACTIONS[action])}</button></form>`));
});
app.post('/pickup/:action', express.urlencoded({ extended: false }), async (req, res) => {
  const pr = require('./lib/pickup-runner');
  const action = req.params.action;
  if (!PICKUP_ACTIONS[action]) return res.status(404).end();
  const rec = pr.applySignal({ action, name: String(req.body?.o || ''), token: String(req.body?.t || '') });
  if (!rec) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  audit.log({ action: `pickup-${action}`, order: req.body.o });
  runPickupRunner('one-tap').catch(() => {});
  res.send(skuApprovePage('Done', (e) => `<h2>Done: ${e(req.body.o)}.</h2><p>${e(PICKUP_ACTIONS[action])}. The runner acts on it now${pr.mode() === 'shadow' ? ' (test mode: it lists it in the digest instead)' : ''}.</p>`));
});
app.get('/counter-returns/:action', (req, res) => {
  const crm = require('./lib/counter-returns');
  const action = req.params.action, id = String(req.query.r || ''), t = String(req.query.t || '');
  if (!crm.verifyTap(action, id, t)) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  const rec = crm.loadState().returns[id];
  res.send(skuApprovePage(crm.ACTIONS[action], (e) => `<h2>${e(rec ? `${rec.returnName} (${rec.branchLabel})` : id)}: ${e(crm.ACTIONS[action])}?</h2><p>${e(rec ? `Refund ${rec.money ? '$' + rec.money.refund.toFixed(2) : ''} to ${rec.firstName} ${rec.lastName}${rec.refund ? ' (already refunded)' : ''}` : 'not in the counter returns state')}</p>
<form method="post" action="/counter-returns/${e(action)}"><input type="hidden" name="r" value="${e(id)}"><input type="hidden" name="t" value="${e(t)}"><button type="submit">${e(crm.ACTIONS[action])}</button></form>`));
});
app.post('/counter-returns/:action', express.urlencoded({ extended: false }), async (req, res) => {
  const crm = require('./lib/counter-returns');
  const action = req.params.action;
  if (!crm.ACTIONS[action]) return res.status(404).end();
  const rec = crm.applySignal({ action, id: String(req.body?.r || ''), token: String(req.body?.t || '') });
  if (!rec) return res.status(403).send(skuApprovePage('Link not valid', () => '<h2>This link is not valid.</h2>'));
  audit.log({ action: `counter-return-${action}`, return: rec.returnName, order: rec.order });
  runCounterReturns('one-tap').catch(() => {});
  res.send(skuApprovePage('Done', (e) => `<h2>Done: ${e(rec.returnName)}.</h2><p>${e(crm.ACTIONS[action])}. It acts on it now${crm.live() ? '' : ' (test mode: it records it and sends nothing)'}.</p>`));
});
app.post('/api/pickup/choice', async (req, res) => {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return res.status(403).json({ error: 'loopback only' });
  const pr = require('./lib/pickup-runner');
  const text = String(req.body?.text || '');
  const field = (k) => { const m = new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, 'im').exec(text); return m ? m[1].trim() : ''; };
  const o = field('Order').replace(/^#?/, '#');
  const c = field('Choice').toUpperCase();
  const t = field('Token');
  const rec = pr.applySignal({ action: 'choice', name: o, code: c, token: t });
  audit.log({ action: 'pickup-choice', order: o, choice: c, ok: !!rec });
  if (!rec) return res.status(400).json({ error: 'choice did not verify', order: o, choice: c });
  runPickupRunner('choice').catch(() => {});
  res.json({ ok: true, order: o, choice: rec.choice });
});

// ── Large-order review gate: release ────────────────────────────────────────
// The stage phase holds orders over the LARGE_ORDER_* thresholds and pages Mac.
// This is the "release it from the dashboard" half. Optional warehouseCode pins
// the Prosol branch. The order ships on the next stage pass (cron, or
// POST /api/pipeline/run).

app.get('/api/orders/releases', (req, res) => res.json({ releases: largeReleases.list() }));

app.post('/api/orders/release', (req, res) => {
  const { orderNumber, warehouseCode, by, note } = req.body || {};
  if (!orderNumber) return res.status(400).json({ success: false, error: 'orderNumber required' });
  try {
    const entry = largeReleases.release(orderNumber, { by: by || 'dashboard', warehouseCode: warehouseCode || null, note: note || null });
    audit.log({ action: 'large-order-released', orderNumber: entry.orderNumber, by: entry.by, warehouseCode: entry.warehouseCode, note: entry.note, via: 'http' });
    res.json({ success: true, release: entry });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/orders/release/:orderNumber', (req, res) => {
  const removed = largeReleases.remove(req.params.orderNumber);
  if (removed) audit.log({ action: 'large-order-release-dropped', orderNumber: req.params.orderNumber, via: 'http' });
  res.json({ success: true, removed });
});

// ── Email to Prosol ──────────────────────────────────────────────────────────

app.post('/api/email/send-to-prosol', (req, res) => {
  const { orders } = req.body;
  if (!orders?.length) {
    return res.status(400).json({ success: false, error: 'orders array required' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  (async () => {
    const { downloadLabelPdf } = require('./lib/shipstation-v2');
    const { generatePackingSlipPdf } = require('./lib/packing-slip');
    const { sendWarehouseEmail, prosolFulfillmentLine, prosolLabelShipTo } = require('./lib/emailer');

    // Group by warehouse
    const byWarehouse = {};
    for (const o of orders) {
      const key = o.warehouseName || o.warehouseId || 'Unknown';
      if (!byWarehouse[key]) byWarehouse[key] = [];
      byWarehouse[key].push(o);
    }

    const warehouses = Object.entries(byWarehouse);
    let sent = 0;
    let failed = 0;

    for (let i = 0; i < warehouses.length; i++) {
      const [warehouse, whOrders] = warehouses[i];
      send('progress', { warehouse, status: 'preparing', message: `Preparing ${warehouse} (${whOrders.length} orders)...` });

      try {
        const attachments = [];
        for (const o of whOrders) {
          // Download label PDF
          if (o.shipmentId) {
            try {
              const labelPdf = await downloadLabelPdf(o.shipmentId);
              if (labelPdf) attachments.push({ filename: `Label-${o.orderNumber}.pdf`, content: labelPdf });
            } catch {}
          }
          // Generate packing slip
          if (o.poNumber) {
            try {
              const slipPdf = await generatePackingSlipPdf({
                poNumber: o.poNumber,
                date: new Date().toISOString().slice(0, 10),
                vendor: 'Prosol Inc.',
                orderNumber: o.orderNumber,
                tracking: o.trackingNumber,
                carrier: o.carrier,
                shipTo: prosolLabelShipTo(o.carrier),
                items: o.items || [],
              });
              if (slipPdf) attachments.push({ filename: `PackingSlip-${o.poNumber}.pdf`, content: slipPdf });
            } catch {}
          }
        }

        send('progress', { warehouse, status: 'sending', message: `Sending email for ${warehouse}...` });

        await sendWarehouseEmail({
          warehouse,
          orders: whOrders.map(o => ({
            orderNumber: o.orderNumber,
            poNumber: o.poNumber || 'N/A',
            shipTo: prosolFulfillmentLine(o.carrier),
            carrier: o.carrier,
            tracking: o.trackingNumber,
          })),
          attachments,
        });

        sent++;
        send('progress', { warehouse, status: 'sent', message: `${warehouse} email sent` });

        audit.log({ action: 'email-prosol', warehouse, orderCount: whOrders.length, success: true });

        // 60 second delay between warehouse emails
        if (i < warehouses.length - 1) {
          send('progress', { warehouse, status: 'waiting', message: `Waiting 60s before next email...` });
          await new Promise(r => setTimeout(r, 60000));
        }
      } catch (err) {
        failed++;
        send('progress', { warehouse, status: 'failed', message: `${warehouse} failed: ${err.message}` });
        audit.log({ action: 'email-prosol', warehouse, success: false, error: err.message });
      }
    }

    send('complete', { sent, failed, total: warehouses.length });
    res.end();
  })().catch(err => {
    send('error', { error: err.message });
    res.end();
  });
});

// ── Pickups ──────────────────────────────────────────────────────────────────

app.get('/api/pickups/scan', async (req, res) => {
  try {
    const days = parseInt(req.query.days || '2', 10);
    const buckets = await scanShippedLabels({ days });
    res.json({ success: true, buckets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/pickups/book', async (req, res) => {
  const { warehouseId, carrier, pickupDate, shipmentIds } = req.body;
  if (!warehouseId || !carrier) {
    res.status(400).json({ success: false, error: 'warehouseId and carrier are required' });
    return;
  }

  try {
    const result = await bookPickupForBucket({
      warehouseId,
      carrier,
      pickupDate,
      shipmentIds: shipmentIds || [],
    });

    audit.log({
      action: 'book-pickup',
      carrier,
      warehouseId,
      warehouseName: result.warehouseName,
      pickupDate: result.pickupDate,
      success: result.success,
      pickupId: result.pickupId || null,
      confirmation: result.confirmation || null,
      error: result.errorMessage || result.error || null,
      errorCode: result.errorCode || null,
      errorLabelId: result.errorLabelId || null,
      httpStatus: result.success ? null : (result.error || null),
      body: result.success ? null : (result.body || '').toString().slice(0, 500),
      labelCount: shipmentIds?.length || 0,
    });

    res.json(result);
  } catch (err) {
    audit.log({
      action: 'book-pickup',
      carrier,
      warehouseId,
      success: false,
      error: err.message,
    });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Shopify SO/PO ────────────────────────────────────────────────────────────

app.get('/api/shopify/order/:id', async (req, res) => {
  try {
    const order = await fetchShopifyOrder(req.params.id);
    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/shopify/create-so-po', async (req, res) => {
  const { orderIdOrNumber } = req.body;
  if (!orderIdOrNumber) {
    res.status(400).json({ success: false, error: 'orderIdOrNumber is required' });
    return;
  }

  try {
    const shopifyOrder = await fetchShopifyOrder(orderIdOrNumber);
    const result = await createShopifySoPo({
      shopifyOrder,
      onProgress: () => {}, // No SSE for this one — it's fast enough
    });

    const success = result.errors.length === 0 && result.soId && result.poId;
    audit.log({
      action: 'shopify-so-po',
      shopifyOrder: shopifyOrder.orderNumber,
      success,
      soId: result.soId,
      soNumber: result.soNumber,
      poId: result.poId,
      poNumber: result.poNumber,
      errors: result.errors,
      steps: result.steps.length,
    });

    res.json({ success, ...result, shopifyOrderDetails: shopifyOrder });
  } catch (err) {
    audit.log({
      action: 'shopify-so-po',
      orderIdOrNumber,
      success: false,
      error: err.message,
    });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Amazon POs ───────────────────────────────────────────────────────────────

app.get('/api/amazon/current-so', async (req, res) => {
  try {
    const conn = await sfLib.connect();
    const so = await findMostRecentAmazonSO(conn);
    res.json({ success: true, so });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/amazon/create-pos', async (req, res) => {
  const days = parseInt(req.body.days || '7', 10);
  try {
    const result = await createAmazonPOs({
      days,
      onProgress: () => {},
    });

    const created = result.orders.filter(o => o.status === 'created');
    const skipped = result.orders.filter(o => o.status === 'skipped');
    const errors = result.orders.filter(o => o.status === 'error' || o.status === 'partial');

    audit.log({
      action: 'amazon-pos',
      success: errors.length === 0,
      soName: result.soName,
      soCreated: result.soCreated,
      posCreated: created.length,
      posSkipped: skipped.length,
      posErrored: errors.length,
      poNumbers: created.map(o => o.poNumber),
      errors: result.errors,
    });

    res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    audit.log({
      action: 'amazon-pos',
      success: false,
      error: err.message,
    });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Active Pickups (for sidebar) ──────────────────────────────────────────────

app.get('/api/pickups/active', async (req, res) => {
  try {
    const { v2Request } = require('./lib/shipstation-v2');
    const fs = require('fs');
    const locMap = JSON.parse(fs.readFileSync(path.join(__dirname, 'scripts', 'shipstation', 'prosol-location-map.json'), 'utf8'));
    const whBySSId = {};
    for (const loc of Object.values(locMap)) {
      if (loc.shipstation_warehouse_id) whBySSId['se-' + loc.shipstation_warehouse_id] = loc;
    }

    const pickups = [];
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      const r = await v2Request('GET', `/v2/pickups?page_size=100&page=${page}`);
      if (r.status !== 200) break;
      const data = JSON.parse(r.body);
      pickups.push(...(data.pickups || []));
      hasMore = (data.pickups || []).length === 100;
      page++;
    }

    const today = new Date().toISOString().slice(0, 10);
    // Show pickups from yesterday onward
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    const active = pickups
      .filter(p => !p.canceled_at)
      .map(p => {
        const pickupDate = p.pickup_windows?.[0]?.start_at?.slice(0, 10) || null;
        const toPS = (utcStr) => {
          if (!utcStr) return '';
          const d = new Date(utcStr);
          return d.toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit', hour12: true });
        };
        const startTime = toPS(p.pickup_windows?.[0]?.start_at);
        const endTime = toPS(p.pickup_windows?.[0]?.end_at);
        const loc = whBySSId[p.warehouse_id] || null;
        const carrierName = p.carrier_id === 'se-1813879' ? 'UPS' : p.carrier_id === 'se-1813880' ? 'Purolator' : p.carrier_id || 'Unknown';
        return {
          pickupId: p.pickup_id,
          confirmation: p.confirmation_number,
          carrier: carrierName,
          warehouse: loc ? `${loc.city} (${loc.code})` : p.pickup_address?.city_locality || p.warehouse_id,
          pickupDate,
          timeWindow: startTime && endTime ? `${startTime} - ${endTime} PST` : '',
          labels: (p.label_ids || []).length,
          isPast: pickupDate && pickupDate < today,
          isToday: pickupDate === today,
        };
      })
      .filter(p => p.pickupDate && p.pickupDate >= yesterday)
      .sort((a, b) => (a.pickupDate || '').localeCompare(b.pickupDate || ''));

    // Merge in CP pickups from local log
    const { loadCpPickups } = require('./lib/pickups');
    const cpPickups = loadCpPickups()
      .filter(p => p.pickupDate && p.pickupDate >= yesterday)
      .map(p => ({
        pickupId: p.pickupId,
        confirmation: p.pickupId,
        carrier: 'Canada Post',
        warehouse: p.warehouse,
        pickupDate: p.pickupDate,
        timeWindow: p.cost ? `Cost: ${p.cost}` : '',
        labels: p.labels || 1,
        isPast: p.pickupDate < today,
        isToday: p.pickupDate === today,
      }));

    const all = [...active, ...cpPickups].sort((a, b) => (a.pickupDate || '').localeCompare(b.pickupDate || ''));
    res.json({ success: true, pickups: all });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Stale Shipment Tracker ────────────────────────────────────────────────────

app.get('/api/shipments/stale', async (req, res) => {
  try {
    const days = parseInt(req.query.days || '14', 10);
    const result = await scanStaleShipments({ days });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Audit Logs ───────────────────────────────────────────────────────────────

// ── FBA Command ─────────────────────────────────────────────────────────────

const fbaSignals = require('./lib/fba-signals');
let fbaPullActive = false;

app.get('/api/fba/today', (req, res) => {
  try {
    const snap = fbaSignals.loadLatestSnapshot();
    if (!snap) return res.json({ success: true, snapshot: null, rows: [] });
    const rows = fbaSignals.rankForToday(snap.rows);
    const byTier = {};
    for (const r of rows) (byTier[r.tier] ||= []).push(r);
    const bleedingRev = (byTier.bleeding || []).reduce((s, r) => s + r.dailyVelocity * (r.featuredOfferPrice || r.yourPrice || 0), 0);
    const recUnitsTotal = rows.reduce((s, r) => s + (r.recShipQty || 0), 0);
    const bbLosing = byTier['bb-losing'] || [];
    const bbGapSum = bbLosing.reduce((s, r) => s + (r.bb?.gap || 0), 0);
    res.json({
      success: true,
      snapshot: { path: snap.path, pulledAt: snap.pulledAt, rowCount: snap.rowCount },
      buyboxPulledAt: snap.buyboxPulledAt || null,
      summary: {
        totalSkus: rows.length,
        tierCounts: Object.fromEntries(Object.entries(byTier).map(([k, v]) => [k, v.length])),
        bleedingDailyRevenue: Number(bleedingRev.toFixed(2)),
        totalRecommendedUnits: recUnitsTotal,
        lipcActiveCount: (byTier['lipc-active'] || []).length,
        bbLosingCount: bbLosing.length,
        bbGapSum: Number(bbGapSum.toFixed(2)),
      },
      rows,
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── FBA PO Draft (Queue) ────────────────────────────────────────────────────

const poDrafts = require('./lib/fba-po-drafts');

app.get('/api/fba/po-draft', (req, res) => {
  try {
    const draft = poDrafts.loadCurrent();
    res.json({ success: true, draft, summary: poDrafts.summarize(draft) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/fba/po-draft/add', (req, res) => {
  try {
    const { asin, sku, product, qty, recQty, addedFromTier, vendor, mapCad, ourPrice, buyBoxPrice, autoAdjust } = req.body || {};
    if (!asin) return res.status(400).json({ success: false, error: 'asin required' });
    if (qty == null || qty < 1) return res.status(400).json({ success: false, error: 'qty must be >= 1' });
    const draft = poDrafts.loadCurrent();
    let line;
    try {
      line = poDrafts.addLine(draft, { asin, sku, product, qty, recQty, addedFromTier, vendor, mapCad, ourPrice, buyBoxPrice, autoAdjust: autoAdjust !== false });
    } catch (e) {
      if (e.code === 'PROSOL_OOS') return res.status(422).json({ success: false, error: e.message, code: 'PROSOL_OOS', prosolStock: e.prosolStock });
      throw e;
    }
    poDrafts.saveCurrent(draft);
    audit.log({ action: 'fba-po-queue', asin, qtyRequested: qty, qtyQueued: line.qty, tier: addedFromTier, vendor: line.vendor, prosolAction: line.prosolStock?.decision?.action });
    res.json({ success: true, line, summary: poDrafts.summarize(draft) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/fba/prosol-stock/pull', async (req, res) => {
  if (fbaPullActive) return res.status(409).json({ error: 'FBA pull already in progress' });
  fbaPullActive = true;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  try {
    send('status', { message: 'Launching Prosol session and iterating SKUs (several minutes)...' });
    const { main: pullProsolStock } = require('./scripts/fba/pull-prosol-stock');
    const origLog = console.log;
    console.log = (...args) => { send('progress', { line: args.join(' ') }); origLog(...args); };
    try { await pullProsolStock(); } finally { console.log = origLog; }
    // Invalidate lib/prosol-stock cache so next lookup reads fresh
    require('./lib/prosol-stock').invalidate();
    audit.log({ action: 'fba-prosol-stock-pull', success: true });
    send('complete', { success: true });
    res.end();
  } catch (e) {
    audit.log({ action: 'fba-prosol-stock-pull', success: false, error: e.message });
    send('error', { error: e.message });
    res.end();
  } finally {
    fbaPullActive = false;
  }
});

// Manually trigger the morning pull (same function the 6 AM cron runs).
// Returns immediately; pull runs in background and posts Telegram digest on completion.
app.post('/api/fba/morning-pull/trigger', (req, res) => {
  if (fbaMorningActive) return res.status(409).json({ success: false, error: 'Morning pull already running' });
  fbaMorningPull(`manual:${req.ip || '?'}`).catch(() => {});
  res.json({ success: true, message: 'FBA morning pull started — Telegram digest will land when done (~5–10 min)' });
});

app.get('/api/fba/prosol-stock/status', (req, res) => {
  try {
    const ps = require('./lib/prosol-stock');
    const p = ps.latestSnapshotPath();
    if (!p) return res.json({ success: true, snapshot: null });
    const snap = ps.loadLatest();
    res.json({ success: true, snapshot: { path: p, pulledAt: snap.pulledAt, skuCount: snap.skuCount } });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.patch('/api/fba/po-draft/line/:lineId', (req, res) => {
  try {
    const { qty } = req.body || {};
    const draft = poDrafts.loadCurrent();
    const line = poDrafts.updateLine(draft, req.params.lineId, { qty });
    poDrafts.saveCurrent(draft);
    res.json({ success: true, line, summary: poDrafts.summarize(draft) });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

app.delete('/api/fba/po-draft/line/:lineId', (req, res) => {
  try {
    const draft = poDrafts.loadCurrent();
    const removed = poDrafts.removeLine(draft, req.params.lineId);
    if (!removed) return res.status(404).json({ success: false, error: 'line not found' });
    poDrafts.saveCurrent(draft);
    res.json({ success: true, removed, summary: poDrafts.summarize(draft) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.delete('/api/fba/po-draft', (req, res) => {
  try {
    poDrafts.clearCurrent();
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Preview rendered HTML for a vendor group (for the Review modal)
app.get('/api/fba/po-draft/preview/:vendor', (req, res) => {
  try {
    const poSender = require('./lib/fba-po-sender');
    const draft = poDrafts.loadCurrent();
    const lines = draft.lines.filter((l) => l.vendor === req.params.vendor && !l.sentAt);
    if (!lines.length) return res.status(404).json({ success: false, error: `No queued lines for vendor '${req.params.vendor}'` });
    const preview = poSender.preview(req.params.vendor, lines, draft.draftId);
    res.json({ success: true, preview });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Microsoft Graph mail auth + poll endpoints ──────────────────────────────
//
// Basic-auth IMAP is blocked on the Custom Flooring Centres tenant (confirmed
// 2026-04-23 via BasicAuthBlocked response). Graph API via OAuth2 is the
// replacement. These endpoints handle the one-time user-consent flow; once
// tokens are saved on disk, the poll loop refreshes silently.

// Step 1 of OAuth2: send the user to Microsoft's consent page.
app.get('/api/fba/mail-oauth/login', (req, res) => {
  try {
    const mailWatcher = require('./lib/mail-watcher');
    const url = mailWatcher.getAuthUrl();
    res.redirect(url);
  } catch (e) {
    res.status(500).send(`mail-oauth/login failed: ${e.message}`);
  }
});

// Step 2: Microsoft redirects here after consent.
// Handles three cases:
//   - ?code=...              → normal auth-code exchange (user consent, token stored)
//   - ?admin_consent=True    → admin pre-grant flow completed (no token exchanged)
//   - ?error=...             → Microsoft surfaced an error
app.get('/api/fba/mail-oauth/callback', async (req, res) => {
  try {
    const mailWatcher = require('./lib/mail-watcher');
    const { code, admin_consent, tenant, error, error_description } = req.query;
    if (error) {
      audit.log({ action: 'mail-oauth-callback', success: false, error, error_description });
      return res.status(400).send(`OAuth error: ${error} — ${error_description || ''}`);
    }
    if (admin_consent === 'True' || admin_consent === 'true') {
      audit.log({ action: 'mail-oauth-admin-consent', success: true, tenant });
      return res.send(`<html><body style="font-family:Arial;padding:40px;max-width:600px"><h2>✅ Admin consent granted tenant-wide</h2><p>The app <code>run-orders-imap</code> is now approved for Custom Flooring Centres.</p><p><strong>Next step:</strong> the user whose mailbox should be watched (mac@customfc.ca) must visit <a href="/api/fba/mail-oauth/login">/api/fba/mail-oauth/login</a> to authorize their mailbox. That produces the refresh token the watcher needs.</p></body></html>`);
    }
    if (!code) return res.status(400).send('missing ?code or ?admin_consent');
    const tokens = await mailWatcher.exchangeCodeForTokens(code);
    audit.log({ action: 'mail-oauth-callback', success: true, scope: tokens.scope, obtained_at: tokens.obtained_at });
    res.send(`<html><body style="font-family:Arial;padding:40px;max-width:600px"><h2>✅ Graph API authorized</h2><p>Tokens saved. You can close this tab.</p><p>The watcher will start polling automatically (gated on <code>FBA_IMAP_POLL=1</code>).</p></body></html>`);
  } catch (e) {
    audit.log({ action: 'mail-oauth-callback', success: false, error: e.message });
    res.status(500).send(`callback failed: ${e.message}`);
  }
});

// Admin consent URL helper — returns the URL an admin (accounting@customfc.ca)
// should visit to grant tenant-wide consent. No auth on this endpoint; the
// URL it returns does the auth.
app.get('/api/fba/mail-oauth/admin-consent-url', (req, res) => {
  const clientId = process.env.MSGRAPH_CLIENT_ID;
  const tenant = process.env.MSGRAPH_TENANT_ID;
  const redirectUri = process.env.MSGRAPH_REDIRECT_URI || 'http://localhost:3456/api/fba/mail-oauth/callback';
  if (!clientId || !tenant) return res.status(500).json({ success: false, error: 'MSGRAPH_CLIENT_ID / MSGRAPH_TENANT_ID required' });
  const url = `https://login.microsoftonline.com/${tenant}/adminconsent?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}`;
  res.json({ success: true, url, instructions: 'Send this URL to the tenant admin (accounting@customfc.ca). They visit, sign in as admin, approve the app. Tenant-wide grant is recorded; no refresh token issued.' });
});

// Manual one-shot Graph mail poll (same shape as the IMAP version).
app.post('/api/fba/mail-poll', async (req, res) => {
  try {
    const mailWatcher = require('./lib/mail-watcher');
    const autoIngest = req.body?.autoIngest === true;
    const summary = await mailWatcher.pollOnce({ autoIngest });
    res.json({ success: true, autoIngest, summary });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Manual one-shot IMAP poll (for testing the watcher on demand).
// POST body: { autoIngest?: boolean }  — defaults to log-only regardless of
// FBA_IMAP_AUTO_INGEST env flag, so you can preview without mutating state.
app.post('/api/fba/imap-poll', async (req, res) => {
  try {
    const imapWatcher = require('./lib/imap-watcher');
    const autoIngest = req.body?.autoIngest === true;
    const summary = await imapWatcher.pollOnce({ autoIngest });
    res.json({ success: true, autoIngest, summary });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// One-shot: system builds the proposal from today's snapshot and creates
// Salesforce POs (one per vendor × availability bucket). No vendor email.
// User reviews in Salesforce, sends email from their own client.
//
// POST body (all optional):
//   {
//     vendors: ['prosol', 'treeco'],     // default: all
//     tiers:   ['bleeding', 'urgent'],    // default: bleeding/urgent/low-cover
//     maxLinesPerVendor: 25,              // default: 25
//     dryRun: false,                      // true → propose but don't create SF POs
//     force: false,                       // override budget blocks (logged loudly)
//   }
//
// Returns summary with SF PO numbers per (vendor, bucket).
app.post('/api/fba/quick-po', async (req, res) => {
  try {
    const autoRestock = require('./lib/auto-restock');
    const fbaSignals = require('./lib/fba-signals');
    const poSender = require('./lib/fba-po-sender');
    const budgetGuards = require('./lib/budget-guards');

    const { vendors, tiers, maxLinesPerVendor, dryRun, force } = req.body || {};

    // Load latest snapshot
    const snap = fbaSignals.loadLatestSnapshot();
    if (!snap || !snap.rows?.length) {
      return res.status(400).json({ success: false, error: 'No snapshot available — hit Refresh / Pull Inventory Planning first.' });
    }

    // Build proposal with config overrides (ignore the enabled flag — user
    // is invoking this explicitly). Forces enabled:true so buildProposal
    // doesn't short-circuit.
    const configOverride = {
      enabled: true,
      enabled_vendors: vendors && vendors.length ? vendors : ['*'],
      tiers: tiers && tiers.length ? tiers : ['bleeding', 'urgent', 'low-cover'],
      max_lines_per_vendor: maxLinesPerVendor || 25,
    };
    const config = { ...autoRestock.loadConfig(), ...configOverride };
    const proposal = autoRestock.buildProposal({ config, snap });

    if (!proposal.draft.lines.length) {
      return res.json({
        success: true,
        proposed: 0,
        skipped: proposal.skipped,
        message: 'Nothing to replenish right now — no SKUs in the selected tiers above recShipQty=0.',
      });
    }

    const sf = require('./lib/salesforce');
    let sfConn = null;
    try {
      sfConn = await sf.connect();
    } catch (e) {
      console.error('quick-po: sf.connect failed, skipping SF-dependent steps:', e.message);
      audit.log({ action: 'quick-po-sf-connect-failed', error: e.message });
    }

    // Pipeline subtract: query SF for all OPEN PO lines, build a per-vendor-
    // item-id map of still-outstanding qty (ordered minus received), and
    // deduct from each proposed line BEFORE budget guards + cost hydration
    // run. Prevents double-ordering items already sitting on an open SF PO.
    // Per the 2026-04-23 walkthrough, this is the 'subtract pipeline' step.
    // Drops lines that are fully covered; adjusts qty on partially-covered.
    if (sfConn) try {
      const skuMap = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'scripts', 'shipstation', 'sku-map.json'), 'utf8')).mappings;
      const conn = sfConn;

      const openLines = await sf.query(conn, `
        SELECT PBSI__Item__r.Name, PBSI__Quantity_Ordered__c, PBSI__Quantity_Received__c, PBSI__Purchase_Order__r.Name
        FROM PBSI__PBSI_Purchase_Order_Line__c
        WHERE PBSI__Purchase_Order__r.PBSI__Status__c = 'Open'
      `);
      const openByVendorItemId = {};
      const openPoRefsByVendorItemId = {};
      for (const row of (openLines || [])) {
        const vendorItemId = row.PBSI__Item__r?.Name;
        if (!vendorItemId) continue;
        const outstanding = Math.max(0, (row.PBSI__Quantity_Ordered__c || 0) - (row.PBSI__Quantity_Received__c || 0));
        if (outstanding <= 0) continue;
        openByVendorItemId[vendorItemId] = (openByVendorItemId[vendorItemId] || 0) + outstanding;
        const poName = row.PBSI__Purchase_Order__r?.Name;
        if (poName) {
          if (!openPoRefsByVendorItemId[vendorItemId]) openPoRefsByVendorItemId[vendorItemId] = [];
          if (!openPoRefsByVendorItemId[vendorItemId].includes(poName)) openPoRefsByVendorItemId[vendorItemId].push(poName);
        }
      }

      const subtracted = [];
      const keptLines = [];
      for (const line of proposal.draft.lines) {
        const mapEntry = skuMap[line.asin] || skuMap[line.sku];
        let vendorItemId = null;
        if (line.vendor === 'prosol') vendorItemId = line.prosolStock?.prosolSku || mapEntry?.prosol_sku;
        else if (line.vendor === 'treeco') vendorItemId = mapEntry?.treeco_sku;
        const alreadyOpen = vendorItemId ? (openByVendorItemId[vendorItemId] || 0) : 0;
        if (alreadyOpen >= line.qty) {
          subtracted.push({ asin: line.asin, vendorItemId, originalQty: line.qty, alreadyOpen, droppedEntirely: true, openPoRefs: openPoRefsByVendorItemId[vendorItemId] || [] });
          continue; // drop entirely — already fully covered
        }
        if (alreadyOpen > 0) {
          const origQty = line.qty;
          line.qty -= alreadyOpen;
          line.alreadyOpenQty = alreadyOpen;
          line.originalRecQty = origQty;
          line.openPoRefs = openPoRefsByVendorItemId[vendorItemId] || [];
          if (line.unitCost) line.extCost = Number((line.unitCost * line.qty).toFixed(2));
          subtracted.push({ asin: line.asin, vendorItemId, originalQty: origQty, alreadyOpen, adjustedTo: line.qty, openPoRefs: line.openPoRefs });
        }
        keptLines.push(line);
      }
      proposal.draft.lines = keptLines;
      if (subtracted.length) {
        audit.log({ action: 'quick-po-pipeline-subtract', count: subtracted.length, details: subtracted.slice(0, 20) });
      }
      proposal._pipelineSubtract = { openLineCount: openLines?.length || 0, subtracted };
    } catch (e) {
      console.error('quick-po: pipeline subtract failed:', e.message);
      audit.log({ action: 'quick-po-pipeline-subtract-failed', error: e.message });
    }

    // Hydrate unit costs from Salesforce PBSI so preview + budget guards see
    // real numbers (not the $0 fallback we had before). We connect to SF once,
    // batch-lookup the PBSI__Cost__c for each line's vendor item id, and stamp
    // line.unitCost + line.extCost. Lines we can't resolve keep cost=null so
    // the UI can render 'cost unknown' instead of a fake $0.
    if (sfConn) try {
      const { findPbsiItem } = require('./lib/amazon-po');
      const skuMap = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'scripts', 'shipstation', 'sku-map.json'), 'utf8')).mappings;
      const conn = sfConn;
      const costsMissing = [];
      for (const line of proposal.draft.lines) {
        if (line.unitCost != null) continue; // already known from sku-map
        const mapEntry = skuMap[line.asin] || skuMap[line.sku];
        let vendorItemId = null;
        if (line.vendor === 'prosol') vendorItemId = line.prosolStock?.prosolSku || mapEntry?.prosol_sku;
        else if (line.vendor === 'treeco') vendorItemId = mapEntry?.treeco_sku;
        if (!vendorItemId) { costsMissing.push({ asin: line.asin, reason: 'no vendor SKU mapping' }); continue; }
        try {
          const pbsi = await findPbsiItem(conn, vendorItemId);
          if (pbsi?.PBSI__Cost__c != null) {
            line.unitCost = Number(pbsi.PBSI__Cost__c);
            line.extCost = Number((line.unitCost * line.qty).toFixed(2));
          } else {
            costsMissing.push({ asin: line.asin, vendorItemId, reason: pbsi ? 'PBSI__Cost__c null' : 'item not found' });
          }
        } catch (e) {
          costsMissing.push({ asin: line.asin, vendorItemId, reason: e.message });
        }
      }
      if (costsMissing.length) audit.log({ action: 'quick-po-costs-missing', count: costsMissing.length, details: costsMissing.slice(0, 10) });
    } catch (e) {
      // Cost hydration is best-effort. If SF is down, we still produce a preview
      // with whatever costs were available from sku-map.
      console.error('quick-po: cost hydration failed:', e.message);
      audit.log({ action: 'quick-po-cost-hydration-failed', error: e.message });
    }

    // Minimum-viable-PO threshold per vendor. Protects against economically
    // nonsensical orders (e.g. $19 Treeco PO for 3 units where shipping
    // exceeds product value). Configurable via data/quick-po-config.json;
    // defaults are conservative (Treeco cases ship 12/box; Prosol hardware
    // is lighter so a lower min is fine).
    const minUnitsCfg = (() => {
      try {
        const p = require('path').join(__dirname, 'data', 'quick-po-config.json');
        const c = JSON.parse(require('fs').readFileSync(p, 'utf8'));
        return c.vendor_min_units || {};
      } catch { return {}; }
    })();
    const defaults = { prosol: 6, treeco: 12, perfectlevel: 6 };
    const minUnitsFor = (v) => Number(minUnitsCfg[v] ?? defaults[v] ?? 1);

    // Preview the proposal grouped by vendor × bucket
    const preview = {};
    for (const line of proposal.draft.lines) {
      const key = `${line.vendor}::${line.availabilityBucket}`;
      if (!preview[key]) preview[key] = { vendor: line.vendor, bucket: line.availabilityBucket, lineCount: 0, totalUnits: 0, totalCost: 0, lines: [], belowMinUnits: false, minUnits: minUnitsFor(line.vendor) };
      preview[key].lineCount++;
      preview[key].totalUnits += line.qty;
      if (line.extCost != null) preview[key].totalCost += line.extCost;
      // Detect manufacturer-barcode SKUs — Amazon is increasingly blocking
      // these at shipment-plan time for non-brand-registered sellers. We
      // surface the flag in the UI so user knows to switch the listing to
      // Amazon barcode (FNSKU) before committing.
      // Heuristic: if FNSKU equals ASIN in the restock-recs snapshot, the
      // listing is on manufacturer barcode. Amazon-barcode listings get
      // FNSKU values like 'X00ABCDE12'.
      const rawFnsku = snap.rows?.find((r) => r.asin === line.asin)?.fnsku || snap.rows?.find((r) => r.asin === line.asin)?.FNSKU;
      const manufacturerBarcode = rawFnsku && rawFnsku === line.asin;

      preview[key].lines.push({
        asin: line.asin,
        sku: line.sku,
        prosolSku: line.prosolStock?.prosolSku,
        product: line.product,
        qty: line.qty,
        tier: line.addedFromTier,
        unitCost: line.unitCost,
        stockNote: line.prosolStock?.decision?.action || 'unknown',
        alreadyOpenQty: line.alreadyOpenQty || 0,
        originalRecQty: line.originalRecQty || line.qty,
        openPoRefs: line.openPoRefs || [],
        fnsku: rawFnsku || null,
        manufacturerBarcode: !!manufacturerBarcode,
      });
    }
    for (const p of Object.values(preview)) {
      p.totalCost = Number(p.totalCost.toFixed(2));
      p.belowMinUnits = p.totalUnits < p.minUnits;
    }

    if (dryRun) {
      return res.json({
        success: true,
        dryRun: true,
        proposed: proposal.draft.lines.length,
        skipped: proposal.skipped,
        preview,
        pipelineSubtract: proposal._pipelineSubtract || null,
      });
    }

    // Persist proposal as current draft (overwrites any existing — user
    // asked for this flow, expects fresh). Lines already have
    // availabilityBucket stamped by addLine.
    poDrafts.saveCurrent(proposal.draft);

    // Mark lines in below-min-units buckets so sendVendorGroup skips them.
    // We implement as per-line sentAt-like flag so existing bucket filter
    // doesn't need a new mode.
    const skippedBuckets = [];
    for (const p of Object.values(preview)) {
      if (!p.belowMinUnits) continue;
      skippedBuckets.push({ vendor: p.vendor, bucket: p.bucket, totalUnits: p.totalUnits, minUnits: p.minUnits });
      // Remove those lines from the draft so sendAllBucketsForVendor doesn't touch them
      proposal.draft.lines = proposal.draft.lines.filter((l) =>
        !(l.vendor === p.vendor && l.availabilityBucket === p.bucket));
    }

    // Per-vendor guard + send
    const uniqueVendors = [...new Set(proposal.draft.lines.map((l) => l.vendor))];
    const sendResults = [];
    const budgetBlocks = [];

    for (const vendor of uniqueVendors) {
      const guards = budgetGuards.evaluateGuards({ draft: proposal.draft, vendor });
      if (guards.blocks.length && !force) {
        budgetBlocks.push({ vendor, blocks: guards.blocks, pendingCost: guards.pendingCost });
        continue;
      }
      if (guards.blocks.length && force) {
        audit.log({ action: 'quick-po-budget-override', vendor, pendingCost: guards.pendingCost, blocks: guards.blocks });
        try {
          await telegram.notify('attn', `Budget override on /quick-po — ${vendor} $${guards.pendingCost}`, guards.blocks.join('\n'));
        } catch {}
      }
      // sendAllBucketsForVendor with skipEmail:true creates SF POs per bucket,
      // no email. Fast — no SMTP gaps needed.
      const r = await poSender.sendAllBucketsForVendor({ draft: proposal.draft, vendor, skipEmail: true });
      sendResults.push(r);
    }

    poDrafts.saveCurrent(proposal.draft);

    audit.log({
      action: 'quick-po',
      draftId: proposal.draft.draftId,
      proposed: proposal.draft.lines.length,
      vendors: uniqueVendors,
      budgetBlocks,
      sfPos: sendResults.flatMap((r) => r.buckets.map((b) => ({ vendor: r.vendor, bucket: b.bucket, sfPoNumber: b.sfPo?.poNumber || null, lineCount: b.lineCount || 0, error: b.error || null }))),
    });

    res.json({
      success: true,
      proposed: proposal.draft.lines.length + skippedBuckets.reduce((s, b) => s + b.totalUnits, 0),
      skipped: proposal.skipped,
      skippedBuckets,  // buckets excluded by vendor_min_units threshold
      preview,
      sendResults,
      budgetBlocks,
      pipelineSubtract: proposal._pipelineSubtract || null,
      draftId: proposal.draft.draftId,
    });
  } catch (e) {
    audit.log({ action: 'quick-po', success: false, error: e.message });
    res.status(500).json({ success: false, error: e.message });
  }
});

// Budget status — exposure vs. caps. Dashboard top-bar pulls this.
app.get('/api/fba/budget-status', (req, res) => {
  try {
    const budgetGuards = require('./lib/budget-guards');
    const draft = poDrafts.loadCurrent();
    const exposure = budgetGuards.computeExposure();
    const caps = budgetGuards.loadConfig();
    // Per-vendor preview of what each pending bucket would cost if approved
    const pendingByBucket = {};
    for (const l of draft.lines) {
      if (l.sentAt) continue;
      const key = `${l.vendor}::${l.availabilityBucket || 'ready'}`;
      pendingByBucket[key] = (pendingByBucket[key] || 0) + (Number(l.extCost) || 0);
    }
    for (const k of Object.keys(pendingByBucket)) pendingByBucket[k] = Number(pendingByBucket[k].toFixed(2));
    res.json({ success: true, exposure, caps, pendingByBucket });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Update budget caps. POST { dailyCap?, weeklyCap?, openPoCap?, perPoCap? }
app.post('/api/fba/budget-config', (req, res) => {
  try {
    const budgetGuards = require('./lib/budget-guards');
    const allowed = ['dailyCap', 'weeklyCap', 'openPoCap', 'perPoCap'];
    const patch = {};
    for (const k of allowed) {
      const v = req.body?.[k];
      if (v == null) continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ success: false, error: `${k} must be a non-negative number` });
      patch[k] = n;
    }
    const next = budgetGuards.saveConfig(patch);
    audit.log({ action: 'fba-budget-config-update', patch });
    res.json({ success: true, caps: next });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Record vendor-confirmed carton dimensions against a (vendor, bucket) in the
// current draft and transition state awaiting-dims → awaiting-labels-ack.
// This persists dims but does NOT yet run the SP-API inbound-plan orchestration
// — that's the 1c-ii-b commit. For now the UI uses this to record parsed /
// pasted dims so ops has them when they fire the orchestrator manually.
//
// POST body: { vendor, bucket, cartonDims: { count, L, W, H, weightLb, parseConfidence, raw } }
app.post('/api/fba/po-draft/confirm-dims', (req, res) => {
  try {
    const { vendor, bucket, cartonDims } = req.body || {};
    if (!vendor) return res.status(400).json({ success: false, error: 'vendor required' });
    if (!bucket) return res.status(400).json({ success: false, error: 'bucket required' });
    if (!cartonDims || typeof cartonDims !== 'object') {
      return res.status(400).json({ success: false, error: 'cartonDims required (object with count, L, W, H, weightLb)' });
    }
    for (const k of ['count', 'L', 'W', 'H', 'weightLb']) {
      const v = Number(cartonDims[k]);
      if (!Number.isFinite(v) || v <= 0) return res.status(400).json({ success: false, error: `cartonDims.${k} must be a positive number` });
    }
    const draft = poDrafts.loadCurrent();
    const targets = poDrafts.linesFor(draft, { vendor, bucket, state: 'awaiting-dims' });
    if (!targets.length) {
      return res.status(400).json({ success: false, error: `No lines in state 'awaiting-dims' for ${vendor}/${bucket}` });
    }
    const patch = {
      cartonDims: {
        count: Number(cartonDims.count),
        L: Number(cartonDims.L),
        W: Number(cartonDims.W),
        H: Number(cartonDims.H),
        weightLb: Number(cartonDims.weightLb),
        parseConfidence: Number(cartonDims.parseConfidence || 1),
        raw: cartonDims.raw || null,
        recordedAt: new Date().toISOString(),
      },
    };
    const { changed, refused } = poDrafts.transitionLines(
      draft,
      targets.map((l) => l.lineId),
      'awaiting-labels-ack',
      { patch },
    );
    poDrafts.saveCurrent(draft);
    audit.log({
      action: 'fba-po-confirm-dims',
      vendor, bucket,
      cartonDims: patch.cartonDims,
      lineCount: changed.length,
      refused,
    });
    res.json({ success: true, changedCount: changed.length, refused, draft: poDrafts.summarize(draft) });
  } catch (e) {
    audit.log({ action: 'fba-po-confirm-dims', success: false, error: e.message, body: req.body });
    res.status(500).json({ success: false, error: e.message });
  }
});

// Fire the Amazon inbound-plan orchestration for a (vendor, bucket) whose
// lines are in state 'awaiting-labels-ack' (dims confirmed). Walks SP-API
// steps 1-5: createInboundPlan → packing → placement → transport → labels.
// Then sends the labels email (#2 of the two-email flow) with FNSKU PDF +
// carton label PDF attached + Amazon FC ship-to block.
//
// POST body: { vendor, bucket, confirm: boolean }
//   confirm=false → dry-run, no SP-API calls, returns plan of what would run.
//   confirm=true  → live. IRREVERSIBLE at step 3 (placement locks destination FC).
//
// On success, lines transition awaiting-labels-ack → awaiting-pickup. The
// draft is saved. SSE-style progress is not streamed here (keep endpoint
// simple); the call can take 2-5 min for Amazon's async operations.
app.post('/api/fba/po-draft/run-inbound', async (req, res) => {
  try {
    const { vendor, bucket, confirm } = req.body || {};
    if (!vendor) return res.status(400).json({ success: false, error: 'vendor required' });
    if (!bucket) return res.status(400).json({ success: false, error: 'bucket required' });

    const poSender = require('./lib/fba-po-sender');
    const orchestrator = require('./lib/fba-inbound-orchestrator');

    const draft = poDrafts.loadCurrent();
    const targets = poDrafts.linesFor(draft, { vendor, bucket, state: 'awaiting-labels-ack' });
    if (!targets.length) {
      return res.status(400).json({ success: false, error: `No lines in state 'awaiting-labels-ack' for ${vendor}/${bucket}. Confirm dims first via /api/fba/po-draft/confirm-dims.` });
    }

    // Every targeted line in this bucket should share the same cartonDims
    // (confirm-dims stamps them bucket-wide). Use the first.
    const cartonDims = targets[0].cartonDims;
    if (!cartonDims) {
      return res.status(400).json({ success: false, error: 'cartonDims missing on awaiting-labels-ack line — did confirm-dims run?' });
    }

    const orchResult = await orchestrator.runForBucket({
      draftId: draft.draftId,
      vendor,
      bucket,
      cartonDims,
      confirm: !!confirm,
      onProgress: () => {}, // streaming can be added later
    });

    if (orchResult.dryRun) {
      return res.json({ success: true, dryRun: true, orchestrator: orchResult });
    }
    if (!orchResult.ok) {
      audit.log({ action: 'fba-po-run-inbound', success: false, vendor, bucket, draftId: draft.draftId, failedAt: orchResult.failedAt });
      return res.status(500).json({ success: false, error: `orchestrator failed at step ${orchResult.failedAt}`, orchestrator: orchResult });
    }

    // Pull final plan state for the labels email
    const plans = require('./lib/fba-inbound-plans');
    const planState = plans.load(orchResult.planKey);
    const shipment = (planState?.shipmentDetails || [])[0] || {};
    const fcCode = shipment.destination?.warehouseId || shipment.destination?.address?.city || null;
    const fcAddress = shipment.destination?.address || null;
    const fnskuPdfPath = planState?.labels?.itemLabelsPdfPath || null;
    // Transport/carton labels PDF — v2024-03-20 doesn't return box labels as a
    // separate endpoint; transport confirmation prints via the shipment's
    // partner carrier. For now attach only FNSKU PDF; carton labels come
    // from UPS APC and we'll fetch via getShipment in a later commit.
    const transportPdfPath = null;
    const poNumber = targets[0].sfPoNumber || orchResult.planKey;

    const labelResult = await poSender.sendLabelsEmail({
      vendor,
      bucket,
      lines: targets,
      poNumber,
      fcCode,
      fcAddress,
      shipmentConfirmationId: shipment.shipmentConfirmationId,
      amazonReferenceId: shipment.amazonReferenceId,
      cartonDims,
      fnskuPdfPath,
      transportPdfPath,
    });

    // State: awaiting-labels-ack → awaiting-pickup (lines await vendor "ready" reply)
    const { changed } = poDrafts.transitionLines(
      draft,
      targets.map((l) => l.lineId),
      'awaiting-pickup',
      {
        patch: {
          inboundPlan: {
            planKey: orchResult.planKey,
            shipmentConfirmationId: shipment.shipmentConfirmationId || null,
            amazonReferenceId: shipment.amazonReferenceId || null,
            fcCode,
            fcAddress,
            fnskuPdfPath,
            transportPdfPath,
          },
        },
      },
    );
    poDrafts.saveCurrent(draft);

    audit.log({
      action: 'fba-po-run-inbound',
      success: true,
      vendor, bucket,
      draftId: draft.draftId,
      planKey: orchResult.planKey,
      shipmentConfirmationId: shipment.shipmentConfirmationId || null,
      fcCode,
      labelsEmailSentTo: labelResult.to,
      lineCount: changed.length,
    });

    res.json({
      success: true,
      orchestrator: orchResult,
      labelsEmail: labelResult,
      transitionedLines: changed.length,
    });
  } catch (e) {
    audit.log({ action: 'fba-po-run-inbound', success: false, error: e.message, body: req.body });
    res.status(500).json({ success: false, error: e.message });
  }
});

// Send a vendor group. Optional `bucket` ('ready' | 'backorder' | 'sechelt')
// filters to that availability bucket so in-stock and backorder POs don't
// share an email (2026-04-23 redesign). Omit `bucket` for legacy combined
// behavior (kept for backward compat with the Telegram auto-restock path).
app.post('/api/fba/po-draft/send', async (req, res) => {
  try {
    const { vendor, bucket, force, skipEmail } = req.body || {};
    if (!vendor) return res.status(400).json({ success: false, error: 'vendor required' });
    const poSender = require('./lib/fba-po-sender');
    const budgetGuards = require('./lib/budget-guards');
    const draft = poDrafts.loadCurrent();
    const unsent = draft.lines.filter((l) =>
      l.vendor === vendor && !l.sentAt && (!bucket || l.availabilityBucket === bucket));
    if (!unsent.length) {
      return res.status(400).json({ success: false, error: `No unsent lines for vendor '${vendor}'${bucket ? ` bucket '${bucket}'` : ''}` });
    }

    // Tier-1 budget guard. Blocks the send unless the caller passes force:true.
    // Overrides are loud: audit entry + Telegram attn so spend-over-cap is
    // visible after the fact.
    const guards = budgetGuards.evaluateGuards({ draft, bucket, vendor });
    if (guards.blocks.length && !force) {
      return res.status(403).json({ success: false, error: 'budget-block', guards });
    }
    if (guards.blocks.length && force) {
      audit.log({ action: 'fba-po-send-budget-override', vendor, bucket: bucket || null, pendingCost: guards.pendingCost, blocks: guards.blocks });
      try {
        await telegram.notify('attn', `Budget override — ${vendor}${bucket ? ` (${bucket})` : ''} PO $${guards.pendingCost}`, guards.blocks.join('\n'));
      } catch {}
    }

    const result = await poSender.sendVendorGroup({ draft, vendor, bucket, skipEmail: !!skipEmail });
    poDrafts.saveCurrent(draft); // persist sentAt markers on lines
    const archivedPath = poSender.archiveIfAllSent(draft);
    if (archivedPath) {
      // All vendors sent — clear the current draft (archived copy remains)
      poDrafts.clearCurrent();
    }
    audit.log({
      action: 'fba-po-send',
      vendor,
      bucket: bucket || null,
      to: result.to,
      cc: result.cc,
      lineCount: result.lineCount,
      totalUnits: result.totalUnits,
      draftId: draft.draftId,
      archived: !!archivedPath,
      sfPoNumber: result.sfPo?.poNumber || null,
      sfPoSkipped: result.sfPo?.skipped || false,
      sfPoErrors: result.sfPo?.errors || null,
    });
    res.json({ success: true, result, archivedPath, remainingDraft: archivedPath ? null : poDrafts.summarize(poDrafts.loadCurrent()) });
  } catch (e) {
    audit.log({ action: 'fba-po-send', success: false, vendor: req.body?.vendor, bucket: req.body?.bucket, error: e.message });
    res.status(500).json({ success: false, error: e.message });
  }
});

// Send every bucket a vendor owns in priority order (ready → backorder → sechelt)
// with 60s SMTP gaps. Dashboard's "Approve All for <vendor>" calls this.
app.post('/api/fba/po-draft/send-all-buckets', async (req, res) => {
  try {
    const { vendor, force, skipEmail } = req.body || {};
    if (!vendor) return res.status(400).json({ success: false, error: 'vendor required' });
    const poSender = require('./lib/fba-po-sender');
    const budgetGuards = require('./lib/budget-guards');
    const draft = poDrafts.loadCurrent();

    // Evaluate guards per-bucket; combined cost of all buckets matters for
    // daily/weekly/exposure caps, so check the vendor-wide pending cost as well.
    const vendorGuards = budgetGuards.evaluateGuards({ draft, vendor });
    if (vendorGuards.blocks.length && !force) {
      return res.status(403).json({ success: false, error: 'budget-block', guards: vendorGuards });
    }
    if (vendorGuards.blocks.length && force) {
      audit.log({ action: 'fba-po-send-all-budget-override', vendor, pendingCost: vendorGuards.pendingCost, blocks: vendorGuards.blocks });
      try {
        await telegram.notify('attn', `Budget override — ${vendor} all-buckets PO $${vendorGuards.pendingCost}`, vendorGuards.blocks.join('\n'));
      } catch {}
    }

    const result = await poSender.sendAllBucketsForVendor({ draft, vendor, skipEmail: !!skipEmail });
    poDrafts.saveCurrent(draft);
    const archivedPath = poSender.archiveIfAllSent(draft);
    if (archivedPath) poDrafts.clearCurrent();
    audit.log({
      action: 'fba-po-send-all-buckets',
      vendor,
      draftId: draft.draftId,
      buckets: result.buckets.map((b) => ({ bucket: b.bucket, sent: b.sent, error: b.error || null, sfPoNumber: b.sfPo?.poNumber || null })),
      archived: !!archivedPath,
    });
    res.json({ success: true, result, archivedPath, remainingDraft: archivedPath ? null : poDrafts.summarize(poDrafts.loadCurrent()) });
  } catch (e) {
    audit.log({ action: 'fba-po-send-all-buckets', success: false, vendor: req.body?.vendor, error: e.message });
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── UPS direct pickup (external address, no ShipEngine label) ──────────────
//
// Used when the label was generated outside our ShipStation account — e.g.
// Amazon Send-to-Amazon inbound labels that Treeco will apply. ShipEngine
// pickup booking requires a ShipEngine label_id, which we don't have here.
// This hits UPS Developer Pickup Creation API directly.

app.post('/api/ups-pickup/book', async (req, res) => {
  try {
    const upsApi = require('./lib/ups-api');
    const { pickupAddress, pickupDate, readyTime, closeTime, boxes, trackingNumbers, customerContext } = req.body || {};
    if (!pickupAddress || !pickupDate || !readyTime || !closeTime || !boxes) {
      return res.status(400).json({ success: false, error: 'pickupAddress, pickupDate, readyTime, closeTime, boxes are required' });
    }
    const result = await upsApi.createPickup({ pickupAddress, pickupDate, readyTime, closeTime, boxes, trackingNumbers, customerContext });
    audit.log({
      action: 'ups-pickup-external',
      pickupRequestNumber: result.pickupRequestNumber,
      pickupAddress: { company: pickupAddress.companyName, city: pickupAddress.city, postal: pickupAddress.postalCode },
      pickupDate,
      boxes: boxes.quantity,
      totalWeightLb: boxes.totalWeightLb,
      trackingNumbers: trackingNumbers || null,
      success: true,
    });
    res.json({ success: true, result });
  } catch (err) {
    audit.log({ action: 'ups-pickup-external', success: false, error: err.message });
    res.status(500).json({ success: false, error: err.message, body: err.body });
  }
});

app.get('/api/fba/map-violators', (req, res) => {
  try {
    const snap = fbaSignals.loadLatestSnapshot();
    if (!snap) return res.json({ success: true, violators: [], ourViolations: [] });
    const rows = fbaSignals.rankForToday(snap.rows);
    const violators = rows.filter((r) => r.mapDecision?.action === 'competitor-below-map').map((r) => ({
      asin: r.asin,
      product: r.productName,
      brand: r.brand,
      mapPrice: r.mapCad,
      observedPrice: r.mapDecision.buyBoxPrice,
      amountBelow: r.mapDecision.violationDetails?.amountBelow,
      sellerId: r.mapDecision.buyBoxSellerId,
      observedAt: r.mapDecision.violationDetails?.observedAt,
    }));
    const ourViolations = rows.filter((r) => r.mapDecision?.action === 'violation-by-us').map((r) => ({
      asin: r.asin,
      product: r.productName,
      brand: r.brand,
      mapPrice: r.mapCad,
      ourPrice: r.mapDecision.ourPrice,
      recommendedPrice: r.mapDecision.recommendedPrice,
    }));
    // Build a ready-to-send email body for Schluter iMAP enforcement
    const today = new Date().toISOString().slice(0, 10);
    const emailBody = violators.length ? [
      `Hello Schluter iMAP Team,`,
      ``,
      `I would like to report the following observed MAP violations on Amazon.ca as of ${today}. I am a Schluter authorized reseller (via Prosol), Amazon seller CustomFlooring (merchant token ${process.env.AMAZON_SELLER_ID || ''}).`,
      ``,
      ...violators.map((v, i) =>
        `${i + 1}. ${v.product}\n   ASIN: ${v.asin}\n   MAP: CAD $${v.mapPrice?.toFixed(2)}\n   Observed offer: CAD $${v.observedPrice?.toFixed(2)}  (CAD $${v.amountBelow?.toFixed(2)} below MAP)\n   Offering seller ID: ${v.sellerId}\n   Observed at: ${v.observedAt}`
      ),
      ``,
      `Please let me know if you need additional screenshots or offer detail.`,
      ``,
      `Thank you,`,
      `CustomFlooring`,
    ].join('\n') : '';
    res.json({
      success: true,
      generatedAt: new Date().toISOString(),
      violators,
      ourViolations,
      emailBody,
      reportingEmail: 'imap@schluter.ca',
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// One-click reprice: match the Buy Box (or hold at MAP / margin floor).
// Server-side re-validates the target against the current snapshot's mapDecision
// before calling SP-API, so a stale client row can never push below MAP or floor.
app.post('/api/fba/reprice', async (req, res) => {
  try {
    const { sku, asin, price } = req.body || {};
    if (!sku) return res.status(400).json({ success: false, error: 'sku required' });
    const requested = Number(price);
    if (!Number.isFinite(requested) || requested <= 0) {
      return res.status(400).json({ success: false, error: 'price must be a positive number' });
    }

    const snap = fbaSignals.loadLatestSnapshot();
    if (!snap) return res.status(409).json({ success: false, error: 'No FBA snapshot — run the morning pull first' });
    const row = snap.rows.find((r) => r.sku === sku || (asin && r.asin === asin));
    if (!row) return res.status(404).json({ success: false, error: `SKU ${sku} not in latest snapshot` });

    const decision = row.mapDecision;
    if (!decision) return res.status(409).json({ success: false, error: 'No MAP decision available (no Buy Box data for this ASIN)' });

    // Guardrails — refuse actions where auto-repricing is explicitly unsafe.
    if (decision.action === 'override-allowed') {
      return res.status(403).json({ success: false, error: 'SKU flagged for manual override (repricer stays out)', decision });
    }
    if (decision.action === 'violation-by-us') {
      return res.status(403).json({ success: false, error: 'Current price is below MAP — fix via MAP compliance flow, not reprice', decision });
    }
    if (decision.action === 'missing-map') {
      return res.status(403).json({ success: false, error: 'Brand is MAP-enforced but no MAP on file for this ASIN', decision });
    }

    // Floor: never let the request go below recommendedPrice (which already clamps
    // to MAP and margin-floor). Requests equal or above are fine.
    const floor = decision.recommendedPrice;
    if (floor != null && requested < floor - 0.001) {
      return res.status(422).json({
        success: false,
        error: `Requested $${requested.toFixed(2)} is below safe floor $${floor.toFixed(2)} (${decision.reason || decision.action})`,
        decision,
      });
    }

    // Sanity ceiling: don't let a fat-finger 2x the current price silently go through.
    const current = row.bb?.ourPrice ?? row.yourPrice ?? null;
    if (current && requested > current * 1.5) {
      return res.status(422).json({
        success: false,
        error: `Requested $${requested.toFixed(2)} is >50% above current $${current.toFixed(2)} — aborting as fat-finger guard`,
      });
    }

    const sp = require('./lib/sp-api');
    const result = await sp.updateListingPrice(sku, requested);
    audit.log({
      action: 'fba-reprice',
      sku, asin: row.asin,
      fromPrice: current,
      toPrice: requested,
      buyBoxPrice: row.bb?.buyBoxPrice ?? null,
      mapCad: decision.mapCad,
      marginFloor: decision.marginFloor,
      decisionAction: decision.action,
      submissionId: result.submissionId,
    });
    res.json({
      success: true,
      sku, asin: row.asin,
      fromPrice: current,
      toPrice: requested,
      submissionId: result.submissionId,
      issues: result.issues,
      decision,
    });
  } catch (e) {
    audit.log({ action: 'fba-reprice', success: false, sku: req.body?.sku, error: e.message });
    res.status(500).json({ success: false, error: e.message });
  }
});

// Bulk reprice — iterates every row in the latest snapshot whose mapDecision
// is match/hold-at-map/hold-at-floor and whose recommendedPrice differs
// from our current price by >= $0.01. Same per-row safety checks as /reprice.
// SSE-style progress stream so a UI can render per-row status live; pass
// ?dryRun=1 to see what would happen without calling SP-API.
app.post('/api/fba/reprice/bulk', async (req, res) => {
  const dryRun = req.query.dryRun === '1' || req.body?.dryRun === true;
  const tierFilter = req.body?.tier || 'bb-losing'; // default: only BB-losing tier
  const maxRows = Number(req.body?.max) || 100;

  try {
    const snap = fbaSignals.loadLatestSnapshot();
    if (!snap) return res.status(409).json({ success: false, error: 'No FBA snapshot — run the morning pull first' });

    // Filter candidates: BB-losing tier, has sku + mapDecision, recommendedPrice
    // differs from current price, action in the safe set.
    const candidates = snap.rows.filter((r) => {
      if (!r.sku || !r.mapDecision) return false;
      if (tierFilter !== 'all' && r.tier !== tierFilter) return false;
      const d = r.mapDecision;
      if (!['match', 'hold-at-map', 'hold-at-floor'].includes(d.action)) return false;
      if (d.recommendedPrice == null) return false;
      const current = r.bb?.ourPrice;
      if (current == null) return false;
      if (Math.abs(current - d.recommendedPrice) < 0.01) return false;
      return true;
    }).slice(0, maxRows);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    send('status', { message: `${candidates.length} candidate(s), ${dryRun ? 'dry-run' : 'live'}` });

    const sp = require('./lib/sp-api');
    const results = [];
    for (let i = 0; i < candidates.length; i++) {
      const r = candidates[i];
      const requested = r.mapDecision.recommendedPrice;
      const current = r.bb?.ourPrice;
      const row = {
        sku: r.sku, asin: r.asin,
        fromPrice: current, toPrice: requested,
        action: r.mapDecision.action,
        ok: false, error: null, submissionId: null,
      };
      if (dryRun) {
        row.ok = true;
        row.dryRun = true;
      } else {
        try {
          const result = await sp.updateListingPrice(r.sku, requested);
          row.ok = true;
          row.submissionId = result.submissionId;
          audit.log({
            action: 'fba-reprice-bulk',
            sku: r.sku, asin: r.asin,
            fromPrice: current, toPrice: requested,
            buyBoxPrice: r.bb?.buyBoxPrice,
            decisionAction: r.mapDecision.action,
            submissionId: result.submissionId,
          });
        } catch (e) {
          row.error = e.message;
          audit.log({ action: 'fba-reprice-bulk', success: false, sku: r.sku, error: e.message });
        }
      }
      results.push(row);
      send('row', { index: i + 1, total: candidates.length, ...row });
    }

    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.length - okCount;
    send('complete', {
      success: true,
      dryRun,
      totalCandidates: candidates.length,
      ok: okCount,
      failed: failCount,
      results,
    });
    res.end();
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/fba/buybox/pull', async (req, res) => {
  if (fbaPullActive) return res.status(409).json({ error: 'FBA pull already in progress' });
  fbaPullActive = true;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  try {
    send('status', { message: 'Pulling Buy Box data (batches of 20, 30s apart)...' });
    const { main: pullBuyBox } = require('./scripts/fba/pull-buybox');
    const origLog = console.log;
    console.log = (...args) => { send('progress', { line: args.join(' ') }); origLog(...args); };
    try { await pullBuyBox(); } finally { console.log = origLog; }
    const snap = fbaSignals.loadLatestSnapshot();
    const rows = snap ? fbaSignals.rankForToday(snap.rows) : [];
    const byTier = {};
    for (const r of rows) (byTier[r.tier] ||= []).push(r);
    audit.log({ action: 'fba-buybox-pull', success: true, asinCount: rows.length, bbLosing: (byTier['bb-losing'] || []).length });
    send('complete', { success: true, bbLosing: (byTier['bb-losing'] || []).length });
    res.end();
  } catch (e) {
    audit.log({ action: 'fba-buybox-pull', success: false, error: e.message });
    send('error', { error: e.message });
    res.end();
  } finally {
    fbaPullActive = false;
  }
});

app.post('/api/fba/signals/pull', async (req, res) => {
  if (fbaPullActive) {
    return res.status(409).json({ error: 'FBA signal pull already in progress' });
  }
  fbaPullActive = true;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  try {
    send('status', { message: 'Requesting GET_FBA_INVENTORY_PLANNING_DATA from Amazon...' });
    const { main: pullInventoryPlanning } = require('./scripts/fba/pull-inventory-planning');
    const origLog = console.log;
    console.log = (...args) => { send('progress', { line: args.join(' ') }); origLog(...args); };
    try {
      await pullInventoryPlanning();
      // Also pull the broader restock-recs report — this is what actually backs
      // Amazon's Restock page UI and includes SKUs the planning report omits.
      send('status', { message: 'Now requesting GET_RESTOCK_INVENTORY_RECOMMENDATIONS_REPORT (fuller restock list)...' });
      try {
        const { main: pullRestockRecs } = require('./scripts/fba/pull-restock-recs');
        await pullRestockRecs();
      } catch (e) {
        // Don't fail the whole call — planning data is still usable as a fallback.
        send('progress', { line: `⚠ restock-recs pull failed: ${e.message} — falling back to planning-only` });
      }
    } finally {
      console.log = origLog;
    }
    const snap = fbaSignals.loadLatestSnapshot();
    const rows = snap ? fbaSignals.rankForToday(snap.rows) : [];
    const byTier = {};
    for (const r of rows) (byTier[r.tier] ||= []).push(r);
    audit.log({ action: 'fba-signal-pull', success: true, rowCount: rows.length, tierCounts: Object.fromEntries(Object.entries(byTier).map(([k, v]) => [k, v.length])) });
    send('complete', { success: true, rowCount: rows.length });
    res.end();
  } catch (e) {
    audit.log({ action: 'fba-signal-pull', success: false, error: e.message });
    send('error', { error: e.message });
    res.end();
  } finally {
    fbaPullActive = false;
  }
});

app.get('/api/logs', (req, res) => {
  const limit = parseInt(req.query.limit || '100', 10);
  const logs = audit.readRecent(limit);
  res.json({ success: true, logs });
});

// ── Health ───────────────────────────────────────────────────────────────────

app.get('/api/scheduled-run', (req, res) => {
  const logs = audit.readRecent(50);
  const lastRun = logs.find(l => l.action === 'pipeline-complete' || l.action === 'pipeline-start');
  res.json({
    lastRun: lastRun || null,
    nextRun: '07:00 / 10:00 / 12:00 / 13:30 stage · 14:00 email · 14:30 pickups · 15:00 digest (ET weekdays)',
    paused: opsState.isPaused(),
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    env: {
      shipstation_v1: !!(process.env.SHIPSTATION_API_KEY && process.env.SHIPSTATION_API_SECRET),
      shipstation_v2: !!process.env.SHIPSTATION_V2_API_KEY,
      prosol: !!(process.env.PROSOL_EMAIL && process.env.PROSOL_PASSWORD),
      canada_post: !!(process.env.CANADA_POST_API_KEY && process.env.CANADA_POST_API_SECRET),
      salesforce: !!(process.env.SALESFORCE_USERNAME && process.env.SALESFORCE_PASSWORD),
      shopify: !!(process.env.SHOPIFY_STORE && process.env.SHOPIFY_ACCESS_TOKEN),
    },
  });
});

// ── Start ────────────────────────────────────────────────────────────────────

// ── Autonomous schedule (node-cron, America/Toronto) ─────────────────────────
//
// Replaces the old 10-min dry-run interval with purposeful phase-specific ticks:
//   07:00, 10:00, 12:00, 13:30, 13:50 ET — stage + buy + POs (idempotent, skips no-ops).
//     Each pass first asks ShipStation to import new store orders (lib/store-refresh.js).
//   14:00 + 20:00 ET DAILY — email Kaitlyn sweep (one email per warehouse).
//     Two ticks, and daily rather than weekdays-only, because a label bought
//     after the day's only tick used to never be emailed at all (2026-07-21).
//   14:30 ET — pickup sweep (one pickup per warehouse+carrier for next biz day)
//   15:00 ET — daily digest Telegram
//   08:00 ET — morning stale-tracker scan (alerts if anything needs attention)
//   10:00 ET Sat — weekend stale scan so Monday isn't a surprise

const cron = require('node-cron');
const TZ = { timezone: 'America/Toronto' };

async function runCronPipeline(source, phases, { waitForIdleMs = 0, heldOnly = false } = {}) {
  // A tick that must not be lost (the warehouse email) waits for a running pass
  // to finish instead of skipping the whole day's run.
  const waitUntil = Date.now() + waitForIdleMs;
  while (pipelineActive && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 15_000));
  if (pipelineActive) { console.log(`[cron ${source}] skipped — pipeline already running`); return; }
  if (opsState.isPaused()) { console.log(`[cron ${source}] skipped — OPS paused`); return; }
  pipelineActive = true;
  try {
    await runPipeline({ phases, source: `cron:${source}`, heldOnly });
  } catch (err) {
    console.error(`[cron ${source}] error:`, err.message);
    telegram.notify('halt', `Cron ${source} crashed`, err.message).catch(() => {});
  } finally {
    pipelineActive = false;
  }
}

// Dev/smoke-test kill-switch: set DISABLE_CRON=1 to skip all scheduled work
// and Telegram bot polling. Use when running a second instance of this server
// for testing so it doesn't collide with the production cron + bot on the
// Mac Mini.
const CRON_DISABLED = process.env.DISABLE_CRON === '1';
const schedule = CRON_DISABLED ? (() => ({ stop() {} })) : cron.schedule.bind(cron);
if (CRON_DISABLED) console.warn('⚠️  DISABLE_CRON=1 — all scheduled jobs + telegram bot polling are OFF (dev/smoke mode)');

// Stage + Buy + POs ticks (idempotent — state file ensures nothing duplicates)
schedule('0 7 * * 1-5',  () => runCronPipeline('07:00-stage', ['stage', 'buy', 'pos']), TZ);
schedule('0 10 * * 1-5', () => runCronPipeline('10:00-stage', ['stage', 'buy', 'pos']), TZ);
schedule('0 12 * * 1-5', () => runCronPipeline('12:00-stage', ['stage', 'buy', 'pos']), TZ);
schedule('30 13 * * 1-5', () => runCronPipeline('13:30-stage', ['stage', 'buy', 'pos']), TZ);
// Last call before the 14:00 warehouse email (Mac 2026-11-09): orders placed late
// morning BC make the same-day email instead of waiting for tomorrow's 07:00.
schedule('50 13 * * 1-5', () => runCronPipeline('13:50-stage', ['stage', 'buy', 'pos']), TZ);

// Email sweep — after last stage tick.
// DAILY, not weekdays-only: labels get bought on weekends by manual/telegram
// runs, and a weekend buy used to have no email tick until Monday.
// Waits up to 20 min for the 13:50 pass rather than skipping the day's email.
schedule('0 14 * * *', () => runCronPipeline('14:00-email', ['email'], { waitForIdleMs: 20 * 60_000 }), TZ);

// NOTE (2026-09-01, Mac): there used to be a second email tick at 20:00 ET here,
// added after the 2026-07-21 bug where the 14:00 tick was the day's ONLY email run
// and five labels bought later that day were never emailed at all (order 1316 sat
// unshipped for six days). It worked, but 20:00 ET is a useless hour to reach a
// warehouse — every branch is shut, nobody reads it until morning, and the goods
// do not move any sooner. Mac's call: lump those into the next day instead.
// The cross-day net is now the hourly orphan sweep below, which unlike phaseEmail
// reads PRIOR days' ops-state and so can still rescue yesterday's labels. It is
// windowed to business hours, so a label bought at 16:30 ET gets its warehouse
// email at 07:15 the next morning rather than at 20:00 the same night.

// Pickup sweep — books one pickup per (warehouse,carrier) for next biz day
schedule('30 14 * * 1-5', () => runCronPipeline('14:30-pickups', ['pickups'], { waitForIdleMs: 15 * 60_000 }), TZ);

// PO retry (Mac 2026-12-28: a branch email never says "PO: N/A"). An Amazon PO waits
// on Amazon's tax data; the passes above only retry it when they staged something new.
// Does nothing unless a box is waiting. Emails the orders the 14:00 tick held; a prior
// day's held order goes out with the :15 orphan sweep. The 17:05 run says what is left.
async function retryWaitingPos({ last = false } = {}) {
  const poGuard = require('./lib/po-email-guard');
  const held = () => poGuard.heldForPo(opsState.load());
  if (!held().length && !poGuard.pendingPoBoxes()) return;
  await runCronPipeline('po-retry', held().length ? ['pos', 'email'] : ['pos'], { waitForIdleMs: 3 * 60_000, heldOnly: true });
  if (!last || !held().length) return;
  const labels = opsState.load().phases.buy.labels || {};
  const left = held().map((id) => labels[id]?.orderNumber || id);
  await telegram.notify('attn', `${left.length} order(s) not sent to the branch today: no PO`, `${left.join('\n')}\n\nThey go out with the PO as soon as it exists.`);
}
const poRetry = (opts) => retryWaitingPos(opts).catch((e) => console.error('[po-retry]', e.message));
schedule('5 8-13,15,16 * * *', () => poRetry(), TZ);
schedule('12,45 14 * * *', () => poRetry(), TZ);
schedule('5 17 * * *', () => poRetry({ last: true }), TZ);

// Daily digest at 15:00 — pure notification, reads today's ops-state
schedule('0 15 * * 1-5', async () => {
  const state = opsState.load();
  const s = opsState.summarize(state);
  const g = ghostStatus();
  const attn = s.errorCount > 0 ? ` · ⚠ ${s.errorCount} error(s)` : '';
  let ghostLine = `Ghost: ${g.count} outstanding`;
  if (g.count > 0) {
    const oldestDate = g.oldest?.createdAt ? String(g.oldest.createdAt).slice(0, 10) : '?';
    const overdueFlag = g.maxOverdue > 0 ? ` · ⚠ ${g.maxOverdue}d overdue` : '';
    ghostLine += ` (oldest ${oldestDate}, $${g.exposure.toFixed(2)} exposure${overdueFlag})`;
  }
  // Today's mismap/unshipped count from the stage audit (ops-state doesn't store
  // the rejected list — the detail is in the real-time "NOT shipped" alerts).
  let rejected = 0;
  try {
    const auditPath = path.join(__dirname, 'data', 'audit.jsonl');
    const today = opsState.today();
    for (const ln of fs.readFileSync(auditPath, 'utf8').split('\n')) {
      if (!ln.trim()) continue;
      try { const e = JSON.parse(ln); if (e.action === 'pipeline-stage' && String(e.timestamp || '').slice(0, 10) === today) rejected = e.manualReviewCount || 0; } catch {}
    }
  } catch {}
  const poNumbers = [...new Set(Object.values(state.phases.pos.byTracking || {}).map((p) => p.poNumber))];
  const heldCount = heldRebuys.list().length;

  // Tight, human, no per-order product dump. Mismaps headlined; detail lives in
  // the real-time consolidated "NOT shipped" alerts.
  const body = [
    `Today — ${s.staged} shipped${s.totalLabelCost ? ` ($${s.totalLabelCost})` : ''}${s.costWarnings ? ` · ⚠${s.costWarnings} cost` : ''} · ${s.posCreated} POs${poNumbers.length ? ` (${poNumbers.join(', ')})` : ''} · ${s.emailsSent} emails · ${s.pickupsBooked} pickups`,
    rejected ? `⚠️ ${rejected} order${rejected === 1 ? '' : 's'} NOT shipped — mismap/unmapped (see the NOT-shipped alerts)` : null,
    ghostLine,
    heldCount ? `⏸️ ${heldCount} held re-buy(s) awaiting /buy approval (see /held)` : null,
    s.errorCount ? `⚠ ${s.errorCount} error(s) — last: [${s.lastError?.phase}] ${s.lastError?.reason}` : null,
    'http://localhost:3456',
  ].filter(Boolean).join('\n');
  const sev = (s.errorCount > 0 || g.maxOverdue > 0 || rejected > 0 || heldCount > 0) ? 'attn' : 'ok';
  await telegram.notify(sev, `Daily digest — ${s.date}`, body);
}, TZ);

// Morning stale-tracker scan — alerts if anything stuck overnight.
// Customers expect delivery within ~7 days, so we escalate hanging shipments at
// 4 days (not 5) — that buffers against weekends eating the window before the
// 5-day auto-rebooker (lib/auto-rebooker.js) kicks in.
const SERIOUS_HANGING_DAYS = 4;
async function morningStaleScan(source) {
  try {
    const { scanStaleShipments } = require('./lib/stale-tracker');
    const { buildDigest, loadState, saveState } = require('./lib/stale-digest');
    // 30-day window (not 14): a label that hangs past day 14 used to drop out of
    // this scan entirely — no alert, no pickup attempt — so aged stranded
    // shipments went invisible (this is how a 25-day WGRF shipment hid in June
    // 2026 and had to be found by hand). 30 days covers the Amazon A-to-Z horizon.
    const scan = await scanStaleShipments({ days: 30 });

    // ONE digest, not the three separate messages this used to send. The scan was
    // always correct; the problem was that it re-listed the same ~30 parcels every
    // weekday, so a genuinely new strand had no way to stand out and order 1316
    // sat six days until the customer chased it. buildDigest names what is NEW,
    // collapses what is already known to a count, and stays quiet when nothing
    // changed — with a floor so a standing problem still resurfaces.
    const d = buildDigest({ scan, state: loadState(), now: new Date(), seriousDays: SERIOUS_HANGING_DAYS });
    saveState(d.state);
    if (!d.shouldSend) return;
    await telegram.notify(d.severity, d.subject, d.body);
  } catch (err) {
    await telegram.notify('attn', `Morning stale scan failed (${source})`, err.message);
  }
}
schedule('0 8 * * 1-5', () => morningStaleScan('08:00 weekday'), TZ);

// Sample-order watchdog. Samples carry no SKU, so every other watchdog here is
// blind to them -- they key off a label or a warehouse and a sample order has
// neither. Order 1353 sat five weeks and burned three labels with no alert.
// Emails rather than Telegram: Mac triages email.
async function sampleWatch(source) {
  try {
    const { scanSamples, scanFollowUps, buildSampleDigest, loadState, saveState } = require('./lib/sample-watch');
    const state = loadState();
    const now = new Date();
    const scan = await scanSamples({ state });
    const { followUps } = await scanFollowUps({ state, now });
    const d = buildSampleDigest({ scan, followUps, state, now });
    saveState(d.state);
    audit.log({ action: 'sample-watch', source, open: (scan.orders || []).length, followUps: followUps.length, sent: d.shouldSend, counts: d.counts || null });
    if (!d.shouldSend) return;
    const { sendEmail } = require('./lib/emailer');
    await sendEmail({ to: process.env.SAMPLE_WATCH_EMAIL || 'mac@customfc.ca', subject: d.subject, text: d.body });
  } catch (err) {
    await telegram.notify('attn', `Sample watch failed (${source})`, err.message);
  }
}
schedule('30 8 * * 1-5', () => sampleWatch('08:30 weekday'), TZ);

// Sample desk (lib/sample-desk.js): asks the vendor for each sample order, reads the replies, buys the UPS label,
// books the dock pickup, fulfils. Mac 2026-11-04 (#1446): "i want the pipeline to handle these ... and handle the
// back and forth". Every 30 min, 07:10-18:40 BC. Shadow (logs only) unless SAMPLE_DESK_LIVE=1.
let sampleDeskBusy = false;
let sampleDeskFailMailed = null;
// Floor desk (lib/floor-desk.js) runs right after it in the same slot: same state file, same dock pickups, so never
// concurrently. 1 to 3 box flooring orders -> UPS labels from the vendor dock, pickup, vendor email, Shopify fulfil.
// Shadow (logs only) unless FLOOR_DESK_LIVE=1.
let floorDeskFailMailed = null;
async function floorDeskPass() {
  if (process.env.FLOOR_DESK_LIVE !== '1') return;
  try { await require('./lib/floor-desk').tick({ live: true, log: (s) => console.log(`[floor-desk] ${s}`) }); }
  catch (err) {
    console.error('[floor-desk] failed:', err.message);
    audit.log({ action: 'floor-desk-failed', error: String(err.message).slice(0, 500) });
    const day = new Date().toISOString().slice(0, 10);
    if (floorDeskFailMailed !== day) {
      floorDeskFailMailed = day;
      require('./lib/emailer').sendEmail({ to: process.env.SAMPLE_DESK_EMAIL || 'mac@customfc.ca', subject: 'Floor desk is failing', text: `The floor desk pass failed: ${err.message}\n\nParcel flooring orders are not being shipped until this is fixed. It retries every 30 minutes; this email goes out once a day.` }).catch(() => {});
    }
  }
}
// Floor stock check (lib/floor-stockcheck.js): every flooring order the floor desk is not shipping itself gets a
// stock-check email to its supplier, and the supplier's answer goes to Mac (#1524, Mac 2026-12-21). Same slot, after
// the floor desk, so an order the floor desk takes is never asked twice. Shadow unless FLOOR_STOCKCHECK_LIVE=1.
let floorStockcheckFailMailed = null;
async function floorStockcheckPass() {
  if (process.env.FLOOR_STOCKCHECK_LIVE !== '1') return;
  try { await require('./lib/floor-stockcheck').tick({ live: true, log: (s) => console.log(`[floor-stockcheck] ${s}`) }); }
  catch (err) {
    console.error('[floor-stockcheck] failed:', err.message);
    audit.log({ action: 'floor-stockcheck-failed', error: String(err.message).slice(0, 500) });
    const day = new Date().toISOString().slice(0, 10);
    if (floorStockcheckFailMailed !== day) {
      floorStockcheckFailMailed = day;
      require('./lib/emailer').sendEmail({ to: process.env.SAMPLE_DESK_EMAIL || 'mac@customfc.ca', subject: 'Floor stock check is failing', text: `The floor stock check pass failed: ${err.message}\n\nFlooring orders are not getting supplier stock checks until this is fixed. It retries every 30 minutes; this email goes out once a day.` }).catch(() => {});
    }
  }
}
schedule('10,40 7-18 * * *', async () => {
  if (sampleDeskBusy) return;
  if (process.env.SAMPLE_DESK_LIVE !== '1') { sampleDeskBusy = true; try { await floorDeskPass(); await floorStockcheckPass(); } finally { sampleDeskBusy = false; } return; }
  sampleDeskBusy = true;
  try { await require('./lib/sample-desk').tick({ live: true, log: (s) => console.log(`[sample-desk] ${s}`) }); }
  catch (err) {
    console.error('[sample-desk] failed:', err.message);
    audit.log({ action: 'sample-desk-failed', error: String(err.message).slice(0, 500) });
    const day = new Date().toISOString().slice(0, 10);
    if (sampleDeskFailMailed !== day) {
      sampleDeskFailMailed = day;
      require('./lib/emailer').sendEmail({ to: process.env.SAMPLE_DESK_EMAIL || 'mac@customfc.ca', subject: 'Sample desk is failing', text: `The sample desk pass failed: ${err.message}\n\nSample orders are not being asked for or answered until this is fixed. It retries every 30 minutes; this email goes out once a day.` }).catch(() => {});
    }
  }
  try { await floorDeskPass(); await floorStockcheckPass(); } finally { sampleDeskBusy = false; }
}, TZ);
schedule('0 10 * * 6', () => morningStaleScan('10:00 Saturday'), TZ);
schedule('0 10 * * 0', () => morningStaleScan('10:00 Sunday'), TZ); // weekend pileups must not wait until Monday to surface

// Auto-rebooker — rescues genuinely-stuck shipments (hanging >= 5 days) by
// cancelling the spent pickup binding and rebooking a fresh pickup (zero-spend,
// no ghost label). Order-aware guards skip phantom/leftover labels on already-
// delivered orders. SHADOW by default: it Telegrams what it WOULD rebook and
// executes nothing until AUTO_REBOOK_LIVE=1 — because our V2 tracking signal has
// been caught disagreeing with the carrier, so the logic is validated against
// reality first. See lib/auto-rebooker.js.
async function autoRebookSweep(source) {
  try {
    const { runAutoRebooker } = require('./lib/auto-rebooker');
    const r = await runAutoRebooker();
    // Manual drop-off groups (Sechelt Purolator) never get a pickup booked; the
    // crew has to drop the box at the depot, so name the orders instead.
    const dropLines = (r.dropOff || []).map(x => `📦 ${x.warehouseName} ${x.carrier} ×${x.count} (oldest ${x.oldest}d): ${x.orders.slice(0, 4).join(', ')} — no carrier pickup here, the crew needs to drop it off`);
    if (r.live) {
      if (r.rebooked.length || r.locked.length || r.failed.length || dropLines.length) {
        const body = [
          ...r.rebooked.map(x => `✓ ${x.warehouseName} ${x.carrier} → ${x.confirmation || x.pickupId}${x.lockedRiding ? ` (+${x.lockedRiding} locked riding along)` : ''}`),
          ...r.locked.map(x => `🔒 ${x.warehouseName} ${x.carrier} ×${x.count} (oldest ${x.oldest}d): ${x.orders.slice(0, 3).join(', ')} — book a warehouse-level pickup`),
          ...r.failed.map(x => `✗ ${x.warehouseName} ${x.carrier} ×${x.count}: ${String(x.error).slice(0, 90)}`),
          ...dropLines,
        ].join('\n');
        const sev = (r.locked.length || r.failed.length || dropLines.length) ? 'attn' : 'ok';
        const dropTitle = dropLines.length ? `, ${r.dropOff.length} need drop-off` : '';
        await telegram.notify(sev, `Auto-rebooker [LIVE] — ${r.rebooked.length} rebooked, ${r.locked.length} locked, ${r.failed.length} failed${dropTitle}`, `${body}\n\nSkipped ${r.skipped.length} (delivered / phantom / 0-item).`);
      }
    } else if (r.wouldRebook.length || r.skipped.length || dropLines.length) {
      const wb = [...r.wouldRebook.map(x => `• ${x.warehouseName} ${x.carrier} ×${x.count} (oldest ${x.oldest}d): ${x.orders.slice(0, 4).join(', ')}${x.orders.length > 4 ? '…' : ''}`), ...dropLines].join('\n');
      const sk = r.skipped.slice(0, 10).map(x => `• ${x.order} (${x.age}d) — ${x.reason}`).join('\n');
      await telegram.notify('debug', `Auto-rebooker [SHADOW] — would rebook ${r.wouldRebook.length} group(s)`, `${wb || '(none)'}\n\nGuard skipped ${r.skipped.length}:\n${sk}${r.skipped.length > 10 ? `\n…and ${r.skipped.length - 10} more` : ''}\n\nValidate, then set AUTO_REBOOK_LIVE=1 to act.`);
    }
  } catch (err) {
    await telegram.notify('attn', `Auto-rebooker failed (${source})`, err.message);
  }
}
schedule('30 8 * * *', () => autoRebookSweep('08:30 daily'), TZ); // after the morning scan; SHADOW until AUTO_REBOOK_LIVE=1

// Stale-parcel reminder — 09:30 ET weekdays. Asks a Prosol branch to confirm a
// PUROLATOR parcel that has a paid label and still no carrier scan after 4
// business days. Purolator only: Puro collects from every Prosol branch daily,
// so 4 business days means 4 trucks it could have gone on — which is what makes
// the ask fair. CP has no scan visibility at all and walleted UPS is dead.
// One email per branch, each parcel raised ONCE, then escalated to Mac.
// SHADOW until STALE_REMINDER_LIVE=1. See lib/stale-parcel-reminder.js.
schedule('30 9 * * 1-5', () => {
  const { runReminderSweep } = require('./lib/stale-parcel-reminder');
  runReminderSweep().catch((e) => console.error('[stale-reminder] tick failed:', e.message));
}, TZ);

// Orphan-email sweep — hourly. THE BACKSTOP for bought-but-never-emailed
// labels, whatever the cause: a run that died after pos, or a label bought
// outside an email tick. It covers every buy path, including /api/labels/buy
// and telegram /buy which bypass runPipeline entirely.
// Auto-sends within ORPHAN_SWEEP_SEND_DAYS (14), reports out to
// ORPHAN_SWEEP_DETECT_DAYS (60) so nothing ages out silently, and keeps
// re-alerting daily while anything is outstanding. SHADOW until
// ORPHAN_SWEEP_LIVE=1. See lib/orphan-email-sweep.js.
// Windowed to 07:15–17:15 ET (was every hour). Outside business hours it would
// only fire warehouse emails nobody can act on until morning, which is exactly
// what the retired 20:00 catchup did. Anything bought after the last tick is
// picked up at 07:15 the next day — the sweep reads prior days' state, so
// nothing is lost by waiting.
schedule('15 7-17 * * *', () => {
  const { orphanSweepTick } = require('./lib/orphan-email-sweep');
  orphanSweepTick('hourly').catch((e) => console.error('[orphan-sweep] tick failed:', e.message));
}, TZ);

// Integration health monitor — 06:30 ET daily (before the 07:00 pipeline).
// Probes the upstream pipes (ShipStation store syncs, PO/Salesforce, mail
// watcher) and Telegrams LOUD on any failure, so a dead connection surfaces the
// morning it breaks instead of by accident days later. Read-only. See
// lib/integration-health.js.
schedule('30 6 * * *', () => {
  const { healthCheckTick } = require('./lib/integration-health');
  healthCheckTick('06:30 daily').catch((e) => console.error('[integration-health] tick failed:', e.message));
}, TZ);

// Buyer-cancellation poller — every 15 min, detects cancel requests on
// unshipped MFN orders before they ship. See scripts/ops/poll-cancellations.js.
async function pollCancellations(source) {
  try {
    const { main } = require('./scripts/ops/poll-cancellations');
    await main();
  } catch (err) {
    console.error(`[cancel-poll ${source}] failed:`, err.message);
    await telegram.notify('debug', `Cancel poller failed (${source})`, err.message);
  }
}
schedule('*/15 * * * *', () => pollCancellations('15-min'), TZ);

// Pickup runner (lib/pickup-runner.js, PICKUP-ZONES-PLAN.md section 3): every 15 min, runs every pickup order
// (Coast truck, counter pickups, split trims). SHADOW unless PICKUP_RUNNER_LIVE=coast|all; in SHADOW Mac gets one
// digest a day at 16:00 BC (19:00 ET) of what it would have done. Never runs while the pipeline is running.
function pickupIo() {
  const { graphql } = require('./lib/shopify-graphql');
  const pio = require('./lib/pickup-io');
  const gql = async (q, v) => (await graphql(q, v)).data;
  const raw = async (q, v) => graphql(q, v);
  return {
    gql,
    sendEmail: (m) => require('./lib/emailer').sendEmail(m),
    fulfill: (ids) => pio.fulfill(raw, ids),
    markReady: (ids) => pio.markReady(raw, ids),
    reportReady: (ids, note) => pio.reportReady(raw, ids, note),
    moveToCounter: (ids, loc) => pio.moveToCounter(raw, ids, loc),
    refundTrims: (order, lines) => pio.refundTrims(raw, order, lines),
    branchStock: async (lines, code, branches) => {
      const { ProsolClientV2 } = require('./scripts/shipstation/prosol-client-v2');
      const c = new ProsolClientV2();
      try { await c.init(); return await pio.branchStock(c, lines, code, branches); } finally { try { await c.close(); } catch {} }
    },
    ensurePo: (orderName) => pio.ensurePo(orderName, require('./lib/shopify-sf'), require('./lib/salesforce')),
    // hello@ through the CS agent's Graph client (same as the Amazon inbox); absent on a laptop, so no reply reading there
    branchReplies: (orderName, rec) => {
      const yf = process.env.YF_CS_DIR || '/Users/fred/yourfloors-cs';
      require(path.join(yf, 'lib', 'env.js'));
      return pio.branchReplies(require(path.join(yf, 'lib', 'graph-mail.js')), orderName, rec);
    },
    log: (o) => audit.log(o),
  };
}
let pickupRunnerBusy = false;
// A runner error only ever reached the console, so the one part nobody can see failing — reading the branch's
// "it's ready" reply out of hello@ — could stay broken for days while every pickup quietly reverted to Mac's
// one-tap. Page once an hour per distinct failure instead (Graph 504s are transient; a real outage repeats).
let lastPickupErrAlert = { sig: '', at: 0 };
async function alertPickupErrors(source, errors) {
  const sig = [...new Set(errors.map((e) => `${e.key || e.order}: ${String(e.error).slice(0, 80)}`))].sort().join(' | ');
  if (sig === lastPickupErrAlert.sig && Date.now() - lastPickupErrAlert.at < 3600e3) return;
  lastPickupErrAlert = { sig, at: Date.now() };
  await telegram.notify('attn', `Pickup runner: ${errors.length} error${errors.length === 1 ? '' : 's'} (${source})`,
    `${sig}\n\nCounter pickups fall back to the one-tap links until this clears.\n${publicBaseUrl()}`);
}
async function runPickupRunner(source) {
  if (pipelineActive || pickupRunnerBusy) return;
  pickupRunnerBusy = true;
  try {
    const r = await require('./lib/pickup-runner').run({ io: pickupIo() });
    if (r.performed.length || r.errors.length) audit.log({ action: 'pickup-runner-tick', source, performed: r.performed, errors: r.errors });
    if (r.errors.length) {
      console.error('[pickup-runner]', JSON.stringify(r.errors).slice(0, 500));
      await alertPickupErrors(source, r.errors).catch((e) => console.error('[pickup-runner] alert failed:', e.message));
    }
  } catch (err) {
    console.error(`[pickup-runner ${source}] failed:`, err.message);
    await alertPickupErrors(source, [{ key: 'run', error: err.message }]).catch(() => {});
  } finally { pickupRunnerBusy = false; }
}
schedule('*/15 * * * *', () => runPickupRunner('15-min'), TZ);

// Counter returns (lib/counter-returns.js, Mac 2026-11-29 after #1445 sat unrefunded 17 days): every approved Shopify
// return on a Prosol counter-pickup order. Asks the branch on the pickup thread whether it came back, refunds on their
// yes (returnRefund, tax-in price less the restocking fee), closes the return, emails the customer + asks Kaitlyn for
// the PO credit. Unclear replies, holds and silence go to Mac with taps (/counter-returns/:action). Every 30 min;
// SHADOW (records only, sends nothing) unless COUNTER_RETURNS_LIVE=1. Never while the pipeline runs.
let counterReturnsBusy = false;
// Errors email Mac once a day per distinct failure (alerts go by email, not Telegram).
let lastCounterReturnsAlert = { sig: '', at: 0 };
async function alertCounterReturns(source, errors) {
  const sig = [...new Set(errors.map((e) => `${e.order || ''} ${e.key}: ${String(e.error).slice(0, 120)}`))].sort().join('\n');
  if (sig === lastCounterReturnsAlert.sig && Date.now() - lastCounterReturnsAlert.at < 86400e3) return;
  lastCounterReturnsAlert = { sig, at: Date.now() };
  await require('./lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject: `Counter returns: ${errors.length} error${errors.length === 1 ? '' : 's'} (${source})`,
    text: `${sig}\n\nThe return stays where it was and is retried every 30 min.` });
}
async function runCounterReturns(source) {
  if (pipelineActive || counterReturnsBusy) return;
  counterReturnsBusy = true;
  try {
    const r = await require('./lib/counter-returns').run({ io: require('./lib/counter-returns').createIo() });
    if (r.performed.length || r.errors.length) audit.log({ action: 'counter-returns-tick', source, performed: r.performed, errors: r.errors });
    if (r.errors.length) {
      console.error('[counter-returns]', JSON.stringify(r.errors).slice(0, 500));
      await alertCounterReturns(source, r.errors).catch(() => {});
    }
  } catch (err) {
    console.error(`[counter-returns ${source}] failed:`, err.message);
    await alertCounterReturns(source, [{ key: 'run', error: err.message }]).catch(() => {});
  } finally { counterReturnsBusy = false; }
}
schedule('7,37 * * * *', () => runCounterReturns('30-min'), TZ);

// Shopify return requests (lib/shopify-returns.js, Mac 2026-12-11 after #1481-R1 sat REQUESTED 9 days): every
// REQUESTED return gets the Amazon returns policy. No carrier scan = decline + order-autocancel; cheap/consumable =
// approve, refund Shopify's suggested amount, close, email from hello@; worth getting back = approve + the #1476
// mail-back email to the branch that shipped it (counter-returns runs it from there); anything else = Mac, once.
// Still REQUESTED after 24 h = listed to Mac daily. Every 30 min; SHADOW (state only) unless SHOPIFY_RETURNS_LIVE=1.
let shopifyReturnsBusy = false;
let lastShopifyReturnsAlert = { sig: '', at: 0 };
async function runShopifyReturns(source) {
  if (pipelineActive || shopifyReturnsBusy) return;
  shopifyReturnsBusy = true;
  try {
    const sr = require('./lib/shopify-returns');
    const r = await sr.run({ io: sr.createIo() });
    if (r.performed.length || r.errors.length || r.held.length) audit.log({ action: 'shopify-returns-tick', source, live: r.live, performed: r.performed, held: r.held.map((h) => h.return), errors: r.errors });
    if (r.errors.length) {
      console.error('[shopify-returns]', JSON.stringify(r.errors).slice(0, 500));
      const sig = [...new Set(r.errors.map((e) => `${e.order || ''} ${e.key}: ${String(e.error).slice(0, 120)}`))].sort().join('\n');
      if (sig !== lastShopifyReturnsAlert.sig || Date.now() - lastShopifyReturnsAlert.at >= 86400e3) {
        lastShopifyReturnsAlert = { sig, at: Date.now() };
        await require('./lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject: `Shopify returns: ${r.errors.length} error${r.errors.length === 1 ? '' : 's'} (${source})`,
          text: `${sig}\n\nNothing past the failed step was done; it is retried every 30 min (a money or email step that may have happened is held, never retried).` }).catch(() => {});
      }
    }
  } catch (err) {
    console.error(`[shopify-returns ${source}] failed:`, err.message);
  } finally { shopifyReturnsBusy = false; }
}
schedule('22,52 * * * *', () => runShopifyReturns('30-min'), TZ);

// Amazon returns autopilot (lib/amazon-returns-autopilot.js, docs/RETURNS.md): every open MFN return gets a refund
// without return (cheap / consumable), a prepaid Purolator label to the branch that shipped it (refund on first scan),
// or a hold Mac approves with one tap. Every 2 h, 06:40-16:40 BC. SHADOW unless RETURNS_AUTOPILOT_LIVE=1; Salesforce
// RMAs only with RETURNS_SF_LIVE=1. SHADOW keeps the last result in data/returns-autopilot-shadow.json and sends nothing.
let returnsAutopilotBusy = false;
async function runReturnsAutopilot(source) {
  if (returnsAutopilotBusy) return;
  returnsAutopilotBusy = true;
  const live = process.env.RETURNS_AUTOPILOT_LIVE === '1';
  try {
    const out = await require('./lib/amazon-returns-autopilot').run({ io: require('./lib/amazon-returns-io').createIo(), live });
    if (live) {
      if (out.actions.length || out.errors.length) audit.log({ action: 'returns-autopilot-tick', source, actions: out.actions, held: out.held.map((h) => h.order), errors: out.errors });
    } else {
      fsRaw.writeFileSync(path.join(__dirname, 'data', 'returns-autopilot-shadow.json'), JSON.stringify({ at: new Date().toISOString(), source, ...out }, null, 1));
    }
  } catch (err) {
    console.error(`[returns-autopilot ${source}] failed:`, err.message);
    if (live) audit.log({ action: 'returns-autopilot-failed', source, error: err.message });
  } finally { returnsAutopilotBusy = false; }
}
schedule('40 9-19/2 * * *', () => runReturnsAutopilot('2-hourly'), TZ);

// Amazon buyer messages (lib/amazon-inbox.js, docs/AMAZON-INBOX.md): every 30 min, 06:00-20:30 BC, read hello@ for
// Amazon mail only, draft replies from the order's facts and email Mac a card with a Send link. LIVE (records + cards)
// only with AMAZON_INBOX_LIVE=1; replies to buyers go out only on Mac's tap, or for carrier-backed tracking answers
// with AMAZON_INBOX_AUTOSEND=1.
let amazonInboxBusy = false;
schedule('5,35 9-23 * * *', async () => {
  if (amazonInboxBusy || process.env.AMAZON_INBOX_LIVE !== '1') return;
  amazonInboxBusy = true;
  try {
    const stdout = await runAmazonInboxCli(['--live']);
    // An Amazon CS return request was handed to the returns autopilot: settle it now, not at the next 2-hourly run,
    // so the inbox card (held until the autopilot acts) goes out on the next inbox pass.
    let queued = 0;
    try { queued = JSON.parse(String(stdout).trim().split('\n').pop()).queued || 0; } catch { /* older output */ }
    if (queued) setImmediate(() => runReturnsAutopilot('amazon-cs'));
  }
  catch (err) { console.error('[amazon-inbox] failed:', err.message); audit.log({ action: 'amazon-inbox-failed', error: err.message.slice(0, 500) }); }
  finally { amazonInboxBusy = false; }
}, TZ);

// Prosol branch replies (lib/branch-replies.js, docs/BRANCH-REPLIES.md): every 15 min, weekdays 07:00-18:00 BC, read
// hello@ for @prosol.ca replies in the "Order - <Branch> (<CODE>)" threads, classify (ack / cant_ship / question /
// other) and tie them to the orders sent. BRANCH_REPLIES_LIVE=1: Mac gets a card with a Send link for anything not an
// ack, and cant_ship is logged as a vendor error. Without it, SHADOW: state + audit only, no emails. Nothing goes to
// Prosol without Mac's tap. BRANCH_REPLIES_OFF=1 stops the pass entirely. Failures email Mac once a day (live only).
let branchRepliesBusy = false;
let branchRepliesFailMailed = null;
async function runBranchReplies() {
  if (branchRepliesBusy || process.env.BRANCH_REPLIES_OFF === '1') return;
  branchRepliesBusy = true;
  const live = process.env.BRANCH_REPLIES_LIVE === '1';
  try { await runBranchRepliesCli([live ? '--live' : '--shadow']); }
  catch (err) {
    console.error('[branch-replies] failed:', err.message);
    audit.log({ action: 'branch-replies-failed', live, error: String(err.message).slice(0, 500) });
    const day = new Date().toISOString().slice(0, 10);
    if (live && branchRepliesFailMailed !== day) {
      branchRepliesFailMailed = day;
      require('./lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject: 'Branch replies reader is failing', text: `The Prosol branch-reply pass failed: ${err.message}\n\nBranch replies in the "Order - <Branch>" threads are not being read until this is fixed. It retries every 15 minutes; this email goes out once a day.` }).catch(() => {});
    }
  } finally { branchRepliesBusy = false; }
}
const BC_TZ = { timezone: 'America/Vancouver' };
schedule('*/15 7-17 * * 1-5', runBranchReplies, BC_TZ);
schedule('0 18 * * 1-5', runBranchReplies, BC_TZ);

// FBA vendor replies (lib/vendor-replies.js): Prosol and Treeco answers to our FBA restock PO emails, which nothing read
// from Apr 23 to Dec 22 2026. Weekdays 07:00-18:00 BC, offset from branch-replies: read hello@ vendor mail outside the
// "Order - <Branch>" threads (or naming an open FBA PO); Opus decides action or not; action = a Telegram ATTN to Mac,
// and box sizes are staged as a fba-inbound-build.js spec. Never emails a vendor or touches Amazon.
// VENDOR_REPLIES_OFF=1 stops it. Failures email Mac once a day.
let vendorRepliesBusy = false;
let vendorRepliesFailMailed = null;
async function runVendorReplies() {
  if (vendorRepliesBusy || process.env.VENDOR_REPLIES_OFF === '1') return;
  vendorRepliesBusy = true;
  try {
    await new Promise((resolve, reject) => require('child_process').execFile(process.execPath, [path.join(__dirname, 'scripts', 'ops', 'vendor-replies.js')],
      { cwd: __dirname, timeout: 10 * 60 * 1000, maxBuffer: 8e6 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).slice(-600))) : resolve(stdout))));
  } catch (err) {
    console.error('[vendor-replies] failed:', err.message);
    audit.log({ action: 'vendor-replies-failed', error: String(err.message).slice(0, 500) });
    const day = new Date().toISOString().slice(0, 10);
    if (vendorRepliesFailMailed !== day) {
      vendorRepliesFailMailed = day;
      require('./lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject: 'FBA vendor replies reader is failing', text: `The FBA vendor-reply pass failed: ${err.message}\n\nProsol and Treeco replies to FBA PO emails (box sizes, shortages, questions) are not being read until this is fixed. Check hello@ by hand meanwhile. It retries every 15 minutes; this email goes out once a day.` }).catch(() => {});
    }
  } finally { vendorRepliesBusy = false; }
}
schedule('7,22,37,52 7-17 * * 1-5', runVendorReplies, BC_TZ);
schedule('7 18 * * 1-5', runVendorReplies, BC_TZ);

// Amazon unshipped check (lib/amazon-unshipped.js): 08:30 BC every day, Amazon's own Unshipped MFN list against
// ShipStation. A live label Amazon never took gets its tracking sent with confirmShipment; anything past or due ship-by
// with no label goes to Mac with why. Mac 2026-11-01, after two delivered Aqua Mix orders sat "unshipped" for 11 days.
let amazonUnshippedBusy = false;
schedule('30 8 * * *', async () => {
  if (amazonUnshippedBusy) return;
  amazonUnshippedBusy = true;
  try {
    await new Promise((resolve, reject) => require('child_process').execFile(process.execPath, [path.join(__dirname, 'scripts', 'ops', 'amazon-unshipped.js'), '--live'],
      { cwd: __dirname, timeout: 20 * 60 * 1000, maxBuffer: 8e6 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).slice(-600))) : resolve(stdout))));
  } catch (err) {
    console.error('[amazon-unshipped] failed:', err.message);
    audit.log({ action: 'amazon-unshipped-failed', error: err.message.slice(0, 500) });
  } finally { amazonUnshippedBusy = false; }
}, { timezone: 'Etc/GMT+7' }); // BC's permanent UTC-7, as counter stock

// Counter stock (lib/counter-stock.js, scripts/trade/counter-stock-sync.js): Prosol stock -> Shopify inventory at each
// counter location (Shopify's own pickup offers a counter only when it can fill the cart there) and, for Prosol-profile
// variants, "don't sell when out of stock" with shipping stock = Prosol's network total at Calgary Warehouse (Mac
// 2026-10-02: no pickup where the counter doesn't have it; "we don't want to sell things that are out of stock"). If it
// fails or aborts, the previous numbers stay and Mac gets one email that day. Gentle on Prosol (Mac doesn't want to be locked out): weekdays only, at COUNTER_STOCK_TIMES BC time
// (default 06:30,11:00,15:00), requests COUNTER_STOCK_GAP_MS apart (default 2000). Scheduled in Etc/GMT+7, BC's
// permanent UTC-7: an America/Toronto conversion would drift an hour from November (Toronto falls back, BC doesn't,
// and this Node's tzdata still thinks BC does). SHADOW (snapshot only) unless COUNTER_STOCK_LIVE=1.
let counterStockBusy = false;
let counterStockAlertDay = null;
async function counterStockAlert(subject, detail) {
  const day = new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 10);
  if (counterStockAlertDay === day) return;
  counterStockAlertDay = day;
  try { await require('./lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject, html: `<p>${detail}</p><p>The previous stock numbers stay until the next run (weekdays 6:30, 11 and 3 BC).</p>` }); }
  catch (e) { console.error('[counter-stock] alert email failed:', e.message); }
}
async function runCounterStock(source) {
  if (pipelineActive || counterStockBusy) return;
  counterStockBusy = true;
  const apply = process.env.COUNTER_STOCK_LIVE === '1';
  try {
    const r = await require('./scripts/trade/counter-stock-sync').syncCounterStock({ apply, log: (m) => console.log(`[counter-stock] ${m}`) });
    const s = r.summary;
    audit.log({ action: 'counter-stock-sync', source, mode: s.mode, products: s.products, skus: s.skus, lookups: s.lookups, aborted: s.aborted, plan: s.plan, done: s.done, writeErrors: s.writeErrors, runtimeSec: s.runtimeSec, snapshot: r.snapshotPath });
    if (s.aborted) { console.error(`[counter-stock ${source}] ${s.aborted}`); if (apply) await counterStockAlert('Counter stock sync skipped: Prosol lookups failing', s.aborted); }
    else if (apply && s.writeErrors) await counterStockAlert(`Counter stock sync: ${s.writeErrors} Shopify write errors`, `Run ${source}: ${s.writeErrors} write errors. Snapshot ${r.snapshotPath}.`);
    // The cart's Free pickup counters that are not Shopify locations read this run's Prosol numbers from the yf-pickup
    // endpoint (lib/pickup-stock-feed.js). Off until PICKUP_FEED_URL is set. A failed send leaves the last feed there,
    // and the endpoint closes those counters once it is stale, so Mac hears about it (once a day, like the sync).
    if (!s.aborted && process.env.PICKUP_FEED_URL) {
      try {
        const f = await require('./lib/pickup-stock-feed').publishSnapshot(r.snapshotPath);
        audit.log({ action: 'pickup-stock-feed', source, generatedAt: f.generatedAt, validUntil: f.validUntil, stats: f.stats, stored: f.stored });
      } catch (err) {
        console.error(`[pickup-stock-feed ${source}] failed:`, err.message);
        audit.log({ action: 'pickup-stock-feed', source, error: err.message.slice(0, 500) });
        await counterStockAlert('Pickup stock feed not sent', `Run ${source}: ${err.message.slice(0, 300)}. The Free pickup counters that are not Shopify locations keep the last feed until it is 36 h old (longer over a weekend), then show as out of stock. Resend: node scripts/trade/pickup-stock-feed.js`);
      }
    }
  } catch (err) {
    console.error(`[counter-stock ${source}] failed:`, err.message);
    audit.log({ action: 'counter-stock-sync', source, error: err.message });
    if (apply) await counterStockAlert('Counter stock sync failed', err.message);
  } finally { counterStockBusy = false; }
}
for (const t of (process.env.COUNTER_STOCK_TIMES || '06:30,11:00,15:00').split(',').map((x) => x.trim()).filter(Boolean)) {
  const m = t.match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) { console.error(`[counter-stock] bad COUNTER_STOCK_TIMES entry "${t}", skipped`); continue; }
  schedule(`${Number(m[2])} ${Number(m[1])} * * 1-5`, () => runCounterStock(`${t} BC`), { timezone: 'Etc/GMT+7' });
}
schedule('0 19 * * *', async () => {
  const pr = require('./lib/pickup-runner');
  if (pr.mode() === 'all') return;
  const day = new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 10);
  const d = pr.shadowDigest(pr.loadState(), day);
  if (!d) return;
  try { await require('./lib/emailer').sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject: d.subject, html: d.html }); }
  catch (err) { console.error('[pickup-runner digest] failed:', err.message); }
}, TZ);

// Buy-box defender — daily 09:00 ET. Pulls competing offers for managed
// Mapei FBM SKUs and undercuts by 2% (within margin floor + price band).
// Config: data/buybox-defender-config.json. Log: data/buybox-defender-log.jsonl.
//
// SHADOW by default: runs --dry-run (logs + Telegram-reports what it WOULD do,
// changes no prices). Flip BUYBOX_DEFENDER_LIVE=1 in .env to arm live repricing
// — one env var + restart, no redeploy. Mirrors AUTO_REBOOK_LIVE / ORPHAN_SWEEP_LIVE.
async function runBuyboxDefender(source) {
  try {
    const { spawnSync } = require('child_process');
    const live = process.env.BUYBOX_DEFENDER_LIVE === '1';
    const args = ['scripts/amazon-buybox-defender.js'];
    if (!live) args.push('--dry-run');
    // process.execPath = the exact node binary running this server — avoids any
    // PATH ambiguity for the spawned child.
    const r = spawnSync(process.execPath, args, {
      cwd: __dirname,
      env: process.env,
      encoding: 'utf8',
      timeout: 5 * 60 * 1000,
    });
    if (r.status !== 0) {
      await telegram.notify('attn', `Buy-box defender failed (${source}${live ? '' : ', shadow'})`, (r.stderr || r.stdout || '').slice(-1500));
    }
  } catch (err) {
    await telegram.notify('attn', `Buy-box defender error (${source})`, err.message);
  }
}
schedule('0 9 * * *', () => runBuyboxDefender('09:00 daily'), TZ);

// ── FBA morning pull — inventory planning → Buy Box → Prosol stock ─────────
//
// Runs 06:00 ET weekdays, sequentially so we don't collide with SP-API
// rate limits or spawn overlapping Puppeteer sessions against Prosol.
// By 07:00 (when the staging cron fires) the dashboard is fully fresh.

let fbaMorningActive = false;
async function fbaMorningPull(source) {
  if (fbaMorningActive) {
    console.log(`[fba-morning ${source}] skipped — another run in progress`);
    return;
  }
  fbaMorningActive = true;
  const results = { steps: {}, startedAt: new Date().toISOString() };
  const runStep = async (name, fn) => {
    const t0 = Date.now();
    try {
      await fn();
      results.steps[name] = { ok: true, ms: Date.now() - t0 };
      console.log(`[fba-morning ${source}] ${name} ok (${Math.round((Date.now()-t0)/1000)}s)`);
    } catch (err) {
      results.steps[name] = { ok: false, ms: Date.now() - t0, error: err.message };
      console.log(`[fba-morning ${source}] ${name} FAILED: ${err.message}`);
    }
  };

  try {
    const { main: pullIP } = require('./scripts/fba/pull-inventory-planning');
    const { main: pullRR } = require('./scripts/fba/pull-restock-recs');
    const { main: pullBB } = require('./scripts/fba/pull-buybox');
    const { main: pullPS } = require('./scripts/fba/pull-prosol-stock');

    await runStep('inventory-planning', pullIP);
    await runStep('restock-recs', pullRR);
    await runStep('buy-box', pullBB);
    await runStep('prosol-stock', pullPS);

    // Summarize current state for the digest
    const fbaSignals = require('./lib/fba-signals');
    const snap = fbaSignals.loadLatestSnapshot();
    const rows = snap ? fbaSignals.rankForToday(snap.rows) : [];
    const byTier = {};
    for (const r of rows) (byTier[r.tier] ||= []).push(r);

    const failed = Object.entries(results.steps).filter(([_, r]) => !r.ok);
    const bleedingRev = (byTier.bleeding || []).reduce((s, r) => s + (r.dailyVelocity || 0) * (r.featuredOfferPrice || r.yourPrice || 0), 0);
    const recUnits = rows.reduce((s, r) => s + (r.recShipQty || 0), 0);

    const lines = [];
    for (const [name, r] of Object.entries(results.steps)) {
      const icon = r.ok ? '✓' : '✗';
      lines.push(`${icon} ${name}: ${Math.round(r.ms/1000)}s${r.error ? ' — ' + r.error.slice(0, 80) : ''}`);
    }
    lines.push('');
    lines.push(`Tiers: ${Object.entries(byTier).map(([k,v]) => `${k}=${v.length}`).join(', ')}`);
    lines.push(`Revenue bleeding: $${bleedingRev.toFixed(2)}/day · ${recUnits} units to ship`);
    lines.push('');
    lines.push(`http://localhost:3456#tab-fba`);

    audit.log({
      action: 'fba-morning-pull',
      source,
      success: failed.length === 0,
      steps: results.steps,
      tierCounts: Object.fromEntries(Object.entries(byTier).map(([k,v]) => [k, v.length])),
      bleedingDailyRevenue: Number(bleedingRev.toFixed(2)),
      totalRecommendedUnits: recUnits,
    });

    const sev = failed.length ? 'attn' : 'ok';
    const title = failed.length
      ? `FBA morning pull — ${failed.length} step(s) failed`
      : `FBA morning pull — fresh data ready`;
    await telegram.notify(sev, title, lines.join('\n'));

    // Auto-reprice on fresh BB data — silent if disabled or nothing to do
    try {
      const autoReprice = require('./lib/auto-reprice');
      const summary = await autoReprice.run({ source: `post-morning-pull:${source}` });
      const msg = autoReprice.formatTelegramSummary(summary);
      if (msg) await telegram.notify(msg.severity, msg.title, msg.body);
    } catch (arErr) {
      console.error(`[fba-morning ${source}] auto-reprice error: ${arErr.message}`);
      await telegram.notify('attn', 'Auto-reprice crashed', arErr.message).catch(() => {});
    }

    // Auto-restock proposal — builds per-vendor draft + posts Telegram approval URLs
    try {
      const summary = await autoRestock.run({ source: `post-morning-pull:${source}` });
      const msg = autoRestock.formatTelegramSummary(summary, { baseUrl: publicBaseUrl() });
      if (msg) await telegram.notify(msg.severity, msg.title, msg.body);
    } catch (arsErr) {
      console.error(`[fba-morning ${source}] auto-restock error: ${arsErr.message}`);
      await telegram.notify('attn', 'Auto-restock crashed', arsErr.message).catch(() => {});
    }
  } catch (err) {
    audit.log({ action: 'fba-morning-pull', source, success: false, error: err.message });
    await telegram.notify('halt', 'FBA morning pull crashed', err.message).catch(() => {});
  } finally {
    fbaMorningActive = false;
  }
}

schedule('0 6 * * 1-5', () => fbaMorningPull('06:00 weekday'), TZ);

// Daily analytics alerts — run 75 min after morning pull so FBA + ETL data is fresh.
// Silent if nothing to surface. See lib/analytics-alerts.js.
schedule('15 7 * * 1-5', async () => {
  try {
    const { main: runAlerts } = require('./scripts/alerts/daily-alerts');
    await runAlerts();
  } catch (err) {
    console.error('[cron daily-alerts] failed:', err.message);
    telegram.notify('attn', 'Daily analytics alerts crashed', err.message).catch(() => {});
  }
}, TZ);

// ── Analytics ETL — 3 AM daily ──────────────────────────────────────────────
// Orchestrator at scripts/etl/run-all.js pulls from SP-API (orders +
// settlements), Shopify GraphQL, Salesforce cost master, and promotes the
// latest FBA JSON snapshots into the analytics SQLite DB. Posts a Telegram
// summary on completion (attn if any step failed, ok otherwise).

let analyticsEtlActive = false;
async function runAnalyticsEtl(source) {
  if (analyticsEtlActive) {
    console.log(`[analytics-etl ${source}] skipped — another run in progress`);
    return;
  }
  analyticsEtlActive = true;
  try {
    const { main: runAll } = require('./scripts/etl/run-all');
    await runAll();
  } catch (err) {
    console.error(`[analytics-etl ${source}] crashed: ${err.message}`);
    await telegram.notify('halt', 'Analytics ETL crashed', err.message).catch(() => {});
  } finally {
    analyticsEtlActive = false;
  }
}
schedule('0 3 * * *', () => runAnalyticsEtl('03:00 daily'), TZ);

// Automayt item index — 01:30 nightly. Full /items scan (~20 min) so an item
// carrying a code only in its description is still found before auto-create
// (lib/automayt-item-index.js). Read-only; a failed scan keeps yesterday's file.
schedule('30 1 * * *', async () => {
  try {
    const r = await require('./lib/automayt-item-index').rebuild();
    console.log(`[cron automayt-item-index] ${r.items} items, ${r.pages} pages`);
  } catch (err) {
    console.error('[cron automayt-item-index] failed:', err.message);
  }
}, TZ);

// Daily analytics DB backup — 02:30 (before the ETL run writes fresh data)
schedule('30 2 * * *', async () => {
  try {
    const { main: backup } = require('./scripts/etl/backup-analytics-db');
    await backup();
  } catch (err) {
    console.error('[cron analytics-backup] failed:', err.message);
    telegram.notify('attn', 'Analytics DB backup failed', err.message).catch(() => {});
  }
}, TZ);

// ── Auto-restock — morning-pull triggered, Telegram-gated approval ────────

const autoRestock = require('./lib/auto-restock');

const publicBaseUrl = () => process.env.PUBLIC_BASE_URL || 'http://freds-mac-mini.taila452b5.ts.net:3456';

app.post('/api/fba/auto-restock/trigger', async (req, res) => {
  try {
    const overrides = {};
    if (req.query.dryRun === '1' || req.body?.dryRun === true) overrides.dry_run = true;
    if (req.query.force === '1') overrides.enabled = true;
    const summary = await autoRestock.run({ source: `manual:${req.ip || '?'}`, config: Object.keys(overrides).length ? overrides : undefined });
    const msg = autoRestock.formatTelegramSummary(summary, { baseUrl: publicBaseUrl() });
    if (msg) { try { await telegram.notify(msg.severity, msg.title, msg.body); } catch {} }
    res.json({ success: true, summary, telegramMsg: msg });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/fba/auto-restock/approve/:token', async (req, res) => {
  try {
    const result = await autoRestock.approve({
      token: req.params.token,
      baseUrl: publicBaseUrl(),
      labelEmail: req.query.labelEmail,
      skipInbound: req.query.skipInbound === '1',
    });
    if (result.dryRun) {
      await telegram.notify('ok', `Auto-restock ${result.vendor} — dry-run approval recorded`, 'Approve with ?force=1 to actually execute').catch(() => {});
      return res.type('html').send(`<h2>Dry-run approved</h2><p>Vendor: ${result.vendor}</p><p>Lines would be sent: ${result.vendorLines.length}</p><p>Flip dry_run off in config to actually execute.</p>`);
    }
    const poLines = result.sendResult?.lineCount;
    const conf = (result.inboundResult?.shipmentConfirmationIds || []).join(', ');
    const inboundOk = result.inboundResult?.ok;
    const inboundMsg = inboundOk
      ? `Inbound: ✓ ${conf || '(pending)'}`
      : result.inboundResult
        ? `Inbound: ✗ failed at step ${result.inboundResult.failedAt} — ${result.inboundResult.error || ''}`
        : 'Inbound: skipped';
    await telegram.notify(inboundOk ? 'ok' : 'attn', `Auto-restock ${result.vendor} approved — PO sent (${poLines} lines)`, [
      `To: ${result.sendResult?.to}`,
      `PO: ${result.sendResult?.sfPo?.poNumber || 'DRAFT'}`,
      inboundMsg,
    ].join('\n')).catch(() => {});
    res.type('html').send(`<h2>Approved — ${result.vendor}</h2>
      <p>PO sent to ${result.sendResult?.to}: ${poLines} line(s), ${result.sendResult?.totalUnits} units · ${result.sendResult?.sfPo?.poNumber || 'DRAFT'}</p>
      <p>${inboundMsg}</p>
      ${result.inboundResult?.itemLabelsPdfPath ? `<p>Labels PDF: ${result.inboundResult.itemLabelsPdfPath}</p>` : ''}`);
  } catch (e) {
    res.status(500).type('html').send(`<h2>Approve failed</h2><p>${e.message}</p>`);
  }
});

app.get('/api/fba/auto-restock/reject/:token', (req, res) => {
  try {
    const result = autoRestock.reject({ token: req.params.token, reason: req.query.reason || 'user-rejected-via-url' });
    telegram.notify('ok', `Auto-restock ${result.vendor} — rejected`, 'Proposal cleared; nothing sent.').catch(() => {});
    res.type('html').send(`<h2>Rejected — ${result.vendor}</h2><p>Proposal cleared. No PO sent, no inbound created.</p>`);
  } catch (e) {
    res.status(500).type('html').send(`<h2>Reject failed</h2><p>${e.message}</p>`);
  }
});

app.get('/api/fba/auto-restock/config', (req, res) => {
  try { res.json({ success: true, config: autoRestock.loadConfig(), pending: autoRestock.loadPending().filter((p) => p.status === 'pending'), state: autoRestock.loadState() }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/fba/auto-restock/config', express.json(), (req, res) => {
  try {
    const cur = autoRestock.loadConfig();
    const merged = { ...cur, ...req.body };
    fs.writeFileSync(path.join(__dirname, 'data', 'auto-restock-config.json'), JSON.stringify(merged, null, 2));
    res.json({ success: true, config: merged });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// FBA Inbound orchestrator — one call walks all 5 steps for a sent PO
// draft: create plan → pack → place → transport → FNSKU labels + email.
// SSE progress stream so a UI can render live status.
//
// Body: { draftId, vendor, source?, emailTo?, emailCc?, transportMode?, pageType?, skipEmail?, confirm: true }
// confirm:true is required to actually execute — otherwise returns 400.
app.post('/api/fba/inbound/create-all', express.json(), async (req, res) => {
  const { draftId, vendor, source, emailTo, emailCc, transportMode, pageType, skipEmail, confirm } = req.body || {};
  if (!draftId) return res.status(400).json({ success: false, error: 'draftId required' });
  if (!vendor) return res.status(400).json({ success: false, error: 'vendor required' });
  if (!confirm) return res.status(400).json({ success: false, error: 'confirm:true required — inbound plans are irreversible on Amazon side (placement step)' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('status', { message: `starting inbound orchestration for ${draftId} / ${vendor}` });

  try {
    const orchestrator = require('./lib/fba-inbound-orchestrator');
    const result = await orchestrator.runAll({
      draftId, vendor, source, emailTo, emailCc, transportMode, pageType, skipEmail,
      onProgress: (event, data) => send(event, data),
    });
    audit.log({
      action: 'fba-inbound-create-all',
      draftId, vendor,
      success: result.ok,
      failedAt: result.failedAt,
      planKey: result.planKey,
      shipmentConfirmationIds: result.shipmentConfirmationIds,
      emailedTo: result.emailedTo,
    });
    if (result.ok) {
      const confIds = (result.shipmentConfirmationIds || []).join(', ');
      await telegram.notify('ok', `FBA inbound ready — ${confIds || result.planKey}`, [
        `Plan: ${result.planKey}`,
        `Shipment confirmations: ${confIds || '(pending)'}`,
        result.emailedTo ? `Labels emailed to: ${result.emailedTo}` : 'Labels saved (not emailed)',
        result.itemLabelsPdfPath ? `PDF: ${result.itemLabelsPdfPath}` : '',
      ].filter(Boolean).join('\n')).catch(() => {});
    } else {
      await telegram.notify('attn', `FBA inbound failed at step ${result.failedAt}`, `Plan: ${result.planKey}\n${result.error || 'see dashboard'}`).catch(() => {});
    }
    send('final', result);
    res.end();
  } catch (e) {
    audit.log({ action: 'fba-inbound-create-all', success: false, error: e.message, draftId, vendor });
    send('error', { error: e.message });
    res.end();
  }
});

// Auto-reprice — manual trigger (same logic as runs after the 6 AM FBA
// morning pull). ?dryRun=1 forces dry_run regardless of config. Returns
// the full summary + whether Telegram was pinged.
app.post('/api/fba/auto-reprice/trigger', async (req, res) => {
  try {
    const autoReprice = require('./lib/auto-reprice');
    const overrides = {};
    if (req.query.dryRun === '1' || req.body?.dryRun === true) overrides.dry_run = true;
    if (req.query.force === '1') overrides.enabled = true;
    const summary = await autoReprice.run({ source: `manual:${req.ip || '?'}`, config: Object.keys(overrides).length ? overrides : undefined });
    const msg = autoReprice.formatTelegramSummary(summary);
    if (msg) { try { await telegram.notify(msg.severity, msg.title, msg.body); } catch {} }
    res.json({ success: true, summary, telegramMsg: msg });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/fba/auto-reprice/config', (req, res) => {
  try {
    const autoReprice = require('./lib/auto-reprice');
    res.json({ success: true, config: autoReprice.loadConfig(), state: autoReprice.loadState() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.put('/api/fba/auto-reprice/config', express.json(), (req, res) => {
  try {
    const autoReprice = require('./lib/auto-reprice');
    const current = autoReprice.loadConfig();
    const merged = { ...current, ...req.body };
    const fs = require('fs');
    const path = require('path');
    const p = path.join(__dirname, 'data', 'auto-reprice-config.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(merged, null, 2));
    res.json({ success: true, config: merged });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Manually trigger a full ETL run (same orchestrator as 3 AM cron).
// Returns immediately; run proceeds in background and posts Telegram summary.
app.post('/api/analytics/etl/trigger', (req, res) => {
  if (analyticsEtlActive) return res.status(409).json({ success: false, error: 'Analytics ETL already running' });
  runAnalyticsEtl(`manual:${req.ip || '?'}`).catch(() => {});
  res.json({ success: true, message: 'Analytics ETL started — Telegram summary will land when done' });
});

// ── Analytics read endpoints — Phase C ──────────────────────────────────────
//
// Thin wrappers over the Phase B views. All JSON, all GET, all filterable by
// date-range where meaningful. Designed for the new dashboard redesign; the
// UI composes tiles by hitting multiple endpoints in parallel.

const analyticsDb = require('./lib/analytics-db');

function ageDaysAgo(n) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

function parseRange(req, defaultDays = 90) {
  const to = (req.query.to || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const from = (req.query.from || ageDaysAgo(defaultDays)).slice(0, 10);
  return { from, to };
}

// Sync state + DB health — for the dashboard status row
app.get('/api/analytics/sync-state', (req, res) => {
  try {
    const db = analyticsDb.open();
    const rows = db.prepare('SELECT * FROM etl_sync_state ORDER BY source').all();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const counts = {};
    for (const t of tables) {
      if (t.name === 'sqlite_sequence') continue;
      counts[t.name] = db.prepare(`SELECT COUNT(*) c FROM ${t.name}`).get().c;
    }
    res.json({ success: true, sync: rows, tableCounts: counts, etlActive: analyticsEtlActive });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Headline summary — for the dashboard hero tile
app.get('/api/analytics/summary', (req, res) => {
  try {
    const db = analyticsDb.open();
    const thisMonth = new Date().toISOString().slice(0, 7);
    const lastMonth = (() => {
      const d = new Date(); d.setUTCMonth(d.getUTCMonth() - 1);
      return d.toISOString().slice(0, 7);
    })();

    const monthRevenue = (month) => db.prepare(`
      SELECT ROUND(SUM(revenue), 2) revenue, ROUND(SUM(amazon_fees), 2) fees,
             ROUND(SUM(refunds), 2) refunds, SUM(unique_orders) orders
      FROM v_money_daily
      WHERE source_tier = 'settled' AND substr(day, 1, 7) = ?
    `).get(month);

    const ws = db.prepare('SELECT * FROM v_warehouse_split').all();

    // Cashflow this month = sum of deposit_amount from settlements posted this month
    const cashflow = db.prepare(`
      SELECT ROUND(SUM(deposit_amount), 2) cashflow_this_month, COUNT(*) settlements_this_month
      FROM amazon_settlements
      WHERE substr(deposit_date, 1, 7) = ?
    `).get(thisMonth);

    // Current in-flight BB loss / OOS tiers from latest buybox_daily
    const latestSnap = db.prepare(`
      SELECT MAX(snapshot_date) d FROM buybox_daily
    `).get();
    const tiers = latestSnap.d ? db.prepare(`
      SELECT tier, COUNT(*) c FROM buybox_daily
      WHERE snapshot_date = ? GROUP BY tier
    `).all(latestSnap.d) : [];

    res.json({
      success: true,
      thisMonth: monthRevenue(thisMonth),
      lastMonth: monthRevenue(lastMonth),
      cashflow,
      warehouseSplit: ws,
      latestSnapshot: latestSnap.d,
      tierCounts: Object.fromEntries(tiers.map(t => [t.tier, t.c])),
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Money daily — the cashflow chart + money tab
app.get('/api/analytics/money-daily', (req, res) => {
  try {
    const db = analyticsDb.open();
    const { from, to } = parseRange(req, 90);
    const tier = req.query.tier; // 'settled' | 'estimate' | (both if omitted)
    let sql = `SELECT * FROM v_money_daily WHERE day >= ? AND day <= ?`;
    const params = [from, to];
    if (tier) { sql += ` AND source_tier = ?`; params.push(tier); }
    sql += ` ORDER BY day DESC`;
    const rows = db.prepare(sql).all(...params);
    res.json({ success: true, from, to, tier: tier || 'all', rows });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// SKU × month P&L — the core table for the money tab + dog detector
app.get('/api/analytics/sku-pnl', (req, res) => {
  try {
    const db = analyticsDb.open();
    const fromMonth = req.query.fromMonth || new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 7);
    const toMonth = req.query.toMonth || new Date().toISOString().slice(0, 7);
    const order = req.query.order === 'margin' ? 'net_margin_pct' : 'net_profit';
    const direction = req.query.direction === 'asc' ? 'ASC' : 'DESC';
    const minRevenue = Number(req.query.minRevenue) || 0;
    const limit = Math.min(Number(req.query.limit) || 200, 2000);

    const rows = db.prepare(`
      SELECT sku, month, revenue, qty_sold, cogs, amazon_fees, promotions,
             refunds, storage_cost, inbound_freight, net_profit, net_margin_pct
      FROM v_sku_monthly_pnl
      WHERE month >= ? AND month <= ?
        AND revenue >= ?
      ORDER BY ${order} ${direction} NULLS LAST
      LIMIT ?
    `).all(fromMonth, toMonth, minRevenue, limit);

    res.json({ success: true, fromMonth, toMonth, order, direction, minRevenue, rows });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Warehouse / fulfillment split — orders per warehouse tile
app.get('/api/analytics/warehouse-split', (req, res) => {
  try {
    const db = analyticsDb.open();
    const rows = db.prepare('SELECT * FROM v_warehouse_split').all();
    res.json({ success: true, rows });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Postal code heat map — rollup for the map widget
app.get('/api/analytics/postal-heat', (req, res) => {
  try {
    const db = analyticsDb.open();
    const { from, to } = parseRange(req, 90);
    const channel = req.query.channel; // 'amazon' | 'shopify' | undefined (both)
    let sql = `
      SELECT channel, ship_postal, ship_state, ship_country,
             SUM(order_count) orders, ROUND(SUM(revenue), 2) revenue
      FROM v_postal_heat
      WHERE day >= ? AND day <= ?
    `;
    const params = [from, to];
    if (channel) { sql += ` AND channel = ?`; params.push(channel); }
    sql += ` GROUP BY channel, ship_postal, ship_state, ship_country ORDER BY orders DESC`;
    const rows = db.prepare(sql).all(...params);
    res.json({ success: true, from, to, channel: channel || 'all', rows });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Missed opportunity — per-SKU estimate (BB loss + OOS × velocity × price)
app.get('/api/analytics/missed-opportunity', (req, res) => {
  try {
    const db = analyticsDb.open();
    const month = req.query.month || new Date().toISOString().slice(0, 7);
    const rows = db.prepare(`
      SELECT * FROM v_missed_opportunity
      WHERE month = ?
      ORDER BY estimated_missed_revenue DESC
    `).all(month);
    res.json({ success: true, month, rows });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Returns — unified Amazon + Shopify
app.get('/api/analytics/returns', (req, res) => {
  try {
    const db = analyticsDb.open();
    const { from, to } = parseRange(req, 90);
    const channel = req.query.channel;
    let sql = `SELECT * FROM v_returns WHERE day >= ? AND day <= ?`;
    const params = [from, to];
    if (channel) { sql += ` AND channel = ?`; params.push(channel); }
    sql += ` ORDER BY day DESC LIMIT 1000`;
    const rows = db.prepare(sql).all(...params);
    const total = rows.reduce((s, r) => s + (r.refund_amount || 0), 0);
    res.json({ success: true, from, to, channel: channel || 'all', total: Number(total.toFixed(2)), rows });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Shopify P&L — per-order detail + monthly rollup. Separate lane from
// Amazon margin since Shopify fees + COGS + label costs follow a different
// shape (processor_fee vs commission, no FBA, etc).
app.get('/api/analytics/shopify-pnl', (req, res) => {
  try {
    const db = analyticsDb.open();
    const grain = req.query.grain === 'order' ? 'order' : 'month';
    const fromMonth = req.query.fromMonth || new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 7);
    const toMonth = req.query.toMonth || new Date().toISOString().slice(0, 7);
    let rows;
    if (grain === 'order') {
      rows = db.prepare(`
        SELECT shopify_order_id, order_name, created_at, month, financial_status,
               ship_postal, qty_sold, revenue_subtotal, cogs, processor_fee,
               refunds, label_cost, net_profit, net_margin_pct
        FROM v_shopify_order_pnl
        WHERE month >= ? AND month <= ?
        ORDER BY created_at DESC
      `).all(fromMonth, toMonth);
    } else {
      rows = db.prepare(`
        SELECT * FROM v_shopify_monthly_pnl
        WHERE month >= ? AND month <= ?
        ORDER BY month DESC
      `).all(fromMonth, toMonth);
    }
    res.json({ success: true, grain, fromMonth, toMonth, rows });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Orders (raw, for drill-down from any tile)
app.get('/api/analytics/orders', (req, res) => {
  try {
    const db = analyticsDb.open();
    const { from, to } = parseRange(req, 30);
    const channel = req.query.channel;
    const limit = Math.min(Number(req.query.limit) || 500, 5000);
    let sql = `SELECT * FROM v_orders_unified WHERE substr(ordered_at, 1, 10) >= ? AND substr(ordered_at, 1, 10) <= ?`;
    const params = [from, to];
    if (channel) { sql += ` AND channel = ?`; params.push(channel); }
    sql += ` ORDER BY ordered_at DESC LIMIT ?`;
    params.push(limit);
    const rows = db.prepare(sql).all(...params);
    res.json({ success: true, from, to, channel: channel || 'all', count: rows.length, rows });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Daily ghost-label auto-void — voids labels whose pickup window closed yesterday.
// Runs at 16:00 ET (after all pickups are done for the day).
schedule('0 16 * * *', async () => {
  try {
    const r = await processPendingVoids();
    if (r.attempted > 0) console.log(`[cron ghost-void] attempted=${r.attempted} voided=${r.voided} remaining=${r.remaining}`);
  } catch (err) {
    telegram.notify('attn', 'Ghost-void cron error', err.message).catch(() => {});
  }
}, TZ);

// ── Telegram command dispatcher ──────────────────────────────────────────────

function fmtSummary(s) {
  return [
    `*${s.date}*`,
    `Staged: ${s.staged}`,
    `Labels: ${s.labelsBought}${s.totalLabelCost ? ` ($${s.totalLabelCost})` : ''}${s.costWarnings ? ` ⚠${s.costWarnings} cost` : ''}`,
    `POs: ${s.posCreated}`,
    `Emails: ${s.emailsSent}`,
    `Pickups: ${s.pickupsBooked} (${s.totalPickedLabels} labels)`,
    s.errorCount ? `Errors: ${s.errorCount}` : null,
  ].filter(Boolean).join('\n');
}

const COMMAND_HELP = `Commands:
/launch — run full pipeline (stage → buy → POs → email → pickups)
/status — today's ops summary
/pickups — run just the pickup sweep (for tomorrow)
/stage — run just the stage+buy+POs phases (no email, no pickups)
/deploy — git pull main + restart server
/po — preview today's proposed replenishment (dry-run)
/po create — build the POs in Salesforce (no email sent; you send manually)
/po create force — same, bypass budget caps (logged loudly)
/budget [show] — FBA replenishment spend vs. caps
/budget set <daily|weekly|openPo|perPo> <amount> — tune caps
/mail [poll|status|login] — one-shot poll of vendor reply inbox (log-only); /mail login for Graph setup
/claude <message> — ask Claude anything (full repo + tool access)
/ghost-pickup <WH_CODE> <ups|purolator> [--force] — trigger a carrier visit at a fringe warehouse (ghost label, auto-refunded). --force skips the "real shipments exist" guard.
/ghost-track <trackingNumber> [WH_CODE] — rescue an orphan ghost (add to void ledger). Use when /ghosts doesn't show a Mac-Roy label that exists in SS.
/ghosts — list pending ghost labels awaiting void
/map <SKU> — add an unmapped SKU to the sku-map (resolves Prosol prosol_sku + cost; live next run)
/held — list orders held from auto-rebuy after a void (duplicate-spend guard)
/buy <orderId> — approve & ship a held re-buy (see /held)
/release <orderNumber> [WH_CODE] [now] — release a large order held for review; optional branch pin (e.g. WCAS); "now" runs stage→pickups immediately. /release list · /release drop <orderNumber>
/orphans — show bought-but-never-emailed labels from the last 4 days (no-email strand)
/health — check integration health (store syncs, PO creation)
/pause — halt all pipeline runs until /resume
/resume — clear pause
/help — this help

Or just type a message — anything that isn't a command goes straight to Claude.`;

// ── Claude CLI integration ──────────────────────────────────────────────────
let claudeActive = false;
let lastClaudeAt = 0;
const CLAUDE_SESSION_TTL = 10 * 60 * 1000; // 10 min — after this, start a fresh conversation

function runClaude(prompt) {
  const { execFile } = require('child_process');
  const candidates = [
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(process.env.HOME || '/Users/fred', '.claude', 'bin', 'claude'),
  ];
  const claudeBin = candidates.find((p) => fsRaw.existsSync(p)) || 'claude';

  // Ensure node + homebrew tools are in PATH (SSH sessions strip it)
  const envPath = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH].filter(Boolean).join(':');

  const now = Date.now();
  const shouldContinue = (now - lastClaudeAt) < CLAUDE_SESSION_TTL;
  lastClaudeAt = now;

  return new Promise((resolve) => {
    const args = shouldContinue
      ? ['--continue', '-p', '--dangerously-skip-permissions', '--output-format', 'text', '--model', 'sonnet', prompt]
      : ['-p', '--dangerously-skip-permissions', '--output-format', 'text', '--model', 'sonnet', prompt];
    execFile(claudeBin, args, {
      cwd: __dirname,
      timeout: 180000, // 3 min max
      maxBuffer: 1024 * 1024,
      env: { ...process.env, PATH: envPath, CLAUDE_CODE_ENTRYPOINT: 'telegram' },
    }, (err, stdout) => {
      if (err) {
        if (err.killed) resolve('(timed out after 3 minutes)');
        else resolve(`Error: ${err.message.slice(0, 500)}`);
        return;
      }
      resolve(stdout.trim() || '(no response)');
    });
  });
}

async function handleClaudeMessage(text) {
  if (claudeActive) {
    await telegram.reply('⏳ Already working on something — hold on.');
    return;
  }
  claudeActive = true;
  await telegram.reply('🤖 Thinking...');
  try {
    const response = await runClaude(text);
    // Telegram message limit is 4096 chars — split if needed
    if (response.length <= 4000) {
      await telegram.reply(response);
    } else {
      const chunks = response.match(/[\s\S]{1,4000}/g) || [response];
      for (const chunk of chunks) {
        await telegram.reply(chunk);
      }
    }
  } catch (err) {
    await telegram.reply(`❌ Claude error: ${err.message.slice(0, 500)}`);
  } finally {
    claudeActive = false;
  }
}

async function handleTelegramCommand(command, args) {
  switch (command) {
    case 'start':
    case 'help':
      return COMMAND_HELP;

    case 'status': {
      const state = opsState.load();
      const summary = opsState.summarize(state);
      const paused = opsState.isPaused() ? '\n🛑 PAUSED' : '';
      return fmtSummary(summary) + paused;
    }

    case 'pause':
      opsState.setPaused(true, 'via telegram');
      return '🛑 Paused. Pipeline runs will no-op until /resume.';

    case 'resume':
      opsState.setPaused(false);
      return '▶️ Resumed. Pipeline runs will execute again.';

    case 'deploy': {
      if (pipelineActive) return '⚠️ Pipeline is running — wait for it to finish before deploying.';
      const { execFile } = require('child_process');
      const envPath = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH].filter(Boolean).join(':');
      return new Promise((resolve) => {
        execFile('git', ['pull', 'origin', 'main'], { cwd: __dirname, timeout: 30000, env: { ...process.env, PATH: envPath } }, (err, stdout, stderr) => {
          if (err) {
            resolve(`❌ git pull failed: ${(stderr || err.message).slice(0, 500)}`);
            return;
          }
          const pullMsg = stdout.trim();
          if (/Already up to date/.test(pullMsg)) {
            resolve(`✅ Already up to date — no restart needed.`);
            return;
          }
          resolve(`✅ Pulled:\n${pullMsg}\n\nRestarting in 2s...`);
          setTimeout(() => process.exit(0), 2000);
        });
      });
    }

    case 'launch':
    case 'pickups':
    case 'stage': {
      if (pipelineActive) return '⚠️ Pipeline is already running — wait for it to finish.';
      if (opsState.isPaused()) return '🛑 Currently paused. Send /resume first.';
      const phasesMap = {
        launch:  undefined,                              // all
        pickups: ['pickups'],
        stage:   ['stage', 'buy', 'pos'],
      };
      const phases = phasesMap[command];
      pipelineActive = true;
      // fire and forget — the orchestrator's own end-of-run telegram delivers the digest
      runPipeline({ phases, source: `telegram:/${command}` })
        .catch((err) => telegram.notify('halt', `Pipeline via /${command} crashed`, err.message))
        .finally(() => { pipelineActive = false; });
      return `🚀 Started /${command}. Digest will arrive when done.`;
    }

    case 'map': {
      const sku = (args[0] || '').trim();
      if (!sku) return 'Usage: /map <SKU>\nResolves the SKU in Prosol (real prosol_sku + cost) and adds it to the sku-map, live for the next run.';
      const { ProsolClientV2 } = require('./scripts/shipstation/prosol-client-v2');
      const { liveAddMapping, resolveMappedEntry } = require('./scripts/shipstation/run-orders');
      if (resolveMappedEntry(sku)) return `ℹ️ ${sku} is already mapped — nothing to do.`;
      const c = new ProsolClientV2();
      try {
        await c.init();
        const info = await c.getMappingInfo(sku);
        if (!info) return `❌ ${sku} — no Prosol product found (check the exact SKU).`;
        if (info.ambiguous) return `❌ ${sku} — ${info.count} Prosol matches (variant ambiguity); map it by hand.`;
        if (!info.prosol_sku) return `❌ ${sku} — Prosol product has no prosol_sku; can't build a safe PO. Map by hand.`;
        liveAddMapping(sku, {
          api_sku: info.sku, prosol_sku: info.prosol_sku, product: info.name,
          cost_cad: info.cost_cad, retail_cad: info.retail_cad,
          source: 'telegram-/map', cost_source: 'prosol-offers-loc10010', added: new Date().toISOString().slice(0, 10),
        });
        return `✅ Mapped ${sku} → Prosol ${info.prosol_sku}\n${info.name}\ncost $${info.cost_cad} · list $${info.retail_cad}\nLive now — ships next run. (sku-map.json updated; commits on next deploy.)`;
      } catch (e) {
        return `❌ /map ${sku} failed: ${e.message}`;
      } finally { try { await c.close(); } catch {} }
    }

    case 'held': {
      const items = heldRebuys.list();
      if (!items.length) return '✅ No held re-buys.';
      const lines = items.map((h) => {
        const when = String(h.voidedAt || '').slice(0, 10);
        return `• ${h.orderNumber}${h.customer ? ` (${h.customer})` : ''} — prior ${h.priorVoidedTracking || '?'} voided ${when}\n   ship: /buy ${h.orderId}   ·   drop: /held drop ${h.orderId}`;
      });
      if (args[0] === 'drop' && args[1]) {
        return heldRebuys.remove(args[1]) ? `🗑️ Dropped held re-buy ${args[1]} (won't ship, won't re-alert).` : `Nothing held for ${args[1]}.`;
      }
      return `⏸️ ${items.length} held re-buy(s) — auto-rebuy blocked after a void:\n\n${lines.join('\n')}`;
    }

    case 'health': {
      const { runHealthCheck, formatHealth } = require('./lib/integration-health');
      const report = await runHealthCheck();
      return formatHealth(report);
    }

    case 'orphans': {
      const { runOrphanSweep, formatReport, outstanding, SEND_LOOKBACK_DAYS, DETECT_LOOKBACK_DAYS } = require('./lib/orphan-email-sweep');
      const report = await runOrphanSweep({ live: false }); // read-only — never sends from the command
      const body = formatReport(report);
      const liveFlag = process.env.ORPHAN_SWEEP_LIVE === '1' ? 'LIVE' : '🟡 SHADOW (not sending)';
      const n = outstanding(report).length;
      if (!body) return `✅ No orphans — every bought label in the last ${DETECT_LOOKBACK_DAYS} days reached its warehouse. (sweep: ${liveFlag})`;
      return `📨 Orphan-email sweep — ${n} outstanding\nsweep: ${liveFlag} · auto-send ≤${SEND_LOOKBACK_DAYS}d · detect ≤${DETECT_LOOKBACK_DAYS}d\n\n${body}`;
    }

    case 'buy': {
      const orderId = (args[0] || '').trim();
      if (!orderId) return 'Usage: /buy <orderId>\nApproves & ships a held re-buy (see /held).';
      const h = heldRebuys.get(orderId);
      if (!h) return `Nothing held for orderId ${orderId}. Run /held to see what's waiting.`;
      const a = h.assignment || {};
      if (!a.carrierCode || !a.serviceCode) return `❌ Held entry for ${orderId} is missing carrier/service — buy it from the dashboard instead.`;
      const r = await buyLabelForOrder({
        orderId, orderNumber: h.orderNumber,
        carrierCode: a.carrierCode, serviceCode: a.serviceCode,
        packageCode: a.packageCode, weight: a.weight, estimatedCost: a.shipmentCost,
      });
      if (!r.success) return `❌ /buy ${orderId} failed: ${r.error}`;
      heldRebuys.remove(orderId);
      const warn = r.costWarning ? ` ⚠️ cost $${r.labelCost} >1.5× est` : '';
      return `✅ Shipped ${h.orderNumber} — ${a.carrierCode}/${a.serviceCode}, tracking ${r.trackingNumber}, $${r.labelCost}${warn}\nEmail + PO follow on the next sweep. Removed from held.`;
    }

    case 'release': {
      const a0 = (args[0] || '').trim();
      if (!a0) return 'Usage: /release <orderNumber> [WH_CODE] [now]\nReleases a large order held for review. Optional branch pin (WCAS, KELO…). Add "now" to run stage→buy→pos→email→pickups immediately; otherwise it ships on the next stage pass.\n/release list · /release drop <orderNumber>';
      if (a0 === 'list') {
        const items = largeReleases.list();
        if (!items.length) return 'No large-order releases on file.';
        return `🔓 ${items.length} release(s) (expire after ${largeReleases.RELEASE_TTL_DAYS}d):\n` + items.map((r) => `• ${r.orderNumber} — by ${r.by} ${String(r.at).slice(0, 16)}${r.warehouseCode ? ` · pinned ${r.warehouseCode}` : ''}`).join('\n');
      }
      if (a0 === 'drop') {
        return largeReleases.remove(args[1]) ? `🗑️ Dropped release for ${args[1]} — it will be held again on the next pass.` : `No release on file for ${args[1]}.`;
      }
      const rest = args.slice(1).map((s) => String(s).trim()).filter(Boolean);
      const runNow = rest.some((s) => s.toLowerCase() === 'now');
      const pin = rest.find((s) => s.toLowerCase() !== 'now' && /^[A-Za-z]{3,5}$/.test(s)) || null;
      const entry = largeReleases.release(a0, { by: 'Mac (telegram)', warehouseCode: pin });
      audit.log({ action: 'large-order-released', orderNumber: entry.orderNumber, by: entry.by, warehouseCode: entry.warehouseCode, via: 'telegram', runNow });
      let tail = `Ships on the next stage pass (or send "/release ${entry.orderNumber}${pin ? ` ${pin}` : ''} now").`;
      if (runNow) {
        if (pipelineActive) tail = '⚠️ Pipeline is already running — the release is on file and this order will ship in that pass or the next.';
        else if (opsState.isPaused()) tail = '⏸️ OPS is paused — release is on file; /resume then it ships on the next pass.';
        else { runCronPipeline(`telegram-release:${entry.orderNumber}`, ['stage', 'buy', 'pos', 'email', 'pickups']).catch(() => {}); tail = '🚀 Running stage→buy→pos→email→pickups now. Progress alerts follow.'; }
      }
      return `🔓 Released ${entry.orderNumber}${pin ? ` · branch pinned to ${pin}` : ''} (expires in ${largeReleases.RELEASE_TTL_DAYS}d).\n${tail}`;
    }

    case 'ghost-pickup':
    case 'ghost_pickup': {
      const force = args.includes('--force');
      const positional = args.filter((a) => a !== '--force');
      const [whCode, carrier] = positional;
      if (!whCode || !carrier) return 'Usage: /ghost-pickup <WH_CODE> <ups|purolator> [--force]\nExample: /ghost-pickup LOND ups';
      const r = await createGhostPickup({ warehouseCode: whCode.toUpperCase(), carrier: carrier.toLowerCase(), force });
      if (!r.success) {
        if (r.step === 'guard' && r.existingShipments) {
          const sample = r.existingShipments.slice(0, 5).map((s) => `  • ${s.orderNumber || '(no order)'} — ${s.trackingNumber} (${s.shipTo || '?'})`).join('\n');
          const more = r.existingShipments.length > 5 ? `\n  … and ${r.existingShipments.length - 5} more` : '';
          return `🛑 ${r.error}\n\nExisting shipments at ${whCode.toUpperCase()}/${carrier}:\n${sample}${more}`;
        }
        return `❌ Ghost pickup failed at ${r.step || 'start'}: ${r.error}${r.refunded ? '\n(label auto-refunded)' : ''}`;
      }
      const voidDate = new Date(r.voidAfter).toLocaleString('en-CA', { timeZone: 'America/Toronto', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      return `👻 Ghost pickup booked${force ? ' (forced)' : ''}\nWarehouse: ${whCode.toUpperCase()} (${carrier})\nPickup: ${r.pickupDate} (conf ${r.confirmation || r.pickupId})\nGhost tracking: ${r.trackingNumber} ($${Number(r.labelCost || 0).toFixed(2)})\nAuto-void scheduled: ${voidDate} ET`;
    }

    case 'ghost-track':
    case 'ghost_track': {
      const [trackingNumber, whCode] = args;
      if (!trackingNumber) return 'Usage: /ghost-track <trackingNumber> [WH_CODE]\nExample: /ghost-track 520490621205 NANA';
      const r = await trackOrphanGhost({ trackingNumber, warehouseCode: whCode ? whCode.toUpperCase() : null });
      if (!r.success) {
        if (r.action === 'not-a-ghost') {
          return `🛑 ${r.error}\nShipment ${r.shipmentId} — this looks like a real customer label, not a ghost. No action taken.`;
        }
        return `❌ Track orphan failed: ${r.error}`;
      }
      if (r.action === 'already-pending') return `ℹ️ Tracking ${trackingNumber} is already in the ghost-voids ledger. No action taken.`;
      const e = r.entry;
      const voidDate = new Date(e.voidAfter).toLocaleString('en-CA', { timeZone: 'America/Toronto', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      return `🧾 Orphan ghost tracked\nShipment: ${e.shipmentId}\nTracking: ${e.trackingNumber}\nWarehouse: ${e.warehouseCode || '(unknown)'} (${e.carrier})\nLabel cost: $${e.labelCost.toFixed(2)}\nAuto-void scheduled: ${voidDate} ET`;
    }

    case 'ghosts': {
      const g = ghostStatus();
      if (g.count === 0) return '👻 0 outstanding ghost labels.';
      const header = `👻 ${g.count} outstanding · $${g.exposure.toFixed(2)} exposure${g.maxOverdue > 0 ? ` · ⚠ ${g.maxOverdue}d max overdue` : ''}`;
      const rows = g.entries.map((e) => {
        const voidDate = e.voidAfter ? String(e.voidAfter).slice(0, 10) : '?';
        const overdue = e.daysOverdue > 0 ? ` (⚠ ${e.daysOverdue}d overdue)` : '';
        return `• ${e.warehouseCode || '?'} ${e.carrier || '?'} — ${e.trackingNumber} · $${e.labelCost.toFixed(2)} · void ${voidDate}${overdue}`;
      });
      return `${header}\n${rows.join('\n')}`;
    }

    case 'po':
    case 'replen': {
      // Usage:
      //   /po           → dry-run: propose + preview, no SF writes
      //   /po create    → live: create Salesforce POs (no email sent)
      //   /po create force → same but bypass budget caps
      try {
        const sub = (args[0] || 'preview').toLowerCase();
        const live = sub === 'create' || sub === 'live';
        const force = args.includes('force');
        const http = require('http');
        const body = JSON.stringify({ dryRun: !live, force });
        const chunks = [];
        await new Promise((resolve, reject) => {
          const r = http.request({
            host: 'localhost', port: PORT, path: '/api/fba/quick-po', method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          }, (res) => {
            res.on('data', (c) => chunks.push(c));
            res.on('end', resolve);
          });
          r.on('error', reject);
          r.write(body);
          r.end();
        });
        const data = JSON.parse(Buffer.concat(chunks).toString());
        if (!data.success) return `❌ /po failed: ${data.error || 'unknown'}`;
        if (data.message) return `ℹ️ ${data.message}`;
        const lines = [];
        lines.push(live ? `✅ Created POs:` : `📋 Proposal (dry-run — send /po create to commit):`);
        for (const key of Object.keys(data.preview)) {
          const p = data.preview[key];
          lines.push(`  ${p.vendor}/${p.bucket}: ${p.lineCount} SKU${p.lineCount===1?'':'s'} · ${p.totalUnits}u · $${p.totalCost.toFixed(2)}`);
        }
        if (live && data.sendResults) {
          lines.push(''); lines.push('SF POs:');
          for (const sr of data.sendResults) {
            for (const b of sr.buckets) {
              const po = b.sfPo?.poNumber || '(failed)';
              const err = b.error || b.sfPo?.error;
              lines.push(`  ${sr.vendor}/${b.bucket}: ${po}${err ? ' ⚠ ' + err : ''}`);
            }
          }
        }
        if (data.budgetBlocks?.length) {
          lines.push(''); lines.push('⚠️ Budget-blocked (use /po create force to override):');
          for (const bb of data.budgetBlocks) {
            lines.push(`  ${bb.vendor}: $${bb.pendingCost} — ${bb.blocks[0]}`);
          }
        }
        return lines.join('\n');
      } catch (e) {
        return `❌ /po error: ${e.message.slice(0, 400)}`;
      }
    }

    case 'mail':
    case 'imap': {
      const sub = (args[0] || 'poll').toLowerCase();
      const hasGraph = !!(process.env.MSGRAPH_CLIENT_ID && process.env.MSGRAPH_TENANT_ID && process.env.MSGRAPH_CLIENT_SECRET);
      const backendName = hasGraph ? 'Graph' : 'IMAP';
      const watcher = hasGraph ? require('./lib/mail-watcher') : require('./lib/imap-watcher');
      if (sub === 'poll' || sub === '') {
        try {
          const summary = await watcher.pollOnce({ autoIngest: false });
          return `${backendName} poll (log-only): seen=${summary.seen} parsed=${summary.parsed} skipped=${summary.skipped}${summary.errors.length ? `\nerrors: ${summary.errors.join('; ')}` : ''}`;
        } catch (e) {
          return `❌ ${backendName} poll failed: ${e.message.slice(0, 400)}`;
        }
      }
      if (sub === 'status') {
        const state = watcher.loadState();
        const tokenLine = hasGraph
          ? `  graph tokens: ${watcher.loadTokens ? (watcher.loadTokens() ? 'present' : '(none — /api/fba/mail-oauth/login first)') : 'n/a'}\n`
          : `  lastSeenUid: ${state.lastSeenUid}\n`;
        return `${backendName} state:\n${tokenLine}  lastPolledAt: ${state.lastPolledAt || '(never)'}\n  autoIngest: ${process.env.FBA_IMAP_AUTO_INGEST === '1' ? 'ON' : 'OFF (log-only)'}`;
      }
      if (sub === 'login' && hasGraph) {
        return 'To authorize Graph API: from your laptop, run:\n\n  ssh -L 3456:localhost:3456 fred@freds-mac-mini.taila452b5.ts.net\n\nthen open http://localhost:3456/api/fba/mail-oauth/login in your browser and consent with mac@customfc.ca.';
      }
      return 'Usage: /mail [poll|status|login]';
    }

    case 'budget': {
      const budgetGuards = require('./lib/budget-guards');
      const sub = (args[0] || 'show').toLowerCase();
      if (sub === 'show' || sub === '') {
        const cfg = budgetGuards.loadConfig();
        const exposure = budgetGuards.computeExposure();
        return [
          `*Budget status*`,
          `Today:  $${exposure.today.toFixed(2)} / $${cfg.dailyCap.toFixed(2)}`,
          `Week:   $${exposure.week.toFixed(2)} / $${cfg.weeklyCap.toFixed(2)}`,
          `Open:   $${exposure.openPoEstimate.toFixed(2)} / $${cfg.openPoCap.toFixed(2)}  (rough — 30d archive sum)`,
          `Per-PO: $${cfg.perPoCap.toFixed(2)}`,
          '',
          `Tune: /budget set <daily|weekly|openPo|perPo> <amount>`,
        ].join('\n');
      }
      if (sub === 'set') {
        const key = args[1];
        const amount = Number(args[2]);
        const keyMap = { daily: 'dailyCap', weekly: 'weeklyCap', openpo: 'openPoCap', perpo: 'perPoCap' };
        const field = keyMap[(key || '').toLowerCase()];
        if (!field || !Number.isFinite(amount) || amount < 0) {
          return 'Usage: /budget set <daily|weekly|openPo|perPo> <amount>\nExample: /budget set daily 20000';
        }
        const next = budgetGuards.saveConfig({ [field]: amount });
        return `✅ ${field} set to $${amount.toFixed(2)}\n\n${JSON.stringify(next, null, 2)}`;
      }
      return 'Usage: /budget show | /budget set <daily|weekly|openPo|perPo> <amount>';
    }

    case 'claude': {
      const prompt = args.join(' ');
      if (!prompt) return 'Usage: /claude <message>\nOr just type a message without a command.';
      handleClaudeMessage(prompt); // fire and forget
      return null; // suppress default reply — handleClaudeMessage sends its own
    }

    default: {
      // Anything unrecognized goes to Claude
      const fullText = [command, ...args].join(' ');
      handleClaudeMessage(fullText); // fire and forget
      return null;
    }
  }
}

app.listen(PORT, () => {
  console.log(`YourFloors ops UI running at http://localhost:${PORT}`);
  console.log(`Cron schedule (America/Toronto):`);
  console.log(`  07:00 / 10:00 / 12:00 / 13:30 weekdays — stage + buy + POs`);
  console.log(`  14:00 daily — email Kaitlyn sweep (late buys roll to next morning's orphan sweep)`);
  console.log(`  :15 hourly 07-17 ET — orphan-email sweep (backstop; ${process.env.ORPHAN_SWEEP_LIVE === '1' ? 'LIVE' : 'SHADOW'})`);
  console.log(`  09:30 weekdays — stale-parcel reminder, Purolator only (${process.env.STALE_REMINDER_LIVE === '1' ? 'LIVE' : 'SHADOW'})`);
  console.log(`  14:30 weekdays — pickup sweep (next biz day)`);
  console.log(`  15:00 weekdays — daily digest Telegram`);
  console.log(`  06:00 weekdays — FBA morning pull (inventory planning + Buy Box + Prosol stock) + auto-reprice`);
  console.log(`  02:30 daily — analytics DB backup (online snapshot, 30-day retention)`);
  console.log(`  03:00 daily — analytics ETL (SP-API orders + settlements, Shopify, SF costs, snapshots)`);
  console.log(`  07:15 weekdays — daily analytics alerts (cost hikes, BB losers, low cover, new dogs, margin drop)`);
  console.log(`  08:00 weekdays + 10:00 Sat — stale-tracker scan`);
  console.log(`  08:30 BC daily — Amazon unshipped check (resend missing tracking, late orders to Mac)`);
  if (!CRON_DISABLED) {
    telegram.startPolling({
      allowedChatId: process.env.TELEGRAM_CHAT_ID,
      onCommand: handleTelegramCommand,
    });
  } else {
    console.warn('⚠️  Telegram bot polling skipped (DISABLE_CRON=1)');
  }

  // Mail watcher for vendor replies (carton dims + ready-to-ship acks). Two
  // possible backends — Graph API (if MSGRAPH_* env is set) or IMAP basic
  // auth (legacy, blocked on most M365 tenants now). Graph is preferred;
  // IMAP is retained for non-M365 setups or tenants where basic auth is on.
  if (process.env.FBA_IMAP_POLL === '1' && !CRON_DISABLED) {
    const hasGraph = !!(process.env.MSGRAPH_CLIENT_ID && process.env.MSGRAPH_TENANT_ID && process.env.MSGRAPH_CLIENT_SECRET);
    const backend = hasGraph ? './lib/mail-watcher' : './lib/imap-watcher';
    try {
      const watcher = require(backend);
      watcher.startPolling({
        intervalMs: Number(process.env.FBA_IMAP_POLL_INTERVAL_MS || 5 * 60 * 1000),
        autoIngest: process.env.FBA_IMAP_AUTO_INGEST === '1',
      });
      console.log(`[startup] mail watcher: ${hasGraph ? 'Graph API' : 'IMAP basic auth'}`);
    } catch (e) {
      console.error(`[startup] mail watcher (${backend}) failed to start:`, e.message);
    }
  }
  // Ghost-ledger reconcile at startup: catches wiped state files or
  // crashed-mid-save inconsistencies. Alerts loudly via Telegram on mismatch.
  reconcileGhostLedger()
    .then((r) => {
      console.log(`[startup] ghost ledger — ${r.outstanding} outstanding, ${r.orphans.length} orphan, ${r.stale.length} stale`);
    })
    .catch((err) => console.error('[startup] ghost reconcile failed:', err.message));
});
