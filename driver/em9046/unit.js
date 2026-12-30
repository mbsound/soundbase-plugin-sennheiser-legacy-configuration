// One EM 9046 (Digital 9000 receiver mainframe, up to eight receiver channels).
//
// The receiver is a tree of key-value-coded objects reached over GNUstep
// Distributed Objects on TCP 9046. Settings are polled as one batch of key
// paths; meters are one data block for all eight channels, polled quickly
// (or observed, if the receiver does not answer a direct read of it).
//
// Events: 'status' (status) after every poll; 'lost' (Error).

import { logOnce, hex } from '../common/log.js';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { connect, NSNull, NSNumber } from './gsdo.js';
import { outOfRange } from '../em373x/packets.js';
import { access } from '../common/access.js';

export const PORT = 9046;
export const CHANNELS = 8;
export const NOT_FITTED = 'EMReceiverNotAvailable';
export const STEP_KHZ = 25;
export const NAME_LENGTH = 8;
export const NAME_CHARS = /^[A-Z0-9+,|/*;<=># -]*$/;
export const DEVICE_NAME_CHARS = /^[ a-zA-Z0-9$_)(~]*$/;

const ch = (n, k) => `mainframe.channel_${n}.${k}`;

/** Per-channel settings that are an index into a list the receiver supplies. */
export const INDEXED = Object.freeze([
  { key: 'cmdmode', label: 'Command Mode', group: 'audio' },
  { key: 'encryption', label: 'Encryption', group: 'rf' },
  // stored by the receiver and taken by the transmitter when it next syncs
  { key: 'handheld.gain', label: 'Gain', group: 'txSync', unit: 'dB' },
  { key: 'handheld.lowcut', label: 'Low Cut', group: 'txSync', unit: 'Hz' },
  { key: 'handheld.view', label: 'Display', group: 'txSync' },
  { key: 'handheld.lock', label: 'Lock', group: 'txSync' },
  { key: 'handheld.emulation', label: 'Cable Emulation', group: 'txSync' },
  { key: 'handheld.rfMode', label: 'RF Mode', group: 'txSync' },
]);

const CHANNEL_KEYS = [
  'type', 'handheld.name', 'state.selectedItem', 'alert', 'handheld.batteryLifetime', 'handheld.batteryState',
  'handheld.rfModeActive', 'handheld.encryptionActive', 'presets.frequency', 'presets.presetlist.selectedItem',
  'presets.presetlist.index', 'handheld.afSource.item', ...INDEXED.map((i) => `${i.key}.index`),
];
/** Channel states a user may choose; "monitoring" is the channel scanning. */
export const USER_STATES = Object.freeze(['normal', 'standby']);
export const SCANNING = 'monitoring';

/** The receiver's alert, as short card text. */
export function alertText(raw) {
  const t = String(raw ?? '');
  if (/Encryption/.test(t)) return 'Encryption Error';
  if (/booster/i.test(t)) return 'Booster Error';
  return ''; // "peak" is shown from the meter flag
}

/** Which bank a preset list belongs to: the text before the first "." of its first item, else the user bank. */
export function presetBank(items) {
  const first = String(items?.[0] ?? '');
  return first.includes('.') ? first.slice(0, first.indexOf('.')) : 'U';
}
const LIST_KEYS = ['state.items', 'presets.presetlist.items', ...INDEXED.map((i) => `${i.key}.items`)];
export const SLOTS = 2;
export const XLRS = 8;
const out = (slot, k) => `mainframe.audioout_${slot}.${k}`;
/** Every output level a slot has: [key prefix, label suffix]. */
export const OUTPUT_LEVELS = Object.freeze([...Array.from({ length: XLRS }, (_, i) => [`xlr${i + 1}`, `XLR ${i + 1}`]), ['multicore', 'Multicore']]);
export const ANALOG_CARD = 'EMAudioOutAnalog';
export const DIGITAL_CARD = 'EMAudioOutDigital';

const DEVICE_KEYS = [
  'mainframe.network.name', 'mainframe.versions.software', 'mainframe.ophours', 'mainframe.remoteip',
  'mainframe.boosterManager.activeRange.minFrequency', 'mainframe.boosterManager.activeRange.maxFrequency',
  'mainframe.boosterManager.frequencyRanges.index', 'mainframe.wordclock.index', 'mainframe.datetime',
  'mainframe.cascade.position', 'mainframe.cascade.topID',
  'mainframe.network.ipv4.current.ipaddr', 'mainframe.network.ipv4.current.netmask', 'mainframe.network.ipv4.current.gateway',
  'mainframe.network.ether.lan1', 'mainframe.network.ether.lan2',
];
export const LEVELS = 'mainframe.levelinput.input';
/** Points per scan chunk, and how long a chunk may go without a new point. */
const SCAN_CHUNK = 80;
const SCAN_IDLE_MS = 10_000;
/** What is fitted where: read before anything that depends on it. */
const TYPE_KEYS = [...Array.from({ length: CHANNELS }, (_, i) => ch(i + 1, 'type')), ...Array.from({ length: SLOTS }, (_, i) => out(i + 1, 'type'))];
const isDoException = (err) => err?.exceptionName != null;

/** One channel's meter record: flags, AF, RF A, RF B, diversity quality. */
export function parseLevels(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 + 8 * CHANNELS) return null;
  const half = (b) => (b >> 1) - 127.5;
  return Array.from({ length: CHANNELS }, (_, i) => {
    const r = buf.subarray(4 + 8 * i, 12 + 8 * i);
    return {
      afPeak: (r[0] & 0x01) !== 0,
      mute: (r[0] & 0x02) !== 0,
      commandSwitch: (r[0] & 0x40) !== 0,
      af: half(r[1]),
      rf: [half(r[2]), half(r[3])],
      quality: [r[4] >> 5, (r[4] >> 1) & 0x07],
      // while the channel scans: the number of the point just measured
      scanStep: ((r[6] & 0x03) << 8) | r[7],
    };
  });
}

/** Battery state 1–5 is 0–4 bars (2 = the low-battery warning); 0 is no reading. */
export const batteryPercent = (state) => (state >= 1 && state <= 5 ? (state - 1) * 25 : null);

const plain = (v) => (v === NSNull || v == null ? null : v instanceof NSNumber ? v.valueOf() : v);
const str = (v) => (plain(v) == null ? '' : String(plain(v)));
const int = (v) => (Number.isFinite(Number(plain(v))) && plain(v) !== '' && plain(v) != null ? Number(plain(v)) : null);
const list = (v) => (Array.isArray(plain(v)) ? plain(v).map(str) : []);

export class Em9046Error extends Error {}
const gone = (message) => Object.assign(new Em9046Error(message), { unavailable: true });

export class Em9046Unit extends EventEmitter {
  constructor({ host, port = PORT, timing = {}, connectOptions = {} } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.timing = { pollMs: 1000, levelsMs: 200, timeoutMs: 5000, ...timing };
    this.connectOptions = connectOptions;
    this.values = {};
    this.lists = {};
    this.levels = null;
    this.closed = false;
    this.shape = 0; // counts changes to what is fitted and what can be chosen
    this.timers = [];
    this.levelMode = 'poll';
    this.unknown = new Set(); // key paths this receiver does not have
    this.busy = {};
    this.failures = {};
  }

  /** Whether this plugin has asked for the remote access held here, and so gives it back. */
  get haveRemote() {
    return access.asked('em9046', this.host, this.port);
  }

  set haveRemote(on) {
    access.note('em9046', this.host, this.port, on);
  }

  get channelCount() {
    return CHANNELS;
  }

  async open() {
    try {
      const client = await connect({ host: this.host, port: this.port, timeoutMs: this.timing.timeoutMs, ...this.connectOptions });
      if (this.closed) {
        client.close();
        throw new Em9046Error('the session was closed');
      }
      this.client = client;
      client.on('disconnect', () => this.lose(new Em9046Error(`the receiver at ${this.host} closed the connection`)));
      client.connection.on('requestError', (err) => logOnce(`em9046-req:${this.host}:${err.message}`, 'warn', `EM 9046 at ${this.host}: a message could not be read (${err.message})`));
      client.on('error', (err) => this.lose(new Em9046Error(`the connection to ${this.host} failed (${err.message})`)));
      await client.rootProxy();
      // what is fitted decides which keys exist: read that first
      Object.assign(this.values, await this.readMany(TYPE_KEYS));
      const lists = await this.readMany(this.listPaths());
      for (const [k, v] of Object.entries(lists)) this.lists[k] = list(v);
      await this.readPresetFrequencies();
      await this.poll();
      await this.pollLevels();
      if (this.closed) throw new Em9046Error('the session was closed');
    } catch (err) {
      await this.close();
      throw err instanceof Em9046Error ? err : new Em9046Error(`could not open the receiver at ${this.host} (${err.message})`);
    }
    // a tick is skipped while the previous read of its kind is still out
    const every = (ms, kind, fn) => {
      const t = setInterval(() => {
        if (this.busy[kind] || this.closed) return;
        this.busy[kind] = true;
        fn().then(() => (this.failures[kind] = 0), (e) => this.onPollError(kind, e)).finally(() => (this.busy[kind] = false));
      }, ms);
      t.unref?.();
      this.timers.push(t);
    };
    every(this.timing.pollMs, 'poll', () => this.poll());
    every(this.timing.levelsMs, 'levels', () => this.pollLevels());
    return this.identity();
  }

  identity() {
    return { model: 'EM 9046', modelId: 'em9046', firmware: str(this.values['mainframe.versions.software']), channelCount: CHANNELS };
  }

  /**
   * Read many key paths at once. A receiver may refuse a whole batch for one
   * key it does not have; then each is read alone, and those it refuses are
   * left out from then on.
   */
  async readMany(paths) {
    const wanted = paths.filter((p) => !this.unknown.has(p));
    if (!wanted.length) return {};
    try {
      return await this.client.dictionaryWithValuesForKeyPaths(wanted);
    } catch (err) {
      if (!isDoException(err)) throw err;
    }
    const got = {};
    for (const p of wanted) {
      try {
        got[p] = await this.client.valueForKeyPath(p);
      } catch (err) {
        if (!isDoException(err)) throw err;
        this.unknown.add(p);
        logOnce(`em9046-unknown:${this.host}:${p}`, 'info', `EM 9046 at ${this.host}: refused key ${p} (${err.reason ?? err.message})`);
      }
    }
    return got;
  }

  fittedChannels() {
    return Array.from({ length: CHANNELS }, (_, i) => i + 1).filter((n) => this.fitted(n));
  }

  analogSlots() {
    return Array.from({ length: SLOTS }, (_, i) => i + 1).filter((sl) => str(this.values[out(sl, 'type')]) === ANALOG_CARD);
  }

  listPaths() {
    const paths = ['mainframe.wordclock.items', 'mainframe.boosterManager.frequencyRanges.items'];
    for (const n of this.fittedChannels()) for (const k of LIST_KEYS) paths.push(ch(n, k));
    for (const sl of this.analogSlots()) for (const [k] of OUTPUT_LEVELS) paths.push(out(sl, `${k}.level.items`));
    return paths;
  }

  pollPaths() {
    const paths = [...DEVICE_KEYS];
    for (const n of this.fittedChannels()) {
      for (const k of CHANNEL_KEYS) if (k !== 'type') paths.push(ch(n, k));
      paths.push(ch(n, 'presets.presetlist.items'));
    }
    for (const sl of this.analogSlots()) for (const [k] of OUTPUT_LEVELS) paths.push(out(sl, `${k}.level.selectedItem`));
    return paths;
  }

  /** Each fitted channel's preset frequencies (kHz), for its current preset bank. */
  async readPresetFrequencies(channels = this.fittedChannels()) {
    this.presetFrequencies ??= {};
    const path = (n) => ch(n, `presets.frequencyArray.${presetBank(this.lists[ch(n, 'presets.presetlist.items')])}`);
    const got = await this.readMany(channels.map(path));
    for (const n of channels) {
      const v = plain(got[path(n)]);
      this.presetFrequencies[n] = Array.isArray(v) ? v.map((x) => int(x)) : [];
    }
  }

  /** What was known of modules and cards that have been fitted, swapped or removed is read afresh. */
  async readTypes() {
    const types = await this.readMany(TYPE_KEYS);
    const moved = Object.keys(types).filter((k) => str(types[k]) !== str(this.values[k]));
    if (!moved.length) return;
    const prefixes = moved.map((k) => k.slice(0, -'type'.length));
    const stale = (k) => prefixes.some((p) => k.startsWith(p));
    for (const known of [this.values, this.lists]) for (const k of Object.keys(known)) if (stale(k)) delete known[k];
    for (const k of [...this.unknown]) if (stale(k)) this.unknown.delete(k);
    Object.assign(this.values, types);
    const lists = await this.readMany(this.listPaths().filter(stale));
    for (const [k, v] of Object.entries(lists)) this.lists[k] = list(v);
    await this.readPresetFrequencies();
    this.shape += 1;
  }

  async poll() {
    await this.readTypes();
    const got = await this.readMany(this.pollPaths());
    Object.assign(this.values, got);
    // a channel whose preset list has changed (another bank) gets its frequencies read again
    const changed = [];
    for (const n of this.fittedChannels()) {
      const key = ch(n, 'presets.presetlist.items');
      if (!(key in got)) continue;
      const items = list(got[key]);
      if (JSON.stringify(items) !== JSON.stringify(this.lists[key] ?? [])) {
        this.lists[key] = items;
        changed.push(n);
      }
    }
    if (changed.length) {
      await this.readPresetFrequencies(changed);
      this.shape += 1;
    }
    this.emit('status', this.status);
  }

  /** Meters: read directly while the receiver answers that with data, else observed. */
  async pollLevels() {
    if (this.levelMode === 'observe') return;
    let levels = null;
    let raw;
    try {
      raw = plain(await this.client.valueForKeyPath(LEVELS));
      levels = parseLevels(raw);
    } catch (err) {
      if (!isDoException(err)) throw err;
      raw = `refused (${err.reason ?? err.message})`;
    }
    if (!levels) logOnce(`em9046-levels:${this.host}`, 'info', `EM 9046 at ${this.host}: meters could not be read directly (${Buffer.isBuffer(raw) ? hex(raw) : typeof raw === 'string' ? raw : JSON.stringify(raw)?.slice(0, 200)}); observing them instead`);
    if (levels) {
      this.levels = levels;
      this.emit('meters', this.status);
      return;
    }
    // no data from a direct read: the receiver only pushes its meters
    await this.client.addObserver(LEVELS, (kp, change) => {
      const next = parseLevels(plain(change?.new));
      if (!next) return;
      this.levels = next;
      if (!this.closed) this.emit('meters', this.status);
    });
    this.levelMode = 'observe';
  }

  onPollError(kind, err) {
    this.failures[kind] = (this.failures[kind] ?? 0) + 1;
    // meters alone failing does not end a session whose settings still answer
    if (kind === 'poll' && this.failures.poll >= 3) this.lose(new Em9046Error(`the receiver at ${this.host} stopped answering (${err.message})`));
  }

  // -------------------------------------------------------------------------

  get status() {
    const v = this.values;
    return {
      device: {
        name: str(v['mainframe.network.name']).trim(), // a receiver may pad names with spaces
        firmware: str(v['mainframe.versions.software']),
        hours: int(v['mainframe.ophours']) == null ? null : Math.floor(int(v['mainframe.ophours']) / 3600),
        remoteHolder: this.remoteHolder,
        minMhz: int(v['mainframe.boosterManager.activeRange.minFrequency']) / 1000 || null,
        maxMhz: int(v['mainframe.boosterManager.activeRange.maxFrequency']) / 1000 || null,
        wordClock: this.deviceItem('mainframe.wordclock', int(v['mainframe.wordclock.index'])),
        range: this.deviceItem('mainframe.boosterManager.frequencyRanges', int(v['mainframe.boosterManager.frequencyRanges.index'])),
        dateTime: str(v['mainframe.datetime']),
        cascadePosition: int(v['mainframe.cascade.position']),
        cascadeTop: str(v['mainframe.cascade.topID']),
        ipAddress: str(v['mainframe.network.ipv4.current.ipaddr']),
        netmask: str(v['mainframe.network.ipv4.current.netmask']),
        gateway: str(v['mainframe.network.ipv4.current.gateway']),
        lan1: str(v['mainframe.network.ether.lan1']),
        lan2: str(v['mainframe.network.ether.lan2']),
        slots: Array.from({ length: SLOTS }, (_, i) => ({
          card: str(v[out(i + 1, 'type')]),
          levels: Object.fromEntries(OUTPUT_LEVELS.map(([k]) => [k, str(v[out(i + 1, `${k}.level.selectedItem`)])])),
        })),
      },
      channels: Array.from({ length: CHANNELS }, (_, i) => this.channelStatus(i + 1)),
    };
  }

  fitted(n) {
    const t = str(this.values[ch(n, 'type')]);
    return t !== '' && t !== NOT_FITTED;
  }

  channelStatus(n) {
    const v = (k) => this.values[ch(n, k)];
    const lv = this.levels?.[n - 1] ?? null;
    const fitted = this.fitted(n);
    const tx = fitted && lv != null && !lv.mute;
    const battery = int(v('handheld.batteryState'));
    const alert = alertText(v('alert'));
    const alerts = [];
    if (!fitted) alerts.push('No Receiver');
    else {
      if (lv?.mute) alerts.push('Muted');
      if (lv?.afPeak) alerts.push('AF Peak');
      if (battery === 2) alerts.push('Low Battery');
      if (alert) alerts.push(alert);
    }
    const indexed = Object.fromEntries(INDEXED.map((x) => [x.key, this.itemAt(n, x.key, int(v(`${x.key}.index`)))]));
    return {
      index: n - 1,
      fitted,
      type: str(v('type')),
      name: str(v('handheld.name')).trim(),
      frequencyMhz: (int(v('presets.frequency')) ?? 0) / 1000,
      preset: str(v('presets.presetlist.selectedItem')),
      state: str(v('state.selectedItem')),
      presetIndex: int(v('presets.presetlist.index')),
      afSource: str(v('handheld.afSource.item')),
      commandSwitch: tx ? (lv.commandSwitch ? 'Pressed' : 'Released') : '',
      diversity: tx ? `A ${lv.quality[0]} / B ${lv.quality[1]}` : '',
      rf: fitted && lv ? lv.rf : [],
      af: tx ? lv.af : null,
      afPeak: Boolean(lv?.afPeak),
      mute: Boolean(lv?.mute),
      quality: tx ? Math.round((Math.max(...lv.quality) / 7) * 100) : null,
      txOn: tx,
      batteryPercent: tx ? batteryPercent(battery) : null,
      batteryLow: battery === 2,
      batteryLifetime: str(v('handheld.batteryLifetime')),
      rfModeActive: str(v('handheld.rfModeActive')),
      encryptionActive: int(v('handheld.encryptionActive')) ? 'On' : int(v('handheld.encryptionActive')) === 0 ? 'Off' : '',
      indexed,
      alerts: alerts.join(', '),
    };
  }

  deviceItem(prefix, index) {
    const items = this.lists[`${prefix}.items`] ?? [];
    return index == null ? '' : items[index] ?? '';
  }

  deviceItems(prefix) {
    return this.lists[`${prefix}.items`] ?? [];
  }

  /** Booster frequency ranges, "min-max" in kHz, as MHz text. */
  rangeLabels() {
    return this.deviceItems('mainframe.boosterManager.frequencyRanges').map((r) => {
      const [a, b] = r.split('-').map(Number);
      return Number.isFinite(a) && Number.isFinite(b) ? `${(a / 1000).toFixed(3)}–${(b / 1000).toFixed(3)} MHz` : r;
    });
  }

  itemAt(n, key, index) {
    const items = this.lists[ch(n, `${key}.items`)] ?? [];
    return index == null ? '' : items[index] ?? '';
  }

  items(n, key) {
    return this.lists[ch(n, `${key}.items`)] ?? [];
  }

  /** Every item list a setting can offer, across the fitted channels. */
  options(key) {
    const all = new Set();
    for (let n = 1; n <= CHANNELS; n++) for (const i of this.items(n, key)) all.add(i);
    return [...all];
  }

  get remoteHolder() {
    const ip = str(this.values['mainframe.remoteip']);
    return this.isUs(ip) ? null : ip;
  }

  // -------------------------------------------------------------------------
  // Writes: setValue:forKeyPath: is one-way, so each is read back.
  // -------------------------------------------------------------------------

  /** Whether an address the receiver names as holding remote access is this computer. */
  isUs(ip) {
    return Boolean(ip) && (ip === this.client?.connection?.socket?.localAddress || localIps().includes(ip));
  }

  /**
   * Take remote access before a change: ask, then see who the receiver says
   * holds it. Checked afresh every time, since another controller may have
   * taken it since.
   */
  async ensureRemote() {
    const before = str(await this.client.valueForKeyPath('mainframe.remoteip'));
    if (this.closed) throw gone('the receiver is offline; the change was not sent');
    this.values['mainframe.remoteip'] = before;
    if (before && !this.isUs(before)) {
      this.haveRemote = false;
      throw new Em9046Error(`another computer (${before}) has remote access to this receiver`);
    }
    if (before) return;
    this.haveRemote = true;
    await this.client.setValueForKeyPath(NSNull, 'mainframe.remoteip');
    const after = str(await this.client.valueForKeyPath('mainframe.remoteip'));
    this.values['mainframe.remoteip'] = after;
    if (after && !this.isUs(after)) {
      this.haveRemote = false;
      throw new Em9046Error(`another computer (${after}) has remote access to this receiver`);
    }
    if (!after) throw new Em9046Error('the receiver did not confirm remote access');
    if (this.closed) throw gone('the receiver is offline; the change was not sent');
  }

  async set(path, value) {
    if (this.closed || !this.client) throw gone('the receiver is offline; the change was not sent');
    const client = this.client;
    try {
      await this.ensureRemote();
      await client.setValueForKeyPath(value, path);
      const expected = plain(value);
      let confirmed = false;
      for (let attempt = 0; attempt < 5 && !this.closed; attempt++) {
        const actual = plain(await client.valueForKeyPath(path));
        this.values[path] = actual;
        // a receiver may pad text with spaces
        if (typeof actual === 'string' ? actual.trim() === String(expected).trim() : actual === expected) {
          confirmed = true;
          break;
        }
        if (attempt < 4) await sleep(150);
      }
      if (this.closed) throw gone('the receiver went offline during the change');
      if (!confirmed) throw new Em9046Error(`the receiver did not confirm the change to ${path}`);
      await this.poll();
    } catch (err) {
      // a timeout or a dropped connection, as opposed to the receiver saying no
      if (!(err instanceof Em9046Error) && !isDoException(err)) throw gone(`the receiver at ${this.host} did not answer (${err.message})`);
      throw err;
    }
    return this.status;
  }

  setChannel(n, key, value) {
    return this.set(ch(n, key), value);
  }

  async setFrequency(n, mhz) {
    const { lowerKhz, upperKhz } = this.scanRange();
    const khz = Math.round((mhz * 1000) / STEP_KHZ) * STEP_KHZ;
    if (lowerKhz && upperKhz && !(khz >= lowerKhz && khz <= upperKhz)) throw new Em9046Error(outOfRange(mhz, lowerKhz, upperKhz));
    if (this.closed || !this.client) throw gone('the receiver is offline; the change was not sent');
    // a frequency that is one of the channel's presets selects that preset first; one may have been stored again since
    await this.readPresetFrequencies([n]).catch((err) => {
      throw gone(`the receiver at ${this.host} did not answer (${err.message})`);
    });
    const preset = (this.presetFrequencies?.[n] ?? []).indexOf(khz);
    if (preset >= 0) return this.setPreset(n, preset, khz);
    return this.setChannel(n, 'presets.frequency', new NSNumber('i', khz));
  }

  setDeviceIndex(prefix, index) {
    return this.set(`${prefix}.index`, new NSNumber('i', index));
  }

  setOutputLevel(slot, key, level) {
    return this.set(out(slot, `${key}.level.selectedItem`), String(level));
  }

  /** Choose a preset: its index, then its frequency, or the one `wanted` (the receiver needs both). */
  async setPreset(n, index, wanted = null) {
    await this.setIndex(n, 'presets.presetlist', index);
    // the frequency is read at the moment of use: the bank may have changed since
    await this.readPresetFrequencies([n]);
    const khz = wanted ?? this.presetFrequencies?.[n]?.[index];
    if (khz) return this.setChannel(n, 'presets.frequency', new NSNumber('i', khz));
    return this.status;
  }

  setIndex(n, key, index) {
    return this.setChannel(n, `${key}.index`, new NSNumber('i', index));
  }

  // -------------------------------------------------------------------------
  // Scanning: one receive channel used as a scanner
  // -------------------------------------------------------------------------

  /** The range a channel can tune and scan, in kHz: the booster's active range. */
  scanRange() {
    return { lowerKhz: int(this.values['mainframe.boosterManager.activeRange.minFrequency']) || 0, upperKhz: int(this.values['mainframe.boosterManager.activeRange.maxFrequency']) || 0 };
  }

  /**
   * Sweep `startKhz`…`stopKhz` in 25 kHz steps with channel `n`, which is taken
   * out of service ("monitoring") for the sweep and given back its state after.
   * The sweep goes in chunks of 80 points; each point arrives in the meter
   * stream, numbered. Runs of 6 or more points that did not arrive are measured
   * again; anything still missing is left out of `levels` (`filled` counts it).
   * Resolves { levels: Map(kHz → dBm), filled }.
   */
  async scan(n, startKhz, stopKhz, { cancelled = () => false } = {}) {
    if (this.closed || !this.client) throw gone('the receiver is offline; the scan was not started');
    if (!this.fitted(n)) throw new Em9046Error(`channel ${n} has no receiver module`);
    const client = this.client;
    await this.ensureRemote();
    const state = ch(n, 'state.selectedItem');
    const saved = str(await client.valueForKeyPath(state));
    const levels = new Map();
    const observer = await client.addObserver(LEVELS, (kp, change) => {
      const record = parseLevels(plain(change?.new))?.[n - 1];
      if (record) this.scanSink?.(record);
    });
    try {
      // a scan left running is stopped first
      if (saved === SCANNING) await client.setValueForKeyPath(new NSNumber('i', 0), ch(n, 'scanSteps'));
      await client.setValueForKeyPath(SCANNING, state);
      for (let cur = startKhz - STEP_KHZ; cur < stopKhz && !cancelled() && !this.closed; cur += SCAN_CHUNK * STEP_KHZ) {
        await this.scanChunk(n, cur, Math.min(cur + SCAN_CHUNK * STEP_KHZ, stopKhz), levels, cancelled);
      }
      // a long run of missing points is measured again, once
      for (const [from, to] of missingRuns(levels, startKhz, stopKhz).filter(([a, b]) => (b - a) / STEP_KHZ + 1 >= 6)) {
        if (cancelled() || this.closed) break;
        await this.scanChunk(n, from - STEP_KHZ, to, levels, cancelled).catch(() => {});
      }
    } finally {
      this.scanSink = null;
      if (!this.closed) {
        await client.setValueForKeyPath(new NSNumber('i', 0), ch(n, 'scanSteps')).catch(() => {});
        const back = saved === SCANNING || !saved ? 'normal' : saved;
        if (back !== 'Not available') await client.setValueForKeyPath(back, state).catch(() => {});
        await client.removeObserver(observer, LEVELS).catch(() => {});
      }
    }
    const expected = (stopKhz - startKhz) / STEP_KHZ + 1;
    return { levels, filled: Math.max(0, expected - levels.size) };
  }

  /** Measure the points after `fromKhz` up to `toKhz`: fine, start, then the number of points. */
  async scanChunk(n, fromKhz, toKhz, levels, cancelled) {
    const steps = Math.round((toKhz - fromKhz) / STEP_KHZ);
    if (steps < 1) return;
    const client = this.client;
    let last = 0;
    const done = new Promise((resolve, reject) => {
      let timer = null;
      const finish = (fn) => {
        clearTimeout(timer);
        clearInterval(watch);
        this.scanSink = null;
        fn();
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(() => reject(gone(`the receiver at ${this.host} stopped sending scan data`))), SCAN_IDLE_MS);
      };
      const watch = setInterval(() => {
        if (cancelled() || this.closed) finish(resolve);
      }, 100);
      this.scanSink = (record) => {
        const i = record.scanStep;
        if (i === last || i > steps) return;
        // the count going back means the chunk is over
        if (i < last) return finish(resolve);
        last = i;
        levels.set(fromKhz + STEP_KHZ * i, Math.max(record.rf[0], record.rf[1]));
        if (i === steps) return finish(resolve);
        arm();
      };
      arm();
    });
    done.catch(() => {});
    await client.setValueForKeyPath(new NSNumber('i', 1), ch(n, 'scanFine'));
    await client.setValueForKeyPath(new NSNumber('d', fromKhz), ch(n, 'startFrequency'));
    await client.setValueForKeyPath(new NSNumber('i', steps), ch(n, 'scanSteps'));
    await done;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    const c = this.client;
    this.client = null;
    // the release is one-way; a read behind it makes sure it has arrived before the socket closes
    const release = async () => {
      // only what is still ours is given back
      const holder = str(await c.valueForKeyPath('mainframe.remoteip'));
      if (!holder || !this.isUs(holder)) return true;
      await c.setValueForKeyPath('', 'mainframe.remoteip');
      await c.valueForKeyPath('mainframe.remoteip');
      return true;
    };
    // the note stays for the next session unless the receiver has heard that
    if (c && this.haveRemote && (await Promise.race([release().catch(() => false), sleep(1000)]))) this.haveRemote = false;
    c?.close();
  }

  lose(err) {
    if (this.closed) return;
    this.close();
    this.emit('lost', err);
  }
}

export function localIps() {
  return Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4').map((i) => i.address);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The runs of 25 kHz points between start and stop with no level: [[fromKhz, toKhz]]. */
export function missingRuns(levels, startKhz, stopKhz) {
  const runs = [];
  let from = null;
  for (let f = startKhz; f <= stopKhz; f += STEP_KHZ) {
    if (!levels.has(f)) from ??= f;
    else if (from != null) {
      runs.push([from, f - STEP_KHZ]);
      from = null;
    }
  }
  if (from != null) runs.push([from, stopKhz]);
  return runs;
}
