import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Encoder, Decoder, encodeMessage, encodePortItem, FrameReader, NSNumber, NSNull } from '../driver/em9046/gsdo.js';

test('codec round-trip of supported value kinds', () => {
  const values = [
    'plain', '', 'Ünïcödé ✓', 'latin1 é',
    0, -1, 2147483647, 42.25, -0.5, 2 ** 40, true, false, new NSNumber('q', 7n),
    Buffer.from('deadbeef', 'hex'), Buffer.alloc(0),
    ['a', 1, ['nested']], [],
    { a: 1, b: 'two', c: [3], d: { e: NSNull } },
    NSNull, null,
  ];
  for (const v of values) {
    const enc = new Encoder();
    enc.int(0);
    enc.object(v);
    const dec = new Decoder(enc.finish());
    dec.scalar();
    let got = dec.object();
    if (got instanceof NSNumber) got = got.type === 'c' ? !!got.value : got.value;
    const want = v instanceof NSNumber ? Number(v.value) : v;
    assert.deepEqual(got, want);
    assert.equal(dec.remaining, 0);
  }
});

test('framing: port item and multi-component message', () => {
  assert.equal(encodePortItem(0xd66e, '').toString('hex'), '0000000100000003d66e00');
  const msg = encodeMessage(1, [Buffer.from('abc'), Buffer.from('xy'), { port: 9046, addr: '192.0.2.1' }]);
  const evs = new FrameReader().push(msg);
  assert.equal(evs.length, 1);
  assert.deepEqual(evs[0].items[0], Buffer.from('abc'));
  assert.deepEqual(evs[0].items[1], Buffer.from('xy'));
  assert.deepEqual(evs[0].items[2], { port: 9046, addr: '192.0.2.1' });
});
