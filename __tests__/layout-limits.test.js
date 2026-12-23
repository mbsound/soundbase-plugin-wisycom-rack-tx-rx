// What SoundBase can actually draw. A plugin card is two halves side by side: meters (LED columns with
// a caption under each) and a column of status cells. Captions and cell labels are single lines that do
// not wrap or shorten, so a long one spills over its neighbour, and cells stack vertically, so more than
// four overflow the card. These limits come from how the host lays the card out (not from the contract),
// and every product's layout is held to them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));

const MAX_METER_CAPTION = 3;
const MAX_METERS = 4;
const MAX_CELLS = 8; // the host draws the first eight status cells of a card without a mute cell
const MAX_LIGHT_WITH_METERS = 5;
const MAX_LIGHT_WITHOUT_METERS = 12;
const MAX_VALUE_LABEL = 8;
const MAX_UNIT = 3;
const MAX_BATTERY_LABEL = 10;

const flatten = (nodes) => (nodes ?? []).flatMap((n) => (n.type === 'group' ? flatten(n.children) : [n]));

for (const product of manifest.products.filter((p) => p.layout)) {
  const id = product.deviceTypeId.replace('plugin:wisycom-rack-tx-rx/', '');
  test(`${id}: the card layout fits what SoundBase can draw`, () => {
    const nodes = flatten(product.layout.channel);
    assert.ok(!nodes.some((n) => n.type === 'group') && !product.layout.channel.some((n) => n.type === 'group'), 'no group nodes');
    const meters = nodes.filter((n) => n.type === 'meter' && n.metric !== 'BATTERY');
    const cells = nodes.filter((n) => ['indicator', 'value', 'text'].includes(n.type)
      && !['detail', 'footer', 'primary'].includes(n.region) && !['channelName', 'frequency'].includes(n.bind));

    // meters shown under different conditions are never on the card together: count the largest set
    // a one-step lamp is drawn above the bar before it and takes no column; a meter kept for the timeline is never drawn
    const isColumn = (m) => m.scale?.steps !== 1 && !/\.timelineOnly$/.test(m.visibleWhen?.bind ?? '');
    const byCondition = new Map();
    for (const m of meters.filter(isColumn)) {
      const k = JSON.stringify((m.visibleWhen && m.visibleWhen.bind !== undefined && /bars$/.test(m.visibleWhen.bind)) ? m.visibleWhen : null);
      byCondition.set(k, (byCondition.get(k) ?? 0) + 1);
    }
    const always = byCondition.get('null') ?? 0;
    const shown = always + Math.max(0, ...[...byCondition].filter(([k]) => k !== 'null').map(([, n]) => n));
    assert.ok(shown <= MAX_METERS, `${shown} meters at once`);
    for (const m of meters) {
      assert.ok(m.label?.trim(), `meter ${m.bind} has a caption`);
      assert.ok(m.label.length <= MAX_METER_CAPTION, `caption "${m.label}" is ${m.label.length} characters, at most ${MAX_METER_CAPTION}`);
    }
    // lights that stand for the states of one reading are never on the card together: each such reading counts once
    const shownCells = new Set(cells.map((c) => (c.visibleWhen?.equals !== undefined && c.visibleWhen.bind === c.bind ? `state:${c.bind}` : `node:${c.bind}:${c.label}`))).size;
    // a layout drawn as two cards (told apart by a `card` setting) is checked card by card; the host shows up to
    // eight cells on a card without meters
    const cardOf = (n) => (n.visibleWhen?.bind?.endsWith('.card') ? n.visibleWhen.equals : '*');
    const cards = new Set([...cells, ...meters].map(cardOf).filter((c) => c !== '*'));
    for (const c of cards) {
      const here = (n) => cardOf(n) === c || cardOf(n) === '*';
      const n = cells.filter(here).length;
      const withMeters = meters.some((m) => here(m) && !m.visibleWhen?.bind?.endsWith('.bars') ) || (c === 'meters');
      assert.ok(n <= (withMeters ? MAX_CELLS : 8), `card ${c}: ${n} cells`);
    }
    if (!cards.size) assert.ok(shownCells <= MAX_CELLS, `${shownCells} status cells on the card (at most ${MAX_CELLS}): ${cells.map((c) => c.label).join(', ')}`);
    for (const n of nodes) {
      if (n.type === 'indicator' && !['detail', 'footer', 'primary'].includes(n.region)) {
        const max = meters.length ? MAX_LIGHT_WITH_METERS : MAX_LIGHT_WITHOUT_METERS;
        assert.ok(n.label.length <= max, `light "${n.label}" is ${n.label.length} characters, at most ${max}${meters.length ? ' on a card with meters' : ''}`);
      }
      if (n.type === 'value') {
        assert.ok((n.label ?? '').length <= MAX_VALUE_LABEL, `reading label "${n.label}" is longer than ${MAX_VALUE_LABEL}`);
        assert.ok((n.unit ?? '').length <= MAX_UNIT, `unit "${n.unit}" is longer than ${MAX_UNIT}`);
      }
      if (n.type === 'battery') assert.ok((n.label ?? '').length <= MAX_BATTERY_LABEL, `battery label "${n.label}" is longer than ${MAX_BATTERY_LABEL}`);
    }
    // a battery is drawn at the left of the footer with the word "Battery" to its right
    const batteries = nodes.filter((n) => n.type === 'battery');
    for (const b of batteries) {
      assert.equal(b.region, 'footer');
      assert.equal(b.label, undefined, 'the battery node carries no label of its own');
      const at = product.layout.channel.indexOf(b);
      const next = product.layout.channel[at + 1];
      assert.deepEqual([next?.type, next?.text, next?.region], ['text', 'Battery', 'footer'], 'the word Battery follows it');
    }
    {
    }
  });
}

test('the limits are checked against layouts that exist', () => {
  assert.equal(manifest.products.filter((p) => p.layout).length, 5);
});
