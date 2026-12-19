// The adapter itself (no HTTP): lifecycle, failure handling, and that what it
// reports is what the manifest declares.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMonitoringAdapter, discoverDevices, shutdownDiscovery, getSimulator, productId, PRODUCTS } from '../adapter.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = fn();
    if (hit) return hit;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
};

function open(modelId) {
  const state = new Map();
  const warnings = [];
  const adapter = createMonitoringAdapter({ id: `sim:${modelId}`, product: productId(modelId) }, { simulate: true });
  adapter.onState = (key, value) => state.set(key, value);
  adapter.onWarnings = (w) => warnings.push(...w);
  return { adapter, state, warnings };
}
const status = async (p) => {
  try {
    await p;
    return 202;
  } catch (err) {
    return err.status ?? err;
  }
};

test.before(() => discoverDevices({ simulate: true, discover: false }));
test.after(() => shutdownDiscovery());

const models = PRODUCTS.map((p) => p.split('/')[1]);

for (const modelId of models) {
  test(`${modelId}: every card row is bound to something this model reports, in the declared scope`, async () => {
    const { adapter, state } = open(modelId);
    try {
      await adapter.open();
      await until(() => state.has('meters'), 6000, 'meters');
      await delay(300);
      const product = manifest.products.find((p) => p.model.id === modelId);
      for (const node of [...product.layout.channel, ...product.layout.device]) {
        if (!node.bind) continue;
        const key = node.bind.startsWith('x.') ? node.bind : node.bind.split('.')[0];
        assert.ok(state.has(key), `${modelId}: card binds ${node.bind}, which is never reported`);
      }
      const declared = new Map(manifest.stateKeys.filter((k) => typeof k === 'object').map((k) => [k.key, k.scope]));
      for (const [key, value] of state) {
        if (!key.startsWith('x.')) continue;
        assert.ok(declared.has(key), `${key} is reported but not declared`);
        const scope = value && typeof value === 'object' && 'channels' in value ? 'channel' : 'device';
        assert.equal(scope, declared.get(key), `${key} is reported per ${scope}`);
      }
    } finally {
      await adapter.close();
    }
  });

  test(`${modelId}: wrong kinds of value are turned away without a change`, async () => {
    const { adapter } = open(modelId);
    try {
      const { properties } = await adapter.open();
      for (const p of properties.filter((x) => x.access === 'readWrite')) {
        for (const value of [null, {}, true, ['x'], 'definitely not an option \u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9']) {
          if (p.value.type === 'string' && typeof value === 'string') continue;
          const code = await status(adapter.setProperty({ propertyId: p.id, value, ...(p.scope === 'channel' ? { channelIndex: 1 } : {}) }));
          assert.ok(code === 400 || code === 409, `${modelId} ${p.id} took ${JSON.stringify(value)} (${code})`);
        }
      }
      for (const p of properties.filter((x) => x.access === 'readOnly').slice(0, 2)) {
        assert.equal(await status(adapter.setProperty({ propertyId: p.id, value: 'x', channelIndex: 1 })), 400);
      }
      assert.equal(await status(adapter.setProperty({ propertyId: 'nope', value: 1 })), 400);
      assert.equal(await status(adapter.setProperty({ propertyId: 'frequency', value: 500, channelIndex: 99 })), 400);
    } finally {
      await adapter.close();
    }
  });
}

test('a device removed while it is connecting leaves no session behind', async () => {
  const { adapter } = open('em9046');
  const opening = adapter.open();
  await adapter.close();
  await assert.rejects(opening);
  const fake = getSimulator('em9046').fake;
  await delay(400);
  assert.equal(fake.server.connections.size, 0);
});

test('a receiver that goes quiet shows offline, comes back by itself, and refuses changes meanwhile as unavailable', async () => {
  const { adapter, state } = open('em3732');
  const fake = getSimulator('em3732').fake;
  try {
    await adapter.open();
    assert.deepEqual(state.get('connection'), { connected: true });
    fake.silent = true;
    await until(() => state.get('connection')?.connected === false, 12_000, 'offline');
    assert.equal(await status(adapter.setProperty({ propertyId: 'frequency', value: 520, channelIndex: 1 })), 503);
    fake.silent = false;
    await until(() => state.get('connection')?.connected === true, 12_000, 'reconnect');
    assert.equal(await status(adapter.setProperty({ propertyId: 'frequency', value: 520.5, channelIndex: 1 })), 202);
  } finally {
    fake.silent = false;
    await adapter.close();
  }
});

test('changes sent together are applied one after another', async () => {
  const { adapter, state } = open('em3732');
  try {
    await adapter.open();
    const results = await Promise.all(['A1', 'B2', 'C3', 'D4'].map((n) => status(adapter.setProperty({ propertyId: 'channelName', value: n, channelIndex: 1 }))));
    assert.deepEqual(results, [202, 202, 202, 202]);
    assert.equal(state.get('channelName').channels[1], 'D4');
  } finally {
    await adapter.close();
  }
});

test('simulators start once however many ask, and stay while a simulated device is open', async () => {
  await shutdownDiscovery();
  await delay(300); // sockets finish closing
  const handles = () => process._getActiveHandles().length;
  const before = handles();
  await Promise.all([discoverDevices({ simulate: true, discover: false }), discoverDevices({ simulate: true, discover: false }), discoverDevices({ simulate: true, discover: false })]);
  const once = handles() - before;
  await shutdownDiscovery();
  await delay(300);
  assert.equal(handles(), before); // everything a start opened is closed again
  await discoverDevices({ simulate: true, discover: false });
  assert.equal(handles() - before, once);
  const { adapter, state } = open('net1');
  try {
    await adapter.open();
    // the setting is turned off while the device is still added
    await discoverDevices({ simulate: false, discover: false });
    await delay(1500);
    assert.deepEqual(state.get('connection'), { connected: true });
    assert.ok(getSimulator('net1'));
  } finally {
    await adapter.close();
  }
  assert.deepEqual(await discoverDevices({ simulate: false, discover: false }), []);
  assert.equal(getSimulator('net1'), null);
});
