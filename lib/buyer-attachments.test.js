// Offline tests for the files buyers attach to Amazon messages.
const test = require('node:test');
const assert = require('node:assert');
const att = require('./buyer-attachments');

const pad = (b) => Buffer.concat([b, Buffer.alloc(64)]);
const JPEG = pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const HEIC = pad(Buffer.from('\0\0\0\x18ftypheic', 'latin1'));
const PDF = pad(Buffer.from('%PDF-1.7'));
const f = (name, buf) => ({ name, contentBytes: buf.toString('base64') });

test('the kind comes from the bytes, not the name', async () => {
  assert.deepEqual([JPEG, PNG, HEIC, PDF, Buffer.from('MZ this is a program')].map(att.kindOf), ['jpeg', 'png', 'heic', 'pdf', null]);
  const r = await att.prepareOne(f('receipt.jpg', PNG));
  assert.equal(r.block.source.media_type, 'image/png');
  assert.equal((await att.prepareOne(f('receipt.jpg', Buffer.from('MZ this is a program')))).error, 'not a photo or PDF');
});

test('PDFs go as documents; iPhone HEIC and big photos are converted, small ones are not', async () => {
  const calls = [];
  const resize = async (b, kind) => { calls.push(kind); return JPEG; };
  assert.equal((await att.prepareOne(f('a.pdf', PDF), { resize })).block.type, 'document');
  assert.equal((await att.prepareOne(f('a.jpg', JPEG), { resize })).block.source.media_type, 'image/jpeg');
  assert.deepEqual(calls, []);
  assert.equal((await att.prepareOne(f('a.heic', HEIC), { resize })).block.source.media_type, 'image/jpeg');
  await att.prepareOne(f('big.png', Buffer.concat([PNG, Buffer.alloc(att.SHRINK_OVER)])), { resize });
  assert.deepEqual(calls, ['heic', 'png']);
});

test('a file that fails is reported with its reason, and only the first five are read', async () => {
  const r = await att.prepareOne(f('a.heic', HEIC), { resize: async () => { throw new Error('sips broke'); } });
  assert.equal(r.block, undefined);
  assert.match(r.error, /could not convert \(sips broke\)/);
  assert.equal((await att.prepareOne({ name: 'x', error: 'could not be downloaded' })).error, 'could not be downloaded');
  const many = await att.prepare(Array.from({ length: 7 }, (_, i) => f(`${i}.png`, PNG)));
  assert.equal(many.filter((x) => x.block).length, 5);
  assert.equal(many.length, 7);
});

test('sips really converts (macOS only)', { skip: process.platform !== 'darwin' }, async () => {
  const out = await att.shrink(PNG, 'png');
  assert.equal(att.kindOf(out), 'jpeg');
});
