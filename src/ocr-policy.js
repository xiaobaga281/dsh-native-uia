/**
 * OCR / capture policy: the single source of truth for image sizes, OCR upscale choice,
 * cache keys and cache-hint wording.
 *
 * Every caller reads the policy from here: `maxDim: 1600` for window captures, `FIND_MAX_DIM =
 * 1440` shared by computer_find and sparse-UIA auto OCR, and the adaptive upscale rule used by
 * both the explicit tools and automatic enrichment. A policy change is a one-line change and
 * every caller agrees, which is also what makes the short-TTL cache hit.
 *
 * Pure sizing/formatting, plus cache adapters on the supplied daemon; no host services.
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
  if (!res?.cached) return '缓存：未命中（本次未复用 OCR 结果）。';
  const rawAge = res.ageMs;
  const age = Number(rawAge);
  const ageText = rawAge !== undefined && rawAge !== null && Number.isFinite(age)
    ? `数据年龄约 ${Math.max(0, Math.round(age))} ms`
    : '数据年龄未知';
  if (res.validated === true) {
    return `缓存命中 · ${ageText}（已用原生像素哈希确认当前帧与上次识别帧一致，直接复用 OCR 结果；fresh:true 可强制重新识别）。`;
  }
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

// One cache path for the bound parse/find/getState routes. A stale hash cannot refresh
// an entry replaced while the native check was running. Image reads require a usable PNG.
export async function readScopedFrame(vision, scope, hwnd, options, { needPng = false, timeoutMs, ocrTimeoutMs = 15000, io } = {}) {
  if (!scope?.current()) return null;
  const hit = vision.scopedFrame?.(scope, hwnd, options);
  if (hit) return !needPng || hit.cap?.pngBase64 ? hit : null;
  if (needPng) return null;
  const stale = vision.scopedStaleFrame?.(scope, hwnd, options);
  if (!stale) return null;
  const read = (transport, maxDim = options.maxDim, onCapture) => revalidateScopedFrame(vision, scope, hwnd,
    maxDim === options.maxDim ? options : { ...options, maxDim, allowUnscaled: true },
    stale, timeoutMs, ocrTimeoutMs, transport, onCapture);
  return stale.share ? stale.share({
    ...options, captureTimeoutMs: timeoutMs, ocrTimeoutMs, signal: io?.signal, beforeSend: io?.beforeSend,
  }, read) : read(io);
}

async function revalidateScopedFrame(vision, scope, hwnd, options, stale, timeoutMs, ocrTimeoutMs, io, onCapture) {
  const started = Date.now();
  let cap;
  const invalidated=()=>({ok:false,stage:"capture",code:"FRAME_INVALIDATED",error:"窗口画面或读取授权已变化，请重新观察。"});
  const grantCurrent=()=>scope.current() && !io?.signal?.aborted;
  try {
    cap = await vision.captureWindow(hwnd, { maxDim: options.maxDim, timeoutMs, expectedHash: stale.cap.hash, ...io });
    io?.beforeSend?.();
    if (!grantCurrent()) return invalidated();
    if (!cap?.ok) return null;
    if (cap.unchanged === true) {
      if (cap.hash !== undefined && cap.hash !== stale.cap.hash) return null;
      if (!(stale.refresh ? stale.refresh() : vision.refreshScopedFrame?.(scope, hwnd))) return null;
      // Native pixel equality does not establish that the window kept its desktop origin.
      const { rect: _oldOrigin, ...capView } = stale.cap;
      const value = { ok: true, cap: capView, ocr: stale.ocr, cached: true, validated: true,
        ageMs: stale.ageMs, totalMs: Date.now()-started };
      return { ...value, recheck: () => !grantCurrent() ? null
        : stale.current?.() !== false ? value
        : vision.scopedFrame?.(scope, hwnd, options) ?? null };
    }
  } catch { return grantCurrent() ? null : invalidated(); }
  // A completed changed-hash CAP already returns its PNG. Reuse it only for
  // this ordinary non-fresh read; never turn it into a CAPV2 freshness proof.
  if (cap.shm) { vision.releaseShm?.(cap.shm); return null; }
  if (typeof vision.ocrWindowFrame !== 'function' || typeof stale.current !== 'function' || cap.method !== 'wgc' || cap.hwnd !== Number(hwnd)
    || !/^[a-f0-9]{16}$/i.test(cap.hash ?? '') || !/^[a-f0-9]{16}$/i.test(stale.cap.hash)
    || cap.hash.toLowerCase() === stale.cap.hash.toLowerCase()
    || ![cap.width,cap.height,cap.imageWidth,cap.imageHeight].every(n=>Number.isSafeInteger(n) && n>0)
    || ![cap.rect?.x,cap.rect?.y].every(Number.isSafeInteger) || cap.rect?.w!==cap.width || cap.rect?.h!==cap.height
    || Math.max(cap.imageWidth,cap.imageHeight)>options.maxDim
    || typeof cap.pngBase64 !== 'string' || cap.pngBase64.length < 64 || cap.pngBase64.length > 64*1024*1024 || cap.pngBase64.length%4 !== 0) return null;
  // Constant-size framing check; the existing OCR decoder still validates and decodes the image.
  const head=Buffer.from(cap.pngBase64.slice(0,32),'base64'), tail=Buffer.from(cap.pngBase64.slice(-24),'base64');
  if (head.length!==24 || head.subarray(0,16).toString('hex')!=='89504e470d0a1a0a0000000d49484452'
    || head.readUInt32BE(16)!==cap.imageWidth || head.readUInt32BE(20)!==cap.imageHeight
    || tail.subarray(-12).toString('hex')!=='0000000049454e44ae426082') return null;
  const current=()=>grantCurrent() && stale.current();
  // Another read may have published the compatible frame first. Use that original cache
  // lookup under the same grant, never re-seed our now superseded image or read again.
  const latest=()=>grantCurrent() ? vision.scopedFrame?.(scope, hwnd, options) ?? null : null;
  const useLatest=()=>{ const value=latest(); return value ? { ...value, recheck:latest } : invalidated(); };
  if (!current()) return useLatest();
  // A late, higher resolution consumer must see the NEW dimensions before
  // joining this OCR. An unchanged hash already carries the prior dimensions.
  onCapture?.(cap);
  const beforeSend=()=>{
    io?.beforeSend?.();
    if (!current()) throw Object.assign(new Error('窗口画面在识别期间已变化，请重新观察。'),{code:'FRAME_INVALIDATED'});
  };
  try {
    beforeSend();
    const ocr = await vision.ocrWindowFrame(cap, { lang: options.lang, upscale: options.upscale, timeoutMs: ocrTimeoutMs,
      signal: io?.signal, beforeSend });
    beforeSend();
    if (!ocr?.ok) return { ok: false, stage:'ocr', error:ocr?.error ?? '文字识别未完成。', cap, ocr };
    const value={ ok: true, cap, ocr, cached: false, ageMs: 0, totalMs: Date.now()-started };
    return { ...value, recheck:()=>current() ? value : latest() };
  } catch (error) {
    return current() ? { ok:false, stage:'ocr', error:error?.message ?? '文字识别未完成。' } : useLatest();
  }
}

/** Compatibility adapter for unbound internal frames. Bound callers publish only to their own scope. */
export function seedVisionFrameCache(vision, hwnd, { lang, cap, ocr, version, replace } = {}) {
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
      ...(version !== undefined ? { version } : {}),
      ...(replace === true ? { replace } : {}),
      ...findOcrOptions(),
    }) === true;
  } catch {
    return false;
  }
}
