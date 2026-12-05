/**
 * Package splitter — decides how to split an order's line items into
 * physical packages before label-buying.
 *
 * Driven by `package_shape` tags in scripts/shipstation/sku-map.json:
 *  - "roll_kerdi":  KERDI waterproofing rolls, up to max_per_pkg (5) per box
 *  - "cable_kit":   DITRA-HEAT cable kit boxes, up to max_per_pkg (2) per box
 *  - "heat_sheet":  DITRA-HEAT / DUO / PS sheets, up to max_pkg_weight_lb (50) per box
 *  - "solo":        Ships alone — qty N → N separate packages
 *  - (default):     Combines with other default items into a single box
 *
 * Output: array of packages, each {items:[{sku,name,qty,unitWeight}], totalWeight}.
 * An order with no split-worthy items returns a single package containing all items.
 */

const path = require('path');

// No single box over 50 lb: what the branches pack and what parcel carriers take at
// normal rates (Mac, 2026-10-26).
const MAX_BOX_LB = 50;

let SKU_MAP;
function loadSkuMap() {
  if (!SKU_MAP) SKU_MAP = require(path.join(__dirname, '..', 'scripts', 'shipstation', 'sku-map.json'));
  return SKU_MAP;
}

function shapeOf(sku, skuMap) {
  const mappings = (skuMap || loadSkuMap()).mappings || {};
  const entry = mappings[String(sku || '')];
  if (!entry || typeof entry === 'string') return null;
  return {
    shape: entry.package_shape || null,
    maxPerPkg: Number.isFinite(entry.max_per_pkg) ? entry.max_per_pkg : null,
    maxPkgWeightLb: Number.isFinite(entry.max_pkg_weight_lb) ? entry.max_pkg_weight_lb : null,
  };
}

// Normalize ShipStation item weight to pounds. Items use {value, units}.
function itemWeightLb(item) {
  const w = item && item.weight;
  if (!w || !Number.isFinite(Number(w.value))) return null;
  const v = Number(w.value);
  const u = String(w.units || '').toLowerCase();
  if (u === 'pounds' || u === 'lb' || u === 'lbs') return v;
  if (u === 'ounces' || u === 'oz') return v / 16;
  if (u === 'grams' || u === 'g') return v / 453.592;
  if (u === 'kilograms' || u === 'kg') return v * 2.20462;
  return v; // unknown unit — treat as pounds
}

/**
 * Split an order's items into shipment packages.
 *
 * @param {Array} items       ShipStation order items: [{sku,name,quantity,weight:{value,units}}]
 * @param {Object} [orderWeight] Fallback order weight {value,units} if items missing weight
 * @param {Object} [skuMap]   Override sku-map for tests
 * @returns {Array<{items:Array, totalWeight:{value,units}, shape:string|null}>}
 */
function planPackages(items, orderWeight, skuMap) {
  const map = skuMap || loadSkuMap();
  const rows = (items || []).filter((i) => {
    if (!i || Number(i.quantity) <= 0) return false;
    // Drop non-physical lines — discount/promo codes carry no SKU and no
    // weight (e.g. Shopify WELCOME10). Previously these fell through to the
    // fallback unit weight (orderWeight/qty) and inflated the default box,
    // over-declaring the label. See project_pipeline_split_ship_bulky_orders.
    const hasSku = i.sku != null && String(i.sku).trim() !== "";
    const w = i.weight && Number(i.weight.value);
    const hasWeight = Number.isFinite(w) && w > 0;
    return hasSku || hasWeight;
  });
  if (!rows.length) {
    return [{ items: [], totalWeight: orderWeight || { value: 1, units: 'pounds' }, shape: null }];
  }

  // Compute per-item unit weight (lb). Fallback: order weight / total qty.
  const totalQty = rows.reduce((s, i) => s + Number(i.quantity || 0), 0);
  const fallbackUnitLb = (() => {
    const total = orderWeight && Number.isFinite(Number(orderWeight.value)) ? itemWeightLb({ weight: orderWeight }) || 1 : 1;
    return totalQty > 0 ? total / totalQty : 1;
  })();

  // Expand each item into unit-level entries for bin-packing, annotated with shape.
  const units = [];
  for (const item of rows) {
    const unitLb = itemWeightLb(item) ?? fallbackUnitLb;
    const classification = shapeOf(item.sku, map) || { shape: null, maxPerPkg: null, maxPkgWeightLb: null };
    const qty = Math.floor(Number(item.quantity));
    for (let i = 0; i < qty; i++) {
      units.push({
        sku: item.sku,
        name: item.name,
        unitLb,
        shape: classification.shape,
        maxPerPkg: classification.maxPerPkg,
        maxPkgWeightLb: classification.maxPkgWeightLb,
      });
    }
  }

  const packages = [];

  // Solo: each unit its own package by default.
  // Exception: when the SKU sets max_per_pkg, same-SKU multiples bundle
  // together up to that cap (and within max_pkg_weight_lb if set). Used by
  // long thin items like Kerdi Line drain channels — 2× 48" channels strap
  // into one package, not two. Different SKUs still ship separately.
  const solos = units.filter((u) => u.shape === 'solo');
  const solosBySku = new Map();
  for (const u of solos) {
    if (!solosBySku.has(u.sku)) solosBySku.set(u.sku, []);
    solosBySku.get(u.sku).push(u);
  }
  for (const [, group] of solosBySku) {
    const cap = group[0].maxPerPkg || 1;            // default 1 = legacy one-per-package
    const wtCap = group[0].maxPkgWeightLb || MAX_BOX_LB;
    let bin = null;
    for (const u of group) {
      if (!bin || bin.units.length >= cap || (bin.weight + u.unitLb) > wtCap) {
        if (bin) packages.push({
          items: aggregateItems(bin.units),
          totalWeight: { value: Number(bin.weight.toFixed(2)), units: 'pounds' },
          shape: 'solo',
        });
        bin = { units: [], weight: 0 };
      }
      bin.units.push(u);
      bin.weight += u.unitLb;
    }
    if (bin) packages.push({
      items: aggregateItems(bin.units),
      totalWeight: { value: Number(bin.weight.toFixed(2)), units: 'pounds' },
      shape: 'solo',
    });
  }

  // roll_kerdi: group together up to max_per_pkg
  const kerdiRolls = units.filter((u) => u.shape === 'roll_kerdi');
  if (kerdiRolls.length) {
    const cap = kerdiRolls[0].maxPerPkg || 5;
    for (let i = 0; i < kerdiRolls.length; i += cap) {
      const batch = kerdiRolls.slice(i, i + cap);
      packages.push({
        items: aggregateItems(batch),
        totalWeight: { value: Number(batch.reduce((s, u) => s + u.unitLb, 0).toFixed(2)), units: 'pounds' },
        shape: 'roll_kerdi',
      });
    }
  }

  // cable_kit: group DITRA-HEAT cable kit boxes together up to max_per_pkg (2).
  // Kept separate from roll_kerdi so cables don't mix with waterproofing rolls
  // in the same physical box.
  const cableKits = units.filter((u) => u.shape === 'cable_kit');
  if (cableKits.length) {
    const cap = cableKits[0].maxPerPkg || 2;
    for (let i = 0; i < cableKits.length; i += cap) {
      const batch = cableKits.slice(i, i + cap);
      packages.push({
        items: aggregateItems(batch),
        totalWeight: { value: Number(batch.reduce((s, u) => s + u.unitLb, 0).toFixed(2)), units: 'pounds' },
        shape: 'cable_kit',
      });
    }
  }

  // heat_sheet: pack up to max_pkg_weight_lb per package (first-fit decreasing)
  const sheets = units.filter((u) => u.shape === 'heat_sheet').slice().sort((a, b) => b.unitLb - a.unitLb);
  if (sheets.length) {
    const cap = sheets[0].maxPkgWeightLb || 50;
    const bins = [];
    for (const u of sheets) {
      const bin = bins.find((b) => b.weight + u.unitLb <= cap);
      if (bin) {
        bin.units.push(u);
        bin.weight += u.unitLb;
      } else {
        bins.push({ units: [u], weight: u.unitLb });
      }
    }
    for (const bin of bins) {
      packages.push({
        items: aggregateItems(bin.units),
        totalWeight: { value: Number(bin.weight.toFixed(2)), units: 'pounds' },
        shape: 'heat_sheet',
      });
    }
  }

  // Default: everything else, first-fit decreasing into boxes of at most MAX_BOX_LB.
  // Before 2026-10-26 this was one box with no limit: YourFloors #1432's two 38 lb
  // Ultrabond pails rated as a single 76.7 lb box ($166.66 vs $102.66 as two). A unit
  // heavier than the cap still gets a box of its own, since it can't be split.
  const defaults = units.filter((u) => !u.shape).sort((a, b) => b.unitLb - a.unitLb);
  if (defaults.length) {
    const bins = [];
    for (const u of defaults) {
      const bin = bins.find((b) => b.weight + u.unitLb <= MAX_BOX_LB);
      if (bin) {
        bin.units.push(u);
        bin.weight += u.unitLb;
      } else {
        bins.push({ units: [u], weight: u.unitLb });
      }
    }
    for (const bin of bins) {
      packages.push({
        items: aggregateItems(bin.units),
        totalWeight: { value: Math.max(0.1, Number(bin.weight.toFixed(2))), units: 'pounds' },
        shape: null,
      });
    }
  }

  // No items matched any category (shouldn't happen, but guard): return the original
  // order as a single package so we don't silently drop anything.
  if (!packages.length) {
    return [{
      items: rows.map((i) => ({ sku: i.sku, name: i.name, quantity: i.quantity })),
      totalWeight: orderWeight || { value: 1, units: 'pounds' },
      shape: null,
    }];
  }
  return packages;
}

function aggregateItems(units) {
  const bySku = {};
  for (const u of units) {
    if (!bySku[u.sku]) bySku[u.sku] = { sku: u.sku, name: u.name, quantity: 0 };
    bySku[u.sku].quantity += 1;
  }
  return Object.values(bySku);
}

/**
 * Declared weight for a label. A nominal 50 lb bag stored as 22.7 kg (50.04 lb) or 50.05 lb crosses the carriers'
 * 50 lb line and pays the heavy-piece charge: PEI 2026-07-21 label $94.61 at 50.04 lb; re-quoted 2026-12-04
 * Purolator $106.20 / UPS $78.53 at 50.04 lb vs $52.04 / $43.68 at 50.00 lb. A box within 0.1 lb over 50 is a
 * unit-conversion artefact of a 50 lb product, so it is declared at 50.00. Anything heavier keeps its real weight.
 * Accepts { value, units } (returned in pounds when clamped) or a number of pounds.
 */
function declaredWeight(w) {
  const isObj = w && typeof w === 'object';
  const lb = isObj ? itemWeightLb({ weight: w }) : Number(w);
  if (lb > 50 && lb <= 50.1) return isObj ? { value: 50, units: 'pounds' } : 50;
  return w;
}

function planPackagesDeclared(...args) {
  return planPackages(...args).map((p) => ({ ...p, totalWeight: declaredWeight(p.totalWeight) }));
}

module.exports = { planPackages: planPackagesDeclared, planPackagesRaw: planPackages, shapeOf, itemWeightLb, declaredWeight };
