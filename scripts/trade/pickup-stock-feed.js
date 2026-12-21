#!/usr/bin/env node
/**
 * Post the Prosol stock feed for the cart's Free pickup counters (lib/pickup-stock-feed.js) from a counter stock
 * snapshot. server.js does this after every counter stock sync; this is the by-hand way (a POST that failed, a check).
 *
 *   node scripts/trade/pickup-stock-feed.js --dry               build from the latest snapshot, print, send nothing
 *   node scripts/trade/pickup-stock-feed.js                     build from the latest snapshot and POST it
 *   node scripts/trade/pickup-stock-feed.js --snapshot <file>   a given snapshot
 *   node scripts/trade/pickup-stock-feed.js --status            what the endpoint holds now (GET, no stock numbers)
 * Env: PICKUP_FEED_URL, PICKUP_FEED_SECRET (values never printed).
 */
'use strict';
require('dotenv').config();
const feed = require('../../lib/pickup-stock-feed');

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
(async () => {
  if (process.argv.includes('--status')) {
    if (!process.env.PICKUP_FEED_URL || !process.env.PICKUP_FEED_SECRET) throw new Error('PICKUP_FEED_URL / PICKUP_FEED_SECRET not set');
    const r = await fetch(process.env.PICKUP_FEED_URL, { headers: { Authorization: `Bearer ${process.env.PICKUP_FEED_SECRET}` }, signal: AbortSignal.timeout(30e3) });
    console.log(r.status, JSON.stringify(await r.json().catch(() => ({})), null, 1));
    return;
  }
  const r = await feed.publishSnapshot(arg('--snapshot') || undefined, { dry: process.argv.includes('--dry') });
  console.log(JSON.stringify(r, null, 1));
})().catch((e) => { console.error(`pickup-stock-feed: ${e.message}`); process.exit(1); });
