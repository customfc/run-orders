# Amazon Ads optimizer: runbook

Sponsored Products, CFC seller account on Amazon.ca. Spec: `docs/AMAZON-ADS-OPTIMIZER-SPEC-2026-12-04.md`
(rules, guards, build notes at the bottom). Code: `lib/amazon-ads-api.js`, `scripts/amazon-ads/`,
`scripts/etl/sync-amazon-ads.js`. Config: `config/amazon-ads.json`.

## What runs
- 03:00 nightly, ETL step `amazon-ads` (run-all.js): entity snapshot + last 14 days of the five reports into
  `analytics.sqlite`. Without `AMAZON_ADS_CLIENT_ID/_CLIENT_SECRET/_REFRESH_TOKEN` it reports
  "skipped: no credentials" and does nothing.
- Mondays 06:30 (Mini crontab): `cd ~/run-orders && /opt/homebrew/bin/node scripts/amazon-ads/act.js --live >> logs/amazon-ads.log 2>&1`.
  Writes `data/amazon-ads/out/<monday>.plan.json`, `.done.json` (live) and `<monday>.json` (the email section).
- Mondays 07:15: cfc-marketing-report reads `<monday>.json` into its "Amazon ads" section.

## Look before it writes (dry run, any time)
`node scripts/amazon-ads/act.js` (no `--live`) writes the plan and email JSON for this week and changes nothing.
On the fixtures: `node scripts/amazon-ads/act.js --fixture default --today 2026-12-14 --out /tmp/aa`.

## Pause the job
- Now, no deploy: put `AMZ_ADS_ACT_DISABLED=1` in run-orders `.env` (every write blocked; plan and email still made).
- Or set `"live": false` in `config/amazon-ads.json` (dry runs only).
- The nightly sync keeps pulling either way; it never writes to Amazon.

## Keep the optimizer off one thing (hold)
Add the campaign, ad group, keyword/target or product ad id to `hold` in `config/amazon-ads.json`:
`"hold": { "92245203136900": { "until": "2027-01-31", "why": "Mac testing bids by hand" } }`.
A held campaign or ad group covers everything in it. No `until` = held until removed.
Console edits are noticed by the nightly sync and left alone for 14 days (28 for placements).

## Re-auth (refresh token revoked or expired)
1. Security profile at developer.amazon.com (signed in as the Ads account owner) must list
   `http://localhost:8790/cb` as an allowed return URL.
2. `node scripts/amazon-ads/oauth.js` on the laptop or Mini, approve in the browser; if the redirect can't land,
   paste the `code` from the address bar. It writes `AMAZON_ADS_REFRESH_TOKEN` into `.env` (never printed).
3. Next nightly sync, or `node scripts/etl/sync-amazon-ads.js` now.

## First-time setup (after Amazon approves API access)
1. `.env`: `AMAZON_ADS_CLIENT_ID`, `AMAZON_ADS_CLIENT_SECRET`, `AMAZON_ADS_ACCOUNT_ID`; then `oauth.js`.
2. `node scripts/amazon-ads/fields-probe.js` (fills the unknown report fields in `scripts/amazon-ads/fields.json`;
   commit the result). If it prints STOP for a field, read the Ads API v1 reports docs page in a browser.
3. `node scripts/amazon-ads/backfill.js --days 120`, two nightly syncs, check the reconcile gap
   (`etl_sync_state` row `amazon-ads`), dry `act.js`, review against spec section 14.
4. Mac's yes on the standing scope, then `"live": true` and the 06:30 crontab line above.
5. cfc-marketing-report: set `"amazonAds": true` in its `config.json` so a missing file alerts Mac.

## Where to look
- `ads_change_log`: every optimizer write (pending -> done/failed, read-back value) and console edits.
- `data/amazon-ads/out/`: plan / done / email JSON per Monday. A rerun the same week reuses the live plan.
- Failures: one alert email per run to `REPORT_ALERT_TO` (else `MAC_CC_EMAIL`).
