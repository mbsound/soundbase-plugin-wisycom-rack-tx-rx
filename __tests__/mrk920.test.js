// MRK920 rack receiver against a fake unit.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { Mrk920Device, MrkOldLink, MODELS, identifyMrkOld, codec } from '../driver/mrkold/index.js';
import { startMrk920Fake } from '../driver/fake/mrk920-fake.js';
import { startSimulators } from '../driver/fake/simulate.js';
import { layoutFor } from '../driver/layouts.js';

const C = codec.CMD;

async function open(fakeOpts, { password } = {}) {
  const fake = await startMrk920Fake(fakeOpts);
  const link = new MrkOldLink({ host: '127.0.0.1', port: fake.port, timeoutMs: 200, tries: 1 });
  await link.connect();
  const states = [];
  const report = (key, value) => states.push({ key, value });
  const dev = new Mrk920Device({ link, model: MODELS[0], report, password });
  dev.readBackDelayMs = 0;
  dev.openTimeoutMs = 200;
  const last = (key) => states.filter((s) => s.key === key).at(-1)?.value;
  return { fake, link, dev, states, last, close: async () => { link.close(); await fake.close(); } };
}

/** Feeds bytes to a fresh decoder and returns the frames it produced. */
function frames(...chunks) {
  const out = [];
  const d = new codec.Decoder((m) => out.push(m));
  for (const c of chunks) d.push(Buffer.from(c));
  return out;
}

// ------------------------------------------------------------------ framing

test('requests are [address, command, payload, EOT]', () => {
  assert.deepEqual([...codec.buildRequest(0x31, C.NAME, null)], [0x31, 0x4e, 0x04]);
  assert.deepEqual([...codec.buildRequest(0x30, C.RFBAND_WR, Buffer.from('17'))], [0x30, 0xd2, 0x31, 0x37, 0x04]);
});

test('decoder: ASCII reply, bare ACK / NACK, noise between frames is skipped', () => {
  const f = frames([0xff, 0x00], [0x31, 0x46], Buffer.from('0606125'), [0x04, 0x06, 0x15]);
  assert.equal(f.length, 3);
  assert.deepEqual({ ...f[0], payload: f[0].payload.toString() }, { address: 0x31, cmd: 0x46, payload: '0606125', status: 4, bare: false });
  assert.equal(f[1].bare, true);
  assert.equal(f[1].status, 0x06);
  assert.equal(f[2].status, 0x15);
});

test('decoder: a reply split across TCP chunks, and a write echoed with ACK', () => {
  const f = frames([0x32], [0x53, 0x30], [0x04, 0x32, 0xd1, 0x06]);
  assert.equal(f.length, 2);
  assert.deepEqual([...f[0].payload], [0x30]);
  assert.equal(f[1].cmd, 0xd1);
  assert.equal(f[1].status, 0x06);
  assert.equal(f[1].payload.length, 0);
});

test('decoder: READ carries binary bytes and ends only on EOT as its 7th data byte', () => {
  // binary live data containing 0x04 / 0x06 / 0x15 must not end the frame early
  const f = frames([0x31, 0x3f, 0x04, 0x06, 0x15, 0x0b, 0xa0, 0x30, 0x04]);
  assert.equal(f.length, 1);
  assert.deepEqual([...f[0].payload], [0x04, 0x06, 0x15, 0x0b, 0xa0, 0x30]);
});

test('decoder: autostatus (RUN) frames end on EOT after 2 + 7n data bytes', () => {
  const body = [0x00, 0x31, 0x04, 0x10, 0x20, 0x03, 0x80, 0x30, 0x33, 0x40, 0x40, 0x10, 0x00, 0x00, 0x30];
  const f = frames([0x30, 0x40, ...body, 0x04]);
  assert.equal(f.length, 1);
  assert.equal(f[0].cmd, C.RUN);
  assert.equal(f[0].payload.length, 15);
  // with no receiver streaming: the concentrator status alone
  assert.equal(frames([0x30, 0x40, 0x00, 0x04]).length, 1);
});

test('which commands return data: reads do, writes, OPEN and the autostatus setting do not', () => {
  for (const c of [C.READ, C.STATUS, C.ID, C.NAME, C.FREQ, C.CONFIG, C.TONE]) assert.equal(codec.hasDataReply(c), true);
  for (const c of [C.NAME_WR, C.FREQ_WR, C.SQUELCH_WR, C.REMOTE_WR, C.LOCAL_WR, C.OPEN, C.RUN, C.CLOSE]) assert.equal(codec.hasDataReply(c), false);
});

test('decoder: frames longer than 64 bytes are dropped', () => {
  const f = frames([0x31, 0x4e, ...Array(70).fill(0x41), 0x04, 0x31, 0x53, 0x30, 0x04]);
  assert.equal(f.length, 1);
  assert.equal(f[0].cmd, 0x53);
});

// ------------------------------------------------------------------ decoders

test('frequency: 7 ASCII digits in kHz', () => {
  assert.equal(codec.decodeFreq(Buffer.from('0614250')), 614_250_000);
  assert.equal(codec.encodeFreq(614_250_000).toString(), '0614250');
  assert.equal(codec.encodeFreq(470_000_000).toString(), '0470000');
});

test('names: 8 chars space-padded plus the keep flag', () => {
  assert.equal(codec.encodeName('Lead vox').toString(), 'Lead vox1');
  assert.equal(codec.encodeName('ab').toString(), 'ab      1');
  assert.equal(codec.encodeName('much too long').toString(), 'much too1');
  assert.equal(codec.decodeName(Buffer.from('VOX 1   ')), 'VOX 1');
});

test('range, step, channel counts, squelch, temperature', () => {
  assert.deepEqual(codec.decodeRange(Buffer.from('470-622')), { minMHz: 470, maxMHz: 622 });
  assert.equal(codec.decodeStep(Buffer.from('025000')), 25000);
  assert.deepEqual(codec.decodeNch(Buffer.from('16;16;16')), { groupsFactory: 16, groupsUser: 16, channels: 16 });
  assert.equal(codec.decodeSquelch(Buffer.from('07')), 7);
  assert.equal(codec.encodeSquelch(7).toString(), '071');
  assert.equal(codec.SQUELCH_TAB[7], '3.5');
  assert.equal(codec.SQUELCH_TAB.length, 61);
  assert.equal(codec.decodeTemp(Buffer.from('0345')), 34.5);
});

test('channel memory: G / U, group and channel', () => {
  const c = codec.decodeSelCh(Buffer.from('U0310'));
  assert.deepEqual(c, { type: 'user', group: 3, channel: 10 });
  assert.equal(codec.selChText(c), 'U 03 Ch A');
  assert.equal(codec.encodeSelCh('factory', 1, 2).toString(), 'G0102');
  assert.equal(codec.selChText(codec.decodeSelCh(Buffer.from('G0105'))), 'G 01 Ch 5');
});

test('channel memory: a group type other than G or U is not known, and is not shown as either', () => {
  const c = codec.decodeSelCh(Buffer.from('X0105'));
  assert.deepEqual(c, { type: null, group: 1, channel: 5 });
  assert.equal(codec.selChText(c), '01 Ch 5');
});

test('receiver status bits', () => {
  assert.deepEqual(codec.decodeRxStatus(Buffer.from([0x33])), {
    remote: true, outOfBand: true, pllLocked: true, scanRunning: false, dataModified: false, error: false,
  });
  assert.equal(codec.decodeRxStatus(Buffer.from([0x80])).error, true);
  assert.equal(codec.decodeRxStatus(Buffer.from([0x80])).scanRunning, true);
});

test('tone, display, NR, tone squelch configuration', () => {
  assert.equal(codec.decodeTone(Buffer.from('3')), 2);
  assert.equal(codec.decodeTone(Buffer.from('1')), 1);
  assert.equal(codec.decodeTone(Buffer.from('0')), 0);
  assert.equal(codec.decodeTone(Buffer.from('2')), null); // not a reported state: the last value stands
  assert.equal(codec.encodeTone(2).toString(), '2');
  assert.equal(codec.decodeDisp(Buffer.from('3')), 2);
  assert.equal(codec.encodeDisp(0).toString(), '1');
  assert.equal(codec.decodeNrSys(Buffer.from('200000000')), 2);
  const aoc = codec.decodeAoc(Buffer.from('210302'));
  assert.deepEqual(aoc, { tsq: 2, comTsqOff: true, comTsqOn: false, lineAdv: 3, comAdv: 0, gpiAdv: 2 });
  assert.equal(codec.encodeAoc(aoc).toString(), '210302');
});

test('concentrator: status, config, band, bias, supplies, error, ID', () => {
  const st = codec.decodeConcStatus(Buffer.from([0x28]));
  assert.deepEqual(st, { passwordRequired: true, powerSupply1Ok: true, powerSupply2Ok: false, rfModified: false, error: false });
  const cfg = codec.decodeConfig(Buffer.concat([Buffer.from([0]), Buffer.from('11001000' + '2F' + '3A' + '0000' + '10')]));
  assert.deepEqual(cfg.rxPresent, [true, true, false, false, true, false, false, false]);
  assert.deepEqual(cfg.audioPeripherals, ['ASM920', 'Not present']);
  assert.equal(cfg.rfModuleText, '37-55 (598 - 750 MHz) splitter DC');
  assert.equal(cfg.powerSupply1Present, true);
  assert.equal(cfg.powerSupply2Present, false);
  assert.deepEqual(codec.RF_BANDS.get(16), { minMHz: 466, maxMHz: 506, descr: '21-24 (470 - 502 MHz)' });
  assert.deepEqual(codec.bandsFor(3, 17), [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31]);
  assert.deepEqual(codec.bandsFor(0, 17), [17]);
  assert.equal(codec.encodeRfBand(17).toString(), '17');
  const ab = codec.decodeAbias(Buffer.from('11110110'));
  assert.equal(ab.a.state, 'on');
  assert.equal(ab.b.commandOn, true);
  assert.equal(ab.b.state, 'open circuit');
  assert.deepEqual(codec.decodePss(Buffer.from('05.05;12.10;-12.05;05.01;12.02;-11.98')),
    { ps1: { v5: 5.05, v12: 12.1, vm12: -12.05 }, ps2: { v5: 5.01, v12: 12.02, vm12: -11.98 } });
  assert.deepEqual(codec.decodeError(Buffer.from('63')), { code: 63, text: "Rx 3 doesn't respond" });
  assert.equal(codec.decodeError(Buffer.from('70')).text, 'PS1: supply 5,12 Vcc not correct (over ± 10%)');
  assert.equal(codec.decodeError(Buffer.from('75')).text, 'PS2: supply 5,12 Vcc not correct (over ± 10%)');
  assert.equal(codec.decodeError(Buffer.from('72')).text, 'PS1: supply -13 Vcc not correct (over ± 10%)');
  assert.equal(codec.decodeError(Buffer.from('76')).text, 'PS2: supply 13 Vcc not correct (over ± 10%)');
  assert.equal(codec.decodeError(Buffer.from('73')).text, 'Unknown');
  assert.equal(codec.decodeError(Buffer.from('94')).text, 'Low current on booster: antenna A4');
  const id = codec.decodeId(Buffer.from('MRK920 EM011.23A'));
  assert.equal(id.name, 'MRK920');
  assert.equal(id.version, '1.2.3.A');
  assert.equal(id.band, 'M');
  assert.equal(id.region, 'E');
  // an ID is ten bytes at least; the version needs all sixteen
  assert.equal(codec.decodeId(Buffer.from('MRK920 ')), null);
  assert.equal(codec.decodeId(Buffer.from('MRK920 EM')), null);
  assert.deepEqual(codec.decodeId(Buffer.from('MRK920 EM0')), { name: 'MRK920', option: 0x45, band: 'M', version: null, region: 'E' });
  assert.equal(codec.decodeId(null), null);
});

test('live data: RF 0..80, deviation scaled by NR system, battery, LEDs', () => {
  const p = Buffer.from([255, 128, 100, 0x1b, 0xbc]);
  const r = codec.decodeRun(p, 0, 0);
  assert.equal(r.rfA, 80);
  assert.equal(r.rfB, 40);
  assert.equal(r.devKHz, 60);
  assert.equal(codec.decodeRun(p, 0, 2).devKHz, 108);
  assert.equal(r.batteryValid, true);
  assert.equal(r.batteryLevel, 5);
  assert.equal(r.rfALed, true);
  assert.equal(r.lineLed, true);
  assert.equal(r.rfBLed, false);
});

test('meters: RF as the unit gives it, deviation in kHz, over-deviation from 150 kHz, and all seven lights', () => {
  const m = codec.toMeters(codec.decodeRun(Buffer.from([255, 128, 100, 0x1b, 0xbc]), 0, 0));
  assert.deepEqual(m, {
    rfA: 80, rfB: 40, deviationKHz: 60, overDeviation: false,
    antA: true, antB: false, line: true, com: true, tsq: true, det: true, gpi: true,
  });
  // no figure in another unit and no logarithmic level is made from them
  for (const k of ['rf1', 'rf2', 'af', 'afPeak', 'pllLocked']) assert.equal(k in m, false, k);
  const quiet = codec.toMeters(codec.decodeRun(Buffer.from([0, 0, 0, 0, 0x40]), 0, 0));
  assert.deepEqual(quiet, {
    rfA: 0, rfB: 0, deviationKHz: 0, overDeviation: false,
    antA: false, antB: true, line: false, com: false, tsq: false, det: false, gpi: false,
  });
  assert.equal(codec.toMeters(codec.decodeRun(Buffer.from([0, 0, 249, 0, 0]), 0, 0)).overDeviation, false); // 149.4 kHz
  assert.equal(codec.toMeters(codec.decodeRun(Buffer.from([0, 0, 250, 0, 0]), 0, 0)).overDeviation, true); // 150 kHz
  assert.equal(codec.toMeters(codec.decodeRun(Buffer.from([0, 0, 139, 0, 0]), 0, 2)).deviationKHz, 150.1);
  assert.equal(codec.RF_FULL_SCALE, 70);
  assert.equal(codec.DEVIATION_FULL_SCALE_KHZ, 125);
});

// ------------------------------------------------------------------ link

test('link: NACK rejects with .status 0x15; a missing module times out', async () => {
  const fake = await startMrk920Fake({ present: [1] });
  const link = new MrkOldLink({ host: '127.0.0.1', port: fake.port, timeoutMs: 150, tries: 2 });
  await link.connect();
  try {
    fake.nack.add(C.SQUELCH);
    await assert.rejects(link.request(0x31, C.SQUELCH), (e) => e.status === 0x15);
    await assert.rejects(link.request(0x35, C.NAME), /did not answer/);
    assert.equal(fake.log.filter((l) => l.address === 0x35).length, 2); // retried once
    const r = await link.request(0x31, C.NAME);
    assert.equal(r.payload.toString().trim(), 'RX 1');
    assert.equal(await identifyMrkOld(link).then((x) => x.name), 'MRK920');
  } finally {
    link.close();
    await fake.close();
  }
});

/** A one-connection server that answers each request with whatever `answer(request)` returns (a list of [delayMs, bytes]). */
async function rawServer(answer) {
  const seen = [];
  const socks = new Set();
  const server = net.createServer((sock) => {
    socks.add(sock);
    sock.on('error', () => {});
    let cur = [];
    sock.on('data', (d) => {
      for (const b of d) {
        cur.push(b);
        if (b !== 0x04) continue;
        const req = cur;
        cur = [];
        seen.push(req);
        for (const [ms, bytes] of answer(req)) setTimeout(() => !sock.destroyed && sock.write(Buffer.from(bytes)), ms);
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, close: () => new Promise((r) => { for (const s of socks) s.destroy(); server.close(r); }) };
}

test('link: a stray ACK byte does not complete a read; a bare NACK refuses one at once; both answer a write', async () => {
  const srv = await rawServer((req) => {
    if (req[1] === C.NAME) return [[0, [0x06]], [40, [0x31, C.NAME, ...Buffer.from('Vocal   '), 0x04]]];
    if (req[1] === C.TEMP) return [[0, [0x06]]]; // nothing but a stray acknowledgement
    if (req[1] === C.STATUS) return [[0, [0x15]]];
    if (req[1] === C.SQUELCH_WR) return [[0, [0x06]]];
    if (req[1] === C.TONE_WR) return [[0, [0x15]]];
    return [];
  });
  const link = new MrkOldLink({ host: '127.0.0.1', port: srv.port, timeoutMs: 150, tries: 3 });
  await link.connect();
  const stray = [];
  link.on('unsolicited', (m) => stray.push(m.status));
  try {
    const r = await link.request(0x31, C.NAME);
    assert.equal(r.payload.toString(), 'Vocal   ');
    assert.deepEqual(stray, [0x06]);
    await assert.rejects(link.request(0x31, C.TEMP, null, { tries: 1 }), /did not answer/); // the ACK was not its answer
    // refused: one send, and no wait for the timeout or the other sends
    const sent = srv.seen.length;
    const t0 = Date.now();
    await assert.rejects(link.request(0x31, C.STATUS), (e) => e.status === 0x15);
    assert.ok(Date.now() - t0 < 120, `refused after ${Date.now() - t0} ms`);
    assert.equal(srv.seen.length - sent, 1);
    assert.equal((await link.request(0x31, C.SQUELCH_WR, Buffer.from('101'))).status, 0x06);
    await assert.rejects(link.request(0x31, C.TONE_WR, Buffer.from('1')), (e) => e.status === 0x15);
  } finally {
    link.close();
    await srv.close();
  }
});

test('link: three sends a second apart unless told otherwise', () => {
  const link = new MrkOldLink({ host: '127.0.0.1' });
  assert.equal(link.tries, 3);
  assert.equal(link.timeoutMs, 1000);
});

// ------------------------------------------------------------------ device

test('open sequence: STATUS, autostatus off, then the ID and the reads', async () => {
  const t = await open({ present: [1] });
  try {
    await t.dev.refresh();
    const cmds = t.fake.log.filter((l) => l.address === 0x30).map((l) => l.cmd);
    assert.deepEqual(cmds.slice(0, 3), [C.STATUS, C.RUN, C.ID]);
    assert.equal(cmds.includes(C.OPEN), false); // no password asked for: OPEN is not sent
    assert.equal(t.fake.log.some((l) => l.cmd === C.STEP), false);
  } finally {
    await t.close();
  }
  // every form of answer to the autostatus setting
  for (const runReply of ['frame', 'none']) {
    const u = await open({ present: [1] });
    u.fake.runReply = runReply;
    u.dev.openTimeoutMs = 60;
    try {
      await u.dev.refresh();
      assert.equal(u.dev.identity().model, 'MRK920');
      assert.equal(u.last('channelName').channels[1], 'RX 1');
      // an answer is waited for once; a unit that gives none is asked three times and then carried on with
      assert.equal(u.fake.log.filter((l) => l.cmd === C.RUN).length, runReply === 'none' ? 3 : 1);
    } finally {
      await u.close();
    }
  }
});

test('open sequence: each command is sent up to three times, a second apart', async () => {
  const fresh = await open({ present: [1] });
  const dev = new Mrk920Device({ link: fresh.link, model: MODELS[0], report: () => {} });
  assert.deepEqual([dev.openTries, dev.openTimeoutMs], [3, 1000]);
  await fresh.close();
  // two lost answers to STATUS and to ID do not fail the open
  const t = await open({ present: [1], conc: { passwordRequired: true } });
  t.dev.openTimeoutMs = 60;
  t.fake.ignore.set(C.STATUS, 2);
  t.fake.ignore.set(C.OPEN, 2);
  try {
    await t.dev.refresh();
    assert.equal(t.fake.opened, true);
    assert.equal(t.dev.passwordRefused, false);
    assert.equal(t.last('channelName').channels[1], 'RX 1');
    const first = t.fake.log.slice(0, 7).map((l) => l.cmd);
    assert.deepEqual(first, [C.STATUS, C.STATUS, C.STATUS, C.RUN, C.OPEN, C.OPEN, C.OPEN]);
  } finally {
    await t.close();
  }
  // a third lost answer does
  const u = await open({ present: [1] });
  u.dev.openTimeoutMs = 40;
  u.fake.ignore.set(C.STATUS, 3);
  try {
    await assert.rejects(u.dev.refresh(), /does not answer as an MRK920/);
    assert.equal(u.fake.log.filter((l) => l.cmd === C.STATUS).length, 3);
  } finally {
    await u.close();
  }
});

test('open sequence: a late acknowledgement of autostatus off is not taken for the answer to OPEN', async () => {
  const t = await open({ present: [1], conc: { passwordRequired: true, password: 'changed1' } });
  t.fake.runReplyDelayMs = 170;
  t.dev.openTimeoutMs = 400;
  try {
    await t.dev.refresh();
    // OPEN went out only after the acknowledgement had arrived, and its own answer (a refusal) decided
    const at = t.fake.log.findIndex((l) => l.cmd === C.OPEN);
    assert.deepEqual(t.fake.log.slice(0, at).map((l) => l.cmd), [C.STATUS, C.RUN]);
    assert.equal(t.fake.opened, false);
    assert.equal(t.dev.passwordRefused, true);
  } finally {
    await t.close();
  }
});

test('refresh: names, frequencies, settings for fitted modules; absent slots marked', async () => {
  const t = await open({ present: [1, 2, 5], rx: { 5: { name: 'Lead', freqKHz: 520125, squelch: 20, nr: 1 } } });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.channelCount, 8);
    const names = t.last('channelName').channels;
    assert.equal(names[1], 'RX 1');
    assert.equal(names[5], 'Lead');
    assert.equal(names[3], null);
    assert.equal(Object.keys(names).length, 8);
    assert.equal(t.last('frequency').channels[5], 520.125);
    assert.equal(t.last('frequency').channels[4], null);
    const s = t.last('x.wisycom-rack-tx-rx.settings').channels;
    assert.equal(s[1].present, true);
    assert.equal(s[3].present, false);
    assert.equal(s[3].squelch, null);
    assert.equal(s[5].squelch, '10');
    assert.equal(s[5].noiseReduction, 'NR');
    assert.equal(s[1].tuningRange, '470–622 MHz');
    assert.equal(s[1].channelMemory, 'G 01 Ch 1');
    assert.equal(s[1].toneSquelch, 'ON');
    assert.equal(s[1].comWithToneSquelchOff, true);
    assert.equal(s[1].display, 'Frequency');
    assert.equal(s[1].temperature, 34.5);
    assert.equal(s[1].pllLocked, true);
    assert.equal(s[1].firmware, '2.0.5.B');
    const u = t.last('x.wisycom-rack-tx-rx.unit');
    assert.equal(u.unitName, 'MRK-A');
    assert.equal(u.rfBand, '22-25 (478 - 510 MHz)');
    assert.equal(u.antennaABias, true);
    assert.equal(u.antennaBBias, false);
    assert.equal(u.antennaAStatus, 'on');
    assert.equal(u.powerSupply1, 'ok');
    assert.equal(u.powerSupply1Voltages, '5.05 / 12.1 / -12.05 V');
    assert.equal(u.receiverModules, '1, 2, 5');
    assert.equal(u.rfModule, '21-39 (470 - 622 MHz)');
    assert.equal(u.audioModule1, 'ASM920');
    assert.equal(u.audioModule2, 'ADM920');
    assert.equal(u.firmware, '1.2.3.A');
    assert.equal(u.unitError, 'none');
    assert.deepEqual(t.dev.identity(), { model: 'MRK920', firmware: '1.2.3.A' });
    // autostatus was switched off for every receiver, and empty slots were never asked
    assert.equal(t.fake.autostatus, '00000000');
    assert.equal(t.fake.log.filter((l) => l.address === 0x33).length, 0);
  } finally {
    await t.close();
  }
});

test('properties: frequency limits are the module range (the RF band is applied when writing); band options follow the RF module', async () => {
  const t = await open({ present: [1] });
  try {
    t.fake.rx(1).stepHz = 5000; // whatever the module reports, tuning is on the 25 kHz grid
    await t.dev.refresh();
    const props = t.dev.properties();
    const f = props.find((p) => p.id === 'frequency');
    // the module tunes 470..622 MHz; band 17 (474..514 MHz) is not in the limits, since the band can be changed
    // while the device is open and the limits are handed over only once
    assert.deepEqual(f.value, { type: 'number', min: 470, max: 622, step: 0.025, unit: 'MHz' });
    const band = props.find((p) => p.id === 'rfBand');
    assert.equal(band.access, 'readWrite');
    assert.equal(band.value.options.length, 16);
    const squelch = props.find((p) => p.id === 'squelch');
    assert.ok(squelch.value.options.includes('1000'));
    assert.equal(squelch.label, 'Squelch'); // no unit is claimed for the squelch steps
    assert.ok(t.dev.propertyGroups().length > 0);
  } finally {
    await t.close();
  }
});

test('frequency: no limits are given, and nothing is tuned, while the tuning range has not been read', async () => {
  const t = await open({ present: [1] });
  try {
    t.fake.nack.add(C.RANGE);
    await t.dev.refresh();
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'frequency').value, { type: 'number', step: 0.025, unit: 'MHz' });
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].tuningRange, null);
    const before = t.fake.log.length;
    await assert.rejects(t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 500 }), (e) => e.status === 400 && /tuning range has not been read/.test(e.message));
    assert.equal(t.fake.log.slice(before).some((l) => l.cmd === C.FREQ_WR), false);
    assert.equal(t.fake.rx(1).freqKHz, 606000);
    // once the range is read the write goes through
    t.fake.nack.clear();
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 500 });
    assert.equal(t.fake.rx(1).freqKHz, 500000);
  } finally {
    await t.close();
  }
});

const opens = (t) => t.fake.log.filter((l) => l.cmd === C.OPEN).map((l) => l.payload.toString());

test('password: the factory password is sent when none is set, after autostatus off', async () => {
  const t = await open({ present: [1], conc: { passwordRequired: true } });
  try {
    await t.dev.refresh();
    assert.deepEqual(opens(t), [codec.DEFAULT_PASSWORD]);
    assert.equal(t.fake.opened, true);
    const cmds = t.fake.log.filter((l) => l.address === 0x30).map((l) => l.cmd);
    assert.deepEqual(cmds.slice(0, 5), [C.STATUS, C.RUN, C.OPEN, C.STATUS, C.ID]);
  } finally {
    await t.close();
  }
});

test('password: a configured password is tried first, then the factory one', async () => {
  const t = await open({ present: [1], conc: { passwordRequired: true, password: 'test pw' } }, { password: 'test pw' });
  try {
    await t.dev.refresh();
    assert.deepEqual(opens(t), ['test pw']);
    assert.equal(t.fake.opened, true);
  } finally {
    await t.close();
  }
  const u = await open({ present: [1], conc: { passwordRequired: true } }, { password: 'old guess' });
  try {
    await u.dev.refresh();
    assert.deepEqual(opens(u), ['old guess', codec.DEFAULT_PASSWORD]);
    assert.equal(u.fake.opened, true);
  } finally {
    await u.close();
  }
});

test('password: an acknowledged OPEN is accepted whether or not the status bit clears, and with either form of acknowledgement', async () => {
  for (const passwordBitClears of [true, false]) {
    for (const writeReply of ['full', 'bare']) {
      const t = await open({ present: [1], conc: { passwordRequired: true, passwordBitClears } });
      t.fake.writeReply = writeReply;
      try {
        await t.dev.refresh();
        assert.deepEqual(opens(t), [codec.DEFAULT_PASSWORD]);
        assert.equal(t.last('channelName').channels[1], 'RX 1');
        // a bit that stays set is not taken as a request to open again
        await t.dev.refresh();
        assert.equal(opens(t).length, 1);
      } finally {
        await t.close();
      }
    }
  }
});

test('password: refused with NACK (either form): a warning is kept and the reads go ahead', async () => {
  for (const writeReply of ['full', 'bare']) {
    const t = await open({ present: [1], conc: { passwordRequired: true, password: 'changed1' } });
    t.fake.writeReply = writeReply;
    try {
      await t.dev.refresh();
      assert.deepEqual(opens(t), [codec.DEFAULT_PASSWORD]);
      assert.equal(t.dev.passwordRefused, true);
      assert.equal(t.dev.warnings.length, 1);
      assert.equal(t.dev.warnings[0].severity, 'warning');
      assert.match(t.dev.warnings[0].message, /changed password.*Unit password/);
      // what the unit still answers is read and shown
      assert.equal(t.last('channelName').channels[1], 'RX 1');
      const u = t.last('x.wisycom-rack-tx-rx.unit');
      assert.equal(u.unitName, 'MRK-A');
      assert.equal(u.alarm, 'Command not acknowledged. (6F)');
      // OPEN is not sent again on every refresh
      await t.dev.refresh();
      assert.equal(opens(t).length, 1);
    } finally {
      await t.close();
    }
    const u = await open({ present: [1], conc: { passwordRequired: true, password: 'changed1' } }, { password: 'wrong' });
    u.fake.writeReply = writeReply;
    try {
      await u.dev.refresh();
      assert.deepEqual(opens(u), ['wrong', codec.DEFAULT_PASSWORD]);
      assert.match(u.dev.warnings[0].message, /refused the password.*Unit password/);
    } finally {
      await u.close();
    }
  }
});

test('password: accepted leaves no warning and no alarm', async () => {
  const t = await open({ present: [1], conc: { passwordRequired: true } });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.passwordRefused, false);
    assert.deepEqual(t.dev.warnings, []);
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').alarm, null);
  } finally {
    await t.close();
  }
});

test('password: refused, and nothing read afterwards: the open fails and names the password', async () => {
  const t = await open({ present: [1], conc: { passwordRequired: true, password: 'changed1' } });
  for (const cmd of [C.CONFIG, C.ABIAS, C.PSS, C.RFBAND]) t.fake.nack.add(cmd);
  try {
    await assert.rejects(t.dev.refresh(), /changed password.*Unit password/);
    assert.equal(t.states.some((s) => s.key === 'channelName'), false);
  } finally {
    await t.close();
  }
});

test('password: a unit that asks again later is opened again on the next refresh', async () => {
  const t = await open({ present: [1], conc: { passwordRequired: true } });
  try {
    await t.dev.refresh();
    await t.dev.refresh();
    assert.equal(opens(t).length, 1);
    t.fake.restart();
    t.fake.autostatus = null;
    await t.dev.refresh();
    assert.equal(opens(t).length, 2);
    assert.equal(t.fake.autostatus, '00000000');
    assert.equal(t.fake.opened, true);
  } finally {
    await t.close();
  }
  // a unit that had no password when opened and has one set afterwards
  const u = await open({ present: [1] });
  try {
    await u.dev.refresh();
    u.fake.conc.passwordRequired = true;
    await u.dev.refresh();
    assert.deepEqual(opens(u), [codec.DEFAULT_PASSWORD]);
  } finally {
    await u.close();
  }
});

test('errors: codes 0 and 5 of the unit and 5 of a module are not shown', async () => {
  const t = await open({ present: [1, 2], conc: { error: 5 }, rx: { 1: { error: 5 }, 2: { error: 1 } } });
  try {
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').unitError, 'none');
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].error, 'none');
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[2].error, 'Error in E2PROM');
    t.fake.conc.error = 70;
    await t.dev.refresh();
    assert.match(t.last('x.wisycom-rack-tx-rx.unit').unitError, /^PS1/);
  } finally {
    await t.close();
  }
});

test('expander labels follow each module: region J modules get their own descriptor', async () => {
  const t = await open({ present: [1, 2, 4], rx: { 2: { region: 'J', nr: 1 }, 4: { nr: 2 } } });
  try {
    await t.dev.refresh();
    const nr = t.dev.properties().filter((p) => p.id === 'noiseReduction');
    assert.equal(nr.length, 2);
    assert.deepEqual(nr[0].value.options, ['ENR', 'NR', 'DEENF50']);
    assert.equal(nr[0].channelIndex, undefined);
    assert.deepEqual(nr[1].value.options, ['JNR', 'JNC', 'NONE']);
    assert.equal(nr[1].channelIndex, 2);
    const s = t.last('x.wisycom-rack-tx-rx.settings').channels;
    assert.equal(s[2].noiseReduction, 'JNC');
    assert.equal(s[4].noiseReduction, 'DEENF50');
    await t.dev.set({ propertyId: 'noiseReduction', channelIndex: 2, value: 'NONE' });
    assert.equal(t.fake.rx(2).nr, 2);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[2].noiseReduction, 'NONE');
  } finally {
    await t.close();
  }
});

test('pollStatus: meters, lights and battery per fitted module from READ', async () => {
  const t = await open({ present: [1, 3], rx: { 3: { nr: 2, run: { rfA: 0, rfB: 255, dev: 200, battery: { valid: false, level: 0 }, com: true, leds: 0x40 | 0x10 | 0x08 | 0x04 } } } });
  try {
    await t.dev.refresh();
    const s0 = t.last('x.wisycom-rack-tx-rx.settings').channels;
    assert.deepEqual([s0[1].card, s0[2].card, s0[3].card], ['rx', 'empty', 'rx']);
    assert.deepEqual([s0[2].pllAlarm, s0[2].batteryValid, s0[2].errorShown], [null, null, null]);
    assert.equal(await t.dev.pollStatus(), true);
    const m = t.last('meters');
    assert.deepEqual(Object.keys(m.channels), ['1', '3']);
    assert.deepEqual(m.channels[1], {
      rfA: Math.trunc((128 * 80) / 255), rfB: Math.trunc((64 * 80) / 255), deviationKHz: 30, overDeviation: false,
      antA: true, antB: false, line: true, com: false, tsq: false, det: false, gpi: false,
    });
    assert.deepEqual(m.channels[3], {
      rfA: 0, rfB: 80, deviationKHz: 216, overDeviation: true,
      antA: false, antB: true, line: false, com: true, tsq: true, det: true, gpi: true,
    });
    assert.deepEqual(t.last('battery').channels, { 1: { percent: 75 } });
    // the battery is shown only for the module that reports a valid one
    const s = t.states.filter((x) => x.key === 'x.wisycom-rack-tx-rx.settings').at(-1).value.channels;
    assert.equal(s[1].batteryValid, true);
    assert.equal(s[3]?.batteryValid, undefined); // unchanged (false since the refresh): not reported again
    assert.equal(s0[3].batteryValid, false);
    // the front-panel lock and the PLL change between refreshes
    t.fake.rx(1).remote = true;
    t.fake.rx(1).pllLocked = false;
    await t.dev.pollStatus();
    const c = t.last('x.wisycom-rack-tx-rx.settings').channels[1];
    assert.equal(c.panelLock, true);
    assert.equal(c.pllLocked, false);
    assert.equal(c.pllAlarm, true);
    t.fake.rx(1).pllLocked = true;
    t.fake.rx(1).run.battery.valid = false;
    await t.dev.pollStatus();
    assert.deepEqual(t.last('x.wisycom-rack-tx-rx.settings').channels[1], { pllAlarm: false, batteryValid: false, pllLocked: true });
    assert.deepEqual(t.last('battery').channels, {});
  } finally {
    await t.close();
  }
});

test('pollStatus: a receiver that raises its error flag is asked for the error at once, and it is dropped when the flag clears', async () => {
  const t = await open({ present: [1, 2] });
  try {
    await t.dev.refresh();
    await t.dev.pollStatus();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].errorShown, undefined);
    t.fake.rx(2).error = 1;
    const before = t.fake.log.length;
    await t.dev.pollStatus();
    assert.equal(t.fake.log.slice(before).filter((l) => l.cmd === C.ERROR && l.address === 0x32).length, 1);
    assert.deepEqual(t.last('x.wisycom-rack-tx-rx.settings').channels, { 2: { error: 'Error in E2PROM', errorShown: true } });
    // while the flag stays up it is not asked again on every poll
    const again = t.fake.log.length;
    await t.dev.pollStatus();
    assert.equal(t.fake.log.slice(again).some((l) => l.cmd === C.ERROR), false);
    t.fake.rx(2).error = 0;
    await t.dev.pollStatus();
    assert.deepEqual(t.last('x.wisycom-rack-tx-rx.settings').channels, { 2: { error: 'none', errorShown: false } });
  } finally {
    await t.close();
  }
});

test('unit: the voltages of a supply that is not fitted are blank; an unknown audio module is "-"', async () => {
  const t = await open({ present: [1], conc: { psPresent: [true, false], periph: ['2', '9'] } });
  try {
    await t.dev.refresh();
    const u = t.last('x.wisycom-rack-tx-rx.unit');
    assert.equal(u.powerSupply1Voltages, '5.05 / 12.1 / -12.05 V');
    assert.equal(u.powerSupply2, 'not fitted');
    assert.equal(u.powerSupply2Voltages, null);
    assert.equal(u.audioModule1, 'ASM920');
    assert.equal(u.audioModule2, '-');
  } finally {
    await t.close();
  }
});

test('writes: name and frequency are clamped, written and read back', async () => {
  const t = await open({ present: [1, 2] });
  try {
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'channelName', channelIndex: 2, value: 'Guitar long name' });
    assert.equal(t.fake.rx(2).name, 'Guitar l');
    assert.equal(t.last('channelName').channels[2], 'Guitar l');
    const w = t.fake.log.filter((l) => l.cmd === C.NAME_WR).at(-1);
    assert.equal(w.payload.toString(), 'Guitar l1');

    // band 17 = 474..514 MHz, module 470..622 MHz: 600 clamps to 514
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 600 });
    assert.equal(t.fake.rx(1).freqKHz, 514000);
    assert.equal(t.last('frequency').channels[1], 514);
    // snapped to the 25 kHz grid
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 480.0371 });
    assert.equal(t.fake.rx(1).freqKHz, 480025);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].channelMemory, 'U 00 Ch 0');
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 100 });
    assert.equal(t.fake.rx(1).freqKHz, 474000);
  } finally {
    await t.close();
  }
});

test('writes: channel settings, unit settings, bare acknowledgements', async () => {
  const t = await open({ present: [1] });
  try {
    await t.dev.refresh();
    t.fake.writeReply = 'bare';
    await t.dev.set({ propertyId: 'squelch', channelIndex: 1, value: '100' });
    assert.equal(t.fake.rx(1).squelch, 45);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].squelch, '100');
    await t.dev.set({ propertyId: 'squelch', channelIndex: 1, value: 99 }); // index clamps to 60
    assert.equal(t.fake.rx(1).squelch, 60);
    await t.dev.set({ propertyId: 'calibrationTone', channelIndex: 1, value: 'Line + Com' });
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].calibrationTone, 'Line + Com');
    await t.dev.set({ propertyId: 'noiseReduction', channelIndex: 1, value: 'DEENF50' });
    assert.equal(t.fake.rx(1).nr, 2);
    await t.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'PTT' });
    await t.dev.set({ propertyId: 'gpiInPttMode', channelIndex: 1, value: 'On with carrier' });
    assert.deepEqual(t.fake.rx(1).aoc, [2, true, false, 0, 0, 3]);
    await t.dev.set({ propertyId: 'display', channelIndex: 1, value: 'Name' });
    assert.equal(t.fake.rx(1).disp, 3);
    await t.dev.set({ propertyId: 'peakHold', channelIndex: 1, value: true });
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].peakHold, true);
    await t.dev.set({ propertyId: 'panelLock', channelIndex: 1, value: true });
    assert.equal(t.fake.rx(1).remote, true);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].panelLock, true);
    await t.dev.set({ propertyId: 'panelLock', channelIndex: 1, value: false });
    assert.equal(t.fake.rx(1).remote, false);

    await t.dev.set({ propertyId: 'unitName', value: 'Stage L' });
    assert.equal(t.last('x.wisycom-rack-tx-rx.unit').unitName, 'Stage L');
    await t.dev.set({ propertyId: 'antennaBBias', value: true });
    assert.deepEqual(t.fake.conc.abias, { a: true, b: true });
    await t.dev.set({ propertyId: 'rfBand', value: '29-32 (534 - 566 MHz)' });
    assert.equal(t.fake.conc.rfBand, 24);
    await t.dev.set({ propertyId: 'rfBand', value: 600 }); // nearest band centred on 600 MHz that fits the module
    assert.equal(t.fake.conc.rfBand, 30);
  } finally {
    await t.close();
  }
});

test('writes: absent module, unknown and read-only properties are refused with 400', async () => {
  const t = await open({ present: [1] });
  try {
    await t.dev.refresh();
    await assert.rejects(t.dev.set({ propertyId: 'channelName', channelIndex: 4, value: 'x' }), (e) => e.status === 400);
    await assert.rejects(t.dev.set({ propertyId: 'frequency', channelIndex: 9, value: 500 }), (e) => e.status === 400);
    await assert.rejects(t.dev.set({ propertyId: 'temperature', channelIndex: 1, value: 3 }), (e) => e.status === 400);
    await assert.rejects(t.dev.set({ propertyId: 'nope', value: 3 }), (e) => e.status === 400);
  } finally {
    await t.close();
  }
});

test('writes: tone squelch and antenna bias are refused until the unit has been read', async () => {
  const t = await open({ present: [1] });
  try {
    t.fake.nack.add(C.AOC);
    t.fake.nack.add(C.ABIAS);
    await t.dev.refresh();
    const before = t.fake.log.length;
    await assert.rejects(t.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'OFF' }), (e) => e.status === 400 && /not been read/.test(e.message));
    await assert.rejects(t.dev.set({ propertyId: 'comInPttMode', channelIndex: 1, value: 'Always on' }), (e) => e.status === 400);
    await assert.rejects(t.dev.set({ propertyId: 'antennaABias', value: false }), (e) => e.status === 400 && /not been read/.test(e.message));
    assert.equal(t.fake.log.slice(before).some((l) => l.cmd === C.AOC_WR || l.cmd === C.ABIAS_WR), false);
    assert.deepEqual(t.fake.conc.abias, { a: true, b: false });
    // once read, one antenna is changed and the other kept
    t.fake.nack.clear();
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'antennaABias', value: false });
    assert.deepEqual(t.fake.conc.abias, { a: false, b: false });
    await t.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'OFF' });
    assert.deepEqual(t.fake.rx(1).aoc, [0, true, false, 0, 0, 0]);
  } finally {
    await t.close();
  }
});

test('writes: a tone squelch field the unit reports with an unknown code is not replaced by a made-up one', async () => {
  const t = await open({ present: [1], rx: { 1: { aoc: [1, true, false, 7, 0, 0] } } });
  try {
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].lineInPttMode, null);
    const before = t.fake.log.length;
    await assert.rejects(t.dev.set({ propertyId: 'toneSquelch', channelIndex: 1, value: 'OFF' }), (e) => e.status === 400 && /nothing was written/.test(e.message));
    assert.equal(t.fake.log.slice(before).some((l) => l.cmd === C.AOC_WR), false);
    // setting that very field makes the block complete
    await t.dev.set({ propertyId: 'lineInPttMode', channelIndex: 1, value: 'Always on' });
    assert.deepEqual(t.fake.rx(1).aoc, [1, true, false, 1, 0, 0]);
  } finally {
    await t.close();
  }
});

test('writes: a value that is not one of the options is refused, not replaced', async () => {
  const t = await open({ present: [1] });
  try {
    await t.dev.refresh();
    const before = t.fake.log.length;
    for (const propertyId of ['squelch', 'calibrationTone', 'display', 'noiseReduction', 'toneSquelch', 'comInPttMode']) {
      await assert.rejects(t.dev.set({ propertyId, channelIndex: 1, value: 'no such option' }), (e) => e.status === 400, propertyId);
    }
    assert.equal(t.fake.log.slice(before).some((l) => (l.cmd & 0x80) !== 0), false);
  } finally {
    await t.close();
  }
});

test('writes: a NACK is read back and reported, then refused', async () => {
  const t = await open({ present: [1] });
  try {
    await t.dev.refresh();
    t.fake.nack.add(C.SQUELCH_WR);
    const before = t.states.length;
    await assert.rejects(t.dev.set({ propertyId: 'squelch', channelIndex: 1, value: '50' }), (e) => e.status === 400 && /refused/.test(e.message));
    assert.equal(t.fake.rx(1).squelch, 10);
    assert.ok(t.states.length > before);
    assert.equal(t.last('x.wisycom-rack-tx-rx.settings').channels[1].squelch, '5');
  } finally {
    await t.close();
  }
});

test('close: autostatus off; the link reports a lost connection', async () => {
  const t = await open({ present: [1] });
  await t.dev.refresh();
  t.fake.autostatus = null;
  await t.dev.close();
  assert.equal(t.fake.autostatus, '00000000');
  const lost = new Promise((resolve) => t.link.once('lost', resolve));
  await t.fake.close();
  await lost;
  t.link.close();
});

// ------------------------------------------------------------------ card

test('card: RF bars 0..70 and a linear deviation bar 0..125 kHz, with no unit; eight lights; the rest in the footer', () => {
  const nodes = layoutFor(MODELS[0]).channel;
  const S = 'x.wisycom-rack-tx-rx.settings';
  const meters = nodes.filter((n) => n.type === 'meter');
  assert.deepEqual(meters.map((n) => [n.bind, n.label, n.scale]), [
    ['meters.rfA', 'RFA', { min: 0, max: 70 }],
    ['meters.rfB', 'RFB', { min: 0, max: 70 }],
    ['meters.deviationKHz', 'Dev', { min: 0, max: 125 }],
  ]);
  const cells = nodes.filter((n) => n.type === 'indicator' && !n.region);
  assert.deepEqual(cells.map((n) => [n.bind, n.label, n.tone]), [
    ['meters.overDeviation', 'Over', 'destructive'],
    ['meters.antA', 'A', 'info'],
    ['meters.antB', 'B', 'info'],
    ['meters.line', 'LINE', 'success'],
    ['meters.com', 'COM', 'success'],
    ['meters.tsq', 'TSQ', 'success'],
    ['meters.det', 'DET', 'success'],
    ['meters.gpi', 'GPI', 'success'],
  ]);
  // meters and lights belong to a fitted module; an empty slot says so instead
  for (const n of [...meters, ...cells]) assert.deepEqual(n.visibleWhen, { bind: `${S}.card`, equals: 'rx' });
  assert.deepEqual(nodes.filter((n) => n.type === 'text' && !n.region), [{ type: 'text', text: 'No module', visibleWhen: { bind: `${S}.card`, equals: 'empty' } }]);
  // no PLL-locked light, audio level or mute, and no figure in dBm
  assert.equal(nodes.some((n) => /pllLocked|mute|meters\.af|rf1|rf2/.test(n.bind ?? '')), false);
  assert.equal(nodes.some((n) => 'unit' in n || n.scale?.unit !== undefined || n.format === 'dbm'), false);
  const footer = nodes.filter((n) => n.region === 'footer');
  assert.deepEqual(footer.map((n) => [n.type, n.bind ?? n.text, n.visibleWhen]), [
    ['battery', 'battery', { bind: `${S}.batteryValid`, equals: true }],
    ['text', 'Battery', { bind: `${S}.batteryValid`, equals: true }],
    ['value', `${S}.channelMemory`, { bind: `${S}.card`, equals: 'rx' }],
    ['indicator', `${S}.panelLock`, { bind: `${S}.panelLock`, equals: true }],
    ['indicator', `${S}.pllAlarm`, { bind: `${S}.pllAlarm`, equals: true }],
    ['value', `${S}.error`, { bind: `${S}.errorShown`, equals: true }],
  ]);
  assert.equal(footer.find((n) => n.bind === `${S}.pllAlarm`).tone, 'destructive');
});

test('simulated rack: eight modules with moving levels, one with an unlocked PLL, one over-deviating, one with an error', async () => {
  const sims = await startSimulators({ models: [MODELS[0]] });
  const link = new MrkOldLink({ host: '127.0.0.1', port: sims.get('mrk920').port, timeoutMs: 300, tries: 1 });
  await link.connect();
  const states = [];
  const dev = new Mrk920Device({ link, model: MODELS[0], report: (key, value) => states.push({ key, value }) });
  const merged = (key) => {
    const out = {};
    for (const s of states.filter((x) => x.key === key)) {
      for (const [ch, v] of Object.entries(s.value.channels)) out[ch] = v !== null && typeof v === 'object' ? { ...(out[ch] ?? {}), ...v } : v;
    }
    return out;
  };
  try {
    await dev.refresh();
    await dev.pollStatus();
    const first = merged('meters');
    assert.deepEqual(Object.keys(first), ['1', '2', '3', '4', '5', '6', '7', '8']);
    const s = merged('x.wisycom-rack-tx-rx.settings');
    for (let n = 1; n <= 8; n++) {
      assert.equal(s[n].card, 'rx');
      assert.equal(s[n].pllAlarm, n === 3, `PLL alarm ${n}`);
      assert.equal(first[n].overDeviation, n === 5, `over-deviation ${n}`);
      assert.equal(s[n].errorShown, n === 7, `error ${n}`);
      assert.equal(s[n].panelLock, n === 4, `lock ${n}`);
      assert.equal(s[n].batteryValid, n !== 2 && n !== 3, `battery ${n}`);
      assert.ok(first[n].rfA >= 0 && first[n].rfA <= 80 && first[n].deviationKHz >= 0);
    }
    assert.equal(s[7].error, 'Error in E2PROM');
    // every light is lit on at least one module and dark on another
    for (const k of ['antA', 'antB', 'line', 'com', 'tsq', 'det', 'gpi']) {
      const v = Object.values(first).map((m) => m[k]);
      assert.ok(v.includes(true) && v.includes(false), k);
    }
    // the levels move
    await new Promise((r) => setTimeout(r, 400));
    await dev.pollStatus();
    const later = merged('meters');
    assert.ok([1, 2, 4, 6, 7, 8].some((n) => later[n].rfA !== first[n].rfA || later[n].deviationKHz !== first[n].deviationKHz));
  } finally {
    link.close();
    await sims.stop();
  }
});

test('model entry', () => {
  assert.deepEqual(MODELS[0].traits, { isReceiver: true, isRackDevice: true, channelCount: 8 });
  assert.equal(MODELS[0].protocol, 'mrkold');
});

test('channel names are eight characters everywhere: the write, the setting, and the product SoundBase is told about', async () => {
  assert.equal(codec.NAME_SIZE, 8);
  assert.equal(MODELS[0].nameMaxLength, 8);
  // the write: nine bytes, eight of name padded with spaces, then the keep flag
  assert.deepEqual([...codec.encodeName('AB')], [0x41, 0x42, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x31]);
  assert.equal(codec.encodeName('ABCDEFGHIJKL').length, 9);
  const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
  const product = manifest.products.find((p) => p.model.id === 'mrk920');
  assert.equal(product.channelName.maxLength, 8, 'the host must not accept a name the unit would cut short');
  const t = await open({ present: [1] });
  try {
    await t.dev.refresh();
    const props = t.dev.properties();
    assert.equal(props.find((p) => p.id === 'channelName').value.maxLength, 8);
    assert.equal(props.find((p) => p.id === 'unitName').value.maxLength, 8);
  } finally {
    await t.close();
  }
});

test('the simulated unit takes the factory password from the driver, and holds no copy of its own', () => {
  const src = readFileSync(new URL('../driver/fake/mrk920-fake.js', import.meta.url), 'utf8');
  assert.match(src, /password: DEFAULT_PASSWORD,/);
  assert.ok(!src.includes(codec.DEFAULT_PASSWORD), 'the value is written in one place only');
  for (const file of ['../driver/mrkold/device.js', '../driver/mrkold/link.js', '../driver/mrkold/index.js', '../driver/fake/simulate.js', '../adapter.js']) {
    assert.ok(!readFileSync(new URL(file, import.meta.url), 'utf8').includes(codec.DEFAULT_PASSWORD), file);
  }
});

test('frequency: after the RF input band is changed, a write goes by the new band, not by the limits given at open', async () => {
  const t = await open({ present: [1] });
  try {
    await t.dev.refresh();
    const atOpen = t.dev.properties().find((p) => p.id === 'frequency').value;
    assert.deepEqual([atOpen.min, atOpen.max], [470, 622]);
    // band 17 is 474..514 MHz: 500 is inside it
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 500 });
    assert.equal(t.fake.rx(1).freqKHz, 500000);
    // the band is changed to 590..622 MHz (its edges 586 and 626, the module ends at 622)
    await t.dev.set({ propertyId: 'rfBand', value: '36-39 (590 - 622 MHz)' });
    assert.equal(t.fake.conc.rfBand, 31);
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'frequency').value, atOpen, 'the limits given at open still hold');
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 600 });
    assert.equal(t.fake.rx(1).freqKHz, 600000, 'a frequency of the new band is tuned');
    assert.equal(t.last('frequency').channels[1], 600);
    // a frequency of the old band is no longer tuned as asked: it is held to the present band, and reported so
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 500 });
    assert.equal(t.fake.rx(1).freqKHz, 586000);
    assert.equal(t.last('frequency').channels[1], 586);
    // the band changed at the unit itself is picked up by the next refresh
    t.fake.conc.rfBand = 17;
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'frequency', channelIndex: 1, value: 600 });
    assert.equal(t.fake.rx(1).freqKHz, 514000);
  } finally {
    await t.close();
  }
});

test('discovery closes the first probe before connecting to an MRK920', async (t) => {
  const { probeUnit } = await import('../driver/discover.js');
  const fake = await startMrk920Fake({ present: [1, 2] });
  const createConnection = net.createConnection;
  const sockets = [];
  const wasClosed = [];
  t.mock.method(net, 'createConnection', (...args) => {
    if (sockets.length) wasClosed.push(sockets.at(-1).closed);
    const socket = createConnection(...args);
    sockets.push(socket);
    return socket;
  });
  try {
    const found = await probeUnit('127.0.0.1', fake.port, { timeoutMs: 300 });
    assert.deepEqual(found.map((f) => [f.model.id, f.product]), [['mrk920', 'plugin:wisycom-rack-tx-rx/mrk920']]);
    assert.equal(sockets.length, 2);
    assert.deepEqual(wasClosed, [true]);
  } finally {
    await fake.close();
  }
});

test('the pool keeps MRK920 connections apart from standard ones on the same address', async () => {
  const { LinkPool, Link } = await import('../driver/link.js');
  const { MrkOldLink } = await import('../driver/mrkold/index.js');
  const pool = new LinkPool();
  const a = pool.acquire('192.0.2.7', 2101);
  const b = pool.acquire('192.0.2.7', 2101, { LinkClass: MrkOldLink });
  const c = pool.acquire('192.0.2.7', 2101, { LinkClass: MrkOldLink });
  assert.ok(a instanceof Link);
  assert.ok(b instanceof MrkOldLink);
  assert.equal(b, c);
  pool.release(a); pool.release(b); pool.release(c);
  assert.equal(pool.has('192.0.2.7', 2101), false);
});

// ------------------------------------------------------------------ ADDP (Digi module discovery)

function addpReply({ ip = [192, 0, 2, 40], mac = [0x00, 0x40, 0x9d, 0x01, 0x02, 0x03], name = 'MRK920' } = {}) {
  // field 4 is the product name, field 13 the module's firmware text, field 16 the text "1" when DHCP is on
  const fields = [
    [1, Buffer.from(mac)], [2, Buffer.from(ip)], [3, Buffer.from([255, 255, 255, 0])], [4, Buffer.from(name, 'latin1')],
    [11, Buffer.from([192, 0, 2, 1])], [13, Buffer.from('<Version 1>', 'latin1')], [16, Buffer.from('1', 'latin1')],
  ];
  const body = Buffer.concat(fields.map(([c, v]) => Buffer.concat([Buffer.from([c, v.length]), v])));
  const head = Buffer.alloc(8);
  head.write('DIGI', 0, 'latin1'); head.writeUInt16BE(2, 4); head.writeUInt16BE(body.length, 6);
  return Buffer.concat([head, body]);
}

test('ADDP: the configuration request is DIGI, type 1, length 6, broadcast MAC', async () => {
  const addp = await import('../driver/addp.js');
  assert.deepEqual([...addp.buildConfRequest()], [0x44, 0x49, 0x47, 0x49, 0, 1, 0, 6, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
});

test('ADDP: a configuration reply gives the module address, MAC and name', async () => {
  const addp = await import('../driver/addp.js');
  assert.deepEqual(addp.parseConfReply(addpReply()), {
    ip: '192.0.2.40', mac: '00:40:9d:01:02:03', netmask: '255.255.255.0', gateway: '192.0.2.1', product: 'MRK920', firmware: 'Version 1', dhcp: true,
  });
  assert.equal(addp.parseConfReply(Buffer.from('NOPE0000', 'latin1')), null);
  const req = addp.buildConfRequest();
  assert.equal(addp.parseConfReply(req), null, 'a request is not a reply');
});

test('ADDP: search collects replies sent back to its own port', async () => {
  const dgram = await import('node:dgram');
  const addp = await import('../driver/addp.js');
  const module = dgram.createSocket('udp4');
  const seen = [];
  module.on('message', (buf, rinfo) => {
    seen.push([...buf]);
    module.send(addpReply({ ip: [127, 0, 0, 1] }), rinfo.port, rinfo.address);
  });
  await new Promise((r) => module.bind(0, '127.0.0.1', r));
  try {
    const found = await addp.search({ targets: ['127.0.0.1'], multicast: false, port: module.address().port, timeoutMs: 300 });
    assert.deepEqual(found.map((f) => [f.ip, f.product]), [['127.0.0.1', 'MRK920']]);
    assert.equal(seen.length, 1);
  } finally {
    module.close();
  }
});

test('a unit behind a Digi module is asked in the MRK920 protocol only', async () => {
  const { probeMrkOld } = await import('../driver/discover.js');
  const fake = await startMrk920Fake({ present: [1] });
  try {
    const found = await probeMrkOld('127.0.0.1', fake.port);
    assert.deepEqual(found.map((f) => f.model.id), ['mrk920']);
    assert.ok(fake.log.every((l) => l.address >= 0x30 && l.address <= 0x39), 'only MRK920 frames were sent');
  } finally {
    await fake.close();
  }
});
