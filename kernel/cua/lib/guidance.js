//#region lib/types/guidance.js
/** Shared model instructions for native application and window operations. */
const hoverSignature = "mouseMove(target: string | [number, number], options?: { normalized?: boolean, moveBy?: true })";
/** System-prompt section that carries the CUA operation guidance for one Agent. */
const CUA_PROMPT_SECTION_NAME = "computer-use:dsh-cua";
/** Dedicated slot for platform-specific simulated-input notes; providers replace it with their own text or an empty string. */
const PLATFORM_INPUT_NOTES = "{platform-input-notes}";
/** Shared motion instructions for the object API and raw tool schema. */
const MOTION_DESCRIPTION = "Use signed 32-bit integers for [dx, dy]. Positive x moves right and positive y moves down. Using moveBy and normalized together is not supported.";
const systemInputApproval = "System keyboard or mouse input is the most disruptive option (level 1). Pass useSystemInput: true only when less disruptive actions cannot complete the task. Omitting the option or passing false uses the provider default. When approval is enabled, the first explicit system input requests permission; otherwise it executes immediately. The approval question interrupts the user; approval or refusal lasts until this session closes or DSH restarts. Approval does not change later calls: pass true on each system operation. If the user dismisses the request, ask again only if they request it. Wait for an outstanding request to finish. Subagents cannot request system input.";
function disruptionGuidance(systemInput) {
	return `Computer Use actions have four levels of disruption:

1. **Level 1 — System input.** The action uses the system mouse or keyboard and can interrupt the user’s own input. ${systemInput ? "You can request system input." : "System input is disabled by the user in Computer Use settings, so you cannot request it."}
2. **Level 2 — Foreground focus.** Activating the target app takes focus from the user’s current window. This does not prompt for approval.
3. **Level 3 — Background window restore.** Restoring a minimized window changes the desktop layout without taking focus. Other windows may still cover it.
4. **Level 4 — No interruption.** The action runs in the background without restoring a window, taking focus, or using the system mouse or keyboard.

Use the least disruptive action that can complete the task. Start in the background. For an ordinary identified button, use click(id) from the current accessibility tree rather than a coordinate click: click(id) uses a pointer gesture at the element centre. Do not choose invoke merely because listActions advertises Invoke: a Windows UI Automation provider can expose InvokePattern and accept Invoke() without any effect. Use invoke, setValue or performAction only when current evidence confirms that the specific action matches the intended effect. invoke does not request the user's pointer, but the app may still change focus. If a minimized window must be visible, use window.show() to restore it in the background (level 3) and check its state. Use app.activate() only when the operation needs the foreground (level 2); explain the focus change first.`;
}
const defaultDisruptionGuidance = disruptionGuidance(false);
/** Async method catalog with consent and observation rules, grouped by observation, mouse, and keyboard. */
const COMMON_GUIDANCE = `Use cua for native apps. Check getCapabilities if unknown or changed. Repeat discovery only on owner changes or stale evidence. All methods are async: every call returns a Promise, so await it even when a signature below looks synchronous. Locked or unverified sessions need a verified unlocked desktop before input. Honor per-app consent and revocation; do not change tools or selectors to evade denial. Never replay uncertain input.

${defaultDisruptionGuidance}

Call inspect(...values) to display selected observation results.

Preserve opaque handles and IDs. Use finite JSON arguments. ActionResult: dispatched, sampled foregroundChanged, optional effectStatus (verified_effect for the stated condition only, dispatched_unverified, partial_unverified, not_dispatched, unknown). Dispatch, focus or visual change alone never proves success. next is guidance, not authorization.

CuaAppInfo: id, displayName, nullable identity, isRunning, aliases?, pid?, discoverySource?. Use live IDs, not names/aliases; ask if ambiguous. No windows need not mean stopped. APP_NOT_FOUND: refresh discovery; never guess.

See platform modifiers.

Setup and discovery:
- cua.getCapabilities() -> { platform: string, permissions: { accessibility: boolean, screenRecording: boolean }, appLevelAccessibility: boolean, systemInput: boolean, keyboard: ('app' | 'window')[], sessionLocked: boolean | null, methods: string[], apiMethods: string[], coordinateSpace: 'screenshot-pixels', browser: false } — read without requesting permissions. methods is the provider's low-level operation list; apiMethods lists the object API below. In a cua_run_code session the cua object is a ready global; a shared PTC preset exposes only run_code; use the initialized cua global when present, otherwise follow its provider prompt (shared pointer operations need both resolvers; the dedicated entry has no pointer binding). Only raw tools.cua takes {method, params}; use {} for empty params.
- cua.listApps() -> CuaAppInfo[] — live window owners. cua.waitForApps(rows => boolean,{timeoutMs:2000}) polls listApps only, never selects.
- cua.findApps(query: string | null) -> CuaAppInfo[] — read-only catalog (includes stopped apps); also accepts {query:"App"} with no other fields. Empty string/null lists all; excessive or whitespace-only search rejects.
- cua.getState() -> { apps: CuaAppInfo[], browsers: [] } via listApps().
- cua.getApp(selector: string, options?: {runningOnly?: boolean}) -> App — select with consent, not a probe. For existing apps use exact live row.id with {runningOnly:true} (APP_NOT_RUNNING: not launched); otherwise may launch. No tree read or activation.
- app.getWindows() -> { windowId: string, appName: string, title: string, bounds: { x: number, y: number, width: number, height: number }, isOnScreen: boolean, onCurrentSpace: boolean | null }[] — enumerate windows with global native bounds; null onCurrentSpace means unknown Space membership.
- app.waitForWindows(rows => boolean, {timeoutMs:2000}) and window.waitForTree(({tree,truncated,hasUnreadableElements,diffRequested,superseded}) => boolean, {timeoutMs:1500}) -> {matched,value}. timeoutMs: integer 0..10000 ms. Synchronous read predicates; superseded trees never match. For absence require !truncated && !hasUnreadableElements && !diffRequested with options covering the target. On timeout inspect the last sample; no write replay.
- app.getWindow(windowId: string) -> Promise<Window> — await an observed ID; re-read tree on switch. window.target is its frozen {appHandle,windowId}.
- app.launch() -> ActionResult — only for an intended new instance.
- app.activate() -> ActionResult — request explicit foreground activation; use only when foreground access is required.
- app.show() -> { dispatched: boolean, windowId: string | null, foregroundChanged: boolean | null } — show an application window. Use the returned windowId to select it.
- window.show() -> { dispatched: boolean, windowId: string | null, foregroundChanged: boolean | null } — show the specified window.

## Accessibility tree
Available at app or window level depending on the platform.

Use IDs only from the latest successful getAccessibilityTree on this window. A new read replaces that snapshot; failure invalidates it. IDs can repeat. Selection/screenshots give no IDs. Element actions never fall back to typing or pointer input.
- getAccessibilityTree(options?: { includeMenus?: boolean, details?: boolean, showDiff?: boolean, maxElements?: number, maxDepth?: number }) -> string — set the node count or depth for one read. Omitted limits use the provider settings. includeMenus expands menu contents and details adds identifiers, native bounds, and complete action names.
- window.sequence([{ready,act,done}],{timeoutMs:2000}) -> {matched,results}. Full detailed trees. Pure sync ready(tree)/done(tree) booleans. Skip done; if ready, act(tree) returns ONE same-window ActionResult promise. Poll only done, reuse matched tree. Stop on incomplete state, focus change, uncertainty or error.
- listActions(elementId: string) -> string[] — list the actions an element advertises.
- getActionSchema(action: string) -> JSON Schema — query the parameter schema for an action.
- invoke(elementId: string) -> ActionResult — requests the UIA default action (Invoke, else SelectionItem, else Toggle) without pointer input. Prefer click(elementId) for ordinary buttons. InvokePattern can return dispatched_unverified without effect. Verify the expected change, including new dialogs. An unchanged view is not proof of failure. Never automatically replay a dispatched action.
- performAction(elementId: string, action: string, argument?: JsonValue) -> ActionResult — perform an observed action with an optional direct JSON argument.
- setValue(elementId: string, value: JsonValue) -> ActionResult — replace the whole value; may flatten formatting or skip edit events.
- selectText(elementId: string, text: string, options?: { prefix?: string, suffix?: string, selectionType?: 'text' | 'cursor_before' | 'cursor_after' }) -> ActionResult — select one literal occurrence or place the cursor beside it, using adjacent context to disambiguate.

## Screenshots
Use an explicit window for screenshots.
- getScreenshot() -> Image — capture the selected window as a stored image with readonly attachmentId, path, width, and height. Pass selected screenshots to inspect(...values) to display them; read the window ID from window.windowId.

## Simulated mouse
Use an explicit window for pointer input. Pixel positions require a screenshot. Normalized positions require getAccessibilityTree or a screenshot of that window. For relative motion, mouseMove([dx, dy], { moveBy: true }) needs neither. Call window.click([x,y], options), not click(x,y).
- ${hoverSignature} -> { dispatched: boolean, foregroundChanged?: boolean | null, hoverRoute: 'accessibility' | 'system-pointer' | 'window-message', systemPointerMoved: boolean } — With moveBy: true, no screenshot or accessibility tree is required. ${MOTION_DESCRIPTION} hoverRoute identifies delivery. systemPointerMoved reports requested pointer movement, not the final position. Later calls do not restore it.
- toggleMouse(mouseButton: 'left' | 'right' | 'middle', direction: 'down' | 'up') -> ActionResult — press or release the specified mouse button at the current pointer position without moving it. No coordinates are accepted. Send 'up' to release a held button immediately.
- click(target: string | [number, number], options?: { mouseButton?: 'left' | 'right' | 'middle', clickCount?: 1 | 2, modifiers?: Modifier[], holdMs?: number, normalized?: boolean }) -> ActionResult — click an element id or point, or perform a left-button double-click; holdMs controls the press duration of each press.
- window.revealListItem({container,role,name,x,y,normalized?,pointerId?,deltaLinesY?,maxSteps?}) — JS only, exact item; container={role,name} or ancestor chain. x/y window thousandths; shared PTC existing same-window pointerId, physical pixels normalized:false, no system fallback. deltaLinesY signed integer (-1 default) or 'autoDown'/'autoUp' (continuous overlap, one edge ScrollIntoView (advertised), same owner, fresh trees, no fallback). Clips scroll viewports; Menu/MenuBar/MenuItem reads menu tree. Returns settled ID, never clicks. Observe selection.selected: already true needs no click for pure membership, not exclusive selection/activation. SelectionItem is advertised only; listActions(id) may expose an action that changes foreground. For tight DPI rows, pass returned screenPoint unchanged to same-window computer_mouse({action:"click",pointerId,appHandle,windowId,screenPoint}) if enabled (no x/y). It is global physical geometry, not a receipt; read back actual selection.
- scroll(options: { x: number, y: number, deltaLinesX: number, deltaLinesY: number, normalized?: boolean }) -> ActionResult — scroll at a point; deltas are integers from -10 to 10 with at least one nonzero, and positive values reveal content above or left. On Windows official scroll uses the system pointer; no useSystemInput argument.
- drag(from: [number, number], to: [number, number], options?: { mouseButton?: 'left' | 'right' | 'middle', modifiers?: Modifier[], normalized?: boolean }) -> ActionResult — drag between two points of one window.

A string target is an element id; coordinate targets are [x, y] and are pixels in the latest returned screenshot by default. With normalized: true they are integer thousandths of the window width and height from 0 to 999, based on the current accessibility observation or screenshot. Left clicks support one or two presses; right and middle clicks support one. For blocked input, follow the host's next field. Do not use another mode or handover to evade refusal or uncertain input.

## Simulated keyboard
Available at app or window level depending on the platform.
- typeText(text: string) -> ActionResult — type literal text at the app's current focus; line endings send Return and tabs send Tab.
- paste(text: string, options?: { format?: 'text' | 'html' }) -> ActionResult — deliver text or HTML through the app's Paste command, restoring prior clipboard contents unless another writer changes them; a Paste failure is surfaced without substituting typeText, and PASTE_NOT_CONSUMED means inspect before any retry.
- pressKey(key: string, modifiers?: Modifier[]) -> ActionResult — press and release one complete keystroke. For example pressKey('Tab', ['shift']) or pressKey('+'). Key names are platform-defined strings. Pass key and modifiers separately; do not pack them into a chord string.
- sendKeyEvent(key: string, direction: 'down' | 'up') -> ActionResult — send one key-down or key-up event; key accepts a single key name, including a modifier.

${PLATFORM_INPUT_NOTES}click, drag, and pressKey are convenience operations; sendKeyEvent, mouseMove, and toggleMouse are primitive operations. For complex action combinations, decompose convenience operations into sequences of primitive operations supported by the current platform.`;
/** Add held-input behavior where the provider supplies native ownership and cleanup.
* @param guidance - Provider instructions including the shared operation catalog.
* @returns Instructions for a provider with held-input state support.
*/
function withHeldInputGuidance(guidance) {
	return guidance.replace("click, drag, and pressKey are convenience operations;", `Explicit downs from sendKeyEvent and toggleMouse remain held across programs and turns until an explicit up releases them through the same target. After a successful run_code or cua_run_code, a system reminder lists any remaining keys and mouse buttons, their targets and input modes. No reminder is added when none remain. Program failure, a received cancellation, connection closure, and disposal release owned inputs together in reverse dispatch order. After a DSH stop, the next CUA operation waits for any pending cleanup. A client pause between completed MCP calls is not observable by the server, so held input can remain pressed. pressKey, typeText, click, and complete drag release their own inputs within the operation.

click, drag, and pressKey are convenience operations;`);
}
/**
* Describe the system-input option for a provider that declares the capability.
* @param guidance Provider instructions including the shared operation catalog.
* @returns The capability-specific signature and permission instructions.
*/
function withSystemInputGuidance(guidance) {
	const methods = new Set([
		"mouseMove",
		"toggleMouse",
		"click",
		"drag",
		"pressKey",
		"sendKeyEvent"
	]);
	const catalog = guidance.replace(/^- ([\w.]+)\(.*$/gm, (entry, method) => {
		if (!methods.has(method)) return entry;
		const end = entry.indexOf(") -> ");
		if (end < 0) throw new Error(`System input guidance is missing the result separator for ${method}`);
		const signature = entry.slice(0, end);
		const extended = signature.includes("options:") || signature.includes("options?:") ? signature.replace(" }", ", useSystemInput?: boolean }") : `${signature}, options?: { useSystemInput?: boolean }`;
		const motion = method === "mouseMove" ? " For moveBy, match useSystemInput to the held mouse button." : "";
		return extended + entry.slice(end) + motion;
	});
	if (catalog.includes(defaultDisruptionGuidance)) return catalog.replace(defaultDisruptionGuidance, `${disruptionGuidance(true)}\n\n${systemInputApproval}`);
	return `${catalog}\n\n${systemInputApproval}`;
}
//#endregion
export { COMMON_GUIDANCE, CUA_PROMPT_SECTION_NAME, PLATFORM_INPUT_NOTES, withHeldInputGuidance, withSystemInputGuidance };
