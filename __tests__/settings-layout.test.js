// The settings dialog, as the host would draw it: every product's settings are checked for the way they
// are filed into sections. Each section is a two-column grid filled row by row, so the group and the
// channel a receiver is tuned to must be the only two settings of a section of their own (group on the
// left, channel on the right), and all squelch settings must sit together in one section.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS, productId, createMonitoringAdapter, discoverDevices } from '../adapter.js';
import { arrangeSettings } from '../driver/arrange.js';

const quiet = { simulate: false, usbDiscovery: false, broadcastDiscovery: false };
const on = { ...quiet, simulate: true, refreshIntervalMs: 60_000, meterIntervalMs: 60_000 };
const deviceFor = (m) => ({ id: `sim:${m.id}`, product: productId(m), config: {}, transport: { kind: 'tcp', host: '127.0.0.1', port: 2101 } });
const isSquelch = (p) => /squelch|tsq|noisesq|ctcss/i.test(`${p.id} ${p.label}`);
// a section the user is shown open should not be a wall of settings
const MAX_OPEN_SECTION = 16;

test.after(async () => { await discoverDevices(quiet); });

for (const m of MODELS) {
  test(`${m.id}: settings are filed into sections that read well`, async () => {
    const a = createMonitoringAdapter(deviceFor(m), on);
    a.onState = () => {};
    a.onFatal = (e) => { throw e; };
    try {
      const { properties, propertyGroups } = await a.open();
      const ids = propertyGroups.map((g) => g.id);
      assert.equal(new Set(ids).size, ids.length, 'no section is declared twice');
      for (const g of propertyGroups) assert.ok(g.label?.trim(), `section ${g.id} has a title`);
      for (const p of properties) if (p.group) assert.ok(ids.includes(p.group), `${p.id} names a declared section (${p.group})`);
      for (const g of propertyGroups) {
        const rows = properties.filter((p) => p.group === g.id);
        if (g.id !== 'channel') assert.ok(rows.length > 0, `section "${g.label}" is not empty`);
      }

      // group and channel: a row of their own, group first
      for (const id of ['tuning', 'rxTuning']) {
        for (const scope of new Set(properties.filter((p) => p.group === id).map((p) => p.scope))) {
          const rows = properties.filter((p) => p.group === id && p.scope === scope);
          assert.equal(rows.length, 2, `${id} (${scope}) holds exactly the group and the channel`);
          assert.match(rows[0].label, /group/i, 'group on the left');
          assert.match(rows[1].label, /channel/i, 'channel on the right');
        }
      }

      // squelch: together in one section whenever there are two or more
      const squelch = properties.filter((p) => p.group === 'squelch');
      const strays = properties.filter((p) => isSquelch(p) && p.group !== 'squelch' && p.group !== 'presets' && p.role !== 'identify');
      if (squelch.length) assert.deepEqual(strays.map((p) => p.id), [], 'every squelch setting is in the Squelch section');
      assert.ok(squelch.every(isSquelch), 'the Squelch section holds squelch settings only');

      // no wall of settings left open: big sections start collapsed
      for (const g of propertyGroups) {
        // some settings are declared once per variant (visible for one input type only): count what is shown
        const n = new Set(properties.filter((p) => p.group === g.id).map((p) => `${p.scope}:${p.label}`)).size;
        if (!g.collapsed && !g.advanced) assert.ok(n <= MAX_OPEN_SECTION, `section "${g.label}" has ${n} settings and starts open`);
      }
      // within a section the settings are listed together, in section order
      const seen = [];
      for (const p of properties) if (!seen.length || seen[seen.length - 1] !== p.group) seen.push(p.group);
      assert.equal(new Set(seen).size, seen.length, 'each section is listed in one run');
    } finally {
      await a.close();
    }
  });
}

test('the arrangement files group and channel into a row of their own, in order, and leaves a lone squelch alone', () => {
  const mk = (id, label, group, scope = 'channel') => ({ id, label, group, scope, access: 'readWrite', value: { type: 'number' } });
  const groups = [{ id: 'channel', label: 'Channel' }, { id: 'rf', label: 'RF' }, { id: 'audio', label: 'Audio' }];
  const out = arrangeSettings([
    mk('channelName', 'Name', 'channel'), mk('level', 'Level', 'audio'), mk('memoryChannel', 'Memory channel', 'rf'),
    mk('toneSquelch', 'Tone squelch', 'rf'), mk('memoryGroup', 'Memory group', 'rf'), mk('mode', 'Mode', 'rf'),
  ], groups);
  assert.deepEqual(out.propertyGroups.map((g) => g.id), ['channel', 'tuning', 'rf', 'audio']);
  assert.deepEqual(out.properties.filter((p) => p.group === 'tuning').map((p) => p.id), ['memoryGroup', 'memoryChannel']);
  assert.equal(out.properties.find((p) => p.id === 'toneSquelch').group, 'rf', 'one squelch setting stays where it was');
  const two = arrangeSettings([mk('squelch', 'Squelch', 'rf'), mk('toneSquelch', 'Tone squelch', 'rf'), mk('mode', 'Mode', 'rf')], groups);
  assert.deepEqual(two.properties.filter((p) => p.group === 'squelch').map((p) => p.id), ['squelch', 'toneSquelch']);
  assert.deepEqual(two.propertyGroups.map((g) => g.id), ['channel', 'squelch', 'rf', 'audio']);
});
