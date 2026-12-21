/**
 * FBA replenishment PO draft manager.
 *
 * User clicks "Queue" on a row in the FBA Command dashboard → a line gets
 * added here. Lines are grouped by vendor for review + send.
 *
 * Persistence: data/fba/po-drafts/current.json (single active draft).
 * When sent, moves to data/fba/po-drafts/sent/<draftId>.json.
 *
 * Vendor derivation precedence:
 *   1. sku-map entry has `brand` === 'schluter' → "prosol"
 *   2. sku-map entry has valid `prosol_sku` (not NON_PROSOL / UNMAPPED*) → "prosol"
 *   3. product name matches brand regex (bona / aqua mix / perfect level) → that vendor
 *   4. fallback: "unknown"
 */

const fs = require('fs');
const path = require('path');
const prosolStock = require('./prosol-stock');

const DRAFTS_DIR = path.join(__dirname, '..', 'data', 'fba', 'po-drafts');
const CURRENT_PATH = path.join(DRAFTS_DIR, 'current.json');
const SENT_DIR = path.join(DRAFTS_DIR, 'sent');
const SKU_MAP_PATH = path.join(__dirname, '..', 'scripts', 'shipstation', 'sku-map.json');

function ensureDirs() {
  fs.mkdirSync(DRAFTS_DIR, { recursive: true });
  fs.mkdirSync(SENT_DIR, { recursive: true });
}

let _skuMapCache = null;
function loadSkuMap() {
  if (_skuMapCache) return _skuMapCache;
  _skuMapCache = JSON.parse(fs.readFileSync(SKU_MAP_PATH, 'utf8')).mappings || {};
  return _skuMapCache;
}

// ── Vendor derivation ───────────────────────────────────────────────────────

// Always CC'd on every vendor PO / internal warehouse email
const GLOBAL_CC = ['mac@customfc.ca'];

const VENDOR_META = {
  prosol: {
    label: 'Prosol',
    primary_brand: 'Schluter + Aqua Mix',
    email: 'cfc@prosol.ca', // shared order inbox since 2026-12-21
    cc: [...GLOBAL_CC],
    contact: 'Prosol order desk',
    note: 'Primary distributor for Schluter + Aqua Mix products',
  },
  treeco: {
    label: 'Treeco',
    primary_brand: 'Bona',
    email: 'briannam@treeco.ca', // Brianna is the go-to (Mac 2026-10-02), not Robyn
    cc: ['mattg@treeco.ca', ...GLOBAL_CC],
    contact: 'Brianna M. (Matt G. on CC)',
    note: 'Distributor for Bona products',
    warehouses: [
      {
        code: 'TRE-DEL',
        label: 'Delta (Timeless Wood Floors)',
        address1: '1230 Cliveden Ave',
        city: 'Delta',
        state: 'BC',
        postal: 'V3M6G4',
        country: 'CA',
        phone: '604-523-2235',
      },
      {
        code: 'TRE-CAL',
        label: 'Calgary',
        address1: '5211 52 St. SE',
        city: 'Calgary',
        state: 'AB',
        postal: 'T2B3T1',
        country: 'CA',
        phone: '403-219-3303',
      },
    ],
  },
  perfectlevel: {
    label: 'Perfect Level Master',
    self_fulfill: true,
    fulfillment_warehouse: 'SECH',
    fulfillment_warehouse_label: 'Custom Flooring — Sechelt',
    inventory_source: 'Salesforce',
    email: 'warehouse@customfc.ca',
    cc: [...GLOBAL_CC],
    contact: 'Sechelt warehouse inbox',
    email_content_type: 'labels+pack-instructions',
    note: 'Self-fulfilled from Sechelt. Verify SF stock, then email FBA box labels + pack/prep instructions to the Sechelt warehouse. Not a vendor PO.',
  },
  unknown: {
    label: 'Unknown vendor',
    email: null,
    cc: [],
    contact: null,
    note: 'Set vendor manually before sending',
  },
};

// Prosol branch that packs a line for FBA. The PO email, labels email, contact and ship-from follow the line's
// prosolBranch; lines without one are Calgary (every PO before 2026-10-15, e.g. PO-15555). New lines go to
// Concord (Mac 2026-10-15: Calgary "proven incompetent to fulfil"); PROSOL_FBA_BRANCH=WCAS switches back.
// firstTime: the branch has never done FBA prep, so the PO email carries the full labelling how-to.
const PROSOL_BRANCHES = {
  WCAS: { code: 'WCAS', city: 'Calgary', email: 'cfc@prosol.ca', contact: 'Prosol order desk', greeting: 'Hi,', address: '5760 9 St SE #105, Calgary AB T2H 1Z9', firstTime: false },
  WCON: { code: 'WCON', city: 'Concord', email: 'order.vaughan@prosol.ca', contact: 'Concord order desk', greeting: 'Hi team,', address: '161 Cidermill Ave, Concord ON L4K 4G5', firstTime: true },
};
const DEFAULT_PROSOL_BRANCH = PROSOL_BRANCHES[process.env.PROSOL_FBA_BRANCH] ? process.env.PROSOL_FBA_BRANCH : 'WCON';

// One email = one branch: refuse a mixed set rather than send Concord's lines to Calgary or the reverse.
function prosolBranchOf(lines) {
  const codes = [...new Set(lines.map((l) => l.prosolBranch || 'WCAS'))];
  if (codes.length > 1) throw new Error(`Lines span Prosol branches ${codes.join(', ')}: send each branch separately`);
  return PROSOL_BRANCHES[codes[0]] || PROSOL_BRANCHES.WCAS;
}

function deriveVendor({ asin, sku, product }) {
  const map = loadSkuMap();
  const entry = map[asin] || map[sku] || null;
  const pname = (entry?.product || product || '').toLowerCase();

  // 1. Brand-name overrides — these win over prosol_sku presence, because a
  //    Bona item may have a historical prosol_sku from the FBM pipeline but
  //    is actually ordered from Treeco. Same shape for Perfect Level.
  if (/\bbona(kemi)?\b/i.test(pname)) return 'treeco';
  if (/perfect[\s.-]*level/i.test(pname)) return 'perfectlevel';

  // 2. Schluter brand field → Prosol
  if (entry && (entry.brand || '').toLowerCase() === 'schluter') return 'prosol';

  // 3. Valid Prosol SKU → Prosol (covers Schluter + Aqua Mix + anything else
  //    Prosol stocks that we've mapped).
  if (entry && typeof entry === 'object') {
    const prosol = entry.prosol_sku || '';
    if (prosol && prosol !== 'NON_PROSOL' && !prosol.startsWith('UNMAPPED')) {
      return 'prosol';
    }
  }

  // 4. Product-name fallback for SKUs missing from map entirely
  if (/aqua[\s.-]*mix/i.test(pname)) return 'prosol';      // Prosol distributes Aqua Mix
  if (/schluter|kerdi|ditra|dilex|schiene/i.test(pname)) return 'prosol';

  return 'unknown';
}

// Cost derivation — unit cost from sku-map if present (none today, but leaves room)
function deriveUnitCost({ asin, sku }) {
  const entry = loadSkuMap()[asin] || loadSkuMap()[sku];
  // sku-map entries carry cost_cad; unit_cost was never written, so lines came in with no cost
  const cost = entry?.unit_cost ?? entry?.cost_cad;
  return cost ? Number(cost) : null;
}

// ── CRUD ────────────────────────────────────────────────────────────────────

function emptyDraft() {
  return {
    draftId: `draft-${new Date().toISOString().slice(0, 10)}-${Date.now().toString(36)}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'draft',
    lines: [],
  };
}

function loadCurrent() {
  ensureDirs();
  if (!fs.existsSync(CURRENT_PATH)) return emptyDraft();
  try {
    const d = JSON.parse(fs.readFileSync(CURRENT_PATH, 'utf8'));
    if (!d.lines) d.lines = [];
    return d;
  } catch {
    return emptyDraft();
  }
}

function saveCurrent(draft) {
  ensureDirs();
  draft.updatedAt = new Date().toISOString();
  fs.writeFileSync(CURRENT_PATH, JSON.stringify(draft, null, 2));
  return draft;
}

function clearCurrent() {
  ensureDirs();
  if (fs.existsSync(CURRENT_PATH)) fs.unlinkSync(CURRENT_PATH);
  return emptyDraft();
}

// ── Line operations ─────────────────────────────────────────────────────────

function findLine(draft, { asin, vendor }) {
  return draft.lines.find((l) => l.asin === asin && l.vendor === vendor);
}

/**
 * Add a line. If the same asin+vendor already exists, sets qty to the new value
 * (not additive — dashboard treats each click as "make my commitment this qty").
 */
function addLine(draft, { asin, sku, product, qty, recQty, addedFromTier, vendor: vendorOverride, mapCad, ourPrice, buyBoxPrice, autoAdjust = true }) {
  if (!asin) throw new Error('addLine: asin required');
  if (qty == null || qty < 1) throw new Error('addLine: qty must be >= 1');
  const vendor = vendorOverride || deriveVendor({ asin, sku, product });
  const existing = findLine(draft, { asin, vendor });
  const unitCost = deriveUnitCost({ asin, sku });
  const now = new Date().toISOString();

  // Stock-aware sizing for Prosol lines
  let prosolStockInfo = null;
  let actualQty = Number(qty);
  const skuMapEntry = loadSkuMap()[asin] || loadSkuMap()[sku];
  const prosolSku = (vendor === 'prosol' && skuMapEntry) ? (skuMapEntry.prosol_sku || null) : null;
  if (prosolSku && prosolSku !== 'NON_PROSOL' && !prosolSku.startsWith('UNMAPPED')) {
    const resolved = prosolStock.resolve(prosolSku, actualQty);
    prosolStockInfo = {
      prosolSku,
      ...resolved.stock,
      decision: resolved.decision,
    };
    if (autoAdjust && resolved.decision.action === 'capped') actualQty = resolved.decision.suggestedQty;
    if (resolved.decision.action === 'oos') {
      const err = new Error(`Prosol is out of stock on ${prosolSku} (${product || asin}). Not queued.`);
      err.code = 'PROSOL_OOS';
      err.prosolStock = prosolStockInfo;
      throw err;
    }
  }

  const availabilityBucket = deriveAvailabilityBucket({ vendor, prosolStockInfo });

  if (existing) {
    existing.qty = actualQty;
    existing.prosolStock = prosolStockInfo;
    existing.availabilityBucket = availabilityBucket;
    existing.updatedAt = now;
    return existing;
  }

  const line = {
    lineId: `L-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    asin,
    sku: sku || null,
    product: product || null,
    vendor,
    prosolBranch: vendor === 'prosol' ? DEFAULT_PROSOL_BRANCH : null,
    availabilityBucket,
    // State machine (2026-04-23 redesign):
    //   draft                → in the queue, not yet sent
    //   awaiting-dims        → PO email sent, waiting vendor reply with carton dims
    //   awaiting-labels-ack  → dims received, inbound plan created, labels sent
    //                           to vendor, waiting "ready to ship" confirmation
    //   awaiting-pickup      → vendor confirmed ready; UPS pickup can be booked
    //   in-transit           → UPS first-scan detected
    //   received             → Amazon checked in at FC
    //   complete             → fulfillableQuantity caught up with ordered qty
    state: 'draft',
    cartonDims: null,        // { count, L, W, H, weightLb, parseConfidence, raw } after vendor reply parse
    inboundPlan: null,       // { planKey, shipmentConfirmationId, fcCode, fcAddress, fnskuPdfPath, transportPdfPath }
    pickupBooking: null,     // { carrier, confirmationNumber, pickupDate, mergedWith }
    tracking: null,          // { trackingNumbers, lastScanAt, deliveredAt, receivedAt }
    qty: actualQty,
    recQty: recQty != null ? Number(recQty) : null,
    unitCost,
    extCost: unitCost ? Number((unitCost * actualQty).toFixed(2)) : null,
    mapCad: mapCad ?? null,
    ourPrice: ourPrice ?? null,
    buyBoxPrice: buyBoxPrice ?? null,
    prosolStock: prosolStockInfo,
    addedFromTier: addedFromTier || null,
    addedAt: now,
    updatedAt: now,
  };
  draft.lines.push(line);
  return line;
}

// State transition helpers. Kept deliberately linear — skipping states is
// intentional error surface, not convenience. Callers pass the lineIds they
// want to transition (bucket-level ops pass every line in a bucket).
const STATE_TRANSITIONS = {
  'draft': ['awaiting-dims'],
  'awaiting-dims': ['awaiting-labels-ack'],
  'awaiting-labels-ack': ['awaiting-pickup'],
  'awaiting-pickup': ['in-transit'],
  'in-transit': ['received'],
  'received': ['complete'],
  'complete': [],
};

function transitionLines(draft, lineIds, toState, { patch } = {}) {
  const now = new Date().toISOString();
  const changed = [];
  const refused = [];
  for (const id of lineIds) {
    const line = draft.lines.find((l) => l.lineId === id);
    if (!line) { refused.push({ lineId: id, reason: 'not found' }); continue; }
    const allowed = STATE_TRANSITIONS[line.state || 'draft'] || [];
    if (!allowed.includes(toState)) {
      refused.push({ lineId: id, reason: `can't go ${line.state || 'draft'} → ${toState}` });
      continue;
    }
    line.state = toState;
    line.updatedAt = now;
    if (patch) Object.assign(line, patch);
    changed.push(line);
  }
  return { changed, refused };
}

function linesFor(draft, { vendor, bucket, state }) {
  return draft.lines.filter((l) =>
    (!vendor || l.vendor === vendor) &&
    (!bucket || l.availabilityBucket === bucket) &&
    (!state || (l.state || 'draft') === state));
}

// Route a line into a bucket so ready-to-ship POs never share an email with
// backorder POs (2026-04-23 redesign — prior shape combined them, stranding
// in-stock items behind ~1wk cross-warehouse consolidation).
//   ready     — ship today from WCAS (prosol 'full', or unknown stock —
//               we're optimistic by default, vendor corrects on reply)
//   backorder — cross-warehouse consolidation (prosol 'backorder' or 'capped')
//   sechelt   — self-fulfill from our warehouse (perfectlevel vendor)
//
// Unknown-stock fix (2026-04-24): when prosolStockInfo or decision.action is
// absent (SKU not in sku-map, stock cache stale, no prosol_sku field), the
// old behavior defaulted to 'backorder' which was misleading — backorder
// specifically means "we know this needs cross-warehouse consolidation." If
// we don't know, 'ready' is the honest default; the vendor reply will tell
// us otherwise when they confirm stock.
function deriveAvailabilityBucket({ vendor, prosolStockInfo }) {
  if (vendor === 'perfectlevel') return 'sechelt';
  if (vendor === 'prosol') {
    const action = prosolStockInfo?.decision?.action;
    if (action === 'backorder' || action === 'capped') return 'backorder';
    // 'full', 'unknown', null, or no stock info → ready
    return 'ready';
  }
  return 'ready';
}

function updateLine(draft, lineId, { qty }) {
  const line = draft.lines.find((l) => l.lineId === lineId);
  if (!line) throw new Error(`Line ${lineId} not found`);
  if (qty != null) {
    if (qty < 1) throw new Error('qty must be >= 1');
    line.qty = Number(qty);
    if (line.unitCost) line.extCost = Number((line.unitCost * line.qty).toFixed(2));
    line.updatedAt = new Date().toISOString();
  }
  return line;
}

function removeLine(draft, lineId) {
  const i = draft.lines.findIndex((l) => l.lineId === lineId);
  if (i < 0) return null;
  const [removed] = draft.lines.splice(i, 1);
  return removed;
}

// ── Grouped view ────────────────────────────────────────────────────────────

function groupByVendor(draft) {
  const groups = {};
  for (const line of draft.lines) {
    const v = line.vendor || 'unknown';
    if (!groups[v]) {
      groups[v] = {
        vendor: v,
        ...VENDOR_META[v],
        lines: [],
        lineCount: 0,
        totalUnits: 0,
        totalCost: 0,
        hasCostData: true,
      };
    }
    groups[v].lines.push(line);
    groups[v].lineCount++;
    groups[v].totalUnits += line.qty;
    if (line.extCost != null) groups[v].totalCost += line.extCost;
    else groups[v].hasCostData = false;
  }
  // Fix floats
  for (const g of Object.values(groups)) {
    g.totalCost = Number(g.totalCost.toFixed(2));
  }
  return groups;
}

// Nested grouping: vendor → bucket → lines. Used by the Today's Plan UI and
// the bucket-aware send path so one Prosol draft with mixed availability
// yields two emails and two SF POs.
function groupByVendorAndBucket(draft) {
  const groups = {};
  for (const line of draft.lines) {
    const v = line.vendor || 'unknown';
    const b = line.availabilityBucket || 'ready';
    if (!groups[v]) groups[v] = { vendor: v, ...VENDOR_META[v], buckets: {} };
    if (!groups[v].buckets[b]) {
      groups[v].buckets[b] = { bucket: b, lines: [], lineCount: 0, totalUnits: 0, totalCost: 0, hasCostData: true };
    }
    const g = groups[v].buckets[b];
    g.lines.push(line);
    g.lineCount++;
    g.totalUnits += line.qty;
    if (line.extCost != null) g.totalCost += line.extCost;
    else g.hasCostData = false;
  }
  for (const v of Object.values(groups)) {
    for (const b of Object.values(v.buckets)) {
      b.totalCost = Number(b.totalCost.toFixed(2));
    }
  }
  return groups;
}

function summarize(draft) {
  const groups = groupByVendor(draft);
  return {
    draftId: draft.draftId,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    lineCount: draft.lines.length,
    totalUnits: draft.lines.reduce((s, l) => s + l.qty, 0),
    totalCostKnown: Number(draft.lines.reduce((s, l) => s + (l.extCost || 0), 0).toFixed(2)),
    unknownCostLines: draft.lines.filter((l) => l.extCost == null).length,
    vendorGroups: groups,
    vendorBucketGroups: groupByVendorAndBucket(draft),
  };
}

module.exports = {
  VENDOR_META,
  GLOBAL_CC,
  PROSOL_BRANCHES,
  DEFAULT_PROSOL_BRANCH,
  prosolBranchOf,
  deriveVendor,
  deriveAvailabilityBucket,
  loadCurrent,
  saveCurrent,
  clearCurrent,
  addLine,
  updateLine,
  removeLine,
  groupByVendor,
  groupByVendorAndBucket,
  summarize,
  emptyDraft,
  transitionLines,
  linesFor,
  STATE_TRANSITIONS,
};
