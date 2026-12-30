const test = require('node:test');
const assert = require('node:assert');
const { localTimeToUTC } = require('./shipstation-v2');

test('BC pickup windows are UTC-7 in winter and summer (no clock change)', () => {
  assert.equal(localTimeToUTC('2026-12-30', 11, 'BC'), '2026-12-30T18:00:00Z');
  assert.equal(localTimeToUTC('2026-12-30', 16, 'BC'), '2026-12-30T23:00:00Z');
  assert.equal(localTimeToUTC('2027-07-07', 11, 'BC'), '2027-07-07T18:00:00Z');
});

test('Ontario pickup windows still follow the clock change', () => {
  assert.equal(localTimeToUTC('2026-12-30', 11, 'ON'), '2026-12-30T16:00:00Z');
  assert.equal(localTimeToUTC('2027-07-07', 11, 'ON'), '2027-07-07T15:00:00Z');
});

test('Alberta (UTC-6) and Manitoba (UTC-5) hold one offset all year', () => {
  assert.equal(localTimeToUTC('2026-12-30', 11, 'AB'), '2026-12-30T17:00:00Z');
  assert.equal(localTimeToUTC('2027-07-07', 11, 'AB'), '2027-07-07T17:00:00Z');
  assert.equal(localTimeToUTC('2026-12-30', 11, 'MB'), '2026-12-30T16:00:00Z');
  assert.equal(localTimeToUTC('2027-07-07', 11, 'MB'), '2027-07-07T16:00:00Z');
});
