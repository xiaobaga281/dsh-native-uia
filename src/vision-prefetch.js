/**
 * Post-write observation prefetch.
 *
 * Every official write (click / type / key / ...) invalidates the cached frame because the
 * window revision advances. The next observation would then pay a full capture + OCR (~280 ms
 * on the benchmark window) even though the tool chain is exactly "write -> read". This module
 * schedules one background, scope-owned OCR of the just-written window after a short debounce,
 * so the following computer_parse / computer_find / sparse-UIA enrichment reuses it (or, after
 * the short TTL, validates it by native pixel hash in ~40 ms).
 *
 * Safety: the prefetch is a read-only observation under the same observation binding. It only
 * seeds the same-grant scoped cache (never the HWND-only shared cache), re-checks the live
 * grant at the helper send boundary and again before publishing, and is dropped when the
 * window revision moved. It is never used as proof of a write, never changes authorization and
 * never sends input. Rapid writes are coalesced by a per-window timer; DSH_NATIVE_UIA_PREFETCH=0
 * disables the whole feature.
 */
import { observationScope } from './observation-results.js';
import { windowReadIo } from './toolkit/shared.js';
import { findOcrOptions } from './ocr-policy.js';

export function createPostWritePrefetch({ vision, ctx, debounceMs = 50, enabled = process.env.DSH_NATIVE_UIA_PREFETCH !== '0', shouldRun = () => true } = {}) {
  const timers = new Map(); // hwnd -> timer
  const inflight = new Map(); // hwnd -> { gen, promise }
  const queued = new Map(); // hwnd -> { agent, appHandle, windowId, gen }
  const generations = new Map(); // hwnd -> latest sequence
  let disposed = false;

  const isLatest = (hwnd, gen) => !disposed && generations.get(hwnd) === gen;

  const cancel = (hwnd) => {
    const key = Number(hwnd);
    const timer = timers.get(key);
    if (timer !== undefined) { clearTimeout(timer); timers.delete(key); }
  };

  async function run(hwnd, agent, appHandle, windowId, gen) {
    try {
      if (!isLatest(hwnd, gen) || !agent?.id || !appHandle || !windowId || !shouldRun(agent)) return;
      if (typeof vision?.captureAndOcr !== 'function' || typeof vision?.seedScopedFrame !== 'function'
        || typeof vision?.frameVersion !== 'function') return;
      // A fresh observation binding under the *current* window revision. If the grant was
      // withdrawn or the window rebound, observationScope returns null and nothing is read.
      const scope = await observationScope(ctx, vision, { agent }, { appHandle, windowId: String(windowId) });
      if (!scope || !isLatest(hwnd, gen)) return;
      const { maxDim, upscale } = findOcrOptions();
      const baseIo = windowReadIo({}, scope);
      const res = await vision.captureAndOcr(hwnd, {
        maxDim, lang: 'auto', upscale,
        captureTimeoutMs: 4000, ocrTimeoutMs: 6000,
        privateRead: true, useCache: false, revalidate: false,
        scope, needPng: false,
        ...baseIo,
        beforeSend() {
          if (!isLatest(hwnd, gen)) throw Object.assign(new Error('预取已被新写入取代，未派发旧读取。'), { code: 'CANCELLED' });
          baseIo.beforeSend();
        },
      });
      if (!isLatest(hwnd, gen) || !res?.ok || !scope.current()) return;
      if (vision.frameVersion(hwnd) !== scope.version) return; // a newer write invalidated this frame
      vision.seedScopedFrame(scope, hwnd, { lang: 'auto', cap: res.cap, ocr: res.ocr, maxDim, upscale, keepImage: false, requireRevalidate: true });
    } catch { /* best-effort warm-up; never affects the write result or the audit */ }
  }

  function startRun(hwnd, agent, appHandle, windowId, gen) {
    const entry = { gen, promise: null };
    entry.promise = run(hwnd, agent, appHandle, windowId, gen).finally(() => {
      if (inflight.get(hwnd) === entry) inflight.delete(hwnd);
      const next = queued.get(hwnd);
      if (next) {
        queued.delete(hwnd);
        if (isLatest(hwnd, next.gen) && !inflight.has(hwnd)) {
          startRun(hwnd, next.agent, next.appHandle, next.windowId, next.gen);
        }
      }
    });
    inflight.set(hwnd, entry);
  }

  return {
    /** Schedule one prefetch for a just-dispatched write (coalesced per window, max 1 in flight). */
    schedule(agent, appHandle, windowId) {
      if (!enabled || disposed) return false;
      if (!agent?.id || !appHandle || !windowId || !shouldRun(agent)) return false;
      const hwnd = Number(windowId);
      if (!Number.isFinite(hwnd) || hwnd <= 0) return false;
      if (generations.size > 256 && !generations.has(hwnd)) {
        for (const key of generations.keys()) {
          if (!timers.has(key) && !inflight.has(key) && !queued.has(key)) generations.delete(key);
          if (generations.size <= 128) break;
        }
      }
      const gen = (generations.get(hwnd) ?? 0) + 1;
      generations.set(hwnd, gen);
      queued.delete(hwnd);
      cancel(hwnd);
      const timer = setTimeout(() => {
        timers.delete(hwnd);
        if (!isLatest(hwnd, gen)) return;
        if (inflight.has(hwnd)) {
          queued.set(hwnd, { agent, appHandle, windowId: String(windowId), gen });
          return;
        }
        startRun(hwnd, agent, appHandle, String(windowId), gen);
      }, Math.max(0, Number(debounceMs) || 0));
      timer.unref?.();
      timers.set(hwnd, timer);
      return true;
    },
    /** Cancel pending timers and queued follow-ups (in-flight reads observe supersession/disposed). */
    dispose() {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      queued.clear();
      generations.clear();
    },
    pendingCount() { return timers.size + queued.size; },
    inflightCount() { return inflight.size; },
  };
}
