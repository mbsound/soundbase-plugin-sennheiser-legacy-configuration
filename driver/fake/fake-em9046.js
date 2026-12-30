// A simulated EM 9046: a key-value table served over the DO codec, with
// moving meters. Channels 7 and 8 have no receiver module fitted and so have
// no keys beyond their type; slot 2 holds a digital card, which has no levels.
// A batch read that names a key the receiver does not have is refused whole.

import { DOServer, DOException, NSNull, KVO } from '../em9046/gsdo.js';

const ITEMS = {
  'state.items': ['normal', 'standby', 'monitoring'],
  'cmdmode.items': ['Off', 'Mute', 'Command'],
  'encryption.items': ['Off', 'On'],
  'handheld.gain.items': ['0', '3', '6', '9', '12'],
  'handheld.lowcut.items': ['30', '60', '80', '100', '120'],
  'handheld.lock.items': ['Off', 'On'],
  'handheld.view.items': ['Name', 'Frequency', 'Channel'],
  'handheld.emulation.items': ['Off', 'Type 1', 'Type 2'],
  'handheld.rfMode.items': ['HD', 'LR'],
  'presets.presetlist.items': Array.from({ length: 12 }, (_, i) => `1.${String(i + 1).padStart(2, '0')}`),
};

export function defaultTable() {
  const t = {
    'mainframe.network.name': 'EM9046',
    'mainframe.versions.software': '4.0.1',
    'mainframe.ophours': 3_600 * 1234,
    'mainframe.remoteip': '',
    'mainframe.boosterManager.activeRange.minFrequency': 470_000,
    'mainframe.boosterManager.activeRange.maxFrequency': 798_000,
    'mainframe.boosterManager.frequencyRanges.items': ['470000-638000', '550000-798000', '630000-798000'],
    'mainframe.boosterManager.frequencyRanges.index': 1,
    'mainframe.wordclock.items': ['44.1', '48.0', '88.2', '96.0', 'external'],
    'mainframe.wordclock.index': 1,
    'mainframe.datetime': '2026-12-18 20:15:00',
    'mainframe.cascade.position': 1,
    'mainframe.cascade.topID': 'EM9046',
    'mainframe.network.ipv4.current.ipaddr': '127.0.30.1',
    'mainframe.network.ipv4.current.netmask': '255.255.255.0',
    'mainframe.network.ipv4.current.gateway': '0.0.0.0',
    'mainframe.network.ether.lan1': '02:00:00:90:46:01',
    'mainframe.network.ether.lan2': '02:00:00:90:46:02',
  };
  const levels = ['-10', '-5', '0', '6', '12', '18'];
  t['mainframe.audioout_1.type'] = 'EMAudioOutAnalog';
  t['mainframe.audioout_2.type'] = 'EMAudioOutDigital';
  for (const k of [...Array.from({ length: 8 }, (_, i) => `xlr${i + 1}`), 'multicore']) {
    t[`mainframe.audioout_1.${k}.level.items`] = levels;
    t[`mainframe.audioout_1.${k}.level.selectedItem`] = '0';
  }
  for (let n = 1; n <= 8; n++) {
    const c = (k, v) => (t[`mainframe.channel_${n}.${k}`] = v);
    const fitted = n <= 6;
    c('type', fitted ? 'EMReceiver' : 'EMReceiverNotAvailable');
    if (!fitted) continue;
    for (const [k, v] of Object.entries(ITEMS)) c(k, v);
    c('handheld.name', fitted ? `MIC ${n}` : '');
    c('state.selectedItem', 'normal');
    c('alert', '');
    c('handheld.batteryLifetime', fitted ? '5:30' : '');
    c('handheld.batteryState', fitted ? 5 : 0);
    c('handheld.rfModeActive', 'HD');
    c('handheld.encryptionActive', 0);
    c('presets.frequency', 500_000 + n * 1_250);
    c('presets.frequencyArray.1', Array.from({ length: 12 }, (_, i) => 500_000 + n * 1_250 + i * 5_000));
    c('presets.presetlist.selectedItem', '1.01');
    c('presets.presetlist.index', 0);
    c('handheld.afSource.item', fitted ? 'Mic' : '');
    c('scanFine', 0);
    c('startFrequency', 0);
    c('scanSteps', 0);
    for (const k of ['cmdmode', 'encryption', 'handheld.gain', 'handheld.lowcut', 'handheld.lock', 'handheld.view', 'handheld.emulation', 'handheld.rfMode']) c(`${k}.index`, 0);
  }
  return t;
}

/**
 * The meter block: a 4-byte header and eight 8-byte records, from one
 * { rf: [a, b] dBm, af dB, quality: [a, b] 0–7 } per channel (null = no module).
 */
export function encodeLevels(records) {
  const b = Buffer.alloc(68);
  const byte = (v) => Math.max(0, Math.min(255, Math.round((v + 127.5) * 2)));
  records.slice(0, 8).forEach((r, i) => {
    const o = 4 + 8 * i;
    if (!r) {
      b[o] = 0x02; // muted: no receiver module
      return;
    }
    b[o] = r.af > -3 ? 0x01 : 0;
    b[o + 1] = byte(r.af);
    b[o + 2] = byte(r.rf[0]);
    b[o + 3] = byte(r.rf[1]);
    b[o + 4] = (r.quality[0] << 5) | (r.quality[1] << 1);
    if (r.step) {
      b[o + 6] = (r.step >> 8) & 0x03;
      b[o + 7] = r.step & 0xff;
    }
  });
  return b;
}

// Smooth, repeatable noise: a few slow sines with unrelated periods, plus a
// small per-tick jitter from a hash, so a long timeline looks like a real one.
const wave = (t, i, k) => Math.sin(t * k + i * 1.618 + k * 7);
const jitter = (t, i, salt) => {
  let h = (t * 374761393 + i * 668265263 + salt * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 0xffffffff - 0.5;
};
const qualityOf = (dbm) => Math.max(0, Math.min(7, Math.round(((dbm + 95) / 35) * 7)));

/**
 * What six fitted channels show at tick `t` (one tick = 200 ms): each RF level
 * wanders slowly around its own distance from the antenna, the two antennas
 * fade apart now and then, and once in a while one drops out for a few
 * seconds. AF moves like speech: bursts, pauses, a rare peak.
 */
export function levelsAt(t, fitted = 6) {
  return Array.from({ length: 8 }, (_, i) => {
    if (i >= fitted) return null;
    const base = -55 - i * 3 + 5 * wave(t, i, 0.0021) + 2.5 * wave(t, i, 0.013);
    const fade = 3.5 * wave(t, i, 0.11);
    // a short dropout on one antenna every few minutes
    const dip = (k) => (wave(t, i + k * 3, 0.0043) > 0.985 ? -22 : 0);
    const rf = [base + fade + dip(0) + 1.2 * jitter(t, i, 1), base - fade + dip(1) + 1.2 * jitter(t, i, 2)];
    const talking = wave(t, i, 0.035) + 0.6 * wave(t, i, 0.09) > -0.2;
    const af = talking ? -18 + 9 * wave(t, i, 0.7) + 6 * jitter(t, i, 3) + (wave(t, i, 0.0011) > 0.997 ? 16 : 0) : -52 + 4 * jitter(t, i, 4);
    return { rf, af: Math.min(0, af), quality: rf.map(qualityOf) };
  });
}

export const levelBlock = (t, fitted = 6) => encodeLevels(levelsAt(t, fitted));

export class FakeEm9046 {
  constructor({ table = defaultTable(), pushLevelsOnly = false } = {}) {
    this.table = table;
    this.pushLevelsOnly = pushLevelsOnly;
    this.enforceRemote = true;
    this.scanStepMs = 2;
    this.scanning = null;
    this.t = 0;
    this.sets = [];
    this.observers = [];
    const self = this;
    this.root = {
      'valueForKeyPath:'(p) {
        if (p === 'mainframe.levelinput.input' && self.pushLevelsOnly) return self.pushLevelsOnly === 'raise' ? self.get('no.such.key') : NSNull;
        return self.get(p);
      },
      'valueForKey:'(k) {
        return self.get(k);
      },
      'dictionaryWithValuesForKeyPaths:'(paths) {
        return Object.fromEntries(paths.map((p) => [p, self.get(p)]));
      },
      'setValue:forKeyPath:'(v, p) {
        self.set(p, v);
      },
      'proxyAddObserver:forKeyPath:options:context:'(observer, keyPath, options, ctx) {
        self.observers.push({ observer, keyPath, context: ctx?.[0] ?? 0, conn: self.conn });
        if (options & KVO.Initial) setImmediate(() => self.notify(keyPath));
      },
      'proxyRemoveObserver:forKeyPath:'(observer, keyPath) {
        self.observers = self.observers.filter((o) => !(o.keyPath === keyPath && o.observer?.target === observer?.target));
      },
    };
  }

  get(p) {
    if (p === 'mainframe.levelinput.input') {
      const records = levelsAt(this.t);
      // a scanning channel reports the point it has just measured, by number
      const sc = this.scanning;
      // (the last point it reported: a point it left out is not seen by any later read either)
      if (sc) records[sc.n - 1] = { rf: [this.levelAt(sc.start + 25 * sc.reported), this.levelAt(sc.start + 25 * sc.reported) - 3], af: -90, quality: [0, 0], step: sc.reported };
      return encodeLevels(records);
    }
    if (!(p in this.table)) throw new DOException('NSUnknownKeyException', `not key value coding-compliant for the key ${p}`);
    return this.table[p];
  }

  set(p, v) {
    this.sets.push({ path: p, value: v });
    if (this.sets.length > 1000) this.sets.splice(0, 500); // a simulator may run for weeks
    if (p === 'mainframe.remoteip') {
      const holder = this.table[p];
      const asker = this.peer ?? '127.0.0.1';
      // asking (a null write) grants free access to the asker; a holder is not displaced or released by others
      if (holder && holder !== asker) return;
      v = v === NSNull || v == null ? asker : v;
    } else if (this.enforceRemote && this.table['mainframe.remoteip'] !== (this.peer ?? '127.0.0.1')) return;
    this.table[p] = typeof v === 'string' ? v : v?.valueOf?.() ?? v;
    const scan = /^mainframe\.channel_(\d)\.scanSteps$/.exec(p);
    if (scan) this.runScan(Number(scan[1]), Number(this.table[p]));
    const m = /^mainframe\.channel_(\d)\.presets\.presetlist\.index$/.exec(p);
    if (m) this.table[`mainframe.channel_${m[1]}.presets.presetlist.selectedItem`] = this.table[`mainframe.channel_${m[1]}.presets.presetlist.items`][this.table[p]] ?? '';
    const f = /^mainframe\.channel_(\d)\.presets\.frequency$/.exec(p);
    if (f) {
      // a frequency that is not the selected preset's leaves no preset selected
      const n = f[1];
      const idx = this.table[`mainframe.channel_${n}.presets.presetlist.index`];
      const bank = String(this.table[`mainframe.channel_${n}.presets.presetlist.items`]?.[0] ?? '').split('.')[0];
      if (this.table[`mainframe.channel_${n}.presets.frequencyArray.${bank}`]?.[idx] !== this.table[p]) this.table[`mainframe.channel_${n}.presets.presetlist.selectedItem`] = '';
    }
    this.notify(p);
  }

  /** Switch a channel to another preset bank, as from the front panel. */
  switchBank(n, bank, base) {
    const c = (k) => `mainframe.channel_${n}.${k}`;
    delete this.table[c(`presets.frequencyArray.${String(this.table[c('presets.presetlist.items')][0]).split('.')[0]}`)];
    this.table[c('presets.presetlist.items')] = Array.from({ length: 12 }, (_, i) => `${bank}.${String(i + 1).padStart(2, '0')}`);
    this.table[c(`presets.frequencyArray.${bank}`)] = Array.from({ length: 12 }, (_, i) => base + i * 1_000);
    this.table[c('presets.presetlist.index')] = 0;
    this.table[c('presets.presetlist.selectedItem')] = `${bank}.01`;
    this.table[c('presets.frequency')] = base;
  }

  /** The level a scan finds at `khz`, in dBm: a floor, the channels' own carriers, and one other. */
  levelAt(khz) {
    const carriers = [1, 2, 3, 4, 5, 6].map((n) => this.table[`mainframe.channel_${n}.presets.frequency`]).filter(Boolean);
    carriers.push(530_400);
    let mw = 10 ** (-10.5) * (1 + (((khz * 2654435761) >>> 0) / 0xffffffff));
    for (const c of carriers) mw += 10 ** (-4.5) / (1 + ((khz - c) / 50) ** 2);
    return Math.max(-127, Math.min(0, 10 * Math.log10(mw)));
  }

  /** Channel `n` sweeps `steps` points after its start frequency, one point every few milliseconds. */
  runScan(n, steps) {
    clearTimeout(this.scanTimer);
    this.scanning = null;
    const c = (k) => this.table[`mainframe.channel_${n}.${k}`];
    if (!steps || c('state.selectedItem') !== 'monitoring') return;
    const sc = { n, start: Number(c('startFrequency')), steps, step: 0, reported: 0 };
    const tick = () => {
      if (this.scanning !== sc) return;
      sc.step += 1;
      // a point now and then is not reported, as on a busy link
      if (!this.dropScanSteps?.has(sc.step)) {
        sc.reported = sc.step;
        this.notify('mainframe.levelinput.input');
      }
      if (sc.step >= sc.steps) {
        this.scanning = null;
        return;
      }
      this.scanTimer = setTimeout(tick, this.scanStepMs);
    };
    this.scanning = sc;
    this.scanTimer = setTimeout(tick, this.scanStepMs);
  }

  notify(keyPath) {
    for (const o of this.observers) {
      if (o.keyPath !== keyPath || !o.conn || o.conn.closed) continue;
      o.conn.invoke(o.observer, 'proxyObserveValueForKeyPath:ofObject:change:context:', [keyPath, null, { kind: 1, new: this.get(keyPath) }, [o.context]]).catch(() => {});
    }
  }

  async start(host = '127.0.0.1', port = 0) {
    this.server = new DOServer({ rootObject: this.root, boolType: 'C' });
    this.server.on('error', () => {}); // a client that sends rubbish or hangs up is only that client's problem
    this.server.on('connection', (c) => (this.conn = c));
    this.port = await this.server.listen(port, host);
    return this;
  }

  animate() {
    this.timer = setInterval(() => {
      this.t += 1;
      if (this.observers.some((o) => o.keyPath === 'mainframe.levelinput.input')) this.notify('mainframe.levelinput.input');
    }, 200);
    this.timer.unref?.();
  }

  async stop() {
    clearTimeout(this.scanTimer);
    clearInterval(this.timer);
    this.server?.close();
  }
}
