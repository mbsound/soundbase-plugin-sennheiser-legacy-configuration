import * as P from './packets.js';
// The EM 3731 / EM 3732 family as the adapter sees it.

import { Em373xUnit, MODELS, modelFromAdvert, SCAN_TIMEOUT_MS } from './unit.js';
import { log } from '../common/log.js';
import { sharedBus, Em373xBus } from './bus.js';
import { buildSettings, reportExtras } from './settings.js';
import { FakeEm373x } from '../fake/fake-em373x.js';
import { browse } from '../common/mdns.js';

export const SERVICE = '_em373x._sub._sennheiser._udp.local';

export const family = {
  id: 'em373x',
  models: Object.values(MODELS).map((m) => ({ id: m.id, name: m.name, channels: m.receivers })),

  async discover(report = {}) {
    // units that answer only for the parent service are kept when their TXT Model or name says which model
    // receivers on these ports are noted too, whether or not Bonjour finds them
    const bus = sharedBus();
    const heard = new Map();
    const onHeard = ({ from, what }) => heard.set(from, what ? `${what.kind}` : 'unrecognised packet');
    const listening = await bus.acquire().then(() => true, (err) => {
      report.problems = [...(report.problems ?? []), `EM 373x ports ${P.PORT}/${P.UNICAST_PORT}: ${err.code ?? err.message}`];
      return false;
    });
    if (listening) bus.on('heard', onHeard);
    let found;
    try {
      found = await browse(SERVICE, { parentFallback: true, report });
    } finally {
      if (listening) {
        bus.off('heard', onHeard);
        report.problems = [...(report.problems ?? []), ...(bus.warnings ?? [])];
        bus.release();
      }
    }
    report.packets = [...heard].map(([from, kind]) => `${from} (${kind})`);
    report.found = found.map((f) => `${f.instance} @ ${f.address} (${f.txt.Model ?? 'no Model'})`);
    const byHost = new Map();
    for (const f of found) {
      const model = modelFromAdvert(f.txt.Model ?? f.instance);
      if (model && f.address && !byHost.has(f.address)) byHost.set(f.address, { host: f.address, modelId: model.id });
    }
    return [...byHost.values()];
  },

  createUnit({ host, modelId, sim }) {
    const model = MODELS[modelId];
    if (sim) return new Em373xUnit({ host: '127.0.0.1', model, bus: sim.bus, myIp: '127.0.0.1' });
    return new Em373xUnit({ host, model, bus: sharedBus() });
  },

  /** A simulator for one model: its own bus, so it never touches the real ports. */
  async simulate(modelId) {
    const model = MODELS[modelId];
    const bus = new Em373xBus({ listenPort: 0, unicastPort: null, multicast: null });
    await bus.acquire();
    const fake = await new FakeEm373x({ receivers: model.receivers, replyPort: bus.port }).start();
    bus.devicePort = fake.port;
    fake.animate();
    return {
      bus,
      fake,
      port: fake.port,
      async stop() {
        bus.release();
        await fake.stop();
      },
    };
  },

  /** A receiver of the unit used as a scanner; it retunes while it scans. */
  scanner(unit) {
    const count = unit.model.receivers;
    const rxOf = (c) => Math.min(count, Math.max(1, Number(c.scanReceiver) || count)) - 1;
    const saved = new Map(); // receiver -> how it was tuned before scanning
    return {
      controls: () => [
        {
          id: 'scanReceiver',
          type: 'dropdown',
          label: 'Scanning Receiver',
          default: String(count),
          choices: Array.from({ length: count }, (_, i) => ({ id: String(i + 1), label: `Receiver ${i + 1}` })),
        },
      ],
      range: (c) => unit.scanRange(rxOf(c)),
      warnings: (c) => [{ id: 'retunes', severity: 'info', message: `Receiver ${rxOf(c) + 1} retunes while it scans, so it can't carry a mic meanwhile. It is set back when scanning stops.` }],
      // the receiver's own limit on one sweep
      longestSweepMs: () => SCAN_TIMEOUT_MS,
      async begin(c) {
        const a = unit.rx[rxOf(c)].a1;
        saved.set(rxOf(c), { bank: a.bank, channel: a.channel, frequencyKhz: a.frequencyKhz });
      },
      async sweep(startKhz, stopKhz, c, cancelled) {
        const { levels, filled } = await unit.scan(rxOf(c), startKhz, stopKhz, { cancelled });
        return { levels: new Map([...levels].map(([khz, uv]) => [khz, P.uvToDbm(uv)])), filled };
      },
      /** Stop scanning and tune the receiver back to where it was. */
      async end(c) {
        const rx = rxOf(c);
        await unit.stopScan(rx);
        const was = saved.get(rx);
        saved.delete(rx);
        if (!was?.frequencyKhz || unit.closed) return;
        await unit.send(P.attrib1Request(rx, unit.myIp)).catch(() => {});
        await new Promise((r) => setTimeout(r, 300));
        if (unit.rx[rx].a1.frequencyKhz === was.frequencyKhz) return;
        const back = was.bank === 0 ? { bank: 0, channel: was.channel, frequency: was.frequencyKhz } : { bank: was.bank, channel: was.channel };
        try {
          await unit.write(rx, back);
          await unit.retuned(rx, unit.status, was.frequencyKhz);
        } catch (err) {
          log('warn', `EM 373x at ${unit.host}: receiver ${rx + 1} could not be set back to ${was.frequencyKhz / 1000} MHz after scanning (${err.message})`);
        }
        if (unit.rx[rx].a1.frequencyKhz !== was.frequencyKhz) log('warn', `EM 373x at ${unit.host}: receiver ${rx + 1} is at ${unit.rx[rx].a1.frequencyKhz / 1000} MHz after scanning, not ${was.frequencyKhz / 1000} MHz`);
      },
    };
  },

  buildSettings,
  reportExtras,
};
