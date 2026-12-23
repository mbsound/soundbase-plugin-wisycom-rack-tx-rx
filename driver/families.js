// Device classes for the families that are not run from a parameter table.
// models.js names one of these in a model's `driver`; a model without one is
// table-driven (driver/datalist/table-device.js).

import { TableDevice } from './datalist/table-device.js';
import { MpaDevice } from './netv2/mpa/index.js';
import { Mrk9x0Device } from './netv2/mrk9x0/index.js';
import { Mrk920Device, MrkOldLink } from './mrkold/index.js';

export const DRIVERS = {
  table: TableDevice,
  mpa: MpaDevice,
  mrk9x0: Mrk9x0Device,
  mrk920: Mrk920Device,
};

export function deviceClassFor(model) {
  return DRIVERS[model.driver ?? 'table'] ?? TableDevice;
}

/** The connection class a model's wire protocol needs (undefined: the standard Link). */
export const linkClassFor = (model) => (model?.protocol === 'mrkold' ? MrkOldLink : undefined);
