import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineDaemon, POWERSHELL, PopupDaemon, ScreenDaemon, SCREEN_CAPTURE_SCRIPT } from './line-daemon.js';
import { parseOcrLines, parseScreenCaptureStdout } from './vision-format.js';

// Composition module for the 御屏 vision stack. The transport clients live in `line-daemon.js`,
// the pure OCR/region formatting in `vision-format.js` and the sparse-UIA fallback in
// `vision-enrich.js`. `VisionDaemon` uses the transport and formatting helpers internally; the
// names other modules import from this file (VisionDaemon, ScreenDaemon, LineDaemon,
// formatOcrRows, textMatchScore, enrichSparseState) are re-exported below.

const BIN_DIR = fileURLToPath(new URL('../worker/bin/', import.meta.url));
const WGC_EXE = join(BIN_DIR, 'wgc.exe');
const OCR_EXE = join(BIN_DIR, 'ocr.exe');

function resolveCacheTtlMs(explicitMs) {
  // 3s default: the frame a successful wait publishes is only useful if the model's next tool
  // call (an LLM turn usually takes 1-3s) still finds it. Still short, and every real action
  // invalidates it; callers can pin it via DSH_NATIVE_UIA_OCR_CACHE_MS (0 disables the cache).
  const raw = explicitMs !== undefined
    ? Number(explicitMs)
    : Number(process.env.DSH_NATIVE_UIA_OCR_CACHE_MS ?? 3000);
  if (!Number.isFinite(raw)) return 3000;
  return Math.min(5000, Math.max(0, raw));
}

/**
 * Single-flight key for `captureAndOcr`. `useCache` is intentionally NOT part of the key:
 * cache hits already return before joining a flight, while `useCache:false` callers share an
 * in-flight fresh capture with identical window/parameters. The per-call timeouts ARE part of
 * the key: a flight is executed with the budgets of the caller that started it, so callers with
 * different deadlines (e.g. sparse-UIA auto OCR 4000/6000 vs. computer_find 8000/15000) must
 * never share one flight — the shorter deadline would otherwise cut the other caller off.
 */
function visionFlightKey(hwnd, maxDim, lang, upscale, captureTimeoutMs, ocrTimeoutMs) {
  const numeric = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : String(value);
  };
  return JSON.stringify([
    hwnd, numeric(maxDim), lang, numeric(upscale), numeric(captureTimeoutMs), numeric(ocrTimeoutMs),
  ]);
}

/** Each single-flight caller gets its own copy so one caller cannot mutate another's result/cache. */
function cloneVisionResult(result) {
  if (result === null || typeof result !== 'object') return result;
  try {
    if (typeof structuredClone === 'function') return structuredClone(result);
  } catch {
    // Fall through to the JSON copy for non-cloneable stub results.
  }
  return JSON.parse(JSON.stringify(result));
}

/**
 * Resident WGC + WinRT OCR / Set-of-Mark helper backing `computer_parse` and `computer_annotate`.
 * (Live window streaming is owned exclusively by `@deepseek-ai/dsh-app-cast` via GPU shared textures.)
 */
export class VisionDaemon {
  constructor({ idleTimeoutMs, cacheTtlMs, screenIdleTimeoutMs, screenSpawnImpl } = {}) {
    this.cacheTtlMs = resolveCacheTtlMs(cacheTtlMs);
    this.sparseCache = new Map();
    this.inflight = new Map();
    this.disposed = false;
    // The one-shot screen path shares the injected spawner so tests can exercise both paths
    // without starting a real PowerShell.
    this.screenSpawnImpl = typeof screenSpawnImpl === 'function' ? screenSpawnImpl : spawn;
    this.wgc = new LineDaemon(WGC_EXE, ['--daemon'], 'wgc', (p) => {
      // The optional 5th field is the hash of the frame the caller already holds. A helper that
      // understands it answers `{unchanged:true,hash}` without encoding a PNG when the pixels
      // match; an older helper ignores the extra field and returns a full capture as before.
      const base = `CAP|${p.hwnd}|${p.maxDim}|${p.timeoutMs}`;
      return p.expectedHash ? `${base}|${p.expectedHash}` : base;
    }, { idleTimeoutMs });
    this.ocr = new LineDaemon(OCR_EXE, ['--daemon'], 'ocr', (p) => {
      if (p.somOut) return `SOM|${p.lang}|${p.upscale}|${p.somOut}|${p.base64}`;
      return `${p.base64 ? 'B64' : 'FILE'}|${p.lang}|${p.upscale}|${p.base64 ?? p.path}`;
    }, { idleTimeoutMs });
    // Lazily started (first `screenCapture`), never at plugin activation: full-desktop capture
    // is rare, so no PowerShell may be spawned just because the plugin loaded.
    this.screen = new ScreenDaemon({ spawnImpl: screenSpawnImpl, idleTimeoutMs: screenIdleTimeoutMs });
    // Same reasoning as `screen`: never started at plugin activation, only by the first
    // `computer_popup` call, then reaped after the idle window.
    this.popup = new PopupDaemon({ idleTimeoutMs });
  }

  /**
   * One `computer_popup` helper request through the resident daemon, with a one-shot fallback.
   *
   * The resident helper answers in ~1-3 ms instead of ~30-40 ms of cold start per call. If it
   * cannot start (missing binary, blocked spawn) or crashes before answering, the same request is
 * replayed once through the one-shot fallback path so behaviour never regresses; a caller-side
   * timeout is *not* retried, because replaying a click would be a second click.
   */
  async popupCall(payload, { timeoutMs = 8000, oneShot } = {}) {
    if (process.platform !== 'win32') return { ok: false, error: 'popup helpers require Windows' };
    const budget = Math.max(500, Math.round(Number(timeoutMs) || 8000));
    if (!this.disposed && this.popup.available && this.popup.stats.readyFailures < 2) {
      try {
        const answer = await this.popup.call(payload, budget);
        if (answer && typeof answer === 'object') return answer;
      } catch (error) {
        if (error?.code === 'LINE_TIMEOUT') {
          return { ok: false, error: `popup helper timed out after ${budget}ms`, code: 'TIMEOUT' };
        }
        // Start failure / crash / dispose before answering: fall through to one-shot.
      }
    }
    if (typeof oneShot !== 'function') return { ok: false, error: 'popup helper unavailable' };
    return oneShot(payload);
  }

  invalidateCache(hwnd) {
    const h = Number(hwnd);
    if (Number.isFinite(h) && h > 0) {
      this.sparseCache.delete(h);
    } else {
      this.sparseCache.clear();
    }
  }

  /**
   * Publish a frame that a caller already captured and OCR'd (e.g. the frame that satisfied a
   * wait) into the short-TTL cache. Validates the entry, respects a disabled cache (TTL 0) and
   * applies the same 16-entry bound as `captureAndOcr`. The tool layer must go through this
   * method instead of writing `sparseCache` directly, so the cache's shape and bounds stay
   * owned here.
   */
  seedCache(hwnd, { lang, cap, ocr, maxDim = 1440, upscale = 2 } = {}) {
    const h = Number(hwnd);
    if (!Number.isFinite(h) || h <= 0) return false;
    if (!cap || cap.ok === false) return false;
    if (!ocr || ocr.ok === false || !Array.isArray(ocr.lines) || ocr.lines.length === 0) return false;
    if (!(this.cacheTtlMs > 0)) return false;
    const entry = {
      at: Date.now(),
      lang: String(lang || 'auto').trim() || 'auto',
      maxDim,
      upscale,
      // Own copies: a later mutation by the caller must not silently rewrite the cached frame.
      cap: cloneVisionResult(cap),
      ocr: cloneVisionResult(ocr),
    };
    if (this.sparseCache.size >= 16) {
      const oldest = this.sparseCache.keys().next().value;
      if (oldest !== undefined) this.sparseCache.delete(oldest);
    }
    this.sparseCache.set(h, entry);
    return true;
  }

  status() {
    return {
      wgcAvailable: this.wgc.available,
      ocrAvailable: this.ocr.available,
      wgcRunning: this.wgc.running,
      ocrRunning: this.ocr.running,
    };
  }

  /**
   * Best-effort warm-up for the two helpers on the hot path (WGC capture + OCR).
   *
   * Starts both resident daemons in parallel and returns immediately: callers never wait for a
   * handshake and never see a failure. A missing helper, a failed ready line or a synchronous
   * throw is just a wasted warm-up. Repeated calls are harmless (`LineDaemon.start()` reuses the
   * live generation's ready promise) and `dispose()` turns this into a no-op so an unload cannot
   * respawn a child.
   */
  prewarm() {
    if (this.disposed) return;
    for (const daemon of [this.wgc, this.ocr]) {
      try {
        Promise.resolve(daemon.start()).catch(() => { /* warm-up is best-effort */ });
      } catch {
        // A synchronous start failure must not escape either (e.g. helper not found).
      }
    }
  }

  async captureWindow(hwnd, { maxDim = 960, timeoutMs = 8000, expectedHash } = {}) {
    const h = Number(hwnd);
    if (!Number.isFinite(h) || h <= 0) return { ok: false, error: 'invalid hwnd' };
    if (this.disposed) return { ok: false, error: 'vision daemon disposed' };
    const t0 = Date.now();
    const expected = typeof expectedHash === 'string' && /^[0-9a-f]{8,}$/i.test(expectedHash) ? expectedHash : undefined;
    const res = await this.wgc.call({ hwnd: h, maxDim, timeoutMs, expectedHash: expected }, timeoutMs);
    const ms = Date.now() - t0;
    // Fast path: the helper compared the native pixel hash itself and skipped PNG encode/Base64.
    // `ms` is kept so callers can see how cheap a same-frame poll was.
    if (res && res.ok === true && res.unchanged === true && !res.pngBase64) {
      return {
        ok: true,
        unchanged: true,
        hash: typeof res.hash === 'string' ? res.hash : expected,
        method: String(res.method ?? 'wgc'),
        hwnd: h,
        ms,
      };
    }
    if (!res || res.ok !== true || !res.pngBase64) {
      return { ok: false, error: res?.error ?? 'wgc capture failed', ms };
    }
    const imageWidth = Number(res.width ?? 0);
    const imageHeight = Number(res.height ?? 0);
    const width = Number(res.rect?.w ?? res.nativeWidth ?? imageWidth) || imageWidth;
    const height = Number(res.rect?.h ?? res.nativeHeight ?? imageHeight) || imageHeight;
    return {
      ok: true,
      method: String(res.method ?? 'wgc'),
      hwnd: h,
      width,
      height,
      imageWidth,
      imageHeight,
      rect: res.rect ?? null,
      pngBase64: String(res.pngBase64),
      // Native pixel hash (new helper) for the next poll's expectedHash; older helpers omit it.
      ...(typeof res.hash === 'string' && res.hash ? { hash: res.hash } : {}),
      ms,
    };
  }

  /**
   * Full desktop / multi-monitor capture through `worker/screen-capture.ps1`.
   * Unlike `captureWindow` (WGC, one window) this grabs the visible desktop composite — every
   * display for `monitor: 'all'` — so it also contains whatever windows are layered on top.
   * `outPath` is written by the helper itself; no PNG data crosses the pipe.
   *
   * The resident helper answers first (one cold start per idle window instead of one per call);
 * a helper that cannot start, crashed, or was disposed falls back to the one-shot
   * `spawn('powershell.exe', ...)` path, so behaviour never regresses.
   */
  async screenCapture({ outPath, monitor = 'all', maxDim = 2560, timeoutMs = 20000 } = {}) {
    const target = String(outPath ?? '').trim();
    if (process.platform !== 'win32') return { ok: false, error: 'screen capture requires Windows' };
    if (!target) return { ok: false, error: 'outPath is required' };
    if (!existsSync(SCREEN_CAPTURE_SCRIPT)) {
      return { ok: false, error: `screen capture helper not found: ${SCREEN_CAPTURE_SCRIPT}` };
    }
    const dim = Math.min(7680, Math.max(256, Math.round(Number(maxDim) || 2560)));
    const monitorArg = String(monitor ?? '').trim() || 'all';
    const budgetMs = Math.max(500, Math.round(Number(timeoutMs) || 20000));

    // Two consecutive ready-handshake failures mean the resident mode is unusable on this host
    // (old helper, blocked spawn); fall straight through to the one-shot path from then on.
    if (!this.disposed && this.screen.available && this.screen.stats.readyFailures < 2) {
      const t0 = Date.now();
      try {
        const payload = await this.#screenResident({ outPath: target, monitor: monitorArg, maxDim: dim }, budgetMs);
        const ms = Date.now() - t0;
        if (payload && typeof payload === 'object') {
          if (payload.ok === true) return { ...payload, method: 'screen', ms };
          return { ok: false, error: String(payload.error ?? 'screen capture failed'), ms };
        }
        // Unparsable answer: keep the capture alive via the one-shot path below.
      } catch (error) {
        const ms = Date.now() - t0;
        if (error?.code === 'LINE_TIMEOUT') {
          // The resident generation was stopped and killed; the next call starts a fresh one.
          return { ok: false, error: `screen capture timed out after ${budgetMs}ms`, ms };
        }
        // Start failure / crash / dispose before a response: fall back instead of failing.
      }
    }

    return this.#screenCaptureOnce({ target, monitorArg, dim, budgetMs });
  }

  /**
   * Send one request to the resident helper under the caller's overall budget. The cold-start
   * handshake counts against `budgetMs`, exactly like the one-shot path's spawn-to-exit timer,
   * so a small timeout cannot be stretched by a slow PowerShell start. On expiry the generation
   * is stopped (killed) and the request rejects with `LINE_TIMEOUT`.
   */
  async #screenResident(payload, budgetMs) {
    let timer = null;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        const error = new Error(`screen capture timed out after ${budgetMs}ms`);
        error.code = 'LINE_TIMEOUT';
        try { this.screen.stop(error); } catch { /* 停止失败不应阻断守护进程关闭 */ }
        resolve({ __screenBudgetExpired: true });
      }, budgetMs);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([this.screen.call(payload, budgetMs), deadline]);
      if (result?.__screenBudgetExpired) {
        const error = new Error(`screen capture timed out after ${budgetMs}ms`);
        error.code = 'LINE_TIMEOUT';
        throw error;
      }
      return result;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /** One-shot fallback: one `powershell.exe -File screen-capture.ps1` per capture. */
  async #screenCaptureOnce({ target, monitorArg, dim, budgetMs }) {
    const args = [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', SCREEN_CAPTURE_SCRIPT,
      '-Out', target,
      '-Monitor', monitorArg,
      '-MaxDim', String(dim),
    ];
    const t0 = Date.now();
    const result = await new Promise((resolve) => {
      let child;
      try {
      child = this.screenSpawnImpl(POWERSHELL, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        resolve({ ok: false, error: `failed to launch powershell: ${error?.message ?? error}` });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer = null;
      let killTimer = null;
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        if (killTimer !== null) clearTimeout(killTimer);
        timer = null;
        killTimer = null;
        try { child.stdout?.removeAllListeners('data'); } catch { /* 流可能已销毁 */ }
        try { child.stderr?.removeAllListeners('data'); } catch { /* 流可能已销毁 */ }
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      timer = setTimeout(() => {
        // Kill first, then wait for the child to actually close before resolving. Resolving on
        // the timeout itself would leave a PowerShell process (and its stdout pipe listeners)
        // alive while it may still be finishing a slow CopyFromScreen.
        timer = null;
        try { child.kill(); } catch { /* 子进程可能已退出；视为已终止 */ }
        killTimer = setTimeout(() => {
          killTimer = null;
          finish({ ok: false, error: `screen capture timed out after ${budgetMs}ms` });
        }, 1500);
        killTimer.unref?.();
      }, budgetMs);
      timer.unref?.();
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.stderr?.on('data', (chunk) => { stderr += chunk; });
      child.on('error', (error) => finish({ ok: false, error: `powershell failed: ${error?.message ?? error}` }));
      child.on('close', (code) => {
        if (timer === null && killTimer !== null) {
          // The timeout fired and the child has now exited: report the timeout, not a stale
          // success/JSON parse from a capture that already exceeded its budget.
          finish({ ok: false, error: `screen capture timed out after ${budgetMs}ms` });
          return;
        }
        const payload = parseScreenCaptureStdout(stdout);
        if (payload) {
          if (payload.ok === true) {
            finish(payload);
          } else {
            finish({ ok: false, error: String(payload.error ?? `screen capture exited (${code ?? 'signal'})`) });
          }
          return;
        }
        const stderrTail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
        finish({ ok: false, error: stderrTail || `screen capture exited (${code ?? 'signal'}) without JSON output` });
      });
    });
    const ms = Date.now() - t0;
    if (result.ok !== true) return { ok: false, error: result.error ?? 'screen capture failed', ms };
    return { ...result, method: 'screen', ms };
  }

  async ocrBase64(pngBase64, { lang = 'auto', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ base64: String(pngBase64), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  async annotateBase64(pngBase64, outPath, { lang = 'auto', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ base64: String(pngBase64), somOut: String(outPath), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  async ocrFile(imagePath, { lang = 'auto', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ path: String(imagePath), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  /**
   * Join the in-flight capture for `key`, or start it. The entry is removed in `finally`
   * (success, returned failure, or thrown error). `dispose()` cancels every entry so awaiters
 * reject instead of hanging; the cancelled run never writes to the cache.
   */
  #joinFlight(key, run) {
    const existing = this.inflight.get(key);
    if (existing) return existing.promise;
    const state = { cancelled: false };
    let cancelFlight;
    const cancelled = new Promise((_, reject) => { cancelFlight = reject; });
    // The cancellation branch may lose the race after the flight settled; never surface it.
    cancelled.catch(() => { });
    const promise = Promise.race([
      Promise.resolve().then(() => run(state)),
      cancelled,
    ]).finally(() => {
      if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
    });
    // Awaiters attach their own handlers; this only keeps an abandoned cancelled flight quiet.
    promise.catch(() => { });
    this.inflight.set(key, {
      promise,
      cancel: (error) => {
        if (state.cancelled) return;
        state.cancelled = true;
        cancelFlight(error instanceof Error ? error : new Error('vision daemon disposed'));
      },
    });
    return promise;
  }

  /**
   * Capture + OCR one window while coalescing concurrent identical requests.
   *
   * Single-flight key: `hwnd` + effective `lang` + `maxDim` + `upscale` + the two call timeouts.
   * `useCache` is NOT part of the key: a `useCache:true` call that hits the short-TTL cache
   * returns immediately (without joining a flight), while every miss — and every `useCache:false`
   * call — joins/creates the shared flight. `useCache:false` never returns a TTL hit; with
   * `revalidate:true` it can still reuse an entry whose pixels the helper has just confirmed
   * identical (`validated:true`), otherwise the flight captures fresh and publishes its frame.
   *
   * Result metadata: cache hits carry `cached:true, ageMs: Date.now() - hit.at, totalMs:0`;
   * freshly computed successes carry `cached:false, ageMs:0, totalMs:<capture+OCR wall-clock>`.
   * Every caller gets a private clone (including cache hits), so no caller can mutate another
   * caller's result or the stored cache entry. Shared failures (`ok:false` or a thrown error)
   * settle every waiter and are evicted from the in-flight table in `finally`.
   *
   * `revalidate: true` (opt-in) turns a stale cache entry into a pixel-exact, cheap check: the
   * previous frame's native pixel hash (`cap.hash`) is sent with the capture request; when the
   * helper reports the same hash, the cached OCR is still valid and is returned (`cached:true`,
   * `validated:true`) without any PNG encoding or recognition pass. When the frame changed, the
   * capture that answered the check is reused for OCR, so no round-trip is wasted.
   */
  async captureAndOcr(hwnd, options = {}) {
    const {
      maxDim = 1440,
      lang = 'auto',
      upscale = 2,
      captureTimeoutMs = 4000,
      ocrTimeoutMs = 6000,
      useCache = false,
      revalidate = false,
    } = options ?? {};
    const h = Number(hwnd);
    if (!Number.isFinite(h) || h <= 0) return { ok: false, stage: 'capture', error: 'invalid hwnd' };
    if (this.disposed) return { ok: false, stage: 'capture', error: 'vision daemon disposed' };
    const effectiveLang = String(lang || 'auto').trim() || 'auto';
    if (useCache && this.cacheTtlMs > 0) {
      const hit = this.sparseCache.get(h);
      if (hit
        && hit.lang === effectiveLang
        && hit.maxDim >= maxDim
        && hit.upscale >= upscale) {
        const ageMs = Date.now() - hit.at;
        if (ageMs <= this.cacheTtlMs) {
          return {
            ok: true,
            cap: cloneVisionResult(hit.cap),
            ocr: cloneVisionResult(hit.ocr),
            cached: true,
            ageMs,
            totalMs: 0,
          };
        }
      }
    }
    const key = `${visionFlightKey(h, maxDim, effectiveLang, upscale, captureTimeoutMs, ocrTimeoutMs)}${revalidate === true ? '|revalidate' : ''}`;
    const result = await this.#joinFlight(key, async (state) => {
      // dispose() may run between scheduling this flight and its first microtask.
      if (state.cancelled) return { ok: false, stage: 'capture', error: 'vision daemon disposed' };
      const startedAt = Date.now();
      let cap = null;
      if (revalidate === true) {
        const hit = this.sparseCache.get(h);
        if (hit
          && hit.lang === effectiveLang
          && hit.maxDim >= maxDim
          && hit.upscale >= upscale
          && hit.ocr?.ok === true
          && typeof hit.cap?.hash === 'string' && hit.cap.hash !== '') {
          cap = await this.captureWindow(h, { maxDim, timeoutMs: captureTimeoutMs, expectedHash: hit.cap.hash });
          if (state.cancelled) return { ok: false, stage: 'capture', error: 'vision daemon disposed' };
          if (cap.ok && cap.unchanged === true) {
            // The pixels are identical, but the window may have moved since the cached frame was
            // taken: `rect` stores that physical origin and would be stale, so omit it (px/rel
            // coordinates are window-relative and stay correct). The outer cloneVisionResult()
            // gives this caller its own deep copy; a shallow copy avoids cloning twice.
            const { rect: _staleRect, ...capView } = hit.cap;
            return {
              ok: true,
              cap: capView,
              ocr: hit.ocr,
              cached: true,
              validated: true,
              ageMs: Date.now() - hit.at,
              totalMs: Date.now() - startedAt,
            };
          }
        }
      }
      if (cap === null) cap = await this.captureWindow(h, { maxDim, timeoutMs: captureTimeoutMs });
      // A late capture from a disposed flight must not proceed to OCR (nor publish to the cache).
      if (state.cancelled) return { ok: false, stage: 'capture', error: 'vision daemon disposed' };
      if (!cap.ok) return { ok: false, stage: 'capture', error: cap.error, cap };
      const ocr = await this.ocrBase64(cap.pngBase64, { lang: effectiveLang, upscale, timeoutMs: ocrTimeoutMs });
      if (state.cancelled) return { ok: false, stage: 'ocr', error: 'vision daemon disposed' };
      if (!ocr.ok) return { ok: false, stage: 'ocr', error: ocr.error, cap, ocr };
      const totalMs = Date.now() - startedAt;
      if (!state.cancelled && this.cacheTtlMs > 0) {
        if (this.sparseCache.size >= 16) {
          const oldest = this.sparseCache.keys().next().value;
          if (oldest !== undefined) this.sparseCache.delete(oldest);
        }
        this.sparseCache.set(h, { at: Date.now(), lang: effectiveLang, maxDim, upscale, cap, ocr });
      }
      return { ok: true, cap, ocr, cached: false, ageMs: 0, totalMs };
    });
    return cloneVisionResult(result);
  }

  dispose() {
    this.disposed = true;
    this.sparseCache.clear();
    const flights = [...this.inflight.values()];
    this.inflight.clear();
    const error = new Error('vision daemon disposed');
    error.code = 'VISION_DAEMON_DISPOSED';
    for (const flight of flights) flight.cancel(error);
    this.wgc.stop();
    this.ocr.stop();
    // Sends QUIT and kills the generation: no powershell.exe may survive the plugin.
    this.screen.stop();
    // Same for the popup helper: QUIT, then kill.
    this.popup.stop();
  }
}

// Re-exports: every public name is available from this module (`./vision-daemon.js`), the import
// site used by src/index.js, scripts/verify.mjs, scripts/regression-guard.mjs and
// scripts/test-real-machine.mjs.
export { LineDaemon, PopupDaemon, ScreenDaemon } from './line-daemon.js';
export { formatOcrRows, textMatchScore } from './vision-format.js';
export { enrichSparseState } from './vision-enrich.js';
