import * as P from './packets.js';
// The EM 3731 / EM 3732 family as the adapter sees it.

import { Em373xUnit, MODELS, modelFromAdvert } from './unit.js';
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

  buildSettings,
  reportExtras,
};
