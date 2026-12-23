'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { suggestedAction } = require('./stale-tracker');

test('Prosol branch label waits a day for packing, then books', () => {
  assert.strictEqual(suggestedAction('hanging', 'none', 0, 'BURN'), 'wait');
  assert.strictEqual(suggestedAction('hanging', 'none', 1, 'BURN'), 'wait');
  assert.strictEqual(suggestedAction('hanging', 'none', 2, 'BURN'), 'book');
  assert.strictEqual(suggestedAction('hanging', 'none', 2, 'WGRF'), 'wait');
});

test('drop-ship vendor label books a pickup the day it is bought', () => {
  assert.strictEqual(suggestedAction('hanging', 'none', 0, 'TRCV', { dropShip: true }), 'book');
  assert.strictEqual(suggestedAction('hanging', 'booked-future', 0, 'TRCV', { dropShip: true }), 'monitor');
  assert.strictEqual(suggestedAction('hanging', 'booked-past', 1, 'TRCV', { dropShip: true }), 'rebook');
  assert.strictEqual(suggestedAction('in-transit', 'none', 0, 'TRCV', { dropShip: true }), null);
});

test('Torlys depots are drop-ship in the location map, so their labels book a pickup the day they are bought', () => {
  const map = require('../scripts/shipstation/prosol-location-map.json');
  for (const [id, code] of [['torlys_cal', 'TRLC'], ['torlys_ont', 'TRLO']]) {
    const loc = map[id];
    assert.strictEqual(loc.code, code);
    assert.strictEqual(loc.drop_ship, true);
    assert.strictEqual(suggestedAction('hanging', 'none', 0, loc.code, { dropShip: loc.drop_ship === true }), 'book');
    // bookPickupForBucket builds the Purolator pickup address straight off these fields.
    assert.ok(loc.address && loc.postal_code && loc.contact_phone.length, `${id} has a pickup address and phone`);
  }
});
