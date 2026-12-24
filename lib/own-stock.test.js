'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { LOC, itemNumberFor, nameMismatch, excludeReason, ourStock, planVariant, haltReason } = require('./own-stock');

const v = (o = {}) => ({ sku: '11593', productStatus: 'ACTIVE', tracked: true, inventoryPolicy: 'DENY', ...o });
const item = (o = {}) => ({ active: true, not_for_sale: false, stocking_unit: 'each', ...o });

test('item number pads the YF SKU to six digits', () => {
  assert.strictEqual(itemNumberFor('11593'), 'PRD-011593');
  assert.strictEqual(itemNumberFor('1529'), 'PRD-001529');
  assert.strictEqual(itemNumberFor('KD-STR'), null);
});

test('scope: own-stock each item with no mapping is in', () => {
  assert.strictEqual(excludeReason({ variant: v(), item: item() }), null);
  assert.strictEqual(excludeReason({ variant: v(), item: item(), mapEntry: { route_to: 'CFC_SECHELT' } }), null);
});

test('scope: Prosol, vendor, HALT, area units, CONTINUE and Prosol-found are out', () => {
  assert.match(excludeReason({ variant: v(), item: item(), mapEntry: { api_sku: 'CPBPG0910N', prosol_sku: 'CPBPG0910N' } }), /elsewhere/);
  assert.match(excludeReason({ variant: v(), item: item(), mapEntry: { api_sku: 'NON_PROSOL', route_to: 'TORLYS' } }), /elsewhere/);
  assert.match(excludeReason({ variant: v(), item: item(), mapEntry: { api_sku: 'HALT_DISCONTINUED_X' } }), /elsewhere/);
  assert.match(excludeReason({ variant: v(), item: item({ stocking_unit: 'sqft' }) }), /area/);
  assert.match(excludeReason({ variant: v({ inventoryPolicy: 'CONTINUE' }), item: item() }), /CONTINUE/);
  assert.match(excludeReason({ variant: v(), item: item(), prosolFound: true }), /Prosol/);
  assert.match(excludeReason({ variant: v(), item: null }), /no Automayt/);
});

test('our stock: Sechelt warehouse + showroom, Powell River; Amazon and negatives ignored', () => {
  const s = ourStock([
    { name: 'Sechelt Warehouse', available: '3' }, { name: 'Sechelt Showroom', available: '2' },
    { name: 'Powell River', available: '-1' }, { name: 'Amazon Fulfillment', available: '9' },
  ]);
  assert.deepStrictEqual(s, { sechelt: 5, powell: 0 });
});

test('plan: sets main + pickup copies, zeroes the Calgary pool, subtracts committed, skips unstocked', () => {
  const levels = new Map([
    [LOC.sechelt, { available: 19, committed: 1 }], [LOC.secheltPickup, { available: 19, committed: 0 }],
    [LOC.calgaryPool, { available: 6, committed: 0 }],
  ]);
  const { writes, unstocked } = planVariant({ levels, stock: { sechelt: 6, powell: 2 } });
  assert.deepStrictEqual(writes, [
    { locationId: LOC.sechelt, from: 19, to: 5 },
    { locationId: LOC.secheltPickup, from: 19, to: 6 },
    { locationId: LOC.calgaryPool, from: 6, to: 0 },
  ]);
  assert.deepStrictEqual(unstocked, [LOC.powell]);
});

test('plan: no writes when Shopify already matches', () => {
  const levels = new Map([[LOC.sechelt, { available: 4, committed: 0 }], [LOC.calgaryPool, { available: 0, committed: 0 }]]);
  assert.deepStrictEqual(planVariant({ levels, stock: { sechelt: 4, powell: 0 } }).writes, []);
});

test('halt: stale inputs, missing stock, too many zeroes', () => {
  const ok = { inScope: 100, toZero: 3, maxZero: 25, itemsAgeH: 5, snapshotAgeH: 20, availMissing: 0 };
  assert.strictEqual(haltReason(ok), null);
  assert.match(haltReason({ ...ok, itemsAgeH: 80 }), /item list/);
  assert.match(haltReason({ ...ok, snapshotAgeH: 120 }), /counter-stock/);
  assert.match(haltReason({ ...ok, availMissing: 20 }), /no stock/);
  assert.match(haltReason({ ...ok, toZero: 30 }), /go to 0/);
});

test('names: same product passes, wrong item or wrong colour fails', () => {
  assert.strictEqual(nameMismatch('Polyblend®Plus Non-Sanded Grout (10lbs) - Greystone',
    { description: 'Custom Building Products · Polyblend Plus Non-Sanded Grout · Greystone · 10lb', color: 'Greystone' }), null);
  assert.strictEqual(nameMismatch('SpeedSet Mortar Mix (25lb)', { description: 'Custom Building Products · Speed Set Mortar Mix · Gray · 25lb' }), null);
  assert.match(nameMismatch('Versabond-LFT Fortified Medium Bed Mortar - Gray / 1', { description: 'Nora · Epoxy Stair Filler · Epoxy · Cartridge' }), /name differs/);
  assert.match(nameMismatch('Inlet Collection - Overlap Stair Nosing 94.5" (Bute)',
    { description: 'Custom Flooring Centres · Inlet Collection Overlap Stair Nosing · Toba · 94"', color: 'Toba' }), /colour differs/);
  assert.match(excludeReason({ variant: v({ name: 'Grout Float - 4" x 9"' }), item: item({ description: 'Mohawk · NuBroadLok Premium Adhesive · - · 4 gal' }) }), /name/);
});
