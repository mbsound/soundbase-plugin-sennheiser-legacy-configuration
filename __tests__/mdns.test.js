import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQuery, parseMessage, collect } from '../driver/common/mdns.js';

const name = (n) => Buffer.concat([...n.split('.').map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p)])), Buffer.from([0])]);
function record(owner, type, rdata) {
  const h = Buffer.alloc(10);
  h.writeUInt16BE(type, 0);
  h.writeUInt16BE(1, 2);
  h.writeUInt32BE(120, 4);
  h.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([name(owner), h, rdata]);
}
function message(records) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0x8400, 2);
  head.writeUInt16BE(records.length, 6);
  return Buffer.concat([head, ...records]);
}

const SERVICE = '_em373x._sub._sennheiser._udp.local';
const INSTANCE = 'EM3732-1._sennheiser._udp.local';
const srv = Buffer.concat([Buffer.from([0, 0, 0, 0, 0x1f, 0xc9]), name('em3732.local')]);
const txt = Buffer.concat(['Model=EM3732', 'ID=42'].map((s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)])));
const answer = message([record(SERVICE, 12, name(INSTANCE)), record(INSTANCE, 33, srv), record(INSTANCE, 16, txt), record('em3732.local', 1, Buffer.from([192, 0, 2, 7]))]);

test('a service answer resolves to an instance with its address, port and TXT', () => {
  const found = collect(SERVICE, [{ records: parseMessage(answer), from: '192.0.2.99' }]);
  assert.deepEqual(found, [{ instance: INSTANCE, host: 'em3732.local', port: 8137, address: '192.0.2.7', from: '192.0.2.99', txt: { Model: 'EM3732', ID: '42' } }]);
});

test('a query is one question for the service', () => {
  const q = buildQuery(SERVICE);
  assert.equal(q.readUInt16BE(4), 1);
  assert.ok(q.includes(Buffer.from('_em373x')));
});

test('truncated and looping messages are survived; what came before the damage is kept', () => {
  for (let cut = 0; cut < answer.length; cut += 3) assert.doesNotThrow(() => parseMessage(answer.subarray(0, cut)));
  assert.equal(parseMessage(answer.subarray(0, answer.length - 3)).length, 3);
  // a name that points at itself
  const loop = Buffer.concat([Buffer.alloc(12), Buffer.from([0xc0, 12])]);
  loop.writeUInt16BE(1, 6);
  assert.doesNotThrow(() => parseMessage(loop));
});
