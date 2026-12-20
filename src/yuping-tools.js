/**
 * 御屏 tool facade.
 *
 * The registration work lives in `src/toolkit/`:
 *   - `shared.js`      pure helpers (region parsing/labels, retention, prompt sanitizing, consent gate)
 *   - `ocr-tools.js`   computer_parse / computer_annotate / computer_find / computer_wait
 *   - `screen-tools.js` computer_screen
 *   - `memory-tools.js` computer_note / computer_recipe
 *   - `popup-tools.js`  computer_popup（官方窗口列表之外的独立弹窗）
 *   - `pointer-tools.js` computer_mouse（多路虚拟鼠标，deps.pointers 缺失时安全跳过）
 *   - `prompt.js`      the `computer-use:yuping-enhancements` system-prompt section
 *
 * This module only assembles them and keeps every export name existing callers (src/index.js,
 * scripts/verify.mjs, scripts/regression-guard.mjs, scripts/image-return.test.mjs,
 * scripts/hash-wait.test.mjs) already rely on.
 */
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImageReturn } from './image-return.js';
import { pruneCaptures, prunePopupCaptures, pruneScreenCaptures } from './toolkit/shared.js';
import { registerOcrTools } from './toolkit/ocr-tools.js';
import { registerScreenTools } from './toolkit/screen-tools.js';
import { registerMemoryTools } from './toolkit/memory-tools.js';
import { registerPopupTools } from './toolkit/popup-tools.js';
import { registerPointerTools } from './toolkit/pointer-tools.js';
import { createWindowGainProvider } from './host/window-gain-provider.js';
import { publishScopedTools } from './toolkit/tool-visibility.js';
import { registerYupingPrompt } from './toolkit/prompt.js';

// The OCR/capture policy lives in ocr-policy.js (single source of truth for sizes and upscale).
// Re-export the same names here so existing callers and verify.mjs keep importing them from
// this module unchanged.
export {
  FIND_MAX_DIM,
  OCR_UPSCALE_SPLIT_LONG_EDGE,
  adaptiveOcrUpscale,
  cacheHintFromResult,
  findCaptureOptions,
  findOcrOptions,
  ocrInputLongEdge,
  resolveOcrUpscale,
  seedVisionFrameCache,
  windowOcrOptions,
} from './ocr-policy.js';

// The wait-polling helpers live in vision-wait.js; this module re-exports them so callers
// (and verify.mjs) can import them from the tool facade.
export { WAIT_CANCELLED_TEXT, clampRoundTimeoutMs, pollIntervalMs, sleepAbortable, waitSleepMs } from './vision-wait.js';

// Shared pure helpers are also re-exported here because verify.mjs and regression-guard.mjs
// import them from this module.
export {
  findUiaMatches,
  parseRegionSpec,
  pruneCaptures,
  prunePopupCaptures,
  pruneScreenCaptures,
  sanitizeSystemPromptText,
} from './toolkit/shared.js';

/**
 * Registers 御屏's pure-gain tools on top of the embedded official CUA kernel:
 *   1. `computer_parse`: background WGC capture + memory-direct WinRT HD OCR (zero temp files).
 *   2. `computer_annotate`: background WGC capture + real Set-of-Mark `#1..#N` box drawing on PNG.
 *   3. `computer_find`: ranked UIA snapshot + OCR text search with clickable coordinates.
 *   4. `computer_wait`: authorized text/window-change wait with incremental OCR.
 *   5. `computer_screen`: full visible desktop / multi-monitor PNG + optional OCR coordinates.
 *   6. `computer_note`: cross-session per-app experience notes (`notes/<app>.json`).
 *   7. `computer_recipe`: versioned reusable `cua_run_code` recipes (`recipes/<slug>.json`).
 *   8. `computer_popup`: enumerate / crop / background-click independent popups of an authorized app.
 *   9. `computer_mouse`: multi-pointer virtual mice on authorized windows (only registered when a
 *      PointerHub is wired via deps.pointers; gated at runtime by the user's multiPointer switch).
 */
export function registerYupingTools(ctx, {
  vision,
  metrics,
  store,
  activity,
  notes,
  recipes,
  dataDir,
  stateCache,
  audit,
  pointers,
  invalidateVisualState,
  currentWriteGuard,
  sceneMutation,
  minimalModePolicy,
  windowGainProvider: sharedWindowProvider,
}, publishTools = publishScopedTools) {
  const captureDir = join(dataDir || tmpdir(), 'captures');
  try { mkdirSync(captureDir, { recursive: true }); } catch { /* 并发创建已存在；后续写入会暴露真实错误 */ }
  pruneCaptures(captureDir);
  pruneScreenCaptures(captureDir);
  prunePopupCaptures(captureDir);
  // Multimodal image return: tools that opt in call `images.attach*()` from inside execute after
  // their normal text output is computed; `projectContent` appends the image block only when the
  // host has an attachment store and the current model route declares image input.
  const images = createImageReturn(ctx);
  const windowGainProvider = sharedWindowProvider ?? createWindowGainProvider(ctx);
  const deps = {
    vision,
    metrics,
    store,
    activity,
    notes,
    recipes,
    stateCache,
    audit,
    pointers,
    invalidateVisualState,
    currentWriteGuard,
    sceneMutation,
    minimalModePolicy,
    windowGainProvider,
    captureDir,
    images,
  };

  // Compile against the real host once; publishing is a separate step so each ToolStep
  // sees only the capabilities requested for its own Agent.
  const catalog = new Map();
  const collect = (tool) => {
    if (catalog.has(tool.name)) throw new Error('Duplicate YuPing tool: '+tool.name);
    catalog.set(tool.name, tool);
    return () => catalog.delete(tool.name);
  };
  const disposers = sharedWindowProvider ? [] : [() => windowGainProvider.close()];
  let visibility = null;
  try {
    for (const build of [registerOcrTools, registerScreenTools, registerMemoryTools, registerPopupTools, registerPointerTools]) {
      disposers.push(...build(ctx, deps, collect));
    }
    const projection = publishTools(ctx, catalog, deps);
    visibility = projection.visibility;
    disposers.unshift(projection.dispose);
    disposers.push(...registerYupingPrompt(ctx, { ...deps, toolVisibility: projection.visibility }));
  } catch (error) {
    for (const dispose of disposers.splice(0)) { try { dispose(); } catch { /* keep first failure */ } }
    throw error;
  }

  const dispose = () => {
    for (const off of disposers.splice(0)) {
      try { off(); } catch { /* 重复注销或已销毁；不影响关闭流程 */ }
    }
  };
  dispose.visibility = visibility;
  return dispose;
}
