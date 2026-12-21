// The adapter through the real shell over HTTP, against the simulated receivers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { PRODUCTS, productId, discoverDevices, shutdownDiscovery, getSimulator } from '../adapter.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

async function openEvents() {
  const controller = new AbortController();
  const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const records = [];
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.startsWith(':')) continue;
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          records.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {}
  })();
  return { records, close: () => controller.abort() };
}

const waitFor = async (predicate, timeoutMs = 5000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await predicate();
    if (hit) return hit;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const latest = (s, id, key) =>
  s.records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === id)
    .flatMap((r) => r.data.patches)
    .filter((p) => p.key === key)
    .at(-1)?.value;

test.before(async () => {
  // the shell's own discovery reads the saved config: keep the simulators on, the network off
  const r = await request('PUT', '/config', { values: { simulate: true, discover: false } });
  assert.ok(r.status < 300, JSON.stringify(r.body));
});

test.after(async () => {
  await shutdownDiscovery();
  await handle.close();
});

test('every product the adapter can announce is declared in the manifest, and nothing else', () => {
  assert.deepEqual(manifest.products.map((p) => p.deviceTypeId).sort(), [...PRODUCTS].sort());
  for (const p of manifest.products) {
    assert.equal(p.manufacturer.id, 'sennheiser');
    assert.equal(p.model.id, p.deviceTypeId.split('/')[1]);
    assert.match(p.model.displayName, /^Sennheiser /);
  }
});

test('one simulated unit per product, each at its own address', async () => {
  const on = await discoverDevices({ simulate: true, discover: false });
  assert.deepEqual(on.map((d) => d.product).sort(), [...PRODUCTS].sort());
  assert.equal(new Set(on.map((d) => d.transport.host)).size, on.length);
  // clear of 127.0.0.1, where other plugins' simulated devices sit
  assert.ok(on.every((d) => d.transport.host.startsWith('127.0.30.')));
});

async function addSim(modelId) {
  const id = `sim:${modelId}`;
  const added = await request('POST', '/devices', { id, product: productId(modelId), config: {} });
  assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
  const row = await waitFor(async () => {
    const d = (await request('GET', '/devices')).body.devices.find((x) => x.id === id);
    return d?.status.status === 'ok' ? d : null;
  }, 15_000, `${modelId} to open`);
  const path = `/devices/${encodeURIComponent(id)}`;
  const cmd = (propertyId, value, channelIndex) => request('POST', `${path}/commands`, { requestId: `t-${Math.random().toString(36).slice(2)}`, propertyId, value, ...(channelIndex ? { channelIndex } : {}) });
  return { id, row, cmd, remove: () => request('DELETE', path) };
}

const titleCase = (row) => {
  for (const p of row.properties) assert.ok(p.label.split(' ').every((w) => !/^[a-z]/.test(w)), `"${p.label}" is not Title Case`);
};

test('EM 3732: meters, settings and writes', async () => {
  const stream = await openEvents();
  const { id, row, cmd, remove } = await addSim('em3732');
  try {
    assert.equal(row.channelCount, 2);
    titleCase(row);
    const props = new Map(row.properties.map((p) => [p.id, p]));
    for (const p of ['channelName', 'frequency', 'bank', 'channel', 'squelch', 'display', 'lock', 'booster', 'clock', 'afOut']) assert.ok(props.has(p), p);
    assert.equal(props.get('afOut').access, 'readWrite');
    for (const p of ['deviceInfo', 'ipAddress', 'macAddress', 'band', 'tuningRange', 'leftTuner', 'rightTuner', 'remoteAccess']) assert.equal(props.get(p)?.access, 'readOnly', p);
    const meters = await waitFor(() => latest(stream, id, 'meters')?.channels?.[2]?.rf1 != null && latest(stream, id, 'meters'), 5000, 'meters');
    assert.equal(meters.channels[1].txOn, true);
    assert.equal(latest(stream, id, 'channelName').channels[1], 'MIC 1');
    assert.equal(latest(stream, id, 'x.sennheiser-legacy.preset').channels[1], '1.01');
    assert.match(latest(stream, id, 'x.sennheiser-legacy.ipAddress'), /^127\.0\.30\.\d$/);
    assert.equal(latest(stream, id, 'battery').channels[1].percent, 80);
    assert.equal((await cmd('frequency', 530.5, 2)).status, 202);
    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[2] === 530.5, 5000, 'frequency');
    // a typed frequency that is in a bank shows that bank and channel
    await cmd('frequency', 525, 2);
    await waitFor(() => latest(stream, id, 'x.sennheiser-legacy.preset')?.channels?.[2] === '3.01', 5000, 'preset from frequency');
    const order = row.properties.filter((p) => p.scope === 'channel' && p.group === 'rf').map((p) => p.id);
    assert.deepEqual(order.slice(0, 2), ['bank', 'channel']); // one row
    // choosing a preset retunes, and the frequency follows on the card
    await cmd('bank', '6', 1);
    await waitFor(() => latest(stream, id, 'x.sennheiser-legacy.bank')?.channels?.[1] === '6', 5000, 'bank');
    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[1] === 534, 5000, 'frequency after bank');
    await cmd('channel', '4', 1);
    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[1] === 546, 5000, 'frequency after channel');
    await cmd('channelName', 'vox', 1);
    await waitFor(() => latest(stream, id, 'channelName')?.channels?.[1] === 'VOX', 5000, 'name');
    assert.equal(getSimulator('em3732').fake.rx[0].name, 'VOX');
  } finally {
    await remove();
    stream.close();
  }
});

test('EM 9046: eight channels, receiver-supplied options, writes', async () => {
  const stream = await openEvents();
  const { id, row, cmd, remove } = await addSim('em9046');
  try {
    assert.equal(row.channelCount, 8);
    titleCase(row);
    const props = new Map(row.properties.map((p) => [p.id, p]));
    assert.deepEqual(props.get('handheldRfMode').value.options, ['HD', 'LR']);
    assert.deepEqual(props.get('state').value.options, ['Normal', 'Standby', 'Scanning']);
    const meters = await waitFor(() => latest(stream, id, 'meters')?.channels?.[1]?.lqi != null && latest(stream, id, 'meters'), 5000, 'meters');
    assert.equal(meters.channels[1].txOn, true);
    assert.equal(meters.channels[8].txOn, false);
    assert.equal(latest(stream, id, 'x.sennheiser-legacy.alerts').channels[8], 'No Receiver');
    assert.equal(latest(stream, id, 'deviceProperties').firmwareVersion, '4.0.1');
    await cmd('frequency', 650.1, 3);
    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[3] === 650.1, 5000, 'frequency');
    await cmd('handheldRfMode', 'LR', 3);
    await waitFor(() => latest(stream, id, 'x.sennheiser-legacy.handheldRfMode')?.channels?.[3] === 'LR', 5000, 'rf mode');
    assert.equal((await cmd('frequency', 600, 8)).status, 409);
  } finally {
    await remove();
    stream.close();
  }
});

test('NET 1: ten ports, every receiver type, writes', async () => {
  const stream = await openEvents();
  const { id, row, cmd, remove } = await addSim('net1');
  try {
    assert.equal(row.channelCount, 10);
    titleCase(row);
    const props = new Map(row.properties.map((p) => [p.id, p]));
    assert.deepEqual(props.get('bank').visibleWhen, { property: 'receiver', in: ['EM 300 G2', 'EM 500 G2', 'EM 550 G2', 'SR 300 IEM G2'] });
    const rf = row.properties.filter((p) => p.scope === 'channel' && p.group === 'rf').map((p) => p.id);
    assert.deepEqual(rf.slice(0, 2), ['bank', 'channel']); // one row
    await waitFor(() => latest(stream, id, 'meters')?.channels?.[1]?.rf1 != null, 5000, 'meters');
    const receivers = latest(stream, id, 'x.sennheiser-legacy.receiver').channels;
    assert.deepEqual([1, 3, 4, 5, 6, 7, 8].map((n) => receivers[n]), ['EM 3532', 'EM 300 G2', 'EM 500 G2', 'EM 550 G2', 'SR 300 IEM G2', 'ew G2 (old firmware)', '']);
    assert.equal(latest(stream, id, 'deviceName'), 'NET1 SIM');
    await cmd('channel', '6', 4);
    await waitFor(() => latest(stream, id, 'x.sennheiser-legacy.preset')?.channels?.[4] === '1.06', 6000, 'preset');
    await cmd('booster', 'On', 1);
    await waitFor(() => latest(stream, id, 'x.sennheiser-legacy.booster')?.channels?.[1] === 'On', 6000, 'booster');
  } finally {
    await remove();
    stream.close();
  }
});

for (const modelId of ['em9046', 'em3732']) {
  test(`${modelId}: a sweep over HTTP, beside monitoring`, async () => {
    const { id, remove } = await addSim(modelId);
    const path = `/devices/${encodeURIComponent(id)}`;
    try {
      const startHz = modelId === 'em9046' ? 500_000_000 : 538_000_000;
      const cfg = await request('POST', `${path}/configuration`, { startHz, stopHz: startHz + 2_000_000 });
      assert.equal(cfg.status, 200, JSON.stringify(cfg.body));
      assert.equal(cfg.body.pointCount, 81);
      assert.equal((await request('POST', `${path}/sweep/start`)).status < 300, true);
      const trace = await waitFor(async () => {
        const t = await request('GET', `${path}/trace`);
        return t.status === 200 ? t.body : null;
      }, 20_000, `${modelId} trace`);
      assert.equal(trace.amplitudesDbm.length, 81);
      assert.equal(trace.startHz, startHz);
      assert.ok(trace.amplitudesDbm.every((v) => Number.isFinite(v)));
      assert.equal((await request('POST', `${path}/sweep/stop`)).status < 300, true);
      // monitoring carries on through it
      const row = (await request('GET', '/devices')).body.devices.find((d) => d.id === id);
      assert.equal(row.status.status, 'ok');
    } finally {
      await remove();
    }
  });
}
