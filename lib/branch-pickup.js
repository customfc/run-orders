/**
 * Branch pickup planner (pure: no I/O, no Prosol, no Shopify). Build plan B;
 * research run-orders.md A.4, shopify-pickup.md section 2.
 *
 * National ProZone pickup is a $0 shipping rate per approved Prosol branch,
 * titled "Pickup: <City> trade counter (ready in 2-4 business days)". Staff-built
 * carts may carry a pickup_location=<CODE> attribute instead. Coast pickups
 * (Sechelt, Powell River) come off our own shelf and need no Prosol PO; branch
 * pickups DO need a PO to that branch, placed as a customer pickup.
 *
 * This module decides, it never acts:
 *   resolvePickup(order, branches)   kind coast_pickup | branch_pickup | null, and the branch
 *   checkStock(lines, code, stock)   READY | NEEDS_TRANSFER | HOLD, per line and overall
 *   planPickup(...)                  both, plus the next step
 *   buildPickupEmail(...)            PO email: customer first and last name and our
 *                                    order number only. No address, phone or email.
 *                                    "CUSTOMER PICKUP (will call)", never carrier
 *                                    wording (that tripped Tecsys once).
 *   transition(record, to)           NEW -> PO_SENT -> READY -> PICKED_UP, or CANCELLED
 *
 * Any pickup signal that can't be resolved to exactly one branch still returns a
 * non-null kind with a hold reason: it is a pickup, so it must never reach the
 * label path, and a human picks the branch.
 *
 * Branch table: the prosol-location-map.json shape (object keyed by id, or an
 * array) of { code, city, province, contact_email, active, non_prosol }, or
 * { branches: [...] } rows with pickup_label, rate_title and enabled
 * (data/trade/pickup-branches.json). A branch is known by its location-map code
 * (map_code, else code): that is the branch returned, the PO branch and the
 * stock key. Its other codes (code, display_code) resolve to it too, so
 * pickup_location=CALS and =WCAS both mean Calgary South (WCAS). Titles match the exact rate title first,
 * then the pickup label, then the city; two hits is a hold, never a guess.
 * Vendor warehouses (non_prosol) are never pickup branches; enabled:false
 * branches (Prosol hasn't agreed yet) are held. Stock: { CODE: { sku: qty } }
 * where qty is a number or { qty } (never Prosol's boolean `available`).
 */

const COAST_CITIES = ['sechelt', 'powell river'];
const KINDS = ['coast_pickup', 'branch_pickup'];
const STATES = ['NEW', 'PO_SENT', 'READY', 'PICKED_UP', 'CANCELLED'];
const TRANSITIONS = {
  NEW: ['PO_SENT', 'CANCELLED'],
  PO_SENT: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: [],
  CANCELLED: [],
};

/** "St. Catharines", "St-Catharines", "ST CATHARINES" -> "st catharines"; accents dropped. */
function normCity(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[.\-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const normCode = (s) => String(s || '').trim().toUpperCase();

function nodes(x) {
  if (!x) return [];
  if (Array.isArray(x)) return x;
  if (Array.isArray(x.nodes)) return x.nodes;
  if (Array.isArray(x.edges)) return x.edges.map((e) => e.node);
  return [];
}

function pushTo(map, key, entry) {
  if (!key) return;
  if (!map.has(key)) map.set(key, []);
  if (!map.get(key).includes(entry)) map.get(key).push(entry);
}

/**
 * Index a branch table by code, by exact rate title, by pickup label and by city.
 * Accepts prosol-location-map.json (object keyed by id), an array, or
 * { branches: [...] } (data/trade/pickup-branches.json: pickup_label,
 * rate_title, enabled). Inactive rows are dropped; enabled:false rows are kept
 * so an order naming one is held, not guessed. Entries are keyed by the
 * location-map code (map_code, else code); code and display_code are aliases.
 */
function indexBranches(table) {
  if (table && table.byCode instanceof Map && table.byAlias instanceof Map) return table;
  const rows = Array.isArray(table) ? table
    : table && Array.isArray(table.branches) ? table.branches
      : Object.values(table || {});
  const byCode = new Map();
  const byAlias = new Map();
  const byTitle = new Map();
  const byLabel = new Map();
  const byCity = new Map();
  for (const r of rows) {
    if (!r || typeof r !== 'object' || r.active === false || !(r.code || r.map_code)) continue;
    const code = normCode(r.map_code || r.code);
    if (byCode.has(code)) continue; // legacy duplicate rows (old_*) share a code
    const city = normCity(r.pickup_city || r.city);
    const label = normCity(r.pickup_label);
    const emails = Array.isArray(r.contact_email) ? r.contact_email : [r.contact_email || r.email].filter(Boolean);
    const entry = {
      code,
      city: r.pickup_label || r.city || null,
      province: r.province || null,
      emails,
      coast: r.coast === true || COAST_CITIES.includes(city) || COAST_CITIES.includes(label),
      vendor: !!r.non_prosol,
      enabled: r.enabled !== false,
    };
    byCode.set(code, entry);
    for (const alias of [r.code, r.display_code].map(normCode)) {
      if (alias && alias !== code && !byAlias.has(alias)) byAlias.set(alias, entry);
    }
    if (r.rate_title) pushTo(byTitle, normCity(r.rate_title), entry);
    pushTo(byLabel, label, entry);
    pushTo(byCity, city, entry);
  }
  return { byCode, byAlias, byTitle, byLabel, byCity };
}

/**
 * "Pickup at our Calgary South trade counter" (the live rates, 2026-10-02), "Pickup at our Sechelt warehouse",
 * "Pickup at our Powell River showroom", or the older "Pickup: Calgary North trade counter (ready in 2-4 business days)"
 * -> { city: "Calgary South" }. Not a pickup title -> null.
 */
function parsePickupTitle(title) {
  const m = String(title || '').match(/^\s*pick\s?-?up\s*(?::|\s+at\s+(?:our\s+)?)\s*(.*)$/i);
  if (!m) return null;
  const city = m[1]
    .split(/\b(?:trade counter|warehouse|showroom)\b/i)[0]
    .split('(')[0]
    .split(/\s+-\s+/)[0]
    .trim();
  return { city };
}

/** Every pickup_location code on the order (custom attributes, note attributes, or a note line). */
function pickupAttributeCodes(order) {
  const out = [];
  const add = (v) => { const c = normCode(v); if (c && !out.includes(c)) out.push(c); };
  const pairs = [
    ...nodes(order.customAttributes).map((a) => [a.key, a.value]),
    ...nodes(order.noteAttributes || order.note_attributes).map((a) => [a.name || a.key, a.value]),
  ];
  for (const [k, v] of pairs) {
    if (String(k || '').trim().toLowerCase() === 'pickup_location') add(v);
    else {
      const m = String(v || '').match(/pickup_location\s*=\s*([A-Za-z0-9_]+)/i);
      if (m) add(m[1]);
    }
  }
  for (const m of String(order.note || '').matchAll(/pickup_location\s*=\s*([A-Za-z0-9_]+)/gi)) add(m[1]);
  return out;
}

function shippingTitles(order) {
  const lines = [order.shippingLine, ...nodes(order.shippingLines), ...nodes(order.shipping_lines)].filter(Boolean);
  return lines.map((l) => l.title || '').filter(Boolean);
}

function branchResult(e, source) {
  if (e.coast) return { kind: 'coast_pickup', branch: e.code, city: e.city, source };
  if (e.vendor) return { kind: 'branch_pickup', branch: null, city: e.city, source, hold: 'not_a_pickup_branch', code: e.code };
  if (!e.enabled) return { kind: 'branch_pickup', branch: null, city: e.city, source, hold: 'branch_not_enabled', code: e.code };
  return { kind: 'branch_pickup', branch: e.code, city: e.city, source };
}

/** A "Pickup:" title: exact rate title first, then the pickup label, then the city. */
function fromTitle(title, city, idx, source) {
  const key = normCity(city);
  if (COAST_CITIES.includes(key)) {
    const coastRow = [...(idx.byLabel.get(key) || []), ...(idx.byCity.get(key) || [])].find((e) => e.coast);
    return { kind: 'coast_pickup', branch: coastRow ? coastRow.code : null, city, source };
  }
  const usable = (list) => (list || []).filter((e) => !e.vendor && !e.coast);
  for (const hits of [usable(idx.byTitle.get(normCity(title))), usable(idx.byLabel.get(key)), usable(idx.byCity.get(key))]) {
    if (hits.length === 1) return branchResult(hits[0], source);
    if (hits.length > 1) return { kind: 'branch_pickup', branch: null, city, source, hold: 'ambiguous_branch' };
  }
  return { kind: 'branch_pickup', branch: null, city, source, hold: 'unknown_branch' };
}

function fromCode(code, idx, source) {
  const e = idx.byCode.get(code) || idx.byAlias.get(code);
  if (!e) return { kind: 'branch_pickup', branch: null, city: null, source, hold: 'unknown_branch', code };
  return branchResult(e, source);
}

/**
 * Classify an order and find its pickup branch.
 * Returns { kind, branch, city, source, hold }. kind null means not a pickup.
 */
function resolvePickup(order, branches) {
  const idx = indexBranches(branches);
  const signals = [];
  for (const t of shippingTitles(order)) {
    const p = parsePickupTitle(t);
    if (p) signals.push(fromTitle(t, p.city, idx, 'shipping_line'));
  }
  for (const c of pickupAttributeCodes(order)) signals.push(fromCode(c, idx, 'attribute'));
  if (!signals.length) {
    // Native checkout pickup: the fulfillment order's method is PICK_UP.
    const fo = nodes(order.fulfillmentOrders).find((f) => f && f.deliveryMethod && f.deliveryMethod.methodType === 'PICK_UP');
    if (fo) {
      const loc = fo.assignedLocation || {};
      const city = (loc.location && loc.location.address && loc.location.address.city) || (loc.address && loc.address.city) || loc.city || '';
      signals.push(fromTitle('', city, idx, 'fulfillment_order'));
    }
  }
  if (!signals.length) return { kind: null, branch: null, city: null, source: null, hold: null };

  const first = signals[0];
  const conflict = signals.some((s) => s.kind !== first.kind || (s.branch || null) !== (first.branch || null));
  if (conflict) return { kind: first.kind, branch: null, city: null, source: 'multiple', hold: 'conflict', signals };
  return {
    kind: first.kind,
    branch: first.branch,
    city: first.city,
    source: first.source,
    hold: first.hold || null,
    ...(first.code ? { code: first.code } : {}),
  };
}

function stockQty(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'object' && v.qty != null) return Number(v.qty) || 0;
  return 0;
}

/**
 * Check order lines against one branch's stock. Lines: { sku, prosolSku?,
 * quantity, nonProsol? }; the Prosol code (prosolSku) is what is looked up.
 * Quantities of the same code on several lines are added up first.
 *   READY           the branch has it all
 *   NEEDS_TRANSFER  short at the branch, the other branches in the map cover the shortfall
 *   HOLD            unmapped, not a Prosol item, no stock data for the branch, or short everywhere
 */
function checkStock(lines, branchCode, stockByBranch) {
  const code = normCode(branchCode);
  const stock = stockByBranch || {};
  const here = code ? stock[code] : null;
  if (!lines || !lines.length) return { status: 'HOLD', reason: 'no_lines', lines: [] };

  const need = new Map();
  for (const l of lines) {
    const k = normCode(l.prosolSku || l.sku);
    if (k && !l.nonProsol) need.set(k, (need.get(k) || 0) + (Number(l.quantity) || 0));
  }
  const byKey = new Map();
  for (const [k, qty] of need) {
    if (!code || !here) { byKey.set(k, { status: 'HOLD', reason: code ? 'no_stock_data' : 'no_branch', have: null }); continue; }
    const have = stockQty(here[k]);
    if (have >= qty) { byKey.set(k, { status: 'READY', have }); continue; }
    const short = qty - have;
    const from = Object.keys(stock)
      .filter((b) => normCode(b) !== code)
      .map((b) => ({ code: normCode(b), qty: stockQty((stock[b] || {})[k]) }))
      .filter((b) => b.qty > 0)
      .sort((a, b) => b.qty - a.qty || a.code.localeCompare(b.code));
    const elsewhere = from.reduce((s, b) => s + b.qty, 0);
    if (elsewhere >= short) byKey.set(k, { status: 'NEEDS_TRANSFER', have, short, transferFrom: from });
    else byKey.set(k, { status: 'HOLD', reason: 'short_in_network', have, short, transferFrom: from });
  }

  const out = lines.map((l) => {
    const k = normCode(l.prosolSku || l.sku);
    const base = { sku: l.sku || null, prosolSku: k || null, quantity: Number(l.quantity) || 0 };
    if (!k) return { ...base, status: 'HOLD', reason: 'unmapped' };
    if (l.nonProsol) return { ...base, status: 'HOLD', reason: 'non_prosol' };
    return { ...base, needTotal: need.get(k), ...byKey.get(k) };
  });
  const status = out.some((l) => l.status === 'HOLD') ? 'HOLD'
    : out.some((l) => l.status === 'NEEDS_TRANSFER') ? 'NEEDS_TRANSFER'
      : 'READY';
  return { status, branch: code || null, lines: out };
}

/**
 * The whole decision for one order. next:
 *   not_pickup   ship as usual
 *   coast        Coast pickup off our shelf: no Prosol PO (project 01's path)
 *   hold         a human decides (hold reason, or stock HOLD)
 *   send_po      PO to the branch as a customer pickup (transfer=true: ask for a transfer in)
 */
function planPickup(order, { branches, lines, stock } = {}) {
  const pick = resolvePickup(order, branches);
  if (!pick.kind) return { next: 'not_pickup', pickup: pick };
  if (pick.kind === 'coast_pickup') return { next: pick.hold ? 'hold' : 'coast', reason: pick.hold || null, pickup: pick };
  if (pick.hold) return { next: 'hold', reason: pick.hold, pickup: pick };
  const s = checkStock(lines, pick.branch, stock);
  if (s.status === 'HOLD') return { next: 'hold', reason: 'stock', pickup: pick, stock: s };
  return { next: 'send_po', transfer: s.status === 'NEEDS_TRANSFER', pickup: pick, stock: s };
}

function customerName(order) {
  const c = order.customer || {};
  const b = order.billingAddress || {};
  const first = String(c.firstName || b.firstName || '').trim();
  const last = String(c.lastName || b.lastName || '').trim();
  return [first, last].filter(Boolean).join(' ');
}

function branchLabel(branch) {
  if (!branch) return '';
  if (typeof branch === 'string') return normCode(branch);
  return branch.city ? `${branch.city} (${normCode(branch.code)})` : normCode(branch.code);
}

/**
 * The customer-pickup PO email to the branch. Only the customer's first and last
 * name and our order number leave this function: the order's address, phone and
 * email are never read. branch: { code, city } or a code. stock: checkStock()
 * result, to ask for a transfer on short lines.
 */
function buildPickupEmail({ order, branch, lines, poNumber = null, stock = null }) {
  const name = customerName(order || {});
  if (!name) throw new Error('buildPickupEmail: a customer pickup needs the customer first and last name');
  const orderName = String((order && order.name) || '').trim();
  if (!orderName) throw new Error('buildPickupEmail: order number required');
  const where = branchLabel(branch);
  if (!where) throw new Error('buildPickupEmail: branch required');
  const items = (lines || []).map((l) => `  ${normCode(l.prosolSku || l.sku)} x ${Number(l.quantity) || 0}`);

  const body = [
    `CUSTOMER PICKUP (will call) at ${where}`,
    '',
    `Customer: ${name}`,
    `Our order: ${orderName}`,
    ...(poNumber ? [`Our PO: ${poNumber}`] : []),
    '',
    'Items:',
    ...items,
  ];
  const short = stock && stock.lines ? stock.lines.filter((l) => l.status === 'NEEDS_TRANSFER') : [];
  if (short.length) {
    body.push('', 'Short at this branch, please transfer in before the customer comes:');
    const seen = new Set();
    for (const l of short) {
      if (seen.has(l.prosolSku)) continue;
      seen.add(l.prosolSku);
      body.push(`  ${l.prosolSku}: need ${l.needTotal}, branch shows ${l.have}`);
    }
  }
  body.push(
    '',
    'Please hold this order for the customer named above to collect at your counter. Do not ship it.',
    'Please reply to this email when it is ready for the customer to collect, and again once they have collected it.',
  );
  return {
    subject: `CUSTOMER PICKUP (will call) at ${where}: order ${orderName}${poNumber ? `, PO ${poNumber}` : ''}`,
    body: body.join('\n'),
  };
}

function canTransition(from, to) {
  return !!(TRANSITIONS[from] && TRANSITIONS[from].includes(to));
}

function newPickupRecord({ orderId = null, orderName = null, kind = 'branch_pickup', branch = null } = {}, at = new Date()) {
  if (!KINDS.includes(kind)) throw new Error(`unknown pickup kind: ${kind}`);
  return { orderId, orderName, kind, branch: branch ? normCode(branch) : null, state: 'NEW', history: [{ to: 'NEW', at: new Date(at).toISOString() }] };
}

/** Move a pickup record to a new state. Illegal moves throw; the record is not mutated. */
function transition(record, to, { at = new Date(), note = null } = {}) {
  if (!record || !STATES.includes(record.state)) throw new Error('transition: not a pickup record');
  if (!canTransition(record.state, to)) throw new Error(`transition: ${record.state} -> ${to} is not allowed`);
  const step = { from: record.state, to, at: new Date(at).toISOString(), ...(note ? { note } : {}) };
  return { ...record, state: to, history: [...(record.history || []), step] };
}

/**
 * Shopify cancelled the order. What now?
 *   NEW               cancel, nothing went to Prosol
 *   PO_SENT / READY   cancel, and email Mac to cancel with the branch and cancel the PO
 *   PICKED_UP         no state change; the goods are gone, Mac handles the refund
 *   CANCELLED         nothing
 */
function cancelPlan(record) {
  switch (record && record.state) {
    case 'NEW': return { to: 'CANCELLED', emailMac: false, reason: 'cancelled before the PO' };
    case 'PO_SENT':
    case 'READY': return { to: 'CANCELLED', emailMac: true, reason: 'cancel with the branch and cancel the PO' };
    case 'PICKED_UP': return { to: null, emailMac: true, reason: 'cancelled after pickup' };
    default: return { to: null, emailMac: false, reason: 'already cancelled' };
  }
}

/**
 * What did the branch reply on a counter pickup? Scarborough answered #1416's pickup email "Its ready for pick up"
 * three hours after the PO (2026-10-16) and nothing read it, so the customer heard nothing all weekend. The same email
 * asks them to reply again once the customer has collected it (Mac 2026-10-19: read that too).
 * messages: [{ id, from, subject, receivedAt, text }] from hello@. Only Prosol counts, and not Kaitlyn: her "please have
 * this order allocated and ready for customer pick up" asks the branch, it doesn't answer. Quoted mail is cut off.
 * asks: [{ kind: 'ready' | 'pickedUp', at }] = the questions we put on the thread ("is it ready yet?" / "has the
 *   customer picked it up yet?", Mac 2026-11-04). A reply after one may be a bare "Yes" / "Not yet": "Yes" answers the
 *   latest question before it, "Not yet" is notYet (we ask again later, Mac isn't bothered), and anything else after a
 *   question goes to Mac as unsure, because they answered us and we couldn't read it.
 * -> { ready?, pickedUp?, unsure?, notYet? } or null. ready / pickedUp: a plain "it's ready" / "picked up". unsure: the
 *    latest reply that says either with a condition, a date or a question ("not picked up yet"), when nothing plain came
 *    after it (Mac decides). Each msg gets .reply (the new text only, signature cut off).
 */
const QUOTE_START = /^\s*(_{5,}|-{5,}|-----Original|From:\s|Sent:\s|On .+wrote:)/m;
// The sign-off line on its own ("Thanks", "regards,", "Cheers,"): Vaughan's signature carries "Please advise that orders
// for next day delivery..." and "we require two hours notice to pre-pick orders", which must never be read as the reply.
const SIGN_OFF = /^[ \t]*(thanks|thank you|thx|cheers|regards|best|best regards|kind regards|warm regards|sincerely)[ \t,.!]*$/im;
const GREETING = /^(hi|hello|hey|good (morning|afternoon|evening)|morning|afternoon)\b[^\n]*$/i;
// "please find the confirmation attached" is a courtesy, not a condition.
const COURTESY = /please (find|see)\b[^.\n]*attach\w*|\bno (problem|worries)\b/gi;
// Burnaby 2026-11-25 on #1493: "allocated and is ready to go when the customer is here". Waiting on the customer to
// arrive is not a condition on the order, so that clause is dropped before the not-plain check ("will", "tomorrow" or
// "?" elsewhere still send it to Mac).
const WHEN_CUSTOMER = /\b(?:when|whenever|once)\s+(?:the\s+|your\s+)?(?:customer|client|he|she|they)(?:\s+(?:is|are)|'s|'re)?\s+(?:here|in|in store|arrives?|comes?(?:\s+(?:in|by))?|gets?\s+here|shows?\s+up|stops?\s+(?:in|by)|drops?\s+(?:in|by))\b/gi;
// "picked up" / "collected", but not "ready to be picked up", "can get collected", "being picked up".
const PICKED_UP = /(?<!\b(?:be|to|get|being)\s)\b(picked|collected)\b/i;
// Vaughan 2026-11-04 on #1445: "Your order is confirmed for pick up" (Mac: that counts as ready).
const READY = /\b(ready|confirmed for pick\s*-?\s*up|all set|good to go)\b/i;
const NOT_PLAIN_READY = /n't\b|\b(not|no|yet|will|should|once|when|until|after|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|eta|please|missing|short|back\s*order\w*|partial\w*)\b|\?/i;
const AFFIRM = /^(yes|yep|yup|yeah|ya|yes sir|done|gone|confirmed|correct|all set|good to go)\b/i;
const NEGATIVE = /\b(not yet|nope|no\b|hasn'?t|has not|haven'?t|not ready|still here|still waiting|still sitting)/i;
const AUTO_REPLY = /^(automatic reply|auto[- ]?reply|out of office)/i;
const AUTO_TEXT = /thank you for contacting the order desk|please allow 24 hours for a response/i;

/**
 * Prosol's own order number for our pickup, from the thread: Kaitlyn posts "Order #6962531 for customer pick up" when
 * she enters it. Prosol numbers are 7 digits (ours are 4, and "Our order: #1422" in our quoted email has a colon), and
 * only new text from @prosol.ca counts. -> '6962531' or null.
 */
function prosolOrderNumber(messages) {
  for (const m of [...(messages || [])].sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)))) {
    if (!/@prosol\.ca$/i.test(m.from || '')) continue;
    const text = String(m.text || '');
    const cut = text.search(QUOTE_START);
    const hit = (cut >= 0 ? text.slice(0, cut) : text).match(/\border\s*#\s*(\d{7})\b/i);
    if (hit) return hit[1];
  }
  return null;
}

function readBranchReply(messages, { orderName, ignore = [], asks = [] } = {}) {
  const skip = new Set(ignore.map((e) => String(e).toLowerCase()));
  const nameRe = new RegExp(`${String(orderName).replace(/[^\w#]/g, '')}(?!\\d)`);
  const qs = (asks || []).filter((a) => a && a.at && a.kind).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const out = {};
  const mine = (messages || [])
    .filter((m) => /@prosol\.ca$/i.test(m.from || '') && !skip.has(String(m.from).toLowerCase()) && nameRe.test(m.subject || ''))
    .filter((m) => !AUTO_REPLY.test(String(m.subject || '').replace(/^\s*(re|fw|fwd):\s*/i, '')) && !AUTO_TEXT.test(m.text || ''))
    .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
  for (const m of mine) {
    let text = String(m.text || '').replace(/\r/g, '');
    const cut = text.search(QUOTE_START);
    if (cut >= 0) text = text.slice(0, cut);
    const sig = text.search(SIGN_OFF);
    if (sig >= 0) text = text.slice(0, sig);
    const reply = text.trim();
    const body = reply.replace(COURTESY, '').replace(WHEN_CUSTOMER, '');
    const firstLine = body.split('\n').map((l) => l.trim()).filter((l) => l && !GREETING.test(l))[0] || '';
    const ask = qs.filter((a) => String(a.at) <= String(m.receivedAt)).pop() || null;
    const msg = { ...m, reply };
    if (ask && NEGATIVE.test(body) && !AFFIRM.test(firstLine)) { out.notYet = { ...msg, kind: ask.kind }; continue; }
    const what = PICKED_UP.test(body) ? 'pickedUp' : READY.test(body) ? 'ready' : ask && AFFIRM.test(firstLine) ? ask.kind : null;
    if (!what) { if (ask && reply) out.unsure = msg; continue; }
    if (NOT_PLAIN_READY.test(body)) { out.unsure = msg; continue; }
    out[what] = out[what] || msg;
    delete out.unsure;
    delete out.notYet;
  }
  return Object.keys(out).length ? out : null;
}

// The customer answering one of our pickup emails ("Re: Your order #1445 is waiting for you") to say they already
// have it (Mac 2026-11-09: Fabio wrote back "It was picked up on Friday last week" and the runner kept going, because
// only @prosol.ca replies counted). Stricter than the branch reader: a plain past-tense "picked up" or "collected",
// and nothing that reads as a question, a plan or a not-yet.
const CUSTOMER_NOT_DONE = /\?|n't\b|\b(not|never|will|going to|gonna|can i|could i|when|tomorrow|later|plan|planning|today\s+at|this (afternoon|evening))\b/i;

/** -> the customer's message saying they have it ({ ...message, reply }), or null. */
function readCustomerReply(messages, { orderName, customerEmail } = {}) {
  const who = String(customerEmail || '').trim().toLowerCase();
  if (!who) return null;
  const nameRe = new RegExp(`${String(orderName).replace(/[^\w#]/g, '')}(?!\\d)`);
  const mine = (messages || [])
    .filter((m) => String(m.from || '').trim().toLowerCase() === who && nameRe.test(m.subject || ''))
    .filter((m) => !AUTO_REPLY.test(String(m.subject || '').replace(/^\s*(re|fw|fwd):\s*/i, '')))
    .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
  for (const m of mine) {
    let text = String(m.text || '').replace(/\r/g, '');
    const cut = text.search(QUOTE_START);
    if (cut >= 0) text = text.slice(0, cut);
    const sig = text.search(SIGN_OFF);
    if (sig >= 0) text = text.slice(0, sig);
    const reply = text.trim();
    if (PICKED_UP.test(reply) && !NEGATIVE.test(reply) && !CUSTOMER_NOT_DONE.test(reply)) return { ...m, reply };
  }
  return null;
}

module.exports = {
  // reply-reading pieces lib/counter-returns.js reuses for "has the return come in?"
  QUOTE_START, SIGN_OFF, GREETING, COURTESY, AFFIRM, NEGATIVE, AUTO_REPLY, AUTO_TEXT,
  readBranchReply,
  readCustomerReply,
  prosolOrderNumber,
  COAST_CITIES,
  KINDS,
  STATES,
  TRANSITIONS,
  normCity,
  indexBranches,
  parsePickupTitle,
  pickupAttributeCodes,
  resolvePickup,
  checkStock,
  planPickup,
  buildPickupEmail,
  canTransition,
  newPickupRecord,
  transition,
  cancelPlan,
};
