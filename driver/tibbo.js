// Finding units through their Ethernet modules (Tibbo device servers).
//
// Echo "X" goes to UDP 65535 (broadcast or unicast); every module answers to
// the sender's address and port. The plugin sends from an ephemeral port, so
// it never competes with other software on this computer that listens on the
// fixed port.
//
//   A<mac>/<data port>/<m s e i c [p]>/<E S>/<owner name>/<device name>
//   e.g. A0.150.30.213.55.74/2101/NS*IC/*S/Owner/Device
//
// Flag c is the data connection: C = a TCP connection is open (another controller,
// or this computer). Any other character there is taken as "no connection".
// Status "U" answers A<peer ip>/... : the address that holds the data connection.

import dgram from 'node:dgram';
import os from 'node:os';

export const COMMAND_PORT = 65535;

export function parseEcho(text) {
  if (!text.startsWith('A')) return null;
  const f = text.slice(1).split('/');
  if (f.length < 3) return null;
  const flags = f[2] ?? '';
  const loader = flags[0] === 'L';
  // the connection state, owner and device name are there only in application mode, in a reply of six fields or more
  const full = !loader && f.length >= 6;
  const conn = full ? flags[4] ?? '' : '';
  return {
    mac: f[0],
    dataPort: Number(f[1]) || null,
    flags,
    firmwareMode: loader ? 'loader' : 'application',
    connection: conn === 'C' ? 'tcp' : 'closed',
    owner: full ? f[4] : '',
    device: full ? f[5].trimEnd() : '',
  };
}

export function parseStatus(text) {
  if (!text.startsWith('A')) return null;
  const f = text.slice(1).split('/');
  // the first field is the address that holds the data connection; the rest is not used
  return { peerIp: f[0] || null };
}

function broadcastAddresses(iface) {
  const out = new Set(['255.255.255.255']);
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (iface && name !== iface && !list.some((a) => a.address === iface)) continue;
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 0xff)).join('.'));
    }
  }
  return [...out];
}

/**
 * Sends one echo round and collects the answers.
 * @param {{ targets?: string[], broadcast?: boolean, iface?: string, timeoutMs?: number, port?: number }} o
 * @returns {Promise<Array<{ip: string} & ReturnType<typeof parseEcho>>>}
 */
export function echo({ targets = [], broadcast = true, iface = '', timeoutMs = 600, port = COMMAND_PORT } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const done = () => {
      try { sock.close(); } catch {}
      // a unit that answers once per data port (a base port and its slot ports) is one unit:
      // its lowest port is the unit itself; the others are listed in `ports`
      const byIp = new Map();
      for (const e of found.values()) {
        const cur = byIp.get(e.ip);
        const ports = [...new Set([...(cur?.ports ?? []), e.dataPort].filter((x) => x !== null))].sort((a, b) => a - b);
        const base = !cur || (e.dataPort !== null && (cur.dataPort === null || e.dataPort < cur.dataPort)) ? e : cur;
        byIp.set(e.ip, { ...base, ports });
      }
      resolve([...byIp.values()]);
    };
    sock.on('error', done);
    sock.on('message', (buf, rinfo) => {
      const e = parseEcho(buf.toString('latin1'));
      if (e) found.set(`${rinfo.address}/${e.dataPort}`, { ip: rinfo.address, ...e });
    });
    sock.bind(0, () => {
      try { sock.setBroadcast(true); } catch {}
      const msg = Buffer.from('X');
      const dests = [...(broadcast ? broadcastAddresses(iface) : []), ...targets];
      // three echoes a little apart: one lost datagram does not hide a unit
      // a listed address is sent "W" first, then the echo request
      const select = Buffer.from('W');
      const round = () => {
        for (const d of targets) { try { sock.send(select, port, d, () => {}); } catch {} }
        for (const d of dests) { try { sock.send(msg, port, d, () => {}); } catch {} }
      };
      round();
      const t1 = setTimeout(round, 125);
      const t2 = setTimeout(round, 375);
      setTimeout(() => { clearTimeout(t1); clearTimeout(t2); done(); }, timeoutMs);
    });
  });
}

/** Asks one module who holds its data connection. Resolves null when it does not answer. */
export function status(ip, { timeoutMs = 600, port = COMMAND_PORT } = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let result = null;
    const done = () => {
      try { sock.close(); } catch {}
      resolve(result);
    };
    sock.on('error', done);
    sock.on('message', (buf) => {
      result = parseStatus(buf.toString('latin1'));
      done();
    });
    sock.bind(0, () => {
      sock.send(Buffer.from('U'), port, ip, () => {});
      setTimeout(done, timeoutMs);
    });
  });
}
