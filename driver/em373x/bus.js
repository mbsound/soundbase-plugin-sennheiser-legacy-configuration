// The UDP sockets every EM 373x session shares. Receivers send to port 8137
// (unicast, or the 224.0.0.225 group) and to 8138 rather than back to the
// sender's port, so one set of sockets serves every receiver and hands each
// datagram to the session for the address it came from.

import dgram from 'node:dgram';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { PORT, UNICAST_PORT, MULTICAST, classify } from './packets.js';
import { logOnce, hex } from '../common/log.js';

export class Em373xBus extends EventEmitter {
  /**
   * @param {object} o
   * @param {number} [o.devicePort]  where commands go (8137)
   * @param {number} [o.listenPort]  where receivers send (8137; 0 = any, for tests)
   * @param {number|null} [o.unicastPort]  the second listening port (8138; null = none)
   * @param {string|null} [o.multicast]  group to join (null = none)
   * @param {number} [o.joinEveryMs]  how often networks that have come up are looked for
   */
  constructor({ devicePort = PORT, listenPort = PORT, unicastPort = UNICAST_PORT, multicast = MULTICAST, joinEveryMs = 5000 } = {}) {
    super();
    this.joinEveryMs = joinEveryMs;
    this.setMaxListeners(0);
    this.devicePort = devicePort;
    this.listenPort = listenPort;
    this.unicastPort = unicastPort;
    this.multicast = multicast;
    this.sockets = [];
    this.main = null;
    this.users = 0;
    this.starting = null;
    this.warnings = [];
  }

  /** The port the main socket listens on (useful when listenPort was 0). */
  get port() {
    return this.main?.address().port ?? null;
  }

  async acquire() {
    this.users += 1;
    if (!this.starting) this.starting = this.start();
    try {
      await this.starting;
    } catch (err) {
      this.users -= 1;
      this.starting = null;
      throw err;
    }
    return this;
  }

  release() {
    this.users = Math.max(0, this.users - 1);
    if (this.users === 0) this.stop();
  }

  async start() {
    this.warnings = [];
    this.unknownFrom = new Map();
    this.main = await this.open(this.listenPort, true);
    if (this.unicastPort != null) {
      try {
        await this.open(this.unicastPort, false);
      } catch (err) {
        // another controller on this computer may hold it; 8137 still works
        this.warnings.push(`UDP port ${this.unicastPort} is in use (${err.code ?? err.message}); listening on ${this.port} only`);
      }
    }
  }

  open(port, main) {
    return new Promise((resolve, reject) => {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const fail = (err) => {
        try {
          s.close();
        } catch {
          /* never bound */
        }
        reject(err);
      };
      s.once('error', fail);
      s.on('message', (msg, rinfo) => this.dispatch(msg, rinfo));
      s.bind(port, () => {
        s.off('error', fail);
        s.on('error', () => {}); // a socket error after binding is not fatal: sessions time out and retry
        if (main && this.multicast) {
          let joined = 0;
          for (const addr of localAddresses()) {
            try {
              s.addMembership(this.multicast, addr);
              joined += 1;
            } catch {
              /* an interface without multicast is skipped */
            }
          }
          if (!joined) this.warnings.push((this.unjoined = `could not join ${this.multicast} on any network interface; receivers that only multicast will not be heard`));
          this.stopJoining = keepJoined((addr) => {
            try {
              s.addMembership(this.multicast, addr);
              this.warnings = this.warnings.filter((w) => w !== this.unjoined);
            } catch {
              /* an interface without multicast is skipped */
            }
          }, this.joinEveryMs);
        }
        this.sockets.push(s);
        resolve(s);
      });
    });
  }

  dispatch(msg, rinfo) {
    const what = classify(msg);
    if (!what) {
      // something on these ports that is not a packet we know: kept in the log, a few per sender
      const n = (this.unknownFrom.get(rinfo.address) ?? 0) + 1;
      this.unknownFrom.set(rinfo.address, n);
      if (n <= 5) logOnce(`em373x-unknown:${rinfo.address}:${msg.subarray(0, 8).toString('hex')}:${msg.length}`, 'info', `EM 373x port ${rinfo.port === this.port ? 'listen' : rinfo.port}: unrecognised packet from ${rinfo.address}:${rinfo.port}, ${hex(msg)}`);
    } else {
      logOnce(`em373x-kind:${rinfo.address}:${what.kind}:${msg.length}`, 'info', `EM 373x: ${what.kind} (receiver ${what.rx + 1}) from ${rinfo.address}, ${msg.length} bytes`);
    }
    this.emit('heard', { from: rinfo.address, what });
    if (!what) return;
    this.emit(`from:${rinfo.address}`, { ...what, buf: msg });
  }

  send(host, buf) {
    return new Promise((resolve, reject) => {
      if (!this.main) return reject(Object.assign(new Error('the receiver is offline'), { unavailable: true }));
      this.main.send(buf, this.devicePort, host, (err) => (err ? reject(Object.assign(err, { unavailable: true })) : resolve()));
    });
  }

  stop() {
    this.stopJoining?.();
    for (const s of this.sockets) {
      try {
        s.close();
      } catch {
        /* already closed */
      }
    }
    this.sockets = [];
    this.main = null;
    this.starting = null;
  }
}

/** Whichever of this computer's networks come up later, or come back, are joined as well. */
export function keepJoined(join, everyMs) {
  let known = new Set(localAddresses());
  const timer = setInterval(() => {
    const now = localAddresses();
    for (const a of now) if (!known.has(a)) join(a);
    known = new Set(now);
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function localAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

/** This machine's IPv4 address on the receiver's subnet, else its first one. */
export function localAddressFor(host) {
  if (host === '127.0.0.1') return host;
  const list = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal);
  const toInt = (ip) => ip.split('.').reduce((n, p) => ((n << 8) | Number(p)) >>> 0, 0);
  const h = toInt(host);
  const same = list.find((i) => (toInt(i.address) & toInt(i.netmask)) === (h & toInt(i.netmask)));
  return (same ?? list[0])?.address ?? '0.0.0.0';
}

let shared = null;
/** The bus real receivers use: ports 8137/8138 and the multicast group. */
export const sharedBus = () => (shared ??= new Em373xBus());
