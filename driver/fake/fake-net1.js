// A simulated NET 1 with one of every receiver type on its ports: multicasts
// (here, unicasts to `replyPort`) its image every 100 ms, answers commands
// placed in a controller's image, and keeps the transmitter records it is sent.

import dgram from 'node:dgram';
import * as P from '../net1/packets.js';
import { TYPE, USER_BANK } from '../net1/types.js';

const LOWER = 518_000;
const UPPER = 554_000;

/** The default line-up: port -> type. */
export const DEFAULT_PORTS = Object.freeze({ 1: TYPE.EM3532, 2: TYPE.EM3532, 3: TYPE.EM300G2, 4: TYPE.EM500G2, 5: TYPE.EM550G2, 6: TYPE.SR300G2, 7: TYPE.EWG2OLD });

function g2Banks(seed, used) {
  // banks 1–8 hold factory presets, U starts as a copy of bank 1
  const banks = Array.from({ length: 9 }, (_, b) => Array.from({ length: 20 }, (_, c) => (c < used ? LOWER + 1_000 + seed * 100 + b * 100 + c * 1_700 : 0)));
  banks[USER_BANK] = banks[0].map((k, c) => (c < used ? k + 25 : 0));
  return banks;
}

function receiver(port, type) {
  const g2 = type !== TYPE.EM3532;
  const used = type === TYPE.EM300G2 ? 8 : type === TYPE.SR300G2 ? 12 : 20;
  return {
    type,
    address: port,
    name: g2 ? `G2 ${port}` : '',
    rf: [90, 80],
    af: 120,
    battery: g2 ? 3 : 3,
    // EM 3532
    frequencyKhz: LOWER + 2_000 + port * 1_800,
    table: Array.from({ length: 32 }, (_, n) => ({ channel: n < 20 ? n + 1 : 0, khz: n < 20 ? LOWER + 2_000 + port * 1_800 + n * 1_000 : 0 })),
    channelIndex: 0,
    squelch: 40,
    mute: 0,
    standby: 0,
    booster: 0,
    remote: 0,
    // G2
    banks: g2 ? g2Banks(port, used) : null,
    bank: 0,
    channel: 0,
    g2Squelch: 1,
    afOut: 4,
    pilot: 1,
    display: 0,
    equalizer: 0,
    lock: 0,
    sensitivity: 3,
    mode: 1,
    txIndex: 0,
  };
}

export class FakeNet1 {
  constructor({ ports = DEFAULT_PORTS, base = 7, replyPort, name = 'NET1 SIM' } = {}) {
    this.base = base;
    this.name = name;
    this.replyPort = replyPort;
    this.answer = { device: 0, error: 0, cmd: 0 };
    this.remote = 0;
    this.holder = [0, 0, 0, 0];
    this.receivers = new Map(Object.entries(ports).map(([p, t]) => [Number(p), receiver(Number(p), t)]));
    for (const r of this.receivers.values()) if (r.banks) r.frequencyKhz = r.banks[0][0];
    this.commands = [];
    this.records = new Map(); // port -> last record received
    this.silent = false;
    this.clearDelayMs = 150;
    this.clearing = null;
  }

  async start(host = '127.0.0.1') {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (m) => this.onMessage(m));
    await new Promise((r) => this.socket.bind(0, host, r));
    this.timer = setInterval(() => this.send(), 100);
    this.timer.unref?.();
    return this;
  }

  get port() {
    return this.socket.address().port;
  }

  animate() {
    this.anim = setInterval(() => {
      for (const r of this.receivers.values()) {
        r.rf = r.rf.map((v) => Math.max(0, Math.min(255, Math.round(v + (Math.random() - 0.5) * 30))));
        r.af = Math.max(0, Math.min(255, Math.round(r.af + (Math.random() - 0.5) * 60)));
      }
    }, 200);
    this.anim.unref?.();
  }

  async stop() {
    clearInterval(this.timer);
    clearInterval(this.anim);
    clearTimeout(this.clearing);
    await new Promise((r) => this.socket.close(r));
  }

  onMessage(msg) {
    if (msg.length < P.HEADER) return;
    const image = msg.subarray(P.HEADER);
    for (const d of P.parseDownlinks(image)) {
      let i = 0;
      for (const p of d.ports) {
        const r = this.receivers.get(p.port);
        if (!r || r.type === TYPE.EWG2OLD) continue;
        if (d.records[i]) this.records.set(p.port, Buffer.from(d.records[i]));
        i += 1;
      }
    }
    const cmd = P.parsePcImage(image);
    if (!cmd) return;
    if (!cmd.id && !cmd.target) {
      // the echo goes a moment after the command does
      if ((this.answer.cmd || this.answer.device) && !this.clearing) {
        this.clearing = setTimeout(() => {
          this.answer = { device: 0, error: 0, cmd: 0 };
          this.clearing = null;
        }, this.clearDelayMs);
      }
      return;
    }
    if (this.clearing) return;
    if (cmd.dest !== this.base || (this.answer.cmd === cmd.id && this.answer.device === cmd.target)) return;
    this.commands.push(cmd);
    if (this.commands.length > 1000) this.commands.splice(0, 500); // a simulator may run for weeks
    this.answer = { device: cmd.target, error: this.apply(cmd), cmd: cmd.id };
  }

  apply({ target, id, params }) {
    if (target === 0) {
      if (id === P.CMD.enableRemote) {
        this.remote = 1;
        this.holder = [...params.subarray(0, 4)];
      } else if (id === P.CMD.disableRemote) {
        this.remote = 0;
        this.holder = [0, 0, 0, 0];
      } else if (id === P.CMD.setNet1Name) this.name = params.toString('utf8').replace(/\0.*$/s, '');
      return 0;
    }
    const r = [...this.receivers.values()].find((x) => x.address === target);
    if (!r) return 2;
    if (!this.remote) return 5; // receivers take commands only from the remote holder
    const v = params[0];
    const text = () => params.toString('latin1', 0, 10).replace(/\0.*$/s, '');
    if (r.type === TYPE.EM3532) {
      if (id === 7) {
        const [index, chan0] = params;
        const khz = params.readUInt32BE(2);
        if (index >= 32 || khz < LOWER || khz > UPPER) return 3;
        r.table[index] = { channel: chan0 + 1, khz };
        r.channelIndex = index;
        r.frequencyKhz = khz;
      } else if (id === 0x0b) r.name = text();
      else if (id === 3) r.squelch = v;
      else if (id === 4) r.remote = v;
      else if (id === 5) r.standby = v;
      else if (id === 6) r.booster = v;
      else return 4;
      return 0;
    }
    if (r.type === TYPE.SR300G2) {
      if (id === 3) return this.preset(r, params);
      const field = { 4: 'name', 5: 'sensitivity', 6: 'mode', 7: 'display', 8: 'lock' }[id];
      if (!field) return 4;
      r[field] = field === 'name' ? text() : v;
      return 0;
    }
    const eq = r.type !== TYPE.EM300G2;
    if (id === 6) return this.preset(r, params);
    const field = { 7: 'name', 8: 'g2Squelch', 9: 'afOut', 0x0a: 'display', ...(eq ? { 0x0b: 'equalizer', 0x0c: 'pilot', 0x0d: 'lock' } : { 0x0b: 'pilot', 0x0c: 'lock' }) }[id];
    if (!field) return 4;
    r[field] = field === 'name' ? text() : v;
    return 0;
  }

  preset(r, params) {
    const [bank, chan0] = params;
    const khz = params.readUInt32BE(2);
    if (bank > USER_BANK || khz < LOWER || khz > UPPER) return 3;
    if (bank === USER_BANK) r.banks[USER_BANK][chan0] = khz;
    else if (r.banks[bank][chan0] !== khz) return 3; // factory presets cannot be changed
    r.bank = bank;
    r.channel = chan0;
    r.frequencyKhz = khz;
    return 0;
  }

  blockFor(r) {
    if (r.type === TYPE.EWG2OLD) return null;
    if (r.type === TYPE.EM3532) return this.em3532Block(r);
    if (r.type === TYPE.SR300G2) return this.srBlock(r);
    return this.emG2Block(r);
  }

  em3532Block(r) {
    const blk = Buffer.alloc(0xbf);
    blk.writeUInt16BE(blk.length, 0);
    blk[2] = r.address;
    blk.writeUInt16BE(r.af, 3);
    blk.writeUInt16BE(r.rf[0] + 60, 5);
    blk.writeUInt16BE(r.rf[1] + 60, 7);
    blk[9] = r.battery;
    blk[10] = r.channelIndex;
    blk.writeUInt32BE(r.frequencyKhz, 11);
    blk[15] = r.squelch;
    blk.writeUInt32BE(UPPER, 16);
    blk.writeUInt32BE(LOWER, 20);
    r.table.forEach((t, n) => {
      blk.writeUInt32BE(t.khz, 0x18 + 4 * n);
      blk[0x98 + n] = t.channel;
    });
    blk[0xb8] = r.mute;
    blk[0xb9] = r.remote;
    blk[0xba] = r.standby;
    blk[0xbb] = r.booster;
    blk[0xbc] = r.af > 240 ? 120 : 0;
    return blk;
  }

  writeBanks(blk, r, tableOff, bitmapOff) {
    for (let b = 0; b < 9; b++) {
      for (let c = 0; c < 20; c++) {
        const k = r.banks[b][c];
        blk.writeUInt32BE(k, tableOff + 4 * (b * 20 + c));
        // a set bit marks the channel usable
        if (k) blk[bitmapOff + ((b * 20 + c) >> 3)] |= 1 << ((b * 20 + c) & 7);
      }
    }
  }

  emG2Block(r) {
    const eq = r.type !== TYPE.EM300G2 ? 1 : 0;
    const blk = Buffer.alloc(0x317 + eq);
    blk.writeUInt16BE(blk.length, 0);
    blk[2] = r.address;
    blk.writeUInt16BE(r.af, 3);
    blk.writeUInt16BE(r.rf[0], 5);
    blk.writeUInt16BE(r.rf[1], 7);
    blk[9] = r.battery;
    blk[0x0a] = r.channel;
    blk[0x0b] = r.bank;
    blk.writeUInt32BE(r.frequencyKhz, 0x0c);
    blk[0x11] = r.g2Squelch;
    Buffer.from(r.name.padEnd(10, ' '), 'latin1').copy(blk, 0x12, 0, 10);
    blk[0x1d] = r.afOut;
    blk[0x1e] = r.pilot;
    blk[0x21] = r.display;
    blk.writeUInt32BE(UPPER, 0x22);
    blk.writeUInt32BE(LOWER, 0x26);
    this.writeBanks(blk, r, 0x42, 0x2b);
    if (eq) blk[0x312] = r.equalizer;
    blk[0x312 + eq] = r.af > 250 ? 200 : 20;
    // the transmitter stream: one (index, value) pair per image
    const name = Buffer.from('HANDHELD  ', 'latin1');
    const stream = [[1, 4], ...[...name].map((ch, i) => [2 + i, ch]), [12, 0xf6], [13, 0x80], [14, 0]];
    const [si, sv] = stream[r.txIndex++ % stream.length];
    blk[0x313 + eq] = si;
    blk[0x314 + eq] = sv;
    blk[0x315 + eq] = r.lock;
    return blk;
  }

  srBlock(r) {
    const blk = Buffer.alloc(0x313);
    blk.writeUInt16BE(blk.length, 0);
    blk[2] = r.address;
    blk.writeUInt16BE(r.af, 3);
    blk.writeUInt16BE(Math.max(0, r.af - 20), 5);
    blk[7] = r.af;
    blk[8] = r.af;
    blk[9] = r.channel;
    blk[0x0a] = r.bank;
    blk.writeUInt32BE(r.frequencyKhz, 0x0b);
    blk[0x0f] = r.sensitivity;
    Buffer.from(r.name.padEnd(10, ' '), 'latin1').copy(blk, 0x10, 0, 10);
    blk[0x1b] = r.mode;
    blk[0x1e] = r.display;
    blk[0x1f] = r.lock;
    blk.writeUInt32BE(UPPER, 0x21);
    blk.writeUInt32BE(LOWER, 0x25);
    this.writeBanks(blk, r, 0x41, 0x2a);
    return blk;
  }

  image() {
    const a = Buffer.from([0, 6, 0, 1, 1, 0]);
    const b = Buffer.alloc(P.COMMAND_BLOCK);
    b.writeUInt16BE(P.COMMAND_BLOCK, 0);
    const c = Buffer.alloc(0x60);
    c.writeUInt16BE(c.length, 0);
    const blocks = [];
    for (let port = 1; port <= P.PORTS; port++) {
      const r = this.receivers.get(port);
      if (!r) continue;
      c.writeUInt16BE(r.type, 2 + 4 * (port - 1));
      // a type with no data still takes a (minimal) block in the walk
      blocks.push(this.blockFor(r) ?? Buffer.from([0, 3, r.address]));
    }
    const image = Buffer.concat([a, b, c, ...blocks]);
    image[P.NET1.answerDevice] = this.answer.device;
    image.writeUInt16BE(this.answer.error, P.NET1.answerError);
    image.writeUInt16BE(this.answer.cmd, P.NET1.answerCmd);
    image[P.NET1.remote] = this.remote;
    Buffer.from(this.holder).copy(image, P.NET1.holder);
    image.writeUInt32LE(4711, P.NET1.number);
    Buffer.from(this.name + '\0', 'utf8').copy(image, P.NET1.name);
    return image;
  }

  send() {
    if (this.silent || !this.replyPort) return;
    for (const d of P.datagrams(this.image(), this.base, 0, { pad: false })) this.socket.send(d, this.replyPort, '127.0.0.1');
  }
}
