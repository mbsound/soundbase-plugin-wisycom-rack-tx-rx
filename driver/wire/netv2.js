// NETv2 messages: the command set most Wisycom rack units speak.
//
//   [0] source   [1] destination (bus address)   [2] token   [3] payload size
//   [4] status   [5] command   [6..] payload   [last] XOR of every byte before it
//
// The controller's source address is 0xFE. A reply carries the request's token.
// Status in a reply: 0x40 = command acknowledged, 0x80 = event the unit sent on
// its own, low six bits = response code (0 = OK).

export const PC_ADDRESS = 0xfe;
export const BROADCAST = 0xff;
export const MAX_PAYLOAD = 57;
// a received message of this many bytes or more is not accepted
export const MAX_RECEIVED = 64;

export const STATUS_ACK = 0x40;
export const STATUS_EVENT = 0x80;
export const RESPONSE_CODE_MASK = 0x3f;

export const CMD = Object.freeze({
  OPEN: 0x00,
  CLOSE: 0x01,
  ID: 0x02,
  SERIAL: 0x03,
  WHO: 0x04,
  APP_VERSION: 0x06,
  BOOT_VERSION: 0x07,
  STATUS_EXT: 0x0c,
  STATUS: 0x0d,
  EVENTS: 0x0e,
  ERRORS: 0x0f,
  BLINK: 0x12,
  NAME: 0x20,
  TUNE_CHANNEL: 0x22,
  TUNE_FREQUENCY: 0x23,
  CONFIG: 0x24,
  DISPLAY: 0x27,
  LOCK: 0x28,
  TEMPERATURE: 0x2f,
  VOLTAGES: 0x44,
  LINK: 0x55,
  SAVE_PARAM: 0x59,
  AUTOSTATUS: 0x5c,
  ANTENNA: 0x5d,
  DATA_LIST: 0x6b,
});

export function checksum(bytes, end = bytes.length) {
  let x = 0;
  for (let i = 0; i < end; i++) x ^= bytes[i];
  return x;
}

/** Builds one message (unframed). */
export function build({ src = PC_ADDRESS, dst, token, status = 0, cmd, payload = Buffer.alloc(0) }) {
  const p = Buffer.from(payload);
  if (p.length > MAX_PAYLOAD) throw new RangeError(`NETv2 payload of ${p.length} bytes exceeds ${MAX_PAYLOAD}`);
  const m = Buffer.alloc(7 + p.length);
  m[0] = src;
  m[1] = dst;
  m[2] = token & 0xff;
  m[3] = p.length;
  m[4] = status;
  m[5] = cmd;
  p.copy(m, 6);
  m[m.length - 1] = checksum(m, m.length - 1);
  return m;
}

/** Parses one unframed message, or returns null when it is not a valid NETv2 message (7 to 63 bytes). */
export function parse(m) {
  if (m.length < 7 || m.length >= MAX_RECEIVED) return null;
  const size = m[3];
  if (m.length !== 7 + size) return null;
  if (checksum(m, m.length - 1) !== m[m.length - 1]) return null;
  return {
    protocol: 'netv2',
    src: m[0],
    dst: m[1],
    token: m[2],
    status: m[4],
    cmd: m[5],
    payload: m.subarray(6, 6 + size),
    isAck: (m[4] & STATUS_ACK) !== 0,
    isEvent: (m[4] & STATUS_EVENT) !== 0,
    code: m[4] & RESPONSE_CODE_MASK,
  };
}
