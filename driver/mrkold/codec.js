// Message formats of the MRK920 rack receiver (concentrator plus up to eight
// receiver modules) on its serial-style control protocol.
//
// Request:  [address, command, payload..., EOT]
//   address  ASCII '0' (0x30) = concentrator, '1'..'8' = receiver modules
//   command  bit 7 set = write
// Reply:    [address, command, data..., status]  status = EOT 0x04 / ACK 0x06 / NACK 0x15
//           or a single bare ACK / NACK byte.
// No checksum and no sequence number: one request in flight at a time.
//
// Most values are ASCII digits. Three commands carry binary data and end
// differently (see Decoder): RUN (autostatus stream), RUN_WR, and READ (live
// status of one receiver).
//
// A command that asks for data is answered with a full frame echoing address
// and command. A command that carries none back (a write, OPEN, CLOSE, the
// autostatus setting) is acknowledged with [address, command, ACK / NACK] or
// with a bare ACK / NACK byte.

/** The factory password units accept on OPEN unless it was changed. */
export const DEFAULT_PASSWORD = 'WISYCOM WIRELESS';

export const EOT = 0x04;
export const ACK = 0x06;
export const NACK = 0x15;

export const CONCENTRATOR = 0x30; // '0'
export const MAX_RECEIVERS = 8;
/** Bus address of receiver module n (1..8). */
export const rxAddress = (n) => 0x30 + n;

export const CMD = {
  READ: 0x3f, // live status of one receiver (RF levels, deviation, battery, LEDs, status)
  RUN: 0x40, // concentrator: autostatus enable per receiver, and the stream it produces
  PSS: 0x41,
  ABIAS: 0x42,
  CH: 0x43,
  DISP: 0x44,
  ERROR: 0x45,
  FREQ: 0x46,
  ID: 0x49,
  AOC: 0x4b,
  NAME: 0x4e,
  PKHOLD: 0x50,
  SQUELCH: 0x51,
  RANGE: 0x52,
  STATUS: 0x53,
  TEMP: 0x54,
  NRSYS: 0x58,
  RFMAX: 0x5e,
  RFMIN: 0x5f,
  CLOSE: 0x63,
  CONFIG: 0x67,
  NCH: 0x6e,
  OPEN: 0x6f,
  RFBAND: 0x72,
  STEP: 0x73,
  TONE: 0x74,
  RUN_WR: 0xc0,
  ABIAS_WR: 0xc2,
  CH_WR: 0xc3,
  DISP_WR: 0xc4,
  FREQ_WR: 0xc6,
  AOC_WR: 0xcb,
  LOCAL_WR: 0xcc,
  NAME_WR: 0xce,
  PKHOLD_WR: 0xd0,
  SQUELCH_WR: 0xd1,
  RFBAND_WR: 0xd2,
  NRSYS_WR: 0xd8,
  REMOTE_WR: 0xf2,
  TONE_WR: 0xf4,
};


/** Whether the answer to a command carries data (a read), as opposed to an acknowledgement only. */
export const hasDataReply = (cmd) => (cmd & 0x80) === 0 && cmd !== CMD.OPEN && cmd !== CMD.CLOSE && cmd !== CMD.RUN;

const MAX_FRAME = 64;
const MAX_PAYLOAD = 128;

/** [address, command, payload..., EOT] */
export function buildRequest(address, cmd, payload) {
  const p = payload ? Buffer.from(payload) : Buffer.alloc(0);
  if (p.length > MAX_PAYLOAD) throw new Error('payload exceeds 128 bytes');
  return Buffer.concat([Buffer.from([address & 0xff, cmd & 0xff]), p, Buffer.from([EOT])]);
}

/** A received frame as { address, cmd, payload, status, bare }. */
function toMessage(bytes) {
  if (bytes.length === 1) return { address: null, cmd: null, payload: Buffer.alloc(0), status: bytes[0], bare: true };
  return {
    address: bytes[0],
    cmd: bytes[1],
    payload: Buffer.from(bytes.slice(2, bytes.length - 1)),
    status: bytes[bytes.length - 1],
    bare: false,
  };
}

/**
 * Splits the byte stream into frames. A frame starts with an ASCII digit
 * address (anything else between frames is skipped) or is a bare ACK / NACK.
 * It ends at the first EOT / ACK / NACK after the command byte, except:
 *   RUN     ends on EOT once 2 + 7n data bytes have arrived (concentrator status, 7 bytes per streaming receiver)
 *   RUN_WR  ends on EOT once 3 + 8n data bytes have arrived
 *   READ    ends on EOT as the 7th data byte
 * Frames longer than 64 bytes are dropped.
 */
export class Decoder {
  constructor(onMessage) {
    this.onMessage = onMessage;
    this.#reset();
  }

  #reset() {
    this.state = 'address';
    this.buf = [];
    this.cmd = 0;
    this.dataSize = 0;
  }

  push(chunk) {
    for (const b of chunk) this.#step(b);
  }

  #emit() {
    const bytes = this.buf;
    this.#reset();
    if (bytes.length >= 3 || bytes.length === 1) this.onMessage(toMessage(bytes));
  }

  #step(b) {
    switch (this.state) {
      case 'address':
        if (b >= 0x30 && b <= 0x39) {
          this.buf = [b];
          this.state = 'command';
        } else if (b === ACK || b === NACK) {
          this.buf = [b];
          this.#emit();
        }
        return;
      case 'command':
        this.buf.push(b);
        this.cmd = b;
        this.dataSize = 0;
        this.state = 'data';
        return;
      default: {
        if (this.buf.length >= MAX_FRAME) {
          this.#reset();
          return;
        }
        this.buf.push(b);
        this.dataSize++;
        const n = this.dataSize;
        let end = false;
        if (this.cmd === CMD.RUN) end = b === EOT && (n - 2) % 7 === 0;
        else if (this.cmd === CMD.RUN_WR) end = b === EOT && (n - 3) % 8 === 0;
        else if (this.cmd === CMD.READ) end = b === EOT && n === 7;
        else end = b === EOT || b === ACK || b === NACK;
        if (end) this.#emit();
      }
    }
  }
}

// ------------------------------------------------------------------ helpers

const ascii = (p, off, len) => (p && p.length >= off + len ? p.toString('latin1', off, off + len) : null);
const asInt = (s) => {
  if (s === null || s === undefined) return null;
  const t = String(s).trim();
  if (!/^[+-]?\d+$/.test(t)) return null;
  return Number.parseInt(t, 10);
};
const digits = (n, width) => String(Math.max(0, Math.trunc(n))).padStart(width, '0').slice(-width);
const bit = (v) => (v ? 0x31 : 0x30);
const isSet = (b) => b !== undefined && b !== 0x30;

// ------------------------------------------------------------------ names

export const NAME_SIZE = 8;

/** NAME reply: up to 8 characters. */
export function decodeName(p) {
  if (!p) return null;
  return p.toString('latin1', 0, Math.min(NAME_SIZE, p.length)).replace(/[\0\s]+$/, '');
}

/** NAME write: 8 characters space-padded, then '1' to keep it after power-off ('0': until power-off). */
export function encodeName(name, save = true) {
  const b = Buffer.alloc(NAME_SIZE + 1, 0x20);
  const s = String(name ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, NAME_SIZE);
  b.write(s, 0, 'latin1');
  b[NAME_SIZE] = bit(save);
  return b;
}

// ------------------------------------------------------------------ ID

/**
 * ID reply, ten bytes at least: model name (7 chars), region / option byte, band
 * letter, then the firmware version at offset 11 as digit, '.', digit, digit, letter.
 */
export function decodeId(p) {
  if (!p || p.length < 10) return null;
  const name = p.toString('latin1', 0, 7).replace(/[\0\s]+$/, '');
  const out = { name, option: p[7], band: bandLetter(p[8]), version: null };
  if (p.length >= 16) {
    const d = (o) => p[o] - 0x30;
    const [a, b, c] = [d(11), d(13), d(14)];
    if ([a, b, c].every((x) => x >= 0 && x <= 9)) {
      const l = p[15];
      out.version = `${a}.${b}.${c}${l > 0x20 && l < 0x7f ? '.' + String.fromCharCode(l) : ''}`;
    }
  }
  if (p[7] > 0x20 && p[7] < 0x7f) out.region = String.fromCharCode(p[7]);
  return out;
}

const BAND_LETTERS = { 0x4c: 'L', 0x4d: 'M', 0x48: 'H', 0x53: 'S', 0x49: 'I' };
function bandLetter(b) {
  return BAND_LETTERS[b] ?? null;
}

// ------------------------------------------------------------------ concentrator

/** Concentrator STATUS byte. Power-supply bits read 0 when the supply is good. */
export function decodeConcStatus(p, off = 0) {
  if (!p || p.length < off + 1) return null;
  const s = p[off];
  return {
    passwordRequired: (s & 0x08) !== 0,
    powerSupply1Ok: (s & 0x40) === 0,
    powerSupply2Ok: (s & 0x20) === 0,
    rfModified: (s & 0x10) !== 0,
    error: (s & 0x80) !== 0,
  };
}

export const PERIPHERALS = ['ASM920', 'ADM920', 'AIM920', 'AGM920', 'ARM920', 'Unknown', 'Not present', 'Error'];
const PERIPH_CODE = { 0x30: 6, 0x32: 0, 0x33: 1, 0x37: 2, 0x41: 3, 0x44: 4, 0x46: 6 };

/** RF input module types: description and tunable range (MHz, 0 = fixed). */
export const RF_MODULES = [
  { descr: 'Fixed range', minMHz: 0, maxMHz: 0 },
  { descr: 'Fixed range splitter DC', minMHz: 0, maxMHz: 0 },
  { descr: 'Fixed range splitter', minMHz: 0, maxMHz: 0 },
  { descr: '21-39 (470 - 622 MHz)', minMHz: 466, maxMHz: 626 },
  { descr: '21-39 (470 - 622 MHz) splitter DC', minMHz: 466, maxMHz: 626 },
  { descr: '21-39 (470 - 622 MHz) splitter', minMHz: 466, maxMHz: 626 },
  { descr: '37-55 (598 - 750 MHz)', minMHz: 594, maxMHz: 754 },
  { descr: '37-55 (598 - 750 MHz) splitter DC', minMHz: 594, maxMHz: 754 },
  { descr: '37-55 (598 - 750 MHz) splitter', minMHz: 594, maxMHz: 754 },
  { descr: '53-71 (726 - 878 MHz)', minMHz: 722, maxMHz: 882 },
  { descr: '53-71 (726 - 878 MHz) splitter DC', minMHz: 722, maxMHz: 882 },
  { descr: '53-71 (726 - 878 MHz) splitter', minMHz: 722, maxMHz: 882 },
  { descr: 'Unknown', minMHz: 0, maxMHz: 0 },
];
const RF_MODULE_CODE = { 22: 0, 32: 1, 72: 2, 27: 3, 37: 4, 77: 5, '2A': 6, '3A': 7, '7A': 8, '2D': 9, '3D': 10, '7D': 11 };

/**
 * CONFIG reply: [status, 8 × receiver present ('0' = absent), 2 × audio
 * peripheral code, 2-char RF module code, 4 bytes, 2 × power supply present].
 */
export function decodeConfig(p) {
  if (!p || p.length < 19) return null;
  const o = 1;
  const rxPresent = [];
  for (let i = 0; i < MAX_RECEIVERS; i++) rxPresent.push(isSet(p[o + i]));
  const periph = [0, 1].map((i) => PERIPH_CODE[p[o + 8 + i]] ?? 7);
  const code = p.toString('latin1', o + 10, o + 12);
  const rfModule = RF_MODULE_CODE[code] ?? 12;
  return {
    status: decodeConcStatus(p, 0),
    rxPresent,
    audioPeripherals: periph.map((i) => PERIPHERALS[i]),
    rfModule,
    rfModuleText: RF_MODULES[rfModule].descr,
    powerSupply1Present: isSet(p[o + 16]),
    powerSupply2Present: isSet(p[o + 17]),
  };
}

/** Tunable RF band k (16..63): four TV channels k+5..k+8, a 40 MHz window. */
export const RF_BANDS = (() => {
  const m = new Map();
  for (let k = 16, lo = 466, hi = 506; k <= 63; k++, lo += 8, hi += 8) {
    m.set(k, { minMHz: lo, maxMHz: hi, descr: `${k + 5}-${k + 8} (${lo + 4} - ${hi - 4} MHz)` });
  }
  return m;
})();

/** The bands an RF module can be set to (only the current one for a fixed module). */
export function bandsFor(rfModule, current) {
  const t = RF_MODULES[rfModule];
  if (!t || !t.minMHz || !t.maxMHz) return RF_BANDS.has(current) ? [current] : [];
  return [...RF_BANDS].filter(([, b]) => b.minMHz >= t.minMHz && b.maxMHz <= t.maxMHz).map(([k]) => k);
}

/** RFBAND reply: two ASCII digits. */
export function decodeRfBand(p) {
  return asInt(ascii(p, 0, 2));
}
export const encodeRfBand = (band) => Buffer.from(digits(band, 2), 'latin1');

/** ABIAS reply: per antenna (A then B) four flag chars: switch, command, voltage present, current over 50 mA. */
export function decodeAbias(p) {
  if (!p || p.length < 8) return null;
  const ant = (o) => {
    const a = { switchOn: isSet(p[o]), commandOn: isSet(p[o + 1]), voltageActive: isSet(p[o + 2]), currentOver50: isSet(p[o + 3]) };
    a.state = a.voltageActive ? (a.currentOver50 ? 'on' : 'open circuit') : (a.currentOver50 ? 'short circuit' : 'off');
    return a;
  };
  return { a: ant(0), b: ant(4) };
}
export const encodeAbias = (a, b) => Buffer.from([bit(a), bit(b)]);

/** PSS reply: 37 chars, six ';'-separated voltages: PS1 +5, +12, -12, PS2 +5, +12, -12. */
export function decodePss(p) {
  const s = ascii(p, 0, 37);
  if (s === null) return null;
  const parts = s.split(';').map((x) => Number.parseFloat(x.replace(',', '.')));
  if (parts.length !== 6 || parts.some((x) => !Number.isFinite(x))) return null;
  const [a, b, c, d, e, f] = parts;
  return { ps1: { v5: a, v12: b, vm12: c }, ps2: { v5: d, v12: e, vm12: f } };
}

const SUPPLY_ERRORS = ['supply 5,12 Vcc not correct (over ± 10%)', 'supply 13 Vcc not correct (over ± 10%)', 'supply -13 Vcc not correct (over ± 10%)'];
const ERRORS = {
  0: 'Error not coded', 1: 'Error in E2PROM', 5: 'Invalid command or data', 6: 'Uncomplete command',
  8: 'Rf internal and remote band not equal', 10: 'Generic error on bus',
  11: 'More than 4 receiver in the internal bus', 12: 'More than 4 optional in the internal bus',
};
for (let i = 1; i <= 8; i++) ERRORS[60 + i] = `Rx ${i} doesn't respond`;
SUPPLY_ERRORS.forEach((text, i) => {
  ERRORS[70 + i] = `PS1: ${text}`;
  ERRORS[75 + i] = `PS2: ${text}`;
});
for (let n = 1; n <= 4; n++) {
  const base = 80 + (n - 1) * 4;
  ERRORS[base] = `Overcurrent on booster: antenna A${n}`;
  ERRORS[base + 1] = `Overcurrent on booster: antenna B${n}`;
  ERRORS[base + 2] = `Low current on booster: antenna A${n}`;
  ERRORS[base + 3] = `Low current on booster: antenna B${n}`;
}

/** ERROR reply: two ASCII digits. */
export function decodeError(p) {
  const code = asInt(ascii(p, 0, 2));
  if (code === null) return null;
  return { code, text: ERRORS[code] ?? 'Unknown' };
}

// ------------------------------------------------------------------ receiver

/** Receiver STATUS byte. */
export function decodeRxStatus(p, off = 0) {
  if (!p || p.length < off + 1) return null;
  const s = p[off];
  return {
    remote: (s & 0x01) !== 0,
    outOfBand: (s & 0x02) !== 0,
    pllLocked: (s & 0x10) !== 0,
    scanRunning: (s & 0x20) === 0,
    dataModified: (s & 0x40) !== 0,
    error: (s & 0x80) !== 0,
  };
}

/** FREQ reply: 7 ASCII digits in kHz. Returns Hz. */
export function decodeFreq(p) {
  const n = asInt(ascii(p, 0, 7));
  return n === null ? null : n * 1000;
}
/** FREQ write: 7 ASCII digits in kHz (MHz with three decimals, without the separator). */
export function encodeFreq(hz) {
  return Buffer.from(digits(Math.round(hz / 1000), 7), 'latin1');
}

/** RANGE reply: "min-max" in whole MHz (7 chars). */
export function decodeRange(p) {
  const s = ascii(p, 0, 7);
  if (s === null) return null;
  const parts = s.split('-');
  if (parts.length !== 2) return null;
  const [lo, hi] = parts.map(asInt);
  return lo === null || hi === null ? null : { minMHz: lo, maxMHz: hi };
}

/** Tuning step of every receiver module. */
export const PLL_STEP_HZ = 25000;

/** STEP reply: 6 ASCII digits in Hz. */
export const decodeStep = (p) => asInt(ascii(p, 0, 6));

/** NCH reply: "factoryGroups;userGroups;channels" (8 chars). */
export function decodeNch(p) {
  const s = ascii(p, 0, 8);
  if (s === null) return null;
  const parts = s.split(';').map(asInt);
  if (parts.length !== 3 || parts.some((x) => x === null)) return null;
  return { groupsFactory: parts[0], groupsUser: parts[1], channels: parts[2] };
}

/** CH reply: group type ('G' factory, 'U' user; any other byte: not known, null), group (2 digits), channel (2 digits). */
export function decodeSelCh(p) {
  if (!p || p.length < 5) return null;
  const type = p[0] === 0x55 ? 'user' : p[0] === 0x47 ? 'factory' : null;
  const group = asInt(ascii(p, 1, 2));
  const channel = asInt(ascii(p, 3, 2));
  if (group === null || channel === null) return null;
  return { type, group, channel };
}
export const encodeSelCh = (type, group, channel) =>
  Buffer.concat([Buffer.from([type === 'user' ? 0x55 : 0x47]), Buffer.from(digits(group, 2) + digits(channel, 2), 'latin1')]);
/** Group and channel as text: "G 01 Ch 5" (channel in hex); without the letter when the group type is not known. */
export const selChText = (c) => (c
  ? `${c.type === 'user' ? 'U ' : c.type === 'factory' ? 'G ' : ''}${String(c.group).padStart(2, '0')} Ch ${c.channel.toString(16).toUpperCase()}`
  : null);

/** RF squelch threshold per level; level 0 is off. */
export const SQUELCH_TAB = ['OFF', '0.5', '1', '1.5', '2', '2.5', '3', '3.5', '4', '4.5', '5', '5.5', '6', '6.5', '7', '7.5',
  '8', '8.5', '9', '9.5', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '25', '30', '35', '40', '45',
  '50', '55', '60', '65', '70', '80', '85', '90', '95', '100', '125', '150', '175', '200', '250', '300', '350', '400',
  '450', '500', '600', '700', '800', '900', '1000'];
export const SQUELCH_MAX = SQUELCH_TAB.length - 1;

/** SQUELCH reply: level as two ASCII digits. */
export const decodeSquelch = (p) => asInt(ascii(p, 0, 2));
/** SQUELCH write: level as two digits, then '1' to keep it after power-off. */
export const encodeSquelch = (level, save = true) =>
  Buffer.concat([Buffer.from(digits(level, 2), 'latin1'), Buffer.from([bit(save)])]);

/** Calibration tone output. */
export const TONE_OUT = ['Off', 'Line', 'Line + Com'];
/** TONE reply: '0' off, '1' line, '3' line + com. Any other code (including '2') gives null: the last known value stands. */
export function decodeTone(p) {
  if (!p?.length) return null;
  const c = p[0] - 0x30;
  if (c === 0 || c === 1) return c;
  if (c === 3) return 2;
  return null;
}
/** TONE write: '0' + index ('2' for line + com, which the unit reports back as '3'). */
export const encodeTone = (i) => Buffer.from([0x30 + i]);

/** Front display view. */
export const DISPLAY_MODES = ['Channel', 'Frequency', 'Name']; // unit codes 1..3
export function decodeDisp(p) {
  if (!p?.length) return null;
  const c = p[0] - 0x30;
  return c >= 1 && c <= 3 ? c - 1 : null;
}
export const encodeDisp = (i) => Buffer.from([0x31 + i]);

/** Noise reduction / expander system. */
export const NR_SYSTEMS = ['ENR', 'NR', 'DEENF50'];
/** Labels for units of region 'J'. */
export const NR_SYSTEMS_J = ['JNR', 'JNC', 'NONE'];
/** NRSYS reply: first char '0'..'2' (the reply is 9 bytes). */
export function decodeNrSys(p) {
  if (!p || p.length < 1) return null;
  const c = p[0] - 0x30;
  return c >= 0 && c <= 2 ? c : null;
}
export const encodeNrSys = (i) => Buffer.from([0x30 + i]);

/** BOOL replies (peak hold, RF max / min): '0' = off. */
export const decodeBool = (p) => (p?.length ? isSet(p[0]) : null);
export const encodeBool = (v) => Buffer.from([bit(v)]);

/** Tone squelch mode and the advanced-mode output behaviour. */
export const TSQ_MODES = ['OFF', 'ON', 'PTT'];
export const TSQ_ADV_OUT = ['Always off', 'Always on', 'On without carrier', 'On with carrier'];

/**
 * AOC reply: [tsq mode, COM active with tsq off, COM active with tsq on,
 * LINE / COM / GPI behaviour in advanced (PTT) mode], all ASCII digits.
 */
export function decodeAoc(p) {
  if (!p || p.length < 6) return null;
  const mode = p[0] - 0x30;
  const adv = (b) => {
    const v = b - 0x30;
    return v >= 0 && v <= 3 ? v : null;
  };
  return {
    tsq: mode >= 0 && mode <= 2 ? mode : null,
    comTsqOff: isSet(p[1]),
    comTsqOn: isSet(p[2]),
    lineAdv: adv(p[3]),
    comAdv: adv(p[4]),
    gpiAdv: adv(p[5]),
  };
}
export function encodeAoc({ tsq, comTsqOff, comTsqOn, lineAdv, comAdv, gpiAdv }) {
  return Buffer.from([0x30 + tsq, bit(comTsqOff), bit(comTsqOn), 0x30 + lineAdv, 0x30 + comAdv, 0x30 + gpiAdv]);
}

/** TEMP reply: 4 ASCII digits in tenths of °C. */
export function decodeTemp(p) {
  const s = ascii(p, 0, 4);
  if (s === null) return null;
  const n = Number.parseFloat(s.replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n) / 10 : null;
}

/** Battery level steps 0..7 as percent. */
export const BATTERY_PERCENT = [12, 25, 37, 50, 62, 75, 87, 100];

/**
 * Live data of one receiver, 5 binary bytes:
 *   [0] RF level antenna A, [1] antenna B (0..255 → 0..80)
 *   [2] deviation (scaled by the NR system: ×0.6 for ENR / NR, ×1.08 for DEENF50, kHz)
 *   [3] bit 0 battery valid, bits 1-3 battery level, bit 4 COM, bit 5 GPI active
 *   [4] LEDs: remote, cal tone, GPI, tone squelch, tone squelch active, LINE, RF B, RF A
 */
export function decodeRun(p, off = 0, nr = 0) {
  if (!p || p.length < off + 5) return null;
  const b3 = p[off + 3];
  const b4 = p[off + 4];
  const raw = p[off + 2];
  return {
    rfA: Math.trunc((p[off] * 80) / 255),
    rfB: Math.trunc((p[off + 1] * 80) / 255),
    devKHz: nr === 2 ? (raw * 108) / 100 : (raw * 60) / 100,
    batteryValid: (b3 & 0x01) !== 0,
    batteryLevel: (b3 & 0x0e) >> 1,
    comLed: (b3 & 0x10) !== 0,
    gpiActive: (b3 & 0x20) !== 0,
    remoteLed: (b4 & 0x01) !== 0,
    calToneLed: (b4 & 0x02) !== 0,
    gpiLed: (b4 & 0x04) !== 0,
    tsqLed: (b4 & 0x08) !== 0,
    tsqActiveLed: (b4 & 0x10) !== 0,
    lineLed: (b4 & 0x20) !== 0,
    rfBLed: (b4 & 0x40) !== 0,
    rfALed: (b4 & 0x80) !== 0,
  };
}

/** READ reply: 5 live-data bytes then the receiver's status byte. */
export function decodeRead(p, nr = 0) {
  if (!p || p.length < 6) return null;
  return { run: decodeRun(p, 0, nr), status: decodeRxStatus(p, 5) };
}

/** RUN write: one '0' / '1' per receiver 1..8 (autostatus off / on). */
export const encodeRun = (flags) => Buffer.from(Array.from({ length: MAX_RECEIVERS }, (_, i) => bit(!!flags?.[i])));

// ------------------------------------------------------------------ meters

/** Top of the RF level bars (the reading itself runs 0..80). */
export const RF_FULL_SCALE = 70;
/** Deviation shown as full scale. */
export const DEVIATION_FULL_SCALE_KHZ = 125;
/** Deviation flagged as over-deviation. */
export const DEVIATION_PEAK_KHZ = 150;
const round1 = (x) => Math.round(x * 10) / 10;

/**
 * The card's live fields from one receiver's live data: the two RF levels as
 * the unit gives them (0..80), the deviation in kHz, and the lights.
 */
export function toMeters(run) {
  if (!run) return null;
  const dev = Math.max(0, run.devKHz);
  return {
    rfA: run.rfA,
    rfB: run.rfB,
    deviationKHz: round1(dev),
    overDeviation: dev >= DEVIATION_PEAK_KHZ,
    antA: run.rfALed,
    antB: run.rfBLed,
    line: run.lineLed,
    com: run.comLed,
    tsq: run.tsqLed,
    det: run.tsqActiveLed,
    gpi: run.gpiLed,
  };
}
