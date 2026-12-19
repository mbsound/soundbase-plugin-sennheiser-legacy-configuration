// Every receiver type a NET 1 port can carry: how its port block reads, which
// commands change it, and what its transmitter-settings record holds.
//
// Port block offsets are from the start of the block (its u16 length at 0).
// Commands: "pair" parameters carry the value twice, "single" once.

import { readFileSync } from 'node:fs';
import { rawToUv, uvToDbm, afPercent as em3532AfPercent, batteryPercent as em3532Battery, LOW_BATTERY } from './packets.js';

const G2 = JSON.parse(readFileSync(new URL('../data/net1-g2.json', import.meta.url), 'utf8'));
const at = (table, raw) => table[Math.max(0, Math.min(255, raw | 0))];
const pctToDb = (pct) => (pct > 0 ? Math.round(20 * Math.log10(pct / 100) * 10) / 10 : -60);
/** A meter reading in percent of the receiver's own scale, on the card's −100…−20 dBm bar. */
const pctToBar = (pct) => Math.round((-100 + 0.8 * pct) * 10) / 10;

export const TYPE = Object.freeze({ EM300G2: 1, EM500G2: 2, EM550G2: 3, EM3532: 4, SR300G2: 5, EWG2OLD: 11 });
export const TYPE_NAMES = Object.freeze({ 1: 'EM 300 G2', 2: 'EM 500 G2', 3: 'EM 550 G2', 4: 'EM 3532', 5: 'SR 300 IEM G2', 11: 'ew G2 (old firmware)' });

export const USER_BANK = 8; // bank "U" on the G2 receivers
export const bankLabel = (raw) => (raw === USER_BANK ? 'U' : String(raw + 1));
export const bankRaw = (label) => (label === 'U' ? USER_BANK : Number(label) - 1);

const text10 = (buf, off) => buf.toString('latin1', off, off + 10).replace(/\0.*$/s, '').trimEnd();
export const G2_NAME_CHARS = /^[+/\sA-Za-z0-9.,*)(@-]*$/;

// --- transmitter type codes reported by G2 receivers -------------------------
export const TX_TYPES = Object.freeze({ 0: 'SK 100 G2', 1: 'SK 300 G2', 2: 'SK 500 G2', 3: 'SKM 100 G2', 4: 'SKM 300 G2', 5: 'SKM 500 G2', 6: 'SKP 100 G2', 7: 'SKP 500 G2', 8: 'SKP 3000', 21: 'SKM 5200', 22: 'SK 5212' });

/** Read a G2 receiver's frequency table: 9 banks × 20 channels of kHz, `used` channels per bank. */
function g2Table(block, off, used, lowerKhz, upperKhz, bitmapOff) {
  const banks = [];
  for (let b = 0; b < 9; b++) {
    const list = [];
    for (let c = 0; c < used; c++) {
      const o = off + 4 * (b * 20 + c);
      const khz = o + 4 <= block.length ? block.readUInt32BE(o) : 0;
      const n = b * 20 + c;
      const bit = bitmapOff + (n >> 3) < block.length ? (block[bitmapOff + (n >> 3)] >> (n & 7)) & 1 : 1;
      // a clear bit marks the channel blocked
      list.push(khz && khz >= lowerKhz && khz <= upperKhz && bit ? khz : 0);
    }
    banks.push(list);
  }
  return banks;
}

// --- EM 300 / 500 / 550 G2 ----------------------------------------------------

export const EM_G2 = Object.freeze({
  squelch: ['Off', 'Low', 'Mid', 'High'],
  afOut: [-24, -18, -12, -6, 0, 6, 12, 18].map((d) => `${d > 0 ? '+' : ''}${d} dB`),
  display: ['Main', 'Frequency', 'Bank/Channel', 'Name', 'AF-Meter', 'Second RF'],
  equalizer: ['Flat', 'High Boost', 'Low Cut', 'Low Cut/High Boost'],
  offOn: ['Off', 'On'],
});

function decodeEmG2(block, { eq, channels }) {
  if (block.length < 0x42) return null;
  const lowerKhz = block.readUInt32BE(0x26);
  const upperKhz = block.readUInt32BE(0x22);
  const e = eq ? 1 : 0;
  const u8 = (k) => (k < block.length ? block[k] : null);
  const rfPct = [block.readUInt16BE(5), block.readUInt16BE(7)].map((r) => at(G2.emRfPercent, r));
  const afPct = at(G2.emAfPercent, block.readUInt16BE(3));
  const squelch = block[0x11];
  const squelchPct = [0, 12.5, 37.5, 62.5][squelch] ?? 0;
  const battery = block[9];
  return {
    kind: 'em-g2',
    name: text10(block, 0x12),
    channel: block[0x0a] + 1,
    bank: block[0x0b],
    frequencyKhz: block.readUInt32BE(0x0c),
    lowerKhz,
    upperKhz,
    stepKhz: 25,
    squelch,
    afOut: block[0x1d],
    pilot: block[0x1e],
    display: block[0x21],
    equalizer: eq ? u8(0x312) : null,
    afPeak: at(G2.emAfPercent, u8(0x312 + e) ?? 0) >= 100,
    lock: u8(0x315 + e),
    stream: [u8(0x313 + e), u8(0x314 + e)],
    banks: g2Table(block, 0x42, channels, lowerKhz, upperKhz, 0x2b),
    channelsPerBank: channels,
    rfPercent: rfPct,
    rf: rfPct.map(pctToBar),
    afPercent: afPct,
    af: pctToDb(afPct),
    lowRf: rfPct.every((p) => p < squelchPct),
    batteryPercent: battery >= 1 && battery <= 4 ? battery * 25 : null,
    batteryLow: battery === 1,
  };
}

/** EM 300 G2 command ids; the EM 500/550 G2 insert the equalizer before pilot and lock. */
const emG2Commands = (eq) => ({ preset: 6, name: 7, squelch: 8, afOut: 9, display: 0x0a, ...(eq ? { equalizer: 0x0b, pilot: 0x0c, lock: 0x0d } : { pilot: 0x0b, lock: 0x0c }) });

// --- SR 300 IEM G2 ------------------------------------------------------------

export const SR_G2 = Object.freeze({
  sensitivity: ['-24 dB', '-16 dB', '-8 dB', '0 dB'],
  mode: ['Mono', 'Stereo'],
  display: ['Frequency', 'Bank/Channel', 'Name'],
  offOn: ['Off', 'On'],
});

function decodeSrG2(block) {
  if (block.length < 0x41) return null;
  const lowerKhz = block.readUInt32BE(0x25);
  const upperKhz = block.readUInt32BE(0x21);
  const af = [block.readUInt16BE(3), block.readUInt16BE(5)].map((r) => at(G2.srAfPercent, r));
  const peaks = [block[7], block[8]].map((r) => at(G2.srAfPercent, r) >= 100);
  return {
    kind: 'sr-g2',
    name: text10(block, 0x10),
    channel: block[9] + 1,
    bank: block[0x0a],
    frequencyKhz: block.readUInt32BE(0x0b),
    lowerKhz,
    upperKhz,
    stepKhz: 25,
    sensitivity: block[0x0f],
    mode: block[0x1b],
    display: block[0x1e],
    lock: block[0x1f],
    banks: g2Table(block, 0x41, 12, lowerKhz, upperKhz, 0x2a),
    channelsPerBank: 12,
    rf: [],
    afPercent: Math.max(...af),
    afPercentLR: af,
    af: pctToDb(Math.max(...af)),
    afPeak: peaks[0] || peaks[1],
    afPeakLR: peaks,
    batteryPercent: null,
    batteryLow: false,
    transmitter: true,
  };
}

// --- EM 3532 ------------------------------------------------------------------

function decodeEm3532(block) {
  if (block.length < 24) return null;
  const full = block.length >= 0xbf;
  const lowerKhz = block.readUInt32BE(20);
  const upperKhz = block.readUInt32BE(16);
  const table = [];
  if (full) {
    for (let i = 0; i < 32; i++) {
      const khz = block.readUInt32BE(0x18 + 4 * i);
      const channel = block[0x98 + i];
      if (channel && khz >= lowerKhz && khz <= upperKhz) table.push({ index: i, channel, khz });
    }
  }
  const rfRaw = [block.readUInt16BE(5), block.readUInt16BE(7)];
  const squelch = block[15];
  const index = Math.min(block[10], 31);
  const afPct = em3532AfPercent(block.readUInt16BE(3));
  const mute = full ? block[0xb8] !== 0 : false;
  const lowRf = rfRaw.every((v) => v < squelch);
  // the block is 191 bytes; a longer one may carry a name after it
  const extra = block.length >= 0xbf + 10 ? block.subarray(0xbf, 0xbf + 10) : null;
  const reported = extra && /^[\x20-\x7e]+\0*$/.test(extra.toString('latin1').replace(/\0+$/, '\0')) ? extra.toString('latin1').replace(/\0.*$/s, '').trimEnd() : null;
  return {
    kind: 'em3532',
    ...(reported ? { name: reported } : {}),
    channelIndex: block[10],
    channelNumber: full ? block[0x98 + index] : null,
    frequencyKhz: block.readUInt32BE(11),
    lowerKhz,
    upperKhz,
    stepKhz: 5,
    table,
    squelch,
    squelchUv: rawToUv(squelch),
    mute,
    remote: full ? block[0xb9] !== 0 : null,
    standby: full ? block[0xba] !== 0 : null,
    booster: full ? block[0xbb] !== 0 : null,
    afPeak: (full ? block[0xbc] : 0) > 118,
    rf: rfRaw.map((r) => uvToDbm(rawToUv(r))),
    rfUv: rfRaw.map(rawToUv),
    afPercent: afPct,
    af: pctToDb(afPct),
    lowRf,
    batteryPercent: em3532Battery(block[9]),
    batteryLow: LOW_BATTERY.includes(block[9]),
  };
}

// --- transmitter-settings records ------------------------------------------------

/**
 * Each port's record in the controller image, initialised to "no change". Setters
 * write single fields; the record is carried in every image from then on.
 */
export const RECORD = Object.freeze({
  // byte, mask, shift for each field; values as the transmitter takes them
  em: { size: 10, init: [0x00, 0x0a, 0x80, 0xf8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff] },
  sr: { size: 12, init: [0x00, 0x0c, 0x80, 0xf8, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x80, 0x80] },
});

export function newRecord(type) {
  if (type === TYPE.EWG2OLD || !(type in TYPE_NAMES)) return null;
  return Buffer.from((type === TYPE.SR300G2 ? RECORD.sr : RECORD.em).init);
}

/** Set bits `mask << shift` of record byte `byte` to `value`. */
export function setBits(record, byte, shift, width, value) {
  const mask = ((1 << width) - 1) << shift;
  record[byte] = (record[byte] & ~mask) | ((value << shift) & mask);
}

// --- the type table ------------------------------------------------------------

export const TYPES = Object.freeze({
  [TYPE.EM300G2]: { name: TYPE_NAMES[1], decode: (b) => decodeEmG2(b, { eq: false, channels: 8 }), commands: emG2Commands(false), param: 'pair' },
  [TYPE.EM500G2]: { name: TYPE_NAMES[2], decode: (b) => decodeEmG2(b, { eq: true, channels: 20 }), commands: emG2Commands(true), param: 'pair' },
  [TYPE.EM550G2]: { name: TYPE_NAMES[3], decode: (b) => decodeEmG2(b, { eq: true, channels: 20 }), commands: emG2Commands(true), param: 'pair' },
  [TYPE.EM3532]: { name: TYPE_NAMES[4], decode: decodeEm3532, commands: { name: 0x0b, squelch: 3, remote: 4, standby: 5, booster: 6, store: 7 }, param: 'pair' },
  [TYPE.SR300G2]: { name: TYPE_NAMES[5], decode: decodeSrG2, commands: { preset: 3, name: 4, sensitivity: 5, mode: 6, display: 7, lock: 8, rfOutput: 9 }, param: 'single' },
  [TYPE.EWG2OLD]: { name: TYPE_NAMES[11], decode: () => null, commands: {}, param: 'pair' },
});

/** Decode the transmitter stream pairs a G2 receiver reports, into `tx` (kept across images). */
export function readTxStream(tx, [index, value]) {
  if (index == null) return tx;
  if (index === 0) {
    // the receiver has no transmitter facts (any more): forget the last one's
    for (const k of Object.keys(tx)) delete tx[k];
    return tx;
  }
  if (index === 1) tx.type = TX_TYPES[value] ?? 'Not available';
  else if (index >= 2 && index <= 11) {
    tx.nameBytes ??= Buffer.alloc(10, 0x20);
    tx.nameBytes[index - 2] = value;
    tx.name = tx.nameBytes.toString('latin1').replace(/\0.*$/s, '').trimEnd();
  } else if (index === 12) tx.sensitivity = (value << 24) >> 24;
  else if (index === 13) tx.pilot = value & 0x40 ? null : value & 0x80 ? 'On' : 'Off';
  else if (index === 14) tx.lock = value & 0x80 ? 'On' : 'Off';
  return tx;
}
