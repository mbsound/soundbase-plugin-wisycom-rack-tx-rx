// How a unit's settings are laid out in the settings dialog.
//
// The dialog draws each section as a two-column grid, filling it row by row in the order the settings are
// listed. Two arrangements make the dialog easier to read, and are applied to every unit the same way:
//   - a section of its own for the group and the channel a receiver is tuned to, so the two sit side by
//     side on a row of their own (group on the left, channel on the right);
//   - a section of its own for every squelch setting, so they are found together.
// Sections that a unit's driver declares itself are kept as they are, and the new ones go straight after
// its "Channel" section.

const GROUP_IDS = new Set(['group', 'memoryGroup']);
const CHANNEL_IDS = new Set(['memoryChannel']);
const isSquelch = (p) => /squelch|tsq|noisesq|ctcss/i.test(p.id) || /squelch/i.test(p.label ?? '');

export const TUNING = { id: 'tuning', label: 'Group and channel' };
export const SQUELCH = { id: 'squelch', label: 'Squelch' };

/**
 * @param {object[]} properties  the unit's property descriptors
 * @param {object[]} groups      the unit's sections, in order
 * @returns {{ properties: object[], propertyGroups: object[] }}
 */
export function arrangeSettings(properties, groups) {
  const props = properties.map((p) => ({ ...p }));
  const claimed = new Set();

  // group and channel: only when the unit has both for the same scope
  for (const scope of new Set(props.map((p) => p.scope))) {
    const g = props.find((p) => p.scope === scope && GROUP_IDS.has(p.id) && p.group !== TUNING.id);
    const c = props.find((p) => p.scope === scope && CHANNEL_IDS.has(p.id) && p.group !== TUNING.id);
    if (g && c) {
      g.group = TUNING.id;
      c.group = TUNING.id;
      claimed.add(TUNING.id);
    }
  }

  // squelch: two or more settings are worth a section; one stays where the driver put it
  // (a unit whose settings come from a table already has its own Squelch section: nothing more is claimed)
  const squelch = props.filter((p) => p.role !== 'identify' && isSquelch(p) && !['presets', 'readings'].includes(p.group));
  if (squelch.length >= 2 && !props.some((p) => p.group === SQUELCH.id)) {
    for (const p of squelch) p.group = SQUELCH.id;
    claimed.add(SQUELCH.id);
  }

  const had = new Set(properties.map((p) => p.group).filter(Boolean));
  const nowUsed = new Set(props.map((p) => p.group).filter(Boolean));
  const out = groups.filter((g) => !had.has(g.id) || nowUsed.has(g.id) || g.id === 'channel');
  const have = new Set(out.map((g) => g.id));
  const added = [TUNING, SQUELCH].filter((g) => nowUsed.has(g.id) && !have.has(g.id)).map((g) => ({ ...g }));
  const at = out.findIndex((g) => g.id === 'channel') + 1;
  out.splice(at, 0, ...added);

  // each section's settings together, sections in order; settings with no section stay first
  const rank = new Map(out.map((g, i) => [g.id, i + 1]));
  const sorted = props.map((p, i) => [p, i]).sort((a, b) => (rank.get(a[0].group) ?? 0) - (rank.get(b[0].group) ?? 0) || a[1] - b[1]).map(([p]) => p);
  // group before channel in the tuning row, whatever order the driver listed them
  const tuning = sorted.filter((p) => p.group === TUNING.id);
  tuning.sort((a, b) => Number(CHANNEL_IDS.has(a.id)) - Number(CHANNEL_IDS.has(b.id)));
  let t = 0;
  const final = sorted.map((p) => (p.group === TUNING.id ? tuning[t++] : p));
  return { properties: final, propertyGroups: out };
}
