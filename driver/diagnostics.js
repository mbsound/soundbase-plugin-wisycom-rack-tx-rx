// Diagnostic context follows each request through the shared host connection.
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const diagnosticContext = new AsyncLocalStorage();
const LIMIT = 8 * 1024 * 1024;
const SAFE_NUMBER = /^(?:IB[12]XX_[0-7]_GAIN_[AB]|in[1-8]_gain[AB]?|Gain|TunableFilterFreq|DisplayBrightness|DisplayTimeout|displayBrightness|displayTimeout)$/;

export async function startDiagnostics(model, simulated) {
  const folder = join(process.env.SB_PLUGIN_DATA_DIR || tmpdir(), 'wisycom-diagnostics');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${model}-${randomUUID()}.jsonl`);
  const file = await open(path, 'wx', 0o600);
  console.error('[wisycom] Diagnostic file:', path);
  let bytes = 0, batch = '', flushing = null, closed = false, sequence = 0;
  function record(event, fields = {}) {
    if (closed || bytes >= LIMIT) return;
    let line = JSON.stringify({ time: new Date().toISOString(), event, ...fields }) + '\n';
    if (batch.length > 128 * 1024 || bytes + Buffer.byteLength(line) >= LIMIT) {
      line = '{"event":"capture-limit"}\n';
      bytes = LIMIT;
    }
    bytes += Buffer.byteLength(line);
    batch += line;
  }
  function flush() {
    if (flushing || !batch) return flushing;
    const data = batch;
    batch = '';
    flushing = file.appendFile(data).catch(() => {
      bytes = LIMIT;
      console.error('[wisycom] Diagnostic file write failed');
    }).finally(() => { flushing = null; });
    return flushing;
  }
  const timer = setInterval(flush, 300);
  timer.unref();
  record('open', { model, simulated, format: 1 });
  return {
    path, record,
    run(action, fn, command) {
      const operation = ++sequence;
      const fields = { operation, action };
      if (command) {
        fields.property = command.propertyId;
        if (Number.isInteger(command.channelIndex)) fields.channel = command.channelIndex;
        if (SAFE_NUMBER.test(command.propertyId) && Number.isFinite(command.value)) fields.requested = command.value;
      }
      record('begin', fields);
      return diagnosticContext.run({ operation, action, record }, async () => {
        try {
          const result = await fn();
          record('completed', fields);
          return result;
        } catch (err) {
          record('failed', { ...fields, ...(Number.isInteger(err.code) ? { code: err.code } : {}) });
          throw err;
        }
      });
    },
    async close() {
      if (closed) return;
      record('close');
      closed = true;
      clearInterval(timer);
      await flushing;
      await flush();
      await file.close();
    },
  };
}

export function traceWire(job, event, reply) {
  const ctx = job.trace;
  if (!ctx) return;
  const { req } = job;
  const fields = { operation: ctx.operation, protocol: req.protocol, dst: req.dst, group: req.group,
    cmd: req.cmd, token: job.token, attempt: job.attempt, elapsedMs: Date.now() - job.started };
  if (req.protocol === 'netv21' && req.group === 64 && req.cmd === 1 && req.payload.length >= 4)
    fields.parameter = Buffer.from(req.payload).readUInt32LE();
  fields.requestBytes = req.payload.length;
  if (reply) { fields.code = reply.code; fields.replyBytes = reply.payload.length; }
  // Only these meter/status records contain exclusively numeric telemetry. Never dump general payloads.
  const status = req.protocol === 'netv21' ? req.group === 0 && [10, 11].includes(req.cmd) : req.cmd === 13;
  if (status && reply?.code === 0) fields.statusHex = reply.payload.subarray(0, 256).toString('hex');
  ctx.record(event, fields);
}
