// ADDP: the discovery protocol of Digi Ethernet modules, used by MRK920 racks.
//
// Request (UDP to 224.0.5.128:2362):  "DIGI" type u16 BE (1 = configuration request)
//                                     length u16 BE, then the target MAC (ff x6 = all)
// Reply (to the sender's port):       "DIGI" type u16 BE (2) length u16 BE, then fields
//                                     [code u8, length u8, value...]
// Fields used here: 1 MAC, 2 IP, 3 netmask, 4 product name, 11 gateway, 13 module firmware, 16 DHCP ("1" = on).
// A reply counts only when it carries all seven. The data connection is then made on TCP 2101.

import dgram from 'node:dgram';
import os from 'node:os';

export const ADDP_GROUP = '224.0.5.128';
export const ADDP_PORT = 2362;
export const MAGIC = 'DIGI';
export const TYPE = Object.freeze({ CONF_REQUEST: 1, CONF_REPLY: 2 });
export const FIELD = Object.freeze({ MAC: 1, IP: 2, NETMASK: 3, PRODUCT: 4, GATEWAY: 11, FIRMWARE: 13, DHCP: 16 });
const REQUIRED = [FIELD.MAC, FIELD.PRODUCT, FIELD.IP, FIELD.NETMASK, FIELD.GATEWAY, FIELD.FIRMWARE, FIELD.DHCP];

/** A configuration request for every module (or one MAC). */
export function buildConfRequest(mac = 'ff:ff:ff:ff:ff:ff') {
  const b = Buffer.alloc(14);
  b.write(MAGIC, 0, 'latin1');
  b.writeUInt16BE(TYPE.CONF_REQUEST, 4);
  b.writeUInt16BE(6, 6);
  mac.split(/[:.\-]/).slice(0, 6).forEach((h, i) => { b[8 + i] = parseInt(h, 16) & 0xff; });
  return b;
}

const dotted = (v) => [...v].join('.');
const macText = (v) => [...v].map((x) => x.toString(16).padStart(2, '0')).join(':');

/**
 * Parses a configuration reply, or returns null. The length field has to match the message, and the reply has to
 * carry the MAC, product name, IP, netmask, gateway, firmware and DHCP fields. `product` is the name the module
 * announces for the unit it is fitted in, exactly as sent.
 */
export function parseConfReply(b) {
  if (!b || b.length < 8 || b.toString('latin1', 0, 4) !== MAGIC) return null;
  if (b.readUInt16BE(4) !== TYPE.CONF_REPLY) return null;
  const len = b.readUInt16BE(6);
  if (b.length !== 8 + len) return null;
  const fields = new Map();
  let i = 8;
  while (i + 2 <= 8 + len) {
    const code = b[i], n = b[i + 1];
    if (i + 2 + n > 8 + len) return null;
    // a field sent twice keeps its first value
    if (!fields.has(code)) fields.set(code, b.subarray(i + 2, i + 2 + n));
    i += 2 + n;
  }
  if (i !== 8 + len) return null;
  if (!REQUIRED.every((code) => fields.has(code))) return null;
  const four = (code) => (fields.get(code).length === 4 ? dotted(fields.get(code)) : null);
  const text = (code) => fields.get(code).toString('latin1');
  const ip = four(FIELD.IP), netmask = four(FIELD.NETMASK), gateway = four(FIELD.GATEWAY);
  if (!ip || !netmask || !gateway) return null;
  return {
    ip,
    mac: macText(fields.get(FIELD.MAC)),
    netmask,
    gateway,
    product: text(FIELD.PRODUCT),
    firmware: text(FIELD.FIRMWARE).replace(/^[<>]+|[<>]+$/g, ''),
    dhcp: text(FIELD.DHCP) === '1',
  };
}

function interfaceAddresses(iface) {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (iface && name !== iface && !list.some((a) => a.address === iface)) continue;
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

/**
 * Asks every Digi module on the network (and any listed addresses directly) for its
 * configuration. Sends from an ephemeral port. Resolves [{ ip, mac, product, ... }].
 */
export function search({ targets = [], multicast = true, iface = '', timeoutMs = 600, port = ADDP_PORT, group = ADDP_GROUP } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const done = () => { try { sock.close(); } catch {} resolve([...found.values()]); };
    sock.on('error', done);
    sock.on('message', (buf) => {
      const r = parseConfReply(buf);
      if (r && !found.has(r.ip)) found.set(r.ip, r);
    });
    sock.bind(0, () => {
      const req = buildConfRequest();
      if (multicast) {
        const ifaces = interfaceAddresses(iface);
        for (const a of ifaces.length ? ifaces : [null]) {
          try {
            if (a) sock.setMulticastInterface(a);
            sock.send(req, port, group);
          } catch {}
        }
      }
      for (const t of targets) { try { sock.send(req, port, t); } catch {} }
      setTimeout(done, timeoutMs);
    });
  });
}
