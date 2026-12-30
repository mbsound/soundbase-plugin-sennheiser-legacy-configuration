// NET 1 images and commands.
//
// A NET 1 and every controller on its network each multicast a "memory image"
// of their state, about ten times a second. An image is a chain of blocks, each
// led by a big-endian u16 length that counts itself. Datagrams carry an image
// in fragments of up to 1400 bytes behind a 14-byte big-endian header. There
// are no requests: a controller places a command in its own image, waits for
// the NET 1 to echo it, then clears it and waits for the echo to clear.

import { readFileSync } from 'node:fs';

export const PORT = 8101;
export const UNICAST_PORT = 8107;
export const MULTICAST = '224.0.0.224';
export const HEADER = 14;
export const FRAGMENT = 1400;
export const UNICAST_BASE = 100000;
export const PORTS = 10; // receiver ports; the 11th table entry is the IR port

export const DEVICE_TYPES = Object.freeze({ 1: 'EM 300 G2', 2: 'EM 500 G2', 3: 'EM 550 G2', 4: 'EM 3532', 5: 'SR 300 IEM G2', 11: 'ew G2' });
export const EM3532 = 4;

export const CMD = Object.freeze({
  enableRemote: 0x0001,
  disableRemote: 0x0002,
  syncPort: 0x000e,
  setNet1Name: 0x0010,
  // receiver commands (target = the port block's bus address)
  tune: 0x0001,
  squelch: 0x0003,
  standby: 0x0005,
  booster: 0x0006,
  storeFrequency: 0x0007,
  setName: 0x000b,
});

const RF = JSON.parse(readFileSync(new URL('../data/em3532-rf.json', import.meta.url), 'utf8'));
/** A raw RF or squelch byte in µV. */
export const rawToUv = (raw) => RF.microvolt[Math.max(0, Math.min(255, raw | 0))];
export const uvToDbm = (uv) => (uv > 0 ? Math.round((20 * Math.log10(uv) - 107) * 10) / 10 : -120);
/** The AF reading as the receiver panel shows it, 0–100 %. */
export const afPercent = (raw) => RF.af[Math.max(0, Math.min(255, raw | 0))];
/** The AF reading on a dB scale where 100 % is 0 dB. */
export const afToDb = (raw) => {
  const pct = afPercent(raw);
  return pct > 0 ? Math.round(20 * Math.log10(pct / 100) * 10) / 10 : -60;
};

// ---------------------------------------------------------------------------
// Datagrams
// ---------------------------------------------------------------------------

/** Split an image into datagrams. The controller always sends one zero-padded 1400-byte fragment. */
export function datagrams(image, base, seq, { pad = true } = {}) {
  // every datagram carries a full fragment, the size a NET 1 expects: the image is zero-padded to a multiple of 1400 bytes
  const size = pad ? Math.max(1, Math.ceil(image.length / FRAGMENT)) * FRAGMENT : image.length;
  const body = pad ? Buffer.concat([image, Buffer.alloc(size - image.length)]) : image;
  const out = [];
  for (let off = 0, frag = 0; off < body.length || frag === 0; off += FRAGMENT, frag++) {
    const h = Buffer.alloc(HEADER);
    h.writeUInt32BE(base >>> 0, 0);
    h.writeUInt32BE(size, 4);
    h.writeUInt16BE(frag, 8);
    h.writeUInt16BE((seq + frag) & 0xffff, 10);
    h.writeUInt16BE(100, 12);
    out.push(Buffer.concat([h, body.subarray(off, off + FRAGMENT)]));
    if (off + FRAGMENT >= body.length) break;
  }
  return out;
}

/** Reassembles images per sender; push() returns { base, image } once one is whole. */
export const MAX_IMAGE = 64 * 1024;
const MAX_SENDERS = 64;

export class Reassembler {
  constructor() {
    this.parts = new Map(); // one image in progress per sender
  }

  push(from, dgram) {
    if (dgram.length < HEADER) return null;
    const base = dgram.readUInt32BE(0);
    const total = dgram.readUInt32BE(4);
    const frag = dgram.readUInt16BE(8);
    if (total > MAX_IMAGE) {
      this.parts.delete(from);
      return null;
    }
    // a computer with two interfaces on the network hears everything twice
    if (this.parts.get(from)?.dgrams[frag]?.equals(dgram)) return null;
    if (frag === 0) {
      this.parts.delete(from);
      // a flood of senders pushes the oldest unfinished image out
      if (this.parts.size >= MAX_SENDERS) this.parts.delete(this.parts.keys().next().value);
      this.parts.set(from, { base, total, next: 0, chunks: [], dgrams: [], have: 0 });
    }
    const p = this.parts.get(from);
    if (!p || p.base !== base || p.total !== total || frag !== p.next) {
      this.parts.delete(from);
      return null;
    }
    const chunk = dgram.subarray(HEADER);
    p.chunks.push(chunk);
    p.dgrams.push(dgram);
    p.have += chunk.length;
    p.next += 1;
    if (p.have < p.total) return null;
    this.parts.delete(from);
    return { base, image: Buffer.concat(p.chunks).subarray(0, p.total) };
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const COMMAND_BLOCK = 270;

/** A 270-byte command block: destination NET 1, target (0 = the NET 1), command id, parameters. */
export function command(dest, target, id, params = Buffer.alloc(0)) {
  const b = Buffer.alloc(COMMAND_BLOCK);
  b.writeUInt16BE(COMMAND_BLOCK, 0);
  b.writeUInt32BE(dest >>> 0, 2);
  b[6] = target;
  b.writeUInt16BE(id, 7);
  b[9] = params.length;
  params.copy(b, 10);
  return b;
}

export const emptyCommand = () => {
  const b = Buffer.alloc(COMMAND_BLOCK);
  b.writeUInt16BE(COMMAND_BLOCK, 0);
  return b;
};

export const ipParam = (ip) => Buffer.from(ip.split('.').map(Number));
export const u32Param = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
export const pairParam = (v) => Buffer.from([v & 0xff, v & 0xff]);
export const textParam = (text, max) => {
  const b = Buffer.alloc(max + 1);
  Buffer.from(String(text), 'latin1').copy(b, 0, 0, max);
  return b;
};

/**
 * The controller's image: header block, command block, a fixed block, the NET 1
 * units it watches, then one transmitter-settings block per watched unit.
 */
export function pcImage(commandBlock = emptyCommand(), watched = [], downlinks = []) {
  const a = Buffer.from([0x00, 0x06, 0x00, 0x01, 0x01, 0x00]);
  const c = Buffer.from([0x00, 0x04, 0x03, 0x00]);
  const ids = Buffer.alloc(4 * watched.length);
  watched.forEach((id, i) => ids.writeUInt32BE(id >>> 0, 4 * i));
  const tail = Buffer.concat([ids, ...downlinks]);
  const d = Buffer.alloc(4);
  d.writeUInt16BE(4 + tail.length, 0);
  d.writeUInt16BE(watched.length, 2);
  return Buffer.concat([a, commandBlock, c, d, tail]);
}

/**
 * One NET 1's transmitter-settings block: its ports (an SR 300 IEM G2 port is
 * marked 0x80), then a record per port that has one, in port order.
 */
export function downlinkBlock(ports) {
  const m = ports.length;
  const head = Buffer.alloc(3 + m + ((3 + m) % 2));
  head[2] = m;
  ports.forEach((p, i) => (head[3 + i] = p.port | (p.sr ? 0x80 : 0)));
  const body = Buffer.concat([head, ...ports.filter((p) => p.record).map((p) => p.record)]);
  body.writeUInt16BE(body.length, 0);
  return body;
}

/** The downlink blocks of a controller image (for the simulator): [{ ports: [{port, sr}], records: [Buffer] }]. */
export function parseDownlinks(image) {
  const lenA = image.readUInt16BE(0);
  let off = lenA + COMMAND_BLOCK + 4;
  if (off + 4 > image.length) return [];
  const n = image.readUInt16BE(off + 2);
  off += 4 + 4 * n;
  const out = [];
  for (let i = 0; i < n && off + 3 <= image.length; i++) {
    const len = image.readUInt16BE(off);
    const m = image[off + 2];
    const ports = Array.from({ length: m }, (_, j) => ({ port: image[off + 3 + j] & 0x7f, sr: (image[off + 3 + j] & 0x80) !== 0 }));
    let r = off + 3 + m + ((3 + m) % 2);
    const records = [];
    while (r + 2 <= off + len) {
      const rl = image.readUInt16BE(r);
      if (rl < 2) break;
      records.push(image.subarray(r, r + rl));
      r += rl;
    }
    out.push({ ports, records });
    off += len;
  }
  return out;
}

/** The command block inside a controller image (for the simulator). */
export function parsePcImage(image) {
  if (image.length < 6 + COMMAND_BLOCK) return null;
  const lenA = image.readUInt16BE(0);
  const cmd = image.subarray(lenA, lenA + COMMAND_BLOCK);
  return { dest: cmd.readUInt32BE(2), target: cmd[6], id: cmd.readUInt16BE(7), params: cmd.subarray(10, 10 + cmd[9]) };
}

// ---------------------------------------------------------------------------
// NET 1 images
// ---------------------------------------------------------------------------

export const NET1 = Object.freeze({ answerDevice: 0x10f, answerError: 0x110, answerCmd: 0x112, ports: 0x116, remote: 0x142, holder: 0x143, number: 0x148, name: 0x14c });

export function parseNet1Image(image) {
  if (image.length < 0x150) return null;
  const lenA = image.readUInt16BE(0);
  if (lenA !== 6) return null;
  const lenB = image.readUInt16BE(lenA);
  if (lenB !== COMMAND_BLOCK) return null;
  const lenC = image.readUInt16BE(lenA + lenB);
  if (lenC < 0x3c || lenA + lenB + lenC > image.length) return null;
  const nameEnd = image.indexOf(0, NET1.name);
  const name = image.toString('utf8', NET1.name, nameEnd < 0 || nameEnd > lenA + lenB + lenC ? lenA + lenB + lenC : nameEnd).trim();
  const types = Array.from({ length: PORTS + 1 }, (_, i) => ({ type: image.readUInt16BE(NET1.ports + 4 * i), extra: image.readUInt16BE(NET1.ports + 4 * i + 2) }));
  const ports = [];
  let off = lenA + lenB + lenC;
  for (const [i, t] of types.entries()) {
    if (!t.type) continue;
    if (off + 2 > image.length) return null;
    const len = image.readUInt16BE(off);
    if (len < 3 || off + len > image.length) return null;
    ports.push({ port: i + 1, type: t.type, extra: t.extra, block: image.subarray(off, off + len) });
    off += len;
  }
  return {
    answer: { device: image[NET1.answerDevice], error: image.readUInt16BE(NET1.answerError), cmd: image.readUInt16BE(NET1.answerCmd) },
    remote: image[NET1.remote],
    holder: image[NET1.remote] ? [...image.subarray(NET1.holder, NET1.holder + 4)].join('.') : null,
    number: image.readUInt32LE(NET1.number),
    name,
    ports,
  };
}

/** An EM 3532 port block. */
export const EM3532_BLOCK = 0xbf;
export const TABLE_ENTRIES = 32;

export function parseEm3532(block) {
  if (block.length < 24) return null;
  const st = (i) => (block.length > i ? block[i] : null);
  const full = block.length >= EM3532_BLOCK;
  const lowerKhz = block.readUInt32BE(20);
  const upperKhz = block.readUInt32BE(16);
  const table = [];
  if (full) {
    for (let i = 0; i < TABLE_ENTRIES; i++) {
      const khz = block.readUInt32BE(0x18 + 4 * i);
      const channel = block[0x98 + i];
      if (channel && khz >= lowerKhz && khz <= upperKhz) table.push({ index: i, channel, khz });
    }
  }
  return {
    port: block[2],
    af: block.readUInt16BE(3),
    rf: [block.readUInt16BE(5), block.readUInt16BE(7)],
    battery: block[9],
    channelIndex: block[10],
    frequencyKhz: block.readUInt32BE(11),
    squelch: block[15],
    upperKhz,
    lowerKhz,
    table,
    channelNumber: full ? block[0x98 + Math.min(block[10], TABLE_ENTRIES - 1)] : null,
    mute: full ? block[0xb8] !== 0 : null,
    remote: full ? block[0xb9] !== 0 : null,
    standby: full ? block[0xba] !== 0 : null,
    booster: full ? block[0xbb] !== 0 : null,
    afPeak: (st(0xbc) ?? 0) > 118,
  };
}

/** Battery bars: codes 1–6 are a five-bar scale (full to critical), 7–9 a two-bar one; others unknown. */
export function batteryPercent(code) {
  if (code >= 1 && code <= 6) return (6 - code) * 20;
  if (code >= 7 && code <= 9) return (9 - code) * 50;
  return null;
}

/** cmd 7: store a frequency in one table entry (index, channel number, kHz), sent twice. */
export function storeParam(index, channel, khz) {
  const one = Buffer.alloc(6);
  one[0] = index;
  one[1] = channel;
  one.writeUInt32BE(khz >>> 0, 2);
  return Buffer.concat([one, one]);
}

/** The battery codes the receiver raises "Low Battery" for. */
export const LOW_BATTERY = Object.freeze([6, 9]);
