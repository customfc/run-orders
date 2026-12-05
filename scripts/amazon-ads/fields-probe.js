#!/usr/bin/env node
/**
 * Finds the report field names the docs didn't settle (spec §3) by asking Amazon: one 1-day
 * report per candidate field; a field Amazon accepts (report COMPLETED) is recorded in
 * scripts/amazon-ads/fields.json, a rejected one in its probeLog. Nothing is guessed: if no
 * candidate is accepted for a field, it stays null and the script says to read the docs page in a
 * browser (the HTML docs are a JS app).
 *
 *   node scripts/amazon-ads/fields-probe.js [--date YYYY-MM-DD] [--only targetId,placement] [--dry]
 *
 * --dry prints the report bodies it would submit, without calling Amazon.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const fs = require('fs');
const { FIELDS_PATH } = require('./ingest');
const { todayVancouver, addDays } = require('./util');

// Candidates from the docs' dimension paths (.../dimensions/product/advertised-product,
// advertised-product-sku, .../dimensions/supply/placement-classification) and v3 naming.
const CANDIDATES = {
  targetId: { with: ['adGroup.id'], names: ['target.id', 'target.targetId', 'targeting.id', 'keyword.id'] },
  adId: { with: ['adGroup.id'], names: ['ad.id', 'ad.adId', 'productAd.id', 'advertisedProduct.adId'] },
  advertisedAsin: { with: ['adGroup.id'], names: ['advertisedProduct.asin', 'advertisedProduct.id', 'advertisedProduct.value', 'advertisedProduct.productId'] },
  advertisedSku: { with: ['adGroup.id'], names: ['advertisedProductSku.value', 'advertisedProductSku.sku', 'advertisedProduct.sku', 'advertisedProductSku.id'] },
  placement: { with: [], names: ['placementClassification.value', 'placementClassification.name', 'placement.value', 'placement.classification', 'supply.placementClassification'] },
  salesPromoted: { with: [], names: ['metric.salesPromoted', 'metric.promotedSales', 'metric.salesAdvertisedProduct', 'metric.salesSameSku', 'metric.attributedSalesSameSku'] },
  salesHalo: { with: [], names: ['metric.salesHalo', 'metric.haloSales', 'metric.salesOtherSku', 'metric.salesBrandHalo', 'metric.salesOtherProducts'] },
};
const FILTER_CANDIDATES = ['adProduct.value', 'adProduct.type', 'campaign.adProduct'];

async function probe({ date, only = null, dry = false, client: givenClient, env = process.env, log = console.log, file = FIELDS_PATH, waitOpts = { pollMs: 30_000, timeoutMs: 30 * 60_000 } } = {}) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const day = date || addDays(todayVancouver(), -2);
  const api = require('../../lib/amazon-ads-api');
  const client = dry ? null : (givenClient || api.createClient({ env, log }));
  const accepted = {};
  const tryReport = async (fields, filter) => {
    const spec = { startDate: day, endDate: day, fields, filter };
    if (dry) { log(JSON.stringify(client ? client.reportBody(spec) : spec)); return { ok: null }; }
    try {
      const out = await client.runReport(spec, waitOpts);
      return { ok: true, sample: out.rows[0] || null };
    } catch (e) {
      return { ok: false, error: `${e.code || ''} ${e.message}`.trim() };
    }
  };
  for (const [logical, cand] of Object.entries(CANDIDATES)) {
    if (only && !only.includes(logical)) continue;
    if (doc.fields[logical]) { log(`${logical}: already ${doc.fields[logical]}`); continue; }
    for (const name of cand.names) {
      const r = await tryReport(['date.value', 'campaign.id', ...cand.with, name]);
      doc.probeLog.push({ at: new Date().toISOString(), logical, field: name, ok: r.ok, error: r.error || null, sample: r.sample ? api.getField(r.sample, name) ?? null : null });
      log(`${logical} <- ${name}: ${r.ok === true ? 'ACCEPTED' : r.ok === false ? `rejected (${r.error})` : 'dry'}`);
      if (r.ok) { doc.fields[logical] = name; accepted[logical] = name; break; }
    }
  }
  if (!only || only.includes('adProductFilter')) {
    if (!doc.fields.adProductFilter) {
      for (const name of FILTER_CANDIDATES) {
        const r = await tryReport(['date.value', 'campaign.id'], { on: { field: name, comparisonOperator: 'EQUALS', not: false, values: ['SPONSORED_PRODUCTS'] } });
        doc.probeLog.push({ at: new Date().toISOString(), logical: 'adProductFilter', field: name, ok: r.ok, error: r.error || null });
        log(`adProductFilter <- ${name}: ${r.ok === true ? 'ACCEPTED' : r.ok === false ? `rejected (${r.error})` : 'dry'}`);
        if (r.ok) { doc.fields.adProductFilter = name; accepted.adProductFilter = name; break; }
      }
    }
  }
  const stillMissing = Object.keys(CANDIDATES).concat('adProductFilter').filter((k) => !doc.fields[k] && (!only || only.includes(k)));
  if (!dry) {
    doc.probedAt = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
  }
  if (stillMissing.length && !dry) log(`STOP: no accepted field for ${stillMissing.join(', ')}. Ask the orchestrator to read the Ads API v1 reports dimension pages in a browser.`);
  log('Also confirm by hand which attribution window metric.sales uses (sellers: 7-day) and record it in fields.json attributionWindow.');
  return { accepted, stillMissing };
}

if (require.main === module) {
  const argv = process.argv;
  const get = (k) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : null; };
  probe({ date: get('--date'), only: get('--only') ? get('--only').split(',') : null, dry: argv.includes('--dry') })
    .then((r) => { console.log(JSON.stringify(r)); process.exit(r.stillMissing.length ? 2 : 0); })
    .catch((e) => { console.error('[fields-probe] ERROR:', e.message); process.exit(1); });
}

module.exports = { probe, CANDIDATES, FILTER_CANDIDATES };
