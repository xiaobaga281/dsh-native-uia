/**
 * Resident line-delimited stdio helper clients for 御屏's precompiled native Windows workers.
 *
 * This module owns the transport/queue/handshake machinery only:
 *   - `LineDaemon`: one request at a time, ready line first, idle reaping, timeout -> stop+restart;
 *   - `ScreenDaemon`: the same client for `powershell.exe -File worker/screen-capture.ps1 -Daemon`.
 *   - `PopupDaemon`: the same client for `worker/bin/popup.exe --daemon` (independent popups).
 *
 * `vision-daemon.js` composes these into `VisionDaemon` and re-exports both classes, so no caller
 * has to know the transport lives in its own module.
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineProcess } from './line-process.js';

export const SCREEN_CAPTURE_SCRIPT = fileURLToPath(new URL('../worker/screen-capture.ps1', import.meta.url));
export const POPUP_EXE = fileURLToPath(new URL('../worker/bin/popup.exe', import.meta.url));
/** Windows PowerShell executable name. Every helper spawn uses this one spelling. */
export const POWERSHELL = 'powershell.exe';
const RUNTIME_BIN_DIR = join(homedir(), '.dsh', 'native-uia', 'bin');

/** Delete versioned helper copies left behind by a locked-destination staging (best effort). */
function pruneVersionedCopies(runtimeDir, stem, keepName = '') {
  try {
    // Legacy `<stem>.<size>-<mtime>.exe` and current `<stem>.<size>-<sha12>.exe` copies — never
    // the plain `<stem>.exe`, whose name also starts with `<stem>.` and ends with `.exe`.
    const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^${escaped}\\.\\d+-[0-9a-f]+\\.exe$`, 'i');
    for (const name of readdirSync(runtimeDir)) {
      if (name !== keepName && pattern.test(name)) {
        try { unlinkSync(join(runtimeDir, name)); } catch { /* still running: keep */ }
      }
    }
  } catch { /* cleanup is optional */ }
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Copy a precompiled helper into `~/.dsh/native-uia/bin/` when its content differs so it launches
 * at normal Medium Integrity even if the plugin repo directory carries an inherited Low Mandatory
 * Level (which would otherwise cause Windows UIPI to block WGC and PrintWindow with E_ACCESSDENIED).
 * Content hashes, not size/mtime, decide freshness so same-size rebuilds and rollbacks are exact.
 */
export function resolveRuntimeExe(srcPath, runtimeDir = RUNTIME_BIN_DIR) {
  if (process.platform !== 'win32' || !existsSync(srcPath)) return srcPath;
  try {
    mkdirSync(runtimeDir, { recursive: true });
    const base = basename(srcPath);
    const stem = base.replace(/\.exe$/i, '');
    const dest = join(runtimeDir, base);
    const srcSt = statSync(srcPath);
    const srcHash = sha256File(srcPath);
    let needCopy = true;
    if (existsSync(dest)) {
      try { needCopy = sha256File(dest) !== srcHash; }
      catch { needCopy = true; }
    }
    if (needCopy) {
      const tmp = join(runtimeDir, `.${base}.${process.pid}-${randomUUID()}.tmp`);
      try {
        copyFileSync(srcPath, tmp);
        renameSync(tmp, dest);
        // The old helper has exited or been replaced: drop any versioned copies staged while it
        // was still locking `dest`, so the runtime directory does not accumulate them.
        pruneVersionedCopies(runtimeDir, stem);
        return dest;
      } catch {
        try { unlinkSync(tmp); } catch { /* temp may not exist or may be locked */ }
        // A helper of the previous generation may still be running from `dest` (Windows keeps a
        // running image locked). Stage this generation beside it under a content-addressed name
        // and launch that copy; otherwise the caller would fall back to the repo path, which can
        // sit at Low Mandatory Level and be denied WGC/UIA access by UIPI.
        const versioned = join(runtimeDir, `${stem}.${srcSt.size}-${srcHash.slice(0, 12)}.exe`);
        let staged = false;
        if (existsSync(versioned)) {
          try { staged = sha256File(versioned) === srcHash; }
          catch { staged = false; }
        }
        if (!staged) {
          const vtmp = join(runtimeDir, `.${stem}.${process.pid}-${randomUUID()}.tmp`);
          try {
            copyFileSync(srcPath, vtmp);
            renameSync(vtmp, versioned);
          } catch (error) {
            let usable = false;
            try { usable = existsSync(versioned) && sha256File(versioned) === srcHash; }
            catch { usable = false; }
            if (!usable) throw error;
          } finally {
            try { unlinkSync(vtmp); } catch { /* renamed or never created */ }
          }
        }
        // Best-effort cleanup of older versioned copies (locked ones are simply skipped).
        pruneVersionedCopies(runtimeDir, stem, basename(versioned));
        return versioned;
      }
    }
    return dest;
  } catch {
    return srcPath;
  }
}

function resolveVisionIdleMs(explicitMs) {
  if (explicitMs !== undefined) {
    const n = Number(explicitMs);
    return Number.isFinite(n) && n >= 0 ? n : 300000;
  }
  const raw = Number(process.env.DSH_NATIVE_UIA_VISION_IDLE_MS ?? 300000);
  if (!Number.isFinite(raw)) return 300000;
  if (raw <= 0) return 0;
  return Math.max(10000, raw);
}

/**
 * Full-desktop capture is not a hot path (a handful of calls per session), so its resident
 * helper is reaped much sooner than the WGC/OCR daemons: one minute after the last screenshot it
 * exits instead of idling as a ~80 MB `powershell.exe` with WinForms loaded.
 * An explicit `DSH_NATIVE_UIA_VISION_IDLE_MS` still overrides both defaults.
 */
function resolveScreenIdleMs(explicitMs) {
  if (explicitMs !== undefined) return resolveVisionIdleMs(explicitMs);
  if (process.env.DSH_NATIVE_UIA_VISION_IDLE_MS !== undefined) return resolveVisionIdleMs();
  return 60000;
}

/**
 * Tiny line-delimited stdio daemon client for our precompiled native Windows vision helpers:
 *   - `wgc.exe --daemon`: Windows.Graphics.Capture background window capture (no focus theft)
 *   - `ocr.exe --daemon`: WinRT Media.Ocr memory-direct recognition & Set-of-Mark box drawing
 *   - `worker/screen-capture.ps1 -Daemon` (via `ScreenDaemon`): resident full-desktop capture
 */
export class LineDaemon {
  constructor(exePath, args, label, encode, { idleTimeoutMs, spawnImpl, command = null, stage = true } = {}) {
    this.exePath = exePath;
    this.args = args;
    this.label = label;
    this.encode = encode;
    // `command`/`stage` keep this client usable for a non-.exe helper: the resident screen
    // capture helper spawns `powershell.exe -File worker/screen-capture.ps1 -Daemon`, which must
    // not be staged into the Medium-Integrity runtime bin directory.
    this.command = command ?? exePath;
    this.stage = stage !== false;
    // Pipe plumbing is shared with `CuaWorker`; the serial handshake/queue state machine below
    // (one request in flight, ready line first, idle reaping, timeout → stop + restart) stays here.
    this.transport = new LineProcess({
      spawnImpl,
      stderrLimit: 2000,
      onLine: (line) => this.#onLine(line),
      onExit: (kind, info) => this.#onExit(kind, info),
    });
    this.idleTimeoutMs = resolveVisionIdleMs(idleTimeoutMs);
    this.idleTimer = null;
    this.readyPromise = null;
    this.readyInfo = null;
    this.startupReject = null;
    this.handshake = null;
    this.queue = [];
    this.busy = false;
    // Non-fatal diagnostics: consecutive ready-handshake failures let a caller stop trying a
    // resident helper that cannot start at all and use its one-shot fallback instead.
    this.stats = { starts: 0, readies: 0, readyFailures: 0 };
  }

  get available() {
    return process.platform === 'win32' && existsSync(this.exePath);
  }

  /** Child process of the current daemon generation (`null` when stopped). */
  get proc() {
    return this.transport.proc;
  }

  /** Unconsumed stdout tail of the current generation. */
  get buf() {
    return this.transport.buffer;
  }

  get running() {
    return this.transport.running;
  }

  #disarmIdle() {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  #armIdle() {
    this.#disarmIdle();
    if (this.idleTimeoutMs <= 0 || this.busy || this.queue.length > 0 || !this.running) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.busy && this.queue.length === 0) this.stop();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  #ensureStarted() {
    this.#disarmIdle();
    if (this.transport.running) return this.readyPromise;
    if (!this.available) return Promise.reject(new Error(`${this.label} helper not found: ${this.exePath}`));
    const launchExe = this.stage ? resolveRuntimeExe(this.exePath) : this.command;
    const handshake = { settled: false, resolveReady: null, rejectReady: null, timer: null };
    this.handshake = handshake;
    this.readyPromise = new Promise((resolve, reject) => {
      handshake.resolveReady = resolve;
      handshake.rejectReady = reject;
    });
    this.startupReject = (error) => {
      if (handshake.settled) return;
      handshake.settled = true;
      // An explicit stop() (caller budget expiry, dispose, idle reap) says nothing about whether
      // the helper itself can start, so it must not count towards disabling resident mode.
      if (error?.code !== 'LINE_TIMEOUT' && error?.code !== 'LINE_STOPPED') this.stats.readyFailures += 1;
      clearTimeout(handshake.timer);
      handshake.rejectReady(error);
    };
    try {
      const child = this.transport.start(launchExe, this.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      // stdin can emit an error after invoking the write callback. Bind it to the exact child.
      child?.stdin?.on?.('error', (error) => this.#retireWriteGeneration(child, error));
    } catch (error) {
      this.handshake = null;
      this.readyPromise = null;
      this.startupReject = null;
      throw error;
    }
    this.stats.starts += 1;
    handshake.timer = setTimeout(() => {
      if (handshake.settled) return;
      const error = new Error(`${this.label} daemon ready timeout`);
      this.startupReject?.(error);
      this.startupReject = null;
      this.stop(error);
    }, 10000);
    handshake.timer.unref?.();
    return this.readyPromise;
  }

  /** The first line of a generation completes its ready handshake; later lines answer the queue. */
  #onLine(parsed) {
    const handshake = this.handshake;
    if (handshake !== null && !handshake.settled) {
      handshake.settled = true;
      this.stats.readies += 1;
      this.stats.readyFailures = 0;
      clearTimeout(handshake.timer);
      this.startupReject = null;
      this.readyInfo = parsed && typeof parsed === 'object' ? parsed : null;
      handshake.resolveReady(parsed);
      // A prewarmed generation that never receives a request would otherwise stay resident
      // forever: the idle timer is armed by the ready line as well as by a reply. A queued call
      // disarms it right away (#ensureStarted / #pump run in the microtask that follows this resolve).
      this.#armIdle();
      return;
    }
    const active = this.queue[0];
    if (active !== undefined && active.maybeSent) {
      this.queue.shift();
      clearTimeout(active.timer);
      this.busy = false;
      active.resolve(parsed);
      this.#pump();
      if (!this.busy && this.queue.length === 0) this.#armIdle();
    }
  }

  /** A dead generation rejects the startup handshake and the whole queue. */
  #onExit(kind, info) {
    this.#disarmIdle();
    this.readyInfo = null;
    const tail = typeof this.transport?.stderrTail === 'string' ? this.transport.stderrTail.trim().slice(-300) : '';
    const suffix = tail ? `; stderr: ${tail}` : '';
    this.#failAll(kind === 'error'
      ? info.error
      : new Error(`${this.label} daemon exited (${info.code ?? 'signal'})${suffix}`));
  }

  #failAll(error) {
    this.startupReject?.(error);
    this.startupReject = null;
    this.#rejectQueue(error);
  }

  #sendError(cause, entry) {
    const error = new Error(cause?.message ?? String(cause), { cause });
    return Object.assign(error, cause, {
      phase: entry?.maybeSent ? 'unknown' : 'not-dispatched',
      notSent: !entry?.maybeSent,
    });
  }

  #rejectQueue(error) {
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      clearTimeout(item.timer);
      item.reject(this.#sendError(error, item));
    }
    this.busy = false;
  }

  #retireWriteGeneration(child, cause) {
    if (!child || this.transport.proc !== child) return;
    const error = new Error(cause?.message ?? 'native helper stdin failed', { cause });
    error.code = 'LINE_WRITE_FAILED';
    // Untagged responses cannot be correlated after a possible-write failure. Retire before
    // rejecting the queue and skip the subclass QUIT write on the ambiguous transport.
    LineDaemon.prototype.stop.call(this, error);
  }

  #pump() {
    if (this.busy || this.queue.length === 0) return;
    if (!this.transport.stdinWritable) {
      const error = new Error(`${this.label} stdin closed`);
      error.code = 'LINE_STOPPED';
      this.stop(error);
      return;
    }
    this.#disarmIdle();
    const next = this.queue[0], child = this.transport.proc;
    this.busy = true;
    let encoded;
    try {
      next.beforeSend?.();
      encoded = this.encode(next.payload);
    } catch (error) {
      if (this.transport.proc !== child || this.queue[0] !== next) return;
      this.queue.shift();
      clearTimeout(next.timer);
      this.busy = false;
      next.reject(this.#sendError(error, next));
      this.#pump();
      return;
    }
    if (this.transport.proc !== child || this.queue[0] !== next) return;
    next.maybeSent = true;
    try {
      if (!this.transport.writeLine(encoded, (error) => this.#retireWriteGeneration(child, error))) {
        next.maybeSent = false; // LineProcess guarantees it did not have a writable pipe.
        this.#retireWriteGeneration(child, new Error('native helper stdin closed'));
      }
    } catch (error) {
      this.#retireWriteGeneration(child, error);
    }
  }

  async call(payload, timeoutMs = 10000, { beforeSend, existingOnly = false } = {}) {
    this.#disarmIdle();
    let child, readyInfo;
    try {
      const ready = existingOnly ? this.readyPromise : this.#ensureStarted();
      if (existingOnly && (!ready || !this.running)) throw Object.assign(new Error('no active helper generation'), { code: 'LINE_RETIRED' });
      child = this.transport.proc;
      readyInfo = await ready;
    } catch (cause) {
      throw Object.assign(new Error(cause?.message ?? this.label + ' failed to start', { cause }), {
        code: cause?.code, notSent: true, phase: existingOnly ? "not-dispatched" : "startup", startupFailure: !existingOnly,
      });
    }
    if (!child || this.transport.proc !== child) {
      throw Object.assign(new Error(`${this.label} generation retired before send`), {
        code: 'LINE_RETIRED', phase: 'not-dispatched', notSent: true,
      });
    }
    if (!this.transport.running || !this.transport.stdinWritable) {
      const error = new Error(`${this.label} daemon stopped`);
      error.code = 'LINE_STOPPED';
      error.notSent = true;
      // Retire the wedged generation before throwing, exactly like #pump() does: without this a
      // dead stdin with a still-alive child would keep `running === true` forever and every later
      // call would fail here without ever reaching the restart path.
      this.stop(error);
      throw error;
    }
    return new Promise((resolve, reject) => {
      const entry = { payload, resolve, reject, timer: null, maybeSent: false,
        beforeSend: beforeSend ? () => beforeSend(readyInfo) : undefined };
      entry.timer = setTimeout(() => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        const error = new Error(`${this.label} timeout after ${timeoutMs}ms`);
        error.code = 'LINE_TIMEOUT';
        if (entry.maybeSent) LineDaemon.prototype.stop.call(this, error);
        reject(this.#sendError(error, entry));
      }, timeoutMs);
      entry.timer.unref?.();
      this.queue.push(entry);
      this.#pump();
    });
  }

  /** Start (idempotently) and resolve with the ready line of the current generation. */
  async start() {
    return this.#ensureStarted();
  }

  stop(error) {
    this.#disarmIdle();
    const rejection = error instanceof Error ? error : new Error(`${this.label} daemon stopped`);
    if (typeof rejection.code !== 'string') rejection.code = 'LINE_STOPPED';
    // Retiring the generation first makes any late stdout/exit of that child inert.
    this.transport.stop();
    this.readyPromise = null;
    this.readyInfo = null;
    const rejectStartup = this.startupReject;
    this.startupReject = null;
    this.handshake = null;
    if (rejectStartup) rejectStartup(rejection);
    this.#rejectQueue(rejection);
    this.busy = false;
  }
}

/** `SCREEN|<base64(utf8 outPath)>|<monitor>|<maxDim>` — base64 keeps non-ASCII paths and `|` safe. */
export function encodeScreenRequest(payload) {
  const encodedPath = Buffer.from(String(payload?.outPath ?? ''), 'utf8').toString('base64');
  return `SCREEN|${encodedPath}|${payload?.monitor ?? 'all'}|${payload?.maxDim ?? 2560}`;
}

/**
 * Resident full-desktop capture helper: a single long-lived `powershell.exe -File
 * screen-capture.ps1 -Daemon` that pays the PowerShell launch + WinForms + DPI setup cost once
 * and then answers one capture per stdin line.
 *
 * A fresh `powershell.exe` costs ~250-300 ms of cold start per call; this daemon pays it once.
 * The one-shot helper remains the fallback path when the resident daemon cannot start.
 */
export class ScreenDaemon extends LineDaemon {
  constructor({ spawnImpl, scriptPath = SCREEN_CAPTURE_SCRIPT, idleTimeoutMs } = {}) {
    super(
      scriptPath,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Daemon'],
      'screen',
      encodeScreenRequest,
    { idleTimeoutMs: resolveScreenIdleMs(idleTimeoutMs), spawnImpl, command: POWERSHELL, stage: false },
    );
  }

  /** Ask the helper to leave its loop before the transport kills it, so no orphan is left. */
  stop(error) {
    if (this.running) {
      try { this.transport.writeLine('QUIT'); } catch { /* 管道可能已关闭；关闭流程不应因此中断 */ }
    }
    super.stop(error);
  }
}

/**
 * Resident helper for independent popup windows (`worker/bin/popup.exe --daemon`).
 *
 * The one-shot helper costs ~30-40 ms per call (process + CLR + GDI+ start) which dominated
 * `computer_popup` list/capture round trips; the resident form answers in ~1-3 ms. The daemon
 * keeps no per-window state between requests, so a stale handle simply fails its own request.
 * Protocol (one line per request, one JSON line per answer):
 *   LIST|<anchorHwnd>
 *   CAP_BOUND|<hwnd>|<maxDim>|<pid>|<snapshot-sha256>
 *   MOVE_BOUND|<hwnd>|<x>|<y>|<message|system>|<snapshot-sha256>
 *   CLICK_BOUND|<hwnd>|<x>|<y>|<count>|<message|system>|<snapshot-sha256>[|<button>[|<0|1>]]
 *   SCROLL_BOUND|<hwnd>|<x>|<y>|<dx>|<dy>|<message|system>|<snapshot-sha256>
 */
export class PopupDaemon extends LineDaemon {
  constructor({ spawnImpl, idleTimeoutMs, exePath = POPUP_EXE } = {}) {
    super(
      exePath,
      ['--daemon'],
      'popup',
      (p) => {
        const cmd = String(p?.cmd ?? '').toUpperCase();
        const modStr = Array.isArray(p?.modifiers) && p.modifiers.length > 0 ? p.modifiers.join('+') : '';
        if (cmd === 'INSPECT') {
          return `INSPECT|${p.hwnd}|${p.popupHwnd}`;
        }
        if (cmd === 'SCREEN') {
          const encodedPath = Buffer.from(String(p?.outPath ?? ''), 'utf8').toString('base64');
          return `SCREEN|${p.maxDim ?? 2560}|${p.monitor ?? 'primary'}|${encodedPath}`;
        }
        if (cmd === 'MOVE') {
          if (!/^[0-9a-f]{64}$/.test(p.binding)) throw new Error('Missing popup target binding');
          const fields = ['MOVE_BOUND', p.hwnd, p.x, p.y, p.system ? 'system' : 'message', p.binding];
          if (Number.isInteger(p.hoverMs) && p.hoverMs > 0) fields.push(p.hoverMs);
          return fields.join('|');
        }
        if (cmd === 'DRAG') {
          if (!/^[0-9a-f]{64}$/.test(p.binding)) throw new Error('Missing popup target binding');
          const btn = p.button === undefined || p.button === 'left' ? 'left' : String(p.button);
          if (btn !== 'left' && btn !== 'right' && btn !== 'middle') throw new Error('Invalid popup button');
          const fields = ['DRAG_BOUND', p.hwnd, p.fromX, p.fromY, p.toX, p.toY, p.durationMs ?? 300, p.system ? 'system' : 'message', p.binding];
          if (modStr) fields.push(btn, modStr);
          else if (btn !== 'left') fields.push(btn);
          return fields.join('|');
        }
        if (cmd === 'CLICK') {
          // New opcode prevents a stale resident helper from executing an unbound click.
          if (!/^[0-9a-f]{64}$/.test(p.binding)) throw new Error('Missing popup target binding');
          if (p.anchor !== undefined && !/^[1-9]\d*$/.test(p.anchor)) throw new Error('Invalid popup anchor');
          const btn = p.button === undefined || p.button === 'left' ? null : String(p.button);
          if (btn && btn !== 'right' && btn !== 'middle') throw new Error('Invalid popup button');
          if (p.anchor !== undefined && btn) throw new Error('Scoped popup click only supports left button');
          const fields = [p.hwnd, p.x, p.y, p.count ?? 1, p.system ? 'system' : 'message', p.binding];
          if (p.anchor !== undefined) fields.push(p.anchor);
          else if (modStr) fields.push(btn ?? 'left', p.waitClose === false ? '0' : '1', modStr);
          else if (p.waitClose === false) { fields.push(btn ?? 'left', '0'); }
          else if (btn) fields.push(btn);
          return (p.anchor === undefined ? 'CLICK_BOUND' : 'CLICK_SCOPED') + '|' + fields.join('|');
        }
        if (cmd === 'SCROLL') {
          if (!/^[0-9a-f]{64}$/.test(p.binding)) throw new Error('Missing popup target binding');
          const fields = ['SCROLL_BOUND', p.hwnd, p.x, p.y, p.deltaLinesX ?? 0, p.deltaLinesY ?? 0, p.system ? 'system' : 'message', p.binding];
          if (modStr) fields.push(modStr);
          return fields.join('|');
        }
        if (cmd === 'CAP') {
          if (!Number.isSafeInteger(p.pid) || p.pid <= 0 || p.pid > 0x7fffffff || !/^[0-9a-f]{64}$/.test(p.binding))
            throw new Error('Missing popup capture target binding');
          return `CAP_BOUND|${p.hwnd}|${p.maxDim ?? 1440}|${p.pid}|${p.binding}`;
        }
        return `LIST|${p?.hwnd ?? ''}`;
      },
      { idleTimeoutMs: resolveVisionIdleMs(idleTimeoutMs), spawnImpl },
    );
  }

  /** Ask the helper to leave its loop before the transport kills it, so no orphan is left. */
  stop(error) {
    if (this.running) {
      try { this.transport.writeLine('QUIT'); } catch { /* 管道可能已关闭；关闭流程不应因此中断 */ }
    }
    super.stop(error);
  }
}
