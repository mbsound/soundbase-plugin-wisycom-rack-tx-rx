// Finding the MRK950 / MRK960 receivers on one link.
//
// One Ethernet-connected unit can have others chained behind it over USB. All
// of them answer on the same TCP connection, each from its own bus
// address (its base address: the secondary processor, which answers ID).
//
//   1. NET query (0x11 [03]) to the broadcast address lists the bus addresses
//      in use: reply [03, n, address...]; [1] = 0xFF when the bus has not been
//      enumerated yet.
//   2. WHO (0x04) to each address: a two-byte reply with [0] = 1 is a processor
//      running its application.
//   3. ID (0x02) to those: a reply naming MRK950 or MRK960 is a receiver unit
//      whose base address is the one that answered.
//
// When the query lists nothing, the addresses a built bus hands out are asked
// directly. The bus is never re-enumerated from here (NET build reassigns the
// addresses of every unit on it).

import { BROADCAST } from '../../wire/netv2.js';
import { parseId } from '../../identify.js';
import { CMD, NET_SUB, ADDRESSES_PER_UNIT, FIRST_BASE } from './codec.js';

/** Addresses asked when the bus does not list itself: 1..16 where address % 4 is 1 or 3. */
export const FALLBACK_ADDRESSES = Array.from({ length: 16 }, (_, i) => i + 1).filter((a) => a % 4 === 1 || a % 4 === 3);

const MODEL_BY_NAME = { MRK950: 'mrk950', MRK960: 'mrk960' };

/** The bus addresses the unit lists, or null when it does not. */
export async function queryAddresses(link, { timeoutMs = 600 } = {}) {
  try {
    const p = await link.netv2(BROADCAST, CMD.NET, Buffer.from([NET_SUB.QUERY]), { tries: 1, timeoutMs });
    if (!p || p.length < 3 || p[1] === 0xff) return null;
    return [...new Set([...p.subarray(2)])].filter((a) => a > 0 && a < 0xfe).sort((x, y) => x - y);
  } catch {
    return null;
  }
}

/** Who and ID at one address: { base, name, model, ... } for a receiver, else null. */
export async function identifyAt(link, address, { timeoutMs = 600 } = {}) {
  const opts = { tries: 1, timeoutMs };
  try {
    const who = await link.netv2(address, CMD.WHO, null, opts);
    if (!who || who.length !== 2 || who[0] !== 1) return null;
    const id = parseId(await link.netv2(address, CMD.ID, null, opts));
    // the name as the unit gives it, to the letter
    const model = id && Object.hasOwn(MODEL_BY_NAME, id.name) ? MODEL_BY_NAME[id.name] : null;
    return model ? { base: address, model, ...id } : null;
  } catch {
    return null;
  }
}

/**
 * Every MRK950 / MRK960 on the link, first unit first.
 * @returns {Promise<Array<{ base: number, index: number, model: 'mrk950'|'mrk960', name: string, hwClass, hwRev, option }>>}
 */
export async function listReceivers(link, opts = {}) {
  const listed = await queryAddresses(link, opts);
  const candidates = listed?.length ? listed : FALLBACK_ADDRESSES;
  const found = [];
  for (const a of candidates) {
    if (found.some((r) => a >= r.base && a < r.base + ADDRESSES_PER_UNIT)) continue; // the unit's own processors
    const r = await identifyAt(link, a, opts);
    if (r) found.push(r);
  }
  return found.map((r, i) => ({ ...r, index: i + 1 }));
}

export { FIRST_BASE };
