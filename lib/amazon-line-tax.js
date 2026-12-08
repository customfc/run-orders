// Amazon reports the buyer's tax and marketplace withholding as signed
// leaves. Only the retained product and delivery amounts belong on our SO.
const { AMAZON_CA, HST_PROVINCES, countsLikeDateRange, provinceCode } = require('./channel-tax');
const cents = (n) => Math.round(Number(n) * 100);

function relatedId(record, name) {
  const identifier = (record.relatedIdentifiers || []).find((r) =>
    (r.itemRelatedIdentifierName || r.relatedIdentifierName) === name
  );
  return identifier?.itemRelatedIdentifierValue || identifier?.relatedIdentifierValue || null;
}

function countedShipment(tx, channel) {
  const marketplace = tx.marketplaceDetails?.marketplaceId || tx.sellingPartnerMetadata?.marketplaceId;
  return tx.transactionType === 'Shipment' && countsLikeDateRange(tx)
    && (!marketplace || marketplace === AMAZON_CA)
    && (tx.items || []).some((i) => productContext(i)?.fulfillmentNetwork === channel);
}

function productContext(item) {
  return (item.contexts || []).find((c) => c.contextType === 'ProductContext');
}

function shipmentItemTax(item) {
  if (!Array.isArray(item.breakdowns) || !item.breakdowns.length) throw new Error('Amazon shipment item has no financial breakdown');
  const amounts = { material: 0, delivery: 0 };
  function read(parts, top) {
    for (const part of parts) {
      if (part.breakdowns?.length) {
        read(part.breakdowns, top);
        continue;
      }
      const name = part.breakdownType || '';
      if (top !== 'Tax' && !/Tax/i.test(name)) continue;
      const value = part.breakdownAmount?.currencyAmount;
      if (part.breakdownAmount?.currencyCode !== 'CAD' || value == null || !Number.isFinite(Number(value))) {
        throw new Error('Amazon shipment tax is missing a valid CAD amount');
      }
      if (Number(value) === 0) continue;
      if (!/Tax/i.test(name) || /GiftWrap/i.test(name)) throw new Error('Unsupported Amazon shipment tax component: ' + name);
      if (/Shipping/i.test(name)) amounts.delivery += cents(value);
      else amounts.material += cents(value);
    }
  }
  for (const part of item.breakdowns) {
    if (['Tax', 'PromoRebates'].includes(part.breakdownType)) read([part], part.breakdownType);
  }
  if (amounts.material < 0 || amounts.delivery < 0) throw new Error('Amazon shipment has negative retained tax');
  return amounts;
}

function taxCode(province, ...amounts) {
  const code = provinceCode(province);
  if (!code && amounts.some(Boolean)) throw new Error('Amazon shipment tax requires a confirmed Canadian province');
  return HST_PROVINCES.has(code) ? 'HST' : 'GST';
}

function charged(code, amount) {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Invalid Amazon line tax cents');
  return amount ? [{ code, amount: (amount / 100).toFixed(2) }] : [];
}

/** Deterministic cumulative rounding preserves the source amount to the cent. */
function allocateCents(amount, weights) {
  if (!weights.length || !weights.every((w) => Number.isFinite(w) && w > 0)) throw new Error('Cannot allocate Amazon tax without all component quantities');
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let used = 0;
  let previous = 0;
  return weights.map((weight) => {
    used += weight;
    const next = Math.round(amount * used / total);
    const share = next - previous;
    previous = next;
    return share;
  });
}

function materialTaxes(items, components, code, itemCents) {
  if (itemCents.length !== items.length) throw new Error('Amazon tax allocation does not match the shipment items');
  const byRef = new Map();
  for (const [i, amount] of itemCents.entries()) {
    if (!amount) continue;
    const lines = components.filter((line) => line.itemIdx === i);
    if (!lines.length) throw new Error('Taxed Amazon item did not resolve: ' + items[i].sku);
    const weights = lines.map((line) => Number(line.salePrice) * line.quantity);
    const shares = allocateCents(amount, weights.every((w) => w > 0) ? weights : lines.map(() => 1));
    lines.forEach((line, index) => byRef.set(line.lineRef, charged(code, shares[index])));
  }
  return byRef;
}

/** Build one frozen allocation across all original FBM boxes for this order. */
function fbmTaxPlan(orderItems, transactions, boxes, province) {
  const source = new Map(orderItems.filter((i) => Number(i.QuantityShipped) > 0).map((i) =>
    [i.OrderItemId, { item: i, qty: 0, tax: 0, boxes: [] }]
  ));
  if (!source.size || orderItems.some((i) => Number(i.QuantityShipped) !== Number(i.QuantityOrdered))) {
    throw new Error('Amazon original order has not fully shipped');
  }
  let shipping = 0;
  const seen = new Set();
  for (const tx of transactions.filter((t) => countedShipment(t, 'MFN'))) {
    const shipmentId = relatedId(tx, 'SHIPMENT_ID') || tx.transactionId;
    if (!shipmentId) throw new Error('Amazon finance event has no shipment identifier');
    if (seen.has(shipmentId)) continue;
    seen.add(shipmentId);
    for (const item of tx.items) {
      const ctx = productContext(item);
      if (ctx?.fulfillmentNetwork !== 'MFN') continue;
      const id = relatedId(item, 'ORDER_ITEM_ID') || relatedId(item, 'ORDER_ADJUSTMENT_ITEM_ID');
      const orderItem = source.get(id);
      const qty = Number(ctx.quantityShipped);
      if (!orderItem || !Number.isInteger(qty) || qty <= 0) throw new Error('Amazon finance item cannot be matched to a shipped order item');
      const amounts = shipmentItemTax(item);
      orderItem.qty += qty;
      orderItem.tax += amounts.material;
      shipping += amounts.delivery;
    }
  }
  for (const item of source.values()) {
    if (item.qty !== Number(item.item.QuantityShipped)) throw new Error('Waiting for complete Amazon shipment finance data');
  }

  const ordered = [...boxes].sort((a, b) => String(a.shipDate || '').localeCompare(String(b.shipDate || ''))
    || Number(a.shipmentId || 0) - Number(b.shipmentId || 0) || boxKey(a).localeCompare(boxKey(b)));
  const code = taxCode(province, shipping, ...[...source.values()].map((i) => i.tax));
  const plans = Object.fromEntries(ordered.map((box) => [boxKey(box), { code, items: box.items.map(() => 0), shipping: null }]));
  for (const box of ordered) {
    for (const [index, line] of box.items.entries()) {
      const exact = line.amazonOrderItemId && source.get(line.amazonOrderItemId);
      const sku = String(line.sku || '').toUpperCase();
      const matches = exact ? [exact] : [...source.values()].filter(({ item }) => sku
        && [item.SellerSKU, item.ASIN].some((s) => String(s || '').toUpperCase() === sku));
      if (matches.length !== 1 || !Number.isInteger(Number(line.quantity)) || Number(line.quantity) <= 0) {
        throw new Error('ShipStation item cannot be matched uniquely to an Amazon order item: ' + line.sku);
      }
      matches[0].boxes.push({ tracking: boxKey(box), index, qty: Number(line.quantity) });
    }
  }
  for (const item of source.values()) {
    if (item.boxes.reduce((sum, b) => sum + b.qty, 0) !== item.qty) {
      throw new Error('ShipStation boxes do not match the original Amazon shipment quantity');
    }
    const shares = allocateCents(item.tax, item.boxes.map((b) => b.qty));
    item.boxes.forEach((box, i) => { plans[box.tracking].items[box.index] = shares[i]; });
  }
  const first = ordered[0];
  if (shipping && !(Number(first.orderShipping) > 0)) throw new Error('Amazon charged shipping tax but the ShipStation order has no delivery charge');
  plans[boxKey(first)].shipping = shipping;
  return plans;
}

function boxKey(box) {
  return String(box.trackingNumber || box.shipmentId || box.orderNumber);
}

module.exports = {
  relatedId, productContext,
  shipmentItemTax, taxCode, charged, materialTaxes, fbmTaxPlan, boxKey,
};
