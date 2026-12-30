/**
 * JSONL stdio client for `pointerhost.exe` (the gain-layer coloured pointer/input helper).
 *
 * Protocol: one JSON object per line both ways; every request carries an `id` and the response
 * echoes it. Gesture timeouts and AbortSignals send a scoped cancellation; only a missed
 * health check can stop the shared process. The next explicit ensureReady() may start it.
 */
import { spawn as nodeSpawn } from 'node:child_process';

/** Error with a stable uppercase `code` understood by the Hub / tool layer. */
export class PointerHostError extends Error {
  constructor(message, code = 'POINTER_HOST_ERROR') {
    super(String(message ?? ''));
    this.name = 'PointerHostError';
    this.code = String(code || 'POINTER_HOST_ERROR');
  }
}

export function emitLog(logger, level, message) {
  try {
    if (typeof logger === 'function') { logger(message, level); return; }
    if (!logger || typeof logger !== 'object') return;
    if (typeof logger[level] === 'function') { logger[level](message); return; }
    if (typeof logger.log === 'function') { logger.log(message); return; }
    if (typeof logger.warn === 'function') logger.warn(message);
  } catch { /* logging must never break desktop control */ }
}

const STDERR_TAIL_CHARS = 2000;

export class PointerHostClient {
  #exePath;
  #logger;
  #timeoutMs;
  #spawnImpl;
  #args;
  #onLost;
  #primeNext = false;
  #scopedCancellation = false;
  #hoverDwell = false;
  #parallelBatch = false;
  #dragModifiers = false;
  #batchScroll = false;
  #independentHold = false;
  #recovering = null;

  #child = null;
  #alive = false;
  #pid = null;
  #ready = null;
  #starting = null;
  #stopping = false;
  #exitPromise = null;
  #exitResolve = null;

  #nextId = 0;
  #pending = new Map();
  #stdoutBuf = '';
  #stderrTail = '';

  constructor({ exePath, logger, timeoutMs = 8000, spawnImpl, args, onLost } = {}) {
    this.#exePath = exePath;
    this.#logger = logger;
    this.#timeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
    this.#spawnImpl = typeof spawnImpl === 'function' ? spawnImpl : null;
    this.#onLost = typeof onLost === 'function' ? onLost : null;
    this.#args = Array.isArray(args) ? args.map(String) : null;
  }

  #log(message, level = 'info') {
    emitLog(this.#logger, level, message);
  }

  /** True while the helper process exists and has not exited. */
  get running() {
    return this.#alive === true && this.#child !== null;
  }

  get scopedCancellation() { return this.#scopedCancellation; }
  get hoverDwell() { return this.#hoverDwell; }
  get parallelBatch() { return this.#parallelBatch; }
  get dragModifiers() { return this.#dragModifiers; }
  get batchScroll() { return this.#batchScroll; }
  get independentHold() { return this.#independentHold; }

  #spawnChild(warmOverlay) {
    const exePath = this.#exePath;
    if (typeof exePath !== 'string' || exePath.trim() === '') {
      throw new PointerHostError('未配置 pointerhost 可执行文件路径（exePath）', 'WORKER_DEAD');
    }
    const options = { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
    let child;
    try {
      if (this.#spawnImpl) {
        child = this.#spawnImpl(exePath, this.#args ?? [], options);
      } else if (/\.(?:mjs|cjs|js)$/i.test(exePath)) {
        // Test hook only: a JS script path is executed with the current Node binary. The shipped
        // helper is a native .exe and takes the plain spawn(exePath) path below.
        child = nodeSpawn(process.execPath, [exePath, ...(this.#args ?? [])], options);
      } else {
        const args = this.#args ?? [];
        child = nodeSpawn(exePath, this.#primeNext || warmOverlay ? [...args, '--prime-overlay'] : args, options);
      }
    } catch (error) {
      throw new PointerHostError(`无法启动 pointerhost：${error?.message ?? error}`, 'WORKER_DEAD');
    }
    if (!child || !child.stdin || !child.stdout) {
      throw new PointerHostError('无法启动 pointerhost：子进程缺少 stdio 管道', 'WORKER_DEAD');
    }
    return child;
  }

  #onStdout(child, chunk) {
    if (child !== this.#child) return;
    this.#stdoutBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
    for (;;) {
      const nl = this.#stdoutBuf.indexOf('\n');
      if (nl < 0) break;
      const line = this.#stdoutBuf.slice(0, nl).replace(/\r$/, '').trim();
      this.#stdoutBuf = this.#stdoutBuf.slice(nl + 1);
      if (line === '') continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.#log(`pointerhost stdout 非 JSON 行（已忽略）：${line.slice(0, 160)}`, 'warn');
        continue;
      }
      if (!message || typeof message !== 'object') continue;
      const id = Number(message.id);
      const entry = this.#pending.get(id);
      if (!entry) {
        this.#log(`pointerhost 返回了未知/过期的 id=${String(message.id)}（op=${String(message.op ?? '')}）`, 'debug');
        continue;
      }
      this.#forget(id, entry);
      if (message.ok === false) {
        const code = (entry.timedOut && message.code === 'CANCELLED') ? 'WORKER_TIMEOUT' : String(message.code ?? 'INTERNAL_ERROR');
        const error = new PointerHostError(String(message.message ?? message.code ?? 'pointerhost 返回错误'), code);
        // Failed or cancelled gestures can already have posted messages; keep that evidence.
        error.response = message;
        entry.reject(error);
      } else {
        entry.resolve(message);
      }
    }
    if (this.#stdoutBuf.length > 1024 * 1024) {
      this.#log('pointerhost stdout 单行超过 1 MiB，已丢弃缓冲', 'warn');
      this.#stdoutBuf = '';
    }
  }

  #onStderr(child, chunk) {
    if (child !== this.#child) return;
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
    this.#stderrTail = (this.#stderrTail + text).slice(-STDERR_TAIL_CHARS);
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line !== '') this.#log(`pointerhost stderr: ${line.slice(0, 400)}`, 'warn');
    }
  }

  #forget(id, entry) {
    this.#pending.delete(id);
    clearTimeout(entry.timer);
    clearTimeout(entry.recoveryTimer);
    entry.signal?.removeEventListener('abort', entry.onAbort);
  }

  #rejectAll(error) {
    for (const [id, entry] of this.#pending) {
      this.#forget(id, entry);
      entry.reject(error);
    }
  }

  #onExit(child, info = {}) {
    if (child !== this.#child) return;
    const wasStopping = this.#stopping;
    const unexpectedReadyExit = !wasStopping && this.#ready !== null;
    const detail = info.error
      ? String(info.error?.message ?? info.error)
      : [info.code !== undefined && info.code !== null ? `code=${info.code}` : '', info.signal ? `signal=${info.signal}` : ''].filter(Boolean).join(' ');
    const tail = this.#stderrTail.trim();
    this.#primeNext = unexpectedReadyExit;
    this.#alive = false;
    this.#child = null;
    this.#pid = null;
    this.#ready = null;
    this.#stdoutBuf = '';
    this.#rejectAll(new PointerHostError(`pointerhost 已退出${detail ? `（${detail}）` : ''}`, 'WORKER_DEAD'));
    this.#scopedCancellation = false;
    this.#hoverDwell = false;
    this.#parallelBatch = false;
    this.#dragModifiers = false;
    this.#batchScroll = false;
    this.#independentHold = false;
    try { this.#onLost?.({ unexpectedReadyExit }); } catch { /* callback must not interrupt cleanup */ }
    try { this.#exitResolve?.(); } catch { /* waiter already gone */ }
    this.#exitResolve = null;
    this.#exitPromise = null;
    if (wasStopping) {
      this.#log(`pointerhost 已停止${detail ? `（${detail}）` : ''}`, 'debug');
    } else {
      this.#log(`pointerhost 意外退出${detail ? `（${detail}）` : ''}${tail ? `；stderr: ${tail.slice(-400)}` : ''}`, 'warn');
    }
  }

  #killChild(child) {
    if (!child) return;
    if (child !== this.#child) return;
    let killed = false;
    try { killed = child.kill() !== false; } catch { killed = false; }
    if (!killed) {
      // Already gone or unkillable: settle local state shortly so pending callers do not hang.
      const timer = setTimeout(() => {
        if (this.#child === child) this.#onExit(child, { signal: 'killed' });
      }, 300);
      timer.unref?.();
    }
  }

  #recoverRequest(child, id, entry) {
    const exitIfUnresponsive = async () => {
      if (this.#pending.get(id) !== entry || this.#child !== child || this.#stopping) return;
      try {
        await this.#send(++this.#nextId, 'ping', {}, 1000, { control: true });
      } catch {
        if (this.#pending.get(id) !== entry || this.#child !== child || this.#stopping) return;
        this.#forget(id, entry);
        entry.reject(new PointerHostError('pointerhost 响应超时，健康检查无响应，正在清理助手', 'WORKER_DEAD'));
        if (!this.#recovering) {
          const recovery = this.stop();
          this.#recovering = recovery;
          void recovery.finally(() => { if (this.#recovering === recovery) this.#recovering = null; });
        }
        return;
      }
      if (this.#pending.get(id) !== entry) return;
      this.#forget(id, entry);
      entry.reject(new PointerHostError('助手仍在运行，但该请求的结束或鼠标抬起未确认；请重新观察目标窗口', 'WORKER_UNCERTAIN'));
    };
    entry.recoveryTimer = setTimeout(() => { void exitIfUnresponsive(); }, 1800);
    if (entry.gesture) {
      // Preserve original request until the helper has processed cancellation and attempted release.
      void this.#send(++this.#nextId, 'pointer.cancel', { requestId: id }, 1300, { control: true }).catch(() => {});
    }
  }

  #send(id, op, payload, timeoutMs, { signal, gesture = false, local = false, control = false } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.#child;
      if (!child || !this.#alive) {
        reject(new PointerHostError('pointerhost 未运行', 'WORKER_DEAD'));
        return;
      }
      if (signal?.aborted) {
        reject(new PointerHostError('鼠标操作在发送前已取消', 'CANCELLED'));
        return;
      }
      const entry = { resolve, reject, signal, gesture, timedOut: false, recoveryTimer: null, onAbort: null };
      const beginRecovery = () => {
        if (this.#pending.get(id) === entry && !entry.recoveryTimer) this.#recoverRequest(child, id, entry);
      };
      entry.onAbort = beginRecovery;
      entry.timer = setTimeout(() => {
        if (this.#pending.get(id) !== entry) return;
        entry.timedOut = true;
        if (!control) this.#log('pointerhost 请求超时：' + op + '（' + timeoutMs + 'ms）', 'warn');
        if (gesture || local) { beginRecovery(); return; }
        this.#forget(id, entry);
        reject(new PointerHostError('pointerhost 响应超时：' + op + '（' + timeoutMs + 'ms）', 'WORKER_TIMEOUT'));
        if (!control) this.#killChild(child);
      }, timeoutMs);
      this.#pending.set(id, entry);
      const fail = (error) => {
        if (this.#pending.get(id) !== entry) return;
        this.#forget(id, entry);
        reject(new PointerHostError('写入 pointerhost stdin 失败：' + (error?.message ?? error), 'WORKER_DEAD'));
        if (!control && !this.#recovering) {
          const recovery = this.stop();
          this.#recovering = recovery;
          void recovery.finally(() => { if (this.#recovering === recovery) this.#recovering = null; });
        }
      };
      try {
        const message = JSON.stringify({ ...payload, id, op }) + '\n';
        child.stdin.write(message, 'utf8', (error) => { if (error) fail(error); });
        if (gesture && this.#pending.get(id) === entry) {
          signal?.addEventListener('abort', beginRecovery, { once: true });
          if (signal?.aborted) beginRecovery();
        }
      } catch (error) { fail(error); }
    });
  }

  async #start(warmOverlay) {
    // Drop any half-dead previous instance before spawning a new one.
    const previous = this.#child;
    if (previous) this.#killChild(previous);

    const child = this.#spawnChild(warmOverlay);
    this.#primeNext = false;
    this.#child = child;
    this.#alive = true;
    this.#pid = Number(child.pid) || null;
    this.#ready = null;
    this.#stdoutBuf = '';
    this.#stderrTail = '';
    this.#exitPromise = new Promise((resolve) => { this.#exitResolve = resolve; });
    if (typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
    if (typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onStdout(child, chunk));
    child.stderr.on('data', (chunk) => this.#onStderr(child, chunk));
    child.on('error', (error) => this.#onExit(child, { error }));
    child.on('exit', (code, signal) => this.#onExit(child, { code, signal }));

    const id = ++this.#nextId;
    try {
      const response = await this.#send(id, 'hello', { protocol: 1, ...(warmOverlay ? { warmOverlay: true } : {}) }, this.#timeoutMs);
      if (Number(response?.protocol) !== 1) {
        throw new PointerHostError(`pointerhost 协议版本不匹配（期望 1，收到 ${String(response?.protocol)}）`, 'PROTOCOL_MISMATCH');
      }
      if (this.#child !== child || !this.#alive) {
        throw new PointerHostError('pointerhost 在握手期间退出', 'WORKER_DEAD');
      }
      this.#scopedCancellation = response.scopedCancellation === true;
      this.#hoverDwell = response.hoverDwell === true;
      this.#parallelBatch = response.parallelBatch === true;
      this.#dragModifiers = response.dragModifiers === true;
      this.#batchScroll = response.batchScroll === true;
      this.#independentHold = response.independentHold === true;
      this.#pid = Number(response.pid) || this.#pid;
      this.#ready = { pid: this.#pid };
      this.#log(`pointerhost 就绪（pid=${String(this.#pid ?? '?')}）`, 'debug');
      return this.#pid;
    } catch (error) {
      if (this.#child === child) this.#killChild(child);
      throw error instanceof PointerHostError
        ? error
        : new PointerHostError(String(error?.message ?? error), error?.code ?? 'WORKER_DEAD');
    }
  }

  /**
   * Spawn the helper if needed and perform the `hello` handshake. Concurrent callers share one
   * start attempt; after a failure the next call tries again. Resolves with the helper pid.
   */
  async ensureReady({ warmOverlay = false } = {}) {
    if (this.#recovering) await this.#recovering;
    if (this.#stopping) throw new PointerHostError('pointerhost 正在关闭', 'WORKER_DEAD');
    if (this.#ready && this.#alive && this.#child) return this.#ready.pid;
    if (this.#starting) return this.#starting;
    const start = this.#start(warmOverlay);
    this.#starting = start;
    try {
      return await start;
    } finally {
      if (this.#starting === start) this.#starting = null;
    }
  }

  /**
   * Send one request to an already-ready helper. `ok:false` responses reject with a
   * PointerHostError carrying the protocol code. Gesture cancellation must be scoped; a dead
   * helper rejects WORKER_DEAD. Call `ensureReady()` first.
   */
  async request(op, payload = {}, { timeoutMs, signal, cleanupOnly = false } = {}) {
    if (!this.#alive || !this.#ready || !this.#child || this.#stopping) {
      throw new PointerHostError('pointerhost 未启动或未就绪；请先 ensureReady()', 'WORKER_DEAD');
    }
    const id = ++this.#nextId;
    const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : this.#timeoutMs;
    const name = String(op);
    const gesture = /^pointer[.](?:move|click|drag|scroll)$/.test(name);
    if (gesture && !this.#scopedCancellation) throw new PointerHostError('当前 pointerhost 不支持单项取消', 'PROTOCOL_MISMATCH');
    const control = name === 'pointer.close' && cleanupOnly === true;
    const local = !control && (/^(?:overlay[.]|pointer[.])/.test(name) || name === 'clearAll');
    return this.#send(id, name, payload && typeof payload === 'object' ? payload : {}, ms, { signal, gesture, local, control });
  }

  async #waitForExit(child, ms) {
    if (this.#child !== child) return true;
    const exit = this.#exitPromise;
    if (!exit) {
      const deadline = Date.now() + ms;
      while (this.#child === child && Date.now() < deadline) {
        await new Promise((resolve) => { setTimeout(resolve, 15); });
      }
      return this.#child !== child;
    }
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); timer.unref?.(); });
    try {
      return await Promise.race([exit.then(() => true), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Send `shutdown`, close stdin, wait briefly for exit, then kill; rejects pending requests. */
  async stop() {
    if (this.#stopping) { await this.#exitPromise; return; }
    const child = this.#child;
    if (!child) {
      this.#ready = null;
      this.#alive = false;
      this.#rejectAll(new PointerHostError('pointerhost 已停止', 'WORKER_DEAD'));
      return;
    }
    this.#stopping = true;
    try {
      if (this.#alive) {
        try {
          child.stdin.write(`${JSON.stringify({ id: ++this.#nextId, op: 'shutdown' })}\n`, 'utf8');
        } catch { /* stdin may already be closed */ }
      }
      try { child.stdin.end?.(); } catch { /* already ended */ }
      const exited = await this.#waitForExit(child, 2400);
      if (!exited && this.#child === child) {
        try { child.kill(); } catch { /* may already be gone */ }
        const killed = await this.#waitForExit(child, 700);
        if (!killed && this.#child === child) this.#onExit(child, { signal: 'killed' });
      }
    } finally {
      this.#stopping = false;
      if (this.#child === child && !this.#alive) this.#onExit(child, { signal: 'stopped' });
      this.#ready = null;
      this.#rejectAll(new PointerHostError('pointerhost 已停止', 'WORKER_DEAD'));
    }
  }
}
