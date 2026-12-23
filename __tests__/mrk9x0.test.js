// MRK950 / MRK960 dual receivers against a fake link.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Link } from '../driver/link.js';
import { Mrk9x0Device, MODELS, listReceivers, codec } from '../driver/netv2/mrk9x0/index.js';
import { errorText, receiverAlarms } from '../driver/netv2/mrk9x0/errors.js';
import { startMrk9x0Fake, rxStatusBlock } from '../driver/fake/mrk9x0-fake.js';
import { startSimulators } from '../driver/fake/simulate.js';
import { layoutFor } from '../driver/layouts.js';

const model = (id) => MODELS.find((m) => m.id === id);

async function open(fakeOpts, id = 'mrk960', base) {
  const fake = await startMrk9x0Fake(fakeOpts);
  const link = new Link({ host: '127.0.0.1', port: fake.port, timeoutMs: 300, tries: 1 });
  await link.connect();
  const states = [];
  const report = (key, value) => states.push({ key, value });
  const dev = new Mrk9x0Device({ link, model: model(id), report, base });
  const last = (key) => states.filter((s) => s.key === key).at(-1)?.value;
  return { fake, link, dev, states, last, close: async () => { link.close(); await fake.close(); } };
}

test('bus addresses: secondary processor at the base, main processor and receiver 1 at base + 1, receiver 2 at base + 2', () => {
  assert.deepEqual(codec.addressesOf(1), { si: 1, fs: 2, rx: [2, 3] });
  assert.deepEqual(codec.addressesOf(5), { si: 5, fs: 6, rx: [6, 7] });
});

test('frequency is a 24-bit count of 250 Hz steps, big-endian', () => {
  assert.deepEqual([...codec.encodeFreq(606_125_000)], [0x24, 0xfe, 0xb4]);
  assert.equal(codec.decodeFreq(codec.encodeFreq(606_125_000)), 606_125_000);
});

test('RSSI converts as -10 + raw / 3.1875 dBuV', () => {
  assert.equal(codec.rssiDbuv(0), -10);
  assert.equal(codec.rssiDbuv(255), 70);
  assert.equal(codec.rssiDbuv(100), 21.37);
});

test('deviation percent follows the NR system scale', () => {
  assert.equal(codec.deviationPercent(150, 1), 100); // 75 kHz scale
  assert.equal(codec.deviationPercent(80, 27), 100); // default 40 kHz scale
  assert.equal(codec.deviationPercent(100, 27), 125);
  assert.equal(codec.deviationPercent(50, 34), Math.trunc((25 / 25.12) * 100));
  assert.equal(codec.deviationPercent(Math.round(28.4 * 2), 38), 100);
  // system 35: measured curve
  assert.equal(codec.deviationPercent(100, 35), 100); // 50 kHz -> 100 %
  assert.equal(codec.deviationPercent(116, 35), 125); // 58 kHz -> 125 %
});

test('the system-35 curve interpolates between its points', () => {
  // 40 kHz lies between 36 kHz (50 %) and 43 kHz (70 %)
  assert.equal(codec.deviationPercent(80, 35), Math.trunc((Math.trunc(50 * 3) + Math.trunc(70 * 4)) / 7));
  assert.equal(codec.deviationPercent(20, 35), Math.trunc((10 / 14) * 5)); // below the first point
  assert.equal(codec.deviationPercent(200, 35), Math.trunc((100 / 75) * 141)); // above the last point
});

test('status: meters in dBm, diversity, deviation, battery from level', () => {
  const s = codec.decodeStatus(rxStatusBlock({ rssiA: 40, rssiB: -20, dev: 60, diversity: 3, battery: 5 }));
  assert.equal(s.pllLocked, true);
  assert.equal(s.batteryPercent, 75);
  const m = codec.toMeters(s, 27);
  assert.ok(Math.abs(m.rf1 - (40 - 107)) < 0.2, String(m.rf1));
  assert.equal(m.rf2, -107, 'RSSI below 0 dBuV shows as 0');
  assert.equal(m.div1, true);
  assert.equal(m.div2, true);
  assert.equal(m.afDeviation, 75);
  assert.equal(m.afOver, false);
  assert.equal(m.af, Math.round(20 * Math.log10(75 / 125) * 10) / 10);
  const over = codec.toMeters(codec.decodeStatus(rxStatusBlock({ dev: 110 })), 27);
  assert.equal(over.afDeviation, 137);
  assert.equal(over.afOver, true);
  assert.equal(over.af, 0);
  assert.equal(codec.toMeters(codec.decodeStatus(rxStatusBlock({ scan: true }))), null, 'a scan block alone is not a full reading');
});

test('status: the card readings in the receiver\'s own units', () => {
  const s = codec.decodeStatus(rxStatusBlock({ rssiA: 40, rssiB: -20, dev: 60, diversity: 2, line: true, com: false, gpi: true, locked: true, pll: false, battery: 2 }));
  const m = codec.toMeters(s, 27);
  assert.ok(Math.abs(m.rfDbuvA - 40) < 0.2, 'RF in dBuV');
  assert.equal(m.rfDbuvB, 0, 'never below 0');
  assert.deepEqual([m.div1, m.div2], [false, true]);
  assert.deepEqual([m.lineOn, m.comOn, m.gpiOn], [true, false, true]);
  assert.equal(m.remoteLocked, true);
  assert.deepEqual([m.pllLocked, m.pllUnlocked], [false, true]);
  assert.equal(m.batteryValid, true);
  assert.equal(m.devBar, 84, '75 % stands at 84 on the bar');
  // a battery the receiver hears of but cannot read is not valid
  assert.equal(codec.toMeters(codec.decodeStatus(rxStatusBlock({ battery: 2, batteryOk: false })), 27).batteryValid, false);
  assert.equal(codec.toMeters(codec.decodeStatus(rxStatusBlock({ battery: null })), 27).batteryValid, false);
});

test('the deviation bar: where each percent stands, and its zones', () => {
  for (const [pct, bar] of [[0, 0], [10, 16], [20, 34], [30, 43], [50, 61], [70, 79], [90, 97], [100, 106], [110, 114], [124, 124]]) {
    assert.equal(codec.deviationBar(pct), bar, `${pct} %`);
  }
  assert.equal(codec.deviationBar(93.9), 100, 'the percentage is cut to a whole number');
  assert.equal(codec.deviationBar(137), 124, 'above the scale the bar is full');
  assert.equal(codec.deviationBar(-3), 0);
  assert.deepEqual(codec.DEVIATION_BAR_SCALE, { min: 0, max: 125, warnAt: 100, alarmAt: 112.5 });
  assert.deepEqual(codec.RF_BAR, { min: 0, max: 70 });
});

test('the RF bar turns around only after more than 4 dB the other way', () => {
  const st = { level: Infinity, up: true };
  assert.equal(codec.rfBarStep(st, 40), 40, 'the first reading is taken');
  assert.equal(codec.rfBarStep(st, 38), 38, 'still falling: followed');
  assert.equal(codec.rfBarStep(st, 41), 38, '3 dB up after falling: held');
  assert.equal(codec.rfBarStep(st, 42), 38, 'exactly 4 dB: held');
  assert.equal(codec.rfBarStep(st, 42.5), 42.5, 'more than 4 dB: turned');
  assert.equal(codec.rfBarStep(st, 43), 43, 'rising: followed');
  assert.equal(codec.rfBarStep(st, 40), 43, '3 dB down after rising: held');
  assert.equal(codec.rfBarStep(st, 38), 38);
  assert.equal(codec.rfBarStep(st, -6), 0, 'never below 0');
});

test('an MRK960 reads both receivers and the unit, and reports them', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', name: 'STAGE L', rx: [{ name: 'VOX 1', freqHz: 518_100_000 }, { name: 'VOX 2', nr: 35 }] }] });
  t.after(h.close);
  await h.dev.refresh();
  assert.deepEqual(h.last('channelName'), { channels: { 1: 'VOX 1', 2: 'VOX 2' } });
  assert.deepEqual(h.last('frequency'), { channels: { 1: 518.1, 2: 607 } });
  const s = h.last('x.wisycom-rack-tx-rx.settings').channels;
  assert.equal(s[1].squelch, '7.0');
  assert.equal(s[1].noiseReduction, 'ENR-Wisy');
  assert.equal(s[2].noiseReduction, 'SR');
  assert.equal(s[1].toneSquelch, 'OFF');
  assert.equal(s[1].toneSquelchDelay, 500);
  assert.equal(s[1].maxOutputLevel, '12 dBu', 'level code 1 on firmware 1.1.0.H');
  assert.equal(s[2].lineGainAnalog, 0);
  assert.equal(s[1].tunedChannel, '1.1');
  assert.equal(s[1].displayTimeout, 30);
  assert.equal(s[1].displayOffTimeout, 60);
  assert.equal(s[1].frequencyDiversity, false);
  assert.equal(s[1].txBatteryMonitor, true);
  assert.ok(!('lineGainDigital' in s[1]), 'no AES/EBU output fitted');
  const u = h.last('x.wisycom-rack-tx-rx.unit');
  assert.equal(u.unitName, 'STAGE L');
  assert.equal(u.boosterA, false);
  assert.equal(u.boosterASwitch, false);
  assert.equal(u.boosterAOk, null, 'a booster that is off has no voltage verdict');
  assert.equal(u.boosterACurrentOk, null);
  assert.equal(u.alarms, '');
  assert.equal(u.temperature, 38);
  assert.equal(u.fan1, 'running');
  assert.equal(u.wordClock, 'Int48KHz');
  assert.equal(u.options, 'LINE, COM');
  for (const id of ['outputType', 'hardwareType', 'signalProcessing', 'outputs']) assert.ok(!(id in u), `${id} is not reported`);
  assert.equal(u.tuningRange, '470–790 MHz');
  assert.equal(u.firmware, '1.1.0.H');
  assert.equal(u.enabledNr, 'NONE, ENR-Wisy, SK, SR, EVO');
  assert.equal(u.secondaryTemperature, 31);
  assert.equal(h.dev.identity().model, 'MRK960');

  const props = new Map(h.dev.properties().map((p) => [p.id, p]));
  assert.equal(props.get('frequency').value.min, 470);
  assert.equal(props.get('frequency').value.step, 0.025);
  assert.deepEqual(props.get('noiseReduction').value.options, ['NONE', 'ENR-Wisy', 'SK', 'SR', 'EVO']);
  assert.deepEqual(props.get('maxOutputLevel').value.options, ['6 dBu', '12 dBu', '18 dBu']);
  assert.deepEqual(props.get('rssiDetector').value.options, ['Normal', 'Min', 'Max']);
  assert.equal(props.get('displayOffTimeout').value.unit, 'min');
  assert.equal(props.get('displayContrast').label, 'Brightness');
  // every mode is listed; which of them a receiver can run is checked when one is written
  assert.deepEqual(props.get('toneSquelch').value.options, ['OFF', 'ON', 'ADV']);
  assert.deepEqual([h.dev.tsqModes(0), h.dev.tsqModes(1)], [['OFF', 'ON', 'ADV'], ['OFF']], 'ENR-Wisy runs ON and ADV, SR neither');
  assert.equal(props.get('squelch').scope, 'channel');
  assert.equal(props.get('boosterA').scope, 'device');
  assert.equal(props.get('tunedChannel').access, 'readOnly');
  assert.ok(h.dev.propertyGroups().some((g) => g.id === 'booster'));
});

test('meters come from one extended status request to the main processor', async (t) => {
  const h = await open({ units: [{ rx: [{ status: rxStatusBlock({ rssiA: 50, rssiB: 20, dev: 80, diversity: 1, battery: 7 }) },
    { status: rxStatusBlock({ rssiA: 10, dev: 0, diversity: 2 }), nr: 1 }] }] });
  t.after(h.close);
  await h.dev.refresh();
  h.fake.log.length = 0;
  assert.equal(await h.dev.pollStatus(), true);
  assert.deepEqual(h.fake.log.map((l) => [l.dst, l.cmd]), [[2, 0x0c]]);
  const m = h.last('meters').channels;
  assert.ok(Math.abs(m[1].rf1 - (50 - 107)) < 0.2);
  assert.ok(Math.abs(m[1].rf2 - (20 - 107)) < 0.2);
  assert.equal(m[1].div1, true);
  assert.equal(m[1].div2, false);
  assert.equal(m[1].afDeviation, 100);
  assert.equal(m[2].div2, true);
  assert.equal(m[2].afDeviation, 0);
  assert.equal(m[2].af, -60);
  assert.deepEqual(h.last('battery').channels, { 1: { percent: 100 } });
  assert.deepEqual([m[1].batteryValid, m[2].batteryValid], [true, false]);
  assert.ok(Math.abs(m[1].rfBarA - 50) < 0.2, 'the RF bar in dBuV');
  assert.equal(m[1].devBar, 106);
  assert.equal(m[1].afPeak, false);
});

test('without extended status, each receiver is asked for its own status', async (t) => {
  const h = await open({ units: [{ unsupported: [0x0c] }] });
  t.after(h.close);
  await h.dev.refresh();
  h.fake.log.length = 0;
  await h.dev.pollStatus();
  assert.deepEqual(h.fake.log.map((l) => [l.dst, l.cmd]), [[2, 0x0c], [2, 0x0d], [3, 0x0d]]);
  assert.ok(h.last('meters').channels[2]);
});

test('writes are clamped, sent to the right processor, and read back', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  await h.dev.refresh();
  const u = h.fake.unit(0);

  await h.dev.set({ propertyId: 'frequency', channelIndex: 2, value: 606.137 });
  assert.equal(u.rx[1].freqHz, 606_125_000, 'snapped to the 25 kHz step');
  assert.equal(h.last('frequency').channels[2], 606.125);
  await h.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 900 });
  assert.equal(u.rx[0].freqHz, 790_000_000, 'clamped to the tuning range');

  await h.dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'LEAD VOCAL MIC' });
  assert.equal(u.rx[0].name, 'LEAD VOCAL M');
  assert.equal(h.last('channelName').channels[1], 'LEAD VOCAL M');

  await h.dev.set({ propertyId: 'squelch', channelIndex: 1, value: '20.0' });
  assert.equal(u.rx[0].squelch, 23);
  await h.dev.set({ propertyId: 'squelch', channelIndex: 1, value: 99 });
  assert.equal(u.rx[0].squelch, 48, 'index clamped');
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].squelch, '60.0');

  await h.dev.set({ propertyId: 'toneSquelch', channelIndex: 2, value: 'ADV' });
  assert.deepEqual(u.rx[1].tsq, [2, 0x11, 0x00], 'tone squelch options kept');

  await h.dev.set({ propertyId: 'lineGainAnalog', channelIndex: 1, value: -40 });
  assert.equal(u.rx[0].outGain[0], -24);
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].lineGainAnalog, -24);

  await h.dev.set({ propertyId: 'calToneCom', channelIndex: 1, value: true });
  assert.deepEqual(u.rx[0].output, [1, 2], 'output level kept');

  u.rx[0].tsq = [1, 0x11, 0x00];
  h.fake.log.length = 0;
  await h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 'SK' });
  assert.equal(u.rx[0].nr, 34);
  assert.ok(h.fake.log.some((l) => l.dst === 2 && l.cmd === 0x21 && !l.payload.length), 'tone squelch is read again after an NR change');
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].toneSquelch, 'ON');
  await assert.rejects(h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'ADV' }),
    (e) => e.status === 400 && /SK/.test(e.message), 'SK runs no tone squelch');
  assert.deepEqual(u.rx[0].tsq, [1, 0x11, 0x00]);
  await h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'OFF' });
  assert.deepEqual(u.rx[0].tsq, [0, 0x11, 0x00]);

  await h.dev.set({ propertyId: 'maxOutputLevel', channelIndex: 2, value: '18 dBu' });
  assert.deepEqual(u.rx[1].output, [2, 0]);
  await h.dev.set({ propertyId: 'rssiDetector', channelIndex: 1, value: 'Max' });
  assert.equal(u.rx[0].detector, 2);
  await h.dev.set({ propertyId: 'rssiDetector', channelIndex: 1, value: 3 });
  assert.equal(u.rx[0].detector, 2, 'a detector code above Max is never sent');
  assert.ok(!h.fake.log.some((l) => l.cmd === 0x29 && l.payload[0] > 2));
  h.fake.log.length = 0;
  await assert.rejects(h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 'Q5X' }),
    (e) => e.status === 400 && /not one this unit has enabled/.test(e.message), 'a system the unit has not enabled is refused');
  assert.equal(u.rx[0].nr, 34);
  assert.ok(!h.fake.log.some((l) => l.cmd === 0x2c && l.payload.length > 1), 'no NR selection was sent');

  await h.dev.set({ propertyId: 'toneSquelchDelay', channelIndex: 1, value: 1234 });
  assert.equal(u.rx[0].tsqDelay, 1200);
  await h.dev.set({ propertyId: 'displayTimeout', channelIndex: 1, value: 3 });
  assert.deepEqual(u.rx[0].display, [5, 8]);
  await h.dev.set({ propertyId: 'displayOffTimeout', channelIndex: 2, value: 999 });
  assert.equal(u.rx[1].offTimeout, 48);

  await h.dev.set({ propertyId: 'boosterB', value: true });
  assert.equal(u.abias & 0x11, 0x10, 'only booster B switched on');
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').boosterB, true);
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').boosterA, false);

  await h.dev.set({ propertyId: 'unitName', value: 'RACK-A-01' });
  assert.equal(u.name, 'RACK-A-0');
  assert.ok(h.fake.log.some((l) => l.dst === 1 && l.cmd === 0x20 && l.payload.length), 'unit name goes to the secondary processor');

  await assert.rejects(h.dev.set({ propertyId: 'temperature', value: 1 }), (e) => e.status === 400);
  await assert.rejects(h.dev.set({ propertyId: 'nope', value: 1 }), (e) => e.status === 400);
  await assert.rejects(h.dev.set({ propertyId: 'squelch', channelIndex: 3, value: 1 }), (e) => e.status === 400);
});

test('an MRK950 offers only what it has', async (t) => {
  const h = await open({ units: [{ model: 'mrk950' }] }, 'mrk950');
  t.after(h.close);
  await h.dev.refresh();
  const ids = new Set(h.dev.properties().map((p) => p.id));
  for (const id of ['lineGainAnalog', 'toneSquelchDelay', 'frequencyDiversity', 'displayOffTimeout', 'txBatteryMonitor', 'wordClock', 'displayTimeout']) {
    assert.ok(!ids.has(id), `${id} is not offered`);
  }
  for (const id of ['squelch', 'toneSquelch', 'noiseReduction', 'maxOutputLevel', 'displayBacklight', 'displayContrast', 'boosterA']) assert.ok(ids.has(id), id);
  assert.ok(!h.fake.log.some((l) => l.cmd === 0x3a || l.cmd === 0x3b || l.cmd === 0x6c), 'MRK960-only reads are not sent');
  await h.dev.set({ propertyId: 'displayContrast', channelIndex: 1, value: 14 });
  assert.deepEqual(h.fake.unit(0).rx[0].display, [5, 10]);
  await assert.rejects(h.dev.set({ propertyId: 'lineGainAnalog', channelIndex: 1, value: 0 }), (e) => e.status === 400);
});

test('combined output and tone-squelch writes require a successful current read', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  const send = h.link.netv2.bind(h.link);
  let failed = new Set([codec.CMD.OUTPUT, codec.CMD.TSQ]);
  h.link.netv2 = async (dst, cmd, payload, opts) => {
    if (dst === 2 && failed.has(cmd) && !payload?.length) throw new Error('read failed');
    return send(dst, cmd, payload, opts);
  };
  const rx = h.fake.unit(0).rx[0];
  rx.output = [2, 2];
  rx.tsq = [0, 0x55, 0xaa];
  await h.dev.refresh();
  h.fake.log.length = 0;
  for (const [propertyId, value] of [['maxOutputLevel', '6 dBu'], ['calToneLine', true], ['calToneCom', false], ['toneSquelch', 'ON']]) {
    await assert.rejects(h.dev.set({ propertyId, channelIndex: 1, value }), (e) => e.status === 400 && /have not been read/.test(e.message));
  }
  assert.ok(!h.fake.log.some((r) => r.dst === 2 && [codec.CMD.OUTPUT, codec.CMD.TSQ].includes(r.cmd) && r.payload.length));
  assert.deepEqual(rx.output, [2, 2]);
  assert.deepEqual(rx.tsq, [0, 0x55, 0xaa]);
  failed = new Set();
  await h.dev.refresh();
  await h.dev.set({ propertyId: 'calToneLine', channelIndex: 1, value: true });
  assert.deepEqual(rx.output, [2, 3]);
  await h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'ON' });
  assert.deepEqual(rx.tsq, [1, 0x55, 0xaa]);
  failed = new Set([codec.CMD.OUTPUT]);
  await h.dev.set({ propertyId: 'calToneLine', channelIndex: 1, value: false });
  assert.deepEqual(rx.output, [2, 2]);
  await assert.rejects(h.dev.set({ propertyId: 'calToneCom', channelIndex: 1, value: false }), /have not been read/);
  assert.deepEqual(rx.output, [2, 2], 'a failed read-back invalidates the previous output cache');
  failed = new Set([codec.CMD.TSQ]);
  await h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 'SK' });
  h.fake.log.length = 0;
  await assert.rejects(h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'OFF' }), /have not been read/);
  assert.ok(!h.fake.log.some((r) => r.dst === 2 && r.cmd === codec.CMD.TSQ && r.payload.length));
});

test('firmware revisions order a..z then A..Z', () => {
  const v = (text) => codec.decodeVersion(Buffer.from([49, 49, 48, 0, 0, text.charCodeAt(0)]));
  assert.equal(codec.versionAtLeast(v('H'), '1.1.0.v'), true, 'an upper-case revision is later than any lower-case one');
  assert.equal(codec.versionAtLeast(v('v'), '1.1.0.H'), false);
  assert.equal(codec.versionAtLeast(v('C'), '1.1.0.H'), false);
  assert.equal(codec.versionAtLeast(v('C'), '1.1.0.v'), true);
  assert.equal(codec.versionAtLeast(v('u'), '1.1.0.v'), false);
  assert.equal(codec.versionAtLeast(v('Z'), '1.1.0.H'), true);
  assert.equal(codec.versionAtLeast(codec.decodeVersion(Buffer.from([49, 50, 48, 0, 0, 97])), '1.1.0.H'), true, 'numbers first');
  assert.equal(codec.versionAtLeast(null, '1.1.0.v'), false, 'an unknown version is not at least anything');
});

test('an MRK960 with older firmware does not offer the later features', async (t) => {
  // 1.1.0.v: tone squelch delay, but not yet output gain, battery monitor or word clock; output levels 0 / 6 / 12
  const h = await open({ units: [{ model: 'mrk960', fsVersion: '1.1.0.v' }] });
  t.after(h.close);
  await h.dev.refresh();
  const props = new Map(h.dev.properties().map((p) => [p.id, p]));
  for (const id of ['lineGainAnalog', 'txBatteryMonitor', 'wordClock']) assert.ok(!props.has(id), id);
  assert.ok(props.has('toneSquelchDelay'));
  assert.ok(props.has('frequencyDiversity'));
  assert.deepEqual(props.get('maxOutputLevel').value.options, ['0 dBu', '6 dBu', '12 dBu']);
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].maxOutputLevel, '6 dBu');
  assert.ok(!h.fake.log.some((l) => l.cmd === 0x69 || (l.cmd === 0x6c && l.payload[0] !== 1)), 'what this firmware lacks is not asked for');

  // 1.1.0.C comes after every lower-case revision and before 1.1.0.H
  const c = await open({ units: [{ model: 'mrk960', fsVersion: '1.1.0.C' }] });
  t.after(c.close);
  await c.dev.refresh();
  const ids = new Set(c.dev.properties().map((p) => p.id));
  assert.ok(ids.has('toneSquelchDelay'));
  assert.ok(!ids.has('lineGainAnalog'));

  // earlier than 1.1.0.v: none of them
  const old = await open({ units: [{ model: 'mrk960', fsVersion: '1.1.0.k' }] });
  t.after(old.close);
  await old.dev.refresh();
  const oldIds = new Set(old.dev.properties().map((p) => p.id));
  assert.ok(!oldIds.has('toneSquelchDelay'));
  assert.ok(!oldIds.has('lineGainAnalog'));
});

test('opening fails with a reason when nothing answers at the base address', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  await h.dev.open(); // the fake answers
  const silent = new Mrk9x0Device({ link: { host: '192.0.2.9', netv2: async () => { throw new Error('no answer'); } }, model: model('mrk960'), report: () => {}, base: 5 });
  await assert.rejects(silent.open(), /does not answer as an MRK960 at bus address 5/);
});

test('with no firmware version read, the firmware-dependent features are off', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', unsupported: [0x06] }] });
  t.after(h.close);
  await h.dev.refresh();
  const ids = new Set(h.dev.properties().map((p) => p.id));
  for (const id of ['lineGainAnalog', 'toneSquelchDelay', 'txBatteryMonitor', 'wordClock']) assert.ok(!ids.has(id), id);
  assert.ok(ids.has('frequencyDiversity'), 'what depends on the model alone stays');
});

test('configuration: the outputs word has its low byte first', async (t) => {
  // 0x0211 = LINE on XLR, COM on XLR, AES/EBU; on the wire 11 02
  const p = Buffer.from([2, 0x11, 0x02, 1, 0x01, 0xd6, 0x03, 0x16, 0x61, 0xa8, 16, 64]);
  const cfg = codec.decodeConfig(p);
  assert.equal(cfg.out, 0x0211);
  assert.equal(cfg.aesOut, true);
  assert.equal(cfg.lineOutXlr, true);
  assert.equal(cfg.lineOutTransformer, false);
  assert.equal(cfg.gpiOut, false);
  assert.equal(cfg.minFreqMHz, 470);
  assert.equal(cfg.maxFreqMHz, 790);
  assert.equal(cfg.pllStepHz, 25000);

  const h = await open({ units: [{ model: 'mrk960', config: { out: 0x0211 } }] });
  t.after(h.close);
  await h.dev.refresh();
  const cfgRead = h.fake.log.find((l) => l.cmd === 0x24);
  assert.equal(cfgRead.dst, 2);
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').options, 'LINE, COM, AES-EBU');
  // every option, in the order they are listed
  assert.equal(codec.optionsText(codec.decodeConfig(Buffer.from([2, 0x77, 0x0f, 0x02, 0x01, 0xd6, 0x03, 0x16, 0x61, 0xa8, 16, 64]))),
    'LINE, Line trafo, COM, COM trafo, GPI, DSP, Ethersound, AES-EBU, Ethernet');
  assert.equal(codec.optionsText(codec.decodeConfig(Buffer.from([2, 0x00, 0x04, 0x01, 0x01, 0xd6, 0x03, 0x16, 0x61, 0xa8, 16, 64]))),
    'Ethersound', 'a unit with EtherSound only is not called analog; signal processing 1 is not DSP');
  assert.ok(h.dev.properties().some((x) => x.id === 'lineGainDigital'), 'the AES/EBU gain is offered');
});

test('readings: a control-board temperature below zero, and a detector code the receiver may report', async (t) => {
  assert.equal(codec.decodeTempSi(Buffer.from([0xfb, 0x05])).temperature, -5);
  const h = await open({ units: [{ model: 'mrk960', tempSi: [0xf6, 0x01], rx: [{ detector: 3 }] }] });
  t.after(h.close);
  await h.dev.refresh();
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').secondaryTemperature, -10);
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].rssiDetector, 'Mean');
});

test('NR names: the top bit below 240 is not part of the number; systems sharing a name stay selectable', async (t) => {
  assert.equal(codec.nrName(27), 'ENR-Wisy');
  assert.equal(codec.nrName(0x80 | 27), 'ENR-Wisy');
  assert.equal(codec.nrName(254), 'Autosetup');
  assert.equal(codec.nrName(255), '-');
  // a code with no name of its own: one text for all of them, told apart by number where they are offered
  for (const code of [2, 31, 42, 49, 100, 240, 241, 243, 253]) assert.equal(codec.nrName(code), '00?', `code ${code}`);
  assert.deepEqual([...codec.nrLabels([27, 240, 241]).values()], ['ENR-Wisy', '00? (240)', '00? (241)']);
  assert.deepEqual([...codec.nrLabels([1, 17, 27]).values()], ['NONE (1)', 'NONE (17)', 'ENR-Wisy']);

  const h = await open({ units: [{ model: 'mrk950', enabledNr: [1, 17, 27], rx: [{ nr: 1 }, { nr: 27 }] }] }, 'mrk950');
  t.after(h.close);
  await h.dev.refresh();
  const props = new Map(h.dev.properties().map((p) => [p.id, p]));
  assert.deepEqual(props.get('noiseReduction').value.options, ['NONE (1)', 'NONE (17)', 'ENR-Wisy']);
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].noiseReduction, 'NONE (1)');
  await h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 'NONE (17)' });
  assert.equal(h.fake.unit(0).rx[0].nr, 17);
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].noiseReduction, 'NONE (17)');
});

test('tone squelch modes by NR system and model, for systems the unit has enabled', () => {
  const all = [17, 22, 27, 32, 34, 39];
  assert.deepEqual(codec.tsqModesFor(27, true, all), ['OFF', 'ON', 'ADV']);
  assert.deepEqual(codec.tsqModesFor(32, true, all), ['OFF', 'ADV']);
  assert.deepEqual(codec.tsqModesFor(39, true, all), ['OFF', 'ADV']);
  assert.deepEqual(codec.tsqModesFor(39, false, all), [], 'not a system an MRK950 knows: no modes at all');
  assert.deepEqual(codec.tsqModesFor(17, true, all), ['OFF']);
  assert.deepEqual(codec.tsqModesFor(34, false, all), ['OFF']);
  assert.deepEqual(codec.tsqModesFor(22, true, all), ['OFF', 'ON', 'ADV']);
  assert.deepEqual(codec.tsqModesFor(22, false, all), []);
  assert.deepEqual(codec.tsqModesFor(undefined, true, all), []);
  assert.deepEqual(codec.tsqModesFor(27, true, [17, 34]), [], 'a system the unit has not enabled has no modes');
  assert.deepEqual(codec.tsqModesFor(27, true, null), [], 'nor has any while the enabled list is unread');
});

test('tone squelch is refused while the receiver runs an NR system the unit has not enabled', async (t) => {
  // receiver 1 is set to ENR-Wisy (27), which this unit does not list as enabled
  const h = await open({ units: [{ model: 'mrk960', enabledNr: [34, 35], rx: [{ nr: 27 }, { nr: 34 }] }] });
  t.after(h.close);
  await h.dev.refresh();
  assert.deepEqual([h.dev.tsqModes(0), h.dev.tsqModes(1)], [[], ['OFF']], 'receiver 1 has no mode at all, receiver 2 (SK) only OFF');
  h.fake.log.length = 0;
  await assert.rejects(h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'ON' }), (e) => e.status === 400);
  await assert.rejects(h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'OFF' }), (e) => e.status === 400);
  assert.ok(!h.fake.log.some((l) => l.cmd === codec.CMD.TSQ && l.payload.length), 'nothing was written');
  await h.dev.set({ propertyId: 'toneSquelch', channelIndex: 2, value: 'OFF' });
  await assert.rejects(h.dev.set({ propertyId: 'toneSquelch', channelIndex: 2, value: 'ON' }),
    (e) => e.status === 400 && /SK/.test(e.message) && /available: OFF/.test(e.message));
});

test('antenna boosters: the control is the activation bit, and switching one leaves the other as it was', async (t) => {
  // A: switch on, not activated, voltage wrong. B: activated, switch off.
  const h = await open({ units: [{ model: 'mrk960', abias: 0x09 | 0x20 }] });
  t.after(h.close);
  await h.dev.refresh();
  let u = h.last('x.wisycom-rack-tx-rx.unit');
  assert.deepEqual([u.boosterA, u.boosterASwitch], [false, true], 'A: activation and switch are separate bits');
  assert.deepEqual([u.boosterB, u.boosterBSwitch], [true, false]);
  assert.deepEqual([u.boosterAOk, u.boosterACurrentOk], [false, true], 'A is on: its voltage is wrong, its current right');
  assert.deepEqual([u.boosterBOk, u.boosterBCurrentOk], [null, null], 'B is off: neither is judged');

  h.fake.log.length = 0;
  await h.dev.set({ propertyId: 'boosterA', value: true });
  const sent = h.fake.log.find((l) => l.dst === 1 && l.cmd === 0x21 && l.payload.length);
  assert.deepEqual([...sent.payload], [0x03], 'A activated, B kept activated (its activation bit, not its switch)');
  u = h.last('x.wisycom-rack-tx-rx.unit');
  assert.deepEqual([u.boosterA, u.boosterB], [true, true]);

  h.fake.log.length = 0;
  await h.dev.set({ propertyId: 'boosterB', value: false });
  assert.deepEqual([...h.fake.log.find((l) => l.cmd === 0x21 && l.payload.length).payload], [0x01], 'B off, A kept on');
  const props = new Map(h.dev.properties().map((p) => [p.id, p]));
  assert.equal(props.get('boosterASwitch').access, 'readOnly');
  assert.equal(props.get('boosterA').label, 'Antenna A booster activation');
});

test('a booster is not written before the booster state has been read', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', abias: 0x33 }] });
  t.after(h.close);
  const send = h.link.netv2.bind(h.link);
  let fail = true;
  h.link.netv2 = async (dst, cmd, payload, opts) => {
    if (fail && dst === 1 && cmd === codec.CMD.ABIAS && !payload?.length) throw new Error('read failed');
    return send(dst, cmd, payload, opts);
  };
  await h.dev.refresh();
  h.fake.log.length = 0;
  await assert.rejects(h.dev.set({ propertyId: 'boosterA', value: false }), (e) => e.status === 400 && /has not been read/.test(e.message));
  assert.ok(!h.fake.log.some((l) => l.cmd === codec.CMD.ABIAS && l.payload.length), 'nothing was written');
  assert.equal(h.fake.unit(0).abias, 0x33, 'booster B is still on');
  fail = false;
  await h.dev.refresh();
  await h.dev.set({ propertyId: 'boosterA', value: false });
  assert.equal(h.fake.unit(0).abias & 0x30, 0x30, 'booster B untouched');
});

test('a display setting is not written before the display settings have been read', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  const send = h.link.netv2.bind(h.link);
  let fail = true;
  h.link.netv2 = async (dst, cmd, payload, opts) => {
    if (fail && dst === 2 && cmd === codec.CMD.DISPLAY && !payload?.length) throw new Error('read failed');
    return send(dst, cmd, payload, opts);
  };
  await h.dev.refresh();
  h.fake.log.length = 0;
  await assert.rejects(h.dev.set({ propertyId: 'displayContrast', channelIndex: 1, value: 3 }), (e) => e.status === 400 && /have not been read/.test(e.message));
  await assert.rejects(h.dev.set({ propertyId: 'displayTimeout', channelIndex: 1, value: 60 }), (e) => e.status === 400);
  assert.ok(!h.fake.log.some((l) => l.cmd === codec.CMD.DISPLAY && l.payload.length), 'no timeout of 0 was sent');
  assert.deepEqual(h.fake.unit(0).rx[0].display, [30, 8]);
  fail = false;
  await h.dev.refresh();
  await h.dev.set({ propertyId: 'displayContrast', channelIndex: 1, value: 3 });
  assert.deepEqual(h.fake.unit(0).rx[0].display, [30, 3], 'the timeout goes back as it was read');
});

test('a value that is not a number is refused, never replaced by a default', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  await h.dev.refresh();
  const before = JSON.stringify(h.fake.unit(0).rx);
  h.fake.log.length = 0;
  const refused = (e) => e.status === 400;
  for (const value of ['abc', '', null, undefined, NaN, {}, true]) {
    await assert.rejects(h.dev.set({ propertyId: 'frequency', channelIndex: 1, value }), refused, `frequency ${String(value)}`);
    await assert.rejects(h.dev.set({ propertyId: 'lineGainAnalog', channelIndex: 1, value }), refused, `gain ${String(value)}`);
  }
  for (const propertyId of ['toneSquelchDelay', 'displayTimeout', 'displayContrast', 'displayOffTimeout']) {
    await assert.rejects(h.dev.set({ propertyId, channelIndex: 1, value: 'x' }), refused, propertyId);
  }
  for (const propertyId of ['squelch', 'rssiDetector', 'maxOutputLevel', 'toneSquelch']) {
    await assert.rejects(h.dev.set({ propertyId, channelIndex: 1, value: 'no such value' }), refused, propertyId);
  }
  assert.ok(!h.fake.log.some((l) => l.payload.length && ![0x2c, 0x69, 0x6c].includes(l.cmd)), 'nothing was written');
  assert.ok(!h.fake.log.some((l) => l.cmd === 0x6c && l.payload.length > 3), 'no gain was written');
  assert.equal(JSON.stringify(h.fake.unit(0).rx), before);
  // numbers given as text still work, and are clamped
  await h.dev.set({ propertyId: 'frequency', channelIndex: 1, value: '606.5' });
  assert.equal(h.fake.unit(0).rx[0].freqHz, 606_500_000);
  await h.dev.set({ propertyId: 'lineGainAnalog', channelIndex: 1, value: '99' });
  assert.equal(h.fake.unit(0).rx[0].outGain[0], 24);
});

test('without the unit\'s tuning range the frequency is not set', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', unsupported: [codec.CMD.CONFIG] }] });
  t.after(h.close);
  await h.dev.refresh();
  // the setting stays writable in what SoundBase is given at open (it is given only once); the write itself is refused
  const f = h.dev.properties().find((p) => p.id === 'frequency');
  assert.equal(f.access, 'readWrite');
  assert.deepEqual(f.value, { type: 'number', unit: 'MHz' }, 'no range or step is made up');
  h.fake.log.length = 0;
  await assert.rejects(h.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 600 }), (e) => e.status === 400 && /tuning range/.test(e.message));
  assert.ok(!h.fake.log.some((l) => l.cmd === codec.CMD.TUNE_FREQUENCY && l.payload.length));
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').tuningRange, null);
  // the configuration is asked for again on the next refresh
  h.fake.unit(0).unsupported.clear();
  await h.dev.refresh();
  assert.equal(h.dev.properties().find((p) => p.id === 'frequency').value.min, 470);
  await h.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 600 });
  assert.equal(h.fake.unit(0).rx[0].freqHz, 600_000_000);
});

test('calibration tone switches are offered only for outputs the unit has', async (t) => {
  const ids = async (out) => {
    const h = await open({ units: [{ model: 'mrk960', config: { out } }] });
    t.after(h.close);
    await h.dev.refresh();
    const set = new Set(h.dev.properties().map((p) => p.id));
    return { h, line: set.has('calToneLine'), com: set.has('calToneCom') };
  };
  assert.deepEqual((({ line, com }) => [line, com])(await ids(0x0011)), [true, true]);
  assert.deepEqual((({ line, com }) => [line, com])(await ids(0x0002)), [true, false], 'LINE through a transformer, no COM');
  assert.deepEqual((({ line, com }) => [line, com])(await ids(0x0040)), [false, true], 'unbalanced COM, no LINE');
  const none = await ids(0x0200);
  assert.deepEqual([none.line, none.com], [false, false], 'AES/EBU only');
  await assert.rejects(none.h.dev.set({ propertyId: 'calToneLine', channelIndex: 1, value: true }), (e) => e.status === 400);
  assert.deepEqual(none.h.fake.unit(0).rx[0].output, [1, 0]);
});

test('while a receiver reports scan data, RF, lock and PLL stay live and the rest keeps its last reading', async (t) => {
  const h = await open({ units: [{ rx: [{ status: rxStatusBlock({ rssiA: 30, rssiB: 20, dev: 60, diversity: 3, line: true, gpi: true, battery: 7 }) }, {}] }] });
  t.after(h.close);
  await h.dev.refresh();
  await h.dev.pollStatus();
  const before = h.last('meters').channels[1];
  assert.equal(before.afDeviation, 75);
  // scan data: bytes 3.. are a scan sample (here 0xff bytes), the flags and RSSI are current
  const scan = rxStatusBlock({ rssiA: 55, rssiB: 5, pll: false, locked: true, scan: true });
  scan.fill(0xff, 3);
  h.fake.unit(0).rx[0].status = scan;
  await h.dev.pollStatus();
  const m = h.last('meters').channels;
  assert.ok(Math.abs(m[1].rfDbuvA - 55) < 0.2, 'RF A is live');
  assert.ok(Math.abs(m[1].rf1 - (55 - 107)) < 0.2);
  assert.ok(Math.abs(m[1].rfBarA - 55) < 0.2);
  assert.ok(Math.abs(m[1].rfDbuvB - 5) < 0.2, 'RF B is live');
  assert.deepEqual([m[1].pllLocked, m[1].pllUnlocked, m[1].remoteLocked], [false, true, true], 'PLL and panel lock are live');
  assert.equal(m[1].afDeviation, 75, 'deviation as last read, not the scan sample');
  assert.deepEqual([m[1].div1, m[1].div2, m[1].lineOn, m[1].gpiOn], [true, true, true, true]);
  assert.equal(m[1].batteryValid, true);
  assert.deepEqual(h.last('battery').channels, { 1: { percent: 100 } }, 'the battery stays as last read');
  assert.ok(m[2], 'the other receiver reads on');
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].cardLock, 'Locked');

  // a receiver that scans from the start has RF and PLL, and nothing else lit
  const s = await open({ units: [{ rx: [{ status: scan }, {}] }] });
  t.after(s.close);
  await s.dev.refresh();
  await s.dev.pollStatus();
  const first = s.last('meters').channels[1];
  assert.ok(Math.abs(first.rfDbuvA - 55) < 0.2);
  assert.deepEqual([first.afDeviation, first.devBar, first.div1, first.lineOn, first.batteryValid, first.afPeak], [0, 0, false, false, false, false]);
  assert.deepEqual(s.last('battery'), undefined, 'no battery is reported');
});

test('the over-deviation light holds for a second after the last over reading', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = await open({ units: [{ rx: [{ status: rxStatusBlock({ dev: 110 }) }, {}] }] });
  t.after(h.close);
  await h.dev.refresh();
  await h.dev.pollStatus();
  assert.deepEqual([h.last('meters').channels[1].afOver, h.last('meters').channels[1].afPeak], [true, true]);
  assert.equal(h.last('meters').channels[2].afPeak, false);
  h.fake.unit(0).rx[0].status = rxStatusBlock({ dev: 60 });
  t.mock.timers.tick(600);
  await h.dev.pollStatus();
  assert.deepEqual([h.last('meters').channels[1].afOver, h.last('meters').channels[1].afPeak], [false, true], 'held');
  t.mock.timers.tick(500);
  await h.dev.pollStatus();
  assert.equal(h.last('meters').channels[1].afPeak, false, 'released');
});

test('error texts: one entry per code, as listed', () => {
  assert.equal(errorText(132), '[84] - PLL lock error.');
  assert.equal(errorText(4), '[04] - High internal temperature.');
  assert.equal(errorText(255), '[FF] - Error code not valid.');
  assert.equal(errorText(200), '[C8] - .', 'a code with no text of its own');
  assert.deepEqual(receiverAlarms(1, Buffer.from([40, 38, 41])), ['RX #2 [28] - Error on Antenna-A booster.', 'RX #2 [29] - Error on Antenna-B booster.'], 'code 38 is not listed');
});

test('a receiver with errors pending is asked for them, and they are listed until cleared', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  await h.dev.refresh();
  await h.dev.pollStatus();
  assert.ok(!h.fake.log.some((l) => l.cmd === 0x0f || l.cmd === 0x0e), 'nothing pending: nothing asked');
  h.fake.unit(0).rx[1].errors = [132, 38];
  h.fake.log.length = 0;
  await h.dev.pollStatus();
  assert.deepEqual(h.fake.log.map((l) => [l.dst, l.cmd]), [[2, 0x0c], [3, 0x0f]], 'errors are read at the receiver\'s own address');
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').alarms, 'RX #2 [84] - PLL lock error.');
  h.fake.unit(0).rx[0].errors = [4];
  await h.dev.pollStatus();
  await h.dev.pollStatus();
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').alarms, 'RX #2 [84] - PLL lock error.\nRX #1 [04] - High internal temperature.', 'each entry once');
  // an entry stays after the receiver stops reporting it, until the list is cleared
  h.fake.unit(0).rx[0].errors = [];
  h.fake.unit(0).rx[1].errors = [];
  await h.dev.pollStatus();
  assert.match(h.last('x.wisycom-rack-tx-rx.unit').alarms, /RX #1/);
  await h.dev.set({ propertyId: 'alarmsClear', value: true });
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').alarms, '');
  const props = new Map(h.dev.properties().map((p) => [p.id, p]));
  assert.equal(props.get('alarms').access, 'readOnly');
  assert.ok(h.dev.propertyGroups().some((g) => g.id === 'alarms'));
});

test('pending events are read before errors; an event that says the settings changed has them read again', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  await h.dev.refresh();
  const rx = h.fake.unit(0).rx[0];
  rx.name = 'RENAMED';
  rx.freqHz = 700_000_000;
  rx.squelch = 20;
  rx.events = [1];
  rx.errors = [4];
  h.fake.log.length = 0;
  await h.dev.pollStatus();
  assert.deepEqual(h.fake.log.slice(0, 2).map((l) => [l.dst, l.cmd]), [[2, 0x0c], [2, 0x0e]]);
  assert.ok(!h.fake.log.some((l) => l.cmd === 0x0f), 'events first: errors wait for the next status');
  assert.equal(h.last('channelName').channels[1], 'RENAMED');
  assert.equal(h.last('frequency').channels[1], 700);
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].squelch, '17.0');
  await h.dev.pollStatus();
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').alarms, 'RX #1 [04] - High internal temperature.');
  // an event of another kind changes nothing
  rx.events = [7];
  rx.errors = [];
  h.fake.log.length = 0;
  await h.dev.pollStatus();
  assert.deepEqual(h.fake.log.map((l) => [l.dst, l.cmd]), [[2, 0x0c], [2, 0x0e]]);
});

test('the card texts: memory channel and group, NR system, panel lock', async (t) => {
  const h = await open({ units: [{ model: 'mrk950', enabledNr: [1, 17, 27], rx: [{ group: 100, channel: 12, nr: 17 }, { nr: 27, status: rxStatusBlock({ locked: true }) }] }] }, 'mrk950');
  t.after(h.close);
  await h.dev.refresh();
  await h.dev.pollStatus();
  const s = h.last('x.wisycom-rack-tx-rx.settings').channels;
  const all = (i) => Object.assign({}, ...h.states.filter((x) => x.key === 'x.wisycom-rack-tx-rx.settings').map((x) => x.value.channels[i] ?? {}));
  assert.deepEqual([all(1).cardChannel, all(1).cardGroup], ['CH: 12', 'GR: 100']);
  assert.equal(all(1).cardNr, 'NONE', 'the system\'s plain name');
  assert.equal(all(1).noiseReduction, 'NONE (17)', 'the setting tells the two NONE systems apart');
  assert.deepEqual([all(1).cardLock, all(2).cardLock], ['Unlocked', 'Locked']);
  assert.equal(all(1).timelineOnly, false);
  assert.ok(s);
  // said again only when it changes
  const count = () => h.states.filter((x) => x.key === 'x.wisycom-rack-tx-rx.settings').length;
  const n = count();
  await h.dev.pollStatus();
  assert.equal(count(), n);
  h.fake.unit(0).rx[0].status = rxStatusBlock({ locked: true });
  await h.dev.pollStatus();
  assert.deepEqual(h.last('x.wisycom-rack-tx-rx.settings').channels, { 1: { cardLock: 'Locked' } });
  // retuning to another memory and changing the NR system update the texts
  await h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 'ENR-Wisy' });
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].cardNr, 'ENR-Wisy');
});

test('the card: bars on the receiver\'s scales with lamps above them, output lights, texts and battery', () => {
  for (const id of ['mrk950', 'mrk960']) {
    const nodes = layoutFor(model(id)).channel;
    const S = 'x.wisycom-rack-tx-rx.settings';
    const shown = nodes.filter((n) => n.visibleWhen?.bind !== `${S}.timelineOnly`);
    const meters = shown.filter((n) => n.type === 'meter');
    assert.deepEqual(meters.map((n) => [n.bind, n.metric, n.label, n.scale, n.tone]), [
      ['meters.rfBarA', 'RF_LEVEL', 'RFA', { min: 0, max: 70 }, undefined],
      ['meters.div1', 'DIVERSITY', 'A', { min: 0, max: 1, steps: 1 }, 'info'],
      ['meters.rfBarB', 'RF_LEVEL', 'RFB', { min: 0, max: 70 }, undefined],
      ['meters.div2', 'DIVERSITY', 'B', { min: 0, max: 1, steps: 1 }, 'info'],
      ['meters.devBar', 'AUDIO_LEVEL', 'Dev', { min: 0, max: 125, steps: 10, warnAt: 100, alarmAt: 112.5 }, undefined],
      ['meters.afPeak', 'AUDIO_PEAK', 'Ovr', { min: 0, max: 1, steps: 1 }, 'destructive'],
    ]);
    // every lamp follows the bar it sits above; three bars in all
    assert.equal(meters.filter((n) => n.scale.steps !== 1).length, 3);
    for (const n of meters) assert.equal(n.scale.ticks, undefined, 'no tick labels');
    // the meters in dBm and dB are only for the timeline
    assert.deepEqual(nodes.filter((n) => n.visibleWhen?.bind === `${S}.timelineOnly`).map((n) => [n.bind, n.visibleWhen.equals]),
      [['meters.rf1', true], ['meters.rf2', true], ['meters.af', true]]);
    const cells = shown.filter((n) => ['indicator', 'value', 'text'].includes(n.type) && n.region !== 'footer');
    assert.deepEqual(cells.map((n) => [n.type, n.bind, n.tone]), [
      ['value', `${S}.cardChannel`, undefined], ['value', `${S}.cardGroup`, undefined], ['value', `${S}.cardNr`, undefined],
      ['indicator', 'meters.lineOn', 'success'], ['indicator', 'meters.comOn', 'success'], ['indicator', 'meters.gpiOn', 'success'],
      ['value', `${S}.cardLock`, undefined],
      ['indicator', 'meters.pllUnlocked', 'destructive'],
    ]);
    assert.ok(cells.length <= 8);
    assert.deepEqual(cells.at(-1).visibleWhen, { bind: 'meters.pllUnlocked', equals: true }, 'the PLL light is there only while unlocked');
    const footer = shown.filter((n) => n.region === 'footer');
    assert.deepEqual(footer.map((n) => [n.type, n.visibleWhen]), [
      ['battery', { bind: 'meters.batteryValid', equals: true }], ['text', { bind: 'meters.batteryValid', equals: true }]]);
    for (const n of nodes) {
      assert.ok(!/afPeakLevel|lqi|temperature/i.test(n.bind ?? ''), 'no audio peak level, link quality or temperature');
    }
  }
});

test('the simulated units move their meters and show every state of the card', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const sims = await startSimulators({ models: MODELS });
  t.after(() => sims.stop());
  for (const id of ['mrk950', 'mrk960']) {
    const link = new Link({ host: '127.0.0.1', port: sims.get(id).port, timeoutMs: 300, tries: 1 });
    await link.connect();
    const states = [];
    const dev = new Mrk9x0Device({ link, model: model(id), report: (key, value) => states.push({ key, value }) });
    await dev.refresh();
    const seen = { 1: [], 2: [] };
    const battery = [];
    for (let k = 0; k < 160; k++) {
      await dev.pollStatus();
      const m = states.filter((s) => s.key === 'meters').at(-1).value.channels;
      seen[1].push(m[1]);
      seen[2].push(m[2]);
      battery.push(states.filter((s) => s.key === 'battery').at(-1).value.channels);
      t.mock.timers.tick(250);
    }
    link.close();
    const span = (list, k) => Math.max(...list.map((m) => m[k])) - Math.min(...list.map((m) => m[k]));
    const some = (list, k, v) => list.some((m) => m[k] === v);
    for (const i of [1, 2]) {
      assert.ok(span(seen[i], 'rfBarA') > 8 && span(seen[i], 'rfBarB') > 8, `receiver ${i}: RF moves`);
      assert.ok(span(seen[i], 'devBar') > 30, `receiver ${i}: deviation moves`);
      for (const k of ['div1', 'div2']) assert.ok(some(seen[i], k, true) && some(seen[i], k, false), `receiver ${i}: ${k} on and off`);
    }
    assert.ok(seen[1].some((m) => m.devBar >= 100 && m.devBar < 112.5), 'the deviation bar reaches its yellow zone');
    assert.ok(seen[1].some((m) => m.devBar >= 112.5), 'and its red zone');
    assert.ok(some(seen[1], 'afPeak', true) && some(seen[1], 'afPeak', false), 'the over lamp lights and goes out');
    assert.ok(some(seen[1], 'comOn', true) && some(seen[1], 'comOn', false), 'COM on and off');
    assert.ok(some(seen[1], 'lineOn', true) && some(seen[2], 'lineOn', false), 'LINE on and off');
    assert.ok(some(seen[2], 'gpiOn', true) && some(seen[1], 'gpiOn', false), 'GPI on and off');
    assert.ok(some(seen[2], 'pllUnlocked', true) && some(seen[2], 'pllUnlocked', false), 'the PLL alarm comes and goes');
    assert.ok(!some(seen[1], 'pllUnlocked', true));
    assert.ok(seen[1].every((m) => m.batteryValid) && seen[2].every((m) => !m.batteryValid), 'one battery valid, one not');
    assert.deepEqual(battery.at(-1), { 1: { percent: 75 } });
    const settings = (i) => Object.assign({}, ...states.filter((s) => s.key === 'x.wisycom-rack-tx-rx.settings').map((s) => s.value.channels[i] ?? {}));
    assert.deepEqual([settings(1).cardLock, settings(2).cardLock], ['Locked', 'Unlocked']);
    assert.deepEqual([settings(1).cardChannel, settings(1).cardGroup, settings(2).cardNr], ['CH: 3', 'GR: 1', 'SK']);
    const unit = states.filter((s) => s.key === 'x.wisycom-rack-tx-rx.unit').at(-1).value;
    assert.equal(unit.alarms, 'RX #2 [84] - PLL lock error.');
    assert.deepEqual([unit.boosterA, unit.boosterASwitch, unit.boosterAOk, unit.boosterACurrentOk], [true, true, true, true]);
    assert.deepEqual([unit.boosterB, unit.boosterBSwitch, unit.boosterBOk, unit.boosterBCurrentOk], [true, true, true, false]);
  }
});

test('chained receivers are found from the bus listing, each at its own base address, however many there are', async (t) => {
  const many = await startMrk9x0Fake({ units: Array.from({ length: 6 }, (_, i) => ({ model: i % 2 ? 'mrk950' : 'mrk960' })) });
  const wide = new Link({ host: '127.0.0.1', port: many.port, timeoutMs: 300, tries: 1 });
  await wide.connect();
  t.after(async () => { wide.close(); await many.close(); });
  assert.deepEqual((await listReceivers(wide)).map((r) => r.base), [1, 5, 9, 13, 17, 21], 'every unit the bus lists');

  const fake = await startMrk9x0Fake({ units: [{ model: 'mrk960' }, { model: 'mrk950', base: 5 }, { model: 'mrk960', base: 9, name: 'THIRD' }] });
  const link = new Link({ host: '127.0.0.1', port: fake.port, timeoutMs: 300, tries: 1 });
  await link.connect();
  t.after(async () => { link.close(); await fake.close(); });
  const found = await listReceivers(link);
  assert.deepEqual(found.map((r) => [r.index, r.base, r.model]), [[1, 1, 'mrk960'], [2, 5, 'mrk950'], [3, 9, 'mrk960']]);

  const states = [];
  const third = new Mrk9x0Device({ link, model: model('mrk960'), report: (k, v) => states.push([k, v]), base: found[2].base });
  await third.refresh();
  assert.equal(states.find(([k]) => k === 'x.wisycom-rack-tx-rx.unit')[1].unitName, 'THIRD');
  fake.unit(2).rx[1].name = 'CHAIN RX';
  await third.refresh();
  assert.equal(states.filter(([k]) => k === 'channelName').at(-1)[1].channels[2], 'CHAIN RX');
});

test('when the bus does not list itself, the usual base addresses are asked', async (t) => {
  const fake = await startMrk9x0Fake({ units: [{ model: 'mrk950' }, { model: 'mrk960', base: 5 }], listAddresses: false });
  const link = new Link({ host: '127.0.0.1', port: fake.port, timeoutMs: 150, tries: 1 });
  await link.connect();
  t.after(async () => { link.close(); await fake.close(); });
  const found = await listReceivers(link, { timeoutMs: 150 });
  assert.deepEqual(found.map((r) => [r.base, r.model]), [[1, 'mrk950'], [5, 'mrk960']]);
  assert.ok(!fake.log.some((l) => l.cmd === 0x11 && l.payload[0] === 4), 'the bus is never re-enumerated');
});

// ------------------------------------------------------------------ what the unit reports, to the letter

/** Lets a test replace the reply to chosen requests: change(dst, cmd, payload, reply) returns the reply to hand on. */
function alterReplies(h, change) {
  const send = h.link.netv2.bind(h.link);
  h.link.netv2 = async (dst, cmd, payload, opts) => change(dst, cmd, payload, await send(dst, cmd, payload, opts));
}

test('names: a zero byte reads as a space and does not end the name; a reply shorter than the field is no name', () => {
  assert.equal(codec.decodeName(Buffer.from('AB\0CD       ', 'latin1'), 12), 'AB CD');
  assert.equal(codec.decodeName(Buffer.from([0x41, 0x07, 0x42, 0xe9, 0x43, 0x20, 0x20, 0x20]), 8), 'A B C', 'control and 8-bit characters read as spaces');
  assert.equal(codec.decodeName(Buffer.alloc(12, 0), 12), '', 'all zero: an empty name');
  assert.equal(codec.decodeName(Buffer.from('VOX 1       EXTRA', 'latin1'), 12), 'VOX 1', 'bytes past the field are not part of it');
  assert.equal(codec.decodeName(Buffer.from('SHORT', 'latin1'), 12), null);
  assert.equal(codec.decodeName(Buffer.from('1234567', 'latin1'), 8), null);
  assert.equal(codec.decodeName(null, 12), null);
});

test('maximum output level: 0 / 6 / 12 dBu, and 6 / 12 / 18 dBu on the later MRK960 firmware, codes 0..2', () => {
  assert.deepEqual(codec.OUT_LEVELS, ['0 dBu', '6 dBu', '12 dBu']);
  assert.deepEqual(codec.OUT_LEVELS_HIGH, ['6 dBu', '12 dBu', '18 dBu']);
});

test('firmware version: six bytes at least', () => {
  assert.equal(codec.decodeVersion(Buffer.from([49, 49, 48])), null);
  assert.equal(codec.decodeVersion(Buffer.from([49, 49, 48, 0, 0])), null);
  assert.equal(codec.decodeVersion(Buffer.from([49, 49, 48, 0, 0, 72])).text, '1.1.0.H');
  assert.equal(codec.decodeVersion(Buffer.from([1, 1, 0, 0, 0, 72, 9])).text, '1.1.0.H', 'digits as numbers too');
});

test('extended status: exactly two status blocks, 14 bytes', () => {
  const block = rxStatusBlock({ rssiA: 40 });
  const ok = Buffer.concat([Buffer.from([0]), block, Buffer.from([1]), block]);
  assert.deepEqual(Object.keys(codec.decodeStatusExt(ok)), ['0', '1']);
  assert.deepEqual(codec.decodeStatusExt(ok.subarray(0, 13)), {});
  assert.deepEqual(codec.decodeStatusExt(Buffer.concat([ok, Buffer.from([0])])), {}, 'a longer reply is not read either');
  // a block whose index is not 0 or 1 is left out
  const odd = Buffer.from(ok);
  odd[7] = 2;
  assert.deepEqual(Object.keys(codec.decodeStatusExt(odd)), ['0']);
});

test('a reply of the wrong length is not taken for a value', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  const C = codec.CMD;
  const pad = (p) => Buffer.concat([p, Buffer.from([0])]);
  let mangle = true;
  alterReplies(h, (dst, cmd, payload, reply) => {
    if (!mangle || payload?.length > 1) return reply;
    // one byte too many: lock, frequency diversity, display-off time, squelch, display, selected NR, temperature
    if ([C.LOCK, C.FREQ_DIVERSITY, C.DISPLAY_OFF_TIMEOUT, C.SQUELCH, C.DISPLAY, C.TEMPERATURE].includes(cmd) && !payload?.length) return pad(reply);
    if (cmd === C.NR && payload?.[0] === codec.NR_SUB.SELECTED) return pad(reply);
    // the memory channel without its frequency: two bytes where five are due
    if (cmd === C.TUNE_CHANNEL && dst !== 1 && !payload?.length) return reply.subarray(0, 2);
    return reply;
  });
  await h.dev.refresh();
  const s = h.last('x.wisycom-rack-tx-rx.settings').channels[1];
  for (const id of ['panelLock', 'frequencyDiversity', 'displayOffTimeout', 'squelch', 'displayTimeout', 'displayContrast', 'noiseReduction', 'tunedChannel']) {
    assert.equal(s[id], null, `${id} is not read from a reply of the wrong length`);
  }
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').temperature, null);
  assert.equal(s.cardChannel, null);
  // well-formed replies are read
  mangle = false;
  await h.dev.refresh();
  const ok = h.last('x.wisycom-rack-tx-rx.settings').channels[1];
  assert.deepEqual([ok.panelLock, ok.frequencyDiversity, ok.displayOffTimeout, ok.squelch, ok.displayTimeout, ok.displayContrast, ok.noiseReduction, ok.tunedChannel],
    [false, false, 60, '7.0', 30, 8, 'ENR-Wisy', '1.1']);
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').temperature, 38);
});

test('output gain, tone squelch delay, battery monitor and word clock are read only from a reply that names them', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', config: { out: 0x0211 }, rx: [{ outGain: [5, -7] }, {}] }] });
  t.after(h.close);
  const C = codec.CMD;
  let swap = true;
  alterReplies(h, (dst, cmd, payload, reply) => {
    if (!swap || !reply?.length) return reply;
    const r = Buffer.from(reply);
    // the gain reply says it is for the other output; the others carry another sub-command
    if (cmd === C.AUDIO && payload?.[0] === codec.AUDIO_SUB.OUT_GAIN && payload.length === 3) r[2] ^= 1;
    else if (cmd === C.AUDIO && payload?.length === 1) r[0] = 9;
    else if (cmd === C.BATTERY && payload?.length === 1) r[0] = 9;
    return r;
  });
  await h.dev.refresh();
  const s = h.last('x.wisycom-rack-tx-rx.settings').channels[1];
  assert.deepEqual([s.lineGainAnalog, s.lineGainDigital, s.toneSquelchDelay, s.txBatteryMonitor], [null, null, null, null]);
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').wordClock, null);
  swap = false;
  await h.dev.refresh();
  const ok = h.last('x.wisycom-rack-tx-rx.settings').channels[1];
  assert.deepEqual([ok.lineGainAnalog, ok.lineGainDigital, ok.toneSquelchDelay, ok.txBatteryMonitor], [5, -7, 500, true]);
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').wordClock, 'Int48KHz');
});

test('the unit ID is ten bytes at least, and only the exact names MRK950 and MRK960 are receivers', async (t) => {
  const h = await open({ units: [{ model: 'mrk960' }] });
  t.after(h.close);
  let id = Buffer.from('MRK960\0\0\x01\x01', 'latin1');
  alterReplies(h, (dst, cmd, payload, reply) => (cmd === codec.CMD.ID && dst === 1 ? id : reply));
  assert.deepEqual((await listReceivers(h.link)).map((r) => [r.base, r.model]), [[1, 'mrk960']]);
  id = Buffer.from('MRK960 \0\x01\x01', 'latin1');
  assert.equal((await listReceivers(h.link)).length, 1, 'spaces and zero bytes after the name are not part of it');
  for (const other of ['mrk960\0\0\x01\x01', 'MRK-960\0\x01\x01', 'MRK 960\0\x01\x01', 'MRK960A\0\x01\x01', 'MRK980\0\0\x01\x01']) {
    id = Buffer.from(other, 'latin1');
    assert.deepEqual(await listReceivers(h.link), [], JSON.stringify(other));
  }
  id = Buffer.from('MRK960\0', 'latin1');
  assert.deepEqual(await listReceivers(h.link), [], 'seven bytes are not an ID');
  await h.dev.refresh();
  assert.equal(h.dev.idName, null, 'nor does the device take a model name from them');
  assert.equal(h.dev.identity().model, 'MRK960', 'it goes by the product it was added as');
});

// ------------------------------------------------------------------ writes against the unit's present state

test('NR system: a value that is not one the unit has enabled is refused, and so is any while the list is unread', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', unsupported: [] }] });
  t.after(h.close);
  const send = h.link.netv2.bind(h.link);
  let listFails = true;
  h.link.netv2 = async (dst, cmd, payload, opts) => {
    if (listFails && cmd === codec.CMD.NR && payload?.[0] === codec.NR_SUB.ENABLED) throw new Error('read failed');
    return send(dst, cmd, payload, opts);
  };
  await h.dev.refresh();
  // without the unit's list the receivers' own systems are all that can be named, and none can be chosen
  assert.deepEqual(h.dev.properties().find((p) => p.id === 'noiseReduction').value.options, ['ENR-Wisy']);
  h.fake.log.length = 0;
  for (const value of ['ENR-Wisy', 'SK', 27, 'no such system']) {
    await assert.rejects(h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value }),
      (e) => e.status === 400 && /have not been read/.test(e.message), String(value));
  }
  assert.ok(!h.fake.log.some((l) => l.cmd === codec.CMD.NR && l.payload.length > 1), 'nothing was written');
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].toneSquelch, 'OFF', 'a refused write leaves what was read as it was');
  // the list is asked for again on the next refresh; then a listed system is written and any other refused
  listFails = false;
  await h.dev.refresh();
  for (const value of ['Q5X', 'no such system', 99, '', null, true]) {
    await assert.rejects(h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value }),
      (e) => e.status === 400 && /not one this unit has enabled/.test(e.message), String(value));
  }
  assert.ok(!h.fake.log.some((l) => l.cmd === codec.CMD.NR && l.payload.length > 1), 'nothing was written');
  await h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 'SK' });
  assert.equal(h.fake.unit(0).rx[0].nr, 34);
  await h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 35 });
  assert.equal(h.fake.unit(0).rx[0].nr, 35, 'a listed system by its number');
});

test('a calibration tone is not switched while the receiver reports an output level outside the known codes', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', rx: [{ output: [3, 0] }, {}] }] });
  t.after(h.close);
  await h.dev.refresh();
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].maxOutputLevel, '3', 'shown as the unit gives it');
  h.fake.log.length = 0;
  for (const propertyId of ['calToneLine', 'calToneCom']) {
    await assert.rejects(h.dev.set({ propertyId, channelIndex: 1, value: true }),
      (e) => e.status === 400 && /does not know \(code 3\)/.test(e.message), propertyId);
  }
  assert.ok(!h.fake.log.some((l) => l.cmd === codec.CMD.OUTPUT && l.payload.length), 'no level was put in its place');
  assert.deepEqual(h.fake.unit(0).rx[0].output, [3, 0]);
  // the refusal leaves the reading in place, and choosing a level is still possible
  await h.dev.set({ propertyId: 'maxOutputLevel', channelIndex: 1, value: '12 dBu' });
  assert.deepEqual(h.fake.unit(0).rx[0].output, [1, 0]);
  await h.dev.set({ propertyId: 'calToneLine', channelIndex: 1, value: true });
  assert.deepEqual(h.fake.unit(0).rx[0].output, [1, 1]);
});

test('tone squelch: every mode is listed at open; a write goes by the NR system the receiver runs at that moment', async (t) => {
  // at open both receivers run SK, which has no tone squelch mode but OFF
  const h = await open({ units: [{ model: 'mrk960', rx: [{ nr: 34 }, { nr: 34 }] }] });
  t.after(h.close);
  await h.dev.refresh();
  const atOpen = h.dev.properties().find((p) => p.id === 'toneSquelch').value.options;
  assert.deepEqual(atOpen, ['OFF', 'ON', 'ADV'], 'the list SoundBase keeps does not depend on the NR system at open');
  await assert.rejects(h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'ON' }), (e) => e.status === 400 && /SK/.test(e.message));
  // the NR system changes while the device is open: the modes of the new system are writable, with the same list
  await h.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 'ENR-Wisy' });
  await h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'ON' });
  assert.equal(h.fake.unit(0).rx[0].tsq[0], 1);
  await h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'ADV' });
  assert.equal(h.fake.unit(0).rx[0].tsq[0], 2);
  // and it changes at the unit itself (front panel): the next refresh is what the check goes by
  h.fake.unit(0).rx[0].nr = 35;
  await h.dev.refresh();
  h.fake.log.length = 0;
  await assert.rejects(h.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'ON' }), (e) => e.status === 400 && /SR/.test(e.message));
  assert.ok(!h.fake.log.some((l) => l.cmd === codec.CMD.TSQ && l.payload.length), 'nothing was written');
  assert.deepEqual(h.dev.properties().find((p) => p.id === 'toneSquelch').value.options, atOpen);
});

test('frequency stays a writable setting when the tuning range was not read at open, and is tuned once it is', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', unsupported: [codec.CMD.CONFIG] }] });
  t.after(h.close);
  await h.dev.open();
  await h.dev.refresh();
  const atOpen = h.dev.properties().find((p) => p.id === 'frequency');
  assert.equal(atOpen.access, 'readWrite');
  assert.ok(!('min' in atOpen.value) && !('max' in atOpen.value) && !('step' in atOpen.value));
  await assert.rejects(h.dev.set({ propertyId: 'frequency', channelIndex: 2, value: 650 }), (e) => e.status === 400 && /tuning range has not been read/.test(e.message));
  h.fake.unit(0).unsupported.clear();
  await h.dev.refresh();
  await h.dev.set({ propertyId: 'frequency', channelIndex: 2, value: 650.013 });
  assert.equal(h.fake.unit(0).rx[1].freqHz, 650_025_000, 'on the unit\'s own step');
  await h.dev.set({ propertyId: 'frequency', channelIndex: 2, value: 2000 });
  assert.equal(h.fake.unit(0).rx[1].freqHz, 790_000_000, 'and inside the unit\'s own range');
});

test('a feature the firmware has stays offered when its first read gets no answer, and shows once it is answered', async (t) => {
  const C = codec.CMD;
  const h = await open({ units: [{ model: 'mrk960', unsupported: [C.AUDIO, C.BATTERY, C.FREQ_DIVERSITY, C.DISPLAY_OFF_TIMEOUT] }] });
  t.after(h.close);
  await h.dev.refresh();
  const gated = ['lineGainAnalog', 'toneSquelchDelay', 'txBatteryMonitor', 'frequencyDiversity', 'displayOffTimeout'];
  const ids = new Set(h.dev.properties().map((p) => p.id));
  for (const id of [...gated, 'wordClock']) assert.ok(ids.has(id), `${id} is offered: the firmware has it`);
  let s = h.last('x.wisycom-rack-tx-rx.settings').channels[1];
  for (const id of gated) assert.equal(s[id], null, `${id} has no value yet`);
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').wordClock, null);
  h.fake.unit(0).unsupported.clear();
  await h.dev.refresh();
  s = h.last('x.wisycom-rack-tx-rx.settings').channels[1];
  assert.deepEqual(gated.map((id) => s[id]), [0, 500, true, false, 60]);
  assert.equal(h.last('x.wisycom-rack-tx-rx.unit').wordClock, 'Int48KHz');
  await h.dev.set({ propertyId: 'lineGainAnalog', channelIndex: 1, value: 6 });
  assert.equal(h.fake.unit(0).rx[0].outGain[0], 6);
});

test('a firmware version that was not read at open is asked for again, and its features are then reported and writable', async (t) => {
  const h = await open({ units: [{ model: 'mrk960', unsupported: [codec.CMD.APP_VERSION] }] });
  t.after(h.close);
  await h.dev.refresh();
  assert.equal(h.dev.identity().firmware, undefined);
  assert.ok(!('lineGainAnalog' in h.last('x.wisycom-rack-tx-rx.settings').channels[1]));
  await assert.rejects(h.dev.set({ propertyId: 'lineGainAnalog', channelIndex: 1, value: 3 }), (e) => e.status === 400);
  h.fake.unit(0).unsupported.clear();
  await h.dev.refresh();
  assert.equal(h.dev.identity().firmware, '1.1.0.H');
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].lineGainAnalog, 0);
  assert.equal(h.last('x.wisycom-rack-tx-rx.settings').channels[1].maxOutputLevel, '12 dBu', 'the level names of this firmware');
  await h.dev.set({ propertyId: 'lineGainAnalog', channelIndex: 1, value: 3 });
  assert.equal(h.fake.unit(0).rx[0].outGain[0], 3);
});
