// NETv21 messages: the newer command set (receivers and transmitters with a
// parameter table, and units that bridge to others).
//
//   [0] checksum   [1] protocol flags   [2] source   [3] destination   [4] token
//   [5] status   [6] group   [7] command   [8..9] payload size (u16 LE)   [10..] payload
//
// Protocol flag 0x40 = an XOR checksum of bytes 1..end is in byte 0; the
// controller sends 0 (no checksum) and accepts either. Status bits as in NETv2,
// plus 0xC0 = acknowledgement of an event.

export const HEADER_SIZE = 10;
export const MAX_SIZE = 16384;
export const FLAG_XOR = 0x40;
export const PC_ADDRESS = 0xfe;

export const GROUP = Object.freeze({
  SYSTEM: 0x00,
  BOOTLOADER: 0x01,
  CONTROL: 0x02,
  POWER_LINE: 0x03,
  PRESETS: 0x04,
  NET: 0x05,
  DATA_LIST: 0x40,
  CHANNEL_MEMORY: 0x41,
  NETV2: 0x42,
  ALARM: 0x43,
  SERVICE: 0xfe,
});

export const SYSTEM = Object.freeze({
  OPEN: 0, CLOSE: 1, ID: 2, SERIAL: 3, PRODUCT_NAME: 4, WHO: 5, PASSWORD: 6, APP_VERSION: 7,
  BOOT_VERSION: 8, ECHO: 9, STATUS: 10, STATUS_EXT: 11, ERROR: 12, EVENT: 13, RESET: 14, CONFIG: 15, PING: 19,
});

export const DATA_LIST = Object.freeze({ VERSION: 0, DATA: 1 });

/** Builds one message (unframed). */
export function build({ flags = 0, src = PC_ADDRESS, dst, token, status = 0, group, cmd, payload = Buffer.alloc(0) }) {
  const p = Buffer.from(payload);
  if (p.length + HEADER_SIZE > MAX_SIZE) throw new RangeError('NETv21 message too large');
  const m = Buffer.alloc(HEADER_SIZE + p.length);
  m[1] = flags;
  m[2] = src;
  m[3] = dst;
  m[4] = token & 0xff;
  m[5] = status;
  m[6] = group;
  m[7] = cmd;
  m.writeUInt16LE(p.length, 8);
  p.copy(m, HEADER_SIZE);
  if (flags & FLAG_XOR) {
    let x = 0;
    for (let i = 1; i < m.length; i++) x ^= m[i];
    m[0] = x;
  }
  return m;
}

/** Parses one unframed message, or returns null when it is not a valid NETv21 message. */
export function parse(m) {
  // a received message is shorter than MAX_SIZE bytes
  if (m.length < HEADER_SIZE || m.length >= MAX_SIZE) return null;
  const size = m.readUInt16LE(8);
  // bytes after the declared payload are tolerated; the checksum still covers everything received
  if (m.length < HEADER_SIZE + size) return null;
  if (m[1] & FLAG_XOR) {
    let x = 0;
    for (let i = 1; i < m.length; i++) x ^= m[i];
    if (x !== m[0]) return null;
  }
  return {
    protocol: 'netv21',
    flags: m[1],
    src: m[2],
    dst: m[3],
    token: m[4],
    status: m[5],
    group: m[6],
    cmd: m[7],
    payload: m.subarray(HEADER_SIZE, HEADER_SIZE + size),
    isAck: (m[5] & 0x40) !== 0,
    isEvent: (m[5] & 0x80) !== 0,
    code: m[5] & 0x3f,
  };
}
