// One NET 1 and the receivers on its ten ports. The NET 1 is the device; each
// port is a channel, decoded and changed according to what is plugged in.
//
// Events: 'status' (status) on every image; 'lost' (Error).

import { EventEmitter } from 'node:events';
import * as P from './packets.js';
import { TYPES, TYPE, TYPE_NAMES, USER_BANK, bankLabel, readTxStream, setBits } from './types.js';
import { localAddressFor, localAddresses } from '../em373x/bus.js';
import { pluginStore } from '../common/store.js';
import { outOfRange } from '../em373x/packets.js';
import { access } from '../common/access.js';

export const MODELS = Object.freeze({ net1: { id: 'net1', name: 'NET 1', ports: P.PORTS } });
const OPEN_TIMEOUT_MS = 3000;
const LOST_AFTER_MS = 5000;

export class Net1Error extends Error {}

export class Net1Unit extends EventEmitter {
  constructor({ host, bus, myIp = null, timing = {}, store = pluginStore() } = {}) {
    super();
    this.host = host;
    this.bus = bus;
    this.myIp = myIp ?? localAddressFor(host);
    this.timing = { openTimeoutMs: OPEN_TIMEOUT_MS, lostAfterMs: LOST_AFTER_MS, ...timing };
    this.net1 = null;
    this.lastAt = 0;
    this.closed = false;
    this.hasPendingTransmitterSettings = false;
    this.reclaimed = false;
    this.store = store; // EM 3532 names: the receiver accepts a name but never reports it
    this.txSent = new Map(); // port -> { setting: label } last written to the transmitter record
    this.tx = new Map(); // port -> transmitter facts a G2 receiver reports
    // a port whose receiver changed has nothing sent to its transmitter yet, and no facts from it
    this.onPorts = (ports) => {
      for (const p of ports) {
        this.txSent.delete(p);
        this.tx.delete(p);
      }
    };
    this.onImage = ({ net1 }) => {
      this.net1 = net1;
      this.lastAt = performance.now(); // a clock correction is not silence
      const held = Boolean(net1.remote && net1.holder && this.isUs(net1.holder));
      if (net1.remote && net1.holder && !held) this.haveRemote = false;
      if (this.hasPendingTransmitterSettings && !net1.remote && !this.reclaimed) {
        // given up by another session on this computer: taken again, once, for what still waits
        this.reclaimed = true;
        this.reclaiming = this.ensureRemote().catch(() => {}).finally(() => (this.reclaiming = null));
      } else if (this.hasPendingTransmitterSettings && !held && !this.reclaiming) {
        this.hasPendingTransmitterSettings = false;
        this.bus.clearRecords(this.host);
        this.txSent.clear();
      }
      for (const p of net1.ports) {
        const d = this.decoded(p);
        if (d?.stream) readTxStream(this.txOf(p.port), d.stream);
      }
      this.emit('status', this.status);
    };
  }

  /** Whether this plugin has asked for the remote access held here, and so gives it back. */
  get haveRemote() {
    return access.asked('net1', this.host, this.bus.devicePort);
  }

  set haveRemote(on) {
    access.note('net1', this.host, this.bus.devicePort, on);
  }

  get channelCount() {
    return P.PORTS;
  }

  get warnings() {
    return this.bus.warnings ?? [];
  }

  async open() {
    await this.bus.acquire();
    if (this.closed) {
      this.bus.release();
      throw new Net1Error('the session was closed');
    }
    this.acquired = true;
    this.bus.watch(this.host);
    this.watching = true;
    this.bus.on(`from:${this.host}`, this.onImage);
    this.bus.on(`ports:${this.host}`, this.onPorts);
    try {
      await this.bus.next(this.host, this.timing.openTimeoutMs);
    } catch {
      await this.close();
      throw new Net1Error(`nothing heard from a NET 1 at ${this.host}`);
    }
    this.watchdog = setInterval(() => {
      if (performance.now() - this.lastAt > this.timing.lostAfterMs) this.lose(new Net1Error(`no image from ${this.host} for ${Math.round(this.timing.lostAfterMs / 1000)} s`));
    }, 500);
    this.watchdog.unref?.();
    return this.identity();
  }

  identity() {
    return { model: 'NET 1', modelId: 'net1', firmware: '', channelCount: P.PORTS };
  }

  txOf(port) {
    if (!this.tx.has(port)) this.tx.set(port, {});
    return this.tx.get(port);
  }

  port(n) {
    return this.net1?.ports.find((p) => p.port === n) ?? null;
  }

  decoded(p) {
    return p ? TYPES[p.type]?.decode(p.block) ?? null : null;
  }

  /** The receiver type on port `n`, or null. */
  typeOn(n) {
    return this.port(n)?.type ?? null;
  }

  get status() {
    const holder = this.net1?.holder;
    const mine = holder && this.isUs(holder);
    return {
      device: {
        name: this.net1?.name ?? '',
        remote: !this.net1?.remote ? 'Free' : holder ? (mine ? 'Held by this computer' : `Held by ${holder}`) : 'Locked',
        unitNumber: this.net1?.number ?? null,
      },
      channels: Array.from({ length: P.PORTS }, (_, i) => this.channelStatus(i + 1)),
    };
  }

  channelStatus(n) {
    const p = this.port(n);
    const type = p?.type ?? null;
    const base = { index: n - 1, type, receiver: type ? TYPE_NAMES[type] ?? `Type ${type}` : '', name: type === TYPE.EM3532 ? this.rememberedName(n) : '', rf: [], txOn: false, alerts: '', tx: { ...(this.txSent.get(n) ?? {}), ...(this.tx.get(n) ?? {}) } };
    const d = this.decoded(p);
    if (!d) return base;
    const alerts = [];
    if (d.mute) alerts.push('Muted');
    if (d.lowRf) alerts.push('Low RF');
    if (d.afPeakLR) {
      if (d.afPeakLR[0]) alerts.push('AF I Peak');
      if (d.afPeakLR[1]) alerts.push('AF II Peak');
    } else if (d.afPeak) alerts.push('AF Peak');
    if (d.batteryLow) alerts.push('Low Battery');
    if (d.standby) alerts.push('Standby');
    const preset = d.kind === 'em3532' ? (d.channelNumber ? `Ch ${d.channelNumber}` : '') : `${bankLabel(d.bank)}.${String(d.channel).padStart(2, '0')}`;
    return {
      ...base,
      ...d,
      name: d.name ?? base.name,
      frequencyMhz: d.frequencyKhz / 1000,
      lowerMhz: d.lowerKhz / 1000,
      upperMhz: d.upperKhz / 1000,
      txOn: d.transmitter ? true : !d.lowRf && !d.mute && !d.standby && (d.rfPercent ?? d.rfUv ?? [1]).some((v) => v > 0),
      preset,
      alerts: alerts.join(', '),
    };
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  isUs(ip) {
    return ip === this.myIp || ip === '127.0.0.1' || localAddresses().includes(ip);
  }

  /** Take remote access when the NET 1 does not show this computer holding it; another holder refuses the change. */
  async ensureRemote() {
    const holder = this.net1?.remote ? this.net1.holder : null;
    if (holder && !this.isUs(holder)) {
      this.haveRemote = false;
      throw new Net1Error(`another computer (${holder}) has remote access to this NET 1`);
    }
    if (holder) return;
    this.haveRemote = true;
    await this.bus.run(this.host, 0, P.CMD.enableRemote, P.ipParam(this.myIp));
    if (!this.net1?.remote || !this.net1.holder || !this.isUs(this.net1.holder)) {
      throw new Net1Error('the NET 1 did not confirm remote access for this computer');
    }
  }

  /** Run command `what` on the receiver on port `n`, then wait for a fresh image. */
  async portCommand(n, what, params) {
    const p = this.port(n);
    if (!p) throw new Net1Error(`no receiver on port ${n}`);
    const t = TYPES[p.type];
    const id = t?.commands[what];
    if (id == null) throw new Net1Error(`the ${TYPE_NAMES[p.type] ?? 'receiver'} on port ${n} has no ${what} setting`);
    // the command is addressed by the port number the block itself carries
    if (!this.decoded(p) || !p.block[2]) throw Object.assign(new Net1Error(`the receiver on port ${n} is not reporting; the change was not sent`), { unavailable: true });
    await this.ensureRemote();
    const now = this.port(n);
    if (now?.type !== p.type || !now.block[2]) throw new Net1Error(`the receiver on port ${n} was changed meanwhile; the change was not sent`);
    await this.bus.run(this.host, now.block[2], id, params);
    await this.bus.next(this.host, 1000).catch(() => {});
    return this.status;
  }

  /** A one-byte setting, sent twice or once as the receiver type expects. */
  setByte(n, what, value) {
    const single = TYPES[this.typeOn(n)]?.param === 'single';
    return this.portCommand(n, what, single ? Buffer.from([value & 0xff]) : P.pairParam(value));
  }

  async setName(n, text) {
    const type = this.typeOn(n);
    if (!/^[\x20-\x7e]*$/.test(String(text))) throw new Net1Error('the name may use plain letters, digits and punctuation only');
    if (String(text).length > 10) throw new Net1Error('the name is at most 10 characters');
    const name = Buffer.alloc(10, 0);
    Buffer.from(String(text), 'latin1').copy(name, 0, 0, 10);
    let params;
    if (type === TYPE.EM3532 || type === TYPE.SR300G2) params = Buffer.concat([name, Buffer.alloc(1)]);
    else params = Buffer.concat([name, name, Buffer.alloc(1)]); // EM G2: the name twice, then a NUL
    const status = await this.portCommand(n, 'name', params);
    if (type === TYPE.EM3532) this.store.set('em3532Names', this.nameKey(n), String(text).slice(0, 10));
    return this.status ?? status;
  }

  /** Where an EM 3532 name is remembered: the NET 1 (its unit number, else address) and the port. */
  nameKey(n) {
    return `${this.host}${this.net1?.number ? `#${this.net1.number}` : ''}/port${n}`;
  }

  rememberedName(n) {
    return this.store.get('em3532Names', this.nameKey(n)) ?? '';
  }

  /** Tune: a frequency in the receiver's table selects that entry; any other is stored (EM 3532: current entry; G2: user bank). */
  async setFrequency(n, mhz) {
    const c = this.channelStatus(n);
    if (!c.type || c.frequencyKhz == null) throw new Net1Error(`no tunable receiver on port ${n}`);
    if (!(c.lowerKhz > 0 && c.upperKhz > c.lowerKhz)) throw new Net1Error(`the receiver on port ${n} has not reported its tuning range`);
    let khz = Math.round(mhz * 1000);
    // off the receiver's grid, the next step up is taken
    if (khz % c.stepKhz) khz = khz - (khz % c.stepKhz) + c.stepKhz;
    if (!(khz >= c.lowerKhz && khz <= c.upperKhz)) throw new Net1Error(`port ${n}: ${outOfRange(mhz, c.lowerKhz, c.upperKhz)}`);
    if (c.kind === 'em3532') {
      const hit = c.table.find((e) => e.khz === khz);
      const entry = hit ?? { index: Math.min(c.channelIndex, 31), channel: c.channelNumber || Math.min(c.channelIndex, 31) + 1, khz };
      return this.storeEm3532(n, entry.index, entry.channel, khz);
    }
    const found = this.findG2Preset(c, khz);
    if (found) return this.selectG2Preset(n, found.bank, found.channel);
    const channel = c.bank === USER_BANK ? c.channel : 1;
    return this.g2Preset(n, USER_BANK, channel, khz);
  }

  findG2Preset(c, khz) {
    const order = [c.bank, 0, 1, 2, 3, 4, 5, 6, 7, USER_BANK].filter((b, i, a) => a.indexOf(b) === i);
    for (const bank of order) {
      const i = (c.banks?.[bank] ?? []).indexOf(khz);
      if (i >= 0) return { bank, channel: i + 1 };
    }
    return null;
  }

  /** Choose a G2 bank (raw, 8 = U) and channel (1-based): the receiver takes the entry's stored frequency. */
  selectG2Preset(n, bank, channel) {
    const c = this.channelStatus(n);
    if (channel > c.channelsPerBank) throw new Net1Error(`bank ${bankLabel(bank)} has ${c.channelsPerBank} channels`);
    const khz = c.banks?.[bank]?.[channel - 1];
    if (!khz) throw new Net1Error(`bank ${bankLabel(bank)} channel ${channel} is empty or blocked`);
    return this.g2Preset(n, bank, channel, khz);
  }

  g2Preset(n, bank, channel, khz) {
    const one = Buffer.alloc(6);
    one[0] = bank;
    one[1] = channel - 1;
    one.writeUInt32BE(khz >>> 0, 2);
    const single = TYPES[this.typeOn(n)].param === 'single';
    return this.portCommand(n, 'preset', single ? one : Buffer.concat([one, one]));
  }

  /** Choose a G2 bank: the current channel number if that bank has it, else the bank's first usable channel. */
  selectG2Bank(n, bank) {
    const c = this.channelStatus(n);
    const list = c.banks?.[bank] ?? [];
    const keep = c.channel && list[c.channel - 1] ? c.channel : list.findIndex((k) => k > 0) + 1;
    if (!keep) throw new Net1Error(`bank ${bankLabel(bank)} holds no usable channel`);
    return this.selectG2Preset(n, bank, keep);
  }

  /** EM 3532: store a frequency in a table entry and make it current; the channel number goes 0-based. */
  storeEm3532(n, index, channel, khz) {
    return this.portCommand(n, 'store', P.storeParam(index, Math.max(0, channel - 1), khz));
  }

  /** EM 3532: choose one of its table's channels. */
  selectEm3532Channel(n, channel) {
    const e = this.channelStatus(n).table?.find((x) => x.channel === channel);
    if (!e) throw new Net1Error(`the EM 3532 on port ${n} has no channel ${channel}`);
    return this.storeEm3532(n, e.index, e.channel, e.khz);
  }

  /**
   * Change one field of the port's transmitter record; the receiver hands it to
   * its transmitter at the next sync. There is no read-back, so the value shown
   * is the one last set here.
   */
  async setTransmitter(n, field, byte, shift, width, value, label) {
    await this.ensureRemote();
    const record = this.bus.record(this.host, n);
    if (!record) throw new Net1Error(`the receiver on port ${n} takes no transmitter settings`);
    setBits(record, byte, shift, width, value);
    this.hasPendingTransmitterSettings = true;
    this.reclaimed = false;
    this.txSent.set(n, { ...(this.txSent.get(n) ?? {}), [field]: label });
    return this.status;
  }

  async setTransmitterByte(n, field, byte, value, label) {
    await this.ensureRemote();
    const record = this.bus.record(this.host, n);
    if (!record) throw new Net1Error(`the receiver on port ${n} takes no transmitter settings`);
    record[byte] = value & 0xff;
    this.hasPendingTransmitterSettings = true;
    this.reclaimed = false;
    this.txSent.set(n, { ...(this.txSent.get(n) ?? {}), [field]: label });
    return this.status;
  }

  /** The NET 1's own name: up to 19 bytes of UTF-8. */
  async setNet1Name(text) {
    // up to 19 bytes, never cutting a character in two
    let str = String(text);
    while (Buffer.byteLength(str, 'utf8') > 19) str = [...str].slice(0, -1).join('');
    const name = Buffer.from(str, 'utf8');
    await this.ensureRemote();
    const params = Buffer.alloc(20);
    name.copy(params);
    await this.bus.run(this.host, 0, P.CMD.setNet1Name, params);
    await this.bus.until(this.host, (x) => x.name === name.toString('utf8').trim(), 3000, 'name change').catch(() => {});
    return this.status;
  }

  /** `lost`: the NET 1 has gone quiet, so there is no one to give remote access back to. */
  async close({ lost = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.watchdog);
    this.bus.off(`from:${this.host}`, this.onImage);
    this.bus.off(`ports:${this.host}`, this.onPorts);
    // give back remote access this plugin asked for, unless another computer holds it now
    if (!lost && this.net1) {
      // a request still on its way is waited for, then given back
      const other = this.net1.remote && this.net1.holder && !this.isUs(this.net1.holder);
      const ours = this.haveRemote && !other;
      // the note goes first: another session here may ask again as soon as access is free
      this.haveRemote = false;
      const done = ours ? this.bus.run(this.host, 0, P.CMD.disableRemote, Buffer.alloc(0), { timeoutMs: 1000 }).catch(() => (this.haveRemote = true)) : this.bus.idle();
      await Promise.race([done, new Promise((r) => setTimeout(r, 4000).unref?.())]);
    }
    if (this.watching) this.bus.unwatch(this.host);
    this.watching = false;
    if (this.acquired) this.bus.release();
    this.acquired = false;
  }

  lose(err) {
    if (this.closed) return;
    this.close({ lost: true });
    this.emit('lost', err);
  }
}
