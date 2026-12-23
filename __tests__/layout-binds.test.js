// Every item in a product's card layout must bind to something that product's
// driver actually reports. Each product with a layout is run against its fake
// unit, and every bind path (and every visibleWhen path) is resolved against
// the state reported for channel 1, the way the host resolves it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Link } from '../driver/link.js';
import { MODELS } from '../driver/models.js';
import { layoutFor } from '../driver/layouts.js';
import { deviceClassFor } from '../driver/families.js';
import { MrkOldLink } from '../driver/mrkold/index.js';
import { startFakeUnit, receiverStatusBlock } from '../driver/fake/fake-unit.js';
import { startFakeMpa } from '../driver/fake/mpa-fake.js';
import { startMrk9x0Fake } from '../driver/fake/mrk9x0-fake.js';
import { startMrk920Fake } from '../driver/fake/mrk920-fake.js';

/** The host's bind resolution: longest key that exists first, so extension keys with dots match whole. */
function resolve(state, path) {
  let node = state, rest = path;
  while (rest) {
    if (node === null || typeof node !== 'object') return undefined;
    if (rest in node) return node[rest];
    let cut = -1;
    for (let i = rest.lastIndexOf('.'); i > 0; i = rest.lastIndexOf('.', i - 1)) {
      if (rest.slice(0, i) in node) { cut = i; break; }
    }
    if (cut === -1) return undefined;
    node = node[rest.slice(0, cut)];
    rest = rest.slice(cut + 1);
  }
  return node;
}

const rx14 = (n) => Buffer.concat([Buffer.alloc(2), ...Array.from({ length: n }, () => receiverStatusBlock({ battery: 80 }))]);

/** Starts the right fake for a model; resolves { port, close }. */
async function fakeFor(m) {
  switch (m.driver) {
    case 'mpa': return startFakeMpa();
    case 'mrk9x0': return startMrk9x0Fake({ units: [{ model: m.id }] });
    case 'mrk920': return startMrk920Fake({ present: [1, 2] });
    default: {
      // the MRK980 appends a link margin block per receiver after the receiver blocks
      const n = m.channels.length;
      const statusExt = Buffer.concat([rx14(n), ...Array.from({ length: n }, () => Buffer.from([0, 10, 20, 0, 0]))]);
      return startFakeUnit({ model: m.table, name: m.ids[0], statusExt });
    }
  }
}

const withLayout = MODELS.filter((m) => layoutFor(m));

test('every product has a card layout', () => {
  assert.deepEqual(withLayout.map((m) => m.id), MODELS.map((m) => m.id));
  assert.equal(withLayout.length, 5);
});

for (const m of withLayout) {
  test(`${m.id}: every layout item binds to a reported field`, async () => {
    const unit = await fakeFor(m);
    const host = '127.0.0.1';
    const link = m.protocol === 'mrkold'
      ? new MrkOldLink({ host, port: unit.port, timeoutMs: 300, tries: 1 })
      : new Link({ host, port: unit.port, timeoutMs: 400, tries: 1 });
    const state = {}; // key -> merged value
    const report = (key, value) => {
      const ch = value?.channels;
      if (ch) state[key] = { ...(state[key] ?? {}), ...Object.fromEntries(Object.entries(ch).map(([k, v]) =>
        [k, v !== null && typeof v === 'object' && !Array.isArray(v) ? { ...(state[key]?.[k] ?? {}), ...v } : v])) };
    };
    let dev;
    try {
      await link.connect();
      const Device = deviceClassFor(m);
      dev = new Device({ link, model: m, report, base: m.base });
      await dev.open?.();
      await dev.refresh();
      await dev.pollStatus?.();
      const channel = {};
      for (const [key, v] of Object.entries(state)) channel[key] = v[1];
      const binds = [];
      const walk = (nodes) => {
        for (const n of nodes ?? []) {
          if (n.visibleWhen?.bind) binds.push(n.visibleWhen.bind);
          if (n.visibleWhen && 'equals' in n.visibleWhen && resolve(channel, n.visibleWhen.bind) !== n.visibleWhen.equals) continue;
          if (n.bind) binds.push(n.bind);
          if (n.children) walk(n.children);
        }
      };
      walk(layoutFor(m).channel);
      assert.ok(binds.length > 0);
      const missing = binds.filter((b) => resolve(channel, b) === undefined);
      // a battery only exists while a transmitter reports one
      const allowed = new Set(['battery']);
      assert.deepEqual(missing.filter((b) => !allowed.has(b)), [], `${m.id}: not reported: ${missing.join(', ')} (reported: ${
        Object.entries(channel).map(([k, v]) => (v && typeof v === 'object' ? `${k}{${Object.keys(v).join(',')}}` : k)).join(' ')})`);
    } finally {
      try { await dev?.close?.(); } catch {}
      link.close();
      await unit.close();
    }
  });
}
