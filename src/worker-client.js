import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('../worker/uia-worker.ps1', import.meta.url));
const POWERSHELL = 'powershell.exe';
const NOISE_LIMIT = 32;

export class WorkerDeadError extends Error {
  constructor(detail) {
    super(`uia worker is not running (${detail})`);
    this.name = 'WorkerDeadError';
    this.code = 'worker_dead';
  }
}

export class HaltedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HaltedError';
    this.code = 'halted';
  }
}

/** Read-only observation mode (DSH_NATIVE_UIA_READ_ONLY=1, the store sets it at activation): every
 *  command that could put input on the desktop is refused at the call() choke point, while the
 *  whole observation whitelist keeps working. This is the plugin-side stand-in for the isolation +
 *  least-privilege consensus of unattended evaluation harnesses (OSWorld/AndroidWorld) when no VM
 *  exists — an honest approximation ("防手滑不是防对抗"): it stops delivery, not a determined caller. */
export class ReadOnlyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReadOnlyError';
    this.code = 'read_only_mode';
  }
}

/** Every command that can put input on the desktop, so the session gates (read-only, the
 *  permission card, the kill latch) are enforced here rather than remembered per tool. The
 *  pixel/keyboard commands belong here too: they move the real cursor and type, so they must
 *  claim the activity overlay and honour the kill latch exactly like act/commit_batch do. */
const ACTION_COMMANDS = new Set([
  'act', 'commit_batch', 'launch', 'close_window',
  'pointer_click', 'pointer_drag', 'pointer_scroll', 'pointer_mouse', 'type_text', 'key', 'window_action',
  // Writing or clearing the clipboard is input on shared state: read-only mode must refuse it, and
  // it deserves the same claim/kill discipline as typing. Reading is deliberately NOT here.
  'clipboard_write', 'clipboard_clear',
  // No 'foreground', 'pointer_state', 'pointer_move' or 'text_caret' here: the worker has no such
  // commands, and an unsendable entry in the input whitelist is a policy blind spot.
]);

/**
 * Commands that mean "the model is looking at the desktop" for a live run, so they renew the
 * overlay's lease. The lease renews ONLY here and in claim(): the plugin's own heartbeat feeds the
 * renderer and is not model activity, so it must not extend the lease.
 *
 * This is a whitelist on purpose. "Not an action" is not the same as "an observation": the Esc
 * watchdog polls `escape_pressed` every 40 ms, so an else-branch would fire a beat ~25×/s. Each
 * beat re-syncs the HWND, re-positions the pill and re-renders its text while the pulse timer
 * pushes new opacity values on every tick (~30 Hz), and the two interleave into a visible flicker
 * on the ring. Internal probes are not observations and must stay silent here.
 */
const OBSERVE_COMMANDS = new Set([
  'list_windows', 'system_tree', 'snapshot', 'describe', 'capture', 'capture_screen', 'ocr', 'wait', 'prepare_batch',
  // A text search is a pure read of the tree — observation, exactly like a snapshot.
  'find_text',
  // Resolving (or waiting for) a window only reads the desktop window list.
  'resolve_window',
  // Resolves what currently sits under a point (used by the destructive-text guard before a
  // click). It reads the desktop, it does not move the cursor, so it observes like a snapshot.
  'pointer_target',
  // A clipboard read is a read of shared state, not an action: it must keep working in read-only
  // mode. The privacy gate (only after the model pressed ctrl+c itself) lives in the tool.
  'clipboard_read',
]);

export class CuaWorker {
  id = 0;
  epoch = 0;
  noiseLines = 0;
  proc = null;
  pending = new Map();
  buffer = '';
  stderrTail = '';
  inFlightActions = 0;
  stats = { started: 0, requests: 0, timeouts: 0, refused: 0, noise: 0, halted: 0, readOnlyRefused: 0 };

  constructor({ script, onEvent, logger, halt, busy, onActionStart, onObserve, readOnly, disarmed }) {
    this.scriptPath = script ?? WORKER;
    this.onEvent = onEvent ?? (() => {});
    this.log = logger ?? (() => {});
    this.halt = halt;
    this.busy = busy;
    this.onActionStart = onActionStart;
    this.onObserve = onObserve;
    // Fixed for the session's lifetime: the flag is read once from the env at activation (Store)
    // and wired in by index.js, so a plain boolean is enough — unlike halt it needs no callback.
    this.readOnly = readOnly === true;
    // The session permission gate. A callback, not a boolean, because unlike read-only this
    // decision can flip from disarmed to armed during the session (via the approval card or
    // computer_authorize); the choke point reads it at call time so arming applies immediately.
    this.disarmed = disarmed ?? (() => false);
  }

  get running() {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  start() {
    if (this.running) return;
    this.stderrTail = '';
    // A previous process may have died mid-line; keeping that fragment would prepend it to the
    // new process's first JSON frame, turn it into noise, and lose the response that unblocks the
    // first call (which then sits until its timeout).
    this.buffer = '';
    const proc = spawn(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.stats.started++;
    this.epoch++;
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.#onStdout(chunk));
    proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8000);
    });
    proc.on('exit', (code, signal) => this.#onExit(proc, `exit ${code ?? signal}`));
    proc.on('error', (error) => this.#onExit(proc, `spawn error ${error.message}`));
    this.log(`worker 已派生（powershell，第 ${this.epoch} 代）`);
    this.onEvent('worker', { epoch: this.epoch, started: true });
  }

  #onExit(proc, reason) {
    // A late exit event from a previous generation must not tear down the worker that replaced it:
    // start() can run after the old exitCode is set but before its event is delivered.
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
        this.noiseLines++;
        this.stats.noise++;
        if (this.noiseLines <= NOISE_LIMIT) this.log(`worker emitted non-JSON line: ${line.slice(0, 160)}`);
        continue;
      }
      const entry = this.pending.get(msg.id);
      if (entry === undefined) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok === true) entry.resolve(msg.result);
      else entry.reject(new WorkerCommandError(msg.error ?? 'worker error', msg.code ?? 'worker_error', msg));
    }
  }

  async call(cmd, args = {}, { timeoutMs = 30000 } = {}) {
    const isAction = ACTION_COMMANDS.has(cmd);
    // Both session gates run BEFORE the lazy spawn: refusing an action must not pay a full
    // powershell spawn just to throw the answer away. Observation is unaffected (it starts the
    // worker as before).
    if (isAction) {
      // The activation permission gate sits at the same layer as read-only mode: the refusal must
      // not consume the one-shot halt latch and must never reach busy()/onActionStart — an
      // un-armed session claims nothing, so it never lights the overlay.
      if (this.disarmed() === true) {
        this.stats.readOnlyRefused++;
        throw new ReadOnlyError('桌面控制未取得明确授权（本次会话的权限请求未被允许），投递类动作一律拒绝；观察命令照常');
      }
      // Read-only observation mode sits one layer ABOVE the halt latch: the refusal must not
      // consume the one-shot latch (that message belongs to the first action after a real stop)
      // and must never reach busy()/onActionStart — a read-only session claims nothing, so it
      // never lights the overlay (the claim-lights/observe-renews two-state invariant holds).
      if (this.readOnly === true) {
        this.stats.readOnlyRefused++;
        throw new ReadOnlyError(`当前为只读观察模式，快照/find_text/parse/ocr 可用，投递类动作一律拒绝（${cmd}）`);
      }
    }
    if (!this.running) this.start();
    const id = ++this.id;
    const line = JSON.stringify({ id, cmd, args });
    this.stats.requests++;
    if (isAction) {
      const message = typeof this.halt === 'function' ? this.halt() : null;
      if (typeof message === 'string' && message !== '') {
        this.stats.halted++;
        throw new HaltedError(message);
      }
      if (++this.inFlightActions === 1) this.busy?.(true);
      try {
        this.onActionStart?.(cmd);
      } catch {
        /* the indicator is a convenience; it may never fail the action it reports */
      }
    } else if (OBSERVE_COMMANDS.has(cmd)) {
      // The same choke point that reports input also reports observation: a read-only step
      // inside a live run must renew the overlay's lease, and this is the one place every
      // command passes through. A reader that is not already part of a run is ignored by the
      // receiver, so pure observation never lights the screen on its own. Only the whitelist
      // reaches here — internal probes (escape_pressed and friends) stay silent.
      try {
        this.onObserve?.(cmd);
      } catch {
        /* observation reporting may never fail the read it decorates */
      }
    }
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.stats.timeouts++;
        reject(new WorkerCommandError(`"${cmd}" timed out after ${timeoutMs} ms`, 'timeout', null));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, cmd });
      const proc = this.proc;
      if (proc === null || proc.stdin === null || proc.stdin.destroyed) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new WorkerDeadError('worker stdin is closed'));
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
        // A process that exited between the running check and the write throws here instead of
        // invoking the callback; without this branch the pending entry would wait for its timeout.
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new WorkerDeadError(`stdin write failed: ${error?.message ?? error}`));
      }
    });
    if (!isAction) return promise;
    try {
      return await promise;
    } finally {
      this.inFlightActions = Math.max(0, this.inFlightActions - 1);
      if (this.inFlightActions === 0) this.busy?.(false);
    }
  }

  async shutdown({ killMs = 4000 } = {}) {
    const proc = this.proc;
    if (proc === null) return;
    try {
      await this.call('shutdown', {}, { timeoutMs: 5000 });
    } catch {
      /* the exit handler below covers a worker that died instead of answering */
    }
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

export class WorkerCommandError extends Error {
  constructor(message, code, detail) {
    super(message);
    this.name = 'WorkerCommandError';
    this.code = code;
    this.detail = detail;
  }
}
