import { existsSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleepAbortable } from './vision-wait.js';
import { LineDaemon, POWERSHELL, PopupDaemon, ScreenDaemon, SCREEN_CAPTURE_SCRIPT } from './line-daemon.js';
import { allowsAutomaticOcrSecondary, detectedOcrResources, OCR_RESOURCE_SAMPLE_MS,
  OCR_SECONDARY_IDLE_MS, OCR_SECONDARY_RETRY_MS, resolveOcrWorkerPolicy } from './ocr-pool-policy.js';
import { formatOcrRows, parseOcrLines, parseScreenCaptureStdout, resolveRegionBounds } from './vision-format.js';
import { sameScope, atFrameVersion } from './observation-results.js';
import { isPopupWrite } from './dispatch-classification.js';

// Composition module for the 御屏 vision stack. The transport clients live in `line-daemon.js`,
// the pure OCR/region formatting in `vision-format.js` and the sparse-UIA fallback in
// `vision-enrich.js`. `VisionDaemon` uses the transport and formatting helpers internally; the
// names other modules import from this file (VisionDaemon, ScreenDaemon, LineDaemon,
// formatOcrRows, textMatchScore, enrichSparseState) are re-exported below.

const BIN_DIR = fileURLToPath(new URL('../worker/bin/', import.meta.url));
const WGC_EXE = join(BIN_DIR, 'wgc.exe');
const OCR_EXE = join(BIN_DIR, 'ocr.exe');
const isWindowHandle = (value) => Number.isInteger(value) && value > 0 && value <= 0xffff_ffff;

/** Compute a padded crop on the encoded pixel grid, then keep the original output coordinates. */
export function computeOcrCrop(cap, region) {
  const { width, height, imageWidth, imageHeight } = cap ?? {};
  if (![width, height, imageWidth, imageHeight].every(n => Number.isInteger(n) && n > 0)) return null;
  const bounds = resolveRegionBounds(region, cap);
  if (!bounds) return null;
  const inside = { x1: Math.max(0, bounds.x1), y1: Math.max(0, bounds.y1),
    x2: Math.min(width, bounds.x2), y2: Math.min(height, bounds.y2) };
  if (inside.x2 <= inside.x1 || inside.y2 <= inside.y1) return null;
  const sx = imageWidth / width, sy = imageHeight / height;
  // A little surrounding text avoids changing line segmentation right at the requested edge.
  const pad = 32;
  const left = Math.max(0, Math.floor(inside.x1 * sx) - pad);
  const top = Math.max(0, Math.floor(inside.y1 * sy) - pad);
  const right = Math.min(imageWidth, Math.ceil(inside.x2 * sx) + pad);
  const bottom = Math.min(imageHeight, Math.ceil(inside.y2 * sy) + pad);
  if ((right - left) * (bottom - top) > imageWidth * imageHeight * 0.65) return null;
  return [left, top, right - left, bottom - top];
}

/** Exact requested region on the encoded pixel grid; unlike OCR crop there is no text padding. */
function computeRegionHashCrop(cap, region) {
  const { width, height, imageWidth, imageHeight } = cap ?? {};
  if (![width, height, imageWidth, imageHeight].every(n => Number.isInteger(n) && n > 0)) return null;
  const bounds = resolveRegionBounds(region, cap);
  if (!bounds) return null;
  const inside = { x1: Math.max(0, bounds.x1), y1: Math.max(0, bounds.y1),
    x2: Math.min(width, bounds.x2), y2: Math.min(height, bounds.y2) };
  if (inside.x2 <= inside.x1 || inside.y2 <= inside.y1) return null;
  const sx = imageWidth / width, sy = imageHeight / height;
  const left = Math.max(0, Math.floor(inside.x1 * sx));
  const top = Math.max(0, Math.floor(inside.y1 * sy));
  const right = Math.min(imageWidth, Math.ceil(inside.x2 * sx));
  const bottom = Math.min(imageHeight, Math.ceil(inside.y2 * sy));
  if (right <= left || bottom <= top) return null;
  return [left, top, right - left, bottom - top];
}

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

const SCREEN_CANCELLED = Symbol('screenCaptureCancelled');

/** Let a caller's abort win immediately; the underlying capture promise keeps a handler so a
 * late reply never becomes an unhandled rejection and its unique output file can be removed. */
function raceScreen(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(SCREEN_CANCELLED);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(resolve, SCREEN_CANCELLED);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => finish(resolve, value), error => finish(reject, error));
  });
}

function removeLateScreenFile(target, late) {
  if (late?.ok === true) {
    try { unlinkSync(target); } catch { /* the helper already removed it or never wrote it */ }
  }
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

function entrySatisfiesDims(entry, maxDim, upscale, allowUnscaled = false) {
  if (entry.upscale < upscale) return false;
  if (entry.maxDim >= maxDim) return true;
  if (!allowUnscaled) return false;
  const cap = entry.cap;
  const w = cap?.width, h = cap?.height, iw = cap?.imageWidth, ih = cap?.imageHeight;
  return [w, h, iw, ih].every((n) => Number.isInteger(n) && n > 0)
    && iw >= w && ih >= h
    && Math.max(w, h) < entry.maxDim;
}

/**
 * Copy plain objects/arrays while reusing immutable primitive/string references so multi-MB
 * `pngBase64` strings are never byte-copied by `structuredClone`.
 */
function cloneVisionResult(result) {
  if (result === null || typeof result !== 'object') return result;
  if (Array.isArray(result)) return result.map(cloneVisionResult);
  const out = {};
  for (const key of Object.keys(result)) out[key] = cloneVisionResult(result[key]);
  return out;
}

function stripCapImage(cap) {
  if (!cap || typeof cap !== 'object') return cap;
  const { pngBase64: _img, shm: _shm, ...meta } = cap;
  return cloneVisionResult(meta);
}

const SCOPED_FRAME_MAX_BYTES = 32 * 1024 * 1024;
const SCOPED_FRAME_MAX_STALE_MS = 30000;

function scopedEntryBytes(cap) {
  return typeof cap?.pngBase64 === 'string' ? cap.pngBase64.length : 1024;
}

function isShmFallbackError(err) {
  const s = String(err ?? '');
  return s.includes('shm_open_failed') || s.includes('unknown mode');
}

/**
 * Resident WGC + WinRT OCR / Set-of-Mark helper backing `computer_parse` and `computer_annotate`.
 * (Live window streaming is owned exclusively by `@deepseek-ai/dsh-app-cast` via GPU shared textures.)
 */
export class VisionDaemon {
  constructor({ idleTimeoutMs, cacheTtlMs, screenIdleTimeoutMs, screenSpawnImpl, ocrConcurrency, ocrResources = detectedOcrResources, ocrWorkerFactory, metrics } = {}) {
    this.metrics = metrics;
    this.cacheTtlMs = resolveCacheTtlMs(cacheTtlMs);
    this.sparseCache = new Map();
    // Scope-owned frame cache: keyed by the host-issued observation binding (a Symbol), never by
    // HWND alone. A hit additionally requires sameScope() against the stored scope, so another
    // agent/consent/provider generation can never borrow a frame across grants.
    this.scopedFrames = new Map();
    this.scopedFrameBytes = 0;
    // binding -> Set of in-flight scoped captures. One binding may legitimately have
    // concurrent flights with different timeout budgets or PNG requirements.
    this.scopedInflight = new Map();
    this.inflight = new Map();
    this.frameVersions = new Map();
    this.globalFrameVersion = 0;
    this.mutationVersion = 0;
    this.disposed = false;
    // The one-shot screen path shares the injected spawner so tests can exercise both paths
    // without starting a real PowerShell.
    this.screenSpawnImpl = typeof screenSpawnImpl === 'function' ? screenSpawnImpl : spawn;
    this.freshCaptureLeases = new Set();
    this.wgc = new LineDaemon(WGC_EXE, ['--daemon'], 'wgc', (p) => {
      // The optional 5th field is the hash of the frame the caller already holds. A helper that
      // understands it answers `{unchanged:true,hash}` without encoding a PNG when the pixels
      // match; an older helper ignores the extra field and returns a full capture as before.
      if (p.dropLease) return 'CAPV2DROP|' + p.dropLease;
      if (p.releaseShm) return 'SHMREL|' + p.releaseShm;
      if (p.roiHash) {
        const base = `CAPROIH|${p.hwnd}|${p.maxDim}|${p.timeoutMs}|${p.roiHash.join(',')}`;
        return p.expectedHash ? `${base}|${p.expectedHash}` : base;
      }
      if (p.lease) {
        const fields = [p.tryCapture ? 'CAPV2TRY' : 'CAPV2', p.hwnd, p.maxDim, p.timeoutMs, p.mode, p.lease.id, p.pathBase64,
          p.lease.sessionGeneration ?? '', p.lease.sequence ?? '', p.expectedHash ?? ''];
        if (p.tryCapture) fields.push(p.attemptId, p.resumeGeneration ?? '');
        return fields.join('|');
      }
      const cmd = p.preferRaw ? 'CAPRAW' : 'CAP';
      const base = `${cmd}|${p.hwnd}|${p.maxDim}|${p.timeoutMs}`;
      return p.expectedHash ? `${base}|${p.expectedHash}` : base;
    }, { idleTimeoutMs });
    this.ocrPolicy = resolveOcrWorkerPolicy({ ocrConcurrency, envWorkers: process.env.DSH_NATIVE_UIA_OCR_WORKERS });
    this.ocrWorkerLimit = this.ocrPolicy.mode === 1 ? 1 : 2;
    this.ocrReadResources = ocrResources;
    this.ocrResourceCheckUntil = 0;
    this.ocrAutoAllowsTwo = false;
    this.ocrSecondaryBlockedUntil = 0;
    this.ocrQueue = [];
    this.ocrQueueBytes = 0;
    this.ocrBusy = new Map();
    this.makeOcrWorker = ocrWorkerFactory ?? ((name) => new LineDaemon(OCR_EXE, ['--daemon'], name, (p) => {
      if (p.shm) {
        const s = p.shm;
        const tail = `${s.name}|${s.width}|${s.height}|${s.stride}|${s.bytes}`;
        if (p.somOut) {
          const base = `SHMSOM|${p.lang}|${p.upscale}|${p.somOut}|${tail}`;
          if (p.roi) return `${base}|${p.maxMarks ?? 80}|${p.roi.join(',')}`;
          if (p.maxMarks !== undefined) return `${base}|${p.maxMarks}`;
          return base;
        }
        if (p.roiHashMode) {
          return `SHMRH|${p.lang}|${p.upscale}|${p.roi.join(',')}|${p.expectedRoiHash ?? ''}|${tail}`;
        }
        return p.roi
          ? `SHMR|${p.lang}|${p.upscale}|${p.roi.join(',')}|${tail}`
          : `SHM|${p.lang}|${p.upscale}|${tail}`;
      }
      if (p.roiHashMode) return `B64RH|${p.lang}|${p.upscale}|${p.roi.join(',')}|${p.expectedRoiHash ?? ''}|${p.base64}`;
      if (p.roi && p.path) return `FILER|${p.lang}|${p.upscale}|${p.roi.join(',')}|${p.path}`;
      if (p.somOut) {
        if (p.som2 === true) {
          const roiField = Array.isArray(p.roi) && p.roi.length === 4 ? p.roi.join(',') : '-';
          return `SOM2|${p.lang}|${p.upscale}|${p.maxMarks ?? 80}|${roiField}|${p.somOut}|${p.base64}`;
        }
        return `SOM|${p.lang}|${p.upscale}|${p.somOut}|${p.base64}`;
      }
      if (p.roi) return `B64R|${p.lang}|${p.upscale}|${p.roi.join(',')}|${p.base64}`;
      return `${p.base64 ? 'B64' : 'FILE'}|${p.lang}|${p.upscale}|${p.base64 ?? p.path}`;
    }, { idleTimeoutMs: name === 'ocr-secondary' && this.ocrPolicy.mode === 'auto' &&
      idleTimeoutMs === undefined && process.env.DSH_NATIVE_UIA_VISION_IDLE_MS === undefined
      ? OCR_SECONDARY_IDLE_MS : idleTimeoutMs }));
    this.ocr = this.makeOcrWorker('ocr');
    this.ocrSecondary = null;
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
   * cannot start (missing binary, blocked spawn) observations can use the one-shot fallback.
   * A popup input whose dispatch is uncertain is never replayed; observe its effect instead.
   */
  async popupCall(payload, { timeoutMs = 8000, oneShot, beforeSend } = {}) {
    if (process.platform !== 'win32') return { ok: false, phase: 'not-dispatched', error: 'popup helpers require Windows' };
    if (this.disposed) return { ok: false, phase: 'not-dispatched', error: 'popup helper disposed' };
    const isWrite = isPopupWrite(payload?.cmd);
    const assertSend = () => {
      try { beforeSend?.(); }
      catch (error) {
        throw Object.assign(new Error(error?.message ?? 'Popup input stopped before dispatch'), {
          code: error?.code ?? 'NOT_DISPATCHED', beforeDispatch: true,
        });
      }
    };
    const unknownOutcome = () => ({ ok: false, phase: 'unknown', code: 'OUTCOME_UNKNOWN', error: '助手未确认弹窗输入结果；请重新观察，不要自动重试。' });
    const budget = Math.max(500, Math.round(Number(timeoutMs) || 8000));
    if (!this.disposed && this.popup.available && this.popup.stats.readyFailures < 2) {
      try {
        const answer = await this.popup.call(payload, budget, { beforeSend: assertSend });
        if (answer && typeof answer.ok === 'boolean') return isWrite ? { ...answer, phase: 'terminal' } : answer;
        if (isWrite) return unknownOutcome();
      } catch (error) {
        if (error?.beforeDispatch) return { ok: false, code: error.code, error: error.message, beforeDispatch: true };
        if (error?.code === 'LINE_TIMEOUT') {
          return { ok: false, phase: error.notSent === true ? 'not-dispatched' : 'unknown',
            error: `popup helper timed out after ${budget}ms`, code: 'TIMEOUT' };
        }
        if (isWrite && error?.notSent !== true) return unknownOutcome();
        if (isWrite && ['LINE_WRITE_FAILED', 'LINE_RETIRED'].includes(error?.code) && error.notSent === true) {
          return { ok: false, phase: 'not-dispatched', code: error.code, error: error.message };
        }
        // Reads and requests known not to have entered the transport may fall back.
      }
    }
    if (this.disposed || typeof oneShot !== 'function') return { ok: false, phase: 'not-dispatched', error: 'popup helper unavailable' };
    try { assertSend(); }
    catch (error) { return { ok: false, code: error.code, error: error.message, beforeDispatch: true }; }
    return oneShot(payload);
  }

  frameVersion(hwnd) {
    return this.globalFrameVersion + ':' + (this.frameVersions.get(Number(hwnd)) ?? 0);
  }

  #deleteScopedFrame(binding) {
    const entry = this.scopedFrames.get(binding);
    if (!entry) return false;
    this.scopedFrames.delete(binding);
    this.scopedFrameBytes = Math.max(0, this.scopedFrameBytes - (entry.bytes ?? 0));
    if (entry.onAbort && entry.scope?.signal) {
      try { entry.scope.signal.removeEventListener('abort', entry.onAbort); } catch { /* ignore */ }
    }
    return true;
  }

  #clearScopedFrames() {
    for (const binding of [...this.scopedFrames.keys()]) this.#deleteScopedFrame(binding);
    this.scopedFrameBytes = 0;
  }

  #pruneStaleScopedFrames(now = Date.now()) {
    for (const [binding, entry] of [...this.scopedFrames]) {
      if (now - entry.at > SCOPED_FRAME_MAX_STALE_MS || entry.scope?.signal?.aborted) {
        this.#deleteScopedFrame(binding);
      }
    }
  }

  invalidateCache(hwnd) {
    this.mutationVersion += 1;
    const h = Number(hwnd);
    if (Number.isFinite(h) && h > 0 && (this.frameVersions.has(h) || this.frameVersions.size < 128)) {
      this.frameVersions.set(h, this.mutationVersion);
      this.sparseCache.delete(h);
      for (const [binding, entry] of [...this.scopedFrames]) if (entry.hwnd === h) this.#deleteScopedFrame(binding);
      for (const [binding, entries] of this.scopedInflight) {
        for (const entry of entries) {
          if (entry.hwnd === h) { this.scopedInflight.delete(binding); break; }
        }
      }
    } else {
      // On overflow advance the global epoch before forgetting per-window revisions: an old
      // flight may still exist and must never match a reused initial version.
      this.globalFrameVersion = this.mutationVersion;
      this.frameVersions.clear();
      this.sparseCache.clear();
      this.#clearScopedFrames();
      this.scopedInflight.clear();
    }
  }

  /**
   * Publish a frame that a caller already captured and OCR'd (e.g. the frame that satisfied a
   * wait) into the short-TTL cache. Validates the entry, respects a disabled cache (TTL 0) and
   * applies the same 16-entry bound as `captureAndOcr`. The tool layer must go through this
   * method instead of writing `sparseCache` directly, so the cache's shape and bounds stay
   * owned here.
   */
  seedCache(hwnd, { lang, cap, ocr, maxDim = 1440, upscale = 2, version, replace = false } = {}) {
    const h = Number(hwnd);
    if (!Number.isFinite(h) || h <= 0) return false;
    if (!cap || cap.ok === false) return false;
    if (!ocr || ocr.ok === false || !Array.isArray(ocr.lines) || ocr.lines.length === 0) return false;
    if (this.disposed || !(this.cacheTtlMs > 0)) return false;
    if (version !== undefined && version !== this.frameVersion(h)) return false;
    if (replace) this.invalidateCache(h);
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

  /**
   * Scope-owned frame lookup. Only the exact live grant that seeded the entry may hit: the key
   * is the host-issued binding Symbol, and sameScope() also re-checks agent/provider/app/handle/
   * window/frame-version/signal identity. A stale grant or another session therefore misses
   * (never falls back to the HWND-only sparseCache).
   */
  #matchingFrame(scope, hwnd, { lang = 'auto', maxDim = 1440, upscale = 2, allowUnscaled = false } = {}) {
    if (!scope?.binding || this.disposed || !(this.cacheTtlMs > 0)) return null;
    const entry = this.scopedFrames.get(scope.binding);
    if (!entry || entry.hwnd !== Number(hwnd) || !sameScope(scope, entry.scope)) return null;
    return entry.lang === (String(lang || 'auto').trim() || 'auto') && entrySatisfiesDims(entry, maxDim, upscale, allowUnscaled) ? entry : null;
  }

  scopedFrame(scope, hwnd, options) {
    this.#pruneStaleScopedFrames();
    const entry = this.#matchingFrame(scope, hwnd, options);
    if (!entry || entry.requireRevalidate === true) return null;
    const ageMs = Date.now() - entry.at;
    if (!(ageMs >= 0) || ageMs > this.cacheTtlMs) return null;
    return { ok: true, cap: cloneVisionResult(entry.cap), ocr: cloneVisionResult(entry.ocr), cached: true, ageMs, totalMs: 0 };
  }

  /**
   * Expired scoped frame that may still be verified by its native pixel hash (revalidate).
   * Only a sameScope()-matching grant can obtain it, and only the caller's own captureWindow
   * expectedHash check decides whether the OCR is still valid.
   */
  scopedStaleFrame(scope, hwnd, options) {
    this.#pruneStaleScopedFrames();
    const entry = this.#matchingFrame(scope, hwnd, options);
    if (!entry) return null;
    if (typeof entry.cap?.hash !== 'string' || entry.cap.hash === '') return null;
    const ageMs = Date.now() - entry.at;
    if (!entry.requireRevalidate && ageMs <= this.cacheTtlMs) return null; // still fresh → scopedFrame handles it
    const current = () => !this.disposed && this.scopedFrames.get(scope.binding) === entry && sameScope(scope, entry.scope);
    return { cap: cloneVisionResult(entry.cap), ocr: cloneVisionResult(entry.ocr), ageMs, current,
      share: (settings, read) => this.#scopedFlight(Number(hwnd), scope, { ...settings, stale: entry },
        (state, signal, beforeSend, maxDim) => read({ signal, beforeSend }, maxDim, state.onCapture)),
      refresh: () => current() && this.refreshScopedFrame(scope, hwnd) };
  }

  /** Refresh a scoped entry after its native pixel hash proved the frame is unchanged. */
  refreshScopedFrame(scope, hwnd) {
    const entry = scope?.binding ? this.scopedFrames.get(scope.binding) : null;
    if (!entry || entry.hwnd !== Number(hwnd) || !sameScope(scope, entry.scope)) return false;
    delete entry.cap.rect; // Unchanged client pixels do not prove the old global position.
    entry.requireRevalidate = false;
    entry.at = Date.now();
    return true;
  }

  /**
   * Publish a just-observed frame for its own grant only. Stored under scope.binding; the entry
   * is dropped by invalidateCache(hwnd)/dispose like the shared cache, and never becomes visible
   * to a different agent, consent or provider generation.
   */
  seedScopedFrame(scope, hwnd, { lang = 'auto', cap, ocr, maxDim = 1440, upscale = 2, keepImage = true, replace = false, requireRevalidate = false } = {}) {
    const h = Number(hwnd);
    if (!scope?.binding || this.disposed || !(this.cacheTtlMs > 0)) return false;
    if (!cap || cap.ok === false || !ocr || ocr.ok === false || !Array.isArray(ocr.lines) || ocr.lines.length === 0) return false;
    if (Number(scope.window) !== h || scope.version !== this.frameVersion(h) || scope.signal?.aborted || !scope.current?.()) return false;
    this.#pruneStaleScopedFrames();
    const existing = this.scopedFrames.get(scope.binding);
    const existingHasImage = typeof existing?.cap?.pngBase64 === 'string' && existing.cap.pngBase64.length > 0;
    const storesImage = keepImage === true && typeof cap.pngBase64 === 'string' && cap.pngBase64.length > 0;
    if (!replace && existingHasImage && !storesImage && existing.hwnd === h && sameScope(existing.scope, scope)
      && Date.now() - existing.at <= this.cacheTtlMs) return false;
    if (replace) {
      if (typeof scope.grantCurrent !== 'function') return false;
      this.invalidateCache(h);
      scope = atFrameVersion(this, scope, this.frameVersion(h));
      if (!scope.current()) return false;
    }
    const storedCap = keepImage ? cloneVisionResult(cap) : stripCapImage(cap);
    const bytes = scopedEntryBytes(storedCap);
    if (bytes > SCOPED_FRAME_MAX_BYTES) return false;
    this.#deleteScopedFrame(scope.binding);
    while ((this.scopedFrames.size >= 64 || this.scopedFrameBytes + bytes > SCOPED_FRAME_MAX_BYTES) && this.scopedFrames.size > 0) {
      const oldest = this.scopedFrames.keys().next().value;
      if (oldest === undefined) break;
      this.#deleteScopedFrame(oldest);
    }
    const onAbort = () => this.#deleteScopedFrame(scope.binding);
    scope.signal?.addEventListener?.('abort', onAbort, { once: true });
    this.scopedFrames.set(scope.binding, {
      at: Date.now(), hwnd: h, scope, onAbort, bytes, requireRevalidate: requireRevalidate === true,
      lang: String(lang || 'auto').trim() || 'auto', maxDim, upscale,
      cap: storedCap, ocr: cloneVisionResult(ocr),
    });
    this.scopedFrameBytes += bytes;
    return true;
  }

  status() {
    return {
      wgcAvailable: this.wgc.available,
      ocrAvailable: this.ocr.available,
      wgcRunning: this.wgc.running,
      ocrRunning: this.ocr.running || Boolean(this.ocrSecondary?.running),
      ocrWorkers: { configured: this.ocrWorkerLimit, mode: this.ocrPolicy.mode,
        effective: this.#effectiveOcrLimit(), source: this.ocrPolicy.source,
        running: Number(Boolean(this.ocr.running)) + Number(Boolean(this.ocrSecondary?.running)),
        active: this.ocrBusy.size, queued: this.ocrQueue.length },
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

  releaseShm(shm) {
    const id = String(shm?.id ?? '').trim();
    if (!id || this.disposed || !this.wgc.running) return;
    try {
      void this.wgc.call({ releaseShm: id }, 1000, { existingOnly: true }).catch(() => {});
    } catch { /* best-effort; wgc.exe also idle-reaps shm leases after 10s */ }
  }

  async captureWindow(hwnd, { maxDim = 960, timeoutMs = 8000, expectedHash, preferRaw = false, signal, beforeSend } = {}) {
    const h = Number(hwnd);
    if (!isWindowHandle(h)) return { ok: false, error: 'invalid hwnd' };
    if (this.disposed) return { ok: false, error: 'vision daemon disposed' };
    const t0 = Date.now();
    const expected = typeof expectedHash === 'string' && /^[0-9a-f]{8,}$/i.test(expectedHash) ? expectedHash : undefined;
    const wantRaw = preferRaw === true && this.wgc.running && this.wgc.readyInfo?.capRaw === true
      && (this.ocr.running ? this.ocr.readyInfo?.shm === true : (this.ocr.available && this.ocr.stats?.readyFailures < 2));
    const verify = signal || typeof beforeSend === 'function' ? () => {
      if (signal?.aborted) throw Object.assign(new Error('窗口读取已取消。'), {code:'CANCELLED'});
      beforeSend?.();
    } : undefined;
    verify?.();
    const callWgc = (payload) => {
      const wire = this.wgc.call(payload, timeoutMs, verify ? { beforeSend: verify } : undefined);
      if (!signal) return wire;
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(Object.assign(new Error('窗口读取已取消。'), { code: 'CANCELLED' }));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      void wire.then((late) => { if (signal.aborted && late?.shm) this.releaseShm(late.shm); }, () => {});
      return Promise.race([wire, aborted]).finally(() => {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      });
    };
    let res = await callWgc({ hwnd: h, maxDim, timeoutMs, expectedHash: expected, ...(wantRaw ? { preferRaw: true } : {}) });
    if (wantRaw && res && res.ok === false && res.code === 'shm_full') {
      verify?.();
      res = await callWgc({ hwnd: h, maxDim, timeoutMs, expectedHash: expected });
    }
    try {
      verify?.(); // Discard late input after a send; never claim native capture was aborted.
    } catch (error) {
      if (res?.shm) this.releaseShm(res.shm);
      throw error;
    }

    const ms = Date.now() - t0;
    // Fast path: the helper compared the native pixel hash itself and skipped PNG encode/Base64.
    // `ms` is kept so callers can see how cheap a same-frame poll was.
    if (res && res.ok === true && res.unchanged === true && !res.pngBase64 && !res.shm) {
      return {
        ok: true,
        unchanged: true,
        hash: typeof res.hash === 'string' ? res.hash : expected,
        method: String(res.method ?? 'wgc'),
        hwnd: h,
        ms,
      };
    }
    const validShm = res && res.ok === true && res.shm
      && typeof res.shm.name === 'string' && /^Local\\yp_bgra_\d+_\d+_[0-9a-f]{16}$/.test(res.shm.name)
      && typeof res.shm.id === 'string' && /^[0-9a-f]{16}$/.test(res.shm.id)
      && Number.isInteger(res.shm.width) && res.shm.width > 0
      && Number.isInteger(res.shm.height) && res.shm.height > 0
      && Number.isInteger(res.shm.stride) && res.shm.stride >= res.shm.width * 4
      && Number.isInteger(res.shm.bytes) && res.shm.bytes === 16 + res.shm.stride * res.shm.height;
    if (!res || res.ok !== true || (!res.pngBase64 && !validShm)) {
      if (res?.shm) this.releaseShm(res.shm);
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
      ...(validShm ? { shm: res.shm } : { pngBase64: String(res.pngBase64) }),
      // Native pixel hash (new helper) for the next poll's expectedHash; older helpers omit it.
      ...(typeof res.hash === 'string' && res.hash ? { hash: res.hash } : {}),
      ms,
    };
  }

  /** Strict native freshness path. Never rewrite this request to legacy CAP or use a cached frame. */
  async captureWindowFresh(hwnd, { lease, maxDim = 960, timeoutMs = 8000, mode = 'image',
    expectedHash, beforeSend, recheck, signal, deadlineMs } = {}) {
    const h = Number(hwnd);
    const fail = (code, error, proofRejected = false) => {
      // One logical failed capture, not one counter per PENDING retry.
      if (code === 'no_fresh_frame') this.metrics?.increment?.('wgcNoFreshFrames');
      return { ok: false, code, error, fresh: false, ...(proofRejected ? { proofRejected: true } : {}) };
    };
    const hex32 = (s) => typeof s === 'string' && /^[0-9a-f]{32}$/i.test(s);
    const hex16 = (s) => typeof s === 'string' && /^[0-9a-f]{16}$/i.test(s);
    const sequence = (n) => Number.isSafeInteger(n) && n > 0;
    const prior = lease?.sessionGeneration != null || lease?.sequence != null;
    if (this.disposed || !Number.isInteger(h) || h <= 0 || h > 0xffffffff || !hex32(lease?.id)
      || typeof lease?.executablePath !== 'string' || !/^(?:[a-z]:[\\/]|\\\\)/i.test(lease.executablePath)
      || lease.executablePath.length > 32767 || /[\u0000\r\n]/.test(lease.executablePath)
      || !['hash', 'image', 'shm'].includes(mode)
      || prior && !(hex32(lease.sessionGeneration) && sequence(lease.sequence))) {
      return fail('fresh_capture_unavailable', '缺少受支持的授权窗口采帧租约。');
    }
    const leaseKey = lease.id.toLowerCase();
    if (this.freshCaptureLeases.has(leaseKey) || this.freshCaptureLeases.size >= 64) {
      return fail('capture_in_progress', '该采帧租约已有请求在途，或同时待处理的请求达到上限。');
    }
    const version = this.frameVersion(h), started = performance.now();
    const cutoff = Number.isFinite(deadlineMs) ? Math.min(deadlineMs, started + timeoutMs) : started + timeoutMs;
    let ended = false, requestInFlight = false, pendingWire = null;
    const deadlineError = () => Object.assign(new Error('native capture deadline'), {
      code: requestInFlight ? 'transport_timeout' : 'no_fresh_frame',
    });
    const assertCurrent = () => {
      if (ended || this.disposed || signal?.aborted || version !== this.frameVersion(h)) {
        throw Object.assign(new Error('采帧请求失效'), { code: 'FRAME_INVALIDATED' });
      }
      if (performance.now() >= cutoff) throw deadlineError();
      beforeSend?.();
    };
    if (!Number.isFinite(cutoff) || cutoff - started < 5) return fail('no_fresh_frame', '没有剩余的采帧时间。');
    const priorHash = prior && hex16(expectedHash) ? expectedHash.toLowerCase() : undefined;
    const requestLease = { id: leaseKey, ...(prior ? { sessionGeneration: lease.sessionGeneration.toLowerCase(), sequence: lease.sequence } : {}) };
    const requestedDim = Math.max(128, Math.min(2560, Math.round(maxDim) || 960));
    const attemptId = randomUUID().replaceAll('-', '');
    const pathBase64 = Buffer.from(lease.executablePath, 'utf8').toString('base64');
    const lifetime = new AbortController();
    const userAbort = () => lifetime.abort(Object.assign(new Error('capture cancelled'), { code: 'FRAME_INVALIDATED' }));
    const queuedStop = new Promise((_, reject) => lifetime.signal.addEventListener('abort', () => reject(lifetime.signal.reason), { once:true }));
    // A pre-send authorization callback may synchronously abort and throw before any race
    // attaches; intentionally observe the stop promise even on that early exit.
    void queuedStop.catch(() => {});
    const cutoffTimer = setTimeout(() => lifetime.abort(deadlineError()), Math.max(1, Math.ceil(cutoff - performance.now())));
    signal?.addEventListener('abort',userAbort,{once:true});
    // Active-only lease: no two callers can advance the same proved sequence.
    this.freshCaptureLeases.add(leaseKey);
    try {
      // A native command has its own watchdog. If the caller expires first, retain the
      // untagged FIFO slot until its reply drains; only an actually unresponsive child
      // retires the transport and all its leases.
      let res, resumeGeneration;
      let tryUsed = false;
      let pendingRetries = 0;
      for (;;) {
        assertCurrent();
        if (resumeGeneration !== undefined && recheck) {
          await Promise.race([queuedStop, Promise.resolve().then(() => { assertCurrent(); return recheck(); })]);
          assertCurrent();
        }
        const remaining = Math.floor(cutoff - performance.now());
        if (remaining <= 5) throw deadlineError();
        // In-flight is set only on actual send; pending/idle/queued sleep doesn't imply a
        // stalled helper. beforeSend also runs if this old operation expires while queued.
        const request = { hwnd:h, maxDim:requestedDim, timeoutMs:remaining, mode, lease:requestLease,
          expectedHash:priorHash, pathBase64, attemptId, resumeGeneration, tryCapture:false };
        const queuedAt = performance.now();
        let sentAt;
        const wire = this.wgc.call(request, Math.max(1000, remaining), {
          beforeSend: (readyInfo) => {
            assertCurrent();
            request.tryCapture = tryUsed = readyInfo?.capV2Try === true;
            if (resumeGeneration !== undefined && !request.tryCapture)
              throw Object.assign(new Error('pending native generation retired'),{code:'window_changed'});
            const left = Math.floor(cutoff - performance.now());
            const slack = Math.max(5,Math.min(25,Math.ceil(left / 8)));
            request.timeoutMs = Math.min(30000,left - slack);
            if (request.timeoutMs <= 0) throw deadlineError();
            requestInFlight = true;
            sentAt = performance.now();
            this.metrics?.elapsed?.('wgc.queue',queuedAt);
            const child = this.wgc.proc;
            if (child) {
              if (this.lastMeasuredWgcChild && this.lastMeasuredWgcChild !== child)
                this.metrics?.increment?.('wgcRestarts');
              this.lastMeasuredWgcChild = child;
            }
          },
        });
        const recordIpc = (failed) => {
          if (sentAt !== undefined) this.metrics?.elapsed?.('wgc.ipc',sentAt,failed);
        };
        // This is a wire round trip (not frame wait, GPU copy or encode). Even when the
        // caller expires before a reply, track the actual IPC retirement or completed reply.
        pendingWire = wire;
        const drained = () => {
          if (pendingWire !== wire) return;
          pendingWire = null;
          if (ended) this.freshCaptureLeases.delete(leaseKey);
        };
        // Keep the same-lease reservation until a potentially dispatched, late reply is drained.
        void wire.then(value => recordIpc(!(value?.ok === true || value?.code === 'fresh_pending')),
          () => recordIpc(true)).finally(drained).catch(() => {});
        res = await Promise.race([queuedStop, wire]);
        if (pendingWire === wire) pendingWire = null;
        requestInFlight = false;
        assertCurrent();
        if (res?.pending !== true && res?.code !== 'fresh_pending') break;
        // A PENDING receipt only grants continuity for this lease/attempt. It cannot stand
        // for a verified frame, an unchanged receipt, pixels, an OCR result or its sequence.
        if (!tryUsed || res?.ok !== false || res.fresh !== false || res.pending !== true ||
            res.code !== 'fresh_pending' || res.hwnd !== h || res.leaseId !== leaseKey ||
            res.attemptId !== attemptId || !hex32(res.attemptGeneration) ||
            (prior && res.attemptGeneration !== requestLease.sessionGeneration) ||
            (resumeGeneration !== undefined && res.attemptGeneration !== resumeGeneration) ||
            Object.keys(res).some(key => !['ok','fresh','pending','code','hwnd','leaseId','attemptId','attemptGeneration'].includes(key))) {
          return fail('no_fresh_frame', '助手没有提供有效的待取帧回执。', true);
        }
        resumeGeneration = res.attemptGeneration;
        // Yield outside the native FIFO with short progressive backoff so we catch the next vsync.
        pendingRetries += 1;
        const retryDelayMs = pendingRetries === 1 ? 8 : pendingRetries === 2 ? 12 : 16;
        await sleepAbortable(Math.min(retryDelayMs, Math.max(1, cutoff - performance.now())), lifetime.signal);
      }
      if (tryUsed && res?.ok === true && (res.attemptId !== attemptId || res.method !== 'wgc' ||
          res.sequence !== (prior ? requestLease.sequence + 1 : 1) ||
          (resumeGeneration !== undefined && res.sessionGeneration !== resumeGeneration))) {
        return fail('no_fresh_frame','助手没有提供与请求匹配的新帧凭据。', true);
      }
      if (res?.ok !== true) {
        const code = res?.code === 'bad_arg' || res?.code === 'unknown_mode' ? 'fresh_capture_unavailable'
          : typeof res?.code === 'string' ? res.code : 'no_fresh_frame';
        return fail(code, '未能确认目标窗口的实时画面。');
      }
      if (res.fresh !== true || res.hwnd !== h || res.leaseId !== requestLease.id.toLowerCase()
        || res.hashScheme !== 'wgc-bgra-mix64-v1' || !hex16(res.hash)
        || !hex32(res.sessionGeneration) || !sequence(res.sequence)
        || prior && (res.sessionGeneration !== requestLease.sessionGeneration || res.sequence <= requestLease.sequence)
        || res.unchanged === true && (!priorHash || res.hash.toLowerCase() !== priorHash
          || res.sessionGeneration !== requestLease.sessionGeneration)) {
        return fail('no_fresh_frame', '助手没有提供可验证的新帧回执。', true);
      }
      const { width: imageWidth, height: imageHeight, rect, pngBase64, shm } = res;
      if (![rect?.w, rect?.h].every((n) => Number.isInteger(n) && n > 0)
        || !Number.isInteger(rect.x) || !Number.isInteger(rect.y)) {
        if (shm) this.releaseShm(shm);
        return fail('no_fresh_frame', '助手没有提供真实窗口几何。', true);
      }
      const receipt = { ok: true, fresh: true, hwnd: h, leaseId: res.leaseId, method: 'wgc', sessionGeneration: res.sessionGeneration,
        sequence: res.sequence, hashScheme: res.hashScheme, hash: res.hash.toLowerCase(), width: rect.w, height: rect.h, rect,
        ...(res.unchanged === true ? { unchanged: true } : {}), ms: Math.round(performance.now() - started) };
      if (mode === 'hash' || res.unchanged === true) { if (shm) this.releaseShm(shm); return receipt; }
      const validShm = shm && typeof shm.name === 'string' && /^Local\\yp_bgra_\d+_\d+_[0-9a-f]{16}$/.test(shm.name)
        && typeof shm.id === 'string' && /^[0-9a-f]{16}$/.test(shm.id)
        && Number.isInteger(shm.width) && shm.width > 0 && Number.isInteger(shm.height) && shm.height > 0
        && Number.isInteger(shm.stride) && shm.stride >= shm.width * 4 && Number.isInteger(shm.bytes) && shm.bytes === 16 + shm.stride * shm.height;
      if (validShm) return { ...receipt, imageWidth: shm.width, imageHeight: shm.height, shm };
      if (shm) this.releaseShm(shm);
      if (![imageWidth, imageHeight].every((n) => Number.isInteger(n) && n > 0 && n <= requestedDim)
        || typeof pngBase64 !== 'string' || !pngBase64 || pngBase64.length > 64 * 1024 * 1024) {
        return fail('no_fresh_frame', '助手没有提供完整且可校验的实时图像。', true);
      }
      return { ...receipt, imageWidth, imageHeight, pngBase64 };
    } catch (error) {
      const code = error?.code === 'LINE_TIMEOUT' ? (error.notSent ? 'transport_timeout' : 'worker_unresponsive')
        : ['FRAME_INVALIDATED','transport_timeout','window_changed','worker_unresponsive'].includes(error?.code)
          ? error.code : 'no_fresh_frame';
      const failed = fail(code, '采帧未完成或有效性已经改变。');
      if (error?.notSent === true) failed.notSent = true;
      return failed;
    } finally {
      ended = true;
      clearTimeout(cutoffTimer);
      signal?.removeEventListener('abort',userAbort);
      if (!pendingWire) this.freshCaptureLeases.delete(leaseKey);
    }
  }

  // Dropping a finished lease is best effort and never launches a helper just for cleanup.
  async releaseFreshWindow(leaseId) {
    if (this.disposed || !/^[0-9a-f]{32}$/i.test(String(leaseId)) || !this.wgc.running) return false;
    try {
      const result = await this.wgc.call({ dropLease: leaseId.toLowerCase() }, 1000, { existingOnly: true });
      return result?.ok === true && result.dropped === true;
    } catch { return false; }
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
  async screenCapture({ outPath, monitor = 'all', maxDim = 2560, timeoutMs = 20000, signal } = {}) {
    const target = String(outPath ?? '').trim();
    if (process.platform !== 'win32') return { ok: false, error: 'screen capture requires Windows' };
    if (!target) return { ok: false, error: 'outPath is required' };
    if (signal?.aborted) return { ok: false, error: 'screen capture cancelled' };
    const dim = Math.min(7680, Math.max(256, Math.round(Number(maxDim) || 2560)));
    const monitorArg = String(monitor ?? '').trim() || 'all';
    const budgetMs = Math.max(500, Math.round(Number(timeoutMs) || 20000));

    // Fast path in production (never when a test injects screenSpawnImpl): compiled popup.exe SCREEN.
    if (this.screenSpawnImpl === spawn && !this.disposed && this.popup.available && this.popup.stats.readyFailures < 2
        && (!this.popup.running || this.popup.readyInfo?.screen === true)) {
      const t0 = Date.now();
      try {
        if (signal?.aborted) return { ok: false, error: 'screen capture cancelled' };
        const popupMon = /^\d+$/.test(monitorArg) ? String(Math.max(0, Number(monitorArg) - 1)) : monitorArg;
        const call = this.popup.call({ cmd: 'screen', outPath: target, monitor: popupMon, maxDim: dim }, budgetMs);
        const payload = await raceScreen(call, signal);
        if (payload === SCREEN_CANCELLED) {
          // The daemon stays alive for other requests; only this call's unique file is removed.
          void call.then(late => removeLateScreenFile(target, late), () => {});
          return { ok: false, error: 'screen capture cancelled' };
        }
        if (signal?.aborted) {
          removeLateScreenFile(target, payload);
          return { ok: false, error: 'screen capture cancelled' };
        }
        if (payload?.ok === true) return { ...payload, monitor: monitorArg, method: 'screen', ms: Math.max(0, Number(payload.ms) || (Date.now() - t0)) };
      } catch { /* fall back to PowerShell screen helper */ }
    }
    if (signal?.aborted) return { ok: false, error: 'screen capture cancelled' };

    if (!existsSync(SCREEN_CAPTURE_SCRIPT)) {
      return { ok: false, error: `screen capture helper not found: ${SCREEN_CAPTURE_SCRIPT}` };
    }

    // Two consecutive ready-handshake failures mean the resident mode is unusable on this host
    // (old helper, blocked spawn); fall straight through to the one-shot path from then on.
    if (!this.disposed && this.screen.available && this.screen.stats.readyFailures < 2) {
      const t0 = Date.now();
      try {
        const resident = this.#screenResident({ outPath: target, monitor: monitorArg, maxDim: dim }, budgetMs);
        const payload = await raceScreen(resident, signal);
        if (payload === SCREEN_CANCELLED) {
          void resident.then(late => removeLateScreenFile(target, late), () => {});
          return { ok: false, error: 'screen capture cancelled' };
        }
        if (signal?.aborted) {
          removeLateScreenFile(target, payload);
          return { ok: false, error: 'screen capture cancelled' };
        }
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

    if (signal?.aborted) return { ok: false, error: 'screen capture cancelled' };
    return this.#screenCaptureOnce({ target, monitorArg, dim, budgetMs, signal });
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
  async #screenCaptureOnce({ target, monitorArg, dim, budgetMs, signal }) {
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
      if (signal?.aborted) { resolve({ ok: false, error: 'screen capture cancelled' }); return; }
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
      let onAbort = null;
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        if (killTimer !== null) clearTimeout(killTimer);
        timer = null;
        killTimer = null;
        if (onAbort) signal?.removeEventListener?.('abort', onAbort);
        try { child.stdout?.removeAllListeners('data'); } catch { /* 流可能已销毁 */ }
        try { child.stderr?.removeAllListeners('data'); } catch { /* 流可能已销毁 */ }
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      onAbort = () => {
        try { child.kill(); } catch { /* already exited */ }
        finish({ ok: false, error: 'screen capture cancelled' });
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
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
      child.stdout?.on('data', (chunk) => { if (stdout.length < 1024 * 1024) stdout += chunk; });
      child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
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

  #effectiveOcrLimit(refresh = false) {
    if (this.ocrPolicy.mode === 1) return 1;
    const now = performance.now();
    if (now < this.ocrSecondaryBlockedUntil) return 1;
    if (this.ocrPolicy.mode === 2) return 2;
    if (refresh && now >= this.ocrResourceCheckUntil) {
      this.ocrAutoAllowsTwo = allowsAutomaticOcrSecondary(this.ocrReadResources);
      this.ocrResourceCheckUntil = now + OCR_RESOURCE_SAMPLE_MS;
    }
    return this.ocrAutoAllowsTwo ? 2 : 1;
  }

  #retireOcrSecondary() {
    const worker = this.ocrSecondary;
    this.ocrSecondary = null;
    this.ocrSecondaryBlockedUntil = performance.now() + OCR_SECONDARY_RETRY_MS;
    try { worker?.stop(); } catch { /* do not interrupt the primary queue */ }
  }

  #removeOcrQueueAt(index, failed = false) {
    const [task] = this.ocrQueue.splice(index, 1);
    this.ocrQueueBytes -= task.size;
    if (task.queuedAt !== undefined) this.metrics?.elapsed?.('ocr.queue', task.queuedAt, failed);
    return task;
  }

  #drainOcr() {
    if (this.disposed) return;
    while (this.ocrQueue.length > 0) {
      const next = this.ocrQueue[0];
      let worker = !this.ocrBusy.has(this.ocr) ? this.ocr : null;
      if (!worker && !next.fallbackUsed && this.#effectiveOcrLimit(true) === 2) {
        try { this.ocrSecondary ??= this.makeOcrWorker('ocr-secondary'); }
        catch (error) {
          this.#retireOcrSecondary();
          if (next.payload.somOut !== undefined) {
            this.#removeOcrQueueAt(0, true).fail(error);
            continue;
          }
          // The helper could not be constructed, so no read was sent. Reuse only the primary.
          next.fallbackUsed = true;
          return;
        }
        if (!this.ocrBusy.has(this.ocrSecondary)) worker = this.ocrSecondary;
      }
      if (!worker) return;
      const task = this.#removeOcrQueueAt(0);
      task.worker = worker;
      this.ocrBusy.set(worker, task);
      void this.#runOcr(worker, task);
    }
  }

  async #runOcr(worker, task) {
    const second = worker === this.ocrSecondary;
    try {
      // The native FIFO timeout starts after its handshake. The task-wide deadline and
      // cancellation below cover queueing, process startup and execution together.
      const call = Promise.resolve().then(async () => {
        task.beforeSend();
        // Negotiate on the assigned worker, inside the queue's deadline and abort guard.
        if (task.payload.som2 === 'auto') {
          if (worker.readyInfo == null && worker.available !== false && typeof worker.start === 'function') {
            await worker.start();
            if (task.done) return;
            task.beforeSend();
          }
          task.payload.som2 = worker.readyInfo?.som2 === true;
        }
        const response = worker.call(task.payload, Math.max(1, Math.floor(task.deadline - performance.now())),
          { beforeSend: task.beforeSend });
        this.metrics?.highWater?.('ocrWorkerCount', Number(Boolean(this.ocr.running)) + Number(Boolean(this.ocrSecondary?.running)));
        return response;
      });
      const result = await Promise.race([call, task.cancelled]);
      if (!task.done) {
        task.ensureBudget();
        task.complete(task.payload.som2 === undefined ? result : { ...result, som2: task.payload.som2 });
      }
    } catch (error) {
      if (!task.done) {
        const startupFailure = second && error?.startupFailure === true && error.notSent === true;
        if (startupFailure) this.#retireOcrSecondary();
        if (startupFailure && !task.fallbackUsed && task.payload.somOut === undefined &&
            this.ocrQueue.length < 8 && this.ocrQueueBytes + task.size <= 24 * 1024 * 1024) {
          // Redo of a proven-undispatched observation only. Keep the exact same absolute
          // deadline, abort hook, authorization gate, payload and promise on the primary.
          task.fallbackUsed = true;
          task.queuedAt = this.metrics?.now?.();
          this.ocrQueue.unshift(task);
          this.ocrQueueBytes += task.size;
          this.metrics?.highWater?.('ocrQueueHighWatermark', this.ocrQueue.length);
        } else task.fail(error);
      }
    } finally {
      task.worker = null;
      this.ocrBusy.delete(worker);
      this.#drainOcr();
    }
  }

  #queueOcr(payload, { timeoutMs, signal, deadlineMs, beforeSend } = {}) {
    const lang = String(payload.lang ?? 'auto');
    const unsafeField = (value) => value != null && (typeof value !== 'string' || /[\u0000\r\n|]/.test(value));
    if (lang.length > 64 || !/^[a-z][a-z0-9]{0,7}(?:-[a-z0-9]{1,8})*$/i.test(lang)
      || [payload.base64, payload.path, payload.somOut].some(unsafeField)
      || (payload.shm && (typeof payload.shm.name !== 'string' || !/^Local\\yp_bgra_\d+_\d+_[0-9a-f]{16}$/.test(payload.shm.name)))) {
      return Promise.reject(Object.assign(new Error('OCR 语言或输入字段格式无效。'), { code: 'OCR_INVALID_ARGUMENT' }));
    }
    payload = { ...payload, lang, upscale: Math.max(1, Math.min(3, Math.trunc(Number(payload.upscale) || 1))) };
    const timeout = () => Object.assign(new Error('OCR 任务已超时或取消。'), { code: 'OCR_QUEUE_TIMEOUT' });
    if (this.disposed) return Promise.reject(Object.assign(new Error('vision daemon disposed'), { code: 'VISION_DAEMON_DISPOSED' }));
    const now = performance.now();
    const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
    const deadline = Math.min(now + duration, Number.isFinite(deadlineMs) ? deadlineMs : Infinity);
    const ensureBudget = () => {
      if (this.disposed || signal?.aborted || performance.now() >= deadline) throw timeout();
    };
    if (signal?.aborted || deadline <= now) return Promise.reject(timeout());
    return new Promise((resolve, reject) => {
      let timer, unblock;
      const cancelled = new Promise((settle) => { unblock = settle; });
      const size = payload.shm
        ? Math.min(Number(payload.shm.bytes) || 0, 4 * 1024 * 1024)
        : 2 * (payload.base64?.length ?? 0);
      const settle = (fn, value) => {
        if (task.done) return;
        task.done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abandon);
        fn(value);
      };
      const task = {
        payload, deadline, size, ensureBudget, cancelled, queuedAt: this.metrics?.now?.(), worker: null, fallbackUsed: false, done: false,
        beforeSend() { ensureBudget(); beforeSend?.(); },
        complete: value => settle(resolve, value),
        fail: error => settle(reject, error),
        cancel: (error, stop = true) => {
          if (task.done) return;
          const index = this.ocrQueue.indexOf(task);
          if (index >= 0) this.#removeOcrQueueAt(index, true);
          task.fail(error);
          unblock();
          // Never reuse a FIFO with a possibly late untagged reply. Only this worker is retired.
          if (stop && task.worker) {
            try { task.worker.stop(error); } catch { /* local cancellation still settles */ }
          }
        },
      };
      const abandon = () => task.cancel(timeout());
      this.ocrQueue.push(task);
      this.ocrQueueBytes += size;
      timer = setTimeout(abandon, Math.min(2_147_483_647, Math.max(1, deadline - now)));
      timer.unref?.();
      signal?.addEventListener('abort', abandon, { once: true });
      this.#drainOcr();
      if (!task.worker && !task.done && (this.ocrQueue.length > 8 || this.ocrQueueBytes > 24 * 1024 * 1024)) {
        task.cancel(Object.assign(new Error('OCR 已达到排队上限，请稍后重试。'), { code: 'OCR_BUSY' }));
      }
      this.metrics?.highWater?.('ocrQueueHighWatermark', this.ocrQueue.length);
    });
  }

  async ocrBase64(pngBase64, { lang = 'auto', upscale = 2, timeoutMs = 15000, signal, deadlineMs, beforeSend } = {}) {
    const t0 = Date.now();
    const res = await this.#queueOcr({ base64: String(pngBase64), lang, upscale }, { timeoutMs, signal, deadlineMs, beforeSend });
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  /**
   * Hash one client-side region of an already captured window frame. This uses the OCR
   * helper's existing B64RH crop protocol without returning or parsing OCR rows: the native
   * helper computes the same cropped structural hash and can short-circuit unchanged polls
   * before running recognition. A zero sentinel gets the first hash; it is never trusted as
   * the equality baseline.
   */
  async hashWindowRegionFast(cap, { region, expectedHash, timeoutMs = 8000, signal, deadlineMs, beforeSend } = {}) {
    if (cap?.shm && this.ocr.running && this.ocr.readyInfo?.shmRoiHash === true) {
      const regionCrop = computeRegionHashCrop(cap, region);
      if (regionCrop) {
        const started = performance.now();
        const deadline = Math.min(Number.isFinite(deadlineMs) ? deadlineMs : Infinity, started + timeoutMs);
        const previous = typeof expectedHash === 'string' && /^[0-9a-f]{16}$/.test(expectedHash) ? expectedHash : undefined;
        try {
          const result = await this.#queueOcr({
            shm: cap.shm, lang: 'auto', upscale: 1,
            roi: regionCrop, roiHashMode: true, expectedRoiHash: previous ?? '0000000000000000',
          }, { timeoutMs, deadlineMs: deadline, signal, beforeSend });
          const applied = Array.isArray(result?.roi) && result.roi.length === 4 && result.roi.every((n, i) => n === regionCrop[i]);
          const hash = typeof result?.roiHash === 'string' && /^[0-9a-f]{16}$/.test(result.roiHash) ? result.roiHash : undefined;
          if (result?.ok === true && applied && hash) {
            return { ok: true, roiHash: hash, roi: regionCrop, ...(previous !== undefined && hash === previous ? { unchanged: true } : {}) };
          }
        } catch { /* fall through to PNG B64RH */ }
      }
    }
    return this.hashWindowRegion(cap, { region, expectedHash, timeoutMs, signal, deadlineMs, beforeSend });
  }

  async hashWindowRegion(cap, { region, expectedHash, timeoutMs = 8000, signal, deadlineMs, beforeSend } = {}) {
    const regionCrop = computeRegionHashCrop(cap, region);
    if (!regionCrop || typeof cap?.pngBase64 !== 'string' || !cap.pngBase64) {
      return { ok: false, code: 'REGION_HASH_UNAVAILABLE', error: '区域画面不可用，请重新观察窗口。' };
    }
    const started = performance.now();
    const deadline = Math.min(Number.isFinite(deadlineMs) ? deadlineMs : Infinity, started + timeoutMs);
    const previous = typeof expectedHash === 'string' && /^[0-9a-f]{16}$/.test(expectedHash)
      ? expectedHash : undefined;
    let result;
    try {
      result = await this.#queueOcr({
        base64: String(cap.pngBase64), lang: 'auto', upscale: 1,
        roi: regionCrop, roiHashMode: true, expectedRoiHash: previous ?? '0000000000000000',
      }, { timeoutMs, deadlineMs: deadline, signal, beforeSend });
    } catch (error) {
      return { ok: false, code: error?.code ?? 'REGION_HASH_FAILED', error: error?.message ?? '区域画面哈希核对未完成。' };
    }
    const applied = Array.isArray(result?.roi) && result.roi.length === 4
      && result.roi.every((n, i) => n === regionCrop[i]);
    const hash = typeof result?.roiHash === 'string' && /^[0-9a-f]{16}$/.test(result.roiHash)
      ? result.roiHash : undefined;
    if (result?.ok === true && applied && hash) {
      return { ok: true, roiHash: hash, roi: regionCrop,
        ...(previous !== undefined && hash === previous ? { unchanged: true } : {}) };
    }
    return { ok: false, code: typeof result?.code === 'string' ? result.code : 'REGION_HASH_UNAVAILABLE',
      error: typeof result?.error === 'string' ? result.error : 'OCR 助手未返回有效的区域哈希。' };
  }

  /** Window-only OCR with optional local ROI; never publishes cropped observations as whole frames. */
  async ocrWindowFrame(cap, { region, query, lang = 'auto', upscale = 2, timeoutMs = 15000,
    signal, deadlineMs, beforeSend, waitLocalOnly = false, expectedRoiHash = undefined } = {}) {
    const regionCrop = computeOcrCrop(cap, region);
    const shm = cap?.shm ?? null;
    const base64 = shm ? '' : String(cap?.pngBase64 ?? '');
    const started = performance.now();
    const deadline = Math.min(Number.isFinite(deadlineMs) ? deadlineMs : Infinity, started + timeoutMs);
    const io = { timeoutMs, deadlineMs: deadline, signal, beforeSend };
    if (!regionCrop) {
      if (!shm) return this.ocrBase64(base64, { lang, upscale, ...io });
      const res = await this.#queueOcr({ shm, lang, upscale }, io);
      return { ...parseOcrLines(res), ms: Math.round(performance.now() - started) };
    }
    const useRoiHash = !shm && expectedRoiHash !== undefined && this.ocr.running && this.ocr.readyInfo?.roiHash === true;
    const validPrevHash = typeof expectedRoiHash === 'string' && /^[0-9a-f]{16}$/.test(expectedRoiHash) ? expectedRoiHash : '';
    const result = await this.#queueOcr(
      shm ? { shm, lang, upscale, roi: regionCrop }
        : useRoiHash ? { base64, lang, upscale, roi: regionCrop, roiHashMode: true, expectedRoiHash: validPrevHash }
          : { base64, lang, upscale, roi: regionCrop },
      io,
    );
    const applied = Array.isArray(result?.roi) && result.roi.length === 4 && result.roi.every((n, i) => n === regionCrop[i]);
    const roiHash = typeof result?.roiHash === 'string' && /^[0-9a-f]{16}$/.test(result.roiHash) ? result.roiHash : undefined;
    const roiKey = regionCrop.join(',');
    if (result?.ok === true && applied && result.roiUnchanged === true && useRoiHash) {
      return { ok: true, lines: [], roiApplied: true, roiUnchanged: true, roiKey, ...(roiHash ? { roiHash } : {}),
        ms: Math.round(performance.now() - started) };
    }
    if (result?.ok === true && applied) {
      const [left, top, w, h] = regionCrop;
      const parsed = parseOcrLines(result);
      // Do not treat words touching an artificial crop edge as complete; recover with the full
      // frame only while this existing authorization/deadline still permits another read.
      const clipped = parsed.lines.some(l =>
        left > 0 && l.x <= 2 || top > 0 && l.y <= 2
        || left + w < cap.imageWidth && l.x + l.w >= w - 2
        || top + h < cap.imageHeight && l.y + l.h >= h - 2);
      const translated = parsed.lines.map(l => Number.isFinite(l.x) && Number.isFinite(l.y) && Number.isFinite(l.cx) && Number.isFinite(l.cy)
        ? { ...l, x: l.x + left, y: l.y + top, cx: l.cx + left, cy: l.cy + top }
        : l);
      const q = String(query ?? '').trim();
      if (!clipped && (!q || formatOcrRows(translated, cap, { region, query, limit: 1 }).matchedCount > 0)) {
        return { ...parsed, lines: translated, ms: Math.round(performance.now() - started), roiApplied: true,
          roiKey, ...(roiHash ? { roiHash } : {}) };
      }
      // Only positive waits opt in. A regional miss or edge-clipped line can never prove
      // absence. Its caller obtains a fresh whole-image OCR after bounded negative polls.
      if (waitLocalOnly) return { ...parsed, lines: [], roiApplied: true, roiInconclusive: true,
        roiKey, ...(!clipped && roiHash ? { roiHash } : {}), ms: Math.round(performance.now() - started) };
    } else if (result?.error && result.error !== 'unknown mode' && result.ok === false && applied) {
      return { ...parseOcrLines(result), ms: Math.round(performance.now() - started) };
    } else if (shm && result?.ok === false && isShmFallbackError(result.error)) {
      return { ...parseOcrLines(result), ms: Math.round(performance.now() - started) };
    }
    // Older helpers do not understand B64R. No automatic retry on a thrown transport ambiguity:
    // only a completed request with weak/no recognition evidence can take this full-image path.
    const full = shm
      ? parseOcrLines(await this.#queueOcr({ shm, lang, upscale }, io))
      : await this.ocrBase64(base64, { lang, upscale, ...io });
    return { ...full, ms: Math.round(performance.now() - started) };
  }

  async annotateBase64(pngBase64, outPath, { lang = 'auto', upscale = 2, maxMarks = 80, roi = null, timeoutMs = 15000, signal, beforeSend } = {}) {
    const t0 = Date.now();
    const deadlineMs = performance.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000);
    const send = (som2) => this.#queueOcr({
      base64: String(pngBase64), somOut: String(outPath), lang, upscale, maxMarks,
      ...(roi ? { roi } : {}), som2,
    }, { timeoutMs, deadlineMs, signal, beforeSend });
    let res = await send('auto');
    if (res?.som2 === true && res.ok === false && res.error === 'unknown mode') {
      res = await send(false);
    }
    const modern = res?.som2 === true;
    const roiMeta = modern && roi && Array.isArray(res?.roi) && res.roi.length === 4 ? { roi: res.roi } : {};
    return { ...parseOcrLines(res), ...roiMeta, som2: modern && res?.ok === true, ms: Date.now() - t0 };
  }

  async annotateShm(shm, outPath, { lang = 'auto', upscale = 2, maxMarks = 80, roi = null, timeoutMs = 15000, signal, beforeSend } = {}) {
    const t0 = Date.now();
    const res = await this.#queueOcr({ shm, somOut: String(outPath), lang, upscale, maxMarks, ...(roi ? { roi } : {}) }, { timeoutMs, signal, beforeSend });
    const roiMeta = Array.isArray(res?.roi) && res.roi.length === 4 ? { roi: res.roi } : {};
    return { ...parseOcrLines(res), ...roiMeta, ms: Date.now() - t0 };
  }

  async ocrFile(imagePath, { lang = 'auto', upscale = 2, timeoutMs = 15000, signal, beforeSend } = {}) {
    const t0 = Date.now();
    const res = await this.#queueOcr({ path: String(imagePath), lang, upscale }, { timeoutMs, signal, beforeSend });
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  async ocrFileRegion(imagePath, roi, { lang = 'auto', upscale = 2, timeoutMs = 15000, signal, beforeSend } = {}) {
    const t0 = Date.now();
    if (!Array.isArray(roi) || roi.length !== 4) return { ...await this.ocrFile(imagePath, { lang, upscale, timeoutMs, signal, beforeSend }), roiApplied: false };
    const res = await this.#queueOcr({ path: String(imagePath), roi, lang, upscale }, { timeoutMs, signal, beforeSend });
    if (res?.ok === false && (res.error === 'unknown mode' || /invalid OCR crop/i.test(String(res.error)))) {
      return { ...await this.ocrFile(imagePath, { lang, upscale, timeoutMs, signal, beforeSend }), roiApplied: false };
    }
    const [left, top] = roi;
    const parsed = parseOcrLines(res);
    const applied = Array.isArray(res?.roi) && res.roi.length === 4 && res.roi.every((n, i) => n === roi[i]);
    const lines = applied
      ? parsed.lines.map(l => Number.isFinite(l.x) && Number.isFinite(l.y) && Number.isFinite(l.cx) && Number.isFinite(l.cy)
        ? { ...l, x: l.x + left, y: l.y + top, cx: l.cx + left, cy: l.cy + top } : l)
      : parsed.lines;
    return { ...parsed, lines, roiApplied: applied, ms: Date.now() - t0 };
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
      region = null, query = '',
      // A visibility boundary may not borrow an HWND-only entry from another grant.
      privateRead = false, scope = null, needPng = true, allowUnscaled = false, signal, beforeSend,
    } = options ?? {};
    const scopedRead = Boolean(scope) || privateRead || Boolean(signal) || typeof beforeSend === 'function';
    const h = Number(hwnd);
    if (!isWindowHandle(h)) return { ok: false, stage: 'capture', error: 'invalid hwnd' };
    if (this.disposed) return { ok: false, stage: 'capture', error: 'vision daemon disposed' };
    const version = this.frameVersion(h);
    const interrupted = () => ({
      ok: false, stage: 'capture', code: 'FRAME_INVALIDATED',
      error: '窗口画面在识别期间失效，请重新观察当前状态',
    });
    const effectiveLang = String(lang || 'auto').trim() || 'auto';
    if (signal?.aborted) return interrupted();
    if (!scopedRead && !region && useCache && revalidate !== true && this.cacheTtlMs > 0) {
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
    const read = async (state, execSignal, execBeforeSend, maxDim) => {
      // dispose() may run between scheduling this flight and its first microtask.
      if (state.cancelled) return { ok: false, stage: 'capture', error: 'vision daemon disposed' };
      if (version !== this.frameVersion(h)) return interrupted();
      const startedAt = Date.now();
      let cap = null;
      if (!scopedRead && !region && (revalidate === true || revalidate === 'stale')) {
        const hit = this.sparseCache.get(h);
        if (hit
          && hit.lang === effectiveLang
          && hit.maxDim >= maxDim
          && hit.upscale >= upscale
          && hit.ocr?.ok === true
          && typeof hit.cap?.hash === 'string' && hit.cap.hash !== '') {
          cap = await this.captureWindow(h, { maxDim, timeoutMs: captureTimeoutMs, expectedHash: hit.cap.hash });
          if (state.cancelled) return { ok: false, stage: 'capture', error: 'vision daemon disposed' };
          if (version !== this.frameVersion(h)) return interrupted();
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
      if (cap === null) cap = await this.captureWindow(h, { maxDim, timeoutMs: captureTimeoutMs, preferRaw: needPng !== true, signal: execSignal, beforeSend: execBeforeSend });
      // A late capture from a disposed flight must not proceed to OCR (nor publish to the cache).
      if (state.cancelled) { if (cap?.shm) this.releaseShm(cap.shm); return { ok: false, stage: 'capture', error: 'vision daemon disposed' }; }
      if (execSignal?.aborted || version !== this.frameVersion(h)) { if (cap?.shm) this.releaseShm(cap.shm); return interrupted(); }
      if (!cap.ok) return { ok: false, stage: 'capture', error: cap.error, cap };
      state.onCapture?.(cap);
      let ocr;
      try {
        ocr = await this.ocrWindowFrame(cap, { region, query, lang: effectiveLang, upscale, timeoutMs: ocrTimeoutMs, signal: execSignal, beforeSend: execBeforeSend });
        if (cap.shm && !ocr.ok && isShmFallbackError(ocr.error) && !state.cancelled && !execSignal?.aborted && version === this.frameVersion(h)) {
          this.releaseShm(cap.shm);
          delete cap.shm;
          cap = await this.captureWindow(h, { maxDim, timeoutMs: captureTimeoutMs, preferRaw: false, signal: execSignal, beforeSend: execBeforeSend });
          if (state.cancelled) return { ok: false, stage: 'capture', error: 'vision daemon disposed' };
          if (execSignal?.aborted || version !== this.frameVersion(h)) return interrupted();
          if (!cap.ok) return { ok: false, stage: 'capture', error: cap.error, cap };
          state.onCapture?.(cap);
          ocr = await this.ocrWindowFrame(cap, { region, query, lang: effectiveLang, upscale, timeoutMs: ocrTimeoutMs, signal: execSignal, beforeSend: execBeforeSend });
        }
      } finally {
        if (cap?.shm) {
          this.releaseShm(cap.shm);
          delete cap.shm;
        }
      }
      if (state.cancelled) return { ok: false, stage: 'ocr', error: 'vision daemon disposed' };
      if (execSignal?.aborted || version !== this.frameVersion(h)) return interrupted();
      if (!ocr.ok) return { ok: false, stage: 'ocr', error: ocr.error, cap, ocr };
      const totalMs = Date.now() - startedAt;
      if (!state.cancelled && !scopedRead && !region && this.cacheTtlMs > 0) {
        if (this.sparseCache.size >= 16) {
          const oldest = this.sparseCache.keys().next().value;
          if (oldest !== undefined) this.sparseCache.delete(oldest);
        }
        this.sparseCache.set(h, { at: Date.now(), lang: effectiveLang, maxDim, upscale, cap, ocr });
      }
      return { ok: true, cap, ocr, cached: false, ageMs: 0, totalMs };
    };
    const canShareScoped = Boolean(scope?.binding) && !region
      && !scope.signal?.aborted
      && typeof scope.current === 'function' && scope.current() && scope.version === version;
    if (canShareScoped) {
      return this.#scopedFlight(h, scope, {
        lang: effectiveLang, maxDim, upscale, needPng, allowUnscaled, captureTimeoutMs, ocrTimeoutMs, signal, beforeSend,
      }, read);
    }
    const key = region || scopedRead ? Symbol() : version + '|' +
      visionFlightKey(h, maxDim, effectiveLang, upscale, captureTimeoutMs, ocrTimeoutMs)
      + (revalidate === true || revalidate === 'stale' ? '|revalidate' : '');
    const result = await this.#joinFlight(key, state => read(state, signal, beforeSend, maxDim));
    return !signal?.aborted && version === this.frameVersion(h)
      ? cloneVisionResult(result) : interrupted();
  }

  // One cancellation and delivery contract for both first observations and
  // hash revalidation. A revalidation belongs to its exact prior cache entry.
  async #scopedFlight(h, scope, {
    lang: effectiveLang = 'auto', maxDim = 1440, upscale = 2, needPng: wantPng = false,
    captureTimeoutMs, ocrTimeoutMs, signal, beforeSend, stale, allowUnscaled = false,
  }, read) {
    const version = scope.version;
    const interrupted = () => ({ ok: false, stage: 'capture', code: 'FRAME_INVALIDATED',
      error: '窗口画面在识别期间失效，请重新观察当前状态' });
    const invalid = () => signal?.aborted || scope.signal?.aborted || !scope.current() || version !== this.frameVersion(h);
    if (invalid()) return interrupted();
    try { beforeSend?.(); } catch { return interrupted(); }
    const incompatible = Symbol();
    const awaitScopedWaiter = async (entry) => {
      const waiter = { signal, beforeSend };
      entry.waiters.add(waiter);
      let onAbort;
      let result;
      try {
        if (invalid()) return interrupted();
        const pending = [entry.promise];
        if (entry.maxDim < maxDim) {
          // Authorization may finish after another reader started capturing.
          // Leave on the first scaled frame, without waiting for its OCR.
          pending.push(new Promise(resolve => {
            waiter.checkSize = () => {
              if (!entrySatisfiesDims(entry, maxDim, upscale, allowUnscaled)) resolve(incompatible);
            };
            if (entry.cap) waiter.checkSize();
          }));
        }
        if (signal) {
          pending.push(new Promise((resolve) => {
            onAbort = () => {
              entry.waiters.delete(waiter);
              if (entry.waiters.size === 0 && !entry.settled) entry.cancelIfAbandoned();
              resolve(interrupted());
            };
            signal.addEventListener('abort', onAbort, { once: true });
          }));
        }
        result = pending.length === 1 ? await entry.promise : await Promise.race(pending);
      } catch (error) {
        if (invalid()) return interrupted();
        throw error;
      } finally {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0 && !entry.settled) entry.cancelIfAbandoned();
      }
      if (invalid()) return interrupted();
      if (typeof beforeSend === 'function') {
        try { beforeSend(); } catch { return interrupted(); }
      }
      if (result === incompatible) return incompatible;
      const fits = value => entry.maxDim >= maxDim || entrySatisfiesDims(
        { ...entry, cap: value?.cap }, maxDim, upscale, allowUnscaled);
      if (result?.ok && !fits(result)) return incompatible;
      const own = cloneVisionResult(result);
      // A stale-frame recheck can run after another caller has published. Never
      // hand out a shared mutable OCR object via the late validation callback.
      if (result?.recheck) own.recheck = () => {
        if (invalid()) return null;
        const checked = result.recheck();
        return fits(checked) ? cloneVisionResult(checked) : null;
      };
      return own;
    };
    for (const existing of this.scopedInflight.get(scope.binding) ?? []) {
      if (existing.aborted || existing.settled || existing.hwnd !== h || existing.version !== version
        || existing.stale !== stale || existing.lang !== effectiveLang || existing.upscale < upscale
        || existing.captureTimeoutMs !== captureTimeoutMs || existing.ocrTimeoutMs !== ocrTimeoutMs
        || (wantPng && !existing.needPng) || !sameScope(existing.scope, scope)) continue;
      if (existing.maxDim < maxDim) {
        // Concurrent find (1440) and parse (1600) can still choose the larger
        // capture before the helper starts. Never enlarge a frame after capture.
        if (existing.started) {
          if (!allowUnscaled || (existing.cap && !entrySatisfiesDims(existing, maxDim, upscale, true))) continue;
          const shared = await awaitScopedWaiter(existing);
          if (shared !== incompatible) return shared;
          if (invalid()) return interrupted();
          continue;
        }
        existing.maxDim = maxDim;
      }
      return awaitScopedWaiter(existing);
    }
    const flightAbort = new AbortController();
    const waiters = new Set();
    const scopedEntry = {
      scope, hwnd: h, version, lang: effectiveLang, maxDim, upscale, needPng: wantPng,
      captureTimeoutMs, ocrTimeoutMs, stale, started: false,
      promise: null, waiters, settled: false, aborted: false,
      cancelIfAbandoned: () => {
        if (scopedEntry.aborted || scopedEntry.settled) return;
        scopedEntry.aborted = true;
        const bucket = this.scopedInflight.get(scope.binding);
        if (bucket?.delete(scopedEntry) && bucket.size === 0) this.scopedInflight.delete(scope.binding);
        flightAbort.abort();
      },
    };
    const execBeforeSend = () => {
      if (flightAbort.signal.aborted || !scope.current() || version !== this.frameVersion(h)) {
        throw Object.assign(new Error('当前窗口授权已失效，未派发新的读取。'), { code: 'CANCELLED' });
      }
      let anyLive = false;
      let lastError;
      for (const w of waiters) {
        if (w.signal?.aborted) continue;
        if (typeof w.beforeSend === 'function') {
          try { w.beforeSend(); anyLive = true; break; }
          catch (err) { lastError = err; }
        } else {
          anyLive = true; break;
        }
      }
      if (!anyLive) {
        throw lastError ?? Object.assign(new Error('当前窗口授权已失效，未派发新的读取。'), { code: 'CANCELLED' });
      }
    };
    const onScopeAbort = () => scopedEntry.cancelIfAbandoned();
    scope.signal?.addEventListener?.('abort', onScopeAbort, { once: true });
    const flightPromise = this.#joinFlight(Symbol(), state => {
      scopedEntry.started = true;
      state.onCapture = cap => {
        scopedEntry.cap = cap;
        for (const waiter of waiters) waiter.checkSize?.();
      };
      return read(state, flightAbort.signal, execBeforeSend, scopedEntry.maxDim);
    });
    scopedEntry.promise = flightPromise;
    const bucket = this.scopedInflight.get(scope.binding) ?? new Set();
    bucket.add(scopedEntry);
    this.scopedInflight.set(scope.binding, bucket);
    void flightPromise.finally(() => {
      scopedEntry.settled = true;
      if (onScopeAbort) scope.signal?.removeEventListener?.('abort', onScopeAbort);
      const current = this.scopedInflight.get(scope.binding);
      if (current?.delete(scopedEntry) && current.size === 0) this.scopedInflight.delete(scope.binding);
    }).catch(() => {});
    return awaitScopedWaiter(scopedEntry);
  }

  dispose() {
    this.disposed = true;
    this.invalidateCache();
    const flights = [...this.inflight.values()];
    this.inflight.clear();
    const error = new Error('vision daemon disposed');
    error.code = 'VISION_DAEMON_DISPOSED';
    for (const flight of flights) flight.cancel(error);
    for (const task of [...this.ocrQueue, ...this.ocrBusy.values()]) task.cancel(error, false);
    this.wgc.stop();
    this.ocr.stop();
    this.ocrSecondary?.stop();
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
