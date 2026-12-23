// Asking a connected unit what it is.
//
// ID (NETv2 0x02, or NETv21 group 0 command 2) answers with the model name in
// the first seven bytes, then option, hardware class and hardware revision: ten
// bytes at least.

import { CMD } from './wire/netv2.js';
import { GROUP, SYSTEM } from './wire/netv21.js';

export function parseId(payload) {
  if (!payload || payload.length < 10) return null;
  const name = payload.subarray(0, 7).toString('latin1').replace(/[\0 ]+$/, ''); // zero bytes and spaces at the end are padding
  return {
    name,
    option: payload[7],
    hwClass: payload[8],
    hwRev: payload[9],
  };
}

const ASK = {
  netv2: (link, dst, opts) => link.netv2(dst, CMD.ID, null, opts),
  netv21: (link, dst, opts) => link.netv21(dst, GROUP.SYSTEM, SYSTEM.ID, null, opts),
};

/**
 * Asks what a unit is. An unknown unit is asked in NETv2 first, then NETv21; a unit whose
 * protocol is known is asked only in that one. Resolves { name, protocol, ... } or null.
 */
export async function identify(link, { dst = 0, timeoutMs = 800, protocols = ['netv2', 'netv21'] } = {}) {
  const opts = { timeoutMs, tries: 1 };
  for (const protocol of protocols) {
    try {
      const id = parseId(await ASK[protocol](link, dst, opts));
      if (id?.name) return { ...id, protocol };
    } catch {}
  }
  return null;
}

/**
 * A version reply. Three layouts:
 *   [rc, minor, major, ...]              the patch number is always 0 (any bytes after the third are not part of it)
 *   [rc, patch, minor, major, flags]     only for a model that uses it (opts.fiveByte), and only when the reply
 *                                        is exactly five bytes
 *   [rc, minor, major, patch, ...]       only for a model that uses it (opts.patchLast), and only when the reply
 *                                        is longer than four bytes
 * A reply of another length from such a model is read in the first layout.
 * rc 255 marks a release. Returns { major, minor, patch, rc, text } or null.
 */
export function decodeVersion(p, start = 0, { fiveByte = false, patchLast = false } = {}) {
  if (!p || p.length - start < 3) return null;
  const rc = p[start];
  const five = fiveByte && p.length - start === 5;
  const last = !five && patchLast && p.length - start > 4;
  const patch = five ? p[start + 1] : last ? p[start + 3] : 0;
  const minor = five ? p[start + 2] : p[start + 1];
  const major = five ? p[start + 3] : p[start + 2];
  return { major, minor, patch, rc, text: `${major}.${minor}.${patch}${rc !== 0xff ? `-rc${rc}` : ''}` };
}

/**
 * True when a session-open reply says the session is open: exactly one byte, with bit 0 clear.
 */
export const sessionOpened = (reply) => !!reply && reply.length === 1 && (reply[0] & 1) === 0;

/** The unit's application firmware version as { major, minor, patch, rc, text }, or null. */
export async function firmwareVersionOf(link, protocol, dst = 0, opts = {}) {
  try {
    const p = protocol === 'netv21'
      ? await link.netv21(dst, GROUP.SYSTEM, SYSTEM.APP_VERSION, null, { tries: 1 })
      : await link.netv2(dst, CMD.APP_VERSION, null, { tries: 1 });
    return decodeVersion(p, 0, opts);
  } catch {
    return null;
  }
}

/** The unit's application firmware version as text, or null. */
export async function firmwareVersion(link, protocol, dst = 0) {
  try {
    const p = protocol === 'netv21'
      ? await link.netv21(dst, GROUP.SYSTEM, SYSTEM.APP_VERSION, null, { tries: 1 })
      : await link.netv2(dst, CMD.APP_VERSION, null, { tries: 1 });
    return decodeVersion(p)?.text ?? null;
  } catch {
    return null;
  }
}
