// What every product does when the unit at its address does not behave:
//   - accepts the connection but never answers (wrong device, hung unit)
//   - answers with noise
// Opening must fail with a reason, in bounded time, and must let go of the
// connection so the unit is free for another controller.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { MODELS, productId, createMonitoringAdapter } from '../adapter.js';

async function startServer(onData) {
  const sockets = new Set();
  let everConnected = 0;
  const server = net.createServer((s) => {
    everConnected++;
    sockets.add(s);
    s.on('data', (d) => onData?.(s, d));
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    open: () => sockets.size,
    connections: () => everConnected,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// units reached through another unit need that unit to answer first; they are covered by their own tests
const direct = MODELS.filter((m) => m.driver !== 'xfa');

for (const [what, onData] of [
  ['never answers', null],
  ['answers with noise', (s) => { try { s.write(Buffer.from([0x55, 0xaa, 0x00, 0xff, 0x13, 0x37, 0xc1, 0xc0, 0x01])); } catch {} }],
]) {
  for (const m of direct) {
    test(`${m.id}: a unit that ${what} fails to open and the connection is released`, async () => {
      const server = await startServer(onData);
      const adapter = createMonitoringAdapter(
        { id: `net:127.0.0.1:${server.port}`, product: productId(m), config: {} },
        { refreshIntervalMs: 1000, meterIntervalMs: 100 },
      );
      const states = [];
      adapter.onState = (k, v) => states.push([k, v]);
      adapter.onFatal = () => {};
      adapter.onWarnings = () => {};
      const started = Date.now();
      let opened = false, error = null;
      try {
        await adapter.open();
        opened = true;
      } catch (err) {
        error = err;
      }
      const took = Date.now() - started;
      try {
        assert.equal(opened, false, `${m.id} opened against a unit that ${what}`);
        assert.ok(error?.message, 'a reason is given');
        assert.ok(took < 20_000, `gave up after ${took} ms`);
        assert.ok(!states.some(([k, v]) => k === 'connection' && v?.connected), 'never reported as connected');
        await adapter.close().catch(() => {});
        // the unit sees the connection go a moment after the plugin lets it go
        for (const deadline = Date.now() + 5000; server.open() !== 0 && Date.now() < deadline;) await delay(10);
        assert.equal(server.open(), 0, 'the connection is closed');
      } finally {
        await adapter.close().catch(() => {});
        await server.close();
      }
    });
  }
}

// A unit that cannot be connected to: its network module is asked whether its data connection is taken. The
// module answers on a fixed UDP port, so this runs only where that port is free on the loopback address.
test('a unit whose data connection is held elsewhere says so; one that is merely unreachable does not', async (t) => {
  const module = dgram.createSocket('udp4');
  let flag = 'C';
  module.on('message', (buf, rinfo) => {
    const c = buf.toString('latin1');
    if (c.startsWith('X')) module.send(Buffer.from(`A0.36.119.1.2.3/2101/NT*I${flag}/**/Owner/Unit`, 'latin1'), rinfo.port, rinfo.address);
    if (c.startsWith('U')) module.send(Buffer.from('A192.0.2.90/50000/0/8192', 'latin1'), rinfo.port, rinfo.address);
  });
  const bound = await new Promise((r) => { module.once('error', () => r(false)); module.bind(65535, '127.0.0.1', () => r(true)); });
  if (!bound) { t.skip('UDP port 65535 is in use here'); return; }
  // a data port nothing listens on
  const closed = await startServer(null);
  const port = closed.port;
  await closed.close();
  const open = () => createMonitoringAdapter({ id: `net:127.0.0.1:${port}`, product: productId(direct[0]), config: {} }, {}).open();
  try {
    await assert.rejects(open(), /127\.0\.0\.1 is controlled by another application at 192\.0\.2\.90/);
    // any other character in that place: no connection is reported as held
    for (flag of ['_', 'U', 'O']) await assert.rejects(open(), /cannot connect to 127\.0\.0\.1/);
  } finally {
    await new Promise((r) => module.close(r));
  }
});
