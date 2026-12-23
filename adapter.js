// Wisycom units as SoundBase monitored devices.
//
//   discoverDevices          echo on the Ethernet modules' command port, plus any
//                            addresses the plugin config lists; a unit whose data
//                            connection is free is asked what it is, a unit held
//                            by another controller is left alone
//   createMonitoringAdapter  open -> connect, identify, read every parameter,
//                            report; a slow refresh keeps it current.
//                            setProperty -> write, read back, report.
//
// The wire lives in driver/. Each unit's Ethernet module takes one controller
// at a time, so every device that lives behind one address shares one Link.

import { startDiagnostics } from './driver/diagnostics.js';
import { HttpError } from '@soundbase/plugin-shell';
import { LinkPool, DEFAULT_PORT } from './driver/link.js';
import * as tibbo from './driver/tibbo.js';
import { identify, firmwareVersionOf, sessionOpened } from './driver/identify.js';
import { probeUnit, probeMrkOld } from './driver/discover.js';
import * as addp from './driver/addp.js';
import { MODELS, modelByProduct, modelFromIdName, modelById, productId, netModelFor } from './driver/models.js';
import { deviceClassFor, linkClassFor } from './driver/families.js';
import { GROUP, SYSTEM } from './driver/wire/netv21.js';
import { arrangeSettings } from './driver/arrange.js';

export { MODELS, productId };

// the models whose wire protocol is NETv21 (those with a table of settings)
const speaksNetv21 = (m) => !m.driver || m.driver === 'table';

const pool = new LinkPool();
const MRK920_PORT = 2101; // Digi modules: fixed data port

const splitList = (s) => String(s ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);

// ---------------------------------------------------------------- simulated units

// With "Simulated units" on, one simulated unit per product runs inside the plugin so every
// card and settings dialog can be looked at with nothing attached. Their ids are sim:<product>.
let sims = null;
let simsStarting = null;

async function startSimulation() {
  if (sims) return sims;
  simsStarting ??= import('./driver/fake/simulate.js')
    .then((m) => m.startSimulators())
    .then((started) => { sims = started; return started; })
    .finally(() => { simsStarting = null; });
  return simsStarting;
}

async function stopSimulation() {
  const running = sims ?? (await simsStarting?.catch(() => null));
  sims = null;
  await running?.stop();
}

const simulatedEntries = () => (sims?.list() ?? []).map((u) => ({
  id: `sim:${u.key}`,
  name: `${u.name ?? u.model.name} (simulated)`,
  product: productId(u.model),
  // shown at its own address; the plugin connects to the simulator itself
  transport: { kind: 'tcp', host: u.label, port: DEFAULT_PORT },
}));

// ---------------------------------------------------------------- discovery

const known = new Map(); // ip -> { at, units: [{ port, model, product, slot? }] }
const probing = new Set();
const PROBE_TTL_MS = 10 * 60 * 1000;

async function probe(ip, port, { digi = false } = {}) {
  // a unit this plugin is already connected to is not asked again: a second connection would replace the first
  if (probing.has(ip) || pool.has(ip, port)) return;
  probing.add(ip);
  try {
    const pending = pool.startProbe(ip, port, () => (digi ? probeMrkOld(ip, port) : probeUnit(ip, port)));
    if (!pending) return;
    const units = await pending;
    if (units.length) known.set(ip, { at: Date.now(), units });
  } finally {
    probing.delete(ip);
  }
}

/** True for a unit found behind another one at the same IP. */
const behind = (u, base) => u.port !== base || (u.chainIndex ?? 1) > 1;

// the data port is part of the id whenever it is not the usual one, so the unit is opened on the port it was found on
const deviceId = (ip, port, address) =>
  (port === DEFAULT_PORT ? `net:${ip}` : `net:${ip}:${port}`) + (address && address !== 1 ? `@${address}` : '');

/** The discovery entry for one unit found at ip (exported for tests). */
export function discoveryEntry(ip, u, base, label) {
  return {
    id: deviceId(ip, u.port, u.address),
    name: u.chainIndex > 1 ? `${u.model.name} ${label} #${u.chainIndex}` : `${u.model.name} ${label}`,
    product: u.product,
    // a receiver chained behind another shares that unit's IP; its address travels in its id instead, so the
    // host does not refuse it as a second device at the same IP
    transport: behind(u, base)
      ? { kind: 'tcp', port: u.port, ...(u.address ? { address: u.address } : {}) }
      : { kind: 'tcp', host: ip, port: u.port, ...(u.address ? { address: u.address } : {}) },
  };
}

export async function discoverDevices(pluginConfig = {}) {
  if (pluginConfig.simulate === true) await startSimulation().catch(() => {});
  else if (sims || simsStarting) await stopSimulation();
  const port = num(pluginConfig.port, DEFAULT_PORT);
  const targets = splitList(pluginConfig.addresses);
  const broadcast = pluginConfig.broadcastDiscovery !== false;
  const iface = pluginConfig.networkInterface || '';
  // the MRK920's network module is found by its own search, which does not say whether another controller
  // is connected: asked for in the plugin settings
  const digiSearch = pluginConfig.digiDiscovery === true
    ? addp.search({ targets, multicast: broadcast, iface, timeoutMs: 500 }).catch(() => [])
    : Promise.resolve([]);
  let replies = [];
  try {
    replies = await tibbo.echo({ targets, broadcast, iface, timeoutMs: 500 });
  } catch {}
  const answered = new Set(replies.map((r) => r.ip));
  for (const d of await digiSearch) {
    if (answered.has(d.ip)) continue;
    replies.push({ ip: d.ip, dataPort: MRK920_PORT, device: d.product, connection: 'closed', digi: true });
  }
  const out = [];
  for (const r of replies) {
    // a unit's network module names its product: units that are not this plugin's products are left alone,
    // whichever search found them
    if (!netModelFor(r.device)) continue;
    const base = r.dataPort || port;
    const k = known.get(r.ip);
    if (!k || Date.now() - k.at > PROBE_TTL_MS) {
      // only a unit nobody is connected to is asked what it is
      if (r.connection === 'closed') probe(r.ip, base, { digi: r.digi === true });
      if (!k) continue;
    }
    // a rack found by the MRK920 search is named by its address: its module gives a product name only
    const label = !r.digi && r.device && r.device.trim() ? r.device.trim() : r.ip;
    for (const u of k.units) out.push(discoveryEntry(r.ip, u, base, label));
  }
  out.push(...simulatedEntries());
  return out;
}

// ---------------------------------------------------------------- monitoring

class WisycomMonitoringAdapter {
  constructor(device, pluginConfig) {
    this.device = device;
    this.pluginConfig = pluginConfig ?? {};
    this.model = modelByProduct(device.product);
    const cfg = device.config ?? {};
    const fromId = /^net:([^:@]+)(?::(\d+))?(?:@(\d+))?$/.exec(String(device.id ?? '')) ?? [];
    this.address = num(cfg.address, device.transport?.address ?? num(fromId[3], undefined));
    this.serialPath = null; // these units are reached over Ethernet only
    this.password = typeof cfg.password === 'string' ? cfg.password : '';
    this.host = cfg.host || device.transport?.host || fromId[1] || '';
    // a port carried in the id is the one the unit was found on; otherwise the Data port setting, else the usual port
    this.port = fromId[2] ? Number(fromId[2]) : num(cfg.port, device.transport?.port ?? DEFAULT_PORT);
    // a simulated unit: connect to the simulator itself, whatever address it is shown at
    this.simKey = /^sim:(.+)$/.exec(String(device.id ?? ''))?.[1] ?? null;
    this.simulated = this.simKey !== null;
    this.refreshMs = Math.max(1000, num(this.pluginConfig.refreshIntervalMs, 5000));
    this.meterMs = Math.max(100, num(this.pluginConfig.meterIntervalMs, 250));
    this.meterTimer = null;
    this.metering = false;
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
    this.timer = null;
    this.link = null;
    this.unit = null;
    this.refreshing = false;
  }

  #report = (key, value) => this.onState?.(key, value);

  #run(action, fn, command) {
    return this.diagnostics ? this.diagnostics.run(action, fn, command) : fn();
  }

  async open() {
    if (!this.model) throw new Error(`unknown product ${this.device.product}`);
    if (this.simulated) {
      if (this.pluginConfig.simulate !== true) throw new Error('Simulated units are off: turn on "Simulated units" in the plugin settings.');
      const running = await startSimulation();
      const unit = running.get(this.simKey) ?? running.get(this.model.id);
      if (!unit) throw new Error(`no simulated ${this.model.name}`);
      this.host = '127.0.0.1';
      this.port = unit.port;
    }
    if (!this.host && !this.serialPath) throw new Error('no address or USB port for this unit');
    const LinkClass = linkClassFor(this.model);
    if (LinkClass && this.serialPath) throw new Error(`${this.model.name} connects over Ethernet only`);
    this.link = pool.acquire(this.host, this.port, LinkClass ? { LinkClass } : undefined);
    try {
      await this.link.connect();
    } catch (err) {
      this.#release();
      throw new Error(await this.#whyNoConnection(err));
    }
    try {
      if (this.pluginConfig.diagnosticLogging === true) {
        this.diagnostics = await startDiagnostics(this.model.id, this.simulated).catch(() => {
          console.error('[wisycom] Could not open the diagnostic file');
          return null;
        });
      }
      const info = await this.#run('initialize', () => this.#start());
      this.diagnostics?.record('identity', { firmware: info.identity?.firmware });
      return info;
    } catch (err) {
      // a failed open leaves nothing behind: the unit is free for another controller
      await this.close();
      throw err;
    }
  }

  async #start() {
    this.onLost = () => this.onFatal?.(new Error(`lost the connection to ${this.host || this.serialPath}`));
    this.link.on('lost', this.onLost);
    const netv21 = speaksNetv21(this.model);
    let id = null, firmware = null;
    if (netv21) {
      // the session is opened with the unit password when one is set
      const word = this.password;
      const psw = word ? Buffer.from(word, 'latin1') : null;
      let opened = null;
      try {
        opened = await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.OPEN, psw, { tries: 1, timeoutMs: 800 });
      } catch {}
      id = await identify(this.link, { protocols: ['netv21'] });
      // nothing that speaks this unit's protocol is there: do not show a dead device as connected
      if (!id) throw new Error(`${this.host || this.serialPath} does not answer as a Wisycom unit`);
      // the unit says whether the session is open: one byte with bit 0 clear
      if (!sessionOpened(opened)) {
        throw new Error(`${this.host || this.serialPath} did not open a session${word ? ' (check the Unit password device setting)' : ''}`);
      }
      firmware = await firmwareVersionOf(this.link, 'netv21');
    }
    if (netv21 && modelFromIdName(id?.name)?.id !== this.model.id) {
      throw new Error(`expected ${this.model.name} at ${this.host}, received ${id?.name || 'no model ID'}`);
    }
    const Device = deviceClassFor(this.model);
    this.unit = new Device({
      link: this.link, model: this.model, report: this.#report, base: this.address ?? this.model.base,
      password: this.password, firmware,
    });
    const answeredBefore = this.link.answered ?? 0;
    await this.unit.open?.();
    // a driver that reads the unit's ID itself: say so when it is another model than the one added
    const said = this.unit.id?.name ? modelFromIdName(this.unit.id.name) : null;
    const warnings = [];
    if (said && said.id !== this.model.id) {
      warnings.push({ id: 'model-mismatch', severity: 'warning', message: `${this.host || this.serialPath} reports ${this.unit.id.name}, added as ${this.model.name}` });
    }
    // what a driver has to say about the unit it opened
    await this.unit.refresh();
    // what the driver itself has to say about the unit, as a list or as a function that gives one
    this.baseWarnings = warnings;
    this.#warn();
    // drivers read what they can and carry on when a read fails: a unit that has not answered a single request
    // is not there (or not this model), and is not shown as connected
    if ((this.link.answered ?? 1) === answeredBefore && !netv21) {
      throw new Error(`${this.host || this.serialPath} did not answer as a ${this.model.name}`);
    }
    this.#report('connection', { connected: true });
    this.timer = setInterval(() => this.#tick(), this.refreshMs);
    if (this.model.status || this.model.driver) this.meterTimer = setInterval(() => this.#meters(), this.meterMs);
    const settings = arrangeSettings(this.unit.properties(), this.unit.propertyGroups());
    return {
      channelCount: this.unit.channelCount ?? this.model.traits?.channelCount ?? 0,
      properties: settings.properties,
      propertyGroups: settings.propertyGroups,
      identity: this.unit.identity?.() ?? { model: id?.name || this.model.name, firmware: this.unit.versions?.app ?? firmware?.text ?? undefined },
    };
  }

  #release() {
    if (!this.link) return;
    if (this.onLost) this.link.off('lost', this.onLost);
    this.onLost = null;
    pool.release(this.link);
    this.link = null;
  }

  async #whyNoConnection(err) {
    // the unit's network module says whether its data connection is taken, and names the address that holds it
    const seen = await tibbo.echo({ targets: [this.host], broadcast: false, timeoutMs: 400 }).catch(() => []);
    if (seen.find((r) => r.ip === this.host)?.connection === 'tcp') {
      const st = await tibbo.status(this.host).catch(() => null);
      return `${this.host} is controlled by another application${st?.peerIp ? ` at ${st.peerIp}` : ''}. ` +
        'Close it there, or add the unit only once (one controller at a time).';
    }
    return `cannot connect to ${this.host}:${this.port} (${err.message})`;
  }

  /**
   * Passes on what there is to warn about: what was found at open, and what the
   * driver has to say now. The whole present set is given each time it changes,
   * so a warning raised by a later write or refresh is shown, and one that no
   * longer holds goes away.
   */
  #warn() {
    if (!this.unit) return;
    const own = typeof this.unit.warnings === 'function' ? this.unit.warnings() : this.unit.warnings;
    const all = [...(this.baseWarnings ?? []), ...(own ?? [])];
    const key = JSON.stringify(all);
    if (key === this.warned || (!all.length && this.warned === undefined)) return;
    this.warned = key;
    this.onWarnings?.(all);
  }

  async #tick() {
    if (this.refreshing || !this.unit) return;
    this.refreshing = true;
    try {
      await this.#run('refresh', () => this.unit.refresh());
      this.#warn();
    } catch (err) {
      // a refresh cut short by close() is not a lost unit: nothing is reported once this device has been closed
      if (this.unit && !this.link?.connected) this.onFatal?.(err);
    } finally {
      this.refreshing = false;
    }
  }

  async #meters() {
    if (this.metering || !this.unit) return;
    this.metering = true;
    try {
      await this.#run('status', () => this.unit.pollStatus());
    } catch {
      // a missed reading; the next one follows
    } finally {
      this.metering = false;
    }
  }

  async setProperty(command) {
    if (!this.unit) throw new HttpError(503, 'device_unavailable', 'not open');
    try {
      const property = this.unit.properties().find(p => p.id === command.propertyId);
      const trace = { ...command, propertyId: property?.id ?? (command.propertyId === 'channelName' ? 'channelName' : 'unknown') };
      await this.#run('set', () => this.unit.set(command), trace);
    } catch (err) {
      if (err.status === 400) throw new HttpError(400, 'bad_request', err.message);
      throw err;
    } finally {
      this.#warn();
    }
  }

  async close() {
    clearInterval(this.timer);
    clearInterval(this.meterTimer);
    this.timer = null;
    this.meterTimer = null;
    if (this.link) {
      try { await this.unit?.close?.(); } catch {}
      // the unit's session is closed only by its last user: other devices may still be working through it
      const netv21 = speaksNetv21(this.model);
      if (netv21 && pool.users(this.link) <= 1 && this.link.connected) {
        try { await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.CLOSE, null, { tries: 1, timeoutMs: 300 }); } catch {}
      }
    }
    this.#release();
    this.unit = null;
    await this.diagnostics?.close();
  }
}

export function createMonitoringAdapter(device, pluginConfig) {
  return new WisycomMonitoringAdapter(device, pluginConfig);
}
