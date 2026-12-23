// The adapter through the real shell over HTTP, against a fake unit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { MODELS, productId, createMonitoringAdapter } from '../adapter.js';
import { startFakeUnit, receiverStatusBlock } from '../driver/fake/fake-unit.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

async function openEvents() {
  const controller = new AbortController();
  const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const records = [];
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.startsWith(':')) continue;
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          records.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {}
  })();
  return { records, close: () => controller.abort() };
}

const waitFor = async (predicate, timeoutMs = 4000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await predicate();
    if (hit) return hit;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const stateFor = (records, id, key) =>
  records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === id)
    .flatMap((r) => r.data.patches)
    .filter((p) => p.key === key);
const latest = (s, id, key) => stateFor(s.records, id, key).at(-1)?.value;

test.after(() => handle.close());

test('a unit that names another model than the one added is refused', async () => {
  const unit = await startFakeUnit({ model: 'mrk980', name: 'MCR54' });
  const adapter = createMonitoringAdapter({ id: `net:127.0.0.1:${unit.port}`, product: 'plugin:wisycom-rack-tx-rx/mrk980' }, {});
  try {
    await assert.rejects(adapter.open(), /expected MRK980 at 127\.0\.0\.1, received MCR54/);
  } finally {
    await adapter.close();
    await unit.close();
  }
});

test('every product in the catalog is declared in the manifest, and nothing else', () => {
  const declared = manifest.products.map((p) => p.deviceTypeId).sort();
  assert.deepEqual(declared, MODELS.map(productId).sort());
  assert.deepEqual(MODELS.map((m) => m.id).sort(), ['mpa221', 'mrk920', 'mrk950', 'mrk960', 'mrk980']);
  for (const p of manifest.products) assert.equal(p.manufacturer.id, 'wisycom');
});

test('an MRK980 reports names and frequencies and takes writes', async () => {
  const unit = await startFakeUnit({
    model: 'mrk980', name: 'MRK980',
    seed: {
      'RxName#0': 'VOX 1', 'RxName#1': 'VOX 2', 'TunedFreq#0': 518_100_000, 'TunedFreq#1': 542_350_000,
      'Group#0': 3, 'Channel#0': 7, 'Group#1': 4, 'Channel#1': 1,
    },
    statusExt: Buffer.concat([Buffer.from([0, 0]), receiverStatusBlock({ rssiA: 67, battery: 64 }), receiverStatusBlock({ rssiA: 30, rfA: false, rfB: true })]),
    // the unit's own configuration: two bands, 25 kHz tuning step (receivers, groups, channels, step, bands, then MHz pairs)
    systemConfig: Buffer.from([2, 40, 60, 0xa8, 0x61, 2, 0xd6, 0x01, 0x30, 0x02, 0x30, 0x02, 0xbc, 0x02]),
    strictAddressing: true,
    channelMemory: { slots: { '3:7': { flags: 3, freqHz: 518_100_000 }, '4:1': { flags: 3, freqHz: 542_350_000 } } },
  });
  const stream = await openEvents();
  const id = 'net:127.0.0.1';
  const path = `/devices/${encodeURIComponent(id)}`;
  try {
    const added = await request('POST', '/devices', {
      id, product: 'plugin:wisycom-rack-tx-rx/mrk980', config: { host: '127.0.0.1', port: unit.port },
    });
    assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
    const row = await waitFor(async () => {
      const d = (await request('GET', '/devices')).body.devices.find((x) => x.id === id);
      return d?.status.status === 'ok' ? d : null;
    }, 15_000, 'the device to open');
    assert.equal(row.channelCount, 2);
    const props = new Map(row.properties.map((p) => [p.id, p]));
    assert.equal(props.get('frequency').access, 'readWrite');
    assert.equal(props.get('channelName').access, 'readWrite');
    assert.ok(props.has('SqIndex'), 'channel settings come from the table');
    assert.equal(props.get('SqIndex').scope, 'channel');
    assert.equal(props.get('Booster').scope, 'device');

    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[2] === 542.35, 4000, 'frequency');
    assert.equal(latest(stream, id, 'channelName').channels[1], 'VOX 1');

    const meters = await waitFor(() => latest(stream, id, 'meters'), 4000, 'meters');
    assert.equal(meters.channels[1].rf1, -40);
    assert.equal(meters.channels[2].div2, true);
    await waitFor(() => latest(stream, id, 'battery')?.channels?.[1]?.percent === 64, 4000, 'transmitter battery');

    const cmd = (propertyId, value, channelIndex) =>
      request('POST', `${path}/commands`, { requestId: `t-${Math.random().toString(36).slice(2)}`, propertyId, value, ...(channelIndex ? { channelIndex } : {}) });

    // a retune stores the frequency in the receiver's selected channel: refused until it is allowed for this session
    const refused = await cmd('frequency', 606.125, 1);
    assert.equal(refused.status, 400);
    assert.match(JSON.stringify(refused.body), /Group 3, Channel 7/);
    assert.equal(unit.slots.get('3:7').freqHz, 518_100_000);
    assert.equal((await cmd('allowMemoryRetune', true)).status, 202);
    assert.equal((await cmd('frequency', 606.125, 1)).status, 202);
    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[1] === 606.125, 4000, 'the new frequency');
    assert.equal(unit.slots.get('3:7').freqHz, 606_125_000);
    assert.equal(unit.slots.get('4:1').freqHz, 542_350_000, 'the other receiver\'s channel is untouched');
    assert.equal(unit.get('TunedFreq', 0), 606_125_000);

    await cmd('SqIndex', 99, 2); // clamped to the last squelch step
    await waitFor(() => latest(stream, id, 'x.wisycom-rack-tx-rx.settings')?.channels?.[2]?.SqIndex === '60.0 dBuV', 4000, 'squelch clamped');
    assert.equal(unit.get('SqIndex', 1), 48);

    await cmd('BoosterMode', 'AB');
    await waitFor(() => latest(stream, id, 'x.wisycom-rack-tx-rx.unit')?.BoosterMode === 'AB', 4000, 'booster mode');
    assert.equal(unit.get('BoosterMode'), 2);
  } finally {
    await request('DELETE', path);
    stream.close();
    await unit.close();
  }
});

test('a receiver on another data port opens from its discovered id alone (address and port in the id)', async () => {
  const unit = await startFakeUnit({
    model: 'mrk980', name: 'MRK980',
    seed: { 'RxName#1': 'CAM 2', 'TunedFreq#1': 566_000_000 },
    statusExt: Buffer.concat([Buffer.alloc(2), ...[0, 1].map((i) => receiverStatusBlock({ rssiA: 40 + i }))]),
  });
  const stream = await openEvents();
  const id = `net:127.0.0.1:${unit.port}`;
  const path = `/devices/${encodeURIComponent(id)}`;
  try {
    const added = await request('POST', '/devices', { id, product: 'plugin:wisycom-rack-tx-rx/mrk980', config: {} });
    assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
    const row = await waitFor(async () => {
      const d = (await request('GET', '/devices')).body.devices.find((x) => x.id === id);
      return d?.status.status === 'ok' ? d : null;
    }, 15_000, 'the receiver to open');
    assert.equal(row.channelCount, 2);
    await waitFor(() => latest(stream, id, 'channelName')?.channels?.[2] === 'CAM 2', 4000, 'channel 2 name');
    assert.equal(latest(stream, id, 'frequency').channels[2], 566);
    const m = await waitFor(() => latest(stream, id, 'meters'), 4000, 'meters');
    assert.equal(m.channels[2].rf1, 41 - 107);
  } finally {
    await request('DELETE', path);
    stream.close();
    await unit.close();
  }
});

test('every channel meter, light and reading in a layout is labelled, and binds what its family reports', async () => {
  const { layoutFor } = await import('../driver/layouts.js');
  const withLayout = manifest.products.filter((p) => p.layout);
  assert.equal(withLayout.length, 5, 'every product has a layout');
  for (const p of withLayout) {
    for (const n of p.layout.channel) {
      if (['meter', 'indicator', 'value'].includes(n.type)) assert.ok(n.label && n.label.trim(), `${p.deviceTypeId} ${n.bind} has a label`);
    }
  }
  const byId = (id) => manifest.products.find((p) => p.deviceTypeId === `plugin:wisycom-rack-tx-rx/${id}`).layout.channel;
  assert.equal(byId('mrk980').find((n) => n.bind === 'meters.afDeviation').label, 'Dev', 'a receiver\'s audio meter is its deviation');
  // a unit with no channels keeps SoundBase's own drawing
  assert.equal(layoutFor({ traits: { channelCount: 0 } }), undefined);
});

test('units behind another unit leave host out of transport, so the host does not refuse a second device at one IP', async () => {
  const { discoveryEntry } = await import('../adapter.js');
  const { modelById } = await import('../driver/models.js');
  const m = (id) => ({ model: modelById(id), product: `plugin:wisycom-rack-tx-rx/${id}` });
  for (const id of ['mrk950', 'mrk960']) {
    const chained = discoveryEntry('192.0.2.11', { port: 2101, address: 5, chainIndex: 2, ...m(id) }, 2101, 'Rx');
    assert.equal(chained.id, 'net:192.0.2.11@5');
    assert.equal(chained.transport.host, undefined);
    assert.equal(chained.transport.address, 5);
    const first = discoveryEntry('192.0.2.11', { port: 2101, address: 1, chainIndex: 1, ...m(id) }, 2101, 'Rx');
    assert.equal(first.id, 'net:192.0.2.11');
    assert.equal(first.transport.host, '192.0.2.11');
  }
  // every address field is offered only when adding by hand, so a discovered unit connects without a prompt
  for (const f of manifest.deviceConfigFields) assert.equal(f.manualOnly, true, f.id);
});

test('a unit is taken up only when its network module names one of this plugin\'s products', async () => {
  const { netModelFor } = await import('../driver/models.js');
  for (const [product, id] of [['MRK980', 'mrk980'], ['MRK950', 'mrk950'], ['MRK960', 'mrk960'], ['MRK920', 'mrk920'], ['MPA221', 'mpa221']]) assert.equal(netModelFor(product)?.id, id, product);
  for (const product of ['MTK952', 'MCR54', 'MFL', 'MRK16', 'LBC61', 'MATF', 'MPR60', '', undefined]) assert.equal(netModelFor(product), null, String(product));
});

test('a unit found on another data port carries that port in its id, and is opened on it', async () => {
  const { discoveryEntry, createMonitoringAdapter } = await import('../adapter.js');
  const { modelById } = await import('../driver/models.js');
  const u = { model: modelById('mrk980'), product: 'plugin:wisycom-rack-tx-rx/mrk980' };
  // the module announced port 3000 and the unit answered there
  const e = discoveryEntry('192.0.2.13', { port: 3000, ...u }, 3000, 'MRK980');
  assert.equal(e.id, 'net:192.0.2.13:3000');
  assert.equal(e.transport.port, 3000);
  // the adapter is given the id, the product and the device settings only
  const found = createMonitoringAdapter({ id: e.id, product: e.product, config: {} }, {});
  assert.equal(found.host, '192.0.2.13');
  assert.equal(found.port, 3000);
  // a Data port setting filled with the usual port does not replace the port the unit was found on
  assert.equal(createMonitoringAdapter({ id: e.id, product: e.product, config: { port: 2101 } }, {}).port, 3000);
  // the usual port stays out of the id; a unit added by hand uses its Data port setting
  const usual = discoveryEntry('192.0.2.13', { port: 2101, ...u }, 2101, 'MRK980');
  assert.equal(usual.id, 'net:192.0.2.13');
  assert.equal(createMonitoringAdapter({ id: usual.id, product: usual.product, config: {} }, {}).port, 2101);
  assert.equal(createMonitoringAdapter({ id: 'dev:1', product: e.product, config: { host: '192.0.2.14', port: 4000 } }, {}).port, 4000);
});

// ------------------------------------------------------------------ MRK920 search (Digi modules)

function digiReply(fields) {
  const body = Buffer.concat(fields.map(([c, v]) => Buffer.concat([Buffer.from([c, v.length]), Buffer.from(v)])));
  const head = Buffer.alloc(8);
  head.write('DIGI', 0, 'latin1'); head.writeUInt16BE(2, 4); head.writeUInt16BE(body.length, 6);
  return Buffer.concat([head, body]);
}
const DIGI_FIELDS = (over = {}) => [
  [1, [0x00, 0x40, 0x9d, 1, 2, 3]], [2, [192, 0, 2, 40]], [3, [255, 255, 255, 0]], [4, Buffer.from('MRK920')],
  [11, [192, 0, 2, 1]], [13, Buffer.from('Version 82000856_F6 07/21/2006')], [16, Buffer.from('1')],
].map(([c, v]) => [c, c in over ? over[c] : v]).filter(([, v]) => v !== null);

test('a Digi module\'s reply counts only when complete, and its product is field 4', async () => {
  const addp = await import('../driver/addp.js');
  const r = addp.parseConfReply(digiReply(DIGI_FIELDS()));
  assert.deepEqual(r, {
    ip: '192.0.2.40', mac: '00:40:9d:01:02:03', netmask: '255.255.255.0', gateway: '192.0.2.1',
    product: 'MRK920', firmware: 'Version 82000856_F6 07/21/2006', dhcp: true,
  });
  // every one of the seven fields has to be there
  for (const code of [1, 2, 3, 4, 11, 13, 16]) assert.equal(addp.parseConfReply(digiReply(DIGI_FIELDS({ [code]: null }))), null, `without field ${code}`);
  // DHCP is on only when the field is the text "1"
  assert.equal(addp.parseConfReply(digiReply(DIGI_FIELDS({ 16: Buffer.from('0') }))).dhcp, false);
  assert.equal(addp.parseConfReply(digiReply(DIGI_FIELDS({ 16: [1] }))).dhcp, false);
  // a field sent twice keeps its first value
  assert.equal(addp.parseConfReply(digiReply([...DIGI_FIELDS(), [4, Buffer.from('OTHER')]])).product, 'MRK920');
  // the length field has to match the message
  assert.equal(addp.parseConfReply(Buffer.concat([digiReply(DIGI_FIELDS()), Buffer.from([0])])), null);
  assert.equal(addp.parseConfReply(digiReply(DIGI_FIELDS()).subarray(0, 30)), null);
  assert.equal(addp.parseConfReply(digiReply(DIGI_FIELDS({ 2: [192, 0, 2] }))), null, 'an address of three bytes');
});

test('the MRK920 search reports what each module names, and only one that names the MRK920 passes the product filter', async () => {
  const dgram = await import('node:dgram');
  const addp = await import('../driver/addp.js');
  const { netModelFor } = await import('../driver/models.js');
  // two modules answer the search: one fitted in an MRK920, one in something else
  const module = dgram.createSocket('udp4');
  module.on('message', (buf, rinfo) => {
    module.send(digiReply(DIGI_FIELDS({ 2: [127, 0, 0, 1], 4: Buffer.from('PRINTER') })), rinfo.port, rinfo.address);
    module.send(digiReply(DIGI_FIELDS({ 2: [127, 0, 0, 2] })), rinfo.port, rinfo.address);
  });
  await new Promise((r) => module.bind(0, '127.0.0.1', r));
  try {
    const found = await addp.search({ targets: ['127.0.0.1'], multicast: false, port: module.address().port, timeoutMs: 300 });
    assert.deepEqual(found.map((f) => [f.ip, f.product]).sort(), [['127.0.0.1', 'PRINTER'], ['127.0.0.2', 'MRK920']]);
    assert.deepEqual(found.filter((f) => netModelFor(f.product)).map((f) => f.ip), ['127.0.0.2']);
    assert.equal(netModelFor('mrk920'), null, 'the name is compared exactly');
  } finally {
    module.close();
  }
});

test('a refresh cut short by closing the device is not reported as a lost unit', async () => {
  const { startFakeUnit } = await import('../driver/fake/fake-unit.js');
  const { createMonitoringAdapter } = await import('../adapter.js');
  const unit = await startFakeUnit({ model: 'mrk980', name: 'MRK980' });
  const adapter = createMonitoringAdapter({ id: `net:127.0.0.1:${unit.port}`, product: 'plugin:wisycom-rack-tx-rx/mrk980', config: {} }, { refreshIntervalMs: 1000, meterIntervalMs: 60_000 });
  const fatal = [];
  adapter.onFatal = (err) => fatal.push(err.message);
  const until = async (check, what) => {
    for (const deadline = Date.now() + 10_000; !check();) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  try {
    await adapter.open();
    // the next refresh hangs until it is told to fail, as one does whose connection is closed under it
    let fail = null;
    adapter.unit.refresh = () => new Promise((_, reject) => { fail = reject; });
    await until(() => fail, 'the next refresh to start');
    await adapter.close();
    fail(new Error('link closed'));
    await until(() => adapter.refreshing === false, 'the refresh to end');
    assert.deepEqual(fatal, []);
  } finally {
    await adapter.close().catch(() => {});
    await unit.close();
  }
});

test('a unit is known only by the exact name of one of this plugin\'s products', async () => {
  const { modelFromIdName, netModelFor } = await import('../driver/models.js');
  for (const [name, id] of [['MRK980', 'mrk980'], ['MRK950', 'mrk950'], ['MRK960', 'mrk960'], ['MRK920', 'mrk920'], ['MPA221', 'mpa221']]) assert.equal(modelFromIdName(name)?.id, id, name);
  for (const name of ['mrk980', 'MRK98', 'MRK9800', ' MRK980', 'MRK16', '', undefined]) assert.equal(modelFromIdName(name), null, String(name));
  for (const product of ['mrk980', ' MRK980', 'MRK980 ']) assert.equal(netModelFor(product), null, product);
});
