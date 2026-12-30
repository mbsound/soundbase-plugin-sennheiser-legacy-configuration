import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../driver/em373x/packets.js';
import { Em373xBus } from '../driver/em373x/bus.js';
import { Em373xUnit, MODELS, modelFromAdvert, batteryPercent } from '../driver/em373x/unit.js';
import { buildSettings, reportExtras } from '../driver/em373x/settings.js';
import { FakeEm373x } from '../driver/fake/fake-em373x.js';

async function rig(receivers = 2) {
  const bus = new Em373xBus({ listenPort: 0, unicastPort: null, multicast: null });
  await bus.acquire();
  const fake = await new FakeEm373x({ receivers, replyPort: bus.port }).start();
  bus.devicePort = fake.port;
  const unit = new Em373xUnit({ host: '127.0.0.1', model: receivers === 1 ? MODELS.em3731 : MODELS.em3732, bus, myIp: '127.0.0.1', timing: { statusEveryMs: 50, fullEveryMs: 500, openTimeoutMs: 1000 } });
  return { bus, fake, unit, done: async () => { await unit.close(); await new Promise((r) => setTimeout(r, 50)); bus.release(); await fake.stop(); } };
}

test('names round-trip through the receiver character set', () => {
  const b = P.encodeName('a b|*');
  assert.equal(b.toString('latin1'), 'A?B.:?');
  assert.equal(P.decodeName(b), 'A B|*');
});

test('requests carry the id, the requester and its enable byte', () => {
  const a1 = P.attrib1Request(1, '192.0.2.5');
  assert.equal(a1.length, 0x16c);
  assert.equal(a1.readUInt32LE(0), 0x06120606);
  assert.equal(a1.readUInt32LE(0x10), P.ipToU32('192.0.2.5'));
  assert.equal(a1[0x15a], 1);
  const st = P.statusRequest(0);
  assert.equal(st.toString('hex'), '01070107' + '2c000000' + '00'.repeat(23) + '50001027' + '01' + '00'.repeat(6) + '0101');
});

test('model names from adverts and battery steps', () => {
  assert.equal(modelFromAdvert('EM3732Cmd'), MODELS.em3732com);
  assert.equal(modelFromAdvert('EM3731-II'), MODELS.em3731);
  assert.equal(modelFromAdvert('EM 3732'), MODELS.em3732);
  assert.equal(batteryPercent(1), 0);
  assert.equal(batteryPercent(9), 100);
  assert.equal(batteryPercent(0), null);
});

test('a session reads both receivers and their meters', async () => {
  const { unit, done } = await rig();
  try {
    const id = await unit.open();
    assert.equal(id.model, 'EM 3732');
    assert.equal(id.band, 'B');
    const s = unit.status;
    assert.equal(s.channels.length, 2);
    assert.equal(s.channels[0].name, 'MIC 1');
    assert.equal(s.channels[1].frequencyMhz, 520.6);
    assert.ok(s.channels[0].rf[0] < -60 && s.channels[0].rf[0] > -70);
    assert.equal(s.channels[0].preset, '1.01');
    assert.equal(s.channels[0].antenna, 'A');
    assert.equal(s.channels[0].afPercent, 60);
    assert.equal(s.device.info.Device, 'EM 3732');
    assert.equal(s.device.mac, '02:00:00:37:32:00');
    const settings = buildSettings(unit);
    const byId = (id) => settings.find((x) => x.id === id);
    assert.equal(byId('rightTuner').read(s), '518.000-608.000 MHz');
    assert.equal(byId('otherInfo').read(s), '');
    assert.equal(byId('afOut').read(s, 0), '0 dB');
  } finally {
    await done();
  }
});

test('writes take remote access, then change and confirm', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    // a frequency that is in a bank selects that bank and channel
    await unit.setFrequency(1, 530.0124);
    assert.equal(fake.rx[1].frequencyKhz, 530_000);
    assert.deepEqual([fake.rx[1].bank, fake.rx[1].channel], [2, 3]);
    assert.equal(unit.status.channels[1].preset, '2.03');
    // any other is stored in the user bank
    await unit.setFrequency(1, 531.1);
    assert.equal(fake.rx[1].frequencyKhz, 531_100);
    assert.deepEqual([fake.rx[1].bank, fake.rx[1].channel], [0, 1]);
    assert.equal(unit.status.channels[1].preset, 'U.01');
    // choosing a bank or channel retunes
    let st = await buildSettings(unit).find((x) => x.id === 'channel').write(unit, '7', 2);
    assert.equal(st.channels[1].frequencyMhz, 518 + 0.4 * 6);
    st = await buildSettings(unit).find((x) => x.id === 'bank').write(unit, '6', 2);
    assert.equal(st.channels[1].preset, '6.07');
    assert.equal(st.channels[1].frequencyMhz, (518_000 + 1000 + 5 * 3000 + 6 * 4000) / 1000);
    assert.equal(fake.remote, 1);
    const settings = buildSettings(unit);
    await settings.find((x) => x.id === 'channelName').write(unit, 'lead', 1);
    assert.equal(fake.rx[0].name, 'LEAD');
    assert.equal(unit.remoteHolder, null);
    assert.equal(unit.header.remoteIp, '127.0.0.1');
    await settings.find((x) => x.id === 'squelch').write(unit, '20 µV', 2);
    assert.equal(fake.rx[1].squelch, 12);
    assert.ok(!settings.find((x) => x.id === 'squelch').value.options.includes('1 µV'));
    assert.deepEqual(settings.find((x) => x.id === 'display').value.options, ['Name', 'Bank/Channel']);
    assert.equal(settings.find((x) => x.id === 'command'), undefined); // COM receivers only
    await assert.rejects(settings.find((x) => x.id === 'squelch').write(unit, '7 dB', 1), /must be one of/);
    await settings.find((x) => x.id === 'afOut').write(unit, '+18 dB', 2);
    assert.equal(fake.rx[1].afOut, 28);
    // out of range is refused, never tuned to the nearest edge
    const before = fake.rx[0].frequencyKhz;
    await assert.rejects(unit.setFrequency(0, 700), /outside the receiver's range/);
    assert.equal(fake.rx[0].frequencyKhz, before);
  } finally {
    await done();
  }
  assert.equal(fake.remote, 0);
});

test('a receiver that stops answering is lost', async () => {
  const { unit, fake, done } = await rig(1);
  try {
    await unit.open();
    const lost = new Promise((r) => unit.once('lost', r));
    fake.silent = true;
    const err = await lost;
    assert.match(err.message, /no status/);
  } finally {
    await done();
  }
});

test('version reply lines: known facts by key, log lines dropped, the rest kept as text', () => {
  const info = P.parseVersionLines(['Em373x-i: Device: EM 3732', 'IP-Address: 192.0.2.4', 'Em373x-w: tuner 2: pll unlock', 'Build: 7', '---']);
  assert.deepEqual(info, { Device: 'EM 3732', 'IP-Address': '192.0.2.4', other: 'Build: 7; ---' });
});

test('remote access held by another computer refuses the change and is left alone', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    fake.remote = 1;
    fake.remoteIp = P.ipToU32('192.0.2.9');
    await unit.requestAll();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(unit.remoteHolder, '192.0.2.9');
    await assert.rejects(buildSettings(unit).find((x) => x.id === 'squelch').write(unit, '20 µV', 1), /another computer \(192\.0\.2\.9\)/);
    assert.equal(fake.rx[0].squelch, 5);
  } finally {
    await done();
  }
  assert.equal(fake.remote, 1); // closing does not release someone else's access
});

test('a competing controller that acquires remote access during our request is not mistaken for us', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    const original = fake.applyAttrib1.bind(fake);
    fake.applyAttrib1 = (rx, msg, rinfo) => {
      if (msg[P.LAYOUT.HDR_ENABLE.attrib1 + P.LAYOUT.HE.remote] && msg[P.LAYOUT.H.remote]) {
        fake.remote = 1;
        fake.remoteIp = P.ipToU32('192.0.2.9');
      }
      return original(rx, msg, rinfo);
    };
    await assert.rejects(unit.write(0, { squelch: 12 }), /another computer/);
    assert.equal(fake.rx[0].squelch, 5);
    assert.equal(unit.haveRemote, false);
  } finally {
    await done();
  }
  assert.equal(fake.remote, 1);
});

test('a cleared holder address is not confused with an unchanged holder', async () => {
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    await unit.write(0, { squelch: 3 });
    assert.equal(unit.haveRemote, true);
    fake.remoteIp = 0;
    await unit.requestAll();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(unit.header.remoteIp, null);
  } finally {
    await done();
  }
  assert.equal(fake.remote, 1); // held, but not shown as ours: not given up
});

test('a failed send rejects the change and leaves nothing unhandled', async () => {
  const { unit, bus, done } = await rig();
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    await unit.open();
    const send = bus.send.bind(bus);
    bus.send = () => Promise.reject(new Error('send ENETUNREACH'));
    await assert.rejects(unit.write(0, { squelch: 3 }), /ENETUNREACH/);
    await new Promise((r) => setTimeout(r, 1200));
    bus.send = send;
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await done();
  }
});

test('a session closed while opening leaves nothing running', async () => {
  const { unit, fake, bus, done } = await rig();
  try {
    const opening = unit.open();
    await unit.close();
    await assert.rejects(opening, /closed/);
    const before = fake.received.length;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fake.received.length, before);
    assert.equal(bus.users, 1); // only the rig's own hold
  } finally {
    await done();
  }
});

test('closing during a pending bus acquisition does not release another session', async () => {
  let finishAcquire;
  const bus = {
    users: 1,
    acquire() { this.users++; return new Promise((resolve) => { finishAcquire = resolve; }); },
    release() { this.users--; },
    off() {},
  };
  const unit = new Em373xUnit({ host: '127.0.0.1', model: MODELS.em3731, bus });
  const opening = unit.open();
  await unit.close();
  assert.equal(bus.users, 2);
  finishAcquire();
  await assert.rejects(opening, /closed/);
  assert.equal(bus.users, 1);
});

test('a packet that is not one we know is written to the log, so a tester can send it', async () => {
  const { bus, done } = await rig();
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return write(chunk, ...rest);
  };
  try {
    const junk = Buffer.from('deadbeef0102030405060708', 'hex');
    bus.dispatch(junk, { address: '192.0.2.50', port: 8137 });
    bus.dispatch(junk, { address: '192.0.2.50', port: 8137 });
  } finally {
    process.stdout.write = write;
    await done();
  }
  const hits = lines.filter((l) => l.includes('unrecognised packet from 192.0.2.50'));
  assert.equal(hits.length, 1); // once, however often it arrives
  assert.match(hits[0], /12 bytes: deadbeef 01020304 05060708/);
});

test('the receiver\'s own meter scales, the frequency list and identify', async () => {
  // RF on the receiver's log µV bar, as its own scale marks it
  assert.deepEqual([3, 10, 30, 100, 300].map(P.rfBar), [11, 34, 56, 79, 100]);
  assert.equal(P.rfBar(301), 0);
  assert.equal(P.rfBar(1), 1);
  const { unit, fake, done } = await rig();
  try {
    await unit.open();
    fake.rx[0].rf = [300, 3];
    fake.rx[0].af = 15;
    await unit.requestAll();
    await new Promise((r) => setTimeout(r, 150));
    const c = unit.status.channels[0];
    assert.deepEqual(c.rfBar, [100, 11]);
    assert.equal(c.deviation, 15);
    const settings = buildSettings(unit);
    const byId = (id) => settings.find((s) => s.id === id);
    assert.equal(byId('lowerLimit').read(unit.status, 0), '518.000 MHz');
    assert.equal(byId('upperLimit').read(unit.status, 0), '608.000 MHz');
    // one entry of the user bank changes; the rest stay
    const before = [...fake.rx[1].userBank];
    await byId('userChannel5').write(unit, 530.012, 2);
    assert.equal(fake.rx[1].userBank[4], 530_000);
    assert.deepEqual(fake.rx[1].userBank.filter((_, i) => i !== 4), before.filter((_, i) => i !== 4));
    assert.equal(byId('userChannel5').read(unit.status, 1), 530);
    // identify, once the receiver has said it can be
    assert.equal(byId('identify').role, 'identify');
    await byId('identify').write(unit, true, 1);
    assert.deepEqual(fake.identified, [0]);
    await assert.rejects(byId('identify').write(unit, 'yes', 1), /true or false/);
  } finally {
    await done();
  }
});

test('the antenna lamps light the antenna in use, and neither while muted', async () => {
  const { unit, fake, done } = await rig(1);
  const lamps = async () => {
    await unit.requestAll();
    await new Promise((r) => setTimeout(r, 100));
    const got = {};
    reportExtras((key, value) => (got[key.split('.').pop()] = value), unit.status);
    return [got.antennaA.channels[1], got.antennaB.channels[1]];
  };
  try {
    await unit.open();
    fake.rx[0].rf = [200, 20];
    assert.deepEqual(await lamps(), [1, 0]);
    fake.rx[0].rf = [20, 200];
    assert.deepEqual(await lamps(), [0, 1]);
    fake.rx[0].mute = 1;
    assert.deepEqual(await lamps(), [0, 0]);
  } finally {
    await done();
  }
});
