/**
 * Plan B pickup on yourfloors.ca (yourfloors.ca campaigns/2026-12-10x/conversion/pickup-b/PLAN-B.md): pickup is taken
 * out of the main checkout; the cart's "Pick up instead" button turns the cart into a Shopify draft order (endpoint
 * ~/daddy-dev/yf-pickup) and the shopper pays its invoice checkout. The paid order arrives with:
 *   tag pickup-checkout, a $0 shipping line "Pickup at <Vaughan trade counter>", custom attributes
 *   pickup_location=<branch code> (WCON), pickup_location_id=<Shopify location id of the counter>, pickup_counter=<name>.
 * The Admin API can't give a draft order a real PICK_UP delivery method (DraftOrderInput has only shippingLine, and
 * draftOrderCalculate offers only shipping rates; checked 2026-12-04 on 2026-10, 2027-01 and unstable), so its
 * fulfillment order is SHIPPING. Without this flag such an order is already a pickup here (the "Pickup" shipping line
 * marker and the pickup_location attribute: no courier label, PO to the branch, the ask-on-thread flow, our own Ready
 * email). With PICKUP_CHECKOUT_B=1 it also gets what Shopify gives a native pickup:
 *   - the tag alone keeps it out of the label path, even if the shipping line were renamed (local-fulfillment.js)
 *   - its fulfillment order moves to the counter's Shopify location when the PO goes out (stock and the admin match)
 *   - "ready" shows in Shopify: the fulfillment order goes IN_PROGRESS with the note "Ready for pickup at ..."
 *     (fulfillmentOrderReportProgress); Shopify sends no email for that, so our own Ready email still goes
 *   - a Coast pickup (Sechelt warehouse, Powell River showroom) is shelf stock like a native one: the endpoint only
 *     takes it when the pickup location has it in stock
 * Flag OFF by default (Mac 2026-12-04: "build B 1. but don't set it live yet").
 *
 * Mixed orders (Mac 2026-12-21: "i agree to not ask ppl to split a cart"): a cart holding full-length trims plus items
 * that can't be picked up becomes ONE draft, ONE payment:
 *   tags pickup-checkout + pickup-checkout-mixed; attributes pickup_lines_location=<branch code>,
 *   pickup_lines_location_id, pickup_lines_counter, pickup_lines ("J60BW x 2"). No pickup_location attribute and no
 *   "Pickup" shipping line: those would make the whole order a pickup here.
 *   the trims are custom lines: requiresShipping false, the variant SKU, line properties "Pick up at" (shown) and
 *   _pickup_location / _variant_id (hidden). Shopify gives them their own fulfillment order, delivery method NONE, and
 *   ShipStation never imports that one (#1298, a NONE-only order, is not in ShipStation; checked 2026-12-21).
 *   every other line is a normal variant line on a SHIPPING fulfillment order with the rate the buyer chose.
 * With the flag on: the shipped part is an ordinary order for the label path (local-fulfillment.js), and the pickup
 * runner runs the counter flow on the trims alone (pickupPart). With the flag off such an order is held from the label
 * path (SHIPPING + NONE is an unknown mix there) and the runner ignores it: nothing ships wrong, Mac sees the hold.
 * Books: one SO and one Prosol PO per Shopify order, as today. Whichever path makes it first puts every Prosol line on
 * it (trims and shipped items); the branch email and the courier vendor email both quote that PO.
 */

'use strict';

const TAG = 'pickup-checkout';
const MIXED_TAG = 'pickup-checkout-mixed';
const PART = 'pickup_lines';
const on = () => process.env.PICKUP_CHECKOUT_B === '1';
const tagsOf = (order) => (Array.isArray(order.tags) ? order.tags : String(order.tags || '').split(',')).map((t) => String(t).trim().toLowerCase());
/** Order attributes in either shape: GraphQL customAttributes [{ key, value }] or REST note_attributes [{ name, value }]. */
function attr(order, key) {
  const list = [...(Array.isArray(order.customAttributes) ? order.customAttributes : []), ...(Array.isArray(order.noteAttributes) ? order.noteAttributes : []),
    ...(Array.isArray(order.note_attributes) ? order.note_attributes : [])];
  const a = list.find((x) => String(x.key || x.name || '').trim().toLowerCase() === key);
  return a ? String(a.value || '').trim() : '';
}
/** Trims picked up, the rest shipped. */
const isMixed = (order) => tagsOf(order).includes(MIXED_TAG) || !!attr(order, 'pickup_lines_location');
/** The whole cart picked up (the 2026-12-04 plan B order). A mixed order is not one. */
const isPickupCheckout = (order) => tagsOf(order).includes(TAG) && !isMixed(order);

/** The counter's Shopify location gid from the pickup_location_id attribute, or null. */
function counterLocationId(order) {
  const attrs = Array.isArray(order.customAttributes) ? order.customAttributes : [];
  const a = attrs.find((x) => String(x.key || '').toLowerCase() === 'pickup_location_id');
  const id = a && String(a.value || '').trim().replace(/^gid:\/\/shopify\/Location\//, '');
  return id && /^\d+$/.test(id) ? `gid://shopify/Location/${id}` : null;
}

/** A mixed order's pickup line: needs no shipping and is marked for a counter. line.attrs or line.customAttributes. */
function isPickupLine(line) {
  if (!line || line.requiresShipping !== false) return false;
  const attrs = line.attrs || line.customAttributes || line.properties || [];
  return attrs.some((a) => String(a.key || a.name || '').trim().toLowerCase() === '_pickup_location' && String(a.value || '').trim());
}

/** Where a mixed order's trims are picked up: { code, locationId (gid), name }. */
function mixedCounter(order) {
  const id = attr(order, 'pickup_lines_location_id').replace(/^gid:\/\/shopify\/Location\//, '');
  return { code: attr(order, 'pickup_lines_location').toUpperCase(), locationId: /^\d+$/.test(id) ? `gid://shopify/Location/${id}` : null, name: attr(order, 'pickup_lines_counter') };
}

/**
 * The pickup part of a mixed order, for lib/pickup-runner.js (its normalize() shape): only the pickup lines, only the
 * fulfillment orders that hold nothing else, and the fulfilment status of those lines alone. The runner's counter
 * flow then runs on it exactly as on a whole pickup order, and never touches the part that ships.
 */
function pickupPart(order) {
  const lines = (order.lines || []).filter(isPickupLine);
  const ids = new Set(lines.map((l) => l.id));
  const fulfillmentOrders = (order.fulfillmentOrders || []).filter((f) => (f.lines || []).length > 0 && f.lines.every((x) => ids.has(x.lineItemId)));
  const live = lines.filter((l) => Number(l.current) > 0);
  const left = live.reduce((n, l) => n + Math.max(0, Number(l.unfulfilled) || 0), 0);
  const fulfillment = !live.length ? 'UNFULFILLED' : left === 0 ? 'FULFILLED' : left < live.reduce((n, l) => n + Number(l.current), 0) ? 'PARTIALLY_FULFILLED' : 'UNFULFILLED';
  return { ...order, lines, fulfillmentOrders, fulfillment, part: PART };
}

/**
 * The label path's SO/PO step (lib/pipeline.js phasePos) for a shipped Shopify order found its SO already made. For a
 * mixed order that is the normal case (the runner made it for the trims' branch email), and the SO's PO number is the
 * one this shipment's vendor email must quote (a drop-ship vendor won't ship without it). True when the PO number has
 * to be looked up from the SO. r: createShopifySoPo's result; order: fetchShopifyOrder's normalized order.
 */
function needsPoLookup(r, order, trackingNumber) {
  if (!on() || !trackingNumber || !r || !r.skipped || !order || !isMixed(order)) return false;
  return !String((r.existingCandidates || [])[0] || '').startsWith('PO-');
}

module.exports = { TAG, MIXED_TAG, PART, on, isPickupCheckout, isMixed, isPickupLine, mixedCounter, pickupPart, needsPoLookup, counterLocationId, attr };
