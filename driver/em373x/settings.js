// The settings an EM 3731 / EM 3732 receiver offers, one table per unit.

import { X } from '../common/ids.js';
import { table, enumOf, pick, num, bad } from '../common/settings.js';
import { encodeName, NAME_LENGTH, NAME_CHARS, SQUELCH, DISPLAY_MODES, COMMAND_MODES, CLOCKS, CHANNELS_PER_BANK, FACTORY_BANKS, AF_OUT, afOutLabel, DISPLAY_MODES_PLAIN, outOfRange } from './packets.js';

const BANKS = [...Array.from({ length: FACTORY_BANKS }, (_, i) => String(i + 1)), 'U'];
const bankRaw = (label) => (label === 'U' ? 0 : Number(label));
const CHANNELS = Array.from({ length: CHANNELS_PER_BANK }, (_, i) => String(i + 1));
const SQUELCH_LABELS = SQUELCH.map((s) => `${s.uv} µV`);
const OFF_ON = ['Off', 'On'];
const AF_OUT_LABELS = AF_OUT.map((a) => afOutLabel(a.db));

export function buildSettings(unit) {
  const { list, dev, chan } = table();
  const rx = (ch) => ch - 1;
  const st = unit.status.channels;
  const lo = Math.min(...st.map((c) => c.lowerMhz ?? 470));
  const hi = Math.max(...st.map((c) => c.upperMhz ?? 960));

  chan('channelName', 'Receiver Name', undefined, { type: 'string', maxLength: NAME_LENGTH }, 'channelName', (c) => c.name ?? '', async (u, v, ch) => {
    if (typeof v !== 'string') throw bad('the name is text');
    const upper = v.toUpperCase();
    if (!NAME_CHARS.test(upper)) throw bad('the name may use letters, digits, spaces and < = > | + , / * ; -');
    if (upper.length > NAME_LENGTH) throw bad(`the name is at most ${NAME_LENGTH} characters`);
    return u.write(rx(ch), { name: encodeName(upper) });
  });
  chan('bank', 'Bank', 'rf', enumOf(BANKS), X('bank'), (c) => (c.bank === 0 ? 'U' : c.bank ? String(c.bank) : ''), async (u, v, ch) => {
    pick(BANKS, v, 'the bank');
    return u.selectBank(rx(ch), bankRaw(v));
  });
  chan('channel', 'Channel', 'rf', enumOf(CHANNELS), X('channel'), (c) => (c.channel ? String(c.channel) : ''), async (u, v, ch) => u.selectChannel(rx(ch), pick(CHANNELS, String(v), 'the channel') + 1));
  chan('frequency', 'Frequency', 'rf', { type: 'number', min: lo, max: hi, step: 0.025, unit: 'MHz' }, 'frequency', (c) => c.frequencyMhz ?? 0, async (u, v, ch) => {
    const n = num(v);
    if (!Number.isFinite(n)) throw bad('the frequency is a number in MHz');
    return u.setFrequency(rx(ch), n);
  });
  // each receiver's own tuning limits, as the receiver reports them
  chan('lowerLimit', 'Lower Frequency Limit', 'rf', { type: 'string' }, X('lowerLimit'), (c) => (c.lowerMhz ? `${c.lowerMhz.toFixed(3)} MHz` : ''));
  chan('upperLimit', 'Upper Frequency Limit', 'rf', { type: 'string' }, X('upperLimit'), (c) => (c.upperMhz ? `${c.upperMhz.toFixed(3)} MHz` : ''));
  chan('booster', 'Booster Feed', 'rf', enumOf(OFF_ON), X('booster'), (c) => c.booster ?? '', async (u, v, ch) => u.write(rx(ch), { booster: pick(OFF_ON, v, 'booster feed') }));
  chan('squelch', 'Squelch', 'receiver', enumOf(SQUELCH_LABELS), X('squelch'), (c) => (c.squelchUv == null ? '' : `${c.squelchUv} µV`), async (u, v, ch) => u.write(rx(ch), { squelch: SQUELCH[pick(SQUELCH_LABELS, v, 'the squelch')].raw }));
  const displays = unit.model.com ? DISPLAY_MODES : DISPLAY_MODES.slice(0, DISPLAY_MODES_PLAIN);
  chan('display', 'Display', 'receiver', enumOf(displays), X('display'), (c) => c.display ?? '', async (u, v, ch) => u.write(rx(ch), { display: pick(displays, v, 'the display mode') }));
  if (unit.model.com) {
    chan('command', 'Command Mode', 'audio', enumOf(COMMAND_MODES), X('commandMode'), (c) => c.command ?? '', async (u, v, ch) => u.write(rx(ch), { command: pick(COMMAND_MODES, v, 'the command mode') }));
    chan('commandStatusAf', 'Command Status AF', 'audio', { type: 'string' }, X('commandStatusAf'), (c) => c.commandStatusAf ?? '');
    chan('commandStatusCom', 'Command Status COM', 'audio', { type: 'string' }, X('commandStatus'), (c) => c.commandStatus ?? '');
  }
  chan('lock', 'Lock Mode', 'receiver', enumOf(OFF_ON), X('lock'), (c) => c.lock ?? '', async (u, v, ch) => u.write(rx(ch), { lock: pick(OFF_ON, v, 'lock mode') }));
  chan('clock', 'Clock', 'audio', enumOf(CLOCKS), X('clock'), (c) => c.clock ?? '', async (u, v, ch) => u.write(rx(ch), { clock: pick(CLOCKS, v, 'the clock') }));
  chan('afOut', 'AF Out', 'audio', enumOf(AF_OUT_LABELS), X('afOut'), (c) => (c.afOutDb == null ? '' : afOutLabel(c.afOutDb)), async (u, v, ch) => u.write(rx(ch), { afOut: pick(AF_OUT_LABELS, v, 'the AF output') }));

  // --- unit: read-only facts -------------------------------------------------
  const info = (id, label, group, read) => dev(id, label, group, { type: 'string' }, X(id), read);
  const line = (d, ...keys) => {
    for (const k of keys) if (d.info?.[k]) return d.info[k];
    return '';
  };
  info('deviceInfo', 'Device', 'system', (d) => line(d, 'Device'));
  info('ipAddress', 'IP Address', 'network', (d) => line(d, 'IP-Address', 'IP Address') || unit.host);
  info('macAddress', 'MAC Address', 'network', (d) => line(d, 'MAC-Address', 'MAC Address') || d.mac || '');
  info('band', 'Frequency Range', 'rf', (d) => (d.band ? `${d.band}${d.typeII ? ' (wideband)' : ''}` : ''));
  info('tuningRange', 'Tuning Range', 'rf', (d) => (d.lowerMhz && d.upperMhz ? `${d.lowerMhz.toFixed(3)}–${d.upperMhz.toFixed(3)} MHz` : ''));
  info('leftTuner', 'Left Tuner Range', 'rf', (d) => line(d, 'Left Tuner Frequency Range'));
  if (unit.model.receivers > 1) info('rightTuner', 'Right Tuner Range', 'rf', (d) => line(d, 'Right Tuner Frequency Range'));
  info('remoteAccess', 'Remote Access', 'system', (d) => (d.remoteHolder ? `Held by ${d.remoteHolder}` : 'Free'));
  // anything else the receiver says about itself, as it says it
  info('otherInfo', 'Other Information', 'system', (d) => d.info?.other ?? '');
  // the receiver flashes, once it has said it can
  chan('identify', 'Identify', undefined, { type: 'boolean' }, X('identify'), () => false, async (u, v, ch) => {
    if (typeof v !== 'boolean') throw bad('identify takes true or false');
    if (!v) return u.status;
    return u.identify(rx(ch));
  }, { role: 'identify' });

  // the user bank "U": 60 channels, each a frequency the receiver can tune to
  for (let n = 1; n <= CHANNELS_PER_BANK; n++) {
    const label = `U.${String(n).padStart(2, '0')}`;
    chan(`userChannel${n}`, label, 'frequencyList', { type: 'number', min: lo, max: hi, step: 0.025, unit: 'MHz' }, X(`userChannel${n}`), (c) => (c.userBank?.[n - 1] ? c.userBank[n - 1] / 1000 : 0), async (u, v, ch) => {
      const mhz = num(v);
      if (!Number.isFinite(mhz)) throw bad('the frequency is a number in MHz');
      const r = u.channelStatus(u.rx[rx(ch)], rx(ch));
      const lower = Math.round((r.lowerMhz ?? lo) * 1000);
      const upper = Math.round((r.upperMhz ?? hi) * 1000);
      const khz = Math.round((mhz * 1000) / 25) * 25;
      if (!(khz >= lower && khz <= upper)) throw bad(outOfRange(mhz, lower, upper));
      return u.setUserChannel(rx(ch), n, khz);
    });
  }
  return list;
}

/** Extension state the card shows, beyond the settings. */
export function reportExtras(onState, status) {
  const per = (fn) => ({ channels: Object.fromEntries(status.channels.map((c, i) => [i + 1, fn(c)])) });
  onState(X('preset'), per((c) => c.preset));
  onState(X('alerts'), per((c) => c.alerts));
  onState(X('antenna'), per((c) => c.antenna ?? ''));
  // the lamps above the RF bars: the antenna in use, neither while muted
  onState(X('antennaA'), per((c) => (c.antenna === 'A' ? 1 : 0)));
  onState(X('antennaB'), per((c) => (c.antenna === 'B' ? 1 : 0)));
  // the card's meters, on the receiver's own scales
  onState(X('rfBarA'), per((c) => c.rfBar?.[0] ?? null));
  onState(X('rfBarB'), per((c) => c.rfBar?.[1] ?? null));
  onState(X('deviation'), per((c) => c.deviation ?? null));

}
