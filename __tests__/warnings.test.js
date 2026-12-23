// Warnings that arise after a device was opened reach the host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonitoringAdapter } from '../adapter.js';
import { startFakeMpa } from '../driver/fake/mpa-fake.js';
import * as c from '../driver/netv2/mpa/codec.js';

async function until(check, what, ms = 15_000) {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('a store command the unit refuses after open is passed on as a warning, and withdrawn when a later one succeeds', async () => {
  const unit = await startFakeMpa();
  const adapter = createMonitoringAdapter(
    { id: `net:127.0.0.1:${unit.port}`, product: 'plugin:wisycom-rack-tx-rx/mpa221', config: {} },
    { refreshIntervalMs: 1000, meterIntervalMs: 60_000 },
  );
  const sets = [];
  adapter.onWarnings = (list) => sets.push(list.map((w) => w.id));
  try {
    await adapter.open();
    assert.deepEqual(sets, [], 'nothing to warn about at open');
    unit.intercept = (req) => (req.cmd === c.CMD.SAVE ? [8] : undefined);
    await adapter.setProperty({ propertyId: 'remoteLock', value: true });
    await until(() => sets.some((s) => s.includes('settings-not-stored')), 'the warning');
    unit.intercept = undefined;
    await adapter.setProperty({ propertyId: 'remoteLock', value: false });
    await until(() => sets.at(-1).length === 0, 'the warning to be withdrawn');
  } finally {
    await adapter.close();
    await unit.close();
  }
});
