/**
 * Files a buyer attaches to an Amazon message, turned into content blocks the drafter can look at.
 *
 * Why: Lori 701-2471728-7543442 (2026-12-29) sent a photo of her Canada Post receipt ($23.45) with "I would like to
 * get reimbursed please". The drafter only ever saw the text, so the draft asked her for the receipt she had attached.
 *
 * A file is judged by its first bytes, never its name or declared type. Photos bigger than SHRINK_OVER and iPhone HEIC
 * are converted to a JPEG no wider than 2000 px with macOS `sips`. Anything that can't be read comes back with an
 * `error` and no block: the draft and the card then say it couldn't be opened, and the message is still answered.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const MAX_FILES = 5;
const MAX_BYTES = 20e6;
const MAX_PDF_BYTES = 8e6;
const SHRINK_OVER = 1.5e6;

/** jpeg | png | gif | webp | heic | pdf | null, from the file's first bytes. */
function kindOf(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  const s = buf.toString('latin1', 0, 12);
  if (s.startsWith('GIF8')) return 'gif';
  if (s.startsWith('RIFF') && s.slice(8) === 'WEBP') return 'webp';
  if (s.startsWith('%PDF-')) return 'pdf';
  if (s.slice(4, 8) === 'ftyp' && /^(hei|hev|mif1|msf1)/.test(s.slice(8))) return 'heic';
  return null;
}

/** JPEG no larger than 2000 px on its long side, via macOS sips. The buyer's file name is never used on disk. */
async function shrink(buf, kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amz-att-'));
  try {
    const src = path.join(dir, `in.${kind}`), out = path.join(dir, 'out.jpg');
    fs.writeFileSync(src, buf);
    await new Promise((resolve, reject) => execFile('/usr/bin/sips', ['-s', 'format', 'jpeg', '-Z', '2000', src, '--out', out], { timeout: 30000 }, (err) => (err ? reject(err) : resolve())));
    return fs.readFileSync(out);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** { name, contentBytes (base64) } → { name, block } or { name, error }. Never throws. */
async function prepareOne(file, { resize = shrink } = {}) {
  const name = String(file.name || 'attachment').replace(/\s+/g, ' ').slice(0, 80);
  try {
    if (file.error) return { name, error: String(file.error).slice(0, 120) };
    let buf = Buffer.from(String(file.contentBytes || ''), 'base64');
    if (!buf.length) return { name, error: 'empty file' };
    if (buf.length > MAX_BYTES) return { name, error: 'file too large' };
    let kind = kindOf(buf);
    if (!kind) return { name, error: 'not a photo or PDF' };
    if (kind === 'pdf') {
      if (buf.length > MAX_PDF_BYTES) return { name, error: 'PDF too large' };
      return { name, block: { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } } };
    }
    if (kind === 'heic' || buf.length > SHRINK_OVER) { buf = await resize(buf, kind); kind = 'jpeg'; }
    return { name, block: { type: 'image', source: { type: 'base64', media_type: `image/${kind}`, data: buf.toString('base64') } } };
  } catch (err) { return { name, error: `could not convert (${String(err.message || err).split('\n')[0].slice(0, 80)})` }; }
}

/** The first MAX_FILES files, prepared; any beyond that are listed as not opened. */
async function prepare(files, opts = {}) {
  const out = [];
  for (const [i, f] of (files || []).entries()) {
    out.push(i < MAX_FILES ? await prepareOne(f, opts) : { name: String(f.name || 'attachment').slice(0, 80), error: `only the first ${MAX_FILES} files are read` });
  }
  return out;
}

module.exports = { kindOf, prepare, prepareOne, shrink, MAX_FILES, SHRINK_OVER };
