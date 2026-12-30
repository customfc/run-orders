'use strict';
/**
 * Supplier stock: when Unifloor tells us a stock count in any email to hello@yourfloors.ca, put that number on the shop.
 *
 * Why (Mac 2026-12-30): "when unifloor confirms stock like they just did for limestone. we should update the shop site
 * with that stock". Shania wrote "Current stock of Dryback Limestone is 6400sf" on the #1533 sample thread, eight
 * minutes after the sample desk had shipped and closed that order, so nothing read it. Every Unifloor floor carries a
 * placeholder of 2000 boxes. So this watches the mailbox, not one order's thread.
 *
 * Pure: scripts/trade/supplier-stock-sync.js does the reading and writing.
 *
 * What moves the number: only a TOTAL count, in square feet or boxes, that the supplier wrote themselves, for a product
 * we can name by SKU. The reader (Claude) must quote the sentence, and code checks that the quote is really in the
 * email and the number is really in the quote. Everything else changes nothing:
 *   "yes we have 4 boxes" (enough for an order, not a total)   -> no change
 *   "we have all of these in stock" (no number)                -> no change
 *   out of stock / discontinued                                -> Mac gets one email if it is still for sale. The rule
 *                                                                 is DRAFT, not 0 (Mac 2026-10-05), and that is his call.
 *
 * Where it goes: boxes = floor(sq ft / sq ft per box), at Vancouver Warehouse (Unifloor ships from Richmond). The
 * Calgary number becomes their Calgary count if they gave one, else 0, so a placeholder can't sit beside a real count.
 */

const LOC = {
  vancouver: 'Vancouver Warehouse',
  calgary: 'Calgary Warehouse',
};
const MAX_BOXES = 5000; // a bigger answer is a misread unit, not a stock count

const SUPPLIERS = [
  { key: 'unifloor', name: 'Unifloor', from: /@unifloor\.ca$/i, vendors: ['Unifloor', 'AquaFix'] },
];
const supplierFrom = (address) => SUPPLIERS.find((s) => s.from.test(String(address || '').trim())) || null;

/** Only what the sender wrote: cut the quoted thread and the signature block (their signature is full of numbers). */
function newText(body) {
  let t = String(body || '').replace(/\r/g, '').replace(/\u00a0/g, ' ');
  const quoted = t.search(/\n\s*(From: .+\n\s*(Sent|Date): |On .+ wrote:|-----Original Message-----|_{10,})/);
  if (quoted > 0) t = t.slice(0, quoted);
  const signature = t.search(/\n\s*(Warm regards|Best regards|Kind regards|Best wishes|\*?Pick Up Reminder|UNIFLOOR Trading)/i);
  if (signature > 0) t = t.slice(0, signature);
  return t.trim();
}

/** Worth a paid read? A stock answer has a number, or a word about having or not having the goods. */
const mightBeStock = (text) => /\d|stock|availab|discontinu|phased? out|sold out|run out|we have|don.t have/i.test(text);

const saidIt = (text, quote) => squash(text).includes(squash(quote));
const squash = (s) => String(s || '').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();

/** Every number written in a sentence: 6400, 6,400, 5.5k. */
function numbersIn(quote) {
  return [...String(quote || '').matchAll(/(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(k\b|k(?=\s*(?:sq|sf)))?/gi)]
    .map((m) => Number(m[1].replace(/,/g, '') + (m[2] || '')) * (m[3] ? 1000 : 1));
}

const UNIT_WORDS = {
  sqft: /sf\b|sft\b|sq\.? ?f|square f|sqft/i,
  box: /\bbox|\bctn|\bcarton|\bcase|\bcs\b/i,
};

/**
 * One count the reader found -> what to write, or why not.
 * count: { sku, quantity, unit: 'sqft'|'box', kind: 'total'|'enough_for_order', warehouse: 'richmond'|'calgary'|'not said', quote }
 * product: { sku, title, status, sqftPerBox }
 */
function judgeCount(count, { text, product }) {
  if (!product) return { ok: false, why: `no product on the shop with SKU ${count.sku}` };
  if (product.status !== 'ACTIVE') return { ok: false, why: `${product.title} is not on sale (${product.status})` };
  if (count.kind !== 'total') return { ok: false, why: 'they confirmed an order, not a total count' };
  if (!count.quote || !saidIt(text, count.quote)) return { ok: false, why: 'the quoted sentence is not in the email' };
  const qty = Number(count.quantity);
  if (!(qty > 0)) return { ok: false, why: 'no count above zero' };
  if (!numbersIn(count.quote).some((n) => Math.abs(n - qty) < 0.01)) return { ok: false, why: `${qty} is not in the quoted sentence` };
  if (!UNIT_WORDS[count.unit] || !UNIT_WORDS[count.unit].test(count.quote)) return { ok: false, why: 'they did not say square feet or boxes' };
  const per = Number(product.sqftPerBox);
  if (count.unit === 'sqft' && !(per > 0)) return { ok: false, why: `${product.title} has no square feet per box on the shop` };
  const boxes = Math.floor(count.unit === 'sqft' ? qty / per + 1e-9 : qty);
  if (boxes < 1) return { ok: false, why: `${qty} ${count.unit} is less than one box` };
  if (boxes > MAX_BOXES) return { ok: false, why: `${boxes} boxes is too many to believe` };
  return { ok: true, boxes, sqft: per > 0 ? Math.round(boxes * per) : null, warehouse: count.warehouse === 'calgary' ? 'calgary' : 'vancouver' };
}

/**
 * All the accepted counts for one product in one email -> inventory writes.
 * levels: [{ location, locationId, available }]. A level the product isn't stocked at is never created.
 */
function planWrites(accepted, levels) {
  const want = { vancouver: 0, calgary: 0 };
  for (const a of accepted) want[a.warehouse] = a.boxes;
  const writes = []; const missing = [];
  for (const [k, name] of Object.entries(LOC)) {
    const l = levels.find((x) => x.location === name);
    if (!l) { if (want[k] > 0) missing.push(name); continue; }
    if (l.available !== want[k]) writes.push({ location: name, locationId: l.locationId, from: l.available, to: want[k] });
  }
  return { writes, missing };
}

/** The same SKU twice for one warehouse with different numbers: don't guess. */
function conflicting(accepted) {
  const by = {};
  for (const a of accepted) { if (by[a.warehouse] !== undefined && by[a.warehouse] !== a.boxes) return true; by[a.warehouse] = a.boxes; }
  return false;
}

const READ = `You read emails a flooring supplier sent to YourFloors, an online flooring store, and pull out stock information.
Report only what the NEWEST message itself says. The earlier emails are context for which product "this" or "it" means.
Never work out, add up or guess a number.

counts: one entry per product they give a number for.
  sku: from the product list. The same colour name is often sold in several constructions (dryback / glue down, LVP 5 mm
    click, SPC 6.5 mm), so match the construction too. If you can't tell which one they mean, leave it out and set
    confident to false.
  quantity and unit: exactly as they wrote them (6400sf = 6400 sqft, 5.5k sft = 5500 sqft, 40 ctn = 40 box).
  kind: "total" when it is how much they have in stock. "enough_for_order" when they are only confirming the amount we
    asked for ("yes we have 4 boxes" after we asked for 4).
  warehouse: richmond, calgary, or "not said".
  quote: their exact words containing the number, copied character for character.
out: products they say are out of stock, discontinued or being phased out. A statement about a whole collection means every
  product in it from the list. quote their exact words. discontinued: true if it is not coming back. eta if they gave one.
confident: false if anything about which product or what the number means is unclear.
Weights, box sizes, prices, phone numbers, order numbers and pickup numbers are not stock counts.`;

const READ_TOOL = {
  name: 'submit_stock',
  description: 'Report the stock information in the newest message.',
  input_schema: {
    type: 'object',
    properties: {
      counts: { type: 'array', items: { type: 'object', properties: {
        sku: { type: 'string' }, quantity: { type: 'number' }, unit: { type: 'string', enum: ['sqft', 'box'] },
        kind: { type: 'string', enum: ['total', 'enough_for_order'] }, warehouse: { type: 'string', enum: ['richmond', 'calgary', 'not said'] },
        quote: { type: 'string' } }, required: ['sku', 'quantity', 'unit', 'kind', 'warehouse', 'quote'] } },
      out: { type: 'array', items: { type: 'object', properties: {
        sku: { type: 'string' }, discontinued: { type: 'boolean' }, eta: { type: 'string' }, quote: { type: 'string' } },
      required: ['sku', 'discontinued', 'quote'] } },
      confident: { type: 'boolean' },
    },
    required: ['counts', 'out', 'confident'],
  },
};

/** What the reader is shown. products: the supplier's shop products, drafts included so a match to one is recognised. */
function readContext({ message, text, earlier, products }) {
  return [
    'PRODUCTS (sku | name | size | square feet per box):',
    ...products.map((p) => `${p.sku} | ${p.title} | ${p.size || ''} | ${p.sqftPerBox || ''}`),
    '', 'EARLIER EMAILS IN THIS THREAD (oldest first):',
    ...earlier.slice(-4).map((m) => `--- ${m.at} from ${m.from}\n${newText(m.text).slice(0, 1500)}`),
    '', `NEWEST MESSAGE (${message.at}, from ${message.from}, subject "${message.subject}"):`, text.slice(0, 4000),
  ].join('\n');
}

module.exports = { LOC, MAX_BOXES, SUPPLIERS, supplierFrom, newText, mightBeStock, saidIt, numbersIn, judgeCount, planWrites, conflicting, READ, READ_TOOL, readContext };
