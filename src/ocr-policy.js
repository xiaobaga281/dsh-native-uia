/**
 * OCR / capture policy: the single source of truth for image sizes, OCR upscale choice,
 * cache keys and cache-hint wording.
 *
 * Before this module existed the same numbers lived in several places:
 *   - `maxDim: 1600` was hard-coded at five call sites in yuping-tools.js;
 *   - `FIND_MAX_DIM = 1440` (yuping-tools.js) and `maxDim: 1440` (vision-daemon.js's sparse-UIA
 *     auto OCR) were kept aligned only by a comment;
 *   - the adaptive upscale rule lived in yuping-tools.js while the auto-OCR path still passed a
 *     literal `upscale: 2`.
 * Keeping them here means a policy change is a one-line change and every caller (explicit tools
 * and automatic sparse-UIA enrichment) agrees, which is also what makes the short-TTL cache hit.
 *
 * Pure functions only: no filesystem, no host services, no daemon instances.
 */
import { boundedInt } from './vision-wait.js';

/** Max capture dimension shared by computer_find and sparse-UIA auto OCR so both hit one cache entry. */
export const FIND_MAX_DIM = 1440;

/** Longest edge of a normal window capture (computer_parse / computer_annotate / computer_wait). */
const WINDOW_OCR_MAX_DIM = 1600;

/**
 * computer_find reuses the VisionDaemon short-TTL cache by default; fresh:true forces a fresh
 * capture + OCR. maxDim stays aligned with enrichSparseState's automatic OCR (1440).
 */
export function findCaptureOptions(fresh) {
  const forced = fresh === true || String(fresh ?? '').trim().toLowerCase() === 'true';
  return { maxDim: FIND_MAX_DIM, useCache: !forced };
}

/** Human-readable cache outcome for computer_find; safe when VisionDaemon omits ageMs. */
export function cacheHintFromResult(res) {
  if (!res?.cached) return '缓存：未命中（本次为实时采集）。';
  const rawAge = res.ageMs;
  const age = Number(rawAge);
  const ageText = rawAge !== undefined && rawAge !== null && Number.isFinite(age)
    ? `数据年龄约 ${Math.max(0, Math.round(age))} ms`
    : '数据年龄未知';
  return `缓存命中 · ${ageText}（来自 VisionDaemon 短 TTL 缓存；如需最新画面请传 fresh:true）。`;
}

/**
 * Adaptive OCR upscale shared by every OCR path in this module.
 *
 * WinRT HD OCR cost grows with pixel count. On a real 2560x1600 desktop a 1x pass took
 * ~250ms vs ~1230ms for 2x (measured 3x in a row), which is the single biggest OCR saving on
 * full-desktop captures. The tradeoff is accuracy on tiny glyphs: in the same measurement 1x
 * read 18 lines and 2x 19, and 1x missed a desktop label ("豆包") that 2x caught. So window
 * captures — what the Agent actually clicks on — always keep 2x, and only oversized images
 * (long edge > 1600) fall back to 1x. A caller that needs maximum accuracy can force
 * `upscale: 2` explicitly.
 */
export const OCR_UPSCALE_SPLIT_LONG_EDGE = 1600;

/**
 * Longest edge of the bitmap OCR is about to read: the decoded image size, bounded by the
 * requested `maxDim` (the helper never upscales, so `maxDim` is always an upper bound). Callers
 * that have not captured yet (computer_parse / computer_find / computer_wait) pass only `maxDim`,
 * which keeps the upscale choice deterministic before capture.
 */
export function ocrInputLongEdge({ maxDim, imageWidth, imageHeight } = {}) {
  const longest = Math.max(Number(imageWidth) || 0, Number(imageHeight) || 0);
  const cap = Number(maxDim);
  const hasCap = Number.isFinite(cap) && cap > 0;
  if (longest > 0 && hasCap) return Math.min(longest, cap);
  if (longest > 0) return longest;
  return hasCap ? cap : 0;
}

/** 1 for oversized images (> 1600 long edge), otherwise the accuracy-preserving 2. */
export function adaptiveOcrUpscale(longEdge) {
  const px = Number(longEdge);
  if (!Number.isFinite(px) || px <= 0) return 2;
  return px > OCR_UPSCALE_SPLIT_LONG_EDGE ? 1 : 2;
}

/** An explicit `upscale` argument (integer 1..3) always wins over the adaptive choice. */
export function resolveOcrUpscale(explicit, longEdge) {
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
    return boundedInt(explicit, 2, 1, 3);
  }
  return adaptiveOcrUpscale(longEdge);
}

/** Window-capture OCR parameters: fixed 1600 long edge and the accuracy-preserving 2x. */
export function windowOcrOptions() {
  return {
    maxDim: WINDOW_OCR_MAX_DIM,
    upscale: resolveOcrUpscale(undefined, WINDOW_OCR_MAX_DIM),
  };
}

/** Capture + OCR parameters for the sparse-UIA automatic OCR and computer_find (same cache slot). */
export function findOcrOptions() {
  return {
    maxDim: FIND_MAX_DIM,
    upscale: resolveOcrUpscale(undefined, FIND_MAX_DIM),
  };
}

/**
 * Publish the frame that just satisfied a wait into VisionDaemon's short-TTL frame cache.
 *
 * `computer_wait` / `computer_parse(waitText)` already hold the exact capture + OCR that proved
 * the awaited state. Dropping it (`invalidateCache`) forced the immediately following
 * `computer_find` to re-grab and re-OCR (~600-1200ms). Instead the winning frame is stored under
 * the parameters `computer_find` / `enrichSparseState` look up (maxDim 1440, upscale 2), so the
 * next find reports `缓存命中 · 数据年龄约 0 ms` and skips capture entirely. `cap` keeps the real
 * capture dimensions, so every downstream coordinate conversion stays correct.
 *
 * Only the caller's newest frame may be passed here: a frame older than the successful poll would
 * reintroduce exactly the staleness that invalidating was meant to prevent.
 *
 * The cache itself belongs to VisionDaemon; this helper only validates the frame and delegates to
 * `vision.seedCache()` so the tool layer no longer touches the daemon's internal fields.
 */
export function seedVisionFrameCache(vision, hwnd, { lang, cap, ocr } = {}) {
  const h = Number(hwnd);
  if (!Number.isFinite(h) || h <= 0) return false;
  if (!cap || cap.ok === false) return false;
  if (!ocr || ocr.ok === false || !Array.isArray(ocr.lines) || ocr.lines.length === 0) return false;
  if (typeof vision?.seedCache !== 'function') return false;
  try {
    return vision.seedCache(h, {
      lang: String(lang || 'auto').trim() || 'auto',
      cap,
      ocr,
      ...findOcrOptions(),
    }) === true;
  } catch {
    return false;
  }
}
