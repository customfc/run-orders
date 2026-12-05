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
 */

'use strict';

const TAG = 'pickup-checkout';
const on = () => process.env.PICKUP_CHECKOUT_B === '1';
const tagsOf = (order) => (Array.isArray(order.tags) ? order.tags : String(order.tags || '').split(',')).map((t) => String(t).trim().toLowerCase());
const isPickupCheckout = (order) => tagsOf(order).includes(TAG);

/** The counter's Shopify location gid from the pickup_location_id attribute, or null. */
function counterLocationId(order) {
  const attrs = Array.isArray(order.customAttributes) ? order.customAttributes : [];
  const a = attrs.find((x) => String(x.key || '').toLowerCase() === 'pickup_location_id');
  const id = a && String(a.value || '').trim().replace(/^gid:\/\/shopify\/Location\//, '');
  return id && /^\d+$/.test(id) ? `gid://shopify/Location/${id}` : null;
}

module.exports = { TAG, on, isPickupCheckout, counterLocationId };
