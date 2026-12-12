/**
 * Shopify return requests (Mac 2026-12-11, after #1481-R1, a $28.81 Mapei Grout Refresh, sat REQUESTED from 12-02 to
 * 12-11): a customer's self-serve return request never emails hello@, so neither the ticket desk, order-autocancel nor
 * counter-returns (which starts at an APPROVED return) ever saw it. Every 30 min this takes each REQUESTED return and
 * applies the Amazon returns policy that already exists (lib/amazon-returns-autopilot.js `policy`, `decide`,
 * `CONSUMABLE`, the RETURNS_* env thresholds; docs/RETURNS.md):
 *
 *   cancel      nothing has a carrier scan yet: decline the return request (no Shopify email, as #1462 did), then the
 *               order-autocancel path with its own limits (scripts/ops/order-autocancel.js --commit), then one email to
 *               the customer. Anything order-autocancel would hold is held here.
 *   returnless  the policy says keep it (refund at or under RETURNS_RETURNLESS_MAX, or a consumable at or under
 *               RETURNS_CONSUMABLE_MAX): returnApproveRequest, returnRefund for exactly Shopify's suggestedRefund (it
 *               already takes off the restocking fee set in Shopify's return settings; notifyCustomer false),
 *               returnClose, one plain-text email from hello@.
 *   mailback    worth getting back: approve, then email the mail-back instructions in the #1476 shape ("CFC RETURNS #n
 *               / c/o Prosol <branch> / <street>") to the branch that shipped it (ShipStation's warehouseId; Shopify
 *               location names lie). counter-returns' findMailBack recognises that email, and counter-returns runs it
 *               from there (heads-up to Kaitlyn, tracking, "has it arrived?", refund, close).
 *   held        damage / defect / wrong item, a cap, a refund since the request, a counter pickup, no Prosol branch,
 *               can't tell whether it moved, an error: one email to Mac per return per reason, with the next step.
 *   skip        not REQUESTED any more, or already refunded.
 * Safety net: every return still REQUESTED after SHOPIFY_RETURNS_STALE_HOURS (24) is listed to Mac, once a day each.
 *
 * Every write is journalled in data/shopify-returns.json before and after it happens (`pending` -> `done`), so a
 * re-run never approves, refunds or emails twice; a step that started and never confirmed is checked against Shopify
 * (approve / close / decline / refund), and a money or email step that can't be confirmed holds for Mac, never retries.
 * SHADOW (state only, nothing sent or changed) unless SHOPIFY_RETURNS_LIVE=1. Pure: every outside call goes through io.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ar = require('./amazon-returns-autopilot');

const STATE_PATH = path.join(__dirname, '..', 'data', 'shopify-returns.json');
const MAC = () => process.env.MAC_CC_EMAIL || 'mac@customfc.ca';
const live = () => process.env.SHOPIFY_RETURNS_LIVE === '1';

function policy(env = process.env) {
  const n = (k, d) => (env[k] != null && env[k] !== '' && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  return { ...ar.policy(env), staleHours: n('SHOPIFY_RETURNS_STALE_HOURS', 24) };
}

function loadState(file = STATE_PATH) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { returns: {}, daily: {} }; } }
function saveState(s, file = STATE_PATH) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(s, null, 1)); fs.renameSync(`${file}.${process.pid}.tmp`, file); }
const dayKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const money = (n) => `$${Number(n).toFixed(2)}`;
const r2 = (n) => Math.round((Number(n) + 1e-9) * 100) / 100;
const short = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);
const num = (name) => String(name || '').replace(/\D/g, '');

// ── Shopify reads ───────────────────────────────────────────────────────────────────────────────────────────────
const RETURN_FIELDS = `id name status createdAt
  returnLineItems(first: 20) { nodes { id quantity
    ... on ReturnLineItem { returnReason returnReasonNote customerNote returnReasonDefinition { handle name }
      restockingFee { percentage amountSet { shopMoney { amount } } }
      fulfillmentLineItem { lineItem { id sku name quantity refundableQuantity
        discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } }
        taxLines { priceSet { shopMoney { amount } } } } } } } }
  order { id name email createdAt cancelledAt displayFinancialStatus
    customer { firstName lastName } shippingAddress { firstName }
    refunds { id createdAt totalRefundedSet { shopMoney { amount } } }
    disputes { id status }
    lineItems(first: 50) { nodes { id currentQuantity } } }`;

/** Ids of every REQUESTED return (the order's return status reads RETURN_REQUESTED, or IN_PROGRESS when another return is open). */
async function requestedIds(gql) {
  const ids = [];
  let after = null;
  for (let page = 0; page < 10; page++) {
    const d = await gql(`query($q: String!, $after: String) { orders(first: 50, after: $after, query: $q) { pageInfo { hasNextPage endCursor }
      nodes { returns(first: 10) { nodes { id status } } } } }`, { q: 'return_status:return_requested OR return_status:in_progress', after });
    for (const o of d.orders.nodes) for (const r of o.returns.nodes) if (r.status === 'REQUESTED') ids.push(r.id);
    if (!d.orders.pageInfo.hasNextPage) break;
    after = d.orders.pageInfo.endCursor;
  }
  return ids;
}

/** One return with its order, plain numbers. */
function shapeReturn(r) {
  const o = r.order || {};
  return {
    id: r.id, name: r.name, status: r.status, createdAt: r.createdAt,
    order: { id: o.id, name: o.name, email: o.email || '', createdAt: o.createdAt, cancelledAt: o.cancelledAt || null, financial: o.displayFinancialStatus,
      firstName: (o.customer && o.customer.firstName) || (o.shippingAddress && o.shippingAddress.firstName) || '', lastName: (o.customer && o.customer.lastName) || '',
      refunds: (o.refunds || []).map((x) => ({ id: x.id, createdAt: x.createdAt, amount: Number((x.totalRefundedSet && x.totalRefundedSet.shopMoney.amount) || 0) })),
      disputes: o.disputes || [], lineItems: ((o.lineItems && o.lineItems.nodes) || []).map((l) => ({ id: l.id, qty: l.currentQuantity })) },
    lines: ((r.returnLineItems && r.returnLineItems.nodes) || []).map((x) => {
      const li = (x.fulfillmentLineItem && x.fulfillmentLineItem.lineItem) || {};
      return {
        returnLineItemId: x.id, qty: x.quantity, lineItemId: li.id || null, sku: li.sku || '', name: li.name || '', lineQty: li.quantity || 0,
        refundableQty: li.refundableQuantity == null ? null : li.refundableQuantity,
        unitPrice: Number(li.discountedUnitPriceAfterAllDiscountsSet ? li.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount : 0),
        lineTax: (li.taxLines || []).reduce((s, t) => s + Number(t.priceSet.shopMoney.amount), 0),
        feePct: (x.restockingFee && x.restockingFee.percentage) || 0,
        feeAmount: Number((x.restockingFee && x.restockingFee.amountSet && x.restockingFee.amountSet.shopMoney.amount) || 0),
        reason: x.returnReason || '', reasonHandle: (x.returnReasonDefinition && x.returnReasonDefinition.handle) || '',
        reasonName: (x.returnReasonDefinition && x.returnReasonDefinition.name) || '', reasonNote: x.returnReasonNote || '', customerNote: x.customerNote || '',
      };
    }),
  };
}

async function fetchReturn(gql, id) {
  const d = await gql(`query($id: ID!) { return(id: $id) { ${RETURN_FIELDS} } }`, { id });
  if (!d.return) throw new Error(`return ${id} not found`);
  return shapeReturn(d.return);
}

// ── pure: money, movement, branch, the decision ─────────────────────────────────────────────────────────────────
/**
 * What the refund comes to before Shopify can be asked (a REQUESTED return has no suggestedRefund yet): tax-in paid
 * price x qty, less Shopify's own restocking fee on each line. #1481: $28.81 + $4.03 HST - $2.89 = $29.95.
 */
function estimate(lines) {
  let gross = 0, fee = 0;
  for (const l of lines) {
    gross += (Number(l.unitPrice) + (l.lineQty ? Number(l.lineTax || 0) / l.lineQty : 0)) * l.qty;
    fee += Number(l.feeAmount || 0);
  }
  return { gross: r2(gross), fee: r2(fee), refund: r2(gross - fee) };
}

const MOVED_DISPLAY = /DELIVERED|IN_TRANSIT|OUT_FOR_DELIVERY|ATTEMPTED|PICKED_UP|FAILURE/;
/**
 * Has anything physically moved? facts = order-autocancel gather() (+ `extraLabels` found by tracking number).
 * -> { state: 'moved'|'unmoved'|'unknown', why }. Unmoved only when every live Shopify fulfillment is a label we
 * bought and every one of those labels has label-only events (order-autocancel's own test); doubt = unknown.
 */
function shippedState(facts) {
  const f = facts || {};
  const o = f.order;
  if (!o) return { state: 'unknown', why: `order not read${f.lookup && f.lookup.error ? `: ${f.lookup.error}` : ''}` };
  const ss = f.shipstation || {};
  const labels = [...(ss.labels || []), ...(f.extraLabels || [])].filter((l) => !l.voided);
  const pk = f.pickup || {};
  const fls = (o.fulfillments || []).filter((x) => !['CANCELLED', 'ERROR', 'FAILURE'].includes(String(x.status || '').toUpperCase()));
  for (const l of labels) if (!l.trackError && !l.unmoved) return { state: 'moved', why: `label ${l.trackingNumber || l.shipmentId} ${l.trackStatus || 'scanned'}${l.events && l.events[0] ? ` (${l.events[0]})` : ''}` };
  for (const x of fls) {
    if (x.deliveredAt) return { state: 'moved', why: `Shopify shows it delivered ${String(x.deliveredAt).slice(0, 10)}` };
    if (x.inTransitAt || MOVED_DISPLAY.test(String(x.displayStatus || ''))) return { state: 'moved', why: `Shopify shows it ${x.displayStatus || 'in transit'}` };
    if ((x.methods || []).some((m) => m && m !== 'SHIPPING')) return { state: 'moved', why: `${x.methods.join('/').toLowerCase()} fulfillment (handed over)` };
  }
  const rec = pk.rec || null;
  if (rec && (rec.pickedUpAt || ['PICKED_UP', 'DONE', 'REFUNDED'].includes(rec.status))) return { state: 'moved', why: `picked up${rec.pickedUpAt ? ` ${String(rec.pickedUpAt).slice(0, 10)}` : ''}` };
  if (ss.error) return { state: 'unknown', why: `ShipStation check failed: ${ss.error}` };
  const bad = labels.find((l) => l.trackError);
  if (bad) return { state: 'unknown', why: `could not read tracking for ${bad.trackingNumber || bad.shipmentId}: ${bad.trackError}` };
  const ours = new Set(labels.map((l) => String(l.trackingNumber || '').replace(/\s/g, '')).filter(Boolean));
  if (labels.length && fls.length && fls.every((x) => (x.tracking || []).length && x.tracking.every((t) => ours.has(String(t).replace(/\s/g, '')))))
    return { state: 'unmoved', why: `${labels.length} label${labels.length === 1 ? '' : 's'} with no carrier scan` };
  return { state: 'unknown', why: labels.length ? 'a fulfillment carries tracking that is not a label we bought' : 'no label of ours found to read a carrier scan from' };
}

/**
 * The Prosol branch that shipped it, from ShipStation's warehouseId (labels first, then the ShipStation order).
 * branches = pickup-runner loadBranches(); locMap = scripts/shipstation/prosol-location-map.json.
 * -> { branch } | { error }
 */
function shippingBranch(facts, branches = [], locMap = {}) {
  const f = facts || {};
  const ss = f.shipstation || {};
  const live = [...(ss.labels || []), ...(f.extraLabels || [])].filter((l) => !l.voided);
  let ids = [...new Set(live.map((l) => l.warehouseId).filter(Boolean).map(String))];
  if (!ids.length) ids = [...new Set((ss.orders || []).map((o) => o.warehouseId).filter(Boolean).map(String))];
  if (!ids.length) return { error: 'ShipStation has no warehouse for this order' };
  if (ids.length > 1) return { error: `it shipped from more than one warehouse (${ids.join(', ')})` };
  const wid = ids[0];
  let b = branches.find((x) => String(x.shipstation_warehouse_id || '') === wid);
  const loc = Object.entries(locMap).find(([, v]) => String(v.shipstation_warehouse_id || '') === wid);
  if (!b && loc && loc[1].code) b = branches.find((x) => x.code === loc[1].code);
  if (!b) return { error: `warehouse ${wid}${loc ? ` (${loc[0]})` : ''} is not a Prosol branch we know` };
  if (['SECH', 'PRIV'].includes(b.code) || !(b.address && b.address.street)) return { error: `it shipped from ${b.pickup_label || b.code}, not a Prosol branch with a street address on file` };
  return { branch: b };
}

const HOLD_REASON = /damag|defect|broken|crack|wrong|not.as.described|missing|faulty|leak|dent/i;
/**
 * The policy on one REQUESTED return. -> { action: 'skip'|'cancel'|'returnless'|'mailback'|'held', why, wanted? }
 * input: { ret (shapeReturn), ship (shippedState), cancel ({ eligible, holds } from order-autocancel evaluate),
 *          branch ({ branch } | { error }), pickupKind, spentTodayCents, refundsThisRun }
 */
function decide(input, P, now = new Date()) {
  const { ret, ship = { state: 'unknown', why: 'not checked' }, cancel = null, branch = null, pickupKind = null } = input;
  if (ret.status !== 'REQUESTED') return { action: 'skip', why: `return is ${ret.status}` };
  const o = ret.order;
  if (o.financial === 'REFUNDED' || ret.lines.every((l) => l.refundableQty != null && l.refundableQty < l.qty))
    return { action: 'skip', why: 'already refunded' };
  const est = estimate(ret.lines);
  const later = o.refunds.filter((x) => String(x.createdAt) >= String(ret.createdAt));
  if (later.length) return { action: 'held', why: `the order already has a refund since the request (${later.map((x) => `${money(x.amount)} ${String(x.createdAt).slice(0, 10)}`).join(', ')}); check before refunding again` };
  if (o.cancelledAt) return { action: 'held', why: `the order was cancelled ${String(o.cancelledAt).slice(0, 10)}` };
  if ((o.disputes || []).length) return { action: 'held', why: 'the order has a chargeback / payment dispute' };

  // 1. nothing has moved: stop it and refund in full instead (order-autocancel's rules and limits)
  if (ship.state === 'unmoved') {
    const whole = o.lineItems.filter((l) => l.qty > 0).every((l) => ret.lines.filter((x) => x.lineItemId === l.id).reduce((s, x) => s + x.qty, 0) >= l.qty);
    if (!whole) return { action: 'held', wanted: 'cancel', why: `nothing has a carrier scan yet, but the request covers only part of the order: cancel the rest too, or ship it and approve the return` };
    if (!cancel) return { action: 'held', wanted: 'cancel', why: 'nothing has a carrier scan yet, and the cancel check did not run' };
    if (!cancel.eligible) return { action: 'held', wanted: 'cancel', why: `nothing has a carrier scan yet, but the auto-cancel holds: ${cancel.holds.join('; ')}` };
    return { action: 'cancel', why: `${ship.why}: stop it and refund the order in full` };
  }
  if (ship.state !== 'moved') return { action: 'held', why: `can't tell whether it shipped (${ship.why})` };

  // 2. what the customer says is wrong
  const bad = ret.lines.find((l) => ['DEFECTIVE', 'WRONG_ITEM', 'NOT_AS_DESCRIBED'].includes(l.reason) || HOLD_REASON.test(`${l.reasonHandle} ${l.reasonName} ${l.reasonNote} ${l.customerNote}`));
  if (bad) return { action: 'held', why: `the customer says ${[bad.reasonName || bad.reason, bad.reasonNote, bad.customerNote].filter(Boolean).join(': ') || 'it is damaged or wrong'} (${bad.name}): needs a look before anything is refunded or sent back` };
  if (!(est.refund > 0)) return { action: 'held', why: `the refund works out to ${money(est.refund)}` };

  // 3. the Amazon policy, as is (docs/RETURNS.md)
  const asAmazon = { order: o.name, items: ret.lines.map((l) => ({ itemName: l.name, qty: l.qty, buyerTracking: '', returnDelivered: '', requestDate: ret.createdAt })) };
  const cents = Math.round(est.refund * 100);
  let d = ar.decide(asAmazon, cents, P, now);
  if (d.action === 'held') d = { ...d, why: d.why.replace(/Approve to send a prepaid label anyway, or refund in Seller Central/, 'Approve it and send the mail-back address, or refund it in Shopify') };
  if (d.action !== 'held' && est.refund > P.autoRefundMax) d = { action: 'held', wanted: d.action, why: `${money(est.refund)} refund is over the ${money(P.autoRefundMax)} auto cap (${d.action === 'label' ? 'it would come back to the branch' : 'it would be refunded without a return'})` };
  if (d.action === 'held') return d;
  if (d.action === 'returnless') {
    if ((input.spentTodayCents || 0) + cents > P.dailyRefundCap * 100) return { action: 'held', wanted: 'returnless', why: `today's automatic refunds would pass the ${money(P.dailyRefundCap)} daily cap (${money((input.spentTodayCents || 0) / 100)} so far)` };
    if ((input.refundsThisRun || 0) >= P.maxRefundsPerRun) return { action: 'wait', why: `${P.maxRefundsPerRun} refunds this run already: next run` };
    return { action: 'returnless', why: d.why };
  }
  // label -> the customer mails it back to the branch that shipped it
  if (pickupKind) return { action: 'held', wanted: 'mailback', why: `${money(est.refund)} is worth getting back and it was a ${pickupKind} pickup: approve it in Shopify and tell them to bring it back there (counter-returns asks the branch from then on)` };
  if (!branch || branch.error) return { action: 'held', wanted: 'mailback', why: `${money(est.refund)} is worth getting back, but ${branch ? branch.error : 'the shipping branch is unknown'}` };
  return { action: 'mailback', why: `${d.why}: mail it back to Prosol ${branch.branch.pickup_label} (${branch.branch.code})` };
}

// ── messages (plain text, signed Mac, no em dashes) ─────────────────────────────────────────────────────────────
const itemPhrase = (lines) => {
  const by = new Map();
  for (const l of lines) { const n = String(l.name).replace(/\s+-\s+.*$/, ''); by.set(n, (by.get(n) || 0) + l.qty); }
  const ls = [...by].map(([n, q]) => `${q > 1 ? `${q} ` : ''}${n}`);
  return ls.length > 1 ? `${ls.slice(0, -1).join(', ')} and ${ls[ls.length - 1]}` : ls[0];
};
const units = (lines) => lines.reduce((s, l) => s + l.qty, 0);
const first = (ret) => ret.order.firstName || 'there';

function returnlessText(ret, amount) {
  const one = units(ret.lines) === 1;
  return `Hi ${first(ret)},\n\nYour return for order ${ret.order.name} is approved. There's no need to send the ${itemPhrase(ret.lines)} back: we've refunded ${money(amount)} to your original payment, the amount quoted when you requested the return, and it usually shows up within a few business days.\n\nKeep ${one ? 'it' : 'them'}, or pass ${one ? 'it' : 'them'} on to someone who can use ${one ? 'it' : 'them'}.\n\nThanks,\nMac`;
}

/**
 * The #1476 approval email (hello@ Sent Items, 2026-11-29), which counter-returns' findMailBack reads: "c/o Prosol"
 * and the branch's street exactly as data/trade/pickup-branches.json has it. The refund quoted is counter-returns'
 * own refundAmount, the figure it refunds when the branch has it.
 */
function mailbackText(ret, b, quote) {
  const n = num(ret.order.name);
  const one = units(ret.lines) === 1;
  const a = b.address;
  const pre = r2(ret.lines.reduce((s, l) => s + Number(l.unitPrice) * l.qty * Number(l.feePct || 0) / 100, 0));
  const taxed = ret.lines.some((l) => Number(l.lineTax) > 0);
  const terms = quote.fee > 0
    ? `Return shipping is on you, and our return policy has a ${ret.lines[0].feePct}% restocking fee, so your refund will be ${money(quote.refund)} (the ${money(quote.gross)} you paid, less the ${money(pre)} restocking fee${taxed ? ' and the tax on it' : ''}).`
    : `Return shipping is on you, and your refund will be ${money(quote.refund)}.`;
  return `Hi ${first(ret)},\n\nYour return for order ${ret.order.name} (the ${itemPhrase(ret.lines)}) is approved.\n\nPlease ship ${one ? 'it' : 'them'} back unopened, in ${one ? 'its' : 'their'} original packaging, to:\n\nCFC RETURNS #${n}\nc/o Prosol ${b.pickup_label}\n${a.street}\n${a.city}, ${a.province} ${a.postal_code}\n\nWrite CFC RETURN #${n} on the box and reply to this email with your tracking number once it is on its way. ${terms} We refund as soon as the warehouse has ${one ? 'it' : 'them'}.\n\nThanks,\nMac`;
}

function cancelText(ret, amount) {
  return `Hi ${first(ret)},\n\nWe caught order ${ret.order.name} before it left the warehouse, so instead of a return we've cancelled it and refunded the full ${money(amount)} to your original payment. It usually shows up within a few business days.\n\nThanks,\nMac`;
}

const linesText = (ret) => ret.lines.map((l) => `${l.qty} x ${l.name}${l.sku ? ` (${l.sku})` : ''}`).join('\n');
function macHoldText(rec, ret, why, next) {
  return `${ret.name} on ${ret.order.name} (${`${ret.order.firstName} ${ret.order.lastName}`.trim() || ret.order.email}), requested ${String(ret.createdAt).slice(0, 10)}:\n${linesText(ret)}\nReason: ${ret.lines.map((l) => [l.reasonName || l.reason, l.reasonNote, l.customerNote].filter(Boolean).join(': ')).join('; ') || '-'}\nRefund would be about ${money(rec.estimate.refund)} (${money(rec.estimate.gross)} paid, less ${money(rec.estimate.fee)} restocking fee).\n\nHeld: ${why}\n\nNext step: ${next}\n\nNothing was approved, refunded or emailed${rec.done && Object.keys(rec.done).length ? ` beyond: ${Object.keys(rec.done).join(', ')}` : ''}.`;
}
function nextStep(d) {
  if (d.wanted === 'cancel') return 'decide in Shopify: decline the request and cancel the order (scripts/ops/order-autocancel.js shows the plan), or approve the return.';
  if (d.wanted === 'returnless') return 'approve and refund it in Shopify (Returns > the request > Approve, then Refund), or decline it.';
  if (d.wanted === 'mailback') return 'approve it in Shopify and tell the customer where to send it.';
  return 'open the request in Shopify and approve, decline or refund it by hand. Once it is no longer REQUESTED this stops.';
}

// ── run ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * io: { gql, fetchReturn(id), requestedIds(), gather(ret) -> { facts, cancel }, branches, locMap,
 *       approve(ret), decline(ret, note), suggested(ret) -> { status, amount, parentId, txCount }, refund(ret, amount, parentId) -> id,
 *       close(ret), autocancel(ret) -> { committed, refundAmount, detail }, sendCustomer({ to, subject, text }),
 *       sendMac({ subject, text }), log(o) }
 * opts: { now, file, isLive, P, only (order number), asRequested (dry harness: the return as it was before anyone acted),
 *         save (false = dry, no state written) }
 * -> { returns, decisions: [{ order, return, action, why }], performed, shadowed, held, stale, errors }
 */
async function run({ io, now = new Date(), file = STATE_PATH, isLive = live(), P = policy(), only = null, asRequested = false, save = true } = {}) {
  if (asRequested && isLive) throw new Error('asRequested is a dry harness: never live');
  const state = loadState(file);
  state.returns = state.returns || {};
  state.daily = state.daily || {};
  const today = dayKey(now);
  const out = { live: isLive, returns: 0, decisions: [], performed: [], shadowed: [], held: [], stale: [], errors: [] };
  let refundsThisRun = 0;
  const seenRequested = new Set();

  let ids;
  try { ids = only && io.findReturnIds ? await io.findReturnIds(only) : await io.requestedIds(); }
  catch (e) { out.errors.push({ order: '-', key: 'list', error: e.message }); return out; }
  // Anything we started and haven't finished keeps going after it stops being REQUESTED.
  for (const [id, rec] of Object.entries(state.returns)) if (rec.stage === 'working' && !ids.includes(id) && (!only || num(rec.order) === String(only))) ids.push(id);

  for (const id of ids) {
    let ret;
    try { ret = await io.fetchReturn(id); } catch (e) { out.errors.push({ order: '-', key: `${id}:read`, error: e.message }); continue; }
    if (only && num(ret.order.name) !== String(only)) continue;
    if (asRequested) { // what it looked like on the day it was requested
      ret.status = 'REQUESTED';
      ret.order.refunds = ret.order.refunds.filter((x) => String(x.createdAt) < String(ret.createdAt));
      if (!ret.order.refunds.length && ret.order.financial !== 'PAID') ret.order.financial = 'PAID';
      ret.lines.forEach((l) => { l.refundableQty = Math.max(l.refundableQty || 0, l.qty); });
    }
    let rec = state.returns[id];
    if (!rec && ret.status !== 'REQUESTED') continue;
    if (rec && rec.stage === 'stopped') { rec.status = ret.status; continue; } // Mac finishes it by hand
    if (!rec) rec = { returnId: id, returnName: ret.name, order: ret.order.name, orderId: ret.order.id, createdAt: ret.createdAt, firstSeenAt: now.toISOString(), done: {} };
    if (save) state.returns[id] = rec;
    else (out.plans = out.plans || {})[id] = rec;
    out.returns++;
    rec.status = ret.status;
    rec.estimate = estimate(ret.lines);
    const tag = (k) => `${ret.order.name}:${k}`;
    const event = (msg) => { rec.history = [...(rec.history || []), { at: now.toISOString(), msg }].slice(-20); };
    const persist = () => { if (save) saveState(state, file); };

    // ── decide (once; a decision being carried out is not re-decided) ──
    if (rec.stage !== 'working') {
      seenRequested.add(id);
      let facts = null, cancel = null, ship, branch;
      try {
        const g = await io.gather(ret, { asRequested });
        facts = g.facts; cancel = g.cancel;
        ship = shippedState(facts);
        branch = shippingBranch(facts, io.branches, io.locMap);
      } catch (e) { ship = { state: 'unknown', why: `order check failed: ${e.message}` }; branch = { error: 'not checked' }; }
      const pickupKind = facts && facts.pickup && facts.pickup.kind ? facts.pickup.kind : null;
      // The harness decides as on the day it was requested (the policy's 14-day stale rule would otherwise always fire).
      const at = asRequested ? new Date(Date.parse(ret.createdAt) + 3600e3) : now;
      const d = decide({ ret, ship, cancel, branch, pickupKind, spentTodayCents: state.daily[today] || 0, refundsThisRun }, P, at);
      rec.ship = ship;
      if (branch && branch.branch) rec.branch = branch.branch.code;
      if (!rec.decision || rec.decision.action !== d.action || rec.decision.why !== d.why) event(`${d.action}: ${d.why}`);
      rec.decision = { action: d.action, why: d.why, ...(d.wanted ? { wanted: d.wanted } : {}), at: now.toISOString() };
      if (d.action === 'cancel') rec.cancelSummary = cancel && cancel.summary;
      if (d.action === 'mailback') { const b = branch.branch; rec.branchFacts = { code: b.code, pickup_label: b.pickup_label, address: b.address, email: b.email || null }; rec.quote = require('./counter-returns').refundAmount(ret.lines); }
      out.decisions.push({ order: ret.order.name, return: ret.name, action: d.action, why: d.why, estimate: rec.estimate.refund });
      if (d.action === 'skip' || d.action === 'wait') { if (d.action === 'skip') rec.stage = 'skipped'; persist(); continue; }
      if (d.action === 'held') {
        rec.stage = 'held';
        out.held.push({ order: ret.order.name, return: ret.name, why: d.why });
        const key = `mac_hold:${short(d.why)}`;
        const msg = { subject: `Shopify return ${ret.name}: needs you`, text: macHoldText(rec, ret, d.why, nextStep(d)) };
        if (!rec.done[key]) await step(key, 'mac_email', msg, async () => io.sendMac(msg));
        persist();
        continue;
      }
      if (d.action === 'returnless') refundsThisRun++;
      rec.stage = isLive ? 'working' : 'planned';
    }

    // ── carry it out ──
    const a = rec.decision.action;
    try {
      if (a === 'returnless') {
        if (!await step('approve', 'approve', null, () => io.approve(ret))) { persist(); continue; }
        let amount = rec.refund ? rec.refund.amount : null;
        if (!rec.done.refund) {
          if (isLive && rec.pending && rec.pending.refund) {
            amount = rec.suggested ? rec.suggested.amount : rec.estimate.refund; // step() settles it from the order, never re-sends
          } else if (isLive) {
            const s = await io.suggested(ret);
            rec.suggested = s;
            if (!s.parentId) { await holdMidway(`Shopify lists ${s.txCount} payments to refund from`); continue; }
            if (Math.abs(s.amount - rec.estimate.refund) > 0.02) { await holdMidway(`Shopify suggests ${money(s.amount)}, not the ${money(rec.estimate.refund)} the request showed`); continue; }
            if (s.amount > P.autoRefundMax) { await holdMidway(`Shopify suggests ${money(s.amount)}, over the auto cap`); continue; }
            amount = s.amount;
          } else amount = rec.estimate.refund;
          const ok = await step('refund', 'refund', { amount }, async () => {
            const refundId = await io.refund(ret, amount, rec.suggested.parentId);
            rec.refund = { id: refundId, amount, at: now.toISOString() };
            state.daily[today] = (state.daily[today] || 0) + Math.round(amount * 100);
          });
          if (!ok) { persist(); continue; }
        }
        if (!await step('close', 'close', null, () => io.close(ret))) { persist(); continue; }
        const mail = { to: ret.order.email, subject: `Your return for order ${ret.order.name}`, text: returnlessText(ret, amount) };
        if (!await step('customer_email', 'customer_email', mail, () => io.sendCustomer(mail))) { persist(); continue; }
      } else if (a === 'mailback') {
        if (!await step('approve', 'approve', null, () => io.approve(ret))) { persist(); continue; }
        const mail = { to: ret.order.email, subject: `Your YourFloors return for order ${ret.order.name}`, text: mailbackText(ret, rec.branchFacts, rec.quote) };
        if (!await step('customer_email', 'customer_email', mail, () => io.sendCustomer(mail))) { persist(); continue; }
      } else if (a === 'cancel') {
        const note = `Parcel stopped before it shipped; order cancelled and refunded in full instead.`;
        if (!await step('decline', 'decline', { note }, () => io.decline(ret, note))) { persist(); continue; }
        let amount = rec.cancelled ? rec.cancelled.amount : null;
        if (!rec.done.cancel) {
          const ok = await step('cancel', 'autocancel', { summary: rec.cancelSummary }, async () => {
            const r = await io.autocancel(ret);
            if (!r.committed) throw Object.assign(new Error(`order-autocancel stopped: ${r.detail}`), { hold: true });
            rec.cancelled = { amount: r.refundAmount, refundId: r.refundId || null, at: now.toISOString() };
            amount = r.refundAmount;
          });
          if (!ok) { persist(); continue; }
        }
        if (isLive && !(Number(amount) > 0)) { await holdMidway('the cancel finished but its refund amount is unknown, so the customer was not emailed'); continue; }
        const mail = { to: ret.order.email, subject: `Your order ${ret.order.name} is cancelled and refunded`, text: cancelText(ret, amount || rec.estimate.gross) };
        if (!await step('customer_email', 'customer_email', mail, () => io.sendCustomer(mail))) { persist(); continue; }
      }
      if (isLive) { rec.stage = a === 'mailback' ? 'handed_to_counter_returns' : 'done'; event(`${rec.stage}`); }
    } catch (e) { out.errors.push({ order: ret.order.name, key: `${id}:${a}`, error: e.message }); }
    persist();

    // eslint-disable-next-line no-inner-declarations
    async function holdMidway(why) {
      rec.stage = 'stopped';
      rec.midway = why;
      event(`held midway: ${why}`);
      out.held.push({ order: ret.order.name, return: ret.name, why });
      const key = `mac_hold:${short(why)}`;
      const msg = { subject: `Shopify return ${ret.name}: stopped part way`, text: macHoldText(rec, ret, why, 'finish it in Shopify by hand; this return is not touched again.') };
      if (!rec.done[key]) await step(key, 'mac_email', msg, () => io.sendMac(msg));
      persist();
    }

    /**
     * One write. SHADOW: recorded in rec.shadow, reported, and the chain stops (later steps depend on it). LIVE: a
     * `pending` mark is saved before the call, `done` after; a pending mark found on a later run is never retried
     * blindly (see resolvePending). -> true when done (go on), false when not.
     */
    // eslint-disable-next-line no-inner-declarations
    async function step(key, type, info, fn) {
      if (rec.done[key]) return true;
      if (!isLive) {
        rec.shadow = rec.shadow || {};
        if (!rec.shadow[key]) rec.shadow[key] = { at: now.toISOString(), type, ...(info || {}) };
        out.shadowed.push(tag(key));
        return true; // SHADOW walks the whole plan so the report shows every step it would take
      }
      rec.pending = rec.pending || {};
      if (rec.pending[key]) {
        const r = await resolvePending(key, type);
        if (r === 'done') { rec.done[key] = rec.pending[key]; delete rec.pending[key]; persist(); return true; }
        if (r === 'hold') {
          const why = `the ${type.replace('_', ' ')} step started ${rec.pending[key]} and was never confirmed`;
          rec.stage = 'stopped'; rec.midway = why; event(`held: ${why}`);
          out.held.push({ order: ret.order.name, return: ret.name, why });
          const mk = `mac_hold:${short(why)}`;
          if (!rec.done[mk] && type !== 'mac_email') { try { await io.sendMac({ subject: `Shopify return ${ret.name}: check it by hand`, text: macHoldText(rec, ret, why, 'look in Shopify / hello@ Sent Items and finish it by hand; this return is not touched again.') }); rec.done[mk] = now.toISOString(); } catch (e) { out.errors.push({ order: ret.order.name, key: mk, error: e.message }); } }
          return false;
        }
        delete rec.pending[key]; // safe to try again
      }
      rec.pending[key] = now.toISOString();
      persist();
      try {
        await fn();
      } catch (e) {
        if (e.hold) { delete rec.pending[key]; await holdMidway(e.message); return false; }
        // A refused write (userErrors, HTTP 4xx) did not happen; a lost answer might have. Keep the mark: resolvePending decides.
        out.errors.push({ order: ret.order.name, key, error: e.message });
        persist();
        return false;
      }
      rec.done[key] = now.toISOString();
      delete rec.pending[key];
      out.performed.push(tag(key));
      io.log && io.log({ action: 'shopify-returns', order: ret.order.name, return: ret.name, step: key, ...(info && info.amount != null ? { amount: info.amount } : {}), ...(rec.refund && key === 'refund' ? { refund: rec.refund.id } : {}) });
      persist();
      return true;
    }

    /** A step marked pending on an earlier run: 'done' | 'retry' | 'hold'. Money and email are never retried. */
    // eslint-disable-next-line no-inner-declarations
    async function resolvePending(key, type) {
      if (type === 'approve') return ['OPEN', 'CLOSED'].includes(ret.status) ? 'done' : ret.status === 'REQUESTED' ? 'retry' : 'hold';
      if (type === 'decline') return ret.status === 'DECLINED' ? 'done' : ret.status === 'REQUESTED' ? 'retry' : 'hold';
      if (type === 'close') return ret.status === 'CLOSED' ? 'done' : ret.status === 'OPEN' ? 'retry' : 'hold';
      if (type === 'refund') {
        const since = Date.parse(rec.pending[key]) - 120e3;
        const hit = ret.order.refunds.find((x) => Date.parse(x.createdAt) >= since);
        if (hit) { rec.refund = { id: hit.id, amount: hit.amount, at: hit.createdAt, foundAfterCrash: true }; state.daily[today] = (state.daily[today] || 0) + Math.round(hit.amount * 100); return 'done'; }
        return 'hold';
      }
      if (type === 'mac_email') return 'retry'; // a second note to Mac is harmless
      return 'hold'; // the customer email, the autocancel run: can't prove either way
    }
  }

  // A request approved, declined or refunded by hand drops off the REQUESTED list: stop listing it.
  if (!only) for (const [id, rec] of Object.entries(state.returns)) if (rec.status === 'REQUESTED' && !seenRequested.has(id) && rec.stage !== 'working') rec.status = 'NOT_REQUESTED';

  // ── safety net: still REQUESTED after staleHours, listed to Mac once a day each ──
  const due = [];
  for (const rec of Object.values(state.returns)) {
    if (only && num(rec.order) !== String(only)) continue;
    if (rec.status !== 'REQUESTED' || (isLive && rec.stage === 'done')) continue;
    const age = (now - new Date(rec.createdAt)) / 3600e3;
    if (age < P.staleHours) continue;
    if (rec.staleListedAt && (now - new Date(rec.staleListedAt)) / 3600e3 < 23) continue;
    due.push(rec);
  }
  if (due.length) {
    out.stale = due.map((r) => ({ order: r.order, return: r.returnName, hours: Math.round((now - new Date(r.createdAt)) / 3600e3), decision: r.decision ? `${r.decision.action}: ${r.decision.why}` : '-' }));
    const text = `${due.length} Shopify return request${due.length === 1 ? ' has' : 's have'} been waiting more than ${P.staleHours} hours:\n\n${out.stale.map((s) => `${s.return} on ${s.order}, ${Math.round(s.hours / 24 * 10) / 10} days: ${s.decision}`).join('\n')}\n\nOpen each in Shopify > Orders > Returns and approve, decline or refund it. This list comes once a day while any stay REQUESTED.`;
    const msg = { subject: `Shopify returns waiting: ${due.map((r) => r.returnName).join(', ')}`, text };
    if (isLive) {
      try { await io.sendMac(msg); for (const r of due) r.staleListedAt = now.toISOString(); out.performed.push('stale_digest'); }
      catch (e) { out.errors.push({ order: '-', key: 'stale_digest', error: e.message }); }
    } else {
      for (const r of due) r.staleListedAt = now.toISOString();
      state.shadowStale = { at: now.toISOString(), ...msg };
      out.shadowed.push('stale_digest');
    }
  }
  if (save) saveState(state, file);
  return out;
}

// ── production io (the Mini) ────────────────────────────────────────────────────────────────────────────────────
function createIo() {
  const { graphql } = require('./shopify-graphql');
  const ss = require('./shipstation-v2');
  const pr = require('./pickup-runner');
  const ac = require('./order-autocancel');
  const cr = require('./counter-returns');
  const { execFile } = require('child_process');
  const ROOT = path.join(__dirname, '..');
  const gql = async (q, v) => {
    const r = await graphql(q, v);
    if (r.errors && r.errors.length) throw new Error(`shopify: ${JSON.stringify(r.errors).slice(0, 300)}`);
    return r.data;
  };
  const userErr = (x, what) => { if (x.userErrors && x.userErrors.length) throw new Error(`${what}: ${x.userErrors.map((e) => e.message).join('; ')}`); return x; };
  const branches = pr.loadBranches();
  let locMap = {};
  try { locMap = require(path.join(ROOT, 'scripts', 'shipstation', 'prosol-location-map.json')); } catch { /* branch falls back to pickup-branches only */ }
  const child = (args, { cwd = ROOT, env = process.env, timeout = 180000 } = {}) => new Promise((resolve, reject) => execFile(process.execPath, args, { cwd, env, timeout, maxBuffer: 4 << 20 },
    (err, stdout, stderr) => (err ? reject(Object.assign(new Error(String(stderr || err.message).trim().slice(0, 300)), { stdout })) : resolve(String(stdout)))));
  return {
    gql, branches, locMap,
    requestedIds: () => requestedIds(gql),
    findReturnIds: async (n) => {
      const d = await gql(`query($q: String!) { orders(first: 5, query: $q) { nodes { name returns(first: 10) { nodes { id } } } } }`, { q: `name:#${n}` });
      return d.orders.nodes.filter((o) => num(o.name) === String(n)).flatMap((o) => o.returns.nodes.map((r) => r.id));
    },
    fetchReturn: (id) => fetchReturn(gql, id),
    /** order-autocancel's own read-only facts + verdict, plus labels Shopify knows by tracking number that gather missed. */
    gather: async (ret, { asRequested = false } = {}) => {
      const deps = { gql, ssV1: (m, p, b) => ss.v1Request(m, p, b), ssV2: (m, p) => ss.v2Request(m, p), pickupRunner: pr, branches, erpBackend: process.env.ERP_BACKEND || null,
        get erp() { return require('./automayt-erp'); }, get am() { return require('./automayt'); } };
      const facts = await ac.gather({ orderNumbers: [num(ret.order.name)], sender: ret.order.email }, deps);
      const known = new Set(((facts.shipstation && facts.shipstation.labels) || []).map((l) => String(l.trackingNumber || '')));
      facts.extraLabels = [];
      for (const fl of (facts.order && facts.order.fulfillments) || []) for (const t of fl.tracking || []) {
        if (known.has(String(t))) continue;
        try {
          const r = await ss.v2Request('GET', `/v2/labels?tracking_number=${encodeURIComponent(t)}`);
          const lab = ((JSON.parse(r.body).labels) || []).find((x) => x.status !== 'voided');
          if (!lab) continue;
          const tr = JSON.parse((await ss.v2Request('GET', `/v2/labels/${lab.label_id}/track`)).body);
          facts.extraLabels.push({ shipmentId: lab.label_id, trackingNumber: t, voided: false, warehouseId: null, trackStatus: tr.status_code || null, unmoved: ac.labelUnmoved(tr),
            events: (tr.events || []).map((e) => `${e.status_code || ''} ${e.description || ''}`.trim()).slice(0, 6) });
        } catch (e) { facts.extraLabels.push({ shipmentId: t, trackingNumber: t, trackError: e.message }); }
      }
      const cancel = ac.evaluate(facts, asRequested ? { ignoreCancelState: true } : {});
      return { facts, cancel: { eligible: cancel.eligible, holds: cancel.holds, summary: cancel.summary } };
    },
    approve: async (ret) => userErr((await gql(`mutation($id: ID!) { returnApproveRequest(input: { id: $id }) { return { status } userErrors { field message } } }`, { id: ret.id })).returnApproveRequest, 'returnApproveRequest'),
    decline: async (ret, note) => userErr((await gql(`mutation($i: ReturnDeclineRequestInput!) { returnDeclineRequest(input: $i) { return { status } userErrors { field message } } }`,
      { i: { id: ret.id, declineReason: 'OTHER', declineNote: note, notifyCustomer: false } })).returnDeclineRequest, 'returnDeclineRequest'),
    suggested: (ret) => cr.suggested(gql, { id: ret.id, name: ret.name, lines: ret.lines }),
    refund: (ret, amount, parentId) => cr.refundOnReturn(gql, { id: ret.id, lines: ret.lines }, amount, parentId),
    close: (ret) => cr.closeReturn(gql, { id: ret.id }),
    /** scripts/ops/order-autocancel.js --commit (re-checks first; its own journal makes a re-run safe). */
    autocancel: async (ret) => {
      let line;
      try {
        line = await child([path.join(ROOT, 'scripts', 'ops', 'order-autocancel.js'), '--email', ret.order.email, '--order', num(ret.order.name), '--commit',
          '--note', `Shopify return request ${ret.name} on an order with no carrier scan`, '--requested-at', ret.createdAt], { timeout: 300000 });
      } catch (e) { line = e.stdout || ''; if (!line) throw e; }
      const j = JSON.parse(String(line).trim().split('\n').pop() || '{}');
      const committed = !!(j.committed && j.result && j.result.ok);
      const refund = (j.plan || []).find((s) => s.type === 'refund');
      return { committed, refundAmount: refund ? Number(refund.amount) : null, refundId: j.result && j.result.refundId,
        detail: j.error || (j.holds && j.holds.length ? j.holds.join('; ') : j.result && j.result.failed ? `${j.result.failed.key}: ${j.result.failed.error}` : 'not committed') };
    },
    /** hello@ through the yourfloors-cs Graph login, in a child process so its env never loads into server.js. */
    sendCustomer: async ({ to, subject, text }) => {
      if (!to) throw Object.assign(new Error('no customer email on the order'), { hold: true });
      if (/—|–/.test(text)) throw Object.assign(new Error('customer email has a dash we never send'), { hold: true });
      const yf = process.env.YF_CS_DIR || '/Users/fred/yourfloors-cs';
      const code = `require('./lib/env'); require('./lib/graph-mail').sendReply(JSON.parse(process.env.SR_MAIL)).then(() => console.log('sent')).catch((e) => { console.error(e.message); process.exit(1); });`;
      await child(['-e', code], { cwd: yf, env: { ...process.env, CS_GRAPH_STATE: 'data/graph-state-desk.json', SR_MAIL: JSON.stringify({ to, subject, text }) }, timeout: 60000 });
    },
    sendMac: ({ subject, text }) => require('./emailer').sendEmail({ to: MAC(), subject, text }),
    log: (o) => require('./audit').log(o),
  };
}

module.exports = { STATE_PATH, live, policy, loadState, saveState, estimate, shippedState, shippingBranch, decide, shapeReturn, requestedIds, fetchReturn,
  returnlessText, mailbackText, cancelText, macHoldText, run, createIo, HOLD_REASON };
