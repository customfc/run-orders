'use strict';
/**
 * Floor desk: yourfloors.ca flooring orders of 1 to 3 boxes (by parcel band), shipped by UPS from the vendor's dock,
 * end to end with no hand steps.
 *
 * Why (2026-12-04, campaigns/2026-12-10x/shipping/SHIPPING.md): a 1-box buyer paid the $199 to $649 pallet card for
 * a delivery that costs $24 to $103 by parcel, and 0 small flooring orders sold since July. The "Flooring Parcel"
 * delivery profile now charges $49 a box West, $85 ON/QC, $99 Atlantic on the cartons in data/floor-parcel.json
 * (Unifloor, 50 lb or less, 61 in or shorter, loss-free from Graybar Rd on every standard-area lane). #1295 (June)
 * was the hand-run prototype of this flow; the sample desk (lib/sample-desk.js) already books UPS at the same dock.
 *
 * One tick (server.js cron right after the sample desk, or scripts/ops/floor-desk.js):
 *   1. INTAKE  open ShipStation orders whose items are all parcel cartons from data/floor-parcel.json (plus any
 *              "Order a Sample" pieces), placed on/after FLOOR_DESK_SINCE, cart weight within the parcel bands.
 *   2. CHECK   UPS Standard quote per box WITH the carton dims (UPS quotes include the long-box charge; Purolator's
 *              do not, see reference_oversize_parcel_quote_vs_charge). Order margin = 97% of (goods + shipping
 *              charged) - list cost - labels. Below zero (remote UPS extended-area postcodes) or a label over
 *              FLOOR_DESK_LABEL_MAX -> hold, one email to Mac; he answers "ship it" in that thread to override.
 *   3. BUY     one label per factory carton (never repacked), from the vendor dock, declared at the carton's weight
 *              and dims. A label that bills more than its quote (+15% +$3) is voided and the order held.
 *   4. SEND    UPS pickup at the dock (shared ledger with the sample desk: one pickup per dock per day), then one email
 *              from hello@ to the vendor's order desk + dock, tagged [FLOOR-<order>], with the labels attached.
 *   5. SHIP    Shopify fulfilment with the UPS tracking numbers (Shopify emails the customer), ShipStation marked
 *              shipped.
 *   6. WATCH   vendor replies in the [FLOOR-n] thread: out of stock, discontinued or a question -> Mac, once.
 *
 * FLOOR_DESK_LIVE=1 makes it act. Unset = shadow: logs what it would quote/buy/send, writes nothing.
 */

const fs = require('fs');
const path = require('path');
const desk = require('./sample-desk');

const CATALOG_FILE = process.env.FLOOR_DESK_CATALOG || path.join(__dirname, '..', 'data', 'floor-parcel.json');
const LABEL_DIR = process.env.FLOOR_DESK_LABEL_DIR || path.join(__dirname, '..', 'data', 'floor-desk', 'labels');
const SINCE = process.env.FLOOR_DESK_SINCE || '2026-12-05';
const LABEL_MAX = Number(process.env.FLOOR_DESK_LABEL_MAX || 140);   // per box; worst standard lane quote is $116.63
const FEE = 0.03;                                                     // card fees on goods + shipping
const VOID_GAP = (quote) => quote * 1.15 + 3;                        // label billed over this -> void + hold
const MODEL = 'claude-opus-5-5';

// Order desk + the dock (Olivia hands boxes to UPS at Graybar Rd), Paul + Mac copied.
const VENDORS = {
  unifloor: { key: 'unifloor', name: 'Unifloor', to: ['info@unifloor.ca', 'olivia@unifloor.ca'], cc: ['paul@unifloor.ca', desk.MAC] },
};
const dockFor = (key) => desk.SUPPLIERS.find((s) => s.key === key && s.mode === 'label');

// ── Catalog + pure planning ─────────────────────────────────────────────────
const normSku = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
let _cat = null;
function loadCatalog(file = CATALOG_FILE) {
  if (_cat && _cat.file === file) return _cat;
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bySku = new Map(j.cartons.map((c) => [normSku(c.sku), c]));
  _cat = { file, maxLb: Number(j.parcelMaxLb || 150), bySku, profileName: j.profileName };
  return _cat;
}

/** Pure: split ShipStation items into floor cartons, sample pieces and anything else. */
function classifyItems(items, cat, isSample) {
  const floor = []; const samples = []; const other = [];
  for (const it of items || []) {
    if (isSample(it)) { samples.push(it); continue; }
    const c = cat.bySku.get(normSku(it.sku));
    if (c) floor.push({ item: it, carton: c }); else other.push(it);
  }
  return { floor, samples, other };
}

/** Pure: one box per factory carton. Returns { boxes, totalLb, suppliers }. */
function planBoxes(lines) {
  const boxes = [];
  for (const l of lines) for (let i = 0; i < Number(l.qty || 0); i++) boxes.push({ sku: l.carton.sku, name: l.name || l.carton.title, lb: Number(l.carton.lb), dims: l.carton.dimsIn, supplier: l.carton.supplier });
  return { boxes, totalLb: +boxes.reduce((s, b) => s + b.lb, 0).toFixed(2), suppliers: [...new Set(boxes.map((b) => b.supplier))] };
}

/** Pure: what the order keeps after goods cost, labels and card fees. */
function orderMargin({ goods, shippingCharged, cost, labels }) {
  return +((1 - FEE) * (Number(goods) + Number(shippingCharged)) - Number(cost) - Number(labels)).toFixed(2);
}

/** Pure: did Mac tell us to ship a held order anyway? */
const saysShipIt = (text) => /\bship\b/i.test(text || '') && !/\b(don'?t|do not|cancel|hold|wait)\b/i.test(text || '');

// ── ShipStation ─────────────────────────────────────────────────────────────
const ss = () => require('./shipstation-v2');
const jbody = (r) => { try { return JSON.parse(r.body); } catch { return null; } };
const dimsOf = (b) => ({ units: 'inches', length: b.dims.length, width: b.dims.width, height: b.dims.height });

async function openFloorOrders(cat) {
  const { isSampleItem } = require('./sample-item');
  const out = [];
  for (let page = 1; page < 20; page++) {
    const r = jbody(await ss().v1Request('GET', `/orders?orderStatus=awaiting_shipment&pageSize=500&page=${page}`));
    if (!r) throw new Error('ShipStation orders read failed');
    for (const o of r.orders || []) {
      const c = classifyItems(o.items, cat, isSampleItem);
      if (c.floor.length && !c.other.length) out.push(o);
    }
    if (page >= (r.pages || 1)) break;
  }
  return out;
}

async function quoteBox(shipFrom, shipTo, box) {
  const r = await ss().v1Request('POST', '/shipments/getrates', {
    carrierCode: 'ups_walleted', serviceCode: 'ups_standard', packageCode: 'package',
    fromPostalCode: shipFrom.postalCode.replace(/\s/g, ''), fromCity: shipFrom.city, fromState: shipFrom.state,
    toState: shipTo.state, toCountry: 'CA', toPostalCode: String(shipTo.postalCode || '').replace(/\s/g, ''), toCity: shipTo.city,
    weight: { value: box.lb, units: 'pounds' }, dimensions: dimsOf(box), confirmation: 'none', residential: shipTo.residential !== false,
  });
  const rates = jbody(r);
  if (!Array.isArray(rates)) return null;
  const std = rates.find((x) => String(x.serviceCode || '').trim() === 'ups_standard');
  return std ? +(Number(std.shipmentCost || 0) + Number(std.otherCost || 0)).toFixed(2) : null;
}

async function buyBox(shipFrom, shipTo, box, shipDate) {
  const r = await ss().v1Request('POST', '/shipments/createlabel', {
    carrierCode: 'ups_walleted', serviceCode: 'ups_standard', packageCode: 'package', confirmation: 'none',
    shipDate, weight: { value: box.lb, units: 'pounds' }, dimensions: dimsOf(box),   // flooring: dims ALWAYS (long-box charge)
    shipFrom, shipTo, testLabel: false,
  });
  const j = jbody(r);
  if (!j?.trackingNumber) throw new Error(`createlabel failed: ${String(r.body).slice(0, 300)}`);
  return { trackingNumber: j.trackingNumber, shipmentId: j.shipmentId, cost: +(Number(j.shipmentCost || 0) + Number(j.insuranceCost || 0)).toFixed(2), pdfB64: j.labelData };
}

async function voidLabel(shipmentId) {
  const r = await ss().v1Request('POST', '/shipments/voidlabel', { shipmentId });
  const j = jbody(r);
  return Boolean(j?.approved);
}

// ── Shopify ─────────────────────────────────────────────────────────────────
async function shopifyFloorOrder(orderNumber, gql) {
  const r = await gql(`query($q: String!) { orders(first: 1, query: $q) { nodes {
      id name cancelledAt displayFulfillmentStatus totalShippingPriceSet { shopMoney { amount } }
      lineItems(first: 50) { nodes { id title sku quantity discountedTotalSet { shopMoney { amount } } customAttributes { key value } } } } } }`, { q: `name:#${orderNumber}` });
  const o = r.data?.orders?.nodes?.[0];
  if (!o) return null;
  const { sampleOf } = require('./sample-item');
  const lines = o.lineItems.nodes.map((li) => {
    const item = { properties: li.customAttributes.map((a) => ({ name: a.key, value: a.value })), name: li.title, sku: li.sku };
    return { lineItemId: li.id, sku: li.sku, qty: li.quantity, name: desk.displayName(li.title), total: Number(li.discountedTotalSet.shopMoney.amount),
      isSample: Boolean(sampleOf(item)) || /^order a sample$/i.test(li.title), sampleOf: sampleOf(item) };
  });
  return { gid: o.id, cancelled: Boolean(o.cancelledAt), shippingCharged: Number(o.totalShippingPriceSet.shopMoney.amount), lines };
}

// ── Mail ────────────────────────────────────────────────────────────────────
const SIGN = 'Thanks,\nMac\nYourFloors';
const tag = (n) => `[FLOOR-${n}]`;
function orderEmail(n, rec, pickupLine) {
  const floor = rec.lines.filter((l) => !l.isSample).map((l) => `${l.qty} x ${l.name} (item ${l.sku})`).join('\n');
  const samples = rec.lines.filter((l) => l.isSample).map((l) => `${l.qty} x ${desk.displayName(l.sampleOf || l.name)}`);
  const nb = rec.boxes.length;
  return [
    `Hi team,\n\nPlease pick this order for our customer, order ${n} (our PO YF-${n}):\n\n${floor}\n`,
    samples.length ? `Please also put a sample piece, cut to about 30 cm, inside the first box:\n${samples.join('\n')}\n` : '',
    `There ${nb > 1 ? `are ${nb} prepaid UPS labels` : 'is 1 prepaid UPS label'} attached, one per box as it comes from the factory (no repacking). `
      + `These go by courier, not truck, so please tape the box ends well. ${pickupLine}\n`,
    `Please invoice us as usual. If anything is out of stock or discontinued, reply here and we'll sort it out.\n\n${SIGN}`,
  ].filter(Boolean).join('\n');
}

async function threadFor(g, conversationIds, n) {
  const sel = '$select=id,subject,from,receivedDateTime,sentDateTime,conversationId,body,isDraft';
  const seen = new Map();
  for (const cid of conversationIds || []) {
    const r = await g.graphFetch(`/me/messages?$filter=${encodeURIComponent(`conversationId eq '${cid}'`)}&$top=50&${sel}`).then((x) => x.json()).catch(() => ({}));
    for (const m of r.value || []) seen.set(m.id, m);
  }
  const s = await g.graphFetch(`/me/messages?$search=${encodeURIComponent(`"FLOOR-${n}"`)}&$top=25&${sel}`).then((x) => x.json()).catch(() => ({}));
  for (const m of s.value || []) if (String(m.subject || '').includes(tag(n))) seen.set(m.id, m);
  return [...seen.values()].filter((m) => !m.isDraft).map((m) => ({
    id: m.id, conversationId: m.conversationId, subject: m.subject || '',
    from: ((a) => (a.includes('@') ? a : desk.HELLO))((m.from?.emailAddress?.address || '').toLowerCase()),
    at: m.receivedDateTime || m.sentDateTime, text: g.bodyText ? g.bodyText(m.body) : String(m.body?.content || ''),
  })).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

const VENDOR_READ = `You read a flooring supplier's reply about a stock order YourFloors placed with them (prepaid UPS labels attached).
Report only what the NEWEST message says. out_of_stock: products they say are out of stock, discontinued or short.
question: anything WE must answer before they can ship (not pleasantries, not "will do"). ack_only: they just confirm or
say it will ship. confident: false if unclear or about another order.`;
const VENDOR_TOOL = { name: 'submit_reading', description: 'Report what the supplier said.', input_schema: { type: 'object', properties: {
  out_of_stock: { type: 'array', items: { type: 'string' } }, question: { type: 'string' }, ack_only: { type: 'boolean' },
  summary: { type: 'string' }, confident: { type: 'boolean' } }, required: ['out_of_stock', 'ack_only', 'summary', 'confident'] } };

async function readVendor(n, rec, newest, anthropic) {
  if (!anthropic) { const Anthropic = require('@anthropic-ai/sdk'); anthropic = new Anthropic(); }
  const ctx = `Order ${n}, ordered from ${rec.vendorName}:\n${rec.lines.filter((l) => !l.isSample).map((l) => `- ${l.qty} x ${l.name}`).join('\n')}\n\nNEWEST MESSAGE from ${newest.from}:\n${desk.trimQuoted(newest.text).slice(0, 5000)}`;
  const messages = [{ role: 'user', content: ctx }];
  for (let turn = 0; turn < 3; turn++) {
    const res = await anthropic.beta.messages.create({ model: MODEL, max_tokens: 2000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'medium' }, system: VENDOR_READ, tools: [VENDOR_TOOL], messages });
    const use = res.content.find((b) => b.type === 'tool_use' && b.name === 'submit_reading');
    if (use) return use.input;
    if (res.stop_reason === 'refusal') return null;
    messages.push({ role: 'assistant', content: res.content }, { role: 'user', content: 'Call submit_reading now.' });
  }
  return null;
}

/** Hold the order and tell Mac once per reason, from hello@ in a [FLOOR-n] thread he can answer "ship it" in. */
async function hold(ctx, rec, why, detail = '') {
  rec.holds = rec.holds || [];
  if (rec.holds.some((h) => h.why === why)) { rec.status = 'held'; return; }
  const n = rec.orderNumber;
  const text = `Floor order #${n} (${rec.customer}) is on hold.\n\nWhy: ${why}\n${detail ? `\n${detail}\n` : ''}\n`
    + `Nothing has been sent to ${rec.vendorName || 'the vendor'}${rec.labels?.length ? ' (labels bought so far are listed above)' : ''}. `
    + `Reply "ship it" in this thread and the desk buys the labels and ships on its next pass (every 30 minutes), or cancel the order in Shopify.`;
  ctx.log(`#${n}: HOLD ${why}${detail ? `\n${detail.replace(/^/gm, '  ')}` : ''}`);
  if (ctx.live) {
    const r = await desk.sendNew(ctx.getG(), { to: [desk.MAC], cc: [], subject: `${tag(n)} Floor order #${n} needs you: ${why.slice(0, 80)}`, text });
    if (r.conversationId) rec.conversationIds.push(r.conversationId);
  }
  rec.holds.push({ why, at: new Date().toISOString() });
  rec.status = 'held';
}

// ── The tick ─────────────────────────────────────────────────────────────────
/** opts: { live, only, log, gql, graph, anthropic, now }. Never buys or sends unless live. */
async function tick(opts = {}) {
  const live = Boolean(opts.live);
  const out = [];
  const ctx = { live, log: (s) => { out.push(s); (opts.log || console.log)(s); } };
  const now = opts.now || new Date();
  const gql = opts.gql || require('./shopify-graphql').graphql;
  let g = null; ctx.getG = () => (g = g || opts.graph || desk.graph());
  const cat = loadCatalog(opts.catalogFile);
  const state = desk.loadState(); state.floor = state.floor || {};
  const save = () => { if (live) desk.saveState(state); };
  const audit = require('./audit');

  const open = await openFloorOrders(cat);
  for (const o of open) {
    const n = String(o.orderNumber);
    if (opts.only && n !== String(opts.only)) continue;
    let rec = state.floor[n];
    if (!rec && String(o.orderDate).slice(0, 10) < SINCE) continue;
    if (rec && (rec.done || rec.status === 'skipped')) continue;
    try {
      if (!rec) {
        const sh = await shopifyFloorOrder(n, gql);
        if (!sh || sh.cancelled) { ctx.log(`#${n}: ${sh ? 'cancelled' : 'not in Shopify'}, skipped`); continue; }
        const floorLines = sh.lines.filter((l) => !l.isSample).map((l) => ({ ...l, carton: cat.bySku.get(normSku(l.sku)) }));
        if (floorLines.some((l) => !l.carton)) { ctx.log(`#${n}: has a non-parcel line, left for the pipeline`); continue; }
        const plan = planBoxes(floorLines);
        rec = { orderNumber: n, orderId: o.orderId, orderGid: sh.gid, customer: o.shipTo?.name || '', createdAt: now.toISOString(),
          lines: sh.lines, boxes: plan.boxes, totalLb: plan.totalLb, shippingCharged: sh.shippingCharged,
          goods: +sh.lines.reduce((s, l) => s + l.total, 0).toFixed(2),
          cost: +floorLines.reduce((s, l) => s + Number(l.carton.listCost) * l.qty, 0).toFixed(2),
          vendorKey: plan.suppliers[0], vendorName: VENDORS[plan.suppliers[0]]?.name, conversationIds: [], seenIds: [], labels: [], status: 'new' };
        if (plan.suppliers.length !== 1 || !VENDORS[rec.vendorKey] || !dockFor(rec.vendorKey)) {
          ctx.log(`#${n}: supplier ${plan.suppliers.join('+')} has no parcel dock, left for the pipeline`); continue;
        }
        if (plan.totalLb > cat.maxLb) { ctx.log(`#${n}: ${plan.totalLb} lb is over the ${cat.maxLb} lb parcel band (pallet load), left for the pipeline`); continue; }
        if (live) { state.floor[n] = rec; save(); }
      }

      if (rec.status === 'held') {
        const thread = rec.conversationIds.length ? await threadFor(ctx.getG(), rec.conversationIds, n) : [];
        const lastHold = (rec.holds || []).map((h) => h.at).sort().pop();
        const go = thread.find((m) => (m.from === String(desk.MAC).toLowerCase() || m.from === desk.HELLO) && lastHold && m.at > lastHold && !/^Floor order #/.test(desk.trimQuoted(m.text)) && saysShipIt(desk.trimQuoted(m.text)));
        if (!go) continue;
        ctx.log(`#${n}: Mac said ship it, resuming`);
        rec.override = true; rec.status = rec.labels.length ? 'labelled' : 'new';
      }

      const v = VENDORS[rec.vendorKey]; const dock = dockFor(rec.vendorKey);
      const shipTo = desk.shipToFrom(o);
      if (rec.status === 'new') {
        // ── CHECK
        const quotes = [];
        for (const b of rec.boxes) quotes.push(await quoteBox(dock.shipFrom, shipTo, b));
        const labels = quotes.reduce((s, q) => s + (q || 0), 0);
        const margin = orderMargin({ goods: rec.goods, shippingCharged: rec.shippingCharged, cost: rec.cost, labels });
        const planTxt = rec.boxes.map((b, i) => `box ${i + 1}: ${b.lb} lb ${b.dims.length}x${b.dims.width}x${b.dims.height} in ${b.name} -> UPS Standard ${quotes[i] == null ? 'no quote' : `$${quotes[i].toFixed(2)}`}`).join('\n')
          + `\ngoods $${rec.goods}, shipping charged $${rec.shippingCharged}, list cost $${rec.cost}, labels $${labels.toFixed(2)}, card fees 3% -> order keeps $${margin}`;
        ctx.log(`#${n}: plan from ${dock.dock} to ${shipTo.city} ${shipTo.state} ${shipTo.postalCode}\n${planTxt.replace(/^/gm, '  ')}`);
        rec.quoted = { quotes, margin, at: now.toISOString() };
        if (!rec.override) {
          if (quotes.some((q) => q == null)) { await hold(ctx, rec, 'UPS gave no quote for a box', planTxt); save(); continue; }
          if (quotes.some((q) => q > LABEL_MAX)) { await hold(ctx, rec, `a UPS label quotes over $${LABEL_MAX} (remote postcode)`, planTxt); save(); continue; }
          if (margin < 0) { await hold(ctx, rec, `shipping by parcel would lose $${Math.abs(margin).toFixed(2)} on this order (UPS remote-area charges)`, planTxt); save(); continue; }
        }
        if (!live) continue;
        // ── BUY (saved per label, so a crash resumes instead of buying twice)
        rec.status = 'buying'; rec.pickupDate = desk.nextBusinessDay(desk.ptDate(now)); save();
      }
      if (rec.status === 'buying') {
        for (let i = rec.labels.length; i < rec.boxes.length; i++) {
          const b = rec.boxes[i];
          const l = await buyBox(dock.shipFrom, shipTo, b, rec.pickupDate);
          const quote = rec.quoted?.quotes?.[i];
          if (quote != null && l.cost > VOID_GAP(quote) && !rec.override) {
            const voided = await voidLabel(l.shipmentId).catch(() => false);
            audit.log({ action: 'floor-desk-label-voided', orderNumber: n, tracking: l.trackingNumber, cost: l.cost, quote, voided });
            await hold(ctx, rec, `UPS billed $${l.cost.toFixed(2)} for box ${i + 1} against a $${quote.toFixed(2)} quote (label ${voided ? 'voided' : 'NOT voided, void it in ShipStation'})`);
            save(); break;
          }
          fs.mkdirSync(LABEL_DIR, { recursive: true });
          const file = path.join(LABEL_DIR, `${n}-${rec.vendorKey}-${l.trackingNumber}.pdf`);
          fs.writeFileSync(file, Buffer.from(l.pdfB64, 'base64'));
          rec.labels.push({ trackingNumber: l.trackingNumber, shipmentId: l.shipmentId, cost: l.cost, file });
          save();
          audit.log({ action: 'floor-desk-label', orderNumber: n, tracking: l.trackingNumber, cost: l.cost, lb: b.lb, dims: b.dims });
          if (i < rec.boxes.length - 1) await new Promise((r) => setTimeout(r, Number(process.env.FLOOR_DESK_LABEL_GAP_MS || 4000)));
        }
        if (rec.status === 'held') continue;
        rec.status = 'labelled'; save();
      }
      if (rec.status === 'labelled') {
        // ── SEND: pickup, vendor email, Shopify, ShipStation. Each step once.
        const leg = { labels: rec.labels };
        if (!rec.pickupLine) { rec.pickupLine = await desk.bookDockPickup(ctx, dock, leg, rec.pickupDate, state); rec.pickup = leg.pickup || null; save(); }
        if (!rec.emailedAt) {
          const files = rec.labels.map((l) => ({ name: `UPS-label-order-${n}-${l.trackingNumber}.pdf`, b64: fs.readFileSync(l.file).toString('base64') }));
          const items = rec.lines.filter((l) => !l.isSample);
          const subject = `${tag(n)} Order for UPS pickup at ${dock.dock}: ${items[0].name}${items.length > 1 ? ` + ${items.length - 1} more` : ''}`;
          const r = await desk.sendNew(ctx.getG(), { to: v.to, cc: v.cc, subject, text: orderEmail(n, rec, rec.pickupLine), files });
          if (r.conversationId) rec.conversationIds.push(r.conversationId);
          rec.emailedAt = new Date().toISOString(); save();
          audit.log({ action: 'floor-desk-ordered', orderNumber: n, vendor: rec.vendorKey, to: v.to, labels: rec.labels.map((l) => l.trackingNumber) });
        }
        if (!rec.fulfilledAt) {
          const f = await desk.fulfilLeg(rec.orderGid, { lines: rec.lines, tracking: rec.labels.map((l) => ({ carrier: 'UPS', number: l.trackingNumber })) }, gql);
          rec.fulfillment = f; rec.fulfilledAt = new Date().toISOString(); save();
        }
        const ms = await ss().v1Request('POST', '/orders/markasshipped', { orderId: rec.orderId, carrierCode: 'ups_walleted', shipDate: desk.ptDate(), trackingNumber: rec.labels[0].trackingNumber, notifyCustomer: false, notifySalesChannel: false });
        if (ms.status >= 300 && !/already/i.test(String(ms.body))) throw new Error(`markasshipped HTTP ${ms.status}: ${String(ms.body).slice(0, 200)}`);
        rec.status = 'shipped'; rec.shippedAt = new Date().toISOString(); save();
        ctx.log(`#${n}: shipped ${rec.labels.map((l) => `${l.trackingNumber} $${l.cost.toFixed(2)}`).join(', ')}; ${rec.pickupLine}`);
        audit.log({ action: 'floor-desk-shipped', orderNumber: n, labels: rec.labels.map((l) => ({ t: l.trackingNumber, cost: l.cost })), margin: rec.quoted?.margin });
      }
    } catch (e) {
      ctx.log(`#${n}: ERROR ${e.message}`);
      audit.log({ action: 'floor-desk-error', orderNumber: n, error: String(e.message).slice(0, 500) });
      if (rec && live) { rec.errors = (rec.errors || 0) + 1; save(); if (rec.errors === 3) await hold(ctx, rec, `the floor desk failed 3 passes in a row: ${e.message.slice(0, 160)}`).then(save).catch(() => {}); }
    }
  }

  // ── WATCH shipped orders for a vendor reply (out of stock, a question). ShipStation no longer lists them as open.
  for (const rec of Object.values(state.floor)) {
    if (rec.status !== 'shipped' || rec.done || !rec.conversationIds.length) continue;
    if (opts.only && rec.orderNumber !== String(opts.only)) continue;
    const ageDays = (now - new Date(rec.shippedAt)) / 864e5;
    if (ageDays > 14) { rec.done = true; save(); continue; }
    try {
      const thread = await threadFor(ctx.getG(), rec.conversationIds, rec.orderNumber);
      const ours = (m) => m.from === desk.HELLO || m.from === String(desk.MAC).toLowerCase();
      const fresh = thread.filter((m) => !ours(m) && !rec.seenIds.includes(m.id));
      if (!fresh.length) continue;
      const newest = fresh[fresh.length - 1];
      const reading = await readVendor(rec.orderNumber, rec, newest, opts.anthropic);
      rec.seenIds.push(...fresh.map((m) => m.id));
      audit.log({ action: 'floor-desk-read', orderNumber: rec.orderNumber, from: newest.from, reading });
      ctx.log(`#${rec.orderNumber}: ${rec.vendorName} wrote: ${reading ? reading.summary : '(unreadable)'}`);
      const bad = !reading || reading.confident === false || (reading.out_of_stock || []).length || reading.question;
      if (bad && live) {
        const { sendEmail } = require('./emailer');
        await sendEmail({ to: desk.MAC, subject: `Floor order #${rec.orderNumber}: ${rec.vendorName} replied, needs you`, text:
          `${rec.vendorName} replied on floor order #${rec.orderNumber} after the labels went out (the customer already has UPS tracking).\n\n`
          + `${reading ? reading.summary : 'The desk could not read the reply.'}\n\nWhat ${newest.from} wrote:\n${desk.trimQuoted(newest.text).slice(0, 1500)}\n\n`
          + `Labels: ${rec.labels.map((l) => `${l.trackingNumber} ($${l.cost.toFixed(2)}, ShipStation shipment ${l.shipmentId})`).join(', ')}. Void them in ShipStation if the order can't ship.` });
      }
      save();
    } catch (e) { ctx.log(`#${rec.orderNumber}: watch error ${e.message}`); }
  }
  return { lines: out, state };
}

module.exports = { tick, loadCatalog, classifyItems, planBoxes, orderMargin, saysShipIt, orderEmail, VENDORS, LABEL_MAX };
