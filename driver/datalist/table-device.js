// A unit run entirely from its parameter table: every user parameter becomes a
// SoundBase property, the table keys named in the model's `channels` feed the
// channel name and frequency, and a slow refresh keeps the picture current.

import { DataListClient, encodeValue, clampValue, loadTable, supportedBy } from './datalist.js';
import { decodeStatusExt } from '../status.js';
import { GROUP, SYSTEM } from '../wire/netv21.js';
import { decodeTuningConfig } from './tuning.js';
import { sectionFor, sectionsOf, labelFor } from './sections.js';
import {
  companderName, fittedCompanders, companderChoices, companderTakesBand, companderTakesTsq, companderListed,
  ZONING_INPUTS, ZONING_SINCE, DC_ALARM_MIN_V, opticalText, tunedText, noiseSquelchText, BAND, TSQ,
} from './mrk980-card.js';

/** Quiet time after the last write before the unit is told to store its settings. */
export const SAVE_DELAY_MS = 700;
/** Arrays longer than this (presets, clone slots) show only their first SHOWN_OF_BIG_ARRAY elements. */
const BIG_ARRAY = 8;
const SHOWN_OF_BIG_ARRAY = 4;

/** Channel memory of the receivers that tune from it: ordinary groups are 0..39, group 100 is the sync group. */
const ORDINARY_GROUPS = 40;
const SYNC_GROUP = 100;
const MEMORY_STEP_HZ = 250;
const SLOT_CMD = 0;
/** A whole group in one reply: its number, flags, an 8-character name and a 32-character description, then 4 bytes for each channel. */
const FULL_GROUP_CMD = 2;
const GROUP_HEADER_BYTES = 42;
const SLOT_BYTES = 4;
const MEMORY_CHANNELS = 60;
const SELECT_SLOT_CMD = 8;
/** The channel byte of a selection that has no channel (the sync group). */
const NO_CHANNEL = 0xff;
/** Settling time after a slot is stored and after it is selected. */
export const RETUNE_SETTLE_MS = 100;
export const RETUNE_PROPERTY = 'allowMemoryRetune';
export const DC_ALARM_PROPERTY = 'ExtBatAlarmEn';
/** The first firmware whose status carries the subcarrier indication. */
const SUBCARRIER_SINCE = '1.15-rc21';

export const UNIT_KEY = 'x.wisycom-rack-tx-rx.unit';
export const SETTINGS_KEY = 'x.wisycom-rack-tx-rx.settings';

const propId = (key, i) => key.replace(/[^A-Za-z0-9]+/g, '_') + (i === undefined ? '' : `_${i + 1}`);
const ref = (p) => `${p.d}:${p.id}`;

/** How a parameter's value is shown: enum labels, booleans and numbers as they are. */
function toDisplay(p, v) {
  if (v === null || v === undefined) return null;
  if (p.enum) return p.enum.find((e) => e[0] === v)?.[1] ?? String(v);
  return v;
}

function fromDisplay(p, v) {
  if (p.enum) {
    const hit = p.enum.find((e) => e[1] === v || e[0] === v || String(e[0]) === String(v));
    return hit ? hit[0] : clampValue(p, v);
  }
  return clampValue(p, v);
}

function valueDescriptor(p) {
  if (p.enum) return { type: 'enum', options: p.enum.map((e) => e[1]) };
  if (p.bool) return { type: 'boolean' };
  if (p.t === 'str' || p.text) return { type: 'string', maxLength: p.len ?? 32 };
  const d = { type: 'number' };
  if (p.min !== undefined) d.min = p.min;
  if (p.max !== undefined) d.max = p.max;
  if (p.step || p.res) d.step = p.step ?? p.res;
  if (p.u && p.u !== 'bool') d.unit = p.u;
  return d;
}

const groupOf = (p) => sectionFor(p).id;

export class TableDevice {
  /**
   * @param {object} o
   * @param {import('../link.js').Link} o.link
   * @param {object} o.model   entry from driver/models.js
   * @param {(key: string, value: any) => void} o.report
   * @param {number} [o.dst]   bus address of the unit's main processor
   * @param {{ major: number, minor: number, patch?: number, rc?: number } | null} [o.firmware]  the unit's application version
   * @param {number} [o.saveDelayMs]  quiet time after the last write before the unit stores its settings
   * @param {{ min: number, max: number }[]} [o.tuneRanges]  the receivers' tuning ranges in Hz (default: read from the unit's configuration)
   * @param {number} [o.pllStepHz]  the receivers' tuning step in Hz, given together with tuneRanges (default: read from the unit's configuration)
   * @param {number} [o.settleMs]  wait after a channel-memory store and after a slot selection
   */
  constructor({ link, model, report, dst = 0, firmware = null, saveDelayMs = SAVE_DELAY_MS, tuneRanges = null, pllStepHz = null, settleMs = RETUNE_SETTLE_MS }) {
    this.link = link;
    this.model = model;
    this.report = report;
    this.firmware = firmware;
    this.saveDelayMs = Math.max(500, saveDelayMs);
    this.table = loadTable(model.table);
    this.client = new DataListClient(link, { dst, littleEndian: true });
    this.channelCount = model.channels.length;
    this.values = new Map(); // `${domain}:${id}#${index}` -> engineering value
    this.saveTimer = null;
    this.tuneRanges = tuneRanges ?? null;
    this.tuneGiven = tuneRanges !== null;
    this.pllStepHz = pllStepHz > 0 ? pllStepHz : null; // the units' tuning grid, from the configuration reply
    this.settleMs = settleMs;
    this.allowRetune = false; // runtime only: never kept, false whenever the device is opened
    this.targets = new Map(); // channel number -> what the receiver's selected channel-memory slot is
    this.settings = new Map(); // channel number -> the receiver's settings as last reported
    this.lastMeters = new Map(); // channel number -> the receiver's last reading
    this.retuneChain = Promise.resolve();
    this.companders = null; // the compander numbers the unit lists as fitted, once read
    this.alarmV = null; // the external DC alarm threshold last seen or entered, kept while the alarm is off
    this.#plan();
    this.memoryTuned = this.#usesChannelMemory(this.byKey.get(model.channels[0]?.frequency));
  }

  /** A new session starts with retuning off. */
  open() {
    this.allowRetune = false;
    this.lastMeters.clear();
  }

  /** Reads the tuning ranges and PLL step from the unit's configuration, once; a failed read is tried again on the next refresh. */
  async #readTuning() {
    if (this.tuneGiven || !this.memoryTuned || !this.model.tuningConfig || this.tuningRead) return;
    try {
      const reply = await this.link.netv21(this.client.dst, GROUP.SYSTEM, SYSTEM.CONFIG, null, { tries: 1, timeoutMs: 800 });
      const cfg = decodeTuningConfig(reply, this.model.tuningConfig);
      if (cfg) {
        this.tuneRanges = cfg.ranges;
        this.pllStepHz = cfg.pllStepHz > 0 ? cfg.pllStepHz : null;
        this.tuningRead = true;
      }
    } catch {
      // unknown ranges: retuning stays refused until a later refresh reads them
    }
  }

  /** Sorts the table into channel-scoped, device-scoped and core-mapped entries. */
  #plan() {
    const coreKeys = new Set(this.model.channels.flatMap((c) => [c.name, c.frequency]));
    const n = this.channelCount;
    // property ids: the key made safe, kept as it always was; a parameter whose id is taken
    // (two keys that differ only in punctuation, one key in two domains) gets its address added
    const used = new Set(['channelName', 'frequency', 'retuneTarget', 'tuned', 'nsq', DC_ALARM_PROPERTY, RETUNE_PROPERTY, ...ZONING_INPUTS.map((z) => z[0])]);
    const unique = (base, p) => {
      let id = base;
      if (used.has(id)) id = `${base}_${p.d}_${p.id}`;
      for (let k = 2; used.has(id); k++) id = `${base}_${p.d}_${p.id}_${k}`;
      used.add(id);
      return id;
    };
    this.channelEntries = []; // { p, id }
    this.deviceEntries = []; // { p, index, id }
    for (const p of this.table.params) {
      if (!this.#offered(p)) continue;
      if (p.t === 'bin' || p.t === 'u64' || p.t === 'i64') continue;
      // not shown as settings: entries marked hidden, and the zoning inputs word (offered as one switch per input)
      if (p.hide || p.k === 'ZoningRxEn') continue;
      if (coreKeys.has(p.k)) continue;
      const count = Math.max(1, p.n ?? 1);
      if (n > 1 && count === n) this.channelEntries.push({ p, id: unique(propId(p.k), p) });
      else if (count > 1) {
        const shown = count > BIG_ARRAY ? SHOWN_OF_BIG_ARRAY : Math.min(count, 32);
        for (let i = 0; i < shown; i++) this.deviceEntries.push({ p, index: i, id: unique(propId(p.k, i), p) });
      } else this.deviceEntries.push({ p, index: 0, id: unique(propId(p.k), p) });
    }
    if (n === 1) {
      // a one-channel unit keeps its per-channel settings on the channel tab
      this.channelEntries = this.deviceEntries.filter((e) => e.index === 0 && (e.p.n ?? 1) === 1).map(({ p, id }) => ({ p, id }));
      this.deviceEntries = this.deviceEntries.filter((e) => (e.p.n ?? 1) > 1);
    }
    this.byKey = new Map();
    for (const p of this.table.params) if (!this.byKey.has(p.k)) this.byKey.set(p.k, p);
    this.propsById = new Map();
    for (const e of this.deviceEntries) this.propsById.set(e.id, { p: e.p, index: e.index, scope: 'device' });
    for (const e of this.channelEntries) this.propsById.set(e.id, { p: e.p, scope: 'channel' });
  }

  properties() {
    const out = [];
    const nameP = this.model.channels[0] && this.byKey.get(this.model.channels[0].name);
    if (this.channelCount) {
      out.push({
        id: 'channelName', label: 'Name', group: 'channel', scope: 'channel',
        access: nameP && nameP.a !== 'r' ? 'readWrite' : 'readOnly',
        stateBinding: { key: 'channelName' },
        value: { type: 'string', maxLength: nameP?.len ?? 12 },
      });
      const fP = this.byKey.get(this.model.channels[0].frequency);
      if (this.model.channels[0].frequency) out.push({
        id: 'frequency', label: 'Frequency', group: 'channel', scope: 'channel',
        access: fP && fP.a !== 'r' ? 'readWrite' : 'readOnly',
        stateBinding: { key: 'frequency' },
        value: this.#frequencyDescriptor(fP),
      });
      if (this.memoryTuned) out.push({
        id: 'retuneTarget', label: 'Retuning stores in', group: 'channel', scope: 'channel', access: 'readOnly',
        stateBinding: { key: SETTINGS_KEY, path: ['retuneTarget'] },
        value: { type: 'string', maxLength: 80 },
      });
    }
    for (const { p, id } of this.channelEntries) {
      // the compander is chosen by name from the ones the unit lists as fitted; with no list, or an empty one, it is only shown
      const compander = p.k === 'Compander';
      const choose = compander && this.companders?.length > 0;
      const value = compander
        ? (choose ? { type: 'enum', options: companderChoices(this.companders).map((e) => e[1]) } : { type: 'string', maxLength: 16 })
        : valueDescriptor(p);
      out.push({
        id, label: p.label ?? labelFor(p), group: groupOf(p), scope: 'channel',
        access: p.a === 'r' || (compander && !choose) ? 'readOnly' : 'readWrite',
        stateBinding: { key: SETTINGS_KEY, path: [id] },
        value,
      });
    }
    if (this.memoryTuned) out.push({
      id: RETUNE_PROPERTY, label: "Allow retuning (overwrites the receiver's selected channel)", group: 'channel', scope: 'device', access: 'readWrite',
      stateBinding: { key: UNIT_KEY, path: [RETUNE_PROPERTY] },
      value: { type: 'boolean' },
    });
    for (const e of this.deviceEntries) {
      // an entry with several values may name each of them; otherwise they are numbered
      const label = e.p.labels?.[e.index] ?? (e.p.label ?? labelFor(e.p)) + ((e.p.n ?? 1) > 1 ? ` ${e.index + 1}` : '');
      // the external DC alarm: a switch, then its threshold
      if (e.p.k === 'ExtBatAlarmTh') out.push({
        id: DC_ALARM_PROPERTY, label: 'External DC alarm', group: groupOf(e.p), scope: 'device', access: 'readWrite',
        stateBinding: { key: UNIT_KEY, path: [DC_ALARM_PROPERTY] },
        value: { type: 'boolean' },
      });
      out.push({
        id: e.id, label, group: groupOf(e.p), scope: 'device',
        access: e.p.a === 'r' ? 'readOnly' : 'readWrite',
        stateBinding: { key: UNIT_KEY, path: [e.id] },
        value: valueDescriptor(e.p),
      });
    }
    // zoning: one switch for each input a receiver can be enabled on
    const zoning = this.#zoningParam();
    if (zoning) for (const [id, label] of ZONING_INPUTS) out.push({
      id, label, group: groupOf(zoning), scope: 'device', access: 'readWrite',
      stateBinding: { key: UNIT_KEY, path: [id] },
      value: { type: 'boolean' },
    });
    // settings are listed section by section, in the order the sections appear, so each section's rows sit together
    const order = new Map(this.propertyGroups().map((g, i) => [g.id, i]));
    return out.map((x, i) => [x, i]).sort((a, b) => (order.get(a[0].group) ?? 99) - (order.get(b[0].group) ?? 99) || a[1] - b[1]).map(([x]) => x);
  }

  #frequencyDescriptor(fP) {
    const ranges = this.#ranges();
    if (this.memoryTuned && ranges.length) {
      const d = { type: 'number', min: Math.min(...ranges.map((r) => r.min)) / 1e6, max: Math.max(...ranges.map((r) => r.max)) / 1e6, unit: 'MHz' };
      // the step is the unit's own tuning step; none is given while it is not known
      if (this.pllStepHz) d.step = this.pllStepHz / 1e6;
      return d;
    }
    const d = { type: 'number', min: fP?.min ? fP.min / 1e6 : 0, max: fP?.max ? Math.min(fP.max / 1e6, 2000) : 2000, unit: 'MHz' };
    // a receiver that tunes from its channel memory has its own step, not known until its configuration is read
    if (!this.memoryTuned) d.step = 0.005;
    return d;
  }

  #ranges() {
    return (this.tuneRanges ?? []).filter((r) => Number.isFinite(r?.min) && Number.isFinite(r?.max) && r.max >= r.min);
  }

  propertyGroups() {
    // only the settings that are listed: some table entries (blobs, 64-bit values, the channel's name and frequency) never are
    const listed = [...this.channelEntries.map((e) => e.p), ...this.deviceEntries.map((e) => e.p)];
    return [{ id: 'channel', label: 'Channel' }, ...sectionsOf(listed)];
  }

  /**
   * Where a parameter is asked for on the bus. A receiver's own settings are read at the receiver's address;
   * every setting is written at the main address, where the index in the parameter's address picks the receiver.
   */
  #dstFor(p, index, channelScoped, write = false) {
    if (p.wdst !== undefined) return p.wdst;
    return channelScoped && p.rx && !write ? 1 + index : this.client.dst;
  }

  /** A setting the unit's firmware has. The zoning settings are offered from the firmware that has zoning as a whole. */
  #offered(p) {
    if (!supportedBy(p, this.firmware)) return false;
    return !p.k.startsWith('Zoning') || supportedBy({ ver: ZONING_SINCE }, this.firmware);
  }

  /** The zoning inputs word, when the unit has it. */
  #zoningParam() {
    const p = this.byKey.get('ZoningRxEn');
    return p && this.#offered(p) ? p : null;
  }

  /** A compander number as text: its name (with the number where two fitted ones share a name). */
  #companderLabel(id) {
    return (this.companders && companderChoices(this.companders).find((e) => e[0] === id)?.[1]) ?? companderName(id);
  }

  /** How a value is shown. */
  #show(p, v) {
    if (v === null || v === undefined) return null;
    if (p.k === 'Compander') return this.#companderLabel(v);
    return toDisplay(p, v);
  }

  /** Reads which companders the unit lists as fitted; a failed or short read keeps what was known. */
  async #readCompanders() {
    const p = this.byKey.get('ExpanderEn');
    if (!p || !this.#readable(p)) return;
    try {
      const list = fittedCompanders(Buffer.from(await this.client.read(p, 0), 'hex'));
      if (list) this.companders = list;
    } catch {
      // not read: the compander stays shown by name only
    }
  }

  /** The texts of a receiver's card that are made from its settings: the tuned memory channel and the noise squelch. */
  #cardTexts(index) {
    const at = (key) => this.values.get(`${ref(this.byKey.get(key))}#${index}`);
    const out = {};
    if (this.byKey.get('Group') && this.byKey.get('Channel')) out.tuned = tunedText(at('Group'), at('Channel'), SYNC_GROUP);
    if (this.byKey.get('NoiseSq')) out.nsq = noiseSquelchText(at('NoiseSq'));
    return out;
  }

  /** Parameters the unit does not hold, or that are only ever written, are never read. */
  #readable(p) {
    return p.a !== 'w' && supportedBy(p, this.firmware);
  }

  async #readOne(p, index, channelScoped = false) {
    const key = `${ref(p)}#${index}`;
    if (!this.#readable(p)) return null;
    try {
      const v = await this.client.read(p, index, { dst: this.#dstFor(p, index, channelScoped) });
      this.values.set(key, v);
      return v;
    } catch {
      return null;
    }
  }

  async #writeOne(p, value, index, channelScoped = false) {
    await this.client.write(p, value, index, { dst: this.#dstFor(p, index, channelScoped, true) });
    if (p.a === 'w') {
      this.#scheduleSave();
      return null;
    }
    const back = await this.client.read(p, index, { dst: this.#dstFor(p, index, channelScoped) });
    this.values.set(`${ref(p)}#${index}`, back);
    if (!encodeValue(p, back).equals(encodeValue(p, value))) throw new Error(`unit did not retain ${p.k}: read back ${back}`);
    this.#scheduleSave();
    return back;
  }

  /** The settings are stored once the writes have stopped for a while. */
  #scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.client.saveAll().catch(() => {}); }, this.saveDelayMs);
    this.saveTimer.unref?.();
  }

  /** Stores any settings still waiting for their save. */
  async close() {
    this.allowRetune = false;
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await Promise.race([this.client.saveAll().catch(() => {}), new Promise((r) => setTimeout(r, 1000).unref?.())]);
  }

  /** Reads everything and reports it. */
  async refresh() {
    await this.#readTuning();
    const names = {}, freqs = {};
    this.model.channels.forEach((c, i) => { names[i + 1] = null; freqs[i + 1] = null; });
    for (let i = 0; i < this.model.channels.length; i++) {
      const c = this.model.channels[i];
      const np = this.byKey.get(c.name), fp = this.byKey.get(c.frequency);
      if (np) names[i + 1] = await this.#readOne(np, c.index, true);
      if (fp) {
        const hz = await this.#readOne(fp, c.index, true);
        freqs[i + 1] = typeof hz === 'number' && hz > 0 ? Math.round(hz / 1000) / 1000 : null;
      }
    }
    if (this.channelCount) {
      this.names = names;
      this.report('channelName', { channels: names });
      if (this.model.channels[0]?.frequency) this.report('frequency', { channels: freqs });
    }
    const perChannel = {};
    for (let i = 0; i < this.channelCount; i++) {
      perChannel[i + 1] = {};
      const role = this.model.traits?.channelRoles?.[i];
      if (role) perChannel[i + 1].role = role;
    }
    await this.#readCompanders();
    for (const { p, id } of this.channelEntries) {
      for (let i = 0; i < this.channelCount; i++) {
        const index = this.channelCount > 1 ? this.model.channels[i].index : 0;
        perChannel[i + 1][id] = this.#show(p, await this.#readOne(p, index, true));
      }
    }
    for (let i = 0; i < this.channelCount; i++) Object.assign(perChannel[i + 1], this.#cardTexts(this.model.channels[i].index));
    if (this.memoryTuned) {
      await this.#readTargets({ cached: true });
      for (let i = 0; i < this.channelCount; i++) perChannel[i + 1].retuneTarget = this.#targetText(i + 1);
    }
    if (this.channelCount) this.#reportSettings(perChannel, { whole: true });
    const unit = {};
    for (const e of this.deviceEntries) {
      const v = await this.#readOne(e.p, e.index);
      if (e.p.k === 'ExtBatAlarmTh') Object.assign(unit, this.#alarmState(e.id, v));
      else if (e.p.text) unit[e.id] = this.#opticalState(v);
      else unit[e.id] = this.#show(e.p, v);
    }
    const zoning = this.#zoningParam();
    if (zoning) Object.assign(unit, this.#zoningState(await this.#readOne(zoning, 0)));
    if (this.memoryTuned) unit[RETUNE_PROPERTY] = this.allowRetune;
    this.report(UNIT_KEY, unit);
  }

  /** The external DC alarm as a switch and a threshold in volts: 0 from the unit is alarm off, shown with the threshold last known (or the lowest). */
  #alarmState(id, volts) {
    if (typeof volts !== 'number') return { [DC_ALARM_PROPERTY]: null, [id]: null };
    const on = volts > 0;
    if (on) this.alarmV = volts;
    return { [DC_ALARM_PROPERTY]: on, [id]: on ? volts : this.alarmV ?? DC_ALARM_MIN_V };
  }

  /** An optical level as text; "-" while the fiber link is not activated. */
  #opticalState(mw) {
    if (mw === null || mw === undefined) return null;
    const fiber = this.byKey.get('Exp2FiberActivation');
    return fiber && this.values.get(`${ref(fiber)}#0`) ? opticalText(mw) : '-';
  }

  /** The zoning inputs word as one switch per input. */
  #zoningState(word) {
    return Object.fromEntries(ZONING_INPUTS.map(([id, , bit]) => [id, typeof word === 'number' ? !!(word & bit) : null]));
  }

  /** Reads the unit's live status and reports meters (and transmitter battery). */
  async pollStatus() {
    if (!this.model.status) return false;
    const payload = await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.STATUS_EXT, null, { priority: true, tries: 1, timeoutMs: 700 });
    const { meters, battery } = decodeStatusExt(this.model.status, payload, this.channelCount, {
      model: this.model.id, subcarrier: supportedBy({ ver: SUBCARRIER_SINCE }, this.firmware),
    });
    // a short reading (a scan sample) leaves out what the unit did not send: those values stay as they last were
    for (const [n, m] of Object.entries(meters)) {
      meters[n] = { ...(this.lastMeters.get(n) ?? {}), ...m };
      this.lastMeters.set(n, meters[n]);
    }
    if (Object.keys(meters).length) this.report('meters', { timestamp: Date.now(), channels: meters });
    if (Object.keys(battery).length) this.report('battery', { timestamp: Date.now(), channels: battery });
    return true;
  }

  /** Receivers that tune from their channel memory: a frequency is kept by storing it in the receiver's slot. */
  #usesChannelMemory(freqP) {
    return !!(freqP?.rx && this.byKey.get('Group')?.rx && this.byKey.get('Channel')?.rx);
  }

  // ---- channel memory --------------------------------------------------------------------------------

  /** Reads the group and channel a receiver has selected; null when either cannot be read. */
  async #readSelection(ch, cached = false) {
    const g = this.byKey.get('Group'), c = this.byKey.get('Channel');
    if (cached) {
      const group = this.values.get(`${ref(g)}#${ch.index}`), channel = this.values.get(`${ref(c)}#${ch.index}`);
      return Number.isInteger(group) && Number.isInteger(channel) ? { group, channel } : null;
    }
    try {
      const group = await this.client.read(g, ch.index, { dst: this.#dstFor(g, ch.index, true) });
      const channel = await this.client.read(c, ch.index, { dst: this.#dstFor(c, ch.index, true) });
      this.values.set(`${ref(g)}#${ch.index}`, group);
      this.values.set(`${ref(c)}#${ch.index}`, channel);
      return Number.isInteger(group) && Number.isInteger(channel) ? { group, channel } : null;
    } catch {
      return null;
    }
  }

  /**
   * Reads a whole group of the channel memory in one request: { flags, slots: [{ flags, hz }] } with one slot for
   * each channel (flag bit 0 visible, bit 1 editable); null when the unit does not answer with a whole group.
   */
  async #readGroup(group) {
    try {
      const r = await this.link.netv21(this.client.dst, GROUP.CHANNEL_MEMORY, FULL_GROUP_CMD, Buffer.from([group]));
      if (r.length !== GROUP_HEADER_BYTES + MEMORY_CHANNELS * SLOT_BYTES || r[0] !== group) return null;
      const slots = [];
      for (let c = 0, at = GROUP_HEADER_BYTES; c < MEMORY_CHANNELS; c++, at += SLOT_BYTES) {
        slots.push({ flags: r[at], hz: (r[at + 1] | (r[at + 2] << 8) | (r[at + 3] << 16)) * MEMORY_STEP_HZ });
      }
      return { flags: r[1], slots };
    } catch {
      return null;
    }
  }

  /** What each receiver's selected slot is, from a fresh read of its group (one request for each ordinary group in use). */
  async #readTargets({ cached = false } = {}) {
    const sel = [];
    for (let i = 0; i < this.channelCount; i++) sel.push(await this.#readSelection(this.model.channels[i], cached));
    const groups = new Map();
    const groupOf = async (g) => {
      if (!groups.has(g)) groups.set(g, await this.#readGroup(g));
      return groups.get(g);
    };
    for (let i = 0; i < this.channelCount; i++) {
      const t = { ...(sel[i] ?? {}), ok: false, reason: null, flags: 0, hz: 0 };
      if (!sel[i]) t.reason = 'selection not readable';
      else if (t.group === SYNC_GROUP) t.reason = 'sync group';
      else if (t.group >= ORDINARY_GROUPS) t.reason = 'not an ordinary group';
      else if (t.channel >= MEMORY_CHANNELS) t.reason = 'no such channel';
      else {
        const group = await groupOf(t.group);
        if (!group) t.reason = 'group not readable';
        else {
          const slot = group.slots[t.channel];
          Object.assign(t, slot);
          // a hidden group or channel cannot be stored in; a locked one only keeps the frequency it has
          if (!(group.flags & 1)) t.reason = 'group hidden';
          else if (!(slot.flags & 1)) t.reason = 'hidden';
          else if (!(group.flags & 2)) t.locked = 'group';
          else if (!(slot.flags & 2)) t.locked = 'channel';
          t.ok = true;
        }
      }
      this.targets.set(i + 1, t);
    }
  }

  /** The number of another receiver that has the same ordinary slot selected, or 0. */
  #sharedWith(n) {
    const t = this.targets.get(n);
    if (!t || t.group === undefined || t.group >= ORDINARY_GROUPS) return 0;
    for (const [m, o] of this.targets) if (m !== n && o.group === t.group && o.channel === t.channel) return m;
    return 0;
  }

  /** The number of another receiver whose selected slot is not known, or 0. */
  #unknownOther(n) {
    for (let m = 1; m <= this.channelCount; m++) if (m !== n && this.targets.get(m)?.group === undefined) return m;
    return 0;
  }

  #mhz(hz) {
    return `${+(hz / 1e6).toFixed(6)} MHz`;
  }

  /** The destination of a retune, in words: the slot, and what it holds or why it cannot be used. */
  #targetText(n) {
    const t = this.targets.get(n);
    if (!t || t.group === undefined) return t?.reason ?? 'unknown';
    const where = t.group === SYNC_GROUP ? `Group ${t.group}` : `Group ${t.group}, Channel ${t.channel}`;
    const shared = t.ok && !t.reason ? this.#sharedWith(n) : 0;
    if (t.reason) return `${where}: ${t.reason}`;
    if (shared) return `${where}: shared with receiver ${shared}`;
    return `${where} (${t.locked ? 'locked, ' : ''}${this.#mhz(t.hz)})`;
  }

  /**
   * Reports receivers' settings. Every report carries each receiver's whole set, so the picture does not depend
   * on how a report of a few values is combined with the ones before it.
   */
  #reportSettings(channels, { whole = false } = {}) {
    for (const [n, o] of Object.entries(channels)) {
      this.settings.set(Number(n), whole ? { ...o } : { ...(this.settings.get(Number(n)) ?? {}), ...o });
    }
    this.report(SETTINGS_KEY, { channels: Object.fromEntries([...this.settings].map(([n, o]) => [n, { ...o }])) });
  }

  #reportTargets() {
    const channels = {};
    for (let i = 1; i <= this.channelCount; i++) channels[i] = { retuneTarget: this.#targetText(i) };
    this.#reportSettings(channels);
  }

  async #reportSelections() {
    const g = this.byKey.get('Group'), c = this.byKey.get('Channel');
    const ids = new Map(this.channelEntries.map((e) => [e.p, e.id]));
    const channels = {};
    for (let i = 0; i < this.channelCount; i++) {
      const ch = this.model.channels[i];
      channels[i + 1] = {};
      for (const p of [g, c]) {
        const id = ids.get(p);
        if (id) channels[i + 1][id] = toDisplay(p, await this.#readOne(p, ch.index, true));
      }
      Object.assign(channels[i + 1], this.#cardTexts(ch.index));
    }
    this.#reportSettings(channels);
  }

  /** Reads and reports every receiver's tuned frequency; resolves with the readings in Hz (null where not read). */
  async #reportFrequencies() {
    const fp = this.byKey.get(this.model.channels[0].frequency);
    const channels = {}, hz = {};
    for (let i = 0; i < this.channelCount; i++) {
      const v = await this.#readOne(fp, this.model.channels[i].index, true);
      hz[i + 1] = typeof v === 'number' && v > 0 ? v : null;
      channels[i + 1] = hz[i + 1] === null ? null : Math.round(v / 1000) / 1000;
    }
    this.report('frequency', { channels });
    return hz;
  }

  #refuse(message) {
    return Object.assign(new Error(message), { status: 400 });
  }

  #sleep() {
    return new Promise((r) => { const t = setTimeout(r, this.settleMs); t.unref?.(); });
  }

  /** Retunes a receiver through its channel memory: store the frequency in the selected slot, then select the slot. */
  #retune(channelIndex, ch, value) {
    const run = () => this.#retuneNow(channelIndex, ch, value);
    const next = this.retuneChain.then(run, run);
    this.retuneChain = next.catch(() => {});
    return next;
  }

  /** Reads the slots again and reports them, so the card shows what the unit holds after a store that went wrong. */
  async #reportTargetsAfresh() {
    await this.#readTargets();
    this.#reportTargets();
  }

  async #retuneNow(channelIndex, ch, value) {
    const n = channelIndex ?? 1;
    await this.#readTargets();
    const t = this.targets.get(n);
    const dest = this.#targetText(n);
    const f = Number(value);
    if (!Number.isFinite(f)) throw this.#refuse(`${value} is not a frequency. Destination: ${dest}`);
    const units = Math.round(f * 1e6 / MEMORY_STEP_HZ);
    const hz = units * MEMORY_STEP_HZ;
    // 0. the opt-in names the destination
    if (!this.allowRetune) {
      const now = t.ok && !t.reason ? `, now ${this.#mhz(t.hz)}` : t.group !== undefined && t.group < ORDINARY_GROUPS ? ` (${t.reason ?? 'not readable'})` : '';
      const where = t.group === undefined ? 'the selected channel' : `Group ${t.group}, Channel ${t.channel}`;
      throw this.#refuse(`Retuning stores the frequency in ${where}${now}. Turn on "Allow retuning" for this unit first.`);
    }
    // 1. a frequency the channel memory can hold as it is, inside the receiver's tuning range and on its
    // tuning step (no rounding and no clamping: either would store a different frequency)
    if (!(units > 0) || units >= 1 << 24 || Math.abs(f * 1e6 - hz) > 0.01) {
      throw this.#refuse(`${value} MHz cannot be stored as it is: the channel memory holds frequencies in steps of ${MEMORY_STEP_HZ} Hz. Destination: ${dest}`);
    }
    const ranges = this.#ranges();
    if (!ranges.length) throw this.#refuse(`The tuning range of this receiver is not known, so a frequency cannot be checked. Destination: ${dest}`);
    if (!ranges.some((r) => hz >= r.min && hz <= r.max)) {
      const span = ranges.map((r) => `${this.#mhz(r.min)} to ${this.#mhz(r.max)}`).join(', ');
      throw this.#refuse(`${this.#mhz(hz)} is outside the receiver's tuning range (${span}). Destination: ${dest}`);
    }
    if (!this.pllStepHz) throw this.#refuse(`The tuning step of this receiver is not known, so a frequency cannot be checked. Destination: ${dest}`);
    if (hz % this.pllStepHz !== 0) {
      throw this.#refuse(`${this.#mhz(hz)} is not a multiple of the receiver's tuning step (${this.pllStepHz / 1000} kHz). Destination: ${dest}`);
    }
    // 2-4. the selected slot must be readable, visible, editable and an ordinary one
    if (t.group === undefined) throw this.#refuse(`The receiver's selected channel could not be read, so nothing was stored.`);
    if (t.reason) throw this.#refuse(`${t.reason === 'hidden' ? 'The selected channel is hidden' : t.reason === 'group hidden' ? 'The selected group is hidden' : `Cannot store in the selected channel (${t.reason})`}; nothing was stored. Destination: ${dest}`);
    if (!t.ok) throw this.#refuse(`The selected channel could not be read, so nothing was stored. Destination: ${dest}`);
    if (t.locked && t.hz !== hz) throw this.#refuse(`The selected ${t.locked} is locked; nothing was stored. Destination: ${dest}`);
    // 4b. a slot two receivers have selected would retune both; while another receiver's selection is not known, that cannot be ruled out
    const unknown = this.#unknownOther(n);
    if (unknown) throw this.#refuse(`The channel receiver ${unknown} has selected could not be read, so storing might retune it as well. Nothing was stored. Destination: ${dest}`);
    const other = this.#sharedWith(n);
    if (other) throw this.#refuse(`Receiver ${other} has the same channel selected; storing would retune both. Nothing was stored. Destination: ${dest}`);
    // 5. already holding that frequency
    if (t.hz === hz) {
      await this.#reportFrequencies();
      this.#reportTargets();
      return;
    }
    // 6. store with the flags just read, then read the group back
    const payload = Buffer.from([t.group, t.channel, t.flags & 3, units & 0xff, (units >> 8) & 0xff, (units >> 16) & 0xff]);
    try {
      await this.link.netv21(this.client.dst, GROUP.CHANNEL_MEMORY, SLOT_CMD, payload);
    } catch (e) {
      await this.#reportTargetsAfresh();
      throw Object.assign(new Error(`The unit did not accept the frequency for ${dest}: ${e.message}`), { status: 502 });
    }
    await this.#sleep();
    const back = (await this.#readGroup(t.group))?.slots[t.channel];
    if (!back || back.hz !== hz || (back.flags & 3) !== (t.flags & 3)) {
      await this.#reportTargetsAfresh();
      throw Object.assign(new Error(`The unit did not keep ${this.#mhz(hz)} in Group ${t.group}, Channel ${t.channel} (it shows ${back ? this.#mhz(back.hz) : 'nothing readable'}). The channel was not selected.`), { status: 502 });
    }
    // 7. select the slot, then read every receiver's tuned frequency
    try {
      await this.link.netv21(1 + ch.index, GROUP.CONTROL, SELECT_SLOT_CMD, Buffer.from([t.group, t.channel]));
    } catch (e) {
      await this.#reportTargetsAfresh();
      throw Object.assign(new Error(`${this.#mhz(hz)} is stored in Group ${t.group}, Channel ${t.channel}, but the receiver did not select it: ${e.message}`), { status: 502 });
    }
    await this.#sleep();
    const tuned = (await this.#reportFrequencies())[n];
    await this.#reportSelections();
    await this.#reportTargetsAfresh();
    // the unit is told to store its settings, as after any other change
    this.#scheduleSave();
    // 8. the receiver must show the requested frequency: the same step of the channel memory's grid
    if (tuned === null || Math.round(tuned / MEMORY_STEP_HZ) !== units) {
      throw Object.assign(new Error(`The receiver did not retune to ${this.#mhz(hz)}; it shows ${tuned === null ? 'nothing readable' : this.#mhz(tuned)}.`), { status: 502 });
    }
  }

  /** Selects a memory channel on a receiver: the group and the channel go together in one request to the receiver's address. */
  #select(channelIndex, ch, which, value) {
    const run = () => this.#selectNow(channelIndex, ch, which, value);
    const next = this.retuneChain.then(run, run);
    this.retuneChain = next.catch(() => {});
    return next;
  }

  async #selectNow(channelIndex, ch, which, value) {
    const v = Number(value);
    const sel = await this.#readSelection(ch);
    if (!sel) throw Object.assign(new Error('The receiver\'s selected group and channel could not be read, so nothing was changed.'), { status: 502 });
    // the sync group has no channels: it is selected on its own, and no channel is chosen inside it
    if (which === 'Channel' && sel.group === SYNC_GROUP) {
      throw this.#refuse('The receiver is in the sync group, which has no channels to choose from. Select a group first.');
    }
    const group = which === 'Group' ? v : sel.group;
    if (!Number.isInteger(group) || !((group >= 0 && group < ORDINARY_GROUPS) || group === SYNC_GROUP)) {
      throw this.#refuse(`There is no group ${value}: groups are 0 to ${ORDINARY_GROUPS - 1}, and ${SYNC_GROUP} is the sync group.`);
    }
    const sync = group === SYNC_GROUP;
    const channel = sync ? NO_CHANNEL : which === 'Channel' ? v : sel.channel;
    if (!sync && (!Number.isInteger(channel) || channel < 0 || channel >= MEMORY_CHANNELS)) {
      throw this.#refuse(which === 'Channel'
        ? `There is no channel ${value}: channels are 0 to ${MEMORY_CHANNELS - 1}.`
        : `The receiver's channel reads ${sel.channel}, which is not a channel of a group (0 to ${MEMORY_CHANNELS - 1}), so group ${group} was not selected.`);
    }
    const what = sync ? 'the sync group' : `group ${group}, channel ${channel}`;
    if (sync ? sel.group !== SYNC_GROUP : group !== sel.group || channel !== sel.channel) {
      // a hidden group or channel is not selected; a group that cannot be read is not selected either
      if (!sync) {
        const memory = await this.#readGroup(group);
        if (!memory) throw this.#refuse(`Group ${group} could not be read, so it was not selected.`);
        if (!(memory.flags & 1)) throw this.#refuse(`Group ${group} is hidden. Select another one.`);
        if (!(memory.slots[channel].flags & 1)) throw this.#refuse(`Channel ${channel} of group ${group} is hidden. Select another one.`);
      }
      try {
        await this.link.netv21(1 + ch.index, GROUP.CONTROL, SELECT_SLOT_CMD, Buffer.from([group, channel]));
      } catch (e) {
        throw Object.assign(new Error(`The receiver did not select ${what}: ${e.message}`), { status: 502 });
      }
      await this.#sleep();
      this.#scheduleSave();
    }
    await this.#reportFrequencies();
    await this.#reportSelections();
    await this.#readTargets({ cached: true });
    this.#reportTargets();
    const now = await this.#readSelection(ch, true);
    if (!now || now.group !== group || (!sync && now.channel !== channel)) {
      throw Object.assign(new Error(`The receiver did not select ${what}; it shows ${now ? `group ${now.group}, channel ${now.channel}` : 'nothing readable'}.`), { status: 502 });
    }
  }

  /** The value of a receiver's setting, read now. */
  async #fresh(key, index) {
    const p = this.byKey.get(key);
    try {
      const v = await this.client.read(p, index, { dst: this.#dstFor(p, index, true) });
      this.values.set(`${ref(p)}#${index}`, v);
      return v;
    } catch {
      return null;
    }
  }

  /**
   * The compander, the receiver bandwidth and the tone squelch mode depend on each other. A change that does
   * not fit the other settings is refused, naming the setting to change first; null when the change fits.
   */
  async #combinationFault(p, raw, index) {
    const bandName = (b) => toDisplay(this.byKey.get('RxBand'), b);
    const unread = (what) => `The ${what} could not be read, so this change could not be checked.`;
    if (p.k === 'Compander') {
      const band = await this.#fresh('RxBand', index);
      if (band === null) return unread('bandwidth');
      if (!companderTakesBand(raw, band)) return `The ${this.#companderLabel(raw)} compander does not work with the ${bandName(band)} bandwidth. Change the bandwidth first.`;
    } else if (p.k === 'RxBand') {
      const c = await this.#fresh('Compander', index);
      if (c === null) return unread('compander');
      if (!companderListed(c) || !companderTakesBand(c, raw)) return `The ${this.#companderLabel(c)} compander does not work with the ${bandName(raw)} bandwidth. Change the compander first.`;
    } else if (p.k === 'TsqSel' && raw !== TSQ.OFF) {
      const c = await this.#fresh('Compander', index);
      if (c === null) return unread('compander');
      if (!companderTakesTsq(c, raw)) return `Tone squelch ${toDisplay(p, raw)} cannot be used with the ${this.#companderLabel(c)} compander. Change the compander first.`;
    }
    return null;
  }

  /** The device settings that are not one table entry each: the external DC alarm and the zoning inputs. True when handled. */
  async #setSpecial(propertyId, value) {
    const on = value === true || value === 'true' || value === 1;
    const alarm = this.byKey.get('ExtBatAlarmTh');
    const alarmId = alarm && this.deviceEntries.find((e) => e.p === alarm)?.id;
    if (alarmId && (propertyId === DC_ALARM_PROPERTY || propertyId === alarmId)) {
      const now = await this.#readOne(alarm, 0);
      if (typeof now !== 'number') throw Object.assign(new Error('The external DC alarm could not be read, so it was not changed.'), { status: 502 });
      let enabled = now > 0;
      if (enabled) this.alarmV = now;
      if (propertyId === DC_ALARM_PROPERTY) enabled = on;
      else this.alarmV = Math.round(clampValue(alarm, value) * 10) / 10;
      // 0 is alarm off; a threshold entered while the alarm is off is kept and sent when it is switched on
      const want = enabled ? this.alarmV ?? DC_ALARM_MIN_V : 0;
      const back = want === now ? now : await this.#writeOne(alarm, want, 0);
      this.report(UNIT_KEY, this.#alarmState(alarmId, back));
      return true;
    }
    const input = ZONING_INPUTS.find((z) => z[0] === propertyId);
    const zoning = this.#zoningParam();
    if (input && zoning) {
      const now = await this.#readOne(zoning, 0);
      if (typeof now !== 'number') throw Object.assign(new Error('The zoning inputs could not be read, so they were not changed.'), { status: 502 });
      // the word is rebuilt from the four inputs alone
      let word = 0;
      for (const [id, , bit] of ZONING_INPUTS) if (id === propertyId ? on : now & bit) word |= bit;
      const back = word === now ? now : await this.#writeOne(zoning, word, 0);
      this.report(UNIT_KEY, this.#zoningState(back));
      return true;
    }
    return false;
  }

  /** Applies a property change, reads it back and reports the unit's value. */
  async set({ propertyId, channelIndex, value }) {
    const ch = this.model.channels[(channelIndex ?? 1) - 1];
    if (propertyId === 'channelName' || propertyId === 'frequency') {
      if (!ch) throw Object.assign(new Error(`no channel ${channelIndex}`), { status: 400 });
      const key = propertyId === 'channelName' ? ch.name : ch.frequency;
      const p = key ? this.byKey.get(key) : undefined;
      if (!p) throw Object.assign(new Error(`${this.model.name} has no ${propertyId === 'channelName' ? 'channel name' : 'channel frequency'} to set`), { status: 400 });
      if (p.a === 'r') throw Object.assign(new Error(`${propertyId} is read-only`), { status: 400 });
      if (propertyId === 'frequency' && this.memoryTuned) return this.#retune(channelIndex, ch, value);
      const v = propertyId === 'frequency' ? clampValue(p, Math.round(Number(value) * 1e6)) : clampValue(p, value);
      const back = await this.#writeOne(p, v, ch.index, true);
      // the names go out together, so the other channels' names do not depend on how one name is combined with them
      if (propertyId === 'channelName') this.report('channelName', { channels: this.names = { ...(this.names ?? {}), [channelIndex]: back } });
      else this.report('frequency', { channels: { [channelIndex]: typeof back === 'number' ? Math.round(back / 1000) / 1000 : null } });
      return;
    }
    if (propertyId === RETUNE_PROPERTY && this.memoryTuned) {
      this.allowRetune = value === true || value === 'true' || value === 1;
      this.report(UNIT_KEY, { [RETUNE_PROPERTY]: this.allowRetune });
      return;
    }
    if (await this.#setSpecial(propertyId, value)) return;
    const entry = this.propsById.get(propertyId);
    if (!entry) throw Object.assign(new Error(`unknown property ${propertyId}`), { status: 400 });
    const { p } = entry;
    if (p.a === 'r') throw Object.assign(new Error(`${propertyId} is read-only`), { status: 400 });
    if (entry.scope === 'channel') {
      if (!ch) throw Object.assign(new Error(`no channel ${channelIndex}`), { status: 400 });
      const index = this.channelCount > 1 ? ch.index : 0;
      if (this.memoryTuned && (p.k === 'Group' || p.k === 'Channel')) return this.#select(channelIndex, ch, p.k, value);
      let raw;
      if (p.k === 'Compander') {
        // only a compander the unit lists as fitted is written
        if (!this.companders) throw this.#refuse('The unit has not said which companders it has, so the compander cannot be changed.');
        const pick = companderChoices(this.companders).find((e) => e[1] === value || e[0] === value || String(e[0]) === String(value));
        if (!pick) throw this.#refuse(`The unit has no compander ${value}.`);
        raw = pick[0];
      } else raw = fromDisplay(p, value);
      const fault = await this.#combinationFault(p, raw, index);
      if (fault) throw this.#refuse(fault);
      const back = await this.#writeOne(p, raw, index, true);
      this.#reportSettings({ [channelIndex ?? 1]: { [propertyId]: this.#show(p, back), ...this.#cardTexts(index) } });
    } else {
      const raw = fromDisplay(p, value);
      const back = await this.#writeOne(p, raw, entry.index);
      this.report(UNIT_KEY, { [propertyId]: toDisplay(p, back) });
    }
  }
}
