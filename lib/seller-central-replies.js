/**
 * Replies Mac writes in Seller Central, read from the copy Amazon emails hello@ ("Your e-mail to Lori",
 * donotreply@amazon.com), so the inbox card for that message closes by itself.
 *
 * Why: Lori 701-2471728-7543442 (2026-12-30). Mac answered her in Seller Central; the card stayed open, with a
 * reminder due and a live Send link to an out-of-date draft, because only hello@'s Sent folder was checked.
 *
 * Checked on every copy from 2026-10-07 to 12-30 (16): replies sent from hello@ never produce one (96 sends, none).
 * The copy names the order and the buyer, not the thread, so it answers what that buyer had written on that order by then.
 */
const ORDER_RE = /\b(\d{3}-\d{7}-\d{7})\b/;

/** { orderId, at, text } for a reply Mac typed to a buyer; null for any other mail and for the two templates below. */
function parseCopy(msg, body) {
  const from = String(msg.from?.emailAddress?.address || '').toLowerCase();
  if (!/^donotreply@amazon\.(com|ca)$/.test(from) || !/^Your e-?mail to /i.test(String(msg.subject || ''))) return null;
  const m = String(body || '').match(/^([\s\S]*?)-{3,}\s*Begin message\s*-{3,}\s*([\s\S]*?)\s*-{3,}\s*End message\s*-{3,}/i);
  if (!m) return null;
  const orderId = (m[1].match(ORDER_RE) || [])[1]; // the header's order, not one mentioned in the message
  const text = m[2].trim();
  if (!orderId || !text || !msg.receivedDateTime) return null;
  // "Contact buyer" from an order page: a message we started, not an answer (Vitaliy 701-3899120-0870652, 2026-11-18).
  if (/has a message for you\.\s*-{3,}\s*Message from seller/i.test(text)) return null;
  // Amazon's own note when a refund is issued, signed Amazon.ca (Jennifer 702-7294188-7449024, 2026-11-02).
  if (/Your recent request for a refund has been approved[\s\S]*Regards,\s*Amazon\.ca/i.test(text)) return null;
  return { orderId, at: msg.receivedDateTime, text };
}

/** The first Seller Central reply to this order after the buyer's message, or null. */
function replyAfter(copies, orderId, receivedAt) {
  if (!orderId || !receivedAt) return null;
  return (copies || []).filter((c) => c.orderId === orderId && new Date(c.at) > new Date(receivedAt))
    .sort((a, b) => new Date(a.at) - new Date(b.at))[0] || null;
}

const AMAZON_CS_RE = /This is Amazon.?s Customer Service team/i;

/**
 * Whether a Seller Central reply to the buyer settles this card. Not for A-to-z claims (answered on the claim page),
 * Amazon customer service (someone else is waiting) or a Kerdi-Line hold (Send is what releases the order to ship).
 */
const closable = (e) => e.status === 'carded' && e.source === 'buyer' && !e.kerdiHold && e.category !== 'amazon_cs' && !AMAZON_CS_RE.test(e.said || '');

/** The fields that record it. The draft that never went out is kept as draftReply. */
const closedFields = (e, copy) => ({ status: 'sent', sentAt: copy.at, sentVia: 'seller_central', ...(e.reply ? { draftReply: e.reply } : {}), reply: copy.text });

module.exports = { parseCopy, replyAfter, closable, closedFields };
