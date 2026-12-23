// One TCP connection to one Wisycom unit (its Ethernet module's data port),
// shared by everything behind that unit: the unit itself and every module,
// card or remote device reached through it.
//
// The Ethernet module takes a single data connection. A second controller on
// another computer is refused; a second connection from this computer replaces
// the first. So this class never opens more than one socket per host.
//
// A unit reached another way (a USB serial port, or a stream the caller opens
// itself) is driven by the same class over that stream.

import net from 'node:net';
import { diagnosticContext, traceWire } from './diagnostics.js';
import { EventEmitter } from 'node:events';
import * as slip from './wire/slip.js';
import * as netv2 from './wire/netv2.js';
import * as netv21 from './wire/netv21.js';
import { classify, describeCode } from './wire/frame.js';
import { openSerial } from './serial.js';

export const DEFAULT_PORT = 2101;
const BROADCAST = 0xff;
const OK_PENDING = 17;
const PENDING_MS = 5000;
// a unit is given up on after this many unanswered requests in a row with nothing heard for this long
const SILENT_REQUESTS = 4;
const SILENT_MS = 12000;

export class ResponseError extends Error {
  constructor(code, what) {
    super(`${what}: ${describeCode(code)}`);
    this.code = code;
  }
}

export class Link extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} [o.host]  TCP: the unit's address
   * @param {number} [o.port]  TCP: the data port
   * @param {string} [o.path]  USB: the serial device (instead of host/port)
   * @param {() => Promise<object>} [o.open]  another kind of connection: a function that resolves with an open
   *   stream (write, destroy, destroyed, readyState, 'data', 'close'); host is then only the name used in messages
   * @param {number} [o.timeoutMs]  per-request reply timeout
   * @param {number} [o.tries]      sends per request before giving up
   * @param {boolean} [o.anyAck]      the request under way ends with the next acknowledgement received, whatever
   *   its token and sender: it resolves with the payload when the acknowledgement is to the command sent, and with
   *   null when it is to another command (that message is then passed on like any other the unit sends by itself)
   * @param {boolean} [o.dropPending] a message with the "pending" response code is ignored altogether
   * @param {boolean} [o.byteTokens]  tokens count 0..255 and wrap, starting at 0
   */
  constructor({ host, port = DEFAULT_PORT, path = null, open = null, timeoutMs = 1500, tries = 2, connectTimeoutMs = 4000,
    silentRequests = SILENT_REQUESTS, silentMs = SILENT_MS, anyAck = false, dropPending = false, byteTokens = false } = {}) {
    super();
    this.open = open;
    this.anyAck = anyAck;
    this.dropPending = dropPending;
    this.byteTokens = byteTokens;
    this.path = path;
    this.host = path ?? host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.tries = tries;
    this.connectTimeoutMs = connectTimeoutMs;
    this.socket = null;
    this.token = byteTokens ? 0 : 1;
    this.queue = [];
    this.inFlight = null;
    this.closed = false;
    this.connecting = null;
    this.silentRequests = silentRequests;
    this.silentMs = silentMs;
    this.lastRxAt = 0;
    this.silent = 0;
    /** Replies accepted as the answer to a request, ever: a unit that never answers keeps this at its start value. */
    this.answered = 0;
    /** The command set last spoken on this connection ('netv2' or 'netv21'): what arrives is read in it. */
    this.protocol = null;
    this.decoder = new slip.Decoder((m) => this.#onMessage(m));
  }

  get connected() {
    return !!this.socket && !this.socket.destroyed && this.socket.readyState === 'open';
  }

  /** Connects once: callers that arrive while a connect is under way share it. */
  connect() {
    if (this.connected) return Promise.resolve();
    if (!this.connecting) {
      this.connecting = this.#connect().finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }

  #attach(s, what) {
    // a new stream starts clean: nothing left over from the previous one
    this.decoder = new slip.Decoder((m) => this.#onMessage(m));
    this.lastRxAt = Date.now();
    this.silent = 0;
    s.on('data', (d) => { if (this.socket === s) this.decoder.push(d); });
    s.on('close', () => {
      if (this.socket === s) {
        this.socket = null;
        this.#failAll(new Error(`${what} closed`));
        if (!this.closed) this.emit('lost');
      }
    });
    this.socket = s;
  }

  async #connect() {
    this.closed = false;
    if (this.open) {
      const s = await this.open();
      if (this.closed) { s.destroy(); throw new Error('link closed'); }
      this.#attach(s, this.host);
      return;
    }
    if (this.path) {
      const s = await openSerial(this.path);
      if (this.closed) { s.destroy(); throw new Error('link closed'); }
      this.#attach(s, this.path);
      return;
    }
    await new Promise((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port });
      const t = setTimeout(() => {
        s.destroy();
        reject(new Error(`no answer from ${this.host}:${this.port}`));
      }, this.connectTimeoutMs);
      s.once('connect', () => {
        clearTimeout(t);
        if (this.closed) { s.destroy(); reject(new Error('link closed')); return; }
        s.setNoDelay(true);
        s.setKeepAlive(true, 5000);
        this.#attach(s, `connection to ${this.host}`);
        resolve();
      });
      s.once('error', (err) => {
        clearTimeout(t);
        s.destroy();
        reject(err);
      });
      s.on('error', () => {});
    });
  }

  close() {
    this.closed = true;
    this.#failAll(new Error('link closed'));
    this.socket?.destroy();
    this.socket = null;
  }

  #nextToken() {
    if (this.byteTokens) {
      const t = this.token;
      this.token = (t + 1) & 0xff;
      return t;
    }
    this.token = (this.token % 0xfd) + 1; // 1..0xFD, never 0 or the PC address
    return this.token;
  }

  /** Sends a NETv2 command and resolves with the reply's payload. */
  netv2(dst, cmd, payload, opts) {
    return this.#request({ protocol: 'netv2', dst, cmd, payload: payload ?? Buffer.alloc(0) }, opts);
  }

  /** Sends a NETv21 command and resolves with the reply's payload. */
  netv21(dst, group, cmd, payload, opts) {
    return this.#request({ protocol: 'netv21', dst, group, cmd, payload: payload ?? Buffer.alloc(0) }, opts);
  }

  /** Sends a NETv21 command without waiting for anything: what the unit answers arrives like any other message it sends by itself. */
  post(dst, group, cmd, payload) {
    if (!this.connected) throw new Error(`not connected to ${this.host}`);
    this.protocol = 'netv21';
    this.socket.write(slip.encode(netv21.build({ dst, token: this.#nextToken(), group, cmd, payload: payload ?? Buffer.alloc(0) })));
  }

  /** `priority: true` puts the request ahead of queued ones (meter polls never wait behind a refresh). */
  #request(req, { timeoutMs = this.timeoutMs, tries = this.tries, priority = false } = {}) {
    return new Promise((resolve, reject) => {
      const job = { req, timeoutMs, tries, resolve, reject };
      job.trace = diagnosticContext.getStore();
      if (job.trace) { job.started = Date.now(); job.attempt = 0; }
      if (priority) {
        const at = this.queue.findIndex((j) => !j.priority);
        job.priority = true;
        if (at < 0) this.queue.push(job); else this.queue.splice(at, 0, job);
      } else this.queue.push(job);
      this.#pump();
    });
  }

  #pump() {
    if (this.inFlight || !this.queue.length) return;
    if (!this.connected) {
      this.#failAll(new Error(`not connected to ${this.host}`));
      return;
    }
    const job = this.queue.shift();
    this.inFlight = job;
    this.#send(job);
  }

  #send(job) {
    const { req } = job;
    // a resend repeats the same message, token included, so a late answer to the first send still counts
    job.token ??= this.#nextToken();
    this.protocol = req.protocol;
    if (job.trace) { job.attempt++; traceWire(job, 'send'); }
    const msg = req.protocol === 'netv2'
      ? netv2.build({ dst: req.dst, token: job.token, cmd: req.cmd, payload: req.payload })
      : netv21.build({ dst: req.dst, token: job.token, group: req.group, cmd: req.cmd, payload: req.payload });
    this.#arm(job, job.timeoutMs);
    try {
      this.socket.write(slip.encode(msg));
    } catch (err) {
      this.#finish(job, err);
    }
  }

  #arm(job, ms) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      if (this.inFlight !== job) return;
      if (!job.pending && --job.tries > 0 && this.connected) { this.#send(job); return; }
      this.#finish(job, new Error(`${this.host} did not answer ${describe(job.req)}`));
      this.#noteSilence();
    }, ms);
  }

  /**
   * A unit that has said nothing at all for a while, across several requests, is gone even
   * if the connection still looks open: drop it so everything behind it is told.
   */
  #noteSilence() {
    this.silent = (this.silent ?? 0) + 1;
    if (this.silent >= this.silentRequests && Date.now() - (this.lastRxAt ?? 0) >= this.silentMs && this.socket) {
      this.socket.destroy();
    }
  }

  #finish(job, err, value) {
    clearTimeout(job.timer);
    if (this.inFlight === job) this.inFlight = null;
    if (err && !(err instanceof ResponseError)) traceWire(job, 'transport-failure');
    if (err) job.reject(err);
    else job.resolve(value);
    setImmediate(() => this.#pump());
  }

  #failAll(err) {
    const jobs = [...(this.inFlight ? [this.inFlight] : []), ...this.queue];
    this.inFlight = null;
    this.queue = [];
    for (const j of jobs) {
      clearTimeout(j.timer);
      traceWire(j, 'cancelled');
      j.reject(err);
    }
  }

  #onMessage(raw) {
    const job = this.inFlight;
    // a connection carries one command set: a message is read in the one last spoken on it. Only on a connection
    // nothing has been sent on yet is it read in whichever of the two it fits.
    const m = this.protocol === 'netv2' ? netv2.parse(raw) : this.protocol === 'netv21' ? netv21.parse(raw) : classify(raw);
    if (!m) return;
    this.lastRxAt = Date.now();
    this.silent = 0;
    if (this.dropPending && m.code === OK_PENDING) return;
    if (this.anyAck) {
      if (job && m.isAck) {
        const req = job.req;
        const own = m.protocol === req.protocol && m.cmd === req.cmd && (req.protocol !== 'netv21' || m.group === req.group);
        traceWire(job, 'reply', m);
        this.answered++;
        if (!own) {
          this.#finish(job, null, null);
          this.emit(m.isEvent ? 'event' : 'unsolicited', m);
        } else if (m.code !== 0) this.#finish(job, new ResponseError(m.code, `${this.host} ${describe(req)}`));
        else this.#finish(job, null, m.payload);
        return;
      }
      this.emit(m.isEvent ? 'event' : 'unsolicited', m);
      return;
    }
    // the answer to a request: an acknowledgement, from the unit asked, to the command sent. This is looked at
    // first: an acknowledgement that also carries the event mark still answers the request.
    const req = job?.req;
    const answers = job && m.isAck && m.token === job.token && m.protocol === req.protocol && m.cmd === req.cmd
      && (req.protocol !== 'netv21' || m.group === req.group)
      && (req.dst === BROADCAST || m.src === req.dst);
    if (!answers) {
      // anything else a unit sends is passed on, as an event when it is marked as one, whatever its token
      this.emit(m.isEvent ? 'event' : 'unsolicited', m);
      return;
    }
    traceWire(job, 'reply', m);
    this.answered++;
    if (m.code === OK_PENDING) {
      // the unit is still working on it: the real answer follows under the same token
      job.pending = true;
      this.#arm(job, Math.max(job.timeoutMs * 4, PENDING_MS));
      return;
    }
    if (m.code !== 0) this.#finish(job, new ResponseError(m.code, `${this.host} ${describe(req)}`));
    else this.#finish(job, null, m.payload);
  }
}

function describe(req) {
  const hex = (n) => '0x' + n.toString(16).padStart(2, '0');
  return req.protocol === 'netv2'
    ? `NETv2 ${hex(req.cmd)} to ${req.dst}`
    : `NETv21 ${hex(req.group)}/${hex(req.cmd)} to ${req.dst}`;
}

/** One Link per host, shared by every device that lives behind that host. */
export class LinkPool {
  constructor() {
    this.links = new Map();
    this.probes = new Map();
  }

  #endpoint(host, port) {
    return typeof host === 'object' && host?.path ? `usb:${host.path}` : `${host}:${port}`;
  }

  /** Start an exclusive probe only if no adapter or other probe owns the endpoint. */
  startProbe(host, port, work) {
    const key = this.#endpoint(host, port);
    if (this.probes.has(key) || this.has(host, port)) return null;
    const probe = Promise.resolve().then(work).finally(() => {
      if (this.probes.get(key) === probe) this.probes.delete(key);
    });
    this.probes.set(key, probe);
    return probe;
  }

  /**
   * acquire(host, port) for TCP, acquire({ path }) for USB. opts.LinkClass replaces Link
   * for units with another wire protocol; such links are kept apart from the others.
   */
  acquire(host, port, opts = {}) {
    const usb = typeof host === 'object' && host?.path;
    const { LinkClass = Link, ...rest } = opts ?? {};
    const kind = LinkClass === Link ? '' : `${LinkClass.name}:`;
    const key = kind + (usb ? `usb:${host.path}` : `${host}:${port}`);
    let e = this.links.get(key);
    if (!e) {
      e = { link: new LinkClass(usb ? { path: host.path, ...rest } : { host, port, ...rest }), users: 0 };
      const link = e.link;
      const connect = link.connect.bind(link);
      const endpoint = this.#endpoint(host, port);
      let waiting = null;
      link.connect = () => {
        const probe = this.probes.get(endpoint);
        if (!probe) return connect();
        if (!waiting) {
          waiting = probe.catch(() => {}).then(() => {
            if (this.links.get(key)?.link !== link) throw new Error('link closed');
            return connect();
          }).finally(() => { waiting = null; });
        }
        return waiting;
      };
      this.links.set(key, e);
    }
    e.users++;
    return e.link;
  }

  /** True when any link to this address (of whatever protocol) is held. */
  has(host, port) {
    const usb = typeof host === 'object' && host?.path;
    const tail = usb ? `usb:${host.path}` : `${host}:${port}`;
    for (const key of this.links.keys()) if (key === tail || key.endsWith(`:${tail}`)) return true;
    return false;
  }

  /** How many holders a link has. */
  users(link) {
    for (const e of this.links.values()) if (e.link === link) return e.users;
    return 0;
  }

  release(link) {
    for (const [key, e] of this.links) {
      if (e.link !== link) continue;
      if (--e.users <= 0) {
        e.link.close();
        this.links.delete(key);
      }
      return;
    }
  }
}
