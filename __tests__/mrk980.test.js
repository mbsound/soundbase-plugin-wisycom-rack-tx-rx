// The MRK980: how its settings are offered and written, what its status becomes, and what its card shows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS } from '../driver/models.js';
import { Link } from '../driver/link.js';
import { loadTable } from '../driver/datalist/datalist.js';
import { TableDevice, UNIT_KEY, SETTINGS_KEY } from '../driver/datalist/table-device.js';
import {
  SQUELCH_ENUM, NOISE_SQUELCH_ENUM, companderName, fittedCompanders, companderChoices, companderTakesBand, companderTakesTsq,
  opticalText, tunedText, noiseSquelchText,
} from '../driver/datalist/mrk980-card.js';
import { decodeStatusExt, batteryTone } from '../driver/status.js';
import { layoutFor } from '../driver/layouts.js';
import { startFakeUnit, receiverStatusBlock } from '../driver/fake/fake-unit.js';
import { startSimulators } from '../driver/fake/simulate.js';

const MODEL = MODELS.find((m) => m.id === 'mrk980');
const NEW = { major: 2, minor: 5, patch: 0, rc: 255 };
const list = (ids) => { const b = Buffer.alloc(32); for (const id of ids) b[id >> 3] |= 1 << (id & 7); return b; };
const FITTED = [16, 19, 20, 27, 28, 32];

const dataWrites = (unit) => unit.log.filter((r) => r.group === 0x40 && r.payload.length > 4);
const idOf = (r) => (r.payload.readUInt32LE(0) >>> 16) & 0xfff;
const selects = (unit) => unit.log.filter((r) => r.group === 0x02 && r.cmd === 8);
const saves = (unit) => unit.log.filter((r) => r.group === 0x02 && r.cmd === 3);

async function open({ seed = {}, memory = {}, firmware = NEW, statusExt = null, fitted = FITTED, extra = null } = {}) {
  const unit = await startFakeUnit({
    model: MODEL.table, name: 'MRK980', strictAddressing: true, statusExt,
    // fitted === null: the unit does not answer for its list of companders
    extra: (req) => extra?.(req) ?? (fitted === null && req.group === 0x40 && req.payload.length === 4 && idOf(req) === 512 ? { code: 8 } : undefined),
    seed: {
      'Group#0': 3, 'Channel#0': 7, 'TunedFreq#0': 606_000_000, 'Group#1': 4, 'Channel#1': 1, 'TunedFreq#1': 610_000_000,
      'Compander#0': 27, 'Compander#1': 16, 'RxBand#0': 1, 'RxBand#1': 1,
      ...(fitted ? { ExpanderEn: list(fitted) } : {}), ...seed,
    },
    channelMemory: { ...memory, slots: { '3:7': { flags: 3, freqHz: 606_000_000 }, '4:1': { flags: 3, freqHz: 610_000_000 }, ...(memory.slots ?? {}) } },
  });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  const state = { [UNIT_KEY]: {}, [SETTINGS_KEY]: { 1: {}, 2: {} } };
  // a report replaces what was known of each channel it names: nothing here fills a partial report in
  const report = (k, v) => {
    if (v.channels) { state[k] ??= {}; for (const [c, o] of Object.entries(v.channels)) state[k][c] = o; }
    else state[k] = { ...(state[k] ?? {}), ...v };
  };
  const dev = new TableDevice({ link, model: MODEL, report, firmware, tuneRanges: [{ min: 470e6, max: 700e6 }], pllStepHz: 25000, settleMs: 5 });
  await link.connect();
  dev.open();
  await dev.refresh();
  unit.log.length = 0;
  const prop = (id) => dev.properties().find((p) => p.id === id);
  const set = (propertyId, value, channelIndex) => dev.set({ propertyId, value, ...(channelIndex ? { channelIndex } : {}) });
  return { unit, dev, state, prop, set, unitState: () => state[UNIT_KEY], ch: (n) => state[SETTINGS_KEY][n], close: async () => { await dev.close(); link.close(); await unit.close(); } };
}

const refuses = (promise, pattern) => assert.rejects(promise, (e) => e.status === 400 && pattern.test(e.message));

// ---- settings -------------------------------------------------------------------------------------

test('optical levels are hundredths of a milliwatt, shown with dBm, and "-" while the fiber link is off', async () => {
  assert.equal(opticalText(0.52), '0.52 mW; -2.8 dBm');
  assert.equal(opticalText(1), '1.00 mW; 0.0 dBm');
  assert.equal(opticalText(0), '0.00 mW');
  const p = loadTable('mrk980').params.find((x) => x.k === 'AuxBoardType2_OptLevA');
  assert.equal(p.res, 0.01);
  const on = await open({ seed: { Exp2FiberActivation: 1, AuxBoardType2_OptLevA: 0.52, AuxBoardType2_OptLevB: 0 } });
  try {
    assert.equal(on.unit.get('AuxBoardType2_OptLevA'), 0.52);
    assert.equal(on.unitState().AuxBoardType2_OptLevA, '0.52 mW; -2.8 dBm');
    assert.equal(on.unitState().AuxBoardType2_OptLevB, '0.00 mW');
    assert.equal(on.prop('AuxBoardType2_OptLevA').value.type, 'string');
    assert.equal(on.prop('AuxBoardType2_OptLevA').access, 'readOnly');
  } finally { await on.close(); }
  const off = await open({ seed: { Exp2FiberActivation: 0, AuxBoardType2_OptLevA: 0.52 } });
  try {
    assert.equal(off.unitState().AuxBoardType2_OptLevA, '-');
    assert.equal(off.unitState().AuxBoardType2_OptLevB, '-');
  } finally { await off.close(); }
});

test('noise squelch is its five named steps, written as the step number', async () => {
  assert.deepEqual(NOISE_SQUELCH_ENUM.map((e) => e[1]), ['OFF', '1', '2', '3', '4']);
  const t = await open({ seed: { 'NoiseSq#0': 2 } });
  try {
    assert.deepEqual(t.prop('NoiseSq').value, { type: 'enum', options: ['OFF', '1', '2', '3', '4'] });
    assert.equal(t.ch(1).NoiseSq, '2');
    assert.equal(t.ch(1).nsq, 'NSQ: 2');
    await t.set('NoiseSq', '4', 1);
    assert.equal(t.unit.get('NoiseSq', 0), 4);
    assert.equal(t.ch(1).nsq, 'NSQ: 4', 'the card text follows');
    await t.set('NoiseSq', 'OFF', 1);
    assert.equal(t.unit.get('NoiseSq', 0), 0);
    assert.equal(t.ch(1).nsq, 'NSQ: OFF');
  } finally { await t.close(); }
  assert.equal(noiseSquelchText(7), 'NSQ: -', 'a step past the last has no name');
});

test('RF squelch is OFF or a level in dBuV, written as the step number', async () => {
  assert.equal(SQUELCH_ENUM.length, 49);
  assert.deepEqual(SQUELCH_ENUM.slice(0, 5).map((e) => e[1]), ['OFF', '-6.0 dBuV', '-3.0 dBuV', '0.0 dBuV', '1.0 dBuV']);
  assert.deepEqual(SQUELCH_ENUM.slice(33).map((e) => e[1]), ['30.0 dBuV', '32.0 dBuV', '34.0 dBuV', '36.0 dBuV', '38.0 dBuV', '40.0 dBuV',
    '42.0 dBuV', '44.0 dBuV', '46.0 dBuV', '48.0 dBuV', '50.0 dBuV', '52.0 dBuV', '54.0 dBuV', '56.0 dBuV', '58.0 dBuV', '60.0 dBuV']);
  assert.deepEqual(loadTable('mrk980').params.find((p) => p.k === 'SqIndex').enum, SQUELCH_ENUM, 'the table carries the same list');
  const t = await open({ seed: { 'SqIndex#1': 0 } });
  try {
    assert.equal(t.prop('SqIndex').value.type, 'enum');
    assert.equal(t.prop('SqIndex').value.options.length, 49);
    assert.equal(t.ch(2).SqIndex, 'OFF');
    await t.set('SqIndex', '5.0 dBuV', 2);
    assert.equal(t.unit.get('SqIndex', 1), 8);
    assert.equal(t.ch(2).SqIndex, '5.0 dBuV');
  } finally { await t.close(); }
});

test('compander names, and the list of fitted companders', () => {
  assert.equal(companderName(27), 'ENR-Wisy');
  assert.equal(companderName(27 | 0x80), 'ENR-Wisy', 'below 240 only the low seven bits name it');
  assert.equal(companderName(254), 'Autosetup');
  assert.equal(companderName(255), '-');
  assert.equal(companderName(2), '00?');
  assert.deepEqual(fittedCompanders(list([0, 16, 27, 255])), [0, 16, 27, 255]);
  assert.equal(fittedCompanders(Buffer.alloc(31)), null, 'a short list is no list');
  assert.deepEqual(companderChoices([16, 27]).map((e) => e[1]), ['FLAT', 'ENR-Wisy']);
  assert.deepEqual(companderChoices([0, 16, 27]).map((e) => e[1]), ['FLAT (0)', 'FLAT (16)', 'ENR-Wisy'], 'a shared name carries the number');
});

test('the compander is chosen by name from the ones the unit lists; until the list is read it is only shown', async () => {
  const t = await open();
  try {
    assert.deepEqual(t.prop('Compander').value, { type: 'enum', options: ['FLAT', 'RAW', 'IFB-Wisy', 'ENR-Wisy', 'ENC-Wisy', 'SEN'] });
    assert.equal(t.prop('Compander').access, 'readWrite');
    assert.equal(t.ch(1).Compander, 'ENR-Wisy');
    assert.equal(t.ch(2).Compander, 'FLAT');
    await t.set('Compander', 'ENC-Wisy', 1);
    assert.equal(t.unit.get('Compander', 0), 28);
    assert.equal(t.ch(1).Compander, 'ENC-Wisy');
    await refuses(t.set('Compander', 'JNR Wisy', 1), /no compander JNR Wisy/);
    await refuses(t.set('Compander', 24, 1), /no compander 24/);
    assert.equal(t.unit.get('Compander', 0), 28);
  } finally { await t.close(); }
  const unread = await open({ fitted: null });
  try {
    assert.equal(unread.prop('Compander').access, 'readOnly');
    assert.equal(unread.prop('Compander').value.type, 'string');
    assert.equal(unread.ch(1).Compander, 'ENR-Wisy', 'still shown by name');
    await refuses(unread.set('Compander', 'ENC-Wisy', 1), /has not said which companders/);
    assert.equal(dataWrites(unread.unit).length, 0);
  } finally { await unread.close(); }
  const none = await open({ fitted: [] });
  try {
    assert.equal(none.prop('Compander').access, 'readOnly', 'an empty list leaves nothing to choose');
    await refuses(none.set('Compander', 'ENC-Wisy', 1), /no compander ENC-Wisy/);
  } finally { await none.close(); }
});

test('compander, bandwidth and tone squelch: a combination the receiver does not take is refused, naming what to change first', async () => {
  assert.equal(companderTakesBand(27, 0), true);
  assert.equal(companderTakesBand(16, 0), false);
  assert.equal(companderTakesBand(16, 1), true);
  assert.equal(companderTakesBand(20, 0), false, 'a compander with no entry goes with the wide bandwidth only');
  assert.equal(companderTakesTsq(27, 1), true);
  assert.equal(companderTakesTsq(19, 1), false);
  assert.equal(companderTakesTsq(32, 1), false);
  assert.equal(companderTakesTsq(32, 2), true);
  assert.equal(companderTakesTsq(16, 0), true);
  assert.equal(companderTakesTsq(20, 1), true, 'a compander with no entry takes every mode');
  const t = await open();
  try {
    // receiver 2 has FLAT (wide only, no tone squelch)
    await refuses(t.set('RxBand', 'Narrow', 2), /FLAT compander does not work with the Narrow bandwidth\. Change the compander first/);
    await refuses(t.set('TsqSel', 'ON', 2), /Tone squelch ON cannot be used with the FLAT compander/);
    await refuses(t.set('TsqSel', 'ADV', 2), /Tone squelch ADV cannot be used with the FLAT compander/);
    await t.set('TsqSel', 'OFF', 2);
    assert.equal(dataWrites(t.unit).length, 1, 'only the allowed change was written');
    // receiver 1 has ENR-Wisy (both bandwidths, every tone squelch mode)
    await t.set('RxBand', 'Narrow', 1);
    assert.equal(t.unit.get('RxBand', 0), 0);
    await t.set('TsqSel', 'ADV', 1);
    assert.equal(t.unit.get('TsqSel', 0), 2);
    await refuses(t.set('Compander', 'FLAT', 1), /FLAT compander does not work with the Narrow bandwidth\. Change the bandwidth first/);
    await refuses(t.set('Compander', 'IFB-Wisy', 1), /IFB-Wisy compander does not work with the Narrow bandwidth/);
    assert.equal(t.unit.get('Compander', 0), 27);
    // SEN: wide only, ADV but not ON
    await t.set('RxBand', 'Wide', 1);
    await t.set('Compander', 'SEN', 1);
    await refuses(t.set('TsqSel', 'ON', 1), /cannot be used with the SEN compander/);
    await t.set('TsqSel', 'ADV', 1);
    // a compander with no entry: the bandwidth is not changed under it
    await t.set('Compander', 'IFB-Wisy', 1);
    await refuses(t.set('RxBand', 'Narrow', 1), /IFB-Wisy compander does not work with the Narrow bandwidth\. Change the compander first/);
  } finally { await t.close(); }
});

test('group and channel go together in one request to the receiver, never as parameter writes', async () => {
  const t = await open({ memory: { slots: { '8:7': { flags: 3, freqHz: 620_000_000 }, '8:9': { flags: 3, freqHz: 621_000_000 } } } });
  try {
    assert.equal(t.ch(1).tuned, 'CH: 07 GR: 03');
    await t.set('Group', 8, 1);
    let sel = selects(t.unit);
    assert.equal(sel.length, 1);
    assert.equal(sel[0].dst, 1, 'to the receiver\'s own address');
    assert.deepEqual([...sel[0].payload], [8, 7], 'the new group with the channel it had');
    assert.equal(t.ch(1).Group, 8);
    assert.equal(t.ch(1).tuned, 'CH: 07 GR: 08');
    assert.equal(t.state.frequency[1], 620, 'the frequency of the new channel is reported');
    await t.set('Channel', 9, 1);
    sel = selects(t.unit);
    assert.deepEqual([...sel[1].payload], [8, 9]);
    assert.equal(t.ch(1).tuned, 'CH: 09 GR: 08');
    assert.equal(dataWrites(t.unit).length, 0, 'no parameter is written');
    // the same selection again sends nothing
    await t.set('Channel', 9, 1);
    assert.equal(selects(t.unit).length, 2);
    // the second receiver is asked at its own address
    await t.set('Channel', 2, 2);
    assert.equal(selects(t.unit)[2].dst, 2);
    assert.deepEqual([...selects(t.unit)[2].payload], [4, 2]);
    assert.equal(saves(t.unit).length, 0);
    await t.dev.close();
    assert.equal(saves(t.unit).length, 1, 'the unit is told to store its settings afterwards');
  } finally { await t.close(); }
});

test('a hidden group or channel is not selected, and groups that do not exist are refused', async () => {
  const t = await open({ memory: { groups: { 5: { flags: 2 }, 9: { unreadable: true } }, slots: { '3:8': { flags: 2, freqHz: 600_000_000 }, '3:9': { flags: 1, freqHz: 601_000_000 } } } });
  try {
    await refuses(t.set('Group', 5, 1), /Group 5 is hidden/);
    await refuses(t.set('Group', 9, 1), /Group 9 could not be read/);
    await refuses(t.set('Channel', 8, 1), /Channel 8 of group 3 is hidden/);
    await refuses(t.set('Group', 45, 1), /no group 45: groups are 0 to 39, and 100 is the sync group/);
    await refuses(t.set('Channel', 60, 1), /no channel 60/);
    assert.equal(selects(t.unit).length, 0);
    assert.equal(t.unit.get('Group', 0), 3);
    // a locked channel can still be selected
    await t.set('Channel', 9, 1);
    assert.deepEqual([...selects(t.unit)[0].payload], [3, 9]);
    // nothing but whole-group reads went to the channel memory
    assert.ok(t.unit.log.filter((r) => r.group === 0x41).every((r) => r.cmd === 2 && r.payload.length === 1 && r.dst === 0));
  } finally { await t.close(); }
  assert.equal(tunedText(3, 7, 100), 'CH: 07 GR: 03');
  assert.equal(tunedText(100, 0, 100), 'SYNC');
});

test('the sync group is selected on its own, with no channel, and no channel is chosen inside it', async () => {
  const t = await open({ memory: { slots: { '3:9': { flags: 3, freqHz: 601_000_000 } } } });
  try {
    await t.set('Channel', 9, 1);
    await t.set('Group', 100, 1);
    assert.deepEqual([...selects(t.unit)[1].payload], [100, 0xff], 'the channel byte says "none"');
    assert.equal(selects(t.unit)[1].dst, 1);
    assert.equal(t.ch(1).tuned, 'SYNC');
    // selected already: nothing more is sent
    await t.set('Group', 100, 1);
    assert.equal(selects(t.unit).length, 2);
    // no channel inside the sync group
    await refuses(t.set('Channel', 4, 1), /sync group, which has no channels/);
    assert.equal(selects(t.unit).length, 2);
    // back to an ordinary group, with the channel the receiver reports
    await t.set('Group', 3, 1);
    assert.deepEqual([...selects(t.unit)[2].payload], [3, 9]);
    assert.equal(t.ch(1).tuned, 'CH: 09 GR: 03');
  } finally { await t.close(); }
  // a receiver in the sync group whose channel reads as no channel of a group: the group change is refused, naming why
  const odd = await open({ seed: { 'Group#0': 100, 'Channel#0': 255 } });
  try {
    await refuses(odd.set('Group', 3, 1), /channel reads 255, which is not a channel of a group.*group 3 was not selected/);
    assert.equal(selects(odd.unit).length, 0);
  } finally { await odd.close(); }
});

test('a group reply that is not a whole group is not used: the selection is refused', async () => {
  const t = await open({ extra: (req) => (req.group === 0x41 && req.cmd === 2 && req.payload[0] === 8 ? Buffer.alloc(10, 3) : undefined) });
  try {
    await refuses(t.set('Group', 8, 1), /Group 8 could not be read, so it was not selected/);
    assert.equal(selects(t.unit).length, 0);
  } finally { await t.close(); }
});

test('a receiver that does not take the selection is reported', async () => {
  const t = await open({ memory: { noSelect: true } });
  try {
    await assert.rejects(t.set('Channel', 9, 1), (e) => e.status === 502 && /did not select group 3, channel 9; it shows group 3, channel 7/.test(e.message));
  } finally { await t.close(); }
});

test('the external DC alarm is a switch and a threshold of 12 to 28 V in tenths; off is written as 0', async () => {
  const t = await open({ seed: { ExtBatAlarmTh: 12.5 } });
  try {
    assert.deepEqual(t.prop('ExtBatAlarmTh').value, { type: 'number', min: 12, max: 28, step: 0.1, unit: 'V' });
    assert.deepEqual(t.prop('ExtBatAlarmEn').value, { type: 'boolean' });
    assert.equal(t.prop('ExtBatAlarmEn').group, t.prop('ExtBatAlarmTh').group);
    assert.equal(t.unitState().ExtBatAlarmEn, true);
    assert.equal(t.unitState().ExtBatAlarmTh, 12.5);
    const raw = () => dataWrites(t.unit).filter((r) => idOf(r) === 2).map((r) => r.payload.readUInt32LE(4));
    await t.set('ExtBatAlarmTh', 13.24);
    assert.deepEqual(raw(), [13200], 'millivolts, to the tenth of a volt');
    await t.set('ExtBatAlarmTh', 5);
    assert.deepEqual(raw(), [13200, 12000], 'below the range is the lowest threshold');
    await t.set('ExtBatAlarmTh', 40);
    assert.deepEqual(raw(), [13200, 12000, 28000]);
    await t.set('ExtBatAlarmEn', false);
    assert.deepEqual(raw(), [13200, 12000, 28000, 0]);
    assert.equal(t.unitState().ExtBatAlarmEn, false);
    // a threshold entered while the alarm is off is kept, not sent
    await t.set('ExtBatAlarmTh', 14.5);
    assert.equal(raw().length, 4);
    assert.equal(t.unitState().ExtBatAlarmTh, 14.5);
    await t.set('ExtBatAlarmEn', true);
    assert.deepEqual(raw().slice(4), [14500]);
    assert.equal(t.unitState().ExtBatAlarmEn, true);
    assert.ok(dataWrites(t.unit).every((r) => r.dst === 0));
  } finally { await t.close(); }
  const off = await open({ seed: { ExtBatAlarmTh: 0 } });
  try {
    assert.equal(off.unitState().ExtBatAlarmEn, false);
    assert.equal(off.unitState().ExtBatAlarmTh, 12, 'the lowest threshold is shown while the alarm is off');
    await off.set('ExtBatAlarmEn', true);
    assert.equal(off.unit.get('ExtBatAlarmTh'), 12);
  } finally { await off.close(); }
});

test('zoning: the name takes 8 characters, and each receiver input is a switch', async () => {
  const t = await open({ seed: { ZoningRxEn: 0x8101 } });
  try {
    assert.equal(t.prop('ZoningName').value.maxLength, 8);
    assert.equal(t.prop('ZoningRxEn'), undefined, 'the word itself is not offered');
    const ids = ['ZoningRx1In34', 'ZoningRx1In56', 'ZoningRx2In34', 'ZoningRx2In56'];
    for (const id of ids) assert.deepEqual([t.prop(id).value.type, t.prop(id).scope, t.prop(id).group], ['boolean', 'device', t.prop('ZoningName').group]);
    assert.deepEqual(ids.map((id) => t.unitState()[id]), [true, false, true, false]);
    await t.set('ZoningRx2In56', true);
    assert.equal(t.unit.get('ZoningRxEn'), 0x0301, 'the word holds the four inputs and nothing else');
    await t.set('ZoningRx1In34', false);
    assert.equal(t.unit.get('ZoningRxEn'), 0x0300);
    assert.deepEqual(ids.map((id) => t.unitState()[id]), [false, false, true, true]);
    await t.set('ZoningName', 'Stage left 12');
    assert.equal(t.unit.get('ZoningName'), 'Stage le');
    const w = dataWrites(t.unit).filter((r) => idOf(r) === 18);
    assert.equal(w[0].payload.length, 4 + 13, 'the name still takes 13 bytes on the wire');
  } finally { await t.close(); }
});

test('zoning is offered from firmware 2.2-rc19, not before', async () => {
  const zoning = ['ZoningEn', 'ZoningName', 'ZoningRx1In34', 'ZoningRx1In56', 'ZoningRx2In34', 'ZoningRx2In56'];
  const before = await open({ firmware: { major: 2, minor: 2, patch: 0, rc: 18 }, seed: { ZoningRxEn: 0x0101 } });
  try {
    for (const id of zoning) assert.equal(before.prop(id), undefined, id);
    for (const id of zoning) assert.ok(!(id in before.unitState()), `${id} is not reported`);
    await refuses(before.set('ZoningRx1In34', false), /unknown property/);
    await refuses(before.set('ZoningEn', true), /unknown property/);
    assert.equal(dataWrites(before.unit).length, 0);
  } finally { await before.close(); }
  const from = await open({ firmware: { major: 2, minor: 2, patch: 0, rc: 19 }, seed: { ZoningRxEn: 0x0101 } });
  try {
    for (const id of zoning) assert.ok(from.prop(id), id);
    assert.equal(from.unitState().ZoningRx1In34, true);
  } finally { await from.close(); }
});

test('a receiver\'s settings are written at the main address and read at the receiver\'s own', async () => {
  const t = await open();
  try {
    await t.set('OutMainGain', 6, 2);
    const w = dataWrites(t.unit);
    assert.equal(w.length, 1);
    assert.equal(w[0].dst, 0);
    assert.equal(w[0].payload.readUInt32LE(0) & 0xffff, 1, 'the index in the address picks the receiver');
    const back = t.unit.log.filter((r) => r.group === 0x40 && r.payload.length === 4 && idOf(r) === 1036);
    assert.deepEqual(back.map((r) => r.dst), [2], 'read back at the receiver');
    assert.equal(t.unit.get('OutMainGain', 1), 6);
    assert.equal(t.unit.get('OutMainGain', 0), -24, 'the other receiver is untouched');
  } finally { await t.close(); }
});

test('settings the receiver has no page for are not offered', async () => {
  const t = await open();
  try {
    for (const id of ['SqUnit', 'FreqDiv', 'RssiDetector', 'AuxBoardType2_RfLevA', 'AuxBoardType2_RfLevB']) assert.equal(t.prop(id), undefined, id);
    for (const p of t.dev.properties()) assert.ok(p.label && !/^[A-Za-z]+_[A-Za-z0-9_]+$/.test(p.label), `${p.id} has a readable label`);
  } finally { await t.close(); }
});

// ---- status ---------------------------------------------------------------------------------------

const status = (blocks, margins = blocks.map(() => [0, 0])) => Buffer.concat([
  Buffer.alloc(2), ...blocks, ...margins.map(([a, b]) => Buffer.from([0, a, b, 0, 0])),
]);
const decode = (blocks, margins, opts = {}) => decodeStatusExt('rx14', status(blocks, margins), blocks.length, { model: 'mrk980', ...opts });

test('a reading: RF in dBuV, the larger link margin, deviation in percent, the antenna and output lights', () => {
  const { meters, battery } = decode([
    receiverStatusBlock({ rssiA: 62, rssiB: 41, rfA: true, rfB: false, main: true, aux: false, audio: 13107, audioPeak: 32767, battery: 80 }),
    receiverStatusBlock({ rssiA: 90, rssiB: -3, rfA: false, rfB: true, main: false, aux: true, audio: 0, audioPeak: 0 }),
  ], [[35, 14], [80, 2]]);
  assert.deepEqual(meters[1], {
    rf1: -45, rf2: -66, rfA: 62, rfB: 41, pllLocked: true, pllUnlocked: false,
    div1: true, div2: false, mainOut: true, auxOut: false, subcarrier: '',
    margin: 35, lqi: 50, lqiA: 50, lqiB: 20,
    af: -8, afPeakLevel: 0, afPeak: true, afDeviation: 50, afDeviationPeak: 125,
    batteryValid: true, batteryTone: 'success',
  });
  assert.deepEqual([meters[2].rfA, meters[2].rfB], [90, -3]);
  assert.deepEqual([meters[2].div1, meters[2].div2, meters[2].mainOut, meters[2].auxOut], [false, true, false, true]);
  assert.equal(meters[2].margin, 70, 'the margin bar stops at 70 dB');
  assert.equal(meters[2].afPeak, false);
  assert.deepEqual(battery, { 1: { percent: 80 } });
});

test('a battery that is not valid is reported as not valid, with no tone and no level', () => {
  const { meters, battery } = decode([receiverStatusBlock({ battery: null })]);
  assert.equal(meters[1].batteryValid, false);
  assert.equal(meters[1].batteryTone, 'none');
  assert.deepEqual(battery, {});
});

test('the battery is red under 14 %, yellow under 26 %, green from there', () => {
  assert.deepEqual([0, 13, 14, 25, 26, 100].map(batteryTone), ['destructive', 'destructive', 'warning', 'warning', 'success', 'success']);
  for (const [percent, tone] of [[13, 'destructive'], [25, 'warning'], [26, 'success']]) {
    assert.equal(decode([receiverStatusBlock({ battery: percent })]).meters[1].batteryTone, tone);
  }
});

test('an unlocked PLL is flagged', () => {
  const m = decode([receiverStatusBlock({ pll: false })]).meters[1];
  assert.equal(m.pllUnlocked, true);
  assert.equal(m.pllLocked, false);
});

test('during a scan the RF bars keep moving; deviation and link margin read zero while it runs', () => {
  const running = decode([receiverStatusBlock({ rssiA: 33, rssiB: 21, scan: 'running' }), receiverStatusBlock({ rssiA: 50 })], [[40, 30], [20, 10]]);
  assert.deepEqual(running.meters[1], {
    rf1: 33 - 107, rf2: 21 - 107, rfA: 33, rfB: 21, pllLocked: true, pllUnlocked: false, afPeak: false,
    af: -60, afPeakLevel: -60, afDeviation: 0, afDeviationPeak: 0, margin: 0, lqi: 0, lqiA: 0, lqiB: 0,
  });
  assert.equal(running.meters[2].rfA, 50, 'the receiver after a short block is read from the right place');
  assert.equal(running.meters[2].margin, 20);
  assert.deepEqual(running.battery, {});
  // a scan sample with the scan no longer running: the RF levels and the PLL state, and the over light not lit
  const sample = decode([receiverStatusBlock({ rssiA: 33, rssiB: 21, scan: 'data' })]);
  assert.deepEqual(sample.meters[1], { rf1: 33 - 107, rf2: 21 - 107, rfA: 33, rfB: 21, pllLocked: true, pllUnlocked: false, afPeak: false });
});

test('a scan sample leaves the lights and the battery as the last reading had them, with the over light out', async () => {
  let block = receiverStatusBlock({ rssiA: 60, rfA: true, rfB: false, main: true, aux: true, audioPeak: 32767, battery: 80, subcarrier: 1 });
  const t = await open({ statusExt: () => status([block, receiverStatusBlock({})]) });
  try {
    await t.dev.pollStatus();
    const first = { ...t.state.meters[1] };
    assert.deepEqual([first.afPeak, first.div1, first.div2, first.mainOut, first.auxOut, first.batteryValid, first.batteryTone, first.subcarrier], [true, true, false, true, true, true, 'success', 'T']);
    // every report of a reading carries the receiver's whole set of values
    for (const scan of ['running', 'data']) {
      block = receiverStatusBlock({ rssiA: 33, rssiB: 21, scan });
      await t.dev.pollStatus();
      const m = t.state.meters[1];
      assert.deepEqual([m.rfA, m.rfB], [33, 21], 'the RF bars follow the sample');
      assert.equal(m.afPeak, false);
      assert.deepEqual([m.div1, m.div2, m.mainOut, m.auxOut, m.batteryValid, m.batteryTone, m.subcarrier], [true, false, true, true, true, 'success', 'T']);
    }
    assert.equal(t.state.meters[1].afDeviation, 0, 'zero while the scan ran, and nothing newer since');
    // a new session starts with nothing kept
    t.dev.open();
    await t.dev.pollStatus();
    assert.deepEqual(Object.keys(t.state.meters[1]).sort(), ['afPeak', 'pllLocked', 'pllUnlocked', 'rf1', 'rf2', 'rfA', 'rfB']);
  } finally { await t.close(); }
});

test('the subcarrier indication is read only where the firmware reports it', async () => {
  const blocks = [0, 1, 2, 3, 4, 5, 6].map((subcarrier) => receiverStatusBlock({ subcarrier }));
  assert.deepEqual(Object.values(decode(blocks, undefined, { subcarrier: true }).meters).map((m) => m.subcarrier), ['', 'T', '1', '2', '3', 'X', '']);
  assert.deepEqual(Object.values(decode(blocks, undefined, { subcarrier: false }).meters).map((m) => m.subcarrier), ['', '', '', '', '', '', '']);
  const payload = status([receiverStatusBlock({ subcarrier: 1, battery: 9 }), receiverStatusBlock({ subcarrier: 5 })]);
  for (const [firmware, want] of [[{ major: 1, minor: 15, patch: 0, rc: 21 }, ['T', 'X']], [{ major: 1, minor: 15, patch: 0, rc: 20 }, ['', '']], [null, ['', '']]]) {
    const t = await open({ firmware, statusExt: payload });
    try {
      await t.dev.pollStatus();
      assert.deepEqual([t.state.meters[1].subcarrier, t.state.meters[2].subcarrier], want);
      assert.deepEqual(t.state.battery, { 1: { percent: 9 } });
      assert.equal(t.state.meters[1].batteryTone, 'destructive');
      assert.equal(t.state.meters[2].batteryValid, false);
    } finally { await t.close(); }
  }
});

// ---- card -----------------------------------------------------------------------------------------

test('the card: four bars on the receiver\'s own scales, the lights in their colours, and no light for a locked PLL', () => {
  const nodes = layoutFor(MODEL).channel;
  const meters = nodes.filter((n) => n.type === 'meter');
  assert.deepEqual(meters.map((n) => [n.bind, n.label, n.scale]), [
    ['meters.rfA', 'RFA', { min: 0, max: 70 }],
    ['meters.rfB', 'RFB', { min: 0, max: 70 }],
    ['meters.margin', 'LM', { min: 0, max: 70 }],
    ['meters.afDeviation', 'Dev', { min: 0, max: 125 }],
  ]);
  const lights = nodes.filter((n) => n.type === 'indicator');
  assert.deepEqual(lights.map((n) => [n.bind, n.label, n.tone]), [
    ['meters.pllUnlocked', 'PLL', 'destructive'],
    ['meters.afPeak', 'Over', 'destructive'],
    ['meters.div1', 'RF A', 'info'],
    ['meters.div2', 'RF B', 'info'],
    ['meters.mainOut', 'Main', 'success'],
    ['meters.auxOut', 'Aux', 'success'],
  ]);
  assert.deepEqual(lights[0].visibleWhen, { bind: 'meters.pllUnlocked', equals: true }, 'the PLL light exists only while unlocked');
  assert.ok(!nodes.some((n) => n.bind === 'meters.pllLocked'));
  const cells = nodes.filter((n) => ['indicator', 'value', 'text'].includes(n.type) && !n.region);
  assert.equal(cells.length, 8);
  assert.deepEqual(cells.slice(6).map((n) => n.bind), [`${SETTINGS_KEY}.nsq`, `${SETTINGS_KEY}.RxBand`]);
  // the battery and its word are drawn only while the battery is valid, the word in the battery's colour
  const battery = nodes.find((n) => n.type === 'battery');
  assert.deepEqual(battery.visibleWhen, { bind: 'meters.batteryValid', equals: true });
  const words = nodes.filter((n) => n.type === 'text');
  assert.deepEqual(words.map((n) => [n.text, n.tone, n.region, n.visibleWhen]), ['success', 'warning', 'destructive'].map((tone) =>
    ['Battery', tone, 'footer', { bind: 'meters.batteryTone', equals: tone }]));
  // texts that can be long are in the strip below or in the list view
  const footer = nodes.filter((n) => n.type === 'value' && n.region === 'footer').map((n) => n.bind);
  assert.deepEqual(footer, [`${SETTINGS_KEY}.tuned`, `${SETTINGS_KEY}.Compander`]);
  assert.deepEqual(nodes.filter((n) => n.region === 'detail').map((n) => n.bind), ['meters.subcarrier', `${SETTINGS_KEY}.retuneTarget`]);
});

test('every text a value cell of the card can show fits in eight characters', () => {
  const texts = [...NOISE_SQUELCH_ENUM.map((e) => noiseSquelchText(e[0])), noiseSquelchText(9), ...loadTable('mrk980').params.find((p) => p.k === 'RxBand').enum.map((e) => e[1])];
  for (const t of texts) assert.ok(t.length <= 8, t);
});

test('the simulated unit shows every state of the card over time', async () => {
  const sims = await startSimulators({ models: [MODEL] });
  const sim = sims.get('mrk980');
  // the simulator's clock is stepped below, so the link's own watch on a silent unit is kept out of the way
  const link = new Link({ host: '127.0.0.1', port: sim.port, timeoutMs: 500, tries: 1, silentMs: 24 * 3600 * 1000 });
  const state = {};
  const report = (k, v) => { if (v.channels) { state[k] ??= {}; for (const [c, o] of Object.entries(v.channels)) state[k][c] = o; } else state[k] = { ...(state[k] ?? {}), ...v }; };
  const dev = new TableDevice({ link, model: MODEL, report, firmware: NEW });
  const realNow = Date.now;
  // Tries until it holds, on the real clock: a request that times out on a busy machine is simply made again.
  const until = async (attempt, ms = 60_000) => {
    for (const end = realNow() + ms; ;) {
      try { if (await attempt()) return true; } catch { /* asked again */ }
      if (realNow() > end) return false;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  try {
    await link.connect();
    // a refresh carries on past a read that got no answer: refresh until everything looked at below was read
    await until(async () => {
      await dev.refresh();
      const [a, b] = [state[SETTINGS_KEY]?.[1], state[SETTINGS_KEY]?.[2]];
      return a?.tuned && a.Compander === 'ENR-Wisy' && b?.Compander === 'SEN' && a.nsq && a.RxBand
        && typeof state[UNIT_KEY]?.AuxBoardType2_OptLevA === 'string' && state[UNIT_KEY].AuxBoardType2_OptLevA !== '-'
        && dev.properties().find((p) => p.id === 'Compander').value.options?.length === 13;
    });
    assert.equal(state[SETTINGS_KEY][1].tuned, 'CH: 07 GR: 03');
    assert.equal(state[SETTINGS_KEY][1].Compander, 'ENR-Wisy');
    assert.equal(state[SETTINGS_KEY][2].Compander, 'SEN');
    assert.equal(state[SETTINGS_KEY][1].nsq, 'NSQ: 2');
    assert.equal(state[SETTINGS_KEY][1].RxBand, 'Wide');
    assert.equal(state[UNIT_KEY].AuxBoardType2_OptLevA, '0.52 mW; -2.8 dBm');
    assert.equal(dev.properties().find((p) => p.id === 'Compander').value.options.length, 13);
    // two minutes of the simulator's clock, a second at a time
    const seen = { tones: new Set(), rfA: new Set(), over: new Set(), pll: new Set(), scan: new Set(), div: new Set(), valid: new Set(), aux: new Set() };
    // from the start of one of the simulator's 40 s rounds, so the run does not depend on when it is started
    const t0 = Math.floor(realNow() / 40_000) * 40_000;
    for (let s = 0; s < 120; s++) {
      Date.now = () => t0 + s * 1000;
      assert.ok(await until(() => dev.pollStatus()), `a reading for second ${s}`);
      const [a, b] = [state.meters[1], state.meters[2]];
      seen.tones.add(a.batteryTone); seen.rfA.add(a.rfA); seen.over.add(a.afPeak); seen.div.add(`${a.div1}${a.div2}`);
      seen.pll.add(b.pllUnlocked); seen.scan.add(b.afDeviation === 0 && b.margin === 0); seen.valid.add(b.batteryValid); seen.aux.add(`${a.auxOut}${b.auxOut}`);
      assert.equal(a.subcarrier, 'T');
      assert.ok(a.rfA >= 0 && a.rfA <= 70 && a.margin >= 0 && a.margin <= 70 && a.afDeviation <= 125);
    }
    assert.deepEqual([...seen.tones].sort(), ['destructive', 'success', 'warning']);
    assert.ok(seen.rfA.size > 5, 'the RF bar moves');
    assert.deepEqual([...seen.over].sort(), [false, true]);
    assert.deepEqual([...seen.pll].sort(), [false, true]);
    assert.ok(seen.scan.has(true) && seen.scan.has(false), 'a scan comes and goes');
    assert.ok(seen.div.size >= 2, 'the antenna lights change');
    assert.deepEqual([...seen.valid], [false], 'receiver 2 has no transmitter battery');
    assert.deepEqual([...seen.aux], ['falsetrue']);
  } finally {
    Date.now = realNow;
    await dev.close();
    link.close();
    await sims.stop();
  }
});
