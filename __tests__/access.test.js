// Remote access is given back whenever this plugin asked for it, and only then;
// and what receivers do behind the plugin's back is noticed.

import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import os from 'node:os';
import * as P373 from '../driver/em373x/packets.js';
import { Em373xBus } from '../driver/em373x/bus.js';
import { Em373xUnit, MODELS } from '../driver/em373x/unit.js';
import { buildSettings as settings373 } from '../driver/em373x/settings.js';
import { FakeEm373x } from '../driver/fake/fake-em373x.js';
import { Em9046Unit } from '../driver/em9046/unit.js';
import { buildSettings as settings9046 } from '../driver/em9046/settings.js';
import { FakeEm9046 } from '../driver/fake/fake-em9046.js';
import * as N from '../driver/net1/packets.js';
import { Net1Bus } from '../driver/net1/bus.js';
import { Net1Unit } from '../driver/net1/unit.js';
import { TYPE } from '../driver/net1/types.js';
import { FakeNet1 } from '../driver/fake/fake-net1.js';
import { Store } from '../driver/common/store.js';

const LOCAL = '127.0.0.1';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (fn()) return;
    await wait(5);
  }
  assert.fail(`did not happen within ${ms} ms: ${fn}`);
}

async function em373x(t, timing = {}) {
  const bus = new Em373xBus({ listenPort: 0, unicastPort: null, multicast: null });
  await bus.acquire();
  const fake = await new FakeEm373x({ receivers: 2, replyPort: bus.port }).start();
  bus.devicePort = fake.port;
  const make = () => new Em373xUnit({ host: LOCAL, model: MODELS.em3732, bus, myIp: LOCAL, timing });
  const unit = make();
  t.after(async () => {
    await unit.close();
    bus.release();
    await fake.stop();
  });
  return { fake, unit, make };
}

async function em9046(t) {
  const fake = await new FakeEm9046().start();
  const make = () => new Em9046Unit({ host: LOCAL, port: fake.port, timing: { pollMs: 150, levelsMs: 100, timeoutMs: 2000 } });
  const unit = make();
  t.after(async () => {
    await unit.close();
    await fake.stop();
  });
  return { fake, unit, make };
}

async function net1(t, options = {}, timing = {}) {
  const bus = new Net1Bus({ listenPort: 0, unicastPort: null, multicast: null, base: 321 });
  await bus.acquire();
  const fake = await new FakeNet1({ replyPort: bus.port, ...options }).start();
  bus.devicePort = fake.port;
  const make = () => new Net1Unit({ host: LOCAL, bus, myIp: LOCAL, timing, store: new Store() });
  const unit = make();
  t.after(async () => {
    await unit.close();
    bus.release();
    await fake.stop();
  });
  return { fake, unit, make };
}

// --- access another program on this computer took -------------------------------

test('EM 373x: access this computer already held is used and kept', async (t) => {
  const { fake, unit } = await em373x(t);
  Object.assign(fake, { remote: 1, remoteIp: 0x7f000001 });
  await unit.open();
  await unit.write(0, { squelch: 6 });
  await unit.close();
  await wait(80);
  assert.equal(fake.remote, 1);
});

test('EM 9046: access this computer already held is used and kept', async (t) => {
  const { fake, unit } = await em9046(t);
  fake.table['mainframe.remoteip'] = LOCAL;
  await unit.open();
  await unit.setFrequency(1, 510);
  await unit.close();
  assert.equal(fake.table['mainframe.remoteip'], LOCAL);
});

test('NET 1: access this computer already held is used and kept', async (t) => {
  const { fake, unit } = await net1(t);
  Object.assign(fake, { remote: 1, holder: [127, 0, 0, 1] });
  await unit.open();
  await unit.setByte(1, 'squelch', 50);
  await unit.close();
  await wait(200);
  assert.equal(fake.remote, 1);
});

// --- access asked for as the session ends -----------------------------------------

test('EM 373x: closing while access is being taken still gives it back', async (t) => {
  const { fake, unit } = await em373x(t);
  await unit.open();
  const real = fake.reply.bind(fake);
  fake.reply = (b, r) => setTimeout(() => real(b, r), 30);
  const write = unit.write(0, { squelch: 6 }).catch(() => {});
  await wait(10);
  await unit.close();
  await write;
  await wait(80);
  assert.equal(fake.remote, 0);
});

test('EM 9046: closing while access is being taken still gives it back', async (t) => {
  const { fake, unit } = await em9046(t);
  await unit.open();
  const write = unit.setFrequency(1, 510).catch(() => {});
  await until(() => fake.table['mainframe.remoteip']);
  await unit.close();
  await write;
  assert.equal(fake.table['mainframe.remoteip'], '');
});

test('NET 1: closing while access is being taken still gives it back', async (t) => {
  const { fake, unit } = await net1(t);
  await unit.open();
  const write = unit.setByte(1, 'squelch', 50).catch(() => {});
  await until(() => fake.remote);
  await unit.close();
  await write;
  assert.equal(fake.remote, 0);
  assert.deepEqual({ ...fake.answer }, { device: 0, error: 0, cmd: 0 });
});

test('EM 373x: access granted after the plugin stopped waiting is given back', async (t) => {
  const { fake, unit } = await em373x(t, { replyTimeoutMs: 20 });
  await unit.open();
  const real = fake.reply.bind(fake);
  fake.reply = () => {}; // the request arrives, its answers do not
  await assert.rejects(unit.write(0, { squelch: 6 }), /did not grant/);
  fake.reply = real;
  assert.equal(fake.remote, 1);
  await unit.close();
  await wait(80);
  assert.equal(fake.remote, 0);
});

test('EM 373x: a late packet that shows access free does not forget it', async (t) => {
  const { fake, unit } = await em373x(t);
  await unit.open();
  await unit.write(0, { squelch: 6 });
  fake.remote = 0;
  await unit.requestAll();
  await wait(80);
  fake.remote = 1;
  await unit.requestAll();
  await wait(80);
  await unit.close();
  await wait(80);
  assert.equal(fake.remote, 0);
});

// --- access left behind by a dropout ----------------------------------------------

test('EM 373x: access left behind by a dropout is given back after reconnecting', async (t) => {
  const { fake, unit, make } = await em373x(t, { statusEveryMs: 30, openTimeoutMs: 200 });
  await unit.open();
  await unit.write(0, { squelch: 6 });
  const lost = new Promise((r) => unit.once('lost', r));
  const real = fake.onMessage.bind(fake);
  fake.onMessage = () => {}; // off the network: nothing arrives, nothing is answered
  await lost;
  await assert.rejects(make().open()); // a retry that comes too early
  fake.onMessage = real;
  assert.equal(fake.remote, 1);
  const again = make();
  await again.open();
  await again.close();
  await wait(80);
  assert.equal(fake.remote, 0);
});

test('EM 9046: access left behind by a dropout is given back after reconnecting', async (t) => {
  const { fake, unit, make } = await em9046(t);
  await unit.open();
  await unit.setFrequency(1, 510);
  const lost = new Promise((r) => unit.once('lost', r));
  await fake.stop();
  await lost;
  assert.equal(fake.table['mainframe.remoteip'], LOCAL);
  await assert.rejects(make().open()); // a retry that comes too early
  await fake.start(LOCAL, fake.port);
  const again = make();
  await again.open();
  await again.close();
  assert.equal(fake.table['mainframe.remoteip'], '');
});

test('NET 1: access left behind by a dropout is given back after reconnecting', async (t) => {
  const { fake, unit, make } = await net1(t, {}, { lostAfterMs: 600, openTimeoutMs: 300 });
  await unit.open();
  await unit.setByte(1, 'squelch', 50);
  const lost = new Promise((r) => unit.once('lost', r));
  fake.silent = true;
  await lost;
  await assert.rejects(make().open());
  fake.silent = false;
  const again = make();
  await again.open();
  assert.equal(fake.remote, 1);
  await again.close();
  assert.equal(fake.remote, 0);
});

test('two simulated receivers at one address keep their access apart', async (t) => {
  const a = await em373x(t);
  const b = await em373x(t);
  await a.unit.open();
  await b.unit.open();
  Object.assign(b.fake, { remote: 1, remoteIp: 0x7f000001 }); // another program's
  await a.unit.write(0, { squelch: 6 });
  await b.unit.requestAll();
  await wait(80);
  await b.unit.close();
  await wait(80);
  assert.equal(b.fake.remote, 1);
  await a.unit.close();
  await wait(80);
  assert.equal(a.fake.remote, 0);
});

// --- EM 373x ------------------------------------------------------------------------

test('EM 373x: a bank changed at the receiver does not mislead a frequency', async (t) => {
  const { fake, unit } = await em373x(t);
  await unit.open();
  const khz = fake.rx[0].userBank[9];
  fake.rx[0].userBank[9] = 600_000;
  await unit.setFrequency(0, khz / 1000);
  assert.equal(fake.rx[0].frequencyKhz, khz);
  assert.equal(unit.status.channels[0].frequencyMhz, khz / 1000);
});

test('EM 3732: one silent receiver is not shown with old readings', async (t) => {
  const { fake, unit } = await em373x(t, { statusEveryMs: 30, fullEveryMs: 400 });
  await unit.open();
  await until(() => unit.status.channels[1].txOn);
  const real = fake.reply.bind(fake);
  const second = [0x06120607, 0x06120609, 0x06120610];
  fake.reply = (b, r) => second.includes(b.readUInt32LE(0)) || real(b, r);
  await until(() => /No Answer/.test(unit.status.channels[1].alerts));
  const [one, two] = unit.status.channels;
  assert.equal(two.txOn, false);
  assert.equal(two.batteryPercent, null);
  assert.deepEqual(two.rf, [null, null]);
  assert.equal(two.upperMhz, 608); // what it can tune to is not a reading
  assert.equal(one.txOn, true);
  assert.equal(unit.closed, false);
  fake.reply = real;
  await until(() => unit.status.channels[1].txOn);
  assert.doesNotMatch(unit.status.channels[1].alerts, /No Answer/);
});

test('EM 3732: a receiver that sends no status while it scans is not called silent', async (t) => {
  const { fake, unit } = await em373x(t, { statusEveryMs: 20 });
  await unit.open();
  const real = fake.reply.bind(fake);
  fake.reply = (b, r) => b.readUInt32LE(0) === 0x06120610 || real(b, r);
  let cancel = false;
  fake.scanBlockMs = 60_000; // takes the scan on, and takes its time
  const scan = unit.scan(1, 518_000, 540_000, { cancelled: () => cancel });
  scan.catch(() => {});
  await wait(600);
  assert.doesNotMatch(unit.status.channels[1].alerts, /No Answer/);
  cancel = true;
  await scan;
  await unit.stopScan(1);
  await until(() => /No Answer/.test(unit.status.channels[1].alerts));
});

// --- EM 9046 ------------------------------------------------------------------------

test('EM 9046: a preset stored again under the same name does not mislead a frequency', async (t) => {
  const { fake, unit } = await em9046(t);
  await unit.open();
  const khz = unit.presetFrequencies[1][3];
  const key = Object.keys(fake.table).find((k) => /channel_1\.presets\.frequencyArray\./.test(k));
  fake.table[key] = fake.table[key].map((f, i) => (i === 3 ? 600_000 : f));
  await unit.setFrequency(1, khz / 1000);
  assert.equal(Number(fake.table['mainframe.channel_1.presets.frequency']), khz);
});

test('EM 9046: names padded with spaces are read and confirmed', async (t) => {
  const { fake, unit } = await em9046(t);
  const set = fake.set.bind(fake);
  fake.set = (p, v) => set(p, /\.name$/.test(p) ? String(v).padEnd(8) : v);
  fake.table['mainframe.channel_1.handheld.name'] = 'MIC 1   ';
  await unit.open();
  assert.equal(unit.channelStatus(1).name, 'MIC 1');
  await unit.setChannel(1, 'handheld.name', 'VOX');
  assert.equal(unit.channelStatus(1).name, 'VOX');
  await unit.set('mainframe.network.name', 'STAGE');
  assert.equal(unit.status.device.name, 'STAGE');
});

test('EM 9046: modules removed, refitted and added while connected are read afresh', async (t) => {
  const { fake, unit } = await em9046(t);
  await unit.open();
  const at = 'mainframe.channel_2.';
  const saved = Object.entries(fake.table).filter(([k]) => k.startsWith(at) && k !== `${at}type`);
  fake.table[`${at}type`] = 'EMReceiverNotAvailable';
  for (const [k] of saved) delete fake.table[k];
  await until(() => !unit.fitted(2));
  assert.equal(unit.channelStatus(2).name, '');
  for (const [k, v] of saved) fake.table[k] = v;
  fake.table[`${at}handheld.name`] = 'BACK';
  fake.table[`${at}type`] = 'EMReceiver';
  await until(() => unit.channelStatus(2).name === 'BACK');
  assert.equal([...unit.unknown].filter((k) => k.startsWith(at)).length, 0);
  for (const [k, v] of saved) fake.table[k.replace('channel_2', 'channel_7')] = v;
  fake.table['mainframe.channel_7.type'] = 'EMReceiver';
  await until(() => unit.items(7, 'encryption').length);
  await settings9046(unit).find((s) => s.id === 'encryption').write(unit, 'On', 7);
});

// --- NET 1 --------------------------------------------------------------------------

test('NET 1: images heard twice, as on two interfaces, are read', async (t) => {
  const { fake, unit } = await net1(t);
  let seq = 0;
  let fragments = 0;
  fake.send = function () {
    const all = N.datagrams(this.image(), this.base, seq, { pad: false });
    seq += all.length;
    fragments = all.length;
    for (const d of all) for (let i = 0; i < 2; i++) this.socket.send(d, this.replyPort, LOCAL);
  };
  await unit.open();
  assert.ok(fragments >= 3);
});

test('NET 1: a receiver swapped while a change waits does not get the old one’s command', async (t) => {
  const { fake, unit } = await net1(t, { ports: { 1: TYPE.EM300G2 } });
  await unit.open();
  const other = new FakeNet1({ ports: { 1: TYPE.EM500G2 } }).receivers.get(1);
  other.pilot = 0;
  const change = unit.setByte(1, 'lock', 1);
  change.catch(() => {});
  await wait(20);
  fake.receivers.set(1, other);
  await assert.rejects(change, /changed meanwhile/);
  assert.equal(other.pilot, 0);
});

test('NET 1: a corrected computer clock is not taken for silence', async (t) => {
  const { unit } = await net1(t);
  await unit.open();
  let lost = false;
  unit.once('lost', () => (lost = true));
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + (ahead += 3_600_000); // later at every look
  t.after(() => (Date.now = real));
  await wait(1200);
  assert.equal(lost, false);
});

test('NET 1: closing one of two sessions keeps the other’s waiting transmitter settings', async (t) => {
  const { fake, unit, make } = await net1(t);
  const other = make();
  t.after(() => other.close());
  await unit.open();
  await other.open();
  await unit.setByte(1, 'squelch', 50);
  await other.setTransmitter(1, 'rfPower', 3, 0, 3, 5, 'High');
  await until(() => (fake.records.get(1)?.[3] & 7) === 5);
  await unit.close();
  await wait(500);
  assert.equal(fake.records.get(1)[3] & 7, 5);
  assert.equal(fake.remote, 1);
  await other.close();
  assert.equal(fake.remote, 0);
});

for (const [name, Bus] of [['EM 373x', Em373xBus], ['NET 1', Net1Bus]]) {
  test(`${name}: a network that comes up later is joined`, async (t) => {
    const real = os.networkInterfaces;
    const join = dgram.Socket.prototype.addMembership;
    t.after(() => {
      os.networkInterfaces = real;
      dgram.Socket.prototype.addMembership = join;
    });
    const joined = [];
    dgram.Socket.prototype.addMembership = (group, addr) => joined.push(addr);
    os.networkInterfaces = () => ({});
    const bus = new Bus({ listenPort: 0, unicastPort: null, joinEveryMs: 50 });
    await bus.acquire();
    t.after(() => bus.release());
    os.networkInterfaces = () => ({ en9: [{ family: 'IPv4', internal: false, address: '192.0.2.30' }] });
    await until(() => joined.includes('192.0.2.30'), 1000);
    assert.deepEqual((bus.warnings ?? []).filter((w) => /could not join/.test(w)), []);
  });
}

// --- frequencies out of range ----------------------------------------------------------

test('a frequency outside the range is refused, and the edges themselves are not', async (t) => {
  const a = await em373x(t);
  await a.unit.open();
  const before = a.fake.rx[0].frequencyKhz;
  await assert.rejects(a.unit.setFrequency(0, 700), /700\.000 MHz is outside the receiver's range, 518\.000–608\.000 MHz/);
  assert.equal(a.fake.rx[0].frequencyKhz, before);
  const user = settings373(a.unit).find((s) => s.id === 'userChannel5');
  const list = [...a.fake.rx[0].userBank];
  await assert.rejects(user.write(a.unit, 700, 1), /outside the receiver's range/);
  assert.deepEqual(a.fake.rx[0].userBank, list);
  await a.unit.setFrequency(0, 608);
  assert.equal(a.fake.rx[0].frequencyKhz, 608_000);

  const b = await em9046(t);
  // a limit whose MHz value does not multiply back exactly
  b.fake.table['mainframe.boosterManager.activeRange.minFrequency'] = 512_050;
  await b.unit.open();
  const was = b.fake.table['mainframe.channel_1.presets.frequency'];
  await assert.rejects(b.unit.setFrequency(1, 900), /outside the receiver's range/);
  assert.equal(b.fake.table['mainframe.channel_1.presets.frequency'], was);
  await b.unit.setFrequency(1, 512.05);
  assert.equal(Number(b.fake.table['mainframe.channel_1.presets.frequency']), 512_050);

  const c = await net1(t);
  await c.unit.open();
  for (const n of [1, 3]) {
    const mhz = c.unit.channelStatus(n).frequencyMhz;
    await assert.rejects(c.unit.setFrequency(n, 900), /port \d: 900\.000 MHz is outside the receiver's range/);
    assert.equal(c.unit.channelStatus(n).frequencyMhz, mhz);
  }
});

// --- simulators -------------------------------------------------------------------------

test('simulators do not keep every request for ever', async () => {
  const a = new FakeEm373x({ receivers: 2 });
  a.reply = () => {};
  for (let i = 0; i < 3000; i++) a.onMessage(P373.statusRequest(0), { address: LOCAL, port: 9 });
  assert.ok(a.received.length <= 1000, `EM 373x kept ${a.received.length}`);
  const b = new FakeEm9046();
  for (let i = 0; i < 3000; i++) b.set('mainframe.network.name', 'A');
  assert.ok(b.sets.length <= 1000, `EM 9046 kept ${b.sets.length}`);
});
