// How each product's channel is drawn.
//
// SoundBase draws a plugin card as two halves side by side: the meters (LED columns, each
// with a caption underneath) and a column of status cells. The captions and cell labels are
// single lines that do not wrap or shorten, so anything wider than its slot spills over its
// neighbour, and the cells stack vertically so more than four overflow the card's height.
// Hence, in every layout below:
//   meter captions   at most 3 characters
//   status lights    at most 5 characters when the card has meters (12 when it has none)
//   readings         label at most 8 characters, unit at most 3
//   status cells     at most 4 on the card; the rest go to `region: 'detail'` (list view)
// `__tests__/layout-limits.test.js` holds every product to these.

const SETTINGS = 'x.wisycom-rack-tx-rx.settings';

const meter = (bind, metric, label) => ({ type: 'meter', bind: `meters.${bind}`, metric, label });
const light = (bind, label, tone, extra = {}) => ({ type: 'indicator', bind: `meters.${bind}`, label, ...(tone ? { tone } : {}), ...extra });
const value = (bind, label, extra = {}) => ({ type: 'value', bind: `meters.${bind}`, label, ...extra });
// The battery sits at the left of the footer with the word "Battery" to its right. A lone battery node
// is stretched across the row with its label in front, so the label is a separate text node.
const battery = () => [
  { type: 'battery', bind: 'battery', region: 'footer' },
  { type: 'text', text: 'Battery', region: 'footer' },
];
const setting = (bind, label, extra = {}) => ({ type: 'value', bind: `${SETTINGS}.${bind}`, label, ...extra });
const detail = (node) => ({ ...node, region: 'detail' });
const flag = (bind, label, tone) => ({ type: 'indicator', bind: `${SETTINGS}.${bind}`, label, ...(tone ? { tone } : {}) });

/** Receivers: RF A/B, link quality where reported, deviation, antenna and lock lights, transmitter battery. */
function receiver({ quality = false, deviation = 'Dev', overLight = true, retune = false } = {}) {
  return {
    channel: [
      meter('rf1', 'RF_LEVEL', 'RFA'),
      meter('rf2', 'RF_LEVEL', 'RFB'),
      ...(quality ? [meter('lqi', 'QUALITY', 'LQ')] : []),
      meter('af', 'AUDIO_LEVEL', deviation),
      ...(overLight ? [light('afPeak', 'Over', 'destructive')] : []),
      light('div1', 'A', 'success'),
      light('div2', 'B', 'success'),
      light('pllLocked', 'PLL', 'success'),
      ...battery(),
      // receivers that tune from their channel memory: which channel a retune would overwrite
      ...(retune ? [detail(setting('retuneTarget', 'Retune', { format: 'text' }))] : []),
    ],
  };
}

/**
 * The MRK980, one card per receiver: RF A and B in dBuV and the link margin in dB (both 0 to 70), and
 * deviation in percent (0 to 125) with its over light; a red PLL light only while the PLL is unlocked;
 * the RF A / RF B lights (blue) and the Main / Aux output lights (green); the noise squelch and the
 * receiver bandwidth. The strip below has the transmitter battery (drawn only while it is valid, the
 * word beside it green, yellow under 26 % and red under 14 %), the memory channel the receiver is tuned
 * to and its compander. The subcarrier indication and the retune destination are in the list view.
 */
function mrk980() {
  const full = { min: 0, max: 70 };
  const batteryWord = (tone) => ({ type: 'text', text: 'Battery', tone, region: 'footer', visibleWhen: { bind: 'meters.batteryTone', equals: tone } });
  return {
    channel: [
      { ...meter('rfA', 'RF_LEVEL', 'RFA'), scale: full },
      { ...meter('rfB', 'RF_LEVEL', 'RFB'), scale: full },
      { ...meter('margin', 'QUALITY', 'LM'), scale: full },
      { ...meter('afDeviation', 'AUDIO_LEVEL', 'Dev'), scale: { min: 0, max: 125 } },
      { ...light('pllUnlocked', 'PLL', 'destructive'), visibleWhen: { bind: 'meters.pllUnlocked', equals: true } },
      light('afPeak', 'Over', 'destructive'),
      light('div1', 'RF A', 'info'),
      light('div2', 'RF B', 'info'),
      light('mainOut', 'Main', 'success'),
      light('auxOut', 'Aux', 'success'),
      setting('nsq', 'NSQ', { format: 'text' }),
      setting('RxBand', 'RX BW', { format: 'text' }),
      { type: 'battery', bind: 'battery', region: 'footer', visibleWhen: { bind: 'meters.batteryValid', equals: true } },
      batteryWord('success'),
      batteryWord('warning'),
      batteryWord('destructive'),
      { ...setting('tuned', 'Memory', { format: 'text' }), region: 'footer' },
      { ...setting('Compander', 'Comp.', { format: 'text' }), region: 'footer' },
      detail(value('subcarrier', 'Subcarr.', { format: 'text' })),
      detail(setting('retuneTarget', 'Retune', { format: 'text' })),
    ],
  };
}

/**
 * The MPA221 RF power amplifier, one card per channel: forward and reflected power as two bars on the
 * unit's own scale (3 mW to 3 W, logarithmic: the bars are fed in dB over 1 mW), the power and SWR
 * readings (blank off the air), the amplifier temperature, the ON, primary and secondary supply and
 * panel-lock lights, and one alarm light that is hidden without an alarm, yellow for high SWR and red
 * for reduced power. The errors the unit and the channel report are spelled out in the strip below.
 */
function mpa() {
  const bar = { min: 4.77, max: 34.77 }; // 3 mW and 3000 mW in dB over 1 mW
  const alarm = (code, label, tone) => ({
    ...light('outputProtection', label, tone, { on: code }),
    visibleWhen: { bind: 'meters.outputProtection', equals: code },
  });
  return {
    channel: [
      { ...meter('forwardDb', 'AUDIO_LEVEL', 'FWD'), scale: bar },
      { ...meter('reflectedDb', 'AUDIO_LEVEL', 'REF'), scale: bar },
      value('powerMw', 'Power', { unit: 'mW', format: 'number', precision: 0 }),
      value('swr', 'SWR', { format: 'number', precision: 2 }),
      value('amplifierTemperature', 'Temp', { unit: '°C', format: 'number', precision: 0 }),
      light('txOn', 'ON', 'success'),
      light('primarySupply', 'PRI', 'success'),
      light('secondarySupply', 'SEC', 'success'),
      light('locked', 'Lock'),
      alarm(1, 'SWR', 'warning'),
      alarm(2, 'P.Red', 'destructive'),
      {
        ...setting('errorText', 'Error', { format: 'text' }), region: 'footer',
        visibleWhen: { bind: `${SETTINGS}.errorShown`, equals: true },
      },
    ],
  };
}

/**
 * MRK920 receiver module: RF A / B and deviation bars with the over-deviation light, the two antenna lights, and
 * the LINE, COM, TSQ, DET and GPI lights. Under them: the transmitter battery while one is reported, the group and
 * channel, the panel lock, a red light while the PLL is not locked, and the error text while there is one.
 * A slot without a module says so instead.
 */
function mrk920() {
  const when = (bind, equals) => ({ visibleWhen: { bind: `${SETTINGS}.${bind}`, equals } });
  const fitted = when('card', 'rx');
  const footer = { region: 'footer' };
  return {
    channel: [
      // the RF bars run 0..70 in the unit's own figure, the deviation bar 0..125 kHz
      { ...meter('rfA', 'RF_LEVEL', 'RFA'), scale: { min: 0, max: 70 }, ...fitted },
      { ...meter('rfB', 'RF_LEVEL', 'RFB'), scale: { min: 0, max: 70 }, ...fitted },
      { ...meter('deviationKHz', 'AUDIO_LEVEL', 'Dev'), scale: { min: 0, max: 125 }, ...fitted },
      { ...light('overDeviation', 'Over', 'destructive'), ...fitted },
      { ...light('antA', 'A', 'info'), ...fitted },
      { ...light('antB', 'B', 'info'), ...fitted },
      { ...light('line', 'LINE', 'success'), ...fitted },
      { ...light('com', 'COM', 'success'), ...fitted },
      { ...light('tsq', 'TSQ', 'success'), ...fitted },
      { ...light('det', 'DET', 'success'), ...fitted },
      { ...light('gpi', 'GPI', 'success'), ...fitted },
      { type: 'text', text: 'No module', ...when('card', 'empty') },
      { type: 'battery', bind: 'battery', ...footer, ...when('batteryValid', true) },
      { type: 'text', text: 'Battery', ...footer, ...when('batteryValid', true) },
      { ...setting('channelMemory', 'Gr/Ch', { format: 'text' }), ...footer, ...fitted },
      { ...flag('panelLock', 'Lock'), ...footer, ...when('panelLock', true) },
      { ...flag('pllAlarm', 'Pll not locked!', 'destructive'), ...footer, ...when('pllAlarm', true) },
      { ...setting('error', 'Error', { format: 'text' }), ...footer, ...when('errorShown', true) },
    ],
  };
}

/**
 * MRK950 / MRK960, one card per receiver. RF A and B on the receiver's own 0..70 dBuV scale, each with a
 * blue lamp above it while that antenna is in use; the deviation bar on its 0..125 scale, yellow and then
 * red towards the top, with a red lamp above it that holds after an over-deviation. Beside them the memory
 * channel and group, the NR system, the LINE / COM / GPI output lights, whether the front panel is locked,
 * and a red light while the synthesiser is out of lock. The transmitter's battery shows while the receiver
 * has a valid reading of it. The dBm and dB meters are never drawn: they are there for the timeline.
 */
function mrk9x0() {
  const lamp = (bind, metric, label, tone) => ({ ...meter(bind, metric, label), tone, scale: { min: 0, max: 1, steps: 1 } });
  const text = (bind, label) => setting(bind, label, { format: 'text' });
  const hidden = { visibleWhen: { bind: `${SETTINGS}.timelineOnly`, equals: true } };
  const withBattery = { visibleWhen: { bind: 'meters.batteryValid', equals: true } };
  return {
    channel: [
      { ...meter('rfBarA', 'RF_LEVEL', 'RFA'), scale: { min: 0, max: 70 } },
      lamp('div1', 'DIVERSITY', 'A', 'info'),
      { ...meter('rfBarB', 'RF_LEVEL', 'RFB'), scale: { min: 0, max: 70 } },
      lamp('div2', 'DIVERSITY', 'B', 'info'),
      { ...meter('devBar', 'AUDIO_LEVEL', 'Dev'), scale: { min: 0, max: 125, steps: 10, warnAt: 100, alarmAt: 112.5 } },
      lamp('afPeak', 'AUDIO_PEAK', 'Ovr', 'destructive'),
      { ...meter('rf1', 'RF_LEVEL', 'RFA'), ...hidden },
      { ...meter('rf2', 'RF_LEVEL', 'RFB'), ...hidden },
      { ...meter('af', 'AUDIO_LEVEL', 'Dev'), ...hidden },
      text('cardChannel', 'Channel'),
      text('cardGroup', 'Group'),
      text('cardNr', 'NR'),
      light('lineOn', 'LINE', 'success'),
      light('comOn', 'COM', 'success'),
      light('gpiOn', 'GPI', 'success'),
      text('cardLock', 'Panel'),
      light('pllUnlocked', 'PLL', 'destructive', { visibleWhen: { bind: 'meters.pllUnlocked', equals: true } }),
      { type: 'battery', bind: 'battery', region: 'footer', ...withBattery },
      { type: 'text', text: 'Battery', region: 'footer', ...withBattery },
    ],
  };
}

/** The layout for a model, or undefined to let SoundBase draw its standard tile. */
export function layoutFor(model) {
  if (!model.traits?.channelCount) return undefined;
  switch (model.driver) {
    case 'mpa': return mpa();
    case 'mrk920': return mrk920();
    case 'mrk9x0': return mrk9x0();
    default:
      break;
  }
  if (model.id === 'mrk980') return mrk980();
  if (model.status === 'rx14') return receiver({ quality: true, retune: !!model.tuningConfig });
  return undefined;
}
