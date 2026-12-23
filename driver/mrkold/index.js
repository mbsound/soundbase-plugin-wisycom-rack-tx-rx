// Wisycom MRK920 rack receiver: a concentrator with up to eight receiver
// modules, on its own ASCII-addressed control protocol (not NETv2).
//
//   Mrk920Device     the unit as one SoundBase device, one channel per module slot
//   MrkOldLink       the TCP connection (serial request queue)
//   identifyMrkOld   asks a connected unit for its model name
//   MODELS           catalog entries for driver/models.js

import { CMD, CONCENTRATOR, NAME_SIZE, decodeId } from './codec.js';

export { Mrk920Device, UNIT_KEY, SETTINGS_KEY } from './device.js';
export { MrkOldLink, MrkOldError, DEFAULT_PORT } from './link.js';
export * as codec from './codec.js';
export { DEFAULT_PASSWORD } from './codec.js';

export const MODELS = [
  {
    id: 'mrk920', name: 'MRK920', displayName: 'Wisycom MRK920', family: 'mrk',
    driver: 'mrk920', protocol: 'mrkold', ids: ['MRK920'], channels: 8,
    // a receiver module's name is eight characters: what the unit stores and what a write carries
    nameMaxLength: NAME_SIZE,
    traits: { isReceiver: true, isRackDevice: true, channelCount: 8 },
  },
];

/**
 * Asks the concentrator (address '0') for its ID. Sent twice by default: a unit whose
 * input still holds a partial frame (from another protocol's probe) may drop the first.
 * @param {import('./link.js').MrkOldLink} link  a connected link
 * @returns {Promise<{ name: string, version?: string } | null>}
 */
export async function identifyMrkOld(link, { timeoutMs = 800, tries = 2 } = {}) {
  try {
    const r = await link.request(CONCENTRATOR, CMD.ID, null, { timeoutMs, tries });
    const id = decodeId(r?.payload);
    if (!id?.name || !/^[\x20-\x7e]+$/.test(id.name)) return null;
    return { name: id.name, ...(id.version ? { version: id.version } : {}) };
  } catch {
    return null;
  }
}
