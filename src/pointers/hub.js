/**
 * Multi-pointer hub: the single write gateway for the gain-layer `computer_mouse` tool.
 *
 * Responsibilities
 *  - `perform(action,args,execution)`: create/list/close and the guarded write path
 *    (authorizeVisionWindow → confirmPointerRisk → wait for official cua in-flight → host).
 *  - `attach()`: bridge kernel events into two things: (1) official-write in-flight counters per
 *    window so our writes yield to official cua; (2) `overlay.cue` / `overlay.settle` /
 *    `overlay.clear` so official cua pointers are drawn by the same coloured overlay host.
 *    Listeners are deliberately synchronous and never await (official `prepare` awaits them).
 *  - lifecycle: agent disposal, Esc/hub abortAll, plugin dispose.
 *
 * No input is sent from this file directly; `pointerhost` posts window messages. Coordinates are
 * top-level-window-local physical pixels (origin = window top-left, title bar included).
 */
import { randomUUID } from 'node:crypto';
import { safeDragFields } from '../audit.js';
import { pointerDispatch } from '../dispatch-classification.js';
import { PointerRegistry } from './registry.js';
import { PointerHostClient, emitLog } from './host-client.js';
import { POINTER_COLOR_COUNT } from './colors.js';
import { authorizeVisionWindow } from '../toolkit/shared.js';
import { beginGainSceneWrite } from '../scene-gain-mutation.js';
import { isParallelInputWindow } from '../parallel-input.js';
// `confirmPointerRisk` applies `classifyPointerRequest` internally; the latter is imported here
// as well so callers inspecting this module see both guard entry points owned by guard.js.
import { OBSERVE_METHODS, classifyPointerRequest, confirmPointerRisk } from '../guard.js';

const REVIEWABLE_WRITES = new Set(['move', 'click', 'drag', 'scroll']);
const ACTIONS = new Set(['create', 'list', ...REVIEWABLE_WRITES, 'close', 'parallel']);
let parallelCohortSequence = 0;
const ALLOWED_BUTTONS = new Set(['left', 'right', 'middle']);
const ALLOWED_MODIFIERS = new Set(['ctrl', 'shift']);
// Windows dispatches these as real system input even when the event omits useSystemInput.
const SYSTEM_INPUT_METHODS = new Set(['typeText', 'paste', 'pressKey', 'sendKeyEvent', 'click', 'drag', 'mouseMove', 'toggleMouse', 'scroll']);
const QUARANTINE_LIMIT = 64;
const OFFICIAL_WAIT_MS = 10000;
const WINDOW_QUEUE_MS = 12000;
const MAX_WINDOW_WAITERS = 16;

const DISABLED_ERROR = '多路虚拟鼠标未开启：请用户在御屏设置中打开「多路虚拟鼠标」（multiPointer）后再使用 computer_mouse。';

/** Short Chinese next-step text for pointerhost error codes. */
const HOST_ERROR_TEXT = {
  POINTER_NOT_FOUND: '虚拟鼠标句柄已失效（pointerhost 可能重启过）；请重新 action:"create" 创建。',
  WINDOW_GONE: '目标窗口已关闭或句柄失效；请重新 create。',
  OUT_OF_BOUNDS: '坐标超出目标范围；窗口本地坐标以原始 GetWindowRect 为原点，不能直接套用可见截图像素。',
  POST_FAILED: '窗口消息投递失败；目标窗口可能正在关闭或权限不同。',
  CANCELLED: '操作已被取消（可能已关闭指针或中止操控）。',
  WORKER_TIMEOUT: '该鼠标操作响应超时，已取消本项。',
  WORKER_UNCERTAIN: '该窗口的输入结果未确认，请先重新观察，勿自动重试。',
  WINDOW_CHANGED: '目标窗口已变化，请重新观察后重试。',
  WORKER_DEAD: 'pointerhost 未运行或已退出；下一次调用会重启，请重新 create。',
  NOT_READY: 'pointerhost 尚未就绪，请稍后重试。',
  INVALID_ARGUMENT: '鼠标操作参数无效。',
  OUT_OF_RANGE: '操作时长超出范围。',
  UNKNOWN_OP: 'pointerhost 不支持该操作（版本不匹配）。',
  INTERNAL_ERROR: 'pointerhost 内部错误。',
  PROTOCOL_MISMATCH: 'pointerhost 协议版本不匹配；请更新或重新构建 worker/bin/pointerhost.exe。',
  GUARD_UNAVAILABLE: '安全守卫（confirmPointerRisk）不可用，已拒绝执行。',
};

function windowKey(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/** Finite numeric coordinate or null. Booleans / blank strings are not numbers here. */
function coordOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n) : null;
  }
  return null;
}

/** Defaulted/clamped integer argument; null when a supplied value is not numeric. */
function intArgOf(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const int32 = v => Number.isInteger(v) && v>=-2147483648 && v<=2147483647;
function exactKeys(o, keys) {
  return !!o && typeof o==='object' && !Array.isArray(o) &&
    Object.keys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k));
}
function parseScreenPoint(point) {
  if (!exactKeys(point,['x','y','windowBounds']) || !int32(point.x) || !int32(point.y)) return;
  const b=point.windowBounds;
  if (!exactKeys(b,['x','y','width','height']) || ![b.x,b.y,b.width,b.height,b.x+b.width,b.y+b.height].every(int32) ||
      b.width<=0 || b.height<=0 || point.x<b.x || point.y<b.y || point.x>=b.x+b.width || point.y>=b.y+b.height) return;
  return {x:point.x,y:point.y,frame:[b.x,b.y,b.x+b.width,b.y+b.height]};
}
function validWireRect(r) {
  return Array.isArray(r) && r.length===4 && r.every(int32) && int32(r[2]-r[0]) && int32(r[3]-r[1]) && r[2]>r[0] && r[3]>r[1];
}
function screenPointLocal(point, info) {
  if (!validWireRect(info?.rawRect) || !validWireRect(info?.frameRect) ||
      !info.frameRect.every((v,i)=>v===point.frame[i]) ||
      info.width!==info.rawRect[2]-info.rawRect[0] || info.height!==info.rawRect[3]-info.rawRect[1]) return;
  const x=point.x-info.rawRect[0], y=point.y-info.rawRect[1];
  if (x<0 || y<0 || x>=info.width || y>=info.height) return;
  return {x,y,expectedRawRect:info.rawRect.slice(),expectedFrameRect:info.frameRect.slice()};
}
function parseGesture(act, args) {
  const validationError = (message) => Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' });
  let x = null;
  let y = null;
  let fromX = null;
  let fromY = null;
  let toX = null;
  let toY = null;
  let button = 'left';
  let clickCount = 1;
  let holdMs = 40;
  let durationMs = 300;
  let deltaLinesX = 0;
  let deltaLinesY = 0;
  const modifiers = [];
  let screenPoint;
  const { hoverMs } = args;
  if (hoverMs !== undefined && (act !== 'move' || !Number.isInteger(hoverMs) || hoverMs < 1 || hoverMs > 5000))
    throw validationError('hoverMs 仅用于 move，需要 1–5000 毫秒的整数。');
  if (args.screenPoint!==undefined) {
    if ((act !== 'click' && act !== 'move' && act !== 'scroll') || args.x!==undefined || args.y!==undefined || !(screenPoint=parseScreenPoint(args.screenPoint)))
      throw validationError('screenPoint 用于 click、move 或 scroll。传同窗全局物理点及 windowBounds，省略 x/y。');
  }
  if (!screenPoint && (act === 'move' || act === 'click' || act === 'scroll')) {
    x = coordOf(args.x);
    y = coordOf(args.y);
    if (x === null || y === null) {
      throw validationError(`${act} 需要数字 x、y（原始 GetWindowRect 内的物理像素，不是可见截图像素）。`);
    }
  }
  if (act === 'drag') {
    fromX = coordOf(args.fromX);
    fromY = coordOf(args.fromY);
    toX = coordOf(args.toX);
    toY = coordOf(args.toY);
    if (fromX === null || fromY === null || toX === null || toY === null) {
      throw validationError('drag 需要数字 fromX、fromY、toX、toY（顶层窗口矩形内的物理像素）。');
    }
  }
  if (act === 'click' || act === 'drag') {
    if (args.button !== undefined && args.button !== null && args.button !== '') {
      button = String(args.button).trim().toLowerCase();
      if (!ALLOWED_BUTTONS.has(button)) {
        throw validationError('button 只能是 "left" | "right" | "middle"（默认 left）。');
      }
    }
  }
  if (act === 'click') {
    if (args.clickCount !== undefined && args.clickCount !== null && args.clickCount !== '') {
      const n = Number(args.clickCount);
      if (n !== 1 && n !== 2) throw validationError('clickCount 只能是 1 或 2（默认 1）。');
      clickCount = n;
    }
    const h = intArgOf(args.holdMs, 40, 0, 5000);
    if (h === null) throw validationError('holdMs 必须是 0–5000 的整数（毫秒，默认 40）。');
    holdMs = h;
  }
  if (act === 'drag') {
    const d = intArgOf(args.durationMs, 300, 60, 5000);
    if (d === null) throw validationError('durationMs 必须是 60–5000 的整数（毫秒，默认 300）。');
    durationMs = d;
  }
  if (act === 'scroll') {
    const parseDelta = (raw, label) => {
      if (raw === undefined || raw === null || raw === '') return 0;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < -10 || n > 10) {
        throw validationError(`${label} 必须是 -10..10 的整数。`);
      }
      return n;
    };
    deltaLinesX = parseDelta(args.deltaLinesX, 'deltaLinesX');
    deltaLinesY = parseDelta(args.deltaLinesY, 'deltaLinesY');
    if (deltaLinesX === 0 && deltaLinesY === 0) {
      throw validationError('scroll 需要至少一个非零的 deltaLinesX 或 deltaLinesY（-10..10）。');
    }
  }
  if ((act === 'click' || act === 'scroll' || act === 'drag') && args.modifiers !== undefined) {
    if (!Array.isArray(args.modifiers)) {
      throw validationError('modifiers 必须是包含 "ctrl" 或 "shift" 的数组。');
    }
    const seen = new Set();
    for (const raw of args.modifiers) {
      if (typeof raw !== 'string') throw validationError('modifiers 元素必须是 "ctrl" 或 "shift"。');
      const m = raw.trim().toLowerCase();
      if (!ALLOWED_MODIFIERS.has(m)) throw validationError('modifiers 仅支持 "ctrl" | "shift"。');
      if (!seen.has(m)) { seen.add(m); modifiers.push(m); }
    }
  }

  return { x, y, fromX, fromY, toX, toY, button, clickCount, holdMs, durationMs, deltaLinesX, deltaLinesY, modifiers, screenPoint, hoverMs };
}

function stripCodePrefix(message, code) {
  const raw = String(message ?? '');
  const prefix = `${code}:`;
  return raw.startsWith(prefix) ? raw.slice(prefix.length).trim() : raw;
}

// A group first meets after inspection/risk approval. Each lane then refreshes its grant.
// Only after every async refresh has succeeded do we sample *all* local dispatch guards
// together in a single JS turn. Failures after this commit remain individual outcomes.
function createParallelPreflight(size) {
  const controller = new AbortController();
  let arrivals = 0, complete = false, open;
  const ready = new Promise(resolve => { open = resolve; });
  const confirmations = [];
  const peerError = () => Object.assign(new Error('另一窗口未通过预检，并行请求未发送'), { code: 'PARALLEL_NOT_STARTED' });
  let guards = [], failures = null, handedOff = false, commitRefused = false;
  // Keep denials sticky: a hook can synchronously start an official write on another
  // branch before even the first message leaves JS. After the first native handoff,
  // each branch checks its own policy and reports independently.
  const checkCohort = () => {
    if (failures) return;
    const denied = new Map();
    for (const check of guards) {
      try { check(); } catch (error) { denied.set(check, error); }
    }
    if (denied.size) failures = denied;
  };
  const errorFor = check => failures && (failures.get(check) ?? peerError());
  return {
    ready, preflightSignal: controller.signal,
    beforeSend(check, handoff) {
      if (!handedOff) {
        checkCohort();
        const error = errorFor(check);
        if (error) throw error;
        if (commitRefused) throw peerError();
      } else check();
      if (handoff) handedOff = true;
    },
    refuseCommit() { if (!handedOff) commitRefused = true; },
    arrive() { if (++arrivals === size) open(null); },
    confirm(check) {
      if (controller.signal.aborted) return Promise.resolve(controller.signal.reason);
      return new Promise(resolve => {
        confirmations.push({ check, resolve });
        if (confirmations.length !== size) return;
        guards = confirmations.map(lane => lane.check);
        checkCohort();
        complete = true;
        confirmations.splice(0).forEach(lane => lane.resolve(errorFor(lane.check)));
      });
    },
    refuse() {
      if (complete) return;
      complete = true;
      const error = peerError();
      controller.abort(error);
      open(error);
      confirmations.splice(0).forEach(lane => lane.resolve(error));
    },
  };
}

// Retain one aggregate only; no identifiers, target content, coordinates or event log.
function parallelTimers(lanes) {
  const started = performance.now(), max = { authorizationMs: 0, guardMs: 0, queueWaitMs: 0, preflightMs: 0, nativeDispatchMs: 0 };
  let authorizationChecks = 0;
  return {
    measure(stage, start) {
      if (stage === 'authorizationMs') authorizationChecks++;
      max[stage] = Math.max(max[stage], performance.now() - start);
    },
    finish() {
      const durations = Object.fromEntries(Object.entries({ ...max, totalMs: performance.now() - started })
        .map(([key, duration]) => [key, Math.round(duration * 100) / 100]));
      return Object.freeze({ lanes, authorizationChecks, ...durations });
    },
  };
}

export class PointerHub {
  #measureParallel = false;
  #lastTimings = null;
  parallelTimings() { return this.#lastTimings; }
  #logger;
  #isHalted;
  #sceneMutation;
  #onWriteStart;
  #onWriteEnd;
  #onWriteIdle;
  #guardLogger;
  #offs = [];
  #attached = false;
  /** windowId(string) -> count of official cua non-observe operations in flight */
  #official = new Map();
  /** Non-observe official writes whose submit carried no windowId (scoped by appId when present). */
  #officialGlobalApps = new Map();
  #officialGlobalUnknown = 0;
  /** Only disposal ends the official event subscription. Virtual resets leave counts intact. */
  #officialEpoch = 0;
  #overlayEpoch = 0;
  /** sessionId -> Map<windowId, colour slot> of current official overlay bindings. */
  #overlaySlots = new Map();
  #officialWaiters = new Set();
  /** pointerId -> queued/in-flight writes (advisory, surfaced by `list`) */
  #pointerPending = new Map();
  #pendingWrites = 0;
  #hostStarted = false;
  #disposed = false;
  #disposing = false;
  #reset = null;
  #operations = new Set();
  #windowWriteOps = new Set();
  #lanes = new Map();
  #revoking = new Map();
  #cueGeneration = 0;
  #warming = false;
  #warmSessions = new Set();
  #lastAutoRestart = -Infinity;
  #lostRenderer = false;
  #visual = { warmups: 0, restarts: 0, requested: 0, accepted: 0, failed: 0, skipped: 0 };

  visualStatus() { return { ...this.#visual, running: this.host?.running === true }; }

  // Explicit pointer discovery can precede the first window query. Reuse the
  // turn reservation, never create a binding or await renderer startup here.
  preparePointerTurn(sessionId) {
    if (!this.#attached || !sessionId || this.store?.multiPointer !== true ||
        this.store?.winAnimOn === false || this.store?.readOnly) return;
    this.#prewarm(sessionId);
  }

  #canShow() {
    return !this.#disposed && !this.#disposing && !this.#reset && this.canRenderOfficialCue() && !this.#halted();
  }

  // Share one target-free surface until the last interested turn ends. No heartbeat.
  #prewarm(sessionId = '', retry = false) {
    const sid = String(sessionId ?? '');
    if (!this.#canShow() || (sid && this.store?.readOnly)) return;
    if (sid) {
      const shared = this.#warmSessions.size > 0;
      this.#warmSessions.add(sid);
      if (shared && !retry) return;
    } else if (this.host?.running !== false) return;
    if (this.#warming) return;
    this.#warming = true;
    const generation = this.#cueGeneration, epoch = this.#overlayEpoch;
    const current = () => generation === this.#cueGeneration && epoch === this.#overlayEpoch && this.#canShow();
    setImmediate(async () => {
      try {
        if (!current() || (sid && (!this.#warmSessions.size || this.store?.readOnly))) return;
        const warmOverlay = this.#warmSessions.size > 0;
        if (!warmOverlay && this.host.running) return;
        this.#visual.warmups++;
        const recovering = this.#lostRenderer;
        // After a crash a real cue may already be queued behind hello. Give it
        // priority over constructing a spare, without delaying any input or cue.
        await this.host.ensureReady({ warmOverlay: warmOverlay && !recovering });
        if (current()) this.#lostRenderer = false;
        if (current() && this.#warmSessions.size && !this.store?.readOnly) {
          const reserve = () => {
            if (current() && this.#warmSessions.size && !this.store?.readOnly)
              this.#fireHost('overlay.reserve', { enabled: true }, { onlyRunning: true });
          };
          if (recovering) setTimeout(reserve, 80).unref();
          else reserve();
        } else if (warmOverlay && !this.#warmSessions.size && epoch === this.#overlayEpoch) {
          // The turn may have ended during the shared hello handshake.
          this.#dropUnusedWarm();
        }
      } catch {
        this.#visual.failed++;
        if (current()) this.#warmSessions.clear();
      } finally {
        this.#warming = false;
        if (!current() && this.#warmSessions.size && this.#canShow()) {
          const [next] = this.#warmSessions;
          this.#prewarm(next, true);
        }
      }
    });
  }

  #releaseWarm(sid) {
    if (!this.#warmSessions.size) return;
    if (sid === undefined) this.#warmSessions.clear();
    else this.#warmSessions.delete(sid);
    if (!this.#warmSessions.size && !this.#warming) this.#dropUnusedWarm();
  }

  #dropUnusedWarm() {
    const epoch = this.#overlayEpoch;
    // A cue queued in this tick must get its surface before the unused reservation is dropped.
    setImmediate(() => {
      if (epoch === this.#overlayEpoch && !this.#warmSessions.size && this.#shouldUseHost())
        this.#fireHost('overlay.reserve', { enabled: false }, { onlyRunning: true });
    });
  }

  // Prepare is synchronous. Round only the drawing copy, never the native command.
  #cue(sessionId, windowId, input) {
    const wid = windowKey(windowId), sid = String(sessionId ?? '');
    const x = coordOf(input.x), y = coordOf(input.y);
    if (!sid || !wid || x === null || y === null || !this.#canShow()) {
      this.#visual.skipped++;
      return;
    }
    const slot = 'cua:' + sid + ':' + wid;
    let slots = this.#overlaySlots.get(sid);
    if (!slots) { slots = new Map(); this.#overlaySlots.set(sid, slots); }
    if (!slots.has(wid)) {
      const color = this.registry.availableColor(this.#overlayColors());
      // Official paint is best-effort when the eight slots are all bound.
      slots.set(wid, color < 0 ? 0 : color);
    }
    const g = input.gesture;
    const gesture = g?.kind === 'drag'
      ? { kind: 'drag', toX: coordOf(g.toX), toY: coordOf(g.toY), durationMs: coordOf(g.durationMs) ?? 300 }
      : g?.kind === 'click' ? { kind: 'click', count: g.count ?? 1, holdMs: coordOf(g.holdMs) ?? 40 }
      : { kind: 'move' };
    // A new turn may reuse an app handle without selecting the application again.
    if (!this.#warmSessions.has(sid) && this.host instanceof PointerHostClient) this.#prewarm(sid);
    this.#visual.requested++;
    this.#fireHost('overlay.cue', {
      slot, hwnd: wid, colorIndex: slots.get(wid), x, y, gesture,
      ...(input.space ? { space: input.space } : {}), ...(input.child ? { child: input.child } : {}),
    });
  }

  popupCue(sessionId, hwnd, x, y, kind, count = 1) {
    this.#cue(sessionId, hwnd, { x, y, space: 'client', gesture: kind === 'click' ? { kind, count, holdMs: 0 } : { kind: 'move' } });
    this.#settleOverlay(sessionId, hwnd);
  }
  #queueMs;
  #quarantinedWindows = new Set();
  #quarantineOverflow = false;

  constructor(ctx, {
    store,
    audit,
    logger,
    isHalted = () => false,
    sceneMutation,
    onWriteStart,
    onWriteEnd,
    canRenderOfficialCue = () => true,
    measureParallel = process.env.DSH_NATIVE_UIA_POINTER_TIMINGS === '1',
    onWriteIdle,
    host,
    exePath,
    borderAnimatorPath,
    officialWaitMs,
    windowQueueMs,
  } = {}) {
    this.ctx = ctx;
    this.#measureParallel = measureParallel === true;
    this.canRenderOfficialCue = canRenderOfficialCue;
    this.store = store ?? null;
    this.audit = audit ?? null;
    this.#logger = logger;
    this.#isHalted = typeof isHalted === 'function' ? isHalted : () => false;
    this.#sceneMutation = sceneMutation;
    this.#onWriteStart = typeof onWriteStart === 'function' ? onWriteStart : null;
    this.#onWriteEnd = typeof onWriteEnd === 'function' ? onWriteEnd : null;
    this.#onWriteIdle = typeof onWriteIdle === 'function' ? onWriteIdle : null;
    this.#guardLogger = (message, level = 'info') => emitLog(this.#logger, level, message);
    // Kept as an option (default = contract's 10 s) so tests can exercise the timeout path quickly.
    this.officialWaitMs = Number.isFinite(Number(officialWaitMs)) && Number(officialWaitMs) > 0
      ? Number(officialWaitMs)
      : OFFICIAL_WAIT_MS;
    this.#queueMs = Number.isFinite(Number(windowQueueMs)) && Number(windowQueueMs) > 0 ? Number(windowQueueMs) : WINDOW_QUEUE_MS;
    this.registry = new PointerRegistry();
    this.host = host ?? new PointerHostClient({
      exePath, logger: this.#guardLogger, onLost: info => this.#invalidateHost(info),
      args: borderAnimatorPath ? ['--visual-border-exe', borderAnimatorPath] : undefined,
    });

  }

  // ------------------------------------------------------------------ diagnostics

  /** Number of pointer or coordinated popup writes currently queued/in flight. */
  pendingCount() {
    return this.#pendingWrites + this.#windowWriteOps.size;
  }

  /** Official cua in-flight count for one window (scoped by appId for windowless writes). */
  #officialGlobalAppsTotal() {
    let total = 0;
    for (const n of this.#officialGlobalApps.values()) total += n;
    return total;
  }

  officialPending(windowId, appId) {
    const key = this.#windowIdentity(windowId);
    if (key === '') {
      let total = this.#officialGlobalAppsTotal() + this.#officialGlobalUnknown;
      for (const n of this.#official.values()) total += n;
      return total;
    }
    const appKey = String(appId ?? '').trim();
    const appGlobal = appKey
      ? (this.#officialGlobalApps.get(appKey) ?? 0)
      : this.#officialGlobalAppsTotal();
    return (this.#official.get(key) ?? 0) + appGlobal + this.#officialGlobalUnknown;
  }

  #addQuarantine(window) {
    if (!window) return;
    if (this.#quarantinedWindows.has(window)) return;
    if (this.#quarantinedWindows.size >= QUARANTINE_LIMIT) { this.#quarantineOverflow = true; return; }
    this.#quarantinedWindows.add(window);
  }

  #overlayColors() {
    const used = new Set();
    for (const windows of this.#overlaySlots.values()) {
      for (const color of windows.values()) {
        used.add(color);
        if (used.size === POINTER_COLOR_COUNT) return used;
      }
    }
    return used;
  }

  // ------------------------------------------------------------------ logging / audit

  #log(message, level = 'info') {
    emitLog(this.#logger, level, message);
  }

  #halted() {
    try { return this.#isHalted() === true; } catch { return false; }
  }

  #hostMessage(code, error) {
    const raw = String(error?.message ?? error ?? '').trim();
    const detail = raw === code ? '' : raw;
    const hint = HOST_ERROR_TEXT[code] ?? '';
    if (!hint) return detail || `鼠标操作失败（${code}）`;
    if (!detail) return hint;
    return `${hint}（${detail}）`;
  }

  #auditAction({ agentId, action, args, pointer = null, decision, code = null, outcome = null, detail = '', operationId, response }) {
    try {
      const params = {};
      if (args && typeof args === 'object') {
        for (const key of ['pointerId', 'appHandle', 'windowId', 'x', 'y', 'fromX', 'fromY', 'toX', 'toY', 'button', 'clickCount', 'holdMs', 'durationMs', 'hoverMs']) {
          if (args[key] !== undefined && args[key] !== null) params[key] = args[key];
        }
      }
      params.action = action;
      this.audit?.record?.({
        agentId: String(agentId ?? pointer?.agentId ?? ''),
        method: 'computer_mouse',
        application: pointer?.application ?? null,
        windowId: pointer?.windowId ?? (args?.windowId !== undefined && args?.windowId !== null ? String(args.windowId) : null),
        decision,
        ...(code ? { code } : {}),
        ...(detail ? { detail } : {}),
        params,
        ...(pointer ? { pointerId: pointer.pointerId, color: pointer.colorName } : {}),
        ...(outcome ? { outcome } : {}),
        ...(operationId ? { operationId } : {}),
        ...(response?.releasePosted !== undefined ? { releasePosted: response.releasePosted } : {}),
        ...(outcome !== 'dispatched' && (response?.partial === true || response?.messages > 0 || response?.releasePosted === true)
          ? { partial: true } : {}),
        ...safeDragFields(action, response),
      });
    } catch (error) {
      this.#log(`audit.record 失败（忽略）：${error?.message ?? error}`, 'debug');
    }
  }

  #error(code, message) { return Object.assign(new Error(message), { code }); }

  #startOperation(agentId, signal, { pointer = null, group = null } = {}) {
    const controller = new AbortController();
    const cancel = () => controller.abort(this.#error('CANCELLED', '鼠标操作已取消'));
    const op = { controller, signal: controller.signal, agentId, pointer, group, operationId: randomUUID(), appId: pointer?.application?.id || '' };
    const abortGroup = () => controller.abort(group.preflightSignal.reason);
    group?.preflightSignal.addEventListener('abort', abortGroup, { once: true });
    if (group?.preflightSignal.aborted) abortGroup();
    signal?.addEventListener?.('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    op.done = () => {
      signal?.removeEventListener?.('abort', cancel);
      group?.preflightSignal.removeEventListener('abort', abortGroup);
      this.#operations.delete(op);
    };
    this.#operations.add(op);
    return op;
  }

  #awaitOperation(work, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(signal.reason); };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve().then(() => {
        if (signal.aborted) throw signal.reason;
        return work();
      }).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  #cancelOperations(predicate, code, message) {
    for (const op of this.#operations) if (predicate(op)) op.controller.abort(this.#error(code, message));
  }

  #assertCurrent(op, { writing = false } = {}) {
    if (op.signal.aborted) throw op.signal.reason;
    if (this.#disposed || this.#disposing || this.#reset) throw this.#error('CANCELLED', '多路虚拟鼠标正在清理');
    if (this.store?.multiPointer !== true) throw this.#error('MULTI_POINTER_DISABLED', DISABLED_ERROR);
    if (op.group && this.store?.parallelWindows !== true) throw this.#error('PARALLEL_WINDOWS_DISABLED', '跨窗口并行未开启');
    if (op.appId ? this.#revoking.has(op.appId) : this.#revoking.size !== 0) throw this.#error('NOT_AUTHORIZED', '应用授权正在撤销');
    if (op.pointer && this.registry.get(op.agentId, op.pointer.pointerId) !== op.pointer)
      throw this.#error('POINTER_NOT_FOUND', '虚拟鼠标已关闭或失效');
    if (this.#quarantineOverflow)
      throw this.#error('WORKER_UNCERTAIN', '已存在过多未确认结束的输入窗口，无法确认安全；请重新启动插件并观察目标状态后再操作');
    if (op.pointer && this.#quarantinedWindows.has(this.#windowIdentity(op.pointer.windowId)))
      throw this.#error('WORKER_UNCERTAIN', '本窗口上一次输入未确认结束，请重新启动插件后观察状态');
    if (writing) {
      if (this.#halted()) throw this.#error('HALTED_BY_USER', '用户刚按下 Esc / 终止控制');
      if (this.store?.readOnly === true) throw this.#error('READ_ONLY_MODE', '当前处于只读观察模式，已拦截鼠标操作');
    }
  }

  #windowIdentity(windowId) {
    const value = windowKey(windowId);
    // Native binding parses decimal HWNDs. Key aliases (e.g. 00123 and 123) to the same lane.
    return /^[+]?[0-9]+$/.test(value) ? BigInt(value).toString() : value;
  }

  #enqueueWindowLane(windowId, signal, run) {
    const key = this.#windowIdentity(windowId);
    let lane = this.#lanes.get(key);
    if (!lane) { lane = { active: false, waiting: [] }; this.#lanes.set(key, lane); }
    if (lane.waiting.length >= MAX_WINDOW_WAITERS)
      return Promise.reject(this.#error('WINDOW_QUEUE_FULL', '该窗口排队操作过多，请稍后重试'));
    return new Promise((resolve, reject) => {
      let timer;
      const releaseResources = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', abort);
      };
      const remove = (error) => {
        const n = lane.waiting.indexOf(entry);
        if (n < 0) return;
        lane.waiting.splice(n, 1);
        releaseResources();
        reject(error);
      };
      const abort = () => remove(signal?.reason ?? this.#error('CANCELLED', '窗口操作已取消'));
      const entry = () => {
        releaseResources();
        lane.active = true;
        // The head is selected in arrival order, before any authorization or confirmation await.
        void Promise.resolve().then(run).then(resolve, reject).finally(() => {
          const next = lane.waiting.shift();
          if (next) next();
          else { lane.active = false; this.#lanes.delete(key); }
        });
      };
      if (!lane.active) { entry(); return; }
      lane.waiting.push(entry);
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener?.('abort', abort, { once: true });
      timer = setTimeout(() => remove(this.#error('WINDOW_QUEUE_TIMEOUT', '等待同一窗口的前序操作超时；本项未发送')), this.#queueMs);
    });
  }

  #enqueueWrite(op, run) {
    return this.#enqueueWindowLane(op.pointer.windowId, op.signal, run);
  }

  /**
   * Serialize an external same-window write (such as `computer_popup`) through the exact same
   * per-HWND FIFO lane and official-CUA idle wait used by `computer_mouse`, without requiring
   * `multiPointer` or starting `pointerhost.exe`.
   */
  async runWindowWrite(windowId, run, { signal, globalOfficial = false, timeoutMs = this.officialWaitMs } = {}) {
    if (this.#disposed || this.#disposing) throw this.#error('CANCELLED', '窗口写入队列正在清理');
    if (this.#halted()) throw this.#error('HALTED_BY_USER', '用户刚按下 Esc / 终止控制');
    const controller = new AbortController();
    const onAbort = () => {
      const reason = signal?.reason;
      controller.abort(typeof reason?.code === 'string' ? reason : this.#error('CANCELLED', '窗口操作已取消'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    this.#windowWriteOps.add(controller);
    try {
      return await this.#enqueueWindowLane(windowId, controller.signal, async () => {
        if (controller.signal.aborted) throw controller.signal.reason ?? this.#error('CANCELLED', '窗口操作已取消');
        if (this.#disposed || this.#disposing) throw this.#error('CANCELLED', '窗口写入队列正在清理');
        if (this.#halted()) throw this.#error('HALTED_BY_USER', '用户刚按下 Esc / 终止控制');
        const wait = await this.#waitOfficialIdle(
          globalOfficial ? null : this.#windowIdentity(windowId),
          controller.signal,
          timeoutMs,
          { global: globalOfficial },
        );
        if (wait === 'aborted') throw controller.signal.reason ?? this.#error('CANCELLED', '窗口操作已取消');
        if (wait === 'halted') throw this.#error('HALTED_BY_USER', '用户刚按下 Esc / 终止控制');
        if (wait !== 'idle') throw this.#error('OFFICIAL_IN_FLIGHT', '目标窗口有未完成的官方 cua 写操作，请稍后重试');
        const assertOfficialIdle = () => {
          if (controller.signal.aborted) throw controller.signal.reason ?? this.#error('CANCELLED', '窗口操作已取消');
          if (this.#disposed || this.#disposing) throw this.#error('CANCELLED', '窗口写入队列正在清理');
          if (this.#halted()) throw this.#error('HALTED_BY_USER', '用户刚按下 Esc / 终止控制');
          if (this.officialPending(globalOfficial ? undefined : windowId) > 0) {
            throw this.#error('OFFICIAL_IN_FLIGHT', '目标窗口出现新的官方 cua 写操作，本项未发送');
          }
        };
        return await run({ signal: controller.signal, assertOfficialIdle });
      });
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      this.#windowWriteOps.delete(controller);
      if (this.pendingCount() === 0) {
        try { this.#onWriteIdle?.(); } catch (error) { this.#log('onWriteIdle 回调失败（忽略）：' + (error?.message ?? error), 'warn'); }
      }
    }
  }

  #retireDeadPointer(pointer, code) {
    if (!this.registry.close(pointer.agentId, pointer.pointerId).ok) return;
    if (code !== 'WINDOW_GONE') return;
    // Preserve the helper and other targets even if disposal of this stale native binding
    // can't be confirmed. Close is idempotent and must not create a replacement helper.
    this.#fireHost('pointer.close', { pointerId: pointer.pointerId }, {
      onlyRunning: true, cleanupOnly: true, label: 'stale pointer cleanup',
    });
  }

  #invalidateHost({ unexpectedReadyExit = false } = {}) {
    this.#hostStarted = false;
    const removed = new Set(this.registry.clear());
    this.#cancelOperations((op) => removed.has(op.pointer), 'WORKER_DEAD', '原指针助手已退出');
    this.#overlaySlots.clear();
    this.#overlayEpoch++;
    this.#quarantinedWindows.clear();
    this.#quarantineOverflow = false;
    // Recover only the renderer. Native bindings and queued input died with the
    // old process. Never replay a gesture, and never loop on handshake failures.
    this.#lostRenderer = unexpectedReadyExit;
    const now = performance.now();
    if (unexpectedReadyExit && this.#attached && this.#warmSessions.size &&
        now - this.#lastAutoRestart >= 15000 && !this.store?.readOnly && this.#canShow()) {
      this.#lastAutoRestart = now;
      this.#visual.restarts++;
      this.#prewarm(this.#warmSessions.values().next().value, true);
    } else this.#warmSessions.clear();
  }

  /** Fast visual preference update; never starts a helper just to change a setting. */
  syncMotion() {
    if (this.#shouldUseHost() && this.host?.scopedCancellation === true)
      this.#fireHost('overlay.motion', { enabled: this.store?.winAnimOn !== false }, { onlyRunning: true });
  }

  /** Cancel this application's work before passing control to the authorization service. */
  async revokeApplication(id, revoke) {
    const key = String(id ?? '').trim();
    if (!key) throw this.#error('INVALID_ARGUMENT', '缺少应用标识');
    this.#revoking.set(key, (this.#revoking.get(key) ?? 0) + 1);
    // An in-progress create whose authority result is not known cannot survive the revocation.
    this.#cancelOperations((op) => op.appId === key || !op.appId, 'NOT_AUTHORIZED', '应用授权已撤销');
    const closing = [];
    for (const p of this.registry.listAll()) {
      if (p.application?.id !== key) continue;
      this.registry.close(p.agentId, p.pointerId);
      if (this.#shouldUseHost()) closing.push(this.#hostRequest('pointer.close', { pointerId: p.pointerId }, { timeoutMs: 4000, onlyRunning: true }).catch((e) => {
        this.#log('撤权后关闭指针失败：' + (e?.message ?? e), 'warn');
      }));
    }
    try { return typeof revoke === 'function' ? await revoke() : undefined; }
    finally {
      await Promise.all(closing);
      const pending = (this.#revoking.get(key) ?? 1) - 1;
      if (pending) this.#revoking.set(key, pending);
      else this.#revoking.delete(key);
    }
  }

  // ------------------------------------------------------------------ host plumbing

  #shouldUseHost() {
    const running = this.host?.running;
    if (running === true) return true;
    if (running === undefined) return this.#hostStarted;
    return false;
  }

  async #hostRequest(op, payload, { timeoutMs, signal, beforeSend, onlyRunning = false } = {}) {
    if (this.#disposed) throw Object.assign(new Error('多路虚拟鼠标已关闭'), { code: 'WORKER_DEAD' });
    const host = this.host;
    if (!host || typeof host.request !== 'function') {
      const error = new Error('未配置 pointerhost 客户端');
      error.code = 'WORKER_DEAD';
      throw error;
    }
    if (onlyRunning && !this.#shouldUseHost()) throw this.#error('WORKER_DEAD', '原指针助手已退出');
    if (!onlyRunning && typeof host.ensureReady === 'function') await host.ensureReady({ warmOverlay: op === 'pointer.create' });
    if (this.#disposed) throw this.#error('WORKER_DEAD', '多路虚拟鼠标已关闭');
    beforeSend?.();
    this.#hostStarted = true;
    return await host.request(op, payload, { timeoutMs, ...(signal ? { signal } : {}) });
  }

  /** Fire-and-forget host request used by overlay / close / cleanup paths. Never throws. */
  #fireHost(op, payload, { timeoutMs = 4000, label = 'overlay', onlyRunning = false, cleanupOnly = false } = {}) {
    if (this.#disposed) return;
    const host = this.host;
    const cueGeneration = this.#cueGeneration, overlayEpoch = this.#overlayEpoch;
    const run = async () => {
      if (this.#disposed) return;
      if (!host || typeof host.request !== 'function' || (onlyRunning && !this.#shouldUseHost())) return;
      if (!onlyRunning && typeof host.ensureReady === 'function') await host.ensureReady();
      if (this.#disposed || (op.startsWith('overlay.') && overlayEpoch !== this.#overlayEpoch) ||
          (op === 'overlay.cue' && (cueGeneration !== this.#cueGeneration || !this.#canShow()))) {
        this.#visual.skipped++;
        return;
      }
      this.#hostStarted = true;
      const latest = op === 'overlay.cue' && this.store?.winAnimOn === false
        ? { ...payload, animate: false } : payload;
      await host.request(op, latest, { timeoutMs, ...(cleanupOnly ? { cleanupOnly: true } : {}) });
      if (op === 'overlay.cue') this.#visual.accepted++;
    };
    try {
      run().catch((error) => {
        this.#visual.failed++;
        this.#log(`${label} ${op} 失败：${error?.message ?? error}`, 'debug');
      });
    } catch (error) {
      this.#log(`${label} ${op} 失败：${error?.message ?? error}`, 'debug');
    }
  }

  // ------------------------------------------------------------------ overlay helpers

  #settleOverlay(sessionId, windowId) {
    const key = windowKey(windowId);
    if (!key) return;
    const sid = String(sessionId ?? '');
    const slot = `cua:${sid}:${key}`;
    // A completion alone must never create a new slot or start a helper.
    if (!this.#overlaySlots.get(sid)?.has(key)) return;
    this.#fireHost('overlay.settle', { slot });
  }

  clearOfficialCues() {
    this.#cueGeneration++;
    this.#releaseWarm();
    for (const sid of [...this.#overlaySlots.keys()]) this.#clearOverlaySession(sid, 'embedded kernel stopped');
  }

  #clearOverlaySession(sessionId, reason = '') {
    const sid = String(sessionId ?? '');
    if (!sid) return;
    this.#releaseWarm(sid);
    const slots = this.#overlaySlots.get(sid);
    if (!slots || slots.size === 0) return;
    this.#overlaySlots.delete(sid);
    for (const wid of slots.keys()) this.#fireHost('overlay.clear', { slot: 'cua:' + sid + ':' + wid, graceful: reason === 'turn/end' });
    this.#log(`overlay.clear ${slots.size} 个官方指针槽（session=${sid}${reason ? `，${reason}` : ''}）`, 'debug');
  }

  // ------------------------------------------------------------------ official in-flight

  #notifyOfficial() {
    for (const wake of [...this.#officialWaiters]) {
      try { wake(); } catch { /* waiter already settled */ }
    }
  }

  #decrementOfficial(key, { global = false, appId = '', epoch = this.#officialEpoch } = {}) {
    // A callback from a disposed subscription cannot decrement an operation after reattach.
    if (epoch !== this.#officialEpoch) return;
    if (global) {
      const appKey = String(appId ?? '').trim();
      if (appKey) {
        const nextApp = (this.#officialGlobalApps.get(appKey) ?? 0) - 1;
        if (nextApp > 0) this.#officialGlobalApps.set(appKey, nextApp);
        else this.#officialGlobalApps.delete(appKey);
      } else {
        this.#officialGlobalUnknown = Math.max(0, this.#officialGlobalUnknown - 1);
      }
      this.#notifyOfficial();
      return;
    }
    const next = (this.#official.get(key) ?? 0) - 1;
    if (next > 0) this.#official.set(key, next);
    else this.#official.delete(key);
    this.#notifyOfficial();
  }

  async #waitOfficialIdle(windowId, signal, timeoutMs, { global = false, appId = '' } = {}) {
    const key = global ? '' : windowKey(windowId);
    if (!global && !key) return 'idle';
    const deadline = Date.now() + timeoutMs;
    while (global ? this.officialPending() > 0 : this.officialPending(key, appId) > 0) {
      if (signal?.aborted === true) return 'aborted';
      if (this.#halted()) return 'halted';
      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'timeout';
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.#officialWaiters.delete(finish);
          try { signal?.removeEventListener?.('abort', finish); } catch { /* ignore */ }
          resolve();
        };
        const timer = setTimeout(finish, Math.max(1, Math.min(remaining, 40)));
        this.#officialWaiters.add(finish);
        try { signal?.addEventListener?.('abort', finish, { once: true }); } catch { /* ignore */ }
      });
    }
    if (signal?.aborted === true) return 'aborted';
    if (this.#halted()) return 'halted';
    return 'idle';
  }

  // ------------------------------------------------------------------ attach (events)

  /**
   * Subscribe to kernel / agent lifecycle events. Returns the list of disposers. `attach()` is
   * idempotent; listeners never await and never throw into the official dispatch path.
   */
  attach() {
    if (this.#attached || this.#disposing) return [];
    if (!this.ctx || typeof this.ctx.on !== 'function') return [];
    this.#attached = true;
    this.#disposed = false;

    const add = (name, handler) => {
      try {
        const off = this.ctx.on(name, handler);
        if (typeof off === 'function') this.#offs.push(off);
        else if (off && typeof off.dispose === 'function') this.#offs.push(() => off.dispose());
      } catch (error) {
        this.#log(`订阅 ${name} 失败：${error?.message ?? error}`, 'warn');
      }
    };

    const onOfficialSubmit = (ev) => {
      try {
        const method = String(ev?.method ?? '');
        const isObserve = OBSERVE_METHODS.has(method);
        // Overlap initial renderer startup with the first native capability/app
        // query. No process on plugin load, ordinary chat or unrelated observations.
        const discovery = this.host?.running === false &&
          (method === 'getCapabilities' || method === 'listApps' || method === 'findApps');
        const selecting = method === 'getApp' || method === 'launchApp' || method === 'listWindows';
        const targeted = !!ev?.target?.windowId;
        const parallelPolling = method === 'getState' && isParallelInputWindow(ev?.target?.windowId);
        const reading = targeted && !parallelPolling && (method === 'getState' || method === 'screenshot');
        const writing = targeted && !isObserve && method !== 'activate' && method !== 'show';
        if (!parallelPolling && (discovery || selecting || ((reading || writing) && (this.host?.running || this.#lostRenderer)))) {
          if (ev?.sessionId && !this.#warmSessions.has(ev.sessionId)) this.#prewarm(ev.sessionId);
        } else if (writing) this.#prewarm();
        const key = this.#windowIdentity(ev?.target?.windowId);
        // Official writes without a windowId (typeText/paste/pressKey/toggleMouse/app-level
        // snapshot... when params omit windowId) still touch the application behind a target.
        // Scope them by appId so unrelated apps are not blocked.
        const hasAppTarget = !!(ev?.target && typeof ev.target === 'object');
        const appId = String(ev?.target?.appId ?? '').trim();
        // Windowless input dispatches can be real system input even when the event omits
        // useSystemInput (typeText/paste/scroll always use system input on Windows). Only an
        // explicit useSystemInput:false may be scoped to one app; otherwise block globally.
        const windowlessSystemInput = key === '' && ev?.useSystemInput !== false && SYSTEM_INPUT_METHODS.has(method);
        const scopedAppId = ev?.useSystemInput === true || windowlessSystemInput ? '' : appId;
        const globalCounted = !isObserve && key === '' && hasAppTarget;
        const counted = !isObserve && key !== '';
        const epoch = this.#officialEpoch;
        const overlayEpoch = this.#overlayEpoch, generation = this.#cueGeneration;
        if (counted) {
          this.#official.set(key, (this.#official.get(key) ?? 0) + 1);
          this.#notifyOfficial();
        } else if (globalCounted) {
          if (scopedAppId) this.#officialGlobalApps.set(scopedAppId, (this.#officialGlobalApps.get(scopedAppId) ?? 0) + 1);
          else this.#officialGlobalUnknown += 1;
          this.#notifyOfficial();
        }
        const finished = ev?.finished;
        if (!finished || typeof finished.then !== 'function') {
          // Without a completion signal we cannot know when to stop yielding; do not block others.
          if (counted) this.#decrementOfficial(key, { epoch });
          else if (globalCounted) this.#decrementOfficial('', { global: true, appId: scopedAppId, epoch });
          return;
        }
        Promise.resolve(finished).then((res) => {
          if (counted) this.#decrementOfficial(key, { epoch });
          else if (globalCounted) this.#decrementOfficial('', { global: true, appId: scopedAppId, epoch });
          const wid = ev?.target?.windowId ?? res?.windowId;
          if (generation === this.#cueGeneration && overlayEpoch === this.#overlayEpoch && epoch === this.#officialEpoch && windowKey(wid) !== '') {
            if (!isObserve && res?.visualHint) this.#cue(ev.sessionId, wid, res.visualHint);
            if (!isObserve) this.#settleOverlay(ev?.sessionId, wid);
          }
        }, () => {
          if (counted) this.#decrementOfficial(key, { epoch });
          else if (globalCounted) this.#decrementOfficial('', { global: true, appId: scopedAppId, epoch });
        });
      } catch (error) {
        this.#log(`cua/operation-submit 处理失败（忽略）：${error?.message ?? error}`, 'warn');
      }
    };

    const onPrepare = (ev) => {
      if (!this.canRenderOfficialCue()) return;
      try {
        if (isParallelInputWindow(ev?.windowId)) return;
        const input = ev?.input;
        if (!input || input.type !== 'pointer') return; // never log key/text payloads
        this.#cue(ev.sessionId, ev.windowId, input);
      } catch (error) {
        this.#log(`cua/operation-prepare overlay 失败（忽略）：${error?.message ?? error}`, 'debug');
      }
    };

    const onSessionEvent = (session, event) => {
      try {
        const type = event?.type ?? event?.kind;
        if (type !== 'turn/end') return;
        const fromSession = typeof session === 'string'
          ? session
          : session?.id ?? session?.sessionId ?? session?.header?.id ?? session?.session?.id ?? '';
        const sid = String(fromSession || event?.sessionId || '');
        if (sid !== '') this.#clearOverlaySession(sid, 'turn/end');
      } catch (error) {
        this.#log(`session/event 清理 overlay 失败（忽略）：${error?.message ?? error}`, 'debug');
      }
    };

    const onAgentDisposed = (payload) => {
      try {
        const agent = payload?.agent;
        const sid = typeof agent === 'string' ? agent : String(agent?.id ?? '');
        if (sid === '') return;
        this.#cancelOperations((op) => op.agentId === sid, 'CANCELLED', '会话已结束');
        const removed = this.registry.removeAgent(sid);
        for (const pointer of removed) {
          this.#pointerPending.delete(pointer.pointerId);
          if (this.#shouldUseHost()) this.#fireHost('pointer.close', { pointerId: pointer.pointerId }, { label: 'pointer', timeoutMs: 4000, onlyRunning: true });
        }
        this.#clearOverlaySession(sid, 'agent/disposed');
      } catch (error) {
        this.#log(`agent/disposed 清理指针失败（忽略）：${error?.message ?? error}`, 'warn');
      }
    };

    add('cua/operation-submit', onOfficialSubmit);
    add('cua/operation-prepare', onPrepare);
    add('session/event', onSessionEvent);
    add('agent/disposed', onAgentDisposed);
    return this.#offs.slice();
  }

  // ------------------------------------------------------------------ operations

  async perform(action, args, execution) {
    const act = String(action ?? '').trim().toLowerCase();
    const input = args && typeof args === 'object' ? args : {};
    try {
      if (!ACTIONS.has(act)) {
        return { ok: false, code: 'INVALID_ARGUMENT', error: `未知 action "${String(action ?? '')}"（支持 ${[...ACTIONS].join(' / ')}）。` };
      }
      if (input.screenPoint!==undefined && act!=='click' && act!=='move' && act!=='scroll') return { ok:false, code:'INVALID_ARGUMENT', error:'screenPoint 仅用于 click、move 或 scroll。' };
      if (input.hoverMs !== undefined && act !== 'move') return { ok: false, code: 'INVALID_ARGUMENT', error: 'hoverMs 仅用于 move。' };
      if (this.store?.multiPointer !== true) {
        return { ok: false, code: 'MULTI_POINTER_DISABLED', error: DISABLED_ERROR };
      }
      const agentId = String(execution?.agent?.id ?? '');
      if (agentId === '') {
        return { ok: false, code: 'NOT_AUTHORIZED', error: '无法识别当前会话，已拒绝鼠标操作。' };
      }
      if (act === 'create') {
        const op = this.#startOperation(agentId, execution?.signal);
        try { return await this.#create(input, execution, agentId, op); }
        finally { op.done(); }
      }
      if (act === 'list') return this.#list(agentId);
      if (act === 'close') return await this.#close(input, execution, agentId);
      if (act === 'parallel') return await this.#parallel(input.actions, execution, agentId);
      return await this.#performWrite(act, input, execution, agentId);
    } catch (error) {
      this.#log(`computer_mouse ${act} 内部错误：${error?.stack ?? error}`, 'warn');
      return { ok: false, code: 'INTERNAL_ERROR', error: `鼠标操作内部错误：${error?.message ?? error}` };
    }
  }

  async #create(args, execution, agentId, op) {
    const initialMode = [this.store?.readOnly === true, this.#halted(), this.store?.pointerMode];
    const assertBindingCurrent = () => {
      this.#assertCurrent(op);
      if (initialMode[0] !== (this.store?.readOnly === true) || initialMode[1] !== this.#halted() || initialMode[2] !== this.store?.pointerMode)
        throw this.#error('CANCELLED', '操控模式已变更，请重新创建指针');
    };
    const deny = (e) => {
      const code = String(e?.code ?? 'CANCELLED');
      const error = String(e?.message ?? e);
      this.#auditAction({ agentId, action: 'create', args, decision: 'blocked', outcome: 'blocked', code, detail: error, operationId: op.operationId });
      return { ok: false, code, error };
    };
    try { assertBindingCurrent(); } catch (e) { return deny(e); }
    let authorization;
    try {
      authorization = await this.#awaitOperation(() => authorizeVisionWindow(this.ctx, { appHandle: args.appHandle, windowId: args.windowId }, execution), op.signal);
    } catch (error) {
      if (op.signal.aborted) return deny(op.signal.reason);
      authorization = { ok: false, error: String(error?.message ?? error) };
    }
    if (op.signal.aborted) return deny(op.signal.reason);
    if (!authorization?.ok) {
      const error = String(authorization?.error ?? '未获准操作该窗口。');
      this.#auditAction({ agentId, action: 'create', args, decision: 'blocked', outcome: 'blocked', code: 'NOT_AUTHORIZED', detail: error });
      return { ok: false, code: 'NOT_AUTHORIZED', error };
    }
    op.appId = authorization.application?.id || '';
    try { assertBindingCurrent(); } catch (e) { return deny(e); }
    const windowId = String(authorization.windowId ?? args.windowId ?? '');
    if (this.#quarantinedWindows.has(this.#windowIdentity(windowId)))
      return deny(this.#error('WORKER_UNCERTAIN', '本窗口上一次输入未确认结束，请重新启动插件后观察状态'));
    const target = {
      appHandle: String(authorization.appHandle ?? args.appHandle ?? ''),
      appName: String(authorization.appName ?? ''),
      windowId,
      hwnd: windowId,
      application: authorization.application ?? null,
    };
    const created = this.registry.create(agentId, target, { reservedColors: this.#overlayColors() });
    if (!created.ok) {
      const error = created.code === 'POINTER_LIMIT'
        ? `虚拟鼠标数量已达上限（每会话最多 ${this.registry.maxPerAgent} 个、总共最多 ${this.registry.maxTotal} 个）；请先 action:"close" 不用的 pointerId。`
        : '8 个指针颜色槽已用尽；请先 action:"close" 不用的 pointerId。';
      this.#auditAction({ agentId, action: 'create', args, decision: 'blocked', outcome: 'blocked', code: created.code, detail: error });
      return { ok: false, code: created.code, error };
    }
    const pointer = created.pointer;
    op.pointer = pointer;
    pointer.state = 'binding';
    let bindingSent = false;
    try {
      if (this.host instanceof PointerHostClient) this.#prewarm(agentId);
      const bound = await this.#hostRequest('pointer.create', {
        pointerId: pointer.pointerId,
        hwnd: String(pointer.windowId),
        colorIndex: pointer.colorIndex,
      }, {
        timeoutMs: 6000, signal: op.signal,
        beforeSend: () => {
          assertBindingCurrent();
          // A spawned process is not ready: check capabilities only after the shared hello.
          if (this.host instanceof PointerHostClient && !this.host.scopedCancellation)
            throw this.#error('PROTOCOL_MISMATCH', '当前 pointerhost 不支持单项取消与预检');
          bindingSent = true;
        },
      });
      assertBindingCurrent();
      const recheck = await this.#awaitOperation(() => authorizeVisionWindow(this.ctx, { appHandle: pointer.appHandle, windowId: pointer.windowId }, execution), op.signal);
      assertBindingCurrent();
      if (!recheck?.ok || recheck.application?.id !== pointer.application?.id) throw this.#error('NOT_AUTHORIZED', '窗口授权在绑定期间变化');
      // The helper reads the target window title at bind time (authoritative HWND owner) so the
      // risk guard can match custom keywords against the window title as well as the app identity.
      const observedTitle = typeof bound?.windowTitle === 'string' ? bound.windowTitle.trim().slice(0, 512) : '';
      if (observedTitle !== '') pointer.windowTitle = observedTitle;
      pointer.state = 'ready';
    } catch (error) {
      // Roll the registry back so a failed host binding does not leak a limit slot / colour.
      this.registry.close(agentId, pointer.pointerId);
      if (bindingSent && this.#shouldUseHost()) {
        try { await this.#hostRequest('pointer.close', { pointerId: pointer.pointerId }, { timeoutMs: 4000, onlyRunning: true }); }
        catch (cleanup) { this.#log('清理未完成的绑定失败：' + (cleanup?.message ?? cleanup), 'warn'); }
      }
      const code = String(error?.code ?? 'INTERNAL_ERROR');
      const msg = `创建虚拟鼠标失败：${this.#hostMessage(code, error)}`;
      this.#auditAction({ agentId, action: 'create', args, pointer, decision: 'failed', outcome: 'failed', code, detail: msg });
      return { ok: false, code, error: msg };
    }
    this.#auditAction({
      agentId,
      action: 'create',
      args,
      pointer,
      decision: 'allowed',
      outcome: 'created',
      detail: `created ${pointer.pointerId} (${pointer.colorName}) on window ${pointer.windowId}`,
    });
    return { ok: true, pointer };
  }

  #list(agentId) {
    const pointers = this.registry.list(agentId).filter((p) => p.state === 'ready').map((pointer) => ({
      pointerId: pointer.pointerId,
      colorName: pointer.colorName,
      colorIndex: pointer.colorIndex,
      windowId: pointer.windowId,
      appName: pointer.appName,
      state: pointer.state,
      position: { x: pointer.position?.x ?? 0, y: pointer.position?.y ?? 0 },
      queueDepth: this.#pointerPending.get(pointer.pointerId) ?? 0,
      ...(pointer.lastOp ? { lastOp: pointer.lastOp } : {}),
    }));
    return { ok: true, pointers };
  }

  async #close(args, execution, agentId) {
    const pointerId = String(args.pointerId ?? '').trim();
    if (pointerId === '') {
      return { ok: false, code: 'POINTER_NOT_FOUND', error: '缺少 pointerId；请用 action:"list" 查看当前会话的虚拟鼠标。' };
    }
    const closed = this.registry.close(agentId, pointerId);
    if (!closed.ok) {
      return { ok: false, code: 'POINTER_NOT_FOUND', error: `未找到属于当前会话的 pointerId "${pointerId}"；可用 action:"list" 查看。` };
    }
    const pointer = closed.pointer;
    this.#cancelOperations((op) => op.pointer === pointer, 'CANCELLED', '虚拟鼠标已关闭');
    try {
      if (this.#shouldUseHost()) await this.#hostRequest('pointer.close', { pointerId: pointer.pointerId, graceful:true }, { timeoutMs: 4000, onlyRunning: true });
    } catch (error) {
      // Registry removal already succeeded; worker-side cleanup failure is recorded, not fatal.
      const code = String(error?.code ?? 'INTERNAL_ERROR');
      const warning = `指针已从注册表移除，但通知 pointerhost 关闭失败：${error?.message ?? error}`;
      this.#log(warning, 'warn');
      this.#auditAction({ agentId, action: 'close', args, pointer, decision: 'failed', outcome: 'failed', code, detail: warning });
      return { ok: true, pointer, warning };
    }
    this.#auditAction({ agentId, action: 'close', args, pointer, decision: 'allowed', outcome: 'closed', detail: `closed ${pointer.pointerId}` });
    return { ok: true, pointer };
  }

  #inputController=new AbortController();
  get inputSignal(){return this.#inputController.signal;}
  #stopInput(){
    this.#inputController.abort();
    this.#inputController=new AbortController();
  }
  stopParallel() {
    this.#stopInput();
    this.#cancelOperations((op) => Boolean(op.group), 'CANCELLED', '并行批次已关闭');
  }

  async #parallel(actions, execution, agentId) {
    const reject = (code, error) => ({ ok: false, code, error });
    if (this.store?.parallelWindows !== true)
      return reject('PARALLEL_WINDOWS_DISABLED', '跨窗口并行未开启，请在御屏插件详情页确认；无需开启场景化批量执行');
    if (!Array.isArray(actions) || actions.length < 2 || actions.length > 4)
      return reject('INVALID_ARGUMENT', '并行请求需要 2–4 个动作');
    const hwnds = new Set();
    const items = [];
    for (const args of actions) {
      if (!args || typeof args !== 'object' || Array.isArray(args) || !REVIEWABLE_WRITES.has(args.action))
        return reject('INVALID_ARGUMENT', '并行请求只接受 move、click、drag、scroll');
      const pointer = this.registry.get(agentId, String(args.pointerId ?? '').trim());
      if (!pointer || pointer.state !== 'ready') return reject('POINTER_NOT_FOUND', '并行请求中的指针必须已创建且属于当前会话');
      const hwnd = this.#windowIdentity(pointer.windowId);
      if (hwnds.has(hwnd)) return reject('INVALID_ARGUMENT', '并行请求的每个动作必须绑定不同的顶层窗口');
      const copy = { ...args };
      try { items.push({ args: copy, gesture: parseGesture(copy.action, copy) }); }
      catch (e) { return reject(e.code, e.message); }
      hwnds.add(hwnd);
    }
    // All branches must reach the fully guarded pre-dispatch barrier. Once sent, outputs are
    // not atomic: an individual window can change or fail and its peers may already have run.
    const group = createParallelPreflight(items.length);
    const batchable = this.host?.parallelBatch === true && items.every(({ args, gesture }) => {
      const okKind = args.action === 'click' || args.action === 'move' ||
        (args.action === 'scroll' && this.host?.batchScroll === true);
      const explicitHold = args.action === 'click' && args.holdMs !== undefined && args.holdMs !== null && args.holdMs !== '' && gesture.holdMs > 0;
      return okKind &&
        gesture.screenPoint === undefined && gesture.hoverMs === undefined &&
        gesture.modifiers.length === 0 &&
        (!explicitHold || this.host?.independentHold === true) &&
        (args.action !== 'click' || gesture.clickCount === 1);
    });
    if (batchable) {
      group.cohortId = `p${process.pid}-${Date.now().toString(36)}-${++parallelCohortSequence}`;
      group.cohortSize = items.length;
      // Native replies arrive together, even when a move shares a batch with a 5 s hold.
      group.maxHoldMs = Math.max(...items.map(({ args, gesture }) => args.action === 'click' ? gesture.holdMs : 0));
    }
    const timings = this.#measureParallel ? parallelTimers(items.length) : null;
    group.timings = timings;
    const results = await Promise.all(items.map(async ({ args, gesture }) => {
      try {
        const result = await this.#performWrite(args.action, args, execution, agentId, group, gesture);
        if (!result.ok) group.refuse();
        return { action: args.action, ...result };
      } catch (error) {
        group.refuse();
        return { action: args.action, ...reject(error?.code ?? 'INTERNAL_ERROR', String(error?.message ?? error)) };
      }
    }));
    if (timings) this.#lastTimings = timings.finish();
    return { ok: true, results };
  }

  async #performWrite(act, args, execution, agentId, group = null, params = null) {
    let operationId, auditArgs=args;
    const blocked = (code, error, extraPointer = null) => {
      this.#auditAction({
        agentId,
        action: act,
        args:auditArgs,
        pointer: extraPointer,
        decision: 'blocked',
        outcome: 'blocked',
        code,
        detail: error,
        operationId,
      });
      return { ok: false, code, error, outcome: 'blocked' };
    };

    const pointerId = String(args.pointerId ?? '').trim();
    const pointer = this.registry.get(agentId, pointerId);
    if (!pointer || pointer.state !== 'ready') {
      return blocked(
        'POINTER_NOT_FOUND',
        pointerId === ''
          ? '缺少 pointerId；请先 action:"create" 创建虚拟鼠标，或用 action:"list" 查看。'
          : `未找到属于当前会话的 pointerId "${pointerId}"；请先 action:"create" 或 action:"list"。`,
      );
    }

    // An explicitly bound scroll must match this exact session-owned pointer before any handoff.
    if (act === 'scroll' && (args.appHandle !== undefined || args.windowId !== undefined) &&
        (typeof args.appHandle !== 'string' || args.appHandle !== pointer.appHandle ||
         typeof args.windowId !== 'string' || args.windowId !== pointer.windowId))
      return blocked('WINDOW_CHANGED', '滚轮目标与当前指针绑定的应用或窗口不一致', pointer);

    if (args.screenPoint!==undefined && (args.appHandle!==pointer.appHandle || args.windowId!==pointer.windowId))
      return blocked('WINDOW_CHANGED', 'screenPoint 必须绑定同一会话指针的应用和窗口。', pointer);

    try { params ??= parseGesture(act, args); } catch (e) { return blocked(e.code, e.message, pointer); }
    const { x:legacyX, y:legacyY, fromX, fromY, toX, toY, button, clickCount, holdMs, durationMs, deltaLinesX, deltaLinesY, modifiers, screenPoint, hoverMs } = params;

    const op = this.#startOperation(agentId, execution?.signal, { pointer, group });
    operationId = op.operationId;
    this.#pendingWrites += 1;
    const timings = group?.timings;
    const queuedAt = timings ? performance.now() : 0;
    const queued = (this.#pointerPending.get(pointer.pointerId) ?? 0) + 1;
    this.#pointerPending.set(pointer.pointerId, queued);
    pointer.queueDepth = queued;

    try {
      return await this.#enqueueWrite(op, async () => {
        const { signal } = op;
        if (timings) timings.measure('queueWaitMs', queuedAt);
        let bindingLease = null;
        const sameApplication = (auth) => auth?.application?.id && auth.application.id === pointer.application?.id;
        const authorize = async (watchBinding = false) => {
          const start = timings ? performance.now() : 0;
          let auth;
          try { auth = await this.#awaitOperation(() => authorizeVisionWindow(this.ctx, {
            appHandle: pointer.appHandle,
            windowId: pointer.windowId,
          }, watchBinding ? { ...execution, signal } : execution, { watchBinding }), signal); } finally { if (timings) timings.measure('authorizationMs', start); }
          this.#assertCurrent(op, { writing: true });
          if (!auth?.ok) throw this.#error('NOT_AUTHORIZED', String(auth?.error ?? '未获准操作该窗口'));
          if (!sameApplication(auth))
            throw this.#error('NOT_AUTHORIZED', '绑定窗口的应用身份已变化，请重新创建指针');
          if (watchBinding && auth.binding) bindingLease ??= auth.binding;
          return auth;
        };
        const assertLease = () => {
          if (bindingLease && !bindingLease.current())
            throw this.#error('NOT_AUTHORIZED', '窗口的应用授权已撤销或窗口绑定已变化。');
        };
        this.#assertCurrent(op, { writing: true });
        if (hoverMs !== undefined && this.host?.hoverDwell !== true)
          return blocked('PROTOCOL_MISMATCH', '当前虚拟鼠标助手不支持停留悬停，请重载御屏。', pointer);
        if (act === 'drag' && modifiers.length > 0 && this.host?.dragModifiers !== true)
          return blocked('PROTOCOL_MISMATCH', '当前虚拟鼠标助手不支持拖拽修饰键，请重载御屏。', pointer);
        await authorize(true);
        const wait = await this.#waitOfficialIdle(this.#windowIdentity(pointer.windowId), signal, this.officialWaitMs, { appId: pointer.application?.id });
        this.#assertCurrent(op, { writing: true });
        if (wait !== 'idle')
          throw this.#error('OFFICIAL_IN_FLIGHT', '目标窗口有未完成的官方 cua 写操作，请稍后重试');
        const assertDispatch = () => {
          this.#assertCurrent(op, { writing: true });
          assertLease();
          if (this.officialPending(pointer.windowId, pointer.application?.id))
            throw this.#error('OFFICIAL_IN_FLIGHT', '目标窗口出现新的官方 cua 写操作，本项未发送');
        };
        const guardStamp = () => JSON.stringify([this.store?.customKeywords ?? [], this.store?.customApps ?? []]);
        const stamp = guardStamp();
        const customKeywords = Array.isArray(this.store?.customKeywords) ? this.store.customKeywords : [];
        const needTitle = customKeywords.length > 0;
        let title = pointer.windowTitle ?? '', x=legacyX, y=legacyY, screenGeometry=null;
        if (screenPoint && this.host?.scopedCancellation!==true) return blocked('PROTOCOL_MISMATCH','助手未提供精确物理窗口矩形。',pointer);
        if (this.host instanceof PointerHostClient && this.host.scopedCancellation !== true)
          throw this.#error('PROTOCOL_MISMATCH', '当前 pointerhost 不支持单项取消');
        // Local gestures validate the window in the helper. Inspect only for extra evidence.
        if ((screenPoint || (group && !group.cohortId) || needTitle) && this.host?.scopedCancellation === true) {
          const info = await this.#hostRequest('pointer.inspect', { pointerId,...screenPoint && {screenGeometry:true} }, { timeoutMs: 2500, signal, beforeSend: assertDispatch, onlyRunning: true });
          if (typeof info?.windowTitle !== 'string') throw this.#error('PROTOCOL_MISMATCH', '助手未返回可信的窗口标题');
          title = info.windowTitle;
          pointer.windowTitle = title;
          if (screenPoint) {
            screenGeometry=screenPointLocal(screenPoint,info);
            if (!screenGeometry) return blocked('WINDOW_CHANGED','屏幕点窗口物理矩形未验证或已变化，请重新读取同窗。',pointer);
            ({x,y}=screenGeometry);
            auditArgs={...args,x,y};
          }
          if (group) {
            if (!Number.isInteger(info.width) || !Number.isInteger(info.height) || info.width <= 0 || info.height <= 0)
              throw this.#error('PROTOCOL_MISMATCH', '助手未返回可信的窗口尺寸，无法验证并行操作');
            const points = act === 'drag' ? [[fromX, fromY], [toX, toY]] : [[x, y]];
            if (points.some(([px, py]) => px < 0 || py < 0 || px >= info.width || py >= info.height))
              return blocked('OUT_OF_BOUNDS', '并行预检发现坐标超出当前窗口', pointer);
          }
        }
        this.#assertCurrent(op, { writing: true });
        const modExtra = modifiers.length > 0 ? { modifiers } : {};
        const guardParams = act === 'drag'
          ? { pointerId, appHandle: pointer.appHandle, windowId: pointer.windowId, appName: pointer.appName, fromX, fromY, toX, toY, button, durationMs, ...modExtra }
          : act === 'click'
            ? { pointerId, appHandle: pointer.appHandle, windowId: pointer.windowId, appName: pointer.appName, x, y, button, clickCount, holdMs, ...modExtra }
            : act === 'scroll'
              ? { pointerId, appHandle: pointer.appHandle, windowId: pointer.windowId, appName: pointer.appName, x, y, deltaLinesX, deltaLinesY, ...modExtra }
              : { pointerId, appHandle: pointer.appHandle, windowId: pointer.windowId, appName: pointer.appName, x, y, ...(hoverMs !== undefined && { hoverMs }) };
        const request = { method: act === 'move' ? 'mouseMove' : act, params: guardParams };
        const checkFinalPolicy = () => {
          assertDispatch();
          if (stamp !== guardStamp()) throw this.#error('CANCELLED', '风险规则已变化，请重新确认操作');
        };
        const getCurrentPolicy = () => ({
          readOnly: this.store?.readOnly === true, haltUntil: this.#halted() ? Date.now() + 1 : 0,
          stale: stamp !== guardStamp(), customKeywords: this.store?.customKeywords ?? [], customApps: this.store?.customApps ?? [],
          targetApp: pointer.appName, application: pointer.application, windowTitle: title,
        });
        // Risky writes need standalone confirmation, not several overlapping cards or consent
        // implicitly shared by two windows in one parallel request.
        const guardStart = timings ? performance.now() : 0;
        if (group && classifyPointerRequest(request, getCurrentPolicy()).verdict === 'confirm') {
          if (timings) timings.measure('guardMs', guardStart);
          return blocked('PARALLEL_RISK', '敏感目标需要单独确认，不能放进并行请求', pointer);
        }
        try {
          await this.#awaitOperation(() => confirmPointerRisk(this.ctx, request, {
            agent: execution?.agent, signal, logger: this.#guardLogger,
            ...getCurrentPolicy(), getCurrentPolicy,
          }), signal);
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          const code = String(error?.code || 'USER_DENIED_HIGH_RISK');
          return blocked(code, stripCodePrefix(error?.message ?? error, code) || '守卫拒绝了该鼠标操作', pointer);
        } finally { if (timings) timings.measure('guardMs', guardStart); }
        // The live signal only covers local changes. Re-read persistent grants after waits,
        // keeping the original binding for the synchronous send check.
        if (!group || !bindingLease) await authorize(Boolean(bindingLease));
        assertDispatch();
        if (group) {
          const barrierStart = timings ? performance.now() : 0;
          try {
            group.arrive();
            const groupError = await this.#awaitOperation(() => group.ready, signal);
            if (groupError) throw groupError;
            await authorize(Boolean(bindingLease));
            const finalError = await this.#awaitOperation(() => group.confirm(checkFinalPolicy), signal);
            if (finalError) throw finalError;
          } finally { if (timings) timings.measure('preflightMs', barrierStart); }
        }
        const hostPayload = act === 'drag'
          ? { pointerId, fromX, fromY, toX, toY, durationMs, button, ...modExtra }
          : act === 'click'
            ? { pointerId, x, y, button, clickCount, holdMs, ...modExtra }
            : act === 'scroll'
              ? { pointerId, x, y, deltaLinesX, deltaLinesY, ...modExtra }
              : { pointerId, x, y, ...(hoverMs !== undefined && { hoverMs }) };
        if (this.host?.scopedCancellation === true) {
          if (needTitle) hostPayload.expectedTitle = title;
          hostPayload.animate = this.store?.winAnimOn !== false;
          if (group?.cohortId) { hostPayload.cohortId = group.cohortId; hostPayload.cohortSize = group.cohortSize; }
          if (screenGeometry) {hostPayload.expectedRawRect=screenGeometry.expectedRawRect;hostPayload.expectedFrameRect=screenGeometry.expectedFrameRect;}
        }
        const timeoutMs = group?.cohortId ? 7000 + group.maxHoldMs : act === 'click'
          ? 7000 + clickCount * holdMs + (clickCount - 1) * 60
          : act === 'drag' ? 7000 + durationMs : 4000 + (hoverMs ?? 0);
        const position = act === 'drag' ? { x: toX, y: toY } : { x, y };
        let started = false, handedOff = false;
        let dispatchedAt = 0;
        const checkSend = (handoff = false) => group ? group.beforeSend(checkFinalPolicy, handoff) : checkFinalPolicy();
        let writeToken;
        let finishScene = null;
        let response = null;
        let requestError = null, disposition;
        try {
          response = await this.#hostRequest('pointer.' + act, hostPayload, {
            timeoutMs, signal: bindingLease ? AbortSignal.any([signal, bindingLease.signal]) : signal, onlyRunning: true,
            beforeSend: () => {
              try {
                checkSend();
                started = true;
                try { writeToken = this.#onWriteStart?.({ action: act, pointer, operationId }); }
                catch (e) { this.#log('onWriteStart 失败：' + (e?.message ?? e), 'warn'); }
                // Reserve the authenticated physical window and app just before native handoff.
                checkSend();
                finishScene = beginGainSceneWrite(this.ctx, this.#windowIdentity(pointer.windowId), {
                  applicationId: pointer.application?.id,
                }, this.#sceneMutation);
                checkSend(true);
                handedOff = true;
                if (timings) dispatchedAt = performance.now();
              } catch (error) {
                // A failed scene reservation before the first send must be visible to
                // the next lane synchronously, not after this request's async rejection.
                group?.refuseCommit();
                throw error;
              }
            },
          });
          if (response?.posted !== true || response?.partial === true || response?.releasePosted === false ||
              (hoverMs !== undefined && (response.hoverPosted !== true || response.messages !== 2)))
            throw this.#error('POST_FAILED', '助手未确认窗口消息完整投递');
        } catch (error) {
          requestError = error;
          response = error?.response ?? response;
        } finally {
          if (timings && handedOff) timings.measure('nativeDispatchMs', dispatchedAt);
          disposition = pointerDispatch({ handedOff, response, error: requestError });
          try { finishScene?.({ uncertain: disposition.uncertain }); }
          catch { this.#log('场景失效保护未能确认结算', 'warn'); }
          if (started) {
            try {
              this.#onWriteEnd?.({ action: act, pointer, operationId, writeToken, posted: response?.posted === true,
                code: requestError?.code ?? null, response, outcome: disposition.outcome });
            } catch (e) { this.#log('onWriteEnd 失败：' + (e?.message ?? e), 'warn'); }
          }
        }
        if (requestError) {
          const code = String(requestError?.code || 'INTERNAL_ERROR');
          if (code === 'WORKER_DEAD') this.#invalidateHost();
          if (!handedOff) return blocked(code, this.#hostMessage(code, requestError), pointer);
          else if (code === 'POINTER_NOT_FOUND' || code === 'WINDOW_GONE') this.#retireDeadPointer(pointer, code);
          if (disposition.uncertain && code !== 'WORKER_DEAD') {
            const window = this.#windowIdentity(pointer.windowId);
            this.#addQuarantine(window);
            this.#cancelOperations((other) => other !== op && other.pointer && this.#windowIdentity(other.pointer.windowId) === window,
              'WORKER_UNCERTAIN', '该窗口有未确认的输入，不继续派发');
          }
          const error = this.#hostMessage(code, requestError) + (response?.releasePosted === false ? ' 鼠标抬起未获确认。' : '');
          this.#auditAction({
            agentId, action: act, args:auditArgs, pointer, decision: disposition.decision, outcome: disposition.outcome,
            code, detail: error + (response?.releasePosted === true ? ' 已补发鼠标抬起。' : ''), operationId, response,
          });
          return { ok: false, code, error, outcome: disposition.outcome, posted: response?.posted === true,
            partial: response?.partial === true || Number.isSafeInteger(response?.messages) && response.messages > 0,
            releasePosted: response?.releasePosted,
            ...(Number.isSafeInteger(response?.messages) && { messages: response.messages }),
            ...safeDragFields(act, response) };
        }

        this.registry.updatePosition(pointerId, position.x, position.y);
        pointer.lastOp = act;
        const messages = Number.isFinite(Number(response?.messages)) ? Number(response.messages) : 0;
        this.#auditAction({
          agentId, action: act, args:auditArgs, pointer, decision: disposition.decision, outcome: disposition.outcome, operationId, response,
          detail: 'pointer.' + act + ' posted=true messages=' + messages + ' at (' + position.x + ',' + position.y + ')',
        });
        return { ok: true, pointer, posted: true, messages, position, outcome: disposition.outcome,
          ...(hoverMs !== undefined && { hoverPosted: true }), ...safeDragFields(act, response) };
      });
    } catch (error) {
      const code = String(error?.code || 'INTERNAL_ERROR');
      if (code === 'POINTER_NOT_FOUND' || code === 'WINDOW_GONE') this.#retireDeadPointer(pointer, code);
      if (code === 'WORKER_DEAD') this.#invalidateHost();
      return blocked(code, this.#hostMessage(code, error), pointer);
    } finally {
      op.done();
      const left = (this.#pointerPending.get(pointer.pointerId) ?? 1) - 1;
      if (left > 0) this.#pointerPending.set(pointer.pointerId, left);
      else this.#pointerPending.delete(pointer.pointerId);
      pointer.queueDepth = Math.max(0, left);
      this.#pendingWrites = Math.max(0, this.#pendingWrites - 1);
      // Always fired after the pending counter is decremented (also for writes refused before
      // onWriteStart): lets the host re-check settle/idle after a guard denial or official wait.
      if (this.pendingCount() === 0) {
        try { this.#onWriteIdle?.(); } catch (error) { this.#log(`onWriteIdle 回调失败（忽略）：${error?.message ?? error}`, 'warn'); }
      }
    }
  }

  // ------------------------------------------------------------------ lifecycle

  /**
   * Cancel every queued/in-flight pointer write and drop all pointers + official overlay slots.
   * `clearAll` is only sent when the host has actually been started; failures are swallowed.
   */
  async abortAll(reason = 'abort') {
    this.#stopInput();
    if (this.#reset) return this.#reset;
    const code = reason === 'disabled' ? 'MULTI_POINTER_DISABLED'
      : reason === 'read_only' ? 'READ_ONLY_MODE'
        : reason === 'esc' ? 'HALTED_BY_USER' : 'CANCELLED';
    this.#cancelOperations(() => true, code, '多路鼠标操作已中止（' + String(reason) + '）');
    if (reason === 'esc' || reason === 'dispose') {
      for (const ctrl of this.#windowWriteOps) ctrl.abort(this.#error(code, '窗口操作已中止（' + String(reason) + '）'));
    }
    const removed = this.registry.clear();
    this.#pointerPending.clear();
    this.#overlaySlots.clear();
    this.#warmSessions.clear();
    this.#overlayEpoch++;
    // The official kernel owns its writes. Virtual reset/clearAll cannot finish them.
    const clear = Promise.resolve().then(async () => {
      if (this.#shouldUseHost()) {
        try { await this.#hostRequest('clearAll', {}, { timeoutMs: 5000, onlyRunning: true }); }
        catch (error) { this.#log('pointerhost clearAll 失败：' + (error?.message ?? error), 'warn'); }
      }
      return { ok: true, pointers: removed.length };
    });
    this.#reset = clear;
    try { return await clear; }
    finally { if (this.#reset === clear) this.#reset = null; }
  }

  /** Unsubscribe, cancel everything, stop the helper. Safe to call more than once. */
  async dispose() {
    this.#disposing = true;
    const offs = this.#offs.splice(0);
    this.#attached = false;
    for (const off of offs) {
      try { off(); } catch { /* already disposed */ }
    }
    // The event subscription has ended; detached completions must not affect a later attach.
    this.#officialEpoch++;
    this.#official.clear();
    this.#officialGlobalApps.clear();
    this.#officialGlobalUnknown = 0;
    this.#notifyOfficial();
    await this.abortAll('dispose');
    // Set only after abortAll has sent its own clearAll; any late official `finished` callback
    // that was registered before dispose will then be ignored instead of respawning the helper.
    this.#disposed = true;
    try { await this.host?.stop?.(); } catch (error) {
      this.#log(`停止 pointerhost 失败（忽略）：${error?.message ?? error}`, 'warn');
    }
    this.#hostStarted = false;
    this.#overlaySlots.clear();
    this.#warmSessions.clear();
    this.#disposing = false;
  }
}
