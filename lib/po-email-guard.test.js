const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('./po-email-guard');

test('needsPo: Prosol branches and drop-ship vendors, never Sechelt or an unknown warehouse', () => {
  assert.equal(g.needsPo({ code: 'WCON' }), true);
  assert.equal(g.needsPo({ code: 'TRLC', non_prosol: true, drop_ship: true }), true);
  assert.equal(g.needsPo({ code: 'SECH', non_prosol: true }), false);
  assert.equal(g.needsPo(undefined), false);
});

test('lookupPos: takes the live PO, skips a cancelled one, and passes an error up', async () => {
  const check = async () => new Map([
    ['A', [{ id: '1', number: 'PO-1', status: 'cancelled' }, { id: '2', number: 'PO-2', status: 'confirmed' }]],
    ['B', [{ id: '3', number: 'PO-3', status: 'cancelled' }]],
  ]);
  assert.deepEqual(await g.lookupPos(['A', 'B', null], { check }), { A: { poNumber: 'PO-2', poId: '2' } });
  await assert.rejects(g.lookupPos(['A'], { check: async () => { throw new Error('503'); } }));
  assert.deepEqual(await g.lookupPos([null], { check: async () => { throw new Error('not called'); } }), {});
});

test('heldForPo: held today and not emailed since', () => {
  assert.deepEqual(g.heldForPo({ phases: { email: { waitingForPo: { 1: 'x', 2: 'x' }, byOrder: { 2: {} } } } }), ['1']);
  assert.deepEqual(g.heldForPo({ phases: { email: {} } }), []);
});

test('pendingPoBoxes: counts waiting boxes, closes the queue, and is 0 when tax lines are off', () => {
  let closed = 0;
  const open = () => ({ pending: () => [1, 2], close: () => { closed += 1; } });
  assert.equal(g.pendingPoBoxes({ enabled: () => true, open }), 2);
  assert.equal(closed, 1);
  assert.equal(g.pendingPoBoxes({ enabled: () => false, open }), 0);
});
