'use strict';
/**
 * Return requests that arrive by email (Mac 2026-12-21, after #1486 Tony Tong). Tony emailed hello@ "I need to
 * return the tile cutter"; the desk's drafter answered with the Sechelt store's address, but the cutter shipped from
 * Prosol Downsview, and nothing watched the parcel for a refund. Shopify return requests and Amazon returns already
 * go back to the branch that shipped them; email was the one way in that didn't.
 *
 * Now an email return request becomes the same Shopify return a customer files in their account: this files a
 * REQUESTED return on the lines the desk names, with the published restocking fee, and shopify-returns' 30-minute
 * watcher takes it from there like every other request (nothing scanned = cancel; cheap = refund without a return;
 * worth getting back = mail it back to the Prosol branch that shipped it; anything else = Mac). counter-returns then
 * runs the mail-back to the refund (heads-up to Prosol's shared inbox, the customer's tracking, credit on the PO).
 *
 * The desk (yourfloors-cs lib/autoreturn.js) decides only whether the customer clearly wants to send something back
 * and which lines. Everything about the order is decided here.
 *
 *   look(gql, { email, orders })              read-only: the order, its returnable lines, holds
 *   preview(look, picks, { io, now })         read-only: what the watcher will decide (its own decide())
 *   file(gql, look, picks, { note })          the one write: returnRequest
 */

const sr = require('./shopify-returns');

const FEE_PCT = 10; // published policy, tools & accessories (yourfloors.ca refund policy). Flooring is 20% + pickup: held.
const FLOORING = /flooring|vinyl|laminate|hardwood|engineered|plank|pallet/i;
const LOOKBACK_DAYS = 120;
const r2 = (n) => Math.round((Number(n) + 1e-9) * 100) / 100;
const num = (name) => String(name || '').replace(/\D/g, '');
const lc = (s) => String(s || '').trim().toLowerCase();

const ORDER_FIELDS = `id name email createdAt cancelledAt displayFinancialStatus
  customer { firstName lastName } shippingAddress { firstName }
  refunds { id createdAt totalRefundedSet { shopMoney { amount } } }
  disputes { id status }
  returns(first: 10) { nodes { id name status } }
  lineItems(first: 50) { nodes { id currentQuantity } }`;

const RETURNABLE_Q = `query($id: ID!) { returnableFulfillments(orderId: $id, first: 10) { nodes {
  returnableFulfillmentLineItems(first: 50) { nodes { quantity fulfillmentLineItem { id
    lineItem { id sku name quantity refundableQuantity product { productType }
      discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } }
      taxLines { priceSet { shopMoney { amount } } } } } } } } } }`;

async function findOrders(gql, { email, orders = [] }) {
  if (orders.length) {
    const out = [];
    for (const n of orders) {
      const d = await gql(`query($q: String!) { orders(first: 5, query: $q) { nodes { ${ORDER_FIELDS} } } }`, { q: `name:#${n}` });
      out.push(...d.orders.nodes.filter((o) => num(o.name) === String(n)));
    }
    return out;
  }
  const d = await gql(`query($q: String!) { orders(first: 10, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { ${ORDER_FIELDS} } } }`,
    { q: `email:${email}` });
  const since = Date.now() - LOOKBACK_DAYS * 864e5;
  return d.orders.nodes.filter((o) => lc(o.email) === lc(email) && Date.parse(o.createdAt) >= since && !o.cancelledAt);
}

async function returnableLines(gql, orderId) {
  const d = await gql(RETURNABLE_Q, { id: orderId });
  const lines = [];
  for (const rf of d.returnableFulfillments.nodes) {
    for (const x of rf.returnableFulfillmentLineItems.nodes) {
      const li = x.fulfillmentLineItem.lineItem || {};
      if (!(x.quantity > 0)) continue;
      lines.push({
        fulfillmentLineItemId: x.fulfillmentLineItem.id, lineItemId: li.id, sku: li.sku || '', name: li.name || '', qty: x.quantity,
        lineQty: li.quantity || 0, refundableQty: li.refundableQuantity == null ? null : li.refundableQuantity,
        productType: (li.product && li.product.productType) || '',
        unitPrice: Number(li.discountedUnitPriceAfterAllDiscountsSet ? li.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount : 0),
        lineTax: (li.taxLines || []).reduce((s, t) => s + Number(t.priceSet.shopMoney.amount), 0),
      });
    }
  }
  return lines.map((l, i) => ({ i: i + 1, ...l }));
}

function shapeOrder(o) {
  return {
    id: o.id, name: o.name, email: o.email || '', createdAt: o.createdAt, cancelledAt: o.cancelledAt || null, financial: o.displayFinancialStatus,
    firstName: (o.customer && o.customer.firstName) || (o.shippingAddress && o.shippingAddress.firstName) || '', lastName: (o.customer && o.customer.lastName) || '',
    refunds: (o.refunds || []).map((x) => ({ id: x.id, createdAt: x.createdAt, amount: Number((x.totalRefundedSet && x.totalRefundedSet.shopMoney.amount) || 0) })),
    disputes: o.disputes || [], lineItems: ((o.lineItems && o.lineItems.nodes) || []).map((l) => ({ id: l.id, qty: l.currentQuantity })),
    returns: ((o.returns && o.returns.nodes) || []).map((r) => ({ id: r.id, name: r.name, status: r.status })),
  };
}

/**
 * The order the customer means and what on it can come back. -> { ok, order, lines, holds, existing }
 * ok = false when anything holds; the desk then leaves the ticket to Mac with the reason.
 */
async function look(gql, { email, orders = [] }) {
  const holds = [];
  if (!email) return { ok: false, holds: ['no sender email'] };
  const wanted = [...new Set(orders.map(num).filter(Boolean))];
  if (wanted.length > 1) return { ok: false, holds: [`the customer names more than one order (${wanted.map((n) => `#${n}`).join(', ')})`] };
  let found = await findOrders(gql, { email, orders: wanted });
  if (!found.length) return { ok: false, holds: [wanted.length ? `no order #${wanted[0]}` : `no order for ${email} in the last ${LOOKBACK_DAYS} days`] };
  if (!wanted.length) {
    const withLines = [];
    for (const o of found) if ((await returnableLines(gql, o.id)).length) withLines.push(o);
    if (withLines.length !== 1) return { ok: false, holds: [withLines.length ? `no order number given and ${email} has ${withLines.length} recent shipped orders (${withLines.map((o) => o.name).join(', ')})` : `no order number given and nothing shipped to ${email} can be returned`] };
    found = withLines;
  }
  const order = shapeOrder(found[0]);
  if (lc(order.email) !== lc(email)) holds.push(`the email came from ${email}, not the order's email`);
  if (order.cancelledAt) holds.push(`${order.name} was cancelled ${String(order.cancelledAt).slice(0, 10)}`);
  if (order.financial === 'REFUNDED') holds.push(`${order.name} is already refunded`);
  const existing = order.returns.find((r) => ['REQUESTED', 'OPEN'].includes(r.status)) || null;
  if (existing) holds.push(`return ${existing.name} is already ${existing.status === 'OPEN' ? 'approved' : 'requested'} on ${order.name}: the return watcher has it`);
  const lines = await returnableLines(gql, order.id);
  if (!lines.length) holds.push(`nothing on ${order.name} can be returned yet (not shipped, or already returned)`);
  const floor = lines.find((l) => FLOORING.test(l.productType));
  if (floor) holds.push(`${floor.name} is flooring: 20% restocking and we arrange the pickup, so Mac decides`);
  return { ok: !holds.length, order, lines, holds, existing };
}

/** "fliId:qty,..." or [{ line: i, quantity }] -> [{ ...line, qty }]; throws on anything that isn't returnable. */
function pickLines(lines, picks) {
  const list = typeof picks === 'string'
    ? picks.split(',').filter(Boolean).map((p) => { const [id, q] = p.split(':'); return { id: id.trim(), quantity: Number(q) }; })
    : picks;
  if (!list.length) throw new Error('no lines picked');
  return list.map((p) => {
    const l = p.id ? lines.find((x) => x.fulfillmentLineItemId === p.id || x.fulfillmentLineItemId.endsWith(`/${p.id}`)) : lines.find((x) => x.i === Number(p.line));
    if (!l) throw new Error(`line ${p.id || p.line} is not returnable on this order`);
    const qty = Number(p.quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > l.qty) throw new Error(`${l.name}: ${p.quantity} asked, ${l.qty} returnable`);
    return { ...l, qty };
  });
}

/** The return as the watcher will see it once filed (shopify-returns shapeReturn's shape). */
function asRequested(order, picked, { note = '', now = new Date() } = {}) {
  return {
    id: 'not-filed-yet', name: `${order.name}-R?`, status: 'REQUESTED', createdAt: now.toISOString(),
    order: { ...order },
    lines: picked.map((l) => ({
      returnLineItemId: null, qty: l.qty, lineItemId: l.lineItemId, sku: l.sku, name: l.name, lineQty: l.lineQty,
      refundableQty: l.refundableQty, unitPrice: l.unitPrice, lineTax: l.lineTax,
      feePct: FEE_PCT, feeAmount: r2(l.unitPrice * l.qty * FEE_PCT / 100),
      reason: '', reasonHandle: '', reasonName: '', reasonNote: '', customerNote: note,
    })),
  };
}

/** What shopify-returns will do with it, using its own facts and decide(). Read-only. */
async function preview(lk, picks, { io, note = '', now = new Date(), state = sr.loadState() } = {}) {
  const picked = pickLines(lk.lines, picks);
  const ret = asRequested(lk.order, picked, { note, now });
  let ship, branch, cancel = null, pickupKind = null;
  try {
    const g = await io.gather(ret);
    cancel = g.cancel;
    ship = sr.shippedState(g.facts);
    branch = sr.shippingBranch(g.facts, io.branches, io.locMap);
    pickupKind = g.facts && g.facts.pickup && g.facts.pickup.kind ? g.facts.pickup.kind : null;
  } catch (e) { ship = { state: 'unknown', why: `order check failed: ${e.message}` }; branch = { error: 'not checked' }; }
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const d = sr.decide({ ret, ship, cancel, branch, pickupKind, spentTodayCents: (state.daily || {})[today] || 0, refundsThisRun: 0 }, sr.policy(), now);
  return {
    action: d.action, why: d.why, wanted: d.wanted || null,
    branch: branch && branch.branch ? { code: branch.branch.code, label: branch.branch.pickup_label } : null,
    quote: require('./counter-returns').refundAmount(ret.lines), // the figure the mail-back email quotes and counter-returns refunds
    items: picked.map((l) => ({ sku: l.sku, name: l.name, qty: l.qty })),
  };
}

/** The one write: a REQUESTED Shopify return, as if the customer had filed it in their account. */
async function file(gql, lk, picks, { note = '' } = {}) {
  const picked = pickLines(lk.lines, picks);
  const input = {
    orderId: lk.order.id,
    returnLineItems: picked.map((l) => ({
      fulfillmentLineItemId: l.fulfillmentLineItemId, quantity: l.qty, restockingFee: { percentage: FEE_PCT },
      ...(note ? { customerNote: String(note).slice(0, 300) } : {}),
    })),
  };
  const d = await gql(`mutation($input: ReturnRequestInput!) { returnRequest(input: $input) { return { id name status } userErrors { field message } } }`, { input });
  const x = d.returnRequest;
  if (x.userErrors && x.userErrors.length) throw new Error(`returnRequest: ${x.userErrors.map((e) => e.message).join('; ')}`);
  return { returnId: x.return.id, returnName: x.return.name, status: x.return.status, items: picked.map((l) => ({ sku: l.sku, name: l.name, qty: l.qty })) };
}

module.exports = { FEE_PCT, look, pickLines, asRequested, preview, file, _internal: { shapeOrder, returnableLines, findOrders } };
