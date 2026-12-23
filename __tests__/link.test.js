// The connection to a unit: one socket however many devices open it at once,
// what counts as the answer to a request, replies that arrive in two steps,
// resends, and noticing a unit that has gone quiet.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { Link, LinkPool } from '../driver/link.js';
import * as slip from '../driver/wire/slip.js';
import * as netv2 from '../driver/wire/netv2.js';
import * as netv21 from '../driver/wire/netv21.js';
import { decodeVersion } from '../driver/identify.js';
import { echo } from '../driver/tibbo.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until `check` gives something truthy, looking again every few milliseconds; fails after `ms`. */
async function until(check, what, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = await check();
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

/** A scripted unit: `on(req, send)` decides what goes back for each request. */
async function unit(on) {
  const sockets = new Set();
  let accepted = 0;
  const requests = [];
  const server = net.createServer((s) => {
    accepted++;
    sockets.add(s);
    const dec = new slip.Decoder((raw) => {
      const req = netv21.parse(raw) ?? netv2.parse(raw);
      if (!req) return;
      requests.push(req);
      const send = (o) => {
        const base = { src: req.dst, dst: req.src, token: req.token, status: 0x40, cmd: req.cmd, payload: Buffer.alloc(0), ...o };
        const m = req.protocol === 'netv21' ? netv21.build({ group: req.group, ...base }) : netv2.build(base);
        s.write(slip.encode(m));
      };
      on(req, send, requests.length);
    });
    s.on('data', (d) => dec.push(d));
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port, requests,
    accepted: () => accepted, open: () => sockets.size,
    waitAccepted: () => accepted ? Promise.resolve() : new Promise((r) => server.once('connection', r)),
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

test('devices opening one shared connection at the same moment get a single socket', async () => {
  const u = await unit((req, send) => send({ payload: Buffer.from([1]) }));
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 300, tries: 1 });
  try {
    await Promise.all([link.connect(), link.connect(), link.connect()]);
    await link.connect();
    await u.waitAccepted();
    assert.deepEqual([...(await link.netv2(0, 0x02, null, { timeoutMs: 5000 }))], [1]);
    // the answer came over the one connection there is
    assert.equal(u.accepted(), 1);
  } finally {
    link.close();
    await u.close();
  }
});

test('closing while a connect is under way leaves no socket behind', async () => {
  const u = await unit(() => {});
  const link = new Link({ host: '127.0.0.1', port: u.port });
  const p = link.connect();
  link.close();
  await assert.rejects(p);
  // the socket may reach the unit a moment before it is destroyed: wait for the unit to see it gone
  await until(() => u.open() === 0, 'no socket left open');
  assert.equal(link.socket, null);
  await u.close();
});

test('what arrives is read in the command set the connection speaks', async () => {
  // three NETv2 messages a unit sends by itself; each is also a well-formed NETv21 message
  const toController = Buffer.from('01fe0204800c0000000075', 'hex');
  const toAll = netv2.build({ src: 0, dst: 0xff, token: 0, status: 0x80, cmd: 0x0e, payload: Buffer.from([1, 2, 0, 0, 5, 6]) });
  const toZero = netv2.build({ src: 0, dst: 0x00, token: 0, status: 0x40, cmd: 0x0d, payload: Buffer.from([9, 9, 1, 0, 7, 7, 7]) });
  for (const m of [toController, toAll, toZero]) assert.ok(netv2.parse(m) && netv21.parse(m));
  let peer;
  let accepted;
  const peerReady = new Promise((r) => { accepted = r; });
  const server = net.createServer((s) => {
    peer = s;
    accepted();
    const decoder = new slip.Decoder((raw) => {
      const v21 = netv21.parse(raw);
      const v2 = netv2.parse(raw);
      // a NETv2 request (source 0xFE first) is answered in NETv2, a NETv21 request in NETv21
      if (v2 && v2.src === 0xfe) s.write(slip.encode(netv2.build({ src: v2.dst, dst: v2.src, token: v2.token, status: 0x40, cmd: v2.cmd })));
      else s.write(slip.encode(netv21.build({ src: v21.dst, dst: v21.src, token: v21.token, status: 0x40, group: v21.group, cmd: v21.cmd })));
    });
    s.on('data', (d) => decoder.push(d));
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const link = new Link({ host: '127.0.0.1', port: server.address().port, timeoutMs: 5000, tries: 1 });
  const got = [];
  link.on('event', (m) => got.push(['event', m.protocol, m.cmd]));
  link.on('unsolicited', (m) => got.push(['unsolicited', m.protocol, m.cmd]));
  try {
    await link.connect();
    await peerReady; // the server may see the connection a moment after the client does
    // nothing has been sent yet: the message addressed to the controller is read as what it fits
    peer.write(slip.encode(toController));
    await until(() => got.length === 1, 'the first message');
    assert.deepEqual(got[0], ['event', 'netv2', 0x0c]);
    // a connection that speaks NETv2 reads all three as NETv2, whatever address they are sent to
    await link.netv2(0, 0x0d, null);
    got.length = 0;
    for (const m of [toController, toAll, toZero]) peer.write(slip.encode(m));
    await until(() => got.length === 3, 'three NETv2 messages');
    assert.deepEqual(got, [['event', 'netv2', 0x0c], ['event', 'netv2', 0x0e], ['unsolicited', 'netv2', 0x0d]]);
    // a connection that speaks NETv21 reads the same bytes as NETv21 messages
    await link.netv21(0, 0, 2, null);
    got.length = 0;
    for (const m of [toController, toAll, toZero]) peer.write(slip.encode(m));
    await until(() => got.length === 3, 'three NETv21 messages');
    assert.deepEqual(got.map((g) => g[1]), ['netv21', 'netv21', 'netv21']);
  } finally {
    link.close();
    await new Promise((r) => { peer?.destroy(); server.close(r); });
  }
});

test('only an acknowledgement from the unit asked, to the command sent, answers a request', async () => {
  const events = [], stray = [];
  const u = await unit((req, send) => {
    send({ status: 0x80, payload: Buffer.from([0xee]) });                 // an event carrying the same token
    send({ status: 0x00, payload: Buffer.from([0xdd]) });                 // not an acknowledgement
    send({ src: 9, payload: Buffer.from([0xcc]) });                       // another address
    send({ cmd: req.cmd + 1, payload: Buffer.from([0xbb]) });             // another command
    send({ payload: Buffer.from([0x01]) });                               // the answer
  });
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 400, tries: 1 });
  link.on('event', (m) => events.push(m.payload[0]));
  link.on('unsolicited', (m) => stray.push(m.payload[0]));
  try {
    await link.connect();
    assert.deepEqual([...(await link.netv2(3, 0x20, null))], [1]);
    assert.deepEqual(events, [0xee]);
    assert.deepEqual(stray, [0xdd, 0xcc, 0xbb]);
    // NETv21: the group must match too
    assert.deepEqual([...(await link.netv21(3, 0x40, 1, null))], [1]);
  } finally {
    link.close();
    await u.close();
  }
});

test('an acknowledgement that also carries the event mark still answers the request', async () => {
  const events = [];
  const u = await unit((req, send) => {
    send({ status: 0x80, payload: Buffer.from([0xee]) });   // an event: passed on, the request stays open
    send({ status: 0xc0, payload: Buffer.from([0x05]) });   // acknowledgement and event mark together: the answer
  });
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 5000, tries: 1 });
  link.on('event', (m) => events.push(m.payload[0]));
  try {
    await link.connect();
    assert.deepEqual([...(await link.netv21(0, 0, 2, null))], [5]);
    assert.deepEqual([...(await link.netv2(0, 0x02, null))], [5]);
    assert.deepEqual(events, [0xee, 0xee]);
    // with an error code in it, it fails the request with that code
    const refusing = await unit((req, send) => send({ status: 0xc0 | 8 }));
    const second = new Link({ host: '127.0.0.1', port: refusing.port, timeoutMs: 5000, tries: 1 });
    try {
      await second.connect();
      await assert.rejects(second.netv21(0, 0, 2, null), /invalid parameter/);
    } finally {
      second.close();
      await refusing.close();
    }
  } finally {
    link.close();
    await u.close();
  }
});

test('a pending acknowledgement keeps the request open until the real answer arrives', async () => {
  const u = await unit((req, send, n) => {
    if (n !== 1) return send({ payload: Buffer.from([2]) });
    send({ status: 0x40 | 17, payload: Buffer.from([0xaa]) });
    setTimeout(() => send({ payload: Buffer.from([0x07]) }), 250); // later than the request's own timeout
  });
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 100, tries: 1 });
  try {
    await link.connect();
    const first = link.netv21(0, 3, 1, null);
    const second = link.netv21(0, 0, 2, null, { timeoutMs: 5000 }); // must wait its turn behind the pending one
    assert.deepEqual([...(await first)], [7]);
    assert.deepEqual([...(await second)], [2]);
    assert.equal(u.requests.length, 2, 'the pending request was not sent again');
  } finally {
    link.close();
    await u.close();
  }
});

test('a resend repeats the same token, and a late answer to the first send counts', async () => {
  const u = await unit((req, send, n) => { if (n === 2) send({ payload: Buffer.from([5]) }); });
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 120, tries: 3 });
  try {
    await link.connect();
    assert.deepEqual([...(await link.netv2(0, 0x06, null))], [5]);
    // sent at least twice (a slow machine may fit a third send in before the answer is read), always the same message
    assert.ok(u.requests.length >= 2);
    assert.ok(u.requests.every((r) => r.token === u.requests[0].token));
  } finally {
    link.close();
    await u.close();
  }
});

test('a unit that stops answering is dropped, so the devices behind it are told', async () => {
  const u = await unit(() => {}); // accepts, never answers
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 40, tries: 1, silentRequests: 3, silentMs: 100 });
  let lost = 0;
  link.on('lost', () => lost++);
  try {
    await link.connect();
    // keeps asking until the link gives the unit up: however slow the machine, that comes after the third
    // unanswered request with nothing heard for 100 ms
    await until(async () => { await link.netv2(0, 0x0d, null).catch(() => {}); return lost > 0; }, 'the unit to be dropped');
    assert.ok(u.requests.length >= 3);
    assert.equal(lost, 1);
    assert.equal(link.connected, false);
  } finally {
    link.close();
    await u.close();
  }
});

test('a unit that answers some requests is not dropped for the ones it ignores', async () => {
  const u = await unit((req, send) => { if (req.cmd === 0x0d) send({ payload: Buffer.from([1]) }); });
  // two unanswered requests in a row would drop the unit at once (no quiet time is asked for): an answer in
  // between starts the count again, so this never depends on how fast the machine is
  const link = new Link({ host: '127.0.0.1', port: u.port, tries: 1, silentRequests: 2, silentMs: 0 });
  let lost = 0;
  link.on('lost', () => lost++);
  try {
    await link.connect();
    for (let i = 0; i < 8; i++) {
      await assert.rejects(link.netv2(0, 0x55, null, { timeoutMs: 20 }), /did not answer/); // never answered
      assert.equal(link.silent, 1);
      await link.netv2(0, 0x0d, null, { timeoutMs: 10_000 });                               // answered
      assert.equal(link.silent, 0);
    }
    assert.equal(lost, 0);
    assert.equal(link.connected, true);
    // and without an answer in between, the second unanswered request drops it
    await link.netv2(0, 0x55, null, { timeoutMs: 20 }).catch(() => {});
    await link.netv2(0, 0x55, null, { timeoutMs: 20 }).catch(() => {});
    await until(() => lost === 1, 'the unit to be dropped');
  } finally {
    link.close();
    await u.close();
  }
});

test('a partial frame from before a reconnect does not corrupt the first answer after it', async () => {
  let n = 0;
  const server = net.createServer((s) => {
    n++;
    if (n === 1) { s.write(Buffer.from([slip.BOF, 0x01, 0x02])); setTimeout(() => s.destroy(), 20); return; }
    const dec = new slip.Decoder((raw) => {
      const req = netv2.parse(raw);
      s.write(slip.encode(netv2.build({ src: req.dst, dst: req.src, token: req.token, status: 0x40, cmd: req.cmd, payload: Buffer.from([9]) })));
    });
    s.on('data', (d) => dec.push(d));
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const link = new Link({ host: '127.0.0.1', port: server.address().port, timeoutMs: 300, tries: 1 });
  try {
    await link.connect();
    await new Promise((r) => link.once('lost', r));
    await link.connect();
    assert.deepEqual([...(await link.netv2(0, 0x02, null))], [9]);
  } finally {
    link.close();
    await new Promise((r) => server.close(r));
  }
});

test('probe ownership delays all pooled connects and adapter ownership blocks probes', async () => {
  for (const [host, port] of [['192.0.2.9', 2101], [{ path: '/dev/test-port' }, undefined]]) {
    const pool = new LinkPool();
    let finish;
    let connecting = 0;
    class TestLink {
      connect() { connecting++; return Promise.resolve(); }
      close() {}
    }
    const probe = pool.startProbe(host, port, () => new Promise((resolve) => { finish = resolve; }));
    assert.ok(probe);
    assert.equal(pool.startProbe(host, port, () => {}), null);
    const link = pool.acquire(host, port, { LinkClass: TestLink });
    const first = link.connect();
    const second = link.connect();
    await Promise.resolve();
    assert.equal(connecting, 0);
    finish();
    await Promise.all([probe, first, second]);
    assert.equal(connecting, 1);
    assert.equal(pool.startProbe(host, port, () => {}), null);
    pool.release(link);
    await pool.startProbe(host, port, () => {});
  }
});

test('a released link cannot connect when its pending probe completes', async () => {
  const pool = new LinkPool();
  let finish, connecting = 0;
  class TestLink { connect() { connecting++; } close() {} }
  const probe = pool.startProbe('192.0.2.9', 2101, () => new Promise((resolve) => { finish = resolve; }));
  const link = pool.acquire('192.0.2.9', 2101, { LinkClass: TestLink });
  const opening = link.connect();
  await Promise.resolve();
  pool.release(link);
  finish();
  await probe;
  await assert.rejects(opening, /link closed/);
  assert.equal(connecting, 0);
});

test('failed probes release endpoint ownership and let waiting links connect', async () => {
  const pool = new LinkPool();
  let rejectProbe, connecting = 0;
  class TestLink { connect() { connecting++; } close() {} }
  const probe = pool.startProbe('192.0.2.9', 2101, () => new Promise((_, reject) => { rejectProbe = reject; }));
  const link = pool.acquire('192.0.2.9', 2101, { LinkClass: TestLink });
  const opening = link.connect();
  await Promise.resolve();
  rejectProbe(new Error('probe failed'));
  await assert.rejects(probe, /probe failed/);
  await opening;
  assert.equal(connecting, 1);
  pool.release(link);
});

test('a pooled TCP link waits until a real probe socket closes', async () => {
  const u = await unit(() => {});
  const pool = new LinkPool();
  let ready, finish;
  const readyPromise = new Promise((resolve) => { ready = resolve; });
  const probe = pool.startProbe('127.0.0.1', u.port, async () => {
    const link = new Link({ host: '127.0.0.1', port: u.port });
    await link.connect();
    ready();
    await new Promise((resolve) => { finish = resolve; });
    const socket = link.socket;
    const closed = new Promise((resolve) => socket.once('close', resolve));
    link.close();
    await closed;
  });
  await readyPromise;
  const link = pool.acquire('127.0.0.1', u.port);
  try {
    let opened = false;
    const opening = link.connect().then(() => { opened = true; });
    await delay(30);
    assert.equal(opened, false, 'the link has not connected while the probe holds the unit');
    assert.equal(u.accepted(), 1);
    finish();
    await probe;
    await opening;
    await until(() => u.accepted() === 2 && u.open() === 1, 'the probe socket gone and the link connected');
  } finally {
    pool.release(link);
    await u.close();
  }
});

test('a NETv21 message with bytes after its declared payload is still read', () => {
  const m = netv21.build({ dst: 0xfe, src: 0, token: 7, status: 0x40, group: 0, cmd: 2, payload: Buffer.from([1, 2, 3]) });
  const padded = Buffer.concat([m, Buffer.from([0, 0])]);
  const p = netv21.parse(padded);
  assert.deepEqual([...p.payload], [1, 2, 3]);
  assert.equal(netv21.parse(m.subarray(0, m.length - 1)), null, 'a short message is refused');
});

test('firmware versions read as major.minor.patch with a release-candidate suffix', () => {
  assert.equal(decodeVersion(Buffer.from([0xff, 9, 2, 0, 0])).text, '2.9.0');
  assert.equal(decodeVersion(Buffer.from([3, 15, 1])).text, '1.15.0-rc3');
  assert.deepEqual(decodeVersion(Buffer.from([0xff, 7, 1, 4, 0])), { major: 1, minor: 7, patch: 0, rc: 255, text: '1.7.0' }, 'no patch byte');
  assert.deepEqual(decodeVersion(Buffer.from([0xff, 2, 4, 1, 2]), 0, { fiveByte: true }), { major: 1, minor: 4, patch: 2, rc: 255, text: '1.4.2' }, 'the five-byte layout');
  // a model with the five-byte layout answering four bytes is read in the three-byte layout
  assert.deepEqual(decodeVersion(Buffer.from([0xff, 7, 1, 4]), 0, { fiveByte: true }), { major: 1, minor: 7, patch: 0, rc: 255, text: '1.7.0' });
  // the layout with the patch number after the major: only in a reply longer than four bytes
  assert.deepEqual(decodeVersion(Buffer.from([0xff, 23, 1, 2, 0]), 0, { patchLast: true }), { major: 1, minor: 23, patch: 2, rc: 255, text: '1.23.2' });
  assert.deepEqual(decodeVersion(Buffer.from([10, 23, 1, 2, 0, 0xff, 1, 3, 0, 0]), 0, { patchLast: true }), { major: 1, minor: 23, patch: 2, rc: 10, text: '1.23.2-rc10' });
  assert.deepEqual(decodeVersion(Buffer.from([0xff, 23, 1, 2]), 0, { patchLast: true }), { major: 1, minor: 23, patch: 0, rc: 255, text: '1.23.0' });
  assert.equal(decodeVersion(Buffer.from([1, 2])), null);
});

test('a unit that answers the echo once per data port is listed once, at its lowest port', async () => {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (buf, rinfo) => {
    for (const port of [2103, 2101, 2102]) {
      sock.send(Buffer.from(`A0.36.119.1.2.3/${port}/NT*I_/**/Owner/Charger`, 'latin1'), rinfo.port, rinfo.address);
    }
  });
  await new Promise((r) => sock.bind(0, '127.0.0.1', r));
  try {
    const found = await echo({ targets: ['127.0.0.1'], broadcast: false, port: sock.address().port, timeoutMs: 500 });
    assert.equal(found.length, 1);
    assert.equal(found[0].dataPort, 2101);
    assert.deepEqual(found[0].ports, [2101, 2102, 2103]);
  } finally {
    sock.close();
  }
});
