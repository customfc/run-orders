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
