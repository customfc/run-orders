/**
 * Pickup runner (PICKUP-ZONES-PLAN.md section 3, Mac 2026-10-02): runs every pickup order end to end so nobody
 * handles them by hand.
 *
 *   coast   "Pickup at our Sechelt warehouse" / "... Powell River showroom": the Tue/Fri truck flow
 *           (lib/pickup-actions.js decides, lib/pickup-messages.js words it). Its mark_ready marks the order's
 *           native local-pickup fulfillment order ready in Shopify, and Shopify sends its own Ready email. An
 *           order with no native pickup fulfillment order (the old $0 pickup shipping rate) gets our own
 *           ready_for_pickup email instead.
 *   branch  "Pickup at our <X> trade counter": PO email to Prosol marked CUSTOMER PICKUP with the branch copied
 *           (lib/branch-pickup.js buildPickupEmail), branch_ordered email to the customer, ready by Mac's one-tap
 *           (or a branch reply, later), reminders, picked up.
 *   split   chose shipping but holds full-length trims (the cart guard stops almost all of these): the customer gets
 *           split_choice (pick a counter or a refund); a refund, or no answer in 5 business days, refunds the trims.
 *   mixed   plan B pickup-checkout with trims picked up and the rest shipped (PICKUP_CHECKOUT_B=1, lib/pickup-checkout.js):
 *           the record is a branch or coast pickup with part "pickup_lines", and every step runs on the trims alone
 *           (pc.pickupPart): the PO, the emails, ready, picked up, and the Shopify fulfilment of their own fulfillment
 *           order. The shipped part goes through the label path like any order and is never touched here.
 *
 * Picked up = the order is fulfilled in Shopify (staff tap Fulfill) or Mac's one-tap; we then send the thank-you.
 *
 * Modes (env PICKUP_RUNNER_LIVE): unset = SHADOW (plans everything, performs nothing, one digest email a day to Mac
 * listing what it would have done, with every customer email rendered); "coast" = coast orders live; "all" = all.
 * Every action has a stable key and is recorded in state.orders[name].done, so a rerun never repeats one.
 * State: data/pickup-state.json. plan() is pure; run() does the I/O through an injected io.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bp = require('./branch-pickup');
const packingSlip = require('./packing-slip');
const pa = require('./pickup-actions');
const pm = require('./pickup-messages');
const cm = require('./pickup-counter-messages');
const eta = require('./pickup-eta');
const pc = require('./pickup-checkout');

const STATE_PATH = path.join(__dirname, '..', 'data', 'pickup-state.json');

// Shopify's side of "ready". native: the order has a live native local-pickup fulfillment order (the trade counters
// and the Powell River showroom are Shopify pickup locations since October 2026); open: the ones not yet marked
// ready (OPEN; fulfillmentOrderLineItemsPreparedForPickup moves them to IN_PROGRESS and Shopify emails the
// customer). Neither for the old $0 pickup shipping rate (SHIPPING method): Shopify has nothing to mark there,
// so the customer gets our own ready_for_pickup email. #1416 (2026-10-19): ready was only ever our email, Shopify
// kept showing the order untouched, Mac marked it by hand four days later and the customer got a second Ready.
function pickupFulfillment(order) {
  const live = (order.fulfillmentOrders || []).filter((f) => f.methodType === 'PICK_UP' && !['CANCELLED', 'CLOSED'].includes(f.status));
  return { native: live.length > 0, open: live.filter((f) => f.status === 'OPEN').map((f) => f.id), prepared: live.some((f) => f.status === 'IN_PROGRESS') };
}
const BRANCHES_PATH = path.join(__dirname, '..', 'data', 'trade', 'pickup-branches.json');
const PUBLIC_BASE = process.env.RUN_ORDERS_PUBLIC_URL || 'http://freds-mac-mini.taila452b5.ts.net:3456';
const SITE = 'https://www.yourfloors.ca';
const SPLIT_DAYS = 5;
const QUIET_TYPES = new Set(['customer_email', 'branch_ask']);
const secret = () => process.env.PICKUP_SECRET || process.env.PROZONE_APPROVE_SECRET || process.env.SKU_RESOLVER_SECRET || '';

const loadBranches = (file = BRANCHES_PATH) => JSON.parse(fs.readFileSync(file, 'utf8')).branches;
const SKU_MAP_PATH = path.join(__dirname, '..', 'scripts', 'shipstation', 'sku-map.json');

/** Shopify SKU -> { apiSku (Prosol storefront and stock lookup), prosolSku (the code on a Prosol PO) } from the sku-map. */
function prosolCodes(sku, map = null) {
  const m = map || JSON.parse(fs.readFileSync(SKU_MAP_PATH, 'utf8')).mappings || {};
  const e = m[sku];
  if (!e || typeof e !== 'object') return { apiSku: sku, prosolSku: sku };
  return { apiSku: e.api_sku || e.prosol_sku || sku, prosolSku: e.prosol_sku || e.api_sku || sku };
}

/**
 * What a new counter pickup needs before the branch hears about it (Mac 2026-10-02 on #1405: "where's the PO", "there's
 * no stock in regina"): live Prosol stock at every location, then our Salesforce SO + PO. The counter must have it all:
 * there is no transfer arrangement with Prosol ("we've never discussed or negotiated transfer requests"), so short at
 * the counter means no PO and no branch email.
 * -> { lines, stock (bp.checkStock), poNumber? }; throws when Prosol or Salesforce can't be reached (retried next tick).
 */
async function branchFacts(order, rec, branches, io, map = null) {
  const b = branches.find((x) => x.code === rec.branch);
  if (!b) throw new Error(`no branch ${rec.branch}`);
  const code = b.map_code || b.code;
  const lines = order.lines.filter((l) => l.current > 0).map((l) => ({ sku: l.sku, name: l.name, ...prosolCodes(l.sku, map), quantity: l.current }));
  const stock = bp.checkStock(lines, code, await io.branchStock(lines, code, branches));
  if (stock.status !== 'READY') return { lines, stock };
  const poNumber = await io.ensurePo(order.name);
  if (!poNumber) throw new Error('no Salesforce PO number');
  return { lines, stock, poNumber };
}
function loadState(file = STATE_PATH) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { orders: {}, shadow: {} }; } }
function saveState(s, file = STATE_PATH) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 1)); fs.renameSync(`${file}.tmp`, file); }

function mode() { const m = String(process.env.PICKUP_RUNNER_LIVE || '').trim().toLowerCase(); return m === 'all' || m === 'coast' ? m : 'shadow'; }
const liveFor = (kind, m = mode()) => m === 'all' || (m === 'coast' && kind === 'coast');

// ── signing (one-tap links for Mac, choice links for customers) ─────────────────────────────────────────────────
const sign = (what, s = secret()) => (s ? crypto.createHmac('sha256', s).update(`pickup|${what}`).digest('hex').slice(0, 32) : null);
function verify(what, t, s = secret()) { const w = sign(what, s); return !!w && !!t && w.length === String(t).length && crypto.timingSafeEqual(Buffer.from(w), Buffer.from(String(t))); }
const tapUrl = (action, name) => `${PUBLIC_BASE}/pickup/${action}?o=${encodeURIComponent(name)}&t=${sign(`${action}|${name}`)}`;
const choiceUrl = (name, code, label) => `${SITE}/pages/trim-pickup?o=${encodeURIComponent(name.replace(/^#/, ''))}&c=${encodeURIComponent(code)}&n=${encodeURIComponent(label || '')}&t=${sign(`choice|${name}|${code}`)}`;

// ── Shopify read ────────────────────────────────────────────────────────────────────────────────────────────────
const ORDER_FIELDS = `id name createdAt processedAt cancelledAt displayFinancialStatus displayFulfillmentStatus email tags
  risk { recommendation assessments { riskLevel facts { description sentiment } } }
  customer { firstName lastName email }
  shippingAddress { firstName lastName city provinceCode zip }
  shippingLines(first: 5) { nodes { title } }
  customAttributes { key value }
  lineItems(first: 50) { nodes { id sku name quantity currentQuantity unfulfilledQuantity requiresShipping customAttributes { key value }
    variant { product { productType metafield(namespace: "pickup", key: "mode") { value } } } } }
  fulfillmentOrders(first: 10) { nodes { id status deliveryMethod { methodType } assignedLocation { location { id } }
    lineItems(first: 50) { nodes { id remainingQuantity lineItem { id } } } } }`;

const RISK_ORDER = ['NONE', 'LOW', 'MEDIUM', 'HIGH'];
function normalizeRisk(r) {
  if (!r) return null;
  const a = r.assessments || [];
  return {
    assessed: a.length > 0,
    level: a.reduce((m, x) => (RISK_ORDER.indexOf(x.riskLevel) > RISK_ORDER.indexOf(m) ? x.riskLevel : m), 'NONE'),
    recommendation: r.recommendation || null,
    against: a.flatMap((x) => (x.facts || []).filter((f) => f.sentiment === 'NEGATIVE').map((f) => f.description)),
  };
}

/**
 * Hold a counter pickup's PO on Shopify's high fraud risk (Mac 2026-10-19, after #1416 came in medium: "maybe on high
 * risk only"). A pickup has no Shopify Protect, and a stolen card collects in person. -> 'high' (held until Mac's
 * release tap) | 'wait' (Shopify assesses about 30 s after checkout: give it 30 min before going without) | null.
 */
function riskHold(order, rec, nowIso) {
  if (rec.riskReleasedAt || !order.risk) return null;
  if (order.risk.level === 'HIGH' || order.risk.recommendation === 'CANCEL') return 'high';
  if (!order.risk.assessed && Date.parse(nowIso) - Date.parse(order.paidAt || nowIso) < 1800e3) return 'wait';
  return null;
}

function normalize(o) {
  const lines = (o.lineItems.nodes || []).map((l) => {
    const prod = (l.variant && l.variant.product) || {};
    const pmode = (prod.metafield && prod.metafield.value) || (prod.productType === 'Schluter Profile' ? 'only' : null);
    return { id: l.id, sku: l.sku, name: l.name, quantity: l.quantity, current: l.currentQuantity, unfulfilled: l.unfulfilledQuantity, pickupMode: pmode,
      requiresShipping: l.requiresShipping, attrs: l.customAttributes || [] };
  });
  return {
    id: o.id, name: o.name, paidAt: o.processedAt || o.createdAt, cancelledAt: o.cancelledAt,
    financial: o.displayFinancialStatus, fulfillment: o.displayFulfillmentStatus,
    email: (o.customer && o.customer.email) || o.email || null,
    firstName: (o.customer && o.customer.firstName) || (o.shippingAddress && o.shippingAddress.firstName) || '',
    lastName: (o.customer && o.customer.lastName) || (o.shippingAddress && o.shippingAddress.lastName) || '',
    ship: o.shippingAddress || {},
    shippingLines: { nodes: (o.shippingLines.nodes || []).map((n) => ({ title: n.title })) },
    customAttributes: o.customAttributes || [],
    tags: o.tags || [],
    risk: normalizeRisk(o.risk),
    lines,
    fulfillmentOrders: (o.fulfillmentOrders.nodes || []).map((f) => ({ id: f.id, status: f.status, methodType: f.deliveryMethod && f.deliveryMethod.methodType,
      locationId: (f.assignedLocation && f.assignedLocation.location && f.assignedLocation.location.id) || null,
      lines: (f.lineItems.nodes || []).map((x) => ({ id: x.id, remaining: x.remainingQuantity, lineItemId: x.lineItem.id })) })),
  };
}

async function collect(gql, { now = new Date(), days = 45 } = {}) {
  const since = new Date(now.getTime() - days * 864e5).toISOString().slice(0, 10);
  const out = [];
  let after = null;
  do {
    const r = await gql(`query($q: String!, $a: String) { orders(first: 25, after: $a, query: $q, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor } nodes { ${ORDER_FIELDS} } } }`, { q: `status:open AND (fulfillment_status:unshipped OR fulfillment_status:partial) AND created_at:>=${since}`, a: after });
    out.push(...r.orders.nodes.map(normalize));
    after = r.orders.pageInfo.hasNextPage ? r.orders.pageInfo.endCursor : null;
  } while (after);
  return out;
}

async function fetchOrder(gql, id) {
  const r = await gql(`query($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`, { id });
  return r.order ? normalize(r.order) : null;
}

// ── classification ──────────────────────────────────────────────────────────────────────────────────────────────
const COAST_LOC = { sechelt: 'sechelt', 'powell river': 'powell_river' };

// Shopify's own pickup at Sechelt / Powell River (off since 2026-10-02; the Coast uses "Pickup at our ..." rates).
const COAST_LOCATIONS = { 'gid://shopify/Location/65050771623': 'sechelt', 'gid://shopify/Location/65050837159': 'powell_river' };

function classify(order, branches) {
  // Plan B mixed order (lib/pickup-checkout.js): only the trims are a pickup, at the counter in pickup_lines_location.
  // part = 'pickup_lines' sticks to the record, so the flow stays on the trims even if the flag is turned off later.
  if (pc.on() && pc.isMixed(order)) {
    const part = pc.PART;
    if (!order.lines.some((l) => pc.isPickupLine(l))) return { kind: 'hold', reason: 'mixed pickup-checkout order with no pickup lines', part };
    const nativeLocal = (order.fulfillmentOrders || []).find((f) => ['PICK_UP', 'LOCAL'].includes(f.methodType) && !['CANCELLED', 'CLOSED'].includes(f.status));
    if (nativeLocal) return { kind: 'hold', reason: `mixed pickup-checkout order whose other items are ${nativeLocal.methodType === 'LOCAL' ? 'local delivery' : 'a Shopify pickup'}`, part };
    const c = pc.mixedCounter(order);
    const coastRow = c.locationId && branches.find((b) => b.coast && b.pickup_location_id === c.locationId);
    if (coastRow) return { kind: 'coast', location: coastRow.code === 'PRIV' ? 'powell_river' : 'sechelt', native: true, part };
    const row = branches.find((b) => !b.coast && c.code && (b.code === c.code || b.map_code === c.code))
      || branches.find((b) => !b.coast && c.locationId && b.shopify_location_id === c.locationId);
    return row ? { kind: 'branch', branch: row.code, part } : { kind: 'hold', reason: `pickup counter ${c.code || c.locationId || '(none)'} is not in the branch table`, part };
  }
  // Shopify's own pickup (2026-10-02 native counters): the fulfillment order's location says which counter.
  const pick = (order.fulfillmentOrders || []).find((f) => f.methodType === 'PICK_UP' && f.locationId && !['CANCELLED', 'CLOSED'].includes(f.status));
  if (pick) {
    // The Coast's pickup-only locations (2026-10-02, "Shelf only"): Shopify offered them only for what's on our shelf.
    const coastRow = branches.find((b) => b.coast && b.pickup_location_id === pick.locationId);
    if (coastRow) return { kind: 'coast', location: coastRow.code === 'PRIV' ? 'powell_river' : 'sechelt', native: true };
    if (COAST_LOCATIONS[pick.locationId]) return { kind: 'coast', location: COAST_LOCATIONS[pick.locationId] };
    const row = branches.find((b) => !b.coast && b.shopify_location_id === pick.locationId);
    if (row) return { kind: 'branch', branch: row.code };
    return { kind: 'hold', reason: `Shopify pickup at a location that isn't a counter (${pick.locationId})` };
  }
  // Plan B pickup-checkout at a Coast pickup location (lib/pickup-checkout.js): the endpoint only takes it when that
  // location has it on the shelf, the same as Shopify's own Coast pickup, so it runs the shelf flow.
  if (pc.on() && pc.isPickupCheckout(order)) {
    const loc = pc.counterLocationId(order);
    const coastRow = loc && branches.find((b) => b.coast && b.pickup_location_id === loc);
    if (coastRow) return { kind: 'coast', location: coastRow.code === 'PRIV' ? 'powell_river' : 'sechelt', native: true };
  }
  const r = bp.resolvePickup(order, branches);
  if (r.kind) {
    if (r.hold) return { kind: 'hold', reason: r.hold };
    if (r.kind === 'coast_pickup') {
      const loc = COAST_LOC[String(r.city || '').toLowerCase()];
      return loc ? { kind: 'coast', location: loc } : { kind: 'hold', reason: `coast city ${r.city}` };
    }
    const row = branches.find((b) => b.code === r.branch || b.map_code === r.branch);
    return row ? { kind: 'branch', branch: row.code } : { kind: 'hold', reason: `branch ${r.branch} not in table` };
  }
  const trims = order.lines.filter((l) => l.pickupMode === 'only' && l.current > 0);
  if (trims.length) return { kind: 'split' };
  return { kind: null };
}

// ── places, distance ────────────────────────────────────────────────────────────────────────────────────────────
function placeFor(rec, branches, schedule = eta.DEFAULT_SCHEDULE) {
  if (rec.kind === 'coast') {
    const l = schedule.locations[rec.location];
    return { customer_name: l.customer_name, address: l.address, hours: l.hours, idNeeded: false };
  }
  const b = branches.find((x) => x.code === rec.branch);
  if (!b) throw new Error(`no branch ${rec.branch}`);
  const sat = b.hours && b.hours.sat && !/closed/i.test(b.hours.sat) ? `, Sat ${b.hours.sat}` : '';
  return { customer_name: b.customer_name || `our ${b.pickup_label} trade counter`, address: b.address_full, hours: `Mon to Fri ${b.hours.mon_fri}${sat}`.replace(/(\d):00/g, '$1').replace(/(\d)\s*(am|pm)/gi, '$1 $2').replace(/ - /g, ' to '), idNeeded: true };
}

const COAST_FSA = /^(V0N|V7Z|V8A)/i;
/**
 * The counters to offer a split order: enabled ones in the buyer's province; Coast first for Coast postal codes.
 * The Free pickup button's own branches (pickup_checkout_only, 2026-12-21) are left out, so this email offers the
 * same counters as before.
 */
function choicesFor(order, branches) {
  const prov = String(order.ship.provinceCode || '').toUpperCase();
  const zip = String(order.ship.zip || '').replace(/\s/g, '');
  const rows = branches.filter((b) => b.enabled && !b.pickup_checkout_only && b.province === prov);
  const coast = rows.filter((b) => b.coast);
  const hubs = rows.filter((b) => !b.coast);
  const ordered = COAST_FSA.test(zip) ? [...coast, ...hubs] : [...hubs, ...coast];
  return ordered.slice(0, 4);
}

// ── plan (pure) ─────────────────────────────────────────────────────────────────────────────────────────────────
const bcDate = (ms) => new Date(ms - 7 * 3600e3).toISOString().slice(0, 10);
const bizDaysAfter = (iso, n, schedule) => eta.addBusinessDays(bcDate(Date.parse(iso)), n, schedule);
// Stop re-asking about a counter pickup after ~4 months of business days; by then it is a write-off, not a nudge.
const MAX_CHASE_DAYS = 82;
// The questions we put on the branch's own pickup thread (Mac 2026-11-04: Prosol says "ready" when asked, but never
// tells us the customer collected, so orders sat "Ready for pickup" for weeks). Business days off the PO / the ready day.
const ASK_READY_DAYS = [1, 3];
// Picked up: 2 and 5, then every 5 until they answer (Mac 2026-11-04: #1416 had used both rungs and would never be
// asked again). Never two questions within 3 business days, so a long-ready order joining late gets one, not a burst.
const ASK_PICKED_DAYS = [2, 5];
for (let n = 10; n <= MAX_CHASE_DAYS; n += 5) ASK_PICKED_DAYS.push(n);
const ASK_MIN_GAP = 3;
const askKey = (name, kind, i) => `${name}:${kind === 'ready' ? 'ask_ready' : 'ask_picked'}${i ? `:${i + 1}` : ''}`;
/** The questions already asked on this record, for bp.readBranchReply: [{ kind, at }]. */
function asksFor(name, rec) {
  const done = rec.done || {};
  const out = [];
  for (const kind of ['ready', 'pickedUp']) {
    (kind === 'ready' ? ASK_READY_DAYS : ASK_PICKED_DAYS).forEach((_, i) => { const at = done[askKey(name, kind, i)]; if (at) out.push({ kind, at }); });
  }
  return out;
}

/**
 * -> { actions: [{ key, type, ... }], patch }   patch = fields to set on the record once the actions are done.
 * Action types: customer_email { template, message, ctx, to } | branch_po { branch, email } | mac_email { subject, html }
 *               | internal_email { to, subject, html } (our own warehouse, Mac cc'd: a Coast shelf pickup to set aside)
 *               | refund_trims { lines } | fulfill { fulfillmentOrderIds }
 */
function plan({ order, rec, now, branches, schedule = eta.DEFAULT_SCHEDULE, facts = null }) {
  const name = order.name;
  const done = rec.done || {};
  const todo = [];
  const add = (a) => { if (!done[a.key]) todo.push(a); };
  const nowIso = typeof now === 'string' ? now : now.toISOString();
  const today = bcDate(Date.parse(nowIso));
  const to = order.email;
  const first = order.firstName;
  // Plan B pickup-checkout orders (lib/pickup-checkout.js, PICKUP_CHECKOUT_B=1): their fulfillment order is SHIPPING,
  // so Shopify's own ready-for-pickup can't be used. Move it to the counter's location when the PO goes out, and show
  // "ready" in Shopify as IN_PROGRESS with a note (our own Ready email still goes: Shopify sends none for this).
  const planB = pc.on() && pc.isPickupCheckout(order);
  const openShipping = () => (order.fulfillmentOrders || []).filter((f) => f.methodType !== 'PICK_UP' && f.status === 'OPEN');
  const planBMove = () => {
    const loc = planB && pc.counterLocationId(order);
    const ids = loc ? openShipping().filter((f) => f.locationId !== loc).map((f) => f.id) : [];
    if (ids.length) add({ key: `${name}:move_to_counter`, type: 'shopify_move', fulfillmentOrderIds: ids, locationId: loc });
  };
  const planBReady = (key, where) => {
    const ids = planB ? openShipping().map((f) => f.id) : [];
    if (ids.length) add({ key, type: 'shopify_progress', fulfillmentOrderIds: ids, note: `Ready for pickup at ${String(where || '').replace(/^our /, '')}` });
  };

  if (order.cancelledAt) {
    if (rec.kind === 'branch' && ['PO_SENT', 'READY'].includes(rec.status)) {
      add({ key: `${name}:cancel_branch`, type: 'mac_email', subject: `Cancelled pickup ${name}: tell the branch`, html: `<p>Order ${name} was cancelled after its pickup PO went to ${rec.branch}. Ask the branch to release it.</p>` });
    }
    return { actions: todo, patch: { status: 'CANCELLED' } };
  }
  // A mixed order's trims all removed from the order (refunded) while the rest still ships: the pickup is over.
  if (order.part === pc.PART && (rec.kind === 'branch' || rec.kind === 'coast') && !order.lines.some((l) => l.current > 0)) {
    if (rec.kind === 'branch' && ['PO_SENT', 'READY'].includes(rec.status)) {
      add({ key: `${name}:trims_removed`, type: 'mac_email', subject: `Pickup ${name}: the trims were removed, tell the branch`, html: `<p>The trims on order ${name} were removed from the order after their pickup PO went to ${rec.branch}. Ask the branch to release them. The rest of the order still ships.</p>` });
    }
    return { actions: todo, patch: { status: 'CANCELLED' } };
  }
  const fulfilled = order.fulfillment === 'FULFILLED';

  if (rec.kind === 'coast') {
    // Shopify's own pickup at a Coast pickup location is shelf stock (it's only offered while it's on our shelf);
    // a "Pickup at our ..." rate order (before 2026-10-02 evening, e.g. #1408) comes in on the truck.
    const shelf = !!rec.native;
    planBMove();
    if (shelf) {
      const items = order.lines.filter((l) => l.current > 0).map((l) => `<li>${l.current} x ${l.sku || ''} ${String(l.name || '').replace(/[<>&]/g, '')}</li>`).join('');
      const where = rec.location === 'powell_river' ? 'Powell River' : 'Sechelt';
      add({ key: `${name}:set_aside`, type: 'internal_email', to: rec.location === 'powell_river' ? (process.env.MAC_CC_EMAIL || 'mac@customfc.ca') : (process.env.WAREHOUSE_EMAIL || 'warehouse@customfc.ca'),
        subject: `Pickup ${name} at ${where}: set it aside from the shelf`,
        html: `<p>Hi team,</p><p>${first} ${order.lastName} is picking up order ${name} at ${where}. Please pull it from the shelf and set it aside:</p><ul>${items}</ul><p>They get the ready email automatically in about 2 business hours. If something isn't there, reply to this email.</p>` });
    }
    const p = pa.planActions({ order: { name, paidAt: order.paidAt, location: rec.location, lines: order.lines.filter((l) => l.current > 0).map(() => (shelf ? 'on_shelf' : 'order_in')), firstName: first, pickedUpAt: rec.pickedUpAt || (fulfilled ? nowIso : null) },
      state: { done, markedReadyAt: rec.markedReadyAt || null, partialReadyAt: rec.partialReadyAt || null, pickedUpAt: rec.pickedUpAt || (fulfilled ? nowIso : null) }, now: nowIso }, schedule);
    for (const a of p.actions) {
      if (a.type === 'send_customer') add({ key: a.key, type: 'customer_email', template: 'coast', message: a.message, ctx: a, to });
      else if (a.type === 'mark_ready') {
        const pf = a.scope === 'partial' ? { native: false, open: [] } : pickupFulfillment(order);
        if (pf.open.length) add({ key: a.key, type: 'shopify_ready', fulfillmentOrderIds: pf.open, marks: { markedReadyAt: nowIso } });
        else if (!pf.native) add({ key: a.key, type: 'customer_email', template: 'counter', message: 'ready_for_pickup', ctx: { orderName: name, firstName: first, place: placeFor(rec, branches, schedule) }, to, marks: { markedReadyAt: nowIso } });
        if (!pf.native && a.scope !== 'partial') planBReady(`${a.key}:shopify`, placeFor(rec, branches, schedule).customer_name);
      }
      else if (a.type === 'supplier_confirm_request') add({ key: a.key, type: 'mac_email', subject: `Pickup ${name}: confirm it makes the next truck`, html: `<p>${name} was paid after the 2 pm cutoff. Check it can still go on the next run to Sechelt.</p>` });
      else if (a.type === 'escalate') add({ key: a.key, type: 'mac_email', subject: `Pickup ${name} needs you`, html: `<p>${name}: ${a.reason || 'not picked up after 10 business days'}.</p>` });
    }
    if (fulfilled) return { actions: todo, patch: { status: 'PICKED_UP', pickedUpAt: rec.pickedUpAt || nowIso } };
    return { actions: todo, patch: { status: p.status } };
  }

  if (rec.kind === 'branch') {
    const place = placeFor(rec, branches, schedule);
    const lines = order.lines.filter((l) => l.current > 0);
    const status = rec.status || 'NEW';
    if (fulfilled || rec.pickedUpAt) {
      if (!fulfilled) add({ key: `${name}:fulfill`, type: 'fulfill', fulfillmentOrderIds: order.fulfillmentOrders.filter((f) => f.status !== 'CLOSED' && f.status !== 'CANCELLED').map((f) => f.id) });
      add({ key: `${name}:picked_up`, type: 'customer_email', template: 'counter', message: 'counter_picked_up', ctx: { orderName: name, firstName: first }, to });
      return { actions: todo, patch: { status: 'PICKED_UP', pickedUpAt: rec.pickedUpAt || nowIso } };
    }
    if (status === 'NEW') {
      const b = branches.find((x) => x.code === rec.branch);
      // Branch already emailed (only the customer email is still waiting): no stock or PO facts apply any more.
      if (done[`${name}:branch_po`]) facts = null;
      const hold = riskHold(order, rec, nowIso);
      if (hold === 'high') {
        const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
        add({ key: `${name}:risk_hold`, type: 'mac_email', subject: `Pickup ${name}: Shopify rates it high fraud risk, held`,
          html: `<p>${name} (${first} ${order.lastName}) is a pickup at ${place.customer_name}. Shopify rates it high risk${order.risk.recommendation ? ` (${esc(order.risk.recommendation.toLowerCase())})` : ''}, so nothing went to the branch or the customer and no PO was made.</p>${order.risk.against.length ? `<ul>${order.risk.against.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
<p><a href="${tapUrl('release', name)}">It's fine: send the PO to the branch and email the customer</a></p><p>Not fine: cancel and refund it in Shopify.</p>` });
      }
      if (hold) return { actions: todo, patch: {} };
      // facts (branchFacts) only exist in live mode; the shadow digest shows the email without a PO number.
      if (facts && facts.error) {
        if (Date.parse(nowIso) - Date.parse(rec.firstSeenAt || nowIso) >= 3600e3) {
          add({ key: `${name}:branch_stuck`, type: 'mac_email', subject: `Pickup ${name} at ${b.pickup_label} hasn't gone to the branch`,
            html: `<p>${name} (${first} ${order.lastName}) is a pickup at ${place.customer_name}. The branch email waits for a Prosol stock check and our Salesforce PO, and that keeps failing: ${facts.error}</p><p>It retries every 15 minutes.</p>` });
        }
        return { actions: todo, patch: {} };
      }
      if (facts && facts.stock.status !== 'READY') {
        const why = facts.stock.lines.filter((l) => l.status !== 'READY').map((l) => {
          const elsewhere = (l.transferFrom || []).map((x) => `${x.code} ${x.qty}`).join(', ');
          return `${l.prosolSku || l.sku} x ${l.quantity}: ${l.have == null ? l.reason : `${b.pickup_label} has ${l.have}`}${elsewhere ? ` (in stock at ${elsewhere})` : ''}`;
        });
        add({ key: `${name}:stock_hold`, type: 'mac_email', subject: `Pickup ${name}: ${b.pickup_label} doesn't have it`,
          html: `<p>${name} (${first} ${order.lastName}) chose pickup at ${place.customer_name}, which doesn't have everything. Nothing went to the branch or the customer and no PO was made:</p><ul>${why.map((w) => `<li>${w}</li>`).join('')}</ul><p>It re-checks every 15 minutes and goes out by itself if the counter gets it in.</p>` });
        return { actions: todo, patch: {} };
      }
      const poLines = facts ? facts.lines : lines.map((l) => ({ sku: l.sku, name: l.name, ...prosolCodes(l.sku), quantity: l.current }));
      const poNumber = (facts && facts.poNumber) || null;
      const email = bp.buildPickupEmail({ order: { name, customer: { firstName: first, lastName: order.lastName } }, branch: { code: b.code, city: b.pickup_label }, lines: poLines, poNumber });
      const poSlipData = {
        poNumber, orderNumber: name,
        date: new Date().toLocaleDateString('en-CA'),
        vendor: b.pickup_label,
        shipTo: { name: 'CUSTOMER PICKUP (will call)', street1: `${first} ${order.lastName} to collect at your counter — do not ship` },
        items: poLines.map((l) => ({ sku: l.prosolSku || l.sku, name: l.name || l.sku, quantity: l.quantity })),
      };
      // marks: the PO number sticks the moment the branch email goes, even if the customer email waits for business hours.
      planBMove();
      add({ key: `${name}:branch_po`, type: 'branch_po', branch: b.code, cc: b.email, email, poSlipData, ...(poNumber ? { marks: { poNumber } } : {}) });
      add({ key: `${name}:branch_ordered`, type: 'customer_email', template: 'counter', message: 'branch_ordered', ctx: { orderName: name, firstName: first, place }, to });
      return { actions: todo, patch: { status: 'PO_SENT', poSentAt: rec.poSentAt || nowIso, ...(facts ? { poNumber: facts.poNumber } : {}) } };
    }
    // A branch reply that isn't a plain ready / picked up (bp.readBranchReply unsure): Mac reads it, once per reply.
    const replyCheck = () => {
      const r = rec.branchReply;
      const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
      return { key: `${name}:reply_check:${r.key}`, type: 'mac_email', subject: `Pickup ${name} at ${rec.branch}: the branch replied`,
        html: `<p>${esc(r.from)} replied on ${name} (${first} ${order.lastName}):</p><p style="white-space:pre-wrap">${esc(r.text)}</p>
${status === 'PO_SENT' ? `<p><a href="${tapUrl('ready', name)}">Mark ready (emails the customer)</a></p>` : ''}<p><a href="${tapUrl('picked-up', name)}">Picked up (fulfils it and sends the thank-you)</a></p>` };
    };
    // A question on the branch's thread: from hello@ to the branch desk only (not Kaitlyn: it's a status check, not an
    // order), as a reply to the pickup email so it lands in the same conversation with the PO and order number.
    const branch = branches.find((x) => x.code === rec.branch) || {};
    // They answered our last question (or, before any, the pickup email) with something we couldn't read: the ball is
    // ours, never ask them again on top. A reply from before the order went ready is about the ready, not the pickup.
    const since = [...asksFor(name, rec).map((a) => a.at), ...(status === 'READY' && rec.readyAt ? [rec.readyAt] : [])].sort().pop() || null;
    const oursToAnswer = !!(rec.branchReply && (!since || String(rec.branchReply.at) >= String(since)));
    const askBranch = (kind, i) => {
      if (!branch.email || oursToAnswer) return;
      let subject;
      try { subject = `Re: ${bp.buildPickupEmail({ order: { name, customer: { firstName: first, lastName: order.lastName } }, branch: { code: branch.code, city: branch.pickup_label }, lines: [], poNumber: rec.poNumber || null }).subject}`; } catch { return; }
      const who = `${first} ${order.lastName}`.trim();
      const refs = [rec.poNumber, rec.prosolOrder ? `Prosol #${rec.prosolOrder}` : null].filter(Boolean);
      const ref = `order ${name}${refs.length ? ` (${refs.join(', ')})` : ''}`;
      const q = kind === 'ready' ? `Is ${ref} ready for ${who} to pick up yet?` : `Has ${who} picked up ${ref} yet?`;
      const text = `Hi ${branch.pickup_label} team,\n\n${q} A quick "yes" or "not yet" is all we need.\n\nThanks!\nYourFloors`;
      add({ key: askKey(name, kind, i), type: 'branch_ask', to: branch.email, subject, text });
    };
    if (status === 'PO_SENT') {
      // Marked ready in Shopify by hand (Mac clicked it, e.g. #1436 2026-10-29): it IS ready, so move on to the
      // picked-up questions and reminders instead of chasing a ready the customer already has.
      if (!rec.readyAt && pickupFulfillment(order).prepared) return { actions: todo, patch: { status: 'READY', readyAt: nowIso } };
      if (rec.readyAt) {
        const pf = pickupFulfillment(order);
        if (pf.open.length) add({ key: `${name}:shopify_ready`, type: 'shopify_ready', fulfillmentOrderIds: pf.open });
        else if (!pf.native) add({ key: `${name}:ready`, type: 'customer_email', template: 'counter', message: 'ready_for_pickup', ctx: { orderName: name, firstName: first, place }, to });
        if (!pf.native) planBReady(`${name}:shopify_progress`, place.customer_name);
        return { actions: todo, patch: { status: 'READY' } };
      }
      if (rec.branchReply) add(replyCheck());
      if (rec.poSentAt) {
        let ask = -1;
        ASK_READY_DAYS.forEach((n, i) => { if (today >= bizDaysAfter(rec.poSentAt, n, schedule)) ask = i; });
        if (ask >= 0) askBranch('ready', ask);
      }
      // The branch answered "not yet" in the last 2 business days: they're on it, Mac doesn't need a chase.
      if (rec.notYetAt && today < bizDaysAfter(rec.notYetAt, 2, schedule)) return { actions: todo, patch: {} };
      // A counter that never answers used to stall in silence: mac_check has a fixed key, so once it had fired
      // and landed in done it could never fire again, and the order sat in PO_SENT with nobody told. Ask again
      // on a widening ladder (3 business days, then 7, then every 5) so a stuck pickup keeps surfacing by itself.
      // Who the chase is actually waiting on. A branch that replied something we couldn't read as a plain ready
      // HAS answered: the ball is ours, so saying "no answer" is false and re-chasing them would be rude. waitingOn
      // is what any branch-facing nudge must gate on, so it can never go to a counter that already wrote back.
      const waitingOn = rec.branchReply ? 'us' : 'branch';
      const chase = (n, i) => ({ key: i ? `${name}:mac_check:${i}` : `${name}:mac_check`, type: 'mac_email', waitingOn,
        subject: waitingOn === 'us'
          ? `Pickup ${name} at ${rec.branch}: their reply is still open after ${n} business days`
          : (i ? `Pickup ${name} at ${rec.branch}: still no answer after ${n} business days` : `Pickup ${name} at ${rec.branch}: is it ready?`),
        html: `<p>${waitingOn === 'us'
          ? `${rec.branch} replied on ${name} (${first} ${order.lastName}) and it is still sitting at ${place.customer_name}, ${n} business days after ${rec.poNumber ? `${rec.poNumber} ` : ''}went out. Their message is in the "the branch replied" email.`
          : `${i ? `Still no ready reply for` : `No ready reply yet for`} ${name} (${first} ${order.lastName}) at ${place.customer_name}, ${rec.poNumber ? `${rec.poNumber} ` : ''}sent ${bcDate(Date.parse(rec.poSentAt))}${i ? `, ${n} business days ago` : ''}.`}</p>
<p><a href="${tapUrl('ready', name)}">Mark ready (emails the customer)</a></p>${waitingOn === 'branch' ? `<p><a href="${tapUrl('nudge', name)}">Re-send the pickup email to the branch</a></p>` : ''}<p><a href="${tapUrl('picked-up', name)}">Already picked up</a></p>` });
      if (rec.poSentAt) {
        const due = (n) => today >= bizDaysAfter(rec.poSentAt, n, schedule);
        if (due(3)) add(chase(3, 0));
        // Only the newest rung, never a burst of back-dated ones after an outage.
        let latest = null;
        for (let n = 7, i = 2; n <= MAX_CHASE_DAYS && due(n); n += 5, i += 1) latest = [n, i];
        if (latest) add(chase(latest[0], latest[1]));
      }
      return { actions: todo, patch: {} };
    }
    if (status === 'READY') {
      if (rec.branchReply) add(replyCheck());
      // READY from before Shopify was told, and Shopify still shows the pickup untouched: mark it now, unless our
      // own ready email already went (Shopify's would be the customer's second).
      if (!done[`${name}:ready`]) { const pf = pickupFulfillment(order); if (pf.open.length) add({ key: `${name}:shopify_ready`, type: 'shopify_ready', fulfillmentOrderIds: pf.open }); }
      planBReady(`${name}:shopify_progress`, place.customer_name);
      const readyDay = bcDate(Date.parse(rec.readyAt));
      let ask = -1;
      ASK_PICKED_DAYS.forEach((n, i) => { if (today >= eta.addBusinessDays(readyDay, n, schedule)) ask = i; });
      const lastPicked = asksFor(name, rec).filter((a) => a.kind === 'pickedUp').map((a) => a.at).sort().pop();
      const tooSoon = lastPicked && !Number.isNaN(Date.parse(lastPicked)) && today < bizDaysAfter(lastPicked, ASK_MIN_GAP, schedule);
      if (ask >= 0 && !tooSoon) askBranch('pickedUp', ask);
      if (today >= eta.addBusinessDays(readyDay, 3, schedule)) add({ key: `${name}:reminder_1`, type: 'customer_email', template: 'counter', message: 'counter_reminder', ctx: { orderName: name, firstName: first, place }, to });
      if (today >= eta.addBusinessDays(readyDay, 7, schedule)) add({ key: `${name}:reminder_2`, type: 'customer_email', template: 'counter', message: 'counter_reminder', ctx: { orderName: name, firstName: first, place }, to });
      if (today >= eta.addBusinessDays(readyDay, 10, schedule)) add({ key: `${name}:escalate`, type: 'mac_email', subject: `Pickup ${name} not collected after 10 business days`, html: `<p>${name} has been ready at ${place.customer_name} since ${readyDay}.</p><p><a href="${tapUrl('picked-up', name)}">It was picked up</a></p>` });
      return { actions: todo, patch: {} };
    }
    return { actions: todo, patch: {} };
  }

  if (rec.kind === 'split') {
    const trims = order.lines.filter((l) => l.pickupMode === 'only' && l.current > 0);
    if (!trims.length) return { actions: todo, patch: { status: 'DONE' } };
    if (rec.choice === 'REFUND' || (!rec.choice && rec.deadline && today > rec.deadline)) {
      const reason = rec.choice === 'REFUND' ? 'asked' : 'no_answer';
      add({ key: `${name}:refund_trims`, type: 'refund_trims', lines: trims.map((l) => ({ lineItemId: l.id, quantity: l.current, name: l.name })), reason,
        then: { to, ctx: { orderName: name, firstName: first, trimItems: trims.map((l) => (l.current > 1 ? `${l.name} (${l.current})` : l.name)), reason } } });
      return { actions: todo, patch: { status: 'REFUNDED' } };
    }
    if (rec.choice && rec.choice !== 'REFUND') {
      // Pickup chosen for the trims: they become a counter/coast pickup; the rest of the order still has to ship
      // without them, which the pipeline can't do yet (it refuses the whole order on a pickup-only line).
      add({ key: `${name}:split_ship_rest`, type: 'mac_email', subject: `Split order ${name}: trims at ${rec.choice}, ship the rest`,
        html: `<p>${name}: the customer chose pickup at ${rec.choice} for the trims. The rest of the order needs to ship without them (automatic split of the shipping part isn't built yet).</p>` });
      return { actions: todo, patch: { status: 'CHOSE_PICKUP' } };
    }
    const choices = choicesFor(order, branches).map((b) => ({ code: b.code, label: b.pickup_label, customer_name: b.customer_name, address: b.address_full, url: choiceUrl(name, b.code, b.pickup_label) }));
    const deadline = rec.deadline || eta.addBusinessDays(today, SPLIT_DAYS, schedule);
    if (!choices.length) {
      add({ key: `${name}:split_no_counter`, type: 'mac_email', subject: `Split order ${name}: no counter in ${order.ship.provinceCode}`, html: `<p>${name} holds full-length trims and ships to ${order.ship.provinceCode}, which has no counter. The trims will be refunded on ${deadline}.</p>` });
    } else {
      add({ key: `${name}:split_choice`, type: 'customer_email', template: 'counter', message: 'split_choice', to,
        ctx: { orderName: name, firstName: first, trimItems: trims.map((l) => l.name), choices, refundUrl: choiceUrl(name, 'REFUND', 'refund'), deadline } });
    }
    return { actions: todo, patch: { status: 'ASKED', deadline } };
  }

  if (rec.kind === 'hold') {
    add({ key: `${name}:hold`, type: 'mac_email', subject: `Pickup ${name} needs a look`, html: `<p>${name} looks like a pickup but couldn't be matched to a counter (${rec.reason}).</p>` });
  }
  return { actions: todo, patch: {} };
}

// ── render (for sending and for the shadow digest) ──────────────────────────────────────────────────────────────
function renderCustomer(a) {
  if (a.template === 'coast') return pm.buildPickupMessage(a.message, a.ctx);
  return cm.buildCounterMessage(a.message, a.ctx);
}
const allowedToSend = (a, msg) => (a.template === 'coast' ? pm.autoSendAllowed(a.message, msg) : cm.autoSendAllowed(a.message, msg));

// ── run ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * io: { gql, sendEmail({ to, cc, subject, html, text }), refundTrims(order, lines), fulfill(ids), log(o),
 *       branchStock(lines, code, branches) -> { CODE: { prosolSku: qty } }, ensurePo(orderName) -> 'PO-12345' }
 * Returns { orders, performed, shadowed, errors }.
 */
async function run({ io, now = new Date(), file = STATE_PATH, branches = loadBranches(), m = mode() } = {}) {
  const state = loadState(file);
  state.orders = state.orders || {};
  state.shadow = state.shadow || {};
  const out = { orders: 0, performed: [], shadowed: [], errors: [] };
  const seen = new Set();
  const orders = await collect(io.gql, { now });
  for (const id of Object.values(state.orders).filter((r) => r.id && !['PICKED_UP', 'CANCELLED', 'DONE', 'REFUNDED'].includes(r.status)).map((r) => r.id)) {
    if (!orders.some((o) => o.id === id)) { const o = await fetchOrder(io.gql, id); if (o) orders.push(o); }
  }
  for (let order of orders) {
    if (seen.has(order.name)) continue;
    seen.add(order.name);
    let rec = state.orders[order.name];
    if (!rec) {
      const c = classify(order, branches);
      if (!c.kind) continue;
      rec = { id: order.id, kind: c.kind, ...(c.location ? { location: c.location } : {}), ...(c.native ? { native: true } : {}), ...(c.branch ? { branch: c.branch } : {}), ...(c.reason ? { reason: c.reason } : {}), ...(c.part ? { part: c.part } : {}), status: 'NEW', firstSeenAt: now.toISOString(), done: {} };
      state.orders[order.name] = rec;
    }
    // A mixed order's record works on the trims alone from here on (lib/pickup-checkout.js pickupPart).
    if (rec.part === pc.PART) order = pc.pickupPart(order);
    out.orders++;
    // The branch's "it's ready" / "picked up" reply acts on this tick instead of waiting on Mac: the ready email, or
    // fulfilled in Shopify + the thank-you (plan's picked-up step).
    if (rec.kind === 'branch' && ['PO_SENT', 'READY'].includes(rec.status) && !rec.pickedUpAt && !order.cancelledAt && io.branchReplies && liveFor('branch', m)) {
      try {
        const msgs = await io.branchReplies(order.name, rec);
        if (!rec.prosolOrder) { const pn = bp.prosolOrderNumber(msgs); if (pn) rec.prosolOrder = pn; }
        const r = bp.readBranchReply(msgs, { orderName: order.name, ignore: [process.env.KAITLYN_EMAIL || 'klazzarotto@prosol.ca'], asks: asksFor(order.name, rec) });
        const seen = (x) => ({ from: x.from, at: x.receivedAt, text: x.reply.slice(0, 500) });
        const cr = r && r.pickedUp ? null : bp.readCustomerReply(msgs, { orderName: order.name, customerEmail: order.email });
        if (r && r.pickedUp) { rec.pickedUpAt = now.toISOString(); rec.pickedUpBy = seen(r.pickedUp); }
        else if (cr) { rec.pickedUpAt = now.toISOString(); rec.pickedUpBy = { ...seen(cr), customer: true }; }
        else if (r && r.ready && !rec.readyAt) { rec.readyAt = now.toISOString(); rec.readyBy = seen(r.ready); }
        if (r && r.notYet && !r.pickedUp && !(r.ready && rec.status === 'PO_SENT')) { rec.notYetAt = r.notYet.receivedAt; rec.notYetBy = seen(r.notYet); }
        if (r && r.unsure && !r.pickedUp) rec.branchReply = { ...seen(r.unsure), key: crypto.createHash('sha1').update(String(r.unsure.id)).digest('hex').slice(0, 10) };
      } catch (e) { out.errors.push({ order: order.name, key: `${order.name}:branch_reply`, error: e.message }); }
    }
    let facts = null;
    // Once the branch email has gone (#1466, 2026-11-10), the stock check and PO are history: re-running them while the
    // customer email waits for business hours only risks a Prosol timeout paging Mac that it "hasn't gone to the branch".
    if (rec.kind === 'branch' && (rec.status || 'NEW') === 'NEW' && !(rec.done || {})[`${order.name}:branch_po`] && !riskHold(order, rec, now.toISOString()) && !order.cancelledAt && order.fulfillment !== 'FULFILLED' && !rec.pickedUpAt && liveFor('branch', m)) {
      try { facts = await branchFacts(order, rec, branches, io); } catch (e) { facts = { error: e.message }; out.errors.push({ order: order.name, key: `${order.name}:branch_facts`, error: e.message }); }
    }
    let p;
    try { p = plan({ order, rec, now, branches, facts }); } catch (e) { out.errors.push({ order: order.name, error: e.message }); continue; }
    const live = liveFor(rec.kind, m);
    let allDone = true;
    for (const a of p.actions) {
      try {
        const msg = a.type === 'customer_email' ? renderCustomer(a) : null;
        if (msg && msg.placeholders.length) throw new Error(`placeholder left in ${a.message}: ${msg.placeholders.join(', ')}`);
        if (!live) {
          const day = bcDate(now.getTime());
          state.shadow[day] = state.shadow[day] || [];
          if (!state.shadow[day].some((x) => x.key === a.key)) state.shadow[day].push({ key: a.key, order: order.name, kind: rec.kind, type: a.type, ...(msg ? { to: a.to, subject: msg.subject, text: msg.text } : {}), ...(a.subject ? { subject: a.subject } : {}), ...(a.type === 'branch_ask' ? { to: a.to, text: a.text } : {}), ...(a.email ? { to: 'Prosol order desk', cc: a.cc, subject: a.email.subject, text: a.email.body } : {}) });
          out.shadowed.push(a.key);
          allDone = false;
          continue;
        }
        // People-facing email waits for business hours (Mac 2026-11-09: #1445's reminder went to the customer at
        // midnight, the day it fell due). It stays due and goes on the first tick after open; Mac's own emails don't wait.
        if (QUIET_TYPES.has(a.type) && !pa.inBusinessHours(now.getTime())) { allDone = false; out.waiting = (out.waiting || 0) + 1; continue; }
        await perform(a, msg, order, io);
        rec.done[a.key] = now.toISOString();
        if (a.marks) Object.assign(rec, a.marks);
        out.performed.push(a.key);
        io.log && io.log({ action: 'pickup-runner', key: a.key, type: a.type });
      } catch (e) {
        allDone = false;
        out.errors.push({ order: order.name, key: a.key, error: e.message });
      }
    }
    if (live && allDone) Object.assign(rec, p.patch);
  }
  saveState(state, file);
  return out;
}

async function perform(a, msg, order, io) {
  if (a.type === 'customer_email') {
    if (!a.to) throw new Error('no customer email on the order');
    if (!allowedToSend(a, msg)) throw new Error(`${a.message} has no standing OK`);
    await io.sendEmail({ to: a.to, subject: msg.subject, html: msg.html, text: msg.text });
  } else if (a.type === 'branch_po') {
    let attachments;
    if (a.poSlipData) {
      try {
        const pdf = await packingSlip.generatePackingSlipPdf(a.poSlipData);
        attachments = [{ filename: `PO-${a.poSlipData.poNumber || a.poSlipData.orderNumber}.pdf`, content: pdf }];
      } catch (e) {
        // PDF generation failure is non-fatal: send the email without the attachment
        console.error('branch_po: packing slip PDF failed', e.message);
      }
    }
    await io.sendEmail({ to: process.env.KAITLYN_EMAIL || 'klazzarotto@prosol.ca', cc: [a.cc, process.env.MAC_CC_EMAIL || 'mac@customfc.ca'].filter(Boolean).join(', '), subject: a.email.subject, text: a.email.body, html: `<pre style="font-family:Arial,sans-serif;font-size:14px">${a.email.body.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])}</pre>`, attachments });
  } else if (a.type === 'branch_ask') {
    const esc = (t) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
    await io.sendEmail({ to: a.to, subject: a.subject, text: a.text, html: a.text.split('\n\n').map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('') });
  } else if (a.type === 'internal_email') {
    await io.sendEmail({ to: a.to, cc: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject: a.subject, html: a.html });
  } else if (a.type === 'mac_email') {
    await io.sendEmail({ to: process.env.MAC_CC_EMAIL || 'mac@customfc.ca', subject: a.subject, html: a.html });
  } else if (a.type === 'fulfill') {
    await io.fulfill(a.fulfillmentOrderIds);
  } else if (a.type === 'shopify_ready') {
    await io.markReady(a.fulfillmentOrderIds);
  } else if (a.type === 'shopify_progress') {
    await io.reportReady(a.fulfillmentOrderIds, a.note);
  } else if (a.type === 'shopify_move') {
    const r = await io.moveToCounter(a.fulfillmentOrderIds, a.locationId);
    if (io.log) io.log({ action: 'pickup-checkout-move', order: order.name, result: r });
  } else if (a.type === 'refund_trims') {
    const r = await io.refundTrims(order, a.lines);
    const m2 = cm.buildCounterMessage('trims_refunded', { ...a.then.ctx, amount: r.amount });
    await io.sendEmail({ to: a.then.to, subject: m2.subject, html: m2.html, text: m2.text });
  } else throw new Error(`unknown action ${a.type}`);
}

/** The shadow digest for one BC day (text + html), or null when nothing would have happened. */
function shadowDigest(state, day) {
  const items = (state.shadow || {})[day] || [];
  if (!items.length) return null;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const html = `<p>Pickup runner is in test mode: nothing below was sent. This is what it would have done on ${day}.</p>` + items.map((x) => `<div style="margin:14px 0;padding:12px;border:1px solid #ddd;border-radius:8px"><b>${esc(x.order)}</b> (${esc(x.kind)}): ${esc(x.type)}${x.to ? ` to ${esc(x.to)}` : ''}${x.cc ? ` cc ${esc(x.cc)}` : ''}<br><b>${esc(x.subject || '')}</b>${x.text ? `<pre style="white-space:pre-wrap;font-family:Arial,sans-serif;font-size:13px">${esc(x.text)}</pre>` : ''}</div>`).join('');
  return { subject: `Pickup runner (test mode): ${items.length} action${items.length === 1 ? '' : 's'} on ${day}`, html };
}

/** Record a one-tap or a customer choice. -> the record, or null when the link doesn't verify. */
function applySignal({ action, name, token, code = null, now = new Date(), file = STATE_PATH }) {
  const what = action === 'choice' ? `choice|${name}|${code}` : `${action}|${name}`;
  if (!verify(what, token)) return null;
  const state = loadState(file);
  const rec = state.orders[name];
  if (!rec) return null;
  const at = now.toISOString();
  if (action === 'ready') rec.readyAt = rec.readyAt || at;
  else if (action === 'release') rec.riskReleasedAt = rec.riskReleasedAt || at;
  else if (action === 'picked-up') rec.pickedUpAt = rec.pickedUpAt || at;
  else if (action === 'nudge') delete rec.done[`${name}:branch_po`];
  else if (action === 'choice' && rec.kind === 'split' && !rec.choice) { rec.choice = code; rec.choiceAt = at; }
  saveState(state, file);
  return rec;
}

module.exports = { STATE_PATH, mode, liveFor, sign, verify, tapUrl, choiceUrl, normalize, collect, classify, choicesFor, placeFor, plan, run, perform, branchFacts, prosolCodes, fetchOrder, shadowDigest, applySignal, loadState, saveState, loadBranches, renderCustomer };
