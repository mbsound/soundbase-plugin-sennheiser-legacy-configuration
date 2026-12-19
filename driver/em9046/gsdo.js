// gsdo.js — dependency-free GNUstep Distributed Objects client (and server core)
// over GSTcpHandle / NSSocketPort framing, aimed at Sennheiser Digital 9000
// (EM 9046) receivers. Node >= 20, ES modules.
//
// Layers:
//   1. framing   — GSPortItemHeader / GSPortMsgHeader items on a TCP stream
//   2. coder     — NSPortCoder archive ("GNUstep DO archive" + tagged values)
//   3. objects   — NSString / NSNumber / NSData / NSArray / NSDictionary /
//                  NSNull / NSDistantObject in the wire forms used by the
//                  receiver
//   4. DOConnection — sequence numbers, replies, exceptions, root proxy,
//                  vended local objects (for KVO callbacks), PROXY_RELEASE.
//
// Wire format: GNUstep base NSSocketPort, NSPortCoder and NSConnection.

import net from 'node:net';
import { EventEmitter } from 'node:events';

// ---------------------------------------------------------------- constants

export const GSP = Object.freeze({ NONE: 0, PORT: 1, DATA: 2, HEAD: 3 });

export const MSG = Object.freeze({
  METHOD_REQUEST: 0,
  METHOD_REPLY: 1,
  ROOTPROXY_REQUEST: 2,
  ROOTPROXY_REPLY: 3,
  CONNECTION_SHUTDOWN: 4,
  METHODTYPE_REQUEST: 5,
  METHODTYPE_REPLY: 6,
  PROXY_RELEASE: 7,
  PROXY_RETAIN: 8,
  RETAIN_REPLY: 9,
});
export const MSG_NAME = Object.fromEntries(Object.entries(MSG).map(([k, v]) => [v, k]));

// NSData.h _GSC_* tags
export const T = Object.freeze({
  NONE: 0x00, XREF: 0x80, SIZE: 0x60, MASK: 0x1f, MAYX: 0x10,
  X_0: 0x00, X_1: 0x20, X_2: 0x40, X_4: 0x60,
  I16: 0x00, I32: 0x20, I64: 0x40, I128: 0x60,
  CHR: 0x01, UCHR: 0x02, SHT: 0x03, USHT: 0x04, INT: 0x05, UINT: 0x06,
  LNG: 0x07, ULNG: 0x08, LNG_LNG: 0x09, ULNG_LNG: 0x0a, FLT: 0x0b, DBL: 0x0c,
  BOOL: 0x0d, ID: 0x10, CLASS: 0x11, SEL: 0x12, PTR: 0x13, CHARPTR: 0x14,
  ARY_B: 0x15, STRUCT_B: 0x16, CID: 0x17,
});

// NSDistantObject proxy tags
export const PROXY = Object.freeze({ LOCAL_FOR_RECEIVER: 0, LOCAL_FOR_SENDER: 1, REMOTE_FOR_BOTH: 2 });

export const PREFIX = 'GNUstep DO archive';
export const HEADER_LEN = PREFIX.length + 36; // "%08x:%08x:%08x:%08x:"
export const DEFAULT_VERSION = 1000; // the archive version the receiver expects

// Method type strings of the key-value coding protocol.
export const TYPES = Object.freeze({
  'valueForKey:': 'O@24@0:8nO@16',
  'valueForKeyPath:': 'O@24@0:8nO@16',
  'setValue:forKeyPath:': 'Vv32@0:8nO@16nO@24',
  'dictionaryWithValuesForKeys:': 'O@24@0:8nO@16',
  'setValuesForKeysWithDictionary:': 'Vv24@0:8nO@16',
  'dictionaryWithValuesForKeyPaths:': 'O@24@0:8nO@16',
  'setValuesForKeyPathsWithDictionary:': 'Vv24@0:8nO@16',
  'proxyAddObserver:forKeyPath:options:context:': 'v40@0:8nR@16nO@24i32{do_long32L=I}36',
  'proxyRemoveObserver:forKeyPath:': 'Vv32@0:8nR@16nO@24',
  'proxyRemoveObserver:': 'Vv24@0:8nR@16',
  'proxyRefreshValueForKeyPath:observer:hash:': 'Vv36@0:8nO@16nR@24I32',
  'proxyCopy': 'R@16@0:8',
  'debugObserveValueForKeyPath:ofObject:change:context:': 'Vv44@0:8nO@16nR@24nO@32{do_long32L=I}40',
  // DOKeyValueObserving (implemented by the observer that the client vends)
  'proxyObserveValueForKeyPath:ofObject:change:context:': 'Vv44@0:8nO@16nR@24nO@32{do_long32L=I}40',
});

// NSKeyValueObservingOptions
export const KVO = Object.freeze({ New: 1, Old: 2, Initial: 4, Prior: 8 });

// ---------------------------------------------------------------- JS-side object model

/** NSNull singleton. `null`/`undefined` encode as nil. */
export const NSNull = Object.freeze({ __nsnull: true, toString: () => '<NSNull>' });

/** Explicitly typed NSNumber: type is an ObjC scalar code (c C s S i I l L q Q f d B). */
export class NSNumber {
  constructor(type, value) { this.type = type; this.value = value; }
  valueOf() { return typeof this.value === 'bigint' ? Number(this.value) : this.value; }
  toJSON() { return this.valueOf(); }
}

/** Reference to an object living on the other side of a connection. */
export class RemoteRef {
  constructor(target, connection = null) { this.target = target; this.connection = connection; }
  toString() { return `<proxy 0x${this.target.toString(16)}>`; }
  toJSON() { return { proxy: this.target }; }
}

/** Reference to an object we vend (decoded when the peer sends our proxy back). */
export class LocalRef {
  constructor(target, object) { this.target = target; this.object = object; }
}

/** Raw/unknown object decoded from the wire: class chain plus decoded fields. */
export class UnknownObject {
  constructor(className, fields) { this.className = className; this.fields = fields; }
}

/** An NSException sent back as a method reply. */
export class DOException extends Error {
  constructor(name, reason, userInfo) {
    super(`${name}: ${reason}`);
    this.name = 'DOException';
    this.exceptionName = name;
    this.reason = reason;
    this.userInfo = userInfo;
  }
}

// ---------------------------------------------------------------- framing

export function encodePortItem(portNumber, addr = '') {
  const a = Buffer.from(addr, 'latin1');
  const b = Buffer.alloc(8 + 2 + a.length + 1);
  b.writeUInt32BE(GSP.PORT, 0);
  b.writeUInt32BE(2 + a.length + 1, 4);
  b.writeUInt16BE(portNumber, 8);
  a.copy(b, 10);
  return b;
}

export function decodePortInfo(buf) {
  const num = buf.readUInt16BE(0);
  let end = buf.indexOf(0, 2);
  if (end < 0) end = buf.length;
  return { port: num, addr: buf.subarray(2, end).toString('latin1') };
}

/**
 * Build a port message: GSP_HEAD item carrying the GSPortMsgHeader and the
 * first component inline, then one GSP_DATA (or GSP_PORT) item per extra
 * component. Components: Buffer, or {port, addr} for a port.
 */
export function encodeMessage(msgId, components) {
  const parts = [];
  const first = components[0];
  const head = Buffer.alloc(16);
  head.writeUInt32BE(GSP.HEAD, 0);
  head.writeUInt32BE(8 + first.length, 4);
  head.writeUInt32BE(msgId, 8);
  head.writeUInt32BE(components.length, 12);
  parts.push(head, first);
  for (const c of components.slice(1)) {
    if (Buffer.isBuffer(c)) {
      const h = Buffer.alloc(8);
      h.writeUInt32BE(GSP.DATA, 0);
      h.writeUInt32BE(c.length, 4);
      parts.push(h, c);
    } else {
      parts.push(encodePortItem(c.port, c.addr ?? ''));
    }
  }
  return Buffer.concat(parts);
}

/** Limits on what a peer may send: one item, and the items of one message. */
export const MAX_ITEM_BYTES = 1 << 20;
export const MAX_ITEMS = 64;

/** Incremental parser for the GSTcpHandle byte stream. */
export class FrameReader {
  constructor() { this.buf = Buffer.alloc(0); this.cur = null; }
  /** Feed bytes; returns array of events: {kind:'port', port, addr, raw} | {kind:'msg', msgId, items, raw} */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];
    for (;;) {
      if (this.buf.length < 8) break;
      const type = this.buf.readUInt32BE(0);
      const len = this.buf.readUInt32BE(4);
      if (type !== GSP.PORT && type !== GSP.DATA && type !== GSP.HEAD) throw new Error(`bad item type ${type}`);
      if (type === GSP.PORT && len > 128) throw new Error(`unreasonable port item length ${len}`);
      if (len > MAX_ITEM_BYTES) throw new Error(`unreasonable item length ${len}`);
      if (this.buf.length < 8 + len) break;
      const raw = this.buf.subarray(0, 8 + len);
      const body = Buffer.from(this.buf.subarray(8, 8 + len));
      this.buf = this.buf.subarray(8 + len);
      if (type === GSP.HEAD) {
        if (len < 8) throw new Error('short GSP_HEAD');
        this.cur = { msgId: body.readUInt32BE(0), nItems: body.readUInt32BE(4), items: [], raw: [raw] };
        if (this.cur.nItems < 1 || this.cur.nItems > MAX_ITEMS) throw new Error(`unreasonable item count ${this.cur.nItems}`);
        if (len > 8) this.cur.items.push(body.subarray(8));
      } else if (type === GSP.DATA) {
        if (!this.cur) throw new Error('GSP_DATA outside message');
        this.cur.items.push(body); this.cur.raw.push(raw);
      } else { // PORT
        const pi = decodePortInfo(body);
        if (this.cur) { this.cur.items.push({ port: pi.port, addr: pi.addr }); this.cur.raw.push(raw); }
        else { out.push({ kind: 'port', ...pi, raw }); continue; }
      }
      if (this.cur && this.cur.items.length >= this.cur.nItems) {
        out.push({ kind: 'msg', msgId: this.cur.msgId, items: this.cur.items, raw: Buffer.concat(this.cur.raw) });
        this.cur = null;
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------- objc type strings

/** Split an ObjC method type string into [{qual, type}] (return, self, _cmd, args...). */
export function parseMethodTypes(types) {
  const out = [];
  let i = 0;
  while (i < types.length) {
    let qual = '';
    while ('rnNoORV'.includes(types[i])) qual += types[i++];
    const start = i;
    i = skipType(types, i);
    if (!(i > start)) throw new Error(`malformed method types ${types}`);
    const type = types.slice(start, i);
    while (i < types.length && /[0-9]/.test(types[i])) i++; // frame offset
    out.push({ qual, type });
  }
  return out;
}

/** Index of the quote that closes the one at `i`; a missing one is a malformed string. */
function endQuote(s, i) {
  const j = s.indexOf('"', i + 1);
  if (j < 0) throw new Error(`unterminated quote in ${s}`);
  return j;
}

function skipType(s, i) {
  const c = s[i];
  if (c === '@') {
    i++;
    if (s[i] === '"') { i = endQuote(s, i) + 1; }
    else if (s[i] === '?') i++;
    return i;
  }
  if (c === '^') return skipType(s, i + 1);
  if ('rnNoORV'.includes(c)) return skipType(s, i + 1);
  if (c === '{' || c === '(' || c === '[') {
    const close = { '{': '}', '(': ')', '[': ']' }[c];
    let depth = 0;
    for (; i < s.length; i++) {
      if (s[i] === c) depth++;
      else if (s[i] === close && --depth === 0) return i + 1;
      else if (s[i] === '"') i = endQuote(s, i);
    }
    throw new Error(`unterminated type in ${s}`);
  }
  if (c === 'b') { i++; while (/[0-9]/.test(s[i])) i++; return i; }
  return i + 1;
}

/** Members of a struct type "{name=TT...}" */
export function structMembers(type) {
  const eq = type.indexOf('=');
  if (eq < 0) return [];
  const inner = type.slice(eq + 1, -1);
  const out = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === '"') { i = endQuote(inner, i) + 1; continue; }
    const j = skipType(inner, i);
    out.push(inner.slice(i, j));
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------- encoder

const SCALAR_TAG = {
  c: T.CHR, C: T.UCHR, s: T.SHT | T.I16, S: T.USHT | T.I16,
  i: T.INT | T.I32, I: T.UINT | T.I32, l: T.LNG | T.I64, L: T.ULNG | T.I64,
  q: T.LNG_LNG | T.I64, Q: T.ULNG_LNG | T.I64, f: T.FLT, d: T.DBL, B: T.BOOL,
};
const SCALAR_SIZE = { c: 1, C: 1, s: 2, S: 2, i: 4, I: 4, l: 8, L: 8, q: 8, Q: 8, f: 4, d: 8, B: 1 };

/**
 * Class-specific encoders for JS values. Each returns {className, version, encode(enc)}.
 * Wire class names the receiver accepts; they must start with "NS".
 */
export const WIRE = {
  // [className, version] chains for each kind of value.
  string: [['NSMutableString', 1], ['NSString', 1], ['NSObject', 0]],
  number: [['NSNumber', 0], ['NSValue', 0], ['NSObject', 0]],
  data: [['NSMutableData', 0], ['NSData', 0], ['NSObject', 0]],
  array: [['NSMutableArray', 0], ['NSArray', 0], ['NSObject', 0]],
  dictionary: [['NSMutableDictionary', 0], ['NSDictionary', 0], ['NSObject', 0]],
  null: [['NSNull', 0], ['NSObject', 0]],
  proxy: [['NSDistantObject', 0], ['NSProxy', 0]],
  exception: [['NSException', 0], ['NSObject', 0]],
};

/**
 * A method type string in its wire form: the 32-bit context struct
 * {do_long32L=I} becomes "L" and every frame offset becomes "0"
 * (e.g. "v40@0:8nR@16nO@24i32{do_long32L=I}36" -> "v0@0:0nR@0nO@0i0L0").
 */
export function wireTypes(types) { return types.replace(/\{do_long32L=I\}/g, 'L').replace(/[0-9]+/g, '0'); }

export class Encoder {
  constructor({ version = DEFAULT_VERSION, connection = null, boolType = 'c' } = {}) {
    this.version = version;
    this.connection = connection;
    // How to encode BOOL (reply is_exception flag, BOOL args): 'c' = _GSC_CHR (the
    // default); 'C' = _GSC_UCHR; 'B' = _GSC_BOOL. Decoding accepts all three.
    this.boolType = boolType;
    this.chunks = [];
    this.components = [null];
    this.classMap = new Map(); this.xC = 0;
    this.objMap = new Map(); this.xO = 0;
    this.ptrMap = new Map(); this.xP = 0;
  }
  bytes(b) { this.chunks.push(Buffer.from(b)); }
  u8(v) { this.bytes([v & 0xff]); }
  u16(v) { const b = Buffer.alloc(2); b.writeUInt16BE(v); this.bytes(b); }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); this.bytes(b); }
  tag(t) { this.u8(t); }
  xrefTag(tag, xref) {
    if (xref <= 0xff) { this.u8((tag & ~T.SIZE) | T.X_1); this.u8(xref); }
    else if (xref <= 0xffff) { this.u8((tag & ~T.SIZE) | T.X_2); this.u16(xref); }
    else { this.u8((tag & ~T.SIZE) | T.X_4); this.u32(xref); }
  }
  rawScalar(type, v) {
    const b = Buffer.alloc(SCALAR_SIZE[type]);
    switch (type) {
      case 'c': b.writeInt8(Number(v)); break;
      case 'C': case 'B': b.writeUInt8(Number(v) & 0xff); break;
      case 's': b.writeInt16BE(Number(v)); break;
      case 'S': b.writeUInt16BE(Number(v)); break;
      case 'i': b.writeInt32BE(Number(v)); break;
      case 'I': b.writeUInt32BE(Number(v) >>> 0); break;
      case 'l': case 'q': b.writeBigInt64BE(BigInt(v)); break;
      case 'L': case 'Q': b.writeBigUInt64BE(BigInt(v)); break;
      case 'f': b.writeFloatBE(Number(v)); break;
      case 'd': b.writeDoubleBE(Number(v)); break;
      default: throw new Error(`rawScalar: ${type}`);
    }
    this.bytes(b);
  }
  scalar(type, v) { this.tag(SCALAR_TAG[type]); this.rawScalar(type, v); }
  int(v) { this.scalar('i', v); }
  uint(v) { this.scalar('I', v); }
  bool(v) { this.scalar(this.boolType, v ? 1 : 0); }
  cstring(s) {
    if (s == null) { this.tag(T.CHARPTR | T.XREF | T.X_0); return; }
    this.xrefTag(T.CHARPTR, ++this.xP);
    const b = Buffer.from(s, 'latin1');
    this.u32(b.length); this.bytes(b);
  }
  sel(name, types = '') {
    if (name == null) { this.tag(T.SEL | T.XREF | T.X_0); return; }
    this.xrefTag(T.SEL, ++this.xP);
    const n = Buffer.from(name, 'latin1'); const t = Buffer.from(types ?? '', 'latin1');
    this.u16(n.length); this.u16(t.length); this.bytes(n); this.bytes(t);
  }
  /** class (+ superclass chain): klass('Name') or klass([[name, version], ...]) */
  klass(chain) {
    if (chain == null) { this.tag(T.CLASS | T.XREF | T.X_0); return; }
    if (typeof chain === 'string') chain = [[chain, 0]];
    const name = chain[0][0];
    if (this.classMap.has(name)) { this.xrefTag(T.CLASS | T.XREF, this.classMap.get(name)); return; }
    for (const [n, v] of chain) {
      if (this.classMap.has(n)) break;
      const x = ++this.xC; this.classMap.set(n, x);
      this.xrefTag(T.CLASS, x);
      const b = Buffer.from(n, 'latin1'); this.u16(b.length); this.bytes(b);
      this.u32(v);
    }
    this.tag(T.NONE);
  }
  /** encodeDataObject: — the bytes travel as a separate message component. */
  dataObject(buf) {
    let pos;
    if (buf == null) pos = -1;
    else if (buf.length === 0) pos = -2;
    else { pos = this.components.length; this.components.push(Buffer.from(buf)); }
    this.int(pos);
  }
  arrayOf(type, values) {
    this.tag(T.ARY_B);
    this.u32(values.length);
    if (type === '@') { for (const v of values) this.object(v); return; }
    this.tag(SCALAR_TAG[type]);
    for (const v of values) this.rawScalar(type, v);
  }
  /** Start an object: returns true if the body must be written (not a back-reference). */
  beginObject(key) {
    if (key != null && this.objMap.has(key)) { this.xrefTag(T.ID | T.XREF, this.objMap.get(key)); return false; }
    const x = ++this.xO;
    if (key != null) this.objMap.set(key, x);
    this.xrefTag(T.ID, x);
    return true;
  }
  /** Encode a JS value as an ObjC object. */
  object(v) {
    if (v === null || v === undefined) { this.tag(T.ID | T.XREF | T.X_0); return; }
    const key = (typeof v === 'object') ? v : null; // only dedupe identical JS objects
    if (v === NSNull) {
      if (!this.beginObject(key)) return;
      this.klass(WIRE.null);
      return;
    }
    if (v instanceof RemoteRef || v instanceof LocalRef || (v && v.__vend)) {
      if (!this.beginObject(key)) return;
      this.klass(WIRE.proxy);
      this.encodeProxyBody(v);
      return;
    }
    if (typeof v === 'string') {
      if (!this.beginObject(null)) return;
      this.klass(WIRE.string);
      encodeStringBody(this, v);
      return;
    }
    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' || v instanceof NSNumber) {
      if (!this.beginObject(null)) return;
      this.klass(WIRE.number);
      encodeNumberBody(this, v);
      return;
    }
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
      if (!this.beginObject(key)) return;
      this.klass(WIRE.data);
      this.dataObject(Buffer.from(v));
      return;
    }
    if (Array.isArray(v)) {
      if (!this.beginObject(key)) return;
      this.klass(WIRE.array);
      this.uint(v.length);
      this.arrayOf('@', v);
      return;
    }
    if (v instanceof Map || (typeof v === 'object' && v.constructor === Object)) {
      if (!this.beginObject(key)) return;
      this.klass(WIRE.dictionary);
      const entries = v instanceof Map ? [...v.entries()] : Object.entries(v);
      this.uint(entries.length);
      for (const [k, val] of entries) { this.object(k); this.object(val); }
      return;
    }
    if (v instanceof UnknownObject && v.encode) { v.encode(this); return; }
    throw new Error(`cannot encode ${Object.prototype.toString.call(v)}`);
  }
  encodeProxyBody(v) {
    // From the encoder's point of view:
    //  RemoteRef (object vended by the peer)  -> PROXY_LOCAL_FOR_RECEIVER + target
    //  local object (vended by us)            -> PROXY_LOCAL_FOR_SENDER + target
    if (v instanceof RemoteRef) {
      this.scalar('C', PROXY.LOCAL_FOR_RECEIVER);
      this.scalar('I', v.target);
    } else {
      const target = v instanceof LocalRef ? v.target : this.connection.vend(v);
      this.scalar('C', PROXY.LOCAL_FOR_SENDER);
      this.scalar('I', target);
    }
  }
  /** Encode a value according to an ObjC type (method argument / return). */
  typed(type, v) {
    const c = type[0];
    if (c === '@') { this.object(v); return; }
    if (c === '#') { this.klass(v); return; }
    if (c === ':') { this.sel(v?.name ?? v, v?.types); return; }
    if (c === '*') { this.cstring(v); return; }
    if (type.startsWith('{do_long32L=')) { this.scalar('I', Array.isArray(v) ? v[0] : (v ?? 0)); return; } // sent as UINT|I32
    if (c === '{') {
      this.tag(T.STRUCT_B);
      const members = structMembers(type);
      const vals = Array.isArray(v) ? v : [v];
      members.forEach((m, i) => this.typed(m, vals[i] ?? 0));
      return;
    }
    if (c === 'B') { this.scalar(this.boolType, v ? 1 : 0); return; }
    if (c in SCALAR_TAG) { this.scalar(c, v); return; }
    throw new Error(`typed encode: unsupported type ${type}`);
  }
  /** Finish: header + body; returns components array (Buffer[]) */
  finish() {
    const head = Buffer.from(PREFIX + [this.version, this.classMap.size, this.xO, this.xP]
      .map((n) => n.toString(16).padStart(8, '0') + ':').join(''), 'latin1');
    this.components[0] = Buffer.concat([head, ...this.chunks]);
    return this.components;
  }
}

function encodeStringBody(enc, s) {
  // [GSString encodeWithCoder:] — "I" length; if >0: "i" encoding,
  // then "C" bytes (8-bit encodings) or "S" unichars (NSUnicodeStringEncoding=10).
  const len = s.length;
  enc.uint(len);
  if (len === 0) return;
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(s)) {
    enc.int(1); // NSASCIIStringEncoding
    enc.arrayOf('C', [...Buffer.from(s, 'latin1')]);
  } else if (/^[\x00-\xff]*$/.test(s)) {
    enc.int(5); // NSISOLatin1StringEncoding
    enc.arrayOf('C', [...Buffer.from(s, 'latin1')]);
  } else {
    enc.int(10); // NSUnicodeStringEncoding
    const units = []; for (let i = 0; i < s.length; i++) units.push(s.charCodeAt(i));
    enc.arrayOf('S', units);
  }
}

function encodeNumberBody(enc, v) {
  // [GSNumber encodeWithCoder:] — "c" objCType, then the value in that type.
  let type, val;
  if (v instanceof NSNumber) { type = v.type; val = v.value; }
  else if (typeof v === 'boolean') { type = 'c'; val = v ? 1 : 0; }
  else if (typeof v === 'bigint') { type = 'q'; val = v; }
  else if (Number.isInteger(v) && v >= -0x80000000 && v <= 0x7fffffff) { type = 'i'; val = v; }
  else if (Number.isInteger(v) && Number.isSafeInteger(v)) { type = 'q'; val = BigInt(v); }
  else { type = 'd'; val = v; }
  if (type === 'B') type = 'c';
  enc.scalar('c', type.charCodeAt(0));
  enc.scalar(type, val);
}

// ---------------------------------------------------------------- decoder

export class Decoder {
  constructor(components, { connection = null } = {}) {
    this.components = components;
    this.buf = components[0];
    this.connection = connection;
    this.pos = 0;
    this.objs = [undefined]; this.classes = [undefined]; this.ptrs = [undefined];
    this.readHeader();
  }
  readHeader() {
    const h = this.buf.subarray(0, HEADER_LEN).toString('latin1');
    if (!h.startsWith(PREFIX)) throw new Error(`archive has wrong prefix: ${JSON.stringify(h.slice(0, 24))}`);
    const [v, c, o, p] = h.slice(PREFIX.length).split(':').slice(0, 4).map((x) => parseInt(x, 16));
    this.header = { version: v, classes: c, objects: o, pointers: p };
    this.pos = HEADER_LEN;
  }
  need(n) { if (this.pos + n > this.buf.length) throw new Error(`archive truncated at ${this.pos} (+${n} of ${this.buf.length})`); }
  u8() { this.need(1); return this.buf[this.pos++]; }
  u16() { this.need(2); const v = this.buf.readUInt16BE(this.pos); this.pos += 2; return v; }
  u32() { this.need(4); const v = this.buf.readUInt32BE(this.pos); this.pos += 4; return v; }
  take(n) { this.need(n); const b = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return b; }
  peekTag() { this.need(1); return this.buf[this.pos]; }
  /** read tag + crossref */
  tagx() {
    const tag = this.u8();
    let xref = 0;
    if (tag & T.MAYX) {
      switch (tag & T.SIZE) {
        case T.X_0: break;
        case T.X_1: xref = this.u8(); break;
        case T.X_2: xref = this.u16(); break;
        default: xref = this.u32(); break;
      }
    }
    return { tag, xref };
  }
  rawScalarForTag(tag) {
    const m = tag & T.MASK;
    const sizeBits = tag & T.SIZE;
    const isize = { [T.I16]: 2, [T.I32]: 4, [T.I64]: 8, [T.I128]: 16 }[sizeBits];
    switch (m) {
      case T.CHR: return this.take(1).readInt8(0);
      case T.UCHR: return this.u8();
      case T.BOOL: return this.u8() !== 0;
      case T.FLT: return this.take(4).readFloatBE(0);
      case T.DBL: return this.take(8).readDoubleBE(0);
      case T.SHT: case T.INT: case T.LNG: case T.LNG_LNG: return readInt(this.take(isize), true);
      case T.USHT: case T.UINT: case T.ULNG: case T.ULNG_LNG: return readInt(this.take(isize), false);
      default: throw new Error(`not a scalar tag 0x${tag.toString(16)}`);
    }
  }
  /** Decode any scalar (int-ish/float/char/bool); lenient about exact width like GNUstep's typeCheck. */
  scalar() {
    const tag = this.u8();
    if ((tag & T.MASK) === 0 || (tag & T.MASK) >= T.ID) throw new Error(`expected scalar, got tag 0x${tag.toString(16)} at ${this.pos - 1}`);
    return this.rawScalarForTag(tag);
  }
  /** BOOL: accepts c/C/B tags */
  bool() { return !!Number(this.scalar()); }
  cstring() {
    const { tag, xref } = this.tagx();
    if ((tag & T.MASK) !== T.CHARPTR) throw new Error(`expected cstring, got 0x${tag.toString(16)} at ${this.pos}`);
    if ((tag & T.SIZE) === 0) return null;
    if (tag & T.XREF) return this.ptrs[xref];
    const len = this.u32();
    const s = len === 0xffffffff ? null : this.take(len).toString('latin1');
    this.ptrs[xref] = s;
    return s;
  }
  sel() {
    const { tag, xref } = this.tagx();
    if ((tag & T.MASK) !== T.SEL) throw new Error(`expected selector, got 0x${tag.toString(16)} at ${this.pos}`);
    if ((tag & T.SIZE) === 0) return null;
    if (tag & T.XREF) return this.ptrs[xref];
    const ln = this.u16(); const lt = this.u16();
    const name = this.take(ln).toString('latin1');
    const types = this.take(lt).toString('latin1');
    const s = { name, types };
    this.ptrs[xref] = s;
    return s;
  }
  /** class: returns {name, version, chain:[{name,version}...]} */
  klass() {
    let { tag, xref } = this.tagx();
    if ((tag & T.MASK) !== T.CLASS) throw new Error(`expected class, got 0x${tag.toString(16)} at ${this.pos}`);
    if ((tag & T.SIZE) === 0) return null;
    if (tag & T.XREF) return this.classes[xref];
    let first = null;
    const chain = [];
    while ((tag & T.MASK) === T.CLASS) {
      const ln = this.u16();
      const name = this.take(ln).toString('latin1');
      const version = this.u32();
      const ci = { name, version, chain };
      chain.push({ name, version });
      this.classes[xref] = ci;
      if (!first) first = ci;
      ({ tag, xref } = this.tagx());
    }
    if (tag !== T.NONE) throw new Error('class list improperly terminated');
    return first;
  }
  dataObject() {
    const pos = Number(this.scalar());
    if (pos === -1) return null;
    if (pos === -2) return Buffer.alloc(0);
    const c = this.components[pos];
    if (!Buffer.isBuffer(c)) throw new Error(`bad data component ${pos}`);
    return c;
  }
  arrayOf(type, expected) {
    const tag = this.u8();
    if (tag !== T.ARY_B) throw new Error(`expected array, got 0x${tag.toString(16)} at ${this.pos - 1}`);
    const count = this.u32();
    if (expected != null && count !== expected) throw new Error(`expected array count ${expected} and got ${count}`);
    const out = [];
    if (type === '@') { for (let i = 0; i < count; i++) out.push(this.object()); return out; }
    const etag = this.u8();
    for (let i = 0; i < count; i++) out.push(this.rawScalarForTag(etag));
    return out;
  }
  object() {
    const start = this.pos;
    const { tag, xref } = this.tagx();
    const m = tag & T.MASK;
    if (m !== T.ID && m !== T.CID) throw new Error(`expected object, got tag 0x${tag.toString(16)} at ${start}`);
    if ((tag & T.SIZE) === 0) return null;
    if (tag & T.XREF) {
      if (xref >= this.objs.length) throw new Error(`object crossref missing - ${xref}`);
      return this.objs[xref];
    }
    if (xref !== this.objs.length) throw new Error(`extra object crossref - ${xref} (have ${this.objs.length})`);
    if (m === T.CID) { const c = this.klass(); this.objs.push(c); return c; }
    const cls = this.klass();
    this.objs.push(undefined);
    const v = this.objectBody(cls);
    this.objs[xref] = v;
    return v;
  }
  objectBody(cls) {
    const name = cls ? cls.name : null;
    // a concrete subclass decodes as the first ancestor that is known
    const known = [name, ...(cls?.chain ?? []).map((c) => c.name)].map((n) => CLASS_DECODERS[normalizeClass(n)]).find(Boolean);
    const dec = known;
    if (!dec) throw new Error(`no decoder for class ${name} (chain ${JSON.stringify(cls?.chain)}) at ${this.pos}`);
    return dec(this, cls);
  }
  /** Decode by ObjC type string */
  typed(type) {
    const c = type[0];
    if (c === '@') return this.object();
    if (c === '#') return this.klass();
    if (c === ':') return this.sel();
    if (c === '*') return this.cstring();
    if (c === '{') {
      // lenient: {do_long32L=I} is accepted as a bare UINT or as STRUCT_B + members
      if (this.peekTag() !== T.STRUCT_B) return [this.scalar()];
      this.u8();
      return structMembers(type).map((m) => this.typed(m));
    }
    if (c === 'v') return undefined;
    if ('cCsSiIlLqQfdB'.includes(c)) return this.scalar();
    throw new Error(`typed decode: unsupported type ${type}`);
  }
  get remaining() { return this.buf.length - this.pos; }
}

function readInt(b, signed) {
  switch (b.length) {
    case 1: return signed ? b.readInt8(0) : b.readUInt8(0);
    case 2: return signed ? b.readInt16BE(0) : b.readUInt16BE(0);
    case 4: return signed ? b.readInt32BE(0) : b.readUInt32BE(0);
    case 8: { const v = signed ? b.readBigInt64BE(0) : b.readBigUInt64BE(0); return Number.isSafeInteger(Number(v)) ? Number(v) : v; }
    default: throw new Error(`int width ${b.length}`);
  }
}

/** Map concrete/private class names onto the decoders. */
export function normalizeClass(name) {
  if (!name) return name;
  const aliases = {
    NSString: 'NSString', NSMutableString: 'NSString', GSString: 'NSString', GSCString: 'NSString',
    GSUnicodeString: 'NSString', GSMutableString: 'NSString', NSConstantString: 'NSString', GSCBufferString: 'NSString',
    GSCInlineString: 'NSString', GSUInlineString: 'NSString', NXConstantString: 'NSString',
    NSNumber: 'NSNumber', GSNumber: 'NSNumber',
    NSData: 'NSData', NSMutableData: 'NSData', GSData: 'NSData', NSDataMalloc: 'NSData', NSMutableDataMalloc: 'NSData',
    NSArray: 'NSArray', NSMutableArray: 'NSArray', GSArray: 'NSArray', GSMutableArray: 'NSArray', GSInlineArray: 'NSArray',
    NSDictionary: 'NSDictionary', NSMutableDictionary: 'NSDictionary', GSDictionary: 'NSDictionary', GSMutableDictionary: 'NSDictionary',
    NSNull: 'NSNull', GSNull: 'NSNull',
    NSDistantObject: 'NSDistantObject', MYDistantObject: 'NSDistantObject', NSProxy: 'NSDistantObject',
    NSException: 'NSException', MYException: 'NSException',
  };
  return aliases[name] ?? (/^(NS|GS|MY)/.test(name) ? aliases[`NS${name.slice(2)}`] : undefined) ?? name;
}

export const CLASS_DECODERS = {
  NSString(d) {
    const count = Number(d.scalar());
    if (count === 0) return '';
    const enc = Number(d.scalar());
    if (enc === 10) { // NSUnicodeStringEncoding
      const units = d.arrayOf('S', count);
      return String.fromCharCode(...units);
    }
    const bytes = Buffer.from(d.arrayOf('C'));
    return decodeBytes(bytes, enc);
  },
  NSNumber(d) {
    const type = String.fromCharCode(Number(d.scalar()) & 0xff);
    const val = d.scalar();
    if (type === 'd' || type === 'f') return Number(val);
    if (type === 'c' || type === 'B') {
      // Apple encodes BOOL numbers as 'c'; keep 0/1 as numbers but tag it
      return new NSNumber(type, Number(val));
    }
    return typeof val === 'bigint' ? val : Number(val);
  },
  NSData(d) { return d.dataObject(); },
  NSArray(d) {
    const count = Number(d.scalar());
    if (count === 0) {
      // the (empty) array tag is still written
      if (d.remaining && d.peekTag() === T.ARY_B) d.arrayOf('@', 0);
      return [];
    }
    return d.arrayOf('@', count);
  },
  NSDictionary(d) {
    const count = Number(d.scalar());
    const out = {};
    for (let i = 0; i < count; i++) {
      const k = d.object();
      const v = d.object();
      out[typeof k === 'string' ? k : String(k)] = v;
    }
    return out;
  },
  NSNull() { return NSNull; },
  NSDistantObject(d) {
    const tag = Number(d.scalar());
    const target = Number(d.scalar());
    if (tag === PROXY.LOCAL_FOR_RECEIVER) {
      // the peer is handing back one of *our* objects
      const obj = d.connection?.locals.get(target);
      return new LocalRef(target, obj);
    }
    if (tag === PROXY.LOCAL_FOR_SENDER) return new RemoteRef(target, d.connection);
    if (tag === PROXY.REMOTE_FOR_BOTH) {
      const target2 = Number(d.scalar());
      const port = d.object();
      return Object.assign(new RemoteRef(target2, null), { viaPort: port, localTarget: target });
    }
    throw new Error(`Bad proxy tag ${tag}`);
  },
  NSException(d, cls) {
    // GNUstep NSException encodeWithCoder: name, reason, userInfo (objects)
    const name = d.object(); const reason = d.object(); const userInfo = d.object();
    return new DOException(name, reason, userInfo);
  },
};

function decodeBytes(bytes, enc) {
  switch (enc) {
    case 4: return bytes.toString('utf8'); // NSUTF8StringEncoding
    case 1: case 5: case 12: default: return bytes.toString('latin1');
  }
}

// ---------------------------------------------------------------- offline message decoding

/**
 * Decode one port message offline (fixtures, debugging). `requests` maps
 * "dir:seq" -> {selector, types} so replies can be decoded with the
 * return type of the request they answer; pass the same Map for a whole
 * transcript. dir is the direction of the *request*.
 */
export function decodeMessage(ev, { requests = new Map(), dir = '' } = {}) {
  const dec = new Decoder(ev.items);
  const out = { msg: MSG_NAME[ev.msgId], header: dec.header };
  out.seq = Number(dec.scalar());
  switch (ev.msgId) {
    case MSG.ROOTPROXY_REQUEST: break;
    case MSG.ROOTPROXY_REPLY: out.root = dec.object(); break;
    case MSG.METHOD_REQUEST: {
      out.types = dec.cstring();
      out.target = dec.object();
      out.selector = dec.sel();
      out.args = parseMethodTypes(out.types).slice(3).map((p) => dec.typed(p.type));
      requests.set(`${dir}:${out.seq}`, { selector: out.selector.name, types: out.types });
      break;
    }
    case MSG.METHOD_REPLY: {
      const req = requests.get(`${dir}:${out.seq}`);
      out.selector = req?.selector;
      out.exception = dec.bool();
      if (out.exception) out.value = dec.object();
      else {
        const ret = req ? parseMethodTypes(req.types)[0] : { type: '@' };
        out.value = ret.type === 'v' ? (dec.remaining ? dec.scalar() : undefined) : dec.typed(ret.type);
      }
      break;
    }
    default: break;
  }
  out.trailing = dec.remaining;
  return out;
}

// ---------------------------------------------------------------- connection

let nextConnId = 1;

/**
 * One DO conversation over one TCP socket. Used by both the client
 * (connect()) and the server (DOServer).
 */
export class DOConnection extends EventEmitter {
  constructor(socket, {
    role = 'client', advertisePort = 0, advertiseAddr = '', timeoutMs = 10000,
    rootObject = null, version = DEFAULT_VERSION, boolType = 'c', log = null,
  } = {}) {
    super();
    this.id = nextConnId++;
    this.socket = socket;
    this.role = role;
    this.timeoutMs = timeoutMs;
    this.version = version;
    this.boolType = boolType;
    this.rootObject = rootObject;
    this.reader = new FrameReader();
    this.seq = 0;
    this.pending = new Map();
    this.locals = new Map(); // target -> JS object we vend
    this.localTargets = new Map(); // JS object -> target
    this.nextTarget = 1;
    this.remotePort = null;
    this.closed = false;
    this.log = log; // function(direction, buffer, info)
    this.lastPeerBoolTag = null;
    socket.setNoDelay?.(true);
    socket.on('data', (d) => this.onData(d));
    socket.on('close', () => this.onClose());
    socket.on('error', (e) => this.fail(e));
    this.advertisePort = advertisePort;
    if (role === 'client') this.sendRaw(encodePortItem(advertisePort, advertiseAddr), { kind: 'port' });
  }

  /** Report an error if anyone listens (an unheard 'error' event would throw), then close. */
  fail(e) {
    if (this.listenerCount('error')) this.emit('error', e);
    this.close();
  }

  sendRaw(buf, info) {
    if (this.closed) throw new Error('connection closed');
    this.log?.('tx', buf, info);
    this.socket.write(buf);
  }

  sendMessage(msgId, enc, info = {}) {
    const comps = enc.finish();
    const buf = encodeMessage(msgId, comps);
    this.sendRaw(buf, { kind: 'msg', msgId, ...info });
  }

  newEncoder(sequence) {
    const enc = new Encoder({ version: this.version, connection: this, boolType: this.boolType });
    enc.int(sequence);
    return enc;
  }

  onData(chunk) {
    let events;
    try { events = this.reader.push(chunk); }
    catch (e) { this.fail(e); return; }
    for (const ev of events) {
      this.log?.('rx', ev.raw, ev.kind === 'msg' ? { kind: 'msg', msgId: ev.msgId } : { kind: 'port' });
      if (ev.kind === 'port') { this.remotePort = { port: ev.port, addr: ev.addr }; this.emit('port', this.remotePort); continue; }
      // a message that cannot be read fails only itself: its request, if any, times out
      try { this.handleMessage(ev); }
      catch (e) { this.emit('requestError', e); }
    }
  }

  handleMessage(ev) {
    if (!Buffer.isBuffer(ev.items[0])) throw new Error('message does not start with data');
    const dec = new Decoder(ev.items, { connection: this });
    switch (ev.msgId) {
      case MSG.ROOTPROXY_REPLY:
      case MSG.METHOD_REPLY:
      case MSG.METHODTYPE_REPLY:
      case MSG.RETAIN_REPLY: {
        const seq = Number(dec.scalar());
        const p = this.pending.get(seq);
        if (!p) { this.emit('stray', { msgId: ev.msgId, seq }); return; }
        this.pending.delete(seq);
        clearTimeout(p.timer);
        try { p.resolve(p.parse(dec, ev.msgId)); } catch (e) { p.reject(e); }
        return;
      }
      case MSG.ROOTPROXY_REQUEST: {
        const seq = Number(dec.scalar());
        const enc = this.newEncoder(seq);
        enc.object(this.rootObject ? { __vend: true, object: this.rootObject } : null);
        this.sendMessage(MSG.ROOTPROXY_REPLY, enc, { seq });
        return;
      }
      case MSG.METHOD_REQUEST: return this.serviceMethod(dec);
      case MSG.PROXY_RELEASE: {
        // [NSConnection _release_target:count:] — seq, unsigned count, count x unsigned target
        const seq = Number(dec.scalar());
        const count = Number(dec.scalar());
        const targets = [];
        for (let i = 0; i < count; i++) targets.push(Number(dec.scalar()));
        for (const t of targets) {
          // GNUstep keeps a per-target reference count; we just drop the vended object
          if (t !== 1 || this.role !== 'server') { const o = this.locals.get(t); this.locals.delete(t); if (o) this.localTargets.delete(o); }
        }
        this.emit('proxyRelease', { seq, targets });
        return;
      }
      case MSG.PROXY_RETAIN: {
        const seq = Number(dec.scalar());
        const target = Number(dec.scalar());
        const enc = this.newEncoder(seq);
        enc.typed('@', null); // nil == ok
        this.sendMessage(MSG.RETAIN_REPLY, enc, { seq, target });
        return;
      }
      case MSG.METHODTYPE_REQUEST: {
        const seq = Number(dec.scalar());
        const target = Number(dec.scalar());
        const sel = dec.sel();
        const enc = this.newEncoder(seq);
        enc.cstring(TYPES[sel?.name] ?? null);
        this.sendMessage(MSG.METHODTYPE_REPLY, enc, { seq, target, sel: sel?.name });
        return;
      }
      case MSG.CONNECTION_SHUTDOWN:
        this.emit('shutdown');
        this.close();
        return;
      default:
        this.emit('unknown', ev);
    }
  }

  /** Called by encoder for an object we vend; returns its target number. */
  vend(v) {
    const obj = v.__vend ? v.object : v;
    if (this.localTargets.has(obj)) return this.localTargets.get(obj);
    const t = this.nextTarget++;
    this.locals.set(t, obj); this.localTargets.set(obj, t);
    return t;
  }

  /** Service an incoming METHOD_REQUEST against a vended local object. */
  serviceMethod(dec) {
    const seq = Number(dec.scalar());
    let encodedTypes, sel, target;
    try {
      encodedTypes = dec.cstring();
      target = dec.object();
      sel = dec.sel();
      const parts = parseMethodTypes(encodedTypes);
      const args = [];
      for (const p of parts.slice(3)) args.push(dec.typed(p.type));
      const obj = target instanceof LocalRef ? target.object : null;
      const oneway = parts[0].qual.includes('V') && parts[0].type === 'v';
      this.emit('request', { seq, selector: sel?.name, types: encodedTypes, target, args });
      let result, err = null;
      try {
        const fn = obj && (obj[sel.name] ?? obj.methods?.[sel.name]);
        if (typeof fn !== 'function') throw new DOException('NSInvalidArgumentException', `${obj?.constructor?.name ?? 'object'} does not recognize selector ${sel?.name}`);
        result = fn.apply(obj, args);
      } catch (e) { err = e; }
      if (oneway) return;
      const enc = this.newEncoder(seq);
      if (err) {
        enc.bool(true);
        enc.object(exceptionObject(err));
      } else {
        enc.bool(false);
        const ret = parts[0];
        if (ret.type === 'v') enc.int(0);
        else enc.typed(ret.type, result);
      }
      this.sendMessage(MSG.METHOD_REPLY, enc, { seq, selector: sel?.name });
    } catch (e) {
      // one request that cannot be read is that request's failure, not the connection's;
      // without its types there is no knowing whether the sender waits for a reply
      this.emit('requestError', e);
    }
  }

  request(msgId, build, parse, label) {
    if (this.closed) return Promise.reject(new Error('connection closed'));
    const seq = this.seq++;
    const enc = this.newEncoder(seq);
    build(enc);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`timeout waiting for reply ${seq} (${label})`));
      }, this.timeoutMs);
      this.pending.set(seq, { resolve, reject, parse, timer, label });
      try { this.sendMessage(msgId, enc, { seq, label }); }
      catch (e) { clearTimeout(timer); this.pending.delete(seq); reject(e); }
    });
  }

  rootProxy() {
    return this.request(MSG.ROOTPROXY_REQUEST, () => {}, (dec) => dec.object(), 'rootproxy');
  }

  /**
   * Send selector to a remote proxy. types = ObjC method type string as the
   * protocol declares it; args in order after self/_cmd.
   */
  invoke(proxy, selector, args = [], types = TYPES[selector]) {
    if (!types) throw new Error(`no method types for ${selector}`);
    const parts = parseMethodTypes(types);
    const ret = parts[0];
    const oneway = ret.qual.includes('V') && ret.type === 'v';
    const build = (enc) => {
      // [NSInvocation(DistantCoding) encodeWithDistantCoder:passPointers:]
      enc.cstring(wireTypes(types));
      enc.object(proxy);
      enc.sel(selector, ''); // the selector goes with an empty type string
      parts.slice(3).forEach((p, i) => enc.typed(p.type, args[i]));
    };
    if (oneway) {
      const seq = this.seq++;
      const enc = this.newEncoder(seq);
      build(enc);
      this.sendMessage(MSG.METHOD_REQUEST, enc, { seq, selector, oneway: true });
      return Promise.resolve();
    }
    return this.request(MSG.METHOD_REQUEST, build, (dec) => {
      const isException = dec.bool();
      if (isException) {
        const exc = dec.object();
        if (exc instanceof Error) throw exc;
        throw new DOException('NSException', String(exc?.reason ?? exc));
      }
      if (ret.type === 'v') { if (dec.remaining) dec.scalar(); return undefined; }
      return dec.typed(ret.type);
    }, selector);
  }

  /** Tell the peer we no longer hold proxies for these targets (PROXY_RELEASE, no reply). */
  releaseProxies(targets) {
    const seq = this.seq++;
    const enc = this.newEncoder(seq);
    enc.uint(targets.length);
    for (const t of targets) enc.uint(t);
    this.sendMessage(MSG.PROXY_RELEASE, enc, { seq, targets });
  }

  onClose() {
    if (this.closed) return;
    this.closed = true;
    if (!this.sharesPending) {
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('connection closed')); }
      this.pending.clear();
    }
    this.emit('disconnect');
    this.emit('close');
  }

  close() {
    if (!this.closed) this.socket.destroy();
    this.onClose();
  }
}

function exceptionObject(err) {
  const name = err instanceof DOException ? err.exceptionName : 'NSGenericException';
  const reason = err instanceof DOException ? err.reason : String(err?.message ?? err);
  return { __exception: true, name, reason };
}

// Encoder support for exception objects
const _origObject = Encoder.prototype.object;
Encoder.prototype.object = function (v) {
  if (v && v.__exception) {
    if (!this.beginObject(v)) return;
    this.klass(WIRE.exception);
    this.object(v.name); this.object(v.reason); this.object(null);
    return;
  }
  return _origObject.call(this, v);
};

// ---------------------------------------------------------------- client API

/**
 * Connect to a DO server (e.g. an EM 9046 on TCP 9046).
 * Advertises a local listening port as the connection's receive port and
 * accepts inbound connections on it too (replies may arrive either way).
 */
export async function connect({ host, port = 9046, timeoutMs = 10000, listen = true, boolType = 'c', keepaliveMs = 0, log = null } = {}) {
  const client = new EventEmitter();
  const socket = net.connect({ host, port });
  await new Promise((res, rej) => {
    const t = setTimeout(() => { socket.destroy(); rej(new Error(`connect timeout ${host}:${port}`)); }, timeoutMs);
    socket.once('connect', () => { clearTimeout(t); res(); });
    socket.once('error', (e) => { clearTimeout(t); socket.destroy(); rej(e); });
  });
  // The receive port the connection advertises: on this connection's own
  // address only, and only the receiver itself may connect to it.
  let listener = null, advertisePort = 0;
  if (listen) {
    listener = net.createServer();
    try {
      await new Promise((res, rej) => { listener.once('error', rej); listener.listen(0, socket.localAddress, res); });
      listener.on('error', () => {});
      advertisePort = listener.address().port;
    } catch {
      listener = null; // without it replies still come back on the connection itself
    }
  }
  const conn = new DOConnection(socket, { role: 'client', advertisePort, timeoutMs, boolType, log });
  const inbound = [];
  if (listener) {
    listener.on('connection', (s) => {
      if (s.remoteAddress !== socket.remoteAddress) { s.destroy(); return; }
      // The peer opened a connection to our advertised port: it sends its
      // own GSP_PORT first and may deliver replies here.
      const c2 = new DOConnection(s, { role: 'server', timeoutMs, boolType, log });
      c2.sharesPending = true;
      c2.pending = conn.pending; c2.locals = conn.locals; c2.localTargets = conn.localTargets;
      c2.on('error', () => {});
      c2.on('request', (r) => conn.emit('request', r));
      c2.on('close', () => { const i = inbound.indexOf(c2); if (i >= 0) inbound.splice(i, 1); });
      inbound.push(c2);
      client.emit('inbound', c2);
    });
  }
  let root = null;
  const api = Object.assign(client, {
    connection: conn,
    async rootProxy() { root = await conn.rootProxy(); if (!(root instanceof RemoteRef)) throw new Error(`root proxy not a proxy: ${root}`); return root; },
    async root() { return root ?? api.rootProxy(); },
    async valueForKeyPath(path) { return conn.invoke(await api.root(), 'valueForKeyPath:', [path]); },
    async valueForKey(key) { return conn.invoke(await api.root(), 'valueForKey:', [key]); },
    async dictionaryWithValuesForKeyPaths(paths) { return conn.invoke(await api.root(), 'dictionaryWithValuesForKeyPaths:', [paths]); },
    async setValueForKeyPath(value, path) { return conn.invoke(await api.root(), 'setValue:forKeyPath:', [value, path]); },
    async setValuesForKeyPathsWithDictionary(dict) { return conn.invoke(await api.root(), 'setValuesForKeyPathsWithDictionary:', [dict]); },
    /**
     * KVO: vend `observer` (object with a proxyObserveValueForKeyPath:ofObject:change:context:
     * method or a callback fn(keyPath, change, context)) and register it.
     */
    async addObserver(keyPath, cb, { options = KVO.New | KVO.Initial, context = 0 } = {}) {
      const observer = typeof cb === 'function'
        ? { 'proxyObserveValueForKeyPath:ofObject:change:context:': (kp, obj, change, ctx) => cb(kp, change, ctx, obj) }
        : cb;
      await conn.invoke(await api.root(), 'proxyAddObserver:forKeyPath:options:context:', [{ __vend: true, object: observer }, keyPath, options, [context]]);
      return observer;
    },
    async removeObserver(observer, keyPath) {
      return conn.invoke(await api.root(), 'proxyRemoveObserver:forKeyPath:', [{ __vend: true, object: observer }, keyPath]);
    },
    invoke: (proxy, sel, args, types) => conn.invoke(proxy, sel, args, types),
    close() { conn.close(); for (const c of [...inbound]) c.close(); listener?.close(); },
  });
  let ka = null;
  if (keepaliveMs > 0) {
    // NSConnection _keepalive: — a ROOTPROXY_REQUEST ping; no reply in time => dead
    ka = setInterval(() => { conn.rootProxy().catch((e) => { client.emit('keepaliveFailed', e); conn.close(); }); }, keepaliveMs);
    ka.unref?.();
  }
  conn.on('disconnect', () => { clearInterval(ka); for (const c of [...inbound]) c.close(); listener?.close(); client.emit('disconnect'); });
  conn.on('error', (e) => { if (client.listenerCount('error')) client.emit('error', e); });
  conn.on('request', (r) => client.emit('request', r));
  // Proxy method dispatch on vended objects: allow both selector-keyed functions and plain names
  return api;
}

// ---------------------------------------------------------------- server API

/** Minimal DO server (used by fake-em9046.js). */
export class DOServer extends EventEmitter {
  constructor({ rootObject, version = DEFAULT_VERSION, boolType = 'c', log = null, timeoutMs = 10000 } = {}) {
    super();
    this.rootObject = rootObject;
    this.opts = { version, boolType, log, timeoutMs };
    this.connections = new Set();
    this.server = net.createServer((s) => this.accept(s));
  }
  listen(port = 0, host = '127.0.0.1') {
    return new Promise((res, rej) => {
      this.server.once('error', rej);
      this.server.listen(port, host, () => res(this.server.address().port));
    });
  }
  accept(socket) {
    const conn = new DOConnection(socket, { role: 'server', rootObject: this.rootObject, ...this.opts });
    this.connections.add(conn);
    conn.on('close', () => this.connections.delete(conn));
    conn.on('error', (e) => { if (this.listenerCount('error')) this.emit('error', e, conn); });
    conn.on('request', (r) => this.emit('request', r, conn));
    conn.on('port', (p) => this.emit('peerPort', p, conn));
    this.emit('connection', conn);
  }
  close() { for (const c of this.connections) c.close(); this.server.close(); }
}

export function hex(buf) { return Buffer.from(buf).toString('hex'); }
