// The Digital 9000 EM 9046 as the adapter sees it.

import { Em9046Unit, CHANNELS, PORT } from './unit.js';
import { buildSettings, reportExtras } from './settings.js';
import { FakeEm9046 } from '../fake/fake-em9046.js';
import { browse } from '../common/mdns.js';

export const SERVICE = '_digital9000._sub._sennheiser._udp.local';

export const family = {
  id: 'em9046',
  models: [{ id: 'em9046', name: 'EM 9046', channels: CHANNELS }],

  async discover(report = {}) {
    const found = await browse(SERVICE, { parentFallback: true, report });
    report.found = found.map((f) => `${f.instance} @ ${f.address}`);
    // through the parent service, only what names itself a Digital 9000 receiver
    const is9046 = (f) => f.instance.includes('_digital9000') || /9046|9000/.test(`${f.instance} ${f.txt.Model ?? ''}`);
    return found.filter((f) => f.address && (f.instance ?? '').length && (found.direct || is9046(f))).map((f) => ({ host: f.address, modelId: 'em9046', transport: { kind: 'tcp', host: f.address, port: PORT } }));
  },

  createUnit({ host, sim }) {
    if (sim) return new Em9046Unit({ host: '127.0.0.1', port: sim.port });
    return new Em9046Unit({ host, port: PORT });
  },

  async simulate() {
    const fake = await new FakeEm9046().start();
    fake.animate();
    return { fake, port: fake.port, stop: () => fake.stop() };
  },

  buildSettings,
  reportExtras,
};
