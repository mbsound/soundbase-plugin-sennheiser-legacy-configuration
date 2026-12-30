// One EM 3731 / EM 3732 on the network: polls each of its receivers over the
// shared UDP bus and turns what comes back into the plugin's normalized status.
//
// Events:
//   'status' (status)  after every status reply
//   'lost'   (Error)   the receiver stopped answering; this object is finished

import { EventEmitter } from 'node:events';
import * as P from './packets.js';
import { logOnce, hex } from '../common/log.js';
import { localAddressFor, localAddresses } from './bus.js';
import { access } from '../common/access.js';

export const MODELS = Object.freeze({
  em3731: { id: 'em3731', name: 'EM 3731', receivers: 1, com: false },
  em3732: { id: 'em3732', name: 'EM 3732', receivers: 2, com: false },
  em3732com: { id: 'em3732com', name: 'EM 3732 COM', receivers: 2, com: true },
});

/** The product for a model name as the receiver advertises it ("EM3732", "EM3732Cmd", "EM3731-II"…). */
export function modelFromAdvert(text) {
  const t = String(text ?? '').toLowerCase().replace(/[\s_-]/g, '');
  if (/em3731/.test(t)) return MODELS.em3731;
  if (/em3732(cmd|com)/.test(t)) return MODELS.em3732com;
  if (/em3732/.test(t)) return MODELS.em3732;
  return null;
}

const STATUS_EVERY_MS = 500;
/** How long a receiver may take over one sweep, and to answer a scan request. */
export const SCAN_TIMEOUT_MS = 400_000;
const SCAN_ANSWER_MS = 8000;
const FULL_EVERY_MS = 5000;
const LOST_AFTER_TICKS = 13;
const OPEN_TIMEOUT_MS = 3000;
const REPLY_TIMEOUT_MS = 500;
const REMOTE_TRIES = 6;
const WRITE_CONFIRM_MS = 3000;

export class Em373xError extends Error {}
/** An error for a receiver that is gone or did not answer (as opposed to one that said no). */
const gone = (message) => Object.assign(new Em373xError(message), { unavailable: true });

/** 1–3 is a two-segment battery (1 = empty, the low-battery alarm), 4–9 a five-segment one (4 = empty). */
export function batteryPercent(index) {
  if (index >= 1 && index <= 3) return (index - 1) * 50;
  if (index >= 4 && index <= 9) return (index - 4) * 20;
  return null;
}

export class Em373xUnit extends EventEmitter {
  constructor({ host, model, bus, myIp = null, timing = {} } = {}) {
    super();
    this.host = host;
    this.model = model;
    this.bus = bus;
    this.myIp = myIp ?? localAddressFor(host);
    this.timing = { statusEveryMs: STATUS_EVERY_MS, fullEveryMs: FULL_EVERY_MS, openTimeoutMs: OPEN_TIMEOUT_MS, replyTimeoutMs: REPLY_TIMEOUT_MS, writeConfirmMs: WRITE_CONFIRM_MS, ...timing };
    this.rx = Array.from({ length: model.receivers }, () => ({ a1: {}, banks: null, st: {}, missed: 0, silent: false, scanning: false }));
    this.header = {};
    this.mac = null;
    this.timers = [];
    this.closed = false;
    this.onPacket = (p) => this.handle(p);
  }

  /** Whether this plugin has asked for the remote access held here, and so gives it back. */
  get haveRemote() {
    return access.asked('em373x', this.host, this.bus.devicePort);
  }

  set haveRemote(on) {
    access.note('em373x', this.host, this.bus.devicePort, on);
  }

  get channelCount() {
    return this.model.receivers;
  }

  get warnings() {
    return this.bus.warnings ?? [];
  }

  async open() {
    await this.bus.acquire();
    if (this.closed) {
      this.bus.release();
      throw new Em373xError('the session was closed');
    }
    this.acquired = true;
    this.bus.on(`from:${this.host}`, this.onPacket);
    try {
      const first = this.rx.map((_, r) => this.waitFor('attrib1Reply', r, this.timing.openTimeoutMs).then(() => true, () => false));
      await this.requestAll();
      const answered = await Promise.all(first);
      if (this.closed) throw new Em373xError('the session was closed');
      if (!answered[0]) throw new Em373xError(`the receiver at ${this.host} did not answer`);
      if (answered.includes(false)) logOnce(`em373x-rx2:${this.host}`, 'warn', `EM 373x at ${this.host}: receiver 1 answered, receiver 2 did not`);
      if (answered.includes(false)) throw new Em373xError(`only one receiver answered at ${this.host}: an EM 3731 has to be added as an EM 3731`);
      // a moment for the status stream, which carries the tuning range, to start
      if (!this.rx[0].st.lowerKhz) await this.waitFor('statusReply', 0, 1000).catch(() => {});
      this.deviceInfo = await this.readDeviceInfo().catch(() => ({}));
      if (this.closed) throw new Em373xError('the session was closed');
    } catch (err) {
      await this.close();
      throw err instanceof Em373xError ? err : new Em373xError(`the receiver at ${this.host} did not answer (${err.message})`);
    }
    this.timers.push(setInterval(() => this.tick(), this.timing.statusEveryMs));
    this.timers.push(setInterval(() => this.requestAll().catch(() => {}), this.timing.fullEveryMs));
    for (const t of this.timers) t.unref?.();
    return this.identity();
  }

  identity() {
    const st = this.rx[0].st;
    const band = st.lowerKhz && st.upperKhz ? P.bandOf(st.lowerKhz, st.upperKhz) : null;
    const typeII = band?.typeII ?? false;
    return {
      model: `${this.model.name}${typeII ? '-II' : ''}`,
      modelId: this.model.id,
      firmware: '',
      channelCount: this.model.receivers,
      band: band?.name ?? null,
      typeII,
      mac: this.mac,
    };
  }

  /** The receiver's own description, from the version command on its service channel. */
  readDeviceInfo(timeoutMs = 3000) {
    return new Promise((resolve) => {
      const lines = [];
      const on = (text) => {
        for (const line of String(text).split(/\r?\n/)) {
          const bare = line.replace(/^Em373x-i:\s*/i, '').trim();
          if (bare === 'OK' || /Error:/i.test(bare)) return finish();
          if (bare) lines.push(line);
        }
      };
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        this.off('serviceLine', on);
        resolve(P.parseVersionLines(lines));
      };
      const t = setTimeout(finish, timeoutMs);
      this.on('serviceLine', on);
      this.send(P.serviceCommand(P.VERSION_COMMAND)).catch(finish);
    });
  }

  async requestAll() {
    for (let r = 0; r < this.model.receivers; r++) {
      await this.send(P.attrib1Request(r, this.myIp));
      await this.send(P.attrib2Request(r, this.myIp));
      await this.send(P.statusRequest(r));
    }
  }

  send(buf) {
    return this.bus.send(this.host, buf);
  }

  tick() {
    if (this.closed) return;
    for (const r of this.rx) r.missed += 1;
    const missed = Math.min(...this.rx.map((r) => r.missed));
    if (missed >= LOST_AFTER_TICKS) return this.lose(new Em373xError(`no status from ${this.host} for ${Math.round((missed * this.timing.statusEveryMs) / 1000)} s`));
    // one receiver of two gone quiet: its last readings are not shown as current (what it can tune to stays)
    for (const r of this.rx) {
      if (r.missed < LOST_AFTER_TICKS || r.silent || r.scanning) continue;
      r.silent = true;
      r.st = { lowerKhz: r.st.lowerKhz, upperKhz: r.st.upperKhz };
      this.emit('status', this.status);
    }
    for (let r = 0; r < this.model.receivers; r++) this.send(P.statusRequest(r)).catch(() => {});
  }

  handle({ kind, rx, buf }) {
    if (this.closed) return;
    if (kind === 'serviceOut') {
      const line = P.parseServiceLine(buf);
      if (line != null) this.emit('serviceLine', line);
      return;
    }
    if (rx >= this.model.receivers) return;
    if (kind === 'sortStatus') {
      const v = P.parseSortStatus(buf);
      if (v === -1) this.rx[rx].canIdentify = true;
      if (v != null) this.emit('sortStatus', rx, v);
      return;
    }
    if (kind === 'scanStatus') {
      const st = P.parseScanStatus(buf);
      if (st) this.emit('scanStatus', rx, st);
      return;
    }
    if (kind === 'scanResult') {
      const { points } = P.parseScanResult(buf);
      if (points) this.emit('scanResult', rx, points);
      return;
    }
    const r = this.rx[rx];
    let parsed = null;
    if (kind === 'attrib1Reply') parsed = P.parseAttrib1(buf);
    else if (kind === 'attrib2Reply') parsed = P.parseAttrib2(buf);
    else if (kind === 'statusReply') parsed = P.parseStatus(buf);
    else return;
    if (!parsed) {
      logOnce(`em373x-unparsed:${this.host}:${kind}:${buf.length}`, 'warn', `EM 373x at ${this.host}: ${kind} could not be read, ${hex(buf)}`);
      return;
    }
    if (parsed.header.mac) this.mac = parsed.header.mac;
    if (parsed.header.remote != null) this.header.remote = parsed.header.remote;
    if (parsed.header.remoteIp !== undefined) this.header.remoteIp = parsed.header.remoteIp;
    else if (parsed.header.remote === false) this.header.remoteIp = null;
    // a packet that shows access free may be a late one; one that names another holder settles it
    if (this.remoteHolder) this.haveRemote = false;
    const { header, ...values } = parsed;
    if (kind === 'attrib1Reply') Object.assign(r.a1, values);
    else if (kind === 'attrib2Reply') r.banks = values.banks;
    else {
      Object.assign(r.st, values);
      r.missed = 0;
      r.silent = false;
    }
    this.emit(kind, rx);
    if (kind === 'statusReply' || kind === 'attrib1Reply') this.emit('status', this.status);
  }

  // Waiters are created before the request that answers them is sent; if that
  // send fails they are abandoned, so each is marked handled up front.
  waitFor(kind, rx, ms) {
    const p = this.waiter(kind, rx, ms);
    p.catch(() => {});
    return p;
  }

  waiter(kind, rx, ms) {
    return new Promise((resolve, reject) => {
      const on = (r) => {
        if (r !== rx) return;
        clearTimeout(t);
        this.off(kind, on);
        resolve();
      };
      const t = setTimeout(() => {
        this.off(kind, on);
        reject(gone(`no ${kind} from ${this.host} within ${ms} ms`));
      }, ms);
      this.on(kind, on);
    });
  }

  /** Whether another computer holds remote access: its address, else null. */
  get remoteHolder() {
    if (!this.header.remote || !this.header.remoteIp) return null;
    const ip = this.header.remoteIp;
    return ip === this.myIp || localAddresses().includes(ip) ? null : ip;
  }

  // -------------------------------------------------------------------------
  // Normalized status
  // -------------------------------------------------------------------------

  get status() {
    const ident = this.identity();
    return {
      device: {
        model: ident.model,
        band: ident.band,
        typeII: ident.typeII,
        mac: this.mac ? this.mac.match(/../g).join(':').toUpperCase() : '',
        remoteHolder: this.remoteHolder,
        info: this.deviceInfo ?? {},
        lowerMhz: this.rx[0].st.lowerKhz ? this.rx[0].st.lowerKhz / 1000 : null,
        upperMhz: this.rx[0].st.upperKhz ? this.rx[0].st.upperKhz / 1000 : null,
      },
      channels: this.rx.map((r, i) => this.channelStatus(r, i)),
    };
  }

  channelStatus(r, i) {
    const a = r.a1;
    const s = r.st;
    const bankLabel = a.bank === 0 ? 'U' : a.bank != null ? String(a.bank) : '';
    const muted = s.mute != null && s.mute !== 0;
    const tx = s.mute != null && !muted;
    const alerts = [];
    if (s.afPeak) alerts.push('AF Peak');
    if (s.battery === 1) alerts.push('Low Battery');
    if (muted) alerts.push('Muted');
    if (r.silent) alerts.push('No Answer');
    return {
      index: i,
      name: a.name ?? '',
      frequencyMhz: a.frequencyKhz ? a.frequencyKhz / 1000 : 0,
      bank: a.bank,
      channel: a.channel,
      preset: bankLabel && a.channel ? `${bankLabel}.${String(a.channel).padStart(2, '0')}` : '',
      rf: [s.rfA, s.rfB].map((v) => (v == null || v > P.RF_MAX_UV ? null : P.uvToDbm(v))),
      rfUv: [s.rfA ?? null, s.rfB ?? null],
      // the receiver's own meters: RF on its log µV bar (0–100), AF as deviation in % (0–150)
      rfBar: [P.rfBar(s.rfA), P.rfBar(s.rfB)],
      deviation: s.af == null || muted ? null : s.af > 150 ? 0 : s.af,
      userBank: a.userBank ?? [],
      canIdentify: Boolean(r.canIdentify),
      antenna: muted ? null : s.antenna === 1 ? 'A' : s.antenna === 0 ? 'B' : null,
      af: s.af == null || muted ? null : P.afToDb(s.af > 150 ? 0 : s.af),
      afPercent: s.af == null || s.af > 150 ? null : s.af,
      afPeak: Boolean(s.afPeak),
      mute: muted,
      txOn: tx,
      batteryPercent: tx ? batteryPercent(s.battery) : null,
      batteryLow: s.battery === 1,
      squelchUv: a.squelch == null ? null : P.squelchUv(a.squelch),
      squelchRaw: a.squelch,
      afOutDb: a.afOut == null ? null : a.afOut - 10,
      display: P.DISPLAY_MODES[a.display] ?? '',
      command: P.COMMAND_MODES[a.command] ?? '',
      lock: a.lock == null ? '' : a.lock ? 'On' : 'Off',
      booster: a.booster == null ? '' : a.booster ? 'On' : 'Off',
      clock: P.CLOCKS[a.clock] ?? '',
      commandStatus: this.model.com && s.cmdCom != null ? (s.cmdCom ? 'On' : 'Off') : '',
      commandStatusAf: this.model.com && s.cmdAf != null ? (s.cmdAf ? 'On' : 'Off') : '',
      alerts: alerts.join(', '),
      lowerMhz: s.lowerKhz ? s.lowerKhz / 1000 : null,
      upperMhz: s.upperKhz ? s.upperKhz / 1000 : null,
      banks: r.banks,
      userBank: a.userBank ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  /** Take remote access: granted once the receiver reports it held, and by us. */
  async ensureRemote() {
    const holder = this.remoteHolder;
    if (holder) throw new Em373xError(`another computer (${holder}) has remote access to this receiver`);
    if (this.header.remote && this.header.remoteIp) return;
    this.haveRemote = true;
    for (let i = 0; i < REMOTE_TRIES; i++) {
      if (this.closed) throw gone('the receiver is offline; the change was not sent');
      const granted = this.until('attrib1Reply', 0, () => this.header.remote === true, this.timing.replyTimeoutMs);
      await this.send(P.remoteAccess(true, this.myIp));
      try {
        await granted;
      } catch {
        continue;
      }
      if (this.remoteHolder) throw new Em373xError(`another computer (${this.remoteHolder}) has remote access to this receiver`);
      if (!this.header.remoteIp) throw new Em373xError('the receiver did not report who holds remote access');
      return;
    }
    throw gone(`the receiver at ${this.host} did not grant remote access`);
  }

  /** Change Attrib1 fields of receiver `rx` (0-based) and wait for the receiver to report them. */
  async write(rx, fields) {
    if (this.closed) throw gone('the receiver is offline; the change was not sent');
    if ('frequency' in fields && !(fields.frequency > 0)) throw new Em373xError('that is not a frequency the receiver can tune');
    await this.ensureRemote();
    if (this.closed) throw gone('the receiver is offline; the change was not sent');
    // a reply to the regular poll can arrive at any time, so only one that shows the new values confirms
    const shows = () => Object.entries(fields).every(([k, v]) => {
      const a = this.rx[rx].a1;
      if (k === 'name') return a.name === P.decodeName(v);
      if (k === 'frequency') return a.frequencyKhz === v;
      if (k === 'userBank') return (a.userBank ?? []).every((khz, i) => khz === v.readUInt32LE(4 * i));
      if (k in P.A1 && !Buffer.isBuffer(v)) return a[k] === v;
      return true;
    });
    const confirmed = this.until('attrib1Reply', rx, shows, this.timing.writeConfirmMs);
    await this.send(P.attrib1Write(rx, fields));
    await this.send(P.attrib1Request(rx, this.myIp));
    await confirmed;
    return this.status;
  }

  until(kind, rx, test, ms) {
    const p = this.untilWaiter(kind, rx, test, ms);
    p.catch(() => {});
    return p;
  }

  untilWaiter(kind, rx, test, ms) {
    return new Promise((resolve, reject) => {
      const on = (r) => {
        if (r !== rx || !test()) return;
        clearTimeout(t);
        this.off(kind, on);
        resolve();
      };
      const t = setTimeout(() => {
        this.off(kind, on);
        reject(gone(`the receiver at ${this.host} did not take the change within ${ms} ms`));
      }, ms);
      this.on(kind, on);
    });
  }

  /**
   * Where a frequency already sits in the receiver's banks: the current bank
   * first, then factory banks 1–6, then the user bank. Returns { bank, channel } or null.
   */
  findPreset(rx, khz) {
    const r = this.rx[rx];
    const banks = [r.a1.userBank ?? [], ...(r.banks ?? [])]; // index 0 = U, 1–6 = factory
    const order = [r.a1.bank ?? 1, 1, 2, 3, 4, 5, 6, 0].filter((b, i, a) => a.indexOf(b) === i);
    for (const bank of order) {
      const list = banks[bank] ?? [];
      for (let i = 0; i < list.length; i++) if (list[i] === khz && !P.isBlocked(r.a1, bank, i + 1)) return { bank, channel: i + 1 };
    }
    return null;
  }

  /**
   * Tune a receiver. A frequency that is in a bank selects that bank and
   * channel; any other is stored in the user bank, on the current channel when
   * the user bank is selected, else on channel 1.
   */
  async setFrequency(rx, mhz) {
    const r = this.rx[rx];
    // a limit of 0 is one the receiver has not reported
    const lo = r.st.lowerKhz || this.rx[0].st.lowerKhz || 470000;
    const hi = r.st.upperKhz || this.rx[0].st.upperKhz || 960000;
    const khz = Math.round((mhz * 1000) / P.STEP_KHZ) * P.STEP_KHZ;
    if (!(khz >= lo && khz <= hi)) throw new Em373xError(P.outOfRange(mhz, lo, hi));
    // a bank may have been changed at the receiver since its tables were read: read them again if it lands elsewhere
    for (let i = 0; i < 2; i++) {
      const preset = this.findPreset(rx, khz);
      if (!preset) break;
      await this.retuned(rx, await this.write(rx, { bank: preset.bank, channel: preset.channel }), khz);
      if (r.a1.frequencyKhz === khz) return this.status;
      await this.readBanks(rx);
    }
    const channel = r.a1.bank === 0 && r.a1.channel ? r.a1.channel : 1;
    return this.write(rx, { bank: 0, channel, frequency: khz });
  }

  /** Read receiver `rx`'s bank tables again. */
  async readBanks(rx) {
    const fresh = ['attrib1Reply', 'attrib2Reply'].map((kind) => this.waitFor(kind, rx, this.timing.replyTimeoutMs));
    await this.send(P.attrib1Request(rx, this.myIp));
    await this.send(P.attrib2Request(rx, this.myIp));
    await Promise.allSettled(fresh);
  }

  /** The frequency a bank and channel hold, in kHz, if known. */
  presetFrequency(rx, bank, channel) {
    const r = this.rx[rx];
    const list = bank === 0 ? r.a1.userBank : r.banks?.[bank - 1];
    return list?.[channel - 1] || null;
  }

  /** Choose a bank; the receiver keeps or picks a channel in it and retunes. */
  async selectBank(rx, bank) {
    await this.write(rx, { bank });
    return this.retuned(rx, this.status, this.presetFrequency(rx, bank, this.rx[rx].a1.channel));
  }

  /** Choose a channel of the current bank; the receiver retunes to what it holds. */
  async selectChannel(rx, channel) {
    const bank = this.rx[rx].a1.bank ?? 1;
    const list = bank === 0 ? this.rx[rx].a1.userBank : this.rx[rx].banks?.[bank - 1];
    const label = bank === 0 ? 'U' : bank;
    if (list && !(list[channel - 1] > 0)) throw new Em373xError(`bank ${label} has no channel ${channel}`);
    if (P.isBlocked(this.rx[rx].a1, bank, channel)) throw new Em373xError(`channel ${channel} of bank ${label} is blocked`);
    await this.write(rx, { channel });
    return this.retuned(rx, this.status, this.presetFrequency(rx, bank, channel));
  }

  /**
   * After a bank or channel change the receiver retunes a moment later: ask
   * for its settings a few times until the frequency has moved (to `want`,
   * when the bank tables say what to expect).
   */
  async retuned(rx, status, want) {
    const before = this.rx[rx].a1.frequencyKhz;
    const moved = () => (want ? this.rx[rx].a1.frequencyKhz === want : this.rx[rx].a1.frequencyKhz !== before);
    for (let i = 0; i < 5 && !moved() && !this.closed; i++) {
      const reply = this.until('attrib1Reply', rx, moved, 250);
      await this.send(P.attrib1Request(rx, this.myIp)).catch(() => {});
      await reply.catch(() => {});
    }
    return this.closed ? status : this.status;
  }

  /**
   * Flash receiver `rx`. A receiver offers this once it has announced that it
   * can be sorted; it acknowledges, and is asked once more if it does not.
   */
  async identify(rx) {
    if (this.closed) throw gone('the receiver is offline; nothing was sent');
    if (!this.rx[rx].canIdentify) throw new Em373xError(`receiver ${rx + 1} has not said it can be identified`);
    for (let i = 0; i < 2; i++) {
      const ack = this.untilEvent('sortStatus', (r, v) => r === rx && v === 3, 200, 'the identify request');
      await this.send(P.identifyRequest(rx, this.myIp));
      try {
        await ack;
        return this.status;
      } catch {
        /* asked once more */
      }
    }
    throw gone(`receiver ${rx + 1} at ${this.host} did not acknowledge the identify request`);
  }

  /** Store `khz` as user-bank channel `channel` (1–60); the whole list goes in one write. */
  async setUserChannel(rx, channel, khz) {
    const list = [...(this.rx[rx].a1.userBank ?? [])];
    if (list.length !== P.CHANNELS_PER_BANK) throw gone('the receiver has not reported its user bank yet');
    list[channel - 1] = khz;
    const buf = Buffer.alloc(P.CHANNELS_PER_BANK * 4);
    list.forEach((k, i) => buf.writeUInt32LE((k || 0) >>> 0, 4 * i));
    return this.write(rx, { userBank: buf });
  }

  // -------------------------------------------------------------------------
  // Fast scan
  // -------------------------------------------------------------------------

  /** The range receiver `rx` can scan, in kHz: its own tuning range. */
  scanRange(rx) {
    const st = this.rx[rx]?.st ?? {};
    return { lowerKhz: st.lowerKhz || this.rx[0].st.lowerKhz || 0, upperKhz: st.upperKhz || this.rx[0].st.upperKhz || 0 };
  }

  /**
   * Sweep receiver `rx` (0-based) from `startKhz` to `stopKhz` in 25 kHz steps.
   * Resolves { levels: Map(kHz → µV), filled } once the receiver has sent the
   * point at the stop frequency; blocks it did not send are asked for again,
   * and any still missing are left out of `levels` (`filled` counts them).
   * The receiver retunes while it scans, so it is not usable meanwhile.
   */
  async scan(rx, startKhz, stopKhz, { cancelled = () => false, timeoutMs = SCAN_TIMEOUT_MS } = {}) {
    if (this.closed) throw gone('the receiver is offline; the scan was not started');
    await this.ensureRemote();
    if (this.closed) throw gone('the receiver is offline; the scan was not started');
    const levels = new Map();
    let ended = false;
    this.rx[rx].scanning = true; // it may have no status to send meanwhile
    const onResult = (r, points) => {
      if (r !== rx || ended) return;
      const last = points[points.length - 1];
      // a block is kept only whole (100 points) or when it ends the sweep
      if (points.length !== 100 && !(last && last.khz === stopKhz)) return;
      for (const p of points) if (p.khz >= startKhz && p.khz <= stopKhz) levels.set(p.khz, p.uv);
    };
    this.on('scanResult', onResult);
    try {
      // the receiver echoes the range it took on; a state of 0 is a refusal
      const accepted = this.untilEvent('scanStatus', (r, st) => r === rx && (st.startKhz === startKhz || st.stopKhz === stopKhz), SCAN_ANSWER_MS, 'the scan request');
      await this.send(P.scanControl(rx, startKhz, stopKhz, true));
      const [, st] = await accepted;
      if (st.running === false) throw new Em373xError(`receiver ${rx + 1} at ${this.host} refused the scan`);
      // done when the point at the stop arrives, an empty block arrives, or the receiver reports the scan stopped
      await new Promise((resolve, reject) => {
        const finish = (fn) => {
          clearTimeout(timer);
          clearInterval(poll);
          this.off('scanResult', onEnd);
          this.off('scanStatus', onStop);
          fn();
        };
        const onEnd = (r, points) => {
          if (r === rx && (points.length === 0 || points[points.length - 1]?.khz === stopKhz)) finish(resolve);
        };
        const onStop = (r, s) => {
          if (r === rx && s.running === false) finish(resolve);
        };
        const poll = setInterval(() => {
          if (cancelled() || this.closed) finish(resolve);
        }, 100);
        const timer = setTimeout(() => finish(() => reject(gone(`receiver ${rx + 1} at ${this.host} did not finish its scan within ${Math.round(timeoutMs / 1000)} s`))), timeoutMs);
        this.on('scanResult', onEnd);
        this.on('scanStatus', onStop);
      });
      ended = cancelled() || this.closed;
      // blocks that did not arrive are asked for twice, half a second apart
      for (let round = 0; round < 2 && !ended; round++) {
        const gaps = scanGaps(levels, startKhz, stopKhz);
        if (!gaps.length) break;
        for (const g of gaps) await this.send(P.scanReRequest(rx, g, this.myIp)).catch(() => {});
        await new Promise((r) => setTimeout(r, 500));
      }
      const expected = (stopKhz - startKhz) / P.STEP_KHZ + 1;
      return { levels, filled: Math.max(0, expected - levels.size) };
    } finally {
      ended = true;
      this.rx[rx].scanning = false;
      this.off('scanResult', onResult);
    }
  }

  /** Tell receiver `rx` to stop scanning. */
  async stopScan(rx) {
    if (this.closed) return;
    await this.send(P.scanControl(rx, 0, 0, false)).catch(() => {});
  }

  /** The next `kind` event whose arguments pass `test`, as an array of them. */
  untilEvent(kind, test, ms, what) {
    const p = new Promise((resolve, reject) => {
      const on = (...args) => {
        if (!test(...args)) return;
        clearTimeout(t);
        this.off(kind, on);
        resolve(args);
      };
      const t = setTimeout(() => {
        this.off(kind, on);
        reject(gone(`no answer from ${this.host} to ${what} within ${Math.round(ms / 1000)} s`));
      }, ms);
      this.on(kind, on);
    });
    p.catch(() => {});
    return p;
  }

  /** `lost`: the receiver has gone quiet, and may not hear that it is given back. */
  async close({ lost = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    // give back only what is still ours
    const heard = this.header.remote != null;
    const unnamed = this.header.remote && !this.header.remoteIp;
    if (heard && this.haveRemote && !this.remoteHolder && !unnamed) await this.send(P.remoteAccess(false, this.myIp)).catch(() => {});
    // after a dropout, or never having heard the receiver, the note stays for the next session
    if (heard && !lost) this.haveRemote = false;
    this.bus.off(`from:${this.host}`, this.onPacket);
    if (this.acquired) this.bus.release();
    this.acquired = false;
  }

  lose(err) {
    if (this.closed) return;
    this.close({ lost: true });
    this.emit('lost', err);
  }
}


/** The first frequency of each 100-point block (2.5 MHz) with a point missing. */
export function scanGaps(levels, startKhz, stopKhz) {
  const gaps = [];
  for (let block = startKhz; block <= stopKhz; block += 100 * P.STEP_KHZ) {
    for (let f = block; f < block + 100 * P.STEP_KHZ && f <= stopKhz; f += P.STEP_KHZ) {
      if (!levels.has(f)) {
        gaps.push(block);
        break;
      }
    }
  }
  return gaps;
}
