// Both formats can parse the same bytes. A connection reads what arrives in the
// command set it speaks (driver/link.js); classify() is for a connection nothing
// has been sent on yet: it prefers the interpretation addressed to the controller
// when only one has that destination, and otherwise the caller's preference.

import * as netv2 from './netv2.js';
import * as netv21 from './netv21.js';

export function classify(message, prefer = 'netv21') {
  const v2 = netv2.parse(message);
  const v21 = netv21.parse(message);
  if (!v2) return v21;
  if (!v21) return v2;
  const v2ToPc = v2.dst === netv2.PC_ADDRESS;
  const v21ToPc = v21.dst === netv21.PC_ADDRESS;
  if (v2ToPc !== v21ToPc) return v2ToPc ? v2 : v21;
  return prefer === 'netv2' ? v2 : v21;
}

export const RESPONSE_CODES = Object.freeze({
  0: 'OK',
  1: 'network error',
  2: 'network busy',
  3: 'invalid size',
  4: 'invalid payload message size',
  5: 'bad checksum',
  6: 'unknown command',
  7: 'not supported',
  8: 'invalid parameter',
  9: 'closed',
  10: 'execution error',
  11: 'busy',
  12: 'invalid address',
  13: 'timeout',
  14: 'execution not allowed',
  15: 'wrong message size',
  16: 'parameter locked',
  17: 'OK, pending',
});

export function describeCode(code) {
  return RESPONSE_CODES[code] ?? `response code ${code}`;
}
