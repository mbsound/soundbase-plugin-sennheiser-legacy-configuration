// Sennheiser receivers on the SoundBase contract.
//
// Each family (driver/families.js) knows how to find its receivers, open a
// session to one and describe its settings; this file turns any family's
// sessions into SoundBase state. Once a device has connected, a lost session
// is retried for as long as the device stays added, with the card showing it
// offline meanwhile.

import { HttpError } from '@soundbase/plugin-shell';
import { FAMILIES } from './driver/families.js';
import { toProperties, reportSettings, SettingError, GROUPS } from './driver/common/settings.js';
import { PLUGIN_ID, X } from './driver/common/ids.js';
import { log, logOnce } from './driver/common/log.js';
export { log };

export { PLUGIN_ID, X };
export const NET_ID_PREFIX = 'net:';
export const productId = (modelId) => `plugin:${PLUGIN_ID}/${modelId}`;

/** Every model of every family: { family, model }, by model id. */
const MODELS = new Map(FAMILIES.flatMap((family) => family.models.map((model) => [model.id, { family, model }])));
export const PRODUCTS = [...MODELS.keys()].map(productId);

const FIND_TTL_MS = 5000;
const RECONNECT_STEPS_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];
const OFFLINE_WARNING_AFTER_MS = 5000;

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
export const isIpv4 = (s) => IPV4.test(String(s ?? '').trim());

/** The model a device is, from its product id. */
export function modelOf(device) {
  const id = String(device?.product ?? device?.deviceTypeId ?? '').split('/').pop();
  const hit = MODELS.get(id) ?? MODELS.get(String(device?.id ?? '').split(':').pop());
  if (!hit) throw new Error(`"${device?.product ?? device?.id}" is not a receiver this plugin drives`);
  return hit;
}

/** Where to reach a device: its config, else its `net:` id. */
export function resolveHost(device) {
  const cfg = device?.config ?? {};
  if (typeof cfg.host === 'string' && cfg.host.trim()) {
    const host = cfg.host.trim();
    if (!isIpv4(host)) throw new Error(`"${host}" is not an IPv4 address`);
    return host;
  }
  const id = typeof device?.id === 'string' ? device.id : '';
  if (id.startsWith(NET_ID_PREFIX)) {
    const host = id.slice(NET_ID_PREFIX.length).split('/')[0];
    if (isIpv4(host)) return host;
  }
  throw new Error('a receiver needs an IP address (the "IP Address" field)');
}

// ---------------------------------------------------------------------------
// Simulators
// ---------------------------------------------------------------------------

const simulators = new Map(); // model id -> simulator
const simId = (modelId) => `sim:${modelId}`;
// Simulators all listen on 127.0.0.1, but the host refuses two devices at one address,
// and other plugins' simulated devices already sit on 127.0.0.1: each of these shows
// its own address in a block of its own. The table is fixed so a saved device keeps its address.
export const SIM_NET = '127.0.30.';
const SIM_OCTET = Object.freeze({ em9046: 1, em3731: 2, em3732: 3, em3732com: 4, net1: 5 });
export const simAddress = (modelId) => `${SIM_NET}${SIM_OCTET[modelId] ?? 100 + [...MODELS.keys()].indexOf(modelId)}`;

let simStarting = null;
let simUsers = 0; // simulated devices that are open

/** Start every simulator; concurrent callers share one start. */
function ensureSimulators() {
  simStarting ??= (async () => {
    for (const [modelId, { family }] of MODELS) {
      if (!simulators.has(modelId) && family.simulate) simulators.set(modelId, await family.simulate(modelId));
    }
  })().finally(() => (simStarting = null));
  return simStarting;
}

async function stopSimulators() {
  await simStarting?.catch(() => {});
  const all = [...simulators.values()];
  simulators.clear();
  await Promise.all(all.map((s) => s.stop()));
}

export const getSimulator = (modelId) => simulators.get(modelId) ?? null;

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

let lastFind = { at: 0, units: [], pending: null };
let lastSummary = '';

/** What one round of finding receivers saw, in a few lines; logged only when it changes. */
function summarize(reports) {
  const lines = [];
  const ifaces = [...new Set(reports.flatMap((r) => r.interfaces ?? []))];
  lines.push(`network interfaces: ${ifaces.length ? ifaces.join(', ') : 'none with an IPv4 address'}`);
  const responders = [...new Set(reports.flatMap((r) => r.responders ?? []))];
  lines.push(`Bonjour responders: ${responders.length ? responders.join('; ') : 'none answered'}`);
  for (const r of reports) {
    const found = r.found?.length ? r.found.join('; ') : 'nothing';
    const heard = r.heard?.length ? ` (Bonjour answers from ${r.heard.map((h) => `${h.from}: ${h.names.join(', ')}`).join('; ')})` : '';
    const packets = r.packets?.length ? ` (packets from ${r.packets.join('; ')})` : '';
    lines.push(`${r.family}: ${found}${heard}${packets}`);
    for (const p of r.problems ?? []) lines.push(`${r.family}: ${p}`);
  }
  return lines.join(' | ');
}

function findCached() {
  const now = Date.now();
  if (!lastFind.pending && now - lastFind.at > FIND_TTL_MS) {
    const reports = FAMILIES.map((f) => ({ family: f.id }));
    lastFind.pending = Promise.all(FAMILIES.map((f, i) => f.discover?.(reports[i]).catch((err) => {
      reports[i].problems = [...(reports[i].problems ?? []), `discovery failed: ${err.message}`];
      return [];
    }) ?? []))
      .then((lists) => {
        lastFind = { at: Date.now(), units: lists.flat(), pending: null };
        const summary = summarize(reports);
        if (summary !== lastSummary) {
          lastSummary = summary;
          log('info', `finding receivers: ${summary}`);
        }
      })
      .catch(() => {
        lastFind = { at: Date.now(), units: [], pending: null };
      });
  }
  return lastFind.units;
}

export function resetDiscovery() {
  lastFind = { at: 0, units: [], pending: null };
  lastSummary = '';
}

export async function discoverDevices(pluginConfig = {}) {
  const found = [];
  if (pluginConfig.simulate === true) {
    await ensureSimulators();
    for (const modelId of simulators.keys()) {
      const { model } = MODELS.get(modelId);
      found.push({ id: simId(modelId), name: `${model.name} (simulated)`, product: productId(modelId), transport: { kind: 'simulated', host: simAddress(modelId), port: simulators.get(modelId).port ?? 0 } });
    }
  } else if (simulators.size && simUsers === 0) {
    // simulators stay while a simulated device is still open
    await stopSimulators();
  }
  if (pluginConfig.discover !== false) {
    for (const u of findCached()) {
      const hit = MODELS.get(u.modelId);
      if (!hit) continue;
      found.push({ id: `${NET_ID_PREFIX}${u.host}`, name: `${hit.model.name} ${u.host}`, product: productId(u.modelId), transport: u.transport ?? { kind: 'udp', host: u.host }, config: { host: u.host } });
    }
  }
  return found;
}

export async function shutdownDiscovery() {
  resetDiscovery();
  await stopSimulators();
}

// ---------------------------------------------------------------------------
// State reporting
// ---------------------------------------------------------------------------

const per = (status, fn) => ({ channels: Object.fromEntries(status.channels.map((c, i) => [i + 1, fn(c, i)])) });

export function reportMeters(onState, status) {
  onState('meters', {
    timestamp: Date.now(),
    channels: Object.fromEntries(
      status.channels.map((c, i) => {
        const m = { txOn: Boolean(c.txOn) };
        (c.rf ?? []).forEach((v, n) => {
          if (Number.isFinite(v)) m[`rf${n + 1}`] = v;
        });
        if (Number.isFinite(c.af)) m.af = c.af;
        if (Number.isFinite(c.quality)) m.lqi = c.quality;
        if (c.afPeak != null) m.afPeak = Boolean(c.afPeak);
        if (c.antenna) Object.assign(m, { div1: c.antenna === 'A', div2: c.antenna === 'B' });
        return [i + 1, m];
      }),
    ),
  });
}

export function reportStatus(onState, status, settings, family) {
  reportMeters(onState, status);
  onState('battery', {
    channels: Object.fromEntries(status.channels.map((c, i) => [i + 1, Number.isFinite(c.batteryPercent) ? { percent: c.batteryPercent, ...(c.batteryLow ? { low: true } : {}) } : {}])),
  });
  onState('channelStatus', per(status, () => ({ rfIntDet: 'NONE' })));
  if (settings) reportSettings(onState, settings, status);
  family.reportExtras?.(onState, status);
}

// ---------------------------------------------------------------------------
// The monitoring adapter
// ---------------------------------------------------------------------------

export function createMonitoringAdapter(device, pluginConfig = {}) {
  const { family, model } = modelOf(device);
  let unit = null;
  let closed = false;
  let reconnectTimer = null;
  let attempt = 0;
  let offlineSince = null;
  let warningTimer = null;
  let identity = null;
  let settings = [];
  let writes = Promise.resolve();
  const isSim = String(device?.id ?? '').startsWith('sim:');
  let counted = false;
  const uncount = () => {
    if (counted) simUsers = Math.max(0, simUsers - 1);
    counted = false;
  };

  const adapter = {
    onState: null,
    onWarnings: null,
    onFatal: null,

    async open() {
      closed = false;
      if (isSim && !counted) {
        counted = true;
        simUsers += 1;
      }
      try {
        await connect();
      } catch (err) {
        closed = true;
        uncount();
        clearTimeout(reconnectTimer);
        clearTimeout(warningTimer);
        throw err;
      }
      return {
        channelCount: model.channels,
        properties: toProperties(settings),
        propertyGroups: GROUPS,
        identity: { model: identity.model, firmware: identity.firmware ?? '' },
      };
    },

    async close() {
      closed = true;
      uncount();
      clearTimeout(reconnectTimer);
      clearTimeout(warningTimer);
      const u = unit;
      unit = null;
      await u?.close();
    },

    setProperty(command) {
      const run = () => applyProperty(command);
      const result = writes.then(run, run);
      writes = result.catch(() => {});
      return result;
    },
  };

  async function applyProperty(command) {
    const { propertyId, channelIndex, value } = command ?? {};
    const u = unit;
    if (!u) throw new HttpError(503, 'device_unavailable', 'the receiver is offline; the change was not sent');
    const setting = settings.find((s) => s.id === propertyId);
    if (!setting) throw new HttpError(400, 'bad_request', `unknown property ${propertyId}`);
    if (!setting.write) throw new HttpError(400, 'bad_request', `${setting.label} is read-only; it is set on the receiver itself`);
    let ch = 0;
    if (setting.scope === 'channel') {
      ch = Number(channelIndex);
      if (!Number.isInteger(ch) || ch < 1 || ch > u.channelCount) throw new HttpError(400, 'bad_request', `channel ${channelIndex} does not exist on this receiver`);
    }
    let status;
    try {
      status = await setting.write(u, value, ch);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err instanceof SettingError) throw new HttpError(err.status, err.code, err.message);
      // a receiver that is gone or did not answer is unavailable; one that said no has refused
      if (err?.unavailable || unit !== u) throw new HttpError(503, 'device_unavailable', err.message);
      throw new HttpError(409, 'refused', err.message);
    }
    if (unit === u) report(status ?? u.status);
  }

  // Each key is sent on when its value changes; meters always are.
  const last = new Map();
  const emit = (key, value) => {
    if (closed) return;
    if (key === X('ipAddress') && isSim) value = simAddress(model.id);
    if (key !== 'meters') {
      const text = JSON.stringify(value);
      if (last.get(key) === text) return;
      last.set(key, text);
    }
    adapter.onState?.(key, value);
  };
  const warn = (list) => {
    if (!closed) adapter.onWarnings?.(list);
  };

  /** Report a status; a fault in turning it into state must not take the plugin down. */
  function report(status, metersOnly = false) {
    try {
      if (metersOnly) reportMeters(emit, status);
      else reportStatus(emit, status, settings, family);
    } catch (err) {
      warn([{ id: 'report', severity: 'warning', message: `Could not report the receiver's state (${err.message}).` }]);
    }
  }

  async function connect() {
    let sim = null;
    if (isSim) {
      if (pluginConfig?.simulate === true || simulators.size) await ensureSimulators();
      sim = simulators.get(model.id);
      if (!sim) throw new Error('the simulated receiver is not running; turn on "Simulate Receivers" in the plugin settings');
    }
    const host = sim ? '127.0.0.1' : resolveHost(device);
    const u = family.createUnit({ host, modelId: model.id, sim, device });
    u.on('status', (s) => {
      if (unit === u) report(s);
    });
    u.on('meters', (s) => {
      if (unit === u) report(s, true);
    });
    u.on('lost', (err) => {
      if (unit === u) onLost(err, host);
    });
    let id;
    try {
      id = await u.open();
    } catch (err) {
      logOnce(`open:${device?.id}:${err.message}`, 'warn', `${model.name} at ${host}: could not connect (${err.message})`);
      throw err;
    }
    logOnce(`opened:${device?.id}:${JSON.stringify(id)}`, 'info', `${model.name} at ${host}: connected, reports ${JSON.stringify(id)}`);
    if (closed) {
      await u.close();
      throw new Error('the device was removed while it was connecting');
    }
    try {
      identity = id;
      settings = family.buildSettings(u);
      unit = u;
      attempt = 0;
      offlineSince = null;
      clearTimeout(warningTimer);
      last.clear();
      emit('connection', { connected: true });
      emit('deviceProperties', { model: identity.model, firmwareVersion: identity.firmware ?? '' });
      emit(X('model'), identity.model);
      if (!settings.some((x) => x.key === X('ipAddress'))) emit(X('ipAddress'), sim ? simAddress(model.id) : host);
      reportStatus(emit, u.status, settings, family);
      warn((u.warnings ?? []).map((message, i) => ({ id: `w${i}`, severity: 'warning', message })));
    } catch (err) {
      // a session that cannot be brought into use is not left running
      if (unit === u) unit = null;
      await u.close().catch(() => {});
      throw err;
    }
  }

  function onLost(err, host) {
    log('warn', `${model.name} at ${host}: connection lost (${err?.message ?? err})`);
    if (closed) return;
    unit = null;
    emit('connection', { connected: false });
    offlineSince ??= Date.now();
    clearTimeout(warningTimer);
    warningTimer = setTimeout(() => warn([{ id: 'offline', severity: 'critical', message: `Lost the receiver at ${host} (${err.message}). Retrying.` }]), OFFLINE_WARNING_AFTER_MS);
    warningTimer.unref?.();
    scheduleReconnect(host);
  }

  function scheduleReconnect(host) {
    if (closed) return;
    const wait = RECONNECT_STEPS_MS[Math.min(attempt, RECONNECT_STEPS_MS.length - 1)];
    attempt += 1;
    reconnectTimer = setTimeout(async () => {
      if (closed) return;
      try {
        await connect();
      } catch (err) {
        if (closed) return;
        if (Date.now() - (offlineSince ?? Date.now()) >= OFFLINE_WARNING_AFTER_MS) warn([{ id: 'offline', severity: 'critical', message: `The receiver at ${host} is not answering (${err.message}). Retrying.` }]);
        scheduleReconnect(host);
      }
    }, wait);
    reconnectTimer.unref?.();
  }

  return adapter;
}
