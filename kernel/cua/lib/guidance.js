//#region lib/types/guidance.js
/** Shared model instructions for native application and window operations. */
const hoverSignature = "mouseMove(target: string | [number, number], options?: { relative?: boolean })";
/** System-prompt section that carries the CUA operation guidance for one Agent. */
const CUA_PROMPT_SECTION_NAME = "computer-use:dsh-cua";
/** Dedicated slot for platform-specific simulated-input notes; providers replace it with their own text or an empty string. */
const PLATFORM_INPUT_NOTES = "{platform-input-notes}";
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
const COMMON_GUIDANCE = `Use cua for native apps. Check getCapabilities when the relevant capability is unknown or may have changed; do not repeat discovery already done in this task. All methods are async: every call returns a Promise, so await it even when a signature below looks synchronous. Locked or unverified sessions need a verified unlocked desktop before input. Honor per-app consent and revocation; do not change tools or selectors to evade denial. Never replay uncertain input.

${defaultDisruptionGuidance}

Call inspect(...values) to display selected observation results.

Preserve opaque appHandle, windowId and element IDs. JSON arguments must be finite JSON values. ActionResult preserves dispatched and the sampled foregroundChanged, and may include effectStatus: verified_effect (the stated postcondition only), dispatched_unverified, partial_unverified, not_dispatched, or unknown. A native dispatch, generic visual change or focus change is not proof of the task result. Use the host's next field; it does not grant authorization. An invoke result may carry a note explaining that a UI Automation pattern acceptance is not proof the control acted.

CuaAppInfo carries opaque id, displayName, nullable identity, isRunning and optional aliases, pid and discoverySource. Prefer the exact live entry when working with an existing window. Catalog entries, similar names or aliases do not identify the same app; no visible windows do not prove an app has stopped. Use a returned identity unchanged if needed to distinguish entries; if ambiguous, ask. Do not call getApp merely to inspect candidates: it can launch a stopped app.

Supported modifier names depend on the platform and the operation; see the platform guidance.

Setup and discovery:
- cua.getCapabilities() -> { platform: string, permissions: { accessibility: boolean, screenRecording: boolean }, appLevelAccessibility: boolean, systemInput: boolean, keyboard: ('app' | 'window')[], sessionLocked: boolean | null, methods: string[], apiMethods: string[], coordinateSpace: 'screenshot-pixels', browser: false } — inspect reported permissions, sessionLocked, methods, and keyboard scopes without requesting permissions. methods is the provider's low-level operation list (getState, listWindows, screenshot, ...), not the JavaScript object API names; apiMethods lists the object API below. In a cua_run_code session the cua object is a ready global; a shared PTC preset exposes only run_code and requires the bridge initialization from its provider prompt first. Then call the object API directly — cua.listApps(), app.getWindows(), window.getAccessibilityTree(), window.getScreenshot() — with no {method, params} wrapper. Only the raw tools.cua binding takes exactly one object {method, params}; params is required and is {} for a no-argument method.
- cua.listApps() -> CuaAppInfo[] — current provider window inventory, discoverySource: live.
- cua.findApps(query: string | null) -> CuaAppInfo[] — read-only catalog search, including stopped apps, discoverySource: catalog. Empty or null lists all; an excessive or whitespace-only query is rejected.
- cua.getState() -> { apps: CuaAppInfo[], browsers: [] } — return the running application list from listApps(), together with an empty browser list.
- cua.getApp(selector: string, options?: {runningOnly?: boolean}) -> App — select by the exact returned ID or identity and obtain authorization. Default behavior can launch a stopped app. For an existing window use runningOnly:true; if it stopped the host returns APP_NOT_RUNNING without launching. Neither mode reads the tree or activates the window.
- app.getWindows() -> { windowId: string, appName: string, title: string, bounds: { x: number, y: number, width: number, height: number }, isOnScreen: boolean, onCurrentSpace: boolean | null }[] — enumerate windows with global native bounds; null onCurrentSpace means unknown Space membership.
- app.waitForWindows(rows => boolean, {timeoutMs:2000}) and window.waitForTree(({tree}) => boolean, {timeoutMs:1500}) -> {matched,value}. Use a synchronous test for the expected result. These bounded reads never replay a dispatch. On timeout inspect the last sample.
- app.getWindow(windowId: string) -> Promise<Window> — select a window by an ID from getWindows without reading the accessibility tree. Always await app.getWindow(windowId): like every object method it returns a Promise; an unawaited value is not a Window. Use IDs from the intended app; window validation follows platform rules.
- app.launch() -> ActionResult — use only when the task requires a new application instance. To work with the app selected by cua.getApp(), use the returned App directly, for example with app.getWindows().
- app.activate() -> ActionResult — request explicit foreground activation; use only when foreground access is required.
- app.show() -> { dispatched: boolean, windowId: string | null, foregroundChanged: boolean | null } — show an application window. Use the returned windowId to select it.
- window.show() -> { dispatched: boolean, windowId: string | null, foregroundChanged: boolean | null } — show the specified window.

## Accessibility tree
Available at app or window level depending on the platform.

Read getAccessibilityTree explicitly before using element ids. Selection and screenshots do not read or replace the current accessibility snapshot. Element ids are opaque strings from the latest successful tree; the object facade keeps distinct readable snapshots for each window, a new read replaces that window's snapshot, and a failed read invalidates it. Repeated strings can appear for different elements, so do not reuse an old id blindly, and element operations do not fall back to pointer input or typing.
- getAccessibilityTree(options?: { includeMenus?: boolean, details?: boolean, showDiff?: boolean, maxElements?: number, maxDepth?: number }) -> string — set the node count or depth for one read. Omitted limits use the provider settings. includeMenus expands menu contents and details adds identifiers, native bounds, and complete action names.
- listActions(elementId: string) -> string[] — list the actions an element advertises.
- getActionSchema(action: string) -> JSON Schema — query the parameter schema for an action.
- invoke(elementId: string) -> ActionResult — asks the control's UI Automation default action (Invoke, else SelectionItem, else Toggle) and sends no pointer input. Prefer click(elementId) for ordinary buttons. listActions reports advertised patterns, not proof that Invoke() acts: a provider can accept it and do nothing. dispatched:true here means only that the pattern call returned (effectStatus: dispatched_unverified); read fresh state. If the expected state is unchanged, do not repeat invoke — for an ordinary button, click(elementId) from the fresh tree uses a different pointer route. Never automatically replay a dispatched action.
- performAction(elementId: string, action: string, argument?: JsonValue) -> ActionResult — perform an observed action with an optional direct JSON argument.
- setValue(elementId: string, value: JsonValue) -> ActionResult — replace the whole value; may flatten formatting or skip edit events.
- selectText(elementId: string, text: string, options?: { prefix?: string, suffix?: string, selectionType?: 'text' | 'cursor_before' | 'cursor_after' }) -> ActionResult — select one literal occurrence or place the cursor beside it, using adjacent context to disambiguate.

## Screenshots
Use an explicit window for screenshots.
- getScreenshot() -> Image — capture the selected window as a stored image with readonly attachmentId, path, width, and height. Pass selected screenshots to inspect(...values) to display them; read the window ID from window.windowId.

## Simulated mouse
Use an explicit window for pointer input. Before coordinate input, including relative coordinates, obtain a successful getAccessibilityTree observation covering that window or take its screenshot. Absolute pixel coordinates require a returned screenshot. Call window.click([x,y], options), not click(x,y).
- ${hoverSignature} -> { dispatched: boolean, foregroundChanged?: boolean | null, hoverRoute: 'accessibility' | 'system-pointer' | 'window-message', systemPointerMoved: boolean } — request a mouse move to the target without pressing a button; inspect hoverRoute and systemPointerMoved, and expect no automatic pointer restoration.
- toggleMouse(mouseButton: 'left' | 'right' | 'middle', direction: 'down' | 'up') -> ActionResult — press or release the specified mouse button at the current pointer position without moving it. No coordinates are accepted. Send 'up' to release a held button immediately.
- click(target: string | [number, number], options?: { mouseButton?: 'left' | 'right' | 'middle', clickCount?: 1 | 2, modifiers?: Modifier[], holdMs?: number, relative?: boolean }) -> ActionResult — click an element id or point, or perform a left-button double-click; holdMs controls the press duration of each press.
- window.revealListItem({container,role,name,x,y,deltaLinesY?,maxSteps?}) — JS only. Exact item; container={role,name} or ancestor chain. x,y: inner point in window thousandths. Scrolls with observed progress; found returns an ID, never clicks.
- scroll(options: { x: number, y: number, deltaLinesX: number, deltaLinesY: number, relative?: boolean }) -> ActionResult — scroll at a point; deltas are integers from -10 to 10 with at least one nonzero, and positive values reveal content above or left.
- drag(from: [number, number], to: [number, number], options?: { mouseButton?: 'left' | 'right' | 'middle', modifiers?: Modifier[], relative?: boolean }) -> ActionResult — drag between two points of one window.

A string target is an element id; coordinate targets are [x, y] and are pixels in the latest returned screenshot by default. With relative: true they are integer thousandths of the window width and height from 0 to 999, based on the current accessibility observation or screenshot. Left clicks support one or two presses; right and middle clicks support one. For blocked input, follow the host's next field. Do not use another mode or handover to evade refusal or uncertain input.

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
		return (signature.includes("options:") || signature.includes("options?:") ? signature.replace(" }", ", useSystemInput?: boolean }") : `${signature}, options?: { useSystemInput?: boolean }`) + entry.slice(end);
	});
	if (catalog.includes(defaultDisruptionGuidance)) return catalog.replace(defaultDisruptionGuidance, `${disruptionGuidance(true)}\n\n${systemInputApproval}`);
	return `${catalog}\n\n${systemInputApproval}`;
}
//#endregion
export { COMMON_GUIDANCE, CUA_PROMPT_SECTION_NAME, PLATFORM_INPUT_NOTES, withHeldInputGuidance, withSystemInputGuidance };
