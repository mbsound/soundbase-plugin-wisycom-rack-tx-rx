// What the MRK980 shows for the values its parameter table carries as bare numbers:
// squelch steps, compander names and which combinations of compander, bandwidth and
// tone squelch the receiver takes, the zoning inputs, and the texts of a receiver's card.

/** RF squelch: the level in dBuV of each of the 49 steps; step 0 is squelch off. */
export const SQUELCH_DBUV = [
  -10, -6, -3, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
  26, 27, 28, 29, 30, 32, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56, 58, 60,
];

/** The RF squelch steps as [step, text]: OFF, then each level with one decimal. */
export const SQUELCH_ENUM = SQUELCH_DBUV.map((v, i) => [i, i === 0 ? 'OFF' : `${v.toFixed(1)} dBuV`]);

/** Noise squelch steps as [step, text]. */
export const NOISE_SQUELCH_ENUM = [[0, 'OFF'], [1, '1'], [2, '2'], [3, '3'], [4, '4']];

const COMPANDER_NAMES = {
  0: 'FLAT', 1: 'NONE', 11: 'ENR', 16: 'FLAT', 17: 'NONE', 18: 'NONE-d75', 19: 'RAW', 20: 'IFB-Wisy', 21: 'ENS IFB-Wisy',
  22: 'ENS-Wisy', 23: 'JNS-Wisy', 24: 'JNR Wisy', 25: 'JNC Wisy', 26: 'NR-Wisy', 27: 'ENR-Wisy', 28: 'ENC-Wisy',
  29: 'ENR-1.2', 30: 'ENC-1.2', 32: 'SEN', 33: 'SU', 34: 'SK', 35: 'SR', 36: 'AL', 37: 'AT', 38: 'EVO', 39: 'SEN-d0',
  40: 'OVL', 41: 'Q5X', 48: '3xIFB', 254: 'Autosetup', 255: '-',
};

/** The name of a compander number; numbers below 240 are named by their low seven bits. */
export function companderName(id) {
  if (!Number.isInteger(id)) return null;
  let n = id & 0xff;
  if (n < 240) n &= 0x7f;
  return COMPANDER_NAMES[n] ?? '00?';
}

/** Bytes in the unit's list of fitted companders. */
export const COMPANDER_LIST_BYTES = 32;

/** The compander numbers a unit lists as fitted: bit b of byte n stands for compander n * 8 + b. Null when the list is too short. */
export function fittedCompanders(bytes) {
  if (!bytes || bytes.length < COMPANDER_LIST_BYTES) return null;
  const out = [];
  for (let n = 0; n < COMPANDER_LIST_BYTES; n++) for (let b = 0; b < 8; b++) if (bytes[n] & (1 << b)) out.push(n * 8 + b);
  return out;
}

/** The fitted companders as [number, name]; a name two of them share has the number added so each can be picked. */
export function companderChoices(ids) {
  const names = ids.map(companderName);
  return ids.map((id, i) => [id, names.indexOf(names[i]) !== names.lastIndexOf(names[i]) ? `${names[i]} (${id})` : names[i]]);
}

const BOTH = 3, WIDE = 2;
// compander number -> { bands: bit 0 narrow, bit 1 wide; on / adv: tone squelch ON / ADV usable }
const COMPANDERS = {
  16: { bands: WIDE }, 17: { bands: WIDE }, 18: { bands: WIDE }, 19: { bands: BOTH },
  22: { bands: BOTH, on: true, adv: true }, 24: { bands: BOTH, on: true, adv: true }, 25: { bands: BOTH, on: true, adv: true },
  27: { bands: BOTH, on: true, adv: true }, 28: { bands: BOTH, on: true, adv: true }, 29: { bands: BOTH, on: true, adv: true },
  30: { bands: BOTH, on: true, adv: true }, 32: { bands: WIDE, adv: true }, 33: { bands: WIDE }, 34: { bands: WIDE },
  35: { bands: WIDE }, 36: { bands: WIDE }, 38: { bands: WIDE }, 39: { bands: WIDE, adv: true }, 40: { bands: WIDE }, 41: { bands: WIDE },
};

export const BAND = { NARROW: 0, WIDE: 1 };
export const TSQ = { OFF: 0, ON: 1, ADV: 2 };

/**
 * Whether a compander works with a receiver bandwidth (0 narrow, 1 wide). A compander with no entry
 * is only ever used with the wide bandwidth.
 */
export function companderTakesBand(compander, band) {
  const c = COMPANDERS[compander];
  if (!c) return band === BAND.WIDE;
  return !!(c.bands & (band === BAND.NARROW ? 1 : 2));
}

/** True when the compander has an entry of its own (bandwidths and tone squelch modes are known for it). */
export const companderListed = (compander) => !!COMPANDERS[compander];

/** Whether a tone squelch mode (0 OFF, 1 ON, 2 ADV) can be chosen with a compander; one with no entry takes every mode. */
export function companderTakesTsq(compander, tsq) {
  const c = COMPANDERS[compander];
  if (!c || tsq === TSQ.OFF) return true;
  return tsq === TSQ.ON ? !!c.on : tsq === TSQ.ADV ? !!c.adv : false;
}

/** The zoning inputs a receiver can be enabled on: [property id, label, bit]. */
export const ZONING_INPUTS = [
  ['ZoningRx1In34', 'Zoning RX1 input 3/4', 0x0001],
  ['ZoningRx1In56', 'Zoning RX1 input 5/6', 0x0002],
  ['ZoningRx2In34', 'Zoning RX2 input 3/4', 0x0100],
  ['ZoningRx2In56', 'Zoning RX2 input 5/6', 0x0200],
];

/** The first firmware that has zoning: its settings are offered from this version on. */
export const ZONING_SINCE = '2.2-rc19';

/** External DC alarm: the threshold is 12 V to the table's maximum in steps of 0.1 V; 0 on the wire is alarm off. */
export const DC_ALARM_MIN_V = 12;

/** An optical power reading as text: milliwatts, with dBm when above zero. */
export function opticalText(mw) {
  if (typeof mw !== 'number' || !Number.isFinite(mw)) return null;
  return mw > 0 ? `${mw.toFixed(2)} mW; ${(10 * Math.log10(mw)).toFixed(1)} dBm` : `${mw.toFixed(2)} mW`;
}

const two = (n) => String(n).padStart(2, '0');

/** The memory channel a receiver is tuned to, as its card shows it. */
export function tunedText(group, channel, syncGroup) {
  if (!Number.isInteger(group) || !Number.isInteger(channel)) return null;
  return group === syncGroup ? 'SYNC' : `CH: ${two(channel)} GR: ${two(group)}`;
}

/** The noise squelch step as the card shows it. */
export function noiseSquelchText(step) {
  if (!Number.isInteger(step)) return null;
  return `NSQ: ${NOISE_SQUELCH_ENUM.find((e) => e[0] === step)?.[1] ?? '-'}`;
}
