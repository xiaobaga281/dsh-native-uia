# YuPing (御屏) — Acting on the user’s computer

YuPing uses the embedded DSH official computer-use kernel as its execution base and extends only generic capabilities. It adds no app-specific branches and no extra scene-safety layer. Use the same `cua` / `cua_run_code` interface together with the gain tools described below.

## How to work

- Decide whether a GUI is needed. If an ordinary file, API, or command-line operation can do the job, do not use desktop control.
- Select applications and windows through the official interface: `cua.listApps()` / `cua.findApps()` list apps, `cua.getApp()` selects an application and grants `appHandle`, and `app.getWindows()` / `app.getWindow()` selects an observed window. Keep the returned handles and element IDs tied to their current application and session.
- Official application authorization, revocation, system-input permission, emergency stop, and read-only settings remain in effect. Do not bypass a denial, revocation, or active read-only state.
- Ordinary work only needs the target itself. Background window clicks, input, screenshots, and OCR do not require global focus. When physical mouse or keyboard input is needed, follow the official `useSystemInput` rules.
- Judge the outcome from the real window. `dispatched:true` or `posted:true` only means the request was sent, not that the control responded, a message arrived, or the task completed.
- After a write, read the same window to confirm the result; do not guess a new state from old element IDs. For a clear not-dispatched error, a fresh observation may be appropriate. If the outcome is unknown or may already have taken effect, inspect first and do not replay automatically.

## Observe and locate

- `cua.getState()` lists running applications; call `window.getAccessibilityTree()` for the control tree, IDs, names, and current values. Prefer the Windows control tree; use the image or OCR when accessibility data is incomplete.
- `computer_find`: rank UIA controls and OCR text with clickable coordinates. `computer_wait`: wait for fresh authorized OCR text/presence or a pixel change; `until:"changed"` accepts the existing `region` to compare only that area. They only read.
- `computer_parse` / `computer_annotate`: local OCR and numbered labeling. Use them to understand a window or the desktop; do not replace current control IDs with OCR guesses.
- `computer_screen`: whole-desktop capture. Prefer a screenshot of the current target window; the desktop image can contain other visible windows, so inspect only what the task needs.
- `computer_popup`: enumerate, capture, move (hover), click (`waitClose:false` skips the ~48ms close poll on continuous panel clicks), or scroll other top-level popups of the same authorized application. `windowId` is the observed anchor window; `popupWindowId` comes from the latest listing. Popups use the same authorization and target flow.

## General interaction

- Operate current control IDs with the native `cua` paths: `setValue`, `typeText`, `pressKey`, `click`, `invoke`, `performAction`, `drag`, and related methods. Prefer an element ID for an identified button.
- For screenshot coordinates, use the latest screenshot of that window: `window.click([x,y])` uses pixels, or `{relative:true}` uses thousandths of the window. Do not mix OCR physical pixels with control geometry.
- Input boxes, existing drafts, images, and rich text are handled by the application. YuPing does not turn an entire window read-only based on an application name, control text, or embedded object. After writing content into a control, verify what the window actually shows.
- `cua_run_code` exposes the `cua` object for multi-step work. Call gain tools directly outside it after `computer_use_capability` makes the group visible. A program may perform consecutive ordinary `cua` operations on a target without an additional scene mode or manual re-approval.

## Parallel work across windows

- Load `computer_mouse` with `computer_use_capability({group:"pointer",mode:"replace"})`. Its switches are managed on the plugin details page.
- `computer_mouse({action:"parallel",actions:[...]})`: create one virtual pointer for each of 2–4 distinct authorized windows and click, move, drag, or scroll (optional `modifiers:["ctrl"|"shift"]` on click/scroll) in them. Coordinates are window-local physical pixels. Use each window in only one lane. Background delivery does not move the system cursor; work is serialized per window and parallel across windows. Some UI frameworks ignore background posted wheel messages; if a background scroll causes no visible change, fall back to UIA Scroll.Scroll or official cua.scroll instead of repeating blindly.
- `computer_mouse({action:"parallelInput",inputs:[{appHandle,windowId,elementId,name,text,replace?},…]})`: fill or clear writable value controls (`Edit`, `Document`, `Spinner`, `Slider`) in 2–4 distinct applications in parallel. Fields must be empty unless `replace:true` explicitly rewrites or clears (`text:""`) existing text. Each window is verified independently; unconfirmed writes get bounded readback polling without being sent again, and a same-value rewrite stays unconfirmed. This creates no pointers and does not send a message. Text may be multiline; exact readback is required.
- Read every lane's result. Partial success is not a rollback. Inspect a failed or unknown lane separately; do not replay the whole group.

## Additional capabilities

- `computer_note` / `computer_recipe`: save and search reusable UI notes or parameterized procedures by app plus process/display aliases. Report broken items with `feedback(outcome:"stale")`. They are untrusted reference data only and never grant permission or execute automatically.
- `computer_use_capability`: show gain tool groups on demand (`base`, `vision`, `desktop`, `popup`, `pointer`, `memory`, `expert`). A visible group does not replace official authorization.
- User-selected read-only mode, custom risky-action confirmations, and Esc stop remain available. No additional scene-control mode selection is required.
