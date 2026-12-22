/**
 * FBA vendor replies: Prosol and Treeco answers to our FBA restock PO emails.
 *
 * Since 2026-04-23 nothing read these (lib/imap-watcher.js died on BasicAuthBlocked, lib/mail-watcher.js was never
 * authorized), so PO-17754's box sizes sat in hello@ from Dec 11 to Dec 21. This reads every @prosol.ca and
 * @treeco.ca message in hello@ (all folders) since the last pass:
 *   rules   the daily "Order - <Branch> (<CODE>)" threads are skipped, because lib/branch-replies.js reads those live,
 *           unless the reply names an open FBA PO. Everything else goes to Opus.
 *   Opus    needs action or not, the kind, a one-line summary and action, and any cartons as numbers. A code guard
 *           (carton numbers, stock words, a question to us) never lets a reply pass as no-action.
 *   action  a Telegram ATTN to Mac. Cartons for a PO line awaiting dims are also staged as a builder spec for
 *           scripts/fba/fba-inbound-build.js: data/fba/inbound-po<N>.json when complete, inbound-po<N>.draft.json
 *           when something is missing (a weight, an unmatched SKU, units that don't add up to the PO line).
 *           An existing spec is never overwritten.
 * It never emails a vendor, never touches Amazon and never changes the PO tracker (data/fba/po-drafts/current.json):
 * building the shipment and sending labels stay Mac's go.
 *
 * Mail, Claude, Telegram and files are injected (scripts/ops/vendor-replies.js wires the real ones).
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const br = require('./branch-replies');

const ROOT = path.join(__dirname, '..');
const DEFAULT_STATE = path.join(ROOT, 'data', 'vendor-replies-state.json');
const FBA_DIR = path.join(ROOT, 'data', 'fba');
const KINDS = ['carton_dims', 'ready', 'shortage', 'question', 'picked_up', 'ack', 'routing', 'other'];
const KIND_LABEL = {
  carton_dims: 'box sizes', ready: 'ready', shortage: 'shortage', question: 'question',
  picked_up: 'picked up', ack: 'ack', routing: 'routing', other: 'reply',
};
const OPEN_STATES = ['awaiting-dims', 'awaiting-labels-ack', 'awaiting-pickup'];
const STATE_MEANING = {
  'awaiting-dims': 'we are waiting for their box sizes',
  'awaiting-labels-ack': 'we sent them the labels, waiting for them to ship',
  'awaiting-pickup': 'waiting for the carrier pickup',
};
const VENDOR_DOMAINS = { 'prosol.ca': 'prosol', 'treeco.ca': 'treeco' };
const BOX_MAX_IN = 25; // Amazon's standard box limit per side
const BOX_MAX_LB = 50; // Amazon's box weight limit
const MAX_ATTEMPTS = 3;
const OVERLAP_MS = 15 * 60 * 1000;
const KEEP_DAYS = 45;

// ── Parsing ─────────────────────────────────────────────────────────────────

const fromAddr = (msg) => String(msg?.from?.emailAddress?.address || '').toLowerCase();
const vendorOf = (addr) => VENDOR_DOMAINS[String(addr || '').toLowerCase().split('@')[1] || ''] || null;
const poNum = (s) => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const linePo = (l) => l.sfPoNumber || l.automaytPoNumber || null;

/** PO numbers a text names, without leading zeros: "PO-018580", "PO - 17888", "PO; PO-01774", "PO#17497". */
function poRefs(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/\bP\.?O\.?\s*[-#:;]?\s*(?:PO\s*-?\s*)?(\d{4,6})\b/gi)) out.add(poNum(m[1]));
  return [...out];
}

/** The send date our FBA PO subject carries: "Re: FBA Replenishment PO — 2026-11-09 — need carton dims + ETA". */
function subjectSendDate(subject) {
  const m = String(subject || '').match(/\bFBA\b.*?Replenishment PO\b.*?(\d{4}-\d{2}-\d{2})/i);
  return m ? m[1] : null;
}

const bcDate = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Vancouver' });
const sentDates = (l) => (l.sentAt ? [String(l.sentAt).slice(0, 10), bcDate(l.sentAt)] : []);

/** Prosol branch code whose contact_email is this sender (order.vaughan@prosol.ca -> WCON), else null. */
function branchOf(addr, locations = []) {
  const a = String(addr || '').toLowerCase();
  const hit = locations.find((l) => [].concat(l.contact_email || []).some((e) => String(e).toLowerCase() === a));
  return hit ? hit.code : null;
}

/**
 * Rules pass: 'classify' or 'order-thread' (a daily "Order - <Branch>" thread that names no open FBA PO, which
 * lib/branch-replies.js reads). Callers pass vendor mail only.
 */
function route(msg, text, openLines) {
  if (!br.parseSubject(msg.subject)) return 'classify';
  const open = new Set(openLines.map((l) => poNum(linePo(l))).filter(Boolean));
  return poRefs(`${msg.subject}\n${text}`).some((r) => open.has(r)) ? 'classify' : 'order-thread';
}

/** Open FBA PO lines the message is about: the POs it names, else the PO email its subject dates (narrowed to the sender's branch). */
function matchLines(msg, text, lines, locations = []) {
  const vendor = vendorOf(fromAddr(msg));
  const open = lines.filter((l) => OPEN_STATES.includes(l.state) && (!vendor || l.vendor === vendor));
  const refs = poRefs(`${msg.subject}\n${text}`);
  const byPo = open.filter((l) => refs.includes(poNum(linePo(l))));
  if (byPo.length) return { lines: byPo, how: 'po number' };
  const d = subjectSendDate(msg.subject);
  if (!d) return { lines: [], how: null };
  let byDate = open.filter((l) => sentDates(l).includes(d));
  const code = branchOf(fromAddr(msg), locations);
  if (code && byDate.some((l) => l.prosolBranch === code)) byDate = byDate.filter((l) => l.prosolBranch === code);
  return byDate.length ? { lines: byDate, how: 'subject date' } : { lines: [], how: null };
}

// ── Opus ────────────────────────────────────────────────────────────────────

const CLASSIFY_SYSTEM = `You read emails to YourFloors (Mac) from our suppliers: Prosol (a flooring and tile distributor with branches across Canada; Kaitlyn at head office plus branch order inboxes) and Treeco (Bona distributor). We email them purchase orders to restock Amazon FBA. They pick and pack the units and reply with the carton (box) count, sizes and weights and when it is ready. We then buy Amazon partnered UPS labels, email the labels back, and book a UPS pickup at their branch. Prosol staff also relay our emails to branches.
You get the new text of one email (quoted history removed) and the open FBA PO lines it may be about.

Decide:
- needs_action: true when Mac has to do or answer something. Box sizes or a request for labels always need action (we must build the shipment and send labels).
- kind:
  carton_dims: gives box count, sizes and/or weights, or asks for a label for a box of a stated size.
  ready: packed or ready to ship, no box sizes. Needs action only if they ask us for something (labels, waybills, a pickup).
  shortage: cannot fill some of the order: short, out of stock, backordered, discontinued, substitution. Needs action.
  question: asks us to decide or answer. Needs action.
  picked_up: the carrier picked it up or it is in transit. No action.
  ack: needs nothing from us: "ok will do", "thanks", "they are ready to go" after we already sent labels, an order confirmation attached with nothing asked.
  routing: Prosol staff relaying to a branch ("@Order Kingston please see the waybill attached and have order #7123456 ready for pick up"). No action.
  other: anything else; needs_action when it plausibly needs Mac.
  Signature lines like "Please advise that orders for next day delivery must be submitted by 2:00 PM" or "Have you checked out our new online web shop?" are not questions.
  "CUSTOMER PICKUP (will call)" threads are a customer's order waiting at a Prosol branch counter: a reply that it is ready (or good) for pickup needs action, because Mac marks it ready so the customer is told; "picked up" does not.
  "Still at <Branch>? 1 parcel with no Purolator scan" threads are our question about a parcel the carrier never scanned: their answer needs action unless it plainly says the parcel left with the carrier.
- cartons: one entry per group of identical boxes. sku as written in the email (null when the email names none), boxes = how many boxes in the group, units_per_box (null if not stated), l, w, h in inches, lb per box in pounds. Convert cm to inches and kg to pounds. When a weight is a total for several boxes, divide it per box. Use null for anything not stated. Never guess a number.
- action: one short line telling Mac what to do ("Build the Amazon shipment for PO-018580 and send Concord one UPS label"); empty when no action.
- eta: when they say it will be ready or ship, as written; null if not stated.`;

const CLASSIFY_TOOL = {
  name: 'submit_reading',
  description: 'Submit what the email says and whether Mac must act.',
  input_schema: {
    type: 'object',
    properties: {
      needs_action: { type: 'boolean' },
      kind: { type: 'string', enum: KINDS },
      summary: { type: 'string', description: 'One short line: what they said.' },
      action: { type: 'string', description: 'What Mac should do, one line. Empty if nothing.' },
      eta: { type: ['string', 'null'] },
      cartons: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            sku: { type: ['string', 'null'] },
            boxes: { type: ['integer', 'null'] },
            units_per_box: { type: ['integer', 'null'] },
            l: { type: ['number', 'null'] },
            w: { type: ['number', 'null'] },
            h: { type: ['number', 'null'] },
            lb: { type: ['number', 'null'] },
          },
          required: ['sku', 'boxes', 'units_per_box', 'l', 'w', 'h', 'lb'],
        },
      },
    },
    required: ['needs_action', 'kind', 'summary', 'action', 'eta', 'cartons'],
  },
};

function linesText(lines) {
  if (!lines.length) return '(none matched)';
  return lines.map((l) => `- ${linePo(l) || 'PO ?'}: ${l.qty} x ${l.sku}${l.prosolStock?.prosolSku ? ` (Prosol code ${l.prosolStock.prosolSku})` : ''} ${l.product || ''}, ${STATE_MEANING[l.state] || l.state}`).join('\n');
}

const pos = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const posInt = (v) => (Number.isInteger(v) && v > 0 ? v : null);

function cleanReading(i) {
  const cartons = (Array.isArray(i.cartons) ? i.cartons : []).map((c) => ({
    sku: c && c.sku ? String(c.sku).trim() : null,
    boxes: posInt(c?.boxes) || 1,
    unitsPerBox: posInt(c?.units_per_box),
    l: pos(c?.l), w: pos(c?.w), h: pos(c?.h), lb: pos(c?.lb),
  })).filter((c) => c.l || c.w || c.h || c.lb || c.unitsPerBox);
  return {
    needsAction: i.needs_action === true,
    kind: KINDS.includes(i.kind) ? i.kind : 'other',
    summary: String(i.summary || '').slice(0, 300),
    action: String(i.action || '').slice(0, 300),
    eta: i.eta ? String(i.eta).slice(0, 100) : null,
    cartons,
  };
}

async function classifyWithClaude({ text, from, subject, lines, branch }, { client } = {}) {
  const i = await br.askTool(br.anthropic(client), {
    system: CLASSIFY_SYSTEM,
    tool: CLASSIFY_TOOL,
    effort: 'medium',
    user: `From: ${from}${branch ? ` (Prosol ${branch} branch)` : ''}\nSubject: ${subject}\n\nOpen FBA PO lines this may be about:\n${linesText(lines)}\n\nNew text of the email:\n${text || '(empty)'}`,
  });
  return cleanReading(i);
}

// Signature lines the question guard would read as a question to us (Prosol Calgary's web-shop footer).
const SIGNATURE_NOISE = /Have you checked out our new online web shop\?/gi;

/** Opus's reading after the code guard: carton numbers, stock words or a question to us always need action. */
function applyGuard(reading, text) {
  if (reading.needsAction) return { ...reading, guarded: null };
  const g = br.guardHits(String(text || '').replace(SIGNATURE_NOISE, ''));
  const why = reading.cartons.length ? 'carton numbers' : g.stock ? 'stock words' : g.ask ? 'a question to us' : null;
  return why ? { ...reading, needsAction: true, guarded: why } : { ...reading, guarded: null };
}

// ── Builder spec ────────────────────────────────────────────────────────────

const lineCodes = (l) => [l.sku, String(l.sku || '').replace(/-FBA$/i, ''), l.prosolStock?.prosolSku].filter(Boolean).map(norm);

/** The one PO line a vendor's code names ("C030882-01" -> C030882-01-FBA, "DHERT105/BW" -> DHERT105BW-FBA), else null. */
function lineFor(code, lines) {
  const c = norm(code);
  if (!c) return null;
  const exact = lines.filter((l) => lineCodes(l).includes(c));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1 || c.length < 5) return null;
  const loose = lines.filter((l) => lineCodes(l).some((x) => x.startsWith(c) || c.startsWith(x)));
  return loose.length === 1 ? loose[0] : null;
}

/**
 * Turn Opus's cartons into a fba-inbound-build.js spec for one PO.
 * -> { spec, missing[], warnings[] }; missing means the spec can't be built as is (it gets staged as a draft).
 */
function buildSpec({ po, lines, cartons, vendor, from, at, summary, sources = {} }) {
  const missing = [];
  const warnings = [];
  const boxes = [];
  const lineOf = (c) => (c.sku ? lineFor(c.sku, lines) : lines.length === 1 ? lines[0] : null);
  for (const c of cartons) {
    const line = lineOf(c);
    if (!line) { missing.push(c.sku ? `${c.sku} is not a line on ${po}` : `a box group names no SKU and ${po} has ${lines.length} lines`); continue; }
    let units = c.unitsPerBox;
    if (!units) {
      const groups = cartons.filter((x) => lineOf(x) === line);
      if (groups.length === 1 && line.qty % c.boxes === 0) units = line.qty / c.boxes;
      else missing.push(`units per box for ${line.sku}`);
    }
    if (!(c.l && c.w && c.h)) missing.push(`box size for ${line.sku}`);
    if (!c.lb) missing.push(`weight for ${line.sku}`);
    if ([c.l, c.w, c.h].some((v) => v > BOX_MAX_IN)) warnings.push(`${line.sku} box side over ${BOX_MAX_IN} in (Amazon's standard box limit)`);
    if (c.lb > BOX_MAX_LB) warnings.push(`${line.sku} box over ${BOX_MAX_LB} lb (Amazon's box limit)`);
    for (let k = 0; k < c.boxes; k++) boxes.push({ msku: line.sku, quantity: units || null, l: c.l, w: c.w, h: c.h, lb: c.lb });
  }
  for (const l of lines) {
    const mine = boxes.filter((b) => b.msku === l.sku);
    if (!mine.length) { missing.push(`no boxes for ${l.sku} (${l.qty} on the PO)`); continue; }
    if (mine.every((b) => b.quantity)) {
      const sum = mine.reduce((s, b) => s + b.quantity, 0);
      if (sum !== l.qty) missing.push(`${l.sku} boxes hold ${sum}, the PO line is ${l.qty}`);
    }
  }
  let source = null;
  if (vendor === 'prosol') {
    const key = `prosol_${String(lines[0]?.prosolBranch || '').toLowerCase()}`;
    if (sources[key]) source = key;
    else missing.push(`ship-from address for Prosol ${lines[0]?.prosolBranch || '?'} (add it to SOURCE_ADDRESSES)`);
  } else {
    missing.push(`ship-from: pick one of ${Object.keys(sources).filter((k) => k.startsWith(`${vendor}_`)).join(', ') || 'SOURCE_ADDRESSES'}`);
  }
  const units = boxes.reduce((s, b) => s + (b.quantity || 0), 0);
  const skus = [...new Set(boxes.map((b) => b.msku.replace(/-FBA$/i, '')))].join('+');
  const spec = {
    name: `${String(vendor || '').toUpperCase()} ${po} ${skus} ${units}u`.slice(0, 40),
    source,
    poRef: po,
    readyInDays: 1,
    _note: `Staged by lib/vendor-replies.js from ${from} ${at}: ${summary}`,
    ...(missing.length ? { _missing: [...new Set(missing)] } : {}),
    ...(warnings.length ? { _warnings: [...new Set(warnings)] } : {}),
    boxes,
  };
  return { spec, missing: [...new Set(missing)], warnings: [...new Set(warnings)] };
}

/** data/fba/inbound-po18580.json, or .draft.json, never an existing file (then .<tag>.json). */
function specPath({ po, draft, tag, exists, dir = FBA_DIR }) {
  const base = path.join(dir, `inbound-po${poNum(po)}${draft ? '.draft' : ''}`);
  return exists(`${base}.json`) ? `${base}.${tag}.json` : `${base}.json`;
}

// ── Alert ───────────────────────────────────────────────────────────────────

/** Letters only: lib/telegram.js dedupes on the subject with digits stripped, so the tag must survive that. */
const tagOf = (key) => String(key).slice(0, 6).replace(/\d/g, (d) => 'ghijklmnop'[d]);

function cartonLine(c) {
  const size = c.l && c.w && c.h ? `${c.l}x${c.w}x${c.h} in` : 'no size';
  return `${c.boxes} box${c.boxes > 1 ? 'es' : ''} ${size}, ${c.lb ? `${c.lb} lb each` : 'no weight'}${c.unitsPerBox ? `, ${c.unitsPerBox} units each` : ''}${c.sku ? ` (${c.sku})` : ''}`;
}

function alertText(e) {
  const who = e.branch ? `Prosol ${e.branch}` : e.from;
  const pos = [...new Set(e.lines.map(linePo).filter(Boolean))];
  const subject = `FBA vendor ${KIND_LABEL[e.kind] || 'reply'}: ${pos.join(', ') || 'no open PO matched'} from ${who} (${e.tag})`;
  const L = [`${e.from}, ${e.at}`, `"${e.summary}"`];
  if (e.action) L.push(`Do: ${e.action}`);
  if (e.eta) L.push(`ETA: ${e.eta}`);
  L.push(`Thread: ${e.subject}`);
  if (e.lines.length) L.push('', `PO lines (matched by ${e.how}):`, ...e.lines.map((l) => `  ${linePo(l)}: ${l.qty} x ${l.sku}, ${l.state}`));
  if (e.cartons.length) L.push('', 'Boxes:', ...e.cartons.map((c) => `  ${cartonLine(c)}`));
  for (const s of e.staged || []) {
    L.push('', `Spec staged: ${s.file}`);
    if (s.missing.length) L.push(`  Missing: ${s.missing.join('; ')}`);
    if (s.warnings.length) L.push(`  Check: ${s.warnings.join('; ')}`);
  }
  if (e.guarded) L.push('', `(Opus said no action; flagged because of ${e.guarded}.)`);
  return { subject, text: L.join('\n') };
}

// ── State ───────────────────────────────────────────────────────────────────

function loadState(file = DEFAULT_STATE) {
  try { const s = JSON.parse(fs.readFileSync(file, 'utf8')); s.messages ||= {}; return s; } catch { return { lastSeenAt: null, messages: {} }; }
}
function saveState(state, file = DEFAULT_STATE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, file);
}
const keyOf = (graphId) => crypto.createHash('sha256').update(String(graphId)).digest('hex').slice(0, 16);

// ── Run ─────────────────────────────────────────────────────────────────────

/**
 * One pass. mode 'live' alerts, stages specs and saves state; 'dry' (with since) does neither and returns what it
 * would do. The first live pass with no state only records "now" and reads nothing.
 */
async function run({ io, mode = 'live', since = null, stateFile = DEFAULT_STATE, now = () => new Date() }) {
  const live = mode === 'live';
  const state = loadState(stateFile);
  if (!since && !state.lastSeenAt) {
    state.lastSeenAt = now().toISOString();
    if (live) saveState(state, stateFile);
    return { seeded: state.lastSeenAt, results: [] };
  }
  const from = since || new Date(Date.parse(state.lastSeenAt) - OVERLAP_MS).toISOString();
  const msgs = (await io.listMessages(from))
    .filter((m) => vendorOf(fromAddr(m)) && !m.isDraft)
    .sort((a, b) => String(a.receivedDateTime).localeCompare(String(b.receivedDateTime)));
  const lines = (io.loadDraft()?.lines || []);
  const open = lines.filter((l) => OPEN_STATES.includes(l.state));
  const locations = io.locations();
  const sources = io.sources();
  const results = [];
  let newest = state.lastSeenAt || from;
  let holdBefore = null; // a reply that failed and will be retried: don't move lastSeenAt past it

  for (const msg of msgs) {
    const key = keyOf(msg.id);
    const prev = state.messages[key];
    if (live && prev && prev.status !== 'retry') continue;
    const at = msg.receivedDateTime;
    const entry = { key, at, from: fromAddr(msg), subject: msg.subject, graphId: msg.id };
    try {
      const text = br.stripQuote(await io.body(msg.id));
      entry.route = route(msg, text, open);
      if (entry.route === 'classify') {
        const m = matchLines(msg, text, open, locations);
        const branch = branchOf(entry.from, locations);
        const reading = applyGuard(await io.classify({ text, from: entry.from, subject: msg.subject, lines: m.lines, branch }), text);
        // The tag comes from the thread, so lib/telegram.js's 12h dedupe folds repeats of the same kind in one thread
        // (Treeco's 8 label-photo emails) into one alert, while a new kind or PO still alerts.
        const tag = tagOf(keyOf(msg.conversationId || msg.id));
        Object.assign(entry, reading, { branch, how: m.how, lines: m.lines, tag, said: text.slice(0, 1500) });
        if (reading.needsAction) {
          entry.staged = [];
          const dimsLines = m.lines.filter((l) => l.state === 'awaiting-dims');
          const poList = [...new Set(dimsLines.map(linePo).filter(Boolean))];
          if (reading.cartons.length) {
            for (const po of poList) {
              const poLines = dimsLines.filter((l) => linePo(l) === po);
              const cartons = poList.length === 1 ? reading.cartons : reading.cartons.filter((c) => c.sku && lineFor(c.sku, poLines));
              if (!cartons.length) continue;
              const b = buildSpec({ po, lines: poLines, cartons, vendor: poLines[0].vendor, from: entry.from, at, summary: reading.summary, sources });
              const file = specPath({ po, draft: b.missing.length > 0, tag: entry.tag, exists: io.exists });
              if (live) io.writeSpec(file, b.spec);
              entry.staged.push({ file: path.relative(ROOT, file), missing: b.missing, warnings: b.warnings, spec: b.spec });
            }
          }
          entry.alert = alertText(entry);
          if (live) await io.notify('attn', entry.alert.subject, entry.alert.text);
        }
        if (live) io.audit?.({
          action: 'vendor-reply', mode, key, from: entry.from, subject: msg.subject, kind: entry.kind, needsAction: entry.needsAction,
          guarded: entry.guarded, pos: [...new Set(m.lines.map(linePo).filter(Boolean))], staged: (entry.staged || []).map((s) => s.file), summary: entry.summary,
        });
      }
      entry.status = 'done';
    } catch (err) {
      const attempts = (prev?.attempts || 0) + 1;
      Object.assign(entry, { error: String(err.message).slice(0, 300), attempts, status: attempts >= MAX_ATTEMPTS ? 'error' : 'retry' });
      if (entry.status === 'retry') holdBefore ??= at;
      else if (live) await io.notify('attn', `FBA vendor reply unread: ${entry.from} (${tagOf(key)})`, `Could not read this reply after ${attempts} tries: ${entry.error}\nThread: ${msg.subject}\nReceived ${at}. Read it in hello@.`).catch(() => {});
    }
    if (live) {
      const { lines: _l, said: _s, alert: _a, ...keep } = entry;
      state.messages[key] = { ...keep, pos: (entry.lines || []).map(linePo).filter(Boolean), staged: (entry.staged || []).map((s) => s.file) };
    }
    if (at > newest) newest = at;
    results.push(entry);
  }

  if (live) {
    state.lastSeenAt = holdBefore ? new Date(Date.parse(holdBefore) - 1000).toISOString() : newest;
    const cutoff = new Date(now().getTime() - KEEP_DAYS * 86400000).toISOString();
    for (const [k, v] of Object.entries(state.messages)) if (v.at && v.at < cutoff) delete state.messages[k];
    saveState(state, stateFile);
  }
  return { since: from, seen: msgs.length, results };
}

module.exports = {
  poRefs, subjectSendDate, branchOf, route, matchLines, cleanReading, classifyWithClaude, applyGuard, lineFor, buildSpec,
  specPath, tagOf, alertText, loadState, saveState, keyOf, run, DEFAULT_STATE, KINDS, OPEN_STATES,
};
