// Every product this plugin provides (the Wisycom rack receivers and the rack RF power amplifier), and how each maps onto SoundBase.
//
//   id        product model id (deviceTypeId = plugin:wisycom-rack-tx-rx/<id>)
//   ids       names the unit reports in its ID reply
//   table     parameter table in driver/datalist/tables
//   channels  [{ name, frequency, index }] per SoundBase channel: the table keys
//             that carry the channel's name and tuned frequency (Hz), and the
//             array index the channel uses
//   status    status-block layout for meters (driver/status.js)
//   traits    the manifest traits for the product

const rx = (n, name = 'RxName', frequency = 'TunedFreq') =>
  Array.from({ length: n }, (_, i) => ({ name, frequency, index: i }));

export const MODELS = [
  {
    id: 'mrk980', status: 'rx14', name: 'MRK980', displayName: 'Wisycom MRK980', family: 'mrk',
    tuningConfig: 'mrk980', // how its configuration reply lists the tuning ranges
    ids: ['MRK980'], table: 'mrk980', channels: rx(2),
    traits: { isReceiver: true, isRackDevice: true, channelCount: 2 },
  },
];

import { MODELS as MPA_MODELS } from './netv2/mpa/index.js';
import { MODELS as MRK9X0_MODELS } from './netv2/mrk9x0/index.js';
import { MODELS as MRK920_MODELS } from './mrkold/index.js';
MODELS.push(...MRK9X0_MODELS, ...MRK920_MODELS, ...MPA_MODELS);

export const FAMILY_NAMES = {
  mrk: 'MRK rack receivers',
  mpa: 'MPA RF power amplifiers',
};

export const PLUGIN_ID = 'wisycom-rack-tx-rx';
export const productId = (m) => `plugin:${PLUGIN_ID}/${m.id}`;

/** SoundBase channel count of a model (table models list their channels, driver models give a number). */
export const channelCountOf = (m) => m.traits?.channelCount ?? (Array.isArray(m.channels) ? m.channels.length : m.channels ?? 0);

const byIdName = new Map();
for (const m of MODELS) for (const n of m.ids) byIdName.set(n, m);

/** The model a unit's ID reply names, or null. The name has to be one of a model's `ids` exactly, letter case included. */
export function modelFromIdName(name) {
  return byIdName.get(String(name ?? '')) ?? null;
}

export const modelById = (id) => MODELS.find((m) => m.id === id) ?? null;
export const modelByProduct = (product) => MODELS.find((m) => productId(m) === product) ?? null;

// What a unit's network module calls its product (in the reply to a discovery request), and the model that is.
// A unit is taken up only when its product is one of these: other units belong to other software.
const NET_PRODUCTS = { 'MRK980': 'mrk980', 'MRK950': 'mrk950', 'MRK960': 'mrk960', 'MRK920': 'mrk920', 'MPA221': 'mpa221' };

/** The model a network module's product name stands for (the exact name, letter case included), or null when it is not one of this plugin's. */
export const netModelFor = (product) => MODELS.find((m) => m.id === NET_PRODUCTS[String(product ?? '')]) ?? null;
