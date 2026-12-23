// The parameter-table ("data list") protocol of the newer Wisycom units.
//
// Every parameter has a 32-bit address: domain << 28 | id << 16 | index, where
// index picks the element of an array parameter (usually the receiver or
// channel). Reads and writes are NETv21 group 0x40, command 0x01:
//
//   read   payload = address (u32)
//   write  payload = address (u32) + value
//   reply  payload = address (u32) + value
//
// Values are in the unit's byte order (little-endian on every unit with a
// table). Numbers on the wire are raw counts: value = raw * res.

import { readFileSync } from 'node:fs';
import { GROUP, DATA_LIST } from '../wire/netv21.js';

const CONTROL = { SAVE_ALL: 0x03 };

const SIZES = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4, u64: 8, i64: 8 };

export function address(domain, id, index = 0) {
  return (((domain & 0xf) << 28) | ((id & 0xfff) << 16) | (index & 0xffff)) >>> 0;
}

export function splitAddress(a) {
  return { domain: a >>> 28, id: (a >>> 16) & 0xfff, index: a & 0xffff };
}

/** Raw bytes of a value for parameter p. */
export function encodeValue(p, value, le = true) {
  if (p.t === 'str') {
    const s = String(value ?? '');
    const chars = p.len ?? s.length;
    // a string takes `size` bytes on the wire: its characters, plus a zero byte
    // where the parameter ends with one (tables carry the size ready-made)
    const b = Buffer.alloc(p.size ?? chars, 0);
    // ASCII on the wire: any other character goes out as '?'
    Buffer.from(s.slice(0, chars).replace(/[^\x00-\x7f]/g, '?'), 'latin1').copy(b);
    return b;
  }
  if (p.t === 'bin') return Buffer.from(value);
  const n = SIZES[p.t];
  if (!n) throw new TypeError(`unsupported type ${p.t}`);
  const b = Buffer.alloc(n);
  let raw = typeof value === 'boolean' ? (value ? 1 : 0) : Number(value);
  if (p.t !== 'f32' && p.res) raw = Math.round(raw / p.res);
  const w = {
    u8: () => b.writeUInt8(clampInt(raw, 0, 0xff)),
    i8: () => b.writeInt8(clampInt(raw, -0x80, 0x7f)),
    u16: () => (le ? b.writeUInt16LE(clampInt(raw, 0, 0xffff)) : b.writeUInt16BE(clampInt(raw, 0, 0xffff))),
    i16: () => (le ? b.writeInt16LE(clampInt(raw, -0x8000, 0x7fff)) : b.writeInt16BE(clampInt(raw, -0x8000, 0x7fff))),
    u32: () => (le ? b.writeUInt32LE(clampInt(raw, 0, 0xffffffff)) : b.writeUInt32BE(clampInt(raw, 0, 0xffffffff))),
    i32: () => (le ? b.writeInt32LE(clampInt(raw, -0x80000000, 0x7fffffff)) : b.writeInt32BE(clampInt(raw, -0x80000000, 0x7fffffff))),
    f32: () => (le ? b.writeFloatLE(raw) : b.writeFloatBE(raw)),
    u64: () => (le ? b.writeBigUInt64LE(BigInt(Math.max(0, Math.round(raw)))) : b.writeBigUInt64BE(BigInt(Math.max(0, Math.round(raw))))),
    i64: () => (le ? b.writeBigInt64LE(BigInt(Math.round(raw))) : b.writeBigInt64BE(BigInt(Math.round(raw)))),
  }[p.t];
  w();
  return b;
}

/** Engineering value of a parameter from its raw bytes. */
export function decodeValue(p, b, le = true) {
  if (p.t === 'str') {
    const end = b.indexOf(0);
    return b.subarray(0, end < 0 ? b.length : end).toString('latin1').trim();
  }
  if (p.t === 'bin') return Buffer.from(b).toString('hex');
  const n = SIZES[p.t];
  if (!n || b.length < n) return null;
  const r = {
    u8: () => b.readUInt8(0),
    i8: () => b.readInt8(0),
    u16: () => (le ? b.readUInt16LE(0) : b.readUInt16BE(0)),
    i16: () => (le ? b.readInt16LE(0) : b.readInt16BE(0)),
    u32: () => (le ? b.readUInt32LE(0) : b.readUInt32BE(0)),
    i32: () => (le ? b.readInt32LE(0) : b.readInt32BE(0)),
    f32: () => (le ? b.readFloatLE(0) : b.readFloatBE(0)),
    u64: () => Number(le ? b.readBigUInt64LE(0) : b.readBigUInt64BE(0)),
    i64: () => Number(le ? b.readBigInt64LE(0) : b.readBigInt64BE(0)),
  }[p.t]();
  if (p.bool) return r !== 0;
  if (p.t === 'f32') return Math.round(r * 1000) / 1000;
  return p.res ? Math.round(r * p.res * 1e6) / 1e6 : r;
}

function clampInt(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

/** Snaps a requested value to what the parameter accepts (clamp, do not reject). */
export function clampValue(p, value) {
  if (p.t === 'str') return String(value ?? '').slice(0, p.len ?? 64).trim();
  if (p.bool) return !!value && value !== 'false' && value !== 0;
  let v = Number(value);
  if (!Number.isFinite(v)) v = p.def ?? p.min ?? 0;
  if (p.enum) {
    const vals = p.enum.map((e) => e[0]);
    return vals.includes(v) ? v : vals.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a), vals[0]);
  }
  if (p.min !== undefined) v = Math.max(p.min, v);
  if (p.max !== undefined) v = Math.min(p.max, v);
  if (p.step) v = (p.min ?? 0) + Math.round((v - (p.min ?? 0)) / p.step) * p.step;
  return v;
}

/** Parses a version tag such as 'v1.4.0-rc1', '2.4-rc6' or '1.9' to a comparable array; null when unreadable. */
export function parseVersionTag(tag) {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-rc(\d+))?/i.exec(String(tag ?? '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0), m[4] === undefined ? 255 : Number(m[4])];
}

/** True when a unit running `firmware` ({ major, minor, patch, rc }) has the parameter; versioned parameters require known firmware. */
export function supportedBy(p, firmware) {
  const need = parseVersionTag(p.ver);
  if (!need) return true;
  if (!firmware) return false;
  const have = [firmware.major, firmware.minor, firmware.patch ?? 0, firmware.rc ?? 255];
  for (let i = 0; i < 4; i++) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

const tableCache = new Map();

/** A model's parameter table: { model, channels, params: [...] }. */
export function loadTable(name) {
  if (!tableCache.has(name)) {
    const t = JSON.parse(readFileSync(new URL(`./tables/${name}.json`, import.meta.url), 'utf8'));
    for (const p of t.params) p.addr = address(p.d, p.id);
    tableCache.set(name, t);
  }
  return tableCache.get(name);
}

/** Reads and writes a table's parameters over a Link. */
export class DataListClient {
  constructor(link, { dst = 0, littleEndian = true } = {}) {
    this.link = link;
    this.dst = dst;
    this.le = littleEndian;
  }

  #addrBytes(a) {
    const b = Buffer.alloc(4);
    if (this.le) b.writeUInt32LE(a); else b.writeUInt32BE(a);
    return b;
  }

  /** `dst` overrides the client's bus address for this one call. */
  async read(p, index = 0, { dst = this.dst } = {}) {
    const a = address(p.d, p.id, index);
    const reply = await this.link.netv21(dst, GROUP.DATA_LIST, DATA_LIST.DATA, this.#addrBytes(a));
    if (!reply.subarray(0, 4).equals(this.#addrBytes(a))) throw new Error(`unexpected parameter in reply to ${p.k}`);
    const data = reply.subarray(4);
    const size = SIZES[p.t];
    if (!data.length || (size && data.length < size)) throw new Error(`invalid value length for ${p.k}`);
    return decodeValue(p, data, this.le);
  }

  async write(p, value, index = 0, { dst = this.dst } = {}) {
    const a = address(p.d, p.id, index);
    const payload = Buffer.concat([this.#addrBytes(a), encodeValue(p, value, this.le)]);
    const reply = await this.link.netv21(dst, GROUP.DATA_LIST, DATA_LIST.DATA, payload);
    if (reply.length && !reply.subarray(0, 4).equals(payload.subarray(0, 4))) {
      throw new Error(`unexpected parameter in write reply to ${p.k}`);
    }
  }

  /** Stores the unit's settings (save all): control group, command 3, to the main address. */
  async saveAll() {
    await this.link.netv21(0, GROUP.CONTROL, CONTROL.SAVE_ALL, null);
  }
}
