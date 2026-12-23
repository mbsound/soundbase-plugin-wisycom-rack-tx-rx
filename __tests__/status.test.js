import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeStatusExt, deviationPercent, deviationDb } from '../driver/status.js';
import { receiverStatusBlock } from '../driver/fake/fake-unit.js';
import { probeUnit } from '../driver/discover.js';

test('a receiver status-extended payload becomes one reading per receiver', () => {
  const payload = Buffer.concat([
    Buffer.from([0, 0]),
    receiverStatusBlock({ rssiA: 60, rssiB: -5, marginA: 50, marginB: 10, rfA: true, rfB: false, audio: 13107, audioPeak: 32767, battery: 80 }),
    receiverStatusBlock({ rssiA: 20, rssiB: 22, marginA: 0, marginB: 75, rfA: false, rfB: true }),
  ]);
  const { meters, battery } = decodeStatusExt('rx14', payload, 2);
  assert.deepEqual(meters[1], {
    rf1: -47, rf2: -112, lqi: 100, lqiA: 100, lqiB: 20, div1: true, div2: false, pllLocked: true,
    af: -8, afPeakLevel: 0, afPeak: true, afDeviation: 50, afDeviationPeak: 125,
  });
  assert.equal(meters[2].lqi, 100, 'margin above full scale is clamped');
  assert.equal(meters[2].div2, true);
  assert.deepEqual(battery, { 1: { percent: 80 } }, 'battery only where the receiver says it is valid');
});

test('a scan sample in a receiver block is not reported as a meter reading', () => {
  const block = receiverStatusBlock();
  block[0] |= 0x20;
  const { meters } = decodeStatusExt('rx14', Buffer.concat([Buffer.alloc(2), block]), 1);
  assert.deepEqual(meters, {});
});

test('transmitters report whether they are on air', () => {
  assert.deepEqual(decodeStatusExt('tx', Buffer.from([0, 0, 0, 0, 0x04]), 1).meters, { 1: { txOn: true } });
  assert.deepEqual(decodeStatusExt('tx', Buffer.from([0, 0, 0, 0, 0x00]), 1).meters, { 1: { txOn: false } });
});

test('audio is modulation deviation: 32767 counts = 125 %, over-modulation at 125 %', () => {
  assert.equal(deviationPercent(32767), 125);
  assert.equal(deviationPercent(26214), 100);
  assert.equal(deviationPercent(0), 0);
  assert.equal(deviationDb(125), 0);
  assert.equal(deviationDb(100), -1.9);
  assert.equal(deviationDb(0), -60);
});

test('an address with nothing on it probes to an empty result', async () => {
  assert.deepEqual(await probeUnit('127.0.0.1', 9, { connectTimeoutMs: 300 }), []);
});

// ---- block layouts that differ by product ----------------------------------------------------

const withFlags = (flags, opts = {}) => { const b = receiverStatusBlock(opts); b[0] = flags; return b; };
const scanBlock = (flags, extra) => Buffer.concat([withFlags(flags).subarray(0, 6), Buffer.alloc(extra, 0xee)]);

test('MCR54: blocks in a scan are shorter, and the receivers after them are still read from the right place', () => {
  const payload = Buffer.concat([
    Buffer.alloc(2),
    scanBlock(0x04 | 0x20 | 0x80, 4), // frequency scan: 6 + 4
    scanBlock(0x04 | 0x40 | 0x80, 7), // group scan: 6 + 7
    receiverStatusBlock({ rssiA: 70, battery: 60 }),
    receiverStatusBlock({ rssiA: 50 }),
  ]);
  const { meters, battery } = decodeStatusExt('rx14', payload, 4, { model: 'mcr54' });
  assert.deepEqual(Object.keys(meters), ['3', '4']);
  assert.equal(meters[3].rf1, 70 - 107);
  assert.equal(meters[4].rf1, 50 - 107);
  assert.deepEqual(battery, { 3: { percent: 60 } });
});

test('MCR54: on-to-off emits meter floors and preserves independently valid battery', () => {
  const on = Buffer.from([0, 0, 0x84, 0, 60, 50, 25, 10, 3, 1, 0, 0, 0xff, 0x7f, 4, 73]);
  const off = Buffer.from(on);
  off[2] = 0x04;
  const before = decodeStatusExt('rx14', on, 1, { model: 'mcr54d' });
  const after = decodeStatusExt('rx14', off, 1, { model: 'mcr54d' });
  assert.equal(before.meters[1].rf1, -47);
  assert.equal(before.meters[1].afPeak, true);
  assert.deepEqual(after.meters[1], {
    rf1: -107, rf2: -107, lqi: 0, lqiA: 0, lqiB: 0, div1: false, div2: false,
    pllLocked: false, af: -60, afPeakLevel: -60, afPeak: false, afDeviation: 0, afDeviationPeak: 0,
  });
  assert.deepEqual(after.battery, { 1: { percent: 73 } });
  off[9] = 0; // battery-valid byte
  assert.deepEqual(decodeStatusExt('rx14', off, 1, { model: 'mcr54d' }).battery, {});
});

test('MRK980: only a scan sample (flags 0x20) is short; the link margin comes from the trailing blocks over 70 dB', () => {
  const trailer = (mA, mB) => Buffer.from([0, mA, mB, 0xf0, 0xf1]);
  const payload = Buffer.concat([
    Buffer.alloc(2),
    receiverStatusBlock({ marginA: 5, marginB: 5 }),
    scanBlock(0x20, 4),
    trailer(35, 14),
    trailer(0, 0),
  ]);
  const { meters } = decodeStatusExt('rx14', payload, 2, { model: 'mrk980' });
  assert.deepEqual(Object.keys(meters), ['1', '2']);
  assert.equal(meters[2].afDeviation, undefined, 'a scan sample carries no deviation');
  assert.equal(meters[1].lqi, 50);
  assert.equal(meters[1].margin, 35, 'the larger margin, in dB');
  assert.equal(meters[1].lqiA, 50);
  assert.equal(meters[1].lqiB, 20);
  // a group-scan bit means nothing on an MRK980: the block is a normal reading
  const normal = Buffer.concat([Buffer.alloc(2), withFlags(0x44 | 0x80)]);
  assert.ok(decodeStatusExt('rx14', normal, 1, { model: 'mrk980' }).meters[1], 'a reading');
});

test('MRK980: missing or invalid margin omits link quality', () => {
  const payload = Buffer.concat([Buffer.alloc(2), receiverStatusBlock({ marginA: 35, marginB: 7 })]);
  const { meters } = decodeStatusExt('rx14', payload, 1, { model: 'mrk980' });
  assert.equal(meters[1].lqi, undefined);
  assert.equal(meters[1].lqiA, undefined);
  assert.equal(meters[1].lqiB, undefined);
  assert.equal(meters[1].rf1, -47);
  // A nonzero marker has no margin data.
  const odd = Buffer.concat([payload, Buffer.from([1, 70, 70, 0, 0])]);
  assert.equal(decodeStatusExt('rx14', odd, 1, { model: 'mrk980' }).meters[1].lqi, undefined);
  const short = Buffer.concat([payload, Buffer.from([0, 35, 7])]);
  assert.equal(decodeStatusExt('rx14', short, 1, { model: 'mrk980' }).meters[1].lqi, undefined);
});

const mprBlock = (flags, over = {}) => {
  const b = Buffer.alloc(16);
  b[0] = flags;
  b.writeInt8(70, 2); b.writeInt8(60, 3); b[4] = 40; b[5] = 20; b[6] = 0x01 | (over.batt ? 0x80 : 0);
  b.writeUInt16LE(16384, 10); b.writeUInt16LE(32767, 12); b[14] = 3; b[15] = 77;
  return b;
};

test('MPR60: PLL is bit 0x10, busy (0x20) does not hide the reading, scan data (0x80) is not a reading', () => {
  assert.equal(decodeStatusExt('mpr', mprBlock(0x10), 1).meters[1].pllLocked, true);
  assert.equal(decodeStatusExt('mpr', mprBlock(0x04), 1).meters[1].pllLocked, false, '0x04 is events pending here');
  assert.ok(decodeStatusExt('mpr', mprBlock(0x10 | 0x20), 1).meters[1]);
  assert.deepEqual(decodeStatusExt('mpr', mprBlock(0x80), 1).meters, {});
  assert.deepEqual(decodeStatusExt('mpr', mprBlock(0x10, { batt: true }), 1).battery, { 1: { percent: 77 } });
});

test('RPU500: on-to-off reports receiver meter floors without altering transmitter state', () => {
  const payload = (rxStatus) => Buffer.from([0, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, rxStatus, 0, 90, 66]);
  const on = decodeStatusExt('rpu', payload(1), 2);
  const off = decodeStatusExt('rpu', payload(0), 2);
  assert.deepEqual(on.meters, { 1: { txOn: true }, 2: { rf1: -17, lqi: 66 } });
  assert.deepEqual(off.meters, { 1: { txOn: true }, 2: { rf1: -107, lqi: 0 } });
  assert.deepEqual(decodeStatusExt('rpu', payload(0).subarray(0, 15), 2).meters, { 1: { txOn: true } });
});

test('literal MCR54 scan blocks preserve following receiver offsets', () => {
  // Common header (6 bytes), then frequency scan (4), group scan (7),
  // and a normal receiver reading (8). Values are independent of the fake.
  const payload = Buffer.from([
    0, 0,
    0xa4, 0, 10, 11, 12, 13, 0x78, 0x56, 0x34, 0x12,
    0xc4, 0, 20, 21, 22, 23, 1, 2, 3, 4, 5, 6, 7,
    0x84, 0, 60, 50, 25, 10, 3, 1, 0, 0, 0xff, 0x7f, 4, 73,
  ]);
  const result = decodeStatusExt('rx14', payload, 3, { model: 'mcr54' });
  assert.deepEqual(Object.keys(result.meters), ['3']);
  assert.equal(result.meters[3].rf1, -47);
  assert.equal(result.meters[3].afDeviationPeak, 125);
  assert.deepEqual(result.battery, { 3: { percent: 73 } });
  assert.deepEqual(decodeStatusExt('rx14', payload.subarray(0, -1), 3, { model: 'mcr54' }).meters, {});
});

test('literal MRK980 0x40 block is normal while MCR54-D 0x40 is group scan', () => {
  const first = [0xc4, 0, 60, 50, 25, 10, 3, 1, 0, 0, 0xff, 0x7f, 4, 73];
  const second = [0x84, 0, 40, 30, 10, 5, 1, 0, 0, 0, 0, 0, 0, 0];
  const mrk = decodeStatusExt('rx14', Buffer.from([0, 0, ...first, ...second]), 2, { model: 'mrk980' });
  assert.equal(mrk.meters[1].rf1, -47);
  assert.equal(mrk.meters[2].rf1, -67);
  const mcr = decodeStatusExt('rx14', Buffer.from([0, 0, ...first.slice(0, 13), ...second]), 2, { model: 'mcr54d' });
  assert.deepEqual(Object.keys(mcr.meters), ['2']);
  assert.equal(mcr.meters[2].rf1, -67);
});

test('literal MPR60 flags distinguish busy, PLL, and short scan data', () => {
  const normal = Buffer.from([0x30, 0, 60, 50, 20, 10, 0x81, 0, 0, 0, 0, 0, 0xff, 0x7f, 2, 64]);
  const result = decodeStatusExt('mpr', normal, 1);
  assert.equal(result.meters[1].pllLocked, true);
  assert.equal(result.meters[1].rf1, -47);
  assert.deepEqual(result.battery, { 1: { percent: 64 } });
  assert.deepEqual(decodeStatusExt('mpr', Buffer.from([0x80, 0, 60, 50, 20, 10, 1, 2, 3, 4]), 1).meters, {});
});
