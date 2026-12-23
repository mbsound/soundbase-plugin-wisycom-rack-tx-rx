// One MRK950 or MRK960 dual receiver as a SoundBase device: two channels (the
// unit's two receivers) plus the unit's own settings and status.
//
// Bus layout and message formats are in codec.js. A number outside what the
// unit accepts is clamped; a value that is not a number, a choice the unit does
// not offer at that moment, or a write that needs a value the unit has not
// reported yet, is refused. A write is sent, then read back; the value the unit
// reports is what gets reported.
//
// SoundBase takes the list of settings (with their choices and limits) once,
// when the device is opened. What the unit reports can change after that, so
// every write is checked against the unit's state at the time of the write,
// never against the list as it was handed over.

import { CMD, NR_SUB, AUDIO_SUB, BATTERY_SUB, MODEL_IDS, FIRST_BASE, RECEIVERS_PER_UNIT,
  addressesOf, decodeFreq, encodeFreq, decodeName, encodeName, decodeVersion, versionAtLeast,
  decodeStatus, decodeStatusExt, withLastReading, toMeters, rfBarStep, decodeConfig, optionsText, hasLineOut, hasComOut,
  decodeEnabledNr, decodeAbias, encodeAbias, decodeTempSi, nrName, nrLabels, tsqModesFor,
  SQUELCH_LABELS, TSQ_MODES, OUT_LEVELS, OUT_LEVELS_HIGH, RSSI_DETECTORS, RSSI_DETECTOR_NAMES, WORD_CLOCK } from './codec.js';
import { receiverAlarms } from './errors.js';
import { parseId } from '../../identify.js';

export const UNIT_KEY = 'x.wisycom-rack-tx-rx.unit';
export const SETTINGS_KEY = 'x.wisycom-rack-tx-rx.settings';

const RX_NAME_SIZE = 12;
const UNIT_NAME_SIZE = 8;
const LINE_GAIN = { min: -24, max: 24 };
const TSQ_DELAY = { min: 0, max: 2000, step: 100 };
const DISPLAY_TIMEOUT = { min: 5, max: 120, step: 5 };
const DISPLAY_OFF_TIMEOUT = { min: 0, max: 240, step: 5 };
// The over-deviation light stays lit this long after the last reading above full scale.
const OVER_HOLD_MS = 1000;
// An event code that says the receiver's settings changed: they are read again.
const EVENT_SETTINGS_CHANGED = 1;

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toBool = (v) => v === true || v === 1 || v === 'true' || v === 'on' || v === 'ON' || v === '1';
/** A value that is a number (or text that reads as one); anything else is refused. */
function num(v, what) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  if (!Number.isFinite(n)) throw bad(`${what} needs a number`);
  return n;
}
const stepTo = (v, { min, max, step }, what) => clamp(min + Math.round((num(v, what) - min) / step) * step, min, max);
/** An enum value given as its label, or as its index; anything else is refused. */
function enumIndex(options, v, what) {
  const i = options.indexOf(String(v));
  if (i >= 0) return i;
  const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
  if (Number.isInteger(n)) return clamp(n, 0, options.length - 1);
  throw bad(`${what}: ${JSON.stringify(v)} is not one of its values`);
}

export class Mrk9x0Device {
  /**
   * @param {object} o
   * @param {import('../../link.js').Link} o.link
   * @param {object} o.model   MODELS entry
   * @param {(key: string, value: any) => void} o.report
   * @param {number} [o.base]  the unit's base bus address (1 for the unit on Ethernet; chained units: see rack.js)
   */
  constructor({ link, model, report, base }) {
    this.link = link;
    this.model = model;
    this.report = report;
    this.base = Number.isInteger(base) ? base : (model.base ?? FIRST_BASE);
    this.ad = addressesOf(this.base);
    this.isMrk960 = model.modelId === MODEL_IDS.MRK960;
    this.channelCount = RECEIVERS_PER_UNIT;
    this.opened = false;
    this.fsVersion = null;
    this.siVersion = null;
    this.idName = null;
    this.config = null;
    this.enabledNr = null;
    this.support = null;
    this.rx = Array.from({ length: RECEIVERS_PER_UNIT }, () => ({
      // what the card's meters hold between readings
      barA: { level: Infinity, up: true }, barB: { level: Infinity, up: true }, overUntil: 0, reading: null, cardLock: null,
    }));
    this.unit = {};
    this.alarms = new Map(); // list entry -> when it was last reported
    this.batteryReported = false;
    this.#defineProperties();
  }

  // ----------------------------------------------------------------- wire

  #req(dst, cmd, payload, opts) {
    return this.link.netv2(dst, cmd, payload ? Buffer.from(payload) : null, opts);
  }

  /** A read that may fail: the payload, or null. */
  async #read(dst, cmd, payload, opts) {
    try {
      return await this.#req(dst, cmd, payload, opts);
    } catch {
      return null;
    }
  }

  // ----------------------------------------------------------------- per-field reads

  #rxReads = {
    name: async (i) => decodeName(await this.#read(this.ad.rx[i], CMD.NAME), RX_NAME_SIZE),
    freqHz: async (i) => decodeFreq(await this.#read(this.ad.rx[i], CMD.TUNE_FREQUENCY)),
    // group, channel and the channel's frequency: five bytes, no more and no fewer
    tunedChannel: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.TUNE_CHANNEL);
      return p && p.length === 5 ? { group: p[0], channel: p[1] } : null;
    },
    squelch: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.SQUELCH);
      return p?.length === 1 && p[0] < SQUELCH_LABELS.length ? p[0] : null;
    },
    tsq: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.TSQ);
      return p && p.length >= 3 ? [p[0], p[1], p[2]] : null;
    },
    tsqDelay: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.AUDIO, [AUDIO_SUB.TSQ_DELAY]);
      return p && p.length >= 3 && p[0] === AUDIO_SUB.TSQ_DELAY ? p.readUInt16BE(1) : null;
    },
    nr: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.NR, [NR_SUB.SELECTED]);
      return p && p.length === 2 && p[0] === NR_SUB.SELECTED ? p[1] : null;
    },
    output: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.OUTPUT);
      return p && p.length >= 2 ? { level: p[0], calLine: !!(p[1] & 1), calCom: !!(p[1] & 2) } : null;
    },
    outGainAnalog: async (i) => this.#readOutGain(i, 0),
    outGainDigital: async (i) => this.#readOutGain(i, 1),
    freqDiv: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.FREQ_DIVERSITY);
      return p?.length === 1 ? p[0] !== 0 : null;
    },
    offTimeout: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.DISPLAY_OFF_TIMEOUT);
      return p?.length === 1 ? p[0] * 5 : null;
    },
    lock: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.LOCK);
      return p?.length === 1 ? p[0] !== 0 : null;
    },
    detector: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.RSSI_DETECTOR);
      return p?.length && p[0] < RSSI_DETECTOR_NAMES.length ? p[0] : null;
    },
    display: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.DISPLAY);
      return p && p.length === 2 ? [p[0], p[1]] : null;
    },
    txBattery: async (i) => {
      const p = await this.#read(this.ad.rx[i], CMD.BATTERY, [BATTERY_SUB.TX_DECODE]);
      return p && p.length >= 2 && p[0] === BATTERY_SUB.TX_DECODE ? p[1] !== 0 : null;
    },
  };

  /** The gain of one output (0 analog, 1 AES/EBU): the reply names the output it is for. */
  async #readOutGain(i, mode) {
    const p = await this.#read(this.ad.rx[i], CMD.AUDIO, [AUDIO_SUB.OUT_GAIN, 0, mode]);
    return p && p.length >= 4 && p[0] === AUDIO_SUB.OUT_GAIN && p[1] === 0 && p[2] === mode ? p.readInt8(3) : null;
  }

  #unitReads = {
    name: async () => decodeName(await this.#read(this.ad.si, CMD.NAME), UNIT_NAME_SIZE),
    abias: async () => decodeAbias(await this.#read(this.ad.si, CMD.ABIAS)),
    tempSi: async () => decodeTempSi(await this.#read(this.ad.si, CMD.TEMP_SI)),
    temperature: async () => {
      const p = await this.#read(this.ad.fs, CMD.TEMPERATURE);
      return p?.length === 1 ? p.readInt8(0) : null;
    },
    wordClock: async () => {
      const p = await this.#read(this.ad.fs, CMD.AUDIO, [AUDIO_SUB.WORD_CLOCK]);
      return p && p.length >= 2 && p[0] === AUDIO_SUB.WORD_CLOCK ? p[1] : null;
    },
  };

  // ----------------------------------------------------------------- what this unit supports

  /** Features by model and main-processor firmware; with no firmware version read, the later ones are off. */
  #decideSupport() {
    const v = this.fsVersion;
    const later = (text) => this.isMrk960 && versionAtLeast(v, text);
    return {
      highOutLevels: later('1.1.0.H'),
      outGain: later('1.1.0.H'),
      txBattery: later('1.1.0.H'),
      wordClock: later('1.1.0.H'),
      tsqDelay: later('1.1.0.v'),
      freqDiv: this.isMrk960,
      offTimeout: this.isMrk960,
      digitalGain: false, // set once the configuration shows an AES/EBU output
    };
  }

  async #open() {
    if (this.opened) return;
    const opts = { tries: 1, timeoutMs: 800 };
    await this.#read(this.ad.si, CMD.OPEN, null, opts);
    await this.#read(this.ad.fs, CMD.OPEN, null, opts);
    const id = parseId(await this.#read(this.ad.si, CMD.ID, null, opts));
    if (id) this.idName = id.name;
    this.fsVersion = decodeVersion(await this.#read(this.ad.fs, CMD.APP_VERSION, null, opts));
    this.siVersion = decodeVersion(await this.#read(this.ad.si, CMD.APP_VERSION, null, opts));
    this.config = decodeConfig(await this.#read(this.ad.fs, CMD.CONFIG));
    this.enabledNr = decodeEnabledNr(await this.#read(this.ad.fs, CMD.NR, [NR_SUB.ENABLED]));
    this.#applySupport();
    this.opened = true;
  }

  /** Works out what the unit supports from the firmware version and configuration read so far. */
  #applySupport() {
    const s = this.#decideSupport();
    s.digitalGain = s.outGain && !!this.config?.aesOut;
    this.support = s;
  }

  /** Starts the session with both processors; fails when neither answers as this unit. */
  async open() {
    await this.#open();
    if (!this.idName && !this.fsVersion && !this.siVersion && !this.config) {
      this.opened = false;
      throw new Error(`${this.link.host} does not answer as an ${this.model.name} at bus address ${this.base}`);
    }
  }

  /** Model and firmware as the unit reports them (after refresh). */
  identity() {
    return {
      model: this.idName || this.model.name,
      firmware: this.fsVersion?.text,
      secondaryFirmware: this.siVersion?.text,
      address: this.base,
    };
  }

  // ----------------------------------------------------------------- properties

  #defineProperties() {
    const self = this;
    const rx = (i) => self.rx[i];
    const sup = (k) => () => !!self.support?.[k];
    const always = () => true;

    // channel settings: get(i) -> shown value; set(i, v) -> write (read back happens after)
    this.channelProps = [
      {
        id: 'squelch', label: 'RF squelch (dBuV)', group: 'rf', when: always, field: 'squelch',
        value: { type: 'enum', options: SQUELCH_LABELS },
        get: (i) => (rx(i).squelch === null || rx(i).squelch === undefined ? null : SQUELCH_LABELS[rx(i).squelch]),
        set: (i, v) => self.#req(self.ad.rx[i], CMD.SQUELCH, [enumIndex(SQUELCH_LABELS, v, 'RF squelch')]),
      },
      {
        // which modes a receiver can run depends on the NR system it is set to at the time, and that can change
        // while the device is open: every mode is listed, and a write is checked against the receiver's NR
        // system as it is then. A system the unit has not enabled has no mode at all.
        id: 'toneSquelch', label: 'Tone squelch', group: 'audio', when: always, field: 'tsq',
        value: { type: 'enum', options: TSQ_MODES },
        get: (i) => (rx(i).tsq ? TSQ_MODES[rx(i).tsq[0]] ?? String(rx(i).tsq[0]) : null),
        set: (i, v) => {
          const cur = rx(i).tsq;
          if (!cur) throw bad('tone squelch settings have not been read from the receiver');
          const mode = TSQ_MODES[enumIndex(TSQ_MODES, v, 'tone squelch')];
          const usable = self.tsqModes(i);
          if (!usable.includes(mode)) {
            throw bad(`tone squelch ${mode} is not available with NR system ${self.#nrLabel(rx(i).nr) ?? 'unknown'}`
              + (usable.length ? ` (available: ${usable.join(', ')})` : ''));
          }
          rx(i).tsq = null;
          return self.#req(self.ad.rx[i], CMD.TSQ, [TSQ_MODES.indexOf(mode), cur[1], cur[2]]);
        },
      },
      {
        id: 'toneSquelchDelay', label: 'Tone squelch delay', group: 'audio', when: sup('tsqDelay'), field: 'tsqDelay',
        value: { type: 'number', ...TSQ_DELAY, unit: 'ms' },
        get: (i) => rx(i).tsqDelay ?? null,
        set: (i, v) => {
          const b = Buffer.alloc(3);
          b[0] = AUDIO_SUB.TSQ_DELAY;
          b.writeUInt16BE(stepTo(v, TSQ_DELAY, 'tone squelch delay'), 1);
          return self.#req(self.ad.rx[i], CMD.AUDIO, b);
        },
      },
      {
        // the tone squelch setting belongs to the NR system: it is read again after a change
        id: 'noiseReduction', label: 'NR system', group: 'audio', when: always, field: 'nr', alsoRead: ['tsq'],
        value: () => ({ type: 'enum', options: self.#nrOptions() }),
        get: (i) => self.#nrLabel(rx(i).nr),
        // only a system the unit lists as enabled is ever selected; anything else is refused
        set: (i, v) => {
          const codes = self.enabledNr;
          if (!codes) throw bad('the NR systems this unit has enabled have not been read from the unit');
          const labels = nrLabels(codes);
          let code = codes.find((c) => labels.get(c) === String(v));
          const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
          if (code === undefined && Number.isInteger(n) && codes.includes(n)) code = n;
          if (code === undefined) throw bad(`NR system ${JSON.stringify(v)} is not one this unit has enabled`);
          rx(i).tsq = null; // it belongs to the system that is being left
          return self.#req(self.ad.rx[i], CMD.NR, [NR_SUB.SELECTED, code]);
        },
      },
      {
        id: 'maxOutputLevel', label: 'Maximum output level', group: 'audio', when: always, field: 'output',
        value: () => ({ type: 'enum', options: self.#outLevels() }),
        get: (i) => (rx(i).output ? self.#outLevels()[rx(i).output.level] ?? String(rx(i).output.level) : null),
        set: (i, v) => self.#writeOutput(i, { level: enumIndex(self.#outLevels(), v, 'maximum output level') }),
      },
      {
        // only for an output the unit is fitted with
        id: 'calToneLine', label: 'Calibration tone on LINE', group: 'audio', when: () => hasLineOut(self.config), field: 'output',
        value: { type: 'boolean' },
        get: (i) => rx(i).output?.calLine ?? null,
        set: (i, v) => self.#writeOutput(i, { calLine: toBool(v) }),
      },
      {
        id: 'calToneCom', label: 'Calibration tone on COM', group: 'audio', when: () => hasComOut(self.config), field: 'output',
        value: { type: 'boolean' },
        get: (i) => rx(i).output?.calCom ?? null,
        set: (i, v) => self.#writeOutput(i, { calCom: toBool(v) }),
      },
      {
        id: 'lineGainAnalog', label: 'LINE output gain (analog)', group: 'audio', when: sup('outGain'), field: 'outGainAnalog',
        value: { type: 'number', ...LINE_GAIN, step: 1, unit: 'dB' },
        get: (i) => rx(i).outGainAnalog ?? null,
        set: (i, v) => self.#writeOutGain(i, 0, v),
      },
      {
        id: 'lineGainDigital', label: 'LINE output gain (AES/EBU)', group: 'audio', when: sup('digitalGain'), field: 'outGainDigital',
        value: { type: 'number', ...LINE_GAIN, step: 1, unit: 'dB' },
        get: (i) => rx(i).outGainDigital ?? null,
        set: (i, v) => self.#writeOutGain(i, 1, v),
      },
      {
        id: 'frequencyDiversity', label: 'Frequency diversity', group: 'rf', when: sup('freqDiv'), field: 'freqDiv',
        value: { type: 'boolean' },
        get: (i) => rx(i).freqDiv ?? null,
        set: (i, v) => self.#req(self.ad.rx[i], CMD.FREQ_DIVERSITY, [toBool(v) ? 1 : 0]),
      },
      {
        id: 'rssiDetector', label: 'RSSI detector', group: 'rf', when: always, field: 'detector',
        value: { type: 'enum', options: RSSI_DETECTORS },
        get: (i) => (rx(i).detector === null || rx(i).detector === undefined ? null : RSSI_DETECTOR_NAMES[rx(i).detector]),
        set: (i, v) => self.#req(self.ad.rx[i], CMD.RSSI_DETECTOR, [enumIndex(RSSI_DETECTORS, v, 'RSSI detector')]),
      },
      {
        id: 'tunedChannel', label: 'Channel memory (group.channel)', group: 'rf', when: always, field: 'tunedChannel',
        access: 'readOnly', value: { type: 'string', maxLength: 8 },
        get: (i) => (rx(i).tunedChannel ? `${rx(i).tunedChannel.group}.${rx(i).tunedChannel.channel}` : null),
      },
      {
        id: 'panelLock', label: 'Front panel locked', group: 'settings', when: always, field: 'lock',
        value: { type: 'boolean' },
        get: (i) => rx(i).lock ?? null,
        set: (i, v) => self.#req(self.ad.rx[i], CMD.LOCK, [toBool(v) ? 1 : 0]),
      },
      {
        id: 'txBatteryMonitor', label: 'Transmitter battery monitor', group: 'settings', when: sup('txBattery'), field: 'txBattery',
        value: { type: 'boolean' },
        get: (i) => rx(i).txBattery ?? null,
        set: (i, v) => self.#req(self.ad.rx[i], CMD.BATTERY, [BATTERY_SUB.TX_DECODE, toBool(v) ? 1 : 0]),
      },
      ...this.#displayProps(rx),
      {
        id: 'displayOffTimeout', label: 'Display off after', group: 'display', when: sup('offTimeout'), field: 'offTimeout',
        value: { type: 'number', ...DISPLAY_OFF_TIMEOUT, unit: 'min' },
        get: (i) => rx(i).offTimeout ?? null,
        set: (i, v) => self.#req(self.ad.rx[i], CMD.DISPLAY_OFF_TIMEOUT, [Math.trunc(stepTo(v, DISPLAY_OFF_TIMEOUT, 'display off time') / 5)]),
      },
    ];

    const u = () => self.unit;
    const cfg = () => self.config;
    const ro = 'readOnly';
    this.deviceProps = [
      {
        id: 'unitName', label: 'Unit name', group: 'unit', field: 'name', value: { type: 'string', maxLength: UNIT_NAME_SIZE },
        get: () => u().name ?? null,
        set: (v) => self.#req(self.ad.si, CMD.NAME, encodeName(v, UNIT_NAME_SIZE)),
      },
      // each booster has an activation, which is what gets written, and a switch that shows whether it is on;
      // its voltage and current are judged only while the switch is on
      ...['a', 'b'].flatMap((k) => {
        const X = k.toUpperCase();
        const state = () => u().abias?.[k];
        const whileOn = (bit) => () => (state() ? (state().on ? state()[bit] : null) : null);
        return [
          {
            id: `booster${X}`, label: `Antenna ${X} booster activation`, group: 'booster', field: 'abias', value: { type: 'boolean' },
            get: () => state()?.onFromRemote ?? null,
            set: (v) => {
              const cur = u().abias;
              if (!cur) throw bad('the antenna booster state has not been read from the unit');
              const want = { a: cur.a.onFromRemote, b: cur.b.onFromRemote, [k]: toBool(v) };
              return self.#req(self.ad.si, CMD.ABIAS, encodeAbias(want.a, want.b));
            },
          },
          { id: `booster${X}Switch`, label: `Antenna ${X} booster switch`, group: 'booster', access: ro, value: { type: 'boolean' }, get: () => state()?.on ?? null },
          { id: `booster${X}Ok`, label: `Antenna ${X} booster voltage OK`, group: 'booster', access: ro, value: { type: 'boolean' }, get: whileOn('ok') },
          { id: `booster${X}CurrentOk`, label: `Antenna ${X} booster current OK`, group: 'booster', access: ro, value: { type: 'boolean' }, get: whileOn('currentOk') },
        ];
      }),
      // the errors the receivers have reported, one entry each, until the list is cleared
      { id: 'alarms', label: 'Alarms', group: 'alarms', access: ro, value: { type: 'string', maxLength: 2048 }, get: () => [...self.alarms.keys()].join('\n') },
      {
        id: 'alarmsClear', label: 'Clear the alarm list', group: 'alarms', value: { type: 'boolean' },
        get: () => false,
        set: (v) => { if (toBool(v)) self.alarms.clear(); },
      },
      { id: 'temperature', label: 'Temperature', group: 'diagnostics', access: ro, value: { type: 'number', unit: '°C' }, get: () => u().temperature ?? null },
      { id: 'secondaryTemperature', label: 'Temperature (control board)', group: 'diagnostics', access: ro, value: { type: 'number', unit: '°C' }, get: () => u().tempSi?.temperature ?? null },
      { id: 'fan1', label: 'Fan 1', group: 'diagnostics', access: ro, value: { type: 'string', maxLength: 16 }, get: () => fanText(u().tempSi, 1) },
      { id: 'fan2', label: 'Fan 2', group: 'diagnostics', access: ro, value: { type: 'string', maxLength: 16 }, get: () => fanText(u().tempSi, 2) },
      {
        id: 'wordClock', label: 'Word clock', group: 'diagnostics', access: ro, when: sup('wordClock'), value: { type: 'enum', options: WORD_CLOCK },
        get: () => (u().wordClock === null || u().wordClock === undefined ? null : WORD_CLOCK[u().wordClock] ?? String(u().wordClock)),
      },
      { id: 'options', label: 'Options', group: 'info', access: ro, value: { type: 'string', maxLength: 96 }, get: () => optionsText(cfg()) },
      { id: 'tuningRange', label: 'Tuning range', group: 'info', access: ro, value: { type: 'string', maxLength: 24 }, get: () => (cfg() ? `${cfg().minFreqMHz}–${cfg().maxFreqMHz} MHz` : null) },
      { id: 'tuningStep', label: 'Tuning step', group: 'info', access: ro, value: { type: 'number', unit: 'kHz' }, get: () => (cfg() ? cfg().pllStepHz / 1000 : null) },
      { id: 'enabledNr', label: 'NR systems enabled', group: 'info', access: ro, value: { type: 'string', maxLength: 256 }, get: () => (self.enabledNr ? [...nrLabels(self.enabledNr).values()].join(', ') : null) },
      { id: 'firmware', label: 'Firmware (audio / RF)', group: 'info', access: ro, value: { type: 'string', maxLength: 16 }, get: () => self.fsVersion?.text ?? null },
      { id: 'secondaryFirmware', label: 'Firmware (control)', group: 'info', access: ro, value: { type: 'string', maxLength: 16 }, get: () => self.siVersion?.text ?? null },
    ];
    this.channelById = new Map(this.channelProps.map((p) => [p.id, p]));
    this.deviceById = new Map(this.deviceProps.map((p) => [p.id, p]));
  }

  /**
   * Display settings, two bytes per receiver. MRK960: [0] backlight timeout
   * (5..120 s), [1] brightness (0..15). MRK950: [0] backlight (0..15), [1]
   * contrast (0..10).
   */
  #displayProps(rx) {
    const self = this;
    // both values go in one message: the one that is not being changed is sent as the receiver reported it
    const write = (i, which, v) => {
      const cur = rx(i).display;
      if (!cur) throw bad('display settings have not been read from the receiver');
      const next = [...cur];
      next[which] = v;
      return self.#req(self.ad.rx[i], CMD.DISPLAY, next);
    };
    const always = () => true;
    if (this.isMrk960) {
      return [
        {
          id: 'displayTimeout', label: 'Display backlight timeout', group: 'display', when: always, field: 'display',
          value: { type: 'number', ...DISPLAY_TIMEOUT, unit: 's' },
          get: (i) => rx(i).display?.[0] ?? null,
          set: (i, v) => write(i, 0, stepTo(v, DISPLAY_TIMEOUT, 'display backlight timeout')),
        },
        {
          id: 'displayContrast', label: 'Brightness', group: 'display', when: always, field: 'display',
          value: { type: 'number', min: 0, max: 15, step: 1 },
          get: (i) => rx(i).display?.[1] ?? null,
          set: (i, v) => write(i, 1, clamp(Math.round(num(v, 'brightness')), 0, 15)),
        },
      ];
    }
    return [
      {
        id: 'displayBacklight', label: 'Display backlight', group: 'display', when: always, field: 'display',
        value: { type: 'number', min: 0, max: 15, step: 1 },
        get: (i) => rx(i).display?.[0] ?? null,
        set: (i, v) => write(i, 0, clamp(Math.round(num(v, 'display backlight')), 0, 15)),
      },
      {
        id: 'displayContrast', label: 'Display contrast', group: 'display', when: always, field: 'display',
        value: { type: 'number', min: 0, max: 10, step: 1 },
        get: (i) => rx(i).display?.[1] ?? null,
        set: (i, v) => write(i, 1, clamp(Math.round(num(v, 'display contrast')), 0, 10)),
      },
    ];
  }

  /** The NR systems on offer: those the unit has enabled, else the ones its receivers are set to. */
  #nrCodes() {
    return this.enabledNr?.length ? this.enabledNr : [...new Set(this.rx.map((r) => r.nr).filter((c) => c !== null && c !== undefined))];
  }

  #nrOptions() {
    return [...nrLabels(this.#nrCodes()).values()];
  }

  /** The label of an NR code as the option list has it. */
  #nrLabel(code) {
    if (code === null || code === undefined) return null;
    return nrLabels(this.#nrCodes()).get(code) ?? nrName(code);
  }

  /** The tone squelch modes receiver i can run with the NR system it is set to now (none while that is unknown). */
  tsqModes(i) {
    return tsqModesFor(this.rx[i].nr, this.isMrk960, this.enabledNr);
  }

  #outLevels() {
    return this.support?.highOutLevels ? OUT_LEVELS_HIGH : OUT_LEVELS;
  }

  /**
   * Level and both calibration tones go in one message: what is not being changed is sent as the receiver
   * reported it. A level the receiver reported outside the known codes is never replaced by another one:
   * nothing is written until a level is chosen.
   */
  #writeOutput(i, change) {
    const cur = this.rx[i].output;
    if (!cur) throw bad('output settings have not been read from the receiver');
    const o = { ...cur, ...change };
    if (!(Number.isInteger(o.level) && o.level >= 0 && o.level < OUT_LEVELS.length)) {
      throw bad(`the receiver reports a maximum output level this plugin does not know (code ${o.level}): nothing was written`);
    }
    this.rx[i].output = null;
    return this.#req(this.ad.rx[i], CMD.OUTPUT, [o.level, (o.calLine ? 1 : 0) | (o.calCom ? 2 : 0)]);
  }

  #writeOutGain(i, mode, v) {
    const g = clamp(Math.round(num(v, 'output gain')), LINE_GAIN.min, LINE_GAIN.max);
    const b = Buffer.from([AUDIO_SUB.OUT_GAIN, 0, mode, g & 0xff]);
    return this.#req(this.ad.rx[i], CMD.AUDIO, b);
  }

  /** The tuning range and step the unit reports, or null while it has not reported them. */
  #freqRange() {
    const c = this.config;
    if (!c || !(c.minFreqMHz > 0) || !(c.maxFreqMHz > c.minFreqMHz) || !(c.pllStepHz > 0)) return null;
    return { minHz: c.minFreqMHz * 1e6, maxHz: c.maxFreqMHz * 1e6, step: c.pllStepHz };
  }

  properties() {
    const out = [];
    const range = this.#freqRange();
    out.push({
      id: 'channelName', label: 'Name', group: 'channel', scope: 'channel', access: 'readWrite',
      stateBinding: { key: 'channelName' }, value: { type: 'string', maxLength: RX_NAME_SIZE },
    });
    // the tuning range is the unit's own. While it has not been read no limits are given, and a write is
    // refused (see set); the setting stays writable, since the range is asked for again on every refresh.
    out.push({
      id: 'frequency', label: 'Frequency', group: 'channel', scope: 'channel', access: 'readWrite',
      stateBinding: { key: 'frequency' },
      value: range
        ? { type: 'number', min: range.minHz / 1e6, max: range.maxHz / 1e6, step: range.step / 1e6, unit: 'MHz' }
        : { type: 'number', unit: 'MHz' },
    });
    for (const p of this.channelProps) {
      if (!p.when()) continue;
      out.push({
        id: p.id, label: p.label, group: p.group, scope: 'channel', access: p.access ?? 'readWrite',
        stateBinding: { key: SETTINGS_KEY, path: [p.id] },
        value: typeof p.value === 'function' ? p.value() : p.value,
      });
    }
    for (const p of this.deviceProps) {
      if (p.when && !p.when()) continue;
      out.push({
        id: p.id, label: p.label, group: p.group, scope: 'device', access: p.access ?? 'readWrite',
        stateBinding: { key: UNIT_KEY, path: [p.id] }, value: p.value,
      });
    }
    return out;
  }

  propertyGroups() {
    return [
      { id: 'channel', label: 'Channel' },
      { id: 'rf', label: 'RF' },
      { id: 'audio', label: 'Audio' },
      { id: 'display', label: 'Display', collapsed: true },
      { id: 'settings', label: 'Settings', collapsed: true },
      { id: 'unit', label: 'Unit' },
      { id: 'booster', label: 'Antenna bias' },
      { id: 'alarms', label: 'Alarms' },
      { id: 'diagnostics', label: 'Diagnostics', collapsed: true },
      { id: 'info', label: 'Information', collapsed: true },
    ];
  }

  // ----------------------------------------------------------------- refresh

  #activeRxFields() {
    const f = new Set(['name', 'freqHz']);
    for (const p of this.channelProps) if (p.when()) f.add(p.field);
    return [...f];
  }

  #channelSettings(i) {
    const o = {};
    for (const p of this.channelProps) if (p.when()) o[p.id] = p.get(i);
    return { ...o, ...this.#cardTexts(i) };
  }

  /** The texts on a receiver's card: its memory channel and group, and the name of its NR system. */
  #cardTexts(i) {
    const t = this.rx[i].tunedChannel;
    const nr = this.rx[i].nr;
    return {
      cardChannel: t ? `CH: ${t.channel}` : null,
      cardGroup: t ? `GR: ${t.group}` : null,
      cardNr: nr === null || nr === undefined ? null : nrName(nr),
      cardLock: this.rx[i].cardLock, // from the live status: see pollStatus
      timelineOnly: false, // the card's meters in dBm and dB are for the timeline, never drawn
    };
  }

  /** Reads one receiver's settings. */
  async #readReceiver(i, fields) {
    for (const f of fields) {
      const v = await this.#rxReads[f](i);
      if (v !== null || f === 'output' || f === 'tsq' || !(f in this.rx[i])) this.rx[i][f] = v;
    }
  }

  #unitSettings() {
    const o = {};
    for (const p of this.deviceProps) if (!p.when || p.when()) o[p.id] = p.get();
    return o;
  }

  #mhz = (hz) => (typeof hz === 'number' && hz > 0 ? Math.round(hz / 1000) / 1000 : null);

  /** Reads everything and reports it. */
  async refresh() {
    await this.#open();
    // the firmware version, what the unit is fitted with and which NR systems it has: asked again until answered
    const once = { tries: 1, timeoutMs: 800 };
    if (!this.fsVersion) this.fsVersion = decodeVersion(await this.#read(this.ad.fs, CMD.APP_VERSION, null, once));
    if (!this.siVersion) this.siVersion = decodeVersion(await this.#read(this.ad.si, CMD.APP_VERSION, null, once));
    if (!this.config) this.config = decodeConfig(await this.#read(this.ad.fs, CMD.CONFIG));
    this.#applySupport();
    if (!this.enabledNr) this.enabledNr = decodeEnabledNr(await this.#read(this.ad.fs, CMD.NR, [NR_SUB.ENABLED]));
    const fields = this.#activeRxFields();
    for (let i = 0; i < RECEIVERS_PER_UNIT; i++) await this.#readReceiver(i, fields);
    for (const [k, fn] of Object.entries(this.#unitReads)) {
      if (k === 'wordClock' && !this.support.wordClock) continue;
      const v = await fn();
      if (v !== null || !(k in this.unit)) this.unit[k] = v;
    }
    const names = {}, freqs = {}, settings = {};
    for (let i = 0; i < RECEIVERS_PER_UNIT; i++) {
      names[i + 1] = this.rx[i].name ?? null;
      freqs[i + 1] = this.#mhz(this.rx[i].freqHz);
      settings[i + 1] = this.#channelSettings(i);
    }
    this.report('channelName', { channels: names });
    this.report('frequency', { channels: freqs });
    this.report(SETTINGS_KEY, { channels: settings });
    this.report(UNIT_KEY, this.#unitSettings());
  }

  // ----------------------------------------------------------------- meters

  /**
   * Live status of both receivers: meters, and transmitter battery where the receiver decodes it. A receiver
   * that says it has events or errors pending is asked for them.
   */
  async pollStatus() {
    const opts = { priority: true, tries: 1, timeoutMs: 700 };
    let st = {};
    try {
      st = decodeStatusExt(await this.#req(this.ad.fs, CMD.STATUS_EXT, null, opts));
    } catch {}
    for (let i = 0; i < RECEIVERS_PER_UNIT; i++) {
      if (st[i]) continue;
      try {
        const s = decodeStatus(await this.#req(this.ad.rx[i], CMD.STATUS, null, opts));
        if (s) st[i] = s;
      } catch {}
    }
    const meters = {}, battery = {}, texts = {};
    const now = Date.now();
    for (let i = 0; i < RECEIVERS_PER_UNIT; i++) {
      if (!st[i]) continue;
      const r = this.rx[i];
      r.status = st[i];
      // while the receiver sends scan data, RF and the flags are live and the rest stays as last read
      const s = withLastReading(st[i], r.reading);
      if (!st[i].scanData) r.reading = st[i];
      const m = toMeters(s, r.nr);
      // the RF bars as the receiver's meter moves them, and the over light held after the last over reading
      m.rfBarA = rfBarStep(r.barA, m.rfDbuvA);
      m.rfBarB = rfBarStep(r.barB, m.rfDbuvB);
      if (m.afOver) r.overUntil = now + OVER_HOLD_MS;
      m.afPeak = m.afOver || now < r.overUntil;
      meters[i + 1] = m;
      if (m.batteryValid) battery[i + 1] = { percent: s.batteryPercent };
      // the card says in words whether the front panel is locked; said again only when it changes
      const lock = s.remoteLocked ? 'Locked' : 'Unlocked';
      if (lock !== r.cardLock) texts[i + 1] = { cardLock: (r.cardLock = lock) };
    }
    if (Object.keys(meters).length) this.report('meters', { timestamp: now, channels: meters });
    if (Object.keys(texts).length) this.report(SETTINGS_KEY, { channels: texts });
    if (Object.keys(battery).length || this.batteryReported) {
      this.batteryReported = true;
      this.report('battery', { timestamp: now, channels: battery });
    }
    for (let i = 0; i < RECEIVERS_PER_UNIT; i++) {
      if (st[i]?.eventsPending) await this.#readEvents(i, opts);
      else if (st[i]?.errorsPending) await this.#readErrors(i, opts);
    }
    return Object.keys(st).length > 0;
  }

  /** A receiver's pending events; when one says its settings changed, they are read again and reported. */
  async #readEvents(i, opts) {
    const p = await this.#read(this.ad.rx[i], CMD.EVENTS, null, opts);
    if (!p || !p.includes(EVENT_SETTINGS_CHANGED)) return;
    await this.#readReceiver(i, this.#activeRxFields());
    this.report('channelName', { channels: { [i + 1]: this.rx[i].name ?? null } });
    this.report('frequency', { channels: { [i + 1]: this.#mhz(this.rx[i].freqHz) } });
    this.report(SETTINGS_KEY, { channels: { [i + 1]: this.#channelSettings(i) } });
  }

  /** A receiver's pending errors, added to the alarm list. */
  async #readErrors(i, opts) {
    const p = await this.#read(this.ad.rx[i], CMD.ERRORS, null, opts);
    if (!p) return;
    const before = this.alarms.size;
    for (const text of receiverAlarms(i, p)) this.alarms.set(text, Date.now());
    if (this.alarms.size !== before) this.report(UNIT_KEY, this.#unitSettings());
  }

  // ----------------------------------------------------------------- writes

  async set({ propertyId, channelIndex, value }) {
    if (!this.opened) await this.#open();
    if (propertyId === 'channelName' || propertyId === 'frequency') {
      const i = (channelIndex ?? 1) - 1;
      if (!(i >= 0 && i < RECEIVERS_PER_UNIT)) throw bad(`no channel ${channelIndex}`);
      if (propertyId === 'channelName') {
        await this.#req(this.ad.rx[i], CMD.NAME, encodeName(value, RX_NAME_SIZE));
        this.rx[i].name = await this.#rxReads.name(i);
        this.report('channelName', { channels: { [i + 1]: this.rx[i].name } });
      } else {
        const range = this.#freqRange();
        if (!range) throw bad('the tuning range has not been read from the unit');
        const { minHz, maxHz, step } = range;
        const hz = clamp(Math.round((num(value, 'frequency') * 1e6) / step) * step, minHz, maxHz);
        await this.#req(this.ad.rx[i], CMD.TUNE_FREQUENCY, encodeFreq(hz));
        this.rx[i].freqHz = await this.#rxReads.freqHz(i);
        this.rx[i].tunedChannel = await this.#rxReads.tunedChannel(i);
        this.report('frequency', { channels: { [i + 1]: this.#mhz(this.rx[i].freqHz) } });
        this.report(SETTINGS_KEY, { channels: { [i + 1]: { tunedChannel: this.channelById.get('tunedChannel').get(i), ...this.#cardTexts(i) } } });
      }
      return;
    }
    const cp = this.channelById.get(propertyId);
    if (cp && cp.when()) {
      if (!cp.set) throw bad(`${propertyId} is read-only`);
      const i = (channelIndex ?? 1) - 1;
      if (!(i >= 0 && i < RECEIVERS_PER_UNIT)) throw bad(`no channel ${channelIndex}`);
      await cp.set(i, value);
      const fields = [cp.field, ...(cp.alsoRead ?? [])];
      for (const f of fields) {
        const v = await this.#rxReads[f](i);
        if (v !== null || f === 'output' || f === 'tsq') this.rx[i][f] = v;
      }
      const changed = {};
      for (const p of this.channelProps) if (fields.includes(p.field) && p.when()) changed[p.id] = p.get(i);
      this.report(SETTINGS_KEY, { channels: { [i + 1]: { ...changed, ...this.#cardTexts(i) } } });
      return;
    }
    const dp = this.deviceById.get(propertyId);
    if (dp && (!dp.when || dp.when())) {
      if (!dp.set) throw bad(`${propertyId} is read-only`);
      await dp.set(value);
      if (dp.field) {
        const v = await this.#unitReads[dp.field]();
        if (v !== null) this.unit[dp.field] = v;
      }
      this.report(UNIT_KEY, this.#unitSettings());
      return;
    }
    throw bad(`unknown property ${propertyId}`);
  }

  /** Ends the session with both processors. */
  async close() {
    const opts = { tries: 1, timeoutMs: 300 };
    await this.#read(this.ad.fs, 0x01, null, opts);
    await this.#read(this.ad.si, 0x01, null, opts);
    this.opened = false;
  }
}

function fanText(t, n) {
  if (!t) return null;
  if (t[`fan${n}Error`]) return 'error';
  return t[`fan${n}Active`] ? 'running' : 'off';
}
