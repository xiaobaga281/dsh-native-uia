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
  stopping = false;
  shutdownRequest = null;
  shutdownPromise = null;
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
    if (this.stopping || this.running || !this.scriptPath) return;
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
    if (!msg || typeof msg !== 'object') return;
    // One display-only event from the current indicator generation. Never confuse an
    // unsolicited transition completion with an RPC result or allow it to affect input.
    if (!Object.hasOwn(msg, 'id') && msg.event === 'silk') {
      const { phase, epoch, owner, targetHwnd } = msg;
      if (!this.stopping && (phase === 'landed' || phase === 'cancelled' || phase === 'return-started') &&
          Number.isSafeInteger(epoch) && epoch >= 0 &&
          typeof owner === 'string' && owner.length > 0 && owner.length <= 256 &&
          Number.isSafeInteger(targetHwnd) && targetHwnd > 0 && targetHwnd <= 0xffffffff) {
        try { this.onEvent('silk', { phase, epoch, owner, targetHwnd, workerEpoch: this.epoch }); }
        catch { /* A visual listener must never interrupt request/reply framing. */ }
      }
      return;
    }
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
    if (this.stopping && cmd !== 'shutdown') throw new WorkerDeadError('indicator is shutting down');
    if (!this.running) {
      if (this.stopping) throw new WorkerDeadError('indicator is not running');
      this.start();
    }
    // ActivityWindow.dispose() and shutdown() both request 'shutdown'; share one in-flight request
    // so the script only sees a single shutdown command (the loop exits on the first one).
    if (cmd === 'shutdown' && this.shutdownRequest !== null) return this.shutdownRequest;
    const id = ++this.id;
    const line = JSON.stringify({ id, cmd, args });
    this.stats.requests += 1;
    const task = new Promise((resolve, reject) => {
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
    if (cmd === 'shutdown') {
      this.shutdownRequest = task;
      const clearShutdown = () => {
        if (this.shutdownRequest === task) this.shutdownRequest = null;
      };
      task.then(clearShutdown, clearShutdown);
    }
    return task;
  }

  shutdown({ killMs = 1500, requestMs = 1500 } = {}) {
    if (this.shutdownPromise !== null) return this.shutdownPromise;
    const proc = this.proc;
    // An idle (never started) worker stays reusable; only an existing process enters teardown.
    // Match LineProcess: judge liveness by exitCode and transport.proc (test doubles may omit signalCode).
    if (proc === null || proc.exitCode !== null || this.transport.proc !== proc) return Promise.resolve();
    this.stopping = true;
    const requestBudget = Number.isFinite(requestMs) ? Math.max(50, requestMs) : 1500;
    const killBudget = Number.isFinite(killMs) ? Math.max(0, killMs) : 1500;
    this.shutdownPromise = (async () => {
      let killTimer = null;
      let finished = false;
      let resolveExit;
      const exitSignal = new Promise((resolve) => { resolveExit = resolve; });
      const hasExited = () => finished || proc.exitCode !== null || this.transport.proc !== proc;
      // Subscribe before awaiting the RPC: once the first shutdown command returns, the loop exits
      // without answering later ones, so 'exit' fires while call() is still pending. Attaching an
      // 'exit' listener after that await misses the event and sleeps the full killMs timer.
      const onExit = () => {
        if (finished) return;
        finished = true;
        if (killTimer !== null) { clearTimeout(killTimer); killTimer = null; }
        resolveExit();
      };
      proc.once('exit', onExit);
      if (proc.exitCode !== null || this.transport.proc !== proc) onExit();
      try {
        if (!hasExited() && this.running && !this.transport.stdinClosed) {
          let reqTimer = null;
          try {
            await Promise.race([
              this.call('shutdown', {}, { timeoutMs: requestBudget }).catch(() => undefined),
              exitSignal,
              new Promise((resolve) => { reqTimer = setTimeout(resolve, requestBudget); }),
            ]);
          } finally {
            if (reqTimer !== null) clearTimeout(reqTimer);
          }
        }
        if (!hasExited()) {
          killTimer = setTimeout(() => {
            killTimer = null;
            if (!hasExited()) {
              try { proc.kill('SIGTERM'); } catch { /* process may already be gone */ }
            }
            onExit();
          }, killBudget);
          await exitSignal;
        }
      } finally {
        if (killTimer !== null) { clearTimeout(killTimer); killTimer = null; }
        proc.removeListener('exit', onExit);
      }
    })();
    return this.shutdownPromise;
  }
}
