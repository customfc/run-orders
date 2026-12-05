# Amazon Ads optimizer: build spec v2 (2026-12-04, after Fable review)

Owner: Mac. Account: CFC seller A1D166C7OGQZ28, Amazon.ca, Sponsored Products only (reseller, no Brand Registry).
Evidence: `docs/AMAZON-ADS-AUDIT-2026-12-04.md` (phase 1, 2, 2b). Read it first. Review log at the bottom.

## 0. What we're building
Every night, pull our Sponsored Products data from the Amazon Ads API into `analytics.sqlite`. Every Monday before
the marketing email, run seven profit rules against each product's own break-even and make the changes inside
Mac's standing scope: pauses, bid changes, negative keywords, exact-match harvests and placement settings. Read every
change back from Amazon and list it in the existing Monday marketing email ("Amazon ads: done this week" and "Needs
your yes"). No new email, no UI, no by-hand steps after the one-time sign-in.

## 1. Why (the numbers the rules come from)
- 60 days (Oct 5 to Dec 4): spend $1,890 by campaign rows, ad sales $16,535, ACoS 11.4%. Costed break-even ~15%.
- Search terms (933 terms, ~80 days): **brand** queries cost $1,194 for $21,172 (ACoS 5.6%, CVR 5.6%); **generic**
  queries cost $1,511 (55% of spend) for $2,285 (ACoS 66%, CVR 2.2%). Generic is about -$440/month of profit.
- Generic waste is a long tail (432 terms each < $5 = $576), so the main fix is structural: rule R2 pauses generic
  broad/phrase keywords. Negatives (R3) only mop up the few big terms.
- Product pages: 54% of spend at 38.5% ACoS / 1.7% CVR; top of search 5.3% / 8.4%. No placement settings exist.
- Proven brand terms are under-served: "schluter drain" exact is enabled at $0.81 but gets no clicks because the
  broad at $0.89 outbids it; "ditra heat thermostat" (7 purchases, 0.6% ACoS as a search term) and "kerdi membrane"
  exist only as **paused** exact keywords.
- 32% of attributed sales are halo (a different product than the one advertised).
- The bulk sheet disagrees with itself: campaign/placement rows total $1,889.63, ad-group/keyword/product-ad rows
  $2,055.49 (Aqua Mix $256.60 vs $338.13). Reconcile from the API before go-live (section 15).

## 2. Where the code goes
- **run-orders** (git, Node 24, CommonJS, better-sqlite3, `npm test` = node:test beside modules). New folder
  `scripts/amazon-ads/`, lib `lib/amazon-ads-api.js`, ETL step `scripts/etl/sync-amazon-ads.js` registered in
  `scripts/etl/run-all.js`, DDL appended to `lib/analytics-schema.sql` (views in `lib/analytics-views.sql`), config
  `config/amazon-ads.json`, one-liner per new lib in `lib/CLAUDE.md`.
- **cfc-marketing-report** (Mini `~/cfc-marketing-report`, not git, tar deploy per its CLAUDE.md, test in
  `~/cfc-marketing-report-preview`): `report.js` reads the optimizer's weekly JSON; `template.js` renders an "Amazon
  ads" section. Nothing else changes there.
- **First:** the laptop run-orders checkout is 33 commits behind origin and the Mini has uncommitted edits. Pull the
  laptop, build in a worktree, and follow run-orders/CLAUDE.md on Mini divergence before any pull there.

## 3. Amazon Ads API (verified 2026-12-04 from Amazon's docs pages and OpenAPI files)
Use the **Amazon Ads API v1** (`/adsApi/v1/...`) for reporting and campaign management. Reporting API v3 is
deprecated on **2027-06-30**; don't build on it.

**OpenAPI files** (public, curl-able; the HTML docs are a JS app that plain fetch can't read). Commit copies under
`scripts/amazon-ads/openapi/` and code against them:
- Reports: `https://d1y2lf8k3vrkfu.cloudfront.net/openapi/en-us/dest/AmazonAdsAPIALLReportsContract_prod_3p.json`
- SP campaign management: `https://d1y2lf8k3vrkfu.cloudfront.net/openapi/en-us/dest/AmazonAdsAPISPMerged_prod_3p.json`

**Host** `https://advertising-api.amazon.com` (NA, covers Canada). **Headers** `Authorization: Bearer <LWA token>`,
`Amazon-Ads-ClientId` (required), `Amazon-Ads-AccountId` (optional), `Amazon-Advertising-API-Scope` (optional).
`Content-Type: application/json`.

**Auth (LWA):** token endpoint `https://api.amazon.com/auth/o2/token`; copy the shape of `lib/sp-api.js`
`refreshAccessToken`/`getToken` with the Ads client id/secret/refresh token. Scope `advertising::campaign_management`.
UNCONFIRMED whether LWA accepts `http://localhost`; `oauth.js` tries `http://localhost:8790/cb` and falls back to
printing the authorize URL and accepting the `code` pasted from the redirected address bar.

**Reports (async):** `POST /adsApi/v1/create/reports` with
`{accessRequestedAccounts:[{advertiserAccountId}], reports:[{format:"GZIP_JSON", periods:[{datePeriod:{startDate,endDate}}], query:{fields:[...], filter:{...}}}]}`;
poll `POST /adsApi/v1/retrieve/reports {reportIds}` about once a minute until `COMPLETED`/`FAILED`; download every
`completedReportParts[]` URL without Amazon auth headers. The report groups by every dimension field listed. Filter
to ad product `SPONSORED_PRODUCTS`. Retention: `date.value` 24 months, max 120 days per report.

**Confirmed fields:** `date.value`, `campaign.id`, `campaign.name`, `campaign.budgetAmount`, `adGroup.id`,
`adGroup.name`, `searchTerm.value`, `target.value`, `target.matchType`, `metric.impressions`, `metric.clicks`,
`metric.totalCost`, `metric.purchases`, `metric.sales`, `metric.unitsSold`, `metric.purchasesFromClicks`,
`metric.salesFromClicks`.
**Must be found before the rules that need them are built (don't guess):** target id (required, see section 5),
ad id, advertised ASIN/SKU (`.../dimensions/product/advertised-product`, `advertised-product-sku`), placement
(`.../dimensions/supply/placement-classification`), promoted vs halo sales metric names, and which attribution window
the sales metrics use (sellers' SP attribution is 7-day). `scripts/amazon-ads/fields-probe.js` submits a 1-day report
per candidate field and records accepted ones in `scripts/amazon-ads/fields.json`. If a field can't be found, stop and
ask the orchestrator to read the docs page in a browser.

**Campaign management:** `POST /adsApi/v1/{query|create|update|delete}/{campaigns|adGroups|ads|targets}`.
- Keywords and product targets are **targets**: `{targetId, campaignId, adGroupId, targetType, targetDetails
  {keyword, matchType}, bid {bid}, state, negative, targetLevel}`. Negative keywords = targets with `negative: true`.
- Bid/state updates: `update/targets` `[{targetId, bid:{bid}, state}]`, up to 1,000 per call. Product ad pause:
  `update/ads` `[{adId, state}]`.
- Placement: `campaign.optimizations.bidSettings.bidAdjustments.placementBidAdjustments[{placement, percentage}]`,
  placements `TOP_OF_SEARCH, REST_OF_SEARCH, PRODUCT_PAGE, SITE_AMAZON_BUSINESS, TOP_OF_BROWSE, REST_OF_BROWSE`.
- Responses are multi-status: check each item, not the HTTP code. Retry 429 with `Retry-After`, else exponential
  backoff (copy the loop in `getItemOffersBatch`, `lib/sp-api.js`).
- All 9 live campaigns use "Dynamic bids - up and down", so real CPC can exceed the bid. Don't change bid strategy.

## 4. Config and env
`config/amazon-ads.json`: `monthlyCeiling` 1000 (CAD, pre-tax), `taxCostFactor` 1.07 (ad charges carry 12% tax; the
7% BC PST part isn't recoverable, GST is), `brandTokens` (section 9), `hold` `{entityId:{until, why}}`, `live`
false until Mac's yes.
Env names (values in run-orders `.env`): `AMAZON_ADS_CLIENT_ID`, `AMAZON_ADS_CLIENT_SECRET`,
`AMAZON_ADS_REFRESH_TOKEN`, `AMAZON_ADS_ACCOUNT_ID` (`amzn1.ads-account.g.7mf3mxlm1z41gmledtpieaxkl` per the console
report), `AMAZON_ADS_PROFILE_ID` (only if the API asks), `AMAZON_ADS_ENDPOINT`, `AMZ_ADS_ACT_DISABLED` (kill switch).

## 5. Data model (append to `lib/analytics-schema.sql`, idempotent)
CAD, pre-tax, `pulled_at` on every row. Every key column is `NOT NULL DEFAULT ''` (SQLite treats NULLs in a primary
key as distinct, so a re-pull would duplicate rows).
```
ads_sp_campaign_daily(date, campaign_id, campaign_name, budget, impressions, clicks, cost, purchases, sales, units,
  PRIMARY KEY(date, campaign_id))
ads_sp_placement_daily(date, campaign_id, placement, impressions, clicks, cost, purchases, sales,
  PRIMARY KEY(date, campaign_id, placement))
ads_sp_target_daily(date, campaign_id, ad_group_id, target_id, target_value, match_type, impressions, clicks, cost,
  purchases, sales, units, PRIMARY KEY(date, target_id))
ads_sp_search_term_daily(date, campaign_id, ad_group_id, target_id, search_term, impressions, clicks, cost,
  purchases, sales, PRIMARY KEY(date, ad_group_id, target_id, search_term))
ads_sp_product_daily(date, campaign_id, ad_group_id, ad_id, asin, sku, impressions, clicks, cost, purchases, sales,
  sales_promoted, sales_halo, PRIMARY KEY(date, ad_id))
ads_entities(entity_type, entity_id, campaign_id, ad_group_id, name, state, bid, keyword, match_type, negative,
  target_level, asin, sku, budget, placement_json, snapshot_at, PRIMARY KEY(entity_type, entity_id))
ads_change_log(id, ts, run_id, source /*optimizer|console*/, rule, entity_type, entity_id, field, before, after,
  read_back, status /*pending|done|failed|skipped*/, reason, evidence_json)
```
- **Target id is required** in target and search-term reports. If it truly isn't available, key on
  `(ad_group_id, target_value, match_type)` with archived targets excluded from the join, and tell the orchestrator.
- Placement: Amazon Business **overlaps** the other placements (SCHLUTER top + rest + product page = $933.28 = the
  campaign row). Never sum all four.
- Same ASIN can be advertised under two SKUs in one ad group (B01E7WHC34: WL-ZAW2-HQEY and DHERT103BW), hence ad_id.

**View `v_ads_asin_breakeven`:** per ASIN from `v_sku_monthly_pnl`, last 3 full months + current month,
`cost_confidence != 'missing'` rows only: `be = sum(net_profit)/sum(revenue)`, `revenue`, `aov`, `costed`.
`net_profit` excludes Cost of Advertising (fee_total is `ItemFees:%` only), so it is pre-ad profit.

## 6. Ingestion
- `scripts/etl/sync-amazon-ads.js`, nightly via `run-all.js` (03:00, server.js). Re-pulls the last **14 days**
  (attribution restates) for all five daily tables and upserts, then queries every campaign, ad group, ad and target
  (incl. negatives) into `ads_entities`.
- Console edits: before overwriting an `ads_entities` row, compare bid, state and placement_json with the stored row.
  A difference with no matching optimizer row in `ads_change_log` since the last snapshot is written to
  `ads_change_log` with `source='console'`. Guard G4 treats it as a recent change.
- Reconcile every night: campaign totals vs target totals for the same dates. A gap > 5% is noted in the weekly email.
- `scripts/amazon-ads/backfill.js --days 120` (resumable, 120-day chunks; `--days` up to 730 works later if wanted).
- `etl_sync_state` row per run.

## 7. Economics
- **Decision windows end 7 days ago** (7-day attribution is complete). Targets and search terms: 60 days
  (day -67 to day -8). Campaigns and placements: 30 days (day -37 to day -8).
- **ASIN BE** from `v_ads_asin_breakeven`. `cost_missing` if no costed rows, revenue < $300, or BE > 35%.
- **BE_eff** = BE / `taxCostFactor` (compare our ACoS, computed on pre-tax spend, against BE_eff).
- **Ad group BE** = (sum over enabled product ads of promoted sales x ASIN BE + halo sales x account BE) / total
  sales, using only product ads still enabled after this run's R1 and R5. `cost_missing` ASINs use account BE in the
  sum. An ad group is `cost_missing` if > 50% of its promoted sales come from `cost_missing` ASINs. No sales in the
  window: mean BE of its enabled ASINs. Account BE = costed blended BE, same window (~15% now).
- **ACoS** is scored on total attributed sales (promoted + halo).
- **AOV** per ad group = sales / purchases over 90 days; fallback mean price of its ASINs.
- **Target CPA** = AOV x 0.8 x BE_eff.
- **Break-even CPC** for a target = (target sales / target clicks) x BE_eff if the target has >= 3 purchases in the
  window, else (ad group sales / ad group clicks) x BE_eff. No CVR floor.

## 8. Rules (Monday 06:30 on the Mini, before the 07:15 marketing job)
Run in this order. Each produces planned changes `{rule, entity, field, before, after (absolute), evidence}`. A rule
skips any entity already in this run's plan.

**R1 Too thin to advertise.** ASIN with costed BE < 6% -> pause its product ads in every ad group.

**R2 Generic broad containment.** Only in ad groups with >= 1 click in the window. An enabled BROAD or PHRASE keyword
whose normalized text contains no brand token (section 9) -> pause, unless its own window result is >= 2 purchases at
ACoS <= BE_eff. (No recreate-as-exact; R4 harvests what's worth keeping.)

**R3 Search-term negatives.** A search term with 0 purchases, >= 20 clicks and cost >= max($15, 1.5 x target CPA)
in an ad group over the window -> ad-group-level NEGATIVE_EXACT in that ad group, and pause an enabled keyword with
the same normalized text in that ad group. Brand terms need 2x the cost threshold. Never negate a term with
purchases in that ad group in the last 180 days, or a term R4 is harvesting this run.

**R4 Harvest.** A search term with >= 2 purchases at ACoS <= 0.8 x BE_eff in the window, harvested only in the ad
group where it has the most purchases, skipped if that ad group is `cost_missing`. Normalize (lowercase, strip
punctuation and apostrophes, collapse spaces) before matching. Ensure an **enabled EXACT** exists there:
enabled -> keep; paused -> re-enable (the only enable allowed, see G6); archived or none -> create. Then set its bid to
at least min(term CPC x 1.1, break-even CPC of the term) (never lowers an existing bid here).

**R5 Product-ad loser.** Only in ad groups with >= 2 enabled product ads. An ASIN with spend >= 2 x target CPA and
ACoS > 1.5 x its own BE_eff over the window -> pause that product ad. (Single-ASIN ad groups are left to R2/R3/R7.)

**R6 Placement (one step).** At most once per 28 days per campaign. Over the 30-day window, if top-of-search clicks
>= 30, top-of-search ACoS <= 0.8 x BE_eff, and top-of-search CVR >= 2 x product-page CVR:
`m = clamp(0.8 x BE_eff / product-page ACoS, 0.5, 1)` (product page with 0 sales -> m = 0.5); skip if m >= 0.95.
New TOP_OF_SEARCH % = round(((1 + old/100) / m - 1) x 100). Multiply every enabled keyword/target bid in the campaign by
m (floor $0.05). The top-of-search bid stays flat; product pages and rest of search get cheaper. The rebase is one
batched decision, isn't capped by G3, and doesn't count as a change for G4 or R7's "since last change" clock. R7
makes no raises in that campaign the same run.

**R7 Target bids.** Enabled keyword and product targets with >= 15 clicks in the window **and** >= 10 clicks since
the target's last bid change:
- 0 purchases and cost >= 2 x target CPA -> pause.
- 0 purchases and cost >= 1 x target CPA -> bid x 0.75.
- ACoS > 0.8 x BE_eff -> bid x max(0.75, 0.8 x BE_eff / ACoS).
- ACoS < 0.4 x BE_eff with >= 2 purchases, ad group not `cost_missing`, ceiling OK (C1) -> bid x 1.2, at most +$0.15.
- Otherwise hold. Never reverse direction within 28 days of this target's previous change.
- Clamp: bid x (1 + top-of-search %) <= break-even CPC; floor $0.15.

**C1 Ceiling.** Projected = (last 14 days' spend / 14) x 30.4, minus the 14-day run-rate of entities this run
pauses. If projected > `monthlyCeiling`, drop every raise, re-enable and create from this run and say so in the email.
Never raises budgets or the ceiling.

## 9. Brand tokens (`config/amazon-ads.json`)
Matched on normalized text, word boundaries: `schluter, shluter, schulter, schlutter, ditra, kerdi, aqua mix,
aquamix, sealers choice, enrich n seal, bona, redgard, red gard, custom building products, ardex, feather finish,
mapei, perfect level, pl master`. ASIN-shaped terms (`^b0[0-9a-z]{8}$`) count as brand. Add any brand from
`sku_map_canonical.brand` that we advertise.

## 10. Guards
- **G1** `act.js` is dry by default. Writes need `--live` and `config.live: true`. `AMZ_ADS_ACT_DISABLED=1` blocks all.
- **G2** At most 40 raises + creates + re-enables per run (pauses, cuts and negatives first; the rest waits). Pauses,
  cuts and negatives are uncapped, **but** if this run's pauses would cover > 85% of the last 30 days' spend, write
  nothing and alert (a bug, not a cleanup).
- **G3** Per target per week, bid change limited to x0.75 to x1.2 (R6 rebase exempt).
- **G4** Skip any entity changed by the optimizer or the console in the last 14 days (28 for placement). Rebases
  don't count.
- **G5** `hold` list is never touched.
- **G6** Never automatic: create campaigns or ad groups, change bid strategy or targeting type, raise a budget or the
  ceiling, archive or delete anything, enable anything paused (except R4 re-enabling a paused EXACT keyword).
- **G7** Read-back: after each write batch, re-query; retry for up to 60 s before calling a mismatch. A mismatch or
  item error -> `status=failed`. One alert email per run to Mac alone (`lib/emailer.js` to `REPORT_ALERT_TO`, or the
  marketing job's `send.js --alert`) listing all failures. Independent changes continue.
- **G8** Freshness: all five daily tables have rows through the window end, and the entity snapshot is < 24 h old, or
  write nothing and alert. Re-read each entity right before writing; if it differs from the plan's `before`, skip it.
- **G9** Idempotent: plan key `rule:entity_id:field` (creates: `adGroup:normalizedText:matchType`). Write the
  `ads_change_log` row as `pending` before the call, update it after. A rerun the same week reuses the existing plan
  file and skips done rows.

## 11. Outputs
- `scripts/amazon-ads/act.js [--live] [--today D] [--fixture dir]` -> `data/amazon-ads/out/<monday>.plan.json`, and
  when live `<monday>.done.json`, plus `ads_change_log`.
- `<monday>.json` for the email: last 7 and 28 days of spend, sales and ACoS vs BE; brand vs generic split; "done this
  week" (before -> after as read back); "needs your yes"; any reconcile gap or `cost_missing` ad groups.
- cfc-marketing-report: `report.js` reads `<run-orders>/data/amazon-ads/out/<monday>.json` via `L.runOrdersDir()`;
  `template.js` renders "Amazon ads". Missing or stale file -> one line saying so, and an alert to Mac.
- Mini crontab (dated comment): `30 6 * * 1 cd ~/run-orders && node scripts/amazon-ads/act.js --live`.

## 12. Prerequisites for go-live (they change BE; the rules are wrong without them)
- **F1 Costs missing:** CFCB0039ZDMLC (B0039ZDMLC, $1,687 of ad sales), C10461 (B01HU3ITMK), B09F5L14HN (only $215 of
  P&L revenue), CFCFP628634520116 / JC-0AKG-SD (B08X225YBK). Find cost in the sources `scripts/etl/sync-item-costs.js`
  uses or in PO data. Also check B018A1IG4M (BE 72.8%, implausible).
- **F2** B01EB8K754 (DITRA-HEAT-E-RT thermostat, $3,037 of ad sales) SKUs `11458-DHERT102BW` / `NX-1ENJ-I77` have no
  `v_sku_monthly_pnl` rows since June. Find why and fix the mapping. Until F1/F2 land, Smart Thermostat and Aqua Mix /
  Sealers & Gloss (the two profit centres) are `cost_missing` and get no raises or harvests.

## 13. One-time setup (orchestrator + Mac, not the coder)
1. Amazon approves the Ads API application (submitted 2026-12-04 under Doug@customfc.ca; email due by ~12-07).
2. The orchestrator creates the LWA security profile at developer.amazon.com in Chrome "Browser 2" (signed in as that
   login), adds the redirect URL, and assigns the profile to the approved access.
3. `oauth.js`; approve the consent screen in Browser 2; refresh token lands in `.env`.
4. `fields-probe.js`, `backfill.js --days 120`, two nightly syncs, reconcile check, then a dry `act.js` reviewed by
   the orchestrator against section 14.
5. Mac's yes on the standing scope (section 8 + 10), then `config.live: true`.

## 14. Tests (node:test)
**Fixtures** in `scripts/amazon-ads/fixtures/`: the 2026-12-04 bulk sheet's SP tab as CSV, the search-term CSV,
and `breakeven.json` (per-ASIN BE from audit phase 2) in two variants: `as-is` and `fixed` (F1/F2 ASINs given
assumed BE, e.g. B01EB8K754 = 16%, marked as assumed). `fixture-load.js` maps them into the normalized tables in a temp
DB. The files have no daily rows, so time rules (windows, 180-day lookback, G4, 28-day reversal) need **synthetic
dated rows**.

**Golden plan from the fixtures (`fixed` variant unless noted):**
- R2 pauses the **32** generic keywords in "Campaign with presets - B000CCOHCS" and keeps its one brand keyword.
- R2 pauses the FLOOR PROTECTOR generics ("non slip floor protector", "paint drop cloth", "floor protection roll",
  "carpet protector runner"), "waterproofing sheet" (SCHLUTER / MEMBRANE) and "shower drain" broad (KD2ABSE).
- R2 does nothing in ad groups with zero clicks (BONA, SCHLUTER DITRA HEAT, PL MASTER, Shelf...).
- No generic broad/phrase keyword qualifies for R2's exception in this data (none has >= 2 purchases at <= BE).
- R3 adds NEGATIVE_EXACT "grout sealer" in Aqua Mix / Sealers & Gloss and pauses the enabled "grout sealer" exact
  keyword there. R3 does **not** negate "zep grout cleaner", "ceramic grout cleaner" or "grout cleaner for floor
  tiles" (10-11 clicks).
- R1 pauses product ad B07PMLHBJ3 (BE 4.5%).
- R4 re-enables the paused EXACT "kerdi membrane" (MEMBRANE); raises the enabled EXACT "schluter drain" (KD2ABSE,
  $0.81) to >= min(term CPC x 1.1, break-even CPC); creates EXACT "kerdi drain" (KD2ABSE; its exact is archived);
  creates EXACT "tile cleaner" and "aqua mix heavy duty tile grout cleaner" in the presets ad group. In `fixed` it also
  re-enables EXACT "ditra heat thermostat" (Smart Thermostat); in `as-is` it skips it (`cost_missing`).
- R5 pauses B07PVZ93TW, B087HM7R5F and B01HU3ITMK (multi-ASIN ad groups) and does **not** pause B000CCOHCS (its ad
  group has one ASIN).
- R6 sets TOP_OF_SEARCH in SCHLUTER (roughly +75% to +90% depending on its BE_eff; product pages run 19.4% ACoS) and
  Aqua Mix (+100%, m hits the 0.5 floor at 186% product-page ACoS) with bids x m; the presets campaign doesn't
  qualify (top-of-search ACoS 58%).
- Raises + creates + re-enables <= 40; G2's 85% breaker doesn't trip.
**Unit tests per rule:** thresholds exactly at the limit, `cost_missing` ad group (50% line), BE > 35%, hold list,
entity changed 13 vs 15 days ago, purchases 170 vs 190 days ago, 9 vs 10 clicks since last change, direction
reversal at 27 vs 29 days, R6 + R7 same campaign, R3 vs R4 same term.
**API client tests** with recorded responses: multi-status partial failure, 429 then success, token refresh, read-back
returning the old value for 30 s then the new one (passes), and never (fails, one alert).

## 15. Done means
- `npm test` green, golden plan matches section 14.
- On the Mini: 120-day backfill present, two nightly syncs ran, reconcile gap explained (section 1 discrepancy), dry
  plan reviewed, then the first live run's done.json shows every change read back.
- The Monday email (preview folder first) shows the Amazon section with real numbers.
- This spec updated with what turned out different (fields, redirect), plus a short `docs/AMAZON-ADS.md` runbook
  (re-auth, pause the job, add a hold).

## Out of scope (v1)
Campaign-level pauses, budget raises, bid-strategy changes, Buy Box tracking for ads, TACoS and winners/losers in the
email, a 24-month backfill, entity history table, Sponsored Brands/Display, Marketing Stream, dayparting, bid
recommendations, creating campaigns, Amazon Business bids, budget rules, any dashboard.

## Review log
- v1 2026-12-04 (Opus 5.5). Fable review same night: ran every rule on the fixtures and found that R2/R8 would kill
  the presets campaign R4/R5 meant to keep, R4 would pause 518 keywords (476 with zero clicks) against a 40-write cap,
  `cost_missing` blocked both profit centres, R5 collided with paused/enabled exacts, break-even CPC used a blended CVR
  with a floor, primary keys would duplicate or overwrite rows, bids would ratchet on the same 60 days, R9 lacked
  the /14 and would fire on day one, R3 fired on 8 clicks, and several golden-test claims were false. v2 adopts the
  fixes above; cuts R8, R4's recreate, R9's bid loop, the history table, the 24-month backfill, Buy Box work, TACoS
  and the jsonl log. Added: tax factor on ad cost, window ending 7 days ago, 75% pause breaker.
- Build 2026-12-04 (Opus 5.5, branch `amazon-ads-optimizer`): everything but live API access. Interpretations and
  differences, so the next reader doesn't have to dig:
  - API shapes from the OpenAPI files: keyword targets are `targetDetails.keywordTarget.{keyword, matchType}` (not
    `targetDetails.{keyword, matchType}`); negative exact = `negative: true` + matchType `EXACT`; a placement update
    sends the campaign's whole `placementBidAdjustments` list (unconfirmed whether a partial list would clear others).
  - Report fields still unknown (`scripts/amazon-ads/fields.json` null until `fields-probe.js` sees Amazon accept
    one): target id, ad id, advertised ASIN/SKU, placement, promoted/halo sales, the SP ad-product filter field.
    Without a target id, target/search-term rows join entities on (ad group, normalised keyword, match type).
  - F2 fixed in code (`v_msku_asin`): the P&L now maps every seller SKU to its ASIN. F1 costs found (none written).
  - R6 rebase: also scales an R4 bid set the same run and R4 creates in that campaign (TOS stays where R4 put it);
    skips targets this run pauses; includes enabled targets in paused ad groups. R7 still runs in a rebased campaign
    (cuts and pauses only), on the rebased bid, as one write; a dropped R4/R7 bid falls back to the plain rebase.
  - R7 clamp (bid x (1 + TOS%) <= break-even CPC, floor $0.15) applies to holds too; G3 still limits it to x0.75 a
    week. 0 purchases and spend under CPA holds (ACoS undefined). Reversal check ignores rebases.
  - R3 protects every term that qualifies for R4, even when the harvest waits (cost_missing or a guard).
  - R4 harvests in the ad group with the most purchases for the term, and only if it qualifies there. The new
    keyword is the search term as typed (e.g. keeps "&"); matching uses the normalised text.
  - R5 judges per (ad group, ASIN), all SKUs of the ASIN together; "2 enabled product ads" = 2 distinct ASINs.
  - G2 breaker measure: share of the last 30 days' product-ad-level spend removed, per ad group
    1 - (1 - paused keyword share)(1 - paused ad share). A plain sum double-counts (fixtures: 89% naive vs 72.7%).
  - C1 drops positive creates only; R3 negatives are never dropped. G2's cap counts an R4 harvest (re-enable +
    bid) as one.
  - Golden results that differ from section 14 (fixtures, `scripts/amazon-ads/golden.test.js`): G3 caps the
    "schluter drain" raise at $0.97 (target $1.29), then the R6 rebase makes it $0.56; as-is Smart Thermostat is
    not cost_missing (46.6% < 50%), so "ditra heat thermostat" is re-enabled in both variants; R5 also pauses
    B018A1IG4M (both variants) and B0039ZDMLC (fixed, real BE 8.5%); SCHLUTER top of search is +73% (campaign BE
    15.0%), just under "roughly +75 to +90".
- 2026-12-05 (orchestrator, after the build): pause breaker raised from 75% to 85%. The golden first-run cleanup
  measures 72.7% of 30-day spend, so live data could trip 75% and block the cleanup it's meant to allow; 85% still
  catches a runaway that pauses nearly everything.
