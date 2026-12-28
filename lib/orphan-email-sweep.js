/**
 * Orphan-email sweep — rescues the "no-email strand".
 *
 * Failure mode: a label gets bought but the warehouse pack-email never sends,
 * so no package is built, the carrier never collects, and the label sits
 * "label-only" forever while the order shows as shipped to the customer.
 *
 * THREE root causes, all real, all seen in production:
 *   1. A cron run completes stage→buy→pos but dies before EMAIL (2026-05-28).
 *   2. A label is bought AFTER the day's only email tick has already run
 *      (2026-07-21: five labels bought 18:24–18:33 UTC, the 14:00 ET email cron
 *      finished at 18:04). The next day loads a fresh date's state and never
 *      looks back, so these become invisible cross-day orphans. Order 1316 sat
 *      unshipped for six days until the customer chased it.
 *   3. A label is bought by a one-off script that never writes the ledger at
 *      all (2026-08-31, five orders). Causes 1–2 are caught by reading
 *      phases.buy.labels; cause 3 is only caught by reading ShipStation first
 *      and backfilling the ledger — PASS 0 below.
 *   Cause 2 hits every ledger-writing buy path, including `/api/labels/buy`
 *   and telegram /buy, which bypass runPipeline entirely. That is why this
 *   sweep is the backstop rather than something bolted onto one call site.
 *
 * Scans two windows:
 *   - SEND window (SEND_LOOKBACK_DAYS): recent enough to auto-rescue by sending
 *     the real warehouse email on the already-purchased label.
 *   - DETECT window (DETECT_LOOKBACK_DAYS): much wider, report-only. Nothing
 *     ages out silently — an orphan too old to auto-send is escalated for a
 *     human instead of quietly vanishing from the report, which is exactly how
 *     the July batch went unnoticed for weeks.
 *
 * Skips, with reasons reported:
 *   - VOIDED label (dead — never email it)
 *   - CANCELLED order (Amazon via SP-API, Shopify via cancelledAt)
 *   - warehouses that are intentionally not emailed (Biyork/JSON/PCW/…),
 *     which phaseEmail skips by design and which must not be counted as orphans
 *
 * SHADOW by default: set ORPHAN_SWEEP_LIVE=1 to actually send. Shadow reports
 * what it WOULD send. Aligns with [[feedback_never_email_vendors_unprompted]] —
 * the live send is the established pipeline template on an already-paid label,
 * gated behind an explicit env flag.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const opsState = require('./ops-state');
const audit = require('./audit');
const telegram = require('./telegram');
const sp = require('./sp-api');
const { v1Request, v2Request } = require('./shipstation-v2');
const { phaseEmail } = require('./pipeline');
const poGuard = require('./po-email-guard');

const STATE_FILE = path.join(__dirname, '..', 'data', 'orphan-sweep-state.json');

// Auto-send window. Wide enough to cover a long weekend plus a holiday, so a
// Friday-evening buy is still rescued automatically.
const SEND_LOOKBACK_DAYS = Number(process.env.ORPHAN_SWEEP_SEND_DAYS || 14);
// Report-only window. Deliberately much wider than the send window: an orphan
// must never disappear from the report just because it got old.
const DETECT_LOOKBACK_DAYS = Number(process.env.ORPHAN_SWEEP_DETECT_DAYS || 60);
// Re-alert cadence while orphans remain outstanding. The old signature-only
// dedup went permanently quiet on an unchanged set, so a standing problem
// stopped being reported. Something outstanding gets raised at least daily.
const REALERT_MS = Number(process.env.ORPHAN_SWEEP_REALERT_MS || 20 * 60 * 60 * 1000);

const isLive = () => process.env.ORPHAN_SWEEP_LIVE === '1';

const LOCATION_MAP = require(path.join(__dirname, '..', 'scripts', 'shipstation', 'prosol-location-map.json'));
const WH_BY_SS_ID = {};
for (const loc of Object.values(LOCATION_MAP)) {
  if (loc && loc.shipstation_warehouse_id) WH_BY_SS_ID[String(loc.shipstation_warehouse_id)] = loc;
}

/**
 * Would phaseEmail ever email this warehouse? Mirrors its classifyRecipient:
 * Prosol branches, Sechelt and drop-ship vendors (Treeco Delta, Torlys Calgary and Mississauga) get emailed;
 * other non-Prosol vendors (Biyork, JSON, PCW) handle their own fulfilment comms. Counting those
 * as orphans would bury the real ones in permanent false positives.
 */
function warehouseIsEmailable(warehouseId) {
  const loc = WH_BY_SS_ID[String(warehouseId || '')];
  if (!loc) return { emailable: false, reason: `unmapped warehouse ${warehouseId}`, anomaly: true };
  // A drop-ship vendor with a contact (Treeco Delta) is emailed like a Prosol branch.
  const dropShip = loc.drop_ship === true && [].concat(loc.contact_email || []).filter(Boolean).length > 0;
  if (loc.non_prosol && loc.code !== 'SECH' && !dropShip) {
    return { emailable: false, reason: `non-Prosol vendor (${loc.vendor || loc.code})`, anomaly: false };
  }
  return { emailable: true, loc };
}

function datesBack(n) {
  const base = opsState.today(); // 'YYYY-MM-DD' (America/Toronto)
  const out = [];
  for (let i = 1; i <= n; i++) {
    const d = new Date(`${base}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const ageDays = (date) => Math.round((Date.now() - new Date(`${date}T12:00:00Z`).getTime()) / 86400000);

// Is the bought label dead (voided) or has the order no live shipment left?
async function isLabelVoided(orderNumber, trackingNumber) {
  try {
    const r = await v1Request('GET', `/shipments?orderNumber=${encodeURIComponent(orderNumber)}`);
    if (r.status !== 200) return false; // fail-open: don't block a send on a lookup blip
    const shipments = JSON.parse(r.body).shipments || [];
    if (!shipments.length) return false;
    const mine = shipments.find((s) => s.trackingNumber === trackingNumber);
    if (mine) return Boolean(mine.voidDate);
    // our tracking not found — treat "no active shipment at all" as dead
    return shipments.every((s) => s.voidDate);
  } catch { return false; }
}

/**
 * Has a SIBLING label on this order already moved?
 *
 * A void-and-rebuy leaves two labels on one order. The branch ships on the one
 * it was told about — even a voided one — and our newer label never scans. If
 * we then "rescue" that newer label we are asking the branch to ship a SECOND
 * parcel for an order the customer has already received. Mississauga
 * 702-6587132-2979443 delivered 2026-07-28 on voided label 520666210304 while
 * 520667450784 sat unscanned; rescuing it would have shipped a duplicate on a
 * $490 order.
 *
 * Fails CLOSED (returns true, i.e. skip) on a lookup error: a duplicate
 * shipment costs far more than a delayed one.
 */
async function siblingAlreadyShipped(orderNumber, trackingNumber) {
  try {
    const r = await v1Request('GET', `/shipments?orderNumber=${encodeURIComponent(orderNumber)}`);
    if (r.status !== 200) return true;
    const shipments = JSON.parse(r.body).shipments || [];
    const sibs = shipments.filter((s) => s.trackingNumber && s.trackingNumber !== trackingNumber);
    if (!sibs.length) return false;
    for (const sib of sibs) {
      // v1 has no /shipments/{id}/track (404). Tracking events live on the V2
      // label endpoint, keyed se-<shipmentId>, and v2Request returns a raw
      // string body.
      const t = await v2Request('GET', `/v2/labels/se-${sib.shipmentId}/track`).catch(() => null);
      if (!t || t.status !== 200) continue;
      let j = null;
      try { j = typeof t.body === 'string' ? JSON.parse(t.body) : t.body; } catch { continue; }
      const events = (j && j.events) || [];
      // Any physical scan means the goods are already with the carrier.
      // NY = label created, AC = electronically accepted: neither is movement.
      if (events.some((e) => ['IT', 'AT', 'DE', 'EX'].includes(String(e.status_code || '').toUpperCase()))) return true;
    }
    return false;
  } catch { return true; }
}

// Buyer-cancellation / cancelled-order check. Amazon via SP-API; Shopify via
// the Admin API's cancelledAt. Previously Amazon-only, which meant a cancelled
// Shopify order could be rescued into a real warehouse email.
async function isCancelled(source, orderNumber) {
  if (/amazon/i.test(source || '') && /^\d{3}-\d{7}-\d{7}$/.test(orderNumber || '')) {
    try {
      const r = await sp.getOrder(orderNumber);
      const o = r && (r.payload || r);
      if (!o) return false;
      if (o.OrderStatus === 'Canceled') return true;
      // The buyer's cancel request is on each item, not the order (lib/amazon-cancel-request.js):
      // 701-9256755-2409059 was emailed to Calgary on 09-22 a day after the buyer asked to cancel.
      const { buyerRequestedCancel } = require('./amazon-cancel-request');
      return (await buyerRequestedCancel(orderNumber, sp)).requested;
    } catch { return false; }
  }
  if (/shopify/i.test(source || '')) {
    try {
      const { graphql } = require('./shopify-graphql');
      const name = String(orderNumber || '').replace(/^#/, '');
      const res = await graphql(
        `query($q:String!){ orders(first:1, query:$q){ nodes{ name cancelledAt displayFulfillmentStatus } } }`,
        { q: `name:${name}` },
      );
      const o = res?.data?.orders?.nodes?.[0];
      if (!o) return false;
      return Boolean(o.cancelledAt);
    } catch { return false; }
  }
  return false;
}

// ── ShipStation-first discovery ─────────────────────────────────────────────
//
// THIRD root cause (2026-08-31): a label bought OUTSIDE runPipeline — a one-off
// script fixing a carrier rejection during the ShipStation subscription-cap
// window — never reaches phases.buy.labels. phaseEmail and this sweep both read
// that same ledger, so the backstop was anchored to the thing it was backing up
// and five orders (1358, 1368, 1370 + two Amazon) were invisible to it at any
// age. The only system that reliably holds every label is ShipStation, so the
// sweep now starts there: enumerate every live shipment in the detect window,
// subtract what the ledger already knows, and write the rest INTO the ledger on
// the day they were bought. From then on they are ordinary labels — same
// void/cancel/sibling checks, same send-or-shadow, same per-day idempotency.

// Standalone-label stubs and hand-emailed CS reships are not orders the branch
// needs a pack-email for. Split-child shipments carry a blank orderNumber and
// are covered by their parent (see reference_shipstation_split_child_blank_order).
const SS_ORDER_SKIP_RE = /^(SEAuto-|RESHIP-)/i;

// ShipStation v1 timestamps are Pacific wall-clock with no offset
// ("2026-08-31T07:59:31.5430000"). Ops-state days are America/Toronto, which is
// always three hours ahead of Pacific (both switch DST on the same dates).
function pacificWallAsUtcMs(s) {
  return Date.parse(String(s || '').replace(/(\.\d+)?$/, '') + 'Z');
}
function pacificWallToUtcMs(s) {
  const wall = pacificWallAsUtcMs(s);
  if (!Number.isFinite(wall)) return NaN;
  const dst = /PDT/.test(new Date(wall).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', timeZoneName: 'short' }));
  return wall + (dst ? 7 : 8) * 3600000;
}
function torontoDayOf(s) {
  const wall = pacificWallAsUtcMs(s);
  return Number.isFinite(wall) ? new Date(wall + 3 * 3600000).toISOString().slice(0, 10) : null;
}

// Mirrors orderSource() in run-orders.js without importing the whole engine.
function sourceFromOrderNumber(orderNumber, s) {
  const n = String(orderNumber || '').trim();
  if (/^\d{3}-\d{7}-\d{7}$/.test(n)) return 'amazon_ca';
  if (/^#?\d{4,6}$/.test(n)) return 'shopify';
  return (s && s.advancedOptions && s.advancedOptions.source) || 'unknown';
}

async function listShipStationLabels(sinceDate) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await v1Request('GET', `/shipments?createDateStart=${sinceDate}&pageSize=500&page=${page}&includeShipmentItems=false`);
    if (r.status !== 200) throw new Error(`ShipStation /shipments HTTP ${r.status}`);
    const j = JSON.parse(r.body);
    out.push(...(j.shipments || []));
    if (page >= (j.pages || 1)) break;
  }
  return out;
}

// Has THIS label physically moved? A manual label with a carrier scan was
// shipped by a branch that was told through a channel we cannot see; emailing
// it again asks for a second parcel. NY/AC are label-only, not movement.
async function labelHasMoved(shipmentId) {
  const t = await v2Request('GET', `/v2/labels/se-${shipmentId}/track`);
  if (!t || t.status !== 200) throw new Error(`track HTTP ${t && t.status}`);
  const j = typeof t.body === 'string' ? JSON.parse(t.body) : t.body;
  return ((j && j.events) || []).some((e) => ['IT', 'AT', 'DE', 'EX'].includes(String(e.status_code || '').toUpperCase()));
}

// Warehouse emails sent by hand from a CS session land in audit.jsonl, not in
// ops-state. Without this, a hand-emailed manual label would be "rescued" into
// a second pack-email to the branch.
function parseManualEmailRecords(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line || !/email/i.test(line)) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const action = String(e.action || '');
    if (!/email/i.test(action) || /^pipeline-email|^orphan-sweep/.test(action)) continue;
    // `attached` lists the labels the email actually carried. An order that was
    // merely MENTIONED is not covered: the 2026-09-07 "6 parcels" chase named
    // 1370 but attached only 1368, and Sechelt still had no label for 1370.
    // Fall back to the order lists only when the record has no `attached`.
    const nums = (Array.isArray(e.attached) ? e.attached : [].concat(e.orders || [], e.orderNumbers || [], e.orderNumber || []))
      .map((x) => String(x).replace(/^#/, ''));
    for (const n of nums) out.push({ orderNumber: n, at: e.timestamp });
  }
  return out;
}

function readManualEmailRecords() {
  try {
    const auditFile = path.join(__dirname, '..', 'data', 'audit.jsonl');
    if (!fs.existsSync(auditFile)) return [];
    return parseManualEmailRecords(fs.readFileSync(auditFile, 'utf8'));
  } catch { return []; }
}

/**
 * @param live         actually send (default: ORPHAN_SWEEP_LIVE=1)
 * @param listShipments (sinceDate) => [shipment]        — injectable for tests
 * @param manualEmails  () => [{orderNumber, at}]         — injectable for tests
 * @param checkMoved    (shipmentId) => bool (throws on lookup failure) — injectable for tests
 * @param checkVoided  (orderNumber, tracking) => bool   — injectable for tests
 * @param checkCancelled (source, orderNumber) => bool   — injectable for tests
 * @param loadDayState (date) => opsState                — injectable for tests
 * @param sendEmail    ({state, skipOrderIds}) => result — injectable for tests
 * @param saveDayState (state) => void                   — injectable for tests
 * @param auditLog     (entry) => void                   — injectable for tests. The
 *   audit ledger is what production history gets reconstructed from; a test must
 *   never be able to write a 'sent' record for an email it only pretended to send.
 */
async function runOrphanSweep({
  live = isLive(),
  listShipments = listShipStationLabels,
  manualEmails = readManualEmailRecords,
  checkMoved = labelHasMoved,
  checkVoided = isLabelVoided,
  checkSibling = siblingAlreadyShipped,
  checkCancelled = isCancelled,
  findPo = async (trk) => (await poGuard.lookupPos([trk]))[trk] || null,
  loadDayState = (d) => opsState.load(d),
  sendEmail = (args) => phaseEmail({ ...args, onProgress: () => {} }),
  saveDayState = (s) => opsState.save(s),
  auditLog = (e) => audit.log(e),
} = {}) {
  const report = {
    live,
    sendWindowDays: SEND_LOOKBACK_DAYS,
    detectWindowDays: DETECT_LOOKBACK_DAYS,
    datesScanned: datesBack(DETECT_LOOKBACK_DAYS),
    sent: [],
    sendableShadow: [],
    tooOldToAutoSend: [], // real orphans past the send window — need a human
    cancelled: [],
    voided: [],
    notEmailable: [],     // intentional (other vendor) — not orphans
    siblingShipped: [],   // order already went out on another label — duplicate risk
    anomalies: [],        // unmapped warehouse — routing config gap
    discovered: [],       // labels bought outside the pipeline, found in ShipStation and added to the ledger
    handEmailed: [],      // subset of discovered that a CS session already emailed by hand (audit.jsonl)
    alreadyMoved: [],     // subset of discovered that already has carrier scans — shipped, never re-emailed
    waitingForPo: [],     // branch or vendor label whose PO isn't created yet — emailed once it is
    errors: [],
  };

  const sendDates = new Set(datesBack(SEND_LOOKBACK_DAYS));

  // PASS 0 — ShipStation-first discovery (see the block comment above). Reads
  // every scanned day once; the same state objects feed pass 1 so a backfilled
  // label is classified in this very run. Today is left to the live pipeline.
  const dayStates = {};
  for (const date of report.datesScanned) dayStates[date] = loadDayState(date);
  try {
    const known = new Set(); // tracking numbers the ledger already holds
    for (const st of Object.values(dayStates)) {
      for (const l of Object.values(st.phases?.buy?.labels || {})) {
        if (l.trackingNumber) known.add(String(l.trackingNumber));
        for (const p of (l.packages || [])) if (p && p.trackingNumber) known.add(String(p.trackingNumber));
      }
    }
    const today = opsState.today();
    const since = report.datesScanned[report.datesScanned.length - 1];
    const shipments = await listShipments(since);
    const hand = manualEmails() || [];
    for (const s of shipments) {
      if (!s || s.voided || s.voidDate || !s.trackingNumber || !s.orderId) continue;
      const orderNumber = String(s.orderNumber || '').trim().replace(/^#/, '');
      if (!orderNumber || SS_ORDER_SKIP_RE.test(orderNumber)) continue;
      if (known.has(String(s.trackingNumber))) continue;
      const date = torontoDayOf(s.createDate);
      const atMs = pacificWallToUtcMs(s.createDate);
      if (!date || !Number.isFinite(atMs) || date >= today) continue;
      // Fail closed on an unanswered tracking lookup: leave the label out of
      // the ledger this tick and try again next hour, rather than guess.
      let moved = null;
      try { moved = await checkMoved(s.shipmentId); } catch (e) { moved = null; }
      if (moved === null) {
        report.errors.push({ orderNumber, tracking: s.trackingNumber, error: 'discovery: tracking lookup failed, retry next tick' });
        continue;
      }
      const st = dayStates[date] || (dayStates[date] = loadDayState(date));
      if (!st.phases.buy) st.phases.buy = { labels: {} };
      const at = new Date(atMs).toISOString();
      const labelCost = Number(s.shipmentCost || 0);
      st.phases.buy.labels[String(s.orderId)] = {
        orderNumber,
        source: sourceFromOrderNumber(orderNumber, s),
        shipmentId: s.shipmentId, trackingNumber: s.trackingNumber, labelCost, costWarning: false,
        carrierCode: s.carrierCode || null, serviceCode: s.serviceCode || null, estimatedCost: null,
        warehouseId: s.warehouseId || null,
        packages: [{ shipmentId: s.shipmentId, trackingNumber: s.trackingNumber, labelCost }],
        at,
        origin: 'shipstation-sweep',
        backfilledAt: new Date().toISOString(),
      };
      known.add(String(s.trackingNumber));
      const rec = { date, ageDays: ageDays(date), orderNumber, orderId: s.orderId, tracking: s.trackingNumber, labelCost, warehouseId: s.warehouseId || null };
      const handRec = hand.find((h) => h.orderNumber === orderNumber && Date.parse(h.at) > atMs);
      if (handRec || moved) {
        if (!st.phases.email) st.phases.email = { byWarehouse: {}, byOrder: {}, lastAlertAt: {}, lastLargeEmailAt: {} };
        if (!st.phases.email.byOrder) st.phases.email.byOrder = {};
        st.phases.email.byOrder[String(s.orderId)] = handRec
          ? { warehouse: 'hand-emailed (audit.jsonl)', at: handRec.at }
          : { warehouse: 'already in transit (carrier scan)', at: new Date().toISOString() };
        if (handRec) report.handEmailed.push({ ...rec, emailedAt: handRec.at });
        else report.alreadyMoved.push(rec);
      }
      report.discovered.push(rec);
      saveDayState(st);
      auditLog({ action: 'orphan-sweep-backfill', date, orderId: s.orderId, orderNumber, tracking: s.trackingNumber, warehouseId: s.warehouseId || null, labelCost, moved, handEmailedAt: handRec ? handRec.at : null });
    }
  } catch (e) {
    report.errors.push({ error: `shipstation discovery: ${e.message}` });
  }

  // PASS 1 — classify every un-emailed label across the whole detect window.
  // Nothing is sent in this pass. Collecting first is what lets pass 2 group by
  // WAREHOUSE rather than by day.
  const sendable = [];          // [{ date, state, label, base }]
  // POs from every scanned day plus today: an Amazon PO waiting on Amazon's tax data is
  // created on a later pass, often the next day, and recorded in THAT day's state.
  const posAnyDay = {};
  for (const st of [loadDayState(opsState.today()), ...report.datesScanned.map((d) => dayStates[d] || loadDayState(d))]) {
    for (const [trk, po] of Object.entries(st.phases?.pos?.byTracking || {})) if (po && po.poNumber && !posAnyDay[trk]) posAnyDay[trk] = po;
  }
  const skipIdsByDate = {};     // date -> [orderId]
  for (const date of report.datesScanned) {
    const state = dayStates[date] || loadDayState(date);
    const labels = Object.entries(state.phases?.buy?.labels || {});
    if (!labels.length) continue;
    const unEmailed = labels
      .map(([orderId, l]) => ({ orderId: Number(orderId), ...l }))
      // Label-level, not order-level. An order emailed at 18:00 does NOT cover
      // a label bought at 20:20 — the branch ships on the tracking number it was
      // given, our newer label never scans, and the parcel looks stranded for a
      // week. That is exactly what happened to Mississauga 702-6587132-2979443.
      .filter((l) => {
        const emailedAt = opsState.emailedAtForOrder(state, l.orderId);
        if (!emailedAt) return true;                       // never emailed at all
        if (!l.at) return false;                           // no buy time — assume covered
        return Date.parse(l.at) > Date.parse(emailedAt);   // bought after the email
      });
    if (!unEmailed.length) continue;

    skipIdsByDate[date] = skipIdsByDate[date] || [];
    for (const l of unEmailed) {
      const base = { date, ageDays: ageDays(date), orderNumber: l.orderNumber, orderId: l.orderId, tracking: l.trackingNumber, labelCost: Number(l.labelCost || 0), source: l.source };
      try {
        const cls = warehouseIsEmailable(l.warehouseId);
        if (!cls.emailable) {
          (cls.anomaly ? report.anomalies : report.notEmailable).push({ ...base, reason: cls.reason });
          skipIdsByDate[date].push(l.orderId);
          continue;
        }
        if (await checkSibling(l.orderNumber, l.trackingNumber)) {
          report.siblingShipped.push({ ...base, reason: 'sibling-label-already-shipped' });
          skipIdsByDate[date].push(l.orderId);
          continue;
        }
        if (await checkVoided(l.orderNumber, l.trackingNumber)) {
          report.voided.push(base);
          skipIdsByDate[date].push(l.orderId);
          continue;
        }
        if (await checkCancelled(l.source, l.orderNumber)) {
          report.cancelled.push(base);
          skipIdsByDate[date].push(l.orderId);
          continue;
        }
        if (!sendDates.has(date)) {
          // Real orphan, but too old to auto-rescue: the parcel may have been
          // returned, restocked or lost. Escalate rather than silently drop.
          report.tooOldToAutoSend.push({ ...base, warehouse: `${cls.loc.city} (${cls.loc.code})` });
          skipIdsByDate[date].push(l.orderId);
          continue;
        }
        if (poGuard.needsPo(cls.loc) && !posAnyDay[l.trackingNumber]) {
          const po = await findPo(l.trackingNumber);
          if (po) posAnyDay[l.trackingNumber] = po;
        }
        if (poGuard.needsPo(cls.loc) && !posAnyDay[l.trackingNumber]) {
          // Same rule as phaseEmail: a branch or vendor email always carries our PO number.
          report.waitingForPo.push({ ...base, dropShip: cls.loc.drop_ship === true, warehouse: `${cls.loc.city} (${cls.loc.code})` });
          skipIdsByDate[date].push(l.orderId);
          continue;
        }
        sendable.push({ date, state, label: l, base });
      } catch (e) {
        report.errors.push({ ...base, error: e.message });
        skipIdsByDate[date].push(l.orderId); // don't auto-send on an inconclusive check
      }
    }
  }

  if (!sendable.length) return report;
  if (!live) {
    report.sendableShadow.push(...sendable.map(({ base }) => base));
    return report;
  }

  // PASS 2 — ONE phaseEmail call for everything, so warehouse grouping spans
  // days and Kaitlyn gets one email per warehouse, not one per (warehouse, day).
  // Sending per day is exactly how two separate Moncton emails went out on
  // 2026-07-27 (orphans on both 07-21 and 07-24).
  const mergedLabels = {};
  const mergedPos = {};
  const stateByOrderId = {};
  for (const { date, state, label } of sendable) {
    mergedLabels[String(label.orderId)] = label;
    stateByOrderId[String(label.orderId)] = { date, state };
    const pos = state.phases?.pos?.byTracking || {};
    for (const [trk, po] of Object.entries(pos)) if (!mergedPos[trk]) mergedPos[trk] = po;
  }
  for (const [trk, po] of Object.entries(posAnyDay)) if (!mergedPos[trk]) mergedPos[trk] = po;

  const touchedDates = new Set();
  try {
    const r = await sendEmail({
      // `state` is only used for incidental alert/error bookkeeping now; the
      // orders, POs and the "emailed" record are all supplied explicitly.
      state: loadDayState(opsState.today()),
      labels: mergedLabels,
      posByTracking: mergedPos,
      skipOrderIds: [],
      // Write each record back to the order's ORIGINAL day, so the per-day
      // idempotency check sees it and this can never re-send.
      recordSent: (warehouseKey, orderIds) => {
        const byDate = {};
        for (const id of orderIds) {
          const owner = stateByOrderId[String(id)];
          if (!owner) continue;
          (byDate[owner.date] = byDate[owner.date] || { state: owner.state, ids: [] }).ids.push(id);
        }
        for (const [date, { state: dayState, ids }] of Object.entries(byDate)) {
          opsState.recordEmailSent(dayState, { warehouseKey, orderCount: ids.length, orderIds: ids });
          saveDayState(dayState);
          touchedDates.add(date);
        }
      },
    });
    const count = (r.sent || []).reduce((n, s) => n + (s.orderCount || 0), 0);
    const warehouses = (r.sent || []).map((s) => s.warehouse);
    const orderNumbers = sendable.map(({ base }) => base.orderNumber);
    report.sent.push({ dates: [...touchedDates].sort(), warehouses, count, orderNumbers });
    auditLog({ action: 'orphan-sweep-sent', dates: [...touchedDates].sort(), count, warehouses, orderNumbers });
  } catch (e) {
    report.errors.push({ error: `phaseEmail: ${e.message}` });
  }
  return report;
}

/** Waiting on a PO: a problem the next day for a Prosol branch, after two days for a drop-ship vendor. */
const waitedTooLong = (o) => o.ageDays >= (o.dropShip ? 2 : 1);

/** Everything that still needs a human or a send. Drives alerting. */
function outstanding(report) {
  return [...report.sendableShadow, ...report.tooOldToAutoSend, ...report.anomalies, ...(report.waitingForPo || []).filter(waitedTooLong)];
}

function signature(report) {
  return [
    ...report.sent.map((s) => `S:${(s.dates || []).join(',')}:${s.count}`),
    ...report.discovered.map((s) => `D:${s.orderNumber}`),
    ...report.sendableShadow.map((s) => `W:${s.orderNumber}`),
    ...report.tooOldToAutoSend.map((s) => `O:${s.orderNumber}`),
    ...report.anomalies.map((s) => `A:${s.orderNumber}`),
    ...report.cancelled.map((s) => `C:${s.orderNumber}`),
    ...report.voided.map((s) => `V:${s.orderNumber}`),
    ...(report.waitingForPo || []).filter(waitedTooLong).map((s) => `P:${s.orderNumber}`),
  ].sort().join('|');
}

function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } }
function saveState(s) { try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); } catch {} }

function describe(o) {
  return `${o.orderNumber} (${o.ageDays}d, ${o.warehouse || o.reason || o.tracking || ''})`.trim();
}

function formatReport(report) {
  const L = [];
  if (report.sent.length) {
    const n = report.sent.reduce((a, s) => a + s.count, 0);
    L.push(`✅ RESCUED ${n} order(s) — one email per warehouse: ${report.sent.map((s) => s.warehouses.join(', ')).join('; ')}`);
  }
  if (report.discovered.length) {
    const hand = new Set(report.handEmailed.map((h) => h.orderNumber));
    const moved = new Set(report.alreadyMoved.map((h) => h.orderNumber));
    const tag = (d) => hand.has(d.orderNumber) ? ', hand-emailed' : moved.has(d.orderNumber) ? ', in transit' : '';
    L.push(`🧾 ${report.discovered.length} label(s) bought outside the pipeline, found in ShipStation and added to the ledger: ${report.discovered.map((d) => `${d.orderNumber} (${d.date}${tag(d)})`).join(', ')}`);
  }
  if (report.sendableShadow.length) {
    L.push(`🟡 SHADOW — would send ${report.sendableShadow.length}: ${report.sendableShadow.map(describe).join(', ')}\n(set ORPHAN_SWEEP_LIVE=1 to send)`);
  }
  if (report.tooOldToAutoSend.length) {
    L.push(`🚨 ${report.tooOldToAutoSend.length} orphan(s) TOO OLD to auto-send (>${report.sendWindowDays}d) — parcel may still be sitting at the branch, needs a human:\n${report.tooOldToAutoSend.map((o) => `   • ${describe(o)}`).join('\n')}`);
  }
  if (report.anomalies.length) L.push(`⚠️ ${report.anomalies.length} unmapped-warehouse label(s): ${report.anomalies.map(describe).join(', ')}`);
  if (report.cancelled.length) L.push(`🛑 ${report.cancelled.length} cancelled — NOT sent: ${report.cancelled.map((s) => s.orderNumber).join(', ')}`);
  if ((report.waitingForPo || []).length) L.push(`⏳ ${report.waitingForPo.length} email(s) waiting on the PO: ${report.waitingForPo.map(describe).join(', ')}`);
  if (report.voided.length) L.push(`⚪ ${report.voided.length} voided-label — skipped: ${report.voided.map((s) => s.orderNumber).join(', ')}`);
  if (report.notEmailable.length) L.push(`ℹ️ ${report.notEmailable.length} at non-Prosol vendor warehouses (never emailed by design)`);
  if (report.errors.length) L.push(`⚠ ${report.errors.length} check error(s): ${report.errors.slice(0, 3).map((e) => `${e.orderNumber || e.date}: ${e.error}`).join('; ')}`);
  return L.join('\n');
}

/**
 * Cron entry. Alerts when the picture changes, AND keeps nagging while anything
 * is outstanding. The previous version went silent on an unchanged set, so a
 * standing pile of stranded orders stopped being mentioned — which is precisely
 * how they survived long enough for a customer to find them first.
 */
async function orphanSweepTick(source) {
  try {
    const report = await runOrphanSweep();
    const sig = signature(report);
    const st = loadState();
    const out = outstanding(report);
    const changed = st.lastSignature !== sig;
    const stale = out.length > 0 && (!st.lastAlertAt || Date.now() - new Date(st.lastAlertAt).getTime() >= REALERT_MS);

    if (!sig) { saveState({ lastSignature: '', at: new Date().toISOString(), lastAlertAt: st.lastAlertAt }); return report; }
    if (!report.sent.length && !changed && !stale) return report;

    const body = formatReport(report);
    if (body) {
      const worst = out.reduce((n, o) => Math.max(n, o.ageDays || 0), 0);
      const level = report.tooOldToAutoSend.length || worst >= 2 ? 'halt' : (report.sent.length ? 'ok' : 'attn');
      const title = out.length
        ? `Orphan-email sweep — ${out.length} order(s) NOT shipped (oldest ${worst}d)`
        : `Orphan-email sweep (${source})`;
      await telegram.notify(level, title, `${body}\n\n/orphans for detail`);
    }
    saveState({ lastSignature: sig, at: new Date().toISOString(), lastAlertAt: (out.length || report.sent.length) ? new Date().toISOString() : st.lastAlertAt });
    return report;
  } catch (e) {
    audit.log({ action: 'orphan-sweep-error', source, error: e.message });
    return { error: e.message };
  }
}

module.exports = {
  runOrphanSweep,
  orphanSweepTick,
  formatReport,
  outstanding,
  warehouseIsEmailable,
  parseManualEmailRecords,
  SEND_LOOKBACK_DAYS,
  DETECT_LOOKBACK_DAYS,
  // back-compat: some callers referenced the old single window
  LOOKBACK_DAYS: SEND_LOOKBACK_DAYS,
};
