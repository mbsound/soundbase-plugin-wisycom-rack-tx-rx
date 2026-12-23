// Wisycom MPA221: a two-channel RF power amplifier for in-ear monitor
// transmitters, over NETv2.
//
// Per channel: name, its tuned frequency (read-only; the amplifier follows its
// transmitter), RF output on/off and output power in mW, power-on state at
// startup, external antenna attenuation measurement, and the live readings: on
// air, forward (antenna) and reflected power, SWR, output protection, input
// signal state and the errors the channel reports.
// The unit: front-panel lock, display brightness and timeout, the selected
// power-limit profile and the maximum power it allows, the power table,
// supplies, temperatures, voltages and currents, the errors the unit reports,
// configuration and firmware versions (read-only).
//
// Output power runs from the first entry of the unit's power table up to what
// the selected power-limit profile allows at the channel's frequency (the
// table's highest entry while the channel has no frequency); a request outside
// that is brought inside it, and where the profile allows no power a power or
// RF-on request is refused; so is one where the profile allows less than the
// table's first entry. The power table is read once, in a session of its
// own that is closed again straight after. A unit that does not give its table
// has no known lowest power: only the upper limit is applied then, and a
// warning says so. Switching a channel off sets its power to 0; switching it on
// restores the last power it ran at, or the table's first entry.
//
// This is an RF power amplifier, so every write fails closed:
//   - nothing is written unless the normal session is known to be open. The
//     unit says so in its answer to the open command (one byte, bit 0 clear).
//     The session commands are sent up to three times; when the normal session
//     cannot be confirmed after the power-table read, the connection has
//     failed: opening the unit fails and no write is accepted;
//   - a power or RF-on request first reads the channel's present set power
//     and is refused when the unit does not give it;
//   - the session is closed when the device is closed.
//
// A unit that is not this model, or whose version is below 1.0, is refused; a
// unit that says it is another model is not sent an open command at all.
//
// The unit keeps a written setting only once it is told to store it: a store
// command goes to the unit and to channel 2 shortly after a name, lock,
// display, startup or antenna-measurement write. A power change is not stored.
// A store command that fails is reported as a warning.

import * as c from './codec.js';
import { describeErrors } from './errors.js';
import { parseId, sessionOpened } from '../../identify.js';
import { ResponseError } from '../../link.js';

export const UNIT_KEY = 'x.wisycom-rack-tx-rx.unit';
export const SETTINGS_KEY = 'x.wisycom-rack-tx-rx.settings';

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const mhz = (hz) => (typeof hz === 'number' && hz > 0 ? Math.round(hz / 1000) / 1000 : null);
export const POWER_STEP_MW = 5;
/** How long after a power write the power is read back. */
export const POWER_READBACK_MS = 500;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** How long after a settings write the store command is sent. */
export const SAVE_DELAY_MS = 500;
/** The tuned frequency is read again every this many status polls. */
export const FREQ_EVERY_POLLS = 8;
/** A session command (open, close, a power-table read) and a store command are sent up to this many times. */
export const SESSION_TRIES = 3;
/** How long each send of a session command waits for its answer. */
export const SESSION_TIMEOUT_MS = 2000;
/** How long the answer to the closing command is waited for when the device is closed. */
export const CLOSE_WAIT_MS = 500;

const CHANNEL_SETTINGS = [
  { id: 'powerOnStartup', label: 'RF on at startup', group: 'rf', type: 'boolean', rw: true },
  { id: 'extAntennaMeasurement', label: 'External antenna attenuation measurement', group: 'rf', type: 'boolean', rw: true },
  { id: 'maxPower', label: 'Maximum power (profile)', group: 'rf', type: 'number', unit: 'mW' },
  { id: 'minPower', label: 'Minimum power (power table)', group: 'rf', type: 'number', unit: 'mW' },
  { id: 'onAir', label: 'On air', group: 'status', type: 'boolean' },
  { id: 'outputProtection', label: 'Output protection', group: 'status', type: 'enum', options: c.OUT_PROTECTION },
  { id: 'frequencyStatus', label: 'Frequency', group: 'status', type: 'enum', options: c.VALID_FREQ },
  { id: 'inputSignal', label: 'Input signal', group: 'status', type: 'enum', options: c.INPUT_SIGNAL },
  { id: 'antennaPower', label: 'Forward power (antenna)', group: 'status', type: 'number', unit: 'mW' },
  { id: 'reflectedPower', label: 'Reflected power', group: 'status', type: 'number', unit: 'mW' },
  { id: 'swr', label: 'SWR', group: 'status', type: 'number' },
  { id: 'antennaAttenuation', label: 'External antenna attenuation', group: 'status', type: 'number', unit: 'dB' },
  { id: 'errors', label: 'Errors', group: 'status', type: 'string', maxLength: 512 },
];

const UNIT_SETTINGS = [
  { id: 'remoteLock', label: 'Front panel locked', group: 'panel', type: 'boolean', rw: true },
  { id: 'displayBrightness', label: 'Display brightness', group: 'panel', type: 'number', min: c.BRIGHTNESS.min, max: c.BRIGHTNESS.max, step: 1, rw: true },
  { id: 'displayTimeout', label: 'Display timeout', group: 'panel', type: 'number', min: 5, max: 120, step: 5, unit: 's', rw: true },
  { id: 'powerProfile', label: 'Power-limit profile', group: 'power', type: 'string' },
  { id: 'powerProfileIndex', label: 'Power-limit profile number', group: 'power', type: 'number', min: 1, max: c.PROFILE_COUNT },
  { id: 'rfOutputsCombined', label: 'RF outputs combined', group: 'power', type: 'boolean' },
  { id: 'powerTable', label: 'Power table', group: 'power', type: 'string', maxLength: 128 },
  { id: 'primarySupply', label: 'Primary supply present', group: 'supply', type: 'boolean' },
  { id: 'secondarySupply', label: 'Secondary supply present', group: 'supply', type: 'boolean' },
  { id: 'primarySupplyAlarm', label: 'Primary supply alarm', group: 'supply', type: 'boolean' },
  { id: 'secondarySupplyAlarm', label: 'Secondary supply alarm', group: 'supply', type: 'boolean' },
  { id: 'overTemperatureAlarm', label: 'Over-temperature alarm', group: 'supply', type: 'boolean' },
  { id: 'txOffTemperatureWarning', label: 'RF-off temperature warning', group: 'supply', type: 'boolean' },
  { id: 'txOffTemperatureAlarm', label: 'RF-off temperature alarm', group: 'supply', type: 'boolean' },
  { id: 'unitErrors', label: 'Errors', group: 'supply', type: 'string', maxLength: 512 },
  { id: 'amplifierTemperature', label: 'RF amplifier temperature', group: 'diagnostics', type: 'number', unit: '°C' },
  { id: 'microTemperature', label: 'Controller temperature', group: 'diagnostics', type: 'number', unit: '°C' },
  ...c.VOLTAGE_KEYS.map((k, i) => ({ id: `voltage_${k}`, label: c.VOLTAGE_LABELS[i], group: 'diagnostics', type: 'number', unit: 'V' })),
  ...c.CURRENT_KEYS.map((k, i) => ({ id: `current_${k}`, label: `${c.CURRENT_LABELS[i]} current`, group: 'diagnostics', type: 'number', unit: 'mA' })),
  { id: 'supplyPower', label: 'Main raw power', group: 'diagnostics', type: 'number', unit: 'W' },
  { id: 'minFrequency', label: 'Lowest frequency', group: 'info', type: 'number', unit: 'MHz' },
  { id: 'maxFrequency', label: 'Highest frequency', group: 'info', type: 'number', unit: 'MHz' },
  { id: 'hardwareType', label: 'Hardware type', group: 'info', type: 'number' },
  { id: 'outputs', label: 'Outputs', group: 'info', type: 'number' },
  { id: 'unitVersion', label: 'Unit version', group: 'info', type: 'string' },
  { id: 'appVersion', label: 'Application version', group: 'info', type: 'string' },
  { id: 'dspVersion', label: 'DSP version', group: 'info', type: 'string' },
];

const GROUPS = [
  { id: 'channel', label: 'Channel' },
  { id: 'rf', label: 'RF output' },
  { id: 'status', label: 'Status', collapsed: true },
  { id: 'panel', label: 'Front panel', collapsed: true },
  { id: 'power', label: 'Power limit', collapsed: true },
  { id: 'supply', label: 'Supply and alarms', collapsed: true },
  { id: 'diagnostics', label: 'Diagnostics', collapsed: true },
  { id: 'info', label: 'Information', collapsed: true },
];

function descriptor(s) {
  if (s.type === 'enum') return { type: 'enum', options: s.options };
  if (s.type === 'boolean') return { type: 'boolean' };
  if (s.type === 'string') return { type: 'string', maxLength: s.maxLength ?? 32 };
  const d = { type: 'number' };
  for (const k of ['min', 'max', 'step', 'unit']) if (s[k] !== undefined) d[k] = s[k];
  return d;
}

function toBool(v) {
  if (typeof v === 'string') return ['true', 'on', '1', 'yes'].includes(v.trim().toLowerCase());
  return !!v;
}

export class MpaDevice {
  /**
   * @param {object} o
   * @param {import('../../link.js').Link} o.link
   * @param {object} o.model
   * @param {(key: string, value: any) => void} o.report
   */
  constructor({
    link, model, report, saveDelayMs = SAVE_DELAY_MS, readbackDelayMs = POWER_READBACK_MS,
    sessionTimeoutMs = SESSION_TIMEOUT_MS,
  }) {
    this.link = link;
    this.model = model;
    this.report = report;
    this.saveDelayMs = saveDelayMs;
    this.readbackDelayMs = readbackDelayMs;
    this.sessionTimeoutMs = sessionTimeoutMs;
    // the session with the unit: 'closed', 'normal' (the only one settings are written in), or 'unknown'
    // from the moment a session command is sent until the unit's answer settles it
    this.session = 'closed';
    // true while the last store command was not acknowledged by everything it was sent to
    this.storeFailed = false;
    this.id = null;
    // the power table: its entries (0 = none), the highest one, and whether the read has been tried
    this.table = { values: [], max: null, tried: false };
    this.unitErrors = [];
    this.saveTimer = null;
    this.channelCount = c.CHANNEL_ADDRESSES.length;
    this.config = null;
    this.versions = null;
    this.profiles = Array.from({ length: c.PROFILE_COUNT }, () => ({ name: null, records: [], read: false }));
    this.selectedProfile = null;
    this.polls = 0;
    this.unit = {};
    this.ch = c.CHANNEL_ADDRESSES.map((address) => ({
      address, name: null, frequencyHz: null, setMw: null, lastOnMw: null, status: null,
      measured: null, powerOnStartup: null, extAntMeas: null, errors: [],
    }));
    this.settingsById = new Map(CHANNEL_SETTINGS.map((s) => [s.id, s]));
    this.unitById = new Map(UNIT_SETTINGS.map((s) => [s.id, s]));
  }

  // ------------------------------------------------------------ descriptors

  properties() {
    const knownLimits = this.ch.map((_, i) => this.maxPower(i)).filter((v) => v !== null);
    const maxAll = knownLimits.length ? Math.max(...knownLimits) : null;
    const min = this.minPower();
    const lowest = min === null || maxAll === null ? min : Math.min(min, maxAll);
    const out = [
      {
        id: 'channelName', label: 'Name', group: 'channel', scope: 'channel', access: 'readWrite',
        stateBinding: { key: 'channelName' }, value: { type: 'string', maxLength: c.NAME_SIZE },
      },
      {
        id: 'frequency', label: 'Frequency', group: 'channel', scope: 'channel', access: 'readOnly',
        stateBinding: { key: 'frequency' },
        // the range is the unit's own; until it has been read there is none to give
        value: {
          type: 'number', unit: 'MHz', step: 0.00025,
          ...(this.config && this.config.maxMHz > this.config.minMHz ? { min: this.config.minMHz, max: this.config.maxMHz } : {}),
        },
      },
      {
        id: 'rfState', label: 'RF output', group: 'rf', scope: 'channel', access: 'readWrite',
        stateBinding: { key: 'rfState' }, value: { type: 'boolean' },
      },
      {
        id: 'txPower', label: 'Output power', group: 'rf', scope: 'channel', access: 'readWrite',
        stateBinding: { key: 'txPower' },
        value: { type: 'number', unit: 'mW', ...(lowest === null ? {} : { min: lowest }), ...(maxAll === null ? {} : { max: maxAll }), step: POWER_STEP_MW },
      },
    ];
    for (const s of CHANNEL_SETTINGS) {
      out.push({
        id: s.id, label: s.label, group: s.group, scope: 'channel', access: s.rw ? 'readWrite' : 'readOnly',
        stateBinding: { key: SETTINGS_KEY, path: [s.id] }, value: descriptor(s),
      });
    }
    for (const s of UNIT_SETTINGS) {
      out.push({
        id: s.id, label: s.label, group: s.group, scope: 'device', access: s.rw ? 'readWrite' : 'readOnly',
        stateBinding: { key: UNIT_KEY, path: [s.id] }, value: descriptor(s),
      });
    }
    return out;
  }

  propertyGroups() {
    return GROUPS.map((g) => ({ ...g }));
  }

  // ------------------------------------------------------------ requests

  #unitCmd(cmd, payload, opts) {
    return this.link.netv2(c.UNIT_ADDRESS, cmd, payload, opts);
  }

  #chCmd(i, cmd, payload, opts) {
    return this.link.netv2(this.ch[i].address, cmd, payload, opts);
  }

  async #try(fn) {
    try { return await fn(); } catch { return null; }
  }

  // ------------------------------------------------------------ the session

  /**
   * Sends a session command, up to three times. Resolves with the unit's reply,
   * or null when the unit answered with an error code. A command the unit never
   * answers is thrown: the state of the session is then unknown.
   */
  async #sessionCmd(cmd, payload) {
    try {
      return await this.#unitCmd(cmd, payload, { tries: SESSION_TRIES, timeoutMs: this.sessionTimeoutMs });
    } catch (err) {
      if (err instanceof ResponseError) return null;
      throw err;
    }
  }

  /** Closes the session; only an answer with no payload says it is closed. */
  async #closeSession() {
    this.session = 'unknown';
    const reply = await this.#sessionCmd(c.CMD.CLOSE, null);
    if (!reply || reply.length !== 0) throw new Error(`${this.link.host} did not close its session`);
    this.session = 'closed';
  }

  /**
   * Opens the normal session. A session whose state is not known to be closed
   * is closed first. Only an answer of one byte with bit 0 clear says the
   * session is open.
   */
  async #openSession() {
    if (this.session !== 'closed') await this.#closeSession();
    this.session = 'unknown';
    const reply = await this.#sessionCmd(c.CMD.OPEN, null);
    if (!sessionOpened(reply)) throw new Error(`${this.link.host} did not open a session`);
    this.session = 'normal';
  }

  /** Refuses a write while the normal session is not known to be open. */
  #requireSession() {
    if (this.session === 'normal') return;
    throw new Error(`${this.link.host}: the session with the unit is not open, so nothing was written`);
  }

  /** True when the unit has said it is this model. */
  #rightModel() {
    const said = this.id?.name.trim().toUpperCase();
    return !!said && this.model.ids.some((n) => n.toUpperCase() === said);
  }

  // ------------------------------------------------------------ power limits

  /** True once the unit has given its power table. */
  get tableKnown() {
    return this.table.values[0] > 0;
  }

  /** The power table's entries, up to the first empty one. */
  powerChoices() {
    const end = this.table.values.findIndex((v) => !(v > 0));
    return end < 0 ? [...this.table.values] : this.table.values.slice(0, end);
  }

  /** The lowest power a channel may be set to: the power table's first entry; null while the table is unknown. */
  minPower() {
    return this.tableKnown ? this.table.values[0] : null;
  }

  /**
   * The highest power channel i may be set to now: what the selected profile
   * gives at the channel's frequency, which is 0 where no record covers it; for
   * a channel with frequency 0, the power table's highest entry.
   * Returns null until what that takes has been read.
   */
  maxPower(i) {
    const f = this.ch[i]?.frequencyHz;
    if (f === 0) return this.tableKnown ? this.table.max : null;
    const prof = this.selectedProfile !== null ? this.profiles[this.selectedProfile] : null;
    if (f && prof?.read && this.config) {
      return c.maxPowerOnFreq(prof.records, f, this.config.minMHz * 1e6, this.config.maxMHz * 1e6);
    }
    return null;
  }

  /**
   * A requested power brought into the range channel i may be set to; never 0.
   * Anything that is not a number is refused. While the power table is unknown
   * there is no lowest power to bring a request up to: only the upper limit applies.
   */
  clampPower(i, mw) {
    const v = typeof mw === 'number' ? mw : (typeof mw === 'string' && mw.trim() !== '' ? Number(mw) : NaN);
    if (!Number.isFinite(v)) throw bad('output power must be a number of mW');
    const n = Math.round(v);
    const lo = this.minPower(), hi = this.maxPower(i);
    if (lo === null) {
      if (n <= 0) throw bad('output power must be above 0 mW (switch RF output off to stop transmitting)');
      return Math.min(hi, n);
    }
    return Math.min(hi, Math.max(lo, n));
  }

  /** Refuses when the selected profile allows no power at channel i's frequency. */
  #requirePowerAllowed(i) {
    const max = this.maxPower(i);
    if (max === null) throw bad(`channel ${i + 1}: power limit is unknown; refresh the unit before setting power or turning RF on`);
    const lo = this.minPower();
    if (max > 0 && (lo === null || max >= lo)) return;
    const prof = this.profiles[this.selectedProfile];
    const name = prof?.name || `Profile ${this.selectedProfile + 1}`;
    const at = `${mhz(this.ch[i].frequencyHz)} MHz`;
    if (max > 0) {
      // no power is both inside the profile's limit and in the unit's own range
      throw bad(`channel ${i + 1}: power-limit profile "${name}" allows ${max} mW at ${at}, less than the unit's lowest power of ${lo} mW`);
    }
    throw bad(`channel ${i + 1}: power-limit profile "${name}" allows no RF power at ${at}`);
  }

  /**
   * Reads channel i's present set power from the unit; refuses when the unit
   * does not give it. A power or RF-on request is never written on top of a
   * state that is not known.
   */
  async #requirePresentPower(i) {
    if (!(await this.#readPower(i))) this.ch[i].setMw = null;
    if (this.ch[i].setMw === null) {
      throw bad(`channel ${i + 1}: the unit did not give its present output power, so RF output is left as it is; refresh the unit and try again`);
    }
  }

  /** Whether channel i's RF output is on: its set power is above 0; null while that is not known. */
  #rfState(i) {
    const mw = this.ch[i].setMw;
    return mw === null ? null : mw > 0;
  }

  // ------------------------------------------------------------ storing settings

  #scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.#save().catch(() => {}); }, this.saveDelayMs);
    this.saveTimer.unref?.();
  }

  /**
   * Tells the unit (which is also channel 1's address) and channel 2 to store their settings.
   * Sent only in the normal session. When either does not acknowledge it, the settings written
   * since the last store may be gone after a power cycle: `warnings()` says so until a later
   * store succeeds.
   */
  async #save() {
    this.saveTimer = null;
    let stored = this.session === 'normal';
    if (stored) {
      for (const address of new Set([c.UNIT_ADDRESS, ...c.CHANNEL_ADDRESSES])) {
        try {
          await this.link.netv2(address, c.CMD.SAVE, null, { tries: SESSION_TRIES });
        } catch (err) {
          stored = false;
          // a unit that does not answer at all is not asked a second time at its other address
          if (!(err instanceof ResponseError)) break;
        }
      }
    }
    this.storeFailed = !stored;
  }

  /** Sends a pending store command now. */
  async flush() {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    await this.#save();
  }

  /**
   * Sends a store command that is still waiting, then closes the session with the unit.
   * The closing command is sent once and its answer waited for briefly; with the
   * connection already gone there is nothing to send.
   */
  async close() {
    try {
      await this.flush();
    } finally {
      if (this.session !== 'closed' && this.link.connected !== false) {
        this.session = 'unknown';
        const reply = await this.#try(() => this.#unitCmd(c.CMD.CLOSE, null, { tries: 1, timeoutMs: CLOSE_WAIT_MS }));
        if (reply && reply.length === 0) this.session = 'closed';
      }
    }
  }

  // ------------------------------------------------------------ reads

  /**
   * The start of a connection: the unit is asked what it is and, once it has
   * answered as this model, the normal session is opened; then its versions,
   * its configuration and (once) its power table are read. A unit that does not
   * answer, or says it is another model, is asked nothing more. Fails when the
   * normal session cannot be confirmed.
   */
  async #readOnce() {
    if (!this.id) this.id = parseId(await this.#try(() => this.#unitCmd(c.CMD.ID, null, { tries: 1, timeoutMs: 800 })));
    if (!this.#rightModel()) return;
    if (this.session !== 'normal') await this.#openSession();
    if (!this.versions) this.versions = c.parseVersions(await this.#try(() => this.#unitCmd(c.CMD.VERSIONS)));
    if (!this.config) this.config = c.parseConfig(await this.#try(() => this.#unitCmd(c.CMD.CONFIG)));
    if (!this.table.tried) await this.#readPowerTable();
  }

  /**
   * Reads the power table. The unit gives it only in a session opened for it, so
   * that session is opened, the sixteen entries are asked for (only when the unit
   * said that session is open), and the session is closed and the normal one
   * opened again, whatever the unit answered.
   *
   * From the first of these commands until the unit has said the normal session
   * is open again, the session counts as unknown and nothing is written. Each
   * command is sent up to three times. One the unit never answers, a close the
   * unit does not acknowledge, or a normal session the unit does not confirm
   * ends the attempt with an error: the connection has failed.
   */
  async #readPowerTable() {
    this.table.tried = true;
    const values = new Array(c.POWER_TABLE_SIZE).fill(0);
    let max = null;
    this.session = 'unknown';
    const unlocked = sessionOpened(await this.#sessionCmd(c.CMD.OPEN, Buffer.from(c.SERVICE_PASSWORD, 'latin1')));
    if (unlocked) {
      for (let i = 0; i < c.POWER_TABLE_SIZE; i++) {
        const e = c.parsePowerTableEntry(await this.#sessionCmd(c.CMD.SERVICE, Buffer.from([c.POWER_TABLE_SUB, i])));
        if (e) { values[e.index] = e.mw; max = e.mw; }
      }
    }
    await this.#closeSession();
    await this.#openSession();
    this.table.values = values;
    this.table.max = max;
  }

  /** What the user should know about this unit; the adapter passes these on. */
  warnings() {
    const out = [];
    if (this.table.tried && !this.tableKnown) {
      out.push({
        id: 'power-table-unknown', severity: 'warning',
        message: `${this.link.host} did not give its power table: the lowest settable power is unknown, so only the power-limit profile is applied to output power`,
      });
    }
    if (this.storeFailed) {
      out.push({
        id: 'settings-not-stored', severity: 'warning',
        message: `${this.link.host} did not acknowledge the command to store its settings: the last changes may be gone after a power cycle`,
      });
    }
    return out;
  }

  /** What the unit is and the version it runs. */
  identity() {
    return { model: this.id?.name || this.model.name, firmware: this.versions?.unit ?? undefined };
  }

  /**
   * Starts the session; fails when nothing at the address answers as this unit,
   * when the unit says it is another model, when the normal session cannot be
   * confirmed, and when the unit's version is below the lowest supported one.
   */
  async open() {
    await this.#readOnce();
    const host = this.link.host;
    if (!this.id) throw new Error(`${host} does not answer as an ${this.model.name}`);
    if (!this.#rightModel()) {
      throw new Error(`expected ${this.model.name} at ${host}, received ${this.id.name || 'no model ID'}`);
    }
    if (c.versionTooOld(this.versions?.unitNumbers)) {
      const min = `${c.MIN_UNIT_VERSION.major}.${c.MIN_UNIT_VERSION.minor}`;
      throw new Error(`${host}: firmware version ${this.versions.unit} is not supported; the minimum version required is ${min}`);
    }
  }

  // ------------------------------------------------------------ events and errors

  /**
   * Reads what the status blocks say is waiting. The unit: its errors, then its
   * events. A channel: its events when it has any, otherwise its errors. Each
   * reply names whose codes it carries. A channel event 1 has the whole channel
   * read again, event 3 its frequency and power.
   * Returns the channels (0-based) whose reported state may have changed, and
   * whether the unit's errors were read.
   */
  async #readPending(main, tx, opts) {
    const dirty = new Set();
    let unit = false;
    const ask = async (address, cmd, selector) => {
      const r = c.parseCodes(await this.#try(() => this.link.netv2(address, cmd, Buffer.from([selector]), opts)));
      if (!r) return;
      if (cmd === c.CMD.ERRORS) {
        if (r.selector === c.UNIT_SELECTOR) { this.unitErrors = r.codes; unit = true; for (let i = 0; i < this.channelCount; i++) dirty.add(i); }
        else if (this.ch[r.selector]) { this.ch[r.selector].errors = r.codes; dirty.add(r.selector); }
        return;
      }
      const i = r.selector;
      if (!this.ch[i]) return;
      if (r.codes.includes(c.EVENT_CHANNEL_CHANGED)) { await this.#readChannel(i); dirty.add(i); }
      if (r.codes.includes(c.EVENT_TUNING_CHANGED)) { await this.#readFrequency(i, opts); await this.#readPower(i); dirty.add(i); }
    };
    if (main?.errorsPending) await ask(c.UNIT_ADDRESS, c.CMD.ERRORS, c.UNIT_SELECTOR);
    if (main?.eventsPending) await ask(c.UNIT_ADDRESS, c.CMD.EVENTS, c.UNIT_SELECTOR);
    for (let i = 0; i < this.channelCount; i++) {
      const st = tx?.[i];
      if (st?.eventsPending) await ask(this.ch[i].address, c.CMD.EVENTS, this.ch[i].address);
      else if (st?.errorsPending) await ask(this.ch[i].address, c.CMD.ERRORS, this.ch[i].address);
    }
    return { dirty, unit };
  }

  /** The unit's own errors as text, or null when it has none. */
  #unitErrorText() {
    return describeErrors(this.unitErrors).join(' ') || null;
  }

  async #readProfiles() {
    const sel = c.parsePowerLimit(await this.#try(() => this.#unitCmd(c.CMD.POWER_LIMIT, Buffer.from([0]))));
    const changed = sel?.kind === 'selected' && sel.index < c.PROFILE_COUNT && sel.index !== this.selectedProfile;
    this.selectedProfile = sel?.kind === 'selected' && sel.index < c.PROFILE_COUNT ? sel.index : null;
    for (let p = 0; p < c.PROFILE_COUNT; p++) {
      if (this.profiles[p].read && p !== this.selectedProfile) continue;
      const n = c.parsePowerLimit(await this.#try(() => this.#unitCmd(c.CMD.POWER_LIMIT, Buffer.from([1, p]))));
      if (n?.kind === 'name' && n.index === p) this.profiles[p].name = n.name;
      const recs = [];
      let complete = true;
      for (let r = 0; r < c.PROFILE_RECORDS; r++) {
        const d = c.parsePowerLimit(await this.#try(() => this.#unitCmd(c.CMD.POWER_LIMIT, Buffer.from([2, p, r]))));
        if (d?.kind !== 'record' || d.index !== p || d.record !== r) { complete = false; break; }
        if (!d.freqHz) break;
        recs.push({ freqHz: d.freqHz, mw: d.mw });
      }
      this.profiles[p].records = complete ? recs : [];
      this.profiles[p].read = complete;
    }
    return changed;
  }

  async #readChannel(i) {
    const ch = this.ch[i];
    const name = c.parseNameReply(await this.#try(() => this.#chCmd(i, c.CMD.NAME)));
    if (name !== null) ch.name = name;
    const st = c.parseTxStatus(await this.#try(() => this.#chCmd(i, c.CMD.STATUS, null, { priority: true })));
    if (st) ch.status = st;
    if (!(await this.#readFrequency(i))) ch.frequencyHz = null;
    await this.#readPower(i);
    const m = c.parseRfMeasured(await this.#try(() => this.#chCmd(i, c.CMD.RF_MEASURED)));
    if (m) ch.measured = m;
    const ext = await this.#try(() => this.#chCmd(i, c.CMD.EXT_ANT_MEAS));
    if (ext?.length === 1) ch.extAntMeas = ext[0] !== 0;
    const pos = await this.#try(() => this.#chCmd(i, c.CMD.POWER_ON_STARTUP));
    if (pos?.length === 1) ch.powerOnStartup = pos[0] !== 0;
  }

  /** The channel's tuned frequency as the unit gives it; false when it does not answer. */
  async #readFrequency(i, opts) {
    const f = c.readFreq(await this.#try(() => this.#chCmd(i, c.CMD.TUNE_FREQ, null, opts)));
    if (f === null) return false;
    this.ch[i].frequencyHz = f;
    return true;
  }

  async #readPower(i) {
    const ch = this.ch[i];
    const p = c.parseRfPower(await this.#try(() => this.#chCmd(i, c.CMD.RF_POWER)));
    if (!p) return null;
    ch.setMw = p.mw;
    if (p.mw > 0) ch.lastOnMw = p.mw;
    return p;
  }

  async #readUnit() {
    const lock = await this.#try(() => this.#unitCmd(c.CMD.LOCK));
    if (lock?.length === 1) this.unit.remoteLock = lock[0] !== 0;
    const d = c.parseDisplay(await this.#try(() => this.#unitCmd(c.CMD.DISPLAY)));
    if (d) { this.unit.displayBrightness = d.brightness; this.unit.displayTimeout = d.timeoutS; }
    const comb = await this.#try(() => this.#unitCmd(c.CMD.ANTENNA_MATRIX, Buffer.from([0])));
    if (comb?.length === 2 && comb[0] === 0) this.unit.rfOutputsCombined = comb[1] !== 0;
    await this.#readTemperature();
    const v = c.parseVoltages(await this.#try(() => this.#unitCmd(c.CMD.VOLTAGES)));
    if (v) { this.volts = v; for (const k of c.VOLTAGE_KEYS) this.unit[`voltage_${k}`] = v[k]; }
    const a = c.parseCurrents(await this.#try(() => this.#unitCmd(c.CMD.CURRENTS)));
    if (a) { this.amps = a; for (const k of c.CURRENT_KEYS) this.unit[`current_${k}`] = a[k]; }
    if (this.volts && this.amps) {
      // main raw power: main raw current x the +12v Main rail x 1.25
      this.unit.supplyPower = Math.round(((this.amps.main * this.volts.p12f * 1.25) / 1000) * 1000) / 1000;
    }
  }

  async #readTemperature() {
    const t = c.parseTemperature(await this.#try(() => this.#unitCmd(c.CMD.TEMPERATURE, null, { priority: true, tries: 1 })));
    if (!t) return false;
    this.unit.amplifierTemperature = t.amplifierC;
    this.unit.microTemperature = t.microC;
    return true;
  }

  #applyMain(main) {
    if (!main) return;
    Object.assign(this.unit, {
      primarySupply: main.primarySupply,
      secondarySupply: main.secondarySupply,
      primarySupplyAlarm: main.primaryAlarm,
      secondarySupplyAlarm: main.secondaryAlarm,
      overTemperatureAlarm: main.overTempAlarm,
      txOffTemperatureWarning: main.txOffTempWarning,
      txOffTemperatureAlarm: main.txOffTempAlarm,
    });
  }

  #unitSnapshot() {
    const prof = this.selectedProfile !== null ? this.profiles[this.selectedProfile] : null;
    return {
      ...Object.fromEntries(UNIT_SETTINGS.map((s) => [s.id, null])),
      ...this.unit,
      powerProfile: prof ? (prof.name || `Profile ${this.selectedProfile + 1}`) : null,
      powerProfileIndex: this.selectedProfile !== null ? this.selectedProfile + 1 : null,
      powerTable: this.tableKnown ? `${this.powerChoices().join(', ')} mW` : null,
      unitErrors: this.#unitErrorText(),
      minFrequency: this.config?.minMHz ?? null,
      maxFrequency: this.config?.maxMHz ?? null,
      hardwareType: this.config?.hwType ?? null,
      outputs: this.config?.outputs ?? null,
      unitVersion: this.versions?.unit ?? null,
      appVersion: this.versions?.app ?? null,
      dspVersion: this.versions?.dsp ?? null,
    };
  }

  #channelSettings(i) {
    const ch = this.ch[i], st = ch.status;
    const on = !!st?.txOn;
    const own = describeErrors(ch.errors).join(' ') || null;
    // the card's error line: the unit's errors, then the channel's
    const errorText = [this.#unitErrorText(), own].filter(Boolean).join(' ') || null;
    return {
      powerOnStartup: ch.powerOnStartup,
      extAntennaMeasurement: ch.extAntMeas,
      maxPower: this.maxPower(i),
      minPower: this.minPower(),
      errors: own,
      errorText,
      errorShown: errorText !== null,
      onAir: st ? st.txOn : null,
      outputProtection: st ? c.describe.outProtection(st.outProtection) : null,
      frequencyStatus: st ? c.describe.validFreq(st.validFreq) : null,
      inputSignal: st ? c.describe.inputSignal(st.inputSignal) : null,
      antennaPower: st ? (on ? st.antennaMw : 0) : null,
      reflectedPower: st ? (on ? st.reflectedMw : 0) : null,
      swr: st && on ? st.swr : null,
      antennaAttenuation: ch.extAntMeas && ch.measured?.antennaAttenuationDb > 0 ? ch.measured.antennaAttenuationDb : null,
    };
  }

  /** The power shown for a channel: what it runs at, or (when off) what it returns to. */
  #shownPower(i) {
    const ch = this.ch[i];
    if (ch.setMw > 0) return ch.setMw;
    return ch.lastOnMw ?? null;
  }

  #reportChannels() {
    const names = {}, freqs = {}, power = {}, state = {}, settings = {};
    this.ch.forEach((ch, i) => {
      const n = i + 1;
      names[n] = ch.name;
      freqs[n] = mhz(ch.frequencyHz);
      power[n] = this.#shownPower(i);
      state[n] = this.#rfState(i);
      settings[n] = this.#channelSettings(i);
    });
    this.report('channelName', { channels: names });
    this.report('frequency', { channels: freqs });
    this.report('txPower', { channels: power });
    this.report('rfState', { channels: state });
    this.report(SETTINGS_KEY, { channels: settings });
  }

  /** Reads everything and reports it. */
  async refresh() {
    await this.#readOnce();
    if (this.session !== 'normal') throw new Error(`${this.link.host}: no session is open with the unit`);
    await this.#readProfiles();
    const ext = c.parseStatusExt(await this.#try(() => this.#unitCmd(c.CMD.STATUS_EXT, null, { priority: true })));
    if (ext) this.#applyMain(ext.main);
    for (let i = 0; i < this.channelCount; i++) await this.#readChannel(i);
    await this.#readPending(ext?.main, this.ch.map((ch) => ch.status));
    await this.#readUnit();
    this.#reportChannels();
    this.report(UNIT_KEY, this.#unitSnapshot());
  }

  // ------------------------------------------------------------ live status

  #meters(i) {
    const st = this.ch[i].status;
    if (!st) return null;
    const on = st.txOn;
    return {
      txOn: on,
      // off the air the power and SWR readings are blank and both bars are empty
      powerMw: on ? st.antennaMw : null,
      swr: on ? st.swr : null,
      // forward (antenna) and reflected power as the bar draws them
      forwardDb: c.barDb(on ? st.antennaMw : 0),
      reflectedDb: c.barDb(on ? st.reflectedMw : 0),
      // 0 none, 1 high SWR, 2 power reduced
      outputProtection: st.outProtection,
      primarySupply: this.unit.primarySupply ?? null,
      secondarySupply: this.unit.secondarySupply ?? null,
      locked: this.unit.remoteLock ?? null,
      amplifierTemperature: this.unit.amplifierTemperature ?? null,
    };
  }

  /** Reads the live status of the unit and both channels and reports meters. */
  async pollStatus() {
    if (this.session !== 'normal') return false;
    const opts = { priority: true, tries: 1, timeoutMs: 700 };
    const ext = c.parseStatusExt(await this.#unitCmd(c.CMD.STATUS_EXT, null, opts));
    let tx = ext?.tx;
    if (!tx) {
      tx = [];
      for (let i = 0; i < this.channelCount; i++) tx[i] = c.parseTxStatus(await this.#try(() => this.#chCmd(i, c.CMD.STATUS, null, opts)));
    }
    if (ext?.main) this.#applyMain(ext.main);
    const meters = {};
    const freqs = {};
    const keyed = [];
    tx.forEach((st, i) => {
      if (!st) return;
      const ch = this.ch[i];
      const was = ch.status?.txOn;
      ch.status = st;
      if (was !== undefined && was !== st.txOn) keyed.push(i);
      meters[i + 1] = this.#meters(i);
    });
    if (Object.keys(meters).length) this.report('meters', { timestamp: Date.now(), channels: meters });
    this.polls++;
    // events and errors the status says are waiting
    const before = this.ch.map((ch) => ch.frequencyHz);
    const pending = await this.#readPending(ext?.main, tx, { tries: 1, timeoutMs: 700 });
    if (pending.dirty.size) {
      const names = {}, power = {}, state = {}, settings = {};
      for (const i of pending.dirty) {
        const ch = this.ch[i], n = i + 1;
        names[n] = ch.name;
        power[n] = this.#shownPower(i);
        state[n] = this.#rfState(i);
        settings[n] = this.#channelSettings(i);
        if (ch.frequencyHz !== before[i]) freqs[n] = mhz(ch.frequencyHz);
      }
      this.report('channelName', { channels: names });
      this.report('txPower', { channels: power });
      this.report('rfState', { channels: state });
      this.report(SETTINGS_KEY, { channels: settings });
    }
    if (pending.unit) this.report(UNIT_KEY, { unitErrors: this.#unitErrorText() });
    if (this.polls % FREQ_EVERY_POLLS === 0) {
      // the tuned frequency, which also sets the power limit, is read again on a slow cycle
      for (let i = 0; i < this.channelCount; i++) {
        const before = this.ch[i].frequencyHz;
        if ((await this.#readFrequency(i, { tries: 1, timeoutMs: 700 })) && this.ch[i].frequencyHz !== before) {
          freqs[i + 1] = mhz(this.ch[i].frequencyHz);
        }
      }
    }
    if (Object.keys(freqs).length) {
      this.report('frequency', { channels: freqs });
      const limits = {};
      for (const n of Object.keys(freqs)) limits[n] = this.#channelSettings(n - 1);
      this.report(SETTINGS_KEY, { channels: limits });
    }
    // on-air changes: the set power is read again, as the unit may have changed it
    for (const i of keyed) {
      // a set power the unit does not give is no longer known
      if (!(await this.#readPower(i))) this.ch[i].setMw = null;
      this.report('txPower', { channels: { [i + 1]: this.#shownPower(i) } });
      this.report('rfState', { channels: { [i + 1]: this.#rfState(i) } });
    }
    if (this.polls % 4 === 0) {
      if (await this.#readTemperature()) {
        this.report(UNIT_KEY, { amplifierTemperature: this.unit.amplifierTemperature, microTemperature: this.unit.microTemperature });
      }
    }
    return true;
  }

  // ------------------------------------------------------------ writes

  /**
   * Applies a property change, reads it back and reports the unit's value.
   * Nothing is written while the normal session is not known to be open.
   */
  async set({ propertyId, channelIndex, value }) {
    this.#requireSession();
    const chProps = ['channelName', 'frequency', 'rfState', 'txPower', ...this.settingsById.keys()];
    if (chProps.includes(propertyId)) {
      const i = (channelIndex ?? 1) - 1;
      if (!this.ch[i]) throw bad(`no channel ${channelIndex}`);
      return this.#setChannel(i, propertyId, value);
    }
    const s = this.unitById.get(propertyId);
    if (!s) throw bad(`unknown property ${propertyId}`);
    if (!s.rw) throw bad(`${propertyId} is read-only`);
    return this.#setUnit(propertyId, value);
  }

  async #setChannel(i, id, value) {
    const ch = this.ch[i], n = i + 1;
    switch (id) {
      case 'channelName': {
        const name = c.encodeName(value);
        if (!name.length) throw bad('a channel name cannot be empty');
        await this.#chCmd(i, c.CMD.NAME, name);
        this.#scheduleSave();
        const back = c.parseNameReply(await this.#chCmd(i, c.CMD.NAME));
        if (back !== null) ch.name = back;
        this.report('channelName', { channels: { [n]: ch.name } });
        return;
      }
      case 'txPower': {
        this.#requirePowerAllowed(i);
        const mw = this.clampPower(i, value);
        await this.#requirePresentPower(i);
        if (ch.setMw === 0) {
          // off: the power is kept for when the channel is switched on
          ch.lastOnMw = mw;
          this.report('txPower', { channels: { [n]: mw } });
          return;
        }
        await this.#writePower(i, mw);
        return;
      }
      case 'rfState': {
        const on = toBool(value);
        // off is always allowed; on needs a known limit and the channel's present state
        if (!on) { await this.#writePower(i, 0); return; }
        this.#requirePowerAllowed(i);
        await this.#requirePresentPower(i);
        // on: the power it last ran at, or the power table's first entry
        const back = ch.lastOnMw ?? this.minPower();
        if (back === null) throw bad(`channel ${n}: no power to return to; set an output power first`);
        await this.#writePower(i, this.clampPower(i, back));
        return;
      }
      case 'powerOnStartup': {
        await this.#chCmd(i, c.CMD.POWER_ON_STARTUP, Buffer.from([toBool(value) ? 1 : 0]));
        this.#scheduleSave();
        const back = await this.#chCmd(i, c.CMD.POWER_ON_STARTUP);
        if (back?.length === 1) ch.powerOnStartup = back[0] !== 0;
        break;
      }
      case 'extAntennaMeasurement': {
        await this.#chCmd(i, c.CMD.EXT_ANT_MEAS, Buffer.from([toBool(value) ? 1 : 0]));
        this.#scheduleSave();
        const back = await this.#chCmd(i, c.CMD.EXT_ANT_MEAS);
        if (back?.length === 1) ch.extAntMeas = back[0] !== 0;
        const m = c.parseRfMeasured(await this.#try(() => this.#chCmd(i, c.CMD.RF_MEASURED)));
        if (m) ch.measured = m;
        break;
      }
      default:
        throw bad(`${id} is read-only`);
    }
    this.report(SETTINGS_KEY, { channels: { [n]: this.#channelSettings(i) } });
  }

  async #writePower(i, mw) {
    const n = i + 1;
    await this.#chCmd(i, c.CMD.RF_POWER, c.encodeRfPower(mw));
    if (mw > 0) this.ch[i].lastOnMw = mw;
    // the unit takes a moment to apply a power: it is read back after a pause
    if (this.readbackDelayMs > 0) await sleep(this.readbackDelayMs);
    // a set power the unit does not give after a write is no longer known
    if (!(await this.#readPower(i))) this.ch[i].setMw = null;
    this.report('txPower', { channels: { [n]: this.#shownPower(i) } });
    this.report('rfState', { channels: { [n]: this.#rfState(i) } });
  }

  async #setUnit(id, value) {
    switch (id) {
      case 'remoteLock': {
        await this.#unitCmd(c.CMD.LOCK, Buffer.from([toBool(value) ? 1 : 0]));
        this.#scheduleSave();
        const back = await this.#unitCmd(c.CMD.LOCK);
        if (back?.length === 1) this.unit.remoteLock = back[0] !== 0;
        this.report(UNIT_KEY, { remoteLock: this.unit.remoteLock });
        return;
      }
      case 'displayBrightness':
      case 'displayTimeout': {
        const asked = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
        if (!Number.isFinite(asked)) throw bad(id === 'displayBrightness' ? 'display brightness must be a number' : 'display timeout must be a number of seconds');
        // brightness and timeout travel together: the one not being changed is the unit's own, never a made-up one
        let brightness = this.unit.displayBrightness, timeout = this.unit.displayTimeout;
        if (brightness === undefined || timeout === undefined) {
          const d = c.parseDisplay(await this.#try(() => this.#unitCmd(c.CMD.DISPLAY)));
          if (!d) throw new Error(`${this.link.host} did not give its display settings, so nothing was written`);
          brightness = d.brightness; timeout = d.timeoutS;
        }
        if (id === 'displayBrightness') {
          brightness = Math.max(c.BRIGHTNESS.min, Math.min(c.BRIGHTNESS.max, Math.round(asked)));
        } else {
          timeout = c.snapTimeout(asked);
        }
        await this.#unitCmd(c.CMD.DISPLAY, Buffer.from([timeout, brightness]));
        this.#scheduleSave();
        const d = c.parseDisplay(await this.#unitCmd(c.CMD.DISPLAY));
        if (d) { this.unit.displayBrightness = d.brightness; this.unit.displayTimeout = d.timeoutS; }
        this.report(UNIT_KEY, { displayBrightness: this.unit.displayBrightness, displayTimeout: this.unit.displayTimeout });
        return;
      }
      default:
        throw bad(`${id} is read-only`);
    }
  }
}
