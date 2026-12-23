const test = require('node:test');
const assert = require('node:assert');
const { carrierName, prosolFulfillmentLine, prosolLabelShipTo } = require('./emailer');

test('Purolator labels go out with Prosol\'s daily pickup, never "hold for our carrier"', () => {
  for (const code of ['purolator', 'purolator_ca', 'purolator_walleted']) {
    const line = prosolFulfillmentLine(code);
    assert.match(line, /daily Purolator pickup/);
    assert.doesNotMatch(line, /our carrier|we collect|do not ship/i);
    const slip = prosolLabelShipTo(code);
    assert.match(slip.street1, /daily Purolator pickup/);
    assert.doesNotMatch(`${slip.name} ${slip.street1}`, /our carrier|we collect/i);
  }
});

test('a drop-ship vendor (Treeco, Torlys) only packs: we book the pickup, Purolator included', () => {
  for (const code of ['purolator', 'purolator_walleted', 'ups']) {
    const line = prosolFulfillmentLine(code, { dropShip: true });
    assert.match(line, /hold the box for pickup; we book the (Purolator|UPS) pickup/);
    assert.doesNotMatch(line, /your daily|your branch/i);
    const slip = prosolLabelShipTo(code, { dropShip: true });
    assert.match(slip.street1, /label attached, we book the pickup/);
    assert.doesNotMatch(slip.street1, /daily/i);
  }
  assert.match(prosolFulfillmentLine('', { dropShip: true }), /carrier on the label/);
});

test('other carriers name the carrier we book', () => {
  assert.match(prosolFulfillmentLine('ups'), /UPS label.*we book the UPS pickup/);
  assert.match(prosolFulfillmentLine('canada post'), /Canada Post label/);
  assert.match(prosolFulfillmentLine(''), /carrier on the label/);
});

test('carrier names read cleanly', () => {
  assert.strictEqual(carrierName('purolator'), 'Purolator');
  assert.strictEqual(carrierName('ups_walleted'), 'UPS');
  assert.strictEqual(carrierName('canada_post'), 'Canada Post');
  assert.strictEqual(carrierName(''), '');
});
