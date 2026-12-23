// MRK950 / MRK960 dual rack receivers: the NETv2 messages, their payloads and
// how their values convert.
//
// Every receiver unit has two processors on the bus, at consecutive addresses
// from the unit's base address (the address that answers ID and Who):
//
//   base      secondary processor, little-endian: unit name (8 chars), antenna
//             bias boosters, fans and its own temperature, product versions
//   base + 1  main processor, big-endian: configuration, noise reduction list,
//             temperature, word clock, status of both receivers; also receiver 1
//   base + 2  receiver 2
//
// Receiver commands (name, frequency, squelch, outputs ...) go to the receiver's
// own address; unit commands go to the processor that owns them. The first unit
// on an Ethernet link has base 1; units chained over USB behind it answer from
// their own base addresses on the same link (see rack.js).

import { deviationDb } from '../../status.js';

export const CMD = Object.freeze({
  OPEN: 0x00,
  ID: 0x02,
  WHO: 0x04,
  APP_VERSION: 0x06,
  BOOT_VERSION: 0x07,
  STATUS_EXT: 0x0c,
  STATUS: 0x0d,
  EVENTS: 0x0e, // receiver: pending event codes, one per byte
  ERRORS: 0x0f, // receiver: pending error codes, one per byte
  NET: 0x11,
  NAME: 0x20,
  TSQ: 0x21, // receiver: tone squelch
  ABIAS: 0x21, // secondary processor: antenna bias boosters
  TUNE_CHANNEL: 0x22, // receiver
  TEMP_SI: 0x22, // secondary processor: temperature and fans
  TUNE_FREQUENCY: 0x23, // receiver
  CONFIG: 0x24,
  DISPLAY: 0x27,
  LOCK: 0x28,
  RSSI_DETECTOR: 0x29,
  OUTPUT: 0x2a,
  NR: 0x2c, // [00] list of enabled systems (main processor), [02] selected (receiver)
  SQUELCH: 0x2e,
  TEMPERATURE: 0x2f,
  FREQ_DIVERSITY: 0x3a,
  DISPLAY_OFF_TIMEOUT: 0x3b,
  ANTENNA_CURRENTS: 0x3c,
  BATTERY: 0x69, // [03] transmitter battery decoding
  AUDIO: 0x6c, // [00] output gain, [01] tone squelch delay, [02] word clock
});

export const NET_SUB = Object.freeze({ QUERY: 3, BUILD: 4 });
export const NR_SUB = Object.freeze({ ENABLED: 0, SELECTED: 2 });
export const AUDIO_SUB = Object.freeze({ OUT_GAIN: 0, TSQ_DELAY: 1, WORD_CLOCK: 2 });
export const BATTERY_SUB = Object.freeze({ TX_DECODE: 3 });

export const MODEL_IDS = Object.freeze({ MRK950: 1005, MRK960: 1004 });
export const RECEIVERS_PER_UNIT = 2;
export const ADDRESSES_PER_UNIT = 3;
export const FIRST_BASE = 1;

/** Bus addresses of one unit from its base address. */
export function addressesOf(base) {
  return { si: base, fs: base + 1, rx: [base + 1, base + 2] };
}

// ------------------------------------------------------------------- frequency
// Frequencies travel as a 24-bit count of 250 Hz steps, big-endian.

export const FREQ_UNIT_HZ = 250;

export function decodeFreq(p, o = 0) {
  if (!p || p.length < o + 3) return null;
  return ((p[o] << 16) | (p[o + 1] << 8) | p[o + 2]) * FREQ_UNIT_HZ;
}

export function encodeFreq(hz) {
  const n = Math.max(0, Math.min(0xffffff, Math.round(hz / FREQ_UNIT_HZ)));
  return Buffer.from([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}

// ------------------------------------------------------------------- text

/**
 * A name field of `size` characters: printable ASCII, anything else (a zero byte included) reads as a
 * space, and spaces at the end are dropped. A reply shorter than the field is not a name: null.
 */
export function decodeName(p, size) {
  if (!p || p.length < size) return null;
  let s = '';
  for (let i = 0; i < size; i++) {
    let c = p[i];
    if (c < 32 || c > 126) c = 32;
    s += String.fromCharCode(c);
  }
  return s.replace(/\s+$/, '');
}

export function encodeName(text, size) {
  const s = String(text ?? '').replace(/[^\x20-\x7e]/g, ' ').slice(0, size);
  return Buffer.from(s, 'latin1');
}

/** Application version, six bytes at least: three digits (raw or ASCII) and a revision letter at [5]. */
export function decodeVersion(p) {
  if (!p || p.length < 6) return null;
  const d = (b) => (b >= 48 ? b - 48 : b);
  const n = [d(p[0]), d(p[1]), d(p[2])];
  const letter = p[5] >= 0x21 && p[5] <= 0x7e ? String.fromCharCode(p[5]) : '';
  return { numbers: n, letter, text: n.join('.') + (letter ? `.${letter}` : '') };
}

/** Where a revision letter stands in the release order: upper-case letters come after every lower-case one. */
const revisionRank = (code) => (code >= 65 && code <= 90 ? code + 100 : code);

/**
 * a >= b for versions as decodeVersion gives them (b as 'x.y.z.L'). The three
 * numbers compare as numbers; the revision letter by its place in the release
 * order (a..z, then A..Z). An unknown version is never at least anything.
 */
export function versionAtLeast(v, text) {
  if (!v) return false;
  const [x, y, z, l = ''] = text.split('.');
  const want = [Number(x), Number(y), Number(z), revisionRank(l ? l.charCodeAt(0) : 0)];
  const have = [...v.numbers, revisionRank(v.letter ? v.letter.charCodeAt(0) : 0)];
  for (let i = 0; i < 4; i++) if (have[i] !== want[i]) return have[i] > want[i];
  return true;
}

// ------------------------------------------------------------------- status
// Receiver status, 6 bytes (STATUS to the receiver, or one of the two blocks of
// STATUS_EXT to the main processor: [index] [6 bytes] [index] [6 bytes]):
//   [0] 0x01 events pending, 0x02 errors pending, 0x04 PLL locked, 0x08 front
//       panel locked, 0x10 busy, 0x40 scan running, 0x80 scan data (bytes 3.. carry
//       a scan sample instead of the reading; the flags and both RSSI values are
//       still current)
//   [1] [2] RSSI A / B (raw; dBuV = -10 + raw / 3.1875)
//   [3] audio deviation (raw; see deviationPercent)
//   [4] diversity (bits 0..1: 1 = A, 2 = B, 3 = both), 0x04 LINE on, 0x08 COM on,
//       0x10 GPI on, 0x20 calibration tone, 0x40 tone squelch set, 0x80 tone received
//   [5] 0x01 transmitter battery reported, 0x02 battery value valid, 0x04 frequency
//       diversity, bits 4..6 battery level 0..7

export const STATUS_SIZE = 6;
export const BATTERY_PERCENT = [12, 25, 37, 50, 62, 75, 87, 100];

export const rssiDbuv = (raw) => -10 + Math.round((raw / 3.1875) * 100) / 100;

// Deviation scale by noise reduction system: the raw count halved, against the
// system's full deviation (kHz). Systems not listed use 40.
const DEV_FULL_SCALE = { 1: 75, 17: 75, 34: 25.12, 38: 28.4 };
// System 35 follows a measured curve: deviation (kHz) -> percent.
const DEV_CURVE_35 = [[14, 5], [20, 10], [26, 20], [30, 30], [36, 50], [43, 70], [50, 100], [58, 125], [75, 141]];

/** Audio deviation in percent of full modulation for a raw status count and the receiver's NR system. */
export function deviationPercent(raw, nr) {
  const x = raw / 2;
  if (nr === 35) {
    const k = DEV_CURVE_35;
    const last = k[k.length - 1];
    if (x > last[0]) return Math.trunc((x / last[0]) * last[1]);
    if (x < k[0][0]) return Math.trunc((x / k[0][0]) * k[0][1]);
    let i = k.length - 2;
    while (i >= 0 && !(x > k[i][0])) i--;
    if (i < 0) i = 0;
    let r = Math.trunc(k[i][1] * (k[i + 1][0] - x));
    r += Math.trunc(k[i + 1][1] * (x - k[i][0]));
    return Math.trunc(r / Math.trunc(k[i + 1][0] - k[i][0]));
  }
  return Math.trunc((x / (DEV_FULL_SCALE[nr] ?? 40)) * 100);
}

/** The unit's deviation meter runs 0..125 %; above 125 % it lights over-modulation. */
export const DEVIATION_FULL_SCALE = 125;

/** The RF meter runs 0..70 dBuV. */
export const RF_BAR = Object.freeze({ min: 0, max: 70 });

// Where the deviation bar stands for each whole percent 0..124, on its 0..125 scale. The bar is drawn
// in its normal colour below 100, in the warning colour from 100 and in the alarm colour from 112.5.
const DEVIATION_BAR = [
  0, 1, 3, 5, 6, 8, 10, 11, 13, 15, 16, 18, 20, 22, 24, 25, 27, 29, 31, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43,
  43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 61, 62, 63, 64, 65, 66, 67, 68, 69,
  70, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 88, 89, 90, 91, 92, 93, 94, 95,
  96, 97, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 106, 107, 108, 109, 109, 110, 111, 112, 112, 113, 114, 114,
  115, 116, 117, 117, 118, 119, 119, 120, 121, 122, 122, 123, 124,
];
export const DEVIATION_BAR_SCALE = Object.freeze({ min: 0, max: 125, warnAt: 100, alarmAt: 112.5 });

/** The deviation bar's position for a deviation in percent. */
export function deviationBar(percent) {
  const i = Math.max(0, Math.min(DEVIATION_BAR.length - 1, Math.trunc(percent)));
  return DEVIATION_BAR[i];
}

/**
 * The RF bar's position for a new reading: it follows a reading that keeps moving the way the bar last
 * moved, and turns around only once the reading is more than RF_BAR_HYSTERESIS dB the other way.
 * `state` is { level, up } and is updated; a new state is { level: Infinity, up: true }.
 */
export const RF_BAR_HYSTERESIS = 4;
export function rfBarStep(state, dbuv) {
  const v = Math.max(0, dbuv);
  let move = false;
  if (v > state.level) {
    if (v > state.level + RF_BAR_HYSTERESIS || state.up) { move = true; state.up = true; }
  } else if (v < state.level) {
    if (v < state.level - RF_BAR_HYSTERESIS || !state.up) { move = true; state.up = false; }
  }
  if (move) state.level = v;
  return state.level;
}

export function decodeStatus(p, o = 0) {
  if (!p || p.length < o + STATUS_SIZE) return null;
  const f = p[o], a = p[o + 4], b = p[o + 5];
  const s = {
    eventsPending: !!(f & 0x01),
    errorsPending: !!(f & 0x02),
    pllLocked: !!(f & 0x04),
    remoteLocked: !!(f & 0x08),
    busy: !!(f & 0x10),
    scanRunning: !!(f & 0x40),
    scanData: !!(f & 0x80),
    rssiA: rssiDbuv(p[o + 1]),
    rssiB: rssiDbuv(p[o + 2]),
  };
  if (s.scanData) return s;
  s.dev = p[o + 3];
  s.diversity = a & 3;
  s.lineOn = !!(a & 0x04);
  s.comOn = !!(a & 0x08);
  s.gpiOn = !!(a & 0x10);
  s.calToneOn = !!(a & 0x20);
  s.tsqOn = !!(a & 0x40);
  s.tsqReceived = !!(a & 0x80);
  s.batteryActive = !!(b & 0x01);
  s.batteryOk = !!(b & 0x02);
  s.freqDiversity = !!(b & 0x04);
  s.batteryLevel = (b >> 4) & 7;
  s.batteryPercent = s.batteryOk ? BATTERY_PERCENT[s.batteryLevel] ?? 0 : 0;
  return s;
}

/** What a receiver's reading holds before the first one arrives. */
const NO_READING = Object.freeze({
  dev: 0, diversity: 0, lineOn: false, comOn: false, gpiOn: false, calToneOn: false, tsqOn: false, tsqReceived: false,
  batteryActive: false, batteryOk: false, freqDiversity: false, batteryLevel: 0, batteryPercent: 0,
});

/**
 * The status to show for a new status block. A block that carries scan data has current flags and RSSI
 * only: deviation, diversity, outputs and battery stay as the last reading had them.
 */
export function withLastReading(s, last) {
  if (!s || !s.scanData) return s;
  const keep = {};
  for (const k of Object.keys(NO_READING)) keep[k] = last && k in last ? last[k] : NO_READING[k];
  return { ...keep, ...s };
}

export const STATUS_EXT_SIZE = 2 * (1 + STATUS_SIZE);

/** STATUS_EXT from the main processor, exactly 14 bytes: { 0: status, 1: status }. Any other length is not read. */
export function decodeStatusExt(p) {
  const out = {};
  if (!p || p.length !== STATUS_EXT_SIZE) return out;
  for (const o of [0, 7]) {
    const i = p[o];
    if (i < RECEIVERS_PER_UNIT) {
      const s = decodeStatus(p, o + 1);
      if (s) out[i] = s;
    }
  }
  return out;
}

const DBUV_TO_DBM = 107;
const round1 = (x) => Math.round(x * 10) / 10;

export { deviationDb };

/**
 * A status reading as SoundBase meters. A status that carries scan data must first be completed with
 * withLastReading.
 *   rf1 / rf2            RSSI per antenna in dBm (dBuV, shown from 0 up, less 107)
 *   rfDbuvA / rfDbuvB    the same in dBuV, as the receiver's meter shows it (0..70)
 *   afDeviation          modulation deviation in percent of full modulation
 *   devBar               where the deviation bar stands on its 0..125 scale
 *   af                   the deviation in dB against 125 %
 *   afOver               deviation above 125 %
 *   div1 / div2          antenna A / B in use
 *   lineOn, comOn, gpiOn outputs on
 *   pllLocked, pllUnlocked, remoteLocked (front panel locked), batteryValid
 */
export function toMeters(s, nr) {
  if (!s || s.dev === undefined) return null;
  const pct = deviationPercent(s.dev, nr);
  return {
    rf1: round1(Math.max(0, s.rssiA) - DBUV_TO_DBM),
    rf2: round1(Math.max(0, s.rssiB) - DBUV_TO_DBM),
    div1: (s.diversity & 1) !== 0,
    div2: (s.diversity & 2) !== 0,
    pllLocked: s.pllLocked,
    pllUnlocked: !s.pllLocked,
    remoteLocked: s.remoteLocked,
    af: deviationDb(Math.min(pct, DEVIATION_FULL_SCALE)),
    afOver: pct > DEVIATION_FULL_SCALE,
    afDeviation: Math.max(0, pct),
    devBar: deviationBar(pct),
    rfDbuvA: round1(Math.max(0, s.rssiA)),
    rfDbuvB: round1(Math.max(0, s.rssiB)),
    lineOn: s.lineOn,
    comOn: s.comOn,
    gpiOn: s.gpiOn,
    batteryValid: s.batteryActive && s.batteryOk,
    toneSquelchReceived: s.tsqReceived,
  };
}

// ------------------------------------------------------------------- unit data

/**
 * CONFIG (main processor), 12 bytes. The frequency range and tuning step are
 * big-endian; the outputs word at [1] has its low byte first.
 */
export function decodeConfig(p) {
  if (!p || p.length < 12) return null;
  const out = p.readUInt16LE(1);
  return {
    hwType: p[0],
    out,
    lineOutXlr: !!(out & 0x001),
    lineOutTransformer: !!(out & 0x002),
    lineOutUnbalanced: !!(out & 0x004),
    comOutXlr: !!(out & 0x010),
    comOutTransformer: !!(out & 0x020),
    comOutUnbalanced: !!(out & 0x040),
    gpiOut: !!(out & 0x100),
    aesOut: !!(out & 0x200),
    ethersoundOut: !!(out & 0x400),
    ethernet: !!(out & 0x800),
    sigProcessing: p[3],
    minFreqMHz: p.readUInt16BE(4),
    maxFreqMHz: p.readUInt16BE(6),
    pllStepHz: p.readUInt16BE(8),
    chMemGroups: p[10],
    chMemChannels: p[11],
  };
}

/** The options a unit is fitted with, by name. */
export function optionsText(c) {
  if (!c) return null;
  const parts = [
    (c.lineOutUnbalanced || c.lineOutXlr) && 'LINE',
    c.lineOutTransformer && 'Line trafo',
    (c.comOutUnbalanced || c.comOutXlr) && 'COM',
    c.comOutTransformer && 'COM trafo',
    c.gpiOut && 'GPI',
    (c.sigProcessing & 0x02) !== 0 && 'DSP',
    c.ethersoundOut && 'Ethersound',
    c.aesOut && 'AES-EBU',
    c.ethernet && 'Ethernet',
  ].filter(Boolean);
  return parts.join(', ');
}

/** Whether the unit has a LINE output, and a COM output. */
export const hasLineOut = (c) => !!c && (c.out & 0x007) !== 0;
export const hasComOut = (c) => !!c && (c.out & 0x070) !== 0;

/** NR [00] reply: [00] then a 32-byte bitmap of enabled system codes. */
export function decodeEnabledNr(p) {
  if (!p || p.length < 33) return null;
  const out = [];
  for (let i = 0; i < 32; i++) for (let b = 0; b < 8; b++) if (p[1 + i] & (1 << b)) out.push(i * 8 + b);
  return out;
}

/**
 * Antenna bias: low nibble booster A, high nibble booster B. In each: 0x1 the booster's switch is on,
 * 0x2 the booster is activated from the remote control (what a write sets), 0x4 its voltage is right,
 * 0x8 its current is right. The last two mean something only while the switch is on.
 */
export function decodeAbias(p) {
  if (!p || p.length < 1) return null;
  const n = (v) => ({ on: !!(v & 1), onFromRemote: !!(v & 2), ok: !!(v & 4), currentOk: !!(v & 8) });
  return { a: n(p[0] & 0x0f), b: n(p[0] >> 4) };
}

/** A write: bit 0 activates booster A, bit 1 booster B. */
export const encodeAbias = (a, b) => Buffer.from([(a ? 1 : 0) | (b ? 2 : 0)]);

/** Secondary processor: [0] temperature in °C (signed), [1] fan bits. */
export function decodeTempSi(p) {
  if (!p || p.length < 2) return null;
  return {
    temperature: p.readInt8(0),
    fan1Active: !!(p[1] & 1), fan1Error: !!(p[1] & 2),
    fan2Active: !!(p[1] & 4), fan2Error: !!(p[1] & 8),
  };
}

// ------------------------------------------------------------------- enums

export const SQUELCH_LABELS = [
  'OFF', '-6.0', '-3.0', '0.0', '1.0', '2.0', '3.0', '4.0', '5.0', '6.0', '7.0', '8.0', '9.0', '10.0', '11.0',
  '12.0', '13.0', '14.0', '15.0', '16.0', '17.0', '18.0', '19.0', '20.0', '21.0', '22.0', '23.0', '24.0', '25.0',
  '26.0', '27.0', '28.0', '29.0', '30.0', '32.0', '34.0', '36.0', '38.0', '40.0', '42.0', '44.0', '46.0', '48.0',
  '50.0', '52.0', '54.0', '56.0', '58.0', '60.0',
];

export const TSQ_MODES = ['OFF', 'ON', 'ADV'];
/** Maximum output level by code 0..2. */
export const OUT_LEVELS = ['0 dBu', '6 dBu', '12 dBu'];
/** The same codes on an MRK960 from firmware 1.1.0.H, whose outputs run 6 dB higher. */
export const OUT_LEVELS_HIGH = ['6 dBu', '12 dBu', '18 dBu'];
/** RSSI detector by code as the receiver reports it. Only the first three are ever set. */
export const RSSI_DETECTOR_NAMES = ['Normal', 'Min', 'Max', 'Mean'];
export const RSSI_DETECTORS = RSSI_DETECTOR_NAMES.slice(0, 3);
export const WORD_CLOCK = ['None', 'ExtLock', 'Int48KHz'];

const NR_NAMES = {
  0: 'FLAT', 1: 'NONE', 11: 'ENR', 16: 'FLAT', 17: 'NONE', 18: 'NONE-d75', 19: 'RAW', 20: 'IFB-Wisy',
  21: 'ENS IFB-Wisy', 22: 'ENS-Wisy', 23: 'JNS-Wisy', 24: 'JNR Wisy', 25: 'JNC Wisy', 26: 'NR-Wisy', 27: 'ENR-Wisy',
  28: 'ENC-Wisy', 29: 'ENR-1.2', 30: 'ENC-1.2', 32: 'SEN', 33: 'SU', 34: 'SK', 35: 'SR', 36: 'AL', 37: 'AT',
  38: 'EVO', 39: 'SEN-d0', 40: 'OVL', 41: 'Q5X', 48: '3xIFB', 254: 'Autosetup', 255: '-',
};

/** What a system code without a name of its own is called (the same text for every such code). */
export const NR_UNNAMED = '00?';

/**
 * Display name of an NR system code. Below 240 the top bit is a flag and not part of the system's number.
 * A code with no name of its own reads as NR_UNNAMED, as Wisycom Manager shows it; in a list of choices
 * nrLabels tells such codes apart by their number.
 */
export function nrName(code) {
  if (code === null || code === undefined) return null;
  const n = code < 240 ? code & 0x7f : code;
  return NR_NAMES[n] ?? NR_UNNAMED;
}

/**
 * Labels for a list of NR codes, one per code and all different: where two
 * codes share a name (FLAT and NONE each exist twice), every one of them gets
 * its code appended. Returns a Map code -> label.
 */
export function nrLabels(codes) {
  const count = new Map();
  for (const c of codes) count.set(nrName(c), (count.get(nrName(c)) ?? 0) + 1);
  return new Map(codes.map((c) => [c, count.get(nrName(c)) > 1 ? `${nrName(c)} (${c})` : nrName(c)]));
}

// Tone squelch by NR system. A receiver model knows a fixed set of systems;
// of those, some can run tone squelch in its plain mode (ON), some in its
// advanced mode (ADV), some in neither.
const NR_KNOWN = {
  mrk960: new Set([17, 18, 19, 22, 23, 24, 25, 27, 28, 32, 33, 34, 35, 36, 38, 39, 41]),
  mrk950: new Set([1, 11, 17, 27, 28, 32, 33, 34, 35, 36, 38]),
};
const TSQ_ON_SYSTEMS = new Set([20, 21, 22, 23, 24, 25, 27, 28, 29, 30]);
const TSQ_ADV_SYSTEMS = new Set([...TSQ_ON_SYSTEMS, 32, 39]);

/**
 * The tone squelch modes (of TSQ_MODES) a receiver of this model can use with an NR system. A system that is
 * not in the unit's list of enabled systems, or that the model does not know, has none; any other has OFF first.
 */
export function tsqModesFor(nr, isMrk960, enabled) {
  if (!enabled || !enabled.includes(nr)) return [];
  if (!NR_KNOWN[isMrk960 ? 'mrk960' : 'mrk950'].has(nr)) return [];
  const modes = ['OFF'];
  if (TSQ_ON_SYSTEMS.has(nr)) modes.push('ON');
  if (TSQ_ADV_SYSTEMS.has(nr)) modes.push('ADV');
  return modes;
}
