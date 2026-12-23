// Simulated units for every product, so a plugin install can be looked at, set up and
// poked at with nothing attached. One simulated unit per product listens on a loopback port.
//
//   const sims = await startSimulators();
//   sims.get('mrk980')   // { model, key, label, port }  label is the address shown for it
//   await sims.stop();

import { MODELS } from '../models.js';
import { startFakeUnit, receiverStatusBlock } from './fake-unit.js';
import { startFakeMpa } from './mpa-fake.js';
import { startMrk9x0Fake, rxStatusBlock } from './mrk9x0-fake.js';
import { startMrk920Fake, LED } from './mrk920-fake.js';

/** A slowly moving value in [-1, 1], different for each k. */
const wobble = (k, speed = 0.9) => Math.sin(Date.now() / 1000 * speed + k * 1.7);

/** Names and frequencies for the channels of a table product, so cards show something. */
function demoSeed(m) {
  const seed = {};
  m.channels.forEach?.((c, i) => {
    if (c.name) seed[`${c.name}#${c.index}`] = `SIM ${i + 1}`;
    if (c.frequency) seed[`${c.frequency}#${c.index}`] = 606_125_000 + i * 1_000_000;
  });
  return seed;
}

// the MRK980 tunes from its channel memory: tuning bands and a channel list to retune
const u16 = (...v) => { const b = Buffer.alloc(2 * v.length); v.forEach((x, i) => b.writeUInt16LE(x, 2 * i)); return b; };
const tuningHeader = (bands, rx) => Buffer.from([rx, 40, 60, 25000 & 255, 25000 >> 8, bands]);

/** The unit's list of fitted companders: one bit per compander number. */
function companderList(ids) {
  const b = Buffer.alloc(32);
  for (const id of ids) b[id >> 3] |= 1 << (id & 7);
  return b;
}

/**
 * The simulated MRK980. Its meters move, and its lights walk through every state a card can show:
 * receiver 1 has a transmitter whose battery runs from full to empty and back (green, yellow, red),
 * switches between antenna A and B, and now and then over-deviates; receiver 2 has no valid battery,
 * its auxiliary output on, and from time to time loses PLL lock or runs a scan.
 */
function mrk980Unit(m) {
  const n = m.channels.length;
  const seed = demoSeed(m);
  const phase = (period) => (Date.now() / 1000 % period) / period; // 0..1 over `period` seconds
  const blocks = () => Array.from({ length: n }, (_, i) => {
    const first = i === 0;
    const scanning = !first && phase(40) > 0.85;
    const over = first && phase(12) > 0.8;
    return receiverStatusBlock({
      rssiA: 46 + Math.round(wobble(i) * 14), rssiB: 34 + Math.round(wobble(i + 3) * 14),
      rfA: wobble(i) >= wobble(i + 3) - 0.4, rfB: wobble(i) < wobble(i + 3) + 0.4,
      main: true, aux: !first,
      audio: over ? 30000 : 15000 + Math.round(wobble(i + 9, 2.2) * 8000),
      audioPeak: over ? 32767 : 24000 + Math.round(wobble(i + 11, 2.2) * 4000),
      // receiver 1: a battery that drains and recovers; receiver 2: no transmitter battery reported
      battery: first ? Math.round(50 + 50 * Math.cos(phase(60) * 2 * Math.PI)) : null,
      pll: first || phase(40) < 0.6 || phase(40) > 0.7,
      subcarrier: first ? 1 : 0,
      scan: scanning ? 'running' : null,
    });
  });
  const margins = () => Array.from({ length: n }, (_, i) => Buffer.from([0, 30 + Math.round(wobble(i + 5) * 12), 22 + Math.round(wobble(i + 7) * 12), 4, 5]));
  const statusExt = () => Buffer.concat([Buffer.alloc(2), ...blocks(), ...margins()]);
  const slots = {};
  for (let i = 0; i < n; i++) {
    seed[`Group#${i}`] = 3 + i;
    seed[`Channel#${i}`] = 7 + i;
    seed[`Compander#${i}`] = i === 0 ? 27 : 32;
    seed[`RxBand#${i}`] = 1;
    seed[`NoiseSq#${i}`] = 2 - i;
    seed[`SqIndex#${i}`] = 13 + i;
    slots[`${3 + i}:${7 + i}`] = { flags: 3, freqHz: 606_125_000 + i * 1_000_000 };
  }
  // companders the unit has, a hidden group and a locked one, the fiber link on with two optical levels
  seed.ExpanderEn = companderList([16, 17, 19, 22, 24, 25, 27, 28, 29, 30, 32, 33, 39]);
  seed.Exp2FiberActivation = 1;
  seed.AuxBoardType2_OptLevA = 0.52;
  seed.AuxBoardType2_OptLevB = 0;
  seed.ExtBatAlarmTh = 12.5;
  seed.ZoningRxEn = 0x0101;
  const systemConfig = Buffer.concat([tuningHeader(2, n), u16(470, 560, 560, 700)]);
  return startFakeUnit({
    model: m.table, name: m.ids[0], firmware: '2.5.0', seed, statusExt, systemConfig, strictAddressing: true,
    channelMemory: { slots, groups: { 5: { flags: 2, name: 'HIDDEN' }, 6: { flags: 1, name: 'LOCKED' } } },
  });
}

/**
 * The simulated MPA221. Channel 1 runs normally with forward and reflected power that move. Channel 2
 * has a badly matched antenna: mostly the high-SWR state with its error, and for ten seconds of every
 * forty the reduced-power state with that error, so both alarm lights can be seen. The primary supply
 * is present and the secondary is not. The error is raised again every few seconds, so a card opened
 * later shows it too.
 */
async function mpaUnit() {
  const reduced = () => Math.floor(Date.now() / 1000) % 40 >= 30;
  const swrOf = (fwd, ref) => { const g = Math.sqrt(ref / fwd); return Math.round(((1 + g) / (1 - g)) * 100) / 100; };
  const unit = await startFakeMpa({
    channels: [
      {
        name: 'SIM 1', frequencyHz: 606_125_000, setMw: 250,
        live: () => {
          const antennaMw = 240 + Math.round(wobble(0, 1.3) * 40), reflectedMw = 9 + Math.round(wobble(2, 2.1) * 5);
          return { antennaMw, reflectedMw, swr: swrOf(antennaMw, reflectedMw) };
        },
      },
      {
        name: 'SIM 2', frequencyHz: 614_250_000, setMw: 100,
        live: () => {
          const low = reduced();
          const antennaMw = (low ? 30 : 95) + Math.round(wobble(4, 1.1) * 6), reflectedMw = (low ? 9 : 30) + Math.round(wobble(6, 1.7) * 3);
          return { antennaMw, reflectedMw, swr: swrOf(antennaMw, reflectedMw), outProtection: low ? 2 : 1 };
        },
      },
    ],
    unit: { primarySupply: true, secondarySupply: false },
  });
  const raise = () => {
    const ch = unit.state.channels[1];
    ch.errors = [reduced() ? 5 : 44]; // transmitted power reduced : antenna mismatch, high SWR
    ch.errorsPending = true;
  };
  raise();
  const timer = setInterval(raise, 3000);
  timer.unref?.();
  const close = unit.close;
  return { ...unit, close: () => { clearInterval(timer); return close(); } };
}

// The MRK920: eight receiver modules with moving levels. Between them they show every state the card has:
// module 2 has no transmitter battery reading, module 3 an unlocked PLL, module 4 a locked front panel,
// module 5 over-deviation, module 7 an error; the antenna, output and tone squelch lights differ from module to module.
function mrk920Unit() {
  const lights = [
    LED.RF_A | LED.LINE,
    LED.RF_B | LED.LINE | LED.TSQ | LED.DET,
    0,
    LED.RF_A | LED.LINE | LED.GPI,
    LED.RF_B | LED.LINE,
    LED.RF_A | LED.TSQ,
    LED.RF_A | LED.LINE | LED.TSQ | LED.DET | LED.GPI,
    LED.RF_B | LED.LINE,
  ];
  const rx = {};
  for (let n = 1; n <= 8; n++) {
    const i = n - 1;
    rx[n] = {
      name: `SIM ${n}`,
      run: () => ({
        rfA: n === 3 ? 0 : 140 + wobble(i) * 60,
        rfB: n === 3 ? 0 : 110 + wobble(i + 3) * 60,
        // over-deviation on module 5; the others move inside the bar
        dev: n === 5 ? 252 : n === 3 ? 0 : 90 + wobble(i + 9, 2.2) * 70,
        battery: { valid: n !== 2 && n !== 3, level: 7 - i },
        com: n % 2 === 0,
        leds: lights[i],
      }),
      ...(n === 3 ? { pllLocked: false } : {}),
      ...(n === 4 ? { remote: true } : {}),
      ...(n === 7 ? { error: 1 } : {}),
    };
  }
  return startMrk920Fake({ present: [1, 2, 3, 4, 5, 6, 7, 8], rx });
}

// MRK950 / MRK960: two receivers that between them show every state of the card. Receiver 1 has a
// transmitter with a battery, its panel locked, and deviation that swings through the bar's zones and
// over full scale; receiver 2 has no battery reading, its GPI output on, a synthesiser that drops out of
// lock for a few seconds in every twenty, and an error pending. Booster A is on and well, booster B is on
// with its current wrong.
function mrk9x0Unit(m) {
  const seconds = () => Date.now() / 1000;
  const diversity = (k) => [1, 3, 2, 3][Math.floor(seconds() / 2 + k) % 4];
  const rx = [
    {
      name: 'SIM 1', freqHz: 606_125_000, group: 1, channel: 3, lock: true,
      status: () => rxStatusBlock({
        rssiA: 46 + Math.round(wobble(0) * 14), rssiB: 34 + Math.round(wobble(3) * 14),
        dev: 62 + Math.round(wobble(9, 0.5) * 48), diversity: diversity(0),
        line: true, com: Math.floor(seconds() / 5) % 2 === 0, gpi: false, battery: 5, locked: true,
      }),
    },
    {
      name: 'SIM 2', freqHz: 607_125_000, group: 2, channel: 7, nr: 34, errors: [132],
      status: () => rxStatusBlock({
        pll: seconds() % 20 > 4,
        rssiA: 22 + Math.round(wobble(1) * 10), rssiB: 52 + Math.round(wobble(4) * 10),
        dev: 40 + Math.round(wobble(11, 1.4) * 30), diversity: diversity(1),
        line: false, com: true, gpi: true, battery: null,
      }),
    },
  ];
  return startMrk9x0Fake({ units: [{ model: m.id, name: 'SIM', abias: 0x7f, rx }] });
}

/** Starts the simulated unit for one product. */
async function startOne(m) {
  switch (m.driver) {
    case 'mpa': return mpaUnit();
    case 'mrk9x0': return mrk9x0Unit(m);
    case 'mrk920': return mrk920Unit();
    default: return mrk980Unit(m);
  }
}

/**
 * Starts one simulated unit for every product (or the models given).
 * @returns {Promise<{ list: () => Array<{ model: object, key: string, label: string, port: number }>,
 *   get: (id: string) => object | undefined, stop: () => Promise<void> }>}
 */
export async function startSimulators({ models = MODELS } = {}) {
  const started = new Map(); // product id -> { model, key, label, port }
  const closers = [];
  try {
    for (const m of models) {
      const unit = await startOne(m);
      closers.push(() => unit.close());
      started.set(m.id, { model: m, key: m.id, port: unit.port });
    }
  } catch (err) {
    await Promise.allSettled(closers.map((c) => c()));
    throw err;
  }
  // each simulated unit is shown at its own address: the host refuses two devices with the same one
  const order = [...MODELS].map((m) => m.id).filter((id) => started.has(id));
  order.forEach((id, i) => { started.get(id).label = `127.0.11.${i + 1}`; });
  return {
    list: () => order.map((id) => started.get(id)),
    get: (id) => started.get(id),
    stop: async () => { await Promise.allSettled(closers.map((c) => c())); started.clear(); },
  };
}
