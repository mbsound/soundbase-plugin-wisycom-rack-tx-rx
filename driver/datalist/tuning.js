// What a receiver unit says about its tuning in its configuration reply
// (NETv21 group 0, command 15, little-endian):
//
//   [0] receivers u8   [1] groups u8   [2] channels u8   [3..4] PLL step u16 (Hz)   [5] bands u8
//   then one entry per band:
//     'mcr54'   12 bytes: min i32, max i32, bandwidth i32 (all Hz)
//     'mrk980'  4 bytes: min u16, max u16 (MHz) when the rest of the reply is exactly bands x 4 bytes,
//               otherwise 8 bytes: min i32, max i32 (Hz)

const HEADER = 6;

/**
 * @param {Buffer} payload
 * @param {'mcr54'|'mrk980'} kind
 * @returns {{ receivers: number, groups: number, channels: number, pllStepHz: number,
 *   ranges: Array<{ min: number, max: number }> } | null}  ranges in Hz; null when the reply is not one of this kind
 */
export function decodeTuningConfig(payload, kind) {
  if (!payload || payload.length < HEADER) return null;
  const bands = payload[5];
  const out = {
    receivers: payload[0], groups: payload[1], channels: payload[2],
    pllStepHz: payload.readUInt16LE(3), ranges: [],
  };
  let at = HEADER;
  if (kind === 'mcr54') {
    if (payload.length - HEADER < bands * 12) return null;
    for (let i = 0; i < bands; i++, at += 12) out.ranges.push({ min: payload.readInt32LE(at), max: payload.readInt32LE(at + 4) });
  } else if (kind === 'mrk980') {
    const mhz = payload.length - HEADER === bands * 4;
    const stride = mhz ? 4 : 8;
    if (payload.length - HEADER < bands * stride) return null;
    for (let i = 0; i < bands; i++, at += stride) {
      out.ranges.push(mhz
        ? { min: payload.readUInt16LE(at) * 1e6, max: payload.readUInt16LE(at + 2) * 1e6 }
        : { min: payload.readInt32LE(at), max: payload.readInt32LE(at + 4) });
    }
  } else {
    return null;
  }
  return out.ranges.every((r) => r.max >= r.min && r.min > 0) ? out : null;
}
