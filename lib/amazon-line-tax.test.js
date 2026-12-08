const test = require('node:test');
const assert = require('node:assert/strict');
const { fbmTaxPlan, materialTaxes, shipmentItemTax, taxCode } = require('./amazon-line-tax');

const part = (breakdownType, currencyAmount, breakdowns) => ({
  breakdownType, breakdownAmount: { currencyCode: 'CAD', currencyAmount }, ...(breakdowns && { breakdowns }),
});
const finance = { breakdowns: [
  part('ProductCharges', 206.80),
  part('Tax', 10.74, [
    part('OurPriceTax', 24.82), part('MarketplaceFacilitatorTax-Principal', -14.48),
    part('ShippingTax', 0.96), part('MarketplaceFacilitatorTax-Shipping', -0.56),
  ]),
  part('AmazonFees', -12, [part('Tax', -2)]),
] };

test('Amazon item and delivery tax retain GST/HST after signed withholding and rebates', () => {
  assert.deepEqual(shipmentItemTax(finance), { material: 1034, delivery: 40 });
  const adjustment = part('PromoRebates', -2, [part('ShippingDiscount', -1.90), part('ShippingDiscountTax', -0.10)]);
  assert.deepEqual(shipmentItemTax({ breakdowns: [...finance.breakdowns, adjustment] }), { material: 1034, delivery: 30 });
  assert.deepEqual(shipmentItemTax({ breakdowns: [part('ProductCharges', 0)] }), { material: 0, delivery: 0 });
  assert.throws(() => shipmentItemTax({}), /no financial breakdown/);
  assert.throws(() => taxCode(null, 1034), /confirmed Canadian province/);
});

test('FBM tax waits for full source quantities and allocates a split across boxes and bundle components', () => {
  const v0 = [{ OrderItemId: 'i1', ASIN: 'B1', SellerSKU: 'S1', QuantityShipped: 3, QuantityOrdered: 3 }];
  const transaction = {
    transactionType: 'Shipment',
    transactionStatus: 'DEFERRED',
    transactionId: 'x',
    marketplaceDetails: { marketplaceId: 'A2EUQ1WTGCTBG2' },
    items: [{
      ...finance,
      relatedIdentifiers: [{ itemRelatedIdentifierName: 'ORDER_ADJUSTMENT_ITEM_ID', itemRelatedIdentifierValue: 'i1' }],
      contexts: [{ contextType: 'ProductContext', fulfillmentNetwork: 'MFN', quantityShipped: 3 }],
    }],
  };
  const first = { trackingNumber: 'T1', shipDate: '2026-12-03', orderShipping: 7.99, items: [{ sku: 'B1', quantity: 1 }] };
  const second = { trackingNumber: 'T2', shipDate: '2026-12-04', orderShipping: 7.99, items: [{ sku: 'S1', quantity: 2 }] };
  assert.throws(() => fbmTaxPlan(v0, [], [first, second], 'Ontario'), /Waiting for complete/);
  assert.throws(() => fbmTaxPlan(v0, [transaction], [first], 'Ontario'), /boxes do not match/);
  const plans = fbmTaxPlan(v0, [transaction, transaction], [second, first], 'Ontario');
  assert.deepEqual(plans, {
    T1: { code: 'HST', items: [345], shipping: 40 },
    T2: { code: 'HST', items: [689], shipping: null },
  });
  const components = [{ itemIdx: 0, lineRef: 'c1', salePrice: '30', quantity: 2 }, { itemIdx: 0, lineRef: 'c2', salePrice: '40', quantity: 1 }];
  assert.deepEqual([...materialTaxes(first.items, components, 'HST', plans.T1.items)], [
    ['c1', [{ code: 'HST', amount: '2.07' }]], ['c2', [{ code: 'HST', amount: '1.38' }]],
  ]);
  assert.throws(() => materialTaxes(first.items, [], 'HST', plans.T1.items), /did not resolve/);
});
