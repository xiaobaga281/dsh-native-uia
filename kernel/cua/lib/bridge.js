import { Buffer } from "node:buffer";
import { z } from "../../zod/index.js";
import { CUA_EFFECT_STATUSES } from "../../../src/cua-action-outcome.js";
import { CUA_NEXT_VALUES } from "../../../src/dispatch-classification.js";
import { revealListItem } from "../../../src/virtual-list.js";
//#region lib/types/protocol.js
/** JSON validation shared by model tool admission and the native object facade. */
const windowId = z.string().min(1);
const pixelDimension = z.number().int().positive().max(2 ** 32 - 1);
const point = z.number().nonnegative();
const relativePoint = z.number().int().min(0).max(999);
const traversalLimit = z.number().min(1).multipleOf(1);
const nativeTraversalLimits = z.object({
	maxElements: z.number().int().min(1).max(1e4),
	maxDepth: z.number().int().min(1).max(100)
}).strict();
const app = { appHandle: z.string().min(1) };
const pointer = {
	mouseButton: z.enum([
		"left",
		"right",
		"middle"
	]).optional(),
	modifiers: z.array(z.enum([
		"command",
		"control",
		"ctrl",
		"option",
		"alt",
		"shift",
		"win",
		"fn"
	])).optional()
};
const click = {
	...pointer,
	clickCount: z.union([z.literal(1), z.literal(2)]).optional(),
	holdMs: z.number().int().nonnegative().optional().describe("Milliseconds between each mouse press and release; omitted for an ordinary click.")
};
const window = {
	...app,
	windowId
};
const jsonValue = z.json();
/** Provider-issued element reference from an accessibility observation. */
const elementId = z.string().min(1).describe("Opaque string defined by the platform provider, valid for at least the lifetime of one snapshot.");
const snapshot = {
	...app,
	windowId: windowId.optional(),
	snapshotId: z.string().min(1),
	elementId
};
const coordinate = {
	...window,
	snapshotId: z.string().min(1).optional(),
	x: point,
	y: point
};
const absoluteCoordinate = {
	...coordinate,
	relative: z.literal(false).optional().describe("Omitted or false uses pixels in the latest screenshot returned by this tool.")
};
const relativeCoordinate = {
	...coordinate,
	relative: z.literal(true).describe("Use integer thousandths of the window width and height, from 0 to 999."),
	x: relativePoint,
	y: relativePoint
};
const bounds = z.object({
	x: z.number(),
	y: z.number(),
	width: z.number().nonnegative(),
	height: z.number().nonnegative()
});
const operation = (method, params) => z.object({
	method: z.literal(method),
	params: z.object(params).strict()
}).strict();
const imageBase64 = z.string().min(1).refine((value) => Buffer.from(value, "base64").toString("base64") === value, { message: "Expected canonical base64 image data" });
/** Shared hover target variants. Providers may add options without replacing a target or its coordinate mode. */
const MouseMoveTargets = [
	z.object(snapshot).strict(),
	z.object(absoluteCoordinate).strict(),
	z.object(relativeCoordinate).strict()
];
const dragTargets = [z.object({
	...window,
	...pointer,
	snapshotId: z.string().min(1).optional(),
	relative: z.literal(false).optional(),
	fromX: point,
	fromY: point,
	toX: point,
	toY: point
}).strict(), z.object({
	...window,
	...pointer,
	snapshotId: z.string().min(1).optional(),
	relative: relativeCoordinate.relative,
	fromX: relativePoint,
	fromY: relativePoint,
	toX: relativePoint,
	toY: relativePoint
}).strict()];
const systemInputOption = { useSystemInput: z.boolean().optional().describe("True sends system keyboard or mouse input and presses any requested keyboard modifiers. Omitted or false uses the provider default.") };
const toggle = z.object({
	...window,
	mouseButton: pointer.mouseButton.unwrap(),
	direction: z.enum(["down", "up"])
}).strict();
function requestSchema(input) {
	return z.discriminatedUnion("method", [
		operation("getCapabilities", {}),
		operation("listApps", {}),
		operation("findApps", { query: z.string().nullable() }),
		operation("getApp", { selector: z.string().min(1), runningOnly: z.boolean().optional() }),
		operation("launchApp", app),
		operation("activate", app),
		operation("show", {
			...app,
			windowId: windowId.optional()
		}),
		operation("listWindows", app),
		operation("getState", {
			...app,
			windowId: windowId.optional(),
			includeMenus: z.boolean().optional().describe("Expand menu contents; omitted or false shows menu-bar entries only."),
			details: z.boolean().optional().describe("Include identifiers, global native bounds and complete action names."),
			showDiff: z.boolean().optional().describe("Request changes since the previous comparable tree. Omit or pass false to request the full tree."),
			maxElements: traversalLimit.optional().describe("Maximum nodes to visit on this read. Omission uses the provider setting."),
			maxDepth: traversalLimit.optional().describe("Maximum depth to traverse on this read. Omission uses the provider setting.")
		}),
		operation("listActions", snapshot),
		operation("getActionSchema", { action: z.string().min(1) }),
		operation("performAction", {
			...snapshot,
			action: z.string().min(1),
			argument: jsonValue.optional()
		}),
		operation("invoke", snapshot),
		z.object({
			method: z.literal("toggleMouse"),
			params: toggle.extend(input)
		}).strict(),
		z.object({
			method: z.literal("mouseMove"),
			params: z.union(MouseMoveTargets.map((target) => target.extend(input)))
		}).strict(),
		z.object({
			method: z.literal("click"),
			params: z.union([
				z.object({
					...snapshot,
					...click,
					...input
				}).strict(),
				z.object({
					...absoluteCoordinate,
					...click,
					...input
				}).strict(),
				z.object({
					...relativeCoordinate,
					...click,
					...input
				}).strict()
			])
		}).strict(),
		operation("setValue", {
			...snapshot,
			value: jsonValue
		}),
		operation("selectText", {
			...snapshot,
			text: z.string().min(1),
			prefix: z.string().optional(),
			suffix: z.string().optional(),
			selectionType: z.enum([
				"text",
				"cursor_before",
				"cursor_after"
			]).optional()
		}),
		operation("typeText", {
			...app,
			windowId: windowId.optional(),
			text: z.string()
		}),
		operation("paste", {
			...app,
			windowId: windowId.optional(),
			text: z.string(),
			format: z.enum(["text", "html"]).optional()
		}),
		operation("pressKey", {
			...app,
			...input,
			windowId: windowId.optional(),
			key: z.string().min(1),
			modifiers: z.array(z.string()).optional()
		}),
		operation("sendKeyEvent", {
			...app,
			...input,
			windowId: windowId.optional(),
			key: z.string().min(1),
			direction: z.enum(["down", "up"])
		}),
		z.object({
			method: z.literal("scroll"),
			params: z.union([z.object({
				...absoluteCoordinate,
				deltaLinesX: z.number().int().min(-10).max(10),
				deltaLinesY: z.number().int().min(-10).max(10)
			}).strict(), z.object({
				...relativeCoordinate,
				deltaLinesX: z.number().int().min(-10).max(10),
				deltaLinesY: z.number().int().min(-10).max(10)
			}).strict()])
		}).strict(),
		z.object({
			method: z.literal("drag"),
			params: z.union(dragTargets.map((target) => target.extend(input)))
		}).strict(),
		operation("screenshot", window)
	]);
}
/** Portable operations for providers without explicit system-input selection. */
const Request = requestSchema({});
requestSchema(systemInputOption);
z.object({
	durationMs: z.number().int().min(1).max(5e3),
	steps: z.number().int().min(1).max(240)
}).strict(), z.object({
	maxClipboardBytes: z.number().int().min(1024),
	pasteReadTimeoutMs: z.number().int().min(1).max(2 ** 31 - 1),
	...nativeTraversalLimits.shape
}).strict(), z.object({ maxAppMatches: z.number().int().min(1).max(1e3) }).strict();
operation("permissionStatus", {}), operation("applicationIcons", { paths: z.array(z.string().min(1)) }), operation("requestPermission", { permission: z.enum(["accessibility", "screenRecording"]) }), operation("openPermissionSettings", { permission: z.enum(["accessibility", "screenRecording"]) }), operation("getHeldInputs", {}), operation("releaseHeldInputs", {});
/** Application selection returned only after a successful app selection. */
const AppResult = z.object({
	appHandle: z.string().min(1).transform((value) => value),
	name: z.string(),
	bundleId: z.string().optional(),
	running: z.boolean()
});
const processId = z.number().int().positive().max(2 ** 31 - 1);
const appProcess = z.discriminatedUnion("isRunning", [z.object({
	isRunning: z.literal(true),
	pid: processId.optional()
}), z.object({ isRunning: z.literal(false) })]);
const appIdentity = z.string().min(1).nullable();
const discoveryMetadata = {
	discoverySource: z.enum(["live", "catalog"]).optional(),
	aliases: z.array(z.string()).optional()
};
/** Native list records before application names and identifiers are normalized. */
const NativeAppsResult = z.array(z.intersection(z.union([appProcess, z.object({
	isRunning: z.literal(true).default(true),
	pid: processId
})]), z.object({
	id: z.string().min(1).optional(),
	identity: appIdentity,
	name: z.string(),
	bundleId: z.string().optional(),
	...discoveryMetadata
})));
/** Application discovery records with opaque selectors distinguishing applications sharing an id. */
const AppsResult = z.array(z.intersection(appProcess, z.object({
	id: z.string().min(1),
	identity: appIdentity,
	displayName: z.string(),
	...discoveryMetadata
})));
/** Current windows and their global native bounds. */
const WindowsResult = z.array(z.object({
	windowId,
	appName: z.string(),
	title: z.string(),
	bounds,
	isOnScreen: z.boolean(),
	onCurrentSpace: z.boolean().nullable()
}));
/** Observed state for the selected application or window. */
const StateResult = z.object({
	appHandle: z.string().min(1).transform((value) => value),
	windowId: windowId.nullable(),
	focusedWindowId: windowId.nullable().optional(),
	snapshotId: z.string().min(1).transform((value) => value),
	tree: z.string(),
	windows: WindowsResult,
	truncated: z.boolean(),
	hasUnreadableElements: z.boolean().optional()
});
/** Provider-defined action names for one element, including attribute-setting operations; an element may advertise none. */
const ActionNamesResult = z.array(z.string());
/** Validates CUA response fields and JSON values; native providers own the nested schema definitions. */
const ActionSchemaResult = z.object({
	type: z.literal("object"),
	properties: z.object({ argument: z.record(z.string(), jsonValue) }).strict(),
	required: z.union([z.tuple([]), z.tuple([z.literal("argument")])]),
	additionalProperties: z.literal(false)
}).strict().transform((schema) => schema);
z.object({
	mimeType: z.literal("image/png"),
	data: imageBase64,
	pixelWidth: pixelDimension,
	pixelHeight: pixelDimension,
	windowId,
	bounds: bounds.extend({
		width: z.number().positive(),
		height: z.number().positive()
	}),
	coordinateSpace: z.enum(["window-points", "window-pixels"])
}).extend({
	mimeType: z.enum([
		"image/png",
		"image/jpeg",
		"image/webp",
		"image/gif"
	]),
	coordinateSpace: z.literal("screenshot-pixels")
});
/** Permissions are reported without opening system permission dialogs. */
const CapabilitiesResult = z.object({
	platform: z.string(),
	permissions: z.object({
		accessibility: z.boolean(),
		screenRecording: z.boolean()
	}),
	/** Whether the provider supports application-level accessibility observations. */
	appLevelAccessibility: z.boolean(),
	/** Whether mouseMove, toggleMouse, click, drag, pressKey, and sendKeyEvent accept explicit system input. */
	systemInput: z.boolean().default(false),
	/** Scopes that support keyboard input. */
	keyboard: z.array(z.enum(["app", "window"])),
	sessionLocked: z.boolean().nullable(),
	methods: z.array(z.string()),
	/** JavaScript object API names. `methods` stays the provider's low-level operation list. */
	apiMethods: z.array(z.string()).optional(),
	coordinateSpace: z.literal("screenshot-pixels"),
	browser: z.literal(false)
});
/** Native submission and independently verified target effect are separate observations. */
const ActionResult = z.object({
	dispatched: z.boolean(),
	foregroundChanged: z.boolean().nullable().optional(),
	effectStatus: z.enum(CUA_EFFECT_STATUSES).optional(),
	next: z.enum(CUA_NEXT_VALUES).optional(),
	note: z.string().optional()
});
/** Hover reports whether the selected route moved the user's system pointer. */
const HoverResult = ActionResult.extend({
	hoverRoute: z.enum([
		"accessibility",
		"system-pointer",
		"window-message"
	]),
	systemPointerMoved: z.boolean()
});
/** Background restoration dispatch and sampled foreground changes; null means the observation was unavailable. */
const ShowResult = ActionResult.extend({
	windowId: windowId.nullable(),
	foregroundChanged: z.boolean().nullable()
});
z.string().max(65536).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/);
//#endregion
//#region lib/types/api.js
function requestIssueMessage(issues, parent = []) {
	return [...new Set(issues.map((issue) => {
		const path = [...parent, ...issue.path];
		if (issue.code === "invalid_union") {
			const fewest = Math.min(...issue.errors.map((branch) => branch.length));
			return [...new Set(issue.errors.filter((branch) => branch.length === fewest).map((branch) => requestIssueMessage(branch, path)))].join(" or ");
		}
		const fields = path.slice(1);
		if (issue.code === "unrecognized_keys") return `${issue.keys.map((key) => [...fields, key].join(".")).join(", ")}: not accepted for these arguments`;
		return `${fields.join(".")}: ${issue.message}`;
	}))].join("; ");
}
function validatedCall(dispatch) {
	return (method, params, options) => {
		const request = Request.safeParse({
			method,
			params
		});
		if (!request.success) throw new Error(`${method} ${requestIssueMessage(request.error.issues)}`);
		if (options) {
			const extra = Object.entries(options).filter(([key, value]) => value !== void 0 && !MouseMoveTargets.some((target) => Object.hasOwn(target.shape, key)));
			Object.assign(request.data.params, Object.fromEntries(extra));
		}
		return dispatch(request.data);
	};
}
/** JavaScript methods available in cua_run_code. These are object APIs, not wire `methods`. */
const CUA_API_METHODS = Object.freeze([
	"cua.getCapabilities", "cua.listApps", "cua.findApps", "cua.getState", "cua.getApp",
	"app.show", "app.getAccessibilityTree", "app.waitForTree", "app.listActions", "app.getActionSchema",
	"app.performAction", "app.invoke", "app.setValue", "app.selectText", "app.typeText", "app.paste",
	"app.pressKey", "app.sendKeyEvent", "app.launch", "app.activate", "app.getWindows",
	"app.waitForWindows", "app.getWindow",
	"window.show", "window.getAccessibilityTree", "window.waitForTree", "window.listActions", "window.getActionSchema",
	"window.performAction", "window.invoke", "window.setValue", "window.selectText", "window.typeText", "window.paste",
	"window.pressKey", "window.sendKeyEvent", "window.getScreenshot", "window.mouseMove", "window.toggleMouse",
	"window.click", "window.revealListItem", "window.scroll", "window.drag"
]);
/**
* Create app/window objects using the caller's authorized program dispatcher.
* @param dispatch - Current tool authority; screenshots resolve to program Images and rejections propagate without retries.
* @returns Objects independent of variable storage and evaluator lifecycle.
*/
function createCuaApi(dispatch) {
	const call = validatedCall(dispatch);
	const objects = createCuaObjects(call);
	const api = {
		async getCapabilities() {
			return {
				...CapabilitiesResult.parse(await call("getCapabilities", {})),
				apiMethods: [...CUA_API_METHODS]
			};
		},
		async listApps() {
			return NativeAppsResult.parse(await call("listApps", {})).map(({ id, name, bundleId, ...state }) => {
				return {
					id: id ?? (bundleId || (state.isRunning && state.pid !== void 0 ? String(state.pid) : name)),
					displayName: name,
					...state,
					discoverySource: "live"
				};
			});
		},
		async findApps(query) {
			return AppsResult.parse(await call("findApps", { query })).map(record => ({ ...record, discoverySource: "catalog" }));
		},
		async getState() {
			return {
				apps: await api.listApps(),
				browsers: []
			};
		},
		async getApp(selector, options) {
			const request = Request.safeParse({
				method: "getApp",
				params: { selector, ...options?.runningOnly === void 0 ? {} : { runningOnly:options.runningOnly } }
			});
			if (!request.success) throw new Error(`getApp ${requestIssueMessage(request.error.issues)}`);
			const current = await api.getCapabilities();
			const { appHandle } = AppResult.parse(await call("getApp", request.data.params));
			return objects.createCuaApp(appHandle, current);
		}
	};
	return api;
}
// Poll only read operations. A timeout never repeats or upgrades an action receipt.
async function waitForObservation(read, matches, timeoutMs) {
	if (typeof matches!=="function" || !Number.isInteger(timeoutMs) || timeoutMs<0 || timeoutMs>10000)
		throw new TypeError("Expected a synchronous predicate and a timeout of 0..10000 ms");
	const until=Date.now()+timeoutMs;
	for (let delay=60;;delay=Math.min(400,delay*2)) {
		const value=await read();
		const matched=matches(value);
		if (typeof matched!=="boolean") throw new TypeError("Expected a boolean observation predicate");
		if (matched)
			return {matched,value};
		const left=until-Date.now();
		if (left<=0) return {matched:false,value};
		await new Promise(resolve=>setTimeout(resolve,Math.min(delay,left)));
		if (Date.now()>=until) return {matched:false,value};
	}
}
function createCuaObjects(call) {
	const observed = /* @__PURE__ */ new Map();
	function observation(target) {
		return observed.get(target.appHandle)?.get(target.windowId);
	}
	function remember(target, view) {
		let windows = observed.get(target.appHandle);
		if (!windows) observed.set(target.appHandle, windows = new Map());
		windows.delete(target.windowId);
		windows.set(target.windowId, view);
		if (windows.size > 64) windows.delete(windows.keys().next().value);
	}
	function currentSnapshot(target) {
		const view = observation(target);
		if (!view?.snapshotId) throw new Error("Read getAccessibilityTree on this exact window before using an element ID. Use the ID from that window's latest successful read.");
		return view.snapshotId;
	}
	function coordinateParams(appHandle, windowId, visualClick = false) {
		const view = observation({ appHandle, windowId });
		// If this facade has a screenshot for this window, the host binds coordinate input
		// against the admitted image itself, not the unrelated UIA snapshot namespace.
		return view?.snapshotId !== void 0 && !(visualClick && view.image) ? { snapshotId: view.snapshotId } : {};
	}
	function createCuaSurface(target, capabilities, paramsFor, requireAccessibility, requireKeyboard) {
		const scopedCall = (method, params, options) => call(method, paramsFor(params), options);
		const action = async (method, params, options) => ActionResult.parse(await scopedCall(method, params, options));
		function systemInputOptions(method, useSystemInput) {
			if (useSystemInput !== void 0 && !capabilities.systemInput) throw new Error(`${method} useSystemInput: not accepted for these arguments`);
			return { useSystemInput };
		}
		const elementParams = () => ({ snapshotId: currentSnapshot(target) });
		async function readTree(options) {
			requireAccessibility();
			const token = {};
			remember(target, token);
			const state = StateResult.parse(await scopedCall("getState", {
				...options?.maxElements === void 0 ? {} : { maxElements: options.maxElements },
				...options?.maxDepth === void 0 ? {} : { maxDepth: options.maxDepth },
				...options?.includeMenus === void 0 ? {} : { includeMenus: options.includeMenus },
				...options?.details === void 0 ? {} : { details: options.details },
				...options?.showDiff === void 0 ? {} : { showDiff: options.showDiff }
			}));
			if (state.appHandle !== target.appHandle || state.windowId !== (target.windowId ?? null)) throw new Error("Native observation belongs to another application or window");
			if (observation(target) === token) {
				token.snapshotId = state.snapshotId;
			}
			return observation(target) === token ? state : { ...state, superseded: true };
		}
		return {
			surface: {
				async show() {
					return ShowResult.parse(await scopedCall("show", {}));
				},
				async getAccessibilityTree(options) { return (await readTree(options)).tree; },
				async waitForTree(matches, {timeoutMs=1500,...options}={}) {
					return waitForObservation(async ()=>({tree:await this.getAccessibilityTree(options)}),matches,timeoutMs);
				},
				async listActions(elementId) {
					requireAccessibility();
					return ActionNamesResult.parse(await scopedCall("listActions", {
						...elementParams(),
						elementId
					}));
				},
				async getActionSchema(action) {
					return ActionSchemaResult.parse(await call("getActionSchema", { action }));
				},
				async performAction(elementId, name, argument) {
					requireAccessibility();
					return action("performAction", {
						...elementParams(),
						elementId,
						action: name,
						...argument === void 0 ? {} : { argument }
					});
				},
				async invoke(elementId) {
					requireAccessibility();
					return action("invoke", {
						...elementParams(),
						elementId
					});
				},
				async setValue(elementId, value) {
					requireAccessibility();
					return action("setValue", {
						...elementParams(),
						elementId,
						value
					});
				},
				async selectText(elementId, text, options) {
					requireAccessibility();
					return action("selectText", {
						...elementParams(),
						elementId,
						text,
						...options?.prefix === void 0 ? {} : { prefix: options.prefix },
						...options?.suffix === void 0 ? {} : { suffix: options.suffix },
						...options?.selectionType === void 0 ? {} : { selectionType: options.selectionType }
					});
				},
				async typeText(text) {
					requireKeyboard();
					return action("typeText", { text });
				},
				async paste(text, options) {
					requireKeyboard();
					return action("paste", {
						text,
						...options?.format === void 0 ? {} : { format: options.format }
					});
				},
				async pressKey(key, modifiers = [], options) {
					requireKeyboard();
					return action("pressKey", {
						key,
						modifiers: [...modifiers]
					}, systemInputOptions("pressKey", options?.useSystemInput));
				},
				async sendKeyEvent(key, direction, options) {
					requireKeyboard();
					return action("sendKeyEvent", {
						key,
						direction
					}, systemInputOptions("sendKeyEvent", options?.useSystemInput));
				}
			},
			readTree,
			call: scopedCall,
			action,
			elementParams,
			systemInputOptions
		};
	}
	function createCuaWindow(appHandle, windowId, capabilities) {
		const base = createCuaSurface({
			appHandle,
			windowId
		}, capabilities, (params) => ({
			...params,
			appHandle,
			windowId
		}), () => void 0, () => {
			if (!capabilities.keyboard.includes("window")) throw new Error("Window-scoped keyboard input is not supported on current platform.");
		});
		async function scroll(options) {
			if (options.deltaLinesX === 0 && options.deltaLinesY === 0) throw new Error("At least one scroll delta must be nonzero");
			return base.action("scroll", {
				...coordinateParams(appHandle, windowId),
				x: options.x,
				y: options.y,
				deltaLinesX: options.deltaLinesX,
				deltaLinesY: options.deltaLinesY,
				...options.relative === void 0 ? {} : { relative: options.relative }
			});
		}
		return {
			...base.surface,
			windowId,
			async getScreenshot() {
				const value = await base.call("screenshot", {});
				if (value === null || typeof value !== "object" || Array.isArray(value) || typeof value.attachmentId !== "string" || typeof value.path !== "string" || typeof value.width !== "number" || typeof value.height !== "number") throw new Error("The CUA program binding must return an Image for screenshots");
				const target = { appHandle, windowId }, view = observation(target);
				if (view) view.image = true;
				else remember(target, { image: true });
				return value;
			},
			async mouseMove(targetPoint, options) {
				base.systemInputOptions("mouseMove", options?.useSystemInput);
				const relative = options?.relative === void 0 ? {} : { relative: options.relative };
				if (typeof targetPoint === "string") return HoverResult.parse(await base.call("mouseMove", {
					...base.elementParams(),
					elementId: targetPoint,
					...relative
				}, options));
				const [x, y] = targetPoint;
				return HoverResult.parse(await base.call("mouseMove", {
					...coordinateParams(appHandle, windowId),
					x,
					y,
					...relative
				}, options));
			},
			async toggleMouse(mouseButton, direction, options) {
				return ActionResult.parse(await base.call("toggleMouse", {
					mouseButton,
					direction
				}, base.systemInputOptions("toggleMouse", options?.useSystemInput)));
			},
			async click(targetPoint, options) {
				const mouseButton = options?.mouseButton ?? "left";
				const clickCount = options?.clickCount ?? 1;
				if (mouseButton !== "left" && clickCount !== 1) throw new Error("Only left double-click is supported");
				const modifiers = options?.modifiers === void 0 ? {} : { modifiers: [...options.modifiers] };
				const hold = options?.holdMs === void 0 ? {} : { holdMs: options.holdMs };
				const relative = options?.relative === void 0 ? {} : { relative: options.relative };
				if (typeof targetPoint === "string") return base.action("click", {
					...base.elementParams(),
					...modifiers,
					...hold,
					...relative,
					elementId: targetPoint,
					...mouseButton === "left" ? {} : { mouseButton },
					...clickCount === 1 ? {} : { clickCount }
				}, base.systemInputOptions("click", options?.useSystemInput));
				const [x, y] = targetPoint;
				return base.action("click", {
					...coordinateParams(appHandle, windowId, true),
					x,
					y,
					mouseButton,
					clickCount,
					...modifiers,
					...hold,
					...relative
				}, base.systemInputOptions("click", options?.useSystemInput));
			},
			async revealListItem(options) {
				return revealListItem({ scroll }, options, base.readTree, waitForObservation);
			},
			scroll,
			async drag(from, to, options) {
				return ActionResult.parse(await base.call("drag", {
					...coordinateParams(appHandle, windowId),
					fromX: from[0],
					fromY: from[1],
					toX: to[0],
					toY: to[1],
					...options?.relative === void 0 ? {} : { relative: options.relative },
					...options?.mouseButton === void 0 ? {} : { mouseButton: options.mouseButton },
					...options?.modifiers === void 0 ? {} : { modifiers: [...options.modifiers] }
				}, base.systemInputOptions("drag", options?.useSystemInput)));
			}
		};
	}
	function createCuaApp(appHandle, capabilities) {
		const base = createCuaSurface({ appHandle }, capabilities, (params) => ({
			...params,
			appHandle
		}), () => {
			if (!capabilities.appLevelAccessibility) throw new Error("Application-level accessibility is not supported on current platform; observe a window instead.");
		}, () => {
			if (!capabilities.keyboard.includes("app")) throw new Error("App-scoped keyboard input is not supported on current platform.");
		});
		return {
			...base.surface,
			appHandle,
			async launch() {
				return base.action("launchApp", {});
			},
			async activate() {
				return base.action("activate", {});
			},
			async getWindows() {
				return WindowsResult.parse(await base.call("listWindows", {}));
			},
			async waitForWindows(matches, {timeoutMs=2000}={}) {
				return waitForObservation(()=>this.getWindows(),matches,timeoutMs);
			},
			getWindow(windowId) {
				const result = WindowsResult.element.shape.windowId.safeParse(windowId);
				if (!result.success) return Promise.reject(/* @__PURE__ */ new Error(`getWindow ${requestIssueMessage(result.error.issues, ["params", "windowId"])}`));
				return Promise.resolve(createCuaWindow(appHandle, result.data, capabilities));
			}
		};
	}
	return { createCuaApp };
}
//#endregion
//#region lib/types/bridge.js
/**
* Connect the object API without owning an evaluator or its lifetime.
* @param getTool - Resolves the current execution's tools.cua binding on every operation; do not capture a completed execution's binding.
* @returns Application and window objects using the current tool binding. Rejections propagate without retries.
*/
function connectCua(getTool) {
	return createCuaApi((operation) => getTool()(operation));
}
//#endregion
export { connectCua };
