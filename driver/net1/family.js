import * as P from './packets.js';
// NET 1 networks as the adapter sees them: the NET 1 is the device, its ports the channels.

import { Net1Unit, MODELS } from './unit.js';
import { Net1Bus, sharedBus } from './bus.js';
import { buildSettings, reportExtras } from './settings.js';
import { FakeNet1 } from '../fake/fake-net1.js';

const DISCOVER_MS = 1500;

export const family = {
  id: 'net1',
  models: [{ id: 'net1', name: 'NET 1', channels: MODELS.net1.ports }],

  /** NET 1 units announce themselves by multicasting their image. */
  async discover(report = {}) {
    const bus = sharedBus();
    const seen = new Map();
    const on = ({ from }) => seen.set(from, true);
    try {
      await bus.acquire();
    } catch (err) {
      report.problems = [`NET 1 port ${P.PORT}: ${err.code ?? err.message}`];
      return [];
    }
    report.problems = [...(bus.warnings ?? [])];
    bus.on('image', on);
    await new Promise((r) => setTimeout(r, DISCOVER_MS).unref?.());
    bus.off('image', on);
    bus.release();
    report.found = [...seen.keys()];
    return [...seen.keys()].map((host) => ({ host, modelId: 'net1' }));
  },

  createUnit({ host, sim }) {
    if (sim) return new Net1Unit({ host: '127.0.0.1', bus: sim.bus, myIp: '127.0.0.1' });
    return new Net1Unit({ host, bus: sharedBus() });
  },

  async simulate() {
    const bus = new Net1Bus({ listenPort: 0, unicastPort: null, multicast: null });
    await bus.acquire();
    const fake = await new FakeNet1({ replyPort: bus.port }).start();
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
