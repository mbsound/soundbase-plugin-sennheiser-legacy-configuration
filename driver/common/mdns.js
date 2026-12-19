// A small one-shot DNS-SD browser: asks for one service type on every IPv4
// interface and collects what answers within a window. No dependencies.
//
// browse('_em373x._sub._sennheiser._udp.local') resolves
// [{ instance, host, address, port, txt: { key: value } }].

import dgram from 'node:dgram';
import os from 'node:os';
import { logOnce, hex } from './log.js';

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const T = Object.freeze({ A: 1, PTR: 12, TXT: 16, SRV: 33, ANY: 255 });
const SERVICE_TYPES = '_services._dns-sd._udp.local';

function encodeName(name) {
  const parts = name.replace(/\.$/, '').split('.');
  const bufs = parts.map((p) => {
    const b = Buffer.from(p, 'utf8');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

export function buildQuery(name, type = T.PTR, unicast = true) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(1, 4); // one question
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(unicast ? 0x8001 : 0x0001, 2); // IN, with or without the unicast-response bit
  return Buffer.concat([head, encodeName(name), tail]);
}

function readName(buf, off, depth = 0) {
  const labels = [];
  let pos = off;
  let end = null;
  while (pos < buf.length) {
    const len = buf[pos];
    if (len === 0) {
      pos += 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (depth > 10 || pos + 1 >= buf.length) break;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (end === null) end = pos + 2;
      const r = readName(buf, ptr, depth + 1);
      labels.push(r.name);
      pos = end;
      return { name: labels.filter(Boolean).join('.'), next: end };
    }
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join('.'), next: end ?? pos };
}

/** Parse a DNS message into its resource records (answers + authority + additional). */
export function parseMessage(buf) {
  if (buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let off = 12;
  for (let i = 0; i < qd; i++) off = readName(buf, off).next + 4;
  const records = [];
  for (let i = 0; i < total && off + 10 <= buf.length; i++) {
    const n = readName(buf, off);
    off = n.next;
    // a record cut short ends the message; what came before it is kept
    if (off + 10 > buf.length) break;
    const type = buf.readUInt16BE(off);
    const rdlen = buf.readUInt16BE(off + 8);
    const rd = off + 10;
    off = rd + rdlen;
    if (off > buf.length) break;
    const rec = { name: n.name, type };
    if (type === T.PTR) rec.data = readName(buf, rd).name;
    else if (type === T.A && rdlen === 4) rec.data = [...buf.subarray(rd, rd + 4)].join('.');
    else if (type === T.SRV && rdlen >= 7) rec.data = { port: buf.readUInt16BE(rd + 4), target: readName(buf, rd + 6).name };
    else if (type === T.TXT) {
      const txt = {};
      for (let p = rd; p < rd + rdlen; ) {
        const len = buf[p];
        const s = buf.toString('utf8', p + 1, p + 1 + len);
        const eq = s.indexOf('=');
        if (s) txt[eq < 0 ? s : s.slice(0, eq)] = eq < 0 ? '' : s.slice(eq + 1);
        p += 1 + len;
      }
      rec.data = txt;
    } else continue;
    records.push(rec);
  }
  return records;
}

const lower = (s) => String(s ?? '').toLowerCase();

/** Turn the records heard (with the address each came from) into service instances. */
export function collect(service, heard) {
  const all = heard.flatMap(({ records, from }) => records.map((r) => ({ ...r, from })));
  const instances = new Map();
  for (const r of all) if (r.type === T.PTR && lower(r.name) === lower(service)) instances.set(lower(r.data), { instance: r.data, from: r.from });
  const out = [];
  for (const [key, inst] of instances) {
    const srv = all.find((r) => r.type === T.SRV && lower(r.name) === key)?.data;
    const txt = all.find((r) => r.type === T.TXT && lower(r.name) === key)?.data ?? {};
    const a = srv ? all.find((r) => r.type === T.A && lower(r.name) === lower(srv.target))?.data : null;
    out.push({ instance: inst.instance, host: srv?.target ?? null, port: srv?.port ?? null, address: a ?? inst.from, from: inst.from, txt });
  }
  return out;
}

function interfaceAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

/** A UDP socket bound and ready, or null with the reason in `problems`. */
function openSocket(port, addr, problems, what) {
  return new Promise((resolve) => {
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let bound = false;
    s.on('error', (err) => {
      if (!bound) problems.push(`${what}: ${err.code ?? err.message}`);
      try {
        s.close();
      } catch {
        /* never bound */
      }
      if (!bound) resolve(null);
    });
    s.bind(port, addr, () => {
      bound = true;
      resolve(s);
    });
  });
}

/**
 * Browse for `service` (e.g. "_digital9000._sub._sennheiser._udp.local") on
 * every IPv4 interface. Answers are heard two ways: on the shared mDNS port
 * 5353, where responders multicast them, and on a private port per
 * interface, for responders that answer the asker directly. Instances heard
 * without their address or TXT are asked for those in a second round.
 * Never throws. With `report`, fills { interfaces, problems, heard: [{ from, names }] }.
 */
export async function browse(service, { timeoutMs = 2000, interfaces = interfaceAddresses(), parentFallback = false, report = null } = {}) {
  const heard = [];
  const problems = [];
  const parent = service.includes('._sub.') ? service.split('._sub.')[1] : null;
  const onMessage = (msg, rinfo) => {
    try {
      const records = parseMessage(msg);
      if (records.length) heard.push({ records, from: rinfo.address });
      // an answer that looks like it comes from Sennheiser gear is kept whole in the log, once
      const text = msg.toString('latin1').toLowerCase();
      if ((msg.readUInt16BE(2) & 0x8000) && /sennheiser|em37|em 37|9046|digital9000|net ?1|netone|em3532/.test(text)) {
        logOnce(`mdns:${rinfo.address}:${msg.toString('base64')}`, 'info', `Bonjour answer from ${rinfo.address}: ${records.map((r) => `${r.type === T.PTR ? 'PTR' : r.type === T.SRV ? 'SRV' : r.type === T.TXT ? 'TXT' : 'A'} ${r.name} -> ${JSON.stringify(r.data)}`).join('; ')} | raw ${hex(msg, 600)}`);
      }
    } catch {
      /* a malformed answer is ignored */
    }
  };
  // the shared port: may be refused where another responder holds it exclusively
  const shared = await openSocket(MDNS_PORT, '0.0.0.0', problems, `mDNS port ${MDNS_PORT}`);
  if (shared) {
    shared.on('message', onMessage);
    let joined = 0;
    for (const addr of interfaces) {
      try {
        shared.addMembership(MDNS_ADDR, addr);
        joined += 1;
      } catch (err) {
        problems.push(`join ${MDNS_ADDR} on ${addr}: ${err.code ?? err.message}`);
      }
    }
    if (!joined && interfaces.length) problems.push(`could not join ${MDNS_ADDR} on any interface`);
  }
  const own = (await Promise.all(interfaces.map((addr) => openSocket(0, addr, problems, `query socket on ${addr}`)))).map((s, i) => s && { s, addr: interfaces[i] }).filter(Boolean);
  for (const { s } of own) s.on('message', onMessage);

  const ask = (names, types = [T.PTR]) => {
    for (const name of names) {
      for (const type of types) {
        // the private sockets ask for a direct answer; the shared one for the usual multicast one
        for (const { s, addr } of own) {
          try {
            s.setMulticastInterface(addr);
            s.send(buildQuery(name, type), MDNS_PORT, MDNS_ADDR);
          } catch {
            /* an interface that cannot send is skipped */
          }
        }
        if (shared) {
          for (const addr of interfaces) {
            try {
              shared.setMulticastInterface(addr);
              shared.send(buildQuery(name, type, false), MDNS_PORT, MDNS_ADDR);
            } catch {
              /* an interface that cannot send is skipped */
            }
          }
        }
      }
    }
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const services = parent ? [service, parent] : [service];
  // every service type on the network, so a receiver advertising under another name still shows in the log
  ask([...services, SERVICE_TYPES]);
  await wait(Math.min(400, timeoutMs / 4));
  ask(services);
  await wait(timeoutMs / 2);
  // instances whose details have not been heard yet are asked for them
  for (const name of services) {
    const missing = collect(name, heard).filter((f) => !f.host || !Object.keys(f.txt).length).map((f) => f.instance);
    if (missing.length) ask(missing, [T.SRV, T.TXT]);
    const hosts = collect(name, heard).filter((f) => f.host && f.address === f.from).map((f) => f.host);
    if (hosts.length) ask([...new Set(hosts)], [T.A]);
  }
  await wait(timeoutMs / 4);
  for (const x of [shared, ...own.map((o) => o.s)].filter(Boolean)) {
    try {
      x.close();
    } catch {
      /* already closed */
    }
  }
  if (report) {
    report.interfaces = interfaces;
    report.problems = problems;
    const by = new Map();
    for (const h of heard) {
      const names = h.records.filter((r) => r.type === T.PTR && /_sennheiser\._udp/i.test(r.name)).map((r) => r.data);
      if (names.length) by.set(h.from, [...new Set([...(by.get(h.from) ?? []), ...names])]);
    }
    report.heard = [...by].map(([from, names]) => ({ from, names }));
    // every responder and what it advertises, in a few words each
    const all = new Map();
    for (const h of heard) {
      const names = h.records.filter((r) => r.type === T.PTR).map((r) => (lower(r.name) === lower(SERVICE_TYPES) ? r.data : `${r.data}`));
      if (names.length) all.set(h.from, [...new Set([...(all.get(h.from) ?? []), ...names])]);
    }
    report.responders = [...all].slice(0, 60).map(([from, names]) => `${from}: ${names.slice(0, 12).join(', ')}${names.length > 12 ? ', …' : ''}`);
  }
  // `direct`: the instances answered for the subtype itself, not only for the parent service
  const direct = collect(service, heard);
  if (direct.length || !parent || !parentFallback) return Object.assign(direct, { direct: true });
  return Object.assign(collect(parent, heard), { direct: false });
}
