/**
 * The Shopify writes the pickup runner needs (lib/pickup-runner.js io). Kept small and separate so the runner stays
 * pure and testable.
 *
 *   fulfill(gql, fulfillmentOrderIds)   mark picked-up orders fulfilled, no Shopify email (we send our own thanks)
 *   markReady(gql, fulfillmentOrderIds) mark a native local-pickup fulfillment order ready for pickup. Shopify sends
 *                                       its own "Ready for pickup" email on this mutation (Admin API docs), so the
 *                                       runner sends no ready_for_pickup of its own for these orders
 *   reportReady(gql, fulfillmentOrderIds, note)
 *                                       plan B pickup-checkout orders (lib/pickup-checkout.js): their fulfillment
 *                                       order is SHIPPING, so Shopify's ready-for-pickup can't be used; this moves it
 *                                       to IN_PROGRESS with the note (fulfillmentOrderReportProgress). No Shopify email
 *   moveToCounter(gql, fulfillmentOrderIds, locationId)
 *                                       plan B: assign the fulfillment order to the counter's Shopify location (what a
 *                                       native pickup has). Best effort: a location that doesn't stock an item is
 *                                       reported back, not thrown, so the runner doesn't retry it forever
 *   refundTrims(gql, order, lines)      refund just the trim lines (Mac 2026-10-02 "2. yes ok"): Shopify's own
 *                                       suggestedRefund works out the amount and tax, then refundCreate on the
 *                                       original payment, no restock, no Shopify email (we send trims_refunded).
 *                                       The order stays open (never cancel a paid order).
 *   branchStock(client, lines, code, branches)
 *                                       live Prosol stock for each line at every location, { CODE: { prosolSku: qty } }
 *                                       (CODE from the branch table's map_key, other locations LOC<id>); the pickup
 *                                       branch is always present, 0 when Prosol lists no stock there
 *   ensurePo(orderName, ssf, sf)        our Salesforce SO + Prosol PO for a counter pickup, made the same way the
 *                                       pipeline's SO reconcile makes them; if the SO already exists, its PO
 *   branchReplies(graph, orderName, rec)
 *                                       hello@ mail about a counter pickup since its PO went (Graph search on the PO
 *                                       number, all folders), for branch-pickup.js readBranchReply; rec.top raises
 *                                       the 25-per-term cap; each message carries `to` (addresses)
 */

'use strict';

async function fulfill(gql, ids) {
  if (!ids || !ids.length) throw new Error('fulfill: no open fulfillment orders');
  const r = await gql(`mutation($f: FulfillmentInput!) { fulfillmentCreate(fulfillment: $f) { fulfillment { id status } userErrors { field message } } }`,
    { f: { notifyCustomer: false, lineItemsByFulfillmentOrder: ids.map((fulfillmentOrderId) => ({ fulfillmentOrderId })) } });
  const d = r.data.fulfillmentCreate;
  if (d.userErrors.length) throw new Error(`fulfillmentCreate: ${JSON.stringify(d.userErrors)}`);
  return d.fulfillment;
}

async function markReady(gql, ids) {
  if (!ids || !ids.length) throw new Error('markReady: no open pickup fulfillment orders');
  const r = await gql(`mutation($i: FulfillmentOrderLineItemsPreparedForPickupInput!) { fulfillmentOrderLineItemsPreparedForPickup(input: $i) { userErrors { field message } } }`,
    { i: { lineItemsByFulfillmentOrder: ids.map((fulfillmentOrderId) => ({ fulfillmentOrderId })) } });
  const d = r.data.fulfillmentOrderLineItemsPreparedForPickup;
  if (d.userErrors.length) throw new Error(`fulfillmentOrderLineItemsPreparedForPickup: ${JSON.stringify(d.userErrors)}`);
  return true;
}

async function reportReady(gql, ids, note) {
  if (!ids || !ids.length) throw new Error('reportReady: no open fulfillment orders');
  for (const id of ids) {
    const r = await gql(`mutation($id: ID!, $p: FulfillmentOrderReportProgressInput) { fulfillmentOrderReportProgress(id: $id, progressReport: $p) { fulfillmentOrder { id status } userErrors { field message } } }`,
      { id, p: { reasonNotes: String(note || 'Ready for pickup').slice(0, 250) } });
    const d = r.data.fulfillmentOrderReportProgress;
    if (d.userErrors.length) throw new Error(`fulfillmentOrderReportProgress: ${JSON.stringify(d.userErrors)}`);
  }
  return true;
}

async function moveToCounter(gql, ids, locationId) {
  const out = [];
  for (const id of ids || []) {
    const r = await gql(`mutation($id: ID!, $loc: ID!) { fulfillmentOrderMove(id: $id, newLocationId: $loc) { movedFulfillmentOrder { id assignedLocation { location { id } } } userErrors { field message } } }`, { id, loc: locationId });
    const d = r.data.fulfillmentOrderMove;
    out.push(d.userErrors.length ? { id, moved: false, errors: d.userErrors } : { id, moved: true, to: d.movedFulfillmentOrder && d.movedFulfillmentOrder.id });
  }
  return out;
}

async function refundTrims(gql, order, lines) {
  if (!lines || !lines.length) throw new Error('refundTrims: no lines');
  const refundLineItems = lines.map((l) => ({ lineItemId: l.lineItemId, quantity: l.quantity, restockType: 'NO_RESTOCK' }));
  const s = await gql(`query($id: ID!, $li: [RefundLineItemInput!]) { order(id: $id) { suggestedRefund(refundLineItems: $li, suggestFullRefund: false) {
    amountSet { shopMoney { amount currencyCode } }
    suggestedTransactions { gateway kind amountSet { shopMoney { amount } } parentTransaction { id } } } } }`, { id: order.id, li: refundLineItems });
  const sr = s.data.order.suggestedRefund;
  const amount = Number(sr.amountSet.shopMoney.amount);
  if (!(amount > 0)) throw new Error(`refundTrims: Shopify suggests ${amount} for ${order.name}`);
  const transactions = sr.suggestedTransactions.filter((t) => t.parentTransaction).map((t) => ({
    orderId: order.id, parentId: t.parentTransaction.id, amount: t.amountSet.shopMoney.amount, gateway: t.gateway, kind: 'REFUND',
  }));
  if (!transactions.length) throw new Error(`refundTrims: no refundable payment on ${order.name}`);
  const r = await gql(`mutation($i: RefundInput!) { refundCreate(input: $i) { refund { id totalRefundedSet { shopMoney { amount } } } userErrors { field message } } }`,
    { i: { orderId: order.id, notify: false, note: 'Full-length trims: pickup only (pickup runner)', refundLineItems, transactions } });
  const d = r.data.refundCreate;
  if (d.userErrors.length) throw new Error(`refundCreate: ${JSON.stringify(d.userErrors)}`);
  // A Shopify Payments refund is PENDING at first and its totalRefundedSet reads 0 until it settles, so report what was
  // sent (#1412's note told the buyer "$0.00", 2026-10-13).
  return { id: d.refund.id, amount: Math.round(transactions.reduce((a, t) => a + Number(t.amount), 0) * 100) / 100 };
}

async function branchStock(client, lines, code, branches) {
  const byId = new Map((branches || []).filter((b) => b.map_key).map((b) => [String(b.map_key), b.map_code || b.code]));
  const out = { [code]: {} };
  const seen = new Set();
  for (const l of lines) {
    if (seen.has(l.prosolSku)) continue;
    seen.add(l.prosolSku);
    let inv = await client.checkInventory(l.apiSku || l.prosolSku);
    if (!inv && l.apiSku && l.prosolSku !== l.apiSku) inv = await client.checkInventory(l.prosolSku);
    if (!inv) throw new Error(`Prosol stock lookup failed for ${l.apiSku || l.prosolSku}`);
    out[code][l.prosolSku] = 0;
    for (const [id, v] of Object.entries(inv.locationStock || {})) {
      const c = byId.get(String(id)) || `LOC${id}`;
      out[c] = out[c] || {};
      out[c][l.prosolSku] = Number(v.quantity) || 0;
    }
  }
  return out;
}

async function ensurePo(orderName, ssf, sf, erpBackend = null) {
  if (require('./erp-mode').automaytOnly()) return ensurePoAutomayt(orderName, ssf, erpBackend || require('./erp-backend'));
  const r = await ssf.createShopifySoPo({ shopifyOrder: await ssf.fetchShopifyOrder(orderName) });
  if (r.poNumber) return r.poNumber;
  const errs = (r.errors || []).map((e) => e.error || String(e));
  if (!r.skipped) throw new Error(`SO/PO for ${orderName}: ${errs.join('; ') || r.poSkipReason || 'no PO made'}`);
  const so = String((r.existingCandidates || [])[0] || '').match(/SO-\d+/);
  if (!so) throw new Error(`SO for ${orderName} exists (${r.skipReason}) but its number isn't known`);
  const conn = await sf.connect();
  const rows = await sf.query(conn, `SELECT PBSI__Purchase_Order__r.Name FROM PBSI__PBSI_Purchase_Order_Line__c WHERE PBSI__Sales_Order__r.Name = '${so[0]}' LIMIT 5`);
  const po = rows.map((x) => x.PBSI__Purchase_Order__r && x.PBSI__Purchase_Order__r.Name).find(Boolean);
  if (!po) throw new Error(`${so[0]} exists for ${orderName} but has no Prosol PO`);
  return po;
}

// ERP_BACKEND=automayt: the SO + Prosol PO go through the switch (Automayt), never Salesforce.
// When the SO already exists, Automayt's result lists its PO numbers first in existingCandidates.
async function ensurePoAutomayt(orderName, ssf, erpBackend) {
  const r = await erpBackend.createShopifySoPo({ shopifyOrder: await ssf.fetchShopifyOrder(orderName) });
  if (r.poNumber) return r.poNumber;
  const errs = (r.errors || []).map((e) => e.error || String(e));
  if (!r.skipped) throw new Error(`SO/PO for ${orderName}: ${errs.join('; ') || r.poSkipReason || 'no PO made'}`);
  const po = (r.existingCandidates || []).map(String).find((x) => /^PO-\d+$/.test(x));
  if (!po) throw new Error(`SO for ${orderName} exists in Automayt (${r.skipReason}) but has no Prosol PO`);
  return po;
}

// Searches by the PO (the branch's thread) and by the order number (the customer's replies to our pickup emails
// carry only "#1445", never the PO: Mac 2026-11-09).
async function branchReplies(graph, orderName, rec) {
  const terms = [...new Set([rec.poNumber, String(orderName).replace(/\D/g, '')].filter(Boolean))];
  const seen = new Set();
  const all = [];
  for (const t of terms) {
    const q = encodeURIComponent(`"${t}"`);
    const r = await (await graph.graphFetch(`/me/messages?$search=${q}&$top=${rec.top || 25}&$select=id,subject,from,toRecipients,receivedDateTime,body`,
      { headers: { Prefer: 'outlook.body-content-type="text"' } })).json();
    for (const m of r.value || []) if (!seen.has(m.id)) { seen.add(m.id); all.push(m); }
  }
  return all
    .filter((m) => !rec.poSentAt || m.receivedDateTime >= rec.poSentAt)
    .map((m) => ({ id: m.id, from: (m.from && m.from.emailAddress && m.from.emailAddress.address) || '', to: (m.toRecipients || []).map((t) => (t.emailAddress && t.emailAddress.address) || '').filter(Boolean),
      subject: m.subject || '', receivedAt: m.receivedDateTime, text: graph.bodyText(m.body) }));
}

module.exports = { fulfill, markReady, reportReady, moveToCounter, refundTrims, branchStock, ensurePo, branchReplies };
