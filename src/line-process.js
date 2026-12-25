import { spawn } from 'node:child_process';

const DEFAULT_STDERR_LIMIT = 8000;
const MAX_STDOUT_BUFFER = 64 * 1024 * 1024;

/**
 * Shared low-level JSON-line child-process transport.
 *
 * Both `CuaWorker` (`worker/indicator-server.ps1`, id-keyed JSON-RPC) and `LineDaemon`
 * (native `wgc.exe` / `ocr.exe` helpers, serial request/response with a ready handshake) build
 * on this one implementation of the plumbing:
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
  // Store unconsumed chunks instead of repeatedly flattening a growing JSON line.
  // Only a complete line is joined. Small fragments coalesce into bounded blocks.
  #segments = [];
  #head = 0;
  #length = 0;
  #withLine = 0; // segments with an unread separator

  get buffer() {
    if (!this.#length) return '';
    const parts = this.#segments.slice(this.#head).map(part => part.text.slice(part.offset));
    return parts.length === 1 ? parts[0] : parts.join('');
  }

  set buffer(value) {
    this.#segments = [];
    this.#head = this.#length = this.#withLine = 0;
    this.#append(typeof value === 'string' ? value : String(value));
  }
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

  #append(text) {
    if (!text.length) return;
    const nl = text.indexOf('\n');
    const last = this.#segments[this.#segments.length - 1];
    const remaining = last ? last.text.length - last.offset : 0;
    // Bound allocation count even if a pipe delivers a long line in tiny chunks.
    if (last && last.nl < 0 && remaining + text.length <= 64 * 1024) {
      last.text = last.text.slice(last.offset) + text;
      last.offset = 0;
      last.nl = nl < 0 ? -1 : remaining + nl;
    } else {
      this.#segments.push({ text, offset: 0, nl });
    }
    this.#length += text.length;
    if (nl >= 0) this.#withLine++;
  }

  #dropHead() {
    this.#segments[this.#head++] = null;
    if (this.#head === this.#segments.length) {
      this.#segments = [];
      this.#head = 0;
    } else if (this.#head >= 64 && this.#head * 2 >= this.#segments.length) {
      this.#segments = this.#segments.slice(this.#head);
      this.#head = 0;
    }
  }

  #takeLine() {
    let parts;
    for (;;) {
      const part = this.#segments[this.#head];
      const { text, offset, nl } = part;
      if (nl < 0) {
        (parts ??= []).push(text.slice(offset));
        this.#length -= text.length - offset;
        this.#dropHead();
        continue;
      }
      const last = text.slice(offset, nl);
      this.#length -= nl - offset + 1;
      part.offset = nl + 1;
      part.nl = text.indexOf('\n', part.offset);
      if (part.nl < 0) this.#withLine--;
      if (part.offset === text.length) this.#dropHead();
      if (parts) { parts.push(last); return parts.join(''); }
      return last;
    }
  }

  #onData(proc, chunk) {
    if (this.proc !== proc) return;
    this.#append(typeof chunk === 'string' ? chunk : String(chunk));
    // Keep the original limit and event-boundary semantics: an overlong pending
    // fragment without any newline is dropped, never fed to JSON.parse.
    if (this.#length > MAX_STDOUT_BUFFER && !this.#withLine) {
      const len = this.#length;
      this.buffer = '';
      this.onNoise(`line-process stdout exceeded ${MAX_STDOUT_BUFFER} bytes without newline (dropped ${len} bytes)`);
      return;
    }
    while (this.#withLine) {
      if (this.proc !== proc) return;
      const line = this.#takeLine().trim();
      if (line === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.onNoise(line);
        continue;
      }
      // Queue state already holds the exact unconsumed remainder. A callback
      // may synchronously emit more chunks or retire this child.
      this.onLine(parsed);
    }
  }

  #retire(proc, kind, info) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.onExit(kind, info);
  }
}
