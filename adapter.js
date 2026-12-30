// Sennheiser receivers on the SoundBase contract.
//
// Each family (driver/families.js) knows how to find its receivers, open a
// session to one and describe its settings; this file turns any family's
// sessions into SoundBase state. Once a device has connected, a lost session
// is retried for as long as the device stays added, with the card showing it
// offline meanwhile.

import { HttpError } from '@soundbase/plugin-shell';
import { FAMILIES } from './driver/families.js';
import { toProperties, reportSettings, offersMore, SettingError, GROUPS } from './driver/common/settings.js';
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
/** How long a refused change is shown on the device. */
const REFUSED_SHOWN_MS = 15_000;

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
        if (c.antenna !== undefined) Object.assign(m, { div1: c.antenna === 'A', div2: c.antenna === 'B' });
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

// ---------------------------------------------------------------------------
// One session per device
// ---------------------------------------------------------------------------
//
// A receiver that is also a scanner has two adapters, one for monitoring and
// one for the spectrum plot. Both use one session: a receiver takes one
// controller's remote access, and some take one connection.

const sessions = new Map(); // device id -> { promise, unit, users }

/** Open (or join) the device's session; resolves the open unit, its identity as `unit.openedAs`. */
async function acquireSession(device, pluginConfig, family, model) {
  let s = sessions.get(device.id);
  if (!s) {
    s = { users: 0, unit: null };
    s.promise = (async () => {
      let sim = null;
      if (String(device.id).startsWith('sim:')) {
        if (pluginConfig?.simulate === true || simulators.size) await ensureSimulators();
        sim = simulators.get(model.id);
        if (!sim) throw new Error('the simulated receiver is not running; turn on "Simulate Receivers" in the plugin settings');
      }
      const host = sim ? '127.0.0.1' : resolveHost(device);
      const u = family.createUnit({ host, modelId: model.id, sim, device });
      u.sessionHost = host;
      u.sim = sim;
      try {
        u.openedAs = await u.open();
      } catch (err) {
        logOnce(`open:${device.id}:${err.message}`, 'warn', `${model.name} at ${host}: could not connect (${err.message})`);
        throw err;
      }
      logOnce(`opened:${device.id}:${JSON.stringify(u.openedAs)}`, 'info', `${model.name} at ${host}: connected, reports ${JSON.stringify(u.openedAs)}`);
      // a lost session is not handed out again: the next user opens a new one
      u.once('lost', () => {
        if (sessions.get(device.id) === s) sessions.delete(device.id);
      });
      return u;
    })().then(
      (u) => (s.unit = u),
      (err) => {
        if (sessions.get(device.id) === s) sessions.delete(device.id);
        throw err;
      },
    );
    sessions.set(device.id, s);
  }
  s.users += 1;
  try {
    return await s.promise;
  } catch (err) {
    s.users -= 1;
    throw err;
  }
}

/** Leave the device's session; the last to leave closes it. */
async function releaseSession(device, unit) {
  const s = sessions.get(device.id);
  if (!s || s.unit !== unit) return; // lost and closed already, or replaced since
  s.users -= 1;
  if (s.users > 0) return;
  sessions.delete(device.id);
  await unit.close().catch(() => {});
}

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
  let offered = null; // the settings the host was given when the device opened
  let shape = '';
  let refusedTimer = null;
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
      settings = [];
      offered = null;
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
      offered = settings;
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
      clearTimeout(refusedTimer);
      const u = unit;
      unit = null;
      if (u) await releaseSession(device, u);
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
      // the host only puts the old value back: why is said here
      if (unit === u) refused(`${setting.label}${ch ? ` (channel ${ch})` : ''} was not changed: ${err.message}.`);
      if (err instanceof HttpError) throw err;
      if (err instanceof SettingError) throw new HttpError(err.status, err.code, err.message);
      // a receiver that is gone or did not answer is unavailable; one that said no has refused
      if (err?.unavailable || unit !== u) throw new HttpError(503, 'device_unavailable', err.message);
      throw new HttpError(409, 'refused', err.message);
    }
    refused(null);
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
  // The host is always given every warning in force: from the unit, and these by id.
  const warnings = new Map();
  let unitWarnings = [];
  const sendWarnings = () => {
    if (!closed) adapter.onWarnings?.([...unitWarnings, ...warnings.values()]);
  };
  const warn = (id, severity, message) => {
    if ((warnings.get(id)?.message ?? null) === message) return;
    if (message == null) warnings.delete(id);
    else warnings.set(id, { id, severity, message });
    sendWarnings();
  };
  /** Show why a change was refused, for a while or until one succeeds. */
  function refused(message) {
    clearTimeout(refusedTimer);
    warn('refused', 'warning', message);
    if (message == null) return;
    refusedTimer = setTimeout(() => warn('refused', 'warning', null), REFUSED_SHOWN_MS);
    refusedTimer.unref?.();
  }

  const shapeOf = (u) => JSON.stringify([u.shape ?? 0, u.shape == null ? null : u.scanRange?.()]);
  /**
   * Build the settings from what the receiver offers now. One it no longer
   * offers stays, since the host still shows it. The host's own list is fixed
   * while the device is open, so whoever uses it is told when it is short.
   */
  function describe(u) {
    shape = shapeOf(u);
    const now = family.buildSettings(u);
    const ids = new Set(now.map((s) => s.id));
    settings = [...now, ...settings.filter((s) => !ids.has(s.id))];
    return now;
  }
  const checkOffered = (now) =>
    warn('choices', 'info', offered && offersMore(now, offered) ? 'The receiver now offers settings or choices that the settings dialog does not list. Remove this device and add it again to see them.' : null);

  /** Report a status; a fault in turning it into state must not take the plugin down. */
  function report(status, metersOnly = false) {
    try {
      if (metersOnly) reportMeters(emit, status);
      else reportStatus(emit, status, settings, family);
    } catch (err) {
      warn('report', 'warning', `Could not report the receiver's state (${err.message}).`);
    }
  }

  async function connect() {
    const u = await acquireSession(device, pluginConfig, family, model);
    const host = u.sessionHost;
    if (closed) {
      await releaseSession(device, u);
      throw new Error('the device was removed while it was connecting');
    }
    u.on('status', (s) => {
      if (unit !== u) return;
      if (shapeOf(u) !== shape) checkOffered(describe(u));
      report(s);
    });
    u.on('meters', (s) => {
      if (unit === u) report(s, true);
    });
    u.on('lost', (err) => {
      if (unit === u) onLost(err, host);
    });
    try {
      identity = u.openedAs;
      const now = describe(u);
      unit = u;
      attempt = 0;
      offlineSince = null;
      clearTimeout(warningTimer);
      last.clear();
      emit('connection', { connected: true });
      emit('deviceProperties', { model: identity.model, firmwareVersion: identity.firmware ?? '' });
      emit(X('model'), identity.model);
      if (!settings.some((x) => x.key === X('ipAddress'))) emit(X('ipAddress'), u.sim ? simAddress(model.id) : host);
      reportStatus(emit, u.status, settings, family);
      unitWarnings = (u.warnings ?? []).map((message, i) => ({ id: `w${i}`, severity: 'warning', message }));
      warnings.clear();
      checkOffered(now);
      sendWarnings();
    } catch (err) {
      // a session that cannot be brought into use is not left running
      if (unit === u) unit = null;
      await releaseSession(device, u);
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
    warningTimer = setTimeout(() => warn('offline', 'critical', `Lost the receiver at ${host} (${err.message}). Retrying.`), OFFLINE_WARNING_AFTER_MS);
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
        if (Date.now() - (offlineSince ?? Date.now()) >= OFFLINE_WARNING_AFTER_MS) warn('offline', 'critical', `The receiver at ${host} is not answering (${err.message}). Retrying.`);
        scheduleReconnect(host);
      }
    }, wait);
    reconnectTimer.unref?.();
  }

  return adapter;
}

// ---------------------------------------------------------------------------
// The spectrum adapter: a receiver used as a scanner
// ---------------------------------------------------------------------------

const STEP_HZ = 25_000;

/**
 * A sweep's levels as one trace from start to stop in 25 kHz steps. Points the
 * receiver did not deliver are drawn straight between their neighbours (at an
 * edge, level with the nearest point), so a sweep is never drawn partial.
 */
export function toTrace(levels, startKhz, stopKhz) {
  const count = Math.round((stopKhz - startKhz) / 25) + 1;
  const trace = new Array(count);
  const known = [];
  for (let i = 0; i < count; i++) {
    const v = levels.get(startKhz + 25 * i);
    if (Number.isFinite(v)) {
      trace[i] = v;
      known.push(i);
    }
  }
  if (!known.length) return null;
  for (let i = 0; i < count; i++) {
    if (trace[i] !== undefined) continue;
    const before = known.findLast((k) => k < i);
    const after = known.find((k) => k > i);
    if (before === undefined) trace[i] = trace[after];
    else if (after === undefined) trace[i] = trace[before];
    else trace[i] = trace[before] + ((trace[after] - trace[before]) * (i - before)) / (after - before);
  }
  return trace.map((v) => Math.round(v * 10) / 10);
}

export function createSpectrumAnalyzerAdapter(device, pluginConfig = {}) {
  const { family, model } = modelOf(device);
  let unit = null;
  let scanner = null;
  let controls = {};
  let range = null; // { startKhz, stopKhz }
  let sweeping = false;
  let running = null;
  let lastSweepMs = null;
  let closed = false;
  // a simulated device keeps the simulators running while it is open
  let counted = false;
  const uncount = () => {
    if (counted) simUsers = Math.max(0, simUsers - 1);
    counted = false;
  };

  const warn = (list) => {
    if (!closed) adapter.onWarnings?.(list);
  };

  const adapter = {
    onFatal: null,
    onWarnings: null,

    async open() {
      closed = false;
      if (!family.scanner) throw new Error(`the ${model.name} cannot be used as a scanner`);
      if (String(device?.id ?? '').startsWith('sim:') && !counted) {
        counted = true;
        simUsers += 1;
      }
      let u;
      try {
        u = await acquireSession(device, pluginConfig, family, model);
      } catch (err) {
        uncount();
        throw err;
      }
      if (closed) {
        await releaseSession(device, u);
        throw new Error('the device was removed while it was connecting');
      }
      unit = u;
      scanner = family.scanner(u);
      u.once('lost', (err) => {
        if (unit === u && !closed) {
          unit = null;
          adapter.onFatal?.(new Error(`the receiver at ${u.sessionHost} stopped answering (${err?.message ?? err})`));
        }
      });
      const list = scanner.controls();
      controls = Object.fromEntries(list.map((c) => [c.id, c.default]));
      const r = scanner.range(controls);
      if (!(r.lowerKhz > 0 && r.upperKhz > r.lowerKhz)) {
        await adapter.close();
        throw new Error('the receiver has not reported the range it can scan');
      }
      return {
        capabilities: { minFrequencyHz: r.lowerKhz * 1000, maxFrequencyHz: r.upperKhz * 1000, minStepHz: STEP_HZ, maxStepHz: STEP_HZ, controls: list },
        identity: { model: u.openedAs?.model ?? model.name, firmware: u.openedAs?.firmware ?? '' },
      };
    },

    /** Clamped to the receiver's range on its 25 kHz grid; the point count follows from that. */
    async applyConfig(cfg = {}) {
      if (!scanner) throw new Error('the receiver is not connected');
      for (const c of scanner.controls()) {
        const v = cfg.controls?.[c.id];
        if (v != null && c.choices?.some((x) => x.id === String(v))) controls[c.id] = String(v);
      }
      const r = scanner.range(controls);
      const snap = (hz, fallbackKhz) => {
        const khz = Number.isFinite(hz) ? Math.round(hz / STEP_HZ) * 25 : fallbackKhz;
        return Math.min(r.upperKhz, Math.max(r.lowerKhz, khz));
      };
      let startKhz = snap(cfg.startHz, range?.startKhz ?? r.lowerKhz);
      let stopKhz = snap(cfg.stopHz, range?.stopKhz ?? r.upperKhz);
      if (stopKhz <= startKhz) {
        if (startKhz + 25 <= r.upperKhz) stopKhz = startKhz + 25;
        else startKhz = stopKhz - 25;
      }
      range = { startKhz, stopKhz };
      const pointCount = (stopKhz - startKhz) / 25 + 1;
      warn(scanner.warnings(controls));
      return {
        startHz: startKhz * 1000,
        stopHz: stopKhz * 1000,
        pointCount,
        controls: { ...controls },
        // until a sweep has been timed, the longest the receiver's own timeouts allow
        resolved: { sweepTimeMs: lastSweepMs ?? scanner.longestSweepMs(pointCount) },
      };
    },

    async startSweep(onTrace) {
      if (sweeping) return;
      if (!scanner) throw new Error('the receiver is not connected');
      if (!range) await adapter.applyConfig({});
      sweeping = true;
      running = sweepLoop(onTrace);
    },

    async stopSweep() {
      sweeping = false;
      await running?.catch(() => {});
      running = null;
    },

    async close() {
      closed = true;
      uncount();
      await adapter.stopSweep();
      const u = unit;
      unit = null;
      scanner = null;
      if (u) await releaseSession(device, u);
    },
  };

  async function sweepLoop(onTrace) {
    let begun = null; // the controls the scanner was readied with
    try {
      while (sweeping && scanner) {
        const want = { ...range };
        const key = JSON.stringify(controls);
        if (begun?.key !== key) {
          if (begun) await scanner.end(begun.controls);
          begun = { key, controls: { ...controls } };
          await scanner.begin(begun.controls);
        }
        const t0 = Date.now();
        const result = await scanner.sweep(want.startKhz, want.stopKhz, begun.controls, () => !sweeping || closed);
        if (!sweeping || closed) break;
        // a sweep of a range that has changed meanwhile is not drawn
        if (range.startKhz !== want.startKhz || range.stopKhz !== want.stopKhz) continue;
        const trace = toTrace(result.levels, want.startKhz, want.stopKhz);
        if (!trace) throw new Error('the receiver sent no scan data');
        lastSweepMs = Date.now() - t0;
        const list = scanner.warnings(begun.controls);
        if (result.filled) list.push({ id: 'filled', severity: 'info', message: `${result.filled} of ${trace.length} points did not arrive in the last sweep and are drawn between their neighbours.` });
        warn(list);
        onTrace(trace);
      }
    } catch (err) {
      if (sweeping && !closed) adapter.onFatal?.(err);
    } finally {
      if (begun) await scanner?.end(begun.controls).catch(() => {});
    }
  }

  return adapter;
}
