#!/usr/bin/env node

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

const https = require('https');
const fs = require('fs');
const path = require('path');
const { ProsolClientV2 } = require('./prosol-client-v2');
const cableSku = require('../../lib/cable-sku');
const { planPackages } = require('../../lib/package-split');
const { validateMapping } = require('../../lib/mapping-guard');
const { sampleOf, sampleRefHandle } = require('../../lib/sample-item');
const largeReleases = require('../../lib/large-order-releases');
const discontinued = require('../../lib/discontinued');
const skuMapFile = require('../../lib/sku-map-file');
const { isPickupOnly, pickupOnlyMessage } = require('../../lib/trade-pickup-only');
const { isCatalogEntry } = require('../../lib/trade-skumap');
const { localVerdict } = require('../../lib/local-fulfillment');
const kerdiCheck = require('../../lib/kerdi-check');
const erpMode = require('../../lib/erp-mode');

// Airtight mapping guard: before staging an order, confirm the Prosol code we
// resolved is the same product/size the customer actually ordered — comparing
// the SF item description for the prosol_sku against the order line's name.
// Returns a HALT reason on a genuine mismatch, else null. Fail-safe: any SF
// error returns null so a transient issue never blocks the whole run. Built
// after order 701-1443245 shipped a Quart of "Grout Haze Remover" for a Pint of
// "Grout Haze Clean-Up" (sku-map mislabeled). See lib/mapping-guard.js.
const _guardSfCache = new Map();
async function checkMappingGuard(resolvedItems) {
  if (erpMode.automaytOnly()) return checkMappingGuardAutomayt(resolvedItems);
  try {
    const sf = require('../../lib/salesforce');
    let conn = null;
    for (const item of resolvedItems) {
      // Catalogue entries were checked when generated (one exact Prosol product, the MAP code, the Shopify title), and
      // Salesforce names some families differently (it calls SCHIENE "Jolly"), so a name compare here would halt them.
      if (item.catalog) continue;
      const code = String(item.prosolSku || '').trim();
      if (!code) continue;
      if (!_guardSfCache.has(code)) {
        conn = conn || await sf.connect();
        const recs = await sf.query(conn, `SELECT PBSI__description__c FROM PBSI__PBSI_Item__c WHERE PBSI__Vendor_Item_ID__c = '${code.replace(/'/g, '')}' LIMIT 1`);
        _guardSfCache.set(code, recs[0] ? recs[0].PBSI__description__c : null);
      }
      const sfProduct = _guardSfCache.get(code);
      if (!sfProduct) continue; // code not stocked in SF — can't verify here (Prosol-API pass covers these); don't block
      const v = validateMapping(item.name, sfProduct);
      if (!v.ok) return `Mapping guard HALT — ordered "${item.name}" but ${code} is "${sfProduct}": ${v.reason}`;
    }
    return null;
  } catch (e) {
    return null; // never block staging on a guard/SF error
  }
}

// ERP_BACKEND=automayt: the same check against the Automayt item's description,
// found by vendor code in one batch lookup (lib/automayt-erp.js resolveItems,
// same code forms the order flows use). Salesforce is never called. Same
// fail-safe: a lookup error, a code Automayt lacks, or a code two items share
// never blocks staging. Only hits are cached, so an item auto-created later in
// the day is checked on the next pass.
const _guardAmCache = new Map();
async function checkMappingGuardAutomayt(resolvedItems) {
  try {
    const items = resolvedItems.filter((item) => !item.catalog && String(item.prosolSku || '').trim());
    const todo = [...new Set(items.map((item) => String(item.prosolSku).trim()))].filter((code) => !_guardAmCache.has(code));
    if (todo.length) {
      const verdicts = await require('../../lib/automayt-erp').resolveItems(todo.map((code) => ({ key: code, vendorCodes: [code] })));
      for (const code of todo) {
        const v = verdicts.get(code);
        if (v && v.status === 'matched' && v.item && v.item.description) _guardAmCache.set(code, v.item.description);
      }
    }
    for (const item of items) {
      const code = String(item.prosolSku).trim();
      const amProduct = _guardAmCache.get(code);
      if (!amProduct) continue; // not (uniquely) in Automayt: can't verify here, don't block
      const v = validateMapping(item.name, amProduct);
      if (!v.ok) return `Mapping guard HALT — ordered "${item.name}" but ${code} is "${amProduct}": ${v.reason}`;
    }
    return null;
  } catch (e) {
    console.warn(`[mapping-guard] Automayt lookup failed, guard skipped this order: ${e.message}`);
    return null; // never block staging on a guard/Automayt error
  }
}

const SS_KEY = process.env.SHIPSTATION_API_KEY;
const SS_SECRET = process.env.SHIPSTATION_API_SECRET;

if (!SS_KEY || !SS_SECRET) {
  throw new Error('Missing SHIPSTATION_API_KEY or SHIPSTATION_API_SECRET');
}
const SS_AUTH = Buffer.from(`${SS_KEY}:${SS_SECRET}`).toString('base64');
const SS_HOST = 'ssapi.shipstation.com';

const SKU_MAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'sku-map.json'), 'utf8'));
const SKU_MAPPINGS = SKU_MAP.mappings || {};
const LOCATION_MAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'prosol-location-map.json'), 'utf8'));

const NON_PROSOL_MARKERS = new Set(['NON_PROSOL', 'SKIP']);

/**
 * The warehouse a NON_PROSOL line ships from. An entry that pins `shipstation_warehouse_id` (Sechelt, Treeco
 * Delta) ships from there. An entry that only names a drop-ship vendor (`po_vendor`, e.g. torlys) ships from
 * that vendor's depot for the destination province: the drop-ship depots in prosol-location-map.json list the
 * provinces they serve in `ship_provinces` (Torlys Calgary = the west, Mississauga = Ontario and east).
 * Returns { warehouseId } or { error }: no depot, or more than one, for the province is never guessed.
 */
function fixedWarehouseFor(mapped, province, locationMap = LOCATION_MAP) {
  if (mapped && mapped.shipstation_warehouse_id) return { warehouseId: Number(mapped.shipstation_warehouse_id) };
  const vendor = String((mapped && mapped.po_vendor) || '').trim().toUpperCase();
  if (!vendor) return { error: 'no deterministic warehouse route' };
  const depots = Object.values(locationMap).filter((l) => l && typeof l === 'object' && l.active && l.non_prosol === true
    && l.drop_ship === true && l.shipstation_warehouse_id && String(l.vendor || '').toUpperCase() === vendor);
  if (!depots.length) return { error: `no drop-ship depot for vendor ${mapped.po_vendor} in prosol-location-map.json` };
  const serving = depots.filter((l) => Array.isArray(l.ship_provinces) && l.ship_provinces.includes(province));
  if (serving.length === 1) return { warehouseId: Number(serving[0].shipstation_warehouse_id) };
  return { error: serving.length
    ? `more than one ${mapped.po_vendor} depot serves ${province || 'this province'} (${serving.map((l) => l.code).join(', ')})`
    : `no ${mapped.po_vendor} depot serves ${province || 'this province'}` };
}

// DEPRECATED 2026-06-30: MAIN_HUBS / DEPRIORITIZED_LOCS / REGION_TIER_OVERRIDES /
// effectiveRegionForOrder no longer drive routing. determineWarehouse now ranks
// branches by distance to the delivery postal (postalLatLng) and picks the
// nearest in-stock one. Kept for reference/rollback; safe to remove later.
const MAIN_HUBS = {
  BC: [10010, 10003, 10054, 10007, 10022, 10023, 10026, 10031, 10034, 10038, 10044, 10045, 10055],
  AB: [10054, 10010, 10003, 10049, 10011, 10018, 10019, 10036],
  SK: [10054, 10049, 10010, 10037, 10039],
  MB: [10049, 10054, 10010],
  ON: [10001, 10028, 10013, 10024, 10027, 10032, 10043, 10017, 10021, 10025, 10040, 10041, 10048, 10052],
  QC: [10004, 10001, 10028, 10032, 10027, 10013, 10024, 10043, 10014, 10035, 10051],
  NB: [10004, 10001, 10032, 10027, 10029],
  NS: [10004, 10001, 10032, 10027, 10016],
  PE: [10004, 10001, 10032, 10027, 10016, 10029],
  NL: [10004, 10001, 10032, 10027, 10016],
  YT: [10010, 10003, 10054],
  NT: [10054, 10010, 10003, 10049],
  NU: [10049, 10054, 10001],
};
// Vancouver Island region inherits BC's hub membership; tier classification
// is rewritten via REGION_TIER_OVERRIDES below.
MAIN_HUBS.BCI = MAIN_HUBS.BC;

// B-tier hubs: technically preferred for the province but operationally slow
// (poor pack-turnaround, repeated phantom-pickup bindings, retail-style
// outlets that route through Kaitlyn at Concord rather than direct, etc).
// Considered only after every A-tier hub fails the stock check, and pushed
// to the bottom of the distance-fallback ranking.
//   10004 = WGRF (Saint-Laurent) — chronically slow turnaround.
//   10007–10055 (excl. main hubs) = Prosol retail-style outlets newly
//     wired into routing 2026-05-06; default B-tier until proven reliable.
const DEPRIORITIZED_LOCS = new Set([
  10004,
  // BC retail outlets
  10007, 10022, 10023, 10026, 10031, 10034, 10038, 10044, 10045, 10055,
  // AB retail outlets
  10011, 10018, 10019, 10036,
  // SK retail outlets
  10037, 10039,
  // ON retail outlets
  10017, 10021, 10025, 10040, 10041, 10048, 10052,
  // QC retail outlets
  10014, 10035, 10051,
  // Atlantic retail outlets
  10016, 10029,
]);

// Region-specific tier overrides. Lets a hub be A-tier in one shipping
// region and B-tier in another (e.g. NANA/VICT are global-B-tier "retail
// outlets" but for Vancouver Island shipping they're the preferred hubs;
// BURN/COQL/WCAS are flipped to B-tier so the picker only ferries to the
// mainland when the island is dry).
const REGION_TIER_OVERRIDES = {
  BCI: {
    promote: new Set([10031, 10045]),         // NANA, VICT → A-tier on the island
    demote:  new Set([10010, 10003, 10054]),  // BURN, COQL, WCAS → B-tier (mainland fallback)
  },
};

// Vancouver Island FSAs (as of 2026):
//   V8L–V8Z (Greater Victoria, excluding mainland V8A/V8B/V8C/V8E/V8G/V8J)
//   V9A–V9Y (mid + north island: Esquimalt, Duncan, Nanaimo, Comox, Campbell River, Port Alberni)
//   V0R, V0S (north + west island: Tofino, Ucluelet, Port Hardy)
const VANCOUVER_ISLAND_FSA_RE = /^V(?:8[KLMNPRSTVWXYZ]|9[A-Y]|0[RS])/;

function effectiveRegionForOrder(province, postalCode) {
  if (province === 'BC') {
    const p = String(postalCode || '').replace(/\s/g, '').toUpperCase();
    if (VANCOUVER_ISLAND_FSA_RE.test(p)) return 'BCI';
  }
  return province;
}

// CP-hint regex: forces canada_post_walleted carrier when the address signals
// a postal-only delivery point. Original was PO Box only; extended 2026-05-22
// after order #1259 was misrouted to Purolator with "Canada Post box number"
// in address2 (customer ended up chasing the package at a Purolator depot).
const CP_HINT_RE = /\b(?:p\.?\s*o\.?\s*box|post\s+office\s+box|canada\s+post|postal\s+(?:box|outlet)|rpo|bo[iî]te\s+postale)\b/i;

// UPS routing kill-switch (Mac, 2026-07-06): UPS-from-ShipStation pickups have
// been dead since 2026-06-19 (UPS billing error 9500782 on every booking —
// ShipStation case open), so every UPS label strands at the Prosol branch
// until someone books a pickup manually on ups.com. Route everything Purolator
// until the wallet is fixed or we have our own UPS account for pickups.
// UPS remains the fallback ONLY when Purolator returns no rate at all.
const UPS_ROUTING_DISABLED = true;

// Canada Post price-override threshold (Mac, 2026-07-24). CP is PO-box-only by
// default (unreliable depot pickups), but when Purolator/UPS beat CP by less
// than nothing — i.e. CP is this many dollars CHEAPER — the rural-surcharge gap
// is too big to ignore and we route CP despite the manual-handoff cost. Tune here.
const CP_PRICE_OVERRIDE_GAP = 20;

// CFC's own Sechelt warehouse. Purolator has NO on-demand pickup at V0N 3A3 (a
// hard carrier service rule, API 4100702), so every Purolator label cut there
// waits for a human to drive it to the depot. Six parcels sat stranded that way
// on 2026-09-22, the oldest 12 days. UPS pickups DO book at Sechelt.
const SECHELT_WAREHOUSE_ID = 147654;
// At Sechelt, keep Purolator only when it is at least this much cheaper than UPS.
// UPS is the PREFERENCE, not an absolute rule (Mac 2026-09-22: "only ups as a
// preference not a holy rule, if purolator is heaps cheaper its worth the drop
// off sometimes"). The gap has to be big enough that the manual depot run is
// actually worth someone's time — at $5 we'd send a person to the depot to save
// six dollars. Long/light goods are the case that earns it: UPS bills
// dimensional weight where Purolator's quote ignores it, so UPS ran $24.74/box
// dearer on #1386's floor-protection rolls and $19.47 on the Hope BC grout,
// while losing to UPS on every ordinary parcel. Tune here.
const SECHELT_PURO_SAVINGS_GAP = 15;

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function httpsRequest(options, body = null, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error(`Request timed out after ${timeoutMs}ms: ${options.method || 'GET'} ${options.path}`));
    });
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

async function ssRequest(method, endpoint, body = null) {
  const res = await httpsRequest({
    hostname: SS_HOST,
    path: endpoint,
    method,
    headers: {
      Authorization: `Basic ${SS_AUTH}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  }, body);

  if (res.status === 429) {
    const retryAfter = parseInt(res.headers['retry-after'] || '30', 10);
    await sleep(retryAfter * 1000);
    return ssRequest(method, endpoint, body);
  }
  return res;
}

// Kerdi-Line parts on the same buyer's other orders from the last 14 days (any
// status), as vendor codes. Robert bought the 36" grate on one order and the 40"
// channel two days later; only both together show the mismatch.
async function kerdiOtherCodes(order) {
  const name = String(order.shipTo?.name || '').trim();
  if (!name) return [];
  try {
    const since = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10);
    const res = await ssRequest('GET', `/orders?customerName=${encodeURIComponent(name)}&orderDateStart=${since}&pageSize=50`);
    if (res.status !== 200) return [];
    const postal = String(order.shipTo?.postalCode || '').replace(/\s/g, '').toUpperCase();
    const codes = [];
    for (const o of JSON.parse(res.body).orders || []) {
      if (o.orderId === order.orderId || o.orderStatus === 'cancelled') continue;
      if (postal && String(o.shipTo?.postalCode || '').replace(/\s/g, '').toUpperCase() !== postal) continue;
      for (const i of o.items || []) {
        const m = SKU_MAPPINGS[i.sku];
        codes.push(m && typeof m === 'object' ? (m.prosol_sku || m.api_sku || i.sku) : i.sku);
      }
    }
    return codes;
  } catch { return []; }
}

async function fetchAwaitingOrders() {
  const orders = [];
  let page = 1;
  let pages = 1;
  while (page <= pages) {
    const res = await ssRequest('GET', `/orders?orderStatus=awaiting_shipment&pageSize=100&page=${page}`);
    if (res.status !== 200) throw new Error(`ShipStation orders fetch failed: ${res.status} ${res.body.slice(0, 300)}`);
    const data = JSON.parse(res.body);
    orders.push(...(data.orders || []));
    pages = data.pages || 1;
    page += 1;
  }
  return orders;
}

function normalizeProvince(raw) {
  const value = String(raw || '').trim().toUpperCase();
  const map = {
    'BRITISH COLUMBIA': 'BC', BC: 'BC',
    'ALBERTA': 'AB', AB: 'AB',
    'SASKATCHEWAN': 'SK', SK: 'SK',
    'MANITOBA': 'MB', MB: 'MB',
    'ONTARIO': 'ON', ON: 'ON',
    'QUEBEC': 'QC', 'QUÉBEC': 'QC', QC: 'QC', PQ: 'QC',
    'NEW BRUNSWICK': 'NB', NB: 'NB',
    'NOVA SCOTIA': 'NS', NS: 'NS',
    'PRINCE EDWARD ISLAND': 'PE', PE: 'PE',
    'NEWFOUNDLAND AND LABRADOR': 'NL', 'NEWFOUNDLAND': 'NL', NL: 'NL',
    'YUKON': 'YT', YT: 'YT',
    'NORTHWEST TERRITORIES': 'NT', NT: 'NT',
    'NUNAVUT': 'NU', NU: 'NU',
  };
  return map[value] || null;
}

function normalizeShipTo(shipTo) {
  if (!shipTo) return shipTo;
  const normalized = normalizeProvince(shipTo.state);
  return normalized ? { ...shipTo, state: normalized } : shipTo;
}

function toLb(weight) {
  if (!weight || !Number.isFinite(Number(weight.value))) return 1;
  const value = Number(weight.value);
  const units = String(weight.units || '').toLowerCase();
  if (units.startsWith('gram')) return value / 453.59237;
  if (units.startsWith('kil')) return value * 2.2046226218;
  if (units.startsWith('ounce')) return value / 16;
  return value;
}

function formatMoney(value) {
  return value == null ? '—' : `$${Number(value).toFixed(2)}`;
}

function orderDestination(order) {
  const shipTo = order.shipTo || {};
  return [shipTo.name, shipTo.city, normalizeProvince(shipTo.state) || shipTo.state, (shipTo.postalCode || '').trim()].filter(Boolean).join(', ');
}

function isAmazonOrder(order) {
  return order.advancedOptions?.source === 'amazon_ca';
}

// yourfloors.ca ShipStation store id. Any order with this storeId is a Shopify
// order regardless of `advancedOptions.source` value.
const YOURFLOORS_STORE_ID = 798860;

function isShopifyOrder(order) {
  // ShipStation stamps `advancedOptions.source` with the Shopify channel id:
  // "web" for the main storefront, but a numeric channel id for other channels
  // (mobile apps, draft orders, custom integrations). Match by storeId too —
  // fixed 2026-05-22 after yourfloors #1264 (source="3890849") sat in
  // awaiting_shipment for 2 days because the "web"-only check filtered it out.
  return order.advancedOptions?.source === 'web'
    || order.advancedOptions?.storeId === YOURFLOORS_STORE_ID;
}

function orderSource(order) {
  if (isAmazonOrder(order)) return 'amazon_ca';
  if (isShopifyOrder(order)) return 'shopify';
  return order.advancedOptions?.source || 'unknown';
}

// Orders the pipeline will process. Amazon CA + Shopify/web.
function isInScope(order) {
  return isAmazonOrder(order) || isShopifyOrder(order);
}

function isClearlyOutOfScope(itemName = '') {
  const name = itemName.toLowerCase();
  // Flooring adhesives name the floor they glue down ("Urethane Adhesive for Hardwood
  // Flooring") but ship like any other Prosol pail. YourFloors #1432 (2x Mapei
  // Ultrabond ECO 975) sat held on this until 2026-10-26.
  if (/\badhesive\b/.test(name)) return false;
  return /(click\s+vinyl|luxury\s+vinyl|laminate\s+floor|hardwood\s+floor|engineered\s+hardwood|sheet\s+vinyl|floor\s+protection)/i.test(name);
}

function resolveMappedEntry(rawSku) {
  return SKU_MAPPINGS[rawSku];
}

// Persist a new mapping into sku-map.json by inserting it at the top of
// "mappings" as a new key — preserves the file's existing key order and \u
// escaping (a full re-serialize would reorder numeric keys). Validates before write.
function persistMappingToFile(key, entry) {
  const MAP_PATH = path.join(__dirname, 'sku-map.json');
  const raw = fs.readFileSync(MAP_PATH, 'utf8');
  const anchor = '  "mappings": {\n';
  const at = raw.indexOf(anchor);
  if (at < 0) throw new Error('mappings anchor not found in sku-map.json');
  const indented = JSON.stringify(entry, null, 2).split('\n').map((l, i) => (i === 0 ? l : '    ' + l)).join('\n');
  let block = `    ${JSON.stringify(key)}: ${indented},\n`;
  block = block.replace(/[-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const out = raw.slice(0, at + anchor.length) + block + raw.slice(at + anchor.length);
  JSON.parse(out); // throws if the insert produced invalid JSON — never write a broken map
  fs.writeFileSync(MAP_PATH, out);
}

// Add a mapping LIVE: mutate the in-memory map (next staging run sees it without
// a restart) AND persist to disk (survives restart). Used by /map + (future) auto-map.
function liveAddMapping(key, entry) {
  SKU_MAPPINGS[key] = entry;
  persistMappingToFile(key, entry);
}

// Insert OR replace a mapping LIVE (in memory and on disk). liveAddMapping only
// inserts; the discontinued desk needs to replace an entry with its HALT_.
function liveSetMapping(key, entry) {
  skuMapFile.writeEntry(key, entry);
  SKU_MAPPINGS[key] = entry;
}

// A line the resolver can work on: no sku-map entry at all, or an UNMAPPED*
// placeholder. Samples, HALTs and title mismatches are human decisions.
function isUnmappedLine(item) {
  if (sampleOf(item)) return false;
  const sku = item.sku || 'UNKNOWN';
  if (sku === 'UNKNOWN') return false;
  const m = resolveMappedEntry(sku);
  if (!m) return !extractDhehkSkuFromName(item.name);
  return typeof m === 'object' && (m.api_sku === 'UNMAPPED' || m.api_sku === 'UNMAPPED_GROUT');
}

// The sku-resolver's exact tier used to map provable Sechelt stock here, before
// staging (autoResolveExact). Removed 2026-11-02: Mac, "we prefer not to ship
// anything from sechelt, unless i say so". Unmapped lines are rejected and the
// resolver (lib/sku-resolver.js handleStageResult) proposes after the pass.

// Pull a SKU-shaped trailing token from an Amazon listing title.
// Many Schluter / Mapei listings end with " - <SKU>" where SKU is the canonical
// product code (e.g. "... - KL1V60E60", "... - DHEHK24043"). When present this
// is the ground truth — more reliable than ASIN→prosol_sku lookups, which have
// historically been mis-curated (see /docs incident 2026-04-29 KL1V60E60→KL1DRE60
// where a $400 channel body was shipped as a $166 grate). Returns null when no
// trailing SKU is detectable so callers fall back to the map.
function extractTrailingSku(name) {
  const text = String(name || '').trim();
  const m = text.match(/[\s\-,]\s*([A-Z][A-Z0-9/\-]{4,30})\s*$/);
  if (!m) return null;
  const sku = m[1].replace(/[\-/]$/, '');
  if (sku.length < 5) return null;
  if (!/[A-Z]/.test(sku) || !/\d/.test(sku)) return null;
  return sku;
}

function normalizeSkuForCompare(s) {
  return String(s || '').toUpperCase().replace(/[\s\-/]/g, '');
}

// Returns a string reason if the title's trailing SKU clearly differs from the
// mapped prosol/api SKU; null when they match or when the title has no SKU
// suffix to validate against.
function titleSkuMismatchReason(itemName, mappedSku) {
  const extracted = extractTrailingSku(itemName);
  if (!extracted) return null;
  const a = normalizeSkuForCompare(extracted);
  const b = normalizeSkuForCompare(mappedSku);
  if (!a || !b) return null;
  if (a === b) return null;
  // Substring match handles formatting variants: "KEBA100/125/10M" vs
  // "KEBA10012510M", "DHERT102/BW" vs "DHERT102BW", "KL1V60E60" vs "KL1V60E60-FBA".
  if (a.includes(b) || b.includes(a)) return null;
  return `title says "${extracted}" but sku-map points to "${mappedSku}"`;
}

// ── Prosol SUGGEST-only candidate search ─────────────────────────────────────
// When staging can't resolve a SKU, search Prosol's catalog by the product
// title and surface the top matches (api_sku + prosol_sku + name-with-size +
// stock) in the manualReview alert, so a human resolves the sku-map entry in
// one tap instead of logging into Prosol. This NEVER writes the sku-map and
// NEVER feeds the buy/PO path — the human always picks, so a wrong size/variant
// candidate can never become a wrong PO. Size is not a structured field on the
// storefront endpoint (it lives in the product name tail, e.g. "... - 946 mL"),
// so we surface the full name and tell the human to confirm size against title.
const SUGGEST_MAX_CANDIDATES = 5;

function prosolProductName(p) {
  return typeof p.name === 'object' ? (p.name?.en || p.name?.fr || '') : (p.name || '');
}

// Trailing SKU in the title is ground truth (often a direct hit); else a
// CLEANED title — the raw Amazon title (parentheticals, sizes, marketing words)
// produces poor fuzzy results, so strip size/unit tokens + parentheticals and
// cap to the first few significant words (brand + product line + variant).
// Never search the seller SKU (ASIN/Shopify id) — it isn't in Prosol's catalog.
const SUGGEST_SIZE_TOKEN_RE = /\b\d+(?:\.\d+)?\s?(?:ml|mL|l|litre|liter|oz|fl\s?oz|qt|quart|gal|gallon|lb|lbs|kg|g|mm|cm|sq\s?ft|sqft|ft|in|")\b/gi;
function buildSuggestQuery({ name, sku } = {}) {
  const trailing = extractTrailingSku(name);
  if (trailing) return trailing;
  let q = String(name || '').trim();
  if (q) {
    q = q.replace(/\([^)]*\)/g, ' ')          // drop parentheticals
         .replace(SUGGEST_SIZE_TOKEN_RE, ' ') // drop size/unit tokens
         .replace(/[®™]/g, ' ')
         .replace(/\s*[-–]\s*/g, ' ')         // separators → space
         .replace(/\s+/g, ' ').trim();
    const words = q.split(' ').filter(Boolean).slice(0, 6); // brand + line + variant
    if (words.length) return words.join(' ');
  }
  return sku && sku !== 'UNKNOWN' ? sku : null;
}

// One Prosol search → up to N candidate lines. Returns [] on any miss/garbage.
// Caller spaces calls (shared Prosol account). Ranks SKU/name token hits to the
// top but NEVER collapses to one — the human decides.
async function suggestProsolCandidates(client, query) {
  if (!query) return [];
  const res = await client.apiGet(`/api/storefront/products?search=${encodeURIComponent(query)}&limit=20`);
  if (!res || res.status !== 200) return [];
  let products;
  try { const d = JSON.parse(res.body); products = d.data || d; } catch { return []; }
  if (!Array.isArray(products) || !products.length) return [];
  const seen = new Set();
  const qNorm = normalizeSkuForCompare(query);
  // Rank by query-word overlap with the candidate name (so the model number,
  // variant/color word, etc. float the right product to the top), with a strong
  // bonus for an exact SKU token hit. Convenience only — never collapses to one.
  const qWords = String(query).toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const scored = products
    .filter((p) => { if (seen.has(p.id)) return false; seen.add(p.id); return true; }) // de-dupe EN/FR by id
    .map((p) => {
      const name = prosolProductName(p);
      const lname = name.toLowerCase();
      const overlap = qWords.reduce((n, w) => n + (lname.includes(w) ? 1 : 0), 0);
      const skuHit = qNorm && (normalizeSkuForCompare(p.sku).includes(qNorm)
        || normalizeSkuForCompare(p.prosol_sku).includes(qNorm)
        || normalizeSkuForCompare(name).includes(qNorm));
      return { p, name, score: (skuHit ? 100 : 0) + overlap };
    })
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, SUGGEST_MAX_CANDIDATES).map(({ p, name }) => ({
    apiSku: p.sku || null,
    prosolSku: p.prosol_sku || null,
    name,
    stock: p.stock_status || 'unknown',
  }));
}

function renderSuggestLines(query, candidates) {
  if (!candidates.length) return `\n\nProsol search ("${query}"): no candidates — map manually.`;
  const lines = candidates.map((c, i) =>
    `  ${i + 1}. ${c.name || '(no name)'}\n     api_sku=${c.apiSku || '?'}  prosol_sku=${c.prosolSku || '?'}  [${c.stock}]`);
  return `\n\nProsol candidates for "${query}" (confirm SIZE/variant against the title before adding to sku-map):\n${lines.join('\n')}`;
}

// Schluter DITRA-HEAT cable resolution now lives in lib/cable-sku.js so the
// PO path shares it. These thin wrappers bind the sku-map's cable_lookup table.
const extractDhehkSkuFromName = cableSku.extractDhehkSkuFromName;
const extractCableSku = (name) => cableSku.extractCableSku(name, SKU_MAP.cable_lookup);

function resolveOrderItems(order) {
  const resolved = [];
  const fixedWarehouseItems = [];
  const failures = [];
  // Structured subset of `failures`, for the Prosol suggest-step: only the
  // SKU-bearing cases where a Prosol catalog search by title can surface the
  // correct SKU. Each { sku, name } feeds buildSuggestQuery. Province/routing/
  // mixed/HALT/bundle/cable failures are intentionally NOT collected here.
  const failureItems = [];
  for (const item of (order.items || [])) {
    const sku = item.sku || 'UNKNOWN';
    // "Order a Sample" lines carry no SKU (→ UNKNOWN → SKIP in the sku-map),
    // so without this the order silently loses its only line and gets rejected
    // as "no in-scope items". Surface what was actually requested instead —
    // samples are vendor-fulfilled by hand, never auto-routed.
    const sampleName = sampleOf(item);
    if (sampleName) {
      const handle = sampleRefHandle(item);
      failures.push(`Sample of ${sampleName}${handle ? ` (${handle})` : ''} — vendor sample, fulfil manually`);
      continue;
    }
    const mapped = resolveMappedEntry(sku);
    const base = { sku, name: item.name || sku, qty: item.quantity || 1, original: item };
    const displayName = item.name || mapped?.product || sku;

    if (!mapped) {
      // Unknown ASIN — try to recover a Schluter cable SKU from the title
      // before giving up. Catches new cable-kit ASINs that haven't been
      // added to the map yet.
      const dhehkSku = extractDhehkSkuFromName(item.name);
      if (dhehkSku) {
        resolved.push({ ...base, kind: 'prosol', apiSku: dhehkSku, label: `${item.name || sku} → ${dhehkSku}` });
        continue;
      }
      failures.push(`No sku-map entry for ${sku} (${item.name || 'unnamed item'})`);
      failureItems.push({ sku, name: item.name || null });
      continue;
    }

    if (typeof mapped === 'string') {
      if (mapped === 'SKIP') continue;
      resolved.push({ ...base, kind: 'prosol', apiSku: mapped, label: item.name || sku });
      continue;
    }

    if (mapped.api_sku === 'SKIP') continue;

    // HALT_* sentinel — sku-map explicitly flags this ASIN as unsourceable
    // (e.g. customer-facing SKU not stocked at any Prosol location). Forces
    // human decision before we accidentally ship the wrong product.
    const apiHalt = typeof mapped.api_sku === 'string' && mapped.api_sku.startsWith('HALT_');
    const proHalt = typeof mapped.prosol_sku === 'string' && mapped.prosol_sku.startsWith('HALT_');
    if (apiHalt || proHalt) {
      failures.push(`${sku} flagged HALT (${mapped.api_sku}/${mapped.prosol_sku}) — ${mapped.note || 'manual review required before shipping'}`);
      continue;
    }

    // Full-length profiles never get a parcel label (lib/trade-pickup-only.js). Kept out of failureItems: a Prosol
    // search can't fix this one, the order has to be handled as a pickup.
    if (isPickupOnly(mapped)) {
      failures.push(`${sku}: ${pickupOnlyMessage([sku])}`);
      continue;
    }

    if (mapped.api_sku === 'UNMAPPED' || mapped.api_sku === 'UNMAPPED_GROUT') {
      failures.push(`Manual lookup required for ${sku} (${mapped.product || item.name || sku})`);
      failureItems.push({ sku, name: mapped.product || item.name || null });
      continue;
    }

    if (mapped.api_sku === 'UNMAPPED_CABLE') {
      const cableModel = extractCableSku(item.name);
      if (!cableModel) {
        failures.push(`Cable SKU unresolved from title for ${sku} (${item.name || sku})`);
        continue;
      }
      resolved.push({ ...base, kind: 'prosol', apiSku: cableModel, label: `${mapped.product || item.name} → ${cableModel}` });
      continue;
    }

    if (mapped.bundle) {
      if (!Array.isArray(mapped.components) || mapped.components.length === 0) {
        failures.push(`Bundle mapping malformed for ${sku}`);
        continue;
      }
      for (const comp of mapped.components) {
        let compSku = comp.api_sku;
        let compProduct = comp.product;
        // A kit's cable component is variant-specific (model varies by order),
        // so it's flagged UNMAPPED_CABLE. Resolve it from the order title the
        // same way the standalone cable listing does — the Amazon title ends
        // with the DHEHK model number.
        if (compSku === 'UNMAPPED_CABLE') {
          const cableModel = extractCableSku(item.name);
          if (!cableModel) {
            failures.push(`Bundle cable unresolved from title for ${sku} (${item.name || sku})`);
            continue;
          }
          compSku = cableModel;
          compProduct = `Schluter cable ${cableModel}`;
        }
        if (!compSku || String(compSku).startsWith('UNMAPPED')) {
          failures.push(`Bundle component unresolved for ${sku} (${comp.product || comp.api_sku || 'unknown'})`);
          continue;
        }
        // comp.qty is a per-bundle multiplier (e.g. a 2-pack bundle needs 2x the
        // component per unit ordered) — matches resolveSkuForPO's qty handling
        // in lib/amazon-po.js so PO quantity and Prosol inventory/routing agree.
        const compQty = (Number(comp.qty) || 1) * (Number(base.qty) || 1);
        resolved.push({ ...base, kind: 'prosol', apiSku: compSku, qty: compQty, label: `${mapped.product || item.name} / ${compProduct || compSku}` });
      }
      continue;
    }

    if (NON_PROSOL_MARKERS.has(mapped.api_sku)) {
      const fixed = fixedWarehouseFor(mapped, normalizeProvince(order.shipTo?.state));
      if (fixed.warehouseId) {
        fixedWarehouseItems.push({
          ...base,
          kind: 'fixed-warehouse',
          warehouseId: fixed.warehouseId,
          routeTo: mapped.route_to || null,
          label: mapped.product || item.name || sku,
        });
      } else if (mapped.po_vendor) {
        failures.push(`Non-Prosol item has no warehouse route (${fixed.error}): ${mapped.product || item.name || sku}`);
      } else {
        failures.push(`Non-Prosol item has no deterministic warehouse route: ${mapped.product || item.name || sku}`);
      }
      continue;
    }

    // Title-vs-map sanity check: if the order's product name carries an
    // explicit trailing SKU (e.g. "... - KL1V60E60"), that's the ground
    // truth. Refuse to ship if the mapped prosol_sku is a different family.
    // This catches mis-curated mappings before they cost money.
    const finalSku = mapped.prosol_sku || mapped.api_sku;
    const mismatch = titleSkuMismatchReason(item.name, finalSku);
    if (mismatch) {
      failures.push(`${sku} title-vs-map mismatch: ${mismatch}`);
      failureItems.push({ sku, name: item.name || null });
      continue;
    }

    resolved.push({
      ...base, kind: 'prosol', apiSku: mapped.api_sku, prosolSku: mapped.prosol_sku || mapped.api_sku, label: mapped.product || item.name || sku,
      ...(isCatalogEntry(mapped) ? { catalog: true } : {}),
    });
  }
  return { resolved, fixedWarehouseItems, failures, failureItems };
}

// Province centroids for distance-based fallback sorting
const PROVINCE_LAT_LNG = {
  BC: [49.28, -123.12], AB: [51.05, -114.07], SK: [50.45, -104.62], MB: [49.90, -97.14],
  ON: [43.65, -79.38], QC: [46.81, -71.21], NB: [46.09, -66.66], NS: [44.65, -63.57],
  PE: [46.24, -63.13], NL: [47.56, -52.71], YT: [60.72, -135.05], NT: [62.45, -114.37], NU: [63.75, -68.52],
};

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

// Approx lat/lng by postal FSA (forward-sortation area). 2-char prefix wins over
// 1-char; falls back to the province centroid. ShipStation doesn't geocode, so
// this lets routing rank branches by distance to the actual delivery address.
const FSA_LATLNG = {
  A:[47.56,-52.71], B:[44.65,-63.60], C:[46.25,-63.13], E:[46.09,-64.77],
  G:[46.81,-71.21], G4:[48.83,-64.49], G5:[48.45,-68.52], G7:[48.43,-71.07], G8:[48.43,-71.07],
  H:[45.51,-73.59],
  J:[45.55,-73.45], J1:[45.40,-71.89], J6:[45.78,-73.43], J7:[45.70,-73.95], J8:[45.48,-75.70], J9:[45.48,-75.70],
  K:[45.42,-75.70], L:[43.50,-79.70], M:[43.70,-79.40], N:[43.00,-81.25], P:[46.50,-81.00],
  R:[49.90,-97.14], S:[50.45,-104.62], S7:[52.13,-106.67],
  T:[51.05,-114.07], T5:[53.55,-113.49], T6:[53.55,-113.49], T7:[53.55,-113.49], T8:[53.55,-113.49], T9:[53.55,-113.49],
  V:[49.25,-123.10], X:[62.45,-114.37], Y:[60.72,-135.06],
};
function postalLatLng(postalCode, province) {
  const p = String(postalCode || '').replace(/\s/g, '').toUpperCase();
  return FSA_LATLNG[p.slice(0, 2)] || FSA_LATLNG[p[0]] || PROVINCE_LAT_LNG[province] || [45, -75];
}

// Units this order needs per SKU, keyed exactly like inventoryBySku
// (cacheKey = api_sku || prosol_sku). Summed across line items and bundle
// components so multi-line and multi-qty orders count correctly.
function requiredQtyBySku(order) {
  const req = {};
  for (const item of (order.resolvedItems || [])) {
    const key = item.apiSku || item.prosolSku;
    if (!key) continue;
    req[key] = (req[key] || 0) + (Number(item.qty) || 1);
  }
  return req;
}

// Quantity-aware branch scoring. Returns the branch's SURPLUS beyond what the
// order needs (min over SKUs of have - need), or -Infinity if the branch can't
// fully cover any single SKU's required qty. surplus >= 0 => branch can fulfill
// the whole order; higher = more headroom.
//
// Before 2026-07-09 this only checked qty >= 2 (then >= 1) and ignored the order
// quantity entirely, so a 5-roll order routed to the nearest branch holding a
// single unit (order 701-2156847 -> Richmond). The old qty>=2 "phantom last
// unit" guard (added for the 2026-04-21 702-7750339 -> Burnaby incident) was
// necessary but insufficient: it never scaled with order size.
function scoreWarehouseAgainstOrder(locId, inventoryBySku, requiredBySku, { perSkuSpare = false } = {}) {
  let minSurplus = Infinity;
  for (const [key, entry] of Object.entries(inventoryBySku)) {
    const need = requiredBySku[key] || 0;
    const stock = entry.locationStock?.[locId];
    const have = (stock && stock.available) ? (Number(stock.quantity) || 0) : 0;
    if (have < need) return -Infinity; // can't cover this SKU's full quantity
    // pick-notes.json exclude_locations: a branch whose stock for this product
    // is known to be wrong (Concord showed 15 C010861 on the storefront but could
    // allocate 0, #1418 sat 10 days, 2026-10-29).
    if (need && require('../../lib/pick-notes').excludedFor(key).includes(Number(locId))) return -Infinity;
    // pick-notes.json min_spare: some products need more than the usual 1 spare
    // before a branch is preferred (Sealer's Choice Gold quart: a branch with 1
    // regular quart and 40 PFAS-Free ones picked the wrong jug, 2026-10-07).
    const surplus = have - need - (perSkuSpare && need ? require('../../lib/pick-notes').spareFor(key) - 1 : 0);
    if (surplus < minSurplus) minSurplus = surplus;
  }
  return minSurplus === Infinity ? 0 : minSurplus;
}

// Human-readable coverage summary, surfaced in the planning error when no single
// branch can fulfill the whole order so a person can split or source manually.
function summarizeCoverage(order, inventoryBySku) {
  const req = requiredQtyBySku(order);
  return Object.entries(req).map(([key, need]) => {
    const entry = inventoryBySku[key];
    let best = 0, total = 0;
    for (const s of Object.values(entry?.locationStock || {})) {
      const q = (s && s.available) ? (Number(s.quantity) || 0) : 0;
      total += q; if (q > best) best = q;
    }
    return `${key}: need ${need}, best branch ${best}, total ${total}`;
  }).join('; ');
}

// Customer-proximity routing (2026-06-30): rank every active Prosol branch by
// distance to the delivery postal and pick the nearest one that can fulfill the
// ENTIRE order. Replaces the province-centroid + A/B-tier scheme, which funneled
// the whole east to Ottawa. Quantity-aware since 2026-07-09: pass 1 wants the
// nearest branch that covers every SKU's required qty plus a 1-unit buffer (the
// phantom-last-unit guard, now scaled to order size); pass 2 falls back to exact
// coverage. If no single branch can cover the full quantity, returns null and the
// caller surfaces it for manual split/sourcing rather than mis-routing to a
// branch that is short. NOTE: the legacy MAIN_HUBS / DEPRIORITIZED_LOCS /
// REGION_TIER_OVERRIDES / effectiveRegionForOrder tables above are retained for
// reference but NO LONGER drive routing.
function determineWarehouse(order, inventoryBySku) {
  const requiredBySku = requiredQtyBySku(order);
  const [lat, lng] = postalLatLng(order.shipTo?.postalCode, order.normalizedProvince);
  // Active Prosol branches only (numeric ids; excludes non_prosol + the old_*
  // deleted-warehouse duplicates), ranked nearest-first to the delivery address.
  const branches = Object.entries(LOCATION_MAP)
    .filter(([id, loc]) => /^\d+$/.test(id) && loc.active && !loc.non_prosol && loc.lat && loc.shipstation_warehouse_id)
    .map(([id, loc]) => ({ prosolLocId: Number(id), location: loc, km: haversineKm(lat, lng, loc.lat, loc.lng) }))
    .sort((a, b) => a.km - b.km);

  // Pass 1: nearest branch that covers the whole order with >= 1 spare per SKU
  // (phantom-last-unit guard, scaled to the order quantity).
  for (const b of branches) {
    if (scoreWarehouseAgainstOrder(b.prosolLocId, inventoryBySku, requiredBySku, { perSkuSpare: true }) >= 1) {
      return { prosolLocId: b.prosolLocId, location: b.location };
    }
  }
  // Pass 2: nearest branch that exactly covers the whole order.
  for (const b of branches) {
    if (scoreWarehouseAgainstOrder(b.prosolLocId, inventoryBySku, requiredBySku) >= 0) {
      return { prosolLocId: b.prosolLocId, location: b.location };
    }
  }
  return null;
}

/**
 * Combine per-package rate lists into one carrier quote: the cheapest service
 * offered for EVERY package, summed across packages. `perWeight` is
 * [{ count, rates }] where rates is ShipStation's getrates array for one box of
 * that weight. Returns null when no service covers every box.
 */
function bestCommonService(perWeight) {
  if (!perWeight.length || perWeight.some((p) => !Array.isArray(p.rates) || !p.rates.length)) return null;
  const tables = perWeight.map((p) => {
    const byService = {};
    for (const r of p.rates) {
      if (!r.serviceCode || !Number.isFinite(Number(r.shipmentCost))) continue;
      // ShipStation actually charges shipmentCost + otherCost (fuel surcharge, accessorials).
      byService[r.serviceCode] = { serviceName: r.serviceName || r.serviceCode, totalCost: Number(r.shipmentCost) + Number(r.otherCost || 0) };
    }
    return { count: p.count, byService };
  });
  const common = Object.keys(tables[0].byService).filter((s) => tables.every((t) => t.byService[s]));
  const best = common
    .map((s) => ({ serviceCode: s, serviceName: tables[0].byService[s].serviceName, totalCost: tables.reduce((sum, t) => sum + t.byService[s].totalCost * t.count, 0) }))
    .sort((a, b) => a.totalCost - b.totalCost)[0];
  return best || null;
}

/**
 * Pick between UPS and Purolator. Canada Post is decided separately by the
 * caller. Pure and exported so the Sechelt rule is unit-testable.
 *
 * Prosol lanes keep the long-standing preference: Purolator, with UPS only when
 * it is $4+ cheaper AND the global kill-switch is off.
 *
 * Sechelt (SECHELT_WAREHOUSE_ID) inverts it: UPS is preferred because it is the
 * only carrier that collects from that warehouse. UPS_ROUTING_DISABLED does not
 * gate Sechelt — that switch was raised for the June 2026 UPS pickup billing
 * outage on Prosol depots, and Sechelt UPS pickups are proven working
 * (147654::ups booked clean 2026-09-01 and 2026-09-07).
 */
function chooseNonCpCarrier({ ups, purolator, warehouseId } = {}) {
  const atSechelt = Number(warehouseId) === SECHELT_WAREHOUSE_ID;
  if (!ups && !purolator) return { winner: null, note: '' };
  if (!ups || !purolator) {
    const only = purolator || ups;
    if (only === ups && UPS_ROUTING_DISABLED && !atSechelt) {
      return { winner: only, note: 'UPS fallback — no Purolator rate; UPS pickups are DOWN, needs manual ups.com pickup' };
    }
    return { winner: only, note: '' };
  }
  if (atSechelt) {
    const puroSaves = ups.shipmentCost - purolator.shipmentCost;
    if (puroSaves >= SECHELT_PURO_SAVINGS_GAP) {
      return { winner: purolator, note: `Purolator kept at Sechelt — $${puroSaves.toFixed(2)} cheaper than UPS. ⚠ needs the manual depot drop.` };
    }
    return { winner: ups, note: `UPS chosen at Sechelt — the only carrier that collects from our warehouse${puroSaves < 0 ? ` (and $${Math.abs(puroSaves).toFixed(2)} cheaper)` : ''}` };
  }
  if (!UPS_ROUTING_DISABLED && (purolator.shipmentCost - ups.shipmentCost) >= 4) {
    return { winner: ups, note: `UPS chosen — saves $${(purolator.shipmentCost - ups.shipmentCost).toFixed(2)} vs Purolator` };
  }
  return { winner: purolator, note: '' };
}

async function getRates(order, fromPostalCode, warehouseId) {
  const bodyBase = {
    packageCode: 'package',
    fromPostalCode: fromPostalCode.replace(/\s/g, ''),
    toPostalCode: String(order.shipTo?.postalCode || '').replace(/\s/g, ''),
    toState: normalizeProvince(order.shipTo?.state) || order.shipTo?.state,
    toCountry: order.shipTo?.country || 'CA',
    toCity: order.shipTo?.city,
    confirmation: 'none',
    residential: !!order.shipTo?.residential,
  };

  // Rate per BOX, not per order. A multi-package order rated as one parcel
  // (6x DITRA30M = 234 lb, 2026-09-09) is over every carrier's parcel limit and
  // gets no quote at all. Identical boxes are rated once and multiplied. The
  // resulting shipmentCost is the order total, which is what the multi-package
  // buy path compares against for the >1.5x cost warning.
  let boxes = null;
  try { boxes = planPackages(order.items, order.weight); } catch { boxes = null; }
  const weights = (boxes && boxes.length > 1)
    ? boxes.map((p) => Math.max(0.1, Number(toLb(p.totalWeight).toFixed(2))))
    : [Math.max(0.1, Number(toLb(require('../../lib/package-split').declaredWeight(order.weight)).toFixed(2)))];
  const counts = new Map();
  for (const w of weights) counts.set(w, (counts.get(w) || 0) + 1);

  async function one(carrierCode) {
    const perWeight = [];
    for (const [w, count] of counts) {
      const res = await ssRequest('POST', '/shipments/getrates', { ...bodyBase, carrierCode, weight: { value: w, units: 'pounds' } });
      if (res.status !== 200) return null;
      let rates; try { rates = JSON.parse(res.body); } catch { return null; }
      perWeight.push({ count, rates });
    }
    const best = bestCommonService(perWeight);
    if (!best) return null;
    return {
      carrierCode,
      serviceCode: best.serviceCode,
      serviceName: best.serviceName,
      shipmentCost: best.totalCost,
      packages: weights.length,
    };
  }

  const street = `${order.shipTo?.street1 || ''} ${order.shipTo?.street2 || ''}`.trim();
  const cpHint = CP_HINT_RE.test(street);
  const [ups, purolator, canadaPost] = await Promise.all([
    one('ups_walleted'),
    one('purolator_walleted'),
    one('canada_post_walleted'),
  ]);

  if (cpHint) {
    if (!canadaPost) throw new Error('CP-hint address but Canada Post returned no rate');
    return { winner: canadaPost, note: 'CP-hint in address → Canada Post forced', compared: { ups, purolator, canadaPost } };
  }

  if (!ups && !purolator) throw new Error('No UPS or Purolator rate returned');

  // Prefer Purolator over UPS unless UPS is at least $4 cheaper.
  // Rationale: Purolator's domestic transit + pickup reliability beats UPS for
  // our Prosol lanes (busy depots run standing Purolator pickups; UPS has none
  // at most depots and shipments get stuck). The small price premium is worth
  // it — UPS only wins when the savings clearly justify it ($4+ cheaper).
  const picked = chooseNonCpCarrier({ ups, purolator, warehouseId });
  const bestNonCp = picked.winner;
  const nonCpNote = picked.note;
  // Canada Post price override for EGREGIOUS rural gouging (Mac 2026-07-24).
  // Normally CP is PO-box-only — CP pickups are unreliable at Prosol depots (no
  // standing pickups; Ottawa refused pickup and told us to use Purolator), so we
  // don't route to CP on price for routine orders. But rural extended-area
  // Purolator surcharges get absurd (Oak Bay NB: Puro $50 vs CP $5 for the same
  // 3 lb box). When the gap is this large the savings clearly justify the manual
  // CP handoff, so route CP. High threshold ($20) keeps it to the egregious
  // cases only; flagged via cpPriceOverride so the warehouse hands it off.
  if (canadaPost && bestNonCp && (bestNonCp.shipmentCost - canadaPost.shipmentCost) >= CP_PRICE_OVERRIDE_GAP) {
    return {
      winner: canadaPost,
      note: `Canada Post chosen on price — $${(bestNonCp.shipmentCost - canadaPost.shipmentCost).toFixed(2)} cheaper than ${formatCarrier(bestNonCp.carrierCode)} (rural surcharge). ⚠ needs manual CP handoff at the warehouse.`,
      compared: { ups, purolator, canadaPost },
      cpPriceOverride: true,
    };
  }
  return { winner: bestNonCp, note: nonCpNote, compared: { ups, purolator, canadaPost } };
}

const SHIPSTATION_WAREHOUSE_META = Object.fromEntries(
  Object.values(LOCATION_MAP)
    .filter((loc) => loc.shipstation_warehouse_id)
    .map((loc) => [String(loc.shipstation_warehouse_id), loc])
);

function formatCarrier(code) {
  return String(code || '—').replace('_walleted', '').replace(/_/g, ' ');
}

async function fetchOrder(orderId) {
  const res = await ssRequest('GET', `/orders/${orderId}`);
  if (res.status !== 200) throw new Error(`GET /orders/${orderId} failed: ${res.status} ${res.body.slice(0, 300)}`);
  return JSON.parse(res.body);
}

function assignmentMatches(order, assignment) {
  return Number(order.advancedOptions?.warehouseId || 0) === Number(assignment.warehouseId)
    && String(order.carrierCode || '') === String(assignment.carrierCode || '')
    && String(order.serviceCode || '') === String(assignment.serviceCode || '')
    && String(order.packageCode || '') === String(assignment.packageCode || '');
}

function buildUpdatePayload(order, assignment) {
  const advancedOptions = { ...(order.advancedOptions || {}), warehouseId: assignment.warehouseId };
  return {
    orderId: order.orderId,
    orderNumber: order.orderNumber,
    orderKey: order.orderKey,
    orderDate: order.orderDate,
    orderStatus: order.orderStatus,
    billTo: order.billTo,
    shipTo: normalizeShipTo(order.shipTo),
    items: order.items,
    advancedOptions,
    carrierCode: assignment.carrierCode,
    serviceCode: assignment.serviceCode,
    packageCode: assignment.packageCode,
  };
}

async function stageAssignment(orderSummary, assignment) {
  const liveOrder = await fetchOrder(orderSummary.orderId);
  if (assignmentMatches(liveOrder, assignment)) {
    return { status: 'already-correct', order: liveOrder };
  }

  const res = await ssRequest('POST', '/orders/createorders', [buildUpdatePayload(liveOrder, assignment)]);
  if (res.status !== 200) {
    throw new Error(`ShipStation update failed: ${res.status} ${res.body.slice(0, 300)}`);
  }

  await sleep(1200);
  const verified = await fetchOrder(orderSummary.orderId);
  if (!assignmentMatches(verified, assignment)) {
    throw new Error(
      `Verification mismatch after update. Expected warehouse=${assignment.warehouseId}, carrier=${assignment.carrierCode}, service=${assignment.serviceCode}, package=${assignment.packageCode}; got warehouse=${verified.advancedOptions?.warehouseId || 'blank'}, carrier=${verified.carrierCode || 'blank'}, service=${verified.serviceCode || 'blank'}, package=${verified.packageCode || 'blank'}`
    );
  }

  return { status: 'updated', order: verified };
}

function renderTable(rows) {
  const headers = ['Order #', 'Item', 'To', 'From', 'Carrier', 'Cost', 'Notes'];
  const widths = headers.map((h) => h.length);
  const matrix = rows.map((row) => [row.orderNumber, row.item, row.to, row.from, row.carrier, row.cost, row.notes || '']);
  for (const cols of matrix) cols.forEach((v, i) => { widths[i] = Math.max(widths[i], String(v || '').length); });
  const line = (cols) => `| ${cols.map((v, i) => String(v || '').padEnd(widths[i])).join(' | ')} |`;
  return [line(headers), line(widths.map((w) => '-'.repeat(w))), ...matrix.map(line)].join('\n');
}

// ── Core exported function ───────────────────────────────────────────────────

// ── Large-order review gate ──────────────────────────────────────────────────
// A high-value / heavy / many-box order is held for human review on purpose,
// before it ever hits the rate step, and pages Mac by URGENT email. Thresholds
// are env-tunable so Mac can adjust without a deploy. See lib/pipeline.js
// (phaseStage) for the email + project memory for the "I wasn't notified" fix.
const LARGE_ORDER_VALUE_CAD = Number(process.env.LARGE_ORDER_VALUE_CAD || 2500);
const LARGE_ORDER_WEIGHT_LB = Number(process.env.LARGE_ORDER_WEIGHT_LB || 150);
const LARGE_ORDER_PACKAGES  = Number(process.env.LARGE_ORDER_PACKAGES  || 5);

// Order $ value (orderTotal if ShipStation populated it, else sum of line
// unitPrice*qty), total weight in lb, and how many physical boxes it splits to.
function computeOrderProfile(order) {
  const items = order.items || [];
  const sumItems = items.reduce((s, i) => s + (Number(i.unitPrice) || 0) * (Number(i.quantity) || 0), 0);
  const valueCad = Number(order.orderTotal) > 0 ? Number(order.orderTotal) : sumItems;
  const weightLb = toLb(order.weight);
  let packages = 1;
  try { packages = planPackages(items, order.weight).length; } catch { packages = 1; }
  return { valueCad, weightLb, packages };
}

// Returns the list of threshold reasons an order trips, or [] if it's normal-sized.
function largeOrderReasons(profile) {
  const r = [];
  if (profile.valueCad >= LARGE_ORDER_VALUE_CAD) r.push(`$${Math.round(profile.valueCad).toLocaleString()} value`);
  if (profile.weightLb >= LARGE_ORDER_WEIGHT_LB) r.push(`${Math.round(profile.weightLb)} lb`);
  if (profile.packages >= LARGE_ORDER_PACKAGES)  r.push(`${profile.packages} boxes`);
  return r;
}

async function runOrders({ dryRun = false, filterOrderNumber = null, onProgress = () => {} } = {}) {
  onProgress({ type: 'status', message: filterOrderNumber ? `Fetching order ${filterOrderNumber}...` : 'Fetching awaiting_shipment orders from ShipStation...' });
  const allOrders = await fetchAwaitingOrders();
  // An approved swap for a discontinued item (lib/discontinued.js): the line is
  // resolved as the substitute. In memory only; ShipStation keeps the original.
  for (const o of allOrders) o.items = discontinued.applySwaps(o.orderNumber, o.items);
  let inScope = allOrders.filter(isInScope);
  if (filterOrderNumber) {
    inScope = inScope.filter(o => o.orderNumber === filterOrderNumber);
    if (!inScope.length) {
      return { dryRun, summary: { totalAwaiting: allOrders.length, amazonAwaiting: 0, plannable: 0, rejected: 0, errors: 1 }, assignments: [], manualReview: [{ orderNumber: filterOrderNumber, reason: 'Order not found in awaiting_shipment queue' }], errors: [] };
    }
  }
  const scopeOrders = [];
  const rejected = [];

  const amazonCount = inScope.filter(isAmazonOrder).length;
  const shopifyCount = inScope.filter(isShopifyOrder).length;
  onProgress({ type: 'status', message: `Found ${allOrders.length} total · ${amazonCount} Amazon · ${shopifyCount} Shopify. Filtering...` });

  for (const order of inScope) {
    // Pickup and local-delivery orders never get a courier label, and neither does an order Shopify shows as cancelled,
    // refunded in full (a pending refund counts) or emptied of lines (lib/local-fulfillment.js). Fails closed: a
    // Shopify order that can't be read is held this run and retried on the next.
    if (isShopifyOrder(order)) {
      const v = await localVerdict(order);
      if (v.action !== 'ship') {
        const local = ['PICK_UP', 'LOCAL', 'MARKER', 'MIXED'].includes(v.kind);
        rejected.push({ orderNumber: order.orderNumber, reason: v.reason, ...(local ? { local: true, localKind: v.kind, localLocation: v.location, localOrder: { orderNumber: order.orderNumber, customerEmail: order.customerEmail || null, shipTo: { name: order.shipTo?.name || null, phone: order.shipTo?.phone || null }, items: (order.items || []).map((i) => ({ sku: i.sku, name: i.name, quantity: i.quantity })) } } : {}) });
        continue;
      }
    }

    const province = normalizeProvince(order.shipTo?.state);
    if (!province) {
      rejected.push({ orderNumber: order.orderNumber, reason: `Unsupported province/state: ${order.shipTo?.state || 'blank'}` });
      continue;
    }

    const { resolved, fixedWarehouseItems, failures, failureItems } = resolveOrderItems(order);
    if (failures.length) {
      const unmappedItems = (order.items || []).filter(isUnmappedLine)
        .map((it) => ({ sku: it.sku, name: it.name || null, qty: it.quantity || 1 }));
      // All-sample orders belong to the sample desk (lib/sample-desk.js); the flag lets lib/pipeline.js skip the page.
      const allSamples = (order.items || []).length > 0 && (order.items || []).every((it) => sampleOf(it) || /^order a sample$/i.test(String(it.name || '').trim()));
      // Parcel flooring (+ sample pieces) belongs to the floor desk (lib/floor-desk.js, data/floor-parcel.json).
      let floorParcel = false;
      try {
        const fdesk = require('../../lib/floor-desk');
        const c = fdesk.classifyItems(order.items, fdesk.loadCatalog(), (it) => Boolean(sampleOf(it)) || /^order a sample$/i.test(String(it.name || '').trim()));
        floorParcel = c.floor.length > 0 && c.other.length === 0;
      } catch { floorParcel = false; }
      rejected.push({ orderNumber: order.orderNumber, reason: failures.join('; '), _suggestInputs: failureItems, ...(unmappedItems.length ? { unmappedItems } : {}), ...(allSamples ? { sample: true } : {}), ...(floorParcel ? { floorParcel: true } : {}) });
      continue;
    }
    const fixedWarehouseIds = [...new Set(fixedWarehouseItems.map((item) => item.warehouseId))];
    if (fixedWarehouseIds.length > 1) {
      rejected.push({ orderNumber: order.orderNumber, reason: `Conflicting fixed-warehouse rules: ${fixedWarehouseIds.join(', ')}` });
      continue;
    }
    if (fixedWarehouseIds.length && resolved.length) {
      rejected.push({ orderNumber: order.orderNumber, reason: 'Mixed Prosol and fixed non-Prosol routing requires manual review' });
      continue;
    }
    if (!resolved.length && !fixedWarehouseIds.length) {
      rejected.push({ orderNumber: order.orderNumber, reason: 'No in-scope run-orders items after filtering' });
      continue;
    }
    if (resolved.some((item) => isClearlyOutOfScope(item.name))) {
      rejected.push({ orderNumber: order.orderNumber, reason: 'Contains flooring-style item outside Amazon/Prosol run scope' });
      continue;
    }
    const guardHalt = await checkMappingGuard(resolved);
    if (guardHalt) {
      rejected.push({ orderNumber: order.orderNumber, reason: guardHalt });
      continue;
    }

    // Kerdi-Line size check (lib/kerdi-check.js, Mac 2026-10-07): an Amazon order
    // whose Kerdi-Line parts don't line up with the buyer's recent orders (channel
    // with no grate, mismatched lengths, the 3" ABS flange kit) is held and the
    // buyer is asked once (lib/pipeline.js). It ships after 24 h with no stop.
    if (orderSource(order) === 'amazon_ca') {
      const codes = resolved.map((i) => i.prosolSku || i.apiSku);
      if (codes.some((c) => kerdiCheck.parse(c))) {
        const issues = kerdiCheck.assess(codes, await kerdiOtherCodes(order));
        const d = kerdiCheck.decide({ orderNumber: order.orderNumber, shipByDate: order.shipByDate, issues });
        if (d.hold) {
          rejected.push({ orderNumber: order.orderNumber, reason: `Kerdi-Line check: waiting on the buyer (${d.reason})`, kerdi: true, kerdiIssues: issues, kerdiAsked: !!d.asked, customerEmail: order.customerEmail, shipToName: order.shipTo?.name || '' });
          continue;
        }
        if (issues.length) onProgress({ type: 'status', message: `Kerdi-Line check ${order.orderNumber}: ${d.why}`, orderNumber: order.orderNumber });
      }
    }

    // Large-order review gate: hold high-value/heavy/many-box orders for a human
    // and page Mac by URGENT email (lib/pipeline.js). Intentional — a big order
    // should be considered, not auto-shipped. Runs after mapping/routing checks
    // so a normal-sized order with a mapping issue still alerts on that instead.
    const profile = computeOrderProfile(order);
    const bigReasons = largeOrderReasons(profile);
    // A human release (Telegram /release, POST /api/orders/release) lets the
    // order through this gate once; the approval expires after 14 days.
    const released = bigReasons.length ? largeReleases.get(order.orderNumber) : null;
    if (bigReasons.length && released) {
      onProgress({ type: 'status', message: `Large order ${order.orderNumber} (${bigReasons.join(', ')}) released by ${released.by} ${String(released.at).slice(0, 16)}${released.warehouseCode ? `, branch pinned to ${released.warehouseCode}` : ''}`, orderNumber: order.orderNumber });
    }
    if (bigReasons.length && !released) {
      rejected.push({
        orderNumber: order.orderNumber,
        reason: `Large order held for review (${bigReasons.join(', ')})`,
        large: true,
        profile: {
          valueCad: profile.valueCad,
          weightLb: profile.weightLb,
          packages: profile.packages,
          customer: order.shipTo?.name || '',
          destination: `${order.shipTo?.city || ''}, ${normalizeProvince(order.shipTo?.state) || order.shipTo?.state || ''}`.replace(/^, /, ''),
          orderDate: order.orderDate || null,
          source: orderSource(order),
        },
      });
      continue;
    }

    scopeOrders.push({
      ...order,
      source: orderSource(order),
      normalizedProvince: province,
      resolvedItems: resolved,
      fixedWarehouseId: fixedWarehouseIds[0] || null,
      fixedWarehouseItems,
    });
  }

  onProgress({ type: 'status', message: `${scopeOrders.length} orders in scope, ${rejected.length} flagged. Logging into Prosol...` });

  const client = new ProsolClientV2();
  await client.init();
  onProgress({ type: 'status', message: 'Prosol session ready. Checking inventory and rates...' });

  try {
    const inventoryCache = new Map();
    const plannedAssignments = [];
    const planningErrors = [];
    const stagingErrors = [];

    for (const order of scopeOrders) {
      try {
        let warehouseId;
        let warehouseLabel;
        let fromPostalCode;
        // The exact Prosol branch (product_inventory_location_id) the router
        // chose by stock — the branch the goods ship from, the label origin, and
        // (for direct ordering) the branch the Prosol order is created at. Kept
        // explicitly so direct-order placement can't drift from label/pickup.
        let prosolLocId;
        const itemPool = order.resolvedItems.length ? order.resolvedItems : order.fixedWarehouseItems;

        if (order.fixedWarehouseId) {
          const fixedWarehouse = SHIPSTATION_WAREHOUSE_META[String(order.fixedWarehouseId)];
          if (!fixedWarehouse) throw new Error(`Fixed warehouse ${order.fixedWarehouseId} is not in the ShipStation warehouse map`);
          warehouseId = Number(order.fixedWarehouseId);
          warehouseLabel = `${fixedWarehouse.city} (${fixedWarehouse.code})`;
          fromPostalCode = fixedWarehouse.postal_code;
          prosolLocId = fixedWarehouse.id;
        } else {
          const inventoryBySku = {};
          // The Prosol storefront search API and the PO catalog use different
          // SKU formats depending on the product line:
          //   - Aqua Mix: api_sku='C030192-4' is the storefront key; prosol_sku='C030192-01' is PO-only
          //   - Schluter KD-STR: api_sku='13572' (SF id, no storefront hit); prosol_sku='KD-STR' is the storefront key
          // Try api_sku first; on miss, retry with prosol_sku before giving up.
          const skuPairs = [...new Map(
            order.resolvedItems.map((item) => {
              const primary = item.apiSku || item.prosolSku;
              const fallback = item.prosolSku && item.prosolSku !== primary ? item.prosolSku : null;
              return [primary, { primary, fallback }];
            })
          ).values()];
          for (const { primary, fallback } of skuPairs) {
            const cacheKey = primary;
            if (!inventoryCache.has(cacheKey)) {
              onProgress({ type: 'inventory', message: `Checking Prosol stock: ${primary}`, orderNumber: order.orderNumber });
              let inv = await client.checkInventory(primary);
              if (!inv && fallback) {
                onProgress({ type: 'inventory', message: `Retry with prosol_sku: ${fallback}`, orderNumber: order.orderNumber });
                inv = await client.checkInventory(fallback);
              }
              inventoryCache.set(cacheKey, inv);
              await sleep(5000);
            }
            const inv = inventoryCache.get(cacheKey);
            if (!inv) {
              // Tagged for lib/discontinued.js: Prosol may have dropped the product (#1412, 2026-10-07).
              const err = new Error(`No Prosol inventory result for ${primary}${fallback ? ` (also tried ${fallback})` : ''}`);
              const line = order.resolvedItems.find((it) => (it.apiSku || it.prosolSku) === primary) || {};
              err.prosolGone = {
                sku: line.sku || primary, itemName: line.name || null, qty: line.qty || 1,
                apiSku: primary, prosolSku: fallback || line.prosolSku || null,
                channel: orderSource(order), orderDate: order.orderDate || null,
                unitPrice: line.original?.unitPrice ?? null,
                shipTo: { name: order.shipTo?.name || null, city: order.shipTo?.city || null, state: order.shipTo?.state || null },
              };
              throw err;
            }
            inventoryBySku[cacheKey] = inv;
          }

          // A large-order release may pin the branch (e.g. WCAS over CALN when
          // both are 206 km out but only the hub has real depth). The pin must
          // still cover the full quantity; it never overrides a stock shortfall.
          let warehouse = null;
          const pin = largeReleases.pinnedWarehouse(order.orderNumber);
          if (pin) {
            const hit = Object.entries(LOCATION_MAP).find(([id, l]) => /^\d+$/.test(id) && l.active && !l.non_prosol && l.shipstation_warehouse_id && String(l.code || '').toUpperCase() === pin);
            if (!hit) throw new Error(`Released with branch pin ${pin}, but no active Prosol branch has that code`);
            const [pinId, pinLoc] = hit;
            if (scoreWarehouseAgainstOrder(Number(pinId), inventoryBySku, requiredQtyBySku(order)) < 0) {
              throw new Error(`Released with branch pin ${pin}, but ${pinLoc.city} cannot cover the full quantity (${summarizeCoverage(order, inventoryBySku)})`);
            }
            warehouse = { prosolLocId: Number(pinId), location: pinLoc };
            onProgress({ type: 'status', message: `Branch pinned to ${pinLoc.city} (${pin}) by the large-order release`, orderNumber: order.orderNumber });
          } else {
            warehouse = determineWarehouse(order, inventoryBySku);
          }
          if (!warehouse) throw new Error(`No single Prosol branch can fulfill the full order quantity (${summarizeCoverage(order, inventoryBySku)}) — needs manual split or alternate sourcing`);
          warehouseId = Number(warehouse.location.shipstation_warehouse_id);
          warehouseLabel = `${warehouse.location.city} (${warehouse.location.code})`;
          fromPostalCode = warehouse.location.postal_code;
          prosolLocId = warehouse.prosolLocId;
        }

        onProgress({ type: 'rates', message: `Rate shopping for ${order.orderNumber}...`, orderNumber: order.orderNumber });
        const rate = await getRates(order, fromPostalCode, warehouseId);
        const itemSummary = itemPool.map((item) => `${item.qty}x ${item.label}`).join('; ');

        const assignment = {
          orderId: order.orderId,
          orderNumber: order.orderNumber,
          source: order.source || orderSource(order),
          itemSummary,
          destination: orderDestination(order),
          warehouseId,
          warehouseLabel,
          prosolLocId,
          carrierCode: rate.winner.carrierCode,
          serviceCode: rate.winner.serviceCode,
          packageCode: 'package',
          serviceName: rate.winner.serviceName,
          shipmentCost: rate.winner.shipmentCost,
          rateNote: rate.note,
          compared: rate.compared,
        };
        plannedAssignments.push(assignment);
        onProgress({ type: 'order-planned', orderNumber: order.orderNumber, warehouse: warehouseLabel, carrier: formatCarrier(rate.winner.carrierCode), cost: formatMoney(rate.winner.shipmentCost) });
      } catch (error) {
        planningErrors.push({ orderNumber: order.orderNumber, reason: error.message, ...(error.prosolGone ? { prosolGone: error.prosolGone } : {}) });
        onProgress({ type: 'order-error', orderNumber: order.orderNumber, reason: error.message });
      }
    }

    plannedAssignments.sort((a, b) => String(a.orderNumber).localeCompare(String(b.orderNumber)));

    const assignments = [];
    if (!dryRun) {
      onProgress({ type: 'status', message: 'Staging assignments in ShipStation...' });
    }

    for (const assignment of plannedAssignments) {
      try {
        const staged = dryRun
          ? { status: 'planned', order: await fetchOrder(assignment.orderId) }
          : await stageAssignment(assignment, assignment);
        const actualWarehouse = SHIPSTATION_WAREHOUSE_META[String(staged.order.advancedOptions?.warehouseId || '')];

        const row = {
          // Display fields
          orderNumber: assignment.orderNumber,
          item: assignment.itemSummary,
          to: assignment.destination,
          from: dryRun ? assignment.warehouseLabel : (actualWarehouse ? `${actualWarehouse.city} (${actualWarehouse.code})` : assignment.warehouseLabel),
          carrier: dryRun
            ? `${formatCarrier(assignment.carrierCode)} / ${assignment.serviceCode}`
            : `${formatCarrier(staged.order.carrierCode || assignment.carrierCode)} / ${staged.order.serviceCode || assignment.serviceCode}`,
          cost: formatMoney(assignment.shipmentCost),
          notes: [
            dryRun ? 'DRY RUN' : (staged.status === 'already-correct' ? 'Already staged' : 'Staged'),
            assignment.rateNote,
          ].filter(Boolean).join('; '),
          status: dryRun ? 'dry-run' : staged.status,
          compared: assignment.compared,
          // Machine-readable fields for pipeline (label buying, POs, email)
          orderId: assignment.orderId,
          warehouseId: assignment.warehouseId,
          carrierCode: assignment.carrierCode,
          serviceCode: assignment.serviceCode,
          packageCode: assignment.packageCode,
          shipmentCost: assignment.shipmentCost,
          weight: { value: Math.max(0.1, Number(toLb(staged.order.weight).toFixed(2))), units: 'pounds' },
          shipTo: staged.order.shipTo,
          items: staged.order.items,
          // 'amazon_ca' | 'shopify' — drives phasePos routing (Amazon goes to
          // the rotating 14-day SO; Shopify per-order calls createShopifySoPo
          // to create an SF Sales Order + PO under the Shopify account). Was
          // silently dropped from the row for a long time, which is why
          // Shopify orders shipped without SF SOs getting created.
          source: assignment.source || null,
        };
        assignments.push(row);

        if (!dryRun) {
          onProgress({ type: 'order-staged', orderNumber: assignment.orderNumber, status: staged.status });
        }
      } catch (error) {
        stagingErrors.push({ orderNumber: assignment.orderNumber, reason: error.message });
        onProgress({ type: 'order-error', orderNumber: assignment.orderNumber, reason: error.message });
      }
    }

    assignments.sort((a, b) => String(a.orderNumber).localeCompare(String(b.orderNumber)));

    // ── SUGGEST-only: enrich SKU-bearing rejections with Prosol candidates ──
    // Best-effort, reuses the already-authenticated `client` (still open here;
    // closed in finally). Sequential with 5s spacing (shared Prosol account —
    // protect it). Every failure is swallowed so the original rejection reason
    // ships unchanged; staging/buying of good orders is never affected. Writes
    // nothing and never feeds the buy/PO path.
    try {
      for (const row of rejected) {
        if (!Array.isArray(row._suggestInputs) || !row._suggestInputs.length) continue;
        const seenQueries = new Set();
        for (const fi of row._suggestInputs) {
          try {
            const query = buildSuggestQuery(fi);
            if (!query || seenQueries.has(query)) continue;
            seenQueries.add(query);
            onProgress({ type: 'status', message: `Prosol suggest search: ${query}` });
            const candidates = await suggestProsolCandidates(client, query);
            row.reason += renderSuggestLines(query, candidates);
            await sleep(5000);
          } catch (e) {
            console.error(`[suggest] ${row.orderNumber} (${fi && fi.sku}): ${e.message}`);
          }
        }
        delete row._suggestInputs;
      }
    } catch (e) {
      console.error(`[suggest] pass failed, shipping original reasons: ${e.message}`);
    }

    return {
      dryRun,
      summary: {
        totalAwaiting: allOrders.length,
        amazonAwaiting: amazonCount,
        shopifyAwaiting: shopifyCount,
        plannable: assignments.length,
        rejected: rejected.length,
        errors: planningErrors.length + stagingErrors.length,
      },
      assignments,
      manualReview: [...rejected, ...planningErrors].sort((a, b) => String(a.orderNumber).localeCompare(String(b.orderNumber))),
      errors: stagingErrors,
    };
  } finally {
    await client.close();
  }
}

// ── CLI mode ─────────────────────────────────────────────────────────────────

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run') || args.has('--plan');

  runOrders({
    dryRun,
    onProgress: (ev) => {
      if (ev.type === 'status') console.log(ev.message);
      else if (ev.type === 'inventory') console.log(`  ${ev.message}`);
      else if (ev.type === 'order-planned') console.log(`  Planned: ${ev.orderNumber} → ${ev.warehouse} via ${ev.carrier} (${ev.cost})`);
      else if (ev.type === 'order-staged') console.log(`  Staged: ${ev.orderNumber} (${ev.status})`);
      else if (ev.type === 'order-error') console.log(`  ERROR: ${ev.orderNumber} — ${ev.reason}`);
    },
  }).then((result) => {
    console.log(`\nRun-Orders ${dryRun ? 'planning snapshot (dry run)' : 'staging snapshot'}`);
    console.log(`Awaiting shipment total: ${result.summary.totalAwaiting}`);
    console.log(`Amazon awaiting shipment: ${result.summary.amazonAwaiting}`);
    console.log(`Plannable run-orders: ${result.summary.plannable}`);
    console.log('');
    if (result.assignments.length) console.log(renderTable(result.assignments));
    else console.log('No plannable run-orders found.');
    if (result.manualReview.length) {
      console.log('\nFlags / manual review');
      for (const row of result.manualReview) console.log(`- ${row.orderNumber}: ${row.reason}`);
    }
    process.exit(result.errors.length ? 2 : 0);
  }).catch((error) => {
    console.error(`Fatal: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { runOrders, checkMappingGuard, normalizeProvince, normalizeShipTo, orderSource, isShopifyOrder, buildSuggestQuery, suggestProsolCandidates, renderSuggestLines, liveAddMapping, liveSetMapping, resolveMappedEntry, resolveOrderItems, fixedWarehouseFor, requiredQtyBySku, scoreWarehouseAgainstOrder, determineWarehouse, summarizeCoverage, bestCommonService, chooseNonCpCarrier };
