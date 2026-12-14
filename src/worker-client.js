import { spawn } from 'node:child_process';

const POWERSHELL = 'powershell.exe';
const NOISE_LIMIT = 32;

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
 */
export class CuaWorker {
  id = 0;
  epoch = 0;
  noiseLines = 0;
  proc = null;
  pending = new Map();
  buffer = '';
  stderrTail = '';
  stats = { started: 0, requests: 0, timeouts: 0, noise: 0 };

  constructor({ script, onEvent, logger }) {
    this.scriptPath = script;
    this.onEvent = onEvent ?? (() => {});
    this.log = logger ?? (() => {});
  }

  get running() {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  start() {
    if (this.running || !this.scriptPath) return;
    this.stderrTail = '';
    this.buffer = '';
    const proc = spawn(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, DSH_PARENT_PID: String(process.pid) },
    });
    this.proc = proc;
    this.stats.started += 1;
    this.epoch += 1;
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.#onStdout(chunk));
    proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8000);
    });
    proc.on('exit', (code, signal) => this.#onExit(proc, `exit ${code ?? signal}`));
    proc.on('error', (error) => this.#onExit(proc, `spawn error ${error.message}`));
    this.onEvent('worker', { epoch: this.epoch, started: true });
  }

  #onExit(proc, reason) {
    if (this.proc !== proc) return;
    this.proc = null;
    const stderr = this.stderrTail.trim();
    const detail = stderr === '' ? reason : `${reason}; stderr: ${stderr.slice(-600)}`;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new WorkerDeadError(detail));
    }
    this.pending.clear();
    this.onEvent('worker', { epoch: this.epoch, started: false, reason: detail });
  }

  #onStdout(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line === '') continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.noiseLines += 1;
        this.stats.noise += 1;
        if (this.noiseLines <= NOISE_LIMIT) this.log(`indicator emitted non-JSON line: ${line.slice(0, 160)}`);
        continue;
      }
      const entry = this.pending.get(msg.id);
      if (entry === undefined) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok === true) entry.resolve(msg.result);
      else entry.reject(new WorkerCommandError(msg.error ?? 'indicator error', msg.code ?? 'worker_error', msg));
    }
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
      const proc = this.proc;
      if (proc === null || proc.stdin === null || proc.stdin.destroyed) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new WorkerDeadError('indicator stdin is closed'));
        return;
      }
      try {
        proc.stdin.write(`${line}\n`, (error) => {
          if (error !== null && error !== undefined) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(new WorkerDeadError(`stdin write failed: ${error.message}`));
          }
        });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new WorkerDeadError(`stdin write failed: ${error?.message ?? error}`));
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
