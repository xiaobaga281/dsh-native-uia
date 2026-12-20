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
import { windowOcrOptions } from './ocr-policy.js';

export function createPostWritePrefetch({ vision, ctx, debounceMs = 50, enabled = process.env.DSH_NATIVE_UIA_PREFETCH !== '0', shouldRun = () => true } = {}) {
  const timers = new Map(); // hwnd -> timer
  let disposed = false;

  const cancel = (hwnd) => {
    const key = Number(hwnd);
    const timer = timers.get(key);
    if (timer !== undefined) { clearTimeout(timer); timers.delete(key); }
  };

  async function run(agent, appHandle, windowId) {
    try {
      if (disposed || !agent?.id || !appHandle || !windowId || !shouldRun(agent)) return;
      if (typeof vision?.captureAndOcr !== 'function' || typeof vision?.seedScopedFrame !== 'function'
        || typeof vision?.frameVersion !== 'function') return;
      const hwnd = Number(windowId);
      if (!Number.isFinite(hwnd) || hwnd <= 0) return;
      // A fresh observation binding under the *current* window revision. If the grant was
      // withdrawn or the window rebound, observationScope returns null and nothing is read.
      const scope = await observationScope(ctx, vision, { agent }, { appHandle, windowId: String(windowId) });
      if (!scope || disposed) return;
      const { maxDim, upscale } = windowOcrOptions();
      const res = await vision.captureAndOcr(hwnd, {
        maxDim, lang: 'auto', upscale,
        captureTimeoutMs: 4000, ocrTimeoutMs: 6000,
        privateRead: true, useCache: false, revalidate: false,
        scope, needPng: false,
        ...windowReadIo({}, scope),
      });
      if (disposed || !res?.ok || !scope.current()) return;
      if (vision.frameVersion(hwnd) !== scope.version) return; // a newer write invalidated this frame
      vision.seedScopedFrame(scope, hwnd, { lang: 'auto', cap: res.cap, ocr: res.ocr, maxDim, upscale, keepImage: false });
    } catch { /* best-effort warm-up; never affects the write result or the audit */ }
  }

  return {
    /** Schedule one prefetch for a just-dispatched write (coalesced per window). */
    schedule(agent, appHandle, windowId) {
      if (!enabled || disposed) return false;
      if (!agent?.id || !appHandle || !windowId || !shouldRun(agent)) return false;
      const hwnd = Number(windowId);
      if (!Number.isFinite(hwnd) || hwnd <= 0) return false;
      cancel(hwnd);
      const timer = setTimeout(() => {
        timers.delete(hwnd);
        void run(agent, appHandle, String(windowId)).catch(() => {});
      }, Math.max(0, Number(debounceMs) || 0));
      timer.unref?.();
      timers.set(hwnd, timer);
      return true;
    },
    /** Cancel pending timers (in-flight reads observe the disposed flag before publishing). */
    dispose() {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
    pendingCount() { return timers.size; },
  };
}
