// Writes the manifest's products, stateKeys and config fields from
// driver/models.js, so the catalog and the manifest cannot drift apart.
//   npm run sync-products

import { readFileSync, writeFileSync } from 'node:fs';
import { MODELS, FAMILY_NAMES, PLUGIN_ID, productId, channelCountOf } from '../driver/models.js';
import { loadTable } from '../driver/datalist/datalist.js';
import { layoutFor } from '../driver/layouts.js';

const path = new URL('../soundbase-plugin.json', import.meta.url);
const m = JSON.parse(readFileSync(path, 'utf8'));

m.name = 'Wisycom Rack Tx Rx';
m.contract = { core: '1.6', modules: { ChannelMonitoring: '1.3', PropertyControl: '1.1' } };

m.products = MODELS.map((model) => {
  const nameKey = Array.isArray(model.channels) ? model.channels[0]?.name : null;
  const nameP = nameKey && model.table && loadTable(model.table).params.find((p) => p.k === nameKey);
  const caps = { deviceProperties: true };
  if (model.capabilities) Object.assign(caps, model.capabilities);
  else {
    if (channelCountOf(model)) Object.assign(caps, { name: true, frequency: true });
    if (model.status || model.driver) caps.meters = true;
    if (model.battery) caps.battery = true;
  }
  if (model.status === 'rx14') caps.battery = true;
  if (model.id === 'mrk980') delete caps.frequency;
  const product = {
    deviceTypeId: productId(model),
    manufacturer: { id: 'wisycom', name: 'Wisycom' },
    // SoundBase writes the manufacturer in front of the model's display name, so the name leaves it out
    model: { id: model.manifest?.id ?? model.id, name: model.manifest?.name ?? model.name, displayName: model.manifest?.displayName ?? model.displayName.replace(/^Wisycom /, '') },
    family: { id: `wisycom-${model.family}`, name: `Wisycom ${FAMILY_NAMES[model.family] ?? model.family}` },
    capabilities: caps,
    traits: { ...model.traits },
  };
  if (model.channelName) product.channelName = { ...model.channelName };
  else if (channelCountOf(model)) {
    product.channelName = { maxLength: nameP?.len ?? model.nameMaxLength ?? 12, allowsSpaces: true, allowedChars: '^[\\x20-\\x7E]*$' };
  }
  const layout = layoutFor(model);
  if (layout) product.layout = structuredClone(layout);
  return product;
});

m.stateKeys = [
  'connection',
  'deviceName',
  'matrixZones',
  'serial',
  'channelName',
  'frequency',
  'meters',
  'battery',
  'slotBattery',
  'slotTypes',
  'txPower',
  'rfState',
  { key: `x.${PLUGIN_ID}.unit`, scope: 'device', op: 'merge' },
  { key: `x.${PLUGIN_ID}.settings`, scope: 'channel', op: 'merge' },
];

m.deviceConfigFields = [
  { id: 'host', manualOnly: true, type: 'textinput', label: 'IP address', help: 'The address of the unit\'s Ethernet port.' },
  { id: 'port', manualOnly: true, type: 'number', label: 'Data port', default: 2101, min: 1, max: 65535, step: 1, help: 'The data port of the unit\'s Ethernet module. 2101 unless it was changed.' },
  { id: 'password', manualOnly: true, type: 'textinput', label: 'Unit password', help: 'Only for a unit whose password was changed. Leave blank otherwise.' },
];

m.pluginConfigFields = [
  {
    id: 'discoveryNote', type: 'static-text',
    label: 'Wisycom rack receivers (MRK980, MRK960, MRK950) and the MPA221 amplifier on this computer\'s network are found automatically. A unit takes one controller at a time: add each unit in one place only.',
  },
  { id: 'addresses', type: 'textinput', label: 'Additional unit addresses', default: '', help: 'Comma-separated IP addresses to ask directly, for units on another subnet.' },
  { id: 'networkInterface', type: 'textinput', label: 'Network adapter', default: '', help: 'Limit discovery to one adapter, by name (en0) or IPv4 address. Blank: every adapter.' },
  { id: 'broadcastDiscovery', type: 'checkbox', label: 'Search the local network', default: true },
  { id: 'digiDiscovery', type: 'checkbox', label: 'Search for MRK920 racks', default: false, help: 'Finds MRK920 racks on the network and asks each one what it is. This search cannot tell whether another controller is connected to a rack, so leave it off while one is.' },
  { id: 'diagnosticLogging', type: 'checkbox', label: 'Field diagnostic logs', default: false, help: 'Reconnect the unit to start a local capture. The plugin log shows the file path.' },
  { id: 'simulate', type: 'checkbox', label: 'Simulated units (for checking settings and card layouts)', default: false, help: 'Adds one simulated unit for every supported product, each at its own address starting 127.0.11.1, so every card and settings dialog can be looked at with nothing attached. Simulated units are not real: their values only change when you change them here.' },
  { id: 'port', type: 'number', label: 'Default data port', default: 2101, min: 1, max: 65535, step: 1 },
  { id: 'meterIntervalMs', type: 'number', label: 'Meter interval', unit: 'ms', default: 250, min: 100, max: 5000, step: 50, help: 'How often RF and audio levels are read.' },
  { id: 'refreshIntervalMs', type: 'number', label: 'Refresh interval', unit: 'ms', default: 5000, min: 1000, max: 60000, step: 500, help: 'How often every setting is read again.' },
];

writeFileSync(path, JSON.stringify(m, null, 2) + '\n');
console.log(`[sync-products] ${m.products.length} products written`);
