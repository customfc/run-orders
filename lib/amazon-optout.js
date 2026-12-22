'use strict';
/**
 * Amazon opt-out bounces (2026-12-21). A buyer who has opted out of unsolicited seller messages never gets what we
 * send through the relay: the returns autopilot's prepaid label (Lori 701-2471728-7543442 never saw hers, mailed the
 * box herself and opened an A-to-z) or the Kerdi-Line size question. Amazon tells hello@ within seconds:
 * From auto-communication@amazon.com, "Your message to a buyer could not be delivered", "...because the buyer has
 * chosen to opt out of receiving unsolicited messages from sellers", naming the order. The inbox handler passes each
 * one here:
 *  - every bounce goes in data/amazon-optout.json (its own file: the returns autopilot holds its state for a whole
 *    run, so it reads this instead of anyone writing into it). A label that went out before the bounce is flagged to
 *    Mac on the next autopilot run instead of waiting for the 21-day unused-label flag.
 *  - a Kerdi-Line hold still waiting on the buyer gets `askFailedAt`, so the order ships on the next pass instead of
 *    sitting 24 h for an answer that can't come.
 */
const fs = require('fs');
const path = require('path');

const ORDER_RE = /\b(\d{3}-\d{7}-\d{7})\b/;
const STATE_FILE = path.join(__dirname, '..', 'data', 'amazon-optout.json');

/** The order id if this message is Amazon's opt-out bounce, else null. */
function optOutOrder(msg, text = '') {
  const from = String(msg?.from?.emailAddress?.address || '').toLowerCase();
  if (!/^auto-communication@amazon\.(ca|com)$/.test(from)) return null;
  const subject = String(msg.subject || '');
  const body = `${text || ''} ${msg.bodyPreview || ''}`;
  if (!/could not be delivered/i.test(subject) || !/opt(ed)? out/i.test(body)) return null;
  return (subject.match(ORDER_RE) || body.match(ORDER_RE) || [])[1] || null;
}

function loadState(file = STATE_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { orders: {} }; }
}

function saveState(s, file = STATE_FILE) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  fs.renameSync(tmp, file);
}

/** Latest bounce time on file for an order, or null. */
function bouncedAt(order, file = STATE_FILE) {
  return loadState(file).orders?.[order]?.lastAt || null;
}

/**
 * Record a bounce for `order` at `atIso`. Returns what it changed: any of 'recorded', 'kerdi'.
 * Only a question asked before the bounce can have bounced, so a later one is left alone.
 */
function noteOptOut(order, atIso, { file = STATE_FILE, kerdiFile, live = true } = {}) {
  const at = atIso || new Date().toISOString();
  const changed = [];

  const s = loadState(file);
  s.orders ||= {};
  const o = s.orders[order];
  if (!o || o.lastAt < at) {
    changed.push('recorded');
    if (live) {
      s.orders[order] = { firstAt: o?.firstAt || at, lastAt: at, count: (o?.count || 0) + 1 };
      saveState(s, file);
    }
  }

  const kc = require('./kerdi-check');
  const kFile = kerdiFile || kc.STATE_FILE;
  const ks = kc.loadState(kFile);
  const k = ks.orders?.[order];
  if (k && k.askedAt && k.askedAt <= at && !k.releasedAt && !k.replyAt && !k.askFailedAt) {
    changed.push('kerdi');
    if (live) {
      k.askFailedAt = at;
      k.error = 'buyer opted out of seller messages';
      kc.saveState(ks, kFile);
    }
  }
  return changed;
}

module.exports = { optOutOrder, noteOptOut, bouncedAt, loadState, STATE_FILE };
