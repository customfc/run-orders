# Amazon buyer messages

`lib/amazon-inbox.js` (parsing, policy, state `data/amazon-inbox.json`), `scripts/ops/amazon-inbox.js` (Graph mailbox,
SP-API, ShipStation, Claude), scheduled from `server.js` every 30 min, 06:00-20:30 BC.

**Why (2026-10-07):** Amazon buyer messages land in hello@yourfloors.ca. The YourFloors CS agent that read them was
switched off on 10-02 (Prosol confirmations buried it), so four buyer messages went past Amazon's 24 h response window
and the account averaged 69.9 h. This reads Amazon mail only, so supplier traffic can't bury it.

## What it does with each new Amazon message

1. Ignores anything that isn't from `@marketplace.amazon.ca` (buyer and Amazon CS threads) or an A-to-z notice.
2. Skips threads hello@ already replied to. A "thanks" message is NOT skipped: Amazon still counts it against the 24 h
   response clock, so it gets a one-line acknowledgement (carded, or sent on its own with `AMAZON_INBOX_AUTOSEND_THANKS=1`).
   A thank-you that also flags something (Dong 2026-10-08: "please update the postal code") is carded, not auto-sent.
   Drafts never open "Hi there": with no name in the relay subject the greeting is a bare "Hi,".
3. Gathers the order's facts: Amazon status, items and cancel requests, every ShipStation shipment (split children
   too) with live tracking, refunds and A-to-z money, and what the returns autopilot did.
4. Opus drafts the reply from those facts only (French for French buyers), following the email rules: plain text, no
   em dashes, no phone, no links, no supplier names, never asks for feedback, apologises only for our own mistakes,
   promises a refund/replacement/label only when it already happened (otherwise it flags "needs your OK").
   Photos and PDFs the buyer attached go to Opus with the message (`lib/buyer-attachments.js`: up to 5 files, iPhone
   HEIC and big photos converted with `sips`). The card and the Send page get an "Attached:" line saying what they show,
   e.g. the receipt total. A file that won't open is named there and the message is still carded. A message with a file
   is never auto-sent. The files are not stored; `data/amazon-inbox.json` keeps names only. Why: Lori
   701-2471728-7543442 (2026-12-29) attached her $23.45 postage receipt and the draft asked her for it.
5. Mac gets one email per run: what the buyer wrote, the facts, the draft and a Send link. The link opens the draft in
   an editable box; Send replies in the Amazon thread from hello@. **Send only sends the email; it never refunds.** A
   card whose action is a refund reads "Do this first, Send does not do it".
   Before sending, a reply that tells the buyer they were refunded is checked against the order: Amazon's finance
   records or a refund-script submission in `data/audit.jsonl` must show a refund (a new one, if the card asked for
   one). On a card whose action is a refund, "your refund is on its way" is checked the same way. If not, nothing is sent and the page says "Not sent: no refund yet". A Seller Central refund can take a day to
   reach Amazon's records, so the page has a "The refund is done" box that skips the check (`--refund-done` on the
   CLI). Why: 702-4021580-3477824 (2026-10-09) was told "We have issued a full refund" and none existed for 41 h.
   Answering in Seller Central instead closes the card on the next pass (`lib/seller-central-replies.js`): Amazon
   emails hello@ a copy of each reply ("Your e-mail to <name>"). The entry becomes `sent` with
   `sentVia: "seller_central"` and the Send link says so. A message Mac starts from an order page and Amazon's own
   "refund has been approved" note don't count. A-to-z claims, Amazon customer-service threads and Kerdi-Line holds
   stay open, since a reply to the buyer doesn't settle them.
6. A carded message still unanswered after 18 h is listed once more ("still unanswered").
7. A-to-z notices are carded with the facts and "answer in Seller Central".
8. An Amazon customer-service message asking us to take a shipped item back (the draft's `return_request`, only
   when "This is Amazon's Customer Service team" is in the mail) on an order the returns autopilot hasn't seen goes
   to the autopilot first (`data/returns-cs-requests.json`, docs/RETURNS.md). The message waits as
   `waiting_returns` with no card; the server runs the autopilot right after that inbox pass. On a later pass, once
   the autopilot has acted, the reply is drafted from what it did (refunded, label emailed, or held) and carded as
   usual. If it hasn't acted after 6 h the card goes to Mac anyway, saying so. Why: Rick 701-3219418-6121847
   (2026-11-13) had no return in Seller Central, the autopilot never saw it, and the card sat past Amazon's 48 h.
   Buyers writing directly about a return are carded as before.

## Switches

- `AMAZON_INBOX_LIVE=1`: record state and email Mac the cards. Without it the server does nothing.
- `AMAZON_INBOX_AUTOSEND=1`: send "where is my order" answers automatically when every shipment has a carrier scan and
  no item has a cancel request. Off until Mac gives that standing OK.
- `AMAZON_INBOX_START` (ISO time): ignore messages received before it, so going live doesn't card old threads that were
  answered in Seller Central.
- Send links are signed with `RETURNS_APPROVE_SECRET` / `SKU_RESOLVER_SECRET`. `YF_CS_DIR` points at the yourfloors-cs
  checkout whose Graph login reads hello@.

## By hand

```sh
node scripts/ops/amazon-inbox.js           # dry run: drafts for every unanswered Amazon message, sends nothing
node scripts/ops/amazon-inbox.js --state
node --test lib/amazon-inbox.test.js
```
