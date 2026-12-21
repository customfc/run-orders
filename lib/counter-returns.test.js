'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cr = require('./counter-returns');

const SIG = '\n\nThank you\nHarpreet\n\nPlease advise that orders for next day delivery must be submitted by 2:00 PM to ensure processing and delivery accuracy.';
const msg = (text, at, from = 'order.vaughan@prosol.ca', subject = 'Re: CUSTOMER PICKUP (will call) at Vaughan (WCON): order #1445, PO PO-017682') => ({ id: at, from, subject, receivedAt: at, text });

test('refund = tax-in price less the fee: #1445 is $441.27 less 10% = $397.14', () => {
  const m = cr.refundAmount([{ unitPrice: 390.5, lineTax: 101.53, lineQty: 2, qty: 1, feePct: 10 }]);
  assert.deepStrictEqual(m, { gross: 441.27, fee: 44.13, refund: 397.14 });
  assert.strictEqual(cr.refundAmount([{ unitPrice: 50, lineTax: 13, lineQty: 2, qty: 2, feePct: 0 }]).refund, 113);
});

test('Vaughan\'s heads-up ack (#1445, 11-12) is not "it came back"', () => {
  const r = cr.readReturnReply([msg('Good Morning\n\nI\'ve let the front counter know you\'re bringing this in\n\nThanks\nJess', '2026-11-12T12:17:10Z')], { since: '2026-11-12T03:14:26Z', asks: [] });
  assert.strictEqual(r, null);
});

test('"yes" to our question = back; "not yet" = keep asking', () => {
  const asks = [{ at: '2026-11-16T17:00:00Z' }];
  assert.ok(cr.readReturnReply([msg('Good morning,\n\nYes' + SIG, '2026-11-17T13:00:00Z')], { since: '2026-11-12T00:00:00Z', asks }).received);
  const n = cr.readReturnReply([msg('Good morning,\n\nNot yet' + SIG, '2026-11-17T13:00:00Z')], { since: '2026-11-12T00:00:00Z', asks });
  assert.ok(n.notYet && !n.received);
  assert.ok(cr.readReturnReply([msg('Not yet', '2026-11-17T13:00:00Z'), msg('It came in this morning', '2026-11-20T13:00:00Z')], { since: '2026-11-12T00:00:00Z', asks }).received);
});

test('a plain "received" counts without an ask; conditions or doubts go to Mac', () => {
  const since = '2026-11-12T00:00:00Z';
  assert.ok(cr.readReturnReply([msg('Hi Mac,\n\nReceived the pail today.' + SIG, '2026-11-14T15:00:00Z')], { since }).received);
  const asks = [{ at: '2026-11-13T00:00:00Z' }];
  for (const t of ['Received, but the pail was opened', 'It will be dropped off tomorrow', 'Which customer is this?', 'Received it?']) {
    const r = cr.readReturnReply([msg(t, '2026-11-14T15:00:00Z')], { since, asks });
    assert.ok(r && r.unsure && !r.received, t);
  }
});

test('Kaitlyn relaying to the branch is never an answer, a plain "received" from her is', () => {
  const since = '2026-11-12T00:00:00Z';
  const k = (t) => msg(t, '2026-11-14T15:00:00Z', 'KLazzarotto@prosol.ca', 'RE: Return coming in - Vaughan (WCON)');
  assert.strictEqual(cr.readReturnReply([k('@Order Vaughan please confirm if this was received')], { since, asks: [{ at: '2026-11-13T00:00:00Z' }], relay: ['klazzarotto@prosol.ca'] }), null);
  assert.ok(cr.readReturnReply([k('Vaughan has received it, credit was issued.')], { since, relay: ['klazzarotto@prosol.ca'] }).received);
});

test('replies from before the return and from outside Prosol are ignored', () => {
  const r = cr.readReturnReply([msg('Your order is confirmed for pick up', '2026-11-04T13:00:50Z'), msg('Received', '2026-11-20T00:00:00Z', 'fprovenzano20@gmail.com')], { since: '2026-11-12T03:14:26Z' });
  assert.strictEqual(r, null);
});

// ── run() end to end with fake Shopify + mail ──────────────────────────────────────────────────────────────────
function world({ unitPrice = 390.5, lineTax = 101.53, processed = 0, refunds = [], status = 'OPEN', suggestedAmt = 402.21 } = {}) {
  const sent = [], calls = [];
  let replies = [];
  const ret = { id: 'gid://shopify/Return/1', name: '#1445-R1', status, createdAt: '2026-11-12T03:14:26Z',
    returnLineItems: { nodes: [{ id: 'gid://shopify/ReturnLineItem/9', quantity: 1, processedQuantity: processed, restockingFee: { percentage: 10 },
      fulfillmentLineItem: { lineItem: { id: 'L1', sku: '98664', name: 'Mapei Ultrabond ECO 985', quantity: 2,
        discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: String(unitPrice) } }, taxLines: [{ priceSet: { shopMoney: { amount: String(lineTax) } } }] } } }] } };
  const order = { id: 'gid://shopify/Order/7384411799719', name: '#1445', email: 'fabio@example.com', customer: { firstName: 'Fabio', lastName: 'Provenzano' }, refunds, returns: { nodes: [ret] } };
  const other = { id: 'O2', name: '#1500', email: 'x@example.com', customer: {}, refunds: [], returns: { nodes: [{ ...ret, id: 'gid://shopify/Return/2', name: '#1500-R1' }] } };
  const io = {
    gql: async () => ({ orders: { nodes: [order, other] } }),
    suggested: async () => ({ status: 'OPEN', amount: suggestedAmt, parentId: 'gid://shopify/OrderTransaction/8', gateway: 'shopify_payments', txCount: 1 }),
    refundOnReturn: async (r, amount, parentId) => { calls.push(['refund', r.id, amount, parentId]); return 'gid://shopify/Refund/77'; },
    closeReturn: async (r) => { calls.push(['close', r.id]); return 'CLOSED'; },
    sendEmail: async (m) => { sent.push(m); },
    branchReplies: async () => replies,
  };
  const pickupState = { orders: { '#1445': { kind: 'branch', branch: 'WCON', poNumber: 'PO-017682' }, '#1500': { kind: 'ship' } } };
  const branches = [{ code: 'WCON', email: 'order.vaughan@prosol.ca', pickup_label: 'Vaughan' }];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-')), 'state.json');
  const go = (now, isLive = true) => cr.run({ io, now: new Date(now), file, pickupState, branches, isLive, map: {} });
  return { sent, calls, go, file, setReplies: (r) => { replies = r; } };
}
// Weekday mid-morning BC (business hours), and later ones.
const MON = '2026-11-16T18:00:00Z', WED = '2026-11-18T18:00:00Z', THU = '2026-11-19T18:00:00Z';

test('asks the branch on day 2, refunds on their yes, closes, tells the customer and Kaitlyn, once', async () => {
  const w = world();
  let r = await w.go('2026-11-12T18:00:00Z');
  assert.deepStrictEqual(r.performed, []); // too early, and #1500 (shipped) is never touched
  r = await w.go(MON);
  assert.strictEqual(w.sent.length, 1);
  assert.strictEqual(w.sent[0].to, 'order.vaughan@prosol.ca');
  assert.match(w.sent[0].subject, /^Re: .*#1445/);
  assert.match(w.sent[0].text, /Has Fabio Provenzano dropped off the return for order #1445 \(PO-017682\) yet\? It's 1 x 98664/);
  await w.go(WED);
  assert.strictEqual(w.sent.length, 1, 'no second ask inside 5 business days');
  w.setReplies([msg('Good morning,\n\nYes' + SIG, '2026-11-18T19:00:00Z')]);
  r = await w.go(THU);
  assert.deepStrictEqual(w.calls, [['refund', 'gid://shopify/Return/1', 397.14, 'gid://shopify/OrderTransaction/8'], ['close', 'gid://shopify/Return/1']]);
  const [, cust, kait] = w.sent;
  assert.strictEqual(cust.to, 'fabio@example.com');
  assert.match(cust.text, /refunded \$397\.14 to your original payment\. That's \$441\.27 less the 10% restocking fee\./);
  assert.strictEqual(kait.to, 'cfc@prosol.ca');
  assert.match(kait.cc, /order\.vaughan@prosol\.ca/);
  assert.match(kait.text, /Please credit it against PO-017682/);
  await w.go('2026-11-20T18:00:00Z');
  assert.strictEqual(w.calls.length, 2, 'never refunds twice');
  assert.strictEqual(w.sent.length, 3);
  assert.strictEqual(cr.loadState(w.file).returns['gid://shopify/Return/1'].status, 'DONE');
});

test('shadow mode sends and refunds nothing, and records what it would do', async () => {
  const w = world();
  w.setReplies([msg('Received it today', '2026-11-13T15:00:00Z')]);
  await w.go(MON, false);
  assert.strictEqual(w.sent.length + w.calls.length, 0);
  const rec = cr.loadState(w.file).returns['gid://shopify/Return/1'];
  assert.strictEqual(rec.shadow['gid://shopify/Return/1:refund'].amount, 397.14);
});

test('holds for Mac over the limit, after an earlier refund, or when Shopify says less is refundable', async () => {
  for (const [opts, re] of [[{ unitPrice: 1200, lineTax: 312 }, /over the \$1000\.00 limit/], [{ refunds: [{ id: 'R', createdAt: '2026-11-13T00:00:00Z' }] }, /already has a refund/], [{ suggestedAmt: 300 }, /more than Shopify says/]]) {
    const w = world(opts);
    w.setReplies([msg('Received it today', '2026-11-13T15:00:00Z')]);
    await w.go(MON);
    assert.strictEqual(w.calls.length, 0);
    assert.strictEqual(w.sent.length, 1);
    assert.strictEqual(w.sent[0].to, 'mac@customfc.ca');
    assert.match(w.sent[0].html, re);
  }
});

test('an unclear branch reply goes to Mac once with taps, and stops the asking', async () => {
  const w = world();
  await w.go(MON); // ask 1
  w.setReplies([msg('Which customer is this for?', '2026-11-16T20:00:00Z')]);
  await w.go(WED);
  await w.go('2026-11-30T18:00:00Z');
  assert.strictEqual(w.sent.length, 2);
  assert.strictEqual(w.sent[1].to, 'mac@customfc.ca');
  assert.match(w.sent[1].html, /counter-returns\/received\?r=/);
});

// ── mailed-back returns (#1476: shipped from Concord, customer mails it back c/o Prosol Concord) ────────────────
const HELLO = 'hello@yourfloors.ca', GUY = 'guy@example.com', KAIT = 'klazzarotto@prosol.ca';
const m2 = (from, to, subject, text, at) => ({ id: `${from}${at}`, from, to: [].concat(to), subject, receivedAt: at, text });
const APPROVAL = m2(HELLO, GUY, 'Your YourFloors return for order #1476', 'Hi Guy,\n\nYour return for order #1476 is approved.\n\nPlease ship both kits back unopened to:\n\nCFC RETURNS #1476\nc/o Prosol Concord\n161 Cidermill Ave\nConcord, ON L4K 4G5\n\nThanks,\nMac', '2026-11-29T16:26:19Z');
const PO_MAIL = m2(HELLO, KAIT, 'Order - Concord (WCON)', 'Hi Kaitlyn,\n\nPO: PO-017836\nSO: SO-028125\nRef: 1472\nCarrier: Purolator, Tracking: 520916324079\nPO: PO-017838\nSO: SO-028127\nRef: 1476\nCarrier: Purolator, Tracking: 520916322727\n\nThanks,\nMac', '2026-11-16T19:00:12Z');
const PO_REPLY = m2(KAIT, [HELLO, 'rinacay@prosol.ca'], 'Re: Order - Concord (WCON)', 'Good afternoon,\n\nPO: PO-017836 / Order 7043481\nPO: PO-017838 / Order 7043492\n\nThanks', '2026-11-17T19:28:18Z');
const WCON = { code: 'WCON', email: 'order.vaughan@prosol.ca', pickup_label: 'Vaughan', address: { street: '161 Cidermill Ave' } };

test('mail-back: the approval email names the branch by street, the PO email gives the PO, only the customer\'s tracking counts', () => {
  const branches = [{ code: 'DOWN', address: { street: '255 Steeprock Drive' } }, WCON];
  assert.deepStrictEqual(cr.findMailBack([PO_MAIL, APPROVAL], { email: 'GUY@example.com', since: '2026-11-22T22:36:41Z', branches }), { at: APPROVAL.receivedAt, code: 'WCON' });
  assert.strictEqual(cr.findMailBack([APPROVAL], { email: 'someone@else.com', branches }), null);
  assert.deepStrictEqual(cr.findPo([PO_MAIL, PO_REPLY], '#1476'), { poNumber: 'PO-017838', prosolOrder: '7043492' });
  assert.strictEqual(cr.readTracking([PO_MAIL], { email: GUY }), null, 'our outbound tracking is not the return');
  assert.deepStrictEqual(cr.readTracking([m2(GUY, HELLO, 'Re: Your YourFloors return for order #1476', 'Sent it with purolator today, tracking 335512345678\n\nOn Sun, Nov 29, 2026 YourFloors wrote:\n> CFC RETURNS #1476', '2026-12-01T15:00:00Z')], { email: GUY }), { number: '335512345678', carrier: 'Purolator', at: '2026-12-01T15:00:00Z' });
  assert.strictEqual(cr.readTracking([m2(GUY, HELLO, 'Re: x', 'Shipped: 7023210039414604', 'T')], { email: GUY }).carrier, 'Canada Post');
  assert.strictEqual(cr.readTracking([m2(GUY, HELLO, 'Re: x', 'Call me at 416-555-0199 or 4165550199', 'T')], { email: GUY }), null, 'a phone number is not tracking');
});

function mailWorld({ mail = [APPROVAL, PO_MAIL, PO_REPLY] } = {}) {
  const sent = [], calls = [];
  const lines = [['L1', '3410018', 'Mapei Kerapoxy Kit Premium Epoxy Grout - Black / 3.79 L (1 gal)', 153.24, 19.92], ['L2', '351001821', 'Mapei Kerapoxy Kit Premium Epoxy Grout - Black / 946 mL', 61.98, 8.06]];
  const ret = { id: 'gid://shopify/Return/76', name: '#1476-R1', status: 'OPEN', createdAt: '2026-11-22T22:36:41Z',
    returnLineItems: { nodes: lines.map(([id, sku, name, p, tax]) => ({ id: `RLI-${id}`, quantity: 1, processedQuantity: 0, restockingFee: { percentage: 10 },
      fulfillmentLineItem: { lineItem: { id, sku, name, quantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: String(p) } }, taxLines: [{ priceSet: { shopMoney: { amount: String(tax) } } }] } } })) } };
  const order = { id: 'gid://shopify/Order/7414667313319', name: '#1476', email: GUY, customer: { firstName: 'Guy', lastName: 'Mathers' }, refunds: [], returns: { nodes: [ret] } };
  const io = {
    gql: async () => ({ orders: { nodes: [order] } }),
    suggested: async () => ({ status: 'OPEN', amount: 243.2, parentId: 'gid://shopify/OrderTransaction/9', txCount: 1 }),
    refundOnReturn: async (r, amount, parentId) => { calls.push(['refund', r.id, amount, parentId]); return 'gid://shopify/Refund/78'; },
    closeReturn: async (r) => { calls.push(['close', r.id]); return 'CLOSED'; },
    sendEmail: async (x) => { sent.push(x); },
    branchReplies: async () => mail,
  };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-')), 'state.json');
  const go = (now) => cr.run({ io, now: new Date(now), file, pickupState: { orders: {} }, branches: [WCON], isLive: true, map: {} });
  return { sent, calls, go, file, add: (...m) => mail.push(...m) };
}

test('mail-back #1476: heads-up, tracking to Kaitlyn, ask 3 business days later, refund $218.88 on her yes', async () => {
  const w = mailWorld();
  await w.go('2026-11-30T18:00:00Z');
  assert.strictEqual(w.sent.length, 1);
  const hu = w.sent[0];
  assert.strictEqual(hu.to, 'cfc@prosol.ca');
  assert.strictEqual(hu.cc, 'order.vaughan@prosol.ca, mac@customfc.ca');
  assert.strictEqual(hu.subject, 'Return coming in - Vaughan (WCON) order #1476');
  assert.match(hu.text, /order #1476 \(PO-017838\): 1 x Mapei Kerapoxy Kit Premium Epoxy Grout - Black \/ 3\.79 L \(1 gal\) \(3410018\) and 1 x/);
  // Kaitlyn's ack is not an answer, Guy's tracking goes to her on the same thread.
  w.add({ ...m2(KAIT, HELLO, 'RE: Return coming in - Vaughan (WCON) order #1476', 'Thanks Mac, I\'ll let the warehouse know and confirm once received.', '2026-12-01T14:00:00Z') },
    m2(GUY, HELLO, 'Re: Your YourFloors return for order #1476', 'Shipped today with Purolator, tracking 335512345678', '2026-12-01T15:00:00Z'));
  await w.go('2026-12-01T18:00:00Z');
  assert.strictEqual(w.sent.length, 2, 'no Mac email for the ack');
  assert.strictEqual(w.sent[1].subject, 'Re: Return coming in - Vaughan (WCON) order #1476');
  assert.match(w.sent[1].text, /tracking for the #1476 return: Purolator 335512345678/);
  await w.go('2026-12-03T18:00:00Z');
  assert.strictEqual(w.sent.length, 2, 'too soon to ask');
  await w.go('2026-12-04T18:00:00Z');
  assert.strictEqual(w.sent.length, 3);
  assert.strictEqual(w.sent[2].to, KAIT);
  assert.match(w.sent[2].text, /Has the return for our order #1476 \(PO-017838\) arrived at Vaughan yet \(Purolator 335512345678\)\?/);
  w.add(m2(KAIT, HELLO, 'RE: Return coming in - Vaughan (WCON) order #1476', 'Good morning,\n\nYes, received this morning.\n\nThanks', '2026-12-07T16:00:00Z'));
  await w.go('2026-12-07T18:00:00Z');
  assert.deepStrictEqual(w.calls, [['refund', 'gid://shopify/Return/76', 218.88, 'gid://shopify/OrderTransaction/9'], ['close', 'gid://shopify/Return/76']]);
  const [cust, credit] = w.sent.slice(3);
  assert.match(cust.text, /Our warehouse has received your return for order #1476, and we've refunded \$218\.88/);
  assert.match(credit.text, /Please credit it against PO-017838, Prosol order 7043492\./);
  assert.strictEqual(cr.loadState(w.file).returns['gid://shopify/Return/76'].status, 'DONE');
});

test('mail-back: a heads-up already sent by hand is not repeated, and Kaitlyn relaying to the branch is not an answer', async () => {
  const w = mailWorld();
  w.add(m2(HELLO, KAIT, 'Return coming in - Concord (WCON) order #1476', 'Hi Kaitlyn, ...', '2026-11-29T22:11:22Z'),
    m2(KAIT, 'order.vaughan@prosol.ca', 'RE: Return coming in - Concord (WCON) order #1476', '@Order Vaughan please confirm if this was received', '2026-12-08T15:00:00Z'));
  await w.go('2026-11-30T18:00:00Z');
  assert.strictEqual(w.sent.length, 0);
  await w.go('2026-12-08T18:00:00Z'); // 7 business days after the approval, no tracking: ask on the hand-sent thread
  assert.strictEqual(w.sent.length, 1);
  assert.strictEqual(w.sent[0].subject, 'Re: Return coming in - Concord (WCON) order #1476');
  assert.strictEqual(w.calls.length, 0);
});

test('a shipped return we never sent to a Prosol branch is left alone', async () => {
  const w = mailWorld({ mail: [PO_MAIL, m2(HELLO, GUY, 'Your return for order #1476', 'Use the prepaid label attached.', '2026-11-29T16:26:19Z')] });
  const r = await w.go('2026-11-30T18:00:00Z');
  assert.strictEqual(r.returns, 0);
  assert.strictEqual(w.sent.length + w.calls.length, 0);
  assert.deepStrictEqual(cr.loadState(w.file).returns, {});
});
