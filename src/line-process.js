import { spawn } from 'node:child_process';

const DEFAULT_STDERR_LIMIT = 8000;
const MAX_STDOUT_BUFFER = 64 * 1024 * 1024;

/**
 * Shared low-level JSON-line child-process transport.
 *
 * Both `CuaWorker` (`worker/indicator-server.ps1`, id-keyed JSON-RPC) and `LineDaemon`
 * (native `wgc.exe` / `ocr.exe` helpers, serial request/response with a ready handshake) used to
 * implement this plumbing twice. It lives here once:
 *
 *   - `spawn` (with an injectable `spawnImpl` so tests never start a real child process);
 *   - UTF-8 stdout chunk buffering → complete lines → `JSON.parse`;
 *   - generation guarding: once a newer child starts (or the current one is retired), stdout
 *     bytes, `exit` and `error` events from an older child are dropped instead of leaking into
 *     the new generation's buffer/queue;
 *   - `running` / stdin readiness probes and one-line stdin writes;
 *   - best-effort teardown (stdin end + kill);
 *   - optional stderr tail collection (`stderrLimit` > 0, disabled with `0`).
 *
 * It deliberately knows nothing about request ids, queues, timeouts, handshakes, retries or error
 * types — those protocol state machines stay inside the two client modules.
 */
export class LineProcess {
  proc = null;
  generation = 0;
  buffer = '';
  stderrTail = '';

  constructor({ spawnImpl, stderrLimit = DEFAULT_STDERR_LIMIT, onLine, onNoise, onExit } = {}) {
    this.spawnImpl = typeof spawnImpl === 'function' ? spawnImpl : spawn;
    this.stderrLimit = Number.isFinite(stderrLimit) ? Math.max(0, Number(stderrLimit)) : DEFAULT_STDERR_LIMIT;
    this.onLine = typeof onLine === 'function' ? onLine : () => { };
    this.onNoise = typeof onNoise === 'function' ? onNoise : () => { };
    this.onExit = typeof onExit === 'function' ? onExit : () => { };
  }

  get running() {
    const proc = this.proc;
    return proc !== null && proc.exitCode === null && !proc.killed;
  }

  /** True when there is no child, no stdin pipe, or the pipe was destroyed: nothing to write to. */
  get stdinClosed() {
    const proc = this.proc;
    return proc === null || proc.stdin === null || proc.stdin.destroyed === true;
  }

  get stdinWritable() {
    return Boolean(this.proc?.stdin?.writable);
  }

  /**
   * Spawn the next generation. Returns the child, or `null` when the current one is still running.
   * `onLine` receives every parsed JSON line of the current generation, `onNoise` every non-JSON
   * line of the current generation, `onExit(kind, info)` the first `exit`/`error` of that generation
   * (`kind` is `'exit'` with `{code, signal}` or `'error'` with `{error}`).
   */
  start(command, args, options) {
    if (this.running) return null;
    this.buffer = '';
    this.stderrTail = '';
    const proc = this.spawnImpl(command, args, options);
    this.proc = proc;
    this.generation += 1;
    if (proc.stdout) {
      proc.stdout.setEncoding?.('utf8');
      proc.stdout.on('data', (chunk) => this.#onData(proc, chunk));
    }
    if (proc.stderr) {
      proc.stderr.setEncoding?.('utf8');
      proc.stderr.on('data', (chunk) => {
        if (this.proc !== proc) return;
        if (this.stderrLimit <= 0) return;
        this.stderrTail = (this.stderrTail + String(chunk)).slice(-this.stderrLimit);
      });
    }
    proc.on('exit', (code, signal) => this.#retire(proc, 'exit', { code: code ?? null, signal: signal ?? null }));
    proc.on('error', (error) => this.#retire(proc, 'error', { error }));
    return proc;
  }

  /**
   * Write one newline-terminated line to the current child's stdin.
   * Returns `false` when there is nothing writable (the caller decides which error to surface),
   * re-throws synchronous write failures exactly like `stream.write` does, and reports
   * asynchronous write failures through `onError`.
   */
  writeLine(line, onError) {
    if (this.stdinClosed) return false;
    const stdin = this.proc.stdin;
    stdin.write(`${line}\n`, typeof onError === 'function'
      ? (error) => {
        if (error !== null && error !== undefined) onError(error);
      }
      : undefined);
    return true;
  }

  /**
   * Retire the current generation without firing `onExit`: drop its buffer, then end stdin and
   * kill the child best-effort. Late bytes/exit/error from it are ignored from here on.
   */
  stop({ endStdin = true, signal = undefined } = {}) {
    const proc = this.proc;
    this.proc = null;
    this.buffer = '';
    if (proc === null) return null;
    if (endStdin) {
      try { proc.stdin?.end(); } catch { /* 子进程可能已退出；关闭流程继续 */ }
    }
    try { proc.kill(signal); } catch { /* 进程可能已自行退出；视为已终止 */ }
    return proc;
  }

  #onData(proc, chunk) {
    if (this.proc !== proc) return;
    this.buffer += typeof chunk === 'string' ? chunk : String(chunk);
    if (this.buffer.length > MAX_STDOUT_BUFFER && !this.buffer.includes('\n')) {
      const len = this.buffer.length;
      this.buffer = '';
      this.onNoise(`line-process stdout exceeded ${MAX_STDOUT_BUFFER} bytes without newline (dropped ${len} bytes)`);
      return;
    }
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      if (this.proc !== proc) return;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.onNoise(line);
        continue;
      }
      this.onLine(parsed);
    }
  }

  #retire(proc, kind, info) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.onExit(kind, info);
  }
}
