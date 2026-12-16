/**
 * The `computer-use:yuping-enhancements` system-prompt section.
 *
 * The static contract text lives here; the dynamic tail (saved app notes / recipes) is read from
 * the same services the tools use. `sanitizeSystemPromptText` keeps `{{...}}` recipe syntax from
 * being parsed as DSH prompt template variables.
 */
import { sanitizeSystemPromptText } from './shared.js';

/** Register the system-prompt section on `ctx`; returns its disposers. */
export function registerYupingPrompt(ctx, { store, notes, recipes }) {
  const disposers = [];
  const unregisterPrompt = ctx.systemPrompt?.section?.({
    name: 'computer-use:yuping-enhancements',
    order: 3050,
    text: () => {
      const base = [
        'YuPing enhancements on top of native Computer Use:',
        '(1) Sparse-UIA Auto-OCR & Set-of-Mark: When getAccessibilityTree() returns < 5 lines (Canvas, Electron, custom-drawn UI, games), WinRT OCR px & 0..999 relative coordinates are automatically appended in-place to the tree (with short frame cache invalidated on actions). Use computer_find(appHandle, windowId, query) to merge the recent UIA snapshot with fresh OCR candidates; computer_wait(appHandle, windowId, until, text) to wait for text appear/disappear or visual change (default poll 150ms; a successful wait seeds the frame cache, so the next computer_find reuses that frame for free); computer_parse for raw OCR rows and computer_annotate for a numbered Set-of-Mark PNG. appHandle comes from cua getApp; windowId must belong to that app and have been returned by getState/listWindows/screenshot in the same session.',
        '(2) Confirm-on-risk guard: High-risk operations (shutdown/lock, Alt+F4, Shift+Delete, shell launch, destructive commands, plus user custom sensitive keywords/apps) trigger a user confirmation card ("允许本次操作" / "本会话允许此类操作" / "拒绝" + custom feedback passthrough) instead of failing silently.',
        '(3) App Notes & Semi-Auto Parameterized Recipes: Use computer_note to save/recall app-specific shortcuts & quirks across sessions (sensitive credentials are rejected). Whenever a repeatable multi-step cua_run_code workflow succeeds for the user, proactively save (or offer to save) a parameterized recipe via computer_recipe using double-brace placeholders (prefer {{param|json}} / {{param|str}} inside JS string literals) so future runs execute in one step; recipes keep version history and can be rolled back.',
        '(4) Full-screen capture: computer_screen({ monitor: "all" | "primary" | 1-based index, maxDim?, ocr?, upscale?, query?, region? }) saves the currently visible desktop (all monitors when "all"; virtual-screen union with negative origins) as a PNG and returns its path plus optional WinRT OCR rows: px=(x,y) is a VIRTUAL-SCREEN GLOBAL pixel coordinate, rel=(rx,ry) is 0..999 of that captured image. It is the desktop composite (includes windows layered on top of each other), not one app window — only use it when the user is aware the whole visible desktop is captured, and prefer computer_parse/computer_annotate for a specific authorized app window.',
        '(5) Independent popups: some apps open menus/panels (e.g. the WeChat emoji picker) as separate Qt/tool windows that cua listWindows omits. computer_popup({ action: "list" | "capture" | "click", appHandle, windowId }) works on those with the same consent gate as computer_parse: pass the already-authorized appHandle and an anchor windowId returned by cua getState/listWindows/screenshot, then the recommended (largest, non-tooltip) popupWindowId from action:"list". capture returns a popup-<hwnd>.png crop (desktop composite of the popup rectangle; may include occluding windows) with OCR rows px=(x,y) in popup-client physical pixels, directly usable as click x,y. click is subject to the read-only / Esc halt / custom sensitive-app guard: in pointerMode background/auto it only posts window messages (no cursor movement, no focus change), and Qt popups may ignore those; in pointerMode foreground (the same choice that enables official system input) it uses real system mouse input, which is reliable for Qt. If the popup is not listed, open it first with the official cua click/invoke. If a background click does not register, verify with cua getState, then tell the user they can switch pointerMode to foreground (or fall back to official cua paste for Unicode content) instead of moving the system pointer yourself.',
      ];
      const activeApp = store?.target?.appName || '';
      const summary = notes?.promptSummary?.(6, { activeApp });
      if (summary) base.push(`Saved cross-session app notes:\n${summary}`);
      const recSummary = recipes?.promptSummary?.(8, { activeApp });
      if (recSummary) base.push(`Saved reusable cua_run_code recipes (call computer_recipe action="get" to retrieve):\n${recSummary}`);
      return sanitizeSystemPromptText(base.join('\n'));
    },
  });
  if (typeof unregisterPrompt === 'function') disposers.push(unregisterPrompt);
  return disposers;
}
