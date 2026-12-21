/**
 * Prosol stock feed for the cart's Free pickup counters that are not Shopify locations (2026-12-21, Mac: "our account
 * can pick up at every Prosol branch"; Shopify caps a store's locations). The yourfloors.ca pickup endpoint
 * (~/daddy-dev/yf-pickup, Vercel) can't read the Mini, so after every counter stock sync this posts what that run read
 * from Prosol, per branch and Shopify variant, to the endpoint's /api/stock-feed:
 *
 *   { generatedAt, validUntil, source, branches: { CODE: { variantId: qty } } }
 *
 * - Same numbers the sync writes into the Shopify counter locations (lib/counter-stock.js planLocations: Prosol's
 *   count at the branch's map_key, floored). Every enabled Prosol branch with a map_key (countersFrom), so the 17
 *   Shopify counters are in it too (the endpoint still checks those at their Shopify location).
 * - A variant whose Prosol lookup failed this run is left out (the endpoint reads a missing variant as 0, so it fails
 *   closed); "not at Prosol" is 0 everywhere; a branch with nothing in stock is {}.
 * - An aborted run (over 10% of lookups failed) publishes nothing: the endpoint keeps the last feed until it goes
 *   stale and then closes those branches.
 * - validUntil = the next scheduled sync (COUNTER_STOCK_TIMES, weekdays, BC's UTC-7) + 6 h. It carries Friday 15:00's
 *   numbers over the weekend (the sync doesn't run Sat/Sun) the way the Shopify counts at today's counters already
 *   are; the endpoint never trusts a feed past 72 h whatever this says.
 *
 * Env: PICKUP_FEED_URL (https://yf-pickup.vercel.app/api/stock-feed), PICKUP_FEED_SECRET. Unset URL = off.
 * CLI: scripts/trade/pickup-stock-feed.js.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { countersFrom } = require('./counter-stock');

const ROOT = path.join(__dirname, '..');
const BRANCHES = path.join(ROOT, 'data', 'trade', 'pickup-branches.json');
const SNAP_DIR = path.join(ROOT, 'data', 'trade', 'counter-stock');
const BC = 7 * 3600e3; // BC's permanent UTC-7 (server.js schedules the sync in Etc/GMT+7)
const GRACE_MS = 6 * 3600e3;

const variantNum = (gid) => String(gid || '').split('/').pop();

/** The first scheduled sync strictly after `at` (ms): weekdays at times "HH:MM,HH:MM" BC. */
function nextRun(at, times = process.env.COUNTER_STOCK_TIMES || '06:30,11:00,15:00') {
  const slots = String(times).split(',').map((t) => t.trim().match(/^(\d{1,2}):(\d{2})$/)).filter(Boolean)
    .map((m) => [Number(m[1]), Number(m[2])]).filter(([h, m]) => h < 24 && m < 60).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!slots.length) return null;
  const local = new Date(at - BC);
  for (let d = 0; d <= 8; d++) {
    const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + d));
    const wd = day.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    for (const [h, m] of slots) {
      const t = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m) + BC;
      if (t > at) return t;
    }
  }
  return null;
}

/**
 * A counter stock snapshot (data/trade/counter-stock/<ts>.json) + the branch table -> the feed.
 * Throws when the run was aborted or the snapshot isn't one.
 */
function buildFeed(snapshot, branches, { times } = {}) {
  if (!snapshot || !snapshot.at || !Array.isArray(snapshot.products) || !snapshot.lookups) throw new Error('not a counter stock snapshot');
  if (snapshot.summary && snapshot.summary.aborted) throw new Error(`sync aborted: ${snapshot.summary.aborted}`);
  const at = Date.parse(snapshot.at);
  if (!Number.isFinite(at)) throw new Error('snapshot has no time');
  const counters = countersFrom(branches);
  if (!counters.length) throw new Error('no enabled Prosol branches');
  const out = Object.fromEntries(counters.map((c) => [c.code, {}]));
  const stats = { variants: 0, ok: 0, notAtProsol: 0, failed: 0, noCode: 0, rows: 0 };
  const seen = new Set();
  for (const p of snapshot.products) {
    for (const v of p.variants || []) {
      const id = variantNum(v.id);
      if (!/^\d+$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      stats.variants++;
      if (!v.prosolSku) { stats.noCode++; continue; }
      const r = snapshot.lookups[v.prosolSku];
      if (!r || r.status === 'failed') { stats.failed++; continue; }
      if (r.status !== 'ok') { stats.notAtProsol++; continue; }
      stats.ok++;
      for (const c of counters) {
        const q = Math.max(0, Math.floor(Number(r.stock && r.stock[c.mapKey]) || 0));
        if (q > 0) { out[c.code][id] = q; stats.rows++; }
      }
    }
  }
  const next = nextRun(at, times);
  return {
    feed: {
      generatedAt: new Date(at).toISOString(),
      ...(next ? { validUntil: new Date(next + GRACE_MS).toISOString() } : {}),
      source: `run-orders counter-stock ${path.basename(String(snapshot.file || ''))}`.trim(),
      branches: out,
    },
    stats: { ...stats, branches: counters.length },
  };
}

function latestSnapshot(dir = SNAP_DIR) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}T.*\.json$/.test(f)).sort() : [];
  return files.length ? path.join(dir, files[files.length - 1]) : null;
}

async function post(feed, { url = process.env.PICKUP_FEED_URL, secret = process.env.PICKUP_FEED_SECRET, fetchImpl = fetch } = {}) {
  if (!url) throw new Error('PICKUP_FEED_URL not set');
  if (!secret) throw new Error('PICKUP_FEED_SECRET not set');
  const r = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(feed),
    signal: AbortSignal.timeout(60e3),
  });
  let body = null;
  try { body = await r.json(); } catch { /* not JSON */ }
  if (r.status !== 200 || !body || !body.ok) throw new Error(`feed POST ${r.status}: ${JSON.stringify(body || {}).slice(0, 300)}`);
  return body;
}

/** Build from a snapshot file (default: the latest) and post it. -> { snapshot, stats, stored } */
async function publishSnapshot(file = latestSnapshot(), { branchesFile = BRANCHES, dry = false, ...opts } = {}) {
  if (!file) throw new Error('no counter stock snapshot yet');
  const snapshot = { ...JSON.parse(fs.readFileSync(file, 'utf8')), file };
  const branches = JSON.parse(fs.readFileSync(branchesFile, 'utf8')).branches;
  const { feed, stats } = buildFeed(snapshot, branches, opts);
  if (dry) return { snapshot: path.basename(file), stats, generatedAt: feed.generatedAt, validUntil: feed.validUntil || null, bytes: JSON.stringify(feed).length, dry: true };
  const stored = await post(feed, opts);
  return { snapshot: path.basename(file), stats, generatedAt: feed.generatedAt, validUntil: feed.validUntil || null,
    stored: { fresh: stored.fresh, branches: stored.branches, rows: stored.rows, missing: stored.missing, bytes: stored.bytes } };
}

module.exports = { buildFeed, nextRun, latestSnapshot, post, publishSnapshot, GRACE_MS };
