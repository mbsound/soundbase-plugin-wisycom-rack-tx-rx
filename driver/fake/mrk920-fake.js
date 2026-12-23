// A stand-in MRK920 for tests and offline development: one TCP port answering
// the MRK920 control protocol for the concentrator ('0') and the fitted
// receiver modules ('1'..'8'). Slots without a module do not answer.
//
//   const fake = await startMrk920Fake({ present: [1, 2, 5] });
//   fake.port                 TCP data port
//   fake.conc                 concentrator state (readable and writable)
//   fake.rx(1)                receiver 1 state
//   fake.log                  every request received: { address, cmd, payload }
//   fake.nack.add(0xd1)       answer this command with NACK from now on
//   fake.ignore.set(0x53, 2)  leave the next two requests with this command unanswered
//   fake.writeReply = 'bare'  acknowledge commands that return no data (writes, OPEN) with a bare
//                             ACK / NACK byte instead of [address, command, ACK / NACK]
//   fake.runReply             answer to the autostatus setting: 'ack' (bare ACK), 'frame'
//                             (an autostatus frame with no receivers) or 'none'. Which of the
//                             three a real unit gives is not known: 'ack' is only this stand-in's
//                             default, and the driver has to cope with every one of them.
//   fake.runReplyDelayMs      how long that answer takes (0: at once)
//   fake.rx(1).run            live data: an object, or a function returning one each time it is read
//                             { rfA, rfB, dev, battery: { valid, level }, com, gpiActive, leds }
//   fake.conc.abias.a         antenna bias: true / false, or the four flags
//                             { switchOn, commandOn, voltage, current } to show an open or short circuit
//   fake.restart()            the unit forgets that it was opened (as after a power cycle)
//   await fake.close()
//
// Reads are always answered with a full frame, a refused one as [address, command, NACK].
// A wrong password is refused with NACK. Whether the password-required status bit
// clears after a good OPEN is set by `conc.passwordBitClears` (default true).
//
// Stand-in behaviour that is this file's own choice, not a record of what a real unit does: the form
// of a write's acknowledgement (see writeReply), the answer to the autostatus setting (see runReply),
// NACK for a wrong password and the clearing of the password bit, and bytes 9 and 10 of the ID replies.

import net from 'node:net';
import { CMD, EOT, ACK, NACK, DEFAULT_PASSWORD, hasDataReply } from '../mrkold/codec.js';

const digits = (n, w) => String(Math.max(0, Math.trunc(n))).padStart(w, '0').slice(-w);
const bit = (v) => (v ? 0x31 : 0x30);

function makeRx(n, o = {}) {
  return {
    name: `RX ${n}`,
    freqKHz: 606000 + (n - 1) * 1000,
    range: [470, 622],
    stepHz: 25000,
    nch: [16, 16, 16],
    ch: { type: 'G', group: 1, channel: n },
    squelch: 10,
    tone: 0,
    disp: 2,
    nr: 0,
    peakHold: false,
    aoc: [1, true, false, 0, 0, 0],
    temp: 345, // tenths of °C
    remote: false,
    outOfBand: false,
    pllLocked: true,
    error: 0,
    run: { rfA: 128, rfB: 64, dev: 50, battery: { valid: true, level: 5 }, leds: 0x80 | 0x20 },
    region: 'E',
    ...o,
  };
}

function rxStatusByte(r) {
  return (r.remote ? 0x01 : 0) | (r.outOfBand ? 0x02 : 0) | (r.pllLocked ? 0x10 : 0) | 0x20 | (r.error ? 0x80 : 0);
}

/** LED bits of the live data's last byte. */
export const LED = { REMOTE: 0x01, CAL_TONE: 0x02, GPI: 0x04, TSQ: 0x08, DET: 0x10, LINE: 0x20, RF_B: 0x40, RF_A: 0x80 };

const byte = (v) => Math.min(255, Math.max(0, Math.round(v ?? 0)));

function runBytes(r) {
  const run = typeof r.run === 'function' ? r.run() : r.run;
  const b = run.battery;
  const b3 = (b?.valid ? 1 : 0) | (((b?.level ?? 0) & 7) << 1) | (run.com ? 0x10 : 0) | (run.gpiActive ? 0x20 : 0);
  return Buffer.from([byte(run.rfA), byte(run.rfB), byte(run.dev), b3, byte(run.leds)]);
}

export async function startMrk920Fake({ present = [1, 2, 3, 4], rx = {}, conc = {} } = {}) {
  const state = {
    name: 'MRK-A',
    ps1Ok: true,
    ps2Ok: true,
    passwordRequired: false,
    password: DEFAULT_PASSWORD,
    passwordBitClears: true,
    error: 0,
    periph: ['2', '3'],
    rfCode: '27', // tunable 470-622 MHz module
    psPresent: [true, true],
    rfBand: 17,
    abias: { a: true, b: false },
    pss: '05.05;12.10;-12.05;05.01;12.02;-11.98',
    ...conc,
  };
  const rxs = new Map();
  for (const n of present) rxs.set(n, makeRx(n, rx[n]));

  const fake = {
    conc: state,
    rx: (n) => rxs.get(n),
    log: [],
    nack: new Set(),
    ignore: new Map(),
    writeReply: 'full',
    runReply: 'ack',
    runReplyDelayMs: 0,
    opened: false,
    restart() { fake.opened = false; },
  };

  const concStatus = () => (state.passwordRequired && !(fake.opened && state.passwordBitClears) ? 0x08 : 0) | (state.ps1Ok ? 0 : 0x40) | (state.ps2Ok ? 0 : 0x20) | (state.error ? 0x80 : 0);

  function concReply(cmd, p) {
    switch (cmd) {
      case CMD.STATUS: return Buffer.from([concStatus()]);
      case CMD.NAME: return Buffer.from(state.name.padEnd(8, ' ').slice(0, 8), 'latin1');
      case CMD.ID: return Buffer.from('MRK920 EM011.23A', 'latin1');
      case CMD.CONFIG: {
        const fitted = Array.from({ length: 8 }, (_, i) => (rxs.has(i + 1) ? '1' : '0')).join('');
        return Buffer.concat([Buffer.from([concStatus()]),
          Buffer.from(fitted + state.periph.join('') + state.rfCode + '0000' + (state.psPresent[0] ? '1' : '0') + (state.psPresent[1] ? '1' : '0'), 'latin1')]);
      }
      case CMD.RFBAND: return Buffer.from(digits(state.rfBand, 2), 'latin1');
      case CMD.ABIAS: {
        const ant = (v) => (typeof v === 'object' && v !== null
          ? [bit(v.switchOn), bit(v.commandOn), bit(v.voltage), bit(v.current)]
          : [bit(v), bit(v), bit(v), bit(v)]);
        return Buffer.from([...ant(state.abias.a), ...ant(state.abias.b)]);
      }
      case CMD.PSS: return Buffer.from(state.pss, 'latin1');
      case CMD.ERROR: return Buffer.from(digits(state.error, 2), 'latin1');
      case CMD.NAME_WR: state.name = p.toString('latin1', 0, 8).trimEnd(); return 'ack';
      case CMD.RFBAND_WR: {
        const k = Number(p.toString('latin1', 0, 2));
        if (!(k >= 16 && k <= 63)) return 'nack';
        state.rfBand = k;
        return 'ack';
      }
      case CMD.ABIAS_WR: state.abias = { a: p[0] === 0x31, b: p[1] === 0x31 }; return 'ack';
      case CMD.OPEN:
        if (p.toString('latin1') !== state.password) return 'nack';
        fake.opened = true;
        return 'ack';
      default: return null;
    }
  }

  function rxReply(r, cmd, p) {
    switch (cmd) {
      case CMD.NAME: return Buffer.from(r.name.padEnd(8, ' ').slice(0, 8), 'latin1');
      case CMD.STATUS: return Buffer.from([rxStatusByte(r)]);
      case CMD.TEMP: return Buffer.from(digits(r.temp, 4), 'latin1');
      case CMD.TONE: return Buffer.from([0x30 + (r.tone === 2 ? 3 : r.tone)]);
      case CMD.DISP: return Buffer.from([0x30 + r.disp]);
      case CMD.NRSYS: return Buffer.from(String(r.nr) + '00000000', 'latin1');
      case CMD.PKHOLD: return Buffer.from([bit(r.peakHold)]);
      case CMD.RFMAX: case CMD.RFMIN: return Buffer.from('0', 'latin1');
      case CMD.RANGE: return Buffer.from(`${digits(r.range[0], 3)}-${digits(r.range[1], 3)}`, 'latin1');
      case CMD.NCH: return Buffer.from(r.nch.map((x) => digits(x, 2)).join(';'), 'latin1');
      case CMD.STEP: return Buffer.from(digits(r.stepHz, 6), 'latin1');
      case CMD.SQUELCH: return Buffer.from(digits(r.squelch, 2), 'latin1');
      case CMD.AOC: {
        const a = r.aoc;
        return Buffer.from([0x30 + a[0], bit(a[1]), bit(a[2]), 0x30 + a[3], 0x30 + a[4], 0x30 + a[5]]);
      }
      case CMD.CH: return Buffer.from(r.ch.type + digits(r.ch.group, 2) + digits(r.ch.channel, 2), 'latin1');
      case CMD.FREQ: return Buffer.from(digits(r.freqKHz, 7), 'latin1');
      case CMD.ID: return Buffer.from(`RX920  ${r.region}M012.05B`, 'latin1');
      case CMD.ERROR: return Buffer.from(digits(r.error, 2), 'latin1');
      // writes
      case CMD.NAME_WR: r.name = p.toString('latin1', 0, 8).trimEnd(); return 'ack';
      case CMD.FREQ_WR: {
        const k = Number(p.toString('latin1', 0, 7));
        if (!(k >= r.range[0] * 1000 && k <= r.range[1] * 1000)) return 'nack';
        r.freqKHz = k;
        r.ch = { type: 'U', group: 0, channel: 0 };
        return 'ack';
      }
      case CMD.SQUELCH_WR: {
        const v = Number(p.toString('latin1', 0, 2));
        if (!(v >= 0 && v <= 61)) return 'nack';
        r.squelch = v;
        return 'ack';
      }
      case CMD.TONE_WR: r.tone = p[0] - 0x30; return 'ack';
      case CMD.DISP_WR: r.disp = p[0] - 0x30; return 'ack';
      case CMD.NRSYS_WR: r.nr = p[0] - 0x30; return 'ack';
      case CMD.PKHOLD_WR: r.peakHold = p[0] === 0x31; return 'ack';
      case CMD.AOC_WR: r.aoc = [p[0] - 0x30, p[1] === 0x31, p[2] === 0x31, p[3] - 0x30, p[4] - 0x30, p[5] - 0x30]; return 'ack';
      case CMD.REMOTE_WR: r.remote = true; return 'ack';
      case CMD.LOCAL_WR: r.remote = false; return 'ack';
      default: return null;
    }
  }

  function handle(sock, address, cmd, payload) {
    fake.log.push({ address, cmd, payload });
    const send = (buf) => sock.write(buf);
    // an acknowledgement: a full frame, or for a command without data a bare byte when so set
    const skip = fake.ignore.get(cmd) ?? 0;
    if (skip > 0) {
      fake.ignore.set(cmd, skip - 1);
      return;
    }
    const status = (code) => send(!hasDataReply(cmd) && fake.writeReply === 'bare' ? Buffer.from([code]) : Buffer.from([address, cmd, code]));
    if (fake.nack.has(cmd)) {
      status(NACK);
      return;
    }
    if (address === 0x30 && cmd === CMD.RUN) {
      fake.autostatus = payload.toString('latin1');
      const answer = () => {
        if (sock.destroyed) return;
        if (fake.runReply === 'ack') send(Buffer.from([ACK]));
        else if (fake.runReply === 'frame') send(Buffer.from([address, cmd, concStatus(), EOT]));
      };
      if (fake.runReplyDelayMs > 0) setTimeout(answer, fake.runReplyDelayMs);
      else answer();
      return;
    }
    let out;
    if (address === 0x30) out = concReply(cmd, payload);
    else {
      const r = rxs.get(address - 0x30);
      if (!r) return; // empty slot: no answer
      if (cmd === CMD.READ) {
        send(Buffer.concat([Buffer.from([address, cmd]), runBytes(r), Buffer.from([rxStatusByte(r), EOT])]));
        return;
      }
      out = rxReply(r, cmd, payload);
    }
    if (out === null || out === undefined || out === 'nack') status(NACK);
    else if (out === 'ack') status(ACK);
    else send(Buffer.concat([Buffer.from([address, cmd]), out, Buffer.from([EOT])]));
  }

  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let cur = null;
    sock.on('data', (d) => {
      for (const b of d) {
        if (!cur) {
          if (b >= 0x30 && b <= 0x39) cur = [b];
          continue;
        }
        if (b === EOT) {
          const [address, cmd, ...rest] = cur;
          cur = null;
          if (cmd !== undefined) handle(sock, address, cmd, Buffer.from(rest));
          continue;
        }
        cur.push(b);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.port = server.address().port;
  fake.close = () => new Promise((resolve) => {
    for (const s of sockets) s.destroy();
    server.close(() => resolve());
  });
  return fake;
}
