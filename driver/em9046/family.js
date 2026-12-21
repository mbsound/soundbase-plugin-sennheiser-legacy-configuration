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

  /** One receive channel used as a scanner; it is off air for each sweep and given back after. */
  scanner(unit) {
    const fitted = () => unit.fittedChannels();
    const chOf = (c) => {
      const list = fitted();
      const n = Number(c.scanChannel);
      return list.includes(n) ? n : list[list.length - 1];
    };
    return {
      controls: () => {
        const list = fitted();
        return [
          {
            id: 'scanChannel',
            type: 'dropdown',
            label: 'Scanning Channel',
            default: String(list[list.length - 1] ?? 1),
            choices: list.map((n) => ({ id: String(n), label: `Channel ${n}` })),
          },
        ];
      },
      range: () => unit.scanRange(),
      warnings: (c) => [{ id: 'offair', severity: 'info', message: `Channel ${chOf(c)} is taken off air while it scans and put back after each sweep.` }],
      // the receiver's own limit: 10 s for each chunk of 80 points
      longestSweepMs: (points) => Math.ceil(points / 80) * 10_000,
      async begin() {},
      async sweep(startKhz, stopKhz, c, cancelled) {
        const n = chOf(c);
        if (!n) throw new Error('the receiver has no receiver module to scan with');
        return unit.scan(n, startKhz, stopKhz, { cancelled });
      },
      async end() {},
    };
  },

  buildSettings,
  reportExtras,
};
