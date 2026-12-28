/**
 * Every branch or vendor email carries our PO number. "PO: N/A" is only for our
 * own stock (Sechelt). Mac 2026-12-28, after Concord got two orders marked N/A
 * and asked which PO to use.
 *
 * Why they went out blank: an Amazon PO waits for Amazon's tax data (01f6af5),
 * which lands an hour or more after the label, and POs were only retried when a
 * later pass had a new label to stage. So: look the PO up in Automayt, retry the
 * PO phase before and after the email tick, and hold the email until it exists.
 */

/** Does an email to this location need a PO? Prosol branches and drop-ship vendors do; Sechelt doesn't. */
function needsPo(loc) {
  return !!loc && (loc.non_prosol !== true || loc.drop_ship === true);
}

/** Tracking number -> { poNumber, poId } for POs already in Automayt. Throws when Automayt can't be asked. */
async function lookupPos(trackings, { check = (t) => require('./automayt-erp').checkTracking(t) } = {}) {
  const codes = [...new Set((trackings || []).filter(Boolean).map(String))];
  const out = {};
  if (!codes.length) return out;
  for (const [trk, matches] of await check(codes)) {
    const po = (matches || []).find((m) => m && m.number && !/^cancel/i.test(String(m.status || '')));
    if (po) out[trk] = { poNumber: po.number, poId: po.id || null };
  }
  return out;
}

/** Order ids whose email was held for a PO today and still hasn't gone out. */
function heldForPo(state) {
  const email = (state && state.phases && state.phases.email) || {};
  return Object.keys(email.waitingForPo || {}).filter((id) => !(email.byOrder || {})[id]);
}

/** Amazon boxes still waiting for a PO (lib/amazon-tax-queue.js). 0 when the queue isn't in use. */
function pendingPoBoxes({ enabled = () => require('./automayt-erp').amazonLineTaxEnabled(), open = () => require('./amazon-tax-queue').openAmazonTaxQueue() } = {}) {
  if (!enabled()) return 0;
  const q = open();
  try { return q.pending('fbm').length; } finally { q.close(); }
}

module.exports = { needsPo, lookupPos, heldForPo, pendingPoBoxes };
