'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { validateMapping } = require('./mapping-guard');

test('Amazon "underlayment" title matches Automayt "membrane" description (DITRA-XL, 701-5478953)', () => {
  const v = validateMapping(
    'Schluter-Ditra XL 5/16" Underlayment 175square feet Roll',
    'Schluter - DITRA-XL UNCOUPLING MEMBRANE 3\'3" X 53\'3" = 175 SF');
  assert.strictEqual(v.ok, true, v.reason);
});

test('still halts a genuinely different product', () => {
  const v = validateMapping(
    'Schluter-Ditra XL 5/16" Underlayment 175square feet Roll',
    'Schluter - KERDI-DRAIN ABS HORIZ OUTLET');
  assert.strictEqual(v.ok, false);
});

test('joined vs split product word matches (#1488 NanoScrub)', () => {
  const r = validateMapping('AQUA MIX® Nano Scrub - Quart (946ml)', 'Aqua Mix - Floor Cleaner NanoScrub 946 ml');
  assert.equal(r.ok, true, r.reason);
  const back = validateMapping('Aqua Mix - Floor Cleaner NanoScrub 946 ml', 'AQUA MIX® Nano Scrub - Quart (946ml)');
  assert.equal(back.ok, true, back.reason);
});

test('different products still HALT next to a joined word', () => {
  assert.equal(validateMapping('AQUA MIX® Nano Scrub - Quart (946ml)', 'Aqua Mix Grout Haze Remover 1 Quart (946ml)').ok, false);
  assert.equal(validateMapping('Aqua Mix Nano Sealer - Quart (946ml)', 'Aqua Mix - Floor Cleaner NanoScrub 946 ml').ok, false);
});
