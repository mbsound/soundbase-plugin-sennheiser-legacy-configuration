import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Em9046Unit, parseLevels, batteryPercent } from '../driver/em9046/unit.js';
import { connect, parseMethodTypes, FrameReader } from '../driver/em9046/gsdo.js';
import { buildSettings } from '../driver/em9046/settings.js';
import { FakeEm9046, encodeLevels, levelsAt } from '../driver/fake/fake-em9046.js';

async function rig(opts = {}) {
  const fake = await new FakeEm9046(opts).start();
  fake.animate();
  const unit = new Em9046Unit({ host: '127.0.0.1', port: fake.port, timing: { pollMs: 100, levelsMs: 50, timeoutMs: 2000 } });
  return { fake, unit, done: async () => { await unit.close(); await fake.stop(); } };
}

test('meter records decode to dBm, dB and flags', () => {
  const record = { rf: [-60, -65], af: -40, quality: [6, 5] };
  const l = parseLevels(encodeLevels([...Array(7).fill(record), null]));
  assert.equal(l.length, 8);
  assert.deepEqual(l[0].rf, [-60.5, -65.5]); // whole-dB steps: the low bit is not part of the level
  assert.equal(l[0].af, -40.5);
  assert.deepEqual(l[0].quality, [6, 5]);
  assert.equal(l[7].mute, true);
  assert.equal(parseLevels(Buffer.alloc(20)), null);
  assert.equal(batteryPercent(5), 100);
  // the simulator's meters stay in range and move smoothly from one reading to the next
  let last = levelsAt(0);
  for (let t = 1; t < 15 * 60 * 5; t++) {
    const now = levelsAt(t);
    for (let i = 0; i < 6; i++) {
      for (const v of now[i].rf) assert.ok(v > -110 && v < -30, `rf ${v}`);
      assert.ok(Math.abs(now[i].rf[0] - last[i].rf[0]) < 4 || now[i].rf[0] < -70 || last[i].rf[0] < -70, 'rf jumps only on a dropout');
    }
    last = now;
  }
  assert.equal(batteryPercent(2), 25);
  assert.equal(batteryPercent(0), null);
});

test('a session reads channels, lists and meters', async () => {
  const { unit, done } = await rig();
  try {
    const id = await unit.open();
    assert.equal(id.firmware, '4.0.1');
    await new Promise((r) => setTimeout(r, 150));
    const s = unit.status;
    assert.equal(s.device.name, 'EM9046');
    assert.equal(s.device.hours, 1234);
    assert.equal(s.channels[0].name, 'MIC 1');
    assert.equal(s.channels[0].frequencyMhz, 501.25);
    assert.equal(s.channels[0].fitted, true);
    assert.equal(s.channels[7].fitted, false);
    assert.equal(s.channels[7].alerts, 'No Receiver');
    assert.equal(s.channels[0].txOn, true);
    assert.ok(s.channels[0].rf[0] < -30 && s.channels[0].rf[0] > -110);
    assert.equal(s.channels[0].indexed['handheld.rfMode'], 'HD');
  } finally {
    await done();
  }
});

test('writes ask for remote access, set, and read back', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    const settings = buildSettings(unit);
    let st = await settings.find((x) => x.id === 'frequency').write(unit, 612.012, 2);
    assert.equal(fake.table['mainframe.channel_2.presets.frequency'], 612_000);
    assert.equal(st.channels[1].frequencyMhz, 612);
    assert.equal(fake.sets[0].path, 'mainframe.remoteip');
    st = await settings.find((x) => x.id === 'channelName').write(unit, 'lead', 1);
    assert.equal(st.channels[0].name, 'LEAD');
    // a preset tunes; a typed preset frequency selects the preset
    st = await settings.find((x) => x.id === 'preset').write(unit, '4', 4);
    assert.equal(fake.table['mainframe.channel_4.presets.frequency'], 505_000 + 15_000);
    assert.equal(st.channels[3].preset, '1.04');
    st = await settings.find((x) => x.id === 'frequency').write(unit, 535, 4);
    assert.equal(fake.table['mainframe.channel_4.presets.presetlist.index'], 6);
    assert.equal(st.channels[3].preset, '1.07');
    st = await settings.find((x) => x.id === 'frequency').write(unit, 536.1, 4);
    assert.equal(st.channels[3].preset, '');
    assert.deepEqual(settings.find((x) => x.id === 'handheldGain').value.options, ['0 dB', '3 dB', '6 dB', '9 dB', '12 dB']);
    await settings.find((x) => x.id === 'handheldGain').write(unit, '9 dB', 2);
    assert.equal(fake.table['mainframe.channel_2.handheld.gain.index'], 3);
    assert.deepEqual(settings.find((x) => x.id === 'state').value.options, ['Normal', 'Standby', 'Scanning']);
    await settings.find((x) => x.id === 'state').write(unit, 'Standby', 5);
    assert.equal(fake.table['mainframe.channel_5.state.selectedItem'], 'standby');
    fake.table['mainframe.channel_6.state.selectedItem'] = 'monitoring';
    await unit.poll();
    await assert.rejects(settings.find((x) => x.id === 'state').write(unit, 'Normal', 6), /scanning/);
    assert.equal(unit.status.channels[0].afSource, 'Mic');
    st = await settings.find((x) => x.id === 'handheldRfMode').write(unit, 'LR', 3);
    assert.equal(fake.table['mainframe.channel_3.handheld.rfMode.index'], 1);
    assert.equal(st.channels[2].indexed['handheld.rfMode'], 'LR');
    await assert.rejects(settings.find((x) => x.id === 'frequency').write(unit, 600, 8), /no receiver module/);
    const byId = (id) => settings.find((x) => x.id === id);
    assert.deepEqual(byId('wordClock').value.options, ['44.1', '48.0', '88.2', '96.0', 'external']);
    await byId('wordClock').write(unit, '96.0');
    assert.equal(fake.table['mainframe.wordclock.index'], 3);
    assert.deepEqual(byId('frequencyRange').value.options[1], '550.000–798.000 MHz');
    await byId('frequencyRange').write(unit, '470.000–638.000 MHz');
    assert.equal(fake.table['mainframe.boosterManager.frequencyRanges.index'], 0);
    st = await byId('slot1xlr3').write(unit, '6');
    assert.equal(fake.table['mainframe.audioout_1.xlr3.level.selectedItem'], '6');
    assert.equal(byId('slot1xlr3').read(st), '6');
    assert.equal(byId('slot2xlr1'), undefined); // a digital card has no levels
    assert.equal(byId('slot2Card').read(st), 'Digital');
    assert.equal(byId('lan1').read(st), '02:00:00:90:46:01');
    assert.equal(byId('ipAddress').access, 'readOnly');
    st = await byId('deviceName').write(unit, 'stage l');
    assert.equal(st.device.name, 'STAGE L');
    await settings.find((x) => x.id === 'frequency').write(unit, 900, 1);
    assert.equal(fake.table['mainframe.channel_1.presets.frequency'], 798_000);
  } finally {
    await done();
  }
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fake.table['mainframe.remoteip'], '');
});

test('a receiver that goes away is lost', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    const lost = new Promise((r) => unit.once('lost', r));
    await fake.stop();
    assert.match((await lost).message, /closed|stopped/);
  } finally {
    await done();
  }
});

test('a channel moved to another preset bank offers and tunes that bank', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    const settings = buildSettings(unit);
    fake.switchBank(1, 2, 700_000);
    await unit.poll();
    assert.equal(unit.status.channels[0].preset, '2.01');
    const st = await settings.find((x) => x.id === 'preset').write(unit, '3', 1);
    assert.equal(fake.table['mainframe.channel_1.presets.frequency'], 702_000);
    assert.equal(st.channels[0].preset, '2.03');
    // a typed frequency is looked up in the bank that is current now
    await settings.find((x) => x.id === 'frequency').write(unit, 705, 1);
    assert.equal(fake.table['mainframe.channel_1.presets.presetlist.index'], 5);
  } finally {
    await done();
  }
});

test('remote access held by another computer refuses changes and is not released', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    const settings = buildSettings(unit);
    await settings.find((x) => x.id === 'frequency').write(unit, 600, 1);
    fake.table['mainframe.remoteip'] = '192.0.2.9'; // taken over since
    await assert.rejects(settings.find((x) => x.id === 'frequency').write(unit, 610, 1), /another computer \(192\.0\.2\.9\)/);
    assert.equal(fake.table['mainframe.channel_1.presets.frequency'], 600_000);
  } finally {
    await done();
  }
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fake.table['mainframe.remoteip'], '192.0.2.9');
});

test('a competing controller acquiring access during our request cannot authorize a write', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    const original = fake.set.bind(fake);
    fake.set = (path, value) => {
      if (path === 'mainframe.remoteip') fake.table[path] = '192.0.2.9';
      return original(path, value);
    };
    await assert.rejects(unit.setChannel(1, 'presets.frequency', 600000), /another computer/);
    assert.notEqual(fake.table['mainframe.channel_1.presets.frequency'], 600000);
    assert.equal(unit.haveRemote, false);
  } finally {
    await done();
  }
  assert.equal(fake.table['mainframe.remoteip'], '192.0.2.9');
});

test('a receiver that leaves remote access unclaimed does not receive a write', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    const original = fake.set.bind(fake);
    fake.set = (path, value) => {
      if (path === 'mainframe.remoteip') return;
      return original(path, value);
    };
    await assert.rejects(unit.setChannel(1, 'presets.frequency', 600000), /did not confirm remote access/);
    assert.notEqual(fake.table['mainframe.channel_1.presets.frequency'], 600000);
  } finally {
    await done();
  }
});

test('a change is not reported as successful when the receiver ignores it', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    const original = fake.set.bind(fake);
    fake.set = (path, value) => {
      if (path === 'mainframe.channel_1.presets.frequency') return;
      return original(path, value);
    };
    await assert.rejects(unit.setChannel(1, 'presets.frequency', 600000), /did not confirm/);
    assert.notEqual(fake.table['mainframe.channel_1.presets.frequency'], 600000);
  } finally {
    await done();
  }
});

test('meters are observed when a direct read returns nothing, or is refused', async () => {
  for (const mode of [true, 'raise']) {
    const { unit, done } = await rig({ pushLevelsOnly: mode });
    try {
      await unit.open();
      assert.equal(unit.levelMode, 'observe');
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(unit.status.channels[0].rf.length, 2);
    } finally {
      await done();
    }
  }
});

test('a failed connect leaves no listening socket behind', async () => {
  const before = process._getActiveHandles().length;
  for (let i = 0; i < 5; i++) await assert.rejects(connect({ host: '127.0.0.1', port: 9, timeoutMs: 500 }));
  assert.ok(process._getActiveHandles().length <= before);
});

test('strangers and rubbish on the advertised port do not disturb the session', async () => {
  const { unit, done } = await rig();
  const unhandled = [];
  const onErr = (e) => unhandled.push(e);
  process.on('uncaughtException', onErr);
  try {
    await unit.open();
    const port = unit.client.connection.advertisePort;
    assert.ok(port > 0);
    // rubbish on the advertised port ends only that connection
    {
      await new Promise((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port }, () => {
          s.write(Buffer.from('0000000900000000', 'hex'));
          setTimeout(() => { s.destroy(); resolve(); }, 100);
        });
        s.on('error', resolve);
      });
    }
    await unit.poll();
    assert.equal(unit.status.device.name, 'EM9046');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('uncaughtException', onErr);
    await done();
  }
});

test('malformed type strings and oversized frames are refused, not looped on', () => {
  for (const bad of ['@"', '{"', 'v0@0:0{a="x']) assert.throws(() => parseMethodTypes(bad));
  const huge = Buffer.alloc(8);
  huge.writeUInt32BE(2, 0);
  huge.writeUInt32BE(0xffffffff, 4);
  assert.throws(() => new FrameReader().push(huge), /unreasonable/);
});
