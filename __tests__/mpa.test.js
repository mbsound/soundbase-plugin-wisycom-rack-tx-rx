// The MPA221 driver against a fake unit over TCP.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Link } from '../driver/link.js';
import { startFakeMpa } from '../driver/fake/mpa-fake.js';
import { MpaDevice, MODELS } from '../driver/netv2/mpa/index.js';
import * as c from '../driver/netv2/mpa/codec.js';
import { identify } from '../driver/identify.js';
import { describeError, describeErrors } from '../driver/netv2/mpa/errors.js';
import { layoutFor } from '../driver/layouts.js';
import { startSimulators } from '../driver/fake/simulate.js';

const model = MODELS[0];

// waits until check() is true, failing the test after a deadline
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

// requests that change something at the unit
const WRITES = [c.CMD.NAME, c.CMD.DISPLAY, c.CMD.LOCK, c.CMD.RF_POWER, c.CMD.EXT_ANT_MEAS, c.CMD.POWER_ON_STARTUP, c.CMD.TUNE_FREQ];
const isWrite = (r) => r.cmd === c.CMD.SAVE || (WRITES.includes(r.cmd) && r.payload.length > 0);

async function setup(opts, { readbackDelayMs = 0, sessionTimeoutMs, linkTimeoutMs = 400 } = {}) {
  const unit = await startFakeMpa(opts);
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: linkTimeoutMs });
  await link.connect();
  const reports = [];
  const dev = new MpaDevice({
    link, model, report: (key, value) => reports.push({ key, value }), saveDelayMs: 20, readbackDelayMs,
    ...(sessionTimeoutMs ? { sessionTimeoutMs } : {}),
  });
  const last = (key) => reports.filter((r) => r.key === key).at(-1)?.value;
  const all = (key) => reports.filter((r) => r.key === key).map((r) => r.value);
  return {
    unit, link, dev, reports, last, all,
    async done() { link.close(); await unit.close(); },
  };
}

test('codec: frequency, status block and versions read as the unit sends them', () => {
  assert.equal(c.readFreq(Buffer.from([0x24, 0x9f, 0x00])), 0x249f00 * 250);
  assert.deepEqual([...c.encodeFreq(606_125_000)], [...Buffer.from([(2424500 >> 16) & 0xff, (2424500 >> 8) & 0xff, 2424500 & 0xff])]);
  const b = c.encodeTxStatus({ txOn: true, rfOn: true, outProtection: 1, validFreq: 3, inputSignal: 5, forwardMw: 250, reflectedMw: 12, antennaMw: 240, swr: 1.5, frequencyHz: 606_125_000 });
  assert.equal(b.length, 13);
  const s = c.parseTxStatus(b);
  assert.equal(s.txOn, true);
  assert.equal(s.outProtection, 1);
  assert.equal(s.antennaMw, 240);
  assert.equal(s.swr, 1.5);
  assert.equal(s.frequencyHz, 606_125_000);
  const v = c.parseVersions(Buffer.from([0xff, 2, 1, 0, 0x30, 4, 1, 0, 0x61, 0, 3, 0]));
  assert.deepEqual(v, { unit: 'v1.2.0', app: 'v1.4.00', dsp: 'v3.0.0a', unitNumbers: { major: 1, minor: 2 } });
  // the build byte of the application and DSP versions is shown as a character from 0x30 up, with no upper end
  const w = c.parseVersions(Buffer.from([0xff, 0, 1, 0, 0x7b, 4, 1, 0, 0x2f, 0, 3, 0]));
  assert.equal(w.app, 'v1.4.0{');
  assert.equal(w.dsp, 'v3.0.0');
  assert.equal(c.parseVersions(Buffer.from([3, 2, 1, 0]))?.unit, 'v1.2.0-rc3');
  // temperatures are signed and shown as the unit sends them, whatever the number
  assert.deepEqual(c.parseTemperature(Buffer.from([0x80, 0xfb])), { microC: -128, amplifierC: -5 });
  assert.equal(c.parseTemperature(Buffer.from([20, 30, 40])), null);
  // the external antenna attenuation is sent in 0.5 dB steps
  assert.equal(c.parseRfMeasured(Buffer.from([0, 100, 0, 3, 0, 13, 0, 98])).antennaAttenuationDb, 6.5);
  // a name is sent as typed, not filled to its full length
  assert.deepEqual([...c.encodeName('IEM 1')], [...Buffer.from('IEM 1')]);
  assert.equal(c.encodeName('AB  ').toString(), 'AB  ', 'spaces at the end are sent too');
  assert.equal(c.encodeName('').length, 0);
  // replies of another length than the unit sends are not read
  assert.equal(c.parseRfMeasured(Buffer.alloc(9)), null);
  assert.equal(c.parseRfMeasured(Buffer.alloc(7)), null);
  assert.equal(c.parseVoltages(Buffer.alloc(18)), null);
  assert.equal(c.parseCurrents(Buffer.alloc(20)), null);
  assert.equal(c.parseNameReply(Buffer.from('SHORT')), null);
  assert.equal(c.parseNameReply(Buffer.from('IEM 1       ')), 'IEM 1');
  // a name holds letters, digits, underscore, hyphen and space; anything else is left out
  assert.equal(c.encodeName('IEM#1 (L/R)_a-b').toString(), 'IEM1 LR_a-b');
  assert.equal(c.encodeName('é§!?.').length, 0);
  assert.ok(new RegExp(c.NAME_CHARS).test('Ab 1_-') && !new RegExp(c.NAME_CHARS).test('a.b'));
  assert.equal(model.channelName.allowedChars, c.NAME_CHARS);
});

test('codec: the power limit at a frequency follows the selected profile', () => {
  const recs = [{ freqHz: 700_000_000, mw: 500 }, { freqHz: 790_000_000, mw: 250 }];
  const lo = 470e6, hi = 790e6;
  assert.equal(c.maxPowerOnFreq(recs, 606e6, lo, hi), 500);
  assert.equal(c.maxPowerOnFreq(recs, 700e6, lo, hi), 0); // a record's own frequency is in neither range
  assert.equal(c.maxPowerOnFreq(recs, 700_000_250, lo, hi), 250);
  assert.equal(c.maxPowerOnFreq(recs, 790e6, lo, hi), 0);
  assert.equal(c.maxPowerOnFreq(recs, 400e6, lo, hi), 0);
  assert.equal(c.snapTimeout(63), 60);
  assert.equal(c.snapTimeout(66), 70);
  assert.equal(c.snapTimeout(500), 120);
  assert.equal(c.snapTimeout(0), 5);
});

test('the unit identifies as an MPA221 over NETv2', async () => {
  const t = await setup();
  try {
    const id = await identify(t.link, { timeoutMs: 200 });
    assert.equal(id.name, 'MPA221');
    assert.equal(id.protocol, 'netv2');
  } finally { await t.done(); }
});

test('refresh reports both channels, their RF settings and the unit', async () => {
  const t = await setup({ channels: [{ name: 'IEM 1', frequencyHz: 606_125_000, setMw: 200 }, { name: 'IEM 2', frequencyHz: 614_250_000, setMw: 0 }] });
  try {
    await t.dev.refresh();
    assert.deepEqual(t.last('channelName').channels, { 1: 'IEM 1', 2: 'IEM 2' });
    assert.deepEqual(t.last('frequency').channels, { 1: 606.125, 2: 614.25 });
    assert.deepEqual(t.last('rfState').channels, { 1: true, 2: false });
    assert.equal(t.last('txPower').channels[1], 200);
    const s = t.last('x.wisycom-rack-tx-rx.settings').channels;
    assert.equal(s[1].maxPower, 500); // EU profile below 700 MHz
    assert.equal(s[1].powerOnStartup, true);
    assert.equal(s[1].outputProtection, 'None');
    assert.equal(s[1].inputSignal, 'Valid');
    assert.equal(s[1].antennaPower, 98);
    assert.equal(s[2].antennaPower, 0, 'a channel off the air shows no power');
    assert.equal(s[2].swr, null);
    const u = t.last('x.wisycom-rack-tx-rx.unit');
    assert.equal(u.powerProfile, 'EU');
    assert.equal(u.powerProfileIndex, 1);
    assert.equal(u.amplifierTemperature, 41);
    assert.equal(u.voltage_extDcPrimary, 24.1);
    assert.equal(u.current_main, 850);
    assert.equal(u.supplyPower, Math.round(850 * 11.98 * 1.25) / 1000);
    assert.equal(u.minFrequency, 470);
    assert.equal(u.maxFrequency, 790);
    assert.equal(u.appVersion, 'v1.2.00');
    assert.equal(u.dspVersion, 'v3.0.0a');
    assert.equal(u.primarySupply, true);
    assert.equal(u.remoteLock, false);
    assert.equal(u.displayTimeout, 30);
    // channel 2 commands go to bus address 1, the unit's to 0
    assert.ok(t.unit.log.some((r) => r.dst === 1 && r.cmd === c.CMD.NAME));
    assert.ok(t.unit.log.some((r) => r.dst === 0 && r.cmd === c.CMD.CONFIG));
  } finally { await t.done(); }
});

test('properties: frequency is read-only, power and RF on are writable, the unit block is described', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    const props = new Map(t.dev.properties().map((p) => [p.id, p]));
    assert.equal(props.get('frequency').access, 'readOnly');
    assert.equal(props.get('channelName').access, 'readWrite');
    assert.deepEqual(props.get('txPower').stateBinding, { key: 'txPower' });
    assert.equal(props.get('txPower').value.unit, 'mW');
    assert.deepEqual(props.get('rfState').stateBinding, { key: 'rfState' });
    assert.equal(props.get('powerOnStartup').scope, 'channel');
    assert.equal(props.get('dspVersion').access, 'readOnly');
    assert.equal(props.get('remoteLock').scope, 'device');
    assert.deepEqual(props.get('remoteLock').stateBinding, { key: 'x.wisycom-rack-tx-rx.unit', path: ['remoteLock'] });
    const groups = new Set(t.dev.propertyGroups().map((g) => g.id));
    for (const p of props.values()) assert.ok(groups.has(p.group), `${p.id} has a declared group`);
  } finally { await t.done(); }
});

test('live status reports meters for both channels from one status request', async () => {
  const t = await setup({ channels: [{ antennaMw: 180, reflectedMw: 7, swr: 1.42 }, { setMw: 0 }] });
  try {
    await t.dev.refresh();
    const before = t.unit.log.length;
    assert.equal(await t.dev.pollStatus(), true);
    const m = t.last('meters');
    assert.ok(m.timestamp > 0);
    // the bars: forward = antenna power, reflected power, in dB over 1 mW
    assert.deepEqual(m.channels[1], {
      txOn: true, powerMw: 180, swr: 1.42, forwardDb: 22.55, reflectedDb: 8.45, outputProtection: 0,
      primarySupply: true, secondarySupply: false, locked: false, amplifierTemperature: 41,
    });
    assert.equal(m.channels[2].txOn, false);
    assert.equal(m.channels[2].powerMw, null, 'blank off the air');
    assert.equal(m.channels[2].swr, null);
    assert.equal(m.channels[2].forwardDb, c.BAR_SCALE.min, 'an empty bar off the air');
    assert.equal(m.channels[2].reflectedDb, c.BAR_SCALE.min);
    const sent = t.unit.log.slice(before).map((r) => r.cmd);
    assert.deepEqual(sent, [c.CMD.STATUS_EXT]);
  } finally { await t.done(); }
});

test('without the extended block, each channel status is read on its own', async () => {
  const t = await setup({ statusExtSize: 3 });
  try {
    await t.dev.refresh();
    await t.dev.pollStatus();
    assert.equal(t.last('meters').channels[2].powerMw, 98);
    assert.ok(t.unit.log.some((r) => r.dst === 1 && r.cmd === c.CMD.STATUS));
  } finally { await t.done(); }
});

test('an on-air change is picked up by the status poll', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    t.unit.state.channels[0].setMw = 0; // switched off at the panel
    await t.dev.pollStatus();
    assert.equal(t.last('rfState').channels[1], false);
    assert.equal(t.last('txPower').channels[1], 100, 'the power it returns to is still shown');
  } finally { await t.done(); }
});

test('power writes are clamped to the profile limit and read back', async () => {
  const t = await setup({ channels: [{ frequencyHz: 606_000_000, setMw: 100 }, { frequencyHz: 720_000_000, setMw: 100 }] });
  try {
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 5000 });
    assert.equal(t.unit.state.channels[0].setMw, 500);
    assert.equal(t.last('txPower').channels[1], 500);
    await t.dev.set({ propertyId: 'txPower', channelIndex: 2, value: 400 });
    assert.equal(t.unit.state.channels[1].setMw, 250, 'above 700 MHz the EU profile allows 250 mW');
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: -20 });
    assert.equal(t.unit.state.channels[0].setMw, 10, 'below the minimum is the minimum, not off');
    const w = t.unit.log.filter((r) => r.cmd === c.CMD.RF_POWER && r.payload.length === 2).at(-1);
    assert.deepEqual([...w.payload], [0, 10]);
    assert.equal(t.dev.properties().find((x) => x.id === 'txPower').value.step, 5);
    await t.dev.flush();
    assert.deepEqual(t.unit.state.saves, [], 'a power change alone is not stored');
  } finally { await t.done(); }
});

test('where the profile allows no power, a power or RF-on request is refused and nothing is written', async () => {
  // channel 1 sits above the only record of the US profile, channel 2 below it
  const t = await setup({ unit: { selectedProfile: 1 }, channels: [{ frequencyHz: 650_000_000, setMw: 100 }, { frequencyHz: 600_000_000, setMw: 0 }] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 0);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[2].maxPower, 250);
    const before = t.unit.log.length;
    await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 }),
      (e) => e.status === 400 && /US/.test(e.message) && /650/.test(e.message));
    assert.equal(t.unit.state.channels[0].setMw, 100, 'the channel is left as it was');
    assert.equal(t.unit.log.slice(before).filter((r) => r.cmd === c.CMD.RF_POWER && r.payload.length).length, 0);
    // switching off is always allowed
    await t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: false });
    assert.equal(t.unit.state.channels[0].setMw, 0);
    await assert.rejects(t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: true }), (e) => e.status === 400);
    assert.equal(t.unit.state.channels[0].setMw, 0);
  } finally { await t.done(); }

  const e = await setup({ unit: { selectedProfile: 3 } });
  try {
    await e.dev.refresh();
    assert.equal(e.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 0, 'a profile with no records allows nothing');
    await assert.rejects(e.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 }), (err) => err.status === 400);
  } finally { await e.done(); }
});

test('a channel with frequency 0 may be set up to the highest entry of the power table', async () => {
  const t = await setup({ channels: [{ frequencyHz: 0, inputSignal: 0, setMw: 100 }] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('frequency').channels[1], null);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 2000);
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 5000 });
    assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.RF_POWER && r.payload.length === 2).at(-1).payload.readInt16BE(0), 2000);
  } finally { await t.done(); }
});

test('with no frequency and no power table, power and RF-on are refused while RF-off remains available', async () => {
  const t = await setup({ refuseService: true, channels: [{ frequencyHz: 0, inputSignal: 0, setMw: 100 }] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('frequency').channels[1], null);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, null);
    await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 }), /power limit is unknown/);
    await assert.rejects(t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: true }), /power limit is unknown/);
    await t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: false });
    assert.equal(t.unit.state.channels[0].setMw, 0);
  } finally { await t.done(); }
});

test('failed profile records and selection are unknown and retried on refresh', async () => {
  for (const failedRecord of [0, 1]) {
    const t = await setup();
    try {
      const send = t.link.netv2.bind(t.link);
      let failing = true;
      t.link.netv2 = async (dst, cmd, payload, opts) => {
        if (failing && cmd === c.CMD.POWER_LIMIT && payload?.[0] === 2 && payload[1] === 0 && payload[2] === failedRecord) throw new Error('read failed');
        return send(dst, cmd, payload, opts);
      };
      await t.dev.refresh();
      assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, null);
      const before = t.unit.log.length;
      await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 100 }), /power limit is unknown/);
      await assert.rejects(t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: true }), /power limit is unknown/);
      assert.ok(!t.unit.log.slice(before).some((r) => r.cmd === c.CMD.RF_POWER && r.payload.length));
      failing = false;
      await t.dev.refresh();
      assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 500);
      await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 600 });
      assert.equal(t.unit.state.channels[0].setMw, 500);
      failing = true;
      await t.dev.refresh();
      assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, null, 'a later failed read invalidates the old limit');
    } finally { await t.done(); }
  }
  const t = await setup();
  try {
    const send = t.link.netv2.bind(t.link);
    let failing = false;
    t.link.netv2 = async (dst, cmd, payload, opts) => {
      if (failing && cmd === c.CMD.POWER_LIMIT && payload?.[0] === 0) throw new Error('selection failed');
      return send(dst, cmd, payload, opts);
    };
    await t.dev.refresh();
    failing = true;
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, null);
    await assert.rejects(t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: true }), /power limit is unknown/);
    failing = false;
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 500);
  } finally { await t.done(); }
});

test('the frequency and the power limit come from the tuned-frequency read only, never from the status block', async () => {
  // the status block says 733 MHz (measured at the input, measurement valid); the unit is tuned to 606 MHz
  const t = await setup({ channels: [{ frequencyHz: 606_000_000, measuredHz: 733_000_000, inputSignal: 5 }] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('frequency').channels[1], 606);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 500);
    const tune = () => t.unit.log.filter((r) => r.cmd === c.CMD.TUNE_FREQ).length;
    const asked = tune();
    for (let i = 0; i < 7; i++) await t.dev.pollStatus();
    assert.equal(t.all('frequency').length, 1, 'the status frequency is never reported');
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 500);
    assert.equal(tune(), asked);
    // the unit is retuned: the slow cycle reads the tuned frequency again
    t.unit.state.channels[0].frequencyHz = 720_000_000;
    await t.dev.pollStatus();
    assert.equal(tune(), asked + 2);
    assert.equal(t.last('frequency').channels[1], 720);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 250, 'the limit follows the tuned frequency');
  } finally { await t.done(); }
});

test('a tuning event has the frequency and power read again at once; a settings event the whole channel', async () => {
  const t = await setup({ channels: [{ frequencyHz: 606_000_000, name: 'IEM 1' }] });
  try {
    await t.dev.refresh();
    const ch = t.unit.state.channels[0];
    ch.frequencyHz = 720_000_000; ch.setMw = 150;
    ch.events = [3]; ch.eventsPending = true;
    const before = t.unit.log.length;
    await t.dev.pollStatus();
    const sent = t.unit.log.slice(before);
    const ask = sent.find((r) => r.cmd === c.CMD.EVENTS);
    assert.deepEqual([ask.dst, [...ask.payload]], [0, [0]], 'asked of the channel, naming it');
    assert.ok(sent.some((r) => r.cmd === c.CMD.TUNE_FREQ) && sent.some((r) => r.cmd === c.CMD.RF_POWER));
    assert.equal(t.last('frequency').channels[1], 720);
    assert.equal(t.last('txPower').channels[1], 150);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].maxPower, 250);
    // channel 2 (bus address 1): its settings changed at the panel
    const two = t.unit.state.channels[1];
    two.name = 'PANEL'; two.powerOnStartup = false;
    two.events = [1]; two.eventsPending = true;
    await t.dev.pollStatus();
    const ask2 = t.unit.log.filter((r) => r.cmd === c.CMD.EVENTS).at(-1);
    assert.deepEqual([ask2.dst, [...ask2.payload]], [1, [1]]);
    assert.equal(t.last('channelName').channels[2], 'PANEL');
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[2].powerOnStartup, false);
  } finally { await t.done(); }
});

test('RF off sets power 0, RF on restores the last power, power set while off waits', async () => {
  const t = await setup({ channels: [{ setMw: 150 }] });
  try {
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: false });
    assert.equal(t.unit.state.channels[0].setMw, 0);
    assert.equal(t.last('rfState').channels[1], false);
    assert.equal(t.last('txPower').channels[1], 150);
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 80 });
    assert.equal(t.unit.state.channels[0].setMw, 0, 'still off');
    assert.equal(t.last('txPower').channels[1], 80);
    await t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: true });
    assert.equal(t.unit.state.channels[0].setMw, 80);
    assert.equal(t.last('rfState').channels[1], true);
  } finally { await t.done(); }
});

test('name, startup state, lock and display writes are clamped and read back', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'channelName', channelIndex: 2, value: 'STAGE LEFT WEDGE' });
    assert.equal(t.unit.state.channels[1].name, 'STAGE LEFT W');
    assert.equal(t.last('channelName').channels[2], 'STAGE LEFT W');
    const nameWrite = t.unit.log.filter((r) => r.cmd === c.CMD.NAME && r.payload.length).at(-1);
    assert.equal(nameWrite.dst, 1);
    assert.equal(nameWrite.payload.length, 12);
    await t.dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'IEM 1' });
    assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.NAME && r.payload.length).at(-1).payload.toString(), 'IEM 1', 'sent as typed');
    assert.equal(t.last('channelName').channels[1], 'IEM 1');
    // only a name with nothing in it is refused
    await assert.rejects(t.dev.set({ propertyId: 'channelName', channelIndex: 1, value: '' }), (e) => e.status === 400);
    await assert.rejects(t.dev.set({ propertyId: 'channelName', channelIndex: 1, value: '#!?' }), (e) => e.status === 400);
    assert.equal(t.unit.state.channels[0].name, 'IEM 1');

    await t.dev.set({ propertyId: 'powerOnStartup', channelIndex: 1, value: false });
    assert.equal(t.unit.state.channels[0].powerOnStartup, false);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].powerOnStartup, false);

    await t.dev.set({ propertyId: 'extAntennaMeasurement', channelIndex: 2, value: true });
    assert.equal(t.unit.state.channels[1].extAntMeas, true);

    await t.dev.set({ propertyId: 'remoteLock', value: true });
    assert.equal(t.unit.state.unit.lock, true);
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').remoteLock, true);

    await t.dev.set({ propertyId: 'displayBrightness', value: 40 });
    assert.equal(t.unit.state.unit.brightness, 15);
    await t.dev.set({ propertyId: 'displayTimeout', value: 93 });
    assert.equal(t.unit.state.unit.timeout, 90);
    assert.deepEqual(t.last('x.wisycom-rack-tx-rx.unit'), { displayBrightness: 15, displayTimeout: 90 });
  } finally { await t.done(); }
});

test('settings writes are stored: one store command to the unit and one to channel 2, after the last write', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'remoteLock', value: true });
    await t.dev.set({ propertyId: 'powerOnStartup', channelIndex: 2, value: false });
    assert.deepEqual(t.unit.state.saves, [], 'not before the delay has passed');
    await until(() => t.unit.state.saves.length >= 2, 'the store commands');
    assert.deepEqual(t.unit.state.saves, [0, 1]);
    const stores = t.unit.log.filter((r) => r.cmd === c.CMD.SAVE);
    assert.ok(stores.every((r) => r.payload.length === 0));
    // closing sends a store that is still waiting
    await t.dev.set({ propertyId: 'extAntennaMeasurement', channelIndex: 1, value: true });
    await t.dev.close();
    assert.deepEqual(t.unit.state.saves, [0, 1, 0, 1]);
  } finally { await t.done(); }
});

test('the external antenna attenuation is shown in dB while its measurement is on', async () => {
  const t = await setup({ channels: [{ extAntMeas: true, attenuationDb: 6.5 }] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].antennaAttenuation, 6.5);
    const m = t.unit.log.find((r) => r.cmd === c.CMD.RF_MEASURED);
    assert.equal(m.dst, 0);
  } finally { await t.done(); }
});

test('read-only and unknown properties are refused with 400', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    for (const [propertyId, channelIndex] of [['frequency', 1], ['maxPower', 1], ['swr', 2], ['dspVersion'], ['powerProfile'], ['nope']]) {
      await assert.rejects(t.dev.set({ propertyId, channelIndex, value: 1 }), (e) => e.status === 400, propertyId);
    }
    await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex: 3, value: 1 }), (e) => e.status === 400);
  } finally { await t.done(); }
});

test('opening fails with a reason when nothing answers as the unit', async () => {
  const t = await setup();
  try {
    await t.dev.open(); // the fake answers
    const silent = new MpaDevice({ link: { host: '192.0.2.9', netv2: async () => { throw new Error('no answer'); } }, model, report: () => {} });
    await assert.rejects(silent.open(), /does not answer as an MPA221/);
  } finally { await t.done(); }
});

test('only commands of a normal session are sent, and every write arrives in the normal session', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    for (let i = 0; i < 9; i++) await t.dev.pollStatus();
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 });
    await t.dev.set({ propertyId: 'rfState', channelIndex: 2, value: false });
    await t.dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'IEM 1' });
    await t.dev.set({ propertyId: 'remoteLock', value: true });
    await t.dev.set({ propertyId: 'displayBrightness', value: 4 });
    await t.dev.set({ propertyId: 'powerOnStartup', channelIndex: 2, value: false });
    await t.dev.flush();
    const writes = t.unit.log.filter(isWrite);
    assert.ok(writes.length >= 8, 'the writes and the store commands were received');
    assert.deepEqual(writes.filter((r) => r.session !== 'normal'), []);
    const known = new Set(Object.values(c.CMD));
    assert.deepEqual(t.unit.log.filter((r) => !known.has(r.cmd)).map((r) => r.cmd), []);
    assert.ok(t.unit.log.every((r) => r.dst === 0 || r.dst === 1));
    // the power table is the only thing asked for outside the normal session, once
    const service = t.unit.log.filter((r) => r.cmd === c.CMD.SERVICE);
    assert.equal(service.length, c.POWER_TABLE_SIZE);
    assert.ok(service.every((r) => r.payload[0] === c.POWER_TABLE_SUB));
    assert.equal(t.unit.state.session, 'normal');
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- the power table

test('the power table is read in a session of its own, which is closed and the normal one opened again', async () => {
  const t = await setup();
  try {
    await t.dev.open();
    const cmds = t.unit.log.map((r) => r.cmd);
    const first = cmds.indexOf(c.CMD.SERVICE), last = cmds.lastIndexOf(c.CMD.SERVICE);
    assert.equal(last - first + 1, c.POWER_TABLE_SIZE, 'sixteen entries, one after the other');
    assert.deepEqual(t.unit.log.slice(first, last + 1).map((r) => [...r.payload]), Array.from({ length: 16 }, (_, i) => [c.POWER_TABLE_SUB, i]));
    // straight before: the session that gives the table; straight after: close, then the normal session
    const unlock = t.unit.log[first - 1];
    assert.equal(unlock.cmd, c.CMD.OPEN);
    assert.equal(unlock.payload.toString('latin1'), c.SERVICE_PASSWORD);
    assert.deepEqual([t.unit.log[last + 1].cmd, t.unit.log[last + 1].payload.length], [c.CMD.CLOSE, 0]);
    assert.deepEqual([t.unit.log[last + 2].cmd, t.unit.log[last + 2].payload.length], [c.CMD.OPEN, 0]);
    assert.equal(t.unit.state.session, 'normal');
    // the configuration is read before it
    assert.ok(cmds.indexOf(c.CMD.CONFIG) < first);
    assert.deepEqual(t.dev.powerChoices(), [10, 25, 50, 100, 250, 500, 1000, 2000]);
    assert.deepEqual(t.dev.warnings(), []);
    // it is not read again on a refresh
    await t.dev.refresh();
    await t.dev.refresh();
    assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.SERVICE).length, c.POWER_TABLE_SIZE);
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').powerTable, '10, 25, 50, 100, 250, 500, 1000, 2000 mW');
  } finally { await t.done(); }
});

test('the table ends at its first empty entry', async () => {
  const t = await setup({ unit: { powerTable: [20, 40, 0, 80] } });
  try {
    await t.dev.refresh();
    assert.deepEqual(t.dev.powerChoices(), [20, 40]);
    assert.equal(t.dev.minPower(), 20);
    assert.deepEqual(c.parsePowerTableEntry(Buffer.from([c.POWER_TABLE_SUB, 3, 0x01, 0xf4])), { index: 3, mw: 500 });
    assert.equal(c.parsePowerTableEntry(Buffer.from([c.POWER_TABLE_SUB, 3, 0, 0])), null);
    assert.equal(c.parsePowerTableEntry(Buffer.from([c.POWER_TABLE_SUB, 16, 0, 5])), null);
  } finally { await t.done(); }
});

test('the minimum power is the first entry of the power table', async () => {
  const t = await setup({ unit: { powerTable: [35, 70, 140] }, channels: [{ setMw: 100 }, { setMw: 0 }] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].minPower, 35);
    const p = t.dev.properties().find((x) => x.id === 'txPower').value;
    assert.deepEqual([p.min, p.max, p.step], [35, 500, 5]);
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 12 });
    assert.equal(t.unit.state.channels[0].setMw, 35);
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: '60' });
    assert.equal(t.unit.state.channels[0].setMw, 60, 'any power between the two limits is taken');
    // a channel that has never run is switched on at the first entry
    await t.dev.set({ propertyId: 'rfState', channelIndex: 2, value: true });
    assert.equal(t.unit.state.channels[1].setMw, 35);
  } finally { await t.done(); }
});

test('the table session is taken as open only when the answer says so; otherwise the table is not asked for', async () => {
  // an answer of one byte with bit 0 set, an error code, an answer with no byte at all: none says "open"
  for (const how of [{ refuseService: true }, { refuseService: 'code' }, { emptyAnswer: true }]) {
    const t = await setup({ refuseService: how.refuseService ?? false });
    if (how.emptyAnswer) t.unit.intercept = (req) => (req.cmd === c.CMD.OPEN && req.payload.length ? [0] : undefined);
    try {
      await t.dev.open();
      assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.SERVICE).length, 0, 'the table is not asked for');
      const at = t.unit.log.findIndex((r) => r.cmd === c.CMD.OPEN && r.payload.length > 0);
      assert.deepEqual(t.unit.log.slice(at + 1, at + 3).map((r) => [r.cmd, r.payload.length]), [[c.CMD.CLOSE, 0], [c.CMD.OPEN, 0]]);
      assert.deepEqual(t.dev.warnings().map((w) => w.id), ['power-table-unknown']);
      assert.equal(t.dev.session, 'normal');
    } finally { await t.done(); }
  }
});

test('a unit that does not open the table session: normal session confirmed again, a warning, no minimum, only the upper limit', async () => {
  const t = await setup({ refuseService: true, channels: [{ setMw: 100 }, { setMw: 0 }] });
  try {
    await t.dev.open();
    assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.SERVICE).length, 0, 'the table is not asked for');
    const at = t.unit.log.findIndex((r) => r.cmd === c.CMD.OPEN && r.payload.length > 0);
    assert.deepEqual(t.unit.log.slice(at + 1, at + 3).map((r) => [r.cmd, r.payload.length]), [[c.CMD.CLOSE, 0], [c.CMD.OPEN, 0]]);
    assert.equal(t.unit.state.session, 'normal');
    const w = t.dev.warnings();
    assert.equal(w.length, 1);
    assert.equal(w[0].severity, 'warning');
    assert.match(w[0].message, /power table/);
    await t.dev.refresh();
    assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.OPEN && r.payload.length > 0).length, 1, 'not tried again');
    assert.equal(t.dev.minPower(), null);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].minPower, null);
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').powerTable, null);
    const p = t.dev.properties().find((x) => x.id === 'txPower').value;
    assert.equal('min' in p, false, 'no invented minimum');
    assert.deepEqual([p.max, p.step], [500, 5]);
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 3 });
    assert.equal(t.unit.state.channels[0].setMw, 3, 'written as asked');
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 900 });
    assert.equal(t.unit.state.channels[0].setMw, 500, 'the profile limit still applies');
    await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 0 }), (e) => e.status === 400);
    // a channel that has never run has no power to be switched on at
    await assert.rejects(t.dev.set({ propertyId: 'rfState', channelIndex: 2, value: true }), (e) => e.status === 400 && /set an output power first/.test(e.message));
    await t.dev.set({ propertyId: 'txPower', channelIndex: 2, value: 40 });
    await t.dev.set({ propertyId: 'rfState', channelIndex: 2, value: true });
    assert.equal(t.unit.state.channels[1].setMw, 40);
  } finally { await t.done(); }
});

test('a power that is not a number is refused and nothing is written', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    const before = t.unit.log.length;
    for (const value of ['loud', '', null, undefined, NaN, true, {}]) {
      await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex: 1, value }), (e) => e.status === 400, String(value));
    }
    assert.equal(t.unit.log.slice(before).filter((r) => r.cmd === c.CMD.RF_POWER).length, 0);
    assert.equal(t.unit.state.channels[0].setMw, 100);
  } finally { await t.done(); }
});

test('a power write is read back only after the pause', async () => {
  const t = await setup({}, { readbackDelayMs: 120 });
  try {
    await t.dev.refresh();
    const times = [];
    const send = t.link.netv2.bind(t.link);
    t.link.netv2 = (dst, cmd, payload, opts) => {
      if (cmd === c.CMD.RF_POWER) times.push({ write: !!payload?.length, at: Date.now() });
      return send(dst, cmd, payload, opts);
    };
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 200 });
    // the present power is read, the new one written, and read back after the pause
    assert.deepEqual(times.map((x) => x.write), [false, true, false]);
    assert.ok(times[2].at - times[1].at >= 110, `read back ${times[2].at - times[1].at} ms after the write`);
    assert.equal(t.last('txPower').channels[1], 200);
    const { POWER_READBACK_MS } = await import('../driver/netv2/mpa/device.js');
    assert.equal(POWER_READBACK_MS, 500);
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- what the unit is

test('the unit is asked what it is: another model is refused, and so is a version below 1.0', async () => {
  const other = await setup({ idName: 'MTK952' });
  try {
    await assert.rejects(other.dev.open(), /expected MPA221 at 127\.0\.0\.1, received MTK952/);
  } finally { await other.done(); }
  const old = await setup({ unit: { versions: [[0xff, 9, 0], [0x30, 2, 1], [0x61, 0, 3]] } });
  try {
    await assert.rejects(old.dev.open(), /firmware version v0\.9\.0 is not supported; the minimum version required is 1\.0/);
  } finally { await old.done(); }
  const ok = await setup({ unit: { versions: [[0xff, 0, 1], [0x30, 2, 1], [0x61, 0, 3]] } });
  try {
    await ok.dev.open();
    assert.equal(ok.dev.id.name, 'MPA221');
    assert.ok(ok.unit.log.some((r) => r.cmd === c.CMD.ID && r.dst === 0));
  } finally { await ok.done(); }
  assert.equal(c.versionTooOld({ major: 0, minor: 99 }), true);
  assert.equal(c.versionTooOld({ major: 1, minor: 0 }), false);
});

test('the firmware shown is the unit version, not the application version', async () => {
  const t = await setup({ unit: { versions: [[0xff, 3, 2], [0x30, 7, 1], [0x61, 0, 3]] } });
  try {
    await t.dev.open();
    assert.deepEqual(t.dev.identity(), { model: 'MPA221', firmware: 'v2.3.0' });
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').appVersion, 'v1.7.00');
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- protection, errors, the card

test('the protection state reaches the card as a number each alarm light is lit by', async () => {
  const t = await setup({ channels: [{ outProtection: 1 }, { outProtection: 2 }] });
  try {
    await t.dev.refresh();
    await t.dev.pollStatus();
    const m = t.last('meters').channels;
    assert.equal(m[1].outputProtection, 1);
    assert.equal(m[2].outputProtection, 2);
    const lights = layoutFor(model).channel.filter((n) => n.type === 'indicator' && n.bind === 'meters.outputProtection');
    assert.deepEqual(lights.map((n) => [n.label, n.tone, n.on, n.visibleWhen]), [
      ['SWR', 'warning', 1, { bind: 'meters.outputProtection', equals: 1 }],
      ['P.Red', 'destructive', 2, { bind: 'meters.outputProtection', equals: 2 }],
    ]);
    // each light is lit exactly in its own state, and neither is there without an alarm
    for (const [state, lit] of [[0, []], [1, ['SWR']], [2, ['P.Red']]]) {
      assert.deepEqual(lights.filter((n) => n.visibleWhen.equals === state && n.on === state).map((n) => n.label), lit);
    }
  } finally { await t.done(); }
});

test('the card: two bars on the 3 mW to 3 W scale, readings, lights and the error strip', () => {
  const nodes = layoutFor(model).channel;
  const meters = nodes.filter((n) => n.type === 'meter');
  assert.deepEqual(meters.map((n) => [n.bind, n.label, n.scale]), [
    ['meters.forwardDb', 'FWD', { min: 4.77, max: 34.77 }],
    ['meters.reflectedDb', 'REF', { min: 4.77, max: 34.77 }],
  ]);
  assert.deepEqual(c.BAR_SCALE, { min: 4.77, max: 34.77 });
  // the bar is logarithmic: 30 mW sits a third of the way up, 300 mW two thirds, and it is held at its ends
  const at = (mw) => (c.barDb(mw) - c.BAR_SCALE.min) / (c.BAR_SCALE.max - c.BAR_SCALE.min);
  assert.ok(Math.abs(at(30) - 1 / 3) < 0.001 && Math.abs(at(300) - 2 / 3) < 0.001);
  assert.deepEqual([at(0), at(1), at(3), at(3000), at(9000)], [0, 0, 0, 1, 1]);
  assert.deepEqual(nodes.filter((n) => n.type === 'value' && !n.region).map((n) => [n.bind, n.label, n.unit]), [
    ['meters.powerMw', 'Power', 'mW'], ['meters.swr', 'SWR', undefined], ['meters.amplifierTemperature', 'Temp', '°C'],
  ]);
  assert.deepEqual(nodes.filter((n) => n.type === 'indicator' && !n.visibleWhen).map((n) => [n.bind, n.label, n.tone]), [
    ['meters.txOn', 'ON', 'success'], ['meters.primarySupply', 'PRI', 'success'], ['meters.secondarySupply', 'SEC', 'success'],
    ['meters.locked', 'Lock', undefined],
  ]);
  const footer = nodes.filter((n) => n.region === 'footer');
  assert.deepEqual(footer.map((n) => [n.bind, n.visibleWhen]), [
    ['x.wisycom-rack-tx-rx.settings.errorText', { bind: 'x.wisycom-rack-tx-rx.settings.errorShown', equals: true }],
  ]);
});

test('the lock and supply lights follow the unit', async () => {
  const t = await setup({ unit: { lock: true, primarySupply: false, secondarySupply: true, amplifier: 55 } });
  try {
    await t.dev.refresh();
    await t.dev.pollStatus();
    const m = t.last('meters').channels[2];
    assert.deepEqual([m.primarySupply, m.secondarySupply, m.locked, m.amplifierTemperature], [false, true, true, 55]);
  } finally { await t.done(); }
});

test('error codes read as text', () => {
  assert.equal(describeError(44), '[2C] - Antenna mismatch! High SWR on Tx out.');
  assert.equal(describeError(5), '[05] - Transmitted power reduced.');
  assert.equal(describeError(200), '[C8] - .', 'a code with no text');
  assert.deepEqual(describeErrors([38]), [], 'code 38 is not shown');
  assert.deepEqual(describeErrors([62, 38, 62, 4]), ['[3E] - High SWR.', '[04] - High internal temperature.']);
});

test('a channel with errors waiting is asked for them and their text is shown', async () => {
  const t = await setup({ channels: [{}, { outProtection: 1, errors: [44, 38], errorsPending: true }] });
  try {
    await t.dev.refresh();
    const ask = t.unit.log.filter((r) => r.cmd === c.CMD.ERRORS);
    assert.deepEqual(ask.map((r) => [r.dst, [...r.payload]]), [[1, [1]]], 'asked of channel 2 only, naming it');
    const s = t.last('x.wisycom-rack-tx-rx.settings').channels;
    assert.equal(s[2].errors, '[2C] - Antenna mismatch! High SWR on Tx out.');
    assert.equal(s[2].errorText, '[2C] - Antenna mismatch! High SWR on Tx out.');
    assert.equal(s[2].errorShown, true);
    assert.deepEqual([s[1].errors, s[1].errorText, s[1].errorShown], [null, null, false]);
    // a later error arrives with the status poll
    const one = t.unit.state.channels[0];
    one.errors = [50]; one.errorsPending = true;
    await t.dev.pollStatus();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].errorText, '[32] - Frequency not stable. TX switched OFF.');
    // nothing waiting: nothing asked
    const n = t.unit.log.filter((r) => r.cmd === c.CMD.ERRORS).length;
    await t.dev.pollStatus();
    assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.ERRORS).length, n);
    // a channel with events and errors waiting is asked for its events first, its errors on the next status
    one.errors = [62]; one.errorsPending = true; one.events = [9]; one.eventsPending = true;
    await t.dev.pollStatus();
    assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.ERRORS).length, n);
    await t.dev.pollStatus();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].errorText, '[3E] - High SWR.');
  } finally { await t.done(); }
});

test('the unit\'s own errors are asked for with 0xff and shown on both channels', async () => {
  const t = await setup({ unit: { errors: [54], errorsPending: true }, channels: [{}, { errors: [44], errorsPending: true }] });
  try {
    await t.dev.refresh();
    const ask = t.unit.log.filter((r) => r.cmd === c.CMD.ERRORS).map((r) => [r.dst, [...r.payload]]);
    assert.deepEqual(ask, [[0, [0xff]], [1, [1]]]);
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').unitErrors, '[36] - High temperature. TXs will be switched OFF.');
    const s = t.last('x.wisycom-rack-tx-rx.settings').channels;
    assert.equal(s[1].errorText, '[36] - High temperature. TXs will be switched OFF.');
    assert.equal(s[1].errors, null);
    assert.equal(s[2].errorText, '[36] - High temperature. TXs will be switched OFF. [2C] - Antenna mismatch! High SWR on Tx out.');
    // a unit error that arrives with the status poll
    t.unit.state.unit.errors = [55]; t.unit.state.unit.errorsPending = true;
    await t.dev.pollStatus();
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').unitErrors, '[37] - TXs switched OFF due to high internal temperature.');
    assert.match(t.last('x.wisycom-rack-tx-rx.settings').channels[1].errorText, /^\[37\]/);
  } finally { await t.done(); }
});

test('the simulated amplifier: moving power on channel 1, a high-SWR or reduced-power alarm with its error on channel 2', async () => {
  const sims = await startSimulators({ models: [model] });
  const link = new Link({ host: '127.0.0.1', port: sims.get('mpa221').port, timeoutMs: 400 });
  try {
    await link.connect();
    const reports = [];
    const dev = new MpaDevice({ link, model, report: (key, value) => reports.push({ key, value }), readbackDelayMs: 0 });
    await dev.open();
    await dev.refresh();
    const seen = new Set();
    let m;
    await until(async () => {
      await dev.pollStatus();
      m = reports.filter((r) => r.key === 'meters').at(-1).value.channels;
      seen.add(`${m[1].forwardDb}/${m[1].reflectedDb}`);
      return seen.size > 1;
    }, 'channel 1 to move', 10000);
    assert.equal(m[1].outputProtection, 0);
    assert.ok(m[1].forwardDb > c.BAR_SCALE.min && m[1].forwardDb < c.BAR_SCALE.max && m[1].reflectedDb > c.BAR_SCALE.min);
    assert.deepEqual([m[1].txOn, m[1].primarySupply, m[1].secondarySupply], [true, true, false]);
    assert.ok([1, 2].includes(m[2].outputProtection));
    assert.ok(m[2].swr > 2);
    const s = reports.filter((r) => r.key === 'x.wisycom-rack-tx-rx.settings').at(-1).value.channels;
    const text = reports.filter((r) => r.key === 'x.wisycom-rack-tx-rx.settings').map((r) => r.value.channels[2]?.errorText).filter(Boolean).at(-1);
    assert.match(text, /^\[(2C|05)\] - /);
    assert.ok(s);
  } finally {
    link.close();
    await sims.stop();
  }
});

// ---------------------------------------------------------------- the session: every write fails closed

test('the unit is asked what it is first; the session is opened on its answer and counts as open only when the answer says so', async () => {
  const t = await setup();
  try {
    await t.dev.open();
    assert.deepEqual(t.unit.log.slice(0, 2).map((r) => [r.cmd, r.payload.length]), [[c.CMD.ID, 0], [c.CMD.OPEN, 0]]);
    assert.equal(t.dev.session, 'normal');
  } finally { await t.done(); }

  // the answer to the open command: one byte with bit 0 set, no byte at all, two bytes, an error code
  for (const answer of [[0, Buffer.from([0x01])], [0], [0, Buffer.from([0, 0])], [8]]) {
    const n = await setup();
    n.unit.intercept = (req) => (req.cmd === c.CMD.OPEN ? answer : undefined);
    try {
      await assert.rejects(n.dev.open(), /did not open a session/);
      assert.notEqual(n.dev.session, 'normal');
      assert.equal(n.unit.log.filter((r) => r.cmd === c.CMD.OPEN && r.payload.length > 0).length, 0, 'the table session is not tried');
      await assert.rejects(n.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 }), /session with the unit is not open/);
      await assert.rejects(n.dev.set({ propertyId: 'remoteLock', value: true }), /session with the unit is not open/);
      assert.equal(await n.dev.pollStatus(), false);
      assert.deepEqual(n.unit.log.filter(isWrite), []);
    } finally { await n.done(); }
  }
});

test('a unit that says it is another model is sent no open command at all', async () => {
  const t = await setup({ idName: 'MTK952' });
  try {
    await assert.rejects(t.dev.open(), /expected MPA221/);
    assert.deepEqual(t.unit.log.map((r) => r.cmd), [c.CMD.ID]);
    await assert.rejects(t.dev.refresh(), /no session is open/);
    await assert.rejects(t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: true }), /session with the unit is not open/);
    assert.deepEqual(t.unit.log.filter(isWrite), []);
  } finally { await t.done(); }
});

test('a session command the unit misses once is sent again', async () => {
  for (const lost of ['close', 'open']) {
    const t = await setup({}, { sessionTimeoutMs: 40 });
    let dropped = 0, tableSeen = false;
    t.unit.intercept = (req) => {
      if (req.cmd === c.CMD.SERVICE) tableSeen = true;
      const hit = lost === 'close' ? req.cmd === c.CMD.CLOSE : (tableSeen && req.cmd === c.CMD.OPEN && req.payload.length === 0);
      if (hit && dropped === 0) { dropped++; return 'drop'; }
      return undefined;
    };
    try {
      await t.dev.open();
      assert.equal(dropped, 1);
      assert.equal(t.dev.session, 'normal');
      assert.equal(t.unit.state.session, 'normal');
      assert.deepEqual(t.dev.powerChoices(), [10, 25, 50, 100, 250, 500, 1000, 2000]);
      const after = t.unit.log.slice(t.unit.log.map((r) => r.cmd).lastIndexOf(c.CMD.SERVICE) + 1).map((r) => r.cmd);
      assert.deepEqual(after, lost === 'close' ? [c.CMD.CLOSE, c.CMD.CLOSE, c.CMD.OPEN] : [c.CMD.CLOSE, c.CMD.OPEN, c.CMD.OPEN]);
      await t.dev.refresh();
      await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 });
      assert.deepEqual(t.unit.log.filter(isWrite).filter((r) => r.session !== 'normal'), []);
    } finally { await t.done(); }
  }
});

test('when the normal session cannot be confirmed after the power-table read, opening fails and nothing is written', async () => {
  const cases = [
    // the close is never answered: sent three times, then given up
    { name: 'close unanswered', hit: (req) => req.cmd === c.CMD.CLOSE, answer: 'drop', error: /did not answer/, left: 'service' },
    // the close is answered, but not as a close is (it carries a byte)
    { name: 'close not acknowledged', hit: (req) => req.cmd === c.CMD.CLOSE, answer: [0, Buffer.from([0])], error: /did not close its session/, left: 'service' },
    { name: 'close refused', hit: (req) => req.cmd === c.CMD.CLOSE, answer: [8], error: /did not close its session/, left: 'service' },
    // the normal session is never confirmed
    { name: 'open unanswered', hit: (req, seen) => seen && req.cmd === c.CMD.OPEN && !req.payload.length, answer: 'drop', error: /did not answer/, left: 'closed' },
    { name: 'open says not open', hit: (req, seen) => seen && req.cmd === c.CMD.OPEN && !req.payload.length, answer: [0, Buffer.from([1])], error: /did not open a session/, left: 'closed' },
    // a power-table read is never answered
    { name: 'table read unanswered', hit: (req) => req.cmd === c.CMD.SERVICE, answer: 'drop', error: /did not answer/, left: 'service' },
  ];
  for (const k of cases) {
    const t = await setup({}, { sessionTimeoutMs: 30 });
    let tableSession = false;
    t.unit.intercept = (req) => {
      if (req.cmd === c.CMD.OPEN && req.payload.length) tableSession = true;
      return k.hit(req, tableSession) ? k.answer : undefined;
    };
    try {
      await assert.rejects(t.dev.open(), k.error, k.name);
      assert.notEqual(t.dev.session, 'normal', k.name);
      assert.equal(t.unit.state.session, k.left, `${k.name}: where the unit was left`);
      if (k.answer === 'drop') {
        // the unanswered command was sent three times and nothing followed it
        const tableAt = t.unit.log.findIndex((r) => r.cmd === c.CMD.OPEN && r.payload.length > 0);
        const sends = t.unit.log.slice(tableAt + 1).filter((r) => k.hit(r, true));
        assert.equal(sends.length, 3, `${k.name}: sent three times`);
        assert.ok(k.hit(t.unit.log.at(-1), true), `${k.name}: nothing sent after it`);
      }
      // every kind of write is refused, RF on and power first of all, and none reaches the unit
      const before = t.unit.log.length;
      for (const cmd of [
        { propertyId: 'txPower', channelIndex: 1, value: 250 },
        { propertyId: 'rfState', channelIndex: 1, value: true },
        { propertyId: 'rfState', channelIndex: 1, value: false },
        { propertyId: 'channelName', channelIndex: 1, value: 'X' },
        { propertyId: 'powerOnStartup', channelIndex: 1, value: true },
        { propertyId: 'extAntennaMeasurement', channelIndex: 1, value: true },
        { propertyId: 'remoteLock', value: true },
        { propertyId: 'displayBrightness', value: 3 },
      ]) {
        await assert.rejects(t.dev.set(cmd), /session with the unit is not open, so nothing was written/, `${k.name}: ${cmd.propertyId}`);
      }
      assert.equal(await t.dev.pollStatus(), false);
      assert.equal(t.unit.log.length, before, `${k.name}: nothing at all was sent`);
      assert.deepEqual(t.unit.log.filter(isWrite), [], k.name);
      assert.equal(t.unit.state.channels[0].setMw, 100);
      // closing the device still tells the unit to close its session
      t.unit.intercept = null;
      await t.dev.close();
      assert.equal(t.unit.log.at(-1).cmd, c.CMD.CLOSE);
      assert.equal(t.unit.state.session, 'closed');
      assert.equal(t.dev.session, 'closed');
    } finally { await t.done(); }
  }
});

test('after a failed start a new start closes whatever session is left before it opens the normal one', async () => {
  const t = await setup({}, { sessionTimeoutMs: 30 });
  t.unit.intercept = (req) => (req.cmd === c.CMD.CLOSE ? 'drop' : undefined);
  try {
    await assert.rejects(t.dev.open(), /did not answer/);
    assert.equal(t.unit.state.session, 'service');
    t.unit.intercept = null;
    const from = t.unit.log.length;
    await t.dev.refresh();
    assert.deepEqual(t.unit.log.slice(from, from + 2).map((r) => [r.cmd, r.payload.length]), [[c.CMD.CLOSE, 0], [c.CMD.OPEN, 0]]);
    assert.equal(t.unit.state.session, 'normal');
    assert.equal(t.dev.session, 'normal');
    assert.equal(t.unit.log.filter((r) => r.cmd === c.CMD.OPEN && r.payload.length > 0).length, 1, 'the table session is not tried a second time');
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 });
    assert.equal(t.unit.state.channels[0].setMw, 50);
    assert.deepEqual(t.unit.log.filter(isWrite).filter((r) => r.session !== 'normal'), []);
  } finally { await t.done(); }
});

test('closing the device closes the session with the unit, once', async () => {
  const t = await setup();
  try {
    await t.dev.open();
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'remoteLock', value: true });
    await t.dev.close();
    // the waiting store command first, then the close
    const tail = t.unit.log.slice(-3).map((r) => [r.cmd, r.dst, r.payload.length, r.session]);
    assert.deepEqual(tail, [[c.CMD.SAVE, 0, 0, 'normal'], [c.CMD.SAVE, 1, 0, 'normal'], [c.CMD.CLOSE, 0, 0, 'normal']]);
    assert.equal(t.unit.state.session, 'closed');
    assert.equal(t.dev.session, 'closed');
    const n = t.unit.log.length;
    await t.dev.close();
    assert.equal(t.unit.log.length, n, 'not sent a second time');
    await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 }), /session with the unit is not open/);
  } finally { await t.done(); }

  // with the connection already gone there is nothing to send, and closing does not fail
  const gone = await setup();
  try {
    await gone.dev.open();
    gone.link.close();
    await gone.dev.close();
  } finally { await gone.done(); }
});

// ---------------------------------------------------------------- power and RF on: never on top of an unknown state

test('a power or RF-on request is refused while the unit does not give the present set power; RF off stays available', async () => {
  const t = await setup({ channels: [{ setMw: 0 }, { setMw: 100 }] });
  try {
    const send = t.link.netv2.bind(t.link);
    let failing = true;
    t.link.netv2 = async (dst, cmd, payload, opts) => {
      if (failing && cmd === c.CMD.RF_POWER && !payload?.length) throw new Error('read failed');
      return send(dst, cmd, payload, opts);
    };
    await t.dev.refresh();
    assert.deepEqual(t.last('rfState').channels, { 1: null, 2: null }, 'not known, so not shown as off');
    for (const channelIndex of [1, 2]) {
      await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex, value: 100 }),
        (e) => e.status === 400 && /did not give its present output power/.test(e.message));
      await assert.rejects(t.dev.set({ propertyId: 'rfState', channelIndex, value: true }),
        (e) => e.status === 400 && /did not give its present output power/.test(e.message));
    }
    assert.deepEqual(t.unit.log.filter((r) => r.cmd === c.CMD.RF_POWER && r.payload.length), [], 'no power was written');
    assert.deepEqual(t.unit.state.channels.map((ch) => ch.setMw), [0, 100]);
    // switching off is the one thing that is always written
    await t.dev.set({ propertyId: 'rfState', channelIndex: 2, value: false });
    assert.equal(t.unit.state.channels[1].setMw, 0);
    assert.equal(t.last('rfState').channels[2], null, 'the read-back failed: the state is still not known');
    // once the unit answers again, requests are taken
    failing = false;
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 80 });
    assert.equal(t.unit.state.channels[0].setMw, 0, 'off: the power waits');
    await t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: true });
    assert.equal(t.unit.state.channels[0].setMw, 80);
    assert.equal(t.last('rfState').channels[1], true);
  } finally { await t.done(); }
});

test('a power request goes by the set power the unit has now, not by an older reading', async () => {
  const t = await setup({ channels: [{ setMw: 150 }] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('rfState').channels[1], true);
    // switched off at the panel since the last reading
    t.unit.state.channels[0].setMw = 0;
    await t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 200 });
    assert.equal(t.unit.state.channels[0].setMw, 0, 'the channel is off: the power is kept, not written');
    assert.deepEqual(t.unit.log.filter((r) => r.cmd === c.CMD.RF_POWER && r.payload.length), []);
    assert.equal(t.last('txPower').channels[1], 200);
  } finally { await t.done(); }
});

test('a set power the unit does not give after an on-air change is unknown, not off', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    const send = t.link.netv2.bind(t.link);
    t.link.netv2 = async (dst, cmd, payload, opts) => {
      if (cmd === c.CMD.RF_POWER && !payload?.length) throw new Error('read failed');
      return send(dst, cmd, payload, opts);
    };
    t.unit.state.channels[0].txOn = false;
    await t.dev.pollStatus();
    assert.equal(t.last('rfState').channels[1], null);
  } finally { await t.done(); }
});

test('where the profile allows less than the lowest power of the table, a power or RF-on request is refused', async () => {
  // the LOW profile allows 50 mW; this unit's table starts at 100 mW
  const t = await setup({ unit: { selectedProfile: 2, powerTable: [100, 200, 400] }, channels: [{ setMw: 0 }, { setMw: 0 }] });
  try {
    await t.dev.refresh();
    const s = t.last('x.wisycom-rack-tx-rx.settings').channels[1];
    assert.deepEqual([s.minPower, s.maxPower], [100, 50]);
    await assert.rejects(t.dev.set({ propertyId: 'txPower', channelIndex: 1, value: 50 }),
      (e) => e.status === 400 && /allows 50 mW at 600 MHz, less than the unit's lowest power of 100 mW/.test(e.message));
    await assert.rejects(t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: true }), (e) => e.status === 400);
    assert.deepEqual(t.unit.log.filter((r) => r.cmd === c.CMD.RF_POWER && r.payload.length), []);
    await t.dev.set({ propertyId: 'rfState', channelIndex: 1, value: false });
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- other writes

test('a display write sends the unit\'s own value for the one not being changed, and nothing when that is not known', async () => {
  const t = await setup();
  try {
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'displayBrightness', value: 7 });
    assert.deepEqual([...t.unit.log.filter((r) => r.cmd === c.CMD.DISPLAY && r.payload.length).at(-1).payload], [30, 7]);
    for (const value of ['bright', '', null, undefined, NaN]) {
      await assert.rejects(t.dev.set({ propertyId: 'displayBrightness', value }), (e) => e.status === 400);
      await assert.rejects(t.dev.set({ propertyId: 'displayTimeout', value }), (e) => e.status === 400);
    }
  } finally { await t.done(); }

  // a unit whose display reply cannot be read
  const u = await setup();
  u.unit.intercept = (req) => (req.cmd === c.CMD.DISPLAY && !req.payload.length ? [0, Buffer.from([5])] : undefined);
  try {
    await u.dev.refresh();
    await assert.rejects(u.dev.set({ propertyId: 'displayBrightness', value: 7 }), /did not give its display settings, so nothing was written/);
    await assert.rejects(u.dev.set({ propertyId: 'displayTimeout', value: 60 }), /did not give its display settings/);
    assert.deepEqual(u.unit.log.filter((r) => r.cmd === c.CMD.DISPLAY && r.payload.length), []);
    assert.deepEqual([u.unit.state.unit.timeout, u.unit.state.unit.brightness], [30, 10]);
  } finally { await u.done(); }
});

test('a store command the unit does not acknowledge is reported as a warning until a later one succeeds', async () => {
  const t = await setup({}, { linkTimeoutMs: 40 });
  try {
    await t.dev.open();
    await t.dev.refresh();
    assert.deepEqual(t.dev.warnings(), []);
    // refused by channel 2
    t.unit.intercept = (req) => (req.cmd === c.CMD.SAVE && req.dst === 1 ? [8] : undefined);
    await t.dev.set({ propertyId: 'remoteLock', value: true });
    await t.dev.flush();
    assert.deepEqual(t.dev.warnings().map((w) => [w.id, w.severity]), [['settings-not-stored', 'warning']]);
    // never answered: sent three times, and the unit's other address is not tried after that
    t.unit.intercept = (req) => (req.cmd === c.CMD.SAVE ? 'drop' : undefined);
    const from = t.unit.log.length;
    await t.dev.set({ propertyId: 'remoteLock', value: false });
    await t.dev.flush();
    assert.deepEqual(t.unit.log.slice(from).filter((r) => r.cmd === c.CMD.SAVE).map((r) => r.dst), [0, 0, 0]);
    assert.equal(t.dev.warnings().length, 1);
    // a later store that is acknowledged clears it
    t.unit.intercept = null;
    await t.dev.set({ propertyId: 'remoteLock', value: true });
    await t.dev.flush();
    assert.deepEqual(t.dev.warnings(), []);
  } finally { await t.done(); }
});

test('replies that are not what the unit sends are left unread; the frequency range is given only once it is known', async () => {
  const fresh = new MpaDevice({ link: { host: '192.0.2.9', netv2: async () => { throw new Error('no answer'); } }, model, report: () => {} });
  const f0 = fresh.properties().find((p) => p.id === 'frequency').value;
  assert.equal('min' in f0 || 'max' in f0, false, 'no range before the unit has given one');

  const t = await setup();
  t.unit.intercept = (req) => {
    if (req.cmd === c.CMD.ANTENNA_MATRIX) return [0, Buffer.from([1, 1])]; // another sub-command's reply
    if (req.cmd === c.CMD.NAME && !req.payload.length && req.dst === 1) return [0, Buffer.from('SHORT')];
    return undefined;
  };
  try {
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').rfOutputsCombined, null);
    assert.equal(t.last('channelName').channels[2], null);
    const f = t.dev.properties().find((p) => p.id === 'frequency').value;
    assert.deepEqual([f.min, f.max], [470, 790]);
  } finally { await t.done(); }
});
