// A stand-in MRK950 / MRK960 link for tests and offline development: one TCP
// port answering NETv2 for one or more receiver units, the way an Ethernet unit
// with others chained behind it over USB does. Each unit answers from its base
// address (secondary processor), base + 1 (main processor and receiver 1) and
// base + 2 (receiver 2).
//
//   const fake = await startMrk9x0Fake({ units: [{ model: 'mrk960' }, { model: 'mrk950', base: 5 }] });
//   fake.port                    TCP data port
//   fake.unit(0).rx[1].name      a unit's state, readable and writable
//   fake.unit(0).rx[0].status    6-byte receiver status Buffer (see codec.js), or a function returning one
//   fake.unit(0).rx[0].events    event codes waiting to be read (the status says so; reading empties them)
//   fake.unit(0).rx[0].errors    error codes the receiver reports (the status says so while there are any)
//   await fake.close()
//
// Stand-in behaviour that is this file's own choice, not a record of what a real unit does: the second
// byte of the bus listing (a count here; only 0xFF, "not enumerated", has a known meaning) and that it
// lists all three addresses of every unit; what the main processor and receiver 2 answer to WHO and ID
// ('MRK9FS'); that OPEN is accepted whatever it carries; that reading the events empties them while
// reading the errors does not; that a booster's switch follows its activation at once; and the response
// codes for a value out of range (4, 6, 8).

import net from 'node:net';
import * as slip from '../wire/slip.js';
import * as netv2 from '../wire/netv2.js';
import { CMD, NET_SUB, NR_SUB, AUDIO_SUB, BATTERY_SUB, encodeFreq } from '../netv2/mrk9x0/codec.js';

const MODEL_NAME = { mrk950: 'MRK950', mrk960: 'MRK960' };

/** A 6-byte receiver status block. rssi values are dBuV (converted to the raw count). */
export function rxStatusBlock({ pll = true, rssiA = 40, rssiB = 30, dev = 60, diversity = 1, line = true, com = false, gpi = false,
  tsqReceived = false, battery = null, batteryOk = true, scan = false, locked = false } = {}) {
  const raw = (dbuv) => Math.max(0, Math.min(255, Math.round((dbuv + 10) * 3.1875)));
  const b = Buffer.alloc(6);
  b[0] = (pll ? 0x04 : 0) | (locked ? 0x08 : 0) | (scan ? 0x80 : 0);
  b[1] = raw(rssiA);
  b[2] = raw(rssiB);
  b[3] = dev;
  b[4] = (diversity & 3) | (line ? 0x04 : 0) | (com ? 0x08 : 0) | (gpi ? 0x10 : 0) | (tsqReceived ? 0x80 : 0);
  b[5] = battery === null ? 0 : 0x01 | (batteryOk ? 0x02 : 0) | ((battery & 7) << 4);
  return b;
}

/** A receiver's status as it stands now, with the events / errors pending bits. */
function statusOf(r) {
  const b = Buffer.from(typeof r.status === 'function' ? r.status() : r.status);
  if (r.events?.length) b[0] |= 0x01;
  if (r.errors?.length) b[0] |= 0x02;
  return b;
}

function configPayload({ hwType = 2, out = 0x0011, sig = 1, minMHz = 470, maxMHz = 790, stepHz = 25000, groups = 16, channels = 64 } = {}) {
  const b = Buffer.alloc(12);
  b[0] = hwType;
  b.writeUInt16LE(out, 1); // the outputs word has its low byte first, unlike the fields after it
  b[3] = sig;
  b.writeUInt16BE(minMHz, 4);
  b.writeUInt16BE(maxMHz, 6);
  b.writeUInt16BE(stepHz, 8);
  b[10] = groups;
  b[11] = channels;
  return b;
}

const versionPayload = (text) => {
  const [a, b, c, l = 'A'] = text.split('.');
  return Buffer.from([48 + Number(a), 48 + Number(b), 48 + Number(c), 0, 0, l.charCodeAt(0)]);
};

// Firmware revisions run a..z and then A..Z: 1.1.0.v is older than 1.1.0.C.
const fwOrder = (text) => {
  const [a, b, c, l = 'A'] = text.split('.');
  const code = l.charCodeAt(0);
  return [Number(a), Number(b), Number(c), code >= 65 && code <= 90 ? code + 100 : code];
};
const fwAtLeast = (have, want) => {
  const h = fwOrder(have), w = fwOrder(want);
  for (let i = 0; i < 4; i++) if (h[i] !== w[i]) return h[i] > w[i];
  return true;
};
// what an MRK960's firmware adds: tone squelch delay from 1.1.0.v; output gain,
// transmitter battery monitor and word clock from 1.1.0.H
const has = (u, feature) => u.model === 'mrk960'
  && fwAtLeast(u.fsVersion, feature === 'tsqDelay' ? '1.1.0.v' : '1.1.0.H');

function makeUnit(o, i) {
  const model = o.model ?? 'mrk960';
  const base = o.base ?? 1 + i * 4;
  const rx = [0, 1].map((r) => ({
    name: `RX ${r + 1}`, freqHz: 606_000_000 + r * 1_000_000, group: 1, channel: r + 1, squelch: 10,
    tsq: [0, 0x11, 0x00], tsqDelay: 500, nr: 27, output: [1, 0], outGain: [0, -3], freqDiv: false, offTimeout: 12,
    lock: false, detector: 0, display: model === 'mrk960' ? [30, 8] : [5, 4], txBattery: true,
    status: rxStatusBlock(), events: [], errors: [], ...(o.rx?.[r] ?? {}),
  }));
  return {
    model, base, name: o.name ?? 'UNIT', abias: o.abias ?? 0x0c | 0xc0, tempSi: o.tempSi ?? [31, 0x01],
    temperature: o.temperature ?? 38, wordClock: o.wordClock ?? 2,
    config: configPayload(o.config), fsVersion: o.fsVersion ?? (model === 'mrk960' ? '1.1.0.H' : '2.0.3.B'),
    siVersion: o.siVersion ?? '1.0.4.A', enabledNr: o.enabledNr ?? [1, 27, 34, 35, 38],
    unsupported: new Set(o.unsupported ?? []), opened: 0, rx,
  };
}

export async function startMrk9x0Fake({ units = [{}], host = '127.0.0.1', port = 0, listAddresses = true } = {}) {
  const state = units.map(makeUnit);
  const sockets = new Set();
  const log = [];

  const where = (addr) => {
    for (const u of state) {
      if (addr === u.base) return { u, role: 'si' };
      if (addr === u.base + 1) return { u, role: 'fs', rx: 0 };
      if (addr === u.base + 2) return { u, role: 'rx', rx: 1 };
    }
    return null;
  };

  function send(sock, req, payload = Buffer.alloc(0), code = 0, src = req.dst) {
    const m = netv2.build({ src, dst: req.src, token: req.token, status: 0x40 | code, cmd: req.cmd, payload });
    sock.write(slip.encode(m));
  }

  function handle(sock, raw) {
    const req = netv2.parse(raw);
    if (!req) return;
    const p = Buffer.from(req.payload);
    log.push({ dst: req.dst, cmd: req.cmd, payload: p });
    const ok = (payload) => send(sock, req, payload);
    const fail = (code) => send(sock, req, Buffer.alloc(0), code);

    if (req.dst === netv2.BROADCAST) {
      if (req.cmd === CMD.NET && p[0] === NET_SUB.QUERY) {
        if (!listAddresses) return send(sock, req, Buffer.from([NET_SUB.QUERY, 0xff]), 0, state[0]?.base ?? 1);
        const addrs = state.flatMap((u) => [u.base, u.base + 1, u.base + 2]);
        return send(sock, req, Buffer.from([NET_SUB.QUERY, addrs.length, ...addrs]), 0, state[0]?.base ?? 1);
      }
      return fail(6);
    }
    const w = where(req.dst);
    if (!w) return; // nothing at that address: no answer
    const { u, role } = w;
    if (u.unsupported.has(req.cmd)) return fail(6);
    const r = w.rx !== undefined ? u.rx[w.rx] : null;

    // commands every processor answers
    switch (req.cmd) {
      case CMD.OPEN: u.opened++; return ok();
      case 0x01: return ok();
      case CMD.WHO: return ok(Buffer.from([1, 0]));
      case CMD.ID: {
        const b = Buffer.alloc(10);
        Buffer.from(MODEL_NAME[u.model], 'latin1').copy(b);
        b[8] = 1; b[9] = 1;
        return role === 'si' ? ok(b) : ok(Buffer.from('MRK9FS\0\0\0\0', 'latin1'));
      }
      case CMD.APP_VERSION: return ok(versionPayload(role === 'si' ? u.siVersion : u.fsVersion));
      default: break;
    }

    if (role === 'si') {
      switch (req.cmd) {
        case CMD.NAME:
          if (p.length) u.name = p.toString('latin1').slice(0, 8);
          return ok(Buffer.from(u.name.padEnd(8, ' '), 'latin1'));
        case CMD.ABIAS:
          // a write activates each booster (0x2 of its nibble); here the booster's switch (0x1) follows at once
          if (p.length) u.abias = (u.abias & 0xcc) | (p[0] & 1 ? 0x03 : 0) | (p[0] & 2 ? 0x30 : 0);
          return ok(Buffer.from([u.abias]));
        case CMD.TEMP_SI: return ok(Buffer.from(u.tempSi));
        default: return fail(6);
      }
    }

    // main processor (shares its address with receiver 1)
    if (role === 'fs') {
      switch (req.cmd) {
        case CMD.CONFIG: return ok(u.config);
        case CMD.TEMPERATURE: return ok(Buffer.from([u.temperature & 0xff]));
        case CMD.STATUS_EXT: return ok(Buffer.concat([Buffer.from([0]), statusOf(u.rx[0]), Buffer.from([1]), statusOf(u.rx[1])]));
        case CMD.NR:
          if (p[0] === NR_SUB.ENABLED) {
            const bm = Buffer.alloc(32);
            for (const c of u.enabledNr) bm[c >> 3] |= 1 << (c & 7);
            return ok(Buffer.concat([Buffer.from([0]), bm]));
          }
          break;
        case CMD.AUDIO:
          if (p[0] === AUDIO_SUB.WORD_CLOCK) return has(u, 'wordClock') ? ok(Buffer.from([2, u.wordClock])) : fail(6);
          break;
        default: break;
      }
    }

    // receiver commands
    switch (req.cmd) {
      case CMD.STATUS: return ok(statusOf(r));
      case CMD.EVENTS: {
        const codes = Buffer.from(r.events ?? []);
        r.events = [];
        return ok(codes);
      }
      case CMD.ERRORS: return ok(Buffer.from(r.errors ?? []));
      case CMD.NAME:
        if (p.length) r.name = p.toString('latin1').slice(0, 12);
        return ok(Buffer.from(r.name.padEnd(12, ' '), 'latin1'));
      case CMD.TUNE_FREQUENCY:
        if (p.length) r.freqHz = ((p[0] << 16) | (p[1] << 8) | p[2]) * 250;
        return ok(encodeFreq(r.freqHz));
      case CMD.TUNE_CHANNEL:
        if (p.length >= 2) { r.group = p[0]; r.channel = p[1]; }
        return ok(Buffer.concat([Buffer.from([r.group, r.channel]), encodeFreq(r.freqHz)]));
      case CMD.SQUELCH:
        if (p.length) { if (p[0] >= 49) return fail(8); r.squelch = p[0]; }
        return ok(Buffer.from([r.squelch]));
      case CMD.TSQ:
        if (p.length) { if (p.length !== 3 || p[0] > 2) return fail(8); r.tsq = [...p]; }
        return ok(Buffer.from(r.tsq));
      case CMD.OUTPUT:
        if (p.length) { if (p[0] > 2) return fail(8); r.output = [p[0], p[1] & 3]; }
        return ok(Buffer.from(r.output));
      case CMD.LOCK:
        if (p.length) r.lock = p[0] !== 0;
        return ok(Buffer.from([r.lock ? 1 : 0]));
      case CMD.RSSI_DETECTOR:
        if (p.length) { if (p[0] > 2) return fail(8); r.detector = p[0]; } // only Normal, Min and Max are ever set
        return ok(Buffer.from([r.detector]));
      case CMD.DISPLAY:
        if (p.length) { if (p.length !== 2) return fail(4); r.display = [p[0], p[1]]; }
        return ok(Buffer.from(r.display));
      case CMD.FREQ_DIVERSITY:
        if (u.model !== 'mrk960') return fail(6);
        if (p.length) r.freqDiv = p[0] !== 0;
        return ok(Buffer.from([r.freqDiv ? 1 : 0]));
      case CMD.DISPLAY_OFF_TIMEOUT:
        if (u.model !== 'mrk960') return fail(6);
        if (p.length) { if (p[0] > 48) return fail(8); r.offTimeout = p[0]; }
        return ok(Buffer.from([r.offTimeout]));
      case CMD.NR:
        if (p[0] !== NR_SUB.SELECTED) return fail(8);
        if (p.length >= 2) { if (!u.enabledNr.includes(p[1])) return fail(8); r.nr = p[1]; }
        return ok(Buffer.from([NR_SUB.SELECTED, r.nr]));
      case CMD.BATTERY:
        if (!has(u, 'txBattery') || p[0] !== BATTERY_SUB.TX_DECODE) return fail(6);
        if (p.length >= 2) r.txBattery = p[1] !== 0;
        return ok(Buffer.from([BATTERY_SUB.TX_DECODE, r.txBattery ? 1 : 0]));
      case CMD.AUDIO:
        if (u.model !== 'mrk960') return fail(6);
        if (p[0] === AUDIO_SUB.OUT_GAIN) {
          if (!has(u, 'outGain')) return fail(6);
          const mode = p[2] ?? 0;
          if (mode > 1) return fail(8);
          if (p.length >= 4) { const g = p.readInt8(3); if (g < -24 || g > 24) return fail(8); r.outGain[mode] = g; }
          const b = Buffer.from([0, p[1] ?? 0, mode, r.outGain[mode] & 0xff]);
          return ok(b);
        }
        if (p[0] === AUDIO_SUB.TSQ_DELAY) {
          if (!has(u, 'tsqDelay')) return fail(6);
          if (p.length >= 3) r.tsqDelay = p.readUInt16BE(1);
          const b = Buffer.alloc(3); b[0] = 1; b.writeUInt16BE(r.tsqDelay, 1);
          return ok(b);
        }
        return fail(8);
      default: return fail(6);
    }
  }

  const server = net.createServer((sock) => {
    sockets.add(sock);
    const dec = new slip.Decoder((m) => handle(sock, m));
    sock.on('data', (d) => dec.push(d));
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(port, host, res); });

  return {
    port: server.address().port,
    host,
    log,
    unit: (i) => state[i],
    close: () => new Promise((res) => {
      for (const s of sockets) s.destroy();
      server.close(() => res());
    }),
  };
}
