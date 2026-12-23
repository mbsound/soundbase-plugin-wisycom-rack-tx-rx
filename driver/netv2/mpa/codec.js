// MPA221 message payloads: what each command sends and how each reply reads.
//
// The MPA221 is a two-channel RF power amplifier for in-ear monitor
// transmitters. It speaks NETv2, big-endian. The unit itself (supply, display,
// temperatures, power-limit profiles) answers on bus address 0; amplifier
// channel 1 answers on bus address 0 and channel 2 on bus address 1. A channel
// has no frequency control of its own: it follows the carrier at its input and
// reports the frequency it is tuned to.

export const CMD = Object.freeze({
  OPEN: 0x00,
  CLOSE: 0x01,
  ID: 0x02,
  WHO: 0x04,
  VERSIONS: 0x06,
  EVENTS: 0x0e, // payload [0xff] the unit's, [channel] a channel's
  ERRORS: 0x0f, // payload [0xff] the unit's, [channel] a channel's
  STATUS_EXT: 0x0c, // unit + both channels
  STATUS: 0x0d, // one channel
  NAME: 0x20,
  TUNE_FREQ: 0x23,
  CONFIG: 0x24,
  DISPLAY: 0x27,
  LOCK: 0x28,
  TEMPERATURE: 0x2f,
  CURRENTS: 0x3c,
  RF_POWER: 0x3e,
  RF_MEASURED: 0x3f,
  VOLTAGES: 0x44,
  POWER_LIMIT: 0x48, // sub 0 selected profile, 1 profile name, 2 profile record
  EXT_ANT_MEAS: 0x53,
  SAVE: 0x59, // stores the addressed processor's or channel's settings
  ANTENNA_MATRIX: 0x5d, // sub 0: RF outputs combined
  POWER_ON_STARTUP: 0x5e,
  SERVICE: 0xfd, // sub 39: one entry of the power table
});

/** Opens the session in which the unit answers the power-table read. Used for that read only. */
export const SERVICE_PASSWORD = 'WISDEBUG';
export const POWER_TABLE_SUB = 39;
export const POWER_TABLE_SIZE = 16;
/** Events and errors are asked for the unit itself with this in place of a channel number. */
export const UNIT_SELECTOR = 0xff;
/** Events after which settings are read again: 1 = a channel's settings changed, 3 = its frequency or power changed. */
export const EVENT_CHANNEL_CHANGED = 1;
export const EVENT_TUNING_CHANGED = 3;
/** The lowest unit version this driver works with. */
export const MIN_UNIT_VERSION = Object.freeze({ major: 1, minor: 0 });
/** The forward / reflected power bar runs from 3 mW to 3 W on a logarithmic scale. */
export const BAR_MIN_MW = 3;
export const BAR_MAX_MW = 3000;
/** A power in mW as the bar draws it: dB over 1 mW, held inside the bar's range. */
export function barDb(mw) {
  const v = Math.min(BAR_MAX_MW, Math.max(BAR_MIN_MW, Number(mw) || 0));
  return Math.round(10 * Math.log10(v) * 100) / 100;
}
export const BAR_SCALE = Object.freeze({ min: barDb(BAR_MIN_MW), max: barDb(BAR_MAX_MW) });

export const PROFILE_COUNT = 4;
export const PROFILE_RECORDS = 8;
export const NAME_SIZE = 12;
export const CHANNEL_ADDRESSES = [0, 1];
export const UNIT_ADDRESS = 0;

export const OUT_PROTECTION = ['None', 'Antenna mismatch', 'Power reduced'];
export const VALID_FREQ = ['Unknown', 'Out of range', 'Not allowed', 'OK'];
export const INPUT_SIGNAL = ['No signal', 'Read error', 'Low', 'High', 'Not stable', 'Valid'];

const enumText = (list, v) => list[v] ?? `Unknown (${v})`;

/** Tuned frequency: three bytes, most significant first, in 250 Hz steps. */
export function readFreq(p, o = 0) {
  if (!p || p.length < o + 3) return null;
  return ((p[o] << 16) | (p[o + 1] << 8) | p[o + 2]) * 250;
}

export function encodeFreq(hz) {
  const v = Math.round(hz / 250);
  return Buffer.from([(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
}

/** One channel's status block (13 bytes). */
export function parseTxStatus(p, o = 0) {
  if (!p || p.length < o + 13) return null;
  const f = p[o];
  return {
    eventsPending: !!(f & 0x01),
    errorsPending: !!(f & 0x02),
    txOn: !!(f & 0x04),
    rfOn: !!(f & 0x08),
    outProtection: (f & 0x30) >> 4,
    validFreq: (f & 0xc0) >> 6,
    inputSignal: p[o + 1] & 0x07,
    forwardMw: p.readUInt16BE(o + 2),
    reflectedMw: p.readUInt16BE(o + 4),
    antennaMw: p.readUInt16BE(o + 6),
    swr: p.readUInt16BE(o + 8) / 100,
    frequencyHz: readFreq(p, o + 10),
  };
}

export function encodeTxStatus(s) {
  const b = Buffer.alloc(13);
  b[0] = (s.eventsPending ? 1 : 0) | (s.errorsPending ? 2 : 0) | (s.txOn ? 4 : 0) | (s.rfOn ? 8 : 0)
    | ((s.outProtection ?? 0) & 3) << 4 | ((s.validFreq ?? 3) & 3) << 6;
  b[1] = (s.inputSignal ?? 5) & 7;
  b.writeUInt16BE(s.forwardMw ?? 0, 2);
  b.writeUInt16BE(s.reflectedMw ?? 0, 4);
  b.writeUInt16BE(s.antennaMw ?? 0, 6);
  b.writeUInt16BE(Math.round((s.swr ?? 0) * 100), 8);
  encodeFreq(s.frequencyHz ?? 0).copy(b, 10);
  return b;
}

/** The unit's own status (3 bytes). */
export function parseMainStatus(p, o = 0) {
  if (!p || p.length < o + 3) return null;
  const a = p[o], b = p[o + 1], c = p[o + 2];
  return {
    eventsPending: !!(a & 0x01),
    errorsPending: !!(a & 0x02),
    bootFailed: !!(a & 0x04),
    locked: !!(a & 0x08),
    primarySupply: !!(a & 0x10),
    secondarySupply: !!(a & 0x20),
    primaryAlarm: !!(a & 0x40),
    secondaryAlarm: !!(a & 0x80),
    overTempAlarm: !!(b & 0x01),
    txOffTempWarning: !!(b & 0x02),
    txOffTempAlarm: !!(b & 0x04),
    ledRed: !!(c & 0x01),
    ledYellow: !!(c & 0x02),
  };
}

export function encodeMainStatus(s) {
  return Buffer.from([
    (s.eventsPending ? 0x01 : 0) | (s.errorsPending ? 0x02 : 0) | (s.locked ? 0x08 : 0) | (s.primarySupply ? 0x10 : 0) | (s.secondarySupply ? 0x20 : 0)
      | (s.primaryAlarm ? 0x40 : 0) | (s.secondaryAlarm ? 0x80 : 0),
    (s.overTempAlarm ? 1 : 0) | (s.txOffTempWarning ? 2 : 0) | (s.txOffTempAlarm ? 4 : 0),
    (s.ledRed ? 1 : 0) | (s.ledYellow ? 2 : 0),
  ]);
}

/** Status extended: the unit's 3 bytes, then channel 1 at 3 and channel 2 at 16 (29 bytes). */
export function parseStatusExt(p) {
  if (!p || p.length < 3) return null;
  const main = parseMainStatus(p, 0);
  const tx = p.length === 29 ? [parseTxStatus(p, 3), parseTxStatus(p, 16)] : null;
  return { main, tx };
}

/** A name reply: at least 12 bytes, anything shorter is not a name. */
export function parseNameReply(p) {
  return p && p.length >= NAME_SIZE ? parseName(p) : null;
}

/** A 12-character name; unprintable bytes read as spaces, trailing spaces dropped. */
export function parseName(p, size = NAME_SIZE) {
  if (!p) return null;
  let s = '';
  for (let i = 0; i < Math.min(size, p.length); i++) {
    const c = p[i];
    s += c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : ' ';
  }
  return s.replace(/\s+$/, '');
}

/** The characters a name may hold: letters, digits, underscore, hyphen and space. */
export const NAME_CHARS = '^[a-zA-Z0-9_\\- ]*$';

/** A name as the unit takes it: its allowed characters only, at most 12 of them, sent as typed and not filled out. */
export function encodeName(name, size = NAME_SIZE) {
  const clean = String(name ?? '').replace(/[^a-zA-Z0-9_\- ]/g, '').slice(0, size);
  return Buffer.from(clean, 'latin1');
}

/** An events or errors reply: whose it is (0xff the unit, else the channel number), then one code per byte. */
export function parseCodes(p) {
  if (!p || p.length < 1) return null;
  return { selector: p[0], codes: [...p.subarray(1)] };
}

/** One power-table entry: [39, index, power u16 mW]. An entry of 0 mW or outside the table is not an entry. */
export function parsePowerTableEntry(p) {
  if (!p || p.length < 4 || p[0] !== POWER_TABLE_SUB) return null;
  const index = p[1], mw = p.readUInt16BE(2);
  if (index >= POWER_TABLE_SIZE || mw <= 0) return null;
  return { index, mw };
}

/** Set RF power: u16 mW, then (when present) 1 = amplifier powered. */
export function parseRfPower(p) {
  if (!p || p.length < 2) return null;
  return { mw: p.readUInt16BE(0), powered: p.length >= 3 ? p[2] === 1 : null };
}

export function encodeRfPower(mw) {
  const b = Buffer.alloc(2);
  b.writeInt16BE(Math.max(0, Math.min(0x7fff, Math.round(mw))), 0);
  return b;
}

/** Measured RF (exactly 8 bytes): transmitted, reflected, external antenna attenuation (sent in 0.5 dB steps), antenna. */
export function parseRfMeasured(p) {
  if (!p || p.length !== 8) return null;
  return {
    transmittedMw: p.readUInt16BE(0),
    reflectedMw: p.readUInt16BE(2),
    antennaAttenuationDb: p.readUInt16BE(4) / 2,
    antennaMw: p.readUInt16BE(6),
  };
}

/** Configuration (8 bytes): hardware type, boards, outputs, frequency range in MHz. */
export function parseConfig(p) {
  if (!p || p.length !== 8) return null;
  return {
    hwType: p[0],
    boards: p.readUInt16BE(1),
    outputs: p[3],
    minMHz: p.readUInt16BE(4),
    maxMHz: p.readUInt16BE(6),
  };
}

/** Temperatures (2 bytes, signed °C): microcontroller, RF amplifier. */
export function parseTemperature(p) {
  if (!p || p.length !== 2) return null;
  return { microC: p.readInt8(0), amplifierC: p.readInt8(1) };
}

export const VOLTAGE_KEYS = ['extDcPrimary', 'extDcSecondary', 'p3v3', 'p5', 'p12', 'p12f', 'p8Tx1', 'p8Tx2'];
export const VOLTAGE_LABELS = ['External DC PRI', 'External DC SEC', '+3v3 Main (+3v3)', '+5v Main (+5v)', 'Main RAW (+12v)', '+12v Main (+12v)', 'TX1 RF amplifier (+8v)', 'TX2 RF amplifier (+8v)'];

/** Supply voltages (exactly 16 bytes): eight i16 in mV. */
export function parseVoltages(p) {
  if (!p || p.length !== 16) return null;
  const out = {};
  VOLTAGE_KEYS.forEach((k, i) => { out[k] = Math.round(p.readInt16BE(i * 2)) / 1000; });
  return out;
}

export const CURRENT_KEYS = ['drain1A', 'drain1B', 'drain2A', 'drain2B', 'drain3A', 'drain3B', 'drain4A', 'drain4B', 'main'];
// drains 1 and 2 belong to channel 1's amplifier, drains 3 and 4 to channel 2's
export const CURRENT_LABELS = ['TX1-1A', 'TX1-1B', 'TX1-2A', 'TX1-2B', 'TX2-1A', 'TX2-1B', 'TX2-2A', 'TX2-2B', 'Main raw'];

/** Currents (exactly 18 bytes): nine i16 in mA. */
export function parseCurrents(p) {
  if (!p || p.length !== 18) return null;
  const out = {};
  CURRENT_KEYS.forEach((k, i) => { out[k] = p.readInt16BE(i * 2); });
  return out;
}

/** Display: [timeout s, brightness 1..15]. */
export function parseDisplay(p) {
  if (!p || p.length !== 2) return null;
  return { timeoutS: p[0], brightness: p[1] };
}

export const BRIGHTNESS = { min: 1, max: 15 };
/** Display timeouts the unit offers: 5..60 s in 5 s steps, then 70..120 s in 10 s steps. */
export const DISPLAY_TIMEOUTS = [
  ...Array.from({ length: 12 }, (_, i) => 5 + i * 5),
  ...Array.from({ length: 6 }, (_, i) => 70 + i * 10),
];

export function snapTimeout(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DISPLAY_TIMEOUTS[0];
  return DISPLAY_TIMEOUTS.reduce((best, t) => (Math.abs(t - n) < Math.abs(best - n) ? t : best), DISPLAY_TIMEOUTS[0]);
}

/**
 * Versions reply: three 4-byte blocks (unit, application, DSP), each
 * [build, minor, major, -]; shown as vMAJOR.MINOR.0, the unit's with a
 * release-candidate suffix unless the build byte is 255, the others with the
 * build byte as a character when it is 0x30 or above. `unitNumbers` is the
 * unit version as numbers.
 */
export function parseVersions(p) {
  if (!p || p.length < 3) return null;
  const one = (o, release) => {
    if (p.length < o + 3) return null;
    const build = p[o];
    let s = `v${p[o + 2]}.${p[o + 1]}.0`;
    if (release) { if (build !== 0xff) s += `-rc${build}`; }
    else if (build >= 0x30) s += String.fromCharCode(build);
    return s;
  };
  return { unit: one(0, true), app: one(4, false), dsp: one(8, false), unitNumbers: { major: p[2], minor: p[1] } };
}

/** True when a unit version is below the lowest one this driver works with. */
export function versionTooOld(v, min = MIN_UNIT_VERSION) {
  if (!v) return false;
  return v.major < min.major || (v.major === min.major && v.minor < min.minor);
}

/** Power-limit replies, told apart by their first byte. */
export function parsePowerLimit(p) {
  if (!p || !p.length) return null;
  if (p[0] === 0 && p.length === 2) return { kind: 'selected', index: p[1] };
  if (p[0] === 1 && p.length === 14) return { kind: 'name', index: p[1], name: parseName(p.subarray(2), 12).trim() };
  if (p[0] === 2 && p.length === 9) return { kind: 'record', index: p[1], record: p[2], freqHz: p.readInt32BE(3), mw: p.readUInt16BE(7) };
  return null;
}

/**
 * The highest power a channel may be set to at a frequency, from the selected
 * power-limit profile: record i covers [previous record's frequency + 1, its own
 * frequency), the first from the unit's lowest frequency. A record outside the
 * unit's range ends the profile. 0 = no record covers the frequency.
 */
export function maxPowerOnFreq(records, freqHz, minHz, maxHz) {
  let lo = minHz;
  for (const r of records) {
    if (!r || r.freqHz < minHz || r.freqHz > maxHz) break;
    if (freqHz >= lo && freqHz < r.freqHz) return r.mw;
    lo = r.freqHz + 1;
  }
  return 0;
}

export const describe = {
  outProtection: (v) => enumText(OUT_PROTECTION, v),
  validFreq: (v) => enumText(VALID_FREQ, v),
  inputSignal: (v) => enumText(INPUT_SIGNAL, v),
};
