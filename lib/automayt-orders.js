/**
 * Automayt twins of run-orders' three Salesforce write flows. Each returns the
 * same result shape as its Salesforce original, so the callers (lib/pipeline.js,
 * server.js, lib/shopify-so-reconcile.js, lib/fba-po-sender.js) don't change.
 * Pick the backend with ERP_BACKEND through lib/erp-backend.js, never directly.
 *
 *   createShopifySoPo  ↔ lib/shopify-sf.js      createShopifySoPo
 *   createAmazonPOs    ↔ lib/amazon-po.js       createAmazonPOs
 *   createFbaPO        ↔ lib/fba-po-sender.js   createSalesforceFbaPO
 *
 * Deliberate differences from the Salesforce flows, each toward safety:
 * - No fuzzy item match (title LIKE, code prefix LIKE). Automayt treats a
 *   description match as never authoritative, so a miss auto-creates from the
 *   sku-map (as today) or goes to manual review.
 * - A vendor code shared by two items stops that line for a person to settle;
 *   Salesforce silently took the first row.
 * - PO lines carry the item's cost. The Salesforce Shopify flow wrote the sale
 *   price there.
 * - SO + lines and PO + lines are each one transaction, so there is no
 *   half-built order to clean up.
 * Idempotency keys come from our own ids and every request body is
 * deterministic (dates come from the order, shipment or draft, never "now"),
 * so a retry replays the original instead of tripping idempotency_key_reused.
 */

const crypto = require('crypto');
const am = require('./automayt');
const erp = require('./automayt-erp');
const { resolveLineQty } = require('./pbsi-uom');
const { loadSkuMap, deriveItemFields, resolveItemCost } = require('./shopify-sf');
const { fetchShippedOrdersForPO, resolveSkuForPO } = require('./amazon-po');
const tax = require('./channel-tax');
const channelTaxIo = require('./channel-tax-io');
const amazonTax = require('./amazon-line-tax');
const { openAmazonTaxQueue } = require('./amazon-tax-queue');
const settle = require('./automayt-settle');
const { livePricer } = require('./prosol-live-cost');

// Book tax exactly as Shopify charged it (per-line tax_charged), never let
// Automayt compute it from ship_to_region. 0 falls back to an exempt order
// with the tax kept in run-orders' record (data/channel-tax/), for an
// Automayt environment without tax_charged.
const taxAsCharged = () => process.env.AUTOMAYT_TAX_AS_CHARGED !== '0';
const SHOPIFY_TAX_RECORDED = {
  gst_exempt: true,
  pst_exempt: true,
  gst_exempt_id: 'Tax as charged: run-orders record',
  pst_exempt_id: 'Tax as charged: run-orders record',
};

const SKIP_API_SKUS = new Set(['UNMAPPED_CABLE', 'UNMAPPED', 'UNMAPPED_GROUT', 'SKIP', 'NON_PROSOL']);

// A mapped category the environment lacks (production has no "Adhesive",
// 2026-11-01) falls back to this one at auto-create, with a warning.
const defaultCategory = () => process.env.AUTOMAYT_CATEGORY_DEFAULT || 'Accessories';

// sku-map category → Automayt product category for auto-created items. The
// Salesforce item groups were Grout, Adhesive and Accessories (catch-all), see
// ITEM_GROUP_IDS in lib/shopify-sf.js; Automayt's migrated catalogue has a
// Grout and an Adhesive category (beta1, 2026-10-27).
function categoryFor(entry) {
  const grout = process.env.AUTOMAYT_CATEGORY_GROUT || 'Grout';
  const adhesive = process.env.AUTOMAYT_CATEGORY_ADHESIVE || 'Adhesive';
  const fallback = defaultCategory();
  const table = {
    'grout / sealant': grout,
    'flooring adhesive': adhesive,
    adhesive,
  };
  const cat = ((entry && entry.category) || '').trim().toLowerCase();
  return table[cat] || fallback;
}

const stripSku = (s) => String(s || '').trim().replace(/[\/-]/g, '');

// Drop-ship vendors besides Prosol (Mac 2026-12-17: "just do it the same way u'd do it for prosol, all that changes
// is the po and the email"). A NON_PROSOL sku-map entry with `po_vendor` ships from that vendor's warehouse (staging
// pins it with shipstation_warehouse_id) and goes on a confirmed PO to that vendor, exactly like a Prosol line: same
// SO, same PO shape, same receipt. Its vendor code is `vendor_item_id` (else `<vendor>_sku`); `unit_cost` is the
// vendor's price, used when the item has to be created. Without po_vendor a NON_PROSOL entry is still CFC own stock.
// Torlys (2026-12-23, #1528) is the same, except staging picks Calgary or Mississauga by the destination province
// (`ship_provinces` on the depots) instead of a pin on the entry.
const DROP_SHIP_VENDOR_REFS = { treeco: 'treecoVendor', torlys: 'torlysVendor' };
function dropShipOf(entry) {
  if (!entry || entry.api_sku !== 'NON_PROSOL' || !entry.po_vendor) return null;
  const vendor = String(entry.po_vendor).trim().toLowerCase();
  const code = entry.vendor_item_id || entry[`${vendor}_sku`];
  if (!DROP_SHIP_VENDOR_REFS[vendor]) return { vendor, error: `po_vendor '${entry.po_vendor}' has no Automayt vendor mapping` };
  if (!code) return { vendor, error: `po_vendor ${vendor} entry has no vendor_item_id` };
  const cost = Number(entry.unit_cost);
  return { vendor, code: String(code), unitCost: Number.isFinite(cost) && cost > 0 ? cost : null };
}
/** Automayt vendor id for a line's vendor: Prosol's id as passed, else the drop-ship vendor's ref (cached by resolveRef). */
async function vendorIdFor(vendor, prosolId) {
  if (!vendor || vendor === 'prosol') return prosolId;
  return erp.resolveRef(DROP_SHIP_VENDOR_REFS[vendor]);
}
/** One vendor for a PO's lines: a box ships from one warehouse, so two vendors on one PO is a mapping error. */
function poVendorOf(lines) {
  const vendors = [...new Set(lines.map((l) => l.vendor || 'prosol'))];
  return vendors.length === 1 ? { vendor: vendors[0] } : { error: `lines from more than one vendor (${vendors.join(', ')}) on one PO` };
}

/** The item's own cost (the PBSI__Cost__c equivalent), or null. */
function itemCost(item) {
  const c = item && item.cost;
  const v = c && (c.real_cost ?? c.vendor_cost ?? c.landed_cost);
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Where to price a line at Prosol: the PO code, plus the sku-map's pinned
 * product id when the entry is for that same code (a kit listing's entry is
 * not its components').
 */
function prosolRefFor(entry, code) {
  const bad = (v) => !v || v === 'NON_PROSOL' || v === 'SKIP';
  const prosolSku = !bad(code) ? code : entry && !bad(entry.prosol_sku) ? entry.prosol_sku : null;
  const sameCode = entry && prosolSku && (entry.prosol_sku === prosolSku || entry.api_sku === prosolSku);
  return { prosolSku, productId: sameCode && entry.prosol_product_id ? entry.prosol_product_id : null };
}

/**
 * Prosol's live price onto each Prosol PO line (Steph, 2026-11-18), item cost
 * updated when >1% off. lines: [{ automaytItem, prosolSku, productId, coverage, ... }];
 * sets costPrice on each and returns the prosol-cost steps.
 */
async function priceProsolLines(pricer, lines) {
  const steps = [];
  for (const it of lines) {
    if (!it.automaytItem) continue;
    const r = await pricer.price({ item: it.automaytItem, prosolSku: it.prosolRef && it.prosolRef.prosolSku, productId: it.prosolRef && it.prosolRef.productId, coverage: it.coverageSqft || null });
    it.costPrice = r.unitCost;
    if (r.step) steps.push({ ...r.step, lineRef: it.lineRef });
  }
  return steps;
}

function itemLabel(item) {
  return item.item_number || item.sku || item.vendor_code || item.id;
}

function ambiguityText(code, verdict) {
  const names = verdict.candidates.map(itemLabel).join(', ');
  return `vendor code ${code} matches ${verdict.candidates.length} Automayt items (${names}); a person must pick one`;
}

/** Why Opus didn't settle it, appended to today's error (nothing when auto-settle is off). */
const settleNote = (s, what = 'auto-pick') => (s && !s.off && s.reason ? ` (${what}: ${s.reason})` : '');

/** The code an ambiguous lookup answered for (the batch lookup's own input), else the fallback. */
const viaCode = (verdict, fallback) => (verdict.via && (verdict.via.vendor_code || verdict.via.item_number)) || fallback;

// BC is UTC-7 all year (reference_bc_permanent_daylight_time).
function todayPacific() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function ymd(input) {
  const s = String(input || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/**
 * Create a missing item from its sku-map entry, the createPbsiItem twin: same
 * stripped vendor code, same Prosol cost chain (refuse when no cost), same
 * derived manufacturer/style/colour/size. Automayt suffixes a clashing sku
 * itself, so there is no MFG- prefix. With no cost anywhere, Opus looks the
 * product up in Prosol under its right code first (lib/automayt-settle.js
 * fixMissingCost); mapKey is the sku-map key of `entry` it may correct.
 */
async function autoCreateItem({ mfgSku, prosolSku, productName, title, entry, vendorId, mapKey, vendorCost = null, dropShipVendor = null }) {
  if (dropShipVendor && vendorCost == null) throw new Error(`no unit_cost on the sku-map entry for this ${dropShipVendor} item: add the vendor's price, then re-run`);
  const vendorItemId = stripSku(prosolSku || mfgSku);
  if (!vendorItemId) throw new Error('autoCreateItem: need at least one of prosolSku / mfgSku');
  const itemNumber = stripSku(mfgSku || prosolSku || vendorItemId);
  const skuMap = loadSkuMap();
  const resolvedEntry = entry || (mfgSku && skuMap[mfgSku]) || (prosolSku && skuMap[prosolSku]) || null;
  const entryKey = mapKey || (entry ? null : [mfgSku, prosolSku].find((k) => k && skuMap[k]) || null);
  const derived = deriveItemFields(resolvedEntry, prosolSku || mfgSku);

  // A drop-ship vendor's item (not Prosol) is costed at that vendor's price from the sku-map, never Prosol's.
  let { cost, retail: liveRetail, source } = vendorCost != null
    ? { cost: vendorCost, retail: null, source: 'sku-map unit_cost (drop-ship vendor)' }
    : await resolveItemCost(prosolSku, mfgSku, resolvedEntry);
  if (cost === null) {
    const fix = await settle.fixMissingCost({ key: entryKey, entry: resolvedEntry, code: prosolSku || mfgSku, title: title || productName });
    if (fix.cost == null) {
      throw new Error(`no Prosol cost for ${prosolSku || mfgSku} (sku-map cost_cad empty, live Prosol + mirror miss) — add cost via /map${settleNote(fix, 'auto-fix')}`);
    }
    ({ cost, retail: liveRetail, source } = fix);
  }
  let retail = resolvedEntry && resolvedEntry.retail_cad ? Number(resolvedEntry.retail_cad) : null;
  if (retail === null && liveRetail != null) retail = liveRetail;

  const res = await erp.createItem({
    vendorCode: vendorItemId,
    itemNumber,
    description: (resolvedEntry && resolvedEntry.product) || productName || title || itemNumber,
    category: categoryFor(resolvedEntry),
    categoryFallback: defaultCategory(),
    unit: 'each',
    cost,
    retail,
    vendorId,
    manufacturer: derived.Manufacturer__c,
    style: derived.Original_Style_Name__c,
    color: derived.Color__c,
    size: derived.Size__c,
    upc: resolvedEntry && resolvedEntry.barcode,
  });
  return { item: res.item, created: !!res.created, costSource: source };
}

function mappedEntry(skuMap, sku) {
  const m = skuMap[String(sku || '')];
  return m && typeof m === 'object' ? m : null;
}

// ── Shopify ──────────────────────────────────────────────────────────────────

/** Lookup order mirrors findItemBySku: the Shopify SKU, then api_sku, then prosol_sku, each as vendor code then legacy item number. */
function shopifyCandidates(sku, mapped) {
  const out = [];
  const codes = [sku];
  if (mapped) {
    const ds = dropShipOf(mapped);
    for (const c of [mapped.api_sku, mapped.prosol_sku, ds && ds.code]) {
      if (c && c !== sku && !SKIP_API_SKUS.has(String(c)) && !codes.includes(c)) codes.push(c);
    }
  }
  for (const c of codes) {
    if (!c) continue;
    out.push({ vendorCode: String(c) }, { itemNumber: String(c) });
  }
  return out;
}

/** The Shopify money line for a REST order item: by line id, else a unique SKU + qty, else the same position. */
function matchMoneyLine(item, i, items, money) {
  if (item.id != null) {
    const hit = money.lines.find((l) => l.id === String(item.id));
    if (hit) return hit;
  }
  const same = money.lines.filter((l) => (l.sku || '') === (item.sku || '') && l.quantity === Number(item.quantity));
  if (same.length === 1) return same[0];
  if (money.lines.length === items.length && (money.lines[i].sku || '') === (item.sku || '')) return money.lines[i];
  return null;
}

const isSampleLine = (item, moneyLine) => !!item.sampleOf || (!item.sku && moneyLine && moneyLine.total === 0);

function moneyNote(m) {
  const taxes = m.tax.map((t) => `${t.code} ${t.amount}`).join(' + ') || 'no tax';
  const pre = tax.shopifyProcessingFee(m);
  const fee = m.feeUnknown
    ? `processing fee not reported by ${m.paidVia.join('/')}, none on the order`
    : `Shopify Payments fee ${m.fee.toFixed(2)}${pre != null && pre !== m.fee ? ` with tax, ${pre.toFixed(2)} before tax as the order's processing fee` : ''}`;
  return `Shopify ${m.orderNumber}: subtotal ${m.subtotal.toFixed(2)}, shipping ${m.shipping.toFixed(2)}, ${taxes}, total ${m.total.toFixed(2)}. ${fee}.`;
}

function poNumbersOf(so) {
  return ((so && so.purchase_orders) || []).map((p) => p.number || p.id).filter(Boolean);
}

async function createShopifySoPo({ shopifyOrder, onProgress = () => {}, trackingNumber = null, carrierCode = null, orderDateOverride = null, money = null, poFilter = null } = {}) {
  if (!shopifyOrder) throw new Error('shopifyOrder is required');

  const results = {
    shopifyOrder: shopifyOrder.orderNumber,
    steps: [],
    soId: null,
    soNumber: null,
    poId: null,
    poNumber: null,
    skipped: false,
    errors: [],
    backend: 'automayt',
  };
  const externalRef = String(shopifyOrder.orderNumber || '').replace(/^#/, '').trim();
  if (!externalRef) {
    results.errors.push({ step: 'validation', error: 'Shopify order has no order number' });
    return results;
  }

  // 1. Fixed records
  onProgress({ step: 'automayt-refs', message: 'Resolving Automayt house customer + Prosol...' });
  let customerId;
  let prosolId;
  try {
    customerId = await erp.resolveRef('shopifyCustomer');
    prosolId = await erp.resolveRef('prosolVendor');
    results.steps.push({ step: 'automayt-refs', success: true });
  } catch (err) {
    results.errors.push({ step: 'automayt-refs', error: err.message });
    return results;
  }

  // 1a. Skip-if-exists guard, fail closed like the Salesforce twin: a missing
  // SO costs one tick, a duplicate costs a reconciliation (2026-07-24).
  onProgress({ step: 'skip-check', message: 'Checking Automayt for an existing SO/PO...' });
  try {
    if (trackingNumber) {
      const found = await erp.checkTracking([trackingNumber]);
      const matches = found.get(String(trackingNumber)) || [];
      if (matches.length) {
        const numbers = matches.map((m) => m.number || m.id);
        results.skipped = true;
        results.skipReason = `PO ${numbers[0]} exists for tracking ${trackingNumber}`;
        results.existingCandidates = numbers;
        results.steps.push({ step: 'skip-check', success: true, skipped: true, reason: results.skipReason });
        return results;
      }
    }
    const existing = await erp.findSalesOrder('shopify', externalRef);
    if (existing) {
      results.skipped = true;
      results.skipReason = `SO ${existing.number} exists for shopify:${externalRef}`;
      results.existingCandidates = [...poNumbersOf(existing), existing.number];
      results.steps.push({ step: 'skip-check', success: true, skipped: true, reason: results.skipReason });
      return results;
    }
    results.steps.push({ step: 'skip-check', success: true, skipped: false });
  } catch (err) {
    results.errors.push({
      step: 'skip-check',
      error: `duplicate guard failed, SO/PO creation aborted for ${shopifyOrder.orderNumber} (nothing created): ${err.message || err}`,
    });
    results.steps.push({ step: 'skip-check', success: false, error: err.message, note: 'aborted — duplicate guard unavailable' });
    return results;
  }

  // 1b. What the customer paid: line totals after discounts, freight, tax by
  // code as charged, the processing fee. Fail closed: an SO priced from the
  // catalogue is exactly the hand adjustment this replaces.
  let orderMoney = money;
  if (!orderMoney) {
    try {
      orderMoney = await channelTaxIo.fetchShopifyOrderMoney(externalRef);
    } catch (err) {
      results.errors.push({ step: 'shopify-money', error: `could not read what Shopify charged, SO not created (nothing written): ${err.message}` });
      return results;
    }
  }
  results.money = {
    subtotal: orderMoney.subtotal, shipping: orderMoney.shipping, tax: orderMoney.tax, total: orderMoney.total,
    fee: orderMoney.fee, feeUnknown: !!orderMoney.feeUnknown, paidVia: orderMoney.paidVia || [], province: orderMoney.province,
  };
  results.steps.push({ step: 'shopify-money', success: true, total: orderMoney.total, tax: orderMoney.tax });

  // 2. Contact: only one with no customer or the house customer (Q21); a miss never blocks.
  let contactId = null;
  try {
    const contact = await erp.findOrderContact(shopifyOrder.email || (shopifyOrder.customer && shopifyOrder.customer.email), customerId);
    contactId = contact ? contact.id : null;
    results.steps.push({ step: 'find-contact', success: true, contactId, note: contact ? undefined : 'No usable contact — SO will be created without contact link' });
  } catch (err) {
    results.steps.push({ step: 'find-contact', success: false, error: err.message });
  }

  // 3. Resolve items in one batch, auto-create sku-mapped misses, convert area units.
  const SKU_MAP = loadSkuMap();
  const items = shopifyOrder.items || [];
  let verdicts;
  try {
    verdicts = await erp.resolveItems(items.map((item, i) => ({ key: i, candidates: shopifyCandidates(item.sku, mappedEntry(SKU_MAP, item.sku)) })));
  } catch (err) {
    results.errors.push({ step: 'find-item', error: `Item lookup failed: ${err.message}` });
    return results;
  }

  const resolvedItems = [];
  const sampleLines = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const moneyLine = matchMoneyLine(item, i, items, orderMoney);
    if (!moneyLine) {
      results.errors.push({ step: 'shopify-money', error: `Shopify line ${item.sku || item.title} has no matching priced line; left off the SO` });
      continue;
    }
    // Samples carry no SKU and no price; they stay on the SO as a description
    // line (no item, no PO) so the order's freight still lands somewhere.
    if (isSampleLine(item, moneyLine)) {
      sampleLines.push({ item, moneyLine, lineRef: `sample-${sampleLines.length + 1}` });
      continue;
    }
    const mapped = mappedEntry(SKU_MAP, item.sku);
    const ds = dropShipOf(mapped);
    if (ds && ds.error) {
      results.errors.push({ step: 'find-item', error: `Item ${item.sku}: ${ds.error}` });
      continue;
    }
    const verdict = verdicts.get(i);
    // A pinned pick from an earlier ambiguous lookup comes first (lib/automayt-settle.js).
    let amItem = await settle.pinnedItem({ key: item.sku, entry: mapped, codes: [item.sku, mapped && mapped.api_sku, mapped && mapped.prosol_sku, ds && ds.code] });
    if (!amItem && verdict.status === 'matched') amItem = verdict.item;

    if (!amItem && verdict.status === 'ambiguous') {
      const unitPrice = Number(moneyLine.quantity) > 0 ? tax.round2(moneyLine.total / Number(moneyLine.quantity)) : item.price;
      const pick = await settle.pickAmbiguous({
        key: item.sku, entry: mapped, code: viaCode(verdict, item.sku), candidates: verdict.candidates,
        line: { sku: item.sku, title: item.title, qty: item.quantity, unitPrice },
      });
      if (!pick.item) {
        results.errors.push({ step: 'find-item', error: `Item ${item.sku}: ${ambiguityText(item.sku, verdict)}${settleNote(pick)}` });
        continue;
      }
      amItem = pick.item;
      results.steps.push({ step: 'auto-pick-item', success: true, sku: item.sku, automaytItemId: amItem.id, itemNumber: itemLabel(amItem), pinned: !!pick.pinned, reason: pick.reason });
    }
    if (!amItem) {
      // Not found by code: an item may carry the code only in its description (lib/automayt-item-index.js).
      const hid = await settle.findHiddenItem({
        key: item.sku, entry: mapped, codes: [item.sku, mapped && mapped.api_sku, mapped && mapped.prosol_sku, ds && ds.code],
        line: { sku: item.sku, title: item.title, qty: item.quantity, unitPrice: item.price },
      });
      if (hid && hid.item) {
        amItem = hid.item;
        results.steps.push({ step: 'hidden-item', success: true, sku: item.sku, automaytItemId: amItem.id, itemNumber: itemLabel(amItem), pinned: !!hid.pinned, reason: hid.reason });
      } else if (hid) {
        results.errors.push({ step: 'find-item', error: `Item ${item.sku}: ${hid.reason}` });
        continue;
      }
    }
    if (!amItem && ds) {
      try {
        const created = await autoCreateItem({ mfgSku: ds.code, prosolSku: ds.code, productName: mapped.product, title: item.title, entry: mapped, vendorId: await vendorIdFor(ds.vendor, prosolId), mapKey: item.sku, vendorCost: ds.unitCost, dropShipVendor: ds.vendor });
        amItem = created.item;
        results.steps.push({ step: 'auto-create-item', success: true, sku: item.sku, automaytItemId: amItem.id, itemNumber: itemLabel(amItem), costSource: created.costSource, vendor: ds.vendor });
      } catch (err) {
        results.errors.push({ step: 'auto-create-item', error: `Auto-create failed for ${item.sku} (${ds.vendor} ${ds.code}): ${err.message}` });
      }
    }
    if (!amItem && !ds) {
      const prosolSku = mapped ? mapped.prosol_sku : null;
      const apiSku = mapped ? mapped.api_sku : null;
      const haveValidMapping = mapped && prosolSku && !SKIP_API_SKUS.has(String(prosolSku)) && !SKIP_API_SKUS.has(String(apiSku || ''));
      if (haveValidMapping) {
        try {
          const created = await autoCreateItem({ mfgSku: item.sku, prosolSku, productName: mapped.product, title: item.title, vendorId: prosolId });
          amItem = created.item;
          results.steps.push({ step: 'auto-create-item', success: true, sku: item.sku, automaytItemId: amItem.id, itemNumber: itemLabel(amItem), costSource: created.costSource });
        } catch (err) {
          results.errors.push({ step: 'auto-create-item', error: `Auto-create failed for ${item.sku}: ${err.message}` });
        }
      }
    }
    if (!amItem) {
      results.errors.push({ step: 'find-item', error: `Item not found in Automayt: SKU=${item.sku}, title=${item.title}` });
      continue;
    }

    const qtyRes = resolveLineQty({
      uom: amItem.stocking_unit,
      description: amItem.description,
      orderQty: item.quantity,
      coverageOverride: mapped ? mapped.coverage_sqft : null,
    });
    if (qtyRes.error) {
      results.errors.push({ step: 'find-item', error: `Area-UoM coverage unresolved for ${itemLabel(amItem)} (SKU=${item.sku}): ${qtyRes.error}` });
      continue;
    }
    if (qtyRes.isArea) {
      results.steps.push({ step: 'area-qty', success: true, sku: item.sku, itemNumber: itemLabel(amItem), rolls: item.quantity, coverage: qtyRes.coverage, qty: qtyRes.qty });
    }
    resolvedItems.push({
      ...item,
      quantity: qtyRes.qty,
      orderRolls: item.quantity,
      coverageSqft: qtyRes.isArea ? qtyRes.coverage : null,
      automaytItemId: amItem.id,
      itemNumber: itemLabel(amItem),
      salesPrice: amItem.retail_price != null ? Number(amItem.retail_price) : null,
      costPrice: itemCost(amItem),
      automaytItem: amItem,
      vendor: ds ? ds.vendor : 'prosol',
      prosolRef: ds ? null : prosolRefFor(mapped, mapped && mapped.prosol_sku),
      lineRef: `line-${i + 1}`,
      moneyLine,
    });
    results.steps.push({ step: 'find-item', success: true, sku: item.sku, automaytItemId: amItem.id, itemNumber: itemLabel(amItem) });
  }

  if (!resolvedItems.length && !sampleLines.length) {
    results.errors.push({ step: 'validation', error: 'No items could be resolved in Automayt. Cannot create SO/PO.' });
    return results;
  }

  // Lines carry what the customer paid (an area item's Shopify line total over
  // its converted sqft), freight is its own line, and with tax as charged
  // every line says its tax so Automayt computes none.
  const withTax = taxAsCharged();
  const taxed = (charged) => (withTax ? { tax_charged: charged } : {});
  const soLines = [
    ...resolvedItems.map((it) => ({
      item_id: it.automaytItemId,
      qty: String(it.quantity),
      unit_price: tax.unitPriceFor(it.moneyLine.total, it.quantity),
      line_type: 'material',
      external_line_ref: it.lineRef,
      ...taxed(it.moneyLine.taxCharged),
    })),
    ...sampleLines.map((s) => ({
      description: `Sample: ${s.item.title || s.item.sampleOf || 'flooring sample'}`.slice(0, 500),
      qty: String(Number(s.item.quantity) || 1),
      unit_price: tax.unitPriceFor(s.moneyLine.total, Number(s.item.quantity) || 1),
      line_type: 'material',
      external_line_ref: s.lineRef,
      ...taxed(s.moneyLine.taxCharged),
    })),
    ...orderMoney.shippingLines.map((sl, i) => ({
      description: `Shipping: ${sl.title}`.slice(0, 500),
      qty: '1',
      unit_price: sl.total.toFixed(2),
      line_type: 'freight',
      external_line_ref: `freight-${i + 1}`,
      ...taxed(sl.taxCharged),
    })),
  ];
  const soSubtotal = tax.round2(soLines.reduce((s, l) => s + Number(l.unit_price) * Number(l.qty), 0));
  const soTax = withTax ? tax.round2(soLines.reduce((s, l) => s + tax.sumCodes(l.tax_charged), 0)) : 0;
  results.moneyCheck = { shopifyTotal: orderMoney.total, soSubtotal, soTax, soTotal: tax.round2(soSubtotal + soTax), diff: tax.round2(soSubtotal + soTax - orderMoney.total) };
  if (results.moneyCheck.diff && withTax) {
    results.steps.push({ step: 'money-check', success: false, note: `SO total ${results.moneyCheck.soTotal} vs Shopify ${orderMoney.total} (a line was left off)` });
  }

  // 4. Sales order with every line, one transaction.
  onProgress({ step: 'create-so', message: 'Creating Automayt Sales Order...' });
  const orderDate = ymd(orderDateOverride) || ymd(shopifyOrder.createdAt);
  let so;
  try {
    const res = await erp.createSalesOrder({
      channel: 'shopify',
      externalRef,
      customerId,
      contactId,
      orderDate,
      taxTreatment: withTax ? null : SHOPIFY_TAX_RECORDED,
      shipToRegion: orderMoney.province,
      notes: moneyNote(orderMoney),
      processingFees: tax.shopifyProcessingFee(orderMoney),
      lines: soLines,
    });
    so = res.so;
    if (res.duplicate) {
      // Another process created it between the guard and this call.
      results.skipped = true;
      results.skipReason = `SO ${so.number} exists for shopify:${externalRef}`;
      results.existingCandidates = [...poNumbersOf(so), so.number];
      results.steps.push({ step: 'create-so', success: true, skipped: true, reason: results.skipReason });
      return results;
    }
    results.soId = so.id;
    results.soNumber = so.number;
    results.steps.push({ step: 'create-so', success: true, soId: so.id, replayed: !!res.replayed });
    for (const l of so.lines || []) results.steps.push({ step: 'create-so-line', success: true, lineRef: l.external_line_ref, lineId: l.id });
    onProgress({ step: 'create-so', message: `Created ${so.number}` });
  } catch (err) {
    results.errors.push({ step: 'create-so', error: err.message });
    return results;
  }

  // 4b. Draft invoice (a person posts it in Automayt). A failure doesn't stop the PO.
  try {
    const inv = await erp.draftInvoice(so.id, `shopify-${externalRef}-invoice`);
    results.invoiceNumber = inv.invoice.number || null;
    results.steps.push({ step: 'draft-invoice', success: true, invoiceId: inv.invoice.id, status: inv.invoice.status, created: inv.created });
  } catch (err) {
    results.steps.push({ step: 'draft-invoice', success: false, error: err.message });
  }

  // 5. NON_PROSOL / SKIP lines (CFC's own Sechelt stock) stay on the SO, never on the Prosol PO.
  const isNonProsolSku = (sku) => {
    const e = mappedEntry(SKU_MAP, sku);
    return !!(e && (e.api_sku === 'NON_PROSOL' || e.api_sku === 'SKIP')) && !dropShipOf(e);
  };
  // poFilter (optional), as in the Salesforce twin: () => false gives the SO
  // only, for a pickup / local-delivery order or a backfill whose vendor PO
  // already exists (linked by hand), so no second PO is ever raised.
  const poItems = resolvedItems.filter((i) => !isNonProsolSku(i.sku) && (!poFilter || poFilter(i)));
  if (!poItems.length) {
    results.poSkipped = true;
    results.poSkipReason = !resolvedItems.length
      ? 'samples only — no Prosol PO needed'
      : poFilter && resolvedItems.some((i) => !isNonProsolSku(i.sku))
        ? 'SO only (poFilter): no PO raised for this order'
        : 'all items NON_PROSOL (CFC own stock / Sechelt) — no Prosol PO needed';
    results.steps.push({ step: 'create-po', success: true, skipped: true, reason: results.poSkipReason });
    onProgress({ step: 'create-po', message: `Skipped PO — ${results.poSkipReason}` });
    return results;
  }

  // 6. Confirmed Prosol PO, linked line by line to the SO.
  onProgress({ step: 'create-po', message: 'Creating Automayt Purchase Order...' });
  const soLineByRef = new Map((so.lines || []).map((l) => [l.external_line_ref, l.id]));
  const customerName = shopifyOrder.customer
    ? `${shopifyOrder.customer.firstName || ''} ${shopifyOrder.customer.lastName || ''}`.trim()
    : (shopifyOrder.shippingAddress && shopifyOrder.shippingAddress.name) || 'Unknown';
  const itemDesc = poItems.map((i) => i.title || i.sku).join(', ');
  const poVendor = poVendorOf(poItems);
  if (poVendor.error) {
    results.errors.push({ step: 'create-po', error: poVendor.error });
    return results;
  }
  if (poVendor.vendor === 'prosol') {
    const pricer = livePricer({ erp, itemCost });
    try {
      results.steps.push(...await priceProsolLines(pricer, poItems));
    } finally {
      await pricer.close();
    }
  }
  const carrierPart = carrierCode ? ` — ${String(carrierCode).replace(/_walleted$/, '').replace(/_/g, ' ')}` : '';
  const trackingPart = trackingNumber ? ` — Tracking: ${trackingNumber}` : '';
  try {
    const res = await erp.createPurchaseOrder({
      idempotencyKey: `shopify-${externalRef}-po`,
      vendorId: await vendorIdFor(poVendor.vendor, prosolId),
      salesOrderId: so.id,
      channel: 'shopify',
      externalRef,
      trackingCode: trackingNumber || null,
      orderDate,
      shippingInstructions: `Shopify ${shopifyOrder.orderNumber} — ${customerName} — ${itemDesc}${carrierPart}${trackingPart}`.slice(0, 255),
      lines: poItems.map((it) => ({
        item_id: it.automaytItemId,
        qty: String(it.quantity),
        ...(it.costPrice != null ? { unit_cost: String(it.costPrice) } : {}),
        sales_order_line_id: soLineByRef.get(it.lineRef),
        external_line_ref: it.lineRef,
      })),
    });
    results.poId = res.po.id;
    results.poNumber = res.po.number;
    results.steps.push({ step: 'create-po', success: true, poId: res.po.id, duplicate: !!res.duplicate, replayed: !!res.replayed });
    onProgress({ step: 'create-po', message: `Created ${res.po.number}` });
  } catch (err) {
    results.errors.push({ step: 'create-po', error: err.message });
  }
  return results;
}

/**
 * Bring a refunded or cancelled Shopify order's Automayt SO in line. A full
 * refund cancels the SO (Automayt voids its open invoice or credits a paid
 * one). A partial refund becomes one credit note per Shopify refund on the
 * SO's posted invoice: the refunded lines by quantity, tax as Shopify refunded
 * it, the refund id in the note so a re-run skips it. A refund that can't be
 * credited by line (a partial shipping refund, money beyond the lines) or an
 * SO not yet invoiced is reported and left alone. Dry run unless apply is true.
 */
async function reconcileShopifyRefund({ orderNumber, money = null, apply = false } = {}) {
  const ref = String(orderNumber || '').replace(/^#/, '').trim();
  if (!ref) throw new Error('reconcileShopifyRefund: orderNumber required');
  const m = money || await channelTaxIo.fetchShopifyOrderMoney(ref);
  const found = await erp.findSalesOrder('shopify', ref);
  const so = found && !found.invoices ? await erp.getSalesOrder(found.id) : found;
  const plan = tax.shopifyRefundPlan(m, so);
  const out = { order: m.orderNumber, so: so ? so.number : null, action: plan.action, reason: plan.reason || null, feeNote: plan.feeNote || null, fee: m.fee, refunds: m.refunds, applied: false };
  if (plan.action === 'cancel' && apply) {
    await erp.cancelSalesOrder(so.id, `${plan.reason}; ${plan.feeNote || 'no processing fee'}`, `shopify-${ref}-cancel`);
    out.applied = true;
  }
  if (plan.action === 'credit-note-pending') Object.assign(out, await creditShopifyRefunds(ref, m, so, apply));
  return out;
}

const POSTED_INVOICE = new Set(['posted', 'sent', 'partial', 'paid']);
const creditNoteTag = (refundId) => `Shopify refund ${refundId}`;

async function creditShopifyRefunds(ref, m, so, apply) {
  const invoices = (so.invoices || []).filter((inv) => inv.type !== 'credit-note' && POSTED_INVOICE.has(inv.status));
  if (!invoices.length) return { action: 'credit-note-pending', reason: 'partial refund: the SO has no posted invoice to credit yet' };

  // Which posted invoice bills each SO line, and the refunds already credited.
  const invoiceOfLine = new Map();
  const done = new Set();
  for (const inv of invoices) {
    const full = await erp.getInvoice(inv.id);
    for (const l of full.lines || []) if (l.sales_order_line_id) invoiceOfLine.set(l.sales_order_line_id, inv.id);
    for (const cn of await erp.listCreditNotes(inv.id)) {
      for (const r of m.refunds) if (String(cn.notes || '').includes(creditNoteTag(r.id))) done.add(r.id);
    }
  }
  const soLines = await erp.listSalesOrderLines(so.id);

  const creditNotes = [];
  for (const refund of m.refunds) {
    const entry = { refundId: refund.id, total: refund.total, status: 'pending', lines: [], problems: [] };
    creditNotes.push(entry);
    if (done.has(refund.id)) {
      entry.status = 'done';
      continue;
    }
    const planned = tax.shopifyCreditNoteLines(m, refund, soLines);
    entry.lines = planned.lines;
    entry.problems = planned.problems;
    const unbilled = planned.lines.filter((l) => !invoiceOfLine.has(l.soLineId));
    if (unbilled.length) entry.problems.push(`not on a posted invoice: ${unbilled.map((l) => l.ref).join(', ')}`);
    if (entry.problems.length) continue;
    entry.status = 'ready';
    if (!apply) continue;

    const byInvoice = new Map();
    for (const l of planned.lines) {
      const id = invoiceOfLine.get(l.soLineId);
      if (!byInvoice.has(id)) byInvoice.set(id, []);
      byInvoice.get(id).push(l);
    }
    try {
      entry.creditNotes = [];
      for (const [invoiceId, lines] of byInvoice) {
        const cn = await erp.createCreditNote(invoiceId, {
          reason: 'other',
          notes: `${creditNoteTag(refund.id)}, ${String(refund.createdAt || '').slice(0, 10)}, order ${m.orderNumber}`,
          lines,
        }, `shopify-${ref}-refund-${refund.id}-cn-${invoiceId}`);
        entry.creditNotes.push({ id: cn.id, number: cn.number, total: cn.total });
      }
      entry.status = 'done';
    } catch (err) {
      entry.status = 'error';
      entry.problems.push(err.message);
    }
  }

  const open = creditNotes.filter((c) => c.status !== 'done');
  const out = {
    creditNotes,
    action: open.length ? (apply || open.some((c) => c.status !== 'ready') ? 'credit-note-pending' : 'credit-note') : 'credited',
    reason: open.filter((c) => c.problems.length).map((c) => `refund ${c.refundId}: ${c.problems.join('; ')}`).join(' | ') || null,
  };
  if (apply) out.applied = creditNotes.some((c) => c.creditNotes && c.creditNotes.length);
  return out;
}

// ── Amazon ───────────────────────────────────────────────────────────────────

/** findPbsiItem order: the vendor code (variants come from codeVariants), then the leading-zero fuzzy form (C100978-01 → C100978-1). */
/**
 * Codes an own-stock (NON_PROSOL) listing's Automayt item may carry: the
 * Salesforce item number from the sku-map, the listing SKU unless it is an
 * ASIN, and the maker's code at the end of the title; each as item number then
 * vendor code.
 */
function ownStockCandidates(item, entry) {
  const codes = [];
  const add = (c) => { if (c && !codes.includes(String(c))) codes.push(String(c)); };
  add(entry && entry.sf_item_name);
  if (item.sku && !/^B0[0-9A-Z]{8}$/.test(item.sku)) add(item.sku);
  const m = String(item.name || '').match(/ - ([A-Z0-9][A-Z0-9/-]{2,})\s*$/);
  if (m) add(m[1]);
  return codes.flatMap((c) => [{ itemNumber: c }, { vendorCode: c }]);
}

function amazonCandidates(prosolSku) {
  const out = [{ vendorCode: prosolSku }];
  const m = String(prosolSku).match(/^(.+)-0*(\d+)$/);
  if (m && `${m[1]}-${m[2]}` !== prosolSku) out.push({ vendorCode: `${m[1]}-${m[2]}` });
  return out;
}

/** received_at for an Amazon parcel: its ship date at noon Pacific, or omitted (server "now") when that is today or later. */
function amazonReceivedAt(shipDate) {
  const d = ymd(shipDate);
  return d && d < todayPacific() ? `${d}T12:00:00-07:00` : null;
}

/**
 * Set salePrice (a string unit price) on each resolved line from what Amazon
 * charged: the ShipStation item's unitPrice x quantity, split across a
 * bundle's components by catalogue value (cost, then equal shares when
 * neither is known), cents exact, then spread over the line's stocking qty
 * (sq ft for area items). An item with no Amazon price falls back to the
 * catalogue price, and the note says so.
 */
function priceAmazonLines(items, resolvedItems) {
  const missing = [];
  const byItem = new Map();
  for (const it of resolvedItems) {
    if (!byItem.has(it.itemIdx)) byItem.set(it.itemIdx, []);
    byItem.get(it.itemIdx).push(it);
  }
  for (const [idx, lines] of byItem) {
    const src = items[idx] || {};
    const unit = Number(src.unitPrice);
    if (!(unit > 0)) {
      missing.push(src.sku);
      for (const it of lines) it.salePrice = String(it.catalogPrice);
      continue;
    }
    const total = tax.round2(unit * (Number(src.quantity) || 1));
    const weightOf = (it) => (it.catalogPrice || 0) * it.quantity || (it.costPrice || 0) * it.quantity;
    const weights = lines.every((it) => weightOf(it) > 0) ? lines.map(weightOf) : lines.map(() => 1);
    const wsum = weights.reduce((a, b) => a + b, 0);
    let left = Math.round(total * 100);
    lines.forEach((it, i) => {
      const cents = i === lines.length - 1 ? left : Math.round((total * 100 * weights[i]) / wsum);
      left -= cents;
      it.salePrice = tax.unitPriceFor(cents / 100, it.quantity);
    });
  }
  return missing.length ? `no Amazon price in ShipStation for ${missing.join(', ')}: catalogue price used` : null;
}

/**
 * Expand an Amazon parcel's items (bundles, cables) through the sku-map and
 * find, or auto-create, each component in Automayt, with quantities in the
 * item's stocking unit. Problems go on orderResult.errors; lineRef(n) names the
 * n-th resolved line (1-based) for its external_line_ref.
 */
async function resolveAmazonItems(items, { skuMap, prosolId, orderResult, lineRef }) {
  const comps = [];
  const ownComps = [];
  let allItemsNonProsol = true;
  for (const [itemIdx, item] of items.entries()) {
    const entry = mappedEntry(skuMap, item.sku);
    const isNonProsol = entry && (entry.api_sku === 'NON_PROSOL' || entry.api_sku === 'SKIP');
    // A drop-ship vendor line (Treeco, Torlys): resolved and PO'd like a Prosol line, under its own vendor code.
    const ds = dropShipOf(entry);
    if (ds && ds.error) {
      orderResult.errors.push(`${item.sku} (${item.name}): ${ds.error}`);
      continue;
    }
    if (ds) {
      allItemsNonProsol = false;
      comps.push({ item, itemIdx, entry, comp: { prosolSku: ds.code, qty: item.quantity, product: entry.product || item.name, vendor: ds.vendor, vendorCost: ds.unitCost } });
      continue;
    }
    // An FBA listing missing from the sku-map can name its Prosol code itself
    // (vendorCode); such a line is matched, never auto-created.
    const resolved = resolveSkuForPO(item.sku, item.quantity, item.name)
      || (!entry && item.vendorCode ? [{ prosolSku: item.vendorCode, qty: item.quantity, product: item.name, noCreate: true }] : null);
    if (!resolved && isNonProsol) {
      ownComps.push({ item, itemIdx, entry });
      continue;
    }
    if (!resolved) {
      orderResult.errors.push(`No prosol_sku for ShipStation SKU ${item.sku} (${item.name})`);
      continue;
    }
    allItemsNonProsol = false;
    for (const comp of resolved) comps.push({ item, itemIdx, entry, comp });
  }
  const verdicts = comps.length
    ? await erp.resolveItems(comps.map((c, i) => ({ key: i, candidates: amazonCandidates(c.comp.prosolSku) })))
    : new Map();

  const resolvedItems = [];
  for (let i = 0; i < comps.length; i++) {
    const { item, itemIdx, entry, comp } = comps[i];
    const verdict = verdicts.get(i);
    let amItem = await settle.pinnedItem({ key: item.sku, entry, codes: amazonCandidates(comp.prosolSku).map((c) => c.vendorCode) });
    if (!amItem && verdict.status === 'ambiguous') {
      const pick = await settle.pickAmbiguous({
        key: item.sku, entry, code: comp.prosolSku, candidates: verdict.candidates,
        line: { sku: item.sku, title: item.name, qty: comp.qty, unitPrice: item.unitPrice },
      });
      if (!pick.item) {
        orderResult.errors.push(`prosol_sku ${comp.prosolSku} (SS SKU: ${item.sku}): ${ambiguityText(comp.prosolSku, verdict)}${settleNote(pick)}`);
        continue;
      }
      amItem = pick.item;
    }
    if (!amItem) amItem = verdict.item;
    if (!amItem) {
      const hid = await settle.findHiddenItem({
        key: item.sku, entry, codes: [...amazonCandidates(comp.prosolSku).map((c) => c.vendorCode), entry && entry.api_sku],
        line: { sku: item.sku, title: item.name, qty: comp.qty, unitPrice: item.unitPrice },
      });
      if (hid && hid.item) amItem = hid.item;
      else if (hid) { orderResult.errors.push(`prosol_sku ${comp.prosolSku} (SS SKU: ${item.sku}): ${hid.reason}`); continue; }
    }
    if (!amItem && comp.noCreate) {
      orderResult.errors.push(`${comp.prosolSku} (SKU ${item.sku}) is not in the sku-map and not in Automayt: map it, then re-run`);
      continue;
    }
    if (!amItem) {
      try {
        const created = await autoCreateItem({
          mfgSku: comp.vendor ? comp.prosolSku : ((entry && entry.api_sku) || item.sku),
          prosolSku: comp.prosolSku,
          productName: comp.product,
          title: item.name,
          entry,
          vendorId: await vendorIdFor(comp.vendor, prosolId),
          mapKey: entry ? item.sku : null,
          vendorCost: comp.vendor ? comp.vendorCost : null,
          dropShipVendor: comp.vendor || null,
        });
        amItem = created.item;
        if (!orderResult.autoCreated) orderResult.autoCreated = [];
        orderResult.autoCreated.push({ automaytItemId: amItem.id, itemNumber: itemLabel(amItem), prosolSku: comp.prosolSku, sourceSku: item.sku });
      } catch (err) {
        orderResult.errors.push(`Automayt auto-create failed for prosol_sku ${comp.prosolSku} (SS SKU: ${item.sku}): ${err.message}`);
        continue;
      }
    }
    const qtyRes = resolveLineQty({
      uom: amItem.stocking_unit,
      description: amItem.description,
      orderQty: comp.qty,
      coverageOverride: entry ? entry.coverage_sqft : null,
    });
    if (qtyRes.error) {
      orderResult.errors.push(`Area-UoM coverage unresolved for ${itemLabel(amItem)} (${comp.prosolSku}): ${qtyRes.error}`);
      continue;
    }
    resolvedItems.push({
      sku: item.sku,
      name: comp.product || item.name,
      quantity: qtyRes.qty,
      orderRolls: comp.qty,
      coverageSqft: qtyRes.isArea ? qtyRes.coverage : null,
      unitPrice: item.unitPrice,
      prosolSku: comp.prosolSku,
      automaytItemId: amItem.id,
      itemNumber: itemLabel(amItem),
      itemIdx,
      catalogPrice: Number(amItem.retail_price) || 0,
      costPrice: itemCost(amItem) ?? (comp.vendor ? comp.vendorCost : null),
      automaytItem: amItem,
      vendor: comp.vendor || 'prosol',
      prosolRef: comp.vendor ? null : prosolRefFor(entry, comp.prosolSku),
      lineRef: lineRef(resolvedItems.length + 1),
    });
  }

  // CFC's own stock: found (never auto-created, we hold no reliable cost),
  // refs `<parcel>:s<n>` so the Prosol line numbering is untouched.
  const ownStockItems = [];
  const ownVerdicts = ownComps.length
    ? await erp.resolveItems(ownComps.map((c, i) => ({ key: i, candidates: ownStockCandidates(c.item, c.entry) })))
    : new Map();
  for (let i = 0; i < ownComps.length; i++) {
    const { item, itemIdx, entry } = ownComps[i];
    const verdict = ownVerdicts.get(i);
    const ownCodes = ownStockCandidates(item, entry).filter((c) => c.itemNumber).map((c) => c.itemNumber);
    const codes = ownCodes.join(', ');
    let amItem = await settle.pinnedItem({ key: item.sku, entry, codes: ownCodes });
    if (!amItem && verdict.status === 'ambiguous') {
      const pick = await settle.pickAmbiguous({
        key: item.sku, entry, code: viaCode(verdict, ownCodes[0]), candidates: verdict.candidates,
        line: { sku: item.sku, title: item.name, qty: item.quantity, unitPrice: item.unitPrice },
      });
      if (!pick.item) {
        orderResult.errors.push(`own-stock ${item.sku} (${item.name}): ${ambiguityText(codes, verdict)}${settleNote(pick)}`);
        continue;
      }
      amItem = pick.item;
    }
    if (!amItem) amItem = verdict.item;
    if (!amItem) {
      const hid = await settle.findHiddenItem({
        key: item.sku, entry, codes: ownCodes,
        line: { sku: item.sku, title: item.name, qty: item.quantity, unitPrice: item.unitPrice },
      });
      if (hid && hid.item) amItem = hid.item;
      else if (hid) { orderResult.errors.push(`own-stock ${item.sku} (${item.name}): ${hid.reason}`); continue; }
    }
    if (!amItem) {
      orderResult.errors.push(`own-stock ${item.sku} (${item.name}): no Automayt item for ${codes || 'any code'}; add sf_item_name to the sku-map entry`);
      continue;
    }
    const qtyRes = resolveLineQty({ uom: amItem.stocking_unit, description: amItem.description, orderQty: item.quantity, coverageOverride: entry.coverage_sqft });
    if (qtyRes.error) {
      orderResult.errors.push(`Area-UoM coverage unresolved for ${itemLabel(amItem)} (own-stock ${item.sku}): ${qtyRes.error}`);
      continue;
    }
    ownStockItems.push({
      sku: item.sku,
      name: item.name,
      quantity: qtyRes.qty,
      unitPrice: item.unitPrice,
      automaytItemId: amItem.id,
      itemNumber: itemLabel(amItem),
      itemIdx,
      catalogPrice: Number(amItem.retail_price) || 0,
      costPrice: itemCost(amItem),
      lineRef: lineRef(`s${ownStockItems.length + 1}`),
    });
  }
  return { resolvedItems, ownStockItems, allItemsNonProsol };
}

/**
 * The boxes of each Amazon order shipped the same day, first-bought box first
 * (lowest ShipStation shipment id). A reship on a later day is its own group.
 */
function groupBoxes(shipments) {
  const groups = new Map();
  for (const s of shipments) {
    const k = s.orderNumber ? `${s.orderNumber}|${ymd(s.shipDate) || ''}` : `trk:${s.trackingNumber || s.shipmentId}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const byShipment = (a, b) => (Number(a.shipmentId) || 0) - (Number(b.shipmentId) || 0);
  return [...groups.values()].map((boxes) => boxes.slice().sort(byShipment));
}

/** Box tracking → { id, number } of the PO holding that box's lines, read from the given check-tracking matches. Throws on a failed read. */
async function poByBoxTracking(matches) {
  const out = new Map();
  const seen = new Set();
  for (const m of matches) {
    const id = m && m.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const { data: po } = await am.get(`/purchase-orders/${id}`);
    for (const l of po.lines || []) {
      const ref = String(l.external_line_ref || '');
      const cut = ref.lastIndexOf(':');
      if (cut > 0) out.set(ref.slice(0, cut), { id: po.id || id, number: po.number || m.number || id });
    }
  }
  return out;
}

async function createAmazonParcelPOs(args = {}) {
  const pricer = livePricer({ erp, itemCost });
  try {
    return await amazonParcelPOs(args, pricer);
  } finally {
    await pricer.close();
  }
}

async function amazonParcelPOs({ days = 7, onProgress = () => {}, prefetched = null, taxQueue = null } = {}, pricer) {
  const results = { soName: null, soCreated: false, orders: [], errors: [], soNames: [], backend: 'automayt' };

  onProgress({ step: 'automayt-refs', message: 'Resolving Automayt Prosol + Amazon Fulfillment...' });
  let prosolId;
  let amazonFcId;
  try {
    prosolId = await erp.resolveRef('prosolVendor');
    amazonFcId = await erp.resolveRef('amazonFulfillment');
  } catch (err) {
    results.errors.push({ step: 'automayt-refs', error: err.message });
    return results;
  }

  onProgress({ step: 'fetch-shipments', message: 'Fetching shipped Amazon orders...' });
  let shipments;
  try {
    const fetched = prefetched || await fetchShippedOrdersForPO({ days });
    shipments = fetched.shipments;
    for (const u of fetched.unresolved || []) {
      results.orders.push({
        orderNumber: u.orderNumber || `(shipment ${u.shipmentId})`,
        trackingNumber: u.trackingNumber,
        status: 'error',
        errors: [`shipment ${u.shipmentId} (trk ${u.trackingNumber}) has no fetchable ShipStation order and no ops-state package record — PO NOT created`],
      });
    }
    onProgress({ step: 'fetch-shipments', message: `Found ${shipments.length} shipped Amazon orders` });
  } catch (err) {
    results.errors.push({ step: 'fetch-shipments', error: err.message });
    if (!taxQueue) return results;
    shipments = [];
  }
  if (taxQueue) {
    const eligible = shipments.filter((shipment) => !erp.isProduction()
      || erp.amazonPeriod(ymd(shipment.shipDate) || todayPacific(), erp.amazonPeriodAnchor()).start >= erp.AMAZON_LINE_TAX_FIRST_PERIOD);
    taxQueue.enqueue('fbm', eligible.map((shipment) => ({
      id: amazonTax.boxKey(shipment), orderId: shipment.orderNumber || '', payload: shipment,
    })));
    shipments = taxQueue.pending('fbm');
  }

  // Duplicate guard, fail closed: no answer means no POs this run.
  let existing;
  try {
    existing = await erp.checkTracking(shipments.map((s) => s.trackingNumber).filter(Boolean));
  } catch (err) {
    results.errors.push({ step: 'check-existing', error: `duplicate guard failed, PO creation aborted (no POs created this run): ${err.message}` });
    return results;
  }
  // One PO per Amazon order (Mac 2026-11-02): a multi-box order's boxes share
  // one PO, the first box's tracking as its tracking code and each box's lines
  // keyed on that box's own tracking. Prosol splits the boxes by their labels
  // and the packing slip; a PO per box only meant PO numbers they never saw.
  const units = [];
  let alreadyOnPo = 0;
  for (const boxes of groupBoxes(shipments)) {
    const done = boxes.filter((b) => existing.has(b.trackingNumber));
    const open = boxes.filter((b) => !existing.has(b.trackingNumber));
    for (const s of done) {
      results.orders.push({ orderNumber: s.orderNumber, trackingNumber: s.trackingNumber, status: 'skipped', reason: 'PO already exists for this tracking number' });
    }
    alreadyOnPo += done.length;
    if (!open.length) continue;
    if (!done.length) { units.push(open); continue; }
    // Part of the order has a PO. Only its first box's tracking is on it, so a
    // box whose lines are on that PO is done; a box that is not (one that
    // turned up a run later, a reship) gets its own PO.
    let onPo;
    try {
      onPo = await poByBoxTracking(done.flatMap((b) => existing.get(b.trackingNumber)));
    } catch (err) {
      for (const b of open) {
        results.orders.push({ orderNumber: b.orderNumber, trackingNumber: b.trackingNumber, status: 'error', errors: [`could not read this order's PO to see if box ${b.trackingNumber} is on it, PO not created: ${err.message}`] });
      }
      continue;
    }
    for (const b of open) {
      const po = onPo.get(String(b.trackingNumber));
      if (!po) { units.push([b]); continue; }
      alreadyOnPo += 1;
      results.orders.push({ orderNumber: b.orderNumber, trackingNumber: b.trackingNumber, status: 'skipped', reason: `on ${po.number} with the order's other boxes`, poId: po.id, poNumber: po.number });
    }
  }
  const boxCount = units.reduce((n, u) => n + u.length, 0);
  onProgress({ step: 'filter', message: `${boxCount} need POs (${units.length} order${units.length === 1 ? '' : 's'}), ${alreadyOnPo} already have POs` });

  const SKU_MAP = loadSkuMap();
  const soCache = new Map();
  const periodLinesCache = new Map();
  let secheltId = null;
  let nextFbmTaxLookup = 0;
  const fbmPlanErrors = new Map();
  const getFbmPlan = async (orderNumber) => {
    const plan = taxQueue.plan(orderNumber);
    if (plan) return plan;
    if (fbmPlanErrors.has(orderNumber)) throw fbmPlanErrors.get(orderNumber);
    try {
      const wait = nextFbmTaxLookup - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const calculated = await channelTaxIo.fetchAmazonFbmTaxPlan(orderNumber, taxQueue.boxes(orderNumber));
      return taxQueue.plan(orderNumber, calculated);
    } catch (err) {
      fbmPlanErrors.set(orderNumber, err);
      throw err;
    } finally {
      nextFbmTaxLookup = Date.now() + 2100;
    }
  };
  for (const boxes of units) {
    const shipment = boxes[0];
    const trackings = boxes.map((b) => b.trackingNumber).filter(Boolean);
    const orderResult = {
      orderNumber: shipment.orderNumber,
      trackingNumber: shipment.trackingNumber,
      ...(boxes.length > 1 ? { trackingNumbers: trackings } : {}),
      items: [],
      soLineIds: [],
      poId: null,
      poNumber: null,
      status: 'pending',
      errors: [],
    };
    // One order = one PO. A one-box order keys everything on its tracking as
    // it always has; a multi-box order's keys add the box count so they never
    // collide with a one-box run of its first box. Lines key on each box's own
    // tracking, so a later run can tell which boxes are on the PO.
    const parcelKey = (shipment.trackingNumber || shipment.orderNumber) + (boxes.length > 1 ? `+${boxes.length}` : '');
    const reference = trackings.join(', ') || shipment.orderNumber;
    const shipDate = ymd(shipment.shipDate) || todayPacific();
    onProgress({ step: 'create-po', message: `Processing ${shipment.orderNumber}${boxes.length > 1 ? ` (${boxes.length} boxes)` : ''}...` });

    try {
      const resolvedItems = [];
      const ownStockItems = [];
      const priceNotes = [];
      const boxResolutions = [];
      let allItemsNonProsol = true;
      for (const [i, box] of boxes.entries()) {
        const boxKey = box.trackingNumber || (i ? `${box.orderNumber}#${i + 1}` : box.orderNumber);
        const r = await resolveAmazonItems(box.items || [], {
          skuMap: SKU_MAP,
          prosolId,
          orderResult,
          lineRef: (n) => `${boxKey}:${n}`,
        });
        // Amazon's actual sale price (Melanie 2026-10-19), not the catalogue's.
        const boxLines = [...r.resolvedItems, ...r.ownStockItems];
        const note = priceAmazonLines(box.items || [], boxLines);
        boxResolutions.push({ box, boxLines });
        if (note) priceNotes.push(note);
        resolvedItems.push(...r.resolvedItems);
        ownStockItems.push(...r.ownStockItems);
        allItemsNonProsol = allItemsNonProsol && r.allItemsNonProsol;
      }
      // Own stock (Sechelt) is a sale like any other: on the period order,
      // shipped out of the Sechelt warehouse, never on the Prosol PO.
      const ownRefs = ownStockItems.map((it) => it.lineRef);
      const shipOwn = async (soId, soLines) => {
        if (!ownRefs.length) return;
        if (!secheltId) secheltId = await erp.resolveRef('secheltWarehouse');
        const sink = { errors: [] };
        await shipFromAmazonFc({ soId, soLines, refs: ownRefs, locationId: secheltId, shippedAt: amazonReceivedAt(shipment.shipDate), reference, key: `amazon-${parcelKey}-ship-own` }, sink);
        orderResult.ownStockShipment = sink.shipment;
        orderResult.errors.push(...sink.errors.map((e) => e.replace('Amazon Fulfillment', 'the Sechelt warehouse')));
      };

      if (!resolvedItems.length && ownStockItems.length) {
        const period = erp.amazonPeriod(shipDate, erp.amazonPeriodAnchor());
        if (!periodLinesCache.has(period.key)) periodLinesCache.set(period.key, await erp.amazonPeriodLines(period.key));
        const have = periodLinesCache.get(period.key);
        if (ownRefs.every((ref) => have.has(ref))) {
          // On the order already (no PO to find it by): finish an unshipped one, else skip.
          const onOrder = [...have.values()];
          orderResult.status = 'skipped';
          orderResult.reason = `own stock, already on the ${period.label} order`;
          if (erp.linesToShip(onOrder, ownRefs).length) await shipOwn(have.get(ownRefs[0]).sales_order_id, onOrder);
          if (orderResult.errors.length) orderResult.status = 'partial';
          results.orders.push(orderResult);
          continue;
        }
      }

      if (!resolvedItems.length && !ownStockItems.length) {
        if (allItemsNonProsol && !orderResult.errors.length) {
          orderResult.status = 'skipped';
          orderResult.reason = 'Non-Prosol item — no PO needed';
        } else {
          orderResult.status = 'error';
          if (!orderResult.errors.length) orderResult.errors.push('No items could be resolved in Automayt');
          onProgress({ step: 'create-po', message: `✗ ${shipment.orderNumber}: ${orderResult.errors.join('; ')}` });
        }
        results.orders.push(orderResult);
        continue;
      }

      if (taxQueue && orderResult.errors.length) {
        orderResult.status = 'error';
        results.errors.push({ step: 'amazon-tax', orderNumber: shipment.orderNumber, error: 'Resolve every item before booking this Amazon shipment' });
        results.orders.push(orderResult);
        continue;
      }
      const saleItems = [...resolvedItems, ...ownStockItems];
      let shippingTax = [];
      let includeShipping = Number(shipment.orderShipping) > 0;
      const byRef = new Map();
      if (taxQueue) {
        const period = erp.amazonPeriod(shipDate, erp.amazonPeriodAnchor());
        if (!periodLinesCache.has(period.key)) periodLinesCache.set(period.key, await erp.amazonPeriodLines(period.key));
        const have = periodLinesCache.get(period.key);
        const shippingRef = `${shipment.orderNumber}:ship`;
        const allExisting = saleItems.every((it) => have.has(it.lineRef)) && (!includeShipping || have.has(shippingRef));
        if (!allExisting) {
          try {
            const allocation = await getFbmPlan(shipment.orderNumber);
            includeShipping = false;
            for (const { box, boxLines } of boxResolutions) {
              const plan = allocation[amazonTax.boxKey(box)];
              if (!plan) throw new Error('This box is outside the original Amazon shipment allocation');
              if (plan.shipping != null && Number(shipment.orderShipping) > 0) {
                includeShipping = true;
                shippingTax = amazonTax.charged(plan.code, plan.shipping);
              }
              for (const [ref, charges] of amazonTax.materialTaxes(box.items, boxLines, plan.code, plan.items)) byRef.set(ref, charges);
            }
          } catch (err) {
            const message = `Amazon tax pending: ${err.message}`;
            orderResult.status = 'error';
            orderResult.errors.push(message);
            results.errors.push({ step: 'amazon-tax', orderNumber: shipment.orderNumber, error: message });
            onProgress({ step: 'amazon-tax', message: `${shipment.orderNumber}: ${message}` });
            results.orders.push(orderResult);
            continue;
          }
        }
      }
      // Prosol's live price on each Prosol line, before the SO records costPrice.
      // A doubtful price or a failed item update is a warning: the PO still goes.
      const parcelVendor = poVendorOf(resolvedItems);
      if (resolvedItems.length && parcelVendor.error) {
        orderResult.status = 'error';
        orderResult.errors.push(parcelVendor.error);
        results.orders.push(orderResult);
        continue;
      }
      const prosolLines = resolvedItems.filter((it) => (it.vendor || 'prosol') === 'prosol');
      const costSteps = prosolLines.length ? await priceProsolLines(pricer, prosolLines) : [];
      if (costSteps.length) orderResult.prosolCost = costSteps;
      const costNotes = costSteps.filter((c) => c.suspect || c.itemUpdateError).map((c) => `Prosol cost ${c.itemNumber}: ${c.reason || c.itemUpdateError}`);
      if (priceNotes.length || costNotes.length) orderResult.warnings = [...priceNotes, ...costNotes];
      const soLines = saleItems.map((it) => ({
        item_id: it.automaytItemId,
        qty: String(it.quantity),
        unit_price: it.salePrice,
        line_type: 'material',
        external_line_ref: it.lineRef,
        ...(taxQueue && { tax_charged: byRef.get(it.lineRef) || [] }),
      }));
      if (includeShipping) {
        soLines.push({
          description: `Amazon shipping, order ${shipment.orderNumber}`,
          qty: '1',
          unit_price: Number(shipment.orderShipping).toFixed(2),
          line_type: 'delivery',
          external_line_ref: `${shipment.orderNumber}:ship`,
          ...(taxQueue && { tax_charged: shippingTax }),
        });
      }

      // Lines onto the 14-day period SO covering the ship date.
      let soLineByRef;
      let periodLines = [];
      try {
        const sel = await erp.addToAmazonPeriodSo(shipDate, parcelKey, soLines, soCache);
        periodLines = sel.lines;
        if (taxQueue) {
          const period = periodLinesCache.get(sel.period.key);
          for (const line of sel.lines) period?.set(line.external_line_ref, { ...line, sales_order_id: sel.so.id });
        }
        orderResult.soName = sel.so.number;
        orderResult.soId = sel.so.id;
        if (sel.created) results.soCreated = true;
        if (!results.soNames.includes(sel.so.number)) results.soNames.push(sel.so.number);
        soLineByRef = new Map(sel.lines.map((l) => [l.external_line_ref, l.id]));
        for (const it of saleItems) {
          orderResult.soLineIds.push({ itemId: it.automaytItemId, soLineId: soLineByRef.get(it.lineRef) });
          orderResult.items.push({ sku: it.sku, pbsiItem: it.itemNumber, qty: it.quantity, salePrice: it.salePrice, costPrice: it.costPrice, ...(ownRefs.includes(it.lineRef) ? { ownStock: true } : {}) });
        }
      } catch (err) {
        orderResult.status = 'error';
        orderResult.errors.push(`SO selection failed: ${err.message}`);
        results.orders.push(orderResult);
        continue;
      }

      if (!resolvedItems.length) {
        // Own stock only: no PO, out of Sechelt.
        await shipOwn(orderResult.soId, periodLines);
        orderResult.status = orderResult.errors.length ? 'partial' : 'created';
        onProgress({ step: 'po-created', message: `own stock for ${shipment.orderNumber} on ${orderResult.soName}` });
        results.orders.push(orderResult);
        continue;
      }

      // One confirmed PO per order, destination Amazon Fulfillment.
      const shipTo = shipment.shipTo || {};
      const carrierDisplay = (shipment.carrierCode || '').replace('_walleted', '').replace(/_/g, ' ');
      const poRes = await erp.createPurchaseOrder({
        idempotencyKey: `amazon-${parcelKey}-po`,
        vendorId: await vendorIdFor(parcelVendor.vendor, prosolId),
        salesOrderId: orderResult.soId,
        locationId: amazonFcId,
        channel: 'amazon',
        externalRef: shipment.orderNumber,
        trackingCode: shipment.trackingNumber || null,
        orderDate: shipDate,
        shippingInstructions: `Amazon Order ${shipment.orderNumber} — ${shipTo.name || 'Unknown'}, ${shipTo.city || ''} ${(shipTo.postalCode || '').trim()} — ${carrierDisplay} — ${boxes.length > 1 ? `${boxes.length} boxes, tracking` : 'Tracking'}: ${trackings.join(', ')}`.slice(0, 255),
        lines: resolvedItems.map((it) => ({
          item_id: it.automaytItemId,
          qty: String(it.quantity),
          ...(it.costPrice != null ? { unit_cost: String(it.costPrice) } : {}),
          sales_order_line_id: soLineByRef.get(it.lineRef),
          external_line_ref: it.lineRef,
        })),
      });
      const parcelRefs = resolvedItems.map((it) => it.lineRef);
      const shipOpts = { soId: orderResult.soId, soLines: periodLines, refs: parcelRefs, locationId: amazonFcId, shippedAt: amazonReceivedAt(shipment.shipDate), reference, key: `amazon-${parcelKey}-ship` };
      if (poRes.duplicate) {
        orderResult.status = 'skipped';
        orderResult.reason = `PO ${poRes.po.number} already exists for this tracking number`;
        orderResult.poId = poRes.po.id;
        orderResult.poNumber = poRes.po.number;
        // A run that stopped between the receipt and the shipment finishes it here.
        await shipFromAmazonFc(shipOpts, orderResult);
        await shipOwn(orderResult.soId, periodLines);
        if (orderResult.errors.length) orderResult.status = 'partial';
        results.orders.push(orderResult);
        continue;
      }
      orderResult.poId = poRes.po.id;
      orderResult.poNumber = poRes.po.number;

      // Receive into Amazon Fulfillment now, at the PO line cost (no unit_cost
      // sent, so it can't disagree). Stock, cost layer and GL post together.
      try {
        const rcv = await erp.receivePurchaseOrder(poRes.po.id, {
          receivedAt: amazonReceivedAt(shipment.shipDate),
          locationId: amazonFcId,
          lines: (poRes.po.lines || []).map((l) => ({ poLineId: l.id, qty: l.qty })),
        }, `amazon-${parcelKey}-rcv`);
        orderResult.receipts = (poRes.po.lines || []).map((l) => ({ itemId: l.item_id, qty: l.qty, receiptId: rcv.id || null }));
        orderResult.received = true;
        orderResult.inventoryMovementIds = rcv.inventory_movement_ids || [];
      } catch (err) {
        orderResult.errors.push(`Receive at Amazon Fulfillment for ${poRes.po.number}: ${err.message}`);
      }

      // The parcel went straight to the buyer: ship it back out of Amazon
      // Fulfillment so the receipt's units don't sit there forever.
      if (orderResult.received) await shipFromAmazonFc(shipOpts, orderResult);
      await shipOwn(orderResult.soId, periodLines);

      orderResult.status = orderResult.errors.length ? 'partial' : 'created';
      onProgress({ step: 'po-created', message: `${orderResult.poNumber} for ${shipment.orderNumber}` });
    } catch (err) {
      orderResult.status = 'error';
      orderResult.errors.push(err.message);
    }
    results.orders.push(orderResult);
  }

  if (taxQueue) {
    const completed = new Set(results.orders.filter((order) => ['created', 'skipped', 'partial'].includes(order.status))
      .flatMap((order) => order.trackingNumbers || [order.trackingNumber]).filter(Boolean));
    for (const box of shipments) if (completed.has(box.trackingNumber)) taxQueue.done('fbm', amazonTax.boxKey(box));
  }
  results.soName = results.soNames[0] || null;
  return results;
}

const shipFromAmazonEnabled = () => process.env.AUTOMAYT_SHIP_FROM_AMAZON !== '0';

/**
 * Ship an Amazon sale's item lines out of Amazon Fulfillment (parcels after
 * their receipt, FBA sales from the stock sent ahead), so on-hand there goes
 * down and COGS posts. Lines already shipped are left alone, so a re-run is a
 * no-op. A failure goes on orderResult.errors (the sale itself stands); off
 * with AUTOMAYT_SHIP_FROM_AMAZON=0.
 */
async function shipFromAmazonFc({ soId, soLines, refs, locationId, shippedAt, reference, key }, orderResult) {
  if (!shipFromAmazonEnabled()) return;
  const lines = erp.linesToShip(soLines, refs);
  if (!lines.length) {
    orderResult.shipment = { shipped: false, reason: 'already shipped' };
    return;
  }
  try {
    // The day is in the key: a retry on a later day sends a dated shipped_at
    // (a changed body), and exceeds_remaining already stops a double ship.
    const res = await erp.shipSalesOrderLines(soId, { locationId, shippedAt, reference, lines }, `${key}-${shippedAt ? shippedAt.slice(0, 10) : todayPacific()}`);
    orderResult.shipment = res.shipped
      ? { shipped: true, id: res.shipment.id, lines: lines.map((l) => ({ ref: l.ref, qty: l.qty })) }
      : { shipped: false, reason: res.reason };
  } catch (err) {
    orderResult.errors.push(`Ship out of Amazon Fulfillment: ${err.message}`);
  }
}

// ── Amazon FBA sales ─────────────────────────────────────────────────────────
//
// Amazon ships FBA orders from stock we sent ahead, so they never reach
// ShipStation or the parcel flow above. They come from the Finances API
// (2024-06-19 listTransactions), counted the way the period tax close and
// Seller Central's Date Range report count them: a Shipment transaction whose
// items are AFN, on the Pacific day it posted. A deferred original posts when
// Amazon ships; its later release is never counted again. Each one lands on
// the period order like a parcel (no PO: the stock went in with the FBA
// restock PO), at what Amazon charged, plus the shipping the buyer paid.
// Refunds and promotional rebates stay off the order, as for parcels.

const fbaSalesEnabled = () => process.env.AUTOMAYT_FBA_SALES !== '0';
const fbaLookbackDays = () => Math.max(1, Number(process.env.AMAZON_FBA_LOOKBACK_DAYS) || 7);

const amountOf = (b) => Number(b && b.breakdownAmount && b.breakdownAmount.currencyAmount) || 0;
const sumBreakdowns = (breakdowns, type) => (breakdowns || []).filter((b) => b.breakdownType === type).reduce((t, b) => t + amountOf(b), 0);

/** The shipping discount inside an item's PromoRebates (negative), so shipping nets to what the buyer paid. */
function shippingDiscountOf(breakdowns) {
  return (breakdowns || [])
    .filter((b) => b.breakdownType === 'PromoRebates')
    .reduce((t, b) => t + sumBreakdowns(b.breakdowns, 'ShippingDiscount'), 0);
}

/** YYYY-MM-DD of an instant in tz. */
function localDay(iso, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

/**
 * FBA sales in a list of Finances transactions: one entry per counted
 * Shipment transaction with AFN items, oldest first. unitPrice is Amazon's
 * principal over the quantity shipped (unrounded, so price x qty gives the
 * principal back to the cent); shipping is shipping charged less any
 * shipping discount.
 */
function fbaSalesFromTransactions(transactions, { tz = tax.AMAZON_REPORT_TZ, marketplaceId = tax.AMAZON_CA, includeTax = erp.amazonLineTaxEnabled() } = {}) {
  const sales = [];
  for (const tx of transactions || []) {
    if (tx.transactionType !== 'Shipment' || !tax.countsLikeDateRange(tx)) continue;
    const mp = (tx.marketplaceDetails && tx.marketplaceDetails.marketplaceId) || (tx.sellingPartnerMetadata && tx.sellingPartnerMetadata.marketplaceId) || marketplaceId;
    const orderId = amazonTax.relatedId(tx, 'ORDER_ID');
    if (mp !== marketplaceId || !orderId) continue;
    const items = [];
    let shipping = 0;
    const financeItems = [];
    for (const it of tx.items || []) {
      const ctx = (it.contexts || []).find((c) => c.contextType === 'ProductContext') || {};
      const qty = Number(ctx.quantityShipped) || 0;
      if (ctx.fulfillmentNetwork !== 'AFN' || !(qty > 0)) continue;
      items.push({ asin: ctx.asin || null, sellerSku: ctx.sku || null, quantity: qty, unitPrice: sumBreakdowns(it.breakdowns, 'ProductCharges') / qty, name: it.description || ctx.sku || ctx.asin });
      shipping += sumBreakdowns(it.breakdowns, 'Shipping') + shippingDiscountOf(it.breakdowns);
      if (includeTax) financeItems.push({ breakdowns: it.breakdowns });
    }
    if (!items.length) continue;
    sales.push({
      orderId,
      shipmentId: amazonTax.relatedId(tx, 'SHIPMENT_ID') || tx.transactionId,
      transactionId: tx.transactionId,
      postedDate: tx.postedDate,
      day: localDay(tx.postedDate, tz),
      items,
      shipping: Math.max(0, tax.round2(shipping)),
      ...(includeTax && { financeItems }),
    });
  }
  return sales.sort((a, b) => String(a.postedDate).localeCompare(String(b.postedDate)) || a.orderId.localeCompare(b.orderId));
}

/** FBA sales posted in the last `days` days (the API wants postedBefore at least 2 minutes back). */
async function fetchFbaSales({ days = fbaLookbackDays(), now = Date.now() } = {}) {
  const postedBefore = new Date(now - 3 * 60_000).toISOString();
  const postedAfter = new Date(now - days * 86_400_000).toISOString();
  return fbaSalesFromTransactions(await channelTaxIo.fetchAmazonTransactions({ postedAfter, postedBefore }));
}

/** The sku-map key for an FBA item: its ASIN, then the seller SKU with and without -FBA; else the bare code to match on. */
function fbaItemFor(item, skuMap) {
  const bare = item.sellerSku ? item.sellerSku.replace(/-FBA$/i, '') : null;
  const key = [item.asin, item.sellerSku, bare].find((k) => k && mappedEntry(skuMap, k));
  return { sku: key || item.sellerSku || item.asin, quantity: item.quantity, name: item.name, unitPrice: item.unitPrice, vendorCode: key ? null : bare };
}

/**
 * Put FBA sales on the period orders. All of a sale or none of it: a sale
 * with any item that won't resolve sends nothing and is reported, so its
 * idempotency key is only ever used with the complete body. A sale whose
 * first line is already on its period's order is skipped without a write.
 * sales: from fetchFbaSales / fbaSalesFromTransactions (fetched when null).
 */
async function addFbaSales({ days = fbaLookbackDays(), sales = null, skuMap = null, prosolId = null, onProgress = () => {}, taxQueue = null } = {}) {
  const out = { orders: [], errors: [], soNames: [], soCreated: false };
  try {
    if (!sales) sales = await fetchFbaSales({ days });
  } catch (err) {
    out.errors.push({ step: 'fba-sales', error: `FBA sales fetch failed: ${err.message}` });
    if (!taxQueue) return out;
    sales = [];
  }
  if (taxQueue) {
    const eligible = sales.filter((sale) => !erp.isProduction()
      || erp.amazonPeriod(sale.day, erp.amazonPeriodAnchor()).start >= erp.AMAZON_LINE_TAX_FIRST_PERIOD);
    taxQueue.enqueue('fba', eligible.map((sale) => ({
      id: `${sale.orderId}:${sale.shipmentId}`, orderId: sale.orderId, payload: sale,
    })));
    sales = taxQueue.pending('fba');
  }
  if (!sales.length) return out;
  let amazonFcId;
  try {
    if (!prosolId) prosolId = await erp.resolveRef('prosolVendor');
    amazonFcId = await erp.resolveRef('amazonFulfillment');
  } catch (err) {
    out.errors.push({ step: 'fba-sales', error: err.message });
    return out;
  }
  skuMap = skuMap || loadSkuMap();
  const cutover = erp.amazonCutoverDate();
  const anchor = erp.amazonPeriodAnchor();
  const refsByPeriod = new Map();
  const soCache = new Map();

  for (const sale of sales) {
    const parcelKey = `fba:${sale.orderId}:${sale.shipmentId}`;
    const r = { orderNumber: sale.orderId, fulfillment: 'fba', shipDate: sale.day, items: [], status: 'pending', errors: [] };
    out.orders.push(r);
    if (erp.isProduction() && sale.day < cutover) {
      r.status = 'skipped';
      r.reason = `shipped ${sale.day}, before the ${cutover} cutover (Salesforce period)`;
      continue;
    }
    try {
      const period = erp.amazonPeriod(sale.day, anchor);
      if (!refsByPeriod.has(period.key)) refsByPeriod.set(period.key, await erp.amazonPeriodLines(period.key));
      const have = refsByPeriod.get(period.key);
      const shipOpts = (soId, soLines) => ({
        soId,
        soLines,
        refs: soLines.map((l) => l.external_line_ref).filter((ref) => ref && ref.startsWith(`${parcelKey}:`) && ref !== `${parcelKey}:ship`),
        locationId: amazonFcId,
        shippedAt: sale.postedDate,
        reference: `${sale.orderId} ${sale.shipmentId}`,
        key: `fba-${parcelKey}-ship`,
      });
      if (have.has(`${parcelKey}:1`)) {
        r.status = 'skipped';
        r.reason = `already on the ${period.label} order`;
        // On the order but not shipped out (a run that stopped in between): finish it.
        const onOrder = [...have.values()];
        if (erp.linesToShip(onOrder, shipOpts(null, onOrder).refs).length) {
          await shipFromAmazonFc(shipOpts(have.get(`${parcelKey}:1`).sales_order_id, onOrder), r);
          if (r.errors.length) r.status = 'error';
        }
        continue;
      }

      const items = sale.items.map((it) => fbaItemFor(it, skuMap));
      const { resolvedItems } = await resolveAmazonItems(items, { skuMap, prosolId, orderResult: r, lineRef: (n) => `${parcelKey}:${n}` });
      const unresolved = items.filter((_, idx) => !resolvedItems.some((it) => it.itemIdx === idx));
      if (unresolved.length && !r.errors.length) r.errors.push(`no Automayt item for ${unresolved.map((it) => it.sku).join(', ')}`);
      if (r.errors.length) {
        r.status = 'error';
        continue;
      }

      priceAmazonLines(items, resolvedItems);
      // A $0 principal (a replacement) is a $0 sale, never the catalogue price.
      for (const it of resolvedItems) if (Number(items[it.itemIdx].unitPrice) === 0) it.salePrice = '0';
      let byRef;
      let shippingTax;
      if (erp.amazonLineTaxEnabled()) {
        if (sale.financeItems?.length !== items.length) throw new Error('FBA shipment is missing item-level finance data');
        const amounts = sale.financeItems.map(amazonTax.shipmentItemTax);
        const material = amounts.map((value) => value.material);
        const delivery = amounts.reduce((sum, value) => sum + value.delivery, 0);
        const provinces = material.some(Boolean) || delivery ? await channelTaxIo.amazonProvinces([sale.orderId]) : new Map();
        const code = amazonTax.taxCode(provinces.get(sale.orderId), delivery, ...material);
        if (delivery && !(sale.shipping > 0)) throw new Error('FBA shipment has tax but no delivery charge');
        byRef = amazonTax.materialTaxes(items, resolvedItems, code, material);
        shippingTax = amazonTax.charged(code, delivery);
      }
      const soLines = resolvedItems.map((it) => ({
        item_id: it.automaytItemId,
        qty: String(it.quantity),
        unit_price: it.salePrice,
        line_type: 'material',
        external_line_ref: it.lineRef,
        ...(byRef && { tax_charged: byRef.get(it.lineRef) || [] }),
      }));
      if (sale.shipping > 0) {
        soLines.push({
          description: `Amazon shipping, FBA order ${sale.orderId}`,
          qty: '1',
          unit_price: sale.shipping.toFixed(2),
          line_type: 'delivery',
          external_line_ref: `${parcelKey}:ship`,
          ...(shippingTax && { tax_charged: shippingTax }),
        });
      }

      const sel = await erp.addToAmazonPeriodSo(sale.day, parcelKey, soLines, soCache);
      for (const l of sel.lines) have.set(l.external_line_ref, { ...l, sales_order_id: sel.so.id });
      r.soName = sel.so.number;
      r.soId = sel.so.id;
      if (sel.created) out.soCreated = true;
      if (!out.soNames.includes(sel.so.number)) out.soNames.push(sel.so.number);
      for (const it of resolvedItems) r.items.push({ sku: it.sku, item: it.itemNumber, qty: it.quantity, salePrice: it.salePrice });
      if (sale.shipping > 0) r.shipping = sale.shipping;
      await shipFromAmazonFc(shipOpts(sel.so.id, sel.lines), r);
      r.status = r.errors.length ? 'partial' : 'created';
      onProgress({ step: 'fba-sale', message: `FBA ${sale.orderId} on ${sel.so.number}` });
    } catch (err) {
      r.status = 'error';
      r.errors.push(err.message);
    } finally {
      if (taxQueue && ['created', 'skipped'].includes(r.status)) taxQueue.done('fba', `${sale.orderId}:${sale.shipmentId}`);
    }
  }
  for (const r of out.orders.filter((o) => o.errors.length)) {
    out.errors.push({ step: 'fba-sales', error: `${r.orderNumber}: ${r.errors.join('; ')}` });
  }
  return out;
}

/**
 * The Amazon pass: shipped parcels (POs, receipts, period lines), then FBA
 * sales onto the same period orders unless AUTOMAYT_FBA_SALES=0 or fba:false.
 * FBA results sit in result.fba so the PO counts stay POs; FBA errors also go
 * on result.errors (step fba-sales) so they surface, without halting a run.
 * prefetched.fbaSales hands in the sales instead of fetching them.
 */
async function createAmazonPOs(args = {}) {
  const taxQueue = erp.amazonLineTaxEnabled() ? (args.taxQueue || openAmazonTaxQueue()) : null;
  try {
    return await createAmazonPOsWithQueue(args, taxQueue);
  } finally {
    if (taxQueue && !args.taxQueue) taxQueue.close();
  }
}

async function createAmazonPOsWithQueue(args, taxQueue) {
  const results = await createAmazonParcelPOs({ ...args, taxQueue });
  if (args.fba === false || !fbaSalesEnabled()) return results;
  const { days = 7, onProgress = () => {}, prefetched = null } = args;
  onProgress({ step: 'fba-sales', message: 'Adding FBA sales to the Amazon period order...' });
  const fba = await addFbaSales({ days: Math.max(days, fbaLookbackDays()), sales: (prefetched && prefetched.fbaSales) || null, onProgress, taxQueue });
  results.fba = {
    orders: fba.orders,
    created: fba.orders.filter((o) => o.status === 'created').length,
    skipped: fba.orders.filter((o) => o.status === 'skipped').length,
    errored: fba.orders.filter((o) => o.status === 'error').length,
    partial: fba.orders.filter((o) => o.status === 'partial').length,
    shipped: fba.orders.filter((o) => o.shipment && o.shipment.shipped).length,
  };
  results.errors.push(...fba.errors);
  for (const n of fba.soNames) if (!results.soNames.includes(n)) results.soNames.push(n);
  if (fba.soCreated) results.soCreated = true;
  results.soName = results.soNames[0] || null;
  return results;
}

// ── FBA restock ──────────────────────────────────────────────────────────────

const FBA_VENDOR_REFS = { prosol: 'prosolVendor', treeco: 'treecoVendor' };

/** Channel reference for one FBA send. A combined Prosol send makes one PO per line, so the lines are part of the key. */
function fbaExternalRef(draft, bucket, lines) {
  const asins = lines.map((l) => l.asin).sort().join(',');
  const digest = crypto.createHash('sha1').update(asins).digest('hex').slice(0, 10);
  return `${draft.draftId}:${bucket || 'all'}:${digest}`;
}

async function createFbaPO({ vendor, draft, lines, bucket }) {
  const refName = FBA_VENDOR_REFS[vendor];
  if (!refName) return { skipped: true, reason: `Automayt PO skipped — no vendor mapping for '${vendor}'` };

  const vendorId = await erp.resolveRef(refName);
  const locationId = await erp.resolveRef('amazonFulfillment');
  const skuMap = loadSkuMap();
  const errors = [];

  const wanted = [];
  for (const line of lines) {
    let vendorItemId = null;
    let source = null;
    if (vendor === 'prosol') {
      vendorItemId = (line.prosolStock && line.prosolStock.prosolSku) || (skuMap[line.asin] && skuMap[line.asin].prosol_sku) || null;
      source = 'prosol_sku';
    } else if (vendor === 'treeco') {
      vendorItemId = (skuMap[line.asin] && skuMap[line.asin].treeco_sku) || null;
      source = 'treeco_sku';
    }
    if (!vendorItemId) {
      errors.push(`No ${source} mapped for ${line.asin} (${(line.product || '').slice(0, 40)})`);
      continue;
    }
    wanted.push({ line, vendorItemId });
  }

  const verdicts = wanted.length
    ? await erp.resolveItems(wanted.map((w, i) => ({ key: i, candidates: amazonCandidates(w.vendorItemId) })))
    : new Map();
  const resolvedLines = [];
  for (let i = 0; i < wanted.length; i++) {
    const w = wanted[i];
    const v = verdicts.get(i);
    const entry = mappedEntry(skuMap, w.line.asin);
    let item = await settle.pinnedItem({ key: w.line.asin, entry, codes: amazonCandidates(w.vendorItemId).map((c) => c.vendorCode) });
    if (!item && v.status === 'ambiguous') {
      const pick = await settle.pickAmbiguous({
        key: w.line.asin, entry, code: w.vendorItemId, candidates: v.candidates,
        line: { sku: w.line.asin, title: w.line.product, qty: w.line.qty },
      });
      if (!pick.item) {
        errors.push(`${w.vendorItemId} (${w.line.asin}): ${ambiguityText(w.vendorItemId, v)}${settleNote(pick)}`);
        continue;
      }
      item = pick.item;
    }
    if (!item) item = v.item;
    if (!item) {
      const hid = await settle.findHiddenItem({
        key: w.line.asin, entry, codes: amazonCandidates(w.vendorItemId).map((c) => c.vendorCode),
        line: { sku: w.line.asin, title: w.line.product, qty: w.line.qty },
      });
      if (hid && hid.item) item = hid.item;
      else if (hid) { errors.push(`${w.vendorItemId} (${w.line.asin}): ${hid.reason}`); continue; }
    }
    if (!item) errors.push(`Automayt item not found for ${w.vendorItemId} (${w.line.asin})`);
    else resolvedLines.push({ ...w, item, costPrice: itemCost(item) || 0, lineRef: `${resolvedLines.length + 1}:${w.line.asin}`, automaytItem: item, prosolRef: vendor === 'prosol' ? prosolRefFor(entry, w.vendorItemId) : null });
  }

  // Prosol's live price on each line (FBA quantities are whole packages, no coverage).
  let costSteps = [];
  if (vendor === 'prosol' && resolvedLines.length) {
    const pricer = livePricer({ erp, itemCost });
    try {
      costSteps = await priceProsolLines(pricer, resolvedLines);
    } finally {
      await pricer.close();
    }
    for (const r of resolvedLines) r.costPrice = r.costPrice || 0; // FBA keeps 0 for "no cost" (line omits unit_cost)
    for (const c of costSteps) if (c.suspect || c.itemUpdateError) errors.push(`Prosol cost ${c.itemNumber}: ${c.reason || c.itemUpdateError}`);
  }

  if (!resolvedLines.length) {
    return { skipped: false, created: false, errors, reason: 'No Automayt items resolved — nothing to create' };
  }

  const externalRef = fbaExternalRef(draft, bucket, resolvedLines.map((r) => r.line));
  const bucketTag = bucket ? ` — ${bucket.toUpperCase()}` : '';
  const res = await erp.createPurchaseOrder({
    idempotencyKey: `fba-${externalRef}-po`,
    vendorId,
    type: 'stock',
    locationId,
    channel: 'fba',
    externalRef,
    orderDate: ymd(draft.createdAt),
    shippingInstructions: `FBA Restock — Amazon CA${bucketTag} — Draft ${draft.draftId} — ${resolvedLines.length} lines`.slice(0, 255),
    lines: resolvedLines.map((r) => ({
      item_id: r.item.id,
      qty: String(r.line.qty),
      ...(r.costPrice > 0 ? { unit_cost: String(r.costPrice) } : {}),
      external_line_ref: r.lineRef,
    })),
  });
  const po = res.po;
  const poLineByRef = new Map((po.lines || []).map((l) => [l.external_line_ref, l]));

  const createdLines = [];
  for (const r of resolvedLines) {
    const poLine = poLineByRef.get(r.lineRef);
    if (!poLine) {
      errors.push(`PO line missing from ${po.number} for ${r.vendorItemId}`);
      continue;
    }
    const costPrice = poLine.unit_cost != null ? Number(poLine.unit_cost) : r.costPrice;
    createdLines.push({ asin: r.line.asin, prosolSku: r.vendorItemId, pbsiItemName: itemLabel(r.item), qty: r.line.qty, costPrice, poLineId: poLine.id });
    r.line.automaytPoId = po.id;
    r.line.automaytPoNumber = po.number;
    r.line.automaytPoLineId = poLine.id;
  }

  return {
    skipped: false,
    created: true,
    duplicate: !!res.duplicate,
    poId: po.id,
    poNumber: po.number,
    lineCount: createdLines.length,
    totalCost: Number(createdLines.reduce((s, l) => s + (l.costPrice * l.qty), 0).toFixed(2)),
    lines: createdLines,
    errors,
    ...(costSteps.length ? { prosolCost: costSteps } : {}),
    backend: 'automayt',
  };
}

module.exports = {
  createShopifySoPo,
  reconcileShopifyRefund,
  matchMoneyLine,
  createAmazonPOs,
  createFbaPO,
  // exported for tests
  autoCreateItem,
  categoryFor,
  itemCost,
  shopifyCandidates,
  amazonCandidates,
  dropShipOf,
  amazonReceivedAt,
  fbaExternalRef,
  priceAmazonLines,
  fbaSalesFromTransactions,
  fetchFbaSales,
  addFbaSales,
};
