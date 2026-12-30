// A simulated EM 3731 / EM 3732: answers Attrib1, Attrib2 and status requests
// and applies Attrib1 writes. Replies go to `replyPort` on the requester: the
// controller's listening port, not the port the request came from.

import dgram from 'node:dgram';
import * as P from '../em373x/packets.js';

const { H, HDR_ENABLE, HE, STATUS } = P.LAYOUT;

function defaultReceiver(i) {
  return {
    frequencyKhz: 518_200 + i * 2_400,
    userBank: Array.from({ length: P.CHANNELS_PER_BANK }, (_, n) => 518_000 + n * 400),
    name: `MIC ${i + 1}`,
    channel: 1 + i,
    bank: 1,
    display: 0,
    command: 0,
    lock: 0,
    afOut: 10,
    squelch: 5,
    booster: 0,
    clock: 1,
    rf: [120, 80],
    af: 60,
    mute: 0,
    battery: 8,
  };
}

export class FakeEm373x {
  constructor({ receivers = 2, mac = '020000373200', lowerKhz = 518_000, upperKhz = 608_000, replyPort } = {}) {
    this.mac = Buffer.from(mac, 'hex');
    this.lowerKhz = lowerKhz;
    this.upperKhz = upperKhz;
    this.replyPort = replyPort;
    this.rx = Array.from({ length: receivers }, (_, i) => defaultReceiver(i));
    this.remote = 0;
    this.remoteIp = 0;
    this.banks = Array.from({ length: P.FACTORY_BANKS }, (_, b) => Array.from({ length: 20 }, (_, n) => lowerKhz + 1000 + b * 3000 + n * 4000));
    // a receiver is always on a frequency its selected bank holds
    for (const r of this.rx) if (r.bank > 0) this.banks[r.bank - 1][r.channel - 1] = r.frequencyKhz;
    this.socket = null;
    this.received = [];
    this.silent = false;
    // scanning: one sweep in progress per receiver, blocks to leave out once, and how fast blocks go out
    this.scans = new Map();
    this.dropScanBlocks = new Set();
    this.scanBlockMs = 15;
    this.retuneWhileScanning = true;
    this.canIdentify = true;
  }

  async start(host = '127.0.0.1', port = 0) {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (msg, rinfo) => this.onMessage(msg, rinfo));
    await new Promise((r) => this.socket.bind(port, host, r));
    return this;
  }

  get port() {
    return this.socket.address().port;
  }

  animate() {
    this.timer = setInterval(() => {
      for (const r of this.rx) {
        r.rf = r.rf.map((v) => Math.max(3, Math.min(300, Math.round(v * (0.8 + Math.random() * 0.4)))));
        r.af = Math.max(0, Math.min(150, Math.round(r.af + (Math.random() - 0.5) * 40)));
      }
    }, 200);
    this.timer.unref?.();
  }

  async stop() {
    clearInterval(this.timer);
    for (const sc of this.scans.values()) clearTimeout(sc.timer);
    await new Promise((r) => (this.socket ? this.socket.close(r) : r()));
    this.socket = null;
  }

  reply(buf, rinfo) {
    if (this.silent) return;
    this.socket?.send(buf, this.replyPort ?? rinfo.port, rinfo.address);
  }

  head(buf, kind) {
    this.mac.copy(buf, H.mac);
    buf[H.remote] = this.remote;
    buf.writeUInt32BE(this.remoteIp, H.remoteIp);
    const en = HDR_ENABLE[kind];
    buf[en + HE.mac] = 1;
    buf[en + HE.remote] = 1;
    buf[en + HE.remoteIp] = 1;
  }

  onMessage(msg, rinfo) {
    const what = P.classify(msg);
    if (!what) return;
    this.received.push({ ...what, buf: msg });
    if (this.received.length > 1000) this.received.splice(0, 500); // a simulator may run for weeks
    const { kind, rx } = what;
    if (rx >= this.rx.length) return;
    if (!this.announced?.has(rx) && this.canIdentify) {
      (this.announced ??= new Set()).add(rx);
      this.reply(P.sortStatusPacket(rx, -1), rinfo);
    }
    if (kind === 'attrib1') {
      this.applyAttrib1(rx, msg, rinfo);
      this.reply(this.attrib1(rx), rinfo);
    } else if (kind === 'attrib2') this.reply(this.attrib2(rx), rinfo);
    else if (kind === 'status') this.reply(this.statusReply(rx), rinfo);
    else if (kind === 'serviceIn') this.service(msg, rinfo);
    else if (kind === 'scan') this.scanControl(rx, msg, rinfo);
    else if (kind === 'identify') {
      // acknowledged with sort status 3, and the receiver flashes
      this.identified = [...(this.identified ?? []), rx];
      this.reply(P.sortStatusPacket(rx, 3), rinfo);
    }
    else if (kind === 'scanResult') this.reSend(rx, msg.readUInt32LE(0x1f), rinfo);
  }

  // ---------------------------------------------------------------- scanning

  /** The level a scan finds at `khz`, in µV: a noise floor, the receivers' own carriers, and two others. */
  levelAt(khz) {
    const carriers = [...this.rx.map((r) => r.frequencyKhz), this.lowerKhz + 21_300, this.lowerKhz + 47_850];
    let uv = 1.5 + ((khz * 2654435761) >>> 0) / 0xffffffff;
    for (const c of carriers) uv += 260 / (1 + ((khz - c) / 60) ** 2);
    return uv;
  }

  block(from, stop) {
    const points = [];
    for (let f = from; f <= stop && points.length < 100; f += P.STEP_KHZ) points.push({ khz: f, uv: this.levelAt(f) });
    return points;
  }

  scanControl(rx, msg, rinfo) {
    const st = P.parseScanStatus(msg);
    const prev = this.scans.get(rx);
    if (prev) clearTimeout(prev.timer);
    this.scans.delete(rx);
    if (!st?.running) {
      this.reply(P.scanStatusPacket(rx, 0, 0, false), rinfo);
      return;
    }
    const { startKhz, stopKhz } = st;
    (this.lastStop ??= {})[rx] = stopKhz;
    const sc = { startKhz, stopKhz, next: startKhz, index: 0, timer: null };
    this.scans.set(rx, sc);
    this.reply(P.scanStatusPacket(rx, startKhz, stopKhz, true), rinfo);
    const tick = () => {
      if (this.scans.get(rx) !== sc) return;
      const points = this.block(sc.next, stopKhz);
      // the receiver retunes as it goes
      if (this.retuneWhileScanning) this.rx[rx].frequencyKhz = points[points.length - 1].khz;
      if (!this.dropScanBlocks.delete(sc.index)) this.reply(P.scanResultPacket(rx, points), rinfo);
      sc.index += 1;
      sc.next = points[points.length - 1].khz + P.STEP_KHZ;
      if (sc.next > stopKhz) {
        this.scans.delete(rx);
        return;
      }
      sc.timer = setTimeout(tick, this.scanBlockMs);
    };
    sc.timer = setTimeout(tick, this.scanBlockMs);
  }

  /** A block asked for again: 100 points from `fromKhz`, within the last sweep's range. */
  reSend(rx, fromKhz, rinfo) {
    const stop = this.lastStop?.[rx] ?? this.upperKhz;
    this.reply(P.scanResultPacket(rx, this.block(fromKhz, Math.min(stop, fromKhz + 99 * P.STEP_KHZ))), rinfo);
  }

  applyAttrib1(rx, msg, rinfo) {
    const en = HDR_ENABLE.attrib1;
    if (msg[en + HE.remote]) {
      // access held by another address is neither taken over nor given up
      const asker = P.ipToU32(rinfo?.address ?? '127.0.0.1');
      if (this.remote && this.remoteIp && this.remoteIp !== asker) return;
      this.remote = msg[H.remote];
      // the holder is reported as the address the request came from
      this.remoteIp = this.remote ? asker : 0;
    }
    // changes are taken only from the holder
    const changes = Object.values(P.A1).some(([, , e]) => msg[e]);
    if (changes && !(this.remote && this.remoteIp === P.ipToU32(rinfo?.address ?? '127.0.0.1'))) return;
    const r = this.rx[rx];
    for (const [key, [off, size, e]] of Object.entries(P.A1)) {
      if (!msg[e]) continue;
      if (key === 'name') r.name = P.decodeName(msg.subarray(off, off + size));
      else if (key === 'frequency') r.frequencyKhz = msg.readUInt32LE(off);
      else if (key === 'userBank') r.userBank = Array.from({ length: P.CHANNELS_PER_BANK }, (_, i) => msg.readUInt32LE(off + 4 * i));
      else if (key.startsWith('blocked')) continue;
      else r[key] = msg[off];
    }
    // storing a frequency writes it into the selected user channel
    if (msg[P.A1.frequency[2]] && r.bank === 0) r.userBank[r.channel - 1] = r.frequencyKhz;
    else if (!msg[P.A1.frequency[2]] && (msg[P.A1.bank[2]] || msg[P.A1.channel[2]])) {
      r.frequencyKhz = r.bank === 0 ? r.userBank[r.channel - 1] : this.banks[r.bank - 1][(r.channel - 1) % 20];
    }
  }

  service(msg, rinfo) {
    const len = msg.readUInt16LE(0x21);
    const text = msg.toString('latin1', 0x23, 0x23 + len);
    if (!text.startsWith('[servicecommand]version')) return;
    const mhz = (k) => (k / 1000).toFixed(3);
    const lines = [
      `Device: ${this.rx.length === 1 ? 'EM 3731' : 'EM 3732'}`,
      'IP-Address: 127.0.30.3',
      `MAC-Address: ${this.mac.toString('hex').match(/../g).join(':')}`,
      `Left Tuner Frequency Range: ${mhz(this.lowerKhz)}-${mhz(this.upperKhz)} MHz`,
      ...(this.rx.length > 1 ? [`Right Tuner Frequency Range: ${mhz(this.lowerKhz)}-${mhz(this.upperKhz)} MHz`] : []),
      'OK',
    ];
    for (const line of lines) {
      const b = Buffer.alloc(P.SIZE.serviceOut);
      b.writeUInt32LE(P.ID.serviceOut[0], 0);
      Buffer.from(`Em373x-i: ${line}\n`, 'latin1').copy(b, 0x1f, 0, 0x56);
      b[0x76] = 1;
      this.reply(b, rinfo);
    }
  }

  attrib1(rx) {
    const r = this.rx[rx];
    const b = Buffer.alloc(P.SIZE.attrib1);
    b.writeUInt32LE(P.ID.attrib1Reply[rx], 0);
    this.head(b, 'attrib1');
    const put = (key, value) => {
      const [off, size, en] = P.A1[key];
      if (Buffer.isBuffer(value)) value.copy(b, off, 0, size);
      else if (size === 4) b.writeUInt32LE(value, off);
      else b[off] = value;
      b[en] = 1;
    };
    put('frequency', r.frequencyKhz);
    const ub = Buffer.alloc(240);
    r.userBank.forEach((k, i) => ub.writeUInt32LE(k, i * 4));
    put('userBank', ub);
    put('name', P.encodeName(r.name));
    for (const k of ['channel', 'bank', 'display', 'command', 'lock', 'afOut', 'squelch', 'booster', 'clock']) put(k, r[k]);
    return b;
  }

  attrib2(rx) {
    const b = Buffer.alloc(P.SIZE.attrib2);
    b.writeUInt32LE(P.ID.attrib2Reply[rx], 0);
    this.head(b, 'attrib2');
    let i = 0;
    for (const bank of this.banks) {
      for (const k of bank) b.writeUInt32LE(k, 0x1f + 4 * i++);
      i++; // the 0 that ends a bank
    }
    b[0x576] = 1;
    return b;
  }

  statusReply(rx) {
    const r = this.rx[rx];
    const b = Buffer.alloc(P.SIZE.statusReply);
    b.writeUInt32LE(P.ID.statusReply[rx], 0);
    this.head(b, 'statusReply');
    const put = (key, value, size = 1) => {
      const [off, en] = STATUS[key];
      if (size === 4) b.writeUInt32LE(value, off);
      else if (size === 2) b.writeUInt16LE(value, off);
      else b[off] = value;
      b[en] = 1;
    };
    put('lowerKhz', this.lowerKhz, 4);
    put('upperKhz', this.upperKhz, 4);
    put('mute', r.mute);
    put('antenna', r.rf[0] >= r.rf[1] ? 1 : 0);
    put('battery', r.battery);
    put('rfA', r.rf[0], 2);
    put('rfB', r.rf[1], 2);
    put('af', r.af);
    put('afPeak', r.af > 140 ? 1 : 0);
    return b;
  }
}
