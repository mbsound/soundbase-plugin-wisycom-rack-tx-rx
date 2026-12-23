// A stand-in Wisycom unit for tests and offline development: answers identify,
// open/close, version and parameter-table reads and writes over NETv21, from the
// same table the plugin uses. Values start at each parameter's default.
//
//   const unit = await startFakeUnit({ model: 'mrk980', name: 'MRK980' });
//   unit.port   // TCP data port to connect to
//   statusExt   // Buffer (or () => Buffer) answered to a status-extended request
//   systemConfig // Buffer (or () => Buffer) answered to the configuration request (group 0, command 15)
//   extra       // (req) => Buffer | { payload?, code? } | undefined: answers other commands first
//   strictAddressing  // (default false) when true, a receiver's own parameters are read at its bus address (1 + index)
//                     // or at the main one and written only at the main one (the index picks the receiver),
//                     // and the parameters the table marks `wdst` answer only at that address
//   enforceVersions   // (default false) parameters newer than `firmware` answer with an error
//   versionReply      // bytes answered to the application version request instead of the reply made from `firmware`
//   unit.log    // every request: { dst, group, cmd, payload }
//   unit.slots  // channel memory: 'group:channel' -> { flags, freqHz }
//   channelMemory     // opt-in strict channel-memory model: { slots: { 'g:c': { flags, freqHz } }, ignoreWrite, refuseWrite,
//                     // retuneOffsetHz, noRetune, groups: { g: { flags, name, descr, unreadable } }, noSelect }.
//                     // A whole-group read (command 2) takes [group] for an ordinary group (0..39) and answers 42 header
//                     // bytes [group, flags, 8 name bytes, 32 description bytes] and 4 bytes for each of the 60 channels
//                     // [flags, frequency in 250 Hz steps, 3 bytes, low byte first]. A slot write (command 0) takes
//                     // [group, channel, flags, frequency] (6 bytes) and is answered with the same 6 bytes; a slot read
//                     // (command 0, [group, channel]) is answered for the sync group only; anything else is refused.
//                     // How a receiver reacts to a selection is this stand-in's own behaviour, not a statement about
//                     // real units: selecting a slot (control group, command 8, [group, channel] to a receiver's
//                     // address) sets that receiver's group, channel and tuned frequency (offset by retuneOffsetHz,
//                     // or left alone with noRetune); the sync group is selected as [100, 0xFF] and leaves the channel.
//                     // Receivers may select the same slot.
//   unit.get('TunedFreq', 1)
//   await unit.close()

import net from 'node:net';
import dgram from 'node:dgram';
import * as slip from '../wire/slip.js';
import * as netv21 from '../wire/netv21.js';
import { address, encodeValue, decodeValue, loadTable, supportedBy } from '../datalist/datalist.js';

// channel memory of the receivers that tune from it: 40 ordinary groups of 60 channels, and the sync group
const MEMORY_GROUPS = 40;
const MEMORY_CHANNELS = 60;
const SYNC_GROUP = 100;

export async function startFakeUnit({ model, name, firmware = '1.0.0', host = '127.0.0.1', port = 0, seed = {}, statusExt = null, extra = null, systemConfig = null, openRefused = false, strictAddressing = false, enforceVersions = false, channelMemory = null, versionReply = null } = {}) {
  const table = loadTable(model);
  const byAddr = new Map(); // base address -> param
  for (const p of table.params) byAddr.set(address(p.d, p.id), p);
  const store = new Map(); // full address -> Buffer
  const sockets = new Set();
  const log = [];
  const slots = new Map(); // channel memory: 'group:channel' -> { flags, freqHz }
  if (channelMemory?.slots) {
    for (const [k, v] of Object.entries(channelMemory.slots)) slots.set(k, { flags: v.flags ?? 3, freqHz: v.freqHz ?? 0 });
  }
  const fw = (() => { const [major = 1, minor = 0, patch = 0] = String(firmware).split('.').map(Number); return { major, minor, patch, rc: 255 }; })();

  // String parameters take `size` bytes on the wire (the table's own figure); this does not use the driver's encoder.
  const strBytes = (p, v) => {
    const b = Buffer.alloc(p.size ?? p.len ?? String(v).length, 0);
    Buffer.from(String(v).slice(0, p.len ?? b.length), 'latin1').copy(b);
    return b;
  };
  const toBytes = (p, v) => (p.t === 'str' ? strBytes(p, v) : encodeValue(p, v));

  const initial = (p) => {
    if (p.t === 'str') return p.def !== undefined ? String(p.def) : `${p.k.split('.').pop()}`.slice(0, p.len ?? 12);
    if (p.t === 'bin') return Buffer.alloc(p.len ?? 4);
    if (p.def !== undefined) return p.def;
    if (p.enum) return p.enum[0][0];
    return p.min ?? 0;
  };
  for (const [key, v] of Object.entries(seed)) {
    const [k, i] = key.split('#');
    const p = table.params.find((x) => x.k === k);
    if (p) store.set(address(p.d, p.id, Number(i ?? 0)), toBytes(p, v));
  }
  const valueAt = (p, a) => store.get(a) ?? toBytes(p, initial(p));

  function reply(sock, req, payload = Buffer.alloc(0), code = 0) {
    // answers from the address it was asked at: this stand-in's own choice, which the plugin's connection relies on
    const m = netv21.build({ src: req.dst, dst: req.src, token: req.token, status: 0x40 | code, group: req.group, cmd: req.cmd, payload });
    sock.write(slip.encode(m));
  }

  function handle(sock, raw) {
    const req = netv21.parse(raw);
    if (!req) return;
    log.push({ dst: req.dst, group: req.group, cmd: req.cmd, payload: Buffer.from(req.payload) });
    const x = extra?.(req);
    if (x !== undefined && x !== null) {
      return Buffer.isBuffer(x) ? reply(sock, req, x) : reply(sock, req, x.payload ?? Buffer.alloc(0), x.code ?? 0);
    }
    if (req.group === netv21.GROUP.SYSTEM) {
      if (req.cmd === netv21.SYSTEM.ID) {
        const p = Buffer.alloc(10, 0);
        Buffer.from(name.slice(0, 7), 'latin1').copy(p);
        p[7] = 0; p[8] = 1; p[9] = 1;
        return reply(sock, req, p);
      }
      if (req.cmd === netv21.SYSTEM.APP_VERSION) {
        // [rc, minor, major, 0], or for the MATF [rc, patch, minor, major, flags]; rc 255 = release
        if (versionReply) return reply(sock, req, Buffer.from(versionReply));
        const [maj = 1, min = 0, pat = 0] = String(firmware).split('.').map(Number);
        return reply(sock, req, Buffer.from(model === 'matf' ? [0xff, pat, min, maj, 2] : [0xff, min, maj, 0]));
      }
      if (req.cmd === netv21.SYSTEM.OPEN) {
        log.push({ open: req.payload.toString('latin1') });
        return reply(sock, req, Buffer.from([openRefused ? 1 : 0]));
      }
      if (req.cmd === netv21.SYSTEM.CLOSE) return reply(sock, req);
      if (req.cmd === netv21.SYSTEM.CONFIG && systemConfig) return reply(sock, req, typeof systemConfig === 'function' ? systemConfig() : systemConfig);
      if (req.cmd === netv21.SYSTEM.STATUS_EXT && statusExt) {
        return reply(sock, req, typeof statusExt === 'function' ? statusExt() : statusExt);
      }
      return reply(sock, req, Buffer.alloc(0), 6);
    }
    if (req.group === netv21.GROUP.CONTROL) {
      if (req.cmd === 3) return reply(sock, req); // save all
      if (channelMemory && req.cmd === 8) {
        const r = req.dst - 1;
        if (req.payload.length !== 2 || r < 0 || r >= table.channels) return reply(sock, req, Buffer.alloc(0), 14);
        const [g, c] = req.payload;
        if (channelMemory.noSelect) return reply(sock, req);
        const set = (key, v) => { const q = table.params.find((x) => x.k === key); if (q) store.set(address(q.d, q.id, r), toBytes(q, v)); };
        // the sync group is selected with no channel (0xFF): the channel the receiver reports is left as it was
        set('Group', g);
        if (g !== SYNC_GROUP || c !== 0xff) set('Channel', c);
        const slot = slots.get(`${g}:${c}`);
        if (slot?.freqHz && !channelMemory.noRetune) set('TunedFreq', slot.freqHz + (channelMemory.retuneOffsetHz ?? 0));
        return reply(sock, req);
      }
      if (req.cmd === 8 && req.payload.length === 2 && req.dst >= 1) {
        // select a channel-memory slot on receiver dst - 1: group, channel and the slot's frequency follow
        const [g, c] = req.payload;
        const r = req.dst - 1;
        const set = (key, v) => { const q = table.params.find((x) => x.k === key); if (q) store.set(address(q.d, q.id, r), toBytes(q, v)); };
        set('Group', g);
        if (g !== SYNC_GROUP || c !== 0xff) set('Channel', c);
        const slot = slots.get(`${g}:${c}`);
        if (slot?.freqHz) set('TunedFreq', slot.freqHz);
        return reply(sock, req);
      }
      return reply(sock, req, Buffer.alloc(0), 6);
    }
    if (req.group === netv21.GROUP.CHANNEL_MEMORY && req.cmd === 2 && req.dst === 0 && req.payload.length === 1) {
      // a whole ordinary group: [group, flags (bit 0 visible, bit 1 editable), 8 name bytes, 32 description bytes],
      // then for each of the 60 channels [flags, frequency in 250 Hz steps as 3 bytes, low byte first]
      const g = req.payload[0];
      const header = channelMemory?.groups?.[g] ?? {};
      if (g >= MEMORY_GROUPS || header.unreadable) return reply(sock, req, Buffer.alloc(0), 14);
      const b = Buffer.alloc(42 + MEMORY_CHANNELS * 4, 0);
      b[0] = g; b[1] = (header.flags ?? 3) & 0xff;
      Buffer.from(String(header.name ?? `GROUP ${g}`).slice(0, 8), 'latin1').copy(b, 2);
      Buffer.from(String(header.descr ?? '').slice(0, 32), 'latin1').copy(b, 10);
      for (let c = 0; c < MEMORY_CHANNELS; c++) {
        const sl = slots.get(`${g}:${c}`) ?? { flags: 3, freqHz: 0 };
        const u = Math.round(sl.freqHz / 250), at = 42 + c * 4;
        b[at] = sl.flags & 0xff; b[at + 1] = u & 0xff; b[at + 2] = (u >> 8) & 0xff; b[at + 3] = (u >> 16) & 0xff;
      }
      return reply(sock, req, b);
    }
    if (channelMemory && req.group === netv21.GROUP.CHANNEL_MEMORY) {
      if (req.cmd !== 0 || req.dst !== 0) return reply(sock, req, Buffer.alloc(0), 6);
      const key = `${req.payload[0]}:${req.payload[1]}`;
      if (req.payload.length === 2) {
        // one slot on its own is answered for the sync group only: ordinary groups are read whole
        if (req.payload[0] !== SYNC_GROUP) return reply(sock, req, Buffer.alloc(0), 14);
        const sl = slots.get(key) ?? { flags: 3, freqHz: 0 };
        const u = sl.freqHz / 250;
        return reply(sock, req, Buffer.from([req.payload[0], req.payload[1], sl.flags & 3, u & 0xff, (u >> 8) & 0xff, (u >> 16) & 0xff]));
      }
      if (req.payload.length === 6) {
        if (channelMemory.refuseWrite) return reply(sock, req, Buffer.alloc(0), 14);
        if (!channelMemory.ignoreWrite) {
          const [g, c, flags, a, b, d] = req.payload;
          slots.set(`${g}:${c}`, { flags: flags & 3, freqHz: (a | (b << 8) | (d << 16)) * 250 });
        }
        return reply(sock, req, req.payload);
      }
      return reply(sock, req, Buffer.alloc(0), 14);
    }
    if (req.group === netv21.GROUP.CHANNEL_MEMORY && req.cmd === 0 && req.dst === 0) {
      if (req.payload.length === 2 && req.payload[0] === SYNC_GROUP) {
        const sl = slots.get(`${req.payload[0]}:${req.payload[1]}`) ?? { flags: 3, freqHz: 0 };
        const u = Math.round(sl.freqHz / 250);
        return reply(sock, req, Buffer.from([req.payload[0], req.payload[1], sl.flags, u & 0xff, (u >> 8) & 0xff, (u >> 16) & 0xff]));
      }
      if (req.payload.length === 6) {
        const [g, c, flags, a, b, d] = req.payload;
        slots.set(`${g}:${c}`, { flags, freqHz: (a | (b << 8) | (d << 16)) * 250 });
        return reply(sock, req, req.payload);
      }
      return reply(sock, req, Buffer.alloc(0), 6);
    }
    if (req.group === netv21.GROUP.DATA_LIST && req.cmd === netv21.DATA_LIST.DATA && req.payload.length >= 4) {
      const a = req.payload.readUInt32LE(0);
      const p = byAddr.get((a & 0xffff0000) >>> 0);
      if (!p) return reply(sock, req, Buffer.alloc(0), 8);
      if (strictAddressing) {
        const index = a & 0xffff;
        const own = p.rx && index < table.channels && (p.n ?? 0) === table.channels ? 1 + index : 0;
        const ok = p.wdst !== undefined ? req.dst === p.wdst : req.payload.length > 4 ? req.dst === 0 : req.dst === 0 || req.dst === own;
        if (!ok) return reply(sock, req, Buffer.alloc(0), 8);
      }
      if (enforceVersions && !supportedBy(p, fw)) return reply(sock, req, Buffer.alloc(0), 8);
      if (req.payload.length > 4) {
        if (p.a === 'r') return reply(sock, req, Buffer.alloc(0), 14);
        // a string is stored only at its exact wire size
        if (p.t === 'str' && req.payload.length - 4 !== (p.size ?? p.len)) return reply(sock, req, Buffer.alloc(0), 14);
        store.set(a, Buffer.from(req.payload.subarray(4)));
      } else if (p.a === 'w') return reply(sock, req, Buffer.alloc(0), 14);
      return reply(sock, req, Buffer.concat([req.payload.subarray(0, 4), valueAt(p, a)]));
    }
    return reply(sock, req, Buffer.alloc(0), 6);
  }

  const server = net.createServer((sock) => {
    sockets.add(sock);
    const dec = new slip.Decoder((m) => handle(sock, m));
    sock.on('data', (d) => dec.push(d));
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
  });
  await new Promise((r, j) => { server.once('error', j); server.listen(port, host, r); });

  return {
    port: server.address().port,
    host,
    log,
    slots,
    connections: () => sockets.size,
    get(key, index = 0) {
      const p = table.params.find((x) => x.k === key);
      return p ? decodeValue(p, valueAt(p, address(p.d, p.id, index))) : undefined;
    },
    set(key, value, index = 0) {
      const p = table.params.find((x) => x.k === key);
      store.set(address(p.d, p.id, index), toBytes(p, value));
    },
    dropConnections() {
      for (const s of sockets) s.destroy();
    },
    close: () => new Promise((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    }),
  };
}

/**
 * Answers Tibbo echo and status on a UDP port, the way an Ethernet module does. In the status reply only the
 * first field (the address that holds the data connection) is read by the plugin; the rest is filler.
 */
export async function startFakeEthernetModule({ dataPort, peerIp = '0.0.0.0', connected = false, deviceName = 'Unit', host = '127.0.0.1' } = {}) {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (buf, rinfo) => {
    const c = buf.toString('latin1');
    let text = null;
    if (c.startsWith('X')) text = `A0.36.119.1.2.3/${dataPort}/NT*I${connected ? 'C' : '_'}/**/Owner/${deviceName}`;
    if (c.startsWith('U')) text = `A${peerIp}/${connected ? 50000 : 0}/0/8192/0/3/8192/5/OFR*8/R*TS`;
    if (text) sock.send(Buffer.from(text, 'latin1'), rinfo.port, rinfo.address);
  });
  await new Promise((r) => sock.bind(0, host, r));
  return { port: sock.address().port, close: () => new Promise((r) => sock.close(r)) };
}

/**
 * A receiver status block (14 bytes) as MRK980 / MCR54 units send it. `main` / `aux`: the outputs that are on;
 * `pll`: locked; `subcarrier`: the subcarrier indication (0..5); `scan`: 'data' makes it a scan sample (10 bytes),
 * 'running' one taken while the scan runs.
 */
export function receiverStatusBlock({ rssiA = 60, rssiB = 55, marginA = 40, marginB = 25, rfA = true, rfB = false, audio = 24250, audioPeak = 26000, battery = null, main = true, aux = false, pll = true, subcarrier = 0, scan = null } = {}) {
  const b = Buffer.alloc(14);
  b[0] = (pll ? 0x04 : 0) | 0x80 | (scan ? 0x20 : 0) | (scan === 'running' ? 0x10 : 0);
  b.writeInt8(rssiA, 2); b.writeInt8(rssiB, 3);
  b[4] = marginA; b[5] = marginB;
  if (scan) return b.subarray(0, 10);
  b[6] = (rfA ? 1 : 0) | (rfB ? 2 : 0) | (main ? 0x04 : 0) | (aux ? 0x08 : 0);
  b[7] = (battery === null ? 0 : 1) | ((subcarrier & 7) << 1);
  b.writeUInt16LE(audio, 8); b.writeUInt16LE(audioPeak, 10);
  b[12] = battery === null ? 0 : 3; b[13] = battery ?? 0;
  return b;
}
