// What a NET 1 and the receivers on its ports offer. Each row is shown only for
// the receiver types that have it (visibleWhen on the read-only Receiver row).

import { X } from '../common/ids.js';
import { table, enumOf, pick, num, bad } from '../common/settings.js';
import { rawToUv } from './packets.js';
import { TYPE, TYPE_NAMES, EM_G2, SR_G2, USER_BANK, bankLabel, bankRaw, G2_NAME_CHARS } from './types.js';

export const NET1_NAME_LENGTH = 19;

const EM_G2_TYPES = [TYPE.EM300G2, TYPE.EM500G2, TYPE.EM550G2];
const G2_TYPES = [...EM_G2_TYPES, TYPE.SR300G2];
const TUNABLE = [...G2_TYPES, TYPE.EM3532];
const names = (types) => types.map((t) => TYPE_NAMES[t]);
const only = (types) => ({ visibleWhen: { property: 'receiver', in: names(types) }, types });

const BANKS = [...Array.from({ length: 8 }, (_, i) => String(i + 1)), 'U'];
const CHANNELS = Array.from({ length: 20 }, (_, i) => String(i + 1));
const OFF_ON = ['Off', 'On'];
// EM 3532 squelch: every raw step on the RF scale, by its threshold in µV
const SQUELCH_RAW = Array.from({ length: 256 }, (_, r) => r);
const uvLabel = (raw) => `${rawToUv(raw)} µV`;
const SQUELCH_LABELS = [...new Set(SQUELCH_RAW.map(uvLabel))];
const rawForUv = (label) => SQUELCH_RAW.find((r) => uvLabel(r) === label);
// transmitter record values
const TX_SENSITIVITY = [0, -10, -20, -30, -40, -50].map((d) => `${d} dB`);
const TX_DISPLAY = ['Frequency', 'Bank/Channel', 'Name']; // record value = index + 1
const EM3532_RF_POWER = { Low: 1, High: 5 };
const EM3532_EQ = ['Flat', 'Low Cut 120', 'Low Cut 190'];
const EK_EQ = ['Flat', 'Hi-Boost'];
const EK_FOCUS = ['Focus', 'Stereo'];
const EK_SQUELCH = { Low: 7, Mid: 15, High: 25 };

export function buildSettings(unit) {
  const t = table();
  const { list, dev } = t;
  const st = unit.status;
  // a row that belongs to some receiver types refuses a port that holds another
  const chan = (id, label, group, value, key, read, write, extra = {}) => {
    const { types, ...rest } = extra;
    const guarded = write && types ? async (u, v, ch) => {
      if (!types.includes(u.typeOn(ch))) throw bad(`port ${ch} does not hold a receiver with this setting`);
      return write(u, v, ch);
    } : write;
    return t.chan(id, label, group, value, key, read, guarded, rest);
  };

  // --- NET 1 ----------------------------------------------------------------
  dev('deviceName', 'NET 1 Name', undefined, { type: 'string', maxLength: NET1_NAME_LENGTH }, 'deviceName', (d) => d.name ?? '', async (u, v) => {
    if (typeof v !== 'string') throw bad('the name is text');
    return u.setNet1Name(v);
  });
  dev('remoteAccess', 'Remote Access', 'network', { type: 'string' }, X('remote'), (d) => d.remote ?? '');
  dev('unitNumber', 'Unit Number', 'network', { type: 'string' }, X('unitNumber'), (d) => (d.unitNumber == null ? '' : String(d.unitNumber)));
  dev('networkSettings', 'Network Settings', 'network', { type: 'string' }, X('networkSettings'), () => `On the NET 1's web page: http://${unit.host}`);

  // --- every port -----------------------------------------------------------
  chan('receiver', 'Receiver', undefined, { type: 'string' }, X('receiver'), (c) => c.receiver ?? '');
  chan('channelName', 'Receiver Name', undefined, { type: 'string', maxLength: 10 }, 'channelName', (c) => c.name ?? '', async (u, v, ch) => {
    if (typeof v !== 'string') throw bad('the name is text');
    if (u.typeOn(ch) === TYPE.SR300G2 && /[()]/.test(v)) throw bad('the name may use letters, digits, spaces and + / . , * @ -');
    if (u.typeOn(ch) !== TYPE.EM3532 && !G2_NAME_CHARS.test(v)) throw bad('the name may use letters, digits, spaces and + / . , * ) ( @ -');
    if (v.length > 10) throw bad('the name is at most 10 characters');
    return u.setName(ch, v);
  }, only(TUNABLE));

  // --- RF: bank and channel on one row, then frequency -------------------------
  chan('bank', 'Bank', 'rf', enumOf(BANKS), X('bank'), (c) => (c.bank == null || c.kind === 'em3532' ? '' : bankLabel(c.bank)), async (u, v, ch) => {
    pick(BANKS, v, 'the bank');
    return u.selectG2Bank(ch, bankRaw(v));
  }, only(G2_TYPES));
  chan('channel', 'Channel', 'rf', enumOf(CHANNELS), X('channel'), (c) => (c.channel == null || c.kind === 'em3532' ? '' : String(c.channel)), async (u, v, ch) =>
    u.selectG2Preset(ch, u.channelStatus(ch).bank ?? USER_BANK, pick(CHANNELS, String(v), 'the channel') + 1), only(G2_TYPES));
  // a table holds up to 32 channels; numbers beyond that are offered when a receiver reports them
  const present = st.channels.flatMap((c) => (c.kind === 'em3532' ? c.table.map((e) => e.channel) : []));
  const em3532Channels = [...new Set([...Array.from({ length: 32 }, (_, i) => i + 1), ...present])].sort((a, b) => a - b).map(String);
  chan('em3532Channel', 'Channel', 'rf', enumOf(em3532Channels), X('em3532Channel'), (c) => (c.kind === 'em3532' && c.channelNumber ? String(c.channelNumber) : ''), async (u, v, ch) =>
    u.selectEm3532Channel(ch, Number(em3532Channels[pick(em3532Channels, String(v), 'the channel')])), only([TYPE.EM3532]));
  chan('frequency', 'Frequency', 'rf', { type: 'number', min: 470, max: 960, step: 0.005, unit: 'MHz' }, 'frequency', (c) => c.frequencyMhz ?? 0, async (u, v, ch) => {
    const n = num(v);
    if (!Number.isFinite(n)) throw bad('the frequency is a number in MHz');
    return u.setFrequency(ch, n);
  }, only(TUNABLE));
  chan('tuningRange', 'Tuning Range', 'rf', { type: 'string' }, X('portTuningRange'), (c) => (c.lowerMhz && c.upperMhz ? `${c.lowerMhz.toFixed(3)}–${c.upperMhz.toFixed(3)} MHz` : ''), undefined, only(TUNABLE));
  chan('booster', 'Booster Feed', 'rf', enumOf(OFF_ON), X('booster'), (c) => (c.booster == null ? '' : c.booster ? 'On' : 'Off'), async (u, v, ch) => u.setByte(ch, 'booster', pick(OFF_ON, v, 'booster feed')), only([TYPE.EM3532]));

  // --- receiver -------------------------------------------------------------
  chan('g2Squelch', 'Squelch', 'receiver', enumOf(EM_G2.squelch), X('g2Squelch'), (c) => (c.kind === 'em-g2' ? EM_G2.squelch[c.squelch] ?? '' : ''), async (u, v, ch) => u.setByte(ch, 'squelch', pick(EM_G2.squelch, v, 'the squelch')), only(EM_G2_TYPES));
  chan('squelch', 'Squelch', 'receiver', enumOf(SQUELCH_LABELS), X('squelch'), (c) => (c.kind === 'em3532' ? uvLabel(c.squelch) : ''), async (u, v, ch) => {
    pick(SQUELCH_LABELS, v, 'the squelch');
    return u.setByte(ch, 'squelch', rawForUv(v));
  }, only([TYPE.EM3532]));
  chan('g2Display', 'Display', 'receiver', enumOf(EM_G2.display), X('g2Display'), (c) => (c.kind === 'em-g2' ? EM_G2.display[c.display] ?? '' : ''), async (u, v, ch) => u.setByte(ch, 'display', pick(EM_G2.display, v, 'the display')), only(EM_G2_TYPES));
  chan('srDisplay', 'Display', 'receiver', enumOf(SR_G2.display), X('srDisplay'), (c) => (c.kind === 'sr-g2' ? SR_G2.display[c.display] ?? '' : ''), async (u, v, ch) => u.setByte(ch, 'display', pick(SR_G2.display, v, 'the display')), only([TYPE.SR300G2]));
  chan('pilot', 'Pilot', 'receiver', enumOf(OFF_ON), X('pilot'), (c) => (c.kind === 'em-g2' ? OFF_ON[c.pilot] ?? '' : ''), async (u, v, ch) => u.setByte(ch, 'pilot', pick(OFF_ON, v, 'pilot')), only(EM_G2_TYPES));
  chan('lock', 'Lock', 'receiver', enumOf(OFF_ON), X('lock'), (c) => (c.kind === 'em-g2' || c.kind === 'sr-g2' ? OFF_ON[c.lock] ?? '' : ''), async (u, v, ch) => u.setByte(ch, 'lock', pick(OFF_ON, v, 'lock')), only(G2_TYPES));
  chan('standby', 'Standby', 'receiver', enumOf(OFF_ON), X('standby'), (c) => (c.standby == null ? '' : c.standby ? 'On' : 'Off'), async (u, v, ch) => u.setByte(ch, 'standby', pick(OFF_ON, v, 'standby')), only([TYPE.EM3532]));
  chan('remote', 'Remote', 'receiver', enumOf(OFF_ON), X('receiverRemote'), (c) => (c.remote == null ? '' : c.remote ? 'On' : 'Off'), async (u, v, ch) => u.setByte(ch, 'remote', pick(OFF_ON, v, 'remote')), only([TYPE.EM3532]));
  chan('sensitivity', 'Sensitivity', 'receiver', enumOf(SR_G2.sensitivity), X('srSensitivity'), (c) => (c.kind === 'sr-g2' ? SR_G2.sensitivity[c.sensitivity] ?? '' : ''), async (u, v, ch) => u.setByte(ch, 'sensitivity', pick(SR_G2.sensitivity, v, 'the sensitivity')), only([TYPE.SR300G2]));
  chan('mode', 'Mode', 'receiver', enumOf(SR_G2.mode), X('srMode'), (c) => (c.kind === 'sr-g2' ? SR_G2.mode[c.mode] ?? '' : ''), async (u, v, ch) => u.setByte(ch, 'mode', pick(SR_G2.mode, v, 'the mode')), only([TYPE.SR300G2]));

  // --- audio ----------------------------------------------------------------
  chan('afOut', 'AF Out', 'audio', enumOf(EM_G2.afOut), X('g2AfOut'), (c) => (c.kind === 'em-g2' ? EM_G2.afOut[c.afOut] ?? '' : ''), async (u, v, ch) => u.setByte(ch, 'afOut', pick(EM_G2.afOut, v, 'AF out')), only(EM_G2_TYPES));
  chan('equalizer', 'Equalizer', 'audio', enumOf(EM_G2.equalizer), X('g2Equalizer'), (c) => (c.equalizer == null ? '' : EM_G2.equalizer[c.equalizer] ?? ''), async (u, v, ch) => u.setByte(ch, 'equalizer', pick(EM_G2.equalizer, v, 'the equalizer')), only([TYPE.EM500G2, TYPE.EM550G2]));

  // --- transmitter, taken at the next sync -----------------------------------------
  const sent = (field) => (c) => c.tx?.[field] ?? '';
  chan('txType', 'Transmitter', 'txSync', { type: 'string' }, X('txType'), sent('type'), undefined, only(EM_G2_TYPES));
  chan('txName', 'Transmitter Name', 'txSync', { type: 'string' }, X('txName'), sent('name'), undefined, only(EM_G2_TYPES));
  chan('txSensitivity', 'Transmitter Sensitivity', 'txSync', enumOf(TX_SENSITIVITY), X('txSensitivity'), (c) => (typeof c.tx?.sensitivity === 'number' ? `${c.tx.sensitivity} dB` : c.tx?.sensitivity ?? ''), async (u, v, ch) => {
    const db = Number.parseInt(TX_SENSITIVITY[pick(TX_SENSITIVITY, v, 'the sensitivity')], 10);
    return u.setTransmitterByte(ch, 'sensitivity', 2, db, `${db} dB`);
  }, only(EM_G2_TYPES));
  chan('txPilot', 'Transmitter Pilot', 'txSync', enumOf(OFF_ON), X('txPilot'), sent('pilot'), async (u, v, ch) => u.setTransmitter(ch, 'pilot', 3, 6, 2, pick(OFF_ON, v, 'pilot') * 2, v), only(EM_G2_TYPES));
  chan('txLock', 'Transmitter Lock', 'txSync', enumOf(OFF_ON), X('txLock'), sent('lock'), async (u, v, ch) => u.setTransmitter(ch, 'lock', 4, 6, 2, pick(OFF_ON, v, 'lock') * 2, v), only([...EM_G2_TYPES, TYPE.EM3532]));
  chan('txDisplay', 'Transmitter Display', 'txSync', enumOf(TX_DISPLAY), X('txDisplay'), sent('display'), async (u, v, ch) => u.setTransmitter(ch, 'display', 6, 0, 4, pick(TX_DISPLAY, v, 'the display') + 1, v), only([...EM_G2_TYPES, TYPE.EM3532]));
  chan('txRfPower', 'Transmitter RF Power', 'txSync', enumOf(Object.keys(EM3532_RF_POWER)), X('txRfPower'), sent('rfPower'), async (u, v, ch) => {
    pick(Object.keys(EM3532_RF_POWER), v, 'the RF power');
    return u.setTransmitter(ch, 'rfPower', 3, 0, 3, EM3532_RF_POWER[v], v);
  }, only([TYPE.EM3532]));
  chan('txEqualizer', 'Transmitter Equalizer', 'txSync', enumOf(EM3532_EQ), X('txEqualizer'), sent('equalizer'), async (u, v, ch) => u.setTransmitter(ch, 'equalizer', 4, 0, 4, pick(EM3532_EQ, v, 'the equalizer'), v), only([TYPE.EM3532]));
  // the SR 300 IEM G2's record goes to its EK bodypack receivers
  chan('ekPilot', 'EK Pilot', 'txSync', enumOf(OFF_ON), X('ekPilot'), sent('pilot'), async (u, v, ch) => u.setTransmitter(ch, 'pilot', 3, 6, 2, pick(OFF_ON, v, 'pilot') * 2, v), only([TYPE.SR300G2]));
  chan('ekLock', 'EK Lock', 'txSync', enumOf(OFF_ON), X('ekLock'), sent('lock'), async (u, v, ch) => u.setTransmitter(ch, 'lock', 4, 6, 2, pick(OFF_ON, v, 'lock') * 2, v), only([TYPE.SR300G2]));
  chan('ekLimiter', 'EK Limiter', 'txSync', enumOf(OFF_ON), X('ekLimiter'), sent('limiter'), async (u, v, ch) => u.setTransmitter(ch, 'limiter', 4, 4, 2, pick(OFF_ON, v, 'the limiter') * 2, v), only([TYPE.SR300G2]));
  chan('ekEqualizer', 'EK Equalizer', 'txSync', enumOf(EK_EQ), X('ekEqualizer'), sent('equalizer'), async (u, v, ch) => u.setTransmitter(ch, 'equalizer', 4, 0, 4, pick(EK_EQ, v, 'the equalizer'), v), only([TYPE.SR300G2]));
  chan('ekFocus', 'EK Stereo Focus', 'txSync', enumOf(EK_FOCUS), X('ekFocus'), sent('focus'), async (u, v, ch) => u.setTransmitter(ch, 'focus', 6, 4, 2, pick(EK_FOCUS, v, 'stereo focus') * 2, v), only([TYPE.SR300G2]));
  chan('ekDisplay', 'EK Display', 'txSync', enumOf(TX_DISPLAY), X('ekDisplay'), sent('display'), async (u, v, ch) => u.setTransmitter(ch, 'display', 6, 0, 4, pick(TX_DISPLAY, v, 'the display') + 1, v), only([TYPE.SR300G2]));
  chan('ekSquelch', 'EK Squelch', 'txSync', enumOf(Object.keys(EK_SQUELCH)), X('ekSquelch'), sent('squelch'), async (u, v, ch) => {
    pick(Object.keys(EK_SQUELCH), v, 'the squelch');
    return u.setTransmitterByte(ch, 'squelch', 9, EK_SQUELCH[v], v);
  }, only([TYPE.SR300G2]));
  return list;
}

export function reportExtras(onState, status) {
  const per = (fn) => ({ channels: Object.fromEntries(status.channels.map((c, i) => [i + 1, fn(c)])) });
  onState(X('alerts'), per((c) => c.alerts));
  onState(X('preset'), per((c) => c.preset ?? ''));
  onState(X('g2RfA'), per((c) => c.rfPercent ? `${c.rfPercent[0]} %` : ''));
  onState(X('g2RfB'), per((c) => c.rfPercent ? `${c.rfPercent[1]} %` : ''));
}
