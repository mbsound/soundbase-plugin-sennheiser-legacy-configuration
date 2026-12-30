// The adapter while a receiver changes under it: what can be set follows, and
// a refused change is explained and leaves the state as it was.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonitoringAdapter, discoverDevices, shutdownDiscovery, getSimulator, productId } from '../adapter.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (fn()) return;
    await delay(25);
  }
  assert.fail(`did not happen within ${ms} ms: ${fn}`);
};

test.before(() => discoverDevices({ simulate: true, discover: false }));
test.after(() => shutdownDiscovery());

async function open(t, modelId) {
  const h = { state: new Map(), warnings: [], fake: getSimulator(modelId).fake };
  h.adapter = createMonitoringAdapter({ id: `sim:${modelId}`, product: productId(modelId) }, { simulate: true });
  h.adapter.onState = (key, value) => h.state.set(key, value);
  h.adapter.onWarnings = (w) => (h.warnings = w);
  h.opened = await h.adapter.open();
  h.set = (propertyId, value, channelIndex) => h.adapter.setProperty({ propertyId, value, channelIndex });
  h.warning = (id) => h.warnings.find((w) => w.id === id)?.message;
  t.after(() => h.adapter.close());
  return h;
}

test('a refused frequency leaves the state alone and says why until a change succeeds', async (t) => {
  for (const [modelId, ch] of [['em3732', 1], ['em9046', 1], ['net1', 1]]) {
    const h = await open(t, modelId);
    const before = h.state.get('frequency').channels[ch];
    await assert.rejects(h.set('frequency', 900, ch), (err) => err.status === 409 && /outside the receiver's range/.test(err.message));
    assert.equal(h.state.get('frequency').channels[ch], before, modelId);
    assert.match(h.warning('refused'), /^Frequency \(channel 1\) was not changed: .*900\.000 MHz is outside the receiver's range/);
    assert.deepEqual(h.state.get('connection'), { connected: true });
    await h.set('frequency', before, ch);
    assert.equal(h.warning('refused'), undefined);
  }
});

test('EM 9046: a module fitted after opening can be set, and the dialog is said to be out of date', async (t) => {
  // opened with no module anywhere: nothing a module offers is listed
  const { fake } = getSimulator('em9046');
  const kept = { ...fake.table };
  t.after(() => Object.assign(fake.table, kept));
  for (const k of Object.keys(fake.table)) if (/^mainframe\.channel_\d\./.test(k)) {
    if (k.endsWith('.type')) fake.table[k] = 'EMReceiverNotAvailable';
    else delete fake.table[k];
  }
  const h = await open(t, 'em9046');
  assert.ok(!h.opened.properties.some((p) => p.id === 'encryption'));
  assert.equal(h.warning('choices'), undefined);
  for (const [k, v] of Object.entries(kept)) if (k.startsWith('mainframe.channel_1.')) fake.table[k] = v;
  await until(() => h.warning('choices'));
  assert.equal(h.state.get('channelName').channels[1], 'MIC 1');
  await h.set('encryption', 'On', 1);
  assert.equal(h.state.get('x.sennheiser-legacy.encryption').channels[1], 'On');
  // taken out again: its settings refuse, rather than being unknown
  for (const k of Object.keys(fake.table)) if (k.startsWith('mainframe.channel_1.') && !k.endsWith('.type')) delete fake.table[k];
  fake.table['mainframe.channel_1.type'] = 'EMReceiverNotAvailable';
  await until(() => h.warning('choices') === undefined);
  assert.equal(h.state.get('channelName').channels[1], '');
  await assert.rejects(h.set('encryption', 'Off', 1), /no receiver module is fitted in channel 1/);
});

test('EM 9046: another frequency range is tuned at once, within the limits the dialog has', async (t) => {
  const h = await open(t, 'em9046');
  const range = 'mainframe.boosterManager.activeRange.';
  const kept = [h.fake.table[`${range}minFrequency`], h.fake.table[`${range}maxFrequency`]];
  t.after(() => ([h.fake.table[`${range}minFrequency`], h.fake.table[`${range}maxFrequency`]] = kept));
  const { min, max } = h.opened.properties.find((p) => p.id === 'frequency').value;
  assert.deepEqual([min, max], [470, 798]);
  h.fake.table[`${range}maxFrequency`] = 638_000;
  await until(() => /638\.000/.test(h.state.get('x.sennheiser-legacy.tuningRange')));
  await assert.rejects(h.set('frequency', 700, 1), /outside the receiver's range, 470\.000–638\.000 MHz/);
  h.fake.table[`${range}minFrequency`] = 550_000;
  h.fake.table[`${range}maxFrequency`] = 798_000;
  await until(() => /798\.000/.test(h.state.get('x.sennheiser-legacy.tuningRange')));
  await h.set('frequency', 700, 1);
  assert.equal(h.state.get('frequency').channels[1], 700);
  assert.equal(h.warning('choices'), undefined);
});

test('EM 9046: a longer preset list can be used as soon as the channel has it', async (t) => {
  const h = await open(t, 'em9046');
  const at = 'mainframe.channel_2.presets.';
  const kept = { ...h.fake.table };
  t.after(() => Object.assign(h.fake.table, kept));
  h.fake.table[`${at}presetlist.items`] = Array.from({ length: 20 }, (_, i) => `3.${String(i + 1).padStart(2, '0')}`);
  h.fake.table[`${at}frequencyArray.3`] = Array.from({ length: 20 }, (_, i) => 600_000 + i * 1000);
  await until(() => h.warning('choices'));
  await h.set('preset', '20', 2);
  assert.equal(h.state.get('frequency').channels[2], 619);
});
