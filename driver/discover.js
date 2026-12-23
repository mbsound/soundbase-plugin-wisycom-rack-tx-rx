// Asking a unit what it is. An MRK950 or MRK960 answers for itself and for the
// receivers chained behind it; an MRK920 is asked in its own protocol.

import { Link } from './link.js';
import { identify } from './identify.js';
import { modelFromIdName, modelById, productId } from './models.js';
import { listReceivers } from './netv2/mrk9x0/rack.js';
import { MrkOldLink, identifyMrkOld } from './mrkold/index.js';

async function closeProbe(link) {
  const socket = link.socket;
  const closed = socket && (!socket.destroyed || socket.closed === false)
    ? new Promise((resolve) => socket.once('close', resolve)) : Promise.resolve();
  link.close();
  await closed;
}

/**
 * Connects briefly to one unit and closes again.
 * @returns {Promise<Array<{ port: number, model: object, product: string, slot?: number }>>}
 *   the unit itself first, then any slot modules; [] when nothing answers
 */
export async function probeUnit(ip, port, { timeoutMs = 700, connectTimeoutMs = 1500, path = null } = {}) {
  const link = new Link(path ? { path, timeoutMs, tries: 1 } : { host: ip, port, timeoutMs, tries: 1, connectTimeoutMs });
  try {
    await link.connect();
    const id = await identify(link, { timeoutMs });
    const model = id && modelFromIdName(id.name);
    if (!model) {
      // units on a bus with no processor at address 0 (MRK950 / MRK960 and the receivers chained behind one)
      const rx = await listReceivers(link, { timeoutMs }).catch(() => []);
      if (rx.length) {
        return rx.map((r) => {
          const m = modelById(r.model);
          return m && { port, model: m, product: productId(m), address: r.base, chainIndex: r.index };
        }).filter(Boolean);
      }
      // older racks speak their own protocol (MRK920)
      if (!path && !id) {
        // the first connection has to be closed before the unit is asked in its own protocol
        await closeProbe(link);
        return await probeMrkOld(ip, port, { timeoutMs, connectTimeoutMs });
      }
      return [];
    }
    return [{ port, model, product: productId(model) }];
  } catch {
    return [];
  } finally {
    await closeProbe(link);
  }
}

/** Asks a unit behind a Digi module (MRK920) what it is, in its own protocol only. */
export async function probeMrkOld(ip, port, { timeoutMs = 700, connectTimeoutMs = 1500 } = {}) {
  const link = new MrkOldLink({ host: ip, port, timeoutMs, tries: 1, connectTimeoutMs });
  try {
    await link.connect();
    const id = await identifyMrkOld(link);
    const model = id && modelFromIdName(id.name);
    return model ? [{ port, model, product: productId(model) }] : [];
  } catch {
    return [];
  } finally {
    await closeProbe(link);
  }
}
