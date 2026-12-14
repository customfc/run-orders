# Amazon.ca Sponsored Ads audit — phase 1 (2026-12-04)

Seller A1D166C7OGQZ28 (CFC), reseller, no Brand Registry. Phase 1 = our own data + expert research.
Phase 2 needs the campaign data: Campaign Manager > Bulk operations > custom spreadsheet, 60 days,
every box ticked (terminated, zero-impression, SP search terms, placements). Drop it in ~/Downloads.

## What our data says (Mini analytics.sqlite, read-only)

**Spend.** Ads are billed through settlements as `Cost of Advertising` from 2026-01-27 only (settlement data
goes back to 2024-04, so either ads started Jan 2026 or were on a card before; ask Mac). Charges of ~$561 =
the $500 billing threshold plus tax. Charged Jan 1 to Dec 2: $14,113 gross, $391 advertiser refunds (Apr).

| month | sales | ad spend (pre-tax est, /1.12) | TACoS |
|---|---|---|---|
| 2026-01 | 57,608 | 501 | 0.9% |
| 2026-02 | 44,099 | 1,305 | 3.0% |
| 2026-03 | 55,957 | 1,403 | 2.5% |
| 2026-04 | 67,584 | 1,156 | 1.7% |
| 2026-05 | 59,366 | 1,500 | 2.5% |
| 2026-06 | 56,228 | 1,503 | 2.7% |
| 2026-07 | 48,460 | 752 | 1.6% |
| 2026-08 | 43,441 | 969 | 2.2% |
| 2026-09 | 42,398 | 959 | 2.3% |
| 2026-10 | 29,191 | 707 | 2.4% |
| 2026-11 | 56,235 | 1,334 | 2.4% |

2025 had no ad charges in settlements; 2025 monthly sales $30-53K. 2026 is up, but ~$1.2K/mo of ads cannot
explain most of that. Attribution needs the campaign data.

**Break-even ACoS = pre-ad profit / revenue** (`v_sku_monthly_pnl`, Sep-Dec 2026: revenue minus COGS, Amazon
fees, promos, refunds, storage, inbound freight, outbound labels). Costed SKUs: **15.1%**. $21,964 of $105,514
revenue (21%) has NO cost on file, so its "margin" (65-82%) is fake.

Top ASINs: B0BN6TKGZ1 RS1 thermostat 15%, B018A2WO1W DITRA XL 17%, B00BUAXH6S Kerdi-Drain 15%,
B07BKST1ZY WiFi thermostat 17%, B003VNBT76 DITRA 30M 20%, B000CCOHCS Aqua Mix cleaner 32%, B0BN6Y63P6
DITRA-HEAT-PS 23%, B079ZC1FWT DUO-TB 14%, B003C6EQPE Kerdi 13%, B07KWFTHCB Kerdi-Line 15%, B07H4YSH3Y
KBKIT 12%, DH512M 3%, B0DJG57RK7 niche 7%.

**Buy Box** (`buybox_daily`, last 30 days): we hold it 30% of snapshots across 105 tracked ASINs, 4.1 offers
avg. RS1 55% (6.2 offers), Kerdi-Drain 68% (7.1), DITRA-HEAT-E-R 55% (6.9), WiFi thermo 73%. **65 of 106 ASINs
that sold in the last 90 days are not tracked**, incl. #2 E-RT thermostat B01BMZOE6W, DUO-TB, DITRA XL.

**Fulfilment** (90 days): FBM 442 orders / $93,715 (72%); FBA 165 / $37,294. Business orders ~7-8% of lines.

## Research brief (2026-12-04, sources in session; key points)

- Reseller can run **Sponsored Products only**. SB, SB Video, Stores, Sponsored Display need Brand Registry. DSP
  ~US$50K minimum. SP requires the Featured Offer: "If your product is not the Featured Offer or is out of
  stock, your ad will not display." (advertising.amazon.com/en-ca/resources/faq). Not charged when not serving.
  Canada FAQ also requires ability to ship to all marketplace addresses (check FBM templates).
- Schluter/Mapei SB/SD ads show regardless of who holds the Buy Box: free traffic when we win it.
- Ads-build-organic-rank argument is weak for a reseller (rank belongs to the shared ASIN). Set TACoS from margin.
- Canada has: rest-of-search modifier 0-900%, top-of-search impression share, budget rules, schedule bid rules,
  audience bid boosts, Amazon Business exclusive campaigns (eligible advertisers). B2B placement modifier
  unconfirmed for .ca. US-only: SP prompts (Rufus), AI dashboard, auto-optimization (Jan 2027).
- Off-Amazon SP placements: "Maximize reach" default, can set "Minimize spend", no full opt-out.
- Up-and-down bidding can raise bids up to 100% on all placements. Placement x audience modifiers multiply.
- Formulas: break-even ACoS = pre-ad margin; target ACoS = break-even − desired margin; ROAS = 1/ACoS;
  TACoS = ad spend / total sales; max CPC = AOV x CVR x target ACoS.
- Benchmarks (US, directional): Tools & Home Improvement Q2 2026 CPC $1.75, CVR 17.8%, ROAS ~5 (Pacvue/H10,
  14-day, brand-skewed). Platform median ACoS ~30%. No current Canada data.
- Negate rule: spend >= 1-2x target CPA (AOV x target ACoS) with no order; Amazon floor 20 clicks.
- Legacy console "Sponsored ads reports" page reportedly read-only 2026-12-17, deleted 2027-01-31 (ppc.land,
  not Amazon). Export saved/scheduled reports.
- Ads API: LWA security profile at developer.amazon.com (separate from the SP-API app), apply at
  advertising.amazon.com/about-api as a direct advertiser (third party says 2-3 business days), scopes
  `profile` + `advertising::campaign_management`, host advertising-api.amazon.com (NA incl. CA), profile id in
  `Amazon-Advertising-API-Scope`. Reports v3: POST /reporting/reports, spCampaigns (groupBy campaignPlacement),
  spTargeting, spSearchTerm, spAdvertisedProduct, spPurchasedProduct, GZIP_JSON, 95-day retention.
  Check Ads API v1 (/adsApi/v1) release notes before building.

## Phase 2 checklist (run on the bulk sheet)
1. ACoS per advertised ASIN vs its break-even above (cost-missing SKUs: fill cost first).
2. Zero-order search terms/targets past 1-2x target CPA -> negate.
3. Spend vs Buy Box % per ASIN; FBM backup SKUs advertised?
4. Profitable campaigns budget-capped.
5. Placement CVR/ACoS incl. Off Amazon + Amazon Business; modifiers.
6. Up-and-down bidding + high modifiers on unprofitable campaigns.
7. Exact-match harvesting + negative-exact isolation; duplicate keywords.
8. Manufacturer-brand terms split out (schluter, ditra, kerdi, mapei, aqua mix, bona).
9. OOS/stranded SKUs in ad groups.
10. High-ticket DITRA-HEAT under-bid; complement targeting (trims, DITRA-SET on DITRA pages).
11. French queries, B2B, auto targeting-group bids, hygiene.

## Phase 2 results (bulk sheet 2026-10-05 to 2026-12-04, run 2026-12-04)
File: `~/Downloads/bulk-a1d166c7ogqz28-20261005-20261204-1796441810572-UnifiedWorkbook.xlsx` (SP sheet 3,062 rows;
**SP Search Term sheet came back EMPTY** even though the box was ticked, so query-level work waits on a Reports >
Search term report or the Ads API).

**Totals (60 days):** spend $1,889.63, ad sales $16,535, 89 orders, ACoS 11.4%, CPC $0.95. 7 campaigns spent anything.
Ads net roughly +$800 profit over 60 days after ad cost (per-ASIN break-even x ad sales - spend). Losers cost ~$640 of that.

| ASIN | product | spend | ad sales | ACoS | break-even | 60-day result |
|---|---|---|---|---|---|---|
| B000CCOHCS | Aqua Mix heavy-duty grout cleaner ("Campaign with presets", bids $1.64-2.39, CPC $2.51) | 527 | 552 | 96% | 31.6% | **-$353** |
| B07PMLHBJ3 | KERDI-DRAIN 4" SS grate kit | 155 | 476 | 33% | 4.5% | -$134 |
| B08X225YBK | FLOOR PROTECTOR (no cost on file) | 169 | 240 | 70% | ? | ~-$75 |
| B07PVZ93TW | KERDI-DRAIN flange kit | 109 | 621 | 17.5% | 9.8% | -$48 |
| B07BKST1ZY | DITRA-HEAT WiFi thermostat | 67 | 2,517 | 2.7% | 16.8% | +$355 |
| B09F5L14HN | Sealers Choice Gold 1 gal | 41 | 2,729 | 1.5% | 14.3% | +$349 |
| B01EB8K754 | DITRA-HEAT-E-RT thermostat (no P&L rows since Jun) | 166 | 3,037 | 5.5% | ~16% | ~+$320 |
| B003C6EQPE | KERDI membrane | 115 | 2,117 | 5.4% | 13.0% | +$160 |
| B01E7WHC34 | DITRA-HEAT-E-R | 40 | 960 | 4.1% | 16.1% | +$115 |
| B00BUAXH6S | KERDI-DRAIN 2" ABS | 279 | 2,046 | 13.6% | 14.9% | +$26 |
| B0039ZDMLC | CFCB0039ZDMLC (no cost on file) | 218 | 1,687 | 12.9% | ? | ? |

**Placements (no modifiers set anywhere):** product pages $1,016 = 54% of spend at 38.5% ACoS, 1.7% CVR; top of
search $719 at 5.3% ACoS, 8.4% CVR; rest of search $155 at 34.9%; Amazon Business $75 at 2.9%. Aqua Mix product
pages: $186 for $100 of sales.

**Keywords:** 1,375 live, 230 got an impression, 38 got an order. 77 zero-order keywords spent $633. Generic terms
lose (grout sealer gold $72, non slip floor protector $93, kerdi shower drain kit $64, grout sealer [exact] $38,
aqua mix grout sealer [phrase] $28.50, paint drop cloth $28, waterproofing sheet $26.55, all 0 orders); brand terms
win (schluter drains [exact] 5.2%, aqua mix gold 2.6%, ditra 2.7%, schluter thermostat 3.3%). Broad = 85% of spend
at 14.0%; exact 7.9%, phrase 3.7%. 68 duplicate keyword/match pairs across ad groups. Only 6 negatives in the whole
account, all in BONA, which serves nothing.

**Dead weight (costs nothing):** 49 eligible live ASINs served zero impressions in 60 days; 3 of them sold since
September (no Buy Box or out of stock). SCHLUTER DITRA HEAT ad group bids $2-18 ("plancher chauffant kit" $18.26)
with 0 impressions.

**Recommended changes:** (1) presets campaign bids to ~$0.55 (break-even CPC = $55 order x 31.6% x 4% CVR);
(2) pause FLOOR PROTECTOR campaign; (3) pause product ads B07PMLHBJ3 + B07PVZ93TW (margin too thin to advertise);
(4) SCHLUTER + Aqua Mix: keyword bids -35% and top of search +50% (top bid ~flat, product pages 35% cheaper);
(5) pause the 7 zero-order keywords above; (6) pause REDGARD and the 2023 shelf campaign. Savings go back into the
winners as bid raises on brand exact terms; no new money.

**Data gaps:** search term report; costs missing for B0039ZDMLC, B01HU3ITMK, B08X225YBK; E-RT thermostat
(B01EB8K754) SKUs 11458-DHERT102BW / NX-1ENJ-I77 have no P&L rows since June; B000CCOHCS not in buybox_daily.

## Phase 2b: search terms (console report, Sep 13 to Dec 1 2026, 933 terms)
File: `~/Downloads/Search_term_-_12_04_2026T21_28_13.csv` (unified reporting, Search term template, last 90 days).
Total cost $2,755.74, sales $23,938.85 (promoted $16,361 / halo $7,578), 140 purchases, ACoS 11.5%.

| query class | terms | cost | sales | purchases | ACoS | CVR |
|---|---|---|---|---|---|---|
| brand (schluter/ditra/kerdi/aqua mix...) | 454 | $1,194 | $21,172 | 111 | 5.6% | 5.6% |
| generic | 465 | $1,511 | $2,285 | 27 | 66.1% | 2.2% |
| french | 13 | $49 | $481 | 2 | 10.1% | 3.8% |

- Generic waste is a long tail: 432 generic terms costing < $5 each = $576 for $1,474 of sales; 18 generic terms
  >= $10 = $836 for $630. 840 of 933 terms never converted ($1,593).
- Biggest zero-purchase terms: "grout sealer" (Aqua Mix, $92, 122 clicks), "waterproofing membrane" (SCHLUTER/
  MEMBRANE, $41), "floor protector" ($41), "schluter heated floor thermostat" ($32), "aqua mix grout sealer" ($30),
  "zep grout cleaner" ($27) and ~8 more generic grout-cleaner terms in the presets campaign.
- Winners: "ditra heat thermostat" 7 purchases $3,589 at 0.6%, "schluter drain" 11 / $1,698 at 4.4%, "aqua mix
  sealer's choice gold" 7 / $1,436 at 2.3%, "kerdi membrane" 4 / $782 at 1.0%, "ditra heat kit" 2 / $773 at 0.4%.
- "Campaign with presets - B000CCOHCS" is 34 generic broad keywords + one brand keyword ("aqua mix heavy duty tile &
  grout cleaner", 4 purchases at 1.4%). Its generic terms: $801 cost for $674 sales.
- 34 search terms are served by 2+ ad groups ($350), mostly "schluter"/"kerdi" across KD2ABSE, SCHLUTER and Smart
  Thermostat.
- Paused "Aqua Mix / Cleaners & Problem Solvers" ad group holds B000CCOHCS and 12 other Aqua Mix ASINs with 19 keywords.

Build spec from all of this: `docs/AMAZON-ADS-OPTIMIZER-SPEC-2026-12-04.md`.

## Changes applied (2026-12-14)

Mac approved all six Phase 2 changes on 2026-12-14. They went in as a Campaign Manager bulk upload, because there are still no Ads API keys.

- File: `amazon-ads-upload-2026-12-14.xlsx` (laptop ~/Downloads; built by `data/amazon-ads/build-upload-2026-12-14.py` from the 12-04 bulk sheet).
- Uploaded 2026-12-14 at 11:55 AM PT under Doug@customfc.ca. Bulk operation ID 53772636-b255-4078-bf0b-a890ebfe54df.
- Result: **Success, 688 / 688 rows processed, no error report.**

What changed (all Update rows: IDs plus the one changed field):
1. Presets grout-cleaner: the 9 keywords and the ad group default bid set to $0.55.
2. Campaigns paused: FLOOR PROTECTOR, REDGARD, 2023 SHELF.
3. Product ads paused: B07PVZ93TW, B07PMLHBJ3.
4. 7 keywords paused.
5. SCHLUTER and Aqua Mix keyword and target bids set to 0.65x (664 rows).
6. placementTop +50% on both campaigns.

Judge the results against the 60-day baseline in Phase 2 results (ACoS 11.4%), starting with a 2-week read on 2026-12-28.
