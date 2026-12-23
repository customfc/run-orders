/**
 * Automayt domain operations for run-orders — the Automayt side of what
 * lib/shopify-sf.js, lib/amazon-po.js and lib/fba-po-sender.js do in Salesforce.
 *
 * Fixed records (house customers, vendors, locations) are found through
 * external refs under system "run-orders", never hard-coded Automayt ids, so
 * the same code runs on beta1, staging and production. Map them once per
 * environment with mapRef (PUT /external-refs).
 *
 * Every write derives its Idempotency-Key from run-orders' own ids, and a 409
 * `duplicate` is treated as "already done": the existing record is read back
 * and returned with `duplicate: true`. A failed dedupe read throws; it never
 * means "no match" (the 2026-07-24 duplicate-PO lesson).
 */

const am = require('./automayt');

const REF_SYSTEM = process.env.AUTOMAYT_REF_SYSTEM || 'run-orders';

const FIXED_REFS = {
  shopifyCustomer:   { entity: 'customer', path: '/customers', key: 'shopify-house' },
  amazonCustomer:    { entity: 'customer', path: '/customers', key: 'amazon-house' },
  prosolVendor:      { entity: 'vendor',   path: '/vendors',   key: 'prosol' },
  treecoVendor:      { entity: 'vendor',   path: '/vendors',   key: 'treeco' },
  torlysVendor:      { entity: 'vendor',   path: '/vendors',   key: 'torlys' },
  secheltWarehouse:  { entity: 'location', path: '/locations', key: 'sechelt-warehouse' },
  amazonFulfillment: { entity: 'location', path: '/locations', key: 'amazon-fulfillment' },
};

const AMAZON_PERIOD_DAYS = 14;

// ── Test-only settings ───────────────────────────────────────────────────────
// Rehearsals on beta1/staging may need two things production never does:
//   AUTOMAYT_REF_OVERRIDES   JSON {refName: automaytId}, consulted before the
//                            external-ref lookup, for records the environment
//                            lacks (an external ref can never be re-pointed,
//                            so stand-ins are passed by id, not mapped).
//   AUTOMAYT_TEST_CODE_PREFIX  prefixed onto every vendor code and item number
//                            looked up or created, so rehearsal items never
//                            collide with CFC's real catalogue.
// Both are refused outright against the production API.
function testSettings() {
  const overridesRaw = process.env.AUTOMAYT_REF_OVERRIDES || '';
  const codePrefix = process.env.AUTOMAYT_TEST_CODE_PREFIX || '';
  if ((overridesRaw || codePrefix) && /\/\/app\.automayt\.com\//.test(am.config().base + '/')) {
    throw new Error('AUTOMAYT_REF_OVERRIDES / AUTOMAYT_TEST_CODE_PREFIX are test-only and refused on production');
  }
  let overrides = {};
  if (overridesRaw) {
    try { overrides = JSON.parse(overridesRaw); } catch { throw new Error('AUTOMAYT_REF_OVERRIDES is not valid JSON'); }
  }
  return { overrides, codePrefix };
}

const withPrefix = (code) => {
  const { codePrefix } = testSettings();
  return code && codePrefix && !String(code).startsWith(codePrefix) ? `${codePrefix}${code}` : code;
};

// ── Fixed records ────────────────────────────────────────────────────────────

const refCache = new Map();

function refMatches(record, key) {
  return (record.external_refs || []).some((r) => r.system === REF_SYSTEM && r.external_id === key);
}

/** Automayt id of a fixed record, e.g. resolveRef('prosolVendor'). Throws when unmapped. */
async function resolveRef(name) {
  const def = FIXED_REFS[name];
  if (!def) throw new Error(`resolveRef: unknown ref ${name}`);
  if (refCache.has(name)) return refCache.get(name);
  const { overrides } = testSettings();
  if (overrides[name]) {
    refCache.set(name, overrides[name]);
    return overrides[name];
  }

  let rows;
  if (def.entity === 'location') {
    // /locations has no external_ref filter; the list is short, so filter here.
    rows = (await am.listAll('/locations', {}, { max: 500 })).filter((l) => refMatches(l, def.key));
  } else {
    const { data } = await am.get(def.path, { external_ref: def.key, system: REF_SYSTEM });
    rows = (data && data.data) || [];
  }
  if (rows.length !== 1) {
    throw new Error(`Automayt ${def.entity} "${REF_SYSTEM}:${def.key}" resolved to ${rows.length} records; map it once with mapRef (PUT /external-refs)`);
  }
  refCache.set(name, rows[0].id);
  return rows[0].id;
}

/** Map a fixed record. Safe to repeat; refuses to re-point an existing mapping (409). */
async function mapRef(name, id) {
  const def = FIXED_REFS[name];
  if (!def) throw new Error(`mapRef: unknown ref ${name}`);
  const res = await am.put('/external-refs', { system: REF_SYSTEM, entity_type: def.entity, external_id: def.key, id }, `map-${REF_SYSTEM}-${def.entity}-${def.key}`);
  refCache.set(name, id);
  return res.data;
}

// ── Contacts ─────────────────────────────────────────────────────────────────

/**
 * Contact to put on an order, or null. Automayt refuses (422) a contact that
 * belongs to a different customer, and a missing contact must never block an
 * order, so only a contact with no customer or the order's own customer is
 * returned. Several matches → null rather than a guess.
 */
async function findOrderContact(email, customerId) {
  if (!email) return null;
  const { data } = await am.get('/contacts', { email });
  const usable = ((data && data.data) || []).filter((c) => !c.customer_id || c.customer_id === customerId);
  return usable.length === 1 ? usable[0] : null;
}

// ── Items ────────────────────────────────────────────────────────────────────

/**
 * Lookup candidates for one code, most-stripped first, mirroring the
 * Salesforce lookup order (project_prosol_sku_slashes). Automayt already
 * ignores case, spaces and dashes; slashes are tried both ways.
 */
function codeVariants(code) {
  const s = String(code || '').trim();
  if (!s) return [];
  return [...new Set([s.replace(/[\/-]/g, ''), s])];
}

/**
 * Item-number forms to try, as given first. The 2026-11-01 import numbered every
 * Salesforce item PRD- plus its old Name padded to six digits (SF 11564 is
 * PRD-011564, SF 1530 is PRD-001530), so an all-digit old Name (often the Shopify
 * SKU) also tries that form. #1441's SKU 11564 found nothing without it, 2026-11-02.
 */
function itemNumberVariants(itemNumber) {
  const s = String(itemNumber || '').trim();
  if (!s) return [];
  return /^\d{1,6}$/.test(s) ? [s, `PRD-${s.padStart(6, '0')}`] : [s];
}

/**
 * Resolve many items in one batch call (≤ 500 lookups).
 * entries: [{ key, candidates: [{ vendorCode } | { itemNumber }, ...] }] in
 * priority order (each vendor code expands to its variants), or the shorthand
 * { key, vendorCodes: [...], itemNumbers: [...] } meaning every vendor code
 * first, then every item number.
 * Returns Map key → { status: 'matched'|'ambiguous'|'not_found', item, candidates }.
 * The first candidate that is not not_found decides; ambiguous is never resolved
 * by picking one, it is reported for a person to settle.
 */
async function resolveItems(entries) {
  const lookups = [];
  const seen = new Map(); // dedupe identical lookups across entries
  const add = (lookup) => {
    const k = JSON.stringify(lookup);
    if (!seen.has(k)) seen.set(k, lookups.push(lookup) - 1);
    return seen.get(k);
  };
  const plan = entries.map((e) => {
    const ordered = e.candidates || [
      ...(e.vendorCodes || []).map((vendorCode) => ({ vendorCode })),
      ...(e.itemNumbers || []).map((itemNumber) => ({ itemNumber })),
    ];
    const idx = [];
    for (const c of ordered) {
      if (c.vendorCode) {
        for (const vc of codeVariants(c.vendorCode)) idx.push(add({ vendor_code: withPrefix(vc) }));
      } else if (c.itemNumber) {
        for (const n of itemNumberVariants(c.itemNumber)) idx.push(add({ item_number: withPrefix(n) }));
      }
    }
    return { key: e.key, idx: [...new Set(idx)] };
  });
  if (lookups.length > 500) throw new Error(`resolveItems: ${lookups.length} lookups exceeds the 500 batch limit`);

  const results = lookups.length ? (await am.post('/items/batch-lookup', { lookups })).data.results : [];
  const out = new Map();
  for (const { key, idx } of plan) {
    let verdict = { status: 'not_found', item: null, candidates: [] };
    for (const i of idx) {
      const r = results[i];
      if (!r || r.status === 'not_found') continue;
      verdict = r.status === 'matched'
        ? { status: 'matched', item: r.items[0], candidates: r.items, via: r.input }
        : { status: 'ambiguous', item: null, candidates: r.items || [], via: r.input };
      break;
    }
    out.set(key, verdict);
  }
  return out;
}

/** One item by id, or null when Automayt has no such item (404). Other errors throw. */
async function getItem(id) {
  if (!id) return null;
  try {
    const { data } = await am.get(`/items/${encodeURIComponent(id)}`);
    return data || null;
  } catch (err) {
    if (err instanceof am.AutomaytError && (err.status === 404 || err.code === 'not_found')) return null;
    throw err;
  }
}

/** True when an item can no longer be ordered: discontinued, inactive, archived or deleted. */
function isInactiveItem(item) {
  if (!item) return true;
  if (item.active === false || item.is_active === false) return true;
  if (/^(inactive|archived|deleted|discontinued)$/i.test(String(item.status || '').trim())) return true;
  if (/discontinued/i.test(String(item.stock_status || ''))) return true;
  return !!(item.archived_at || item.deleted_at);
}

/**
 * The fields a person (or Opus) compares to tell same-code items apart.
 * Production item shape (2026-11-01 dump): default_vendor { id, name,
 * account_number }, cost { real_cost, real_cost_source, landed_cost,
 * vendor_cost } as strings ('0.0000' when unknown), active, stock_status.
 */
function itemSummary(item) {
  const c = item.cost && typeof item.cost === 'object' ? item.cost : {};
  const positive = (v) => (v != null && Number(v) > 0 ? String(v) : null);
  const cost = positive(c.real_cost) ?? positive(c.vendor_cost) ?? positive(c.landed_cost)
    ?? (typeof item.cost === 'string' || typeof item.cost === 'number' ? positive(item.cost) : null);
  const dv = item.default_vendor;
  const vendor = (dv && (dv.name || dv.id)) || (item.vendor && (item.vendor.name || item.vendor.id)) || item.vendor_name || item.vendor_id || null;
  const dates = Object.fromEntries(Object.entries(item).filter(([k, v]) => /(_at|_date)$/.test(k) && v));
  return {
    id: item.id,
    item_number: item.item_number ?? null,
    vendor_code: item.vendor_code ?? null,
    description: item.description ?? null,
    stocking_unit: item.stocking_unit ?? item.unit ?? null,
    cost: cost ?? null,
    retail_price: item.retail_price ?? null,
    vendor,
    stock_status: item.stock_status ?? null,
    ...(item.active != null ? { active: item.active } : {}),
    ...(item.status ? { status: item.status } : {}),
    ...(item.box_quantity != null ? { box_quantity: item.box_quantity } : {}),
    ...dates,
  };
}

let categoryCache = null;
async function categoryIdByName(name) {
  if (!categoryCache) categoryCache = await am.listAll('/product-categories', {}, { max: 500 });
  const hit = categoryCache.find((c) => c.name.toLowerCase() === String(name).toLowerCase());
  if (!hit) throw Object.assign(new Error(`Automayt has no product category "${name}"`), { code: 'category_missing' });
  return hit.id;
}

/**
 * categoryIdByName, but a category this environment lacks (production has no
 * "Adhesive", 2026-11-01) falls back to `fallback` with a warning instead of
 * failing. A missing fallback, or a failed category read, still throws.
 */
async function categoryIdOrFallback(name, fallback, vendorCode) {
  try {
    return await categoryIdByName(name);
  } catch (err) {
    if (err.code !== 'category_missing' || !fallback || String(fallback).toLowerCase() === String(name).toLowerCase()) throw err;
    console.warn(`[automayt] no product category "${name}"; item ${vendorCode} goes under "${fallback}" (AUTOMAYT_CATEGORY_DEFAULT)`);
    return categoryIdByName(fallback);
  }
}

/**
 * Create a catalog item (the createPbsiItem equivalent). A 409 duplicate means
 * the vendor code already resolves; that item is returned instead.
 * stockStatus, aliases, externalRefs, brand and boxQuantity are optional (the
 * Prosol catalogue import sends them); left out, the request body is exactly what the order
 * flows always sent, so their idempotency keys still replay.
 * categoryFallback (the order flows' auto-create) is the category used when
 * `category` doesn't exist here; without it a missing category throws.
 */
async function createItem({ vendorCode, itemNumber, description, category, categoryFallback, unit = 'each', cost, retail, vendorId, manufacturer, style, color, size, upc, stockStatus, aliases, externalRefs, brand, boxQuantity }) {
  if (!vendorCode) throw new Error('createItem: vendorCode is required');
  if (cost == null || !(Number(cost) >= 0)) throw new Error(`createItem: no cost for ${vendorCode}`);
  vendorCode = withPrefix(vendorCode);
  itemNumber = withPrefix(itemNumber);
  const body = {
    vendor_id: vendorId || null,
    vendor_code: vendorCode,
    item_number: itemNumber || null,
    description: description || null,
    category_id: categoryFallback ? await categoryIdOrFallback(category, categoryFallback, vendorCode) : await categoryIdByName(category),
    unit,
    cost: String(cost),
    retail_price: retail != null ? String(retail) : null,
    taxable: true,
    manufacturer: manufacturer || null,
    style: style || null,
    color: color || null,
    size: size || null,
    upc: upc && /^\d{8,14}$/.test(String(upc)) ? String(upc) : null,
    stock_status: stockStatus || 'Special Order',
  };
  if (aliases && aliases.length) body.aliases = aliases.map((a) => ({ ...a, code: a.kind === 'upc' ? a.code : withPrefix(a.code) }));
  if (externalRefs && externalRefs.length) body.external_refs = externalRefs;
  if (brand) body.brand = String(brand).slice(0, 200);
  if (boxQuantity != null) body.box_quantity = String(boxQuantity);
  try {
    const { data } = await am.command('/items', body, `item-${vendorCode}`);
    return { item: data, created: true };
  } catch (err) {
    if (am.isDuplicate(err) && err.existingId) {
      const { data } = await am.get(`/items/${err.existingId}`);
      return { item: data, created: false, duplicate: true };
    }
    throw err;
  }
}

/**
 * Change an item's fields (PATCH /items/{id}): cost, retail_price,
 * stock_status ('Discontinued' runs Automayt's discontinue steps), etc.
 * The Idempotency-Key is derived from the id and the body, so a retry of the
 * same change replays and a different change is a new request.
 */
async function updateItem(id, fields, { expectedVersion } = {}) {
  if (!id) throw new Error('updateItem: id is required');
  const body = { ...fields };
  if (expectedVersion) body.expected_version = expectedVersion;
  const hash = require('crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
  const { data } = await am.patch(`/items/${id}`, body, `item-update-${id}-${hash}`);
  return data;
}

// ── Sales orders ─────────────────────────────────────────────────────────────

async function findSalesOrder(channel, externalRef) {
  const { data } = await am.get('/sales-orders', { channel, external_ref: externalRef });
  const rows = (data && data.data) || [];
  if (rows.length > 1) throw new Error(`Automayt has ${rows.length} sales orders for ${channel}:${externalRef}`);
  return rows[0] || null;
}

/**
 * Create a sales order with all its lines in one transaction. Always
 * procurement_mode external: run-orders buys and fulfils itself, so Automayt
 * must not raise POs or reserve stock (CFC decision 3, 2026-09-24).
 */
async function createSalesOrder({ channel, externalRef, customerId, contactId, orderDate, lines, taxTreatment, notes, deliveryInstructions, shipToRegion, processingFees }) {
  const body = {
    customer_id: customerId,
    contact_id: contactId || null,
    procurement_mode: 'external',
    type: 'supply',
    channel,
    external_ref: externalRef,
    order_date: orderDate || null,
    notes: notes || null,
    delivery_instructions: deliveryInstructions || null,
    tax_treatment: taxTreatment || null,
    lines,
  };
  if (shipToRegion) body.ship_to_region = shipToRegion;
  if (processingFees != null) body.processing_fees = Number(processingFees).toFixed(2);
  try {
    const { data, requestId, replayed } = await am.command('/sales-orders', body, `${channel}-${externalRef}-so`);
    return { so: data, created: !replayed, replayed, requestId };
  } catch (err) {
    if (am.isDuplicate(err) && err.existingId) {
      const { data } = await am.get(`/sales-orders/${err.existingId}`);
      return { so: data, created: false, duplicate: true };
    }
    throw err;
  }
}

/** Add lines to an open order; lines whose external_line_ref is already there are skipped. */
async function addSalesOrderLines(soId, lines, idempotencyKey, { taxTreatment } = {}) {
  const body = { lines };
  if (taxTreatment !== undefined) body.tax_treatment = taxTreatment;
  const { data } = await am.command(`/sales-orders/${soId}/lines`, body, idempotencyKey);
  return data;
}

/**
 * Ship order lines out of a stock location: on-hand there goes down and COGS
 * posts at FIFO cost, or nothing is written. lines: [{ lineId, qty }]. Only
 * lines with something left to ship are sent; a line already shipped in full
 * (qty_shipped from GET .../lines) is skipped, and a 422 exceeds_remaining
 * with nothing remaining counts as already shipped.
 */
async function shipSalesOrderLines(soId, { locationId, shippedAt, reference, notes, lines }, idempotencyKey) {
  if (!lines.length) return { shipped: false, reason: 'nothing to ship' };
  const body = {
    location_id: locationId,
    reference: reference || null,
    notes: notes || null,
    lines: lines.map((l) => ({ line_id: l.lineId, qty: String(l.qty) })),
  };
  if (shippedAt) body.shipped_at = shippedAt;
  try {
    const { data } = await am.command(`/sales-orders/${soId}/shipments`, body, idempotencyKey);
    return { shipped: true, shipment: data };
  } catch (err) {
    if (err instanceof am.AutomaytError && err.code === 'exceeds_remaining' && Number(err.details.remaining) === 0) {
      return { shipped: false, reason: 'already shipped' };
    }
    throw err;
  }
}

/** The order lines in `refs` still to ship: [{ lineId, ref, qty }] with qty = ordered - shipped. */
function linesToShip(soLines, refs) {
  const want = new Set(refs);
  return (soLines || [])
    .filter((l) => want.has(l.external_line_ref) && l.item_id)
    .map((l) => ({ lineId: l.id, ref: l.external_line_ref, qty: Number(l.qty) - Number(l.qty_shipped || 0) }))
    .filter((l) => l.qty > 0);
}

/**
 * Set an order's processing_fees (the marketplace fee withheld, before tax).
 * A no-op when it already holds that amount. Automayt locks it once an
 * invoice is active: that comes back as an error saying so.
 */
async function setProcessingFees(soId, amount) {
  const fees = Number(amount).toFixed(2);
  const so = await getSalesOrder(soId);
  if (so.processing_fees != null && Number(so.processing_fees).toFixed(2) === fees) return { changed: false, so };
  try {
    const { data } = await am.patch(`/sales-orders/${soId}`, { processing_fees: fees, expected_version: so.version || null }, `so-fees-${soId}-${fees}`);
    return { changed: true, so: data };
  } catch (err) {
    if (err instanceof am.AutomaytError && err.code === 'invalid_state') {
      throw new Error(`${so.number}: processing fee ${fees} not set, the order is invoiced (Automayt locks the fee once an invoice is active; it holds ${so.processing_fees ?? 'none'})`);
    }
    throw err;
  }
}

/**
 * Invoice an order as a DRAFT (Steph, 2026-10-27: run-orders creates the
 * invoice, a person posts it in Automayt). Covers every line not yet invoiced.
 * Skipped when the order already has a draft or posted invoice; a 409
 * duplicate (an open draft) reads that draft back.
 */
async function draftInvoice(soId, idempotencyKey, { notes } = {}) {
  const so = await getSalesOrder(soId);
  const open = (so.invoices || []).find((inv) => inv.type !== 'credit-note' && inv.status !== 'void');
  if (open) return { created: false, invoice: open };
  try {
    const { data } = await am.command(`/sales-orders/${soId}/invoice`, { notes: notes || null }, idempotencyKey);
    return { created: true, invoice: data };
  } catch (err) {
    if (am.isDuplicate(err) && err.existingId) return { created: false, duplicate: true, invoice: await getInvoice(err.existingId) };
    throw err;
  }
}

async function getSalesOrder(soId) {
  const { data } = await am.get(`/sales-orders/${soId}`);
  return data;
}

async function listSalesOrderLines(soId) {
  return am.listAll(`/sales-orders/${soId}/lines`, { limit: 200 });
}

async function getInvoice(invoiceId) {
  const { data } = await am.get(`/invoices/${invoiceId}`);
  return data;
}

async function listCreditNotes(invoiceId) {
  return am.listAll(`/invoices/${invoiceId}/credit-notes`, { limit: 100 });
}

/** Credit lines of a posted invoice: lines [{ soLineId, qty, taxCharged }]. */
async function createCreditNote(invoiceId, { reason = 'other', notes, lines }, idempotencyKey) {
  const body = {
    reason,
    notes: notes || null,
    lines: lines.map((l) => ({ sales_order_line_id: l.soLineId, qty: String(l.qty), ...(l.taxCharged ? { tax_charged: l.taxCharged } : {}) })),
  };
  const { data } = await am.command(`/invoices/${invoiceId}/credit-notes`, body, idempotencyKey);
  return data;
}

async function cancelSalesOrder(soId, reason, idempotencyKey) {
  const { data: so } = await am.get(`/sales-orders/${soId}`);
  const { data } = await am.command(`/sales-orders/${soId}/cancel`, { reason, expected_version: so.version || null }, idempotencyKey);
  return data;
}

// ── Amazon rolling sales order ───────────────────────────────────────────────
// Salesforce keeps one Amazon SO per 14-day payout period, named by an English
// date range ("Sep 24 - Oct 7"). In Automayt the period is the order's
// external_ref, "period:<start YYYY-MM-DD>", so lookup is exact. Windows are
// anchor + 14n on Salesforce's own schedule (2026-09-24, 10-08 and 10-22 give
// the same windows; AMAZON_PERIOD_ANCHOR overrides, for test environments).
//
// Split at cutover (Mac 2026-10-19): the period holding AMAZON_CUTOVER_DATE
// (Nov 1) is cut in two. Salesforce keeps Oct 22 - 31; Automayt's first order
// is period:2026-11-01 (Nov 1 - 4), then the usual periods from Nov 5. In
// production run-orders never opens a period that starts before the cutover.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SALESFORCE_PERIOD_START = '2026-10-22';

function addDays(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dayDiff(a, b) {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);
}

/** First day on Automayt; the period holding it is split there. */
function amazonCutoverDate() {
  const c = process.env.AMAZON_CUTOVER_DATE || '2026-11-01';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c)) throw new Error(`AMAZON_CUTOVER_DATE must be YYYY-MM-DD, not "${c}"`);
  return c;
}

function periodLabel(start, end) {
  const [sm, sd] = [Number(start.slice(5, 7)) - 1, Number(start.slice(8, 10))];
  const [em, ed] = [Number(end.slice(5, 7)) - 1, Number(end.slice(8, 10))];
  return sm === em ? `${MONTHS[sm]} ${sd} - ${ed}` : `${MONTHS[sm]} ${sd} - ${MONTHS[em]} ${ed}`;
}

/** { start, end, key, label } of the 14-day window holding refDate, cut at the cutover date. */
function amazonPeriod(refDate, anchor, cutover = amazonCutoverDate()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(anchor || '')) throw new Error(`amazonPeriod: bad anchor ${anchor}`);
  const ref = String(refDate).slice(0, 10);
  const n = Math.floor(dayDiff(ref, anchor) / AMAZON_PERIOD_DAYS);
  let start = addDays(anchor, n * AMAZON_PERIOD_DAYS);
  let end = addDays(start, AMAZON_PERIOD_DAYS - 1);
  if (cutover && start < cutover && cutover <= end) {
    if (ref >= cutover) start = cutover;
    else end = addDays(cutover, -1);
  }
  return { start, end, key: `period:${start}`, label: periodLabel(start, end) };
}

function amazonPeriodAnchor() {
  return process.env.AMAZON_PERIOD_ANCHOR || SALESFORCE_PERIOD_START;
}

const isProduction = () => /\/\/app\.automayt\.com\//.test(am.config().base + '/');

/**
 * The Automayt order for a period key: first a sales_order external ref under
 * our system, then the order's own (channel, external_ref).
 */
async function findAmazonPeriodSo(periodKey) {
  const { data } = await am.get('/external-refs', { system: REF_SYSTEM, entity_type: 'sales_order', external_id: periodKey });
  const mapped = ((data && data.data) || [])[0];
  if (mapped && mapped.id) {
    const { data: so } = await am.get(`/sales-orders/${mapped.id}`);
    return so;
  }
  return findSalesOrder('amazon', periodKey);
}

const AMAZON_LINE_TAX_FIRST_PERIOD = '2026-12-03';
const AMAZON_LINE_TAX_TRANSITION_ORDER = 'SO-028301';
const amazonLineTaxEnabled = () => process.env.AUTOMAYT_AMAZON_LINE_TAX === '1';

const AMAZON_TAX_TREATMENT = {
  gst_exempt: true,
  pst_exempt: true,
  gst_exempt_id: 'Third Party Amazon',
  pst_exempt_id: 'Third Party Amazon',
};

/**
 * Add one parcel's lines to the period order covering refDate, creating the
 * order with them if this is the period's first parcel. Each line needs an
 * external_line_ref unique to the parcel (e.g. `<amazonOrder>:1`), so a re-run
 * skips lines already there instead of doubling them.
 * Returns { so, period, created, lines } where lines are this parcel's SO
 * lines (with ids) in the order given. cache: Map period key → so id.
 */
async function addToAmazonPeriodSo(refDate, parcelKey, lines, cache = new Map()) {
  const period = amazonPeriod(refDate, amazonPeriodAnchor());
  const lineTax = amazonLineTaxEnabled();
  if (lineTax && isProduction() && period.start < AMAZON_LINE_TAX_FIRST_PERIOD) {
    throw new Error(`Amazon ${period.label} belongs to accounting's historical correction`);
  }
  const wanted = new Set(lines.map((l) => l.external_line_ref));
  const validateLineTax = () => {
    if (lineTax && lines.some((line) => !Array.isArray(line.tax_charged) || line.tax_charged.some((entry) =>
      !['GST', 'HST'].includes(entry?.code) || !/^\d+\.\d{2}$/.test(entry.amount)
    ))) throw new Error('Every new Amazon line must have explicit GST/HST tax_charged');
  };
  const taxVersion = lineTax ? '-tax-v1' : '';
  let soId = cache.get(period.key) || null;
  if (!soId) {
    const existing = await findAmazonPeriodSo(period.key);
    soId = existing ? existing.id : null;
  }

  let created = false;
  if (isProduction() && period.start < amazonCutoverDate()) {
    const err = new Error(`ALERT: Amazon ${period.label} (${period.key}) is before the ${amazonCutoverDate()} cutover and belongs to Salesforce. Nothing was created.`);
    err.code = 'amazon_period_salesforce';
    throw err;
  }
  if (!soId) {
    validateLineTax();
    // The key carries the parcel so a second parcel racing to open the same
    // period gets 409 duplicate (handled as "add to it") rather than
    // 422 idempotency_key_reused.
    const res = await am.command('/sales-orders', {
      customer_id: await resolveRef('amazonCustomer'),
      procurement_mode: 'external',
      type: 'supply',
      channel: 'amazon',
      external_ref: period.key,
      order_date: period.start,
      notes: `Amazon.ca payout period ${period.label} (${period.start} to ${period.end})`,
      ...(!lineTax && { tax_treatment: AMAZON_TAX_TREATMENT }),
      lines,
    }, `amazon-${period.key}-open-${parcelKey}${taxVersion}`).then((r) => ({ so: r.data, replayed: r.replayed }), (err) => {
      if (am.isDuplicate(err) && err.existingId) return { duplicateId: err.existingId };
      throw err;
    });
    if (res.so) {
      cache.set(period.key, res.so.id);
      created = !res.replayed;
      return { so: res.so, period, created, lines: res.so.lines.filter((l) => wanted.has(l.external_line_ref)) };
    }
    soId = res.duplicateId;
  }

  cache.set(period.key, soId);
  const path = `/sales-orders/${soId}`;
  let all;
  let so;
  let taxTreatment = AMAZON_TAX_TREATMENT;
  if (lineTax) {
    const [readback, order] = await Promise.all([am.listAll(`${path}/lines`, { limit: 200 }), am.get(path)]);
    all = readback;
    so = order.data;
    const existing = all.filter((line) => wanted.has(line.external_line_ref));
    if (existing.length === wanted.size) return { so, period, created, lines: existing };
    validateLineTax();
    const legacyExemption = so.number === AMAZON_LINE_TAX_TRANSITION_ORDER || /Third Party Amazon/i.test(so.tax_exempt_reason || '');
    taxTreatment = legacyExemption ? null : undefined;
  }
  await addSalesOrderLines(soId, lines, `amazon-${period.key}-${parcelKey}-lines${taxVersion}`, { taxTreatment });
  all = await am.listAll(`${path}/lines`, { limit: 200 });
  if (!so) ({ data: so } = await am.get(path));
  return { so, period, created, lines: all.filter((l) => wanted.has(l.external_line_ref)) };
}

/**
 * The external_line_refs already on a period's order, or an empty set when the
 * period has no order yet. Lets a re-run skip what is there without a write.
 */
async function amazonPeriodLineRefs(periodKey) {
  return new Set((await amazonPeriodLines(periodKey)).keys());
}

/** A period order's lines by external_line_ref (empty when the period has no order yet). */
async function amazonPeriodLines(periodKey) {
  const so = await findAmazonPeriodSo(periodKey);
  if (!so) return new Map();
  const lines = await am.listAll(`/sales-orders/${so.id}/lines`, { limit: 200 });
  return new Map(lines.filter((l) => l.external_line_ref).map((l) => [l.external_line_ref, { ...l, sales_order_id: so.id }]));
}

/**
 * Reconcile shipment GST/HST before writing fees. Production's invoice
 * endpoint now posts immediately, so the line-tax close leaves invoicing to
 * the existing payout workflow. The old aggregate close is for rehearsal.
 */
async function postAmazonPeriodTax(record) {
  if (record.provisional) throw new Error(`refusing to post a provisional close (${record.period.label})`);
  if (record.period.start < amazonCutoverDate()) throw new Error(`${record.period.label} is before the ${amazonCutoverDate()} cutover: its tax belongs to the Salesforce order, not Automayt`);
  const so = await findAmazonPeriodSo(record.period.key);
  if (!so) throw new Error(`no Automayt order for ${record.period.key}; the pipeline opens it with the period's first parcel`);
  if (record.period.start >= AMAZON_LINE_TAX_FIRST_PERIOD) {
    const { byCode } = require('./channel-tax');
    const lines = await am.listAll(`/sales-orders/${so.id}/lines`, { limit: 200 });
    const actual = byCode(lines.flatMap((line) => line.tax_charged || []));
    if (!Array.isArray(record.salesTaxByCode)) throw new Error('Amazon close needs the shipment-only tax totals');
    const expected = byCode(record.salesTaxByCode);
    const unverified = lines.filter((line) => !Array.isArray(line.tax_charged) || line.external_line_ref?.startsWith('tax:'));
    if (unverified.length || JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${so.number || so.id}: Amazon GST/HST needs accounting reconciliation before invoicing; ${unverified.length} legacy or aggregate lines, booked ${JSON.stringify(actual)}, Amazon ${JSON.stringify(expected)}`);
    }
    const fees = record.fees?.total > 0 ? await setProcessingFees(so.id, record.fees.total) : null;
    return {
      posted: false,
      reason: 'line GST/HST agrees with Amazon shipment tax',
      so: so.number || so.id,
      fees: fees && { processingFees: record.fees.total.toFixed(2), changed: fees.changed },
    };
  }
  if (isProduction()) {
    throw new Error(`${so.number || so.id}: historical Amazon tax is handled by accounting`);
  }
  // Amazon's fees withheld from the period's sales go on the order's header.
  const fees = record.fees && record.fees.total > 0 ? await setProcessingFees(so.id, record.fees.total) : null;
  const feeNote = fees ? { processingFees: record.fees.total.toFixed(2), changed: fees.changed } : null;
  let out;
  if (!record.automaytLine || !record.automaytLine.tax_charged.length) {
    out = { posted: false, reason: 'no GST/HST to post', so: so.number || so.id, fees: feeNote };
  } else {
    const res = await addSalesOrderLines(so.id, [record.automaytLine], `amazon-${record.period.key}-tax`, { taxTreatment: AMAZON_TAX_TREATMENT });
    out = { posted: true, so: so.number || so.id, result: res, fees: feeNote };
  }
  // Last: the fee locks once an invoice is active. Left as a draft for Steph to post.
  const inv = await draftInvoice(so.id, `amazon-${record.period.key}-invoice`, { notes: `Amazon.ca ${record.period.label}` });
  out.invoice = { number: inv.invoice.number || inv.invoice.id, status: inv.invoice.status, created: inv.created };
  return out;
}

// ── Purchase orders ──────────────────────────────────────────────────────────

/** Map tracking code → existing PO matches. Throws on failure, never returns "none" for an error. */
async function checkTracking(codes) {
  const unique = [...new Set(codes.filter(Boolean).map(String))];
  const found = new Map();
  for (let i = 0; i < unique.length; i += 200) {
    const { data } = await am.post('/purchase-orders/check-tracking', { tracking_codes: unique.slice(i, i + 200) });
    for (const r of data.results || []) {
      if (r.matches && r.matches.length) found.set(r.tracking_code, r.matches);
    }
  }
  return found;
}

/**
 * Create a PO with all lines. status confirmed by default: every run-orders PO
 * is already placed with the vendor when it is written (the label is bought
 * first). Automayt never emails the vendor on create; run-orders still does.
 */
async function createPurchaseOrder({ idempotencyKey, vendorId, status = 'confirmed', type, salesOrderId, locationId, channel, externalRef, trackingCode, orderDate, shippingInstructions, vendorRef, taxTreatment, lines }) {
  const body = {
    vendor_id: vendorId,
    status,
    type: type || undefined,
    sales_order_id: salesOrderId || null,
    location_id: locationId || null,
    channel: channel || null,
    external_ref: externalRef || null,
    tracking_code: trackingCode || null,
    order_date: orderDate || null,
    shipping_instructions: shippingInstructions ? String(shippingInstructions).slice(0, 2000) : null,
    vendor_ref: vendorRef || null,
    tax_treatment: taxTreatment || null,
    lines,
  };
  try {
    const { data, requestId, replayed } = await am.command('/purchase-orders', body, idempotencyKey);
    return { po: data, created: !replayed, replayed, requestId };
  } catch (err) {
    if (am.isDuplicate(err) && err.existingId) {
      const { data } = await am.get(`/purchase-orders/${err.existingId}`);
      return { po: data, created: false, duplicate: true };
    }
    throw err;
  }
}

/** Add lines to an existing PO (FBA top-ups, manual repair). A received PO returns to partial. */
async function addPurchaseOrderLines(poId, lines, idempotencyKey) {
  const { data } = await am.command(`/purchase-orders/${poId}/lines`, { lines }, idempotencyKey);
  return data;
}

/** Post a receipt: stock, cost layer and GL accrual together, or nothing. */
async function receivePurchaseOrder(poId, { receivedAt, locationId, notes, lines }, idempotencyKey) {
  const body = {
    received_at: receivedAt || null,
    location_id: locationId || null,
    notes: notes || null,
    lines: lines.map((l) => ({ po_line_id: l.poLineId, qty: String(l.qty), ...(l.unitCost != null ? { unit_cost: String(l.unitCost) } : {}) })),
  };
  const { data } = await am.command(`/purchase-orders/${poId}/receipts`, body, idempotencyKey);
  if (!data || data.posted !== true) throw new Error(`Automayt receipt on PO ${poId} did not post`);
  return data;
}

async function cancelPurchaseOrder(poId, { reason, note }, idempotencyKey) {
  const { data: po } = await am.get(`/purchase-orders/${poId}`);
  const { data } = await am.command(`/purchase-orders/${poId}/cancel`, { reason, note: note || null, expected_version: po.version || null }, idempotencyKey);
  return data;
}

async function addPurchaseOrderNote(poId, { body, amount, mentionUserIds }, idempotencyKey) {
  const payload = { body };
  if (amount != null) payload.amount = String(amount);
  if (mentionUserIds && mentionUserIds.length) payload.mention_user_ids = mentionUserIds;
  const { data } = await am.command(`/purchase-orders/${poId}/notes`, payload, idempotencyKey);
  return data;
}

async function getPurchaseOrderPayables(poId) {
  const { data } = await am.get(`/purchase-orders/${poId}/payables`);
  return data;
}

/** Open supply (qty_remaining > 0) for a vendor, every page. */
async function openPurchaseOrderLines({ vendorId, itemId } = {}) {
  return am.listAll('/purchase-order-lines', { vendor_id: vendorId, item_id: itemId, remaining_gt: 0, limit: 200 });
}

module.exports = {
  REF_SYSTEM,
  FIXED_REFS,
  testSettings,
  resolveRef,
  mapRef,
  findOrderContact,
  codeVariants,
  itemNumberVariants,
  resolveItems,
  getItem,
  isInactiveItem,
  itemSummary,
  categoryIdByName,
  categoryIdOrFallback,
  createItem,
  updateItem,
  findSalesOrder,
  createSalesOrder,
  addSalesOrderLines,
  cancelSalesOrder,
  shipSalesOrderLines,
  linesToShip,
  getSalesOrder,
  setProcessingFees,
  draftInvoice,
  listSalesOrderLines,
  getInvoice,
  listCreditNotes,
  createCreditNote,
  amazonPeriod,
  amazonPeriodAnchor,
  amazonCutoverDate,
  findAmazonPeriodSo,
  addToAmazonPeriodSo,
  amazonPeriodLineRefs,
  amazonPeriodLines,
  postAmazonPeriodTax,
  isProduction,
  AMAZON_TAX_TREATMENT,
  AMAZON_LINE_TAX_FIRST_PERIOD,
  amazonLineTaxEnabled,
  checkTracking,
  createPurchaseOrder,
  addPurchaseOrderLines,
  receivePurchaseOrder,
  cancelPurchaseOrder,
  addPurchaseOrderNote,
  getPurchaseOrderPayables,
  openPurchaseOrderLines,
};
