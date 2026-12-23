// Live readings from the units' status messages, mapped onto SoundBase meters.
//
// System command 11 (status, extended) to address 0 answers with the unit's main
// status followed by one block per channel. Block layouts:
//
//   receiver (MRK980, MCR54, MCR54-D): 2 header bytes, then one block per receiver; a block is
//     6 bytes of common data followed by 8 bytes of reading, or by scan data when the receiver
//     is scanning (MCR54 / MCR54-D: flags 0x20 frequency scan, 4 bytes; 0x40 group scan, 7 bytes;
//     MRK980: flags 0x20 scan, 4 bytes). Only a normal block (14 bytes) is a full reading; an MRK980
//     scan sample still gives the RF levels (see the MRK980 section below). The MRK980
//     appends, after the last block, 5 bytes per receiver: a zero marker, link margin A / B (dB),
//     noise A / B.
//     [0] flags: 0x04 PLL locked, 0x08 busy, 0x10 scan running, 0x60 scan mode, 0x80 powered on
//         (MCR54 / MCR54-D only: a receiver that is off reports meter floors)
//     [2] [3] RSSI A / B, dBuV (signed)   [4] [5] link margin A / B, dB
//     [6] 0x01 RF A on, 0x02 RF B on, 0x04 main output, 0x10 tone squelch set, 0x20 tone squelch received
//     [7] 0x01 transmitter battery valid
//     [8..9] audio deviation RMS, [10..11] audio deviation peak (u16, 32767 = 125 %)
//     [12] transmitter battery level, [13] transmitter battery percent
//   receiver (MPR60-IEM), 16 bytes: as above, but [0] flags 0x10 PLL locked, 0x20 busy,
//     0x80 scan data (a 10-byte scan block, not a reading); [6] 0x80 battery valid,
//     audio at [10..11]/[12..13], battery at [14]/[15]
//   transmitter (MTP60, MTP61, MTH610): main 4 bytes, then [0] 0x04 on air
//   portable unit (RPU500): main 4 bytes, transmitter block (8 bytes: [0] 0x08 on air,
//     [2..3] forward power, [4..5] reflected power, [6..7] SWR x100), receiver block
//     ([0] 0x01 receiver on, [2] RSSI dBuV signed, [3] link quality)

const DBUV_TO_DBM = 107;
const MARGIN_FULL_SCALE_DB = 50;
const MRK980_MARGIN_FULL_SCALE_DB = 70;

const pct = (marginDb, fullScale = MARGIN_FULL_SCALE_DB) => Math.round(Math.min(100, Math.max(0, (marginDb / fullScale) * 100)));

// Audio is reported as modulation deviation: 32767 counts = 125 %. The unit's own
// meter runs 0..125 % and marks over-modulation at a peak of 125 %. SoundBase's
// af is in dB, so the deviation is given against that full scale (125 % = 0 dB),
// with the percentages alongside.
export const DEVIATION_FULL_SCALE = 125;
export const deviationPercent = (raw) => Math.round((raw * DEVIATION_FULL_SCALE) / 32767);
export function deviationDb(percent) {
  if (!(percent > 0)) return -60;
  return Math.max(-60, Math.round(20 * Math.log10(percent / DEVIATION_FULL_SCALE) * 10) / 10);
}

function audio(m, rawRms, rawPeak) {
  const rms = deviationPercent(rawRms), peak = deviationPercent(rawPeak);
  m.af = deviationDb(rms);
  m.afPeakLevel = deviationDb(peak);
  m.afPeak = peak >= DEVIATION_FULL_SCALE;
  m.afDeviation = rms;
  m.afDeviationPeak = peak;
}

function receiverBlock(p, o, layout, { scale = MARGIN_FULL_SCALE_DB, margin = undefined } = {}) {
  const flags = p[o];
  const le = (i) => p.readUInt16LE(o + i);
  const rssiA = p.readInt8(o + 2), rssiB = p.readInt8(o + 3);
  const m = {
    rf1: rssiA - DBUV_TO_DBM,
    rf2: rssiB - DBUV_TO_DBM,
    div1: !!(p[o + 6] & 0x01),
    div2: !!(p[o + 6] & 0x02),
    pllLocked: !!(flags & (layout === 'mpr' ? 0x10 : 0x04)),
  };
  // null means an MRK980 margin block was absent or invalid, not zero quality.
  if (margin !== null) {
    const lqA = pct(margin ? margin[0] : p[o + 4], scale);
    const lqB = pct(margin ? margin[1] : p[o + 5], scale);
    Object.assign(m, { lqi: Math.max(lqA, lqB), lqiA: lqA, lqiB: lqB });
  }
  let battery = null;
  if (layout === 'mpr') {
    audio(m, le(10), le(12));
    if (p[o + 6] & 0x80) battery = { percent: p[o + 15] };
  } else {
    audio(m, le(8), le(10));
    if (p[o + 7] & 0x01) battery = { percent: p[o + 13] };
  }
  return { meters: m, battery };
}

// ---- MRK980 ----------------------------------------------------------------------------------------
//
// Each receiver's card shows RF A / B in dBuV on a 0..70 scale, the larger of the two link margins on a
// 0..70 dB scale, and deviation in percent on a 0..125 scale. Block byte [6] also carries 0x08 auxiliary
// output on; byte [7] bits 1..3 are the subcarrier indication (firmware 1.15-rc21 and later).

export const MRK980_RF_FULL_SCALE_DBUV = 70;
const SUBCARRIER = ['', 'T', '1', '2', '3', 'X'];
/** The tone a transmitter battery is drawn in: under 14 % red, under 26 % yellow, otherwise green. */
export const batteryTone = (percent) => (percent < 14 ? 'destructive' : percent < 26 ? 'warning' : 'success');

function mrk980Block(p, o, margin, { subcarrier }) {
  const flags = p[o];
  const rssiA = p.readInt8(o + 2), rssiB = p.readInt8(o + 3);
  const locked = !!(flags & 0x04);
  // RF levels and the PLL state are in every block, a scan sample included
  const m = { rf1: rssiA - DBUV_TO_DBM, rf2: rssiB - DBUV_TO_DBM, rfA: rssiA, rfB: rssiB, pllLocked: locked, pllUnlocked: !locked };
  if (flags & 0x20) {
    // a scan sample carries no reading: the over-deviation light is not lit by it, the other lights and the
    // battery are left out (they keep their last state); while the scan runs, deviation and link margin read zero
    m.afPeak = false;
    if (flags & 0x10) Object.assign(m, { af: -60, afPeakLevel: -60, afDeviation: 0, afDeviationPeak: 0, margin: 0, lqi: 0, lqiA: 0, lqiB: 0 });
    return { meters: m, battery: null };
  }
  Object.assign(m, {
    div1: !!(p[o + 6] & 0x01), div2: !!(p[o + 6] & 0x02),
    mainOut: !!(p[o + 6] & 0x04), auxOut: !!(p[o + 6] & 0x08),
    subcarrier: subcarrier ? SUBCARRIER[(p[o + 7] & 0x0e) >> 1] ?? '' : '',
  });
  // a missing or invalid margin block leaves the last margin standing
  if (margin) {
    const lqA = pct(margin[0], MRK980_MARGIN_FULL_SCALE_DB), lqB = pct(margin[1], MRK980_MARGIN_FULL_SCALE_DB);
    Object.assign(m, { margin: Math.min(MRK980_MARGIN_FULL_SCALE_DB, Math.max(margin[0], margin[1])), lqi: Math.max(lqA, lqB), lqiA: lqA, lqiB: lqB });
  }
  audio(m, p.readUInt16LE(o + 8), p.readUInt16LE(o + 10));
  const valid = !!(p[o + 7] & 0x01);
  const percent = p[o + 13];
  // a battery that is not valid is not shown at all
  m.batteryValid = valid;
  m.batteryTone = valid ? batteryTone(percent) : 'none';
  return { meters: m, battery: valid ? { percent } : null };
}

function decodeMrk980(payload, channelCount, opts) {
  const meters = {}, battery = {};
  const blocks = [];
  let o = 2;
  for (let i = 0; i < channelCount; i++) {
    if (o >= payload.length) break;
    const size = payload[o] & 0x20 ? 10 : 14;
    if (o + size > payload.length) break;
    blocks.push(o);
    o += size;
  }
  // [marker 0][margin A][margin B][noise A][noise B] per receiver, after the last block
  const margins = [];
  if (blocks.length === channelCount) {
    for (let i = 0; i < channelCount; i++) {
      if (o >= payload.length) break;
      const marker = payload[o++];
      if (marker !== 0 || o + 4 > payload.length) continue;
      margins[i] = [payload[o], payload[o + 1]];
      o += 4;
    }
  }
  blocks.forEach((at, i) => {
    const r = mrk980Block(payload, at, margins[i] ?? null, opts);
    meters[i + 1] = r.meters;
    if (r.battery) battery[i + 1] = r.battery;
  });
  return { meters, battery };
}

// Bytes a receiver block takes, and whether it holds a reading, by the flags of its first byte.
function rx14Size(flags, model) {
  if (model === 'mrk980') return flags & 0x20 ? { size: 10, reading: false } : { size: 14, reading: true };
  switch ((flags & 0x60) >> 5) {
    case 0: return { size: 14, reading: true };
    case 1: return { size: 10, reading: false };
    case 2: return { size: 13, reading: false };
    default: return { size: 6, reading: false };
  }
}

function decodeRx14(payload, channelCount, model) {
  const meters = {}, battery = {};
  const blocks = [];
  let o = 2;
  for (let i = 0; i < channelCount; i++) {
    if (o >= payload.length) break;
    const { size, reading } = rx14Size(payload[o], model);
    if (o + size > payload.length) break;
    blocks.push({ o, reading });
    o += size;
  }
  // MRK980: [marker 0][margin A][margin B][noise A][noise B] per receiver, after the last block
  const margins = [];
  if (model === 'mrk980' && blocks.length === channelCount) {
    for (let i = 0; i < channelCount; i++) {
      if (o >= payload.length) break;
      const marker = payload[o++];
      if (marker !== 0 || o + 4 > payload.length) continue;
      margins[i] = [payload[o], payload[o + 1]];
      o += 4;
    }
  }
  const scale = model === 'mrk980' ? MRK980_MARGIN_FULL_SCALE_DB : MARGIN_FULL_SCALE_DB;
  blocks.forEach(({ o: at, reading }, i) => {
    if (!reading) return;
    const r = receiverBlock(payload, at, 'rx', { scale, margin: model === 'mrk980' ? (margins[i] ?? null) : undefined });
    if (model !== 'mrk980' && !(payload[at] & 0x80)) {
      // A receiver that is off shows zero dBuV and zero deviation.
      // Send the corresponding dBm/dB floor explicitly: omitted channels retain old readings.
      meters[i + 1] = { rf1: -DBUV_TO_DBM, rf2: -DBUV_TO_DBM, lqi: 0, lqiA: 0, lqiB: 0,
        div1: false, div2: false, pllLocked: false, af: -60, afPeakLevel: -60,
        afPeak: false, afDeviation: 0, afDeviationPeak: 0 };
    } else meters[i + 1] = r.meters;
    if (r.battery) battery[i + 1] = r.battery;
  });
  return { meters, battery };
}

/**
 * Decodes a status-extended payload for a model's status layout.
 * @param {string} kind  'rx14' | 'mpr' | 'tx' | 'rpu'
 * @param {{ model?: string, subcarrier?: boolean }} [opts]  the product id, for the layouts that differ by product (rx14: 'mrk980' vs 'mcr54' / 'mcr54d');
 *   subcarrier: the unit's firmware reports the subcarrier indication (MRK980)
 * @returns {{ meters: Record<number, object>, battery: Record<number, object> }}
 */
export function decodeStatusExt(kind, payload, channelCount, { model = null, subcarrier = false } = {}) {
  const meters = {}, battery = {};
  if (!payload) return { meters, battery };
  if (kind === 'rx14') {
    if (model === 'mrk980') return decodeMrk980(payload, channelCount, { subcarrier });
    return decodeRx14(payload, channelCount, model);
  } else if (kind === 'mpr') {
    // a scan block (flags 0x80) is shorter than a reading and carries none
    if (payload.length >= 16 && !(payload[0] & 0x80)) {
      const r = receiverBlock(payload, 0, 'mpr');
      meters[1] = r.meters;
      if (r.battery) battery[1] = r.battery;
    }
  } else if (kind === 'tx') {
    if (payload.length >= 5) meters[1] = { txOn: !!(payload[4] & 0x04) };
  } else if (kind === 'rpu') {
    if (payload.length >= 12) {
      meters[1] = { txOn: !!(payload[4] & 0x08) };
      if (payload.length >= 16) {
        const o = 12;
        // An omitted channel retains its last reading, so explicitly clear it when off.
        meters[2] = (payload.readUInt16LE(o) & 0x01)
          ? { rf1: payload.readInt8(o + 2) - DBUV_TO_DBM, lqi: Math.min(100, payload[o + 3]) }
          : { rf1: -DBUV_TO_DBM, lqi: 0 };
      }
    }
  }
  return { meters, battery };
}
