/**
 * Counter returns (Mac 2026-11-29, after #1445): a customer who picked up at a Prosol counter brings an item back to
 * that counter. Approving the Shopify return was the end of it: nothing watched for the item to come back, so Fabio's
 * $397.14 sat unrefunded for 17 days until he asked. This runs every approved (OPEN) Shopify return on an order the
 * pickup runner knows as a branch pickup, until it is refunded:
 *
 *   1. asks the branch on the order's pickup thread "has <customer> dropped off the return yet?" (business day 2 after
 *      the return, then every 5, from hello@ to the branch desk only, business hours only);
 *   2. reads the branch's reply with the same plain-word rules as the pickup runner (bp.*): "yes" to our question,
 *      "received", "came in", "checked it in"... = back; "not yet" = keep asking; anything else = Mac, once, with taps;
 *   3. once back: refunds on the return (returnRefund, the original payment, no Shopify email), closes the return, then
 *      emails the customer and asks Kaitlyn to credit the PO (branch + Mac cc'd).
 *
 * Refund = (paid unit price + its tax) x quantity, less the return's restocking fee %, the same figure we quote the
 * customer ("$441.27 less the 10% restocking fee" = $397.14). Holds for Mac instead of refunding when it is over
 * COUNTER_RETURNS_MAX ($1,000), more than Shopify says is refundable, the order already has a refund since the return,
 * or the return has lines processed already. Five unanswered asks = Mac, once (tap "Not yet" to start a new round).
 *
 * Mailed-back returns (Mac 2026-11-29, after #1476): a shipped order whose return we approved by email with "ship it
 * back to ... c/o Prosol <branch>, <street>" has the same gap. The branch is the one whose street is in that email
 * (Concord = WCON, 161 Cidermill Ave), the PO comes from our "Order - <branch>" email ("PO: / SO: / Ref: 1476"). Then:
 *   1. heads-up to Kaitlyn (branch + Mac cc'd) "Return coming in - <branch> (<code>) order #N", unless one went already;
 *   2. the customer's tracking number (their reply on the approval thread) goes to Kaitlyn on that thread;
 *   3. asks Kaitlyn on that thread "has it arrived?" 3 business days after the tracking (7 after the approval email
 *      without one), then every 5; only Prosol mail with "return" in the subject counts;
 *   4. refund, close, customer + credit emails exactly as above.
 * Mail between Prosol people where hello@ is only cc'd (Kaitlyn relaying to the branch) counts only for a plain
 * "received", never as an answer to our question.
 *
 * SHADOW unless COUNTER_RETURNS_LIVE=1: shadow saves what it would do in the state and sends nothing.
 * State data/counter-returns.json, keyed by Shopify return id. Pure: every outside call goes through io.
 *   io: { gql(q, v) -> data, sendEmail({ to, cc, subject, text, html }), branchReplies(orderName, { poNumber, poSentAt }),
 *         log(o) }
 */

'use strict';

const fs = require('fs');
const path = require('path');
const bp = require('./branch-pickup');
const pa = require('./pickup-actions');
const eta = require('./pickup-eta');
const pr = require('./pickup-runner');

const STATE_PATH = path.join(__dirname, '..', 'data', 'counter-returns.json');
const PUBLIC_BASE = process.env.RUN_ORDERS_PUBLIC_URL || 'http://freds-mac-mini.taila452b5.ts.net:3456';
const KAITLYN = () => process.env.KAITLYN_EMAIL || 'klazzarotto@prosol.ca';
const MAC = () => process.env.MAC_CC_EMAIL || 'mac@customfc.ca';
const MAX_REFUND = () => Number(process.env.COUNTER_RETURNS_MAX || 1000);
const FIRST_ASK_DAYS = 2;
const ASK_GAP_DAYS = 5;
const MAX_ASKS = 5;
const QUIET_TYPES = new Set(['customer_email', 'branch_ask', 'kaitlyn_credit', 'heads_up', 'tracking_forward']);
const MAIL_FIRST_ASK_DAYS = 7; // after the approval email, when the customer sends no tracking
const MAIL_TRACKED_ASK_DAYS = 3; // after the customer's tracking number

const bcDate = (ms) => new Date(ms - 7 * 3600e3).toISOString().slice(0, 10); // Mac's clock, UTC-7 all year
const live = () => process.env.COUNTER_RETURNS_LIVE === '1';
function loadState(file = STATE_PATH) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { returns: {} }; } }
function saveState(s, file = STATE_PATH) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 1)); fs.renameSync(`${file}.tmp`, file); }
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const money = (n) => `$${Number(n).toFixed(2)}`;
const html = (text) => text.split('\n\n').map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');

// ── Mac's taps ──────────────────────────────────────────────────────────────────────────────────────────────────
const ACTIONS = { received: 'It came back: refund it', 'not-yet': 'Not back yet: keep asking', refund: 'Refund it anyway' };
const tapUrl = (action, id) => `${PUBLIC_BASE}/counter-returns/${action}?r=${encodeURIComponent(id)}&t=${pr.sign(`counter-return|${action}|${id}`)}`;
const verifyTap = (action, id, token) => !!ACTIONS[action] && pr.verify(`counter-return|${action}|${id}`, token);

/** Record a tap. -> the record, or null when the link doesn't verify. */
function applySignal({ action, id, token, now = new Date(), file = STATE_PATH }) {
  if (!verifyTap(action, id, token)) return null;
  const state = loadState(file);
  const rec = (state.returns || {})[id];
  if (!rec) return null;
  const at = now.toISOString();
  if (action === 'received' && !rec.receivedAt) { rec.receivedAt = at; rec.receivedBy = { from: 'Mac (tap)', at }; }
  if (action === 'not-yet') { rec.round = at; delete rec.unsure; }
  if (action === 'refund') rec.refundApprovedAt = at;
  saveState(state, file);
  return rec;
}

// ── refund money ────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * lines: [{ unitPrice (paid, after discounts), lineTax (tax on the whole order line), lineQty, qty (returned), feePct }]
 * -> { gross, fee, refund } rounded to cents. Fee comes off the tax-in amount: what we quote the customer.
 */
function refundAmount(lines) {
  let gross = 0, net = 0;
  for (const l of lines) {
    const each = Number(l.unitPrice) + (l.lineQty ? Number(l.lineTax || 0) / l.lineQty : 0);
    gross += each * l.qty;
    net += each * l.qty * (1 - Number(l.feePct || 0) / 100);
  }
  const r2 = (n) => Math.round((n + 1e-9) * 100) / 100;
  return { gross: r2(gross), fee: r2(gross - net), refund: r2(net) };
}

// ── reading the branch ──────────────────────────────────────────────────────────────────────────────────────────
// "received", "got it", "it came in", "dropped it off", "checked it in", "credit issued"... (past tense only: "you're
// bringing this in" / "please receive it" are not back).
const RECEIVED = /\b(received|got (it|them|the (pail|box|item|return|product))|(it|they|item|return|pail|box) (is|are) (here|back)|came in|came back|dropped (it |them )?off|(was|were|been|is|are|has been) returned|returned (it|them|today|yesterday|this morning)|checked (it |them )?in|credit(ed)? (has been |was |is )?(issued|processed|done)|credited|arrived)\b/i;
// A "received" with any of these is not a plain yes: "will be dropped off", "received but opened", "please confirm if
// received" (Kaitlyn relaying our question), "?" ... goes to Mac.
const NOT_PLAIN = /n't\b|\b(not|no|yet|will|should|once|when|until|after|tomorrow|eta|missing|short|damaged|broken|opened|open|used|partial\w*|please|confirm|can you|could you|let (us|me) know|advise|if)\b|\?/i;

/**
 * messages: hello@ mail found for the order (bp-style { id, from, subject, receivedAt, text }), asks: [{ at }].
 * Only @prosol.ca mail after `since` counts. Kaitlyn (`relay`) counts only for a plain "received"; the branch also for
 * "yes" to our question. `subject` limits it to matching threads. -> { received?, notYet?, unsure? } (each the message
 * + `reply`), or null.
 */
function readReturnReply(messages, { since, asks = [], relay = [], subject = null, quietBeforeAsk = false } = {}) {
  const relays = new Set(relay.map((e) => String(e).toLowerCase()));
  const qs = [...asks].filter((a) => a && a.at).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const out = {};
  const mine = (messages || [])
    .filter((m) => /@prosol\.ca$/i.test(m.from || '') && (!since || String(m.receivedAt) >= String(since)) && (!subject || subject.test(m.subject || '')))
    .filter((m) => !bp.AUTO_REPLY.test(String(m.subject || '').replace(/^\s*(re|fw|fwd):\s*/i, '')) && !bp.AUTO_TEXT.test(m.text || ''))
    .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
  for (const m of mine) {
    let text = String(m.text || '').replace(/\r/g, '');
    const cut = text.search(bp.QUOTE_START);
    if (cut >= 0) text = text.slice(0, cut);
    const sig = text.search(bp.SIGN_OFF);
    if (sig >= 0) text = text.slice(0, sig);
    const reply = text.trim();
    if (!reply) continue;
    const body = reply.replace(bp.COURTESY, '');
    const firstLine = body.split('\n').map((l) => l.trim()).filter((l) => l && !bp.GREETING.test(l))[0] || '';
    const ccOnly = Array.isArray(m.to) && m.to.length > 0 && !m.to.some((a) => OURS.test(a)); // Prosol talking to Prosol
    const isRelay = relays.has(String(m.from).toLowerCase()) || ccOnly;
    const ask = isRelay ? null : qs.filter((a) => String(a.at) <= String(m.receivedAt)).pop() || null;
    const msg = { ...m, reply };
    if (ask && bp.NEGATIVE.test(body) && !bp.AFFIRM.test(firstLine)) { out.notYet = msg; delete out.unsure; continue; }
    const back = RECEIVED.test(body) || (ask && bp.AFFIRM.test(firstLine));
    if (back && !NOT_PLAIN.test(body.replace(/^\s*(yes|yep|yup|yeah|ya)\b[\s,.!]*/i, ''))) { out.received = msg; delete out.unsure; delete out.notYet; return out; }
    if (isRelay) continue; // Kaitlyn relaying or asking the branch is not an answer to us
    if (ask || (back && !quietBeforeAsk)) out.unsure = msg; // quietBeforeAsk: "will confirm once received" to a heads-up
  }
  return Object.keys(out).length ? out : null;
}

// ── mailed-back returns: what hello@ already says ───────────────────────────────────────────────────────────────
const OURS = /@yourfloors\.ca$/i;
const lc = (x) => String(x || '').toLowerCase();
const fresh = (m) => { const t = String(m.text || '').replace(/\r/g, ''); const c = t.search(bp.QUOTE_START); return c >= 0 ? t.slice(0, c) : t; };

/** Our approval email to the customer that sends the return to a Prosol branch. -> { at, code } | null */
function findMailBack(messages, { email, since, branches = [] } = {}) {
  const ours = (messages || []).filter((m) => OURS.test(m.from || '') && (m.to || []).some((a) => lc(a) === lc(email)) && (!since || String(m.receivedAt) >= String(since)))
    .filter((m) => /c\/o\s+prosol\b/i.test(fresh(m)))
    .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
  for (const m of ours) {
    const t = lc(fresh(m)).replace(/\s+/g, ' ');
    const b = branches.find((x) => x.address && x.address.street && t.includes(lc(x.address.street).replace(/\s+/g, ' ')));
    if (b) return { at: m.receivedAt, code: b.code };
  }
  return null;
}

/** PO (+ Prosol order) for a shipped order, from our "Order - <branch>" email and Kaitlyn's reply. */
function findPo(messages, orderName) {
  const n = String(orderName).replace(/\D/g, '');
  let poNumber = null, prosolOrder = null;
  for (const m of messages || []) {
    const t = String(m.text || '');
    const re = /PO:\s*(PO-\d+)\s*\n\s*SO:\s*SO-\d+\s*\n\s*Ref:\s*#?(\d+)\b/g;
    for (let x; (x = re.exec(t));) if (x[2] === n && OURS.test(m.from || '')) poNumber = poNumber || x[1];
  }
  if (poNumber) for (const m of messages || []) {
    const x = String(m.text || '').match(new RegExp(`${poNumber}\\s*/\\s*Order\\s*(\\d+)`, 'i'));
    if (x && /@prosol\.ca$/i.test(m.from || '')) { prosolOrder = x[1]; break; }
  }
  return { poNumber, prosolOrder };
}

/** Our heads-up to Prosol about this return, if one went (by hand or by us). -> { at, subject } | null */
function findHeadsUp(messages, orderName) {
  const m = (messages || []).filter((x) => OURS.test(x.from || '') && (x.to || []).some((a) => /@prosol\.ca$/i.test(a))
    && /^return coming in\b/i.test(String(x.subject || '')) && String(x.subject).includes(orderName))
    .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)))[0];
  return m ? { at: m.receivedAt, subject: m.subject } : null;
}

// Purolator 12, FedEx 12/15, Canada Post 16 or XX123456789CA, UPS 1Z..., others 20-22 digits.
const TRACKING = /\b(1Z[0-9A-Z]{16}|[A-Z]{2}\d{9}CA|\d{20,22}|\d{16}|\d{15}|\d{12})\b/i;
const CARRIERS = { purolator: 'Purolator', 'canada post': 'Canada Post', ups: 'UPS', fedex: 'FedEx', canpar: 'Canpar', loomis: 'Loomis', dhl: 'DHL', intelcom: 'Intelcom', uniuni: 'UniUni' };
const CARRIER = new RegExp(`\\b(${Object.keys(CARRIERS).join('|')})\\b`, 'i');
/** The customer's tracking number, from their own reply since the approval. -> { number, carrier, at } | null */
function readTracking(messages, { email, since } = {}) {
  const theirs = (messages || []).filter((m) => lc(m.from) === lc(email) && (!since || String(m.receivedAt) >= String(since)))
    .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
  for (const m of theirs) {
    const t = fresh(m);
    const x = t.match(TRACKING);
    if (!x) continue;
    const named = t.match(CARRIER);
    const carrier = named ? CARRIERS[lc(named[1])] : /^1Z/i.test(x[1]) ? 'UPS' : /CA$/i.test(x[1]) || x[1].length === 16 ? 'Canada Post' : null;
    return { number: x[1].toUpperCase(), carrier, at: m.receivedAt };
  }
  return null;
}

// ── Shopify ─────────────────────────────────────────────────────────────────────────────────────────────────────
const RETURNS_Q = `query($q: String!) { orders(first: 50, query: $q) { nodes {
  id name email customer { firstName lastName }
  refunds { id createdAt }
  returns(first: 5) { nodes { id name status createdAt
    returnLineItems(first: 20) { nodes { id quantity processedQuantity
      ... on ReturnLineItem { restockingFee { percentage }
        fulfillmentLineItem { lineItem { id sku name quantity
          discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } }
          taxLines { priceSet { shopMoney { amount } } } } } } } } } } } } }`;

/** Open (approved) returns on any order. -> [{ order, ret }] with plain numbers. */
async function collect(gql) {
  const d = await gql(RETURNS_Q, { q: 'return_status:in_progress' });
  const out = [];
  for (const o of (d.orders && d.orders.nodes) || []) {
    for (const r of (o.returns && o.returns.nodes) || []) {
      if (r.status !== 'OPEN') continue;
      const lines = r.returnLineItems.nodes.map((x) => {
        const li = (x.fulfillmentLineItem && x.fulfillmentLineItem.lineItem) || {};
        return {
          returnLineItemId: x.id, qty: x.quantity, processed: x.processedQuantity || 0,
          feePct: (x.restockingFee && x.restockingFee.percentage) || 0,
          sku: li.sku || '', name: li.name || '', lineQty: li.quantity || 0,
          unitPrice: Number(li.discountedUnitPriceAfterAllDiscountsSet ? li.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount : 0),
          lineTax: (li.taxLines || []).reduce((s, t) => s + Number(t.priceSet.shopMoney.amount), 0),
        };
      });
      out.push({ order: { id: o.id, name: o.name, email: o.email, firstName: (o.customer && o.customer.firstName) || '', lastName: (o.customer && o.customer.lastName) || '', refunds: o.refunds || [] },
        ret: { id: r.id, name: r.name, createdAt: r.createdAt, lines } });
    }
  }
  return out;
}

/** What Shopify says it can refund on these lines, and from which payment. -> { amount, parentId, gateway } */
async function suggested(gql, ret) {
  const d = await gql(`query($id: ID!, $li: [ReturnRefundLineItemInput!]!) { return(id: $id) { status suggestedRefund(returnRefundLineItems: $li) {
    amount { shopMoney { amount } } suggestedTransactions { gateway amountSet { shopMoney { amount } } parentTransaction { id } } } } }`,
  { id: ret.id, li: ret.lines.map((l) => ({ returnLineItemId: l.returnLineItemId, quantity: l.qty })) });
  const s = d.return && d.return.suggestedRefund;
  if (!s) throw new Error(`no suggestedRefund for ${ret.name}`);
  const txs = (s.suggestedTransactions || []).filter((t) => t.parentTransaction);
  return { status: d.return.status, amount: Number(s.amount.shopMoney.amount), parentId: txs.length === 1 ? txs[0].parentTransaction.id : null, gateway: txs.length === 1 ? txs[0].gateway : null, txCount: txs.length };
}

async function refundOnReturn(gql, ret, amount, parentId) {
  const d = await gql(`mutation($i: ReturnRefundInput!) { returnRefund(returnRefundInput: $i) { refund { id } userErrors { field message } } }`, { i: {
    returnId: ret.id, notifyCustomer: false,
    returnRefundLineItems: ret.lines.map((l) => ({ returnLineItemId: l.returnLineItemId, quantity: l.qty })),
    orderTransactions: [{ parentId, transactionAmount: { amount: amount.toFixed(2), currencyCode: 'CAD' } }],
  } });
  const r = d.returnRefund;
  if (r.userErrors && r.userErrors.length) throw new Error(`returnRefund: ${r.userErrors.map((e) => e.message).join('; ')}`);
  return r.refund.id;
}

async function closeReturn(gql, ret) {
  const d = await gql(`mutation($id: ID!) { returnClose(id: $id) { return { status } userErrors { field message } } }`, { id: ret.id });
  const r = d.returnClose;
  if (r.userErrors && r.userErrors.length) throw new Error(`returnClose: ${r.userErrors.map((e) => e.message).join('; ')}`);
  return r.return.status;
}

// ── messages ────────────────────────────────────────────────────────────────────────────────────────────────────
const itemsLine = (rec) => rec.lines.map((l) => `${l.qty} x ${l.prosolSku || l.sku}`).join(', ');
const who = (rec) => `${rec.firstName} ${rec.lastName}`.trim() || 'our customer';

function askText(rec, branch) {
  const ref = `order ${rec.order}${rec.poNumber ? ` (${rec.poNumber})` : ''}`;
  return `Hi ${branch.pickup_label} team,\n\nHas ${who(rec)} dropped off the return for ${ref} yet? It's ${itemsLine(rec)}. A quick "yes" or "not yet" is all we need.\n\nThanks!\nYourFloors`;
}
function customerText(rec) {
  const fee = rec.money.fee > 0 ? ` That's ${money(rec.money.gross)} less the ${rec.lines[0].feePct}% restocking fee.` : '';
  const where = rec.via === 'mail' ? 'Our warehouse has received' : `The ${rec.branchLabel} counter has checked in`;
  return `Hi ${rec.firstName || 'there'},\n\n${where} your return for order ${rec.order}, and we've refunded ${money(rec.money.refund)} to your original payment.${fee} Depending on your bank, it usually shows up in 3 to 5 business days.\n\nThanks for ordering with us, and enjoy the new floor!\n\nMac\nYourFloors`;
}
function kaitlynText(rec) {
  const refs = [rec.poNumber, rec.prosolOrder ? `Prosol order ${rec.prosolOrder}` : null].filter(Boolean).join(', ');
  return `Hi Kaitlyn,\n\nOur customer's return is back at ${rec.branchLabel} on order ${rec.order}: ${itemsLine(rec)}. Please credit it against ${refs || `our order ${rec.order}`}.\n\nThanks,\nMac`;
}
const itemsLong = (rec) => rec.lines.map((l) => `${l.qty} x ${l.name} (${l.prosolSku || l.sku})`).join(' and ');
const trackLine = (t) => `${t.carrier ? `${t.carrier} ` : ''}${t.number}`;
function headsUpText(rec) {
  return `Hi Kaitlyn,\n\nA customer is shipping a return back to ${rec.branchLabel} for our order ${rec.order}${rec.poNumber ? ` (${rec.poNumber})` : ''}: ${itemsLong(rec)}. The box will be marked CFC RETURN ${rec.order}. I'll send the tracking number as soon as the customer sends it to us.\n\nCould you let the warehouse know to expect it and check it in, then reply here once it's received so we can refund the customer?\n\nThanks,\nMac`;
}
function trackingText(rec) {
  return `Hi Kaitlyn,\n\nHere's the tracking for the ${rec.order} return: ${trackLine(rec.tracking)}. Please reply here once it's checked in.\n\nThanks,\nMac`;
}
function mailAskText(rec) {
  const t = rec.tracking ? ` (${trackLine(rec.tracking)})` : '';
  return `Hi Kaitlyn,\n\nHas the return for our order ${rec.order}${rec.poNumber ? ` (${rec.poNumber})` : ''} arrived at ${rec.branchLabel} yet${t}? It's ${itemsLine(rec)}. A quick "yes" or "not yet" is all we need.\n\nThanks,\nMac`;
}
function macHtml(rec, intro, taps) {
  const reply = rec.unsure ? `<p>${esc(rec.unsure.from)} wrote:</p><p style="white-space:pre-wrap">${esc(rec.unsure.text)}</p>` : '';
  return `<p>${esc(intro)}</p>${reply}<p>${esc(rec.returnName)} on ${esc(rec.order)} (${esc(who(rec))}), ${esc(rec.branchLabel)} (${esc(rec.branch)}), ${esc(rec.poNumber || 'no PO')}: ${esc(itemsLine(rec))}. Refund would be ${money(rec.money.refund)}.</p>`
    + taps.map((a) => `<p><a href="${tapUrl(a, rec.returnId)}">${esc(ACTIONS[a])}</a></p>`).join('');
}

// ── the plan ────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * One return's next steps. -> [{ key, type, ... }]. Types: branch_ask { to, subject, text } | refund | close
 * | customer_email | kaitlyn_credit | mac_email { subject, html }. Money steps are planned only when nothing holds.
 */
function plan(rec, { now, branch, schedule = eta.DEFAULT_SCHEDULE }) {
  const id = rec.returnId;
  const done = rec.done || {};
  const acts = [];
  const add = (a) => { if (!done[a.key]) acts.push(a); };
  if (rec.refund) {
    add({ key: `${id}:close`, type: 'close' });
    add({ key: `${id}:customer_email`, type: 'customer_email', to: rec.email, subject: `Your refund for order ${rec.order}`, text: customerText(rec) });
    add({ key: `${id}:kaitlyn_credit`, type: 'kaitlyn_credit', to: KAITLYN(), cc: [branch.email, MAC()].filter(Boolean).join(', '),
      subject: `Return received - ${rec.branchLabel} (${rec.branch}) ${rec.poNumber || rec.order}`, text: kaitlynText(rec) });
    return acts;
  }
  if (rec.receivedAt) {
    const hold = rec.refundApprovedAt ? null : rec.hold;
    if (hold) { add({ key: `${id}:hold:${hold.slice(0, 40)}`, type: 'mac_email', subject: `Return ${rec.returnName} at ${rec.branchLabel}: needs you before the refund`, html: macHtml(rec, `It's back (${rec.receivedBy ? rec.receivedBy.from : ''}), but I didn't refund it: ${hold}.`, ['refund']) }); return acts; }
    if (rec.blocked) { add({ key: `${id}:blocked:${rec.blocked.slice(0, 40)}`, type: 'mac_email', subject: `Return ${rec.returnName} at ${rec.branchLabel}: can't refund it`, html: macHtml(rec, `It's back, but I can't refund it automatically: ${rec.blocked}. Refund it in Shopify.`, []) }); return acts; }
    acts.push({ key: `${id}:refund`, type: 'refund' });
    return acts;
  }
  if (rec.unsure) {
    add({ key: `${id}:unsure:${String(rec.unsure.at)}`, type: 'mac_email', subject: `Return ${rec.returnName} at ${rec.branchLabel}: the branch replied`, html: macHtml(rec, 'The branch answered the return question with something I couldn\'t read for sure.', ['received', 'not-yet']) });
    return acts;
  }
  if (rec.via === 'mail') return acts.concat(planMail(rec, { now, branch, schedule }));
  if (!branch.email) return acts;
  const base = rec.round || rec.createdAt;
  const asks = (rec.asks || []).filter((a) => String(a.at) >= String(base));
  const last = asks.length ? asks[asks.length - 1].at : base;
  const days = pa.businessDaysBetween(bcDate(Date.parse(last)), bcDate(now.getTime()), schedule);
  if (asks.length >= MAX_ASKS) {
    if (days >= ASK_GAP_DAYS) add({ key: `${id}:no_answer:${base}`, type: 'mac_email', subject: `Return ${rec.returnName} at ${rec.branchLabel}: no answer from the branch`, html: macHtml(rec, `I've asked ${rec.branchLabel} ${asks.length} times whether this return came back and never got a yes.`, ['received', 'not-yet']) });
    return acts;
  }
  if (days >= (asks.length ? ASK_GAP_DAYS : FIRST_ASK_DAYS)) {
    let subject;
    try { subject = `Re: ${bp.buildPickupEmail({ order: { name: rec.order, customer: { firstName: rec.firstName, lastName: rec.lastName } }, branch: { code: branch.code, city: branch.pickup_label }, lines: [], poNumber: rec.poNumber || null }).subject}`; } catch { subject = `Return for order ${rec.order} - ${rec.branchLabel} (${rec.branch})`; }
    acts.push({ key: `${id}:ask:${base}:${asks.length + 1}`, type: 'branch_ask', to: branch.email, subject, text: askText(rec, branch) });
  }
  return acts;
}

/** Mailed-back return before it's back: heads-up, tracking, then the asks (all to Kaitlyn, branch cc'd). */
function planMail(rec, { now, branch, schedule }) {
  const id = rec.returnId;
  const done = rec.done || {};
  const cc = branch.email || '';
  const thread = rec.headsUpSubject || `Return coming in - ${rec.branchLabel} (${rec.branch}) order ${rec.order}`;
  if (!done[`${id}:heads_up`]) return [{ key: `${id}:heads_up`, type: 'heads_up', to: KAITLYN(), cc: [cc, MAC()].filter(Boolean).join(', '), subject: thread, text: headsUpText(rec) }];
  const acts = [];
  if (rec.tracking && !done[`${id}:tracking:${rec.tracking.number}`]) acts.push({ key: `${id}:tracking:${rec.tracking.number}`, type: 'tracking_forward', to: KAITLYN(), cc, subject: `Re: ${thread}`, text: trackingText(rec) });
  const base = rec.round || (rec.tracking ? rec.tracking.at : rec.approvalAt || rec.createdAt);
  const asks = (rec.asks || []).filter((a) => String(a.at) >= String(base));
  const last = asks.length ? asks[asks.length - 1].at : base;
  const days = pa.businessDaysBetween(bcDate(Date.parse(last)), bcDate(now.getTime()), schedule);
  if (asks.length >= MAX_ASKS) {
    if (days >= ASK_GAP_DAYS && !done[`${id}:no_answer:${base}`]) acts.push({ key: `${id}:no_answer:${base}`, type: 'mac_email', subject: `Return ${rec.returnName} to ${rec.branchLabel}: no answer from Prosol`, html: macHtml(rec, `I've asked Kaitlyn ${asks.length} times whether this mailed-back return arrived and never got a yes.`, ['received', 'not-yet']) });
    return acts;
  }
  const first = rec.tracking ? MAIL_TRACKED_ASK_DAYS : MAIL_FIRST_ASK_DAYS;
  if (days >= (asks.length ? ASK_GAP_DAYS : first)) acts.push({ key: `${id}:ask:${base}:${asks.length + 1}`, type: 'branch_ask', to: KAITLYN(), cc, subject: `Re: ${thread}`, text: mailAskText(rec) });
  return acts;
}

// ── run ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** -> { returns, performed, shadowed, errors } */
async function run({ io, now = new Date(), file = STATE_PATH, pickupState = pr.loadState(), branches = pr.loadBranches(), isLive = live(), map = null } = {}) {
  const state = loadState(file);
  state.returns = state.returns || {};
  const out = { returns: 0, performed: [], shadowed: [], errors: [] };
  const found = await collect(io.gql);
  const orderMail = (name) => io.branchReplies(name, { poNumber: null, poSentAt: null, top: 50 });
  for (const { order, ret } of found) {
    const pick = (pickupState.orders || {})[order.name];
    const counter = !!(pick && pick.kind === 'branch' && pick.branch);
    let rec = state.returns[ret.id];
    let mail = null; // hello@ mail about the order, for a mailed-back return (read once a tick)
    if (!rec && counter) {
      const b = branches.find((x) => x.code === pick.branch) || {};
      rec = state.returns[ret.id] = { returnId: ret.id, returnName: ret.name, order: order.name, orderId: order.id, createdAt: ret.createdAt, firstSeenAt: now.toISOString(), via: 'counter',
        branch: pick.branch, branchLabel: b.pickup_label || pick.branch, poNumber: pick.poNumber || null, prosolOrder: pick.prosolOrder || null, done: {}, asks: [] };
    } else if (!rec) {
      // A shipped order is ours only once we've told the customer to send it back to a Prosol branch.
      try { mail = await orderMail(order.name); } catch (e) { out.errors.push({ order: order.name, key: `${ret.id}:mail`, error: e.message }); continue; }
      const mb = findMailBack(mail, { email: order.email, since: ret.createdAt, branches });
      if (!mb) continue;
      const b = branches.find((x) => x.code === mb.code) || {};
      const po = findPo(mail, order.name);
      rec = state.returns[ret.id] = { returnId: ret.id, returnName: ret.name, order: order.name, orderId: order.id, createdAt: ret.createdAt, firstSeenAt: now.toISOString(), via: 'mail',
        approvalAt: mb.at, branch: mb.code, branchLabel: b.pickup_label || mb.code, poNumber: po.poNumber, prosolOrder: po.prosolOrder, done: {}, asks: [] };
    }
    const branch = branches.find((b) => b.code === rec.branch) || {};
    out.returns++;
    Object.assign(rec, { email: order.email, firstName: order.firstName, lastName: order.lastName,
      lines: ret.lines.map((l) => ({ ...l, prosolSku: pr.prosolCodes(l.sku, map).prosolSku })) });
    rec.money = refundAmount(rec.lines);
    const tag = (a) => `${order.name}:${a.key}`;
    try {
      // 1. has it come back?
      if (!rec.receivedAt && !rec.refund) {
        let msgs, opts;
        if (rec.via === 'mail') {
          msgs = mail = mail || await orderMail(order.name);
          const hu = findHeadsUp(msgs, order.name);
          if (hu) { rec.headsUpSubject = rec.headsUpSubject || hu.subject; rec.done[`${rec.returnId}:heads_up`] = rec.done[`${rec.returnId}:heads_up`] || hu.at; }
          if (!rec.tracking) { const t = readTracking(msgs, { email: order.email, since: rec.approvalAt }); if (t) rec.tracking = t; }
          const tk = rec.tracking && `${rec.returnId}:tracking:${rec.tracking.number}`;
          if (tk && !rec.done[tk]) { // already passed on by hand?
            const fwd = msgs.find((m) => OURS.test(m.from || '') && (m.to || []).some((a) => /@prosol\.ca$/i.test(a)) && String(m.receivedAt) >= String(rec.tracking.at) && String(m.text || '').toUpperCase().includes(rec.tracking.number));
            if (fwd) rec.done[tk] = fwd.receivedAt;
          }
          if (!rec.poNumber) Object.assign(rec, findPo(msgs, order.name));
          opts = { relay: [], subject: /\breturn/i, quietBeforeAsk: true };
        } else {
          msgs = await io.branchReplies(order.name, { poNumber: rec.poNumber, poSentAt: rec.createdAt });
          opts = { relay: [KAITLYN()] };
        }
        const r = readReturnReply(msgs, { since: rec.createdAt, asks: rec.asks, ...opts });
        const seen = (x) => ({ from: x.from, at: x.receivedAt, text: x.reply.slice(0, 500) });
        if (r && r.received) { rec.receivedAt = now.toISOString(); rec.receivedBy = seen(r.received); delete rec.unsure; }
        else if (r && r.unsure && (!rec.round || String(r.unsure.receivedAt) > String(rec.round))) rec.unsure = seen(r.unsure);
        if (r && r.notYet) rec.notYetBy = seen(r.notYet);
      }
      // 2. safe to refund on our own?
      if (rec.receivedAt && !rec.refund) {
        delete rec.hold; delete rec.blocked;
        const later = order.refunds.filter((x) => String(x.createdAt) >= String(rec.createdAt));
        if (ret.lines.some((l) => l.processed > 0)) rec.blocked = 'part of the return is already processed in Shopify';
        else if (later.length) rec.hold = `the order already has a refund since the return (${later.map((x) => x.createdAt.slice(0, 10)).join(', ')})`;
        else if (!(rec.money.refund > 0)) rec.blocked = `the refund works out to ${money(rec.money.refund)}`;
        else if (rec.money.refund > MAX_REFUND()) rec.hold = `${money(rec.money.refund)} is over the ${money(MAX_REFUND())} limit`;
        if (!rec.blocked) {
          const s = await io.suggested(ret);
          rec.suggested = s;
          if (s.status !== 'OPEN') rec.blocked = `the return is ${s.status} in Shopify`;
          else if (!s.parentId) rec.blocked = `Shopify lists ${s.txCount} payments to refund from`;
          else if (rec.money.refund > s.amount + 0.01) rec.blocked = `${money(rec.money.refund)} is more than Shopify says is refundable (${money(s.amount)})`;
        }
      }
    } catch (e) { out.errors.push({ order: order.name, key: `${ret.id}:read`, error: e.message }); continue; }

    // A refund changes the plan (close + emails follow), so plan again after it; anything that stops stops the return.
    let stop = false;
    for (let pass = 0; pass < 3 && !stop; pass++) {
      const acts = plan(rec, { now, branch });
      if (!acts.length) break;
      for (const a of acts) {
        stop = true;
        try {
          if (!isLive) {
            rec.shadow = rec.shadow || {};
            if (!rec.shadow[a.key]) rec.shadow[a.key] = { at: now.toISOString(), type: a.type, ...(a.to ? { to: a.to } : {}), ...(a.cc ? { cc: a.cc } : {}), ...(a.subject ? { subject: a.subject } : {}), ...(a.text ? { text: a.text } : {}), ...(a.type === 'refund' ? { amount: rec.money.refund } : {}) };
            out.shadowed.push(tag(a));
            break; // later steps depend on this one having happened
          }
          if (QUIET_TYPES.has(a.type) && !pa.inBusinessHours(now.getTime())) break;
          if (a.type === 'refund') {
            const refundId = await io.refundOnReturn(ret, rec.money.refund, rec.suggested.parentId);
            rec.refund = { id: refundId, amount: rec.money.refund, at: now.toISOString() };
          } else if (a.type === 'close') {
            await io.closeReturn(ret);
          } else if (a.type === 'branch_ask') {
            await io.sendEmail({ to: a.to, ...(a.cc ? { cc: a.cc } : {}), subject: a.subject, text: a.text, html: html(a.text) });
            rec.asks.push({ at: now.toISOString() });
          } else if (a.type === 'heads_up' || a.type === 'tracking_forward') {
            await io.sendEmail({ to: a.to, ...(a.cc ? { cc: a.cc } : {}), subject: a.subject, text: a.text, html: html(a.text) });
            if (a.type === 'heads_up') rec.headsUpSubject = a.subject;
          } else if (a.type === 'customer_email') {
            if (!a.to) throw new Error('no customer email on the order');
            await io.sendEmail({ to: a.to, subject: a.subject, text: a.text, html: html(a.text) });
          } else if (a.type === 'kaitlyn_credit') {
            await io.sendEmail({ to: a.to, cc: a.cc, subject: a.subject, text: a.text, html: html(a.text) });
          } else if (a.type === 'mac_email') {
            await io.sendEmail({ to: MAC(), subject: a.subject, html: a.html });
          }
          rec.done[a.key] = now.toISOString();
          out.performed.push(tag(a));
          io.log && io.log({ action: 'counter-returns', order: order.name, return: rec.returnName, key: a.key, type: a.type, ...(a.type === 'refund' ? { amount: rec.money.refund, refund: rec.refund.id } : {}) });
          saveState(state, file); // a refund must never be lost to a later crash
          stop = false;
          if (a.type === 'refund') break; // re-plan
        } catch (e) { out.errors.push({ order: order.name, key: a.key, error: e.message }); break; }
      }
    }
    if (rec.done[`${rec.returnId}:kaitlyn_credit`] && rec.done[`${rec.returnId}:customer_email`] && rec.done[`${rec.returnId}:close`]) rec.status = 'DONE';
  }
  saveState(state, file);
  return out;
}

/** The io run() needs, on the Mini (hello@ reading goes through the CS desk's Graph client). */
function createIo() {
  const { graphql } = require('./shopify-graphql');
  const pio = require('./pickup-io');
  const audit = require('./audit');
  const gql = async (q, v) => {
    const r = await graphql(q, v);
    if (r.errors && r.errors.length) throw new Error(`shopify: ${JSON.stringify(r.errors).slice(0, 300)}`);
    return r.data;
  };
  return {
    gql,
    suggested: (ret) => suggested(gql, ret),
    refundOnReturn: (ret, amount, parentId) => refundOnReturn(gql, ret, amount, parentId),
    closeReturn: (ret) => closeReturn(gql, ret),
    sendEmail: (m) => require('./emailer').sendEmail(m),
    branchReplies: (orderName, rec) => {
      const yf = process.env.YF_CS_DIR || '/Users/fred/yourfloors-cs';
      require(path.join(yf, 'lib', 'env.js'));
      return pio.branchReplies(require(path.join(yf, 'lib', 'graph-mail.js')), orderName, rec);
    },
    log: (o) => audit.log(o),
  };
}

module.exports = { STATE_PATH, ACTIONS, live, loadState, saveState, tapUrl, verifyTap, applySignal, refundAmount, readReturnReply, findMailBack, findPo, findHeadsUp, readTracking,
  collect, suggested, plan, run, createIo, RECEIVED, NOT_PLAIN };
