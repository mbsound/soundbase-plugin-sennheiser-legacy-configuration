// A small one-shot DNS-SD browser: asks for one service type on every IPv4
// interface and collects what answers within a window. No dependencies.
//
// browse('_em373x._sub._sennheiser._udp.local') resolves
// [{ instance, host, address, port, txt: { key: value } }].

import dgram from 'node:dgram';
import os from 'node:os';

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const T = Object.freeze({ A: 1, PTR: 12, TXT: 16, SRV: 33, ANY: 255 });

function encodeName(name) {
  const parts = name.replace(/\.$/, '').split('.');
  const bufs = parts.map((p) => {
    const b = Buffer.from(p, 'utf8');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

export function buildQuery(name, type = T.PTR) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(1, 4); // one question
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(0x8001, 2); // IN, unicast response wanted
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
    out.push({ instance: inst.instance, host: srv?.target ?? null, port: srv?.port ?? null, address: a ?? inst.from, txt });
  }
  return out;
}

function interfaceAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

/** Browse once for `service` (e.g. "_digital9000._sub._sennheiser._udp.local"). Never throws. */
export async function browse(service, { timeoutMs = 1500, interfaces = interfaceAddresses(), parentFallback = false } = {}) {
  const heard = [];
  const sockets = [];
  const query = buildQuery(service);
  // the service itself, for responders that ignore subtype queries
  const parent = service.includes('._sub.') ? service.split('._sub.')[1] : null;
  await Promise.all(
    interfaces.map(
      (addr) =>
        new Promise((resolve) => {
          const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
          sockets.push(s);
          s.on('error', () => resolve());
          s.on('message', (msg, rinfo) => {
            try {
              heard.push({ records: parseMessage(msg), from: rinfo.address });
            } catch {
              /* a malformed answer is ignored */
            }
          });
          s.bind(0, addr, () => {
            try {
              s.setMulticastInterface(addr);
              const ask = () => {
                try {
                  s.send(query, MDNS_PORT, MDNS_ADDR);
                  if (parent) s.send(buildQuery(parent), MDNS_PORT, MDNS_ADDR);
                } catch {
                  /* closed meanwhile */
                }
              };
              ask();
              // asked again shortly after: a responder that answered the first by multicast answers this one directly
              setTimeout(ask, Math.min(400, timeoutMs / 3)).unref?.();
            } catch {
              /* an interface that cannot send is skipped */
            }
            resolve();
          });
        }),
    ),
  );
  await new Promise((r) => setTimeout(r, timeoutMs));
  for (const s of sockets) {
    try {
      s.close();
    } catch {
      /* already closed */
    }
  }
  const direct = collect(service, heard);
  if (direct.length || !parent || !parentFallback) return direct;
  return collect(parent, heard);
}

