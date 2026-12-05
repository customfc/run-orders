#!/usr/bin/env node
// Floor desk CLI (lib/floor-desk.js). Shadow by default: reads ShipStation + Shopify, quotes UPS with carton dims,
// logs what it would buy and send. --live acts (labels, pickup, vendor email, Shopify fulfil). --order=N limits to one.
// --status prints the desk's records.
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const args = process.argv.slice(2);
const only = (args.find((a) => a.startsWith('--order=')) || '').split('=')[1];
(async () => {
  if (args.includes('--status')) {
    const s = require('../../lib/sample-desk').loadState().floor || {};
    for (const r of Object.values(s)) console.log(`#${r.orderNumber} ${r.status} boxes=${r.boxes.length} labels=${(r.labels || []).map((l) => `${l.trackingNumber}:$${l.cost}`).join(',') || '-'} margin=${r.quoted?.margin ?? '-'}`);
    return;
  }
  await require('../../lib/floor-desk').tick({ live: args.includes('--live'), only });
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
