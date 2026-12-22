'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const oo = require('./amazon-optout');

const bounce = (order = '701-2471728-7543442', extra = {}) => ({
  from: { emailAddress: { address: 'auto-communication@amazon.com' } },
  subject: 'Your message to a buyer could not be delivered',
  bodyPreview: `We were unable to deliver the message you sent to Lori for order ${order} because the buyer has chosen to opt out of receiving unsolicited messages from sellers.`,
  ...extra,
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'optout-'));

test('optOutOrder: reads the order from Amazon opt-out bounces only', () => {
  assert.strictEqual(oo.optOutOrder(bounce()), '701-2471728-7543442');
  assert.strictEqual(oo.optOutOrder(bounce('702-1', { from: { emailAddress: { address: 'auto-communication@amazon.ca' } } })), null);
  assert.strictEqual(oo.optOutOrder(bounce(undefined, { from: { emailAddress: { address: 'donotreply@amazon.com' } } })), null);
  assert.strictEqual(oo.optOutOrder(bounce(undefined, { subject: 'Your e-mail to Lori' })), null);
  assert.strictEqual(oo.optOutOrder(bounce(undefined, { bodyPreview: 'We could not deliver it: mailbox full, order 701-2471728-7543442' })), null);
  assert.strictEqual(oo.optOutOrder({ from: { emailAddress: { address: 'x@marketplace.amazon.ca' } }, subject: 'could not be delivered' }), null);
});

test('noteOptOut: records the bounce once, dry run writes nothing', () => {
  const d = tmp();
  const file = path.join(d, 'optout.json');
  const kerdiFile = path.join(d, 'kerdi.json');
  assert.deepStrictEqual(oo.noteOptOut('701-1', '2026-12-01T18:40:58Z', { file, kerdiFile, live: false }), ['recorded']);
  assert.strictEqual(fs.existsSync(file), false);
  assert.deepStrictEqual(oo.noteOptOut('701-1', '2026-12-01T18:40:58Z', { file, kerdiFile }), ['recorded']);
  assert.deepStrictEqual(oo.noteOptOut('701-1', '2026-12-01T18:40:58Z', { file, kerdiFile }), []);
  assert.strictEqual(oo.bouncedAt('701-1', file), '2026-12-01T18:40:58Z');
  oo.noteOptOut('701-1', '2026-12-07T18:41:57Z', { file, kerdiFile });
  const o = oo.loadState(file).orders['701-1'];
  assert.deepStrictEqual(o, { firstAt: '2026-12-01T18:40:58Z', lastAt: '2026-12-07T18:41:57Z', count: 2 });
});

test('noteOptOut: fails a waiting Kerdi-Line ask so the order ships, leaves settled ones alone', () => {
  const d = tmp();
  const file = path.join(d, 'optout.json');
  const kerdiFile = path.join(d, 'kerdi.json');
  fs.writeFileSync(kerdiFile, JSON.stringify({ orders: {
    waiting: { askedAt: '2026-12-21T12:02:12Z' },
    replied: { askedAt: '2026-12-21T12:02:12Z', replyAt: '2026-12-21T13:00:00Z' },
    released: { askedAt: '2026-12-21T12:02:12Z', releasedAt: '2026-12-21T14:00:00Z' },
    later: { askedAt: '2026-12-22T09:00:00Z' },
  } }));
  const at = '2026-12-21T12:02:20Z';
  assert.deepStrictEqual(oo.noteOptOut('waiting', at, { file, kerdiFile }), ['recorded', 'kerdi']);
  for (const o of ['replied', 'released', 'later']) assert.deepStrictEqual(oo.noteOptOut(o, at, { file, kerdiFile }), ['recorded']);
  const ks = JSON.parse(fs.readFileSync(kerdiFile, 'utf8')).orders;
  assert.strictEqual(ks.waiting.askFailedAt, at);
  assert.strictEqual(ks.waiting.error, 'buyer opted out of seller messages');
  assert.strictEqual(ks.replied.askFailedAt, undefined);
  assert.strictEqual(ks.later.askFailedAt, undefined);
  const kc = require('./kerdi-check');
  assert.strictEqual(kc.decide({ orderNumber: 'waiting', issues: [{ type: 'channel_only', len: 90 }], state: { orders: ks } }).hold, false);
});
