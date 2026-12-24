'use strict';
/**
 * Own-stock sync planner: YourFloors Shopify stock for the products WE stock (Sechelt, Powell River), from Automayt.
 *
 * Why (Mac 2026-12-24, "ya"): nothing has kept these numbers current since Salesforce went. counter-stock-sync writes
 * only Prosol-found variants, and cfc-instock-sync only feeds the customfc.ca page. PolyBlend Plus grout showed 283 on
 * YF against about 100 real, and Arctic White sold on YF with none on hand.
 *
 * Pure: scripts/trade/own-stock-sync.js does the reading and writing.
 *
 * In scope, every one of: ACTIVE product, tracked, DENY (never sells past 0), numeric SKU that is Automayt item
 * PRD-<sku padded to 6>, sold by the each, sku-map entry absent or route_to CFC_SECHELT, and the latest counter-stock
 * snapshot did not find it at Prosol (a raw SKU like a QEP number can be a Prosol code: that one is Prosol's to set).
 *
 * Target per location: Automayt available at our stores (Sechelt = warehouse + showroom, Mac OK'd counting the
 * showroom), less what Shopify already holds for unshipped YF orders there (Automayt does not know about them yet,
 * so never sell the same bag twice). Pickup copies get the same as their main location. Calgary Warehouse (the
 * Prosol pool) goes to 0. Every other location, and any location the variant is not stocked at, is left alone.
 */

const LOC = {
  sechelt: 'gid://shopify/Location/65050771623',
  secheltPickup: 'gid://shopify/Location/87457923239',
  powell: 'gid://shopify/Location/65050837159',
  powellPickup: 'gid://shopify/Location/87457956007',
  calgaryPool: 'gid://shopify/Location/66856386727',
};
const EACH = new Set(['each', 'ea']);

function itemNumberFor(sku) {
  const s = String(sku || '').trim();
  return /^\d{3,6}$/.test(s) ? `PRD-${s.padStart(6, '0')}` : null;
}

// YF SKU = Automayt item number is NOT always true (2026-12-24: YF 9478 is Versabond-LFT Gray, PRD-009478 is a Nora
// epoxy stair filler; YF 8281 AquaFix laminate vs an aluminum threshold). So the names must agree. Automayt's
// description is short (brand · product · colour · size), so test how much of IT appears in the long Shopify title.
const NAME_STOP = new Set(['the', 'and', 'for', 'with', 'custom', 'building', 'products', 'supplies', 'flooring', 'floor',
  'centres', 'each', 'inch', 'lbs', 'prosol', 'coast', 'distributors', 'taiga', 'treeco', 'metropolitan', 'floors', 'pro', 'series']);
function nameWords(t) {
  return new Set(String(t || '').toLowerCase().replace(/[®™–—]/g, ' ').replace(/[^a-z0-9. ]+/g, ' ').split(/\s+/)
    .map((w) => w.replace(/\.$/, '').replace(/grey/g, 'gray').replace(/s$/, ''))
    .filter((w) => w.length > 2 && !NAME_STOP.has(w) && !/^[\d.]+$/.test(w)));
}
/** null when the Shopify name and the Automayt item are the same product, else why not. */
function nameMismatch(shopName, item) {
  const shop = nameWords(shopName);
  const am = nameWords(item.description);
  const n = [...am].filter((w) => shop.has(w)).length;
  if (!(n >= 3 || (n >= 2 && n / Math.max(1, am.size) >= 0.5))) return `name differs: Automayt "${String(item.description).slice(0, 60)}"`;
  const colour = nameWords(item.color && item.color !== '-' ? item.color : '');
  if (colour.size && [...colour].filter((w) => shop.has(w)).length / colour.size < 0.5) return `colour differs: Automayt "${item.color}"`;
  return null;
}

/** Why a variant is out of scope, or null when this sync owns it. */
function excludeReason({ variant, item, mapEntry, prosolFound }) {
  if (variant.productStatus !== 'ACTIVE') return 'product not active';
  if (!variant.tracked) return 'not tracked';
  if (variant.inventoryPolicy !== 'DENY') return 'sells past 0 (CONTINUE)';
  if (!itemNumberFor(variant.sku)) return 'SKU is not an Automayt item number';
  if (!item) return 'no Automayt item';
  if (!item.active || item.not_for_sale) return 'Automayt item inactive or not for sale';
  if (!EACH.has(String(item.stocking_unit || '').toLowerCase())) return `sold by ${item.stocking_unit || '?'} (area/length: not this sync)`;
  if (mapEntry && typeof mapEntry === 'object' && mapEntry.route_to !== 'CFC_SECHELT') return 'sku-map sends it elsewhere (Prosol, vendor or HALT)';
  if (prosolFound) return 'Prosol stocks it (counter-stock sets it)';
  if (variant.name && nameMismatch(variant.name, item)) return 'name/colour differs from the Automayt item';
  return null;
}

/** Automayt per-location rows -> { sechelt, powell }, available only, never negative. */
function ourStock(locations) {
  const sum = (re) => (locations || []).filter((l) => l && l.active !== false && re.test(String(l.name || '')))
    .reduce((t, l) => t + Math.max(0, Math.floor(Number(l.available) || 0)), 0);
  return { sechelt: sum(/^Sechelt/i), powell: sum(/^Powell River/i) };
}

/**
 * levels: Map(locationId -> { available, committed }) for the variant's stocked locations.
 * Returns the writes { locationId, from, to } (changes only) and the locations Automayt has stock for but the
 * variant is not stocked at (reported, never activated).
 */
function planVariant({ levels, stock }) {
  const want = [
    [LOC.sechelt, stock.sechelt], [LOC.secheltPickup, stock.sechelt],
    [LOC.powell, stock.powell], [LOC.powellPickup, stock.powell],
    [LOC.calgaryPool, 0],
  ];
  const writes = []; const unstocked = [];
  for (const [loc, base] of want) {
    const lv = levels.get(loc);
    if (!lv) { if (base > 0 && (loc === LOC.sechelt || loc === LOC.powell)) unstocked.push(loc); continue; }
    const to = Math.max(0, base - Math.max(0, Number(lv.committed) || 0));
    if (to !== lv.available) writes.push({ locationId: loc, from: lv.available, to });
  }
  return { writes, unstocked };
}

/**
 * Stop the whole run rather than write when the inputs look wrong. A run that would take many sellable variants
 * to 0 at once usually means a bad Automayt read, not a sell-out.
 */
function haltReason({ inScope, toZero, maxZero, itemsAgeH, snapshotAgeH, availMissing }) {
  if (itemsAgeH > 72) return `Automayt item list is ${Math.round(itemsAgeH)} h old (cfc-instock-sync not refreshing it)`;
  if (snapshotAgeH > 100) return `counter-stock snapshot is ${Math.round(snapshotAgeH)} h old: cannot tell which SKUs are Prosol's`;
  if (inScope > 0 && availMissing / inScope > 0.1) return `Automayt returned no stock for ${availMissing} of ${inScope} items`;
  if (toZero > maxZero) return `${toZero} sellable variants would go to 0 (limit ${maxZero})`;
  return null;
}

module.exports = { LOC, itemNumberFor, nameMismatch, excludeReason, ourStock, planVariant, haltReason };
