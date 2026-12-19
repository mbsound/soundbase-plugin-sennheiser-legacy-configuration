import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../driver/net1/packets.js';
import { TYPE, newRecord } from '../driver/net1/types.js';
import { Net1Bus } from '../driver/net1/bus.js';
import { Net1Unit } from '../driver/net1/unit.js';
import { buildSettings, reportExtras } from '../driver/net1/settings.js';
import { FakeNet1 } from '../driver/fake/fake-net1.js';
import { Store } from '../driver/common/store.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function rig({ store = new Store() } = {}) {
  const bus = new Net1Bus({ listenPort: 0, unicastPort: null, multicast: null, base: 321 });
  await bus.acquire();
  const fake = await new FakeNet1({ replyPort: bus.port }).start();
  bus.devicePort = fake.port;
  const unit = new Net1Unit({ host: '127.0.0.1', bus, myIp: '127.0.0.1', timing: { lostAfterMs: 800 }, store });
  const settings = () => buildSettings(unit);
  const set = (id, value, ch) => settings().find((x) => x.id === id).write(unit, value, ch);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return { bus, fake, unit, set, settings, wait, done: async () => { await unit.close(); bus.release(); await fake.stop(); } };
}

test('the controller image carries watched ids and a transmitter block per unit', () => {
  const rec = newRecord(TYPE.EM3532);
  const dl = P.downlinkBlock([{ port: 1, record: rec }, { port: 6, sr: true, record: newRecord(TYPE.SR300G2) }, { port: 7, record: null }]);
  const img = P.pcImage(P.emptyCommand(), [7], [dl]);
  assert.equal(img.subarray(0, 6).toString('hex'), '000600010100');
  assert.equal(img.readUInt16BE(0x118), img.length - 0x118);
  const [d] = P.parseDownlinks(img);
  assert.deepEqual(d.ports, [{ port: 1, sr: false }, { port: 6, sr: true }, { port: 7, sr: false }]);
  assert.deepEqual(d.records.map((r) => r.length), [10, 12]);
  const [dg, ...rest] = P.datagrams(img, 321, 5);
  assert.equal(rest.length, 0);
  assert.equal(dg.length, 1414);
  // an image larger than one fragment is never cut short
  assert.equal(P.datagrams(Buffer.alloc(3000), 1, 0).length, 3);
});

test('images reassemble from fragments', () => {
  const r = new P.Reassembler();
  const img = Buffer.alloc(3000, 7);
  const parts = P.datagrams(img, 9, 0, { pad: false });
  assert.equal(r.push('a', parts[0]), null);
  assert.equal(r.push('a', parts[1]), null);
  assert.deepEqual(r.push('a', parts[2]).image, img);
});

test('a truncated receiver block invalidates the image instead of shifting later ports', () => {
  const fake = new FakeNet1();
  const image = fake.image();
  const firstBlock = 6 + P.COMMAND_BLOCK + 0x60;
  image.writeUInt16BE(image.length, firstBlock);
  assert.equal(P.parseNet1Image(image), null);
});

test('closing during a pending bus acquisition does not release another session', async () => {
  let finishAcquire;
  const bus = {
    users: 1,
    acquire() { this.users++; return new Promise((resolve) => { finishAcquire = resolve; }); },
    release() { this.users--; },
    off() {},
  };
  const unit = new Net1Unit({ host: '127.0.0.1', bus });
  const opening = unit.open();
  await unit.close();
  assert.equal(bus.users, 2);
  finishAcquire();
  await assert.rejects(opening, /closed/);
  assert.equal(bus.users, 1);
});

test('every receiver type on the ports is decoded', async () => {
  const { unit, wait, done } = await rig();
  try {
    await unit.open();
    await wait(300);
    const s = unit.status;
    assert.equal(s.device.unitNumber, 4711);
    assert.deepEqual(s.channels.slice(0, 8).map((c) => c.receiver), ['EM 3532', 'EM 3532', 'EM 300 G2', 'EM 500 G2', 'EM 550 G2', 'SR 300 IEM G2', 'ew G2 (old firmware)', '']);
    const [em3532, , em300, em500, , sr] = s.channels;
    assert.equal(em3532.preset, 'Ch 1');
    assert.equal(em300.name, 'G2 3');
    assert.equal(em300.preset, '1.01');
    assert.equal(em300.banks[0].filter(Boolean).length, 8);
    assert.equal(em500.banks[0].filter(Boolean).length, 20);
    assert.equal(em500.batteryPercent, 75);
    assert.deepEqual(em300.rf, []);
    assert.ok(em300.rfPercent[0] >= 0 && em300.rfPercent[0] <= 100);
    const reported = new Map();
    reportExtras((key, value) => reported.set(key, value), s);
    assert.equal(reported.get('x.sennheiser-legacy.g2RfA').channels[3], `${em300.rfPercent[0]} %`);
    assert.equal(sr.rf.length, 0);
    assert.equal(sr.txOn, true);
    assert.equal(sr.banks[0].filter(Boolean).length, 12);
    assert.equal(s.channels[6].frequencyMhz, undefined);
    // the transmitter facts a G2 receiver streams
    await wait(2000);
    assert.equal(unit.status.channels[2].tx.type, 'SKM 300 G2');
    assert.equal(unit.status.channels[2].tx.name, 'HANDHELD');
    assert.equal(unit.status.channels[2].tx.sensitivity, -10);
  } finally {
    await done();
  }
});

test('EM 3532: channel select, typed frequency, settings', async () => {
  const { unit, fake, set, done } = await rig();
  try {
    await unit.open();
    let st = await set('frequency', 526.6, 2); // in its table at entry 3 (channel 4)
    let r = fake.receivers.get(2);
    assert.equal(r.channelIndex, 3);
    assert.equal(st.channels[1].preset, 'Ch 4');
    const store = fake.commands.findLast((c) => c.id === 7);
    assert.equal(store.params[1], 3); // channel number goes 0-based
    st = await set('frequency', 530.001, 2); // not in the table: stored in the current entry, stepped up to 5 kHz
    assert.equal(r.frequencyKhz, 530_005);
    assert.equal(r.table[3].channel, 4); // its channel number is kept
    st = await set('em3532Channel', '10', 1);
    assert.equal(fake.receivers.get(1).channelIndex, 9);
    assert.equal(st.channels[0].frequencyMhz, 530.8);
    await set('squelch', `${(await import('../driver/net1/packets.js')).rawToUv(77)} µV`, 1);
    assert.equal(fake.receivers.get(1).squelch, 77);
    await set('remote', 'On', 1);
    assert.equal(fake.receivers.get(1).remote, 1);
    await set('txRfPower', 'High', 1);
    await set('txEqualizer', 'Low Cut 190', 1);
    await new Promise((res) => setTimeout(res, 300));
    const rec = fake.records.get(1);
    assert.equal(rec[3] & 7, 5);
    assert.equal(rec[4] & 0x0f, 2);
    assert.equal(unit.status.channels[0].tx.rfPower, 'High');
  } finally {
    await done();
  }
});

test('G2 receivers: presets, typed frequency, settings, per-type commands', async () => {
  const { unit, fake, set, done } = await rig();
  try {
    await unit.open();
    const em500 = fake.receivers.get(4);
    // choosing a bank or channel retunes to the stored preset
    let st = await set('channel', '5', 4);
    assert.equal(em500.frequencyKhz, em500.banks[0][4]);
    assert.equal(st.channels[3].preset, '1.05');
    st = await set('bank', '3', 4);
    assert.equal(st.channels[3].preset, '3.05');
    // a typed frequency that is a preset selects it; another goes into bank U
    st = await set('frequency', em500.banks[6][2] / 1000, 4);
    assert.equal(st.channels[3].preset, '7.03');
    st = await set('frequency', 540.01, 4);
    assert.equal(em500.frequencyKhz, 540_025);
    assert.equal(st.channels[3].preset, 'U.01');
    await assert.rejects(set('channel', '12', 3), /8 channels/); // the EM 300 G2 has 8 per bank
    // per-type command ids
    await set('equalizer', 'Low Cut', 4);
    assert.equal(em500.equalizer, 2);
    await set('lock', 'On', 4);
    assert.equal(em500.lock, 1);
    assert.equal(fake.commands.findLast((c) => c.target === 4).id, 0x0d);
    await set('lock', 'On', 3);
    assert.equal(fake.commands.findLast((c) => c.target === 3).id, 0x0c);
    await set('g2Squelch', 'High', 3);
    assert.equal(fake.receivers.get(3).g2Squelch, 3);
    await set('afOut', '+12 dB', 5);
    assert.equal(fake.receivers.get(5).afOut, 6);
    st = await set('channelName', 'Vox', 3);
    assert.equal(fake.receivers.get(3).name, 'Vox');
    assert.equal(st.channels[2].name, 'Vox');
    await set('txSensitivity', '-30 dB', 3);
    await set('txPilot', 'On', 3);
    await new Promise((res) => setTimeout(res, 300));
    const rec = fake.records.get(3);
    assert.equal((rec[2] << 24) >> 24, -30);
    assert.equal(rec[3] >> 6, 2);
    // the SR 300 IEM G2 takes single-byte parameters
    await set('mode', 'Mono', 6);
    assert.equal(fake.receivers.get(6).mode, 0);
    assert.equal(fake.commands.findLast((c) => c.target === 6).params.length, 1);
    await set('ekSquelch', 'Mid', 6);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(fake.records.get(6)[9], 15);
    // the old ew G2 takes nothing
    await assert.rejects(set('frequency', 530, 7), /does not hold a receiver with this setting/);
    // a row for another receiver type is refused, not applied
    await assert.rejects(set('txRfPower', 'High', 3), /does not hold/);
    await assert.rejects(set('bank', 'U', 1), /does not hold/);
  } finally {
    await done();
  }
});

test('NET 1 name, remote holder, and a unit that goes quiet', async () => {
  const { unit, fake, set, done } = await rig();
  try {
    await unit.open();
    const st = await set('deviceName', 'Stage Left');
    assert.equal(fake.name, 'Stage Left');
    assert.equal(st.device.name, 'Stage Left');
    assert.equal(unit.status.device.remote, 'Held by this computer');
    const lost = new Promise((r) => unit.once('lost', r));
    fake.silent = true;
    assert.match((await lost).message, /no image/);
  } finally {
    await done();
  }
});

test('EM 3532 names are remembered across restarts, per NET 1 and port', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sb-names-')), 'remembered.json');
  let r = await rig({ store: new Store(file) });
  try {
    await r.unit.open();
    await r.set('channelName', 'LEAD VOX', 1);
    assert.equal(r.fake.receivers.get(1).name, 'LEAD VOX');
  } finally {
    await r.done();
  }
  // a new session, as after a restart: the name comes back from the store
  r = await rig({ store: new Store(file) });
  try {
    await r.unit.open();
    assert.equal(r.unit.status.channels[0].name, 'LEAD VOX');
    assert.equal(r.unit.status.channels[1].name, '');
  } finally {
    await r.done();
  }
});

test('garbled datagrams are dropped, not fatal', async () => {
  const { bus, unit, done } = await rig();
  try {
    await unit.open();
    for (const fill of [0xff, 0x00, 0x7f]) {
      const junk = Buffer.alloc(0x200, fill);
      junk.writeUInt32BE(5, 0);
      junk.writeUInt32BE(0x200 - P.HEADER, 4);
      junk.writeUInt16BE(0, 8);
      assert.doesNotThrow(() => bus.receive(junk, { address: '127.0.0.1' }));
    }
    assert.equal(P.parseNet1Image(Buffer.alloc(0x150, 0xff)), null);
    assert.equal(unit.status.channels[0].receiver, 'EM 3532');
  } finally {
    await done();
  }
});

test('a refused command does not make the next one fail', async () => {
  const { unit, fake, set, done } = await rig();
  try {
    await unit.open();
    fake.clearDelayMs = 400;
    await set('remote', 'On', 1); // takes remote access first
    // the simulator refuses a frequency outside its range (error code 3)
    await assert.rejects(unit.storeEm3532(1, 0, 1, 900_000), /refused the command \(error code 3\)/);
    await set('booster', 'On', 1);
    assert.equal(fake.receivers.get(1).booster, 1);
  } finally {
    await done();
  }
});

test('transmitter records survive an unrelated port change; a changed port starts afresh', async () => {
  const { unit, fake, set, wait, done } = await rig();
  try {
    await unit.open();
    await set('txRfPower', 'High', 1);
    await set('txPilot', 'On', 3);
    fake.receivers.delete(5); // a receiver elsewhere is unplugged
    await wait(300);
    assert.equal(unit.status.channels[0].tx.rfPower, 'High');
    assert.equal(fake.records.get(1)[3] & 7, 5);
    fake.receivers.get(3).type = 2; // port 3 now holds another model
    await wait(300);
    assert.equal(unit.status.channels[2].tx.pilot, undefined);
  } finally {
    await done();
  }
});

test('remote access taken by another controller refuses changes', async () => {
  const { unit, fake, set, wait, done } = await rig();
  try {
    await unit.open();
    await set('booster', 'On', 1);
    fake.holder = [192, 0, 2, 77];
    await wait(250);
    assert.equal(unit.status.device.remote, 'Held by 192.0.2.77');
    await assert.rejects(set('booster', 'Off', 1), /another computer \(192\.0\.2\.77\)/);
    assert.equal(fake.receivers.get(1).booster, 1);
  } finally {
    await done();
  }
  assert.equal(fake.remote, 1); // and it is not released on the way out
});

test('pending transmitter settings are discarded when remote access changes hands', async () => {
  const { unit, fake, set, wait, done } = await rig();
  try {
    await unit.open();
    await set('txRfPower', 'High', 1);
    await wait(250);
    assert.equal(fake.records.get(1)[3] & 7, 5);
    fake.holder = [192, 0, 2, 77];
    await wait(350);
    assert.equal(unit.haveRemote, false);
    assert.equal(fake.records.get(1)[3] & 7, 0);
    assert.equal(unit.status.channels[0].tx.rfPower, undefined);
    await assert.rejects(set('txRfPower', 'Low', 1), /another computer/);
  } finally {
    await done();
  }
});

test('a NET 1 that acknowledges but does not grant remote access receives no setting change', async () => {
  const { unit, fake, set, done } = await rig();
  try {
    await unit.open();
    const original = fake.apply.bind(fake);
    fake.apply = (command) => command.target === 0 && command.id === P.CMD.enableRemote ? 0 : original(command);
    await assert.rejects(set('booster', 'On', 1), /did not confirm remote access/);
    assert.equal(fake.receivers.get(1).booster, 0);
    assert.equal(fake.commands.some((command) => command.target === 1), false);
  } finally {
    await done();
  }
});

test('unknown trailing bytes are not presented as an EM 3532 channel name', async () => {
  const { unit, fake, wait, done } = await rig();
  try {
    const original = fake.em3532Block.bind(fake);
    fake.em3532Block = (receiver) => {
      const block = Buffer.concat([original(receiver), Buffer.from('NOT-A-NAME')]);
      block.writeUInt16BE(block.length, 0);
      return block;
    };
    await unit.open();
    await wait(150);
    assert.equal(unit.status.channels[0].name, '');
  } finally {
    await done();
  }
});

test('a session reopened right after a loss can still send commands', async () => {
  const { bus, unit, fake, set, wait, done } = await rig();
  let second = null;
  try {
    await unit.open();
    await set('booster', 'On', 1);
    const lost = new Promise((r) => unit.once('lost', r));
    fake.silent = true;
    await lost;
    // the successor opens while the old session is still winding down
    second = new Net1Unit({ host: '127.0.0.1', bus, myIp: '127.0.0.1', timing: { lostAfterMs: 800 }, store: new Store() });
    fake.silent = false;
    await second.open();
    await wait(1200);
    await buildSettings(second).find((x) => x.id === 'booster').write(second, 'Off', 1);
    assert.equal(fake.receivers.get(1).booster, 0);
  } finally {
    await second?.close();
    await done();
  }
});
