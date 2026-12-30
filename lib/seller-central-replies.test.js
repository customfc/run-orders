// Offline tests: a reply Mac writes in Seller Central closes the inbox card.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sc = require('./seller-central-replies');
const inbox = require('./amazon-inbox');

const ORDER = '701-2471728-7543442';
const copy = (said, { at = '2026-12-30T10:29:26Z', order = ORDER, from = 'donotreply@amazon.com', subject = 'Your e-mail to Lori' } = {}) => ({
  id: `copy-${at}`, subject, from: { emailAddress: { address: from } }, receivedDateTime: at, conversationId: 'copies',
  body: { content: `Dear CustomFlooring,\n\nHere is a copy of the e-mail that you sent to Lori.\n\nOrder ID: ${order}:\n# ASIN Product Name\n1 B01BMZOE6W Schluter Ditra-Heat-E-RT Thermostat\n\n------------- Begin message -------------\n\n${said}\n\n------------- End message -------------\n\nWarmest Regards,\n\nAmazon.ca` },
});
const parse = (m) => sc.parseCopy(m, m.body.content);
const REPLY = 'Thanks for sharing the image, your reimbursement for shipping has been approved and issued for $23.45, Have a happy New Year!';
const PROACTIVE = 'Hi Vitaliy:\n\nSeller CustomFlooring has a message for you.\n\n---\nMessage from seller CustomFlooring:\n\nHello,\n\nWe\'re reaching out about your Amazon.ca order.';
const REFUND_NOTE = 'Hello,\n\nThank you for shopping with us. Your recent request for a refund has been approved. The refund will appear on your original payment method in 3 to 5 business days.\n\nRegards,\nAmazon.ca\n\nCustomFlooring';

const buyer = { id: 'g1', subject: `Prepaid return label for Amazon order ${ORDER}`, from: { emailAddress: { address: 'abc@marketplace.amazon.ca' } }, receivedDateTime: '2026-12-29T19:42:30Z', conversationId: 'c1', body: { content: `Order ID: ${ORDER} Message: I would like to get reimbursed please View Message` } };
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'amz-sc-')), 's.json');
function fake(msgs) {
  const calls = { drafts: 0, mac: [], sent: [] };
  return { calls, io: {
    listMessages: async () => msgs, bodyText: (m) => m.body.content, repliedInConversation: async () => false,
    facts: async (id) => ({ orderId: id, status: 'Shipped', items: [], shipments: [] }),
    draft: async () => { calls.drafts++; return { category: 'return', reply: 'Hi,\n\nPlease send your receipt.', needsMac: false, action: '' }; },
    send: async (e) => calls.sent.push(e), markRead: async () => {}, notifyMac: async (o) => calls.mac.push(o),
  } };
}
const run = (f, stateFile, now, live = true) => inbox.run({ io: f.io, live, now: new Date(now), stateFile, startAt: null });
const only = (stateFile) => Object.values(inbox.loadState(stateFile).messages)[0];

test('reads the order and the words from Amazon\'s copy, and nothing else', () => {
  assert.deepEqual(parse(copy(REPLY)), { orderId: ORDER, at: '2026-12-30T10:29:26Z', text: REPLY });
  assert.equal(parse(copy('This is about 702-1111111-2222222 too')).orderId, ORDER, 'the header names the order');
  assert.equal(parse(copy(REPLY, { from: 'someone@marketplace.amazon.ca' })), null);
  assert.equal(parse(copy(REPLY, { subject: 'Re: Your e-mail to Lori' })), null);
  assert.equal(parse(copy(PROACTIVE)), null, 'a message Mac started from the order page');
  assert.equal(parse(copy(REFUND_NOTE)), null, 'Amazon\'s own refund note');
});

test('a card closes when Mac answers in Seller Central: no reminder, the link says so, nothing can be sent', async () => {
  const stateFile = tmp();
  await run(fake([buyer]), stateFile, '2026-12-29T20:05:00Z');
  assert.equal(only(stateFile).status, 'carded');
  const f = fake([buyer, copy(REPLY)]);
  const out = await run(f, stateFile, '2026-12-30T14:05:00Z');
  assert.equal(out.closed.length, 1);
  assert.equal(out.stale.length, 0);
  assert.equal(f.calls.mac.length, 0, 'no email about it');
  const e = only(stateFile);
  assert.deepEqual([e.status, e.sentVia, e.sentAt, e.reply, e.draftReply], ['sent', 'seller_central', '2026-12-30T10:29:26Z', REPLY, 'Hi,\n\nPlease send your receipt.']);
  await assert.rejects(inbox.sendCarded(e.key, { io: f.io, text: 'Old draft', stateFile }), /already answered this in Seller Central/);
  assert.equal(f.calls.sent.length, 0);
  assert.equal((await run(fake([buyer, copy(REPLY)]), stateFile, '2026-12-30T14:35:00Z')).closed.length, 0, 'once');
});

test('still open: an earlier reply, another order, a message Mac started, Amazon\'s refund note', async () => {
  for (const c of [copy(REPLY, { at: '2026-12-21T20:08:31Z' }), copy(REPLY, { order: '702-1326524-2001811' }), copy(PROACTIVE), copy(REFUND_NOTE)]) {
    const stateFile = tmp();
    await run(fake([buyer]), stateFile, '2026-12-29T20:05:00Z');
    const out = await run(fake([buyer, c]), stateFile, '2026-12-30T14:05:00Z');
    assert.equal(out.closed.length, 0);
    assert.equal(out.stale.length, 1, 'the reminder still goes out');
  }
});

test('Kerdi-Line holds, A-to-z claims and Amazon customer service are never closed by a reply to the buyer', () => {
  const e = { status: 'carded', source: 'buyer', category: 'return', said: 'hello' };
  assert.ok(sc.closable(e));
  for (const x of [{ kerdiHold: true }, { source: 'atoz' }, { category: 'amazon_cs' }, { said: 'Dear Amazon Seller, This is Amazon’s Customer Service team.' }, { status: 'waiting_returns' }]) assert.ok(!sc.closable({ ...e, ...x }));
});

test('answered before the first pass: no draft and no card; a later message from the same buyer is carded', async () => {
  const stateFile = tmp();
  const again = { ...buyer, id: 'g2', receivedDateTime: '2026-12-30T11:00:00Z' };
  const f = fake([buyer, copy(REPLY), again]);
  const out = await run(f, stateFile, '2026-12-30T13:00:00Z');
  assert.equal(f.calls.drafts, 1);
  assert.deepEqual(out.fresh.map((x) => x.receivedAt), ['2026-12-30T11:00:00Z']);
  assert.match(out.skipped[0].why, /Seller Central/);
});

test('a dry run closes nothing', async () => {
  const stateFile = tmp();
  await run(fake([buyer]), stateFile, '2026-12-29T20:05:00Z');
  const out = await run(fake([buyer, copy(REPLY)]), stateFile, '2026-12-30T14:05:00Z', false);
  assert.equal(out.closed.length, 1);
  assert.equal(only(stateFile).status, 'carded');
});
