// A stand-in MPA221 for tests and offline development: a NETv2 unit on TCP,
// SLIP framed, with the unit on bus address 0 and its two amplifier channels on
// bus addresses 0 and 1.
//
//   const unit = await startFakeMpa({ channels: [{ name: 'IEM 1', frequencyHz: 606_000_000 }] });
//   unit.port            TCP data port to connect to
//   unit.state           live model (edit it to change what the unit reports)
//   unit.log             every request received: { dst, cmd, payload, session }
//                        (session = the session the unit was in when it arrived)
//   unit.intercept       when set, a function called with each request before it is
//                        answered: return 'drop' to leave it unanswered, or
//                        [code, payload] to answer with that; anything else is
//                        answered as usual
//
// Sessions. An open command is answered with one byte: bit 0 clear says the
// session is open, bit 0 set says it is not. A close command is answered with
// no payload.
//
// Stand-ins. In the cases below this unit simply picks the strictest behaviour,
// so that a driver relying on anything looser fails its tests. None of it is
// a description of a real unit:
//   - the power table is answered only in the session opened with the service
//     password, and an error code is answered outside it;
//   - `refuseService: true` answers that open command "not open" (bit 0 set);
//     `refuseService: 'code'` answers it with an error code instead; an open
//     command with any other password is answered "not open";
//   - a channel's `errors` / `events` (and the unit's) are code lists; setting
//     `errorsPending` / `eventsPending` raises the flag in the status block, and
//     reading the list lowers it again (events are also emptied by the read);
//   - a frequency write and a write of the RF-outputs-combined setting are
//     answered with an error code; a store command is always acknowledged;
//   - the power-table values and the readings.
// An output power is taken exactly as written: the stand-in applies no limit.
// A channel's `live` function, when given, returns readings that replace the
// stored ones each time its status is read.
//   await unit.close()

import net from 'node:net';
import * as slip from '../wire/slip.js';
import * as netv2 from '../wire/netv2.js';
import * as c from '../netv2/mpa/codec.js';

const OK = 0, UNKNOWN_COMMAND = 6, INVALID_PARAMETER = 8;
const OPENED = Buffer.from([0x00]), NOT_OPENED = Buffer.from([0x01]);

function defaultChannel(i) {
  return {
    name: `MPA CH${i + 1}`,
    frequencyHz: 600_000_000 + i * 8_000_000,
    setMw: 100,
    txOn: true,
    rfOn: true,
    outProtection: 0,
    validFreq: 3,
    inputSignal: 5,
    forwardMw: 102,
    reflectedMw: 3,
    antennaMw: 98,
    swr: 1.18,
    powerOnStartup: true,
    extAntMeas: false,
    attenuationDb: 0,
    errors: [], errorsPending: false,
    events: [], eventsPending: false,
    live: null,
  };
}

export async function startFakeMpa({
  host = '127.0.0.1', port = 0, name = 'MPA221', channels = [], unit = {}, profiles = null,
  statusExtSize = 29, refuseService = false, idName = name,
} = {}) {
  const state = {
    channels: [0, 1].map((i) => ({ ...defaultChannel(i), ...(channels[i] ?? {}) })),
    unit: {
      hwType: 1, boards: 0x0003, outputs: 2, minMHz: 470, maxMHz: 790,
      versions: [[0xff, 2, 1], [0x30, 2, 1], [0x61, 0, 3]], // [build, minor, major]
      micro: 38, amplifier: 41,
      volts: [24.1, 0, 3.31, 5.02, 12.05, 11.98, 8.01, 7.99],
      currents: [210, 205, 0, 0, 0, 0, 0, 0, 850],
      lock: false, brightness: 10, timeout: 30, combined: false,
      primarySupply: true, secondarySupply: false, primaryAlarm: false, secondaryAlarm: false,
      overTempAlarm: false, txOffTempWarning: false, txOffTempAlarm: false,
      selectedProfile: 0,
      powerTable: [10, 25, 50, 100, 250, 500, 1000, 2000],
      errors: [], errorsPending: false,
      events: [], eventsPending: false,
      ...unit,
    },
    profiles: profiles ?? [
      { name: 'EU', records: [{ freqHz: 700_000_000, mw: 500 }, { freqHz: 790_000_000, mw: 250 }] },
      { name: 'US', records: [{ freqHz: 608_000_000, mw: 250 }] },
      { name: 'LOW', records: [{ freqHz: 790_000_000, mw: 50 }] },
      { name: '', records: [] },
    ],
    saves: [], // bus addresses told to store their settings, in order
    session: 'closed', // 'closed', 'normal' or 'service'
  };
  const sockets = new Set();
  const log = [];
  const api = {
    port: 0,
    host,
    state,
    log,
    intercept: null,
    connections: () => sockets.size,
    close: () => new Promise((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    }),
  };

  // a name is always sent as 12 characters, space filled
  const nameField = (s) => Buffer.from(String(s ?? '').slice(0, c.NAME_SIZE).padEnd(c.NAME_SIZE, ' '), 'latin1');

  function txStatus(ch) {
    const on = ch.setMw > 0 && ch.txOn;
    // the status block carries the frequency measured at the input, which need not be the tuned one
    return c.encodeTxStatus({ ...ch, frequencyHz: ch.measuredHz ?? ch.frequencyHz, ...(ch.live ? ch.live() : {}), txOn: on });
  }

  function u16s(vals, signed = true) {
    const b = Buffer.alloc(vals.length * 2);
    vals.forEach((v, i) => (signed ? b.writeInt16BE(v, i * 2) : b.writeUInt16BE(v, i * 2)));
    return b;
  }

  function answer(req) {
    const { cmd, dst, payload: p } = req;
    const u = state.unit;
    const chIdx = dst === 0 || dst === 1 ? dst : -1;
    const ch = state.channels[chIdx];
    switch (cmd) {
      case c.CMD.OPEN: {
        // the answer is one byte: bit 0 clear = the session is open
        const word = p.toString('latin1');
        if (word === '') { state.session = 'normal'; return [OK, OPENED]; }
        if (word === c.SERVICE_PASSWORD && !refuseService) { state.session = 'service'; return [OK, OPENED]; }
        if (word === c.SERVICE_PASSWORD && refuseService === 'code') return [INVALID_PARAMETER];
        return [OK, NOT_OPENED];
      }
      case c.CMD.CLOSE:
        state.session = 'closed';
        return [OK];
      case c.CMD.SERVICE: {
        if (state.session !== 'service') return [INVALID_PARAMETER];
        if (p[0] !== c.POWER_TABLE_SUB || p.length < 2) return [UNKNOWN_COMMAND];
        const b = Buffer.alloc(4);
        b[0] = c.POWER_TABLE_SUB; b[1] = p[1]; b.writeUInt16BE(u.powerTable[p[1]] ?? 0, 2);
        return [OK, b];
      }
      case c.CMD.EVENTS:
      case c.CMD.ERRORS: {
        // whose codes: 0xff the unit's, else a channel's
        const who = p[0] === c.UNIT_SELECTOR ? u : state.channels[p[0]];
        if (!p.length || !who) return [INVALID_PARAMETER];
        const events = cmd === c.CMD.EVENTS;
        const codes = events ? who.events : who.errors;
        if (events) { who.events = []; who.eventsPending = false; } else who.errorsPending = false;
        return [OK, Buffer.from([p[0], ...codes])];
      }
      case c.CMD.ID: {
        const b = Buffer.alloc(10);
        Buffer.from(idName.slice(0, 7), 'latin1').copy(b);
        b[7] = 0; b[8] = 2; b[9] = 1;
        return [OK, b];
      }
      case c.CMD.WHO:
        return [OK, Buffer.from(name, 'latin1')];
      case c.CMD.VERSIONS: {
        const b = Buffer.alloc(12);
        u.versions.forEach((v, i) => { b[i * 4] = v[0]; b[i * 4 + 1] = v[1]; b[i * 4 + 2] = v[2]; });
        return [OK, b];
      }
      case c.CMD.STATUS_EXT: {
        const main = c.encodeMainStatus({ ...u, locked: u.lock });
        const full = Buffer.concat([main, txStatus(state.channels[0]), txStatus(state.channels[1])]);
        return [OK, full.subarray(0, statusExtSize)];
      }
      case c.CMD.STATUS:
        return ch ? [OK, txStatus(ch)] : [INVALID_PARAMETER];
      case c.CMD.NAME:
        if (!ch) return [INVALID_PARAMETER];
        if (p.length) ch.name = c.parseName(p);
        return [OK, nameField(ch.name)];
      case c.CMD.TUNE_FREQ:
        if (!ch) return [INVALID_PARAMETER];
        if (p.length) return [14];
        return [OK, c.encodeFreq(ch.frequencyHz)];
      case c.CMD.CONFIG: {
        const b = Buffer.alloc(8);
        b[0] = u.hwType; b.writeUInt16BE(u.boards, 1); b[3] = u.outputs;
        b.writeUInt16BE(u.minMHz, 4); b.writeUInt16BE(u.maxMHz, 6);
        return [OK, b];
      }
      case c.CMD.DISPLAY:
        if (p.length === 2) { u.timeout = p[0]; u.brightness = p[1]; }
        return [OK, Buffer.from([u.timeout, u.brightness])];
      case c.CMD.LOCK:
        if (p.length) u.lock = p[0] !== 0;
        return [OK, Buffer.from([u.lock ? 1 : 0])];
      case c.CMD.TEMPERATURE: {
        const b = Buffer.alloc(2);
        b.writeInt8(u.micro, 0); b.writeInt8(u.amplifier, 1);
        return [OK, b];
      }
      case c.CMD.CURRENTS:
        return [OK, u16s(u.currents)];
      case c.CMD.VOLTAGES:
        return [OK, u16s(u.volts.map((v) => Math.round(v * 1000)))];
      case c.CMD.RF_POWER: {
        if (!ch) return [INVALID_PARAMETER];
        if (p.length >= 2) ch.setMw = p.readInt16BE(0); // as written: no limit is applied here
        const b = Buffer.alloc(3);
        b.writeUInt16BE(ch.setMw, 0); b[2] = ch.setMw > 0 ? 1 : 0;
        return [OK, b];
      }
      case c.CMD.RF_MEASURED:
        if (!ch) return [INVALID_PARAMETER];
        // the attenuation travels in 0.5 dB steps
        return [OK, u16s([ch.forwardMw, ch.reflectedMw, Math.round(ch.attenuationDb * 2), ch.antennaMw], false)];
      case c.CMD.POWER_LIMIT: {
        const sub = p[0];
        if (sub === 0) {
          if (p.length >= 2) u.selectedProfile = p[1];
          return [OK, Buffer.from([0, u.selectedProfile])];
        }
        if (sub === 1 && p.length >= 2) {
          const prof = state.profiles[p[1]];
          if (!prof) return [INVALID_PARAMETER];
          return [OK, Buffer.concat([Buffer.from([1, p[1]]), Buffer.from(prof.name.padEnd(12, ' ').slice(0, 12), 'latin1')])];
        }
        if (sub === 2 && p.length >= 3) {
          const prof = state.profiles[p[1]];
          if (!prof || p[2] >= c.PROFILE_RECORDS) return [INVALID_PARAMETER];
          const r = prof.records[p[2]] ?? { freqHz: 0, mw: 0 };
          const b = Buffer.alloc(9);
          b[0] = 2; b[1] = p[1]; b[2] = p[2]; b.writeInt32BE(r.freqHz, 3); b.writeUInt16BE(r.mw, 7);
          return [OK, b];
        }
        return [INVALID_PARAMETER];
      }
      case c.CMD.EXT_ANT_MEAS:
        if (!ch) return [INVALID_PARAMETER];
        if (p.length) ch.extAntMeas = p[0] !== 0;
        return [OK, Buffer.from([ch.extAntMeas ? 1 : 0])];
      case c.CMD.ANTENNA_MATRIX:
        if (p[0] !== 0) return [INVALID_PARAMETER];
        if (p.length >= 2) return [14];
        return [OK, Buffer.from([0, u.combined ? 1 : 0])];
      case c.CMD.POWER_ON_STARTUP:
        if (!ch) return [INVALID_PARAMETER];
        if (p.length) ch.powerOnStartup = p[0] !== 0;
        return [OK, Buffer.from([ch.powerOnStartup ? 1 : 0])];
      case c.CMD.SAVE:
        if (dst !== 0 && dst !== 1) return [INVALID_PARAMETER];
        state.saves.push(dst);
        return [OK];
      default:
        return [UNKNOWN_COMMAND];
    }
  }

  function handle(sock, raw) {
    const req = netv2.parse(raw);
    if (!req) return; // not NETv2: the unit does not answer
    log.push({ dst: req.dst, cmd: req.cmd, payload: Buffer.from(req.payload), session: state.session });
    const forced = api.intercept?.(req);
    if (forced === 'drop') return;
    const [code, payload = Buffer.alloc(0)] = Array.isArray(forced) ? forced : answer(req);
    const m = netv2.build({ src: req.dst, dst: req.src, token: req.token, status: netv2.STATUS_ACK | code, cmd: req.cmd, payload });
    sock.write(slip.encode(m));
  }

  const server = net.createServer((sock) => {
    sockets.add(sock);
    const dec = new slip.Decoder((m) => handle(sock, m));
    sock.on('data', (d) => dec.push(d));
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
  });
  await new Promise((r, j) => { server.once('error', j); server.listen(port, host, r); });

  api.port = server.address().port;
  return api;
}
