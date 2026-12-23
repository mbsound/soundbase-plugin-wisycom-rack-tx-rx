// The tuning ranges and step a receiver reports in its configuration reply, and a retune that depends on them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS } from '../driver/models.js';
import { Link } from '../driver/link.js';
import { startFakeUnit } from '../driver/fake/fake-unit.js';
import { decodeTuningConfig } from '../driver/datalist/tuning.js';
import { TableDevice, SETTINGS_KEY } from '../driver/datalist/table-device.js';

// built here byte by byte, not with the driver's decoder
const header = (bands, step = 25000, rx = 2) => Buffer.from([rx, 40, 60, step & 255, step >> 8, bands]);
const i32 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeInt32LE(x, 4 * i)); return b; };
const u16 = (...v) => { const b = Buffer.alloc(2 * v.length); v.forEach((x, i) => b.writeUInt16LE(x, 2 * i)); return b; };

const mrk980ConfigMhz = () => Buffer.concat([header(2, 25000, 2), u16(470, 560, 560, 700)]);
const mrk980ConfigHz = () => Buffer.concat([header(1, 25000, 2), i32(470_000_000, 698_000_000)]);

test('an MRK980 configuration reply lists bands in MHz when the rest is four bytes per band, else in Hz', () => {
  assert.deepEqual(decodeTuningConfig(mrk980ConfigMhz(), 'mrk980').ranges, [{ min: 470e6, max: 560e6 }, { min: 560e6, max: 700e6 }]);
  assert.deepEqual(decodeTuningConfig(mrk980ConfigHz(), 'mrk980').ranges, [{ min: 470e6, max: 698e6 }]);
  const c = decodeTuningConfig(mrk980ConfigMhz(), 'mrk980');
  assert.equal(c.pllStepHz, 25000);
  assert.equal(c.receivers, 2);
  assert.equal(decodeTuningConfig(Buffer.alloc(3), 'mrk980'), null);
  assert.equal(decodeTuningConfig(mrk980ConfigMhz().subarray(0, 9), 'mrk980'), null, 'a short reply is refused');
  assert.equal(decodeTuningConfig(mrk980ConfigMhz(), 'other'), null);
});

async function open(id, systemConfig, opts = {}) {
  const m = MODELS.find((x) => x.id === id);
  const unit = await startFakeUnit({
    model: m.table, name: m.ids[0], strictAddressing: true, systemConfig,
    seed: { 'Group#0': 3, 'Channel#0': 7, 'TunedFreq#0': 606_000_000, 'Group#1': 4, 'Channel#1': 1, 'TunedFreq#1': 610_000_000 },
    channelMemory: { slots: { '3:7': { flags: 3, freqHz: 606_000_000 }, '4:1': { flags: 3, freqHz: 610_000_000 } } },
  });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 400, tries: 1 });
  const state = {};
  const report = (k, v) => { state[k] = { ...(state[k] ?? {}), ...v }; };
  const dev = new TableDevice({ link, model: m, report, settleMs: 5, ...opts });
  await link.connect();
  dev.open();
  await dev.refresh();
  return { unit, dev, link, close: async () => { await dev.close(); link.close(); await unit.close(); } };
}

for (const [id, cfg, lo, hi] of [['mrk980', mrk980ConfigMhz, 470, 700]]) {
  test(`${id}: the tuning range and step come from the unit's own configuration`, async () => {
    const t = await open(id, cfg());
    try {
      const f = t.dev.properties().find((p) => p.id === 'frequency');
      assert.equal(f.value.min, lo);
      assert.equal(f.value.max, hi);
      assert.equal(f.value.step, 0.025);
      await t.dev.set({ propertyId: 'allowMemoryRetune', value: true });
      await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 606.125 });
      assert.equal(t.unit.slots.get('3:7').freqHz, 606_125_000);
      // outside every band
      await assert.rejects(t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: lo - 20 }), (e) => e.status === 400 && /outside the receiver's tuning range/.test(e.message));
      // inside a band but off the unit's tuning step
      await assert.rejects(t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 607.0125 }), (e) => e.status === 400 && /tuning step \(25 kHz\)/.test(e.message));
      assert.equal(t.unit.slots.get('3:7').freqHz, 606_125_000, 'neither refusal wrote anything');
    } finally { await t.close(); }
  });
}

test('with no configuration reply the range is unknown and a retune is refused until it can be read', async () => {
  const t = await open('mrk980', null);
  try {
    await t.dev.set({ propertyId: 'allowMemoryRetune', value: true });
    await assert.rejects(t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 606.125 }), (e) => e.status === 400 && /tuning range of this receiver is not known/.test(e.message));
    assert.equal(t.unit.slots.get('3:7').freqHz, 606_000_000);
  } finally { await t.close(); }
});

test('a configuration reply that cannot be read leaves the range unknown, and a later refresh tries again', async () => {
  let bad = true;
  const t = await open('mrk980', () => (bad ? Buffer.from([1, 2]) : mrk980ConfigMhz()));
  try {
    await t.dev.set({ propertyId: 'allowMemoryRetune', value: true });
    await assert.rejects(t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 606.125 }), /not known/);
    bad = false;
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 606.125 });
    assert.equal(t.unit.slots.get('3:7').freqHz, 606_125_000);
  } finally { await t.close(); }
});

test('a configuration reply with no tuning step: the frequency is offered without a step and a retune is refused', async () => {
  const t = await open('mrk980', Buffer.concat([header(2, 0, 2), u16(470, 560, 560, 700)]));
  try {
    const f = t.dev.properties().find((p) => p.id === 'frequency');
    assert.deepEqual(f.value, { type: 'number', min: 470, max: 700, unit: 'MHz' }, 'no step is made up');
    await t.dev.set({ propertyId: 'allowMemoryRetune', value: true });
    await assert.rejects(t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 606.125 }), (e) => e.status === 400 && /tuning step of this receiver is not known/.test(e.message));
    assert.equal(t.unit.slots.get('3:7').freqHz, 606_000_000);
    assert.equal(t.unit.log.filter((r) => r.group === 0x41 && r.payload.length === 6).length, 0);
  } finally { await t.close(); }
});
