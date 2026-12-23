// One TCP connection to an MRK920 (its Ethernet data port), shared by the
// concentrator and every receiver module behind it.
//
// The protocol has no sequence numbers, so requests go out strictly one at a
// time. A reply belongs to the request in flight when it carries the same
// address and command. A bare ACK byte answers only a request that has no
// data to return (a write, OPEN, the autostatus setting): a read is never
// completed by one, so a late acknowledgement cannot empty it. A bare NACK
// refuses whatever request is in flight, a read included, at once.
// Anything else (an autostatus frame, a late reply) is emitted as 'unsolicited'.

import net from 'node:net';
import { EventEmitter } from 'node:events';
import { Decoder, buildRequest, hasDataReply, ACK, NACK } from './codec.js';

export const DEFAULT_PORT = 2101;

export class MrkOldError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const hex = (n) => '0x' + n.toString(16).padStart(2, '0');
const describe = (j) => `${hex(j.cmd)} to '${String.fromCharCode(j.address)}'`;

export class MrkOldLink extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.host
   * @param {number} [o.port]
   * @param {number} [o.timeoutMs]  per-request reply timeout
   * @param {number} [o.tries]      sends per request before giving up
   */
  constructor({ host, port = DEFAULT_PORT, timeoutMs = 1000, tries = 3, connectTimeoutMs = 4000 } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.tries = tries;
    this.connectTimeoutMs = connectTimeoutMs;
    this.socket = null;
    this.queue = [];
    this.inFlight = null;
    this.closed = false;
    this.connecting = null;
    this.cancelConnect = null;
    /** Replies accepted as the answer to a request, ever: a unit that never answers keeps this at its start value. */
    this.answered = 0;
    this.decoder = new Decoder((m) => this.#onMessage(m));
  }

  get connected() {
    return !!this.socket && !this.socket.destroyed && this.socket.readyState === 'open';
  }

  connect() {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.closed = false;
    const attempt = new Promise((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port });
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        if (this.cancelConnect === cancel) this.cancelConnect = null;
        s.destroy();
        reject(err);
      };
      const cancel = () => fail(new Error('link closed'));
      this.cancelConnect = cancel;
      const t = setTimeout(() => {
        fail(new Error(`no answer from ${this.host}:${this.port}`));
      }, this.connectTimeoutMs);
      s.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        if (this.cancelConnect === cancel) this.cancelConnect = null;
        s.setNoDelay(true);
        s.setKeepAlive(true, 5000);
        this.decoder = new Decoder((m) => this.#onMessage(m));
        this.socket = s;
        resolve();
      });
      s.once('error', fail);
      s.on('data', (d) => { if (this.socket === s) this.decoder.push(d); });
      s.on('close', () => {
        if (this.socket === s) {
          this.socket = null;
          this.#failAll(new Error(`connection to ${this.host} closed`));
          if (!this.closed) this.emit('lost');
        }
      });
      s.on('error', () => {});
    });
    const connecting = attempt.finally(() => {
      if (this.connecting === connecting) this.connecting = null;
    });
    this.connecting = connecting;
    return connecting;
  }

  close() {
    this.closed = true;
    this.cancelConnect?.();
    this.connecting = null;
    this.#failAll(new Error('link closed'));
    this.socket?.destroy();
    this.socket = null;
  }

  /**
   * Sends one command and resolves with the reply { address, cmd, payload, status }.
   * Rejects with an MrkOldError (`.status` = 0x15) when the unit answers NACK
   * ([address, command, NACK] or a bare NACK).
   *
   * @param {number} address  0x30 concentrator, 0x31..0x38 receivers
   * @param {number} cmd
   * @param {Buffer|number[]} [payload]
   * @param {object} [opts]
   * @param {number} [opts.timeoutMs]
   * @param {number} [opts.tries]
   * @param {boolean} [opts.priority]  ahead of queued requests (meter polls)
   * @param {boolean} [opts.noReply]   the unit may not answer: resolve with null after `settleMs`
   *                                   (or with the answer, if one comes first)
   * @param {number} [opts.settleMs]
   */
  request(address, cmd, payload, { timeoutMs = this.timeoutMs, tries = this.tries, priority = false, noReply = false, settleMs = 150 } = {}) {
    return new Promise((resolve, reject) => {
      const job = { address, cmd, payload: payload ? Buffer.from(payload) : null, timeoutMs, tries, resolve, reject, noReply, settleMs, priority };
      if (priority) {
        const at = this.queue.findIndex((j) => !j.priority);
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
    if (job.noReply) {
      job.timer = setTimeout(() => this.#finish(job, null, null), job.settleMs);
    } else {
      job.timer = setTimeout(() => {
        if (this.inFlight !== job) return;
        if (--job.tries > 0 && this.connected) this.#send(job);
        else this.#finish(job, new Error(`${this.host} did not answer ${describe(job)}`));
      }, job.timeoutMs);
    }
    try {
      this.socket.write(buildRequest(job.address, job.cmd, job.payload));
    } catch (err) {
      this.#finish(job, err);
    }
  }

  #finish(job, err, value) {
    clearTimeout(job.timer);
    if (this.inFlight === job) this.inFlight = null;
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
      j.reject(err);
    }
  }

  #onMessage(m) {
    const job = this.inFlight;
    const mine = job && (m.bare
      ? m.status === NACK || (m.status === ACK && !hasDataReply(job.cmd))
      : (m.address === job.address && m.cmd === job.cmd));
    if (!mine) {
      this.emit('unsolicited', m);
      return;
    }
    this.answered++;
    const reply = { address: m.bare ? job.address : m.address, cmd: m.bare ? job.cmd : m.cmd, payload: m.payload, status: m.status };
    if (m.status === NACK) this.#finish(job, new MrkOldError(`${this.host} refused ${describe(job)} (NACK)`, NACK));
    else this.#finish(job, null, reply);
  }
}
