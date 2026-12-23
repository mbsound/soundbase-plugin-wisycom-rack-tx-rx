import test from 'node:test';
import assert from 'node:assert/strict';
import { address, splitAddress, encodeValue, decodeValue, clampValue, loadTable, DataListClient } from '../driver/datalist/datalist.js';
import { MODELS } from '../driver/models.js';
import { Link } from '../driver/link.js';
import { startFakeUnit } from '../driver/fake/fake-unit.js';

test('addresses pack domain, id and index', () => {
  assert.equal(address(0, 1024, 1), 0x04000001);
  assert.equal(address(10, 5, 0), 0xa0050000);
  assert.deepEqual(splitAddress(0xa0050003), { domain: 10, id: 5, index: 3 });
});

test('values encode in the unit byte order, scaled by resolution', () => {
  assert.deepEqual([...encodeValue({ t: 'u32' }, 518100000)], [0x20, 0x94, 0xe1, 0x1e]);
  assert.deepEqual([...encodeValue({ t: 'i16', res: 0.1 }, -12.5)], [0x83, 0xff]);
  assert.equal(decodeValue({ t: 'i16', res: 0.1 }, Buffer.from([0x83, 0xff])), -12.5);
  assert.equal(decodeValue({ t: 'u8', bool: true }, Buffer.from([1])), true);
  assert.equal(decodeValue({ t: 'str', len: 8 }, Buffer.from('VOX\0\0\0\0\0')), 'VOX');
  assert.equal(encodeValue({ t: 'str', len: 4 }, 'TOOLONG').toString(), 'TOOL');
});

test('out-of-range values are clamped, not refused', () => {
  assert.equal(clampValue({ t: 'i8', min: -20, max: 26 }, 40), 26);
  assert.equal(clampValue({ t: 'u16', min: 5, max: 60, step: 5 }, 23), 25);
  assert.equal(clampValue({ t: 'u8', enum: [[0, 'A'], [2, 'AB']] }, 3), 2);
});

test('every model table loads and has the keys its channels name', () => {
  for (const m of MODELS) {
    if (!m.table) continue;
    const t = loadTable(m.table);
    assert.ok(t.params.length > 0, m.id);
    const keys = new Set(t.params.map((p) => p.k));
    for (const c of m.channels) {
      assert.ok(keys.has(c.name), `${m.id}: ${c.name}`);
      if (c.frequency) assert.ok(keys.has(c.frequency), `${m.id}: ${c.frequency}`);
    }
  }
});

test('the client reads and writes a fake unit over TCP', async () => {
  const unit = await startFakeUnit({ model: 'mrk980', name: 'MRK980' });
  const link = new Link({ host: '127.0.0.1', port: unit.port });
  try {
    await link.connect();
    const c = new DataListClient(link);
    const t = loadTable('mrk980');
    const freq = t.params.find((p) => p.k === 'TunedFreq');
    await c.write(freq, 606_125_000, 1, { dst: 2 });
    assert.equal(await c.read(freq, 1, { dst: 2 }), 606_125_000);
    assert.equal(unit.get('TunedFreq', 1), 606_125_000);
    assert.equal(unit.get('TunedFreq', 0), 0);
  } finally {
    link.close();
    await unit.close();
  }
});

// ---- strings, ids, addressing, saving, refresh -------------------------------------------------

import { TableDevice } from '../driver/datalist/table-device.js';
import { supportedBy, parseVersionTag } from '../driver/datalist/datalist.js';

const model = (id) => MODELS.find((m) => m.id === id);

async function withDevice(modelId, fn, { unitOpts = {}, devOpts = {}, ownLink = null } = {}) {
  const m = model(modelId);
  const unit = await startFakeUnit({ model: m.table, name: m.ids[0], strictAddressing: true, ...unitOpts });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  const state = {};
  const report = (key, value) => { state[key] = { ...(state[key] ?? {}), ...(value.channels ? { ...(state[key]?.channels ?? {}), ...value.channels } : value) }; };
  const reports = [];
  const dev = new TableDevice({ link, model: m, report: (k, v) => { reports.push([k, v]); report(k, v); }, ...devOpts });
  try {
    await link.connect();
    return await fn({ unit, dev, link, state, reports });
  } finally {
    await dev.close();
    link.close();
    await unit.close();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('strings: a name takes len + 1 bytes on the wire for len characters, always terminated', () => {
  const name = loadTable('mrk980').params.find((p) => p.k === 'RxName');
  assert.equal(name.len, 12);
  assert.equal(name.nt, true);
  assert.equal(encodeValue(name, 'ABCDEFGHIJKLMNOP').length, 13);
  assert.equal(encodeValue(name, 'ABCDEFGHIJKLMNOP')[12], 0, 'the terminator is always there');
  assert.equal(encodeValue(name, 'ABCDEFGHIJKLMNOP').toString('latin1').replace(/\0+$/, ''), 'ABCDEFGHIJKL');
  assert.equal(clampValue(name, 'ABCDEFGHIJKLMNOP'), 'ABCDEFGHIJKL');
  assert.equal(decodeValue(name, Buffer.from('  Mic 1\0\0\0\0\0\0')), 'Mic 1', 'both ends are trimmed');
});

test('a name write reaches the unit at its exact wire size (the fake refuses any other length)', async () => {
  await withDevice('mrk980', async ({ unit, dev }) => {
    await dev.refresh();
    await dev.set({ propertyId: 'channelName', channelIndex: 2, value: 'Lavalier twelve!' });
    assert.equal(unit.get('RxName', 1), 'Lavalier twe');
    const w = unit.log.find((r) => r.group === 0x40 && r.payload.length > 4);
    assert.equal(w.payload.length, 4 + 13);
    assert.equal(w.dst, 0, 'written at the main address');
    assert.equal(w.payload.readUInt32LE(0) & 0xffff, 1, 'the index picks the receiver');
  });
});

test('every property of a table unit has its own id', () => {
  const list = new TableDevice({ link: null, model: model('mrk980'), report() {} }).properties().map((p) => p.id);
  assert.equal(new Set(list).size, list.length, 'ids are unique');
});

test('settings are stored once the writes stop: one save-all, to address 0, after at least 500 ms', async () => {
  await withDevice('mrk980', async ({ unit, dev }) => {
    await dev.refresh();
    const t0 = Date.now();
    await dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'A' });
    await dev.set({ propertyId: 'channelName', channelIndex: 2, value: 'B' });
    const saves = () => unit.log.filter((r) => r.group === 0x02 && r.cmd === 0x03);
    await sleep(300);
    assert.equal(saves().length, 0, 'not yet');
    while (saves().length === 0 && Date.now() - t0 < 3000) await sleep(50);
    assert.equal(saves().length, 1);
    assert.equal(saves()[0].dst, 0);
    assert.ok(Date.now() - t0 >= 500);
    await sleep(900);
    assert.equal(saves().length, 1, 'one save for the burst');
  });
  // a read alone saves nothing
  await withDevice('mrk980', async ({ unit, dev }) => {
    await dev.refresh();
    await sleep(900);
    assert.equal(unit.log.filter((r) => r.group === 0x02).length, 0);
  });
});

test('closing the device stores what is still waiting', async () => {
  await withDevice('mrk980', async ({ unit, dev }) => {
    await dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'A' });
    await dev.close();
    assert.equal(unit.log.filter((r) => r.group === 0x02 && r.cmd === 0x03).length, 1);
  });
});

test('channel parameters are read at the receiver\'s own bus address, device parameters at the main one', async () => {
  await withDevice('mrk980', async ({ unit, dev }) => {
    await dev.refresh();
    const reads = unit.log.filter((r) => r.group === 0x40);
    const nameReads = reads.filter((r) => (r.payload.readUInt32LE(0) >>> 16 & 0xfff) === 1024);
    assert.deepEqual(nameReads.map((r) => [r.dst, r.payload.readUInt32LE(0) & 0xffff]), [[1, 0], [2, 1]]);
    const device = reads.filter((r) => (r.payload.readUInt32LE(0) >>> 16 & 0xfff) === 0);
    assert.ok(device.length > 0);
    assert.ok(device.every((r) => r.dst === 0));
  });
});

test('a refresh skips parameters newer than the unit', async () => {
  const idsRead = (unit) => new Set(unit.log.filter((r) => r.group === 0x40 && r.payload.length === 4).map((r) => (r.payload.readUInt32LE(0) >>> 28) + ':' + (r.payload.readUInt32LE(0) >>> 16 & 0xfff)));
  await withDevice('mrk980', async ({ unit, dev }) => {
    await dev.refresh();
    const t = loadTable('mrk980');
    const newer = t.params.filter((p) => p.ver && !supportedBy(p, { major: 1, minor: 0, patch: 0, rc: 255 }));
    assert.ok(newer.length > 0);
    const read = idsRead(unit);
    for (const p of newer) assert.ok(!read.has(`${p.d}:${p.id}`), `${p.k} (${p.ver}) is not read`);
  }, { devOpts: { firmware: { major: 1, minor: 0, patch: 0, rc: 255 } } });
});

test('with unknown firmware a versioned parameter is not read, and an unversioned one is', () => {
  assert.equal(supportedBy({ ver: 'v1.4.0-rc1' }, null), false);
  assert.equal(supportedBy({}, null), true);
  assert.equal(supportedBy({ ver: 'v1.4.0-rc1' }, { major: 1, minor: 4, patch: 0, rc: 0 }), false);
  assert.equal(supportedBy({ ver: 'v1.4.0-rc1' }, { major: 1, minor: 4, patch: 0, rc: 1 }), true);
  assert.equal(supportedBy({ ver: '2.4-rc6' }, { major: 2, minor: 4, patch: 0, rc: 255 }), true);
  assert.equal(supportedBy({ ver: '1.9' }, { major: 1, minor: 8, patch: 9, rc: 255 }), false);
  assert.deepEqual(parseVersionTag('v1.4.0-rc1'), [1, 4, 0, 1]);
});

test('a receiver frequency write is refused unless retuning is allowed, and then touches nothing', async () => {
  for (const model of ['mrk980']) {
    await withDevice(model, async ({ unit, dev }) => {
      assert.equal(dev.properties().find((p) => p.id === 'frequency').access, 'readWrite');
      assert.equal(dev.properties().find((p) => p.id === 'allowMemoryRetune').access, 'readWrite');
      unit.log.length = 0;
      await assert.rejects(dev.set({ propertyId: 'frequency', channelIndex: 1, value: 606.125 }), /Retuning stores the frequency in Group \d+, Channel \d+/);
      assert.equal(unit.log.filter((r) => r.group === 0x41 && r.payload.length === 6).length, 0);
      assert.equal(unit.log.filter((r) => (r.group === 0x40 && r.payload.length > 4) || (r.group === 0x02 && r.cmd === 8)).length, 0);
    }, { devOpts: { tuneRanges: [{ min: 470e6, max: 700e6 }] } });
  }
});

test('a name change is reported with every channel\'s name', async () => {
  await withDevice('mrk980', async ({ dev, reports }) => {
    await dev.refresh();
    reports.length = 0;
    await dev.set({ propertyId: 'channelName', channelIndex: 2, value: 'Lav 2' });
    const names = reports.filter(([k]) => k === 'channelName').map(([, v]) => v.channels);
    assert.equal(names.length, 1);
    assert.deepEqual(Object.keys(names[0]), ['1', '2']);
    assert.equal(names[0][2], 'Lav 2');
    assert.equal(typeof names[0][1], 'string');
  });
});
