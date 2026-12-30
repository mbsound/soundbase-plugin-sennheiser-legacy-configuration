// What an EM 9046 offers. Option lists come from the receiver itself.

import { X } from '../common/ids.js';
import { table, enumOf, pick, num, bad, refuse } from '../common/settings.js';
import { INDEXED, USER_STATES, SCANNING, NAME_LENGTH, NAME_CHARS, DEVICE_NAME_CHARS, SLOTS, OUTPUT_LEVELS, ANALOG_CARD, DIGITAL_CARD } from './unit.js';

const keyId = (k) => k.replace(/\.(\w)/g, (_, c) => c.toUpperCase());

export function buildSettings(unit) {
  const { list, dev, chan } = table();
  const st = unit.status;
  const fitted = (ch) => {
    if (!unit.fitted(ch)) throw refuse(`no receiver module is fitted in channel ${ch}`);
  };

  dev('deviceName', 'Receiver Name', undefined, { type: 'string', maxLength: NAME_LENGTH }, 'deviceName', (d) => d.name ?? '', async (u, v) => {
    const upper = typeof v === 'string' ? v.toUpperCase() : null;
    if (upper == null || !DEVICE_NAME_CHARS.test(upper)) throw bad('the receiver name may use letters, digits, spaces and $ _ ) ( ~');
    if (upper.length > NAME_LENGTH) throw bad(`the receiver name is at most ${NAME_LENGTH} characters`);
    return u.set('mainframe.network.name', upper);
  });

  // --- unit: clock, RF range, outputs ---------------------------------------
  const clocks = unit.deviceItems('mainframe.wordclock');
  if (clocks.length) {
    dev('wordClock', 'Word Clock', 'audio', enumOf(clocks), X('wordClock'), (d) => d.wordClock ?? '', async (u, v) => u.setDeviceIndex('mainframe.wordclock', pick(clocks, v, 'the word clock')));
  }
  const ranges = unit.rangeLabels();
  if (ranges.length) {
    dev('frequencyRange', 'Frequency Range', 'rf', enumOf(ranges), X('frequencyRange'), (d) => {
      const i = unit.deviceItems('mainframe.boosterManager.frequencyRanges').indexOf(d.range);
      return i < 0 ? '' : ranges[i];
    }, async (u, v) => {
      if (u.status.device.cascadePosition != null && u.status.device.cascadePosition !== 1) throw refuse('the frequency range is set on the top unit of the cascade');
      return u.setDeviceIndex('mainframe.boosterManager.frequencyRanges', pick(ranges, v, 'the frequency range'));
    });
  }
  const cardLabel = (t) => (t === ANALOG_CARD ? 'Analog' : t === DIGITAL_CARD ? 'Digital' : t ? 'None' : '');
  for (let slot = 1; slot <= SLOTS; slot++) {
    dev(`slot${slot}Card`, `Slot ${slot} Output Card`, 'outputs', { type: 'string' }, X(`slot${slot}Card`), (d) => cardLabel(d.slots?.[slot - 1]?.card));
    // levels exist only on an analog card
    if (st.device.slots?.[slot - 1]?.card !== ANALOG_CARD) continue;
    for (const [key, label] of OUTPUT_LEVELS) {
      const levels = unit.deviceItems(`mainframe.audioout_${slot}.${key}.level`);
      if (!levels.length) continue;
      dev(`slot${slot}${key}`, `Slot ${slot} ${label} Level`, 'outputs', enumOf(levels), X(`slot${slot}${key}`), (d) => d.slots?.[slot - 1]?.levels?.[key] ?? '', async (u, v) =>
        u.setOutputLevel(slot, key, levels[pick(levels, String(v), `the ${label} level`)]),
      );
    }
  }

  // --- unit: read-only facts -------------------------------------------------
  const info = (id, label, group, read) => dev(id, label, group, { type: 'string' }, X(id), read);
  info('ipAddress', 'IP Address', 'network', (d) => d.ipAddress ?? '');
  info('subnetMask', 'Subnet Mask', 'network', (d) => d.netmask ?? '');
  info('gateway', 'Gateway', 'network', (d) => d.gateway ?? '');
  info('lan1', 'LAN 1 MAC', 'network', (d) => d.lan1 ?? '');
  info('lan2', 'LAN 2 MAC', 'network', (d) => d.lan2 ?? '');
  info('firmware', 'Software Version', 'system', (d) => d.firmware ?? '');
  info('operatingHours', 'Operating Hours', 'system', (d) => (d.hours == null ? '' : `${d.hours} h`));
  info('dateTime', 'Device Clock', 'system', (d) => d.dateTime ?? '');
  info('cascade', 'Cascade Position', 'system', (d) => (d.cascadePosition == null ? '' : d.cascadePosition === 1 ? '1 (Top Unit)' : String(d.cascadePosition)));
  info('tuningRange', 'Tuning Range', 'rf', (d) => (d.minMhz && d.maxMhz ? `${d.minMhz.toFixed(3)}–${d.maxMhz.toFixed(3)} MHz` : ''));
  info('remoteAccess', 'Remote Access', 'system', (d) => (d.remoteHolder ? `Held by ${d.remoteHolder}` : 'Free'));
  chan('channelName', 'Channel Name', undefined, { type: 'string', maxLength: NAME_LENGTH }, 'channelName', (c) => c.name ?? '', async (u, v, ch) => {
    fitted(ch);
    const upper = typeof v === 'string' ? v.toUpperCase() : null;
    if (upper == null || !NAME_CHARS.test(upper)) throw bad('the name may use letters, digits, spaces and + , | / * ; < = > # -');
    if (upper.length > NAME_LENGTH) throw bad(`the name is at most ${NAME_LENGTH} characters`);
    return u.setChannel(ch, 'handheld.name', upper);
  });
  // preset lists follow each channel's bank, so the choices are positions in whichever list is current
  const presetCount = Math.max(0, ...Array.from({ length: 8 }, (_, i) => unit.items(i + 1, 'presets.presetlist').length));
  if (presetCount) {
    const positions = Array.from({ length: presetCount }, (_, i) => String(i + 1));
    chan('preset', 'Preset', 'rf', enumOf(positions), X('presetNumber'), (c) => (c.presetIndex == null || !c.preset ? '' : String(c.presetIndex + 1)), async (u, v, ch) => {
      fitted(ch);
      const i = pick(positions, String(v), 'the preset');
      if (i >= u.items(ch, 'presets.presetlist').length) throw refuse(`this channel's preset list has ${u.items(ch, 'presets.presetlist').length} entries`);
      return u.setPreset(ch, i);
    });
    chan('presetName', 'Preset Name', 'rf', { type: 'string' }, X('preset'), (c) => c.preset ?? '');
  }
  // the dialog's limits are fixed while the device is open, so they span every range that can be
  // chosen; what the range in use cannot tune is refused with a message
  const edges = [...unit.deviceItems('mainframe.boosterManager.frequencyRanges').flatMap((r) => r.split('-').map((k) => Number(k) / 1000)), st.device.minMhz, st.device.maxMhz].filter((mhz) => mhz > 0);
  chan('frequency', 'Frequency', 'rf', { type: 'number', min: edges.length ? Math.min(...edges) : 470, max: edges.length ? Math.max(...edges) : 798, step: 0.025, unit: 'MHz' }, 'frequency', (c) => c.frequencyMhz ?? 0, async (u, v, ch) => {
    fitted(ch);
    const n = num(v);
    if (!Number.isFinite(n)) throw bad('the frequency is a number in MHz');
    return u.setFrequency(ch, n);
  });
  const states = unit.options('state').filter((s) => USER_STATES.includes(s));
  if (states.length) {
    const label = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    chan('state', 'Channel State', 'receiver', enumOf([...states.map(label), 'Scanning']), X('state'), (c) => (c.state === SCANNING ? 'Scanning' : c.state ? label(c.state) : ''), async (u, v, ch) => {
      fitted(ch);
      if (u.channelStatus(ch).state === SCANNING) throw refuse(`channel ${ch} is scanning; its state can be changed when the scan ends`);
      const i = states.map(label).indexOf(v);
      if (i < 0) throw bad(`the channel state must be one of: ${states.map(label).join(', ')}`);
      return u.setChannel(ch, 'state.selectedItem', states[i]);
    });
  }
  for (const x of INDEXED) {
    const options = unit.options(x.key);
    if (!options.length) continue;
    // bare numbers get their unit; writes map the label back to the receiver's own item
    const show = (item) => (x.unit && /^-?\d+(\.\d+)?$/.test(String(item).trim()) ? `${String(item).trim()} ${x.unit}` : item);
    chan(keyId(x.key), x.label, x.group, enumOf(options.map(show)), X(keyId(x.key)), (c) => show(c.indexed?.[x.key] ?? ''), async (u, v, ch) => {
      fitted(ch);
      const items = u.items(ch, x.key);
      return u.setIndex(ch, x.key, pick(items.map(show), v, x.label.toLowerCase()));
    });
  }
  return list;
}

export function reportExtras(onState, status) {
  const per = (fn) => ({ channels: Object.fromEntries(status.channels.map((c, i) => [i + 1, fn(c)])) });
  onState(X('alerts'), per((c) => c.alerts));
  onState(X('afSource'), per((c) => c.afSource));
  onState(X('commandSwitch'), per((c) => c.commandSwitch));
  onState(X('diversity'), per((c) => c.diversity));
  onState(X('rfModeActive'), per((c) => c.rfModeActive));
  onState(X('encryptionActive'), per((c) => c.encryptionActive));
  onState(X('batteryLifetime'), per((c) => c.batteryLifetime));
}
