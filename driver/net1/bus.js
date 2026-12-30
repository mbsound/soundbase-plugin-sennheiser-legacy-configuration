// The controller side of a NET 1 network: one image, multicast (and unicast to
// each NET 1 being watched) every 100 ms, and the sockets every NET 1 session
// shares. The image has one command slot, so commands to any NET 1 run one at
// a time.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import * as P from './packets.js';
import { localAddresses, keepJoined } from '../em373x/bus.js';
import { TYPE, TYPES, newRecord } from './types.js';
import { logOnce, hex } from '../common/log.js';

const SEND_EVERY_MS = 100;
// Controllers take addresses N × 10000: the first is 0, then 10000, 20000…, and
// 100000 is used for images sent to one unit directly. This controller takes
// one above those, from its own address, so two of them on a network differ.
export function defaultBase() {
  const last = Number(localAddresses()[0]?.split('.')[3] ?? 0);
  return (11 + (last % 89)) * 10000;
}
const EMPTY = P.emptyCommand();

export class Net1Bus extends EventEmitter {
  constructor({ listenPort = P.PORT, devicePort = P.PORT, unicastPort = P.UNICAST_PORT, multicast = P.MULTICAST, base = defaultBase(), sendEveryMs = SEND_EVERY_MS, joinEveryMs = 5000 } = {}) {
    super();
    this.joinEveryMs = joinEveryMs;
    this.setMaxListeners(0);
    Object.assign(this, { listenPort, devicePort, unicastPort, multicast, base, sendEveryMs });
    this.sockets = [];
    this.main = null;
    this.users = 0;
    this.starting = null;
    this.watched = new Map(); // host -> { base: the NET 1's own address (null until heard), users }
    this.downlinks = new Map(); // host -> { layout, ports: [{ port, type, sr, record }] }
    this.slot = EMPTY;
    this.slotHost = null;
    this.seq = 0;
    this.queue = Promise.resolve();
    this.reassembler = new P.Reassembler();
    this.warnings = [];
  }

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
    this.main = await this.open(this.listenPort, true);
    if (this.unicastPort != null) {
      try {
        await this.open(this.unicastPort, false);
      } catch (err) {
        this.warnings.push(`UDP port ${this.unicastPort} is in use (${err.code ?? err.message}); point-to-point NET 1 units may not be heard`);
      }
    }
    this.timer = setInterval(() => this.broadcast(), this.sendEveryMs);
    this.timer.unref?.();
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
      s.on('message', (msg, rinfo) => this.receive(msg, rinfo));
      s.bind(port, () => {
        s.off('error', fail);
        s.on('error', () => {}); // not fatal: a quiet unit is noticed by its session
        if (main && this.multicast) {
          for (const addr of localAddresses()) {
            try {
              s.addMembership(this.multicast, addr);
            } catch {
              /* skipped */
            }
          }
          this.stopJoining = keepJoined((addr) => {
            try {
              s.addMembership(this.multicast, addr);
            } catch {
              /* skipped */
            }
          }, this.joinEveryMs);
          try {
            s.setMulticastLoopback(false);
          } catch {
            /* not fatal */
          }
        }
        this.sockets.push(s);
        resolve(s);
      });
    });
  }

  receive(msg, rinfo) {
    let whole;
    let net1;
    try {
      whole = this.reassembler.push(rinfo.address, msg);
      if (!whole || whole.base === this.base || whole.base === P.UNICAST_BASE) return;
      net1 = P.parseNet1Image(whole.image);
    } catch {
      logOnce(`net1-garbled:${rinfo.address}:${msg.length}`, 'info', `NET 1 port: datagram from ${rinfo.address}:${rinfo.port} could not be read, ${hex(msg)}`);
      return;
    }
    if (whole && !net1) logOnce(`net1-notimage:${rinfo.address}:${whole.image.length}`, 'info', `NET 1 port: image from ${rinfo.address} is not one we know (base ${whole.base}), ${hex(whole.image)}`);
    if (!net1) return;
    const layout = net1.ports.map((p) => `${p.port}:${p.type}/${p.block.length}`).join(' ');
    logOnce(`net1-layout:${rinfo.address}:${layout}`, 'info', `NET 1 at ${rinfo.address} (base ${whole.base}, "${net1.name}"): ports ${layout || 'none'} (port:type/block bytes)`);
    for (const p of net1.ports) {
      if (!TYPES[p.type]) logOnce(`net1-type:${rinfo.address}:${p.port}:${p.type}`, 'info', `NET 1 at ${rinfo.address}: port ${p.port} holds an unknown receiver type ${p.type}, ${hex(p.block)}`);
    }
    const w = this.watched.get(rinfo.address);
    if (w) {
      w.base = whole.base;
      this.layoutDownlink(rinfo.address, net1);
    }
    this.emit('image', { from: rinfo.address, base: whole.base, net1 });
    this.emit(`from:${rinfo.address}`, { base: whole.base, net1 });
  }

  /** Sessions may overlap on one host (one closing as its successor opens): the watch is counted. */
  watch(host) {
    const w = this.watched.get(host);
    if (w) w.users += 1;
    else this.watched.set(host, { base: null, users: 1 });
  }

  unwatch(host) {
    const w = this.watched.get(host);
    if (!w) return;
    w.users -= 1;
    if (w.users > 0) return;
    this.watched.delete(host);
    this.downlinks.delete(host);
  }

  /** The NET 1's own address at `host`, once an image from it has been heard. */
  baseOf(host) {
    return this.watched.get(host)?.base ?? null;
  }

  /**
   * Keep one transmitter record per port. When the ports change, a port whose
   * receiver type is unchanged keeps its record; the others start afresh, and
   * 'ports' names them so what was shown as sent can be forgotten.
   */
  layoutDownlink(host, net1) {
    const layout = net1.ports.map((p) => `${p.port}:${p.type}`).join(',');
    const old = this.downlinks.get(host);
    if (old?.layout === layout) return;
    const kept = new Map((old?.ports ?? []).map((p) => [`${p.port}:${p.type}`, p.record]));
    const ports = net1.ports.map((p) => ({ port: p.port, type: p.type, sr: p.type === TYPE.SR300G2, record: kept.get(`${p.port}:${p.type}`) ?? newRecord(p.type) }));
    this.downlinks.set(host, { layout, ports });
    const changed = net1.ports.filter((p) => !kept.has(`${p.port}:${p.type}`)).map((p) => p.port);
    for (const p of old?.ports ?? []) if (!net1.ports.some((n) => n.port === p.port)) changed.push(p.port);
    if (old) this.emit(`ports:${host}`, changed);
  }

  /** A port's transmitter record, to edit in place: it rides in every image from now on. */
  record(host, port) {
    return this.downlinks.get(host)?.ports.find((p) => p.port === port)?.record ?? null;
  }

  /** Discard pending transmitter changes when this controller loses remote access. */
  clearRecords(host) {
    for (const port of this.downlinks.get(host)?.ports ?? []) port.record = newRecord(port.type);
  }

  /** The image; `slot` is the command block it carries (an empty one for everyone but the command's NET 1). */
  image(slot = this.slot) {
    const hosts = [...this.watched.entries()].filter(([, w]) => w.base != null);
    return P.pcImage(
      slot,
      hosts.map(([, w]) => w.base),
      hosts.map(([host]) => P.downlinkBlock(this.downlinks.get(host)?.ports ?? [])),
    );
  }

  /**
   * Send the image: by multicast on every interface, and to each watched NET 1
   * directly. A command travels only in the copy addressed to its NET 1.
   */
  broadcast() {
    // nothing is sent until a NET 1 is being watched: finding units only listens
    if (!this.main || !this.watched.size) return;
    const seq = this.seq;
    this.seq = (this.seq + 1) & 0xffff;
    const idle = this.image(EMPTY);
    const send = (image, base, to) => {
      for (const d of P.datagrams(image, base, seq)) this.main.send(d, this.devicePort, to, () => {});
    };
    if (this.multicast) {
      for (const addr of localAddresses()) {
        try {
          this.main.setMulticastInterface(addr);
          send(idle, this.base, this.multicast);
        } catch {
          /* an interface that cannot send is skipped */
        }
      }
    }
    for (const host of this.watched.keys()) send(host === this.slotHost ? this.image() : idle, P.UNICAST_BASE, host);
  }

  /**
   * Run one command against the NET 1 at `host`: publish it, wait for the
   * echo, then clear it and wait for the echo to clear. Commands queue.
   */
  run(host, target, id, params, { timeoutMs = 3000 } = {}) {
    const job = () => this.runNow(host, target, id, params, timeoutMs);
    const result = this.queue.then(job, job);
    this.queue = result.catch(() => {});
    return result;
  }

  async runNow(host, target, id, params, timeoutMs) {
    const dest = this.baseOf(host);
    if (dest == null) throw Object.assign(new Error(`nothing heard from the NET 1 at ${host} yet`), { unavailable: true });
    // another controller's command, or the tail of our last one, is given time to clear
    await this.until(host, (n) => !n.answer.device && !n.answer.cmd && !n.answer.error, timeoutMs, 'The NET 1 has another command pending: no clear image');
    this.slot = P.command(dest, target, id, params);
    this.slotHost = host;
    this.broadcast();
    try {
      const echo = await this.until(host, (n) => n.answer.device === target && n.answer.cmd === id, timeoutMs, 'Command timeout: no echo');
      if (echo.answer.error) throw new Error(`the NET 1 refused the command (error code ${echo.answer.error})`);
    } finally {
      this.slot = EMPTY;
      this.slotHost = null;
      this.broadcast();
      // whether it worked or not, the next command waits for this one's echo to go
      await this.until(host, (n) => !n.answer.device && !n.answer.cmd, timeoutMs, 'Command reset timeout').catch(() => {});
    }
  }

  /** Once no command is under way. */
  idle() {
    return this.queue;
  }

  next(host, ms) {
    return this.until(host, () => true, ms, 'no image');
  }

  until(host, test, ms, what) {
    return new Promise((resolve, reject) => {
      const on = ({ net1 }) => {
        if (!test(net1)) return;
        clearTimeout(t);
        this.off(`from:${host}`, on);
        resolve(net1);
      };
      const t = setTimeout(() => {
        this.off(`from:${host}`, on);
        reject(Object.assign(new Error(`${what} from the NET 1 at ${host}`), { unavailable: true }));
      }, ms);
      this.on(`from:${host}`, on);
    });
  }

  stop() {
    this.stopJoining?.();
    clearInterval(this.timer);
    for (const s of this.sockets) {
      try {
        s.close();
      } catch {
        /* closed */
      }
    }
    this.sockets = [];
    this.main = null;
    this.starting = null;
  }
}

let shared = null;
export const sharedBus = () => (shared ??= new Net1Bus());
