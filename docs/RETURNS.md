# Amazon.ca returns autopilot

`lib/amazon-returns-autopilot.js` (policy + state), `lib/amazon-returns-io.js` (Amazon, ShipStation, email),
`lib/amazon-return-sf.js` (Salesforce RMAs). Runs from `server.js` every 2 hours, 06:40-16:40 BC.

**Why (2026-10-07):** the last three seller ratings were 1 star, all Aqua Mix, all about returns. Amazon.ca gives
merchant-fulfilled buyers an *unpaid* label (`Label type: AmazonUnPaidLabel` on every row of the returns report,
even when `Label to be paid by: Seller`), so buyers paid $21-$25 to mail back a $50-$100 bottle and then waited on us.

## What happens to each open return

| Return | Action |
|---|---|
| Refund at or under **$60**, or a consumable (sealer, cleaner, grout, silicone...) at or under **$150** | Refund now, email the buyer to keep it |
| Buyer already shipped it on Amazon's label | Refund now |
| Anything else | Purolator return label to the branch that shipped it, emailed to the buyer as a PDF; Kaitlyn gets a heads-up; refund on Purolator's first scan, a Staples or depot drop-off included (on delivery above **$300**) |
| Label quote is **35%** or more of the refund | Refund without return instead |
| Label return requested more than **14 days** ago (`RETURNS_STALE_LABEL_DAYS`) | Held: they may have mailed it already; Mac's tap sends the label |
| A-to-Z claim, unauthorised purchase, refund over **$600**, label over **$30**, past **$1,000** of auto refunds today, no branch/address | Held: Mac gets one email with a one-tap approve link (or "handle in Seller Central" when a tap can't settle it) |

All thresholds are env vars (`RETURNS_RETURNLESS_MAX`, `RETURNS_CONSUMABLE_MAX`, `RETURNS_AUTO_REFUND_MAX`,
`RETURNS_DAILY_REFUND_CAP`, `RETURNS_LABEL_MAX`, `RETURNS_LABEL_SHARE_MAX`, `RETURNS_DELIVERED_REFUND_ABOVE`,
`RETURNS_WINDOW_DAYS`, `RETURNS_MAX_REFUNDS_PER_RUN`, `RETURNS_UNUSED_LABEL_DAYS`).

Two lines of one order are refunded together in one feed. A refund that does not confirm is held for Seller Central
and never retried; `scripts/ops/issue-refund.js` keeps its per-order lock in `data/refund-attempts/`.

**Requests that only came through Amazon customer service.** Amazon CS sometimes writes "Return requested: No ...
Send free shipping prepaid return label ... process the full refund" (Rick, 701-3219418-6121847, 2026-11-13). There
is no return in Seller Central, so the returns report has no row. The inbox handler records the request in
`data/returns-cs-requests.json` (`lib/returns-cs-requests.js`) and the server runs the autopilot straight away. The
order's shipped lines (SP-API order items, quantity shipped) stand in for report rows, reason `AMAZON-CS-REQUEST`,
request date = the CS message, and the same policy decides: refund without return, prepaid label, or hold. Orders
with a report row, nothing shipped, or a request older than the window are skipped. The entry carries
`source: amazon_cs`, and the refund evidence says no return request existed.

## Switches

- `RETURNS_AUTOPILOT_LIVE=1`: refunds, labels, buyer and Prosol emails, Mac's email. Without it the server runs in
  SHADOW and writes what it would do to `data/returns-autopilot-shadow.json`; nothing is sent or spent.
- `RETURNS_SF_LIVE=1`: create the Salesforce RMAs. Without it they are only planned.
- Approve links are signed with `RETURNS_APPROVE_SECRET` (falls back to `SKU_RESOLVER_SECRET`).

## Money and messages

- **Refunds** go only through `scripts/ops/issue-refund.js` `run()`: item-level, `CustomerReturn`, the amount
  pinned to the preview, evidence naming this policy. Run on the Mini only (its `data/audit.jsonl` is the duplicate guard).
- **Labels**: ShipStation V2 `POST /v2/labels`, `is_return_label`, ship_from = customer, ship_to = branch, weight
  only (never dimensions). Re-rated at purchase; voided if the charge comes in well over the quote. A quote may
  carry `packagesLb` (one weight per box): one 64 lb box costs $83.01 with Purolator's heavy-piece surcharge, the
  same order as its two outbound boxes $42.69 (702-3245580-4010613). The automatic quote is still one box.
- **Label cost off the refund** (Mac 2026-10-23, change-of-mind returns): an entry with `deductCents` gets the
  label with an email that states the deduction and the net refund. On arrival it is held "refund $net in Seller
  Central", because issue-refund only refunds whole items; it never auto-refunds and approve links refuse it.
- **Buyer emails** go to the Amazon relay address on the ShipStation order, From "CustomFlooring" (the Amazon.ca
  store name) via hello@yourfloors.ca, reply-to hello@. Amazon only relays from approved senders: if hello@ is not on
  Seller Central's messaging permissions list, the first one bounces.
- **Prosol heads-up** (Mac 2026-10-07, "prosol should know"): one email to Kaitlyn per label going to a Prosol branch,
  cc Mac: item, PO, Amazon ref, return tracking, "please receive and credit". No customer address.
- **Prosol arrived note** (Mac 2026-11-02: "follow up in the heads up email thread with hey this has now arrived,
  please process refund"): when a return label to a Prosol branch shows delivered, Kaitlyn (cc Mac) gets a reply in
  the heads-up's own thread (`Re: Return coming in - <branch>`, In-Reply-To the heads-up): "This return has now
  arrived at <branch>, delivered <date>. Please process the refund for PO-x", Amazon ref, every box's tracking.
  The heads-up's Message-ID is kept on the label since 2026-11-02; older ones are found in hello@'s Sent Items
  (`scripts/ops/find-heads-up.js`, Graph via yourfloors-cs, child process). No heads-up found = a standalone
  "Return arrived" email that also lists the items. Every label is watched, whatever the refund stage, for up to
  45 days (`RETURNS_DELIVERY_WATCH_DAYS`); a delivery older than 3 days (`RETURNS_BRANCH_DELIVERED_MAX_AGE_DAYS`)
  is marked, never announced late. Sends only with `RETURNS_BRANCH_DELIVERED_EMAIL=1`; without it the delivery
  date is still recorded. Preview without sending: `branchDeliveredEmail(ret, entry)` in `lib/amazon-returns-io.js`.
- **Closing a Seller Central refund**: a `deductCents` return held for Mac's Seller Central refund checks Amazon's
  finances every run (`refundPosted`: RefundEventList charges, matched to the cent on two known refunds). Once the
  refund shows (posting lags about a day) it closes: Salesforce/Automayt step, stage done, and Mac's run email says
  "closed: your $X Seller Central refund shows in Amazon" (flagged if X is not the expected net). Delivered and still
  not refunded after 2 days (`RETURNS_DEDUCT_NUDGE_DAYS`): Mac gets the held line once more.
- **Buyer-paid return postage** (Mac 2026-12-21): a buyer who ships the return themselves (ignored or never got our
  label, e.g. opted out of seller messages) gets their postage refunded up to $27 per order, Amazon's cap on
  return-shipping refunds. Unreadable receipt = refund the $27. issue-refund refuses a dollar-only refund on an
  already-refunded order, so it is done in Seller Central (Refund Order, return shipping). The label email and the
  inbox drafter both state the $27 limit.
- **Mac** gets one email per run, only when something was done, needs him, or failed.

## Salesforce

Same records Lynnae builds by hand:
1. Case, Return Type **From Customer**, account Amazon.ca, the order's period SO, From Location Amazon Fulfillment,
   one RMA line per item against its SO line (qty in Salesforce units, so area items scale).
2. Label returns to Prosol also get a Case, Return Type **To Vendor**, account Prosol, the original PO, linked through
   `mm_Customer_RMA__c`, RMA lines on the PO lines. Prosol's credit matches against this.

Both are created New with nothing received. RMAs have no invocable receive action, and writing the received quantity
directly skips the Movement Journal (the 2026-05 PO receipt trap), so the Receive click stays in Salesforce.

## By hand

```sh
node scripts/ops/returns-autopilot.js            # SHADOW dry run
node scripts/ops/returns-autopilot.js --sf       # + the Salesforce records each would get
node scripts/ops/returns-autopilot.js --state    # what the live autopilot has done
node scripts/ops/returns-autopilot.js --approve=702-1234567-1234567
node --test lib/amazon-returns-autopilot.test.js
```

`scripts/ops/returns-triage.js` and `returns-label.js` (2026-08) are the older read-only triage and a label
buyer that never ran live; the autopilot replaces both.

# Shopify return requests

`lib/shopify-returns.js`, CLI `scripts/ops/shopify-returns.js`, every 30 min from `server.js` (:22 and :52).

**Why (2026-12-11):** #1481-R1, a $28.81 Mapei Grout Refresh, sat REQUESTED from 12-02 to 12-11. A customer's
self-serve return request never emails hello@, so the ticket desk, order-autocancel (desk emails only, #1462) and
counter-returns (starts at an APPROVED return) never saw it.

Each REQUESTED return gets the Amazon policy above, as is (`policy`, `decide`, `CONSUMABLE`, the same `RETURNS_*`
env thresholds), on the refund Shopify shows the customer: tax-in paid price less Shopify's restocking fee
(#1481: $28.81 + $4.03 HST - $2.89 = $29.95).

| Request | Action |
|---|---|
| No carrier scan yet (order-autocancel's own test: every fulfillment is a label we bought, label-only events) and the request covers the whole order | Decline the request (no Shopify email, as #1462), `scripts/ops/order-autocancel.js --commit` with all its limits, one email "we caught it, cancelled, refunded $X" |
| Same, but order-autocancel holds, or the request covers part of the order | Held |
| Returnless per the policy (at or under $60, consumable at or under $150) | `returnApproveRequest`, `returnRefund` for exactly Shopify's `suggestedRefund` (held if it differs from the request's figure by over 2 cents, or has more than one payment), `returnClose`, one email from hello@ "no need to send it back" |
| Worth getting back | Approve + the #1476 mail-back email ("CFC RETURNS #n / c/o Prosol <branch> / <street>") to the branch ShipStation's warehouseId says shipped it; counter-returns' `findMailBack` reads that email and runs the rest (heads-up, tracking, "has it arrived?", refund, close) |
| Damage / defect / wrong item / not as described (reason or note), a refund on the order since the request, a dispute, cancelled order, over the $600 auto cap or the $1,000 daily cap, request older than 14 days (policy's stale rule), a counter or other pickup, not shipped from a Prosol branch, can't tell whether it moved, any error | Held: one email to Mac per return per reason with the next step |
| Not REQUESTED any more, or the items already refunded | Skipped |

Safety net: anything still REQUESTED after 24 h (`SHOPIFY_RETURNS_STALE_HOURS`) is listed to Mac, once a day each.

Customer emails go from hello@ through the yourfloors-cs Graph login in a child process
(`CS_GRAPH_STATE=data/graph-state-desk.json`, `sendReply`), plain text, signed "Thanks, Mac"; Mac's go through `emailer`.
Every write is journalled in `data/shopify-returns.json` (`pending` before, `done` after). A step found pending on a
later run is checked against Shopify (approve, decline, close, refund: a refund on the order since the attempt counts as
done); a customer email or order-autocancel run that can't be proved stops the return for Mac and is never retried.

- `SHOPIFY_RETURNS_LIVE=1`: approve, decline, refund, close, cancel, emails. Without it SHADOW: the plan, with each
  email's text, is written to the state file and nothing is sent or changed.

```sh
node scripts/ops/shopify-returns.js                              # SHADOW pass (state only)
node scripts/ops/shopify-returns.js --dry                        # same, no state written
node scripts/ops/shopify-returns.js --order=1481 --as-requested  # dry harness: decide it as on the day it was requested
node scripts/ops/shopify-returns.js --state
node --test lib/shopify-returns.test.js
```
