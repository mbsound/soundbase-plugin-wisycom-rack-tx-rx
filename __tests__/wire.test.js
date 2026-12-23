import test from 'node:test';
import assert from 'node:assert/strict';
import * as slip from '../driver/wire/slip.js';
import * as netv2 from '../driver/wire/netv2.js';
import * as netv21 from '../driver/wire/netv21.js';
import { classify } from '../driver/wire/frame.js';
import { parseEcho, parseStatus, echo } from '../driver/tibbo.js';
import { parseId } from '../driver/identify.js';
import { startFakeEthernetModule } from '../driver/fake/fake-unit.js';

const hex = (b) => Buffer.from(b).toString('hex').toUpperCase().match(/../g).join(' ');

test('SLIP framing escapes C0, C1 and 7D and round-trips', () => {
  const msg = Buffer.from([0x01, 0xc0, 0x02, 0xc1, 0x7d, 0x03]);
  const framed = slip.encode(msg);
  assert.equal(hex(framed), 'C0 01 7D E0 02 7D E1 7D 5D 03 C1');
  const got = [];
  const d = new slip.Decoder((m) => got.push(m));
  d.push(Buffer.concat([Buffer.from([0x55]), framed.subarray(0, 4)]));
  d.push(framed.subarray(4));
  assert.deepEqual(got, [msg]);
});

test('NETv2 messages carry an XOR checksum and parse back', () => {
  const read = netv2.build({ dst: 1, token: 1, cmd: 0x55, payload: [0x04] });
  assert.equal(hex(slip.encode(read)), 'C0 FE 01 01 01 00 55 04 AE C1');
  const write = netv2.build({ dst: 1, token: 2, cmd: 0x55, payload: [0x04, 0x00, 0xc8] });
  assert.equal(hex(slip.encode(write)), 'C0 FE 01 02 03 00 55 04 00 C8 67 C1');
  const m = netv2.parse(write);
  assert.equal(m.cmd, 0x55);
  assert.deepEqual([...m.payload], [0x04, 0x00, 0xc8]);
  const bad = Buffer.from(write); bad[bad.length - 1] ^= 1;
  assert.equal(netv2.parse(bad), null);
});

test('NETv21 messages have a 10-byte header and a little-endian size', () => {
  const m = netv21.build({ dst: 0, token: 7, group: 0x40, cmd: 1, payload: Buffer.from([1, 2, 3, 4]) });
  assert.equal(hex(m), '00 00 FE 00 07 00 40 01 04 00 01 02 03 04');
  const p = netv21.parse(m);
  assert.equal(p.group, 0x40);
  assert.equal(p.token, 7);
  const x = netv21.build({ flags: netv21.FLAG_XOR, dst: 2, token: 1, group: 0, cmd: 2 });
  assert.ok(netv21.parse(x));
  x[0] ^= 0xff;
  assert.equal(netv21.parse(x), null);
});

test('a frame that grows past the largest message is dropped, escaped bytes included', () => {
  const got = [];
  const d = new slip.Decoder((m) => got.push(m.length));
  // 16384 bytes fit in a frame; the message itself is then too long for either command set
  d.push(Buffer.concat([Buffer.from([slip.BOF]), Buffer.alloc(slip.MAX_MESSAGE, 1), Buffer.from([slip.EOF])]));
  assert.deepEqual(got, [16384]);
  assert.equal(netv21.parse(Buffer.alloc(16384)), null);
  assert.ok(netv21.parse(Buffer.alloc(16383)));
  // one byte more and the frame is abandoned: its end byte delivers nothing
  d.push(Buffer.concat([Buffer.from([slip.BOF]), Buffer.alloc(slip.MAX_MESSAGE + 1, 1), Buffer.from([slip.EOF])]));
  assert.deepEqual(got, [16384]);
  // escaped bytes count like any other: a stream of them with no end byte does not grow without limit
  const escaped = Buffer.alloc(2 * (slip.MAX_MESSAGE + 10));
  for (let i = 0; i < escaped.length; i += 2) { escaped[i] = slip.ESC; escaped[i + 1] = 0x5d; }
  d.push(Buffer.from([slip.BOF]));
  d.push(escaped);
  assert.equal(d.buf, null, 'the frame was abandoned');
  d.push(Buffer.from([slip.EOF]));
  assert.deepEqual(got, [16384]);
  // the next frame is read as usual
  d.push(slip.encode(Buffer.from([1, 2, 3])));
  assert.deepEqual(got, [16384, 3]);
});

test('a received NETv2 message is at most 63 bytes', () => {
  const reply = (n) => netv2.build({ src: 0, dst: 0xfe, token: 1, status: 0x40, cmd: 0x0d, payload: Buffer.alloc(n) });
  assert.equal(reply(56).length, 63);
  assert.ok(netv2.parse(reply(56)));
  assert.equal(netv2.parse(reply(57)), null, '64 bytes');
  // a size byte above the largest payload, with the length and checksum to match
  const long = Buffer.alloc(7 + 200);
  long[0] = 0; long[1] = 0xfe; long[2] = 1; long[3] = 200; long[4] = 0x40; long[5] = 0x0d;
  long[long.length - 1] = netv2.checksum(long, long.length - 1);
  assert.equal(netv2.parse(long), null);
  assert.equal(netv2.parse(Buffer.alloc(6)), null);
});

test('frames are told apart by their own length fields', () => {
  assert.equal(classify(netv2.build({ dst: 1, token: 3, cmd: 0x20 })).protocol, 'netv2');
  assert.equal(classify(netv21.build({ dst: 0, token: 3, group: 0, cmd: 2 })).protocol, 'netv21');
});

test('overlapping parses prefer the only interpretation addressed to the controller', () => {
  const event = Buffer.from('01fe0204800c0000000075', 'hex');
  assert.ok(netv2.parse(event)?.isEvent);
  assert.ok(netv21.parse(event));
  for (const preference of ['netv2', 'netv21']) {
    const result = classify(event, preference);
    assert.equal(result.protocol, 'netv2');
    assert.equal(result.isEvent, true);
  }
  // A NETv21 reply to the controller with a checksum has the XOR of a NETv2 message, and the length to match
  // its fourth byte only at 261 bytes: too long for a NETv2 message, so it is never taken for one.
  const reply = netv21.build({ flags: 0x40, src: 1, dst: 0xfe, token: 2, status: 0x40, group: 0, cmd: 2, payload: Buffer.alloc(251) });
  assert.equal(reply.length, 7 + reply[3]);
  assert.equal(netv2.parse(reply), null);
  assert.equal(classify(reply, 'netv2').protocol, 'netv21');
});

test('genuinely ambiguous frames retain the caller protocol preference', () => {
  // Neither-destination overlap still needs the supplied protocol context.
  const neither = netv2.build({ src: 1, dst: 3, token: 2, status: 0x80, cmd: 12, payload: [0, 0, 0, 0] });
  assert.ok(netv2.parse(neither) && netv21.parse(neither));
  assert.equal(classify(neither, 'netv2').protocol, 'netv2');
  assert.equal(classify(neither, 'netv21').protocol, 'netv21');
});

test('ID replies give the model name and hardware fields', () => {
  const p = Buffer.from([...Buffer.from('MRK980\0'), 0, 3, 2]);
  assert.deepEqual(parseId(p), { name: 'MRK980', option: 0, hwClass: 3, hwRev: 2 });
});

test('Ethernet-module echo and status replies parse', () => {
  const e = parseEcho('A0.150.30.213.55.74/1001/NS*IC/*S/BigCorp/Device1');
  assert.equal(e.mac, '0.150.30.213.55.74');
  assert.equal(e.dataPort, 1001);
  assert.equal(e.connection, 'tcp');
  assert.equal(e.device, 'Device1');
  assert.equal(parseEcho('A0.1.2.3.4.5/2101/NS*I_/**/o/d').connection, 'closed');
  // only C in that place means a connection is open: no other character keeps a unit from being asked what it is
  for (const c of ['U', 'O', '*', 'c', 'X']) assert.equal(parseEcho(`A0.1.2.3.4.5/2101/NS*I${c}/**/o/d`).connection, 'closed', c);
  // shorter replies and a module in its loader carry no connection state
  assert.equal(parseEcho('A0.1.2.3.4.5/2101/NS*IC').connection, 'closed');
  assert.equal(parseEcho('A0.1.2.3.4.5/2101/LS*IC/**/o/d').connection, 'closed');
  assert.equal(parseEcho('A0.1.2.3.4.5/2101/LS*IC/**/o/d').firmwareMode, 'loader');
  // the status reply: its first field is the address that holds the data connection
  assert.deepEqual(parseStatus('A192.0.2.90/37150/0/8192'), { peerIp: '192.0.2.90' });
});

test('echo finds a module answering on its command port', async () => {
  const mod = await startFakeEthernetModule({ dataPort: 2101, deviceName: 'Rack1' });
  try {
    const found = await echo({ targets: ['127.0.0.1'], broadcast: false, port: mod.port, timeoutMs: 300 });
    assert.equal(found.length, 1);
    assert.equal(found[0].ip, '127.0.0.1');
    assert.equal(found[0].dataPort, 2101);
    assert.equal(found[0].device, 'Rack1');
  } finally {
    await mod.close();
  }
});
