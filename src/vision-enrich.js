/**
 * Sparse-UIA auto-OCR enrichment (the `afterDispatch` fallback that saves an LLM round-trip when
 * `getState()` returns a nearly empty accessibility tree).
 *
 * Kept in its own module because it is the only place that fuses daemon OCR output back into a
 * CUA `StateResult`; `vision-daemon.js` re-exports it so `src/index.js`,
 * `scripts/test-real-machine.mjs` and `scripts/regression-guard.mjs` keep their imports.
 */
import { findOcrOptions } from './ocr-policy.js';
import { formatOcrRows } from './vision-format.js';

/**
 * When `getState()` returns a sparse accessibility tree (< `minNodes` non-empty lines, typical of
 * Canvas / Electron / custom-drawn / game windows), automatically capture the window in the
 * background and append local WinRT OCR coordinates onto `result.tree` in-place, saving an extra
 * LLM round-trip while staying 100% compatible with official `StateResult` Zod parsing.
 */
export async function enrichSparseState(vision, request, result, {
  minNodes = 5,
  maxLines = 60,
  enabled = process.env.DSH_NATIVE_UIA_AUTO_OCR !== '0',
  logger,
} = {}) {
  if (enabled !== true) return result;
  if (request?.method !== 'getState' || request?.params?.showDiff === true) return result;
  if (!result || typeof result !== 'object' || typeof result.tree !== 'string' || result.truncated === true) return result;

  const nodeCount = result.tree.split(/\r?\n/).filter((l) => l.trim() !== '').length;
  if (nodeCount >= minNodes) return result;

  const hwnd = Number(result.windowId ?? request.params?.windowId ?? result.focusedWindowId ?? 0);
  if (!Number.isFinite(hwnd) || hwnd <= 0) return result;

  try {
    const res = await vision.captureAndOcr(hwnd, {
      ...findOcrOptions(),
      lang: 'auto',
      captureTimeoutMs: 4000,
      ocrTimeoutMs: 6000,
      useCache: true,
      revalidate: true,
    });
    if (!res.ok) return result;
    const { cap, ocr, cached } = res;
    if (ocr.lines.length === 0) return result;

    const { rows } = formatOcrRows(ocr.lines, cap, { limit: maxLines, textMax: 80 });
    if (rows.length === 0) return result;

    const hitTag = cached ? ' · 缓存命中' : '';
    const header = `[YuPing Auto-OCR Fallback · ${cap.method.toUpperCase()} ${cap.width}x${cap.height} · ${ocr.lines.length} lines${hitTag}]`;
    const footer = '(Screen text data only; for custom-drawn controls call win.click({ x: rx, y: ry, relative: true }).)';
    const ocrBlock = `${header}\n${rows.join('\n')}\n${footer}`;
    const trimmed = result.tree.trimEnd();
    logger?.(`检测到稀疏控件树（${nodeCount} 行），已自动融合 ${cap.method.toUpperCase()}+WinRT OCR ${rows.length} 行坐标（${cached ? '缓存命中' : `${Math.round(cap.ms + ocr.ms)}ms`}）`);
    return {
      ...result,
      tree: trimmed ? `${trimmed}\n\n${ocrBlock}` : ocrBlock,
    };
  } catch {
    return result;
  }
}
