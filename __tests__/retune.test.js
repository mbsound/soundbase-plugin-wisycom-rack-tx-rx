// Retuning a receiver that tunes from its channel memory: the frequency is stored in the receiver's selected
// slot and the slot is selected again. Off until the user allows it for the session.
//
// The simulated unit answers a whole-group read and a slot store in the layouts the unit uses. How it reacts to
// a selection (the receiver takes the slot's group, channel and frequency) is the simulator's own behaviour: these
// tests show what the driver does with such a unit, not what a real receiver does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS } from '../driver/models.js';
import { Link } from '../driver/link.js';
import { startFakeUnit } from '../driver/fake/fake-unit.js';
import { TableDevice, UNIT_KEY, SETTINGS_KEY } from '../driver/datalist/table-device.js';

const RANGE = [{ min: 470e6, max: 700e6 }];
const slotWrites = (unit) => unit.log.filter((r) => r.group === 0x41 && r.payload.length === 6);
const selects = (unit) => unit.log.filter((r) => r.group === 0x02 && r.cmd === 8);
const dataWrites = (unit) => unit.log.filter((r) => r.group === 0x40 && r.payload.length > 4);
const memory = (unit) => unit.log.filter((r) => r.group === 0x41);
const groupReads = (unit) => memory(unit).filter((r) => r.cmd === 2);
const idOf = (r) => (r.payload.readUInt32LE(0) >>> 16) & 0xfff;

async function open(modelId, { memory = {}, seed = {}, devOpts = {}, extra = null } = {}) {
  const m = MODELS.find((x) => x.id === modelId);
  const unit = await startFakeUnit({
    model: m.table, name: m.ids[0], strictAddressing: true, extra: extra ? (req) => extra(req, unit) : null,
    seed: { 'Group#0': 3, 'Channel#0': 7, 'TunedFreq#0': 606_000_000, 'Group#1': 4, 'Channel#1': 1, 'TunedFreq#1': 610_000_000, ...seed },
    channelMemory: { ...memory, slots: { '3:7': { flags: 3, freqHz: 606_000_000 }, '4:1': { flags: 3, freqHz: 610_000_000 }, ...(memory.slots ?? {}) } },
  });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  const state = {};
  // a report replaces what was known of each channel it names: nothing here fills a partial report in
  const report = (k, v) => { state[k] = v.channels ? { ...(state[k] ?? {}), channels: { ...(state[k]?.channels ?? {}), ...v.channels } } : { ...(state[k] ?? {}), ...v }; };
  const dev = new TableDevice({ link, model: m, report, tuneRanges: RANGE, pllStepHz: 25000, settleMs: 5, ...devOpts });
  await link.connect();
  dev.open();
  await dev.refresh();
  unit.log.length = 0;
  return { unit, dev, link, state, close: async () => { await dev.close(); link.close(); await unit.close(); } };
}

const allow = (dev) => dev.set({ propertyId: 'allowMemoryRetune', value: true });
const freq = (dev, f, ch = 1) => dev.set({ propertyId: 'frequency', channelIndex: ch, value: f });

for (const modelId of ['mrk980']) {
  test(`${modelId}: refused by default, naming the destination, and nothing is sent`, async () => {
    const t = await open(modelId);
    try {
      assert.equal(t.state[UNIT_KEY].allowMemoryRetune, false);
      assert.match(t.state[SETTINGS_KEY].channels[1].retuneTarget, /^Group 3, Channel 7 \(606 MHz\)$/);
      await assert.rejects(freq(t.dev, 606.125), (e) => e.status === 400 && /Group 3, Channel 7, now 606 MHz/.test(e.message) && /Allow retuning/.test(e.message));
      assert.equal(slotWrites(t.unit).length + selects(t.unit).length + dataWrites(t.unit).length, 0);
    } finally { await t.close(); }
  });

  test(`${modelId}: allowed, the slot is stored, selected and every receiver's frequency is reported`, async () => {
    const t = await open(modelId);
    try {
      await allow(t.dev);
      assert.equal(t.state[UNIT_KEY].allowMemoryRetune, true);
      await freq(t.dev, 606.125);
      assert.deepEqual(t.unit.slots.get('3:7'), { flags: 3, freqHz: 606_125_000 });
      assert.equal(t.unit.slots.get('4:1').freqHz, 610_000_000, 'no other slot touched');
      const w = slotWrites(t.unit);
      assert.equal(w.length, 1);
      assert.deepEqual([...w[0].payload], [3, 7, 3, ...[606_125_000 / 250].map((u) => [u & 255, (u >> 8) & 255, (u >> 16) & 255]).flat()]);
      assert.equal(w[0].dst, 0);
      const sel = selects(t.unit);
      assert.equal(sel.length, 1);
      assert.equal(sel[0].dst, 1);
      assert.deepEqual([...sel[0].payload], [3, 7]);
      assert.equal(dataWrites(t.unit).length, 0, 'the tuned-frequency parameter is never written');
      // order: store, read the group back, select
      const order = t.unit.log.filter((r) => (r.group === 0x41) || (r.group === 0x02 && r.cmd === 8)).map((r) => `${r.group}/${r.cmd}:${r.payload.length}`);
      const at = order.indexOf('65/0:6');
      assert.deepEqual(order.slice(at, at + 3), ['65/0:6', '65/2:1', '2/8:2']);
      assert.equal(t.unit.get('TunedFreq', 0), 606_125_000);
      assert.equal(t.state.frequency.channels[1], 606.125);
      assert.equal(t.state.frequency.channels[2], 610);
      assert.match(t.state[SETTINGS_KEY].channels[1].retuneTarget, /Group 3, Channel 7 \(606.125 MHz\)/);
      // every settings report carries each receiver's whole set
      assert.equal(t.state[SETTINGS_KEY].channels[1].Group, 3);
      assert.match(t.state[SETTINGS_KEY].channels[2].retuneTarget, /Group 4, Channel 1 \(610 MHz\)/);
    } finally { await t.close(); }
  });
}

test('mrk980: a second receiver is retuned in its own slot, on its own address', async () => {
  const t = await open('mrk980');
  try {
    await allow(t.dev);
    await freq(t.dev, 612.5, 2);
    assert.equal(t.unit.slots.get('4:1').freqHz, 612_500_000);
    assert.equal(t.unit.slots.get('3:7').freqHz, 606_000_000);
    assert.equal(selects(t.unit)[0].dst, 2);
    assert.equal(t.unit.get('TunedFreq', 1), 612_500_000);
  } finally { await t.close(); }
});

test('the opt-in is off again after the device is closed and opened', async () => {
  const t = await open('mrk980');
  try {
    await allow(t.dev);
    await t.dev.close();
    assert.equal(t.dev.allowRetune, false);
    await allow(t.dev);
    t.dev.open();
    await t.dev.refresh();
    assert.equal(t.state[UNIT_KEY].allowMemoryRetune, false);
    await assert.rejects(freq(t.dev, 606.125), /Allow retuning/);
  } finally { await t.close(); }
});

async function refused(modelId, opts, f, pattern, extra = () => {}) {
  const t = await open(modelId, opts);
  try {
    await allow(t.dev);
    t.unit.log.length = 0;
    await assert.rejects(freq(t.dev, f), (e) => e.status === 400 && pattern.test(e.message));
    assert.equal(slotWrites(t.unit).length, 0);
    assert.equal(selects(t.unit).length, 0);
    assert.equal(dataWrites(t.unit).length, 0);
    extra(t);
  } finally { await t.close(); }
}

test('out of range is refused, not clamped', async () => {
  await refused('mrk980', {}, 800, /outside the receiver's tuning range.*Group 3, Channel 7/);
});

test('no known tuning range: refused', async () => {
  await refused('mrk980', { devOpts: { tuneRanges: [] } }, 606.125, /tuning range of this receiver is not known/);
});

test('a hidden slot is refused', async () => {
  await refused('mrk980', { memory: { slots: { '3:7': { flags: 2, freqHz: 606_000_000 } } } }, 606.125, /hidden.*Group 3, Channel 7: hidden/);
});

test('a locked slot is refused when the frequency differs', async () => {
  await refused('mrk980', { memory: { slots: { '3:7': { flags: 1, freqHz: 606_000_000 } } } }, 606.125, /locked/);
});

test('a locked slot that already holds the frequency is left alone, without a write', async () => {
  const t = await open('mrk980', { memory: { slots: { '3:7': { flags: 1, freqHz: 606_000_000 } } } });
  try {
    await allow(t.dev);
    await freq(t.dev, 606);
    assert.equal(slotWrites(t.unit).length + selects(t.unit).length, 0);
  } finally { await t.close(); }
});

test('a hidden group is refused, and a locked group is refused when the frequency differs', async () => {
  await refused('mrk980', { memory: { groups: { 3: { flags: 2 } } } }, 606.125, /The selected group is hidden.*Group 3, Channel 7: group hidden/);
  await refused('mrk980', { memory: { groups: { 3: { flags: 1 } } } }, 606.125, /The selected group is locked/);
  await refused('mrk980', { memory: { groups: { 3: { unreadable: true } } } }, 606.125, /group not readable/);
});

test('a locked group whose channel already holds the frequency is left alone, without a write', async () => {
  const t = await open('mrk980', { memory: { groups: { 3: { flags: 1 } } } });
  try {
    await allow(t.dev);
    await freq(t.dev, 606);
    assert.equal(slotWrites(t.unit).length + selects(t.unit).length, 0);
  } finally { await t.close(); }
});

test('the channel memory is read a whole group at a time, at the main address, before anything is stored', async () => {
  const t = await open('mrk980');
  try {
    await t.dev.refresh();
    await allow(t.dev);
    await freq(t.dev, 606.125);
    const m = memory(t.unit);
    const read = m.findIndex((r) => r.cmd === 2 && r.payload.length === 1 && r.payload[0] === 3);
    const store = m.findIndex((r) => r.cmd === 0 && r.payload.length === 6);
    assert.ok(read >= 0 && read < store, 'the group is read first');
    assert.ok(groupReads(t.unit).every((r) => r.dst === 0 && r.payload.length === 1));
    // nothing but whole-group reads and the one store: no header-only read, no read of a single slot
    assert.ok(m.every((r) => (r.cmd === 2 && r.payload.length === 1) || (r.cmd === 0 && r.payload.length === 6)));
    assert.equal(m.filter((r) => r.cmd === 0).length, 1);
  } finally { await t.close(); }
});

test('a whole-group reply is 42 header bytes and 4 bytes a channel: flags, then the frequency in 250 Hz steps', async () => {
  // the reply is built here byte by byte, not by the simulated unit
  const reply = Buffer.alloc(42 + 60 * 4);
  reply[0] = 3; reply[1] = 3;
  Buffer.from('STAGE', 'latin1').copy(reply, 2);
  const units = 606_012_500 / 250;
  reply.set([3, units & 255, (units >> 8) & 255, (units >> 16) & 255], 42 + 7 * 4);
  reply.set([2, 0, 0, 0], 42 + 8 * 4); // channel 8: locked off, hidden
  const t = await open('mrk980', { extra: (req) => (req.group === 0x41 && req.cmd === 2 && req.payload[0] === 3 ? reply : undefined) });
  try {
    assert.equal(t.state[SETTINGS_KEY].channels[1].retuneTarget, 'Group 3, Channel 7 (606.0125 MHz)');
    t.unit.set('Channel', 8, 0);
    await t.dev.refresh();
    assert.equal(t.state[SETTINGS_KEY].channels[1].retuneTarget, 'Group 3, Channel 8: hidden');
  } finally { await t.close(); }
});

test('a group reply of any other length, or for another group, is not used: the retune is refused', async () => {
  for (const bad of [Buffer.alloc(42 + 60 * 4 - 1, 3), Buffer.alloc(42 + 60 * 4 + 1, 3), Buffer.alloc(10, 3), Buffer.concat([Buffer.from([5]), Buffer.alloc(281, 3)])]) {
    await refused('mrk980', { extra: (req) => (req.group === 0x41 && req.cmd === 2 && req.payload[0] === 3 ? bad : undefined) }, 606.125, /group not readable/);
  }
});

test('a selected channel beyond the last one is refused', async () => {
  await refused('mrk980', { seed: { 'Channel#0': 77 } }, 606.125, /no such channel/);
});

test('a retune is followed by one save-all, and a refused one by none', async () => {
  const saves = (unit) => unit.log.filter((r) => r.group === 0x02 && r.cmd === 3);
  const t = await open('mrk980', { devOpts: { saveDelayMs: 500 } });
  try {
    await assert.rejects(freq(t.dev, 606.125), /Allow retuning/);
    await allow(t.dev);
    await freq(t.dev, 606.125);
    assert.equal(saves(t.unit).length, 0, 'not at once');
    await t.dev.close();
    assert.equal(saves(t.unit).length, 1);
    assert.equal(saves(t.unit)[0].dst, 0);
  } finally { await t.close(); }
  const r = await open('mrk980', { memory: { slots: { '3:7': { flags: 2, freqHz: 606_000_000 } } } });
  try {
    await allow(r.dev);
    await assert.rejects(freq(r.dev, 606.125), /hidden/);
    await r.dev.close();
    assert.equal(saves(r.unit).length, 0);
  } finally { await r.close(); }
});

test('the sync group and groups beyond the ordinary ones are refused', async () => {
  await refused('mrk980', { seed: { 'Group#0': 100, 'Channel#0': 0 } }, 606.125, /sync group/);
  await refused('mrk980', { seed: { 'Group#0': 45, 'Channel#0': 0 } }, 606.125, /not an ordinary group/);
});

test('a slot two receivers have selected is refused, naming the other receiver', async () => {
  await refused('mrk980', { seed: { 'Group#1': 3, 'Channel#1': 7 } }, 606.125, /Receiver 2 has the same channel selected/);
});

test('while the other receiver\'s selection cannot be read, nothing is stored', async () => {
  // both receivers have 3:7 selected, and the other one's group, or its channel, does not answer
  for (const id of [1025, 1026]) {
    const unreadable = (req) => (req.group === 0x40 && req.payload.length === 4 && idOf(req) === id && (req.payload.readUInt32LE(0) & 0xffff) === 1 ? { code: 8 } : undefined);
    await refused('mrk980', { seed: { 'Group#1': 3, 'Channel#1': 7 }, extra: unreadable }, 606.125, /receiver 2 has selected could not be read.*Nothing was stored/, (t) => {
      assert.equal(t.unit.slots.get('3:7').freqHz, 606_000_000);
    });
  }
});

test('a receiver whose own selection cannot be read is refused', async () => {
  const unreadable = (req) => (req.group === 0x40 && req.payload.length === 4 && idOf(req) === 1026 && (req.payload.readUInt32LE(0) & 0xffff) === 0 ? { code: 8 } : undefined);
  await refused('mrk980', { extra: unreadable }, 606.125, /selected channel could not be read, so nothing was stored/);
});

test('a frequency the channel memory cannot hold as it is, is refused, not rounded', async () => {
  for (const f of [606.1251, 606.00001, 0, -606]) {
    await refused('mrk980', {}, f, /cannot be stored as it is: the channel memory holds frequencies in steps of 250 Hz/, (t) => {
      assert.equal(t.unit.slots.get('3:7').freqHz, 606_000_000);
    });
  }
});

test('no known tuning step: refused', async () => {
  await refused('mrk980', { devOpts: { pllStepHz: null } }, 606.125, /tuning step of this receiver is not known/);
});

test('a frequency with a part below 1 kHz is stored, selected and found on the receiver', async () => {
  const t = await open('mrk980', { devOpts: { pllStepHz: 12500 } });
  try {
    await allow(t.dev);
    await freq(t.dev, 606.0125);
    assert.equal(t.unit.slots.get('3:7').freqHz, 606_012_500);
    assert.equal(t.unit.get('TunedFreq', 0), 606_012_500);
    assert.equal(selects(t.unit).length, 1);
    assert.equal(t.state.frequency.channels[1], 606.013, 'shown to three decimals');
    assert.equal(t.state[SETTINGS_KEY].channels[1].retuneTarget, 'Group 3, Channel 7 (606.0125 MHz)');
  } finally { await t.close(); }
});

test('the same frequency already stored: no write, no select, the state is reported', async () => {
  const t = await open('mrk980');
  try {
    await allow(t.dev);
    await freq(t.dev, 606);
    assert.equal(slotWrites(t.unit).length + selects(t.unit).length + dataWrites(t.unit).length, 0);
    assert.equal(t.state.frequency.channels[1], 606);
  } finally { await t.close(); }
});

test('a store the unit ignores is an error and nothing is selected', async () => {
  const t = await open('mrk980', { memory: { ignoreWrite: true } });
  try {
    await allow(t.dev);
    await assert.rejects(freq(t.dev, 606.125), /did not keep 606.125 MHz in Group 3, Channel 7/);
    assert.equal(slotWrites(t.unit).length, 1);
    assert.equal(selects(t.unit).length, 0);
    assert.equal(dataWrites(t.unit).length, 0);
  } finally { await t.close(); }
});

test('a store the unit refuses is an error and nothing is selected', async () => {
  const t = await open('mrk980', { memory: { refuseWrite: true } });
  try {
    await allow(t.dev);
    await assert.rejects(freq(t.dev, 606.125), /did not accept/);
    assert.equal(selects(t.unit).length, 0);
  } finally { await t.close(); }
});

test('after a store the unit did not keep as asked, the card shows what the slot holds now', async () => {
  // the unit takes the store but keeps another frequency
  const other = (req, unit) => {
    if (req.group !== 0x41 || req.cmd !== 0 || req.payload.length !== 6) return undefined;
    unit.slots.set('3:7', { flags: 3, freqHz: 607_000_000 });
    return Buffer.from(req.payload);
  };
  const t = await open('mrk980', { extra: other });
  try {
    await allow(t.dev);
    await assert.rejects(freq(t.dev, 606.125), (e) => e.status === 502 && /did not keep 606.125 MHz in Group 3, Channel 7 \(it shows 607 MHz\)/.test(e.message));
    assert.equal(selects(t.unit).length, 0);
    assert.equal(t.state[SETTINGS_KEY].channels[1].retuneTarget, 'Group 3, Channel 7 (607 MHz)');
  } finally { await t.close(); }
});

test('a group that cannot be read back after the store is an error and nothing is selected', async () => {
  let stored = false;
  const t = await open('mrk980', { extra: (req) => {
    if (req.group === 0x41 && req.cmd === 0 && req.payload.length === 6) stored = true;
    return stored && req.group === 0x41 && req.cmd === 2 ? { code: 14 } : undefined;
  } });
  try {
    await allow(t.dev);
    await assert.rejects(freq(t.dev, 606.125), (e) => e.status === 502 && /did not keep.*nothing readable/.test(e.message));
    assert.equal(selects(t.unit).length, 0);
    assert.equal(t.state[SETTINGS_KEY].channels[1].retuneTarget, 'Group 3, Channel 7: group not readable');
  } finally { await t.close(); }
});

test('a receiver that does not retune is reported, with what it shows', async () => {
  // the comparison is on the channel memory's 250 Hz grid: one step away is another frequency
  for (const memory of [{ noRetune: true }, { retuneOffsetHz: 5000 }, { retuneOffsetHz: 250 }, { retuneOffsetHz: -250 }]) {
    const t = await open('mrk980', { memory });
    try {
      await allow(t.dev);
      await assert.rejects(freq(t.dev, 606.125), /did not retune to 606.125 MHz; it shows/);
      assert.equal(selects(t.unit).length, 1);
      assert.equal(dataWrites(t.unit).length, 0, 'no fallback to a direct write');
      assert.equal(slotWrites(t.unit).length, 1);
    } finally { await t.close(); }
  }
});

test('the flags just read are written back, and only the selected slot is ever written', async () => {
  const t = await open('mrk980');
  try {
    await allow(t.dev);
    await freq(t.dev, 605.5, 2);
    const w = slotWrites(t.unit);
    assert.deepEqual(w.map((r) => [r.payload[0], r.payload[1], r.payload[2]]), [[4, 1, 3]]);
    assert.ok(t.unit.log.every((r) => r.group !== 0x40 || r.payload.length === 4), 'only reads of parameters');
  } finally { await t.close(); }
});
