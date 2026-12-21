'use strict';
/**
 * Floor stock check: every yourfloors.ca flooring order the floor desk is not shipping itself gets a stock-check email
 * to its supplier from hello@ on the first pass after it lands, and every supplier answer goes to Mac.
 *
 * Why (Mac 2026-12-21, #1524): 4 boxes of Unifloor AquaFix Windsor to St. Catharines (194 lb, a pallet) sat from
 * Saturday to Monday and nobody asked Unifloor. The pipeline rejects flooring (pages Mac) and the floor desk only takes
 * 1 to 3 box parcel orders, so nothing ever asked the supplier. Mac: "i thought those were supposed to go automatically".
 *
 * One tick (server.js, right after the floor desk in the same 30-minute slot, or scripts/ops/floor-stockcheck.js):
 *   1. INTAKE  open, unfulfilled Shopify orders created on/after FLOOR_STOCKCHECK_SINCE with flooring lines (product
 *              type in FLOOR_TYPES, samples excluded). Skipped when the floor desk owns the order: it has a floor-desk
 *              record, or FLOOR_DESK_LIVE=1 and every flooring line is a parcel carton within the parcel band (the floor
 *              desk asks the supplier for stock itself before it buys anything).
 *   2. ASK     one email per supplier per order, [STOCK-<n>], To the supplier's order desk, cc the rep and the warehouse
 *              (Mac 2026-12-21: "cc unifloor warehouse or helpdesk too as they usually answer"). A flooring line whose
 *              supplier has no contact on file -> one email to Mac naming it, so it is never silent.
 *   3. WATCH   replies in that thread: Claude reads each one, Mac gets one email per reply with the reading (in stock /
 *              short / question) and the supplier's words. No answer after 2 business days: one polite chase in the
 *              thread. Still nothing 2 business days later: one email to Mac. Stops when the order is fulfilled or
 *              cancelled in Shopify, or 21 days after asking.
 *   Nothing here buys, books or ships: the pipeline already holds flooring orders, Mac books the freight.
 *
 * FLOOR_STOCKCHECK_LIVE=1 makes it act. Unset = shadow: logs what it would send, writes nothing.
 */

const fs = require('fs');
const path = require('path');
const desk = require('./sample-desk');

const STATE_FILE = process.env.FLOOR_STOCKCHECK_STATE || path.join(__dirname, '..', 'data', 'floor-stockcheck.json');
const SINCE = process.env.FLOOR_STOCKCHECK_SINCE || '2026-12-19';
const CHASE_AFTER = 2;   // business days with no supplier reply -> one chase
const QUIET_AFTER = 2;   // business days after the chase -> tell Mac
const WATCH_DAYS = 21;
const MODEL = 'claude-opus-5-5';

const FLOOR_TYPES = /^(vinyl plank|vinyl tile|laminate|hardwood|engineered hardwood|tile|carpet|rubber flooring|transition & trim|stair tread)$/i;

// Supplier contacts. Same addresses as the help desk's stock checks (yourfloors-cs/lib/stockcheck.js) and the floor
// desk's dock email; Unifloor's order desk (info@) is who answers stock checks (Diane, Shania), Olivia runs the dock.
const VENDORS = [
  { key: 'unifloor', name: 'Unifloor', match: /^(unifloor|aquafix)$/i, to: ['info@unifloor.ca'], cc: ['paul@unifloor.ca', 'olivia@unifloor.ca'] },
  { key: 'biyork', name: 'Biyork', match: /^biyork$/i, to: ['info@biyorkcanada.com'], cc: [],
    note: 'Please give the count at your Markham warehouse, as that is where we ship from. If it is only at PCW Richmond, tell me the count there and whether it could ship from Markham instead.' },
  { key: 'treeco', name: 'Treeco', match: /^treeco$/i, to: ['briannam@treeco.ca'], cc: [] },
];
const vendorFor = (name) => VENDORS.find((v) => v.match.test(String(name || '').trim())) || null;

// ── State ───────────────────────────────────────────────────────────────────
function loadState(file = STATE_FILE) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { orders: {} }; } }
function saveState(state, file = STATE_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(state, null, 1));
  fs.renameSync(file + '.tmp', file);
}

// ── Pure helpers (tested) ────────────────────────────────────────────────────
const isSampleLine = (l) => /^order a sample$/i.test(String(l.title || '').trim()) || /sample/i.test(String(l.productType || ''));

/** Flooring lines of a Shopify order, grouped by supplier. Returns { bySupplier: {key: {vendor, lines}}, noContact: [names] }. */
function groupFlooring(lines) {
  const bySupplier = {}; const noContact = new Set();
  for (const l of lines || []) {
    if (!FLOOR_TYPES.test(String(l.productType || '').trim()) || isSampleLine(l) || !(l.qty > 0)) continue;
    const v = vendorFor(l.vendor);
    if (!v) { noContact.add(l.vendor || 'unknown supplier'); continue; }
    (bySupplier[v.key] = bySupplier[v.key] || { vendor: v, lines: [] }).lines.push(l);
  }
  return { bySupplier, noContact: [...noContact] };
}

/** Does the floor desk ship this order itself? (Then its dock email is the stock check.) */
function floorDeskOwns({ orderNumber, lines, floorState, floorDeskLive, catalog }) {
  if (floorState && floorState[String(orderNumber)]) return true;
  if (!floorDeskLive || !catalog) return false;
  const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
  const floor = (lines || []).filter((l) => FLOOR_TYPES.test(String(l.productType || '').trim()) && !isSampleLine(l));
  if (!floor.length) return false;
  let lb = 0; const suppliers = new Set();
  for (const l of floor) {
    const c = catalog.bySku.get(norm(l.sku));
    if (!c) return false;
    lb += Number(c.lb) * Number(l.qty || 0); suppliers.add(c.supplier);
  }
  return suppliers.size === 1 && lb <= catalog.maxLb;
}

const unit = (l) => (FLOOR_TYPES.test(String(l.productType || '')) && !/trim|tread/i.test(l.productType) ? (l.qty === 1 ? 'box' : 'boxes') : (l.qty === 1 ? 'piece' : 'pieces'));
const lineText = (l) => `${l.qty} ${unit(l)} of ${l.title}${l.variant && !/default title/i.test(l.variant) ? ` / ${l.variant}` : ''}${l.sku ? ` (item ${l.sku})` : ''}`;
const tag = (n) => `[STOCK-${n}]`;
const SIGN = 'Thanks,\nMac\nYourFloors';

function askText(n, leg, dest) {
  return [
    'Hi team,', '',
    `Can you confirm stock on ${leg.lines.length > 1 ? 'these' : 'this'}, and when ${leg.lines.length > 1 ? 'they' : 'it'} could be ready to ship?`, '',
    ...leg.lines.map(lineText), '',
    dest ? `It's for our order ${n}, going to ${dest}.` : `It's for our order ${n}.`, '',
    ...(leg.vendor.note ? [leg.vendor.note, ''] : []),
    'If anything is short or discontinued, let me know and we will offer the customer an alternative.', '',
    SIGN,
  ].join('\n');
}
function askSubject(n, leg) {
  const first = lineText(leg.lines[0]).replace(/ \(item [^)]+\)$/, '');
  return `${tag(n)} Stock check: ${first}${leg.lines.length > 1 ? ` + ${leg.lines.length - 1} more` : ''}`.slice(0, 160);
}
const chaseText = () => `Hi team,\n\nJust following up on this stock check. Could you let me know what you have?\n\n${SIGN}`;

/** What the watch should do next for one leg. Returns 'chase' | 'quiet' | null. */
function nextNudge(leg, now, businessDaysSince = desk.businessDaysSince) {
  if (leg.lastReplyAt || leg.quietMailedAt) return null;
  if (!leg.chasedAt) return businessDaysSince(leg.askedAt, now) >= CHASE_AFTER ? 'chase' : null;
  return businessDaysSince(leg.chasedAt, now) >= QUIET_AFTER ? 'quiet' : null;
}

// ── Shopify ─────────────────────────────────────────────────────────────────
async function openFlooringOrders(gql, since = SINCE) {
  const out = []; let after = null;
  for (let page = 0; page < 10; page++) {
    const r = await gql(`query($q: String!, $a: String) { orders(first: 50, after: $a, query: $q, sortKey: CREATED_AT) {
        pageInfo { hasNextPage endCursor }
        nodes { id name createdAt cancelledAt displayFulfillmentStatus
          shippingAddress { city provinceCode } shippingLine { title }
          lineItems(first: 50) { nodes { title sku quantity unfulfilledQuantity vendor variantTitle product { productType } } } } } }`,
    { q: `status:open AND (fulfillment_status:unshipped OR fulfillment_status:partial) AND created_at:>=${since}`, a: after });
    const o = r.data?.orders || r.orders;
    if (!o) throw new Error('Shopify orders read failed: ' + JSON.stringify(r.errors || r).slice(0, 200));
    for (const n of o.nodes) {
      if (n.cancelledAt) continue;
      out.push({ gid: n.id, orderNumber: n.name.replace('#', ''), createdAt: n.createdAt,
        dest: n.shippingAddress?.city ? `${n.shippingAddress.city}, ${n.shippingAddress.provinceCode || ''}`.trim().replace(/,$/, '') : null,
        lines: n.lineItems.nodes.map((li) => ({ title: li.title, sku: li.sku, qty: li.unfulfilledQuantity ?? li.quantity, vendor: li.vendor, variant: li.variantTitle, productType: li.product?.productType || '' })) });
    }
    if (!o.pageInfo.hasNextPage) break; after = o.pageInfo.endCursor;
  }
  return out;
}

// ── Mail ────────────────────────────────────────────────────────────────────
async function threadFor(g, leg, n) {
  const sel = '$select=id,subject,from,receivedDateTime,sentDateTime,conversationId,body,isDraft';
  const seen = new Map();
  const get = async (p) => { const r = await g.graphFetch(p); try { return await r.json(); } catch { return {}; } };
  if (leg.conversationId) {
    const r = await get(`/me/messages?$filter=${encodeURIComponent(`conversationId eq '${leg.conversationId}'`)}&$top=50&${sel}`);
    for (const m of r.value || []) seen.set(m.id, m);
  }
  if (leg.tagged !== false) {
    const s = await get(`/me/messages?$search=${encodeURIComponent(`"STOCK-${n}"`)}&$top=25&${sel}`);
    for (const m of s.value || []) if (String(m.subject || '').includes(tag(n))) seen.set(m.id, m);
  }
  return [...seen.values()].filter((m) => !m.isDraft).map((m) => ({
    id: m.id, subject: m.subject || '',
    from: ((a) => (a.includes('@') ? a : desk.HELLO))((m.from?.emailAddress?.address || '').toLowerCase()),
    at: m.receivedDateTime || m.sentDateTime, text: g.bodyText ? g.bodyText(m.body) : String(m.body?.content || ''),
  })).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

const READ = `You read a flooring supplier's reply to YourFloors' stock check for a customer order.
Report only what the NEWEST message says. in_stock: products they confirm they have (with the count if given).
out_of_stock: products they say are out of stock, short, discontinued or phased out. eta: restock or ready-to-ship date if
given. question: anything WE must answer. summary: one plain sentence for the owner. confident: false if unclear or about
another order.`;
const READ_TOOL = { name: 'submit_reading', description: 'Report what the supplier said.', input_schema: { type: 'object', properties: {
  in_stock: { type: 'array', items: { type: 'string' } }, out_of_stock: { type: 'array', items: { type: 'string' } },
  eta: { type: 'string' }, question: { type: 'string' }, summary: { type: 'string' }, confident: { type: 'boolean' } },
required: ['in_stock', 'out_of_stock', 'summary', 'confident'] } };

async function readReply(n, leg, newest, anthropic) {
  if (!anthropic) { const Anthropic = require('@anthropic-ai/sdk'); anthropic = new Anthropic(); }
  const ctx = `Order ${n}, stock check sent to ${leg.vendorName} for:\n${leg.lines.map((l) => '- ' + lineText(l)).join('\n')}\n\nNEWEST MESSAGE from ${newest.from}:\n${desk.trimQuoted(newest.text).slice(0, 5000)}`;
  const messages = [{ role: 'user', content: ctx }];
  for (let turn = 0; turn < 3; turn++) {
    const res = await anthropic.beta.messages.create({ model: MODEL, max_tokens: 2000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'medium' }, system: READ, tools: [READ_TOOL], messages });
    const use = res.content.find((b) => b.type === 'tool_use' && b.name === 'submit_reading');
    if (use) return use.input;
    if (res.stop_reason === 'refusal') return null;
    messages.push({ role: 'assistant', content: res.content }, { role: 'user', content: 'Call submit_reading now.' });
  }
  return null;
}

function replyMail(n, leg, newest, reading) {
  const lines = leg.lines.map((l) => '  ' + lineText(l)).join('\n');
  const verdict = !reading || reading.confident === false ? 'could not be read with confidence, read it below'
    : (reading.out_of_stock || []).length ? `SHORT: ${reading.out_of_stock.join('; ')}`
      : reading.question ? `they have a question: ${reading.question}` : (reading.in_stock || []).length ? 'IN STOCK' : 'see below';
  return {
    subject: `Stock check #${n}: ${leg.vendorName} replied, ${verdict.slice(0, 70)}`,
    text: `${leg.vendorName} answered the stock check for order #${n}:\n${lines}\n\n`
      + `Reading: ${verdict}\n${reading ? `${reading.summary}${reading.eta ? `\nETA: ${reading.eta}` : ''}\n` : ''}\n`
      + `What ${newest.from} wrote:\n${desk.trimQuoted(newest.text).slice(0, 1500)}\n\n`
      + `The order is still held in the pipeline. In stock: book the freight. Short: offer the customer options.`,
  };
}

// ── The tick ─────────────────────────────────────────────────────────────────
/** opts: { live, only, log, gql, graph, anthropic, now, sendEmail, stateFile }. Never sends unless live. */
async function tick(opts = {}) {
  const live = Boolean(opts.live);
  const log = (s) => (opts.log || console.log)(s);
  const now = opts.now || new Date();
  const gql = opts.gql || require('./shopify-graphql').graphql;
  let g = null; const getG = () => (g = g || opts.graph || desk.graph());
  const sendEmail = opts.sendEmail || ((m) => require('./emailer').sendEmail(m));
  const audit = opts.audit || require('./audit');
  const state = loadState(opts.stateFile); state.orders = state.orders || {};
  const save = () => { if (live) saveState(state, opts.stateFile); };

  const floorState = (opts.floorState !== undefined ? opts.floorState : (desk.loadState().floor || {}));
  let catalog = null; try { catalog = opts.catalog || require('./floor-desk').loadCatalog(); } catch {}
  const floorDeskLive = opts.floorDeskLive !== undefined ? opts.floorDeskLive : process.env.FLOOR_DESK_LIVE === '1';

  const open = await openFlooringOrders(gql, opts.since || SINCE);
  const openSet = new Set(open.map((o) => o.orderNumber));

  // ── INTAKE + ASK
  for (const o of open) {
    const n = o.orderNumber;
    if (opts.only && n !== String(opts.only)) continue;
    const { bySupplier, noContact } = groupFlooring(o.lines);
    if (!Object.keys(bySupplier).length && !noContact.length) continue;
    if (floorDeskOwns({ orderNumber: n, lines: o.lines, floorState, floorDeskLive, catalog })) continue;
    const rec = state.orders[n] || { orderNumber: n, gid: o.gid, dest: o.dest, createdAt: now.toISOString(), legs: {} };
    try {
      for (const { vendor, lines } of Object.values(bySupplier)) {
        if (rec.legs[vendor.key]) continue;
        const leg = { vendorKey: vendor.key, vendorName: vendor.name, to: vendor.to, cc: vendor.cc, lines, vendor };
        const subject = askSubject(n, leg); const text = askText(n, leg, o.dest);
        log(`#${n}: ask ${vendor.name} (${vendor.to.join(', ')}${vendor.cc.length ? ` cc ${vendor.cc.join(', ')}` : ''}): ${lines.map(lineText).join('; ')}`);
        if (!live) continue;
        // Saved BEFORE the send: a crash after sending must never ask the supplier twice. The [STOCK-n] tag search
        // still finds the thread if the conversation id never got recorded.
        const saved = { vendorKey: vendor.key, vendorName: vendor.name, to: vendor.to, cc: vendor.cc, lines, subject,
          askedAt: new Date().toISOString(), conversationId: null, seenIds: [] };
        rec.legs[vendor.key] = saved; state.orders[n] = rec; save();
        const r = await desk.sendNew(getG(), { to: vendor.to, cc: vendor.cc, subject, text });
        saved.conversationId = r.conversationId || null; save();
        audit.log({ action: 'floor-stockcheck-asked', orderNumber: n, vendor: vendor.key, to: vendor.to, lines: lines.map(lineText) });
      }
      const missing = noContact.filter((v) => !(rec.noContactMailed || []).includes(v));
      if (missing.length) {
        log(`#${n}: no supplier contact for ${missing.join(', ')}, telling Mac`);
        if (live) {
          await sendEmail({ to: desk.MAC, subject: `Stock check #${n}: no supplier contact for ${missing.join(', ')}`,
            text: `Order #${n} has flooring from ${missing.join(', ')}, and there is no stock-check contact on file for ${missing.length > 1 ? 'them' : 'it'}, so nothing was sent.\n\n`
              + `${o.lines.filter((l) => missing.includes(l.vendor || 'unknown supplier')).map((l) => '  ' + lineText(l)).join('\n')}\n\n`
              + `Please check stock yourself. Add the contact to VENDORS in lib/floor-stockcheck.js so the next one goes automatically.` });
          rec.noContactMailed = [...(rec.noContactMailed || []), ...missing];
          state.orders[n] = rec; save();
        }
      }
    } catch (e) {
      log(`#${n}: ERROR ${e.message}`);
      audit.log({ action: 'floor-stockcheck-error', orderNumber: n, error: String(e.message).slice(0, 500) });
    }
  }

  // ── WATCH
  for (const rec of Object.values(state.orders)) {
    if (rec.done) continue;
    const n = rec.orderNumber;
    if (opts.only && n !== String(opts.only)) continue;
    if (!openSet.has(n)) { log(`#${n}: fulfilled or cancelled in Shopify, stock check closed`); rec.done = true; rec.doneWhy = 'order no longer open'; save(); continue; }
    for (const leg of Object.values(rec.legs)) {
      if (leg.done) continue;
      if ((now - new Date(leg.askedAt)) / 864e5 > WATCH_DAYS) { leg.done = true; save(); continue; }
      try {
        const thread = await threadFor(getG(), leg, n);
        const ours = (m) => m.from === desk.HELLO || m.from === String(desk.MAC).toLowerCase();
        const fresh = thread.filter((m) => !ours(m) && !leg.seenIds.includes(m.id) && m.at >= leg.askedAt);
        if (fresh.length) {
          const newest = fresh[fresh.length - 1];
          const reading = await readReply(n, leg, newest, opts.anthropic).catch(() => null);
          log(`#${n}: ${leg.vendorName} replied: ${reading ? reading.summary : '(unreadable)'}`);
          if (live) {
            await sendEmail({ to: desk.MAC, ...replyMail(n, leg, newest, reading) });
            leg.seenIds.push(...fresh.map((m) => m.id)); leg.lastReplyAt = newest.at; save();
            audit.log({ action: 'floor-stockcheck-reply', orderNumber: n, vendor: leg.vendorKey, from: newest.from, reading });
          }
          continue;
        }
        const nudge = nextNudge(leg, now);
        if (nudge === 'chase') {
          const last = [...thread].reverse().find(ours);
          log(`#${n}: no answer from ${leg.vendorName} in ${CHASE_AFTER} business days, chasing`);
          if (live && last) {
            await desk.replyInThread(getG(), last.id, { to: leg.to, cc: leg.cc, text: chaseText() });
            leg.chasedAt = new Date().toISOString(); save();
            audit.log({ action: 'floor-stockcheck-chased', orderNumber: n, vendor: leg.vendorKey });
          }
        } else if (nudge === 'quiet') {
          log(`#${n}: still no answer from ${leg.vendorName} after a chase, telling Mac`);
          if (live) {
            await sendEmail({ to: desk.MAC, subject: `Stock check #${n}: ${leg.vendorName} has not answered`,
              text: `${leg.vendorName} has not answered the stock check for order #${n}, asked ${leg.askedAt.slice(0, 10)} and chased ${leg.chasedAt.slice(0, 10)}:\n${leg.lines.map((l) => '  ' + lineText(l)).join('\n')}\n\nA call may be quicker. Subject to look for: ${leg.subject}` });
            leg.quietMailedAt = new Date().toISOString(); save();
          }
        }
      } catch (e) { log(`#${n}: watch error ${e.message}`); }
    }
  }
  return { state };
}

module.exports = { tick, loadState, saveState, groupFlooring, floorDeskOwns, askText, askSubject, nextNudge, replyMail, lineText, VENDORS, FLOOR_TYPES };
