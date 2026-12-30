// EM 3731 / EM 3732 packets.
//
// Every packet is a little-endian struct: u32 id, u32 length, a 23-byte common
// header, the payload values, then one enable byte per field (six for the
// header, then one per payload value). Only enabled fields carry meaning: a
// request is a packet whose only enabled field is the requester's address, and
// a write is a packet whose enabled fields are the ones to change.

export const PORT = 8137;
export const UNICAST_PORT = 8138;
export const MULTICAST = '224.0.0.225';

/** Packet ids per receiver (index 0 = RX1, 1 = RX2). */
export const ID = Object.freeze({
  attrib1: [0x06120601, 0x06120606],
  attrib1Reply: [0x06120602, 0x06120607],
  attrib2: [0x06120603, 0x06120608],
  attrib2Reply: [0x06120604, 0x06120609],
  status: [0x07010701, 0x06121001],
  statusReply: [0x06120605, 0x06120610],
  identify: [0xcd6514b9, 0xcd6514ca],
  sortStatus: [0xcd6395d9, 0xcd639738],
  serviceIn: [0xca1e3a87],
  serviceOut: [0xca1e3774],
  scan: [0xc9ddb05d, 0xc9de1886],
  scanStatus: [0xc9ddca8b, 0xc9de187e],
  scanResult: [0xc9ddcab7, 0xc9de1875],
});

export const SIZE = Object.freeze({ scan: 0x35, scanResult: 0x283, attrib1: 0x16c, attrib2: 0x577, status: 0x2c, statusReply: 0x5b, identify: 0x2b, serviceIn: 0x42d, serviceOut: 0x77 });

/** AF output: raw 0–28 is −10 to +18 dB. */
export const AF_OUT = Object.freeze(Array.from({ length: 29 }, (_, raw) => ({ raw, db: raw - 10 })));
export const afOutLabel = (db) => `${db > 0 ? '+' : ''}${db} dB`;

// common header: value offsets, and where each struct keeps the header enables
const H = Object.freeze({ requester: 0x10, mac: 0x14, remote: 0x1a, remoteIp: 0x1b });
const HDR_ENABLE = Object.freeze({ attrib1: 0x158, attrib2: 0x570, statusReply: 0x43, status: 0x24, identify: 0x24 });
// header enable index of each header field
const HE = Object.freeze({ requester: 2, mac: 3, remote: 4, remoteIp: 5 });

/** Attrib1 payload fields: [offset, size, enable offset]. */
export const A1 = Object.freeze({
  frequency: [0x1f, 4, 0x15e],
  userBank: [0x23, 240, 0x15f],
  blocked1: [0x113, 45, 0x160],
  blocked2: [0x140, 8, 0x161],
  name: [0x148, 6, 0x162],
  channel: [0x14e, 1, 0x163],
  bank: [0x14f, 1, 0x164],
  display: [0x150, 1, 0x165],
  command: [0x151, 1, 0x166],
  lock: [0x152, 1, 0x167],
  afOut: [0x153, 1, 0x168],
  squelch: [0x154, 1, 0x169],
  booster: [0x155, 1, 0x16a],
  clock: [0x156, 1, 0x16b],
});

const STATUS = Object.freeze({
  lowerKhz: [0x27, 0x4b],
  upperKhz: [0x2b, 0x4c],
  mute: [0x2f, 0x4d],
  antenna: [0x30, 0x4e],
  battery: [0x37, 0x52],
  rfA: [0x38, 0x53],
  rfB: [0x3a, 0x54],
  af: [0x3c, 0x55],
  afMaxHold: [0x3d, 0x56],
  afPeak: [0x3e, 0x57],
  cmdAf: [0x3f, 0x58],
  cmdCom: [0x40, 0x59],
  clockLock: [0x41, 0x5a],
});

export const NAME_LENGTH = 6;
export const CHANNELS_PER_BANK = 60;
export const FACTORY_BANKS = 6;
export const STEP_KHZ = 25;

export const DISPLAY_MODES = Object.freeze(['Name', 'Bank/Channel', 'Name and Command', 'Bank/Channel and Command']);
/** Display modes 2 and 3 show the command state: only the COM receivers have them. */
export const DISPLAY_MODES_PLAIN = 2;
export const COMMAND_MODES = Object.freeze(['Switch on Command', 'Switch over AF and Command', 'Switch off AF', 'AF and Com always on']);
export const CLOCKS = Object.freeze(['44.1 kHz', '48 kHz', '88.2 kHz', '96 kHz', 'External']);
/** Squelch raw values and their thresholds in µV. */
const SQUELCH_UV = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 25, 30];
/** Squelch steps offered (raw 1 and 2 never are) and their thresholds in µV. */
export const SQUELCH = Object.freeze([0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((raw) => ({ raw, uv: SQUELCH_UV[raw] })));
export const squelchUv = (raw) => SQUELCH_UV[raw] ?? 0;

/** Wideband tuning ranges in MHz; a unit reporting one of these is a "-II". */
export const TYPE_II_RANGES = Object.freeze([
  ['L', 470, 638],
  ['N-GB', 606, 790],
  ['N', 614, 798],
  ['P', 776, 960],
]);
export const BANDS = Object.freeze([
  ['A', 470, 560], ['B', 518, 608], ['C', 548, 638], ['D', 614, 704], ['E', 678, 768],
  ['F', 708, 798], ['G', 776, 866], ['H', 814, 904], ['I', 870, 960],
  ...TYPE_II_RANGES,
]);

export function bandOf(lowerKhz, upperKhz) {
  const lo = lowerKhz / 1000;
  const hi = upperKhz / 1000;
  const hit = BANDS.find(([, a, b]) => Math.abs(a - lo) < 1 && Math.abs(b - hi) < 1);
  return hit ? { name: hit[0], typeII: TYPE_II_RANGES.includes(hit) } : null;
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/**
 * "a.b.c.d" as a controller writes it: the integer a<<24|b<<16|c<<8|d, written
 * little-endian (so d.c.b.a on the wire). Receivers report addresses the other
 * way round, in network order (a.b.c.d); see readIp.
 */
export const ipToU32 = (ip) => ip.split('.').reduce((n, part) => ((n << 8) | Number(part)) >>> 0, 0);
/** An address a receiver reports, in network byte order. */
export const readIp = (buf, off) => [...buf.subarray(off, off + 4)].join('.');

// ---------------------------------------------------------------------------
// Names in the receiver's character set
// ---------------------------------------------------------------------------

export const NAME_CHARS = /^[<=>0-9 A-Za-z|+,/*;-]*$/;

export function encodeName(text) {
  const clean = String(text ?? '').toUpperCase().replace(/[^<=>0-9 A-Z|+,/*;-]/g, ' ').slice(0, NAME_LENGTH).padEnd(NAME_LENGTH, ' ');
  return Buffer.from([...clean].map((c) => (c === ' ' ? '?' : c === '|' ? '.' : c === '*' ? ':' : c)).join(''), 'latin1');
}

export function decodeName(buf) {
  return [...buf.toString('latin1')]
    .map((c) => (c === '?' || c === '\0' ? ' ' : c === '.' ? '|' : c === ':' ? '*' : c))
    .join('')
    .trimEnd();
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

function base(kind, id, size, requesterIp) {
  const b = Buffer.alloc(size);
  b.writeUInt32LE(id >>> 0, 0);
  if (requesterIp) {
    b.writeUInt32LE(ipToU32(requesterIp), H.requester);
    b[HDR_ENABLE[kind] + HE.requester] = 1;
  }
  return b;
}

/** Readings above this are off the receiver's scale. */
export const RF_MAX_UV = 300;

export const attrib1Request = (rx, myIp) => base('attrib1', ID.attrib1[rx], SIZE.attrib1, myIp);
export const attrib2Request = (rx, myIp) => base('attrib2', ID.attrib2[rx], SIZE.attrib2, myIp);

/** The status subscription: 80 and 10000 as two u16 after the header. */
export function statusRequest(rx) {
  const b = Buffer.alloc(SIZE.status);
  b.writeUInt32LE(ID.status[rx] >>> 0, 0);
  b.writeUInt32LE(SIZE.status, 4);
  b.writeUInt16LE(80, 0x1f);
  b.writeUInt16LE(10000, 0x21);
  b[0x23] = 1;
  b[0x2a] = 1;
  b[0x2b] = 1;
  return b;
}

/**
 * An Attrib1 write for one receiver. `fields` maps names in A1 to values
 * (numbers, or a Buffer for name/userBank); only those fields are enabled.
 */
export function attrib1Write(rx, fields) {
  // a write enables only the fields it changes
  const b = base('attrib1', ID.attrib1[rx], SIZE.attrib1, null);
  for (const [key, value] of Object.entries(fields)) {
    const f = A1[key];
    if (!f) throw new Error(`unknown Attrib1 field ${key}`);
    const [off, size, en] = f;
    if (Buffer.isBuffer(value)) value.copy(b, off, 0, size);
    else if (size === 4) b.writeUInt32LE(value >>> 0, off);
    else b[off] = value & 0xff;
    b[en] = 1;
  }
  return b;
}

/** Take or give back remote access: a header-only Attrib1 on the RX1 id. */
export function remoteAccess(take, myIp) {
  const b = Buffer.alloc(SIZE.attrib1);
  b.writeUInt32LE(ID.attrib1[0], 0);
  b[H.remote] = take ? 1 : 0;
  b.writeUInt32LE(take ? ipToU32(myIp) : 0, H.remoteIp);
  b[HDR_ENABLE.attrib1 + HE.remote] = 1;
  b[HDR_ENABLE.attrib1 + HE.remoteIp] = 1;
  return b;
}


// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const IDS = new Map();
for (const [kind, ids] of Object.entries(ID)) ids.forEach((id, rx) => IDS.set(id >>> 0, { kind, rx }));

/** What a datagram is: { kind, rx } or null. */
export function classify(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  return IDS.get(buf.readUInt32LE(0)) ?? null;
}

function header(buf, kind) {
  const en = HDR_ENABLE[kind];
  const on = (i) => buf.length > en + i && buf[en + i] !== 0;
  return {
    mac: buf.length >= 0x1a ? buf.subarray(H.mac, H.mac + 6).toString('hex') : null,
    remote: on(HE.remote) ? buf[H.remote] !== 0 : null,
    remoteIp: on(HE.remoteIp) ? (buf.readUInt32LE(H.remoteIp) ? readIp(buf, H.remoteIp) : null) : undefined,
  };
}

export function parseAttrib1(buf) {
  if (buf.length < SIZE.attrib1) return null;
  const out = { header: header(buf, 'attrib1') };
  const has = (k) => buf[A1[k][2]] !== 0;
  const u8 = (k) => (has(k) ? buf[A1[k][0]] : undefined);
  if (has('frequency')) out.frequencyKhz = buf.readUInt32LE(A1.frequency[0]);
  if (has('userBank')) out.userBank = Array.from({ length: CHANNELS_PER_BANK }, (_, i) => buf.readUInt32LE(A1.userBank[0] + i * 4));
  if (has('name')) out.name = decodeName(buf.subarray(A1.name[0], A1.name[0] + NAME_LENGTH));
  if (has('blocked1')) out.blockedFactory = Buffer.from(buf.subarray(A1.blocked1[0], A1.blocked1[0] + A1.blocked1[1]));
  if (has('blocked2')) out.blockedUser = Buffer.from(buf.subarray(A1.blocked2[0], A1.blocked2[0] + A1.blocked2[1]));
  for (const k of ['channel', 'bank', 'display', 'command', 'lock', 'afOut', 'squelch', 'booster', 'clock']) {
    const v = u8(k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Factory banks 1..6: each a list of kHz values, ended by a 0 in the table. */
export function parseAttrib2(buf) {
  if (buf.length < SIZE.attrib2 || buf[0x576] === 0) return null;
  const banks = [[]];
  for (let i = 0; i < 340 && banks.length <= FACTORY_BANKS; i++) {
    const khz = buf.readUInt32LE(0x1f + i * 4);
    if (khz === 0) {
      if (banks.length === FACTORY_BANKS) break;
      banks.push([]);
    } else banks[banks.length - 1].push(khz);
  }
  return { header: header(buf, 'attrib2'), banks };
}

export function parseStatus(buf) {
  if (buf.length < SIZE.statusReply) return null;
  const out = { header: header(buf, 'statusReply') };
  for (const [k, [off, en]] of Object.entries(STATUS)) {
    if (buf[en] === 0) continue;
    if (k === 'lowerKhz' || k === 'upperKhz') out[k] = buf.readUInt32LE(off);
    else if (k === 'rfA' || k === 'rfB') out[k] = buf.readUInt16LE(off);
    else out[k] = buf[off];
  }
  return out;
}

/** Whether a bank (0 = U, 1–6) and channel (1–60) is blocked; bits run most significant first. */
export function isBlocked(a1, bank, channel) {
  const bitOf = (bytes, n) => (bytes && n >> 3 < bytes.length ? (bytes[n >> 3] >> (7 - (n & 7))) & 1 : 0);
  return bank === 0 ? bitOf(a1.blockedUser, channel - 1) === 1 : bitOf(a1.blockedFactory, (bank - 1) * CHANNELS_PER_BANK + channel - 1) === 1;
}

/** Why a frequency is refused: tuning to the nearest edge instead would be a frequency nobody asked for. */
export const outOfRange = (mhz, lowerKhz, upperKhz) => `${Number(mhz).toFixed(3)} MHz is outside the receiver's range, ${(lowerKhz / 1000).toFixed(3)}–${(upperKhz / 1000).toFixed(3)} MHz`;

/** An RF reading in µV as dBm (50 Ω: 0 dBµV = −107 dBm), floored at −120. */
export const uvToDbm = (uv) => (uv > 0 ? Math.round((20 * Math.log10(uv) - 107) * 10) / 10 : -120);
/** AF is deviation in percent of nominal, 0–150 (the top of the meter); as dB below 150 %. */
export const afToDb = (raw) => (raw > 0 ? Math.round(20 * Math.log10(Math.min(raw, 150) / 150) * 10) / 10 : -60);

// ---------------------------------------------------------------------------
// Service channel: text commands in, one text line per reply packet
// ---------------------------------------------------------------------------

export const VERSION_COMMAND = '[servicecommand]version\r\n';

/** One chunk of a text command (a single chunk carries up to 1024 bytes). */
export function serviceCommand(text, chunk = 0) {
  const data = Buffer.from(text, 'latin1').subarray(0, 0x400);
  const b = Buffer.alloc(SIZE.serviceIn);
  b.writeUInt32LE(ID.serviceIn[0] >>> 0, 0);
  b.writeUInt32LE(SIZE.serviceIn, 4);
  b.writeUInt16LE(chunk, 0x1f);
  b.writeUInt16LE(data.length, 0x21);
  data.copy(b, 0x23);
  b[0x423] = 1;
  b[0x42a] = 1;
  b[0x42b] = 1;
  b[0x42c] = 1;
  return b;
}

/** A reply line, or null when the packet carries none. */
export function parseServiceLine(buf) {
  if (buf.length < SIZE.serviceOut || buf[0x76] === 0) return null;
  const end = buf.indexOf(0, 0x1f);
  return buf.toString('latin1', 0x1f, end < 0 || end > 0x76 ? 0x76 : end).replace(/\r?\n$/, '');
}

export const INFO_KEYS = Object.freeze(['Device', 'IP-Address', 'MAC-Address', 'Left Tuner Frequency Range', 'Right Tuner Frequency Range']);

/** The lines of a version reply: the known facts by key, and anything else as text under `other`. */
export function parseVersionLines(lines) {
  const out = {};
  const other = [];
  for (const raw of lines) {
    // warnings and errors the receiver logs meanwhile are not part of the answer
    if (/^Em373x-[we]:/i.test(raw)) continue;
    const line = raw.replace(/^Em373x-i:\s*/i, '').trim();
    if (!line || line === 'OK') continue;
    const i = line.indexOf(':');
    const key = i < 0 ? '' : line.slice(0, i).trim();
    if (INFO_KEYS.includes(key)) out[key] = line.slice(i + 1).trim();
    else other.push(line);
  }
  if (other.length) out.other = other.join('; ');
  return out;
}

/** Status-reply builders and layouts for the simulator. */
export const LAYOUT = Object.freeze({ H, HDR_ENABLE, HE, STATUS });

// ---------------------------------------------------------------------------
// Fast scan
// ---------------------------------------------------------------------------
//
// A receiver sweeps start…stop in 25 kHz steps and answers with result packets
// of up to 100 points each: kHz, and the level in µV. The last packet of a
// sweep ends exactly on the stop frequency; a packet with no points also ends it.

const SCAN = Object.freeze({ start: 0x1f, stop: 0x23, step: 0x27, state: 0x29, flag: 0x2a, enables: 0x31 });
const RESULT = Object.freeze({ freqs: 0x1f, levels: 0x1af, count: 0x277, enable: 0x282, points: 100 });

/** Start (`run` true) or stop a fast scan on receiver `rx`. */
export function scanControl(rx, startKhz, stopKhz, run = true) {
  const b = Buffer.alloc(SIZE.scan);
  b.writeUInt32LE(ID.scan[rx] >>> 0, 0);
  b.writeUInt32LE(SIZE.scan, 4);
  b[SCAN.flag] = 1;
  if (run) {
    b.writeUInt32LE(startKhz >>> 0, SCAN.start);
    b.writeUInt32LE(stopKhz >>> 0, SCAN.stop);
    b.writeUInt16LE(STEP_KHZ, SCAN.step);
    b[SCAN.state] = 1;
    b.fill(1, SCAN.enables, SCAN.enables + 4); // start, stop, step, state
  } else {
    b[SCAN.enables + 3] = 1; // state only: 0
  }
  return b;
}

/** What a receiver says about its scan: the start, stop and state it holds, each where enabled. */
export function parseScanStatus(buf) {
  if (buf.length < SIZE.scan) return null;
  const on = (i) => buf[SCAN.enables + i] !== 0;
  return {
    startKhz: on(0) ? buf.readUInt32LE(SCAN.start) : null,
    stopKhz: on(1) ? buf.readUInt32LE(SCAN.stop) : null,
    running: on(3) ? buf[SCAN.state] !== 0 : null,
  };
}

/** One result packet: up to 100 { khz, uv }; `points` is null when the packet is not enabled. */
export function parseScanResult(buf) {
  if (buf.length < SIZE.scanResult || buf[RESULT.enable] === 0) return { points: null };
  const count = Math.min(buf.readUInt16LE(RESULT.count), RESULT.points);
  const points = [];
  for (let i = 0; i < count; i++) points.push({ khz: buf.readUInt32LE(RESULT.freqs + 4 * i), uv: buf.readUInt16LE(RESULT.levels + 2 * i) });
  return { points };
}

/** Ask again for the 100 points from `startKhz` on. */
export function scanReRequest(rx, startKhz, myIp) {
  const b = Buffer.alloc(SIZE.scanResult);
  b.writeUInt32LE(ID.scanResult[rx] >>> 0, 0);
  b.writeUInt32LE(SIZE.scanResult, 4);
  b.writeUInt32LE(ipToU32(myIp ?? '0.0.0.0'), H.requester);
  b.writeUInt32LE(startKhz >>> 0, RESULT.freqs);
  b.writeUInt16LE(1, RESULT.count);
  for (const off of [0x279, 0x27c, 0x280, 0x282]) b[off] = 1;
  return b;
}

/** A result packet, as a receiver sends one (for the simulator). */
export function scanResultPacket(rx, points) {
  const b = Buffer.alloc(SIZE.scanResult);
  b.writeUInt32LE(ID.scanResult[rx] >>> 0, 0);
  b.writeUInt32LE(SIZE.scanResult, 4);
  points.slice(0, RESULT.points).forEach((p, i) => {
    b.writeUInt32LE(p.khz >>> 0, RESULT.freqs + 4 * i);
    b.writeUInt16LE(Math.max(0, Math.min(0xffff, Math.round(p.uv))), RESULT.levels + 2 * i);
  });
  b.writeUInt16LE(Math.min(points.length, RESULT.points), RESULT.count);
  b.fill(1, 0x279, 0x283);
  return b;
}

/** A scan status, as a receiver sends one (for the simulator). */
export function scanStatusPacket(rx, startKhz, stopKhz, running) {
  const b = scanControl(rx, startKhz, stopKhz, true);
  b.writeUInt32LE(ID.scanStatus[rx] >>> 0, 0);
  b[SCAN.state] = running ? 1 : 0;
  return b;
}


// ---------------------------------------------------------------------------
// The receiver's own meter scales
// ---------------------------------------------------------------------------

/**
 * Where an RF level in µV sits on the receiver's log bar, 0–100: 3 µV at 11,
 * 10 at 34, 30 at 56, 100 at 79, 300 at 100. Above 300 µV is no reading.
 */
export function rfBar(uv) {
  if (uv == null) return null;
  if (uv > RF_MAX_UV) return 0;
  if (uv < 2) return uv;
  return Math.min(100, Math.round(19.509 * Math.log(uv) - 10.565)); // the bar is full from about 289 µV
}

// ---------------------------------------------------------------------------
// Identify and the receiver's sort status
// ---------------------------------------------------------------------------

/** Ask receiver `rx` to show itself. */
export function identifyRequest(rx, myIp) {
  const b = Buffer.alloc(SIZE.identify);
  b.writeUInt32LE(ID.identify[rx] >>> 0, 0);
  b.writeUInt32LE(ipToU32(myIp ?? '0.0.0.0'), H.requester);
  b.writeUInt32LE(3, 0x1f);
  b[0x2a] = 1;
  return b;
}

/** A receiver's sort status: -1 when it announces it can be sorted and identified, 3 to acknowledge an identify. */
export function parseSortStatus(buf) {
  if (buf.length < 0x2b || !buf[0x2a]) return null;
  return buf.readInt32LE(0x1f);
}

/** A sort status as a receiver sends one (for the simulator). */
export function sortStatusPacket(rx, value) {
  const b = Buffer.alloc(0x2b);
  b.writeUInt32LE(ID.sortStatus[rx] >>> 0, 0);
  b.writeInt32LE(value, 0x1f);
  b[0x2a] = 1;
  return b;
}
