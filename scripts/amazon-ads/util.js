/**
 * Small shared helpers for the Amazon Ads optimizer: text normalisation, brand matching (spec §9),
 * dates (Mac's clock, America/Vancouver), config, CSV parsing, money rounding.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const CONFIG_PATH = path.join(ROOT, 'config', 'amazon-ads.json');
const OUT_DIR = path.join(ROOT, 'data', 'amazon-ads', 'out');

// ── Text ────────────────────────────────────────────────────────────────────

// Spec §8 R4: lowercase, strip punctuation and apostrophes, collapse spaces.
// Apostrophes join ("sealer's" -> "sealers"); other punctuation becomes a space
// ("tile & grout" -> "tile grout", "aqua-mix" -> "aqua mix").
function normalize(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .normalize('NFKC')
    .replace(/['’‘`´]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const ASIN_RE = /^b0[0-9a-z]{8}$/;

// Word-boundary matcher over normalised text. Tokens are normalised the same way.
function brandMatcher(tokens) {
  const toks = [...new Set((tokens || []).map(normalize).filter(Boolean))].sort((a, b) => b.length - a.length);
  const re = toks.length
    ? new RegExp(`(?:^| )(?:${toks.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?= |$)`)
    : null;
  return function isBrand(text) {
    const n = normalize(text);
    if (!n) return false;
    if (ASIN_RE.test(n)) return true;
    return re ? re.test(n) : false;
  };
}

// ── Dates (YYYY-MM-DD strings, calendar arithmetic in UTC) ──────────────────

function todayVancouver(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) { // b - a in days
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
function mondayOf(ymd) {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay(); // 0 Sun .. 6 Sat
  return addDays(ymd, dow === 0 ? -6 : 1 - dow);
}
function isYmd(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }

// Spec §7: decision windows end 7 days ago (day -8 is the last day used).
function windowsFor(today) {
  return {
    today,
    end: addDays(today, -8),
    targetStart: addDays(today, -67), // 60 days: targets, search terms, product ads
    campaignStart: addDays(today, -37), // 30 days: campaigns, placements
    aovStart: addDays(today, -97), // 90 days ending at the window end
    lookback180Start: addDays(today, -180),
    last14Start: addDays(today, -14), // C1 run-rate: the 14 days ending yesterday
    last30Start: addDays(today, -30), // G2 breaker
    yesterday: addDays(today, -1),
  };
}

// ── Config ──────────────────────────────────────────────────────────────────

const CONFIG_DEFAULTS = {
  live: false,
  monthlyCeiling: 1000,
  taxCostFactor: 1.07,
  maxPositiveWrites: 40,
  pauseBreakerShare: 0.85,
  brandTokens: [],
  brandTokensFromSkuMapDeny: [],
  hold: {},
};

function loadConfig(file = CONFIG_PATH) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { ...CONFIG_DEFAULTS, ...raw, hold: raw.hold || {} };
}

// ── CSV (RFC 4180, BOM-safe) ───────────────────────────────────────────────

function parseCsv(text) {
  const s = String(text).replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows.filter((r) => r.length > 1 || (r[0] || '') !== '');
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] == null ? '' : r[i]])));
}

// ── Numbers ─────────────────────────────────────────────────────────────────

const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;
const round4 = (x) => Math.round((Number(x) + Number.EPSILON) * 10000) / 10000;
const num = (x) => {
  if (x == null || x === '') return 0;
  const n = Number(String(x).replace(/[%,$\s]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

module.exports = {
  ROOT,
  CONFIG_PATH,
  OUT_DIR,
  normalize,
  brandMatcher,
  ASIN_RE,
  todayVancouver,
  addDays,
  daysBetween,
  mondayOf,
  isYmd,
  windowsFor,
  loadConfig,
  CONFIG_DEFAULTS,
  parseCsv,
  round2,
  round4,
  num,
  clamp,
};
