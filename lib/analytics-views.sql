-- Analytics DB views — Phase B.
--
-- Recomputed on every DB open (DROP + CREATE). Plain SQLite views are
-- query-time rollups, not materialized. At current volume (100s of
-- thousands of rows max) that's fast enough; can swap to TABLE-backed
-- caches with a refresh cron later if view queries get slow.
--
-- Source precedence:
--   * Amazon settlements are source-of-truth for fees within their window.
--     finances-api rows in the same window are DELETED at ingest time
--     (see sync-amazon-finances.js dedup cleanup), so v_amazon_fees can
--     simply SUM the whole amazon_financial_events table without
--     double-counting.
--   * Amazon orders + Shopify orders go through v_orders_unified for
--     cross-channel analytics where identity (Amazon vs Shopify) doesn't
--     matter (postal code heat, revenue, velocity). For channel-specific
--     slicing, query the raw tables.

DROP VIEW IF EXISTS v_orders_unified;
DROP VIEW IF EXISTS v_amazon_fees_by_order;
DROP VIEW IF EXISTS v_amazon_fees_by_sku_month;
DROP VIEW IF EXISTS v_shopify_fees_by_order;
DROP VIEW IF EXISTS v_money_daily;
DROP VIEW IF EXISTS v_postal_heat;
DROP VIEW IF EXISTS v_warehouse_split;
DROP VIEW IF EXISTS v_sku_monthly_pnl;
DROP VIEW IF EXISTS v_msku_asin;
DROP VIEW IF EXISTS v_brand_monthly_pnl;
DROP VIEW IF EXISTS v_shopify_order_pnl;
DROP VIEW IF EXISTS v_shopify_monthly_pnl;
DROP VIEW IF EXISTS v_missed_opportunity;
DROP VIEW IF EXISTS v_returns;
DROP VIEW IF EXISTS v_item_enrichment;
DROP VIEW IF EXISTS v_label_cost_by_sku_month;
DROP VIEW IF EXISTS v_label_attribution_status;

-- ── Item enrichment — one row per Amazon ASIN with brand + cost resolved ─
-- Bridge that turns order items (keyed by MSKU) into cost-aware rows.
-- sku_map_canonical.sf_item_name matches item_costs.sku for the cost join.

CREATE VIEW v_item_enrichment AS
SELECT
  sm.asin,
  sm.amazon_msku                             AS msku,
  sm.sf_item_name,
  sm.brand,
  sm.category,
  sm.map_cad,
  sm.product_name,
  COALESCE(sm.cost_cad, ic.cost_cad)         AS unit_cost_cad,
  COALESCE(sm.cost_source, ic.cost_source)   AS cost_source,
  ic.updated_at                              AS cost_updated_at
FROM sku_map_canonical sm
LEFT JOIN item_costs ic ON ic.sku = sm.sf_item_name;

-- ── Unified orders (Amazon + Shopify) ──────────────────────────────────────
-- Normalised column set so a dashboard doesn't care which channel an order
-- came from when answering "orders this month" / "shipping to V1L".

CREATE VIEW v_orders_unified AS
SELECT
  'amazon'                                  AS channel,
  amazon_order_id                           AS order_id,
  amazon_order_id                           AS order_name,
  purchase_date                             AS ordered_at,
  order_status                              AS status,
  fulfillment_channel                       AS fulfillment,
  sales_channel                             AS marketplace,
  order_total_amount                        AS order_total,
  order_total_currency                      AS currency,
  ship_city, ship_state, ship_postal, ship_country,
  buyer_email                               AS customer_email,
  is_prime, is_business_order               AS is_business,
  number_of_items_shipped                   AS items_shipped
FROM amazon_orders
UNION ALL
SELECT
  'shopify'                                 AS channel,
  shopify_order_id                          AS order_id,
  order_name,
  created_at                                AS ordered_at,
  financial_status                          AS status,
  CASE WHEN source_name = 'pos' THEN 'POS'
       WHEN fulfillment_status = 'fulfilled' THEN 'SELF'
       ELSE 'SELF' END                      AS fulfillment,
  source_name                               AS marketplace,
  total_price                               AS order_total,
  currency,
  ship_city, ship_state, ship_postal, ship_country,
  customer_email,
  0 AS is_prime, 0 AS is_business,
  NULL                                      AS items_shipped
FROM shopify_orders;

-- ── Amazon fees per order (all categories) ─────────────────────────────────
-- Positive = revenue/credit, Negative = fee/charge. Naive SUM because dedup
-- already removed overlap.

CREATE VIEW v_amazon_fees_by_order AS
SELECT
  amazon_order_id,
  MIN(posted_at)                                                 AS first_posted_at,
  SUM(CASE WHEN fee_type = 'ItemPrice:Principal'     THEN amount_cad ELSE 0 END) AS revenue_principal,
  SUM(CASE WHEN fee_type = 'ItemPrice:Shipping' OR fee_type = 'ItemPrice:ShippingCharge' THEN amount_cad ELSE 0 END) AS revenue_shipping,
  SUM(CASE WHEN fee_type LIKE 'ItemPrice:%Tax'       THEN amount_cad ELSE 0 END) AS revenue_tax,
  SUM(CASE WHEN fee_type = 'ItemFees:Commission'     THEN amount_cad ELSE 0 END) AS fee_commission,
  SUM(CASE WHEN fee_type = 'ItemFees:FBAPerUnitFulfillmentFee' THEN amount_cad ELSE 0 END) AS fee_fba_fulfillment,
  SUM(CASE WHEN fee_type LIKE 'ItemFees:%'           THEN amount_cad ELSE 0 END) AS fee_item_total,
  SUM(CASE WHEN fee_type LIKE 'ItemWithheldTax:%'    THEN amount_cad ELSE 0 END) AS tax_withheld,
  SUM(CASE WHEN fee_type LIKE 'Promotion:%'          THEN amount_cad ELSE 0 END) AS promotion_total,
  SUM(CASE WHEN transaction_type = 'Refund'          THEN amount_cad ELSE 0 END) AS refund_total,
  SUM(amount_cad)                                                                AS net_amount
FROM amazon_financial_events
WHERE amazon_order_id IS NOT NULL
GROUP BY amazon_order_id;

-- ── Amazon fees per SKU × month ────────────────────────────────────────────

CREATE VIEW v_amazon_fees_by_sku_month AS
SELECT
  seller_sku                                          AS sku,
  substr(posted_at, 1, 7)                             AS month,
  SUM(CASE WHEN fee_type = 'ItemPrice:Principal'     THEN amount_cad ELSE 0 END) AS revenue_principal,
  SUM(CASE WHEN fee_type = 'ItemFees:Commission'     THEN amount_cad ELSE 0 END) AS fee_commission,
  SUM(CASE WHEN fee_type LIKE 'ItemFees:%'           THEN amount_cad ELSE 0 END) AS fee_item_total,
  SUM(CASE WHEN transaction_type = 'Refund'          THEN amount_cad ELSE 0 END) AS refund_total,
  SUM(CASE WHEN fee_type LIKE 'Promotion:%'          THEN amount_cad ELSE 0 END) AS promotion_total,
  SUM(amount_cad)                                                                AS net_amount,
  COUNT(DISTINCT amazon_order_id)                                                AS order_count
FROM amazon_financial_events
WHERE seller_sku IS NOT NULL
GROUP BY seller_sku, substr(posted_at, 1, 7);

-- ── Shopify fees per order ─────────────────────────────────────────────────

CREATE VIEW v_shopify_fees_by_order AS
SELECT
  f.shopify_order_id,
  o.order_name,
  o.created_at,
  SUM(CASE WHEN f.kind = 'sale' OR f.kind = 'SALE' OR f.kind = 'CAPTURE' THEN f.amount ELSE 0 END) AS gross_amount,
  SUM(CASE WHEN f.kind = 'refund' OR f.kind = 'REFUND' THEN f.amount ELSE 0 END) AS refund_amount,
  SUM(f.fee_amount)                                                               AS processor_fee,
  MAX(f.gateway)                                                                  AS gateway
FROM shopify_order_fees f
LEFT JOIN shopify_orders o ON o.shopify_order_id = f.shopify_order_id
GROUP BY f.shopify_order_id;

-- ── Money daily (net cash view) ────────────────────────────────────────────
-- Amazon side: sum of financial events by posted day. Settled days only
-- (finances-api in unsettled days is an estimate — we include it so "last
-- week" doesn't look blank, but the cashflow-this-month tile should be
-- filtered to settlement-sourced rows only).

CREATE VIEW v_money_daily AS
SELECT
  substr(posted_at, 1, 10)          AS day,
  CASE WHEN settlement_id = 'finances-api' THEN 'estimate' ELSE 'settled' END AS source_tier,
  SUM(CASE WHEN fee_type LIKE 'ItemPrice:%'          THEN amount_cad ELSE 0 END) AS revenue,
  SUM(CASE WHEN fee_type LIKE 'ItemFees:%'           THEN amount_cad ELSE 0 END) AS amazon_fees,
  SUM(CASE WHEN fee_type LIKE 'Promotion:%'          THEN amount_cad ELSE 0 END) AS promotions,
  SUM(CASE WHEN transaction_type = 'Refund'          THEN amount_cad ELSE 0 END) AS refunds,
  SUM(CASE WHEN fee_type LIKE 'ServiceFee:%'         THEN amount_cad ELSE 0 END) AS service_fees,
  SUM(amount_cad)                                                                AS net_amount,
  COUNT(DISTINCT amazon_order_id)                                                AS unique_orders
FROM amazon_financial_events
WHERE posted_at IS NOT NULL
GROUP BY substr(posted_at, 1, 10),
         CASE WHEN settlement_id = 'finances-api' THEN 'estimate' ELSE 'settled' END;

-- ── Postal code heat map ──────────────────────────────────────────────────
-- Unified across Amazon + Shopify. For the heat-map UI the consumer can
-- filter by channel / date range.

CREATE VIEW v_postal_heat AS
SELECT
  channel,
  ship_postal,
  ship_state,
  ship_country,
  substr(ordered_at, 1, 10)                   AS day,
  COUNT(*)                                    AS order_count,
  SUM(order_total)                            AS revenue
FROM v_orders_unified
WHERE ship_postal IS NOT NULL AND ship_postal <> ''
GROUP BY channel, ship_postal, ship_state, ship_country, substr(ordered_at, 1, 10);

-- ── Warehouse / fulfillment split ─────────────────────────────────────────
-- Lifetime / 90d / 30d / 7d buckets per fulfillment channel.

CREATE VIEW v_warehouse_split AS
SELECT
  channel,
  fulfillment,
  COUNT(*)                                         AS orders_lifetime,
  SUM(CASE WHEN julianday('now') - julianday(ordered_at) <= 90 THEN 1 ELSE 0 END) AS orders_90d,
  SUM(CASE WHEN julianday('now') - julianday(ordered_at) <= 30 THEN 1 ELSE 0 END) AS orders_30d,
  SUM(CASE WHEN julianday('now') - julianday(ordered_at) <= 7  THEN 1 ELSE 0 END) AS orders_7d,
  SUM(order_total)                                 AS revenue_lifetime,
  SUM(CASE WHEN julianday('now') - julianday(ordered_at) <= 90 THEN order_total ELSE 0 END) AS revenue_90d,
  SUM(CASE WHEN julianday('now') - julianday(ordered_at) <= 30 THEN order_total ELSE 0 END) AS revenue_30d,
  SUM(CASE WHEN julianday('now') - julianday(ordered_at) <= 7  THEN order_total ELSE 0 END) AS revenue_7d
FROM v_orders_unified
GROUP BY channel, fulfillment;

-- ── SKU × month P&L (the dog-detector) ────────────────────────────────────
-- Amazon side: revenue + fees from amazon_financial_events
-- COGS: qty × cost_snapshot (or item_costs.cost_cad fallback if snapshot null)
-- Storage: per-SKU from inventory_daily (one row per day → average per month)
-- Freight: forward-only, from inbound_shipment_lines when we have data
-- Shopify side left for a future v2 (low volume right now)

-- ── Seller SKU -> ASIN bridge ──────────────────────────────────────────────
-- sku_map_canonical holds ONE amazon_msku per ASIN (sync-sku-map.js lets the
-- FBA SKU from inventory_daily win), but an ASIN often sells under several
-- seller SKUs (FBA, FBM, old listings). Joining the P&L on amazon_msku alone
-- left every other SKU with no ASIN and no cost: B01EB8K754 sells as
-- NX-1ENJ-I77V / FF-7ONF-9YLQ, its canonical msku became the FBA SKU
-- 11458-DHERT102BW when inventory_daily started (2026-06-11), and the ASIN had
-- no costed P&L rows from then on ($21K of Sep-Dec 2026 revenue on 25 SKUs had
-- the same gap). Precedence: the canonical msku, else the ASIN the SKU was
-- ordered under most often.
CREATE VIEW v_msku_asin AS
SELECT msku, asin FROM (
  SELECT msku, asin,
         ROW_NUMBER() OVER (PARTITION BY msku ORDER BY prio, n DESC, asin) AS rn
  FROM (
    SELECT amazon_msku AS msku, asin, 0 AS prio, 0 AS n
      FROM sku_map_canonical
     WHERE amazon_msku IS NOT NULL
    UNION ALL
    SELECT seller_sku, asin, 1, COUNT(*)
      FROM amazon_order_items
     WHERE seller_sku IS NOT NULL AND asin IS NOT NULL
     GROUP BY seller_sku, asin
  )
) WHERE rn = 1;

CREATE VIEW v_sku_monthly_pnl AS
WITH amz AS (
  SELECT
    seller_sku          AS sku,
    substr(posted_at, 1, 7) AS month,
    -- revenue_principal = what buyer paid for the product (net of refunds)
    SUM(CASE WHEN fee_type = 'ItemPrice:Principal' THEN amount_cad ELSE 0 END)      AS revenue_principal,
    -- revenue_shipping = what buyer paid for shipping (MFN only; FBA is
    -- part of Prime, buyer doesn't pay shipping separately). Matches the
    -- label cost we paid out for the same shipment.
    SUM(CASE WHEN fee_type IN ('ItemPrice:Shipping','ItemPrice:ShippingCharge') THEN amount_cad ELSE 0 END) AS revenue_shipping,
    SUM(CASE WHEN fee_type = 'ItemFees:Commission' THEN amount_cad ELSE 0 END)      AS fee_commission,
    SUM(CASE WHEN fee_type LIKE 'ItemFees:%' THEN amount_cad ELSE 0 END)            AS fee_total,
    SUM(CASE WHEN fee_type LIKE 'Promotion:%' THEN amount_cad ELSE 0 END)           AS promotion,
    SUM(CASE WHEN transaction_type = 'Refund' THEN amount_cad ELSE 0 END)           AS refund
  FROM amazon_financial_events
  WHERE seller_sku IS NOT NULL
  GROUP BY seller_sku, substr(posted_at, 1, 7)
),
-- qty_sold + COGS derived from financial events (settlement CSV's
-- quantity-purchased column on Principal rows). This keeps qty
-- CONSISTENT with revenue — both come from the same source — so margin
-- isn't distorted when amazon_order_items backfill lags behind financial
-- events. ASIN is not on financial events, so we resolve ASIN → cost via
-- sku_map_canonical keyed on msku.
items AS (
  -- Cost resolution priority (most authoritative first):
  --   1. sku_map_canonical.cost_cad — captured via vendor_item_id match.
  --   2. item_costs via sf_item_name — unreliable when SF Names duplicate.
  --   3. item_costs via seller_sku — direct match, rare.
  -- Multiply by qty_per_unit when SF cost is per-UOM (SQFT, LF) but we
  -- sell per-box. Falls back to 1 if not specified.
  --
  -- Net qty: Amazon posts one Principal row per unit on sales (with
  -- quantity-purchased populated). On refunds, the CSV has
  -- quantity-purchased = "" (empty/null) so we count -1 per refund-
  -- Principal row. Net qty = sale units - refunded units. COGS uses net
  -- qty so a refunded unit doesn't double-charge COGS.
  -- Accept both 'Order' (settlement CSV) and 'Shipment' (Finances API)
  -- as sale transactions.
  --
  -- Refund rows carry no quantity, so the units refunded come from the
  -- money: refund amount / the per-unit price the same order paid for the
  -- same SKU, rounded. One refund row is often several units (a 3-roll
  -- DITRA order refunded as one $1,063.44 row, 2026-09), and counting it as
  -- -1 left 2 rolls of COGS on the books. A small goodwill refund rounds to
  -- 0 units (nothing came back). No original sale on file → -1, as before.
  --
  -- cost_confidence: 'ok' when a cost is resolved > 0; 'missing' when not.
  -- Consumers should prefer trusted rollups that exclude 'missing' rows
  -- to avoid margin inflation from unmapped SKUs or bundles.
  SELECT
    e.seller_sku        AS sku,
    substr(e.posted_at, 1, 7) AS month,
    SUM(e.units) AS qty_sold,
    SUM(e.units * COALESCE(sm.cost_cad, ic_via_map.cost_cad, ic_direct.cost_cad, 0)
      * COALESCE(sm.qty_per_unit, 1)) AS cogs,
    CASE WHEN COALESCE(sm.cost_cad, ic_via_map.cost_cad, ic_direct.cost_cad, 0) > 0
         THEN 'ok' ELSE 'missing' END AS cost_confidence
  FROM (
    SELECT
      p.*,
      CASE
        WHEN p.transaction_type IN ('Order','Shipment') AND p.quantity > 0 THEN p.quantity
        WHEN p.transaction_type IN ('Order','Shipment') AND p.amount_cad > 0 THEN 1
        WHEN p.transaction_type = 'Refund' AND p.quantity > 0 THEN -p.quantity
        WHEN p.transaction_type = 'Refund' THEN COALESCE(-CAST(ROUND(ABS(p.amount_cad) / (
          SELECT SUM(o.amount_cad) / SUM(CASE WHEN o.quantity > 0 THEN o.quantity ELSE 1 END)
          FROM amazon_financial_events o
          WHERE o.amazon_order_id = p.amazon_order_id
            AND o.seller_sku = p.seller_sku
            AND o.fee_type = 'ItemPrice:Principal'
            AND o.transaction_type IN ('Order','Shipment')
            AND o.amount_cad > 0
        )) AS INTEGER), -1)
        ELSE 0
      END AS units
    FROM amazon_financial_events p
    WHERE p.seller_sku IS NOT NULL
      AND p.fee_type = 'ItemPrice:Principal'
  ) e
  LEFT JOIN v_msku_asin ma ON ma.msku = e.seller_sku
  LEFT JOIN sku_map_canonical sm ON sm.asin = ma.asin
  LEFT JOIN item_costs ic_via_map ON ic_via_map.sku = sm.sf_item_name
  LEFT JOIN item_costs ic_direct ON ic_direct.sku = e.seller_sku
  WHERE e.seller_sku IS NOT NULL
    AND e.fee_type = 'ItemPrice:Principal'
  GROUP BY e.seller_sku, substr(e.posted_at, 1, 7),
           CASE WHEN COALESCE(sm.cost_cad, ic_via_map.cost_cad, ic_direct.cost_cad, 0) > 0 THEN 'ok' ELSE 'missing' END
),
storage AS (
  SELECT
    sku,
    substr(snapshot_date, 1, 7) AS month,
    -- Pro-rate monthly estimate across days in the snapshot
    AVG(estimated_storage_cost_next_month) AS avg_storage_monthly
  FROM inventory_daily
  WHERE sku IS NOT NULL
  GROUP BY sku, substr(snapshot_date, 1, 7)
),
freight AS (
  SELECT
    l.sku,
    substr(s.arrived_at, 1, 7) AS month,
    SUM(l.allocated_cost_cad)  AS freight_cost
  FROM inbound_shipment_lines l
  JOIN inbound_shipments s ON s.shipment_id = l.shipment_id
  WHERE s.arrived_at IS NOT NULL
  GROUP BY l.sku, substr(s.arrived_at, 1, 7)
),
-- ShipStation outbound label allocation. For Amazon MFN orders, label
-- joins via order_number → amazon_order_id → amazon_order_items.
-- For each order's label cost, allocate across its items proportionally
-- by qty_shipped. Per-SKU cost per month then sums.
--
-- A label lands in the month its order's sale SETTLED (first Order/Shipment
-- Principal row), the same month the revenue lands in, not the month it was
-- bought. Bought-month put September labels against October revenue and made
-- a profitable SKU read as a dog (DV-MMYJ-QZ2O-fbm, 2026-09). A label whose
-- order hasn't settled yet stays in the month it was bought.
labels AS (
  SELECT sku, month, SUM(label_cost) AS label_cost
  FROM (
    SELECT
      i.seller_sku AS sku,
      COALESCE(
        (SELECT substr(MIN(f.posted_at), 1, 7)
           FROM amazon_financial_events f
          WHERE f.amazon_order_id = sl.order_number
            AND f.fee_type = 'ItemPrice:Principal'
            AND f.transaction_type IN ('Order','Shipment')),
        substr(sl.purchased_at, 1, 7)) AS month,
      sl.label_cost_cad *
      (COALESCE(i.qty_shipped, 0) * 1.0 /
       NULLIF((SELECT SUM(COALESCE(qty_shipped, 0))
               FROM amazon_order_items
               WHERE amazon_order_id = i.amazon_order_id), 0)) AS label_cost
    FROM shipping_labels sl
    JOIN amazon_order_items i ON i.amazon_order_id = sl.order_number
    WHERE sl.channel = 'amazon-mfn'
      AND sl.purchased_at IS NOT NULL
      AND i.seller_sku IS NOT NULL
  )
  GROUP BY sku, month
)
SELECT
  COALESCE(amz.sku, items.sku)                                AS sku,
  COALESCE(amz.month, items.month)                            AS month,
  COALESCE(sm2.asin, ma2.asin)                                AS asin,
  sm2.brand                                                   AS brand,
  sm2.category                                                AS category,
  sm2.product_name                                            AS product_name,
  COALESCE(amz.revenue_principal, 0)                          AS revenue,
  COALESCE(items.qty_sold, 0)                                 AS qty_sold,
  COALESCE(items.cogs, 0)                                     AS cogs,
  COALESCE(items.cost_confidence, 'missing')                  AS cost_confidence,
  COALESCE(amz.fee_total, 0)                                  AS amazon_fees,
  COALESCE(amz.promotion, 0)                                  AS promotions,
  COALESCE(amz.refund, 0)                                     AS refunds,
  COALESCE(storage.avg_storage_monthly, 0)                    AS storage_cost,
  COALESCE(freight.freight_cost, 0)                           AS inbound_freight,
  COALESCE(labels.label_cost, 0)                              AS outbound_label_cost,
  -- Net profit: product revenue + shipping revenue − cogs + fees + promos − outflows.
  -- shipping revenue is important for MFN orders where buyer pays us for
  -- shipping (approximately offsetting the label cost). FBA orders don't
  -- have ItemPrice:Shipping entries so this adds 0 for them.
  -- Refunds NOT added separately — baked into revenue_principal via
  -- negative Principal entries + into fee_total via RefundCommission etc.
  COALESCE(amz.revenue_principal, 0)
    + COALESCE(amz.revenue_shipping, 0)
    - COALESCE(items.cogs, 0)
    + COALESCE(amz.fee_total, 0)
    + COALESCE(amz.promotion, 0)
    - COALESCE(storage.avg_storage_monthly, 0)
    - COALESCE(freight.freight_cost, 0)
    - COALESCE(labels.label_cost, 0)                          AS net_profit,
  CASE WHEN COALESCE(amz.revenue_principal, 0) > 0
       THEN ROUND(
         (COALESCE(amz.revenue_principal, 0)
          + COALESCE(amz.revenue_shipping, 0)
          - COALESCE(items.cogs, 0)
          + COALESCE(amz.fee_total, 0)
          + COALESCE(amz.promotion, 0)
          - COALESCE(storage.avg_storage_monthly, 0)
          - COALESCE(freight.freight_cost, 0)
          - COALESCE(labels.label_cost, 0)
         ) * 100.0 / amz.revenue_principal, 1)
       ELSE NULL END                                          AS net_margin_pct
FROM amz
LEFT JOIN items   ON items.sku = amz.sku AND items.month = amz.month
LEFT JOIN storage ON storage.sku = amz.sku AND storage.month = amz.month
LEFT JOIN freight ON freight.sku = amz.sku AND freight.month = amz.month
LEFT JOIN labels  ON labels.sku = amz.sku AND labels.month = amz.month
LEFT JOIN v_msku_asin ma2 ON ma2.msku = amz.sku
LEFT JOIN sku_map_canonical sm2 ON sm2.asin = ma2.asin;

-- ── Brand-level P&L (rollup of SKU P&L) ────────────────────────────────────

CREATE VIEW v_brand_monthly_pnl AS
SELECT
  COALESCE(brand, '(unknown)') AS brand,
  month,
  COUNT(DISTINCT sku)          AS sku_count,
  SUM(revenue)                 AS revenue,
  SUM(qty_sold)                AS qty_sold,
  SUM(cogs)                    AS cogs,
  SUM(amazon_fees)             AS amazon_fees,
  SUM(promotions)              AS promotions,
  SUM(refunds)                 AS refunds,
  SUM(storage_cost)            AS storage_cost,
  SUM(inbound_freight)         AS inbound_freight,
  SUM(outbound_label_cost)     AS outbound_label_cost,
  SUM(net_profit)              AS net_profit,
  CASE WHEN SUM(revenue) > 0
       THEN ROUND(SUM(net_profit) * 100.0 / SUM(revenue), 1)
       ELSE NULL END            AS net_margin_pct
FROM v_sku_monthly_pnl
WHERE month IS NOT NULL
GROUP BY COALESCE(brand, '(unknown)'), month;

-- Label attribution health — shows how much label cost is currently
-- allocated to per-SKU P&L vs unattributed (orders not yet backfilled).
-- Converges to 100% attributed once amazon-orders backfill completes.
CREATE VIEW v_label_attribution_status AS
SELECT
  substr(sl.purchased_at, 1, 7) AS month,
  sl.channel,
  COUNT(*) AS labels,
  ROUND(SUM(sl.label_cost_cad), 2) AS total_cost,
  ROUND(SUM(CASE WHEN EXISTS (
    SELECT 1 FROM amazon_order_items i WHERE i.amazon_order_id = sl.order_number
  ) THEN sl.label_cost_cad ELSE 0 END), 2) AS attributable_cost,
  ROUND(SUM(CASE WHEN EXISTS (
    SELECT 1 FROM amazon_order_items i WHERE i.amazon_order_id = sl.order_number
  ) THEN 0 ELSE sl.label_cost_cad END), 2) AS unattributed_cost
FROM shipping_labels sl
WHERE sl.purchased_at IS NOT NULL
GROUP BY substr(sl.purchased_at, 1, 7), sl.channel;

-- ── Shopify P&L — separate track from Amazon ──────────────────────────────
-- Per-order then monthly rollup. Shopify order_name stores "#1244" with a
-- leading hash; shipping_labels.order_number stores "1244" without. Strip
-- the hash for the label join.

CREATE VIEW v_shopify_order_pnl AS
WITH lines AS (
  SELECT
    shopify_order_id,
    SUM(qty * COALESCE(price, 0)) AS line_revenue,
    SUM(COALESCE(total_discount, 0)) AS line_discount,
    SUM(qty) AS line_qty,
    SUM(qty * COALESCE(cost_snapshot, ic.cost_cad, 0)) AS cogs,
    -- Cost-confidence flag: if ANY line's cost_ratio (cost/price) is under
    -- 15%, flag the order for manual review. Happens when SF cost is per-
    -- piece but Shopify sells per-box/bundle (unit-of-measure mismatch).
    SUM(CASE WHEN COALESCE(ic.cost_cad, 0) > 0
             AND COALESCE(l.price, 0) > 0
             AND COALESCE(ic.cost_cad, 0) / COALESCE(l.price, 1) < 0.15
             THEN 1 ELSE 0 END) AS suspect_cost_lines,
    COUNT(*) AS total_lines,
    SUM(CASE WHEN COALESCE(ic.cost_cad, 0) = 0 AND COALESCE(l.price, 0) > 0 THEN 1 ELSE 0 END) AS missing_cost_lines
  FROM shopify_order_lines l
  LEFT JOIN item_costs ic ON ic.sku = l.sku
  GROUP BY shopify_order_id
),
fees AS (
  SELECT
    shopify_order_id,
    SUM(CASE WHEN kind IN ('sale', 'SALE', 'CAPTURE', 'capture') THEN fee_amount ELSE 0 END) AS processor_fee
  FROM shopify_order_fees
  GROUP BY shopify_order_id
),
refunds AS (
  SELECT
    shopify_order_id,
    SUM(COALESCE(amount, 0)) AS refunded
  FROM shopify_refunds
  GROUP BY shopify_order_id
),
labels AS (
  SELECT
    REPLACE(o.order_name, '#', '') AS joinkey,
    o.shopify_order_id,
    SUM(sl.label_cost_cad) AS label_cost
  FROM shopify_orders o
  JOIN shipping_labels sl
    ON sl.order_number = REPLACE(o.order_name, '#', '')
   AND sl.channel = 'shopify'
  GROUP BY o.shopify_order_id
)
SELECT
  o.shopify_order_id,
  o.order_name,
  o.created_at,
  substr(o.created_at, 1, 7) AS month,
  o.financial_status,
  o.fulfillment_status,
  o.ship_postal,
  o.ship_country,
  o.total_price,
  o.subtotal_price                                  AS revenue_subtotal,
  o.total_tax                                       AS tax_collected,
  o.total_shipping                                  AS shipping_charged,
  COALESCE(lines.line_qty, 0)                       AS qty_sold,
  COALESCE(lines.cogs, 0)                           AS cogs,
  COALESCE(lines.suspect_cost_lines, 0)             AS suspect_cost_lines,
  COALESCE(lines.missing_cost_lines, 0)             AS missing_cost_lines,
  COALESCE(lines.total_lines, 0)                    AS total_lines,
  CASE WHEN COALESCE(lines.suspect_cost_lines, 0) > 0
       THEN 'suspect'
       WHEN COALESCE(lines.missing_cost_lines, 0) > 0
       THEN 'partial'
       ELSE 'ok' END                                AS cost_confidence,
  COALESCE(fees.processor_fee, 0)                   AS processor_fee,
  COALESCE(refunds.refunded, 0)                     AS refunds,
  COALESCE(labels.label_cost, 0)                    AS label_cost,
  -- Net profit: subtotal (excl tax/shipping) - cogs - processor_fee - refund - label
  -- tax passes through to CRA; shipping is mostly pass-through to carrier (we paid label_cost)
  COALESCE(o.subtotal_price, 0)
    - COALESCE(lines.cogs, 0)
    - COALESCE(fees.processor_fee, 0)
    - COALESCE(refunds.refunded, 0)
    - COALESCE(labels.label_cost, 0)                AS net_profit,
  CASE WHEN COALESCE(o.subtotal_price, 0) > 0
       THEN ROUND(
         (COALESCE(o.subtotal_price, 0)
          - COALESCE(lines.cogs, 0)
          - COALESCE(fees.processor_fee, 0)
          - COALESCE(refunds.refunded, 0)
          - COALESCE(labels.label_cost, 0)
         ) * 100.0 / o.subtotal_price, 1)
       ELSE NULL END                                AS net_margin_pct
FROM shopify_orders o
LEFT JOIN lines    ON lines.shopify_order_id = o.shopify_order_id
LEFT JOIN fees     ON fees.shopify_order_id = o.shopify_order_id
LEFT JOIN refunds  ON refunds.shopify_order_id = o.shopify_order_id
LEFT JOIN labels   ON labels.shopify_order_id = o.shopify_order_id;

CREATE VIEW v_shopify_monthly_pnl AS
SELECT
  month,
  COUNT(*) AS order_count,
  SUM(CASE WHEN cost_confidence = 'ok' THEN 1 ELSE 0 END) AS orders_cost_ok,
  SUM(CASE WHEN cost_confidence = 'suspect' THEN 1 ELSE 0 END) AS orders_cost_suspect,
  SUM(CASE WHEN cost_confidence = 'partial' THEN 1 ELSE 0 END) AS orders_cost_partial,
  SUM(qty_sold) AS qty_sold,
  ROUND(SUM(revenue_subtotal), 2) AS revenue,
  ROUND(SUM(cogs), 2) AS cogs,
  ROUND(SUM(processor_fee), 2) AS processor_fees,
  ROUND(SUM(refunds), 2) AS refunds,
  ROUND(SUM(label_cost), 2) AS label_cost,
  ROUND(SUM(net_profit), 2) AS net_profit,
  CASE WHEN SUM(revenue_subtotal) > 0
       THEN ROUND(SUM(net_profit) * 100.0 / SUM(revenue_subtotal), 1)
       ELSE NULL END AS net_margin_pct,
  -- Margin restricted to orders with trustworthy cost data
  ROUND(SUM(CASE WHEN cost_confidence = 'ok' THEN revenue_subtotal ELSE 0 END), 2) AS revenue_trusted,
  ROUND(SUM(CASE WHEN cost_confidence = 'ok' THEN net_profit ELSE 0 END), 2) AS net_profit_trusted,
  CASE WHEN SUM(CASE WHEN cost_confidence = 'ok' THEN revenue_subtotal ELSE 0 END) > 0
       THEN ROUND(SUM(CASE WHEN cost_confidence = 'ok' THEN net_profit ELSE 0 END) * 100.0
                  / SUM(CASE WHEN cost_confidence = 'ok' THEN revenue_subtotal ELSE 0 END), 1)
       ELSE NULL END AS net_margin_pct_trusted
FROM v_shopify_order_pnl
GROUP BY month;

-- Label costs broken out per channel per month (for tile/drill-down)
CREATE VIEW v_label_cost_by_sku_month AS
SELECT
  sl.channel,
  COALESCE(li.sku, '(no-item-detail)') AS ship_sku,
  substr(sl.purchased_at, 1, 7) AS month,
  COUNT(DISTINCT sl.shipment_id) AS label_count,
  SUM(sl.label_cost_cad) AS total_cost
FROM shipping_labels sl
LEFT JOIN shipping_label_items li ON li.shipment_id = sl.shipment_id
WHERE sl.purchased_at IS NOT NULL
GROUP BY sl.channel, COALESCE(li.sku, '(no-item-detail)'), substr(sl.purchased_at, 1, 7);

-- ── Missed opportunity (BB loss + OOS) ─────────────────────────────────────
-- Per-SKU estimate of revenue lost to (a) buy-box losses with velocity, and
-- (b) out-of-stock periods. Forward-only — only meaningful once daily
-- snapshots have accrued a few weeks.

CREATE VIEW v_missed_opportunity AS
WITH bb_loss AS (
  SELECT
    b.sku,
    substr(b.snapshot_date, 1, 7) AS month,
    COUNT(*) AS days_bb_lost,
    AVG(b.bb_price) AS avg_bb_price
  FROM buybox_daily b
  WHERE b.tier = 'bb-losing'
  GROUP BY b.sku, substr(b.snapshot_date, 1, 7)
),
oos AS (
  SELECT
    i.sku,
    substr(i.snapshot_date, 1, 7) AS month,
    COUNT(*) AS days_oos,
    AVG(i.daily_velocity) AS avg_velocity
  FROM inventory_daily i
  WHERE i.tier = 'bleeding' OR (i.available = 0 AND i.units30 > 0)
  GROUP BY i.sku, substr(i.snapshot_date, 1, 7)
),
v AS (
  -- latest daily velocity per sku from inventory_daily (used for BB loss estimate)
  SELECT
    sku,
    substr(snapshot_date, 1, 7) AS month,
    AVG(daily_velocity) AS avg_velocity
  FROM inventory_daily
  WHERE sku IS NOT NULL
  GROUP BY sku, substr(snapshot_date, 1, 7)
)
SELECT
  COALESCE(bb_loss.sku, oos.sku)                           AS sku,
  COALESCE(bb_loss.month, oos.month)                       AS month,
  COALESCE(bb_loss.days_bb_lost, 0)                        AS days_bb_lost,
  COALESCE(oos.days_oos, 0)                                AS days_oos,
  COALESCE(v.avg_velocity, oos.avg_velocity, 0)            AS avg_velocity,
  COALESCE(bb_loss.avg_bb_price, 0)                        AS avg_bb_price,
  -- Rough estimate: (days_bb_lost + days_oos) × velocity × price
  ROUND(
    (COALESCE(bb_loss.days_bb_lost, 0) + COALESCE(oos.days_oos, 0))
    * COALESCE(v.avg_velocity, oos.avg_velocity, 0)
    * COALESCE(bb_loss.avg_bb_price, 0), 2
  ) AS estimated_missed_revenue
FROM bb_loss
FULL OUTER JOIN oos ON oos.sku = bb_loss.sku AND oos.month = bb_loss.month
LEFT JOIN v ON v.sku = COALESCE(bb_loss.sku, oos.sku) AND v.month = COALESCE(bb_loss.month, oos.month);

-- ── Returns (Amazon refund events + Shopify refunds) ──────────────────────

CREATE VIEW v_returns AS
SELECT
  'amazon' AS channel,
  amazon_order_id AS order_id,
  seller_sku      AS sku,
  substr(posted_at, 1, 10) AS day,
  -SUM(amount_cad) AS refund_amount,   -- stored negative, return positive here
  MAX(description) AS description
FROM amazon_financial_events
WHERE transaction_type = 'Refund' AND amazon_order_id IS NOT NULL
GROUP BY amazon_order_id, seller_sku, substr(posted_at, 1, 10)
UNION ALL
SELECT
  'shopify' AS channel,
  shopify_order_id AS order_id,
  NULL AS sku,
  substr(created_at, 1, 10) AS day,
  amount AS refund_amount,
  reason AS description
FROM shopify_refunds;

-- ── v_refund_recovery ────────────────────────────────────────────────────────
-- What a refund actually cost us, as opposed to what the P&L assumes.
--
-- v_sku_monthly_pnl removes COGS for every refunded unit (net qty), which is
-- only correct when the goods came back AND were resellable. Amazon's returns
-- report says that is roughly half the time on FBA: 30 of 55 units SELLABLE
-- over 2026-05..08, with 23 donated and 2 destroyed on arrival.
--
-- Each refunded unit lands in one of four buckets:
--   recovered   — a matching return, graded SELLABLE. COGS credit is correct.
--   written_off — a matching return graded damaged/defective, or donated or
--                 destroyed. Goods are gone; the COGS credit is wrong.
--   no_return   — no matching return and the refund is older than 45 days.
--                 The customer kept it. Total loss of the goods.
--   pending     — no matching return but the refund is recent. Returns lag, so
--                 this is genuinely unknown rather than a write-off.
-- MFN rows carry no disposition from Amazon, so a matched MFN return counts as
-- 'unknown_grade' — it came back, but nobody graded it. Never assume sellable.
--
-- writeoff_cost is the money the P&L is currently missing. Multiply nothing,
-- estimate nothing: unmatched-but-recent refunds stay in 'pending' rather than
-- being smeared across a recovery rate.
DROP VIEW IF EXISTS v_refund_recovery;
CREATE VIEW v_refund_recovery AS
WITH refunds AS (
  SELECT
    e.amazon_order_id,
    e.seller_sku                                     AS sku,
    substr(e.posted_at, 1, 7)                        AS month,
    e.posted_at,
    ABS(e.amount_cad)                                AS refund_amount,
    julianday('now') - julianday(substr(e.posted_at, 1, 10)) AS age_days
  FROM amazon_financial_events e
  WHERE e.fee_type = 'ItemPrice:Principal'
    AND e.transaction_type = 'Refund'
    AND e.seller_sku IS NOT NULL
),
matched AS (
  SELECT
    r.*,
    (SELECT ret.detailed_disposition FROM amazon_returns ret
      WHERE ret.amazon_order_id = r.amazon_order_id AND ret.seller_sku = r.sku
      ORDER BY ret.return_date LIMIT 1)                AS disposition,
    (SELECT ret.status FROM amazon_returns ret
      WHERE ret.amazon_order_id = r.amazon_order_id AND ret.seller_sku = r.sku
      ORDER BY ret.return_date LIMIT 1)                AS return_status,
    (SELECT ret.channel FROM amazon_returns ret
      WHERE ret.amazon_order_id = r.amazon_order_id AND ret.seller_sku = r.sku
      ORDER BY ret.return_date LIMIT 1)                AS return_channel
  FROM refunds r
)
SELECT
  m.month,
  m.sku,
  m.amazon_order_id,
  m.refund_amount,
  m.disposition,
  m.return_status,
  CASE
    WHEN m.disposition = 'SELLABLE' AND m.return_status = 'Unit returned to inventory' THEN 'recovered'
    WHEN m.disposition IS NOT NULL AND m.return_channel = 'fba' THEN 'written_off'
    WHEN m.return_channel = 'mfn' THEN 'unknown_grade'
    -- Absence of a return row only means "never came back" INSIDE the window we
    -- actually pulled returns for. Outside it, absence means we never looked.
    -- The first build of this view ignored that and reported 131 no-returns
    -- worth $12,812, when 123 of them simply predated the 60-day pull. Anything
    -- older than our earliest held return is 'no_data' and costs nothing.
    WHEN m.posted_at < (SELECT MIN(return_date) FROM amazon_returns) THEN 'no_data'
    WHEN (SELECT COUNT(*) FROM amazon_returns) = 0 THEN 'no_data'
    WHEN m.age_days > 45 THEN 'no_return'
    ELSE 'pending'
  END                                                  AS outcome,
  COALESCE(sm.cost_cad, ic.cost_cad, 0) * COALESCE(sm.qty_per_unit, 1) AS unit_cost,
  CASE
    -- Only a proven loss costs money here: graded non-sellable, or matured past
    -- the return window with nothing back INSIDE a period we have data for.
    -- recovered / pending / no_data all cost zero, so the view under-reports
    -- rather than inventing write-offs it cannot evidence.
    WHEN m.disposition = 'SELLABLE' AND m.return_status = 'Unit returned to inventory' THEN 0
    WHEN m.disposition IS NOT NULL AND m.return_channel = 'fba'
      THEN COALESCE(sm.cost_cad, ic.cost_cad, 0) * COALESCE(sm.qty_per_unit, 1)
    WHEN m.return_channel = 'mfn'
      THEN COALESCE(sm.cost_cad, ic.cost_cad, 0) * COALESCE(sm.qty_per_unit, 1)
    WHEN m.posted_at < (SELECT MIN(return_date) FROM amazon_returns) THEN 0
    WHEN (SELECT COUNT(*) FROM amazon_returns) = 0 THEN 0
    WHEN m.age_days > 45
      THEN COALESCE(sm.cost_cad, ic.cost_cad, 0) * COALESCE(sm.qty_per_unit, 1)
    ELSE 0
  END                                                  AS writeoff_cost
FROM matched m
LEFT JOIN v_msku_asin ma ON ma.msku = m.sku
LEFT JOIN sku_map_canonical sm ON sm.asin = ma.asin
LEFT JOIN item_costs ic ON ic.sku = m.sku;

-- ── Amazon Ads: per-ASIN break-even (spec §5) ──────────────────────────────
-- Pre-ad profit / revenue over the last 3 full months + the current month,
-- costed rows only (net_profit excludes Cost of Advertising: fee_total is
-- ItemFees:% only). `costed` / `rows_total` = costed sku-months / all, so a
-- partly costed ASIN is visible. The optimizer treats be > 0.35, revenue < 300
-- or costed = 0 as cost_missing (scripts/amazon-ads/economics.js).
DROP VIEW IF EXISTS v_ads_asin_breakeven;
CREATE VIEW v_ads_asin_breakeven AS
SELECT
  asin,
  SUM(CASE WHEN cost_confidence != 'missing' THEN revenue ELSE 0 END)     AS revenue,
  SUM(CASE WHEN cost_confidence != 'missing' THEN net_profit ELSE 0 END)  AS net_profit,
  SUM(CASE WHEN cost_confidence != 'missing' THEN qty_sold ELSE 0 END)    AS qty,
  CASE WHEN SUM(CASE WHEN cost_confidence != 'missing' THEN revenue ELSE 0 END) > 0
       THEN SUM(CASE WHEN cost_confidence != 'missing' THEN net_profit ELSE 0 END)
            / SUM(CASE WHEN cost_confidence != 'missing' THEN revenue ELSE 0 END)
       END                                                                 AS be,
  CASE WHEN SUM(CASE WHEN cost_confidence != 'missing' THEN qty_sold ELSE 0 END) > 0
       THEN SUM(CASE WHEN cost_confidence != 'missing' THEN revenue ELSE 0 END)
            / SUM(CASE WHEN cost_confidence != 'missing' THEN qty_sold ELSE 0 END)
       END                                                                 AS aov,
  SUM(CASE WHEN cost_confidence != 'missing' THEN 1 ELSE 0 END)           AS costed,
  COUNT(*)                                                                 AS rows_total,
  SUM(revenue)                                                             AS revenue_all
FROM v_sku_monthly_pnl
WHERE asin IS NOT NULL
  AND month >= strftime('%Y-%m', date('now', 'start of month', '-3 months'))
GROUP BY asin;
