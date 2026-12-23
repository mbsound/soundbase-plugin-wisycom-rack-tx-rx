// Which section of the settings dialog each table parameter is filed under.
//
// The dialog draws every section as a two-column grid, filling it row by row in the order the
// settings are listed. So a section holding exactly Group and Channel shows them side by side on
// a row of their own, and a section of squelch settings keeps them together. Sections that hold
// read-only measurements or rarely-touched settings start collapsed.

/** A parameter's name without its vendor group prefix: `RF.GROUP` -> `GROUP`. */
const bare = (k) => (k.includes('.') ? k.slice(k.indexOf('.') + 1) : k);
const vendorGroup = (k) => (k.includes('.') ? k.slice(0, k.indexOf('.')) : '');
const norm = (s) => s.replace(/[^A-Za-z0-9]/g, '').toLowerCase();

const SECTIONS = {
  tuning: { label: 'Group and channel' },
  rxTuning: { label: 'Receiver group and channel' },
  squelch: { label: 'Squelch' },
  rf: { label: 'RF' },
  audio: { label: 'Audio' },
  outputs: { label: 'Outputs' },
  headphones: { label: 'Headphones and volume' },
  equalizer: { label: 'Equalizer', collapsed: true },
  buttons: { label: 'Buttons, PTT and mute' },
  display: { label: 'Display and lights' },
  antennas: { label: 'Antennas' },
  calibration: { label: 'Calibration tone', collapsed: true },
  unit: { label: 'Unit' },
  presets: { label: 'Saved channel presets', collapsed: true },
  clock: { label: 'Clock and timecode', collapsed: true },
  recording: { label: 'Recording', collapsed: true },
  bluetooth: { label: 'Bluetooth', collapsed: true },
  network: { label: 'Network', collapsed: true },
  battery: { label: 'Battery', collapsed: true },
  readings: { label: 'Readings and status', collapsed: true },
  other: { label: 'More settings', collapsed: true },
};

// Vendor groups that are one thing and stay one section, whatever they hold.
const BY_VENDOR_GROUP = {
  CLONES: 'presets', PRESET: 'presets', rtc: 'clock', ltc: 'clock', rec: 'recording', ETH: 'network',
  BATTERY: 'battery', BATT: 'battery', DIAGNOSTIC: 'readings', DIAGNOSTIC_TX: 'readings', DIAGNOSTIC_RX: 'readings',
  EXP2_BOARD: 'readings', ANTENNAS: 'antennas',
};

// The names of vendor groups that are sections of their own.
const VENDOR_LABELS = {
  MISC: 'General', RF: 'RF', AUDIO: 'Audio', BT: 'Bluetooth', LORA: 'LoRa', LORA_SA: 'LoRa standalone', LORA_RMT: 'LoRa remote',
  CONFIG: 'Configuration', STATUS: 'Status', TR: 'Transceiver', TX: 'Transmit', RX: 'Receive', RF_FILTER: 'RF filters',
  RF_DETECTOR: 'RF detector', RF_AMPLIFIER: 'RF amplifier', RF_FIBER: 'Fiber link', RF_SWITCH: 'RF switch', CTRL: 'Attenuator',
  COMMON: 'Unit', PARAM: 'Charger', DPY: 'Display', LED: 'Lights', misc: 'Other', PTT: 'PTT routing', SA_IN: 'Analyzer input',
  VIN_ALARM: 'Input voltage alarm', LORA_MGR: 'LoRa manager', LORA_PP: 'LoRa point to point', MAT3XX: 'Board 3xx',
};
const COLLAPSED_VENDOR = new Set(['STATUS', 'BT', 'LORA', 'LORA_SA', 'LORA_RMT', 'CONFIG', 'RF_SWITCH', 'RF_FIBER', 'CTRL', 'RF_FILTER', 'RF_AMPLIFIER', 'RF_DETECTOR', 'misc']);

// Settings lifted out of a vendor group into the shared sections, on the name without its prefix.
const LIFT = [
  ['rxTuning', /^rx(group|channel)$/],
  ['tuning', /^(group|channel)$/],
  ['squelch', /(sqindex|squnit|sqondelay|sqlevel|squelch|squlech|noisesq|tsq|ctcss)/],
  ['battery', /^(batt|battery(?!monitor)|bat_)/],
  ['calibration', /(caltone|cal_tone|calibration)/],
  ['display', /^(dpy|led|panellocked|panel_locked|mainviewmode|quickmenu)/],
  ['equalizer', /^eq/],
  ['headphones', /^(hp|headphone|volume|showvolume)/],
  ['bluetooth', /^bt/],
  ['recording', /^rec/],
  ['clock', /^(ltc|tc)/],
];

// First match wins, on the name without its vendor prefix.
const RULES = [
  ['rxTuning', /^rx(group|channel)$/],
  ['tuning', /^(group|channel)$/],
  ['squelch', /(sqindex|squnit|sqondelay|sq_?on_?delay|sqlevel|squelch|squlech|noisesq|noise_?sq|tsq|ctcss|advtsq)/],
  ['readings', /(visible|editable|outmaskon|outmasktop)$/],
  ['battery', /^(batt|battery(?!monitor)|bat_)|battery(perc|min|volt|current|data)/],
  ['readings', /^(v_|i_|temp|vmeas|ibias|v5|v12|vbat|\d?v\d|rf_\dv|\+v5|-v5|pwrsupply|dcconnector|dc ?ext|fin ?(voltage|current)|power(ff|ref)|auxboardtype|diginfo|rssi_?lev|chtv|outmainlevel|outauxlevel|outtrslevel|rf(board|)id|boardid|boardserial|expander|pwrcode)/],
  ['buttons', /(ptt|forcemute|mute|btn|gpio|zoning|talk|lazy)/],
  ['display', /(display|^dpy|^led|ledmode|ledstyle|ledbright|ledtop|panellocked|panel_locked|rfbar|^lock$|quick_?menu|main_?view|brightness)/],
  ['calibration', /(caltone|cal_tone|calibration)/],
  ['antennas', /(^ant|booster|antenna)/],
  ['headphones', /(^hp|headphone)/],
  ['outputs', /(topout|baseout|base\d|anout|^out(main|aux|trs|_)|sxout|sx2out|dante|aes3|camsig|digout)/],
  ['audio', /(gain|level|phase|inverted|phinv|ph_inv|limiter|mix|compander|expander|audio|volume|balance|eq_|pilot|filt|mic|aux(conn|gain)|phantom|pwr_?limit|mod_?band|ch_mod|signalphase|out_?mode|out_?mono)/],
  ['rf', /(rxband|rxpwr|rxpoweon|rxmode|divmode|diversity|rssi|freqdiv|opmode|op_mode|rfpower|rf_power|ampli|targetpower|startsonair|extbatalarm|batterymonitor|txbatterymonitor|tunedfreq|tuned_freq|rf_tab|is_rf_active|freq_?plan|scan|sync_mode|compander|bandwidth|chselmode|fastfreq)/],
  ['unit', /(country|devname|name$|^name|autosetup|auto_setup|store|loaded|^bt|bton|pwrmode|lptype|options|slot|mac|dhcp|static_ip|netmask|sub_?net|sfp|vin_|firmware|serial|model|version|fiber)/],
];

/** The section for one table parameter: `{ id, label, collapsed?, advanced? }`. */
export function sectionFor(p) {
  const key = bare(p.k);
  const v = vendorGroup(p.k);
  const k = norm(key);
  const raw = key.toLowerCase();
  if (v) {
    // saved presets, clocks and the like are one section each, with nothing lifted out of them
    if (BY_VENDOR_GROUP[v]) return resolve(BY_VENDOR_GROUP[v]);
    for (const [id, re] of LIFT) if (re.test(k) || re.test(raw)) return resolve(id);
    return vendorSection(v);
  }
  for (const [id, re] of RULES) {
    if (re.test(k) || re.test(raw)) return resolve(id);
  }
  return resolve(p.a === 'r' ? 'readings' : 'other');
}

function vendorSection(v) {
  const board = /^([IO])B(\d)XX_(\d+)$/i.exec(v);
  const slot = /^SLOT(\d+)$/.exec(v);
  const label = board ? `${board[1].toUpperCase() === 'I' ? 'Input' : 'Output'} board ${board[2]}xx, no. ${Number(board[3]) + 1}` : slot ? `Slot ${slot[1]}` : VENDOR_LABELS[v]
    ?? v.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  const collapsed = COLLAPSED_VENDOR.has(v) || !!board || !!slot || v === 'PTT';
  return { id: `v:${v}`, label, ...(collapsed ? { collapsed: true } : {}) };
}

function resolve(id) {
  const s = SECTIONS[id];
  return { id, label: s.label, ...(s.collapsed ? { collapsed: true } : {}), ...(s.advanced ? { advanced: true } : {}) };
}

/**
 * The sections a table uses, in the order they appear: group and channel first, then squelch, then either
 * the standard order (settings listed without a vendor group) or the vendor's own order.
 */
export function sectionsOf(params) {
  const seen = new Map();
  for (const p of params) {
    const s = sectionFor(p);
    if (!seen.has(s.id)) seen.set(s.id, s);
  }
  const first = ['tuning', 'rxTuning', 'squelch'];
  const standard = SECTION_ORDER.filter((id) => !first.includes(id));
  const vendorOrdered = [...seen.keys()].filter((id) => id.startsWith('v:'));
  const rank = (id) => (first.includes(id) ? first.indexOf(id) : id.startsWith('v:') ? 10 + vendorOrdered.indexOf(id) : 10 + vendorOrdered.length + standard.indexOf(id));
  // a table with its own vendor groups lists them in its own order, ahead of the standard sections they would be mixed into
  return [...seen.values()].sort((a, b) => rank(a.id) - rank(b.id));
}

export const SECTION_ORDER = Object.keys(SECTIONS);

const WORDS = { DPY: 'display', WR: 'write' };
const ACRONYMS = new Set(['LED', 'BT', 'RF', 'TX', 'RX', 'SFP', 'LTC', 'RTC', 'PTT', 'MAC', 'DHCP', 'IP', 'AGC', 'VIN', 'LP', 'HP', 'PH', 'DC', 'USB', 'MSC', 'FPS', 'TSQ', 'RSSI', 'AES', 'IFB', 'AFDMA', 'PLL', 'SX', 'DX', 'PD', 'ID']);

/** A readable name for a parameter the vendor file gave no name: `MISC.LED_STYLE` -> `LED style`. */
export function labelFor(p) {
  const words = bare(p.k).replace(/_/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return p.k;
  return words.map((w) => WORDS[w.toUpperCase()] ?? w).map((w, i) => (ACRONYMS.has(w.toUpperCase()) ? w.toUpperCase() : i === 0 ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase())).join(' ');
}
