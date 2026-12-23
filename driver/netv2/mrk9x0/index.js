// Wisycom MRK950 / MRK960 dual rack receivers (NETv2).
//
//   Mrk9x0Device    one receiver unit (two channels) at a base bus address
//   listReceivers   every unit on one link: the one on Ethernet and any chained behind it
//   MODELS          catalog entries for driver/models.js

export { Mrk9x0Device, UNIT_KEY, SETTINGS_KEY } from './device.js';
export { listReceivers, identifyAt, queryAddresses } from './rack.js';
export * as codec from './codec.js';

export const MODELS = [
  {
    id: 'mrk950', name: 'MRK950', displayName: 'Wisycom MRK950', family: 'mrk',
    ids: ['MRK950'], driver: 'mrk9x0', modelId: 1005, protocol: 'netv2', base: 1, channels: 2, status: 'mrk9x0',
    traits: { isReceiver: true, isRackDevice: true, channelCount: 2 },
  },
  {
    id: 'mrk960', name: 'MRK960', displayName: 'Wisycom MRK960', family: 'mrk',
    ids: ['MRK960'], driver: 'mrk9x0', modelId: 1004, protocol: 'netv2', base: 1, channels: 2, status: 'mrk9x0',
    traits: { isReceiver: true, isRackDevice: true, channelCount: 2 },
  },
];
