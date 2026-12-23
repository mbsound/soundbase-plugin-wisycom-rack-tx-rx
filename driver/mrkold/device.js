// One MRK920 rack receiver as a SoundBase device: eight channels, one per
// receiver-module slot (1..8). Slots without a module are reported as absent
// (`present: false` in the channel settings); SoundBase fixes the channel count
// when the device is added, so all eight are always declared.
//
// The concentrator (address '0') holds the unit-wide settings: name, RF input
// band, antenna bias, power supplies, fitted modules. Each receiver module
// (address '1'..'8') holds its own name, frequency, squelch, audio settings and
// live status.
//
// Writes are clamped to what the unit accepts, sent, then read back after a
// short pause; the value the unit reports is what gets reported. A value the
// unit has not given stays unknown, and a write that needs it is refused.
// Live meters and lights come from each receiver's READ command.
//
// SoundBase takes the list of settings (with their choices and limits) once,
// when the device is opened. What the unit reports can change after that (the
// RF input band, which modules are fitted), so every write is checked against
// the unit's state at the time of the write, never against that list.

import {
  CMD, CONCENTRATOR, MAX_RECEIVERS, DEFAULT_PASSWORD, rxAddress,
  decodeName, encodeName, decodeId, decodeConcStatus, decodeConfig, decodeRfBand, encodeRfBand, RF_BANDS, bandsFor,
  decodeAbias, encodeAbias, decodePss, decodeError,
  decodeRxStatus, decodeFreq, encodeFreq, decodeRange, PLL_STEP_HZ, decodeNch, decodeSelCh, selChText,
  decodeSquelch, encodeSquelch, SQUELCH_TAB, SQUELCH_MAX, decodeTone, encodeTone, TONE_OUT,
  decodeDisp, encodeDisp, DISPLAY_MODES, decodeNrSys, encodeNrSys, NR_SYSTEMS, NR_SYSTEMS_J,
  decodeBool, encodeBool, decodeAoc, encodeAoc, TSQ_MODES, TSQ_ADV_OUT, decodeTemp,
  decodeRead, encodeRun, toMeters, BATTERY_PERCENT, NAME_SIZE,
} from './codec.js';

export const UNIT_KEY = 'x.wisycom-rack-tx-rx.unit';
export const SETTINGS_KEY = 'x.wisycom-rack-tx-rx.settings';

const NACK = 0x15;
/** Error codes that are not shown: 0 (nothing coded) and 5 (a command the unit did not take). */
const QUIET_CONC_ERRORS = new Set([0, 5]);
const QUIET_RX_ERRORS = new Set([5]);

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toBool = (v) => v === true || v === 1 || v === 'true' || v === 'on' || v === 'ON' || v === '1';
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
/** An enum value given as one of its labels (any of the label sets), or as its index; anything else is refused. */
function enumIndex(labelSets, v) {
  for (const options of labelSets) {
    const i = options.findIndex((o) => o.toLowerCase() === String(v).trim().toLowerCase());
    if (i >= 0) return i;
  }
  const n = Number(v);
  if (Number.isFinite(n) && String(v).trim() !== '') return clamp(Math.round(n), 0, labelSets[0].length - 1);
  throw bad(`${v} is not one of ${labelSets[0].join(', ')}`);
}

export class Mrk920Device {
  /**
   * @param {object} o
   * @param {import('./link.js').MrkOldLink} o.link
   * @param {object} o.model   MODELS entry
   * @param {(key: string, value: any) => void} o.report
   * @param {string} [o.password]  tried first on OPEN when the unit asks for one; the factory password after it
   */
  constructor({ link, model, report, password = '' }) {
    this.link = link;
    this.model = model;
    this.report = report;
    this.channelCount = MAX_RECEIVERS;
    this.readBackDelayMs = 100;
    // each command of the open sequence: sends before giving up, and the wait for each
    this.openTries = 3;
    this.openTimeoutMs = 1000;
    this.password = password ?? '';
    this.opened = false;
    // the unit answered OPEN with a refusal (every password tried)
    this.passwordRefused = false;
    /** What the open sequence found that the user should know: [{ id, severity, message }]. */
    this.warnings = [];
    // the password-required bit as read after the open sequence (null: not read)
    this.passwordBitAfterOpen = null;
    this.conc = { id: null, status: null, config: null, name: null, rfBand: null, abias: null, pss: null, error: null };
    this.rx = Array.from({ length: MAX_RECEIVERS }, () => ({ present: false }));
    this.#defineProperties();
  }

  // ----------------------------------------------------------------- wire

  #req(address, cmd, payload, opts) {
    return this.link.request(address, cmd, payload ?? null, opts);
  }

  /** A read that may fail: the reply payload, or null. */
  async #read(address, cmd, opts) {
    try {
      return (await this.#req(address, cmd, null, opts))?.payload ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Autostatus off for every receiver. The answer is waited for like any other
   * (so that it cannot arrive during the next command and be taken for that
   * command's answer); a unit that gives none, or refuses, is carried on with.
   */
  async #runOff(opts) {
    try {
      await this.#req(CONCENTRATOR, CMD.RUN, encodeRun([]), opts);
    } catch {}
  }

  /**
   * The open sequence: STATUS, autostatus off, OPEN when the unit asks for a
   * password, then the unit's ID. Each is sent up to three times, a second apart.
   *
   * The unit accepts a password by acknowledging OPEN and refuses it with NACK.
   * The configured password is tried first, then the factory one. A refusal does
   * not end the sequence: it is kept as a warning and the reads go ahead, so
   * what the unit still answers is shown. STATUS is read again after an accepted
   * OPEN for information only: whether its password bit clears is not what decides.
   */
  async #open() {
    if (this.opened) return;
    const opts = { tries: this.openTries, timeoutMs: this.openTimeoutMs };
    this.conc.status = decodeConcStatus(await this.#read(CONCENTRATOR, CMD.STATUS, opts));
    // the first thing every rack answers: when it does not, the rest of the open would only wait on more timeouts
    if (!this.conc.status) throw new Error(`${this.link.host} does not answer as an MRK920`);
    await this.#runOff(opts);
    this.passwordRefused = false;
    if (this.conc.status?.passwordRequired) {
      const tries = [...new Set([this.password, DEFAULT_PASSWORD].filter(Boolean))];
      let accepted = false;
      for (const pw of tries) {
        try {
          await this.#req(CONCENTRATOR, CMD.OPEN, Buffer.from(pw, 'latin1'), opts);
          accepted = true;
          break;
        } catch (err) {
          if (err.status !== NACK) throw err;
        }
      }
      this.passwordRefused = !accepted;
      if (accepted) {
        const st = decodeConcStatus(await this.#read(CONCENTRATOR, CMD.STATUS, opts));
        if (st) this.conc.status = st;
      }
    }
    this.warnings = this.passwordRefused
      ? [{
        id: 'password-refused', severity: 'warning',
        message: this.password
          ? 'the unit refused the password: check the Unit password in the device settings'
          : 'the unit has a changed password: enter it in the device settings (Unit password)',
      }]
      : [];
    this.passwordBitAfterOpen = this.conc.status ? this.conc.status.passwordRequired : null;
    this.conc.id = decodeId(await this.#read(CONCENTRATOR, CMD.ID, opts)) ?? this.conc.id;
    this.opened = true;
  }

  // ----------------------------------------------------------------- per-field reads

  #rxReads = {
    name: async (n) => decodeName(await this.#read(rxAddress(n), CMD.NAME)),
    status: async (n) => decodeRxStatus(await this.#read(rxAddress(n), CMD.STATUS)),
    temp: async (n) => decodeTemp(await this.#read(rxAddress(n), CMD.TEMP)),
    tone: async (n) => decodeTone(await this.#read(rxAddress(n), CMD.TONE)),
    disp: async (n) => decodeDisp(await this.#read(rxAddress(n), CMD.DISP)),
    nr: async (n) => decodeNrSys(await this.#read(rxAddress(n), CMD.NRSYS)),
    peakHold: async (n) => decodeBool(await this.#read(rxAddress(n), CMD.PKHOLD)),
    range: async (n) => decodeRange(await this.#read(rxAddress(n), CMD.RANGE)),
    nch: async (n) => decodeNch(await this.#read(rxAddress(n), CMD.NCH)),
    squelch: async (n) => {
      const v = decodeSquelch(await this.#read(rxAddress(n), CMD.SQUELCH));
      return v === null ? null : clamp(v, 0, SQUELCH_MAX);
    },
    aoc: async (n) => decodeAoc(await this.#read(rxAddress(n), CMD.AOC)),
    ch: async (n) => decodeSelCh(await this.#read(rxAddress(n), CMD.CH)),
    freqHz: async (n) => decodeFreq(await this.#read(rxAddress(n), CMD.FREQ)),
  };

  #concReads = {
    name: async () => decodeName(await this.#read(CONCENTRATOR, CMD.NAME)),
    rfBand: async () => decodeRfBand(await this.#read(CONCENTRATOR, CMD.RFBAND)),
    abias: async () => decodeAbias(await this.#read(CONCENTRATOR, CMD.ABIAS)),
    pss: async () => decodePss(await this.#read(CONCENTRATOR, CMD.PSS)),
  };

  /** Model and firmware as the unit reports them (after refresh). */
  identity() {
    return {
      model: this.conc.id?.name || this.model.name,
      firmware: this.conc.id?.version ?? undefined,
    };
  }

  // ----------------------------------------------------------------- properties

  /** Expander labels of receiver i: region J modules name the three systems differently. */
  #nrLabels(i) {
    return /^j$/i.test(this.rx[i]?.id?.region ?? '') ? NR_SYSTEMS_J : NR_SYSTEMS;
  }

  #bandOptions() {
    const cfg = this.conc.config;
    const keys = cfg ? bandsFor(cfg.rfModule, this.conc.rfBand) : (RF_BANDS.has(this.conc.rfBand) ? [this.conc.rfBand] : []);
    return keys;
  }

  #defineProperties() {
    const self = this;
    const rx = (i) => self.rx[i];
    const ro = 'readOnly';
    const enumGet = (labels, v) => (v === null || v === undefined ? null : labels[v] ?? String(v));
    const aocWrite = (i, change) => {
      // the command carries all six fields: without the unit's current ones nothing is written
      const cur = rx(i).aoc;
      if (!cur) throw bad('the tone squelch settings have not been read from the unit yet');
      const o = { ...cur, ...change };
      // a field the unit reported with a code that has no meaning here is not known, and is not made up
      for (const k of ['tsq', 'lineAdv', 'comAdv', 'gpiAdv']) {
        if (o[k] === null || o[k] === undefined) throw bad('the unit reports a tone squelch setting this plugin cannot read: nothing was written');
      }
      return self.#req(rxAddress(i + 1), CMD.AOC_WR, encodeAoc(o));
    };
    const advProp = (id, label, key) => ({
      id, label, group: 'toneSquelch', field: 'aoc', value: { type: 'enum', options: TSQ_ADV_OUT },
      get: (i) => enumGet(TSQ_ADV_OUT, rx(i).aoc?.[key]),
      set: (i, v) => aocWrite(i, { [key]: enumIndex([TSQ_ADV_OUT], v) }),
    });

    // channel settings: get(i) -> shown value; set(i, v) -> write (read back of `field` follows)
    this.channelProps = [
      { id: 'present', label: 'Receiver module fitted', group: 'channel', access: ro, value: { type: 'boolean' }, get: (i) => rx(i).present },
      {
        id: 'squelch', label: 'Squelch', group: 'rf', field: 'squelch', value: { type: 'enum', options: SQUELCH_TAB },
        get: (i) => enumGet(SQUELCH_TAB, rx(i).squelch),
        set: (i, v) => self.#req(rxAddress(i + 1), CMD.SQUELCH_WR, encodeSquelch(enumIndex([SQUELCH_TAB], v), true)),
      },
      {
        id: 'channelMemory', label: 'Channel memory', group: 'rf', field: 'ch', access: ro, value: { type: 'string', maxLength: 16 },
        get: (i) => selChText(rx(i).ch),
      },
      {
        id: 'tuningRange', label: 'Tuning range', group: 'rf', field: 'range', access: ro, value: { type: 'string', maxLength: 24 },
        get: (i) => (rx(i).range ? `${rx(i).range.minMHz}–${rx(i).range.maxMHz} MHz` : null),
      },
      {
        id: 'toneSquelch', label: 'Tone squelch', group: 'toneSquelch', field: 'aoc', value: { type: 'enum', options: TSQ_MODES },
        get: (i) => enumGet(TSQ_MODES, rx(i).aoc?.tsq),
        set: (i, v) => aocWrite(i, { tsq: enumIndex([TSQ_MODES], v) }),
      },
      {
        id: 'comWithToneSquelchOff', label: 'COM active (tone squelch off)', group: 'toneSquelch', field: 'aoc', value: { type: 'boolean' },
        get: (i) => rx(i).aoc?.comTsqOff ?? null,
        set: (i, v) => aocWrite(i, { comTsqOff: toBool(v) }),
      },
      {
        id: 'comWithToneSquelchOn', label: 'COM active (tone squelch on)', group: 'toneSquelch', field: 'aoc', value: { type: 'boolean' },
        get: (i) => rx(i).aoc?.comTsqOn ?? null,
        set: (i, v) => aocWrite(i, { comTsqOn: toBool(v) }),
      },
      advProp('lineInPttMode', 'LINE output in PTT mode', 'lineAdv'),
      advProp('comInPttMode', 'COM output in PTT mode', 'comAdv'),
      advProp('gpiInPttMode', 'GPI in PTT mode', 'gpiAdv'),
      {
        id: 'noiseReduction', label: 'Expander (NR system)', group: 'audio', field: 'nr',
        value: (i) => ({ type: 'enum', options: self.#nrLabels(i) }),
        get: (i) => enumGet(self.#nrLabels(i), rx(i).nr),
        set: (i, v) => self.#req(rxAddress(i + 1), CMD.NRSYS_WR, encodeNrSys(enumIndex([self.#nrLabels(i), NR_SYSTEMS, NR_SYSTEMS_J], v))),
      },
      {
        id: 'calibrationTone', label: 'Calibration tone', group: 'audio', field: 'tone', value: { type: 'enum', options: TONE_OUT },
        get: (i) => enumGet(TONE_OUT, rx(i).tone),
        set: (i, v) => self.#req(rxAddress(i + 1), CMD.TONE_WR, encodeTone(enumIndex([TONE_OUT], v))),
      },
      {
        id: 'peakHold', label: 'Peak hold', group: 'audio', field: 'peakHold', value: { type: 'boolean' },
        get: (i) => rx(i).peakHold ?? null,
        set: (i, v) => self.#req(rxAddress(i + 1), CMD.PKHOLD_WR, encodeBool(toBool(v))),
      },
      {
        id: 'display', label: 'Display shows', group: 'settings', field: 'disp', value: { type: 'enum', options: DISPLAY_MODES },
        get: (i) => enumGet(DISPLAY_MODES, rx(i).disp),
        set: (i, v) => self.#req(rxAddress(i + 1), CMD.DISP_WR, encodeDisp(enumIndex([DISPLAY_MODES], v))),
      },
      {
        id: 'panelLock', label: 'Front panel locked (remote control)', group: 'settings', field: 'status', value: { type: 'boolean' },
        get: (i) => rx(i).status?.remote ?? null,
        set: (i, v) => self.#req(rxAddress(i + 1), toBool(v) ? CMD.REMOTE_WR : CMD.LOCAL_WR),
      },
      { id: 'pllLocked', label: 'PLL locked', group: 'status', field: 'status', access: ro, value: { type: 'boolean' }, get: (i) => rx(i).status?.pllLocked ?? null },
      { id: 'outOfBand', label: 'Out of band', group: 'status', field: 'status', access: ro, value: { type: 'boolean' }, get: (i) => rx(i).status?.outOfBand ?? null },
      { id: 'temperature', label: 'Temperature', group: 'status', field: 'temp', access: ro, value: { type: 'number', unit: '°C' }, get: (i) => rx(i).temp ?? null },
      { id: 'error', label: 'Error', group: 'status', field: 'error', access: ro, value: { type: 'string', maxLength: 64 }, get: (i) => rx(i).error?.text ?? (rx(i).present ? 'none' : null) },
      { id: 'firmware', label: 'Firmware', group: 'status', field: 'id', access: ro, value: { type: 'string', maxLength: 16 }, get: (i) => rx(i).id?.version ?? null },
    ];

    const c = () => self.conc;
    const bandDescr = (k) => RF_BANDS.get(k)?.descr ?? (k === null || k === undefined ? null : String(k));
    const psText = (n) => {
      const cfg = c().config;
      if (!cfg) return null;
      if (!cfg[`powerSupply${n}Present`]) return 'not fitted';
      const ok = c().status?.[`powerSupply${n}Ok`];
      return ok === undefined ? 'fitted' : ok ? 'ok' : 'fault';
    };
    // the command sets both antennas: without the unit's current state nothing is written
    const abiasWrite = (change) => {
      const cur = c().abias;
      if (!cur) throw bad('the antenna bias state has not been read from the unit yet');
      const o = { a: cur.a.commandOn, b: cur.b.commandOn, ...change };
      return self.#req(CONCENTRATOR, CMD.ABIAS_WR, encodeAbias(o.a, o.b));
    };
    // the voltages of a supply that is fitted; blank for one that is not
    const volts = (n) => {
      if (!c().config?.[`powerSupply${n}Present`]) return null;
      const p = c().pss?.[`ps${n}`];
      return p ? `${p.v5} / ${p.v12} / ${p.vm12} V` : null;
    };
    // a module code that is not one of the known ones is shown as "-"
    const audioModule = (n) => {
      const v = c().config?.audioPeripherals[n];
      return v === undefined ? null : v === 'Error' ? '-' : v;
    };
    this.deviceProps = [
      {
        id: 'unitName', label: 'Unit name', group: 'unit', field: 'name', value: { type: 'string', maxLength: NAME_SIZE },
        get: () => c().name ?? null,
        set: (v) => self.#req(CONCENTRATOR, CMD.NAME_WR, encodeName(v, true)),
      },
      {
        id: 'rfBand', label: 'RF input band (TV channels)', group: 'unit', field: 'rfBand',
        value: () => ({ type: 'enum', options: self.#bandOptions().map(bandDescr) }),
        access: () => (self.#bandOptions().length > 1 ? 'readWrite' : ro),
        get: () => bandDescr(c().rfBand),
        set: (v) => {
          const keys = self.#bandOptions();
          if (!keys.length) throw bad('the RF module has no selectable band');
          let k = keys.find((x) => bandDescr(x) === String(v));
          if (k === undefined) {
            // a band number, or a frequency in MHz: the nearest band that fits the module
            const n = num(v, NaN);
            if (!Number.isFinite(n)) throw bad(`unknown RF band ${v}`);
            const target = n > 100 ? n : null;
            k = keys.reduce((best, x) => {
              const d = target === null ? Math.abs(x - n) : Math.abs((RF_BANDS.get(x).minMHz + RF_BANDS.get(x).maxMHz) / 2 - target);
              return best === null || d < best.d ? { k: x, d } : best;
            }, null).k;
          }
          return self.#req(CONCENTRATOR, CMD.RFBAND_WR, encodeRfBand(k));
        },
      },
      {
        id: 'antennaABias', label: 'Antenna A bias (booster)', group: 'antenna', field: 'abias', value: { type: 'boolean' },
        get: () => c().abias?.a.commandOn ?? null,
        set: (v) => abiasWrite({ a: toBool(v) }),
      },
      {
        id: 'antennaBBias', label: 'Antenna B bias (booster)', group: 'antenna', field: 'abias', value: { type: 'boolean' },
        get: () => c().abias?.b.commandOn ?? null,
        set: (v) => abiasWrite({ b: toBool(v) }),
      },
      { id: 'antennaAStatus', label: 'Antenna A booster', group: 'antenna', access: ro, value: { type: 'string', maxLength: 16 }, get: () => c().abias?.a.state ?? null },
      { id: 'antennaBStatus', label: 'Antenna B booster', group: 'antenna', access: ro, value: { type: 'string', maxLength: 16 }, get: () => c().abias?.b.state ?? null },
      { id: 'powerSupply1', label: 'Power supply 1', group: 'power', access: ro, value: { type: 'string', maxLength: 16 }, get: () => psText(1) },
      { id: 'powerSupply2', label: 'Power supply 2', group: 'power', access: ro, value: { type: 'string', maxLength: 16 }, get: () => psText(2) },
      { id: 'powerSupply1Voltages', label: 'Power supply 1 (+5 / +12 / -12)', group: 'power', access: ro, value: { type: 'string', maxLength: 32 }, get: () => volts(1) },
      { id: 'powerSupply2Voltages', label: 'Power supply 2 (+5 / +12 / -12)', group: 'power', access: ro, value: { type: 'string', maxLength: 32 }, get: () => volts(2) },
      { id: 'unitError', label: 'Error', group: 'diagnostics', access: ro, value: { type: 'string', maxLength: 64 }, get: () => c().error?.text ?? (c().status ? 'none' : null) },
      // the unit's answer to OPEN when it refused the password, with the command code
      {
        id: 'alarm', label: 'Alarm', group: 'diagnostics', access: ro, value: { type: 'string', maxLength: 48 },
        get: () => (self.passwordRefused ? `Command not acknowledged. (${CMD.OPEN.toString(16).toUpperCase()})` : null),
      },
      { id: 'receiverModules', label: 'Receiver modules fitted', group: 'info', access: ro, value: { type: 'string', maxLength: 24 }, get: () => (c().config ? self.#presentList() : null) },
      { id: 'rfModule', label: 'RF input module', group: 'info', access: ro, value: { type: 'string', maxLength: 48 }, get: () => c().config?.rfModuleText ?? null },
      { id: 'audioModule1', label: 'Audio module 1', group: 'info', access: ro, value: { type: 'string', maxLength: 16 }, get: () => audioModule(0) },
      { id: 'audioModule2', label: 'Audio module 2', group: 'info', access: ro, value: { type: 'string', maxLength: 16 }, get: () => audioModule(1) },
      { id: 'firmware', label: 'Firmware', group: 'info', access: ro, value: { type: 'string', maxLength: 16 }, get: () => c().id?.version ?? null },
    ];
    this.channelById = new Map(this.channelProps.map((p) => [p.id, p]));
    this.deviceById = new Map(this.deviceProps.map((p) => [p.id, p]));
  }

  #presentList() {
    const n = this.rx.map((r, i) => (r.present ? i + 1 : null)).filter(Boolean);
    return n.length ? n.join(', ') : 'none';
  }

  /**
   * Frequency limits of receiver i in Hz: its own range, narrowed to the RF input band when one is set.
   * Null until the receiver's range has been read.
   */
  #freqLimits(i) {
    const r = this.rx[i];
    if (!r.range) return null;
    let lo = r.range.minMHz * 1e6;
    let hi = r.range.maxMHz * 1e6;
    const band = RF_BANDS.get(this.conc.rfBand);
    if (band) {
      lo = Math.max(lo, band.minMHz * 1e6);
      hi = Math.min(hi, band.maxMHz * 1e6);
      if (lo > hi) [lo, hi] = [r.range.minMHz * 1e6, r.range.maxMHz * 1e6];
    }
    return { lo, hi, step: PLL_STEP_HZ };
  }

  properties() {
    const out = [];
    const present = this.rx.map((r, i) => i).filter((i) => this.rx[i].present);
    // the receivers' own tuning ranges. The RF input band narrows what can be tuned, but it can be changed
    // while the device is open and these limits cannot: the band is applied when a frequency is written.
    const lim = present.map((i) => this.rx[i].range).filter(Boolean);
    const step = PLL_STEP_HZ;
    out.push({
      id: 'channelName', label: 'Name', group: 'channel', scope: 'channel', access: 'readWrite',
      stateBinding: { key: 'channelName' }, value: { type: 'string', maxLength: NAME_SIZE },
    });
    out.push({
      id: 'frequency', label: 'Frequency', group: 'channel', scope: 'channel', access: 'readWrite',
      stateBinding: { key: 'frequency' },
      // the limits are the widest any fitted receiver reports; none are given while no range has been read
      value: {
        type: 'number',
        ...(lim.length ? { min: Math.min(...lim.map((l) => l.minMHz)), max: Math.max(...lim.map((l) => l.maxMHz)) } : {}),
        step: step / 1e6, unit: 'MHz',
      },
    });
    for (const p of this.channelProps) {
      const desc = (value) => ({
        id: p.id, label: p.label, group: p.group, scope: 'channel', access: p.access ?? 'readWrite',
        stateBinding: { key: SETTINGS_KEY, path: [p.id] }, value,
      });
      if (typeof p.value !== 'function') {
        out.push(desc(p.value));
        continue;
      }
      // a value that depends on the module: the first fitted module's for every channel,
      // then one descriptor per channel whose own differs
      const base = p.value(present[0] ?? 0);
      out.push(desc(base));
      for (const i of present) {
        const own = p.value(i);
        if (JSON.stringify(own) !== JSON.stringify(base)) out.push({ ...desc(own), channelIndex: i + 1 });
      }
    }
    for (const p of this.deviceProps) {
      out.push({
        id: p.id, label: p.label, group: p.group, scope: 'device',
        access: typeof p.access === 'function' ? p.access() : p.access ?? 'readWrite',
        stateBinding: { key: UNIT_KEY, path: [p.id] },
        value: typeof p.value === 'function' ? p.value() : p.value,
      });
    }
    return out;
  }

  propertyGroups() {
    return [
      { id: 'channel', label: 'Channel' },
      { id: 'rf', label: 'RF' },
      { id: 'audio', label: 'Audio' },
      { id: 'toneSquelch', label: 'PTT outputs', collapsed: true },
      { id: 'settings', label: 'Settings', collapsed: true },
      { id: 'status', label: 'Status', collapsed: true },
      { id: 'unit', label: 'Unit' },
      { id: 'antenna', label: 'Antenna bias' },
      { id: 'power', label: 'Power supplies', collapsed: true },
      { id: 'diagnostics', label: 'Diagnostics', collapsed: true },
      { id: 'info', label: 'Information', collapsed: true },
    ];
  }

  // ----------------------------------------------------------------- refresh

  async #refreshConcentrator() {
    const st = decodeConcStatus(await this.#read(CONCENTRATOR, CMD.STATUS));
    if (st) this.conc.status = st;
    const cfgPayload = await this.#read(CONCENTRATOR, CMD.CONFIG);
    const cfg = decodeConfig(cfgPayload);
    if (cfg) {
      this.conc.config = cfg;
      if (cfg.status) this.conc.status = cfg.status;
      cfg.rxPresent.forEach((p, i) => {
        if (!p && this.rx[i].present) this.rx[i] = { present: false };
        this.rx[i].present = p;
      });
    }
    for (const [k, fn] of Object.entries(this.#concReads)) {
      const v = await fn();
      if (v !== null || !(k in this.conc)) this.conc[k] = v;
    }
    const err = this.conc.status?.error ? decodeError(await this.#read(CONCENTRATOR, CMD.ERROR)) : null;
    this.conc.error = err && !QUIET_CONC_ERRORS.has(err.code) ? err : null;
  }

  async #refreshReceiver(i) {
    const n = i + 1;
    const r = this.rx[i];
    for (const [k, fn] of Object.entries(this.#rxReads)) {
      const v = await fn(n);
      if (v !== null || !(k in r)) r[k] = v;
    }
    if (!r.id) r.id = decodeId(await this.#read(rxAddress(n), CMD.ID));
    await this.#readError(i);
  }

  /** Which error receiver i has, asked for while its status says there is one. */
  async #readError(i, opts) {
    const r = this.rx[i];
    r.errorBit = r.status?.error ?? null;
    const err = r.status?.error ? decodeError(await this.#read(rxAddress(i + 1), CMD.ERROR, opts)) : null;
    r.error = err && !QUIET_RX_ERRORS.has(err.code) ? err : null;
  }

  /**
   * What the card of channel i goes by, next to the settings: which card to draw
   * ('rx' for a fitted module, 'empty' for a slot without one), and whether its
   * alarm light, battery and error text are shown.
   */
  #cardState(i) {
    const r = this.rx[i];
    if (!r.present) return { card: 'empty', pllAlarm: null, batteryValid: null, errorShown: null };
    return {
      card: 'rx',
      pllAlarm: r.status ? !r.status.pllLocked : false,
      batteryValid: r.run?.batteryValid === true,
      errorShown: !!r.error,
    };
  }

  /** The channel values that follow the live data: status flags, error and the card state. */
  #liveSettings(i) {
    const o = this.#cardState(i);
    for (const id of ['panelLock', 'pllLocked', 'outOfBand', 'error']) o[id] = this.channelById.get(id).get(i);
    return o;
  }

  #channelSettings(i) {
    const o = {};
    for (const p of this.channelProps) o[p.id] = this.rx[i].present || p.id === 'present' ? p.get(i) : null;
    return { ...o, ...this.#cardState(i) };
  }

  #unitSettings() {
    const o = {};
    for (const p of this.deviceProps) o[p.id] = p.get();
    return o;
  }

  #mhz = (hz) => (typeof hz === 'number' && hz > 0 ? Math.round(hz / 1000) / 1000 : null);

  /** Reads everything and reports it. */
  async refresh() {
    await this.#open();
    await this.#refreshConcentrator();
    // a refused password, and nothing read after it: the unit is not shown as working
    const c = this.conc;
    if (this.passwordRefused && !c.config && !c.abias && !c.pss && (c.rfBand ?? null) === null) {
      this.opened = false;
      throw new Error(this.warnings[0]?.message ?? 'the unit refused the password');
    }
    // the unit asks for its password again (it restarted behind a connection that stayed up):
    // the open sequence is run again, then the unit-wide values are read afresh
    if (this.conc.status?.passwordRequired && this.passwordBitAfterOpen === false) {
      this.opened = false;
      await this.#open();
      await this.#refreshConcentrator();
    }
    for (let i = 0; i < MAX_RECEIVERS; i++) if (this.rx[i].present) await this.#refreshReceiver(i);
    const names = {}, freqs = {}, settings = {};
    for (let i = 0; i < MAX_RECEIVERS; i++) {
      const r = this.rx[i];
      names[i + 1] = r.present ? r.name ?? null : null;
      freqs[i + 1] = r.present ? this.#mhz(r.freqHz) : null;
      settings[i + 1] = this.#channelSettings(i);
    }
    this.report('channelName', { channels: names });
    this.report('frequency', { channels: freqs });
    this.report(SETTINGS_KEY, { channels: settings });
    this.report(UNIT_KEY, this.#unitSettings());
  }

  // ----------------------------------------------------------------- meters

  /**
   * Live status of every fitted receiver: RF levels, deviation, lights, transmitter battery.
   * A receiver whose error flag changes is asked for its error at once.
   */
  async pollStatus() {
    const opts = { priority: true, tries: 1, timeoutMs: 600 };
    const meters = {}, battery = {}, changed = {};
    for (let i = 0; i < MAX_RECEIVERS; i++) {
      const r = this.rx[i];
      if (!r.present) continue;
      let d = null;
      try {
        d = decodeRead((await this.#req(rxAddress(i + 1), CMD.READ, null, opts))?.payload, r.nr ?? 0);
      } catch {}
      if (!d) continue;
      const before = this.#liveSettings(i);
      if (d.status) r.status = d.status;
      r.run = d.run;
      if (d.status && d.status.error !== r.errorBit) await this.#readError(i, opts);
      const after = this.#liveSettings(i);
      const diff = Object.fromEntries(Object.entries(after).filter(([k, v]) => v !== before[k]));
      if (Object.keys(diff).length) changed[i + 1] = diff;
      const m = toMeters(d.run);
      if (m) meters[i + 1] = m;
      if (d.run.batteryValid) battery[i + 1] = { percent: BATTERY_PERCENT[d.run.batteryLevel] };
    }
    const now = Date.now();
    if (!Object.keys(meters).length) return false;
    this.report('meters', { timestamp: now, channels: meters });
    if (Object.keys(battery).length || this.batteryReported) {
      this.batteryReported = true;
      this.report('battery', { timestamp: now, channels: battery });
    }
    if (Object.keys(changed).length) this.report(SETTINGS_KEY, { channels: changed });
    return true;
  }

  // ----------------------------------------------------------------- writes

  /** Sends a write; a refusal is read back and reported before it is raised. */
  async #write(fn, readBack) {
    let refused = null;
    try {
      await fn();
    } catch (err) {
      if (err.status !== NACK) throw err;
      refused = err;
    }
    await sleep(this.readBackDelayMs);
    await readBack();
    if (refused) throw bad(`the MRK920 refused the change (${refused.message})`);
  }

  #channel(channelIndex) {
    const i = num(channelIndex, 1) - 1;
    if (!(Number.isInteger(i) && i >= 0 && i < MAX_RECEIVERS)) throw bad(`no channel ${channelIndex}`);
    if (!this.rx[i].present) throw bad(`no receiver module in slot ${i + 1}`);
    return i;
  }

  async set({ propertyId, channelIndex, value }) {
    if (!this.opened) await this.#open();
    if (propertyId === 'channelName') {
      const i = this.#channel(channelIndex);
      await this.#write(
        () => this.#req(rxAddress(i + 1), CMD.NAME_WR, encodeName(value, true)),
        async () => {
          const v = await this.#rxReads.name(i + 1);
          if (v !== null) this.rx[i].name = v;
          this.report('channelName', { channels: { [i + 1]: this.rx[i].name ?? null } });
        },
      );
      return;
    }
    if (propertyId === 'frequency') {
      const i = this.#channel(channelIndex);
      // the limits are the unit's own, with the RF input band as it is set now: without them nothing is tuned
      const limits = this.#freqLimits(i);
      if (!limits) throw bad('the tuning range has not been read from the unit yet');
      const { lo, hi, step } = limits;
      const want = num(value, NaN) * 1e6;
      if (!Number.isFinite(want)) throw bad(`frequency ${value} is not a number`);
      let hz = Math.round(want / step) * step;
      if (hz < lo) hz = Math.ceil(lo / step) * step;
      if (hz > hi) hz = Math.floor(hi / step) * step;
      hz = clamp(hz, lo, hi);
      await this.#write(
        () => this.#req(rxAddress(i + 1), CMD.FREQ_WR, encodeFreq(hz)),
        async () => {
          const f = await this.#rxReads.freqHz(i + 1);
          if (f !== null) this.rx[i].freqHz = f;
          const ch = await this.#rxReads.ch(i + 1);
          if (ch !== null) this.rx[i].ch = ch;
          this.report('frequency', { channels: { [i + 1]: this.#mhz(this.rx[i].freqHz) } });
          this.report(SETTINGS_KEY, { channels: { [i + 1]: { channelMemory: this.channelById.get('channelMemory').get(i) } } });
        },
      );
      return;
    }
    const cp = this.channelById.get(propertyId);
    if (cp) {
      if (!cp.set) throw bad(`${propertyId} is read-only`);
      const i = this.#channel(channelIndex);
      await this.#write(
        () => cp.set(i, value),
        async () => {
          const v = await this.#rxReads[cp.field](i + 1);
          if (v !== null) this.rx[i][cp.field] = v;
          const changed = {};
          for (const p of this.channelProps) if (p.field === cp.field) changed[p.id] = p.get(i);
          this.report(SETTINGS_KEY, { channels: { [i + 1]: changed } });
        },
      );
      return;
    }
    const dp = this.deviceById.get(propertyId);
    if (dp) {
      const access = typeof dp.access === 'function' ? dp.access() : dp.access;
      if (!dp.set || access === 'readOnly') throw bad(`${propertyId} is read-only`);
      await this.#write(
        () => dp.set(value),
        async () => {
          const v = await this.#concReads[dp.field]();
          if (v !== null) this.conc[dp.field] = v;
          this.report(UNIT_KEY, this.#unitSettings());
        },
      );
      return;
    }
    throw bad(`unknown property ${propertyId}`);
  }

  /** Leaves autostatus off for the next controller. */
  async close() {
    if (this.link.connected) await this.#runOff({ noReply: true, settleMs: 150 });
    this.opened = false;
  }
}
