// Simulated units: one for every product, started by the "Simulated units" setting, each
// opened through the real adapter exactly as SoundBase would open it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS, productId, createMonitoringAdapter, discoverDevices } from '../adapter.js';
import { startSimulators } from '../driver/fake/simulate.js';

const quiet = { simulate: false, usbDiscovery: false, broadcastDiscovery: false };
const on = { ...quiet, simulate: true, refreshIntervalMs: 60_000, meterIntervalMs: 60_000 };
const deviceFor = (m) => ({ id: `sim:${m.id}`, product: productId(m), config: {}, transport: { kind: 'tcp', host: '127.0.0.1', port: 2101 } });

test.after(async () => { await discoverDevices(quiet); });

test('every product has a simulated unit, each at its own address', async () => {
  const sims = await startSimulators();
  try {
    const list = sims.list();
    assert.equal(list.length, MODELS.length);
    assert.equal(new Set(list.map((u) => u.label)).size, MODELS.length, 'no two units share an address');
    assert.ok(list.every((u) => /^127\.0\.11\.\d+$/.test(u.label)));
  } finally {
    await sims.stop();
  }
});

test('discovery lists a simulated unit for every product when the setting is on, and none when it is off', async () => {
  const found = await discoverDevices(on);
  const simulated = found.filter((d) => d.id.startsWith('sim:'));
  assert.equal(simulated.length, MODELS.length);
  assert.deepEqual(simulated.map((d) => d.product).sort(), MODELS.map(productId).sort());
  assert.equal(new Set(simulated.map((d) => d.transport.host)).size, MODELS.length);
  assert.ok(simulated.every((d) => /\(simulated\)$/.test(d.name)));
  assert.equal((await discoverDevices(quiet)).filter((d) => d.id.startsWith('sim:')).length, 0);
});

test('a simulated unit will not open while the setting is off', async () => {
  const m = MODELS[0];
  const a = createMonitoringAdapter(deviceFor(m), quiet);
  await assert.rejects(a.open(), /Simulated units are off/);
});

for (const m of MODELS) {
  test(`${m.id}: the simulated unit opens and reports its settings`, async () => {
    const a = createMonitoringAdapter(deviceFor(m), on);
    const states = new Map();
    a.onState = (k, v) => states.set(k, v);
    a.onFatal = (e) => { throw e; };
    try {
      const info = await a.open();
      assert.equal(info.channelCount, m.traits?.channelCount ?? 0, 'channel count as declared');
      assert.ok(info.properties.length > 0, 'has settings');
      assert.ok(info.properties.every((p) => p.id && p.label && p.value?.type), 'every setting is complete');
      assert.equal(states.get('connection')?.connected, true);
      if (m.traits?.channelCount) {
        const names = states.get('channelName')?.channels;
        assert.ok(names && Object.keys(names).length >= 1, 'has channel names');
      }
    } finally {
      await a.close();
    }
  });
}

test('a simulated MRK980 can be retuned through the whole retune route', async () => {
  const m = MODELS.find((x) => x.id === 'mrk980');
  const a = createMonitoringAdapter(deviceFor(m), on);
  const states = new Map();
  a.onState = (k, v) => states.set(k, v);
  try {
    await a.open();
    await assert.rejects(a.setProperty({ propertyId: 'frequency', channelIndex: 1, value: 607.125 }), /Allow retuning/);
    await a.setProperty({ propertyId: 'allowMemoryRetune', value: true });
    await a.setProperty({ propertyId: 'frequency', channelIndex: 1, value: 607.125 });
    assert.equal(states.get('frequency').channels[1], 607.125);
    // outside the unit's bands, and off its step
    await assert.rejects(a.setProperty({ propertyId: 'frequency', channelIndex: 1, value: 300 }), /outside the receiver's tuning range/);
    await assert.rejects(a.setProperty({ propertyId: 'frequency', channelIndex: 1, value: 607.13 }), /tuning step/);
  } finally {
    await a.close();
  }
});
