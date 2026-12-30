// Offline tests for the Amazon inbox handler: parsing, policy, state. Fake IO only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const inbox = require('./amazon-inbox');

const relay = (subject, body, id = 'g1', at = '2026-10-07T10:00:00Z') => ({ id, subject, from: { emailAddress: { address: 'abc123@marketplace.amazon.ca' } }, receivedDateTime: at, conversationId: `c-${id}`, body: { content: body } });
const SLAV = 'You have received a message. Order ID: 701-7482945-9395469: # ASIN Product Name 0 B0BN6Y63P6 Schluter Ditra-Heat-PS Message: Hello, has this order been cancelled? No refund had been issued. Kind regards, Slav View Message Resolve Case Report suspicious activity';

test('only Amazon mail is ours: buyer relay and A-to-z notices, never Prosol', () => {
  assert.equal(inbox.classifySource(relay('Inquiry from Amazon customer Vyacheslav (Order: 701-7482945-9395469)', SLAV)), 'buyer');
  assert.equal(inbox.classifySource({ subject: 'Your Amazon A-to-z Guarantee Claim for Order 701-6409544-1789850', from: { emailAddress: { address: 'no-reply@amazon.ca' } } }), 'atoz');
  assert.equal(inbox.classifySource({ subject: 'Order - Calgary South', from: { emailAddress: { address: 'klazzarotto@prosol.ca' } } }), null);
});

test('parses order id, first name and only the buyer\'s words', () => {
  const p = inbox.parseMessage(relay('Inquiry from Amazon customer Vyacheslav (Order: 701-7482945-9395469)', SLAV), SLAV);
  assert.equal(p.orderId, '701-7482945-9395469');
  assert.equal(p.name, 'Vyacheslav');
  assert.equal(p.said, 'Hello, has this order been cancelled? No refund had been issued. Kind regards, Slav');
});

test('French buyers get French', () => {
  assert.equal(inbox.language("Le colis n'a pas été livré. Merci de nous revenir urgemment"), 'fr');
  assert.equal(inbox.language('Item not received either ship or refund please'), 'en');
});

test('auto-send only for a tracking answer backed by a carrier scan', () => {
  const f = { items: [{ cancelRequested: false }], shipments: [{ scanned: true }] };
  assert.equal(inbox.autoSendable({ category: 'tracking', needsMac: false }, f), true);
  assert.equal(inbox.autoSendable({ category: 'tracking', needsMac: false }, { ...f, shipments: [{ scanned: false }] }), false);
  assert.equal(inbox.autoSendable({ category: 'return', needsMac: false }, f), false);
  assert.equal(inbox.autoSendable({ category: 'tracking', needsMac: false }, { ...f, items: [{ cancelRequested: true }] }), false);
});

function fakeIo({ msgs, replied = false, draft = { category: 'other', reply: 'Hi Slav,\n\nIt was cancelled.\n\nThanks,\nMac\nCustomFlooring', needsMac: false, action: '' } }) {
  const calls = { sent: [], mac: [], read: [] };
  return {
    calls,
    io: {
      listMessages: async () => msgs,
      bodyText: (m) => m.body.content,
      repliedInConversation: async () => replied,
      facts: async (id) => ({ orderId: id, status: 'Canceled', items: [], shipments: [] }),
      draft: async () => draft,
      send: async (e) => calls.sent.push(e),
      markRead: async (id) => calls.read.push(id),
      notifyMac: async (o) => calls.mac.push(o),
    },
  };
}
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'amz-inbox-')), 's.json');
const NOW = new Date('2026-10-07T12:00:00Z');

test('a new message is carded once, then reminded once near the 24 h line, and sends on Mac\'s tap', async () => {
  const stateFile = tmp();
  const m = relay('Inquiry from Amazon customer Vyacheslav (Order: 701-7482945-9395469)', SLAV);
  const a = fakeIo({ msgs: [m] });
  const out = await inbox.run({ io: a.io, live: true, now: NOW, stateFile });
  assert.equal(out.fresh.length, 1);
  assert.equal(a.calls.mac.length, 1);
  assert.equal(a.calls.sent.length, 0, 'nothing goes to the buyer without Mac');
  const b = fakeIo({ msgs: [m] });
  await inbox.run({ io: b.io, live: true, now: new Date('2026-10-07T13:00:00Z'), stateFile });
  assert.equal(b.calls.mac.length, 0, 'no repeat card');
  const c = fakeIo({ msgs: [m] });
  const late = await inbox.run({ io: c.io, live: true, now: new Date('2026-10-08T05:00:00Z'), stateFile });
  assert.equal(late.stale.length, 1);
  const key = out.fresh[0].key;
  const d = fakeIo({ msgs: [] });
  await inbox.sendCarded(key, { io: d.io, text: 'Edited reply', stateFile });
  assert.equal(d.calls.sent[0].reply, 'Edited reply');
  assert.equal(inbox.loadState(stateFile).messages[key].status, 'sent');
});

test('already answered from hello@: no card; a thank-you is carded', async () => {
  const m = relay('Re: Order delivery inquiry from Amazon customer Vyacheslav (Order: 701-7201751-6353045)', 'Message: Thank you for the update. View Message');
  const answered = fakeIo({ msgs: [m], replied: true });
  const o1 = await inbox.run({ io: answered.io, live: true, now: NOW, stateFile: tmp() });
  assert.equal(o1.fresh.length + answered.calls.mac.length, 0);
  // A thank-you still needs an answer inside Amazon's 24 h window: carded with a short acknowledgement.
  const thanks = fakeIo({ msgs: [m], draft: { category: 'thanks', reply: 'Hi Slav,\n\nGlad they all arrived. Enjoy the install!\n\nThanks,\nMac\nCustomFlooring', needsMac: false, action: '' } });
  const o2 = await inbox.run({ io: thanks.io, live: true, now: NOW, stateFile: tmp() });
  assert.equal(o2.fresh.length, 1);
  assert.equal(thanks.calls.sent.length, 0, 'not sent without Mac unless AMAZON_INBOX_AUTOSEND_THANKS=1');
});

test('dry run writes nothing and emails nobody', async () => {
  const stateFile = tmp();
  const a = fakeIo({ msgs: [relay('Inquiry from Amazon customer X (Order: 701-7482945-9395469)', SLAV)] });
  await inbox.run({ io: a.io, live: false, now: NOW, stateFile });
  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(a.calls.mac.length + a.calls.sent.length, 0);
});

test('send links are message-bound', () => {
  const t = inbox.sendToken('abc', 's');
  assert.ok(inbox.verifySend('abc', t, 's'));
  assert.ok(!inbox.verifySend('abd', t, 's'));
});

test('tracking numbers the buyer quotes are picked up', () => {
  const p = inbox.parseMessage({ subject: 'Inquiry (Order: 701-2953867-2160265)' }, 'Message: no status on 520746515391 520746515425 and 1Z999AA10123456784 View Message');
  assert.deepEqual(p.trackings, ['520746515391', '520746515425', '1Z999AA10123456784']);
});

test('"Hi there," is never sent: the name when we have it, else a bare "Hi,"', () => {
  assert.equal(inbox.fixGreeting('Hi there,\nThank you.', null), 'Hi,\nThank you.');
  assert.equal(inbox.fixGreeting('Hey there!\nThanks.', 'Dong'), 'Hi Dong,\nThanks.');
  assert.equal(inbox.fixGreeting('Hi Dong,\nThanks.', 'Dong'), 'Hi Dong,\nThanks.');
  assert.equal(inbox.fixGreeting('Thanks for the note, there is more to come.', null), 'Thanks for the note, there is more to come.');
});

// 702-4021580-3477824, 2026-10-09: card "Needs your OK: issue a full refund", draft "We have issued a full refund",
// Send tapped, no refund existed. Send must not tell a buyer about a refund Amazon doesn't show.
function cardWith(stateFile, entry) {
  const key = 'k1';
  fs.writeFileSync(stateFile, JSON.stringify({ messages: { [key]: { key, graphId: 'g1', status: 'carded', orderId: '702-4021580-3477824', ...entry } } }));
  return key;
}
const sendIo = (cents) => { const sent = []; return { sent, io: { send: async (e) => sent.push(e), markRead: async () => {}, refundCents: async () => cents } }; };
const REFUND_DRAFT = 'Hi,\n\nWe have issued a full refund of $50.53 for your order.\n\nThanks,\nMac\nCustomFlooring';

test('a refund card does not send until the refund shows; "refund is done" overrides', async () => {
  const stateFile = tmp();
  const key = cardWith(stateFile, { needsMac: true, action: 'Issue a full refund of $50.53.', reply: REFUND_DRAFT, refundCentsAtCard: 0 });
  const none = sendIo(0);
  await assert.rejects(inbox.sendCarded(key, { io: none.io, stateFile }), (e) => e.code === 'REFUND_NOT_DONE');
  assert.equal(none.sent.length, 0);
  assert.equal(inbox.loadState(stateFile).messages[key].status, 'carded');
  const done = sendIo(5053);
  await inbox.sendCarded(key, { io: done.io, stateFile });
  assert.equal(done.sent.length, 1);
  const f2 = tmp();
  const key2 = cardWith(f2, { needsMac: true, action: 'Issue a full refund of $50.53.', reply: REFUND_DRAFT, refundCentsAtCard: 0 });
  const ticked = sendIo(0);
  await inbox.sendCarded(key2, { io: ticked.io, refundDone: true, stateFile: f2 });
  assert.equal(ticked.sent.length, 1, 'Mac ticked "the refund is done" (Seller Central lag)');
});

test('a second refund must be new: the refund already on the order at card time does not count', async () => {
  const stateFile = tmp();
  const key = cardWith(stateFile, { needsMac: true, action: 'Refund the $27 return postage.', reply: 'Hi,\n\nWe refunded $27 for your return postage.', facts: 'Order x: Shipped.\nAlready refunded on this order: 1 refund(s), $244.57 in total.' });
  const same = sendIo(24457);
  await assert.rejects(inbox.sendCarded(key, { io: same.io, stateFile }), (e) => e.code === 'REFUND_NOT_DONE');
  const more = sendIo(27157);
  await inbox.sendCarded(key, { io: more.io, stateFile });
  assert.equal(more.sent.length, 1);
});

test('a reply that mentions an existing refund sends; one that invents a refund does not', async () => {
  const elkar = tmp();
  const k = cardWith(elkar, { needsMac: false, action: '', reply: 'Hi,\n\nWe refunded the full $49.65 on October 7.', refundCentsAtCard: 4965 });
  const io1 = sendIo(4965);
  await inbox.sendCarded(k, { io: io1.io, stateFile: elkar });
  assert.equal(io1.sent.length, 1);
  const invented = tmp();
  const k2 = cardWith(invented, { needsMac: false, action: '', reply: 'Hi,\n\nYour refund has been issued.' });
  await assert.rejects(inbox.sendCarded(k2, { io: sendIo(0).io, stateFile: invented }), (e) => e.code === 'REFUND_NOT_DONE');
});

test('Mac edits the refund line out: it sends without a refund', async () => {
  const stateFile = tmp();
  const key = cardWith(stateFile, { needsMac: true, action: 'Issue a full refund of $50.53.', reply: REFUND_DRAFT, refundCentsAtCard: 0 });
  const io = sendIo(0);
  await inbox.sendCarded(key, { io: io.io, text: 'Hi,\n\nYour parcel is being traced with the carrier and I will update you tomorrow.', stateFile });
  assert.equal(io.sent.length, 1);
});

test('refund wording: claims vs plain mentions', () => {
  assert.ok(inbox.claimsRefund('We have issued a full refund of $50.53'));
  assert.ok(inbox.claimsRefund('We refunded the full $49.65'));
  assert.ok(inbox.claimsRefund('Nous avons remboursé votre commande'));
  assert.ok(!inbox.claimsRefund('If the receipt shows more, send it and we will look at a refund.'));
  assert.ok(!inbox.claimsRefund('Your order shipped today.'));
  // The decimal point in an amount is not the end of the sentence.
  assert.ok(inbox.claimsRefund('We have issued a $50.53 refund'));
  assert.ok(inbox.claimsRefund('Your refund of $50.53 has been issued'));
  assert.ok(!inbox.claimsRefund('Your label was issued. A refund follows once it is scanned.'));
  assert.ok(inbox.promisesRefund('Your refund of $277.49 has already been issued, and a refund of the $23.45 you paid in return postage is now on its way.'));
  assert.ok(!inbox.promisesRefund('We will look at a refund. Your parcel is on its way.'));
  assert.ok(inbox.refundNeeded({ needsMac: true, action: 'Issue a full refund of $50.53' }));
  assert.ok(!inbox.refundNeeded({ needsMac: true, action: 'Send a replacement' }));
  assert.ok(!inbox.refundNeeded({ needsMac: false, action: '' }));
});

test('Kerdi-Line hold: a buyer who confirms the part releases the order; one who wants a change stays held for Mac', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amz-inbox-kerdi-'));
  const kerdiStateFile = path.join(dir, 'k.json');
  fs.writeFileSync(kerdiStateFile, JSON.stringify({ orders: {
    '702-7794141-0120221': { askedAt: '2026-10-28T11:00:27Z', issues: [{ type: 'channel_only' }] },
    '702-1111111-1111111': { askedAt: '2026-10-28T11:00:27Z', issues: [{ type: 'channel_only' }] },
  } }));
  const prev = process.env.AMAZON_INBOX_AUTOSEND_THANKS;
  process.env.AMAZON_INBOX_AUTOSEND_THANKS = '1';
  try {
    const keep = relay('Quick check on your Amazon order 702-7794141-0120221', "Order ID: 702-7794141-0120221 Message: That's the one I need, please ship it, thanks", 'k1', '2026-10-28T13:33:24Z');
    const a = fakeIo({ msgs: [keep], draft: { category: 'other', reply: 'Hi,\n\nThanks for confirming, it is on its way to be shipped.\n\nThanks,\nMac\nCustomFlooring', needsMac: false, action: '', kerdiIntent: 'keep' } });
    const out = await inbox.run({ io: a.io, live: true, now: new Date('2026-10-28T14:00:00Z'), stateFile: tmp(), kerdiStateFile });
    assert.equal(out.auto.length, 1, 'the thank-you goes out');
    let k = JSON.parse(fs.readFileSync(kerdiStateFile, 'utf8')).orders['702-7794141-0120221'];
    assert.ok(k.releasedAt, 'released without waiting on Mac');
    assert.equal(require('./kerdi-check').decide({ orderNumber: '702-7794141-0120221', issues: [{ type: 'channel_only' }], state: { orders: { '702-7794141-0120221': k } } }).hold, false);

    const change = relay('Quick check on your Amazon order 702-1111111-1111111', 'Order ID: 702-1111111-1111111 Message: Oh, I need the 36 inch one, can I swap?', 'k2', '2026-10-28T13:40:00Z');
    const b = fakeIo({ msgs: [change], draft: { category: 'other', reply: 'Hi,\n\nWe can help with that.\n\nThanks,\nMac\nCustomFlooring', needsMac: true, action: 'Cancel and point them at the 36 inch.', kerdiIntent: 'change' } });
    const held = await inbox.run({ io: b.io, live: true, now: new Date('2026-10-28T14:00:00Z'), stateFile: tmp(), kerdiStateFile });
    assert.equal(held.fresh.length, 1);
    assert.equal(b.calls.sent.length, 0);
    assert.match(held.fresh[0].action, /stays held until you send a reply/);
    k = JSON.parse(fs.readFileSync(kerdiStateFile, 'utf8')).orders['702-1111111-1111111'];
    assert.ok(k.replyAt && !k.releasedAt);
  } finally {
    if (prev === undefined) delete process.env.AMAZON_INBOX_AUTOSEND_THANKS; else process.env.AMAZON_INBOX_AUTOSEND_THANKS = prev;
  }
});

// Rick 701-3219418-6121847 (2026-11-13): Amazon CS asked for a prepaid label with no return in Seller Central.
test('an Amazon CS return request goes to the returns autopilot first; the card waits until it has acted', async () => {
  const stateFile = tmp();
  const CS = 'Dear Amazon Seller, This is Amazon’s Customer Service team. Order number: 701-3219418-6121847 Return requested: No Reason for contact: Cx requesting to return the item back due to quality issues. Send free shipping prepaid return label';
  const m = relay('Order inquiry from Amazon customer Rick', CS, 'g9', '2026-11-13T18:35:05Z');
  let stage = null;
  const queued = [];
  const drafts = [];
  const mk = () => {
    const a = fakeIo({ msgs: [m] });
    a.io.facts = async (id) => ({ orderId: id, status: 'Shipped', items: [{ qty: 1, shipped: 1, title: 'Aqua Mix' }], shipments: [], returnsStage: stage, returns: stage ? `${stage}, refunded $73.43` : null });
    a.io.draft = async ({ facts }) => { drafts.push(facts.returnsStage); return facts.returnsStage ? { category: 'amazon_cs', reply: 'Hi,\n\nWe have refunded $73.43 and the customer can keep it.\n\nThanks,\nMac\nCustomFlooring', needsMac: false, action: '' } : { category: 'amazon_cs', reply: 'Hi,\n\nWe will send a label.\n\nThanks,\nMac\nCustomFlooring', needsMac: true, action: 'Send a label', returnRequest: true }; };
    a.io.queueReturn = (order, r) => queued.push([order, r.inboxKey]);
    return a;
  };
  const a = mk();
  const o1 = await inbox.run({ io: a.io, live: true, now: new Date('2026-11-13T19:00:00Z'), stateFile });
  assert.equal(o1.queued.length, 1);
  assert.equal(o1.fresh.length + a.calls.mac.length, 0, 'no card yet');
  assert.deepEqual(queued.map((q) => q[0]), ['701-3219418-6121847']);
  // Autopilot has not run yet: still waiting, no card, not queued twice.
  const b = mk();
  await inbox.run({ io: b.io, live: true, now: new Date('2026-11-13T19:30:00Z'), stateFile });
  assert.equal(b.calls.mac.length, 0);
  assert.equal(queued.length, 1);
  // Autopilot refunded: the reply is redrafted from that and carded.
  stage = 'refunded';
  const c = mk();
  const o3 = await inbox.run({ io: c.io, live: true, now: new Date('2026-11-13T20:00:00Z'), stateFile });
  assert.equal(o3.fresh.length, 1);
  assert.match(o3.fresh[0].reply, /refunded \$73\.43/);
  assert.equal(o3.fresh[0].needsMac, false);
  assert.equal(inbox.loadState(stateFile).messages[o3.fresh[0].key].status, 'carded');
});

test('an Amazon CS return request the autopilot never acts on is carded for Mac after the wait', async () => {
  const stateFile = tmp();
  const m = relay('Order inquiry from Amazon customer Rick', 'This is Amazon’s Customer Service team. Order number: 701-3219418-6121847 Send free shipping prepaid return label', 'g8', '2026-11-13T18:35:05Z');
  const mk = () => {
    const a = fakeIo({ msgs: [m], draft: { category: 'amazon_cs', reply: 'Hi,\n\nThanks.\n\nThanks,\nMac\nCustomFlooring', needsMac: true, action: 'Send a label', returnRequest: true } });
    a.io.facts = async (id) => ({ orderId: id, status: 'Shipped', items: [{ qty: 1, shipped: 1 }], shipments: [], returnsStage: null });
    a.io.queueReturn = () => {};
    return a;
  };
  await inbox.run({ io: mk().io, live: true, now: new Date('2026-11-13T19:00:00Z'), stateFile });
  const late = mk();
  const o = await inbox.run({ io: late.io, live: true, now: new Date('2026-11-14T01:30:00Z'), stateFile });
  assert.equal(o.fresh.length, 1);
  assert.equal(o.fresh[0].needsMac, true);
  assert.match(o.fresh[0].action, /has not acted on it after 6 h/);
  assert.equal(o.queued.length, 0, 'not queued again');
});

test('a buyer (not Amazon CS) asking to return, or an unshipped order, is carded as before', async () => {
  const buyer = fakeIo({ msgs: [relay('Inquiry from Amazon customer X (Order: 701-7482945-9395469)', 'Message: I want to return this. View Message')], draft: { category: 'return', reply: 'Hi,\n\nx\n\nThanks,\nMac\nCustomFlooring', needsMac: true, action: 'label', returnRequest: true } });
  let q = 0;
  buyer.io.queueReturn = () => q++;
  buyer.io.facts = async (id) => ({ orderId: id, status: 'Shipped', items: [{ qty: 1, shipped: 1 }], shipments: [] });
  const o = await inbox.run({ io: buyer.io, live: true, now: NOW, stateFile: tmp() });
  assert.equal(o.fresh.length, 1);
  assert.equal(q, 0);
  const cs = fakeIo({ msgs: [relay('Order inquiry from Amazon customer Rick', 'This is Amazon’s Customer Service team. Order number: 701-3219418-6121847 return label')], draft: { category: 'amazon_cs', reply: 'Hi,\n\nx\n\nThanks,\nMac\nCustomFlooring', needsMac: true, action: 'label', returnRequest: true } });
  cs.io.queueReturn = () => q++;
  cs.io.facts = async (id) => ({ orderId: id, status: 'Unshipped', items: [{ qty: 1, shipped: 0 }], shipments: [] });
  const o2 = await inbox.run({ io: cs.io, live: true, now: NOW, stateFile: tmp() });
  assert.equal(o2.fresh.length, 1);
  assert.equal(q, 0);
});

test('opt-out bounce: recorded and Kerdi ask failed, never drafted or carded, once per message', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-optout-'));
  const stateFile = path.join(d, 'inbox.json');
  const optoutFile = path.join(d, 'optout.json');
  const kerdiStateFile = path.join(d, 'kerdi.json');
  fs.writeFileSync(kerdiStateFile, JSON.stringify({ orders: { '702-1316207-8038618': { askedAt: '2026-12-21T12:02:12Z' } } }));
  const msg = {
    id: 'AAMkOPTOUT1', conversationId: 'c1', receivedDateTime: '2026-12-21T12:02:21Z',
    from: { emailAddress: { address: 'auto-communication@amazon.com' } },
    subject: 'Your message to a buyer could not be delivered',
    bodyPreview: 'We were unable to deliver the message you sent to Sam for order 702-1316207-8038618 because the buyer has chosen to opt out of receiving unsolicited messages from sellers.',
  };
  let drafted = 0;
  const io = {
    listMessages: async () => [msg],
    repliedInConversation: async () => false,
    bodyText: (m) => m.bodyPreview,
    facts: async () => null,
    draft: async () => { drafted++; return {}; },
  };
  const now = new Date('2026-12-21T12:30:00Z');
  const out = await inbox.run({ io, live: true, now, stateFile, optoutFile, kerdiStateFile, startAt: '2026-12-01T00:00:00Z' });
  assert.deepStrictEqual(out.optouts, [{ order: '702-1316207-8038618', changed: ['recorded', 'kerdi'] }]);
  assert.equal(drafted, 0);
  assert.equal(out.fresh.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(optoutFile, 'utf8')).orders['702-1316207-8038618'].lastAt, '2026-12-21T12:02:21Z');
  assert.equal(JSON.parse(fs.readFileSync(kerdiStateFile, 'utf8')).orders['702-1316207-8038618'].askFailedAt, '2026-12-21T12:02:21Z');
  const out2 = await inbox.run({ io, live: true, now, stateFile, optoutFile, kerdiStateFile, startAt: '2026-12-01T00:00:00Z' });
  assert.deepStrictEqual(out2.optouts, []);
});

// Lori 701-2471728-7543442, 2026-12-29: a photo of her $23.45 Canada Post receipt came with "I would like to get
// reimbursed please". The drafter never saw it and asked her for the receipt.
const LORI = 'Order ID: 701-2471728-7543442 Message: I pre-paid for the item I sent back so I would like to get reimbursed please View Message';
const PHOTO = { name: 'IMG_5086.jpeg', block: { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'SECRETPHOTO' } } };
const POSTAGE = { category: 'return', reply: 'Hi Lori,\n\nThanks for the receipt. Your $23.45 postage refund is on its way.\n\nThanks,\nMac\nCustomFlooring', needsMac: true, action: 'Refund $23.45 return postage in Seller Central (receipt $23.45, max $27)', attachmentsShow: 'Canada Post receipt, 2026-12-02, total $23.45' };

test('files reach the drafter and the card; the file itself is never stored', async () => {
  const stateFile = tmp();
  const m = { ...relay('Prepaid return label for Amazon order 701-2471728-7543442', LORI), hasAttachments: true };
  const a = fakeIo({ msgs: [m] });
  let saw = null;
  a.io.attachments = async () => [PHOTO];
  a.io.draft = async (args) => { saw = args.files; return POSTAGE; };
  const out = await inbox.run({ io: a.io, live: true, now: NOW, stateFile });
  assert.deepEqual(saw, [PHOTO]);
  assert.deepEqual(out.fresh[0].attachments, [{ name: 'IMG_5086.jpeg' }]);
  assert.equal(inbox.attachmentLine(out.fresh[0]), 'Attached: IMG_5086.jpeg. Canada Post receipt, 2026-12-02, total $23.45');
  assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('SECRETPHOTO'));
});

test('no attachment: nothing is fetched and the card says nothing about files', async () => {
  const a = fakeIo({ msgs: [relay('Prepaid return label for Amazon order 701-2471728-7543442', LORI)] });
  a.io.attachments = async () => { throw new Error('must not be called'); };
  const out = await inbox.run({ io: a.io, live: false, now: NOW, stateFile: tmp() });
  assert.equal(out.fresh.length, 1);
  assert.equal(inbox.attachmentLine(out.fresh[0]), '');
});

test('a file that will not download, or that the API refuses, still gets a card that says so', async () => {
  const m = { ...relay('Prepaid return label for Amazon order 701-2471728-7543442', LORI), hasAttachments: true };
  const down = fakeIo({ msgs: [m] });
  down.io.attachments = async () => { throw new Error('graph 503'); };
  const o1 = await inbox.run({ io: down.io, live: false, now: NOW, stateFile: tmp() });
  assert.match(inbox.attachmentLine(o1.fresh[0]), /COULD NOT OPEN attachment \(could not be downloaded \(graph 503\)\)/);
  const bad = fakeIo({ msgs: [m] });
  const seen = [];
  bad.io.attachments = async () => [PHOTO];
  bad.io.draft = async ({ files }) => { seen.push(files.map((f) => !!f.block)); if (files[0].block) throw Object.assign(new Error('image could not be processed'), { status: 400 }); return POSTAGE; };
  const o2 = await inbox.run({ io: bad.io, live: false, now: NOW, stateFile: tmp() });
  assert.deepEqual(seen, [[true], [false]]);
  assert.match(inbox.attachmentLine(o2.fresh[0]), /COULD NOT OPEN IMG_5086\.jpeg/);
  // Any other API failure is reported as before, not retried without the photo.
  bad.io.draft = async () => { throw Object.assign(new Error('overloaded'), { status: 529 }); };
  const o3 = await inbox.run({ io: bad.io, live: false, now: NOW, stateFile: tmp() });
  assert.equal(o3.fresh.length, 0);
  assert.equal(o3.errors.length, 1);
});

test('a message with a file is never answered automatically', async () => {
  process.env.AMAZON_INBOX_AUTOSEND_THANKS = '1';
  try {
    const thanks = { category: 'thanks', reply: 'Hi,\n\nEnjoy the install!\n\nThanks,\nMac\nCustomFlooring', needsMac: false, action: '' };
    for (const [files, sent] of [[[PHOTO], 0], [[], 1]]) {
      const a = fakeIo({ msgs: [{ ...relay('Inquiry from Amazon customer X (Order: 701-7482945-9395469)', 'Message: Thank you! View Message'), hasAttachments: files.length > 0 }], draft: thanks });
      a.io.attachments = async () => files;
      await inbox.run({ io: a.io, live: true, now: NOW, stateFile: tmp() });
      assert.equal(a.calls.sent.length, sent);
    }
  } finally { delete process.env.AMAZON_INBOX_AUTOSEND_THANKS; }
});

test('the photo goes to Claude as an image ahead of the text; an unopened one is named', async () => {
  let req = null;
  const client = { beta: { messages: { create: async (r) => { req = r; return { content: [{ type: 'tool_use', name: 'submit_reply', input: { category: 'return', reply: 'Hi,\nok', needs_mac: true, action: 'x', attachments_show: 'a receipt' } }] }; } } } };
  const d = await inbox.draftWithClaude({ parsed: { name: 'Lori', said: 'hi', subject: 's' }, facts: null, lang: 'en', files: [PHOTO, { name: 'b.heic', error: 'empty file' }] }, { client });
  assert.equal(d.attachmentsShow, 'a receipt');
  const c = req.messages[0].content;
  assert.deepEqual(c.map((b) => b.type), ['image', 'text']);
  assert.match(c[1].text, /1\. IMG_5086\.jpeg: shown above\n2\. b\.heic: could not be opened \(empty file\)/);
  await inbox.draftWithClaude({ parsed: { name: 'Lori', said: 'hi', subject: 's' }, facts: null, lang: 'en' }, { client });
  assert.equal(typeof req.messages[0].content, 'string', 'no files: the request is what it always was');
});

test('"your postage refund is on its way" does not send until that refund is done', async () => {
  const stateFile = tmp();
  const key = cardWith(stateFile, { ...POSTAGE, refundCentsAtCard: 27749 });
  await assert.rejects(inbox.sendCarded(key, { io: sendIo(27749).io, stateFile }), (e) => e.code === 'REFUND_NOT_DONE');
  const done = sendIo(30094);
  await inbox.sendCarded(key, { io: done.io, stateFile });
  assert.equal(done.sent.length, 1);
  // A card that needs no new refund may still say an autopilot refund is on its way.
  const f2 = tmp();
  const io2 = sendIo(0);
  await inbox.sendCarded(cardWith(f2, { needsMac: false, action: '', reply: 'Hi,\n\nYour refund is on its way.' }), { io: io2.io, stateFile: f2 });
  assert.equal(io2.sent.length, 1);
});
