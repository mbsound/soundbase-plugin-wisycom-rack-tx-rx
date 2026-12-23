// The MPA221 family: its product entry and device class.

export { MpaDevice } from './device.js';

export const MODELS = [
  {
    id: 'mpa221', name: 'MPA221', displayName: 'Wisycom MPA221', family: 'mpa',
    ids: ['MPA221'], driver: 'mpa', channels: 2,
    // a name holds letters, digits, underscore, hyphen and space
    channelName: { maxLength: 12, allowsSpaces: true, allowedChars: '^[a-zA-Z0-9_\\- ]*$' },
    traits: { isTransmitter: true, isRackDevice: true, channelCount: 2 },
  },
];

export const FAMILY_NAMES = { mpa: 'MPA RF power amplifiers' };
