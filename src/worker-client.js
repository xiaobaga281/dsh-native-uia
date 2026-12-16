import { LineProcess } from './line-process.js';
import { POWERSHELL } from './line-daemon.js';

const NOISE_LIMIT = 32;
const STDERR_TAIL = 8000;

export class WorkerDeadError extends Error {
  constructor(detail) {
    super(`indicator process is not running (${detail})`);
    this.name = 'WorkerDeadError';
    this.code = 'worker_dead';
  }
}

export class WorkerCommandError extends Error {
  constructor(message, code, detail) {
    super(message);
    this.name = 'WorkerCommandError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Line-delimited JSON-RPC client for the desktop overlay process (`worker/indicator-server.ps1`).
 * Spawns lazily on first call and self-heals on unexpected exits.
 *
 * The pipe plumbing (spawn / line framing / generation guard / teardown) is shared with
 * `LineDaemon` through `LineProcess`; the id-keyed request multiplexer (pending map, per-request
 * timeout, error mapping, noise accounting) stays here.
 */
export class CuaWorker {
  id = 0;
  epoch = 0;
  noiseLines = 0;
  pending = new Map();
  stats = { started: 0, requests: 0, timeouts: 0, noise: 0 };

  constructor({ script, onEvent, logger, spawnImpl }) {
    this.scriptPath = script;
    this.onEvent = onEvent ?? (() => { });
    this.log = logger ?? (() => { });
    this.transport = new LineProcess({
      spawnImpl,
      stderrLimit: STDERR_TAIL,
      onLine: (msg) => this.#onReply(msg),
      onNoise: (line) => this.#onNoise(line),
      onExit: (kind, info) => this.#onExit(kind, info),
    });
  }

  /** Child process of the current worker generation (`null` when stopped). */
  get proc() {
    return this.transport.proc;
  }

  /** Unconsumed stdout tail of the current generation. */
  get buffer() {
    return this.transport.buffer;
  }

  /** Retained stderr tail of the current generation, quoted in `WorkerDeadError` details. */
  get stderrTail() {
    return this.transport.stderrTail;
  }

  get running() {
    return this.transport.running;
  }

  start() {
    if (this.running || !this.scriptPath) return;
    const proc = this.transport.start(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, DSH_PARENT_PID: String(process.pid) },
    });
    if (proc === null) return;
    this.stats.started += 1;
    this.epoch += 1;
    this.onEvent('worker', { epoch: this.epoch, started: true });
  }

  #onExit(kind, info) {
    const reason = kind === 'error'
      ? `spawn error ${info.error?.message ?? info.error}`
      : `exit ${info.code ?? info.signal}`;
    const stderr = this.stderrTail.trim();
    const detail = stderr === '' ? reason : `${reason}; stderr: ${stderr.slice(-600)}`;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new WorkerDeadError(detail));
    }
    this.pending.clear();
    this.onEvent('worker', { epoch: this.epoch, started: false, reason: detail });
  }

  #onReply(msg) {
    const entry = this.pending.get(msg.id);
    if (entry === undefined) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok === true) entry.resolve(msg.result);
    else entry.reject(new WorkerCommandError(msg.error ?? 'indicator error', msg.code ?? 'worker_error', msg));
  }

  #onNoise(line) {
    this.noiseLines += 1;
    this.stats.noise += 1;
    if (this.noiseLines <= NOISE_LIMIT) this.log(`indicator emitted non-JSON line: ${line.slice(0, 160)}`);
  }

  async call(cmd, args = {}, { timeoutMs = 10000 } = {}) {
    if (!this.running) this.start();
    const id = ++this.id;
    const line = JSON.stringify({ id, cmd, args });
    this.stats.requests += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.stats.timeouts += 1;
        reject(new WorkerCommandError(`"${cmd}" timed out after ${timeoutMs} ms`, 'timeout', null));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, cmd });
      const failWrite = (error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new WorkerDeadError(`stdin write failed: ${error?.message ?? error}`));
      };
      let dispatched;
      try {
        dispatched = this.transport.writeLine(line, failWrite);
      } catch (error) {
        failWrite(error);
        return;
      }
      if (!dispatched) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new WorkerDeadError('indicator stdin is closed'));
      }
    });
  }

  async shutdown({ killMs = 4000 } = {}) {
    const proc = this.proc;
    if (proc === null) return;
    try {
      await this.call('shutdown', {}, { timeoutMs: 4000 });
    } catch { /* exit handler covers non-responsive process */ }
    await new Promise((done) => {
      const timer = setTimeout(() => {
        if (proc.exitCode === null) proc.kill('SIGTERM');
        done();
      }, killMs);
      timer.unref?.();
      proc.once('exit', () => {
        clearTimeout(timer);
        done();
      });
    });
  }
}
