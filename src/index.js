import z from '@deepseek-ai/schemastery';
import { bundledHelperVersion, createHelperPreparation } from './cua-helper-stage.js';
import { createWindowGainProvider } from './host/window-gain-provider.js';
import { sceneLedgerForHost } from './host/cordis-adapter.js';
import { observationScope, sameScope } from './observation-results.js';
import { classifyDispatch } from './dispatch-classification.js';
import { protectionScope, protectionFeed } from './protection-scope.js';
import { superviseKernel } from './kernel-lifecycle.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ComputerUseRegistry from '../kernel/computer-use/lib/index.js';
import * as cuaWindows from '../kernel/cua-windows/lib/index.js';
import { THEMES, STYLES, TAKEOVER_MOTIONS, BRAND_SIGNATURE_FONTS, DEFAULT_THEME, DEFAULT_STYLE, DEFAULT_TAKEOVER_MOTION, DEFAULT_BRAND_SIGNATURE_FONT, themeOf, styleOf, takeoverMotionOf, brandSignatureFontOf, paletteOf } from './themes.js';
import { Store } from './state.js';
import { SessionRegistry } from './session-registry.js';
import { OBSERVE_METHODS, POLICY, assertCurrentGuard, confirmHighRisk, clearSessionApprovals } from './guard.js';
import { Dashboard, listenDashboardWithRetry, summaryLibraryExtra } from './dashboard.js';
import { ActivityWindow, composeSubtext, DEFAULT_SETTLE_MS } from './activity-window.js';
import { CuaWorker } from './worker-client.js';
import { VisionDaemon, enrichSparseState } from './vision-daemon.js';
import { registerYupingTools } from './yuping-tools.js';
import { createPreferenceBridge } from './preferences.js';
import { AppNotes } from './notes.js';
import { RecipeLibrary } from './recipes.js';
import { createMemoryHintTracker } from './memory-hint.js';
import { AuditLog } from './audit.js';
import { createPerfMetrics } from './perf-metrics.js';
import { buildDoctorReport } from './doctor.js';
import { readAppGrants, invalidateAppIconCache } from './application-grants.js';
import { createEscWatchdog } from './esc-watchdog.js';
import { UserQuestionError as HostUserQuestionError } from '@deepseek-ai/dsh-user-questions';
import { installHostCompat, RC3_HOST, RC4_HOST, detectHostVersion, hasNativeQuestionTimeout } from './host-compat.js';
import { PointerHub } from './pointers/hub.js';
import { BorderRelay, resolveBorderAnimator } from './pointers/border-relay.js';
import { resolveRuntimeExe } from './line-daemon.js';
import { createPostWritePrefetch } from './vision-prefetch.js';

export const name = 'dsh-native-uia';
export const Config = z.object({
  progressiveDisclosure: z.boolean().default(true)
    .description('按需加载官方 CUA 能力说明，关闭后使用内核的完整声明。'),
  simulateUserInput: z.boolean().default(false)
    .description('官方 CUA 测试选项：将本提供者所有会话的输入视作模拟用户输入，供两个独立 Harness 进程测试输入干扰；日常使用关闭，不改变系统输入授权。'),
  ocrConcurrency: z.union([z.const('auto'), z.const(1), z.const(2)]).default('auto')
    .description('OCR 并发：auto 在资源充足且确有并发任务时开启第二路；1 固定单路；2 允许双路。'),
  minimalModePolicy: z.union([z.const('off'), z.const('discovery')]).default('off')
    .description('Minimal 预设的御屏增益：off 完全隐藏；discovery 只显示说明入口，不开放操控。'),
});
export const inject = ['tools', 'systemPrompt', 'subprocess', 'agents'];

const INDICATOR_SCRIPT = fileURLToPath(new URL('../worker/indicator-server.ps1', import.meta.url));
const POINTERHOST_EXE = fileURLToPath(new URL('../worker/bin/pointerhost.exe', import.meta.url));
// Shown in the settings panel; derived from the same pin manifest the helper staker verifies, so
// bumping the bundled binaries without touching this file still reports the real version.
const HELPER_VERSION = bundledHelperVersion();

/**
 * Stage pointerhost beside the other helpers (~/.dsh/native-uia/bin) so it starts at the user's
 * normal integrity level even when the plugin directory carries a Low Mandatory Label. Windows
 * UIPI would otherwise reject its window messages to Medium-integrity targets. Same versioned
 * copy strategy as the OCR/WGC/popup helpers; a failure falls back to the repo path.
 */
function stagePointerHostExe() {
  if (process.platform !== 'win32' || !existsSync(POINTERHOST_EXE)) return POINTERHOST_EXE;
  return resolveRuntimeExe(POINTERHOST_EXE);
}

const METHOD_LABELS = {
  launchApp: '启动应用',
  activate: '切到前台',
  show: '恢复窗口',
  invoke: '执行控件',
  performAction: '元素动作',
  click: '点击',
  drag: '拖拽',
  scroll: '滚动',
  mouseMove: '悬停',
  toggleMouse: '按键状态',
  setValue: '写入值',
  selectText: '选中文本',
  typeText: '输入文本',
  paste: '粘贴文本',
  pressKey: '按键',
  sendKeyEvent: '按键事件',
  screenshot: '后台截屏',
  getState: '读取控件树',
  listWindows: '读取窗口',
  listApps: '读取应用',
};

function envMs(name, fallback, min = 0) {
  const raw = Number(process.env[name] ?? fallback);
  const value = Number.isFinite(raw) && raw >= min ? raw : fallback;
  return Math.min(2_147_483_647, Math.max(min, value));
}

export function apply(ctx, config = {}) {
  const dataDir = config.dataDir ?? join(homedir(), '.dsh', 'native-uia');
  const host = config.dashboardHost ?? '127.0.0.1';
  const port = config.dashboardPort ?? 3099;
  mkdirSync(dataDir, { recursive: true });

  const store = new Store();
  const leaseDefault = envMs('DSH_NATIVE_UIA_LEASE_MS', 300000, 1000);
  const configuredLease = Number(config.leaseMs ?? leaseDefault);
  const leaseMs = Number.isFinite(configuredLease)
    ? Math.min(2_147_483_647, Math.max(1000, configuredLease)) : leaseDefault;
  const settingsPath = join(dataDir, 'settings.json');
  const logger = (text, level = 'info') => store.line(text, level);

  const saveSettings = () => {
    try {
      writeFileSync(settingsPath, JSON.stringify({
        pointerMode: store.pointerMode,
        theme: store.themeId,
        style: store.styleId,
        ring: store.ringOn === true,
        pill: store.pillOn === true,
        mist: store.mistOn === true,
        showBrandSignature: store.showBrandSignature === true,
        brandSignatureFont: store.brandSignatureFont,
        takeoverMotion: store.takeoverMotion,
        captureExclude: store.captureExclude === true,
        livePreview: store.livePreview === true,
        winAnim: store.winAnimOn === true,
        scenarioBatches: store.scenarioBatches === true,
        multiPointer: store.multiPointer === true,
        parallelWindows: store.parallelWindows === true,
        readOnly: store.readOnly === true,
        customKeywords: store.customKeywords,
        customApps: store.customApps,
      }));
    } catch { /* best-effort */ }
  };

  try {
    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (saved && (saved.pointerMode === 'auto' || saved.pointerMode === 'foreground' || saved.pointerMode === 'background')) {
      store.setPointerMode(saved.pointerMode);
    }
    if (saved && THEMES.some((t) => t.id === saved.theme)) store.themeId = saved.theme;
    if (saved) store.setStyle(saved.style);
    if (saved && typeof saved.ring === 'boolean') store.ringOn = saved.ring;
    if (saved && typeof saved.pill === 'boolean') store.pillOn = saved.pill;
    if (saved && typeof saved.mist === 'boolean') store.mistOn = saved.mist;
    if (saved && typeof saved.showBrandSignature === 'boolean') store.setBrandSignature(saved.showBrandSignature);
    if (saved) store.setBrandSignatureFont(saved.brandSignatureFont);
    if (saved) store.setTakeoverMotion(saved.takeoverMotion);
    if (saved && typeof saved.captureExclude === 'boolean') store.captureExclude = saved.captureExclude;
    if (saved && typeof saved.livePreview === 'boolean') store.livePreview = saved.livePreview;
    if (saved && typeof saved.winAnim === 'boolean') store.winAnimOn = saved.winAnim;
    if (saved && typeof saved.scenarioBatches === 'boolean') store.setScenarioBatches(saved.scenarioBatches);
    if (saved && typeof saved.multiPointer === 'boolean') {
      store.setPointerCapability(saved.multiPointer);
    }
    if (saved && typeof saved.readOnly === 'boolean') store.setReadOnly(saved.readOnly);
    if (saved && (Array.isArray(saved.customKeywords) || Array.isArray(saved.customApps))) {
      store.setCustomGuard({ keywords: saved.customKeywords, apps: saved.customApps });
    }
  } catch { /* no settings file yet */ }

  const optional = (svc) => {
    try { return typeof ctx.get === 'function' ? ctx.get(svc) : undefined; } catch { return undefined; }
  };

  let hostCompat = null;
  try {
    const hostVersion = detectHostVersion(ctx);
    const uq = optional('userQuestions');
    const nativeAsk = hasNativeQuestionTimeout(uq);
    if (hostVersion === RC3_HOST || hostVersion === RC4_HOST || nativeAsk) {
      hostCompat = installHostCompat({ ctx, optional, logger, errorClass: null });
    } else {
      // rc.2: keep the host's own UserQuestionError so instanceof checks in the
      // embedded kernel and the host service keep matching after wrapping.
      hostCompat = installHostCompat({ ctx, optional, logger, errorClass: HostUserQuestionError });
    }
  } catch (error) {
    logger(`宿主兼容补偿安装失败（不影响其它功能）：${error?.message ?? error}`, 'warn');
  }
  let borderRelay = null;
  // ---- Desktop whale capsule + ambient glow overlay (indicator-server.ps1) ----
  const perfMetrics = createPerfMetrics();
  const indicator = new CuaWorker({
    script: INDICATOR_SCRIPT,
    logger,
    onEvent: (kind, payload) => {
      if (kind === 'worker' && payload?.started === false) {
        activity.indicatorExited(payload.epoch);
        logger(`指示层进程已退出（第 ${payload.epoch} 代）：${payload.reason ?? ''}；下一次命令自动派生`, 'warn');
      } else if(kind==='silk') activity.onSilkEvent(payload,payload.workerEpoch);
    },
  });

  const activity = new ActivityWindow({
    indicator,
    metrics: perfMetrics,
    logger,
    resolveBounds: () => null,
    resolveTargetHwnd: () => (Number(store.target?.hwnd) > 0 ? Number(store.target.hwnd) : 0),
    resolveLabel: () => composeSubtext(store),
    resolveMode: () => store.pointerMode,
    resolvePalette: () => paletteOf(store.themeId),
    resolveStyle: () => store.styleId,
    resolveRing: () => store.ringOn !== false,
    resolvePill: () => store.pillOn !== false,
    resolveMist: () => store.mistOn !== false,
    resolveBrandSignature: () => store.showBrandSignature === true,
    resolveBrandSignatureFont: () => store.brandSignatureFont,
    resolveTakeoverMotion: () => store.takeoverMotion,
    resolveCaptureExclude: () => store.captureExclude === true,
    resolveReducedMotion: () => store.winAnimOn !== true,
    onSilkLanded: event => borderRelay?.showHint(event),
    onSilkReturnStarted: event => borderRelay?.hideReturn(event),
    resolveBeginWindow: owner => borderRelay?.beginVisual(owner),
    leaseMs,
    canEnd: () => store.busy !== true && !activity.hasNativeHolds,
    onState: (running) => {
      store.running = running;
      if (running === false) store.setTarget(null);
    },
  });

  // ---- Pure-gain native vision daemon (WGC + WinRT OCR/SoM), app notes & recipe library ----
  const vision = new VisionDaemon({ ocrConcurrency: config.ocrConcurrency, metrics: perfMetrics });
  const notes = new AppNotes(dataDir);
  const recipes = new RecipeLibrary(dataDir);
  const memoryHints = createMemoryHintTracker({ notes, recipes, enabled: () => store.readOnly !== true });
  const audit = new AuditLog(dataDir, { metrics: perfMetrics });
  const appIconCache = {};

  // One registry owns session targets, active turns/agents, the current session and the per-agent
  // recent raw UIA snapshots. The snapshots are only optional context for computer_find; the
  // model-facing source of truth remains the official getState result it already received.
  // `registry.stateCache` is the Map handed to registerYupingTools as `stateCache`.
  const registry = new SessionRegistry({
    setTarget: (target) => store.setTarget(target),
  });
  const invalidateVisualState = (hwnd) => {
    vision.invalidateCache(hwnd);
    registry.invalidateState(hwnd);
  };
  const windowGainProvider = createWindowGainProvider(ctx);
  const observedVersions = new WeakMap();
  const retiredAgents = new WeakSet();
  let readOnlyGeneration = 0;
  let haltGeneration = 0;
  let revokeGeneration = 0;
  let revokeGlobal = 0;
  const appRevokes = new Map();
  const revokingApps = new Map();
  let lifecycleDisposed = false;
  const currentWriteGuard = (agent, appId) => {
    const startingRevoke = appRevokes.get(appId) ?? 0;
    const startingRevokeGlobal = revokeGlobal;
    const startingReadOnly = readOnlyGeneration;
    const startingHalt = haltGeneration;
    const startingProvider = windowGainProvider.snapshot();
    return () => ({
      readOnly: store.readOnly === true || startingReadOnly !== readOnlyGeneration,
      haltUntil,
      stale: lifecycleDisposed || startingHalt !== haltGeneration || startingProvider !== windowGainProvider.snapshot()
        || (appId && (startingRevokeGlobal !== revokeGlobal || startingRevoke !== (appRevokes.get(appId) ?? 0) || revokingApps.has(appId)))
        || (agent != null && typeof agent === 'object' && retiredAgents.has(agent)),
      customKeywords: store.customKeywords,
      customApps: store.customApps,
    });
  };

  // Short Esc / panel stop latch: Esc cancels the current run and briefly rejects queued calls
  // at the kernel beforeDispatch choke point. It auto-clears, so a later control attempt goes
  // through the normal authorization flow again instead of requiring a manual resume.
  const HALT_LATCH_MS = 1500;
  let haltUntil = 0;
  let haltTimer = null;

  const releaseActivePrograms = () => {
    const programs = optional('cuaPrograms');
    const agents = optional('agents');
    if (programs && typeof programs.release === 'function' && agents && typeof agents.get === 'function') {
      for (const sid of [...registry.activeAgents]) {
        const ag = agents.get(sid);
        if (ag) void programs.release(ag).catch(() => {});
      }
    }
    registry.activeAgents.clear();
  };

  const clearHalt = () => {
    haltUntil = 0;
    if (haltTimer !== null) clearTimeout(haltTimer);
    haltTimer = null;
    store.setKilled(false);
  };

  const triggerHalt = () => {
    borderRelay?.reset();
    haltGeneration += 1;
    haltUntil = Date.now() + HALT_LATCH_MS;
    store.setKilled(true);
    if (haltTimer !== null) clearTimeout(haltTimer);
    haltTimer = setTimeout(() => {
      haltTimer = null;
      if (Date.now() >= haltUntil) store.setKilled(false);
    }, HALT_LATCH_MS + 50);
    haltTimer.unref?.();
    const coverage = currentProtection();
    if (coverage.embeddedKernel) releaseActivePrograms();
    const emergency = coverage.emergencyStop ? optional('cuaEmergency') : null;
    if (emergency && typeof emergency.abortAll === 'function') {
      void Promise.resolve(emergency.abortAll('用户按下 Esc 或从面板终止了电脑操控'))
        .catch((error) => logger(`中止在途 CUA 操作失败：${error?.message ?? error}`, 'warn'));
    }
    void Promise.resolve(pointers.abortAll('esc'))
      .catch((error) => logger(`中止多路虚拟鼠标操作失败：${error?.message ?? error}`, 'warn'));
  };

  // ---- Unified preference bridge (bidirectional sync with ui-cua via configEditor, zero duplicate services) ----
  let syncExternalPreference = null;
  const prefs = createPreferenceBridge(ctx, store, optional, {
    onExternalChange: (field, blocked) => syncExternalPreference?.(field, blocked),
  });
  // An official event's finished promise is only settlement, even when it resolves. The native
  // disposition callback owns audit for the exact guarded request, not the fuzzy event key.
  const officialByRequest = new WeakMap();
  const officialExecByRequest = new WeakMap();
  const waitingOfficial = new Map();
  const activeOfficial = new Set();
  const officialKey = (sid, method, appId, windowId) => JSON.stringify(
    [sid ?? '', method, appId ?? '', windowId ?? ''].map(String),
  );
  const completeOfficial = (op, disposition, code = null, evidence = {}) => {
    if (op.done) return;
    op.done = true;
    activeOfficial.delete(op);
    clearTimeout(op.timer);
    const list = waitingOfficial.get(op.key);
    list?.delete(op);
    if (list?.size === 0) waitingOfficial.delete(op.key);
    const { decision, outcome } = disposition;
    Object.assign(op.step, { status: outcome, ms: Math.max(0, Date.now() - op.step.at) });
    if (outcome === 'dispatched') store.actionDone(1);
    audit.record({ ...op.base, decision, operationId: op.id, outcome, code,
      releasePosted: evidence.releasePosted, partial: evidence.partial });
  };
  const submitOfficial = (request, base, signal) => {
    const key = officialKey(base.agentId, base.method, base.application?.id, base.windowId);
    const step = store.step({ label: METHOD_LABELS[base.method] ?? base.method, kind: 'cua', status: 'running',
      detail: base.application?.name ?? '' });
    if (activeOfficial.size >= 512) completeOfficial(activeOfficial.values().next().value, classifyDispatch(), 'NO_RESULT');
    const op = { id: randomUUID(), key, base, step, signal, done: false };
    activeOfficial.add(op);
    const list = waitingOfficial.get(key) ?? new Set();
    list.add(op);
    waitingOfficial.set(key, list);
    officialByRequest.set(request, op);
    op.timer = setTimeout(() => {
      completeOfficial(op, classifyDispatch(), 'NO_AUTHORITATIVE_RESULT');
    }, 120000);
    op.timer.unref?.();
  };
  let toolVisibility = null;
  const hasVisionTools = (agent) => {
    if (!toolVisibility) return false;
    const view = toolVisibility(agent);
    if (!view || !(view.names instanceof Set)) return false;
    return view.names.has('computer_find') || view.names.has('computer_wait')
      || view.names.has('computer_parse') || view.names.has('computer_annotate');
  };
  // A successful official write advances the window revision; warm the same-grant observation
  // cache so the next read does not pay a full capture + OCR. Read-only, coalesced, best-effort.
  const postWritePrefetch = createPostWritePrefetch({ vision, ctx, shouldRun: hasVisionTools });
  const recordOfficialDisposition = (request, evidence = {}, code) => {
    const op = officialByRequest.get(request);
    if (!op) return;
    invalidateVisualState(op.base.windowId);
    const disposition = classifyDispatch(evidence);
    completeOfficial(op, disposition, code, evidence);
    if (disposition.outcome === 'dispatched' && op.base.method !== undefined) {
      const exec = officialExecByRequest.get(request);
      // The scheduler checks live vision visibility both here and when the debounce fires.
      if (!exec?.inputLane) {
        postWritePrefetch.schedule(exec?.agent, op.base.params?.appHandle, op.base.windowId);
      }
    }
  };
  // Keep one ledger for gain writes and every embedded kernel mounted in this plugin instance.
  const sceneLedger = sceneLedgerForHost(ctx);
  if (typeof ctx.provide === 'function') {
    ctx.provide('yupingSceneLedger', sceneLedger);
    ctx.provide('yupingSceneMutation', sceneLedger.beginExternal);
    ctx.provide('yupingGuard', async (request, exec) => {
      const method = String(request?.method ?? '');
      const isObserve = OBSERVE_METHODS.has(method);
      const auditBase = {
        agentId: exec?.agent?.id ?? '',
        method,
        params: request?.params ?? null,
        application: exec?.application ?? null,
        windowId: request?.params?.windowId ?? null,
      };
      const getCurrentPolicy = currentWriteGuard(exec?.agent, auditBase.application?.id);
      officialExecByRequest.set(request, exec);
      try {
        // Pure observations cannot classify as risky; only releaseHeldInputs mutates the
        // held-modifier ledger inside confirmHighRisk. Avoid its async loop on every read.
        if (!isObserve || method === 'releaseHeldInputs') {
          await confirmHighRisk(ctx, request, {
            agent: exec?.agent,
            signal: exec?.signal,
            logger,
            getCurrentPolicy,
            targetApp: registry.sessionTargets.get(String(exec?.agent?.id ?? ''))?.appName ?? store.target?.appName ?? '',
            application: exec?.application ?? null,
          });
        }
        assertCurrentGuard(request, { ...getCurrentPolicy(), signal: exec?.signal, logger });
        if (!isObserve) {
          invalidateVisualState(auditBase.windowId);
          submitOfficial(request, auditBase, exec?.signal);
        } else if (method === 'getState' && !exec?.inputLane) {
          const binding = auditBase.windowId && request.params?.showDiff !== true && hasVisionTools(exec?.agent)
            ? await observationScope(ctx, vision, exec, request.params) : null;
          observedVersions.set(request, {
            binding,
            appId: typeof exec?.application?.id === 'string' ? exec.application.id : '',
            appName: typeof exec?.application?.name === 'string' ? exec.application.name : '',
            appPath: typeof exec?.application?.executablePath === 'string' ? exec.application.executablePath : '',
            frame: auditBase.windowId ? vision.frameVersion(auditBase.windowId) : undefined,
            mutation: vision.mutationVersion,
          });
        }
      } catch (error) {
        audit.record({
          ...auditBase,
          decision: 'blocked',
          code: error?.code ?? 'error',
          detail: error?.message ?? String(error),
        });
        throw error;
      }
    });
    ctx.provide('yupingNativeDisposition', recordOfficialDisposition);
    ctx.provide('yupingEnrich', async (request, result, exec) => {
      if (!OBSERVE_METHODS.has(request?.method)) return result;
      // A private input channel never delivers its tree to the model. Keep its snapshot
      // out of the public UIA cache, and leave OCR and memory hints for public observations.
      if (officialExecByRequest.get(request)?.inputLane) return result;
      if (!exec?.agent?.id || exec.signal?.aborted) return result;
      const observation = observedVersions.get(request);
      const selected = request.method === 'getApp' ? exec.application : undefined;
      const path = selected?.executablePath ?? observation?.appPath;
      const exeBase = path ? String(path).split(/[\\/]/).pop().replace(/\.exe$/iu, '') : '';
      const aliases = exeBase ? [exeBase] : [];
      if (selected) return memoryHints.selection(result, { appName: selected.name, aliases });
      const windowId = request?.params?.windowId;
      const current = !observation || (windowId
        ? observation.frame === vision.frameVersion(windowId)
        : observation.mutation === vision.mutationVersion);
      if (!current) return result; // Do not cache or mix a stale UIA tree with post-write OCR.
      const withMemoryHint = (value) => {
        return memoryHints.decorate(value, {
          agentId: exec?.agent?.id,
          windowId: String(result?.windowId ?? windowId ?? ''),
          appHandle: request.params?.appHandle,
          tree: result?.tree,
          appName: observation?.appName,
          appId: observation?.appId || (typeof exec?.application?.id === 'string' ? exec.application.id : ''),
          aliases,
        });
      };
      if (request?.method === 'getState'
        && request?.params?.showDiff !== true
        && result?.truncated !== true
        && exec?.agent?.id) {
        if (!hasVisionTools(exec.agent)) return withMemoryHint(result); // skip auto-OCR when vision tools are not loaded
        if (!observation?.binding || !windowId || exec.signal?.aborted) return withMemoryHint(result);
        // The binding was issued before the native read. A replacement selection inside that
        // window must invalidate this result even when the frame version itself did not move.
        const bound = observation.binding;
        if (!bound.current() || bound.version !== observation.frame || String(result?.windowId ?? windowId) !== bound.window) return result;
        registry.rememberState(exec.agent.id, request, result, bound);
        const valid = () => !exec.signal?.aborted && bound.current() && bound.version === observation.frame;
        const enriched = await enrichSparseState(vision, request, result, { logger, current: valid, scope: bound,
          signal: exec.signal,
          confirm: async () => valid() && sameScope(bound, await observationScope(ctx, vision, exec, request.params)) });
        return valid() ? withMemoryHint(enriched) : enriched;
      }
      return result; // Diffs and partial trees must not spend the next full observation's cue.
    });
  }

  // The official ui-cua settings row remains mounted; the supervisor follows its runtime switch.
  let gainToolsReady = false;
  const helper = createHelperPreparation({
    dataDir,
    notify: () => protection.notify(),
  });
  const currentProtection = () => {
    const caps = protectionScope({
      lifecycle: kernelLifecycle.snapshot(), get: optional, readOnly: store.readOnly,
      gainToolsReady: gainToolsReady && windowGainProvider.snapshot().ready, multiPointer: store.multiPointer, windows: process.platform === 'win32',
      popupEnabled: String(process.env.DSH_NATIVE_UIA_POPUP ?? '').trim() !== '0',
    });
    return { ...caps, nativeHelper: helper.snapshot(caps.owner), sceneRecovery: sceneLedger.recoveryStatus() };
  };
  const protection = protectionFeed(currentProtection);
  const kernelLifecycle = superviseKernel(ctx, {
    onChange: ({state, owner, code, phase}) => {
      protection.notify();
      // Opt-in startup diagnostics only. Never record application names or window contents.
      if (process.env.DSH_NATIVE_UIA_KERNEL_DIAGNOSTICS === '1') {
        const access = optional('cuaAccess');
        writeFileSync(join(dataDir, 'kernel-status.json'), JSON.stringify({
          at: new Date().toISOString(), pid: process.pid, state, owner, code, phase,
          provider: optional('computerUse')?.providerName !== undefined,
          windowRead: typeof access?.authorizeWindowRead === 'function',
          binding: typeof access?.authorizeObservationBinding === 'function',
          sharedFrame: !!optional('frameForwarding') && !optional('yupingOwnFrameForwarding'),
        }));
      }
    },
    registryPlugin: ComputerUseRegistry, kernelPlugin: cuaWindows, logger,
    config: async ({ signal } = {}) => {
      const helperPath = await helper.prepare({ signal });
      // 0.4 changed the official blockSystemInput default to false. Align it to the saved 御屏
      // mode before the kernel reads preference.blocked, only when 御屏 is taking ownership.
      const cuaEntry = optional('cuaInputPreference')?.entry;
      const officialEnabled = cuaEntry?.fiber?.effectiveConfig?.enabled?.get?.();
      if (cuaEntry === undefined || officialEnabled === false) {
        const alignment = await prefs.reconcileInput();
        if (alignment === 'mirrored') logger('官方系统键鼠偏好不可写，已按当前官方开关对齐御屏鼠标模式', 'warn');
      }
      signal?.throwIfAborted();
      return { agentPreset: config.agentPreset ?? 'ptc', offerSkill: config.offerSkill ?? true,
        progressiveDisclosure: config.progressiveDisclosure !== false,
        simulateUserInput: config.simulateUserInput === true,
        ...(helperPath ? { helperPath } : {}) };
    },
  });

  // ---- Idle auto-close timer for the desktop indicator ----
  let idleTimer = null;
  const disarmIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const touchIdle = () => {
    disarmIdle();
    const ms = envMs('DSH_NATIVE_UIA_IDLE_MS', 120000, 1000);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (store.busy === true || activity.hasNativeHolds) { touchIdle(); return; }
      void activity.end({ reason: '静默超时自动收尾' });
    }, ms);
    idleTimer.unref?.();
  };

  // ---- Unified multi-pointer layer (computer_mouse) & official border relay (A′) ----
  // Pointer writes share the official in-flight/idle/activity bookkeeping so the capsule and
  // settle timer never go dark mid-write. BorderRelay drives real per-window border/hint
  // presence (never point/watch); all pointers are still drawn by the hub's pointer-host.
  let inflightOps = 0;
  let settleAfterInflight = false;
  const settleIfIdle = (fromTurnBoundary = false) => {
    if (fromTurnBoundary) settleAfterInflight = true;
    if (registry.activeTurns.size !== 0 || inflightOps !== 0
      || pointers.pendingCount() > 0 || !settleAfterInflight) return;
    settleAfterInflight = false;
    if (store.running !== true) return;
    disarmIdle();
    void activity.settle({ reason: '本轮对话结束', holdMs: envMs('DSH_NATIVE_UIA_SETTLE_MS', DEFAULT_SETTLE_MS, 0) });
  };
  const animatorRuntime = resolveBorderAnimator({ dataDir });
  const borderAnimatorPath = animatorRuntime.exePath;
  const visualWrites = new WeakMap();
  const pointers = new PointerHub(ctx, {
    borderAnimatorPath,
    store,
    audit,
    sceneMutation: sceneLedger.beginExternal,
    logger,
    canRenderOfficialCue: () => kernelLifecycle.snapshot().state === 'active',
    isHalted: () => Date.now() < haltUntil,
    exePath: stagePointerHostExe(),
    onWriteStart: ({ action, pointer } = {}) => {
      inflightOps += 1;
      invalidateVisualState(pointer?.windowId ?? pointer?.hwnd);
      store.busy = true;
      activity.claim();
      touchIdle();
      const step = store.step({
        label: `多路鼠标 ${String(action ?? '')}`.trim(),
        kind: 'cua',
        status: 'running',
        detail: pointer?.appName ?? '',
      });
      try{
        if(step && pointer?.agentId && borderRelay)visualWrites.set(step,borderRelay.begin(pointer.agentId,{
          windowId:pointer.windowId,appId:pointer.application?.id
        }));
      }catch{/* visual only */}
      return step;
    },
    onWriteEnd: ({ pointer, outcome = 'unknown', writeToken } = {}) => {
      invalidateVisualState(pointer?.windowId ?? pointer?.hwnd);
      if (writeToken) {
        const complete=visualWrites.get(writeToken);
        visualWrites.delete(writeToken);
        try{complete?.({},outcome==='dispatched');}catch{/* visual only */}
        Object.assign(writeToken, { status: outcome, ms: Math.max(0, Date.now() - writeToken.at) });
        if (outcome === 'dispatched') store.actionDone(1);
      }
      inflightOps = Math.max(0, inflightOps - 1);
      if (inflightOps !== 0) return;
      store.busy = false;
      settleIfIdle();
      // The hub may decrement its own pending counter just after this callback returns; re-check
      // on the next turn so a turn that ended mid-write can still settle.
      if (settleAfterInflight) {
        const retry = setTimeout(() => { settleIfIdle(); }, 0);
        retry.unref?.();
      }
    },
    // Fired by the hub whenever its pending write count returns to zero. Covers writes that were
    // refused before onWriteStart (guard/official wait) while a turn had already ended, so the
    // pending settle is never lost.
    onWriteIdle: () => { settleIfIdle(); },
  });
  const stopWindowProviderRefresh = windowGainProvider.subscribe(() => {
    invalidateVisualState();
    borderRelay?.reset();
    protection.notify();
    void pointers.abortAll('provider_changed').catch(error =>
      logger(`窗口授权提供者切换后中止虚拟鼠标失败：${error?.message ?? error}`, 'warn'));
  });
  ctx.inject?.(['yupingEmbeddedProvider'], (scope) => {
    const ctx = scope;
    const relay = new BorderRelay({ ctx, store, logger, ...animatorRuntime,
      onPresence:snapshot=>{if(borderRelay===relay)activity.receivePresence(snapshot);},
      canFly:()=>activity.canFly(),
    });
    borderRelay = relay;
    relay.attach();
    scope.effect(() => async () => {
      if (borderRelay === relay) {activity.receivePresence({windows:[],reset:true});borderRelay = null;}
      pointers.clearOfficialCues();
      await relay.dispose();
    }, 'dsh-native-uia.embedded-border');
  });

  const isYieldedToOtherProvider = () => {
    const snap = kernelLifecycle.snapshot();
    return snap.owner === 'official' || snap.owner === 'other' || snap.code === 'OFFICIAL_SELECTED';
  };

  // Global Esc-to-stop watchdog polled via indicator-server.ps1 (40ms while acting/busy).
  // Started only while御屏 embedded kernel owns the CUA slot; stopped immediately when yielded.
  const escWatchdog = createEscWatchdog({
    indicator,
    store,
    activity,
    logger,
    onHalt: () => {
      triggerHalt();
      disarmIdle();
      void activity.end({ reason: '用户按下 Esc', emergency: true });
      logger('检测到 Esc：已请求中止御屏可控的操作', 'warn');
    },
  });

  ctx.inject?.(['yupingEmbeddedProvider'], (scope) => {
    // Only prewarm OCR/WGC, indicator overlay, and Esc polling while御屏 owns the CUA slot.
    void vision.prewarm?.();
    if (process.platform === 'win32') {
      void indicator.call('ping', {}, { timeoutMs: 20000 })
        .then((info) => {
          const screens = (info?.screens ?? []).length;
          store.setIndicatorScreens(screens);
          logger(`屏幕指示层就绪（${screens} 块屏）`);
        })
        .catch((error) => logger(`屏幕指示层不可用，桌面动作照常执行：${error?.message ?? error}`, 'warn'));
    }
    escWatchdog.start();
    scope.effect(() => async () => {
      escWatchdog.stop();
      disarmIdle();
      await activity.end({ reason: '御屏内核已让位' });
    }, 'dsh-native-uia.embedded-runtime');
  });

  syncExternalPreference = (field) => {
    saveSettings();
    if (field === 'blockSystemInput') void activity.refresh();
    if (field === 'blockAnimations') {
      pointers.syncMotion?.();
      try { borderRelay?.configure?.(); } catch (error) { logger(`窗口边框动效配置失败：${error?.message ?? error}`, 'warn'); }
    }
  };

  // ---- Loopback HTTP commands for client/client.js settings panel ----
  const commands = {
    async action(body) {
      const kind = String(body?.kind ?? '');
      if (kind === 'mode') {
        const m = String(body?.mode ?? '');
        if (!store.setPointerMode(m)) return { ok: false, error: `未知模式 "${m}"（background|auto|foreground）` };
        saveSettings();
        prefs.notifyInput();
        await activity.refresh();
        logger(`桌面操控模式已切换为 ${store.pointerMode}（系统键鼠接管：${store.pointerMode === 'foreground' ? '允许' : '禁止'}）`);
        return { ok: true, mode: store.pointerMode };
      }
      if (kind === 'theme') {
        const id = String(body?.theme ?? '');
        if (!THEMES.some((t) => t.id === id)) return { ok: false, error: `未知配色 "${id}"` };
        store.setTheme(id);
        saveSettings();
        await activity.refresh();
        logger(`指示层配色已切换为 ${themeOf(id).name}`);
        return { ok: true, theme: id };
      }
      if (kind === 'style') {
        const id = String(body?.style ?? '');
        if (!store.setStyle(id)) return { ok: false, error: `未知胶囊样式 "${id}"` };
        saveSettings();
        if(borderRelay?.privateProtocol)borderRelay.configure();
        await activity.refresh();
        logger(`胶囊样式已切换为 ${styleOf(store.styleId).name}`);
        return { ok: true, style: store.styleId };
      }
      if (kind === 'ring') {
        if (typeof body?.ring !== 'boolean') return { ok: false, error: 'ring 需要一个布尔值' };
        store.setRing(body.ring);
        saveSettings();
        await activity.refresh();
        logger(`屏幕氛围光${store.ringOn ? '已开启' : '已关闭'}`);
        return { ok: true, ring: store.ringOn };
      }
      if (kind === 'pill') {
        if (typeof body?.pill !== 'boolean') return { ok: false, error: 'pill 需要一个布尔值' };
        store.setPill(body.pill);
        saveSettings();
        await activity.refresh();
        logger(`顶部控制胶囊${store.pillOn ? '已开启' : '已关闭'}`);
        return { ok: true, pill: store.pillOn };
      }
      if (kind === 'mist') {
        if (typeof body?.mist !== 'boolean') return { ok: false, error: 'mist 需要一个布尔值' };
        store.setMist(body.mist);
        saveSettings();
        await activity.refresh();
        logger(`薄云${store.mistOn ? '已开启' : '已关闭'}`);
        return { ok: true, mist: store.mistOn };
      }
      if (kind === 'brandSignature') {
        if (typeof body?.showBrandSignature !== 'boolean') return { ok: false, error: 'showBrandSignature 需要一个布尔值' };
        store.setBrandSignature(body.showBrandSignature);
        saveSettings();
        await activity.refresh();
        logger(`鲸鱼品牌署名${store.showBrandSignature ? '已开启' : '已关闭'}`);
        return { ok: true, showBrandSignature: store.showBrandSignature };
      }
      if (kind === 'brandSignatureFont') {
        const id = String(body?.brandSignatureFont ?? '');
        if (!store.setBrandSignatureFont(id)) return { ok: false, error: `未知品牌署名字体 "${id}"` };
        saveSettings();
        await activity.refresh();
        logger(`品牌署名字体已切换为 ${brandSignatureFontOf(store.brandSignatureFont).name}`);
        return { ok: true, brandSignatureFont: store.brandSignatureFont };
      }
      if (kind === 'takeoverMotion') {
        const id = String(body?.takeoverMotion ?? '');
        if (!store.setTakeoverMotion(id)) return { ok: false, error: `未知接管动效 "${id}"` };
        saveSettings();
        await activity.refresh();
        logger(`接管动效已切换为 ${takeoverMotionOf(store.takeoverMotion).name}`);
        return { ok: true, takeoverMotion: store.takeoverMotion };
      }
      if (kind === 'capture') {
        if (typeof body?.captureExclude !== 'boolean') return { ok: false, error: 'captureExclude 需要一个布尔值' };
        store.setCaptureExclude(body.captureExclude);
        saveSettings();
        if (indicator.running) {
          try { await indicator.call('capture_exclude', { enabled: store.captureExclude }, { timeoutMs: 5000 }); } catch { /* 清理/通知类副作用失败不影响主流程 */ }
        }
        activity.captureExcluded = null;
        await activity.refresh();
        logger(`截屏排除已${store.captureExclude ? '开启' : '关闭'}`);
        return { ok: true, captureExclude: store.captureExclude };
      }
      if (kind === 'preview') {
        if (typeof body?.livePreview !== 'boolean') return { ok: false, error: 'livePreview 需要一个布尔值' };
        store.setLivePreview(body.livePreview);
        saveSettings();
        prefs.notifyPreview();
        logger(`GPU 实时投屏已${store.livePreview ? '开启' : '关闭'}`);
        return { ok: true, livePreview: store.livePreview, gpuCastAvailable: prefs.gpuCastAvailable() };
      }
      if (kind === 'anim') {
        if (typeof body?.winAnim !== 'boolean') return { ok: false, error: 'winAnim 需要一个布尔值' };
        store.setWinAnim(body.winAnim);
        pointers.syncMotion?.();
        saveSettings();
        prefs.notifyAnim();
        try { if (borderRelay) borderRelay.configure(); } catch (error) { logger(`窗口边框动效配置失败：${error?.message ?? error}`, 'warn'); }
        logger(`逐窗与点击动效已${store.winAnimOn ? '开启（完整动效）' : '切为低动态模式'}`);
        return { ok: true, winAnim: store.winAnimOn, winAnimAvailable: prefs.winAnimAvailable() };
      }
      if (kind === 'scenario_batches') {
        if (typeof body?.scenarioBatches !== 'boolean') return { ok: false, error: 'scenarioBatches 需要一个布尔值' };
        store.setScenarioBatches(body.scenarioBatches);
        saveSettings();
        logger(`执行节奏偏好已切为${store.scenarioBatches ? '连续多步（下一次提示词组装即生效）' : '保守单步（下一次提示词组装即生效）'}`);
        return { ok: true, scenarioBatches: store.scenarioBatches };
      }
      if (kind === 'parallel_windows') {
        if (typeof body?.parallelWindows !== 'boolean') return { ok: false, error: 'parallelWindows 需要一个布尔值' };
        if (body.parallelWindows && store.multiPointer !== true) return { ok: false, error: '请先开启多路虚拟鼠标' };
        store.setParallelWindows(body.parallelWindows);
        if (!store.parallelWindows) pointers.stopParallel();
        saveSettings();
        return { ok: true, parallelWindows: store.parallelWindows };
      }
      if (kind === 'multi_pointer') {
        if (typeof body?.multiPointer !== 'boolean') return { ok: false, error: 'multiPointer 需要一个布尔值' };
        store.setPointerCapability(body.multiPointer);
        protection.notify();
        saveSettings();
        if (store.multiPointer === false) {
          pointers.stopParallel();
          try {
            await pointers.abortAll('disabled');
          } catch (error) {
            logger(`关闭多路虚拟鼠标时中止进行中的操作失败：${error?.message ?? error}`, 'warn');
          }
        }
        logger(`多路虚拟鼠标与跨窗并行已${store.multiPointer
          ? '开启（统一彩色指针层；后台窗口消息 + 2–4 窗并行鼠标/填字，使用前需 computer_mouse create）'
          : '关闭（已中止排队/进行中的多路鼠标操作）'}`);
        return { ok: true, multiPointer: store.multiPointer, parallelWindows: store.parallelWindows };
      }
      if (kind === 'read_only') {
        if (typeof body?.readOnly !== 'boolean') return { ok: false, error: 'readOnly 需要一个布尔值' };
        const enteringReadOnly = store.readOnly !== true && body.readOnly;
        store.setReadOnly(body.readOnly);
        protection.notify();
        if (enteringReadOnly) readOnlyGeneration += 1;
        saveSettings();
        if (store.readOnly === true) {
          try {
            await pointers.abortAll('read_only');
          } catch (error) {
            logger(`进入只读观察模式时中止多路鼠标操作失败：${error?.message ?? error}`, 'warn');
          }
        }
        logger(`只读观察模式已${store.readOnly ? '开启（御屏守卫覆盖范围内只读）' : '关闭'}`);
        return { ok: true, readOnly: store.readOnly };
      }
      if (kind === 'custom_guard') {
        const next = store.setCustomGuard({ keywords: body?.keywords, apps: body?.apps });
        saveSettings();
        logger(`已更新自定义高危守卫（敏感词 ${next.customKeywords.length} 个，敏感应用 ${next.customApps.length} 个）`);
        return { ok: true, ...next };
      }
      if (kind === 'revoke_grant') {
        const id = String(body?.id ?? body?.app ?? '').trim();
        const decision = String(body?.decision ?? 'always_allow');
        if (!id) return { ok: false, error: '缺少应用标识 id' };
        const cuaAccess = optional('cuaAccess');
        if (!cuaAccess) return { ok: false, error: 'cuaAccess 服务尚未就绪' };
        try {
          const change = decision === 'always_deny' && typeof cuaAccess.retryApproval === 'function'
            ? () => cuaAccess.retryApproval(id)
            : typeof cuaAccess.revoke === 'function' ? () => cuaAccess.revoke(id) : null;
          if (!change) return { ok: false, error: '当前内核不支持撤销授权' };
          // Revoke cached window-tool choices, never treat permission edits as provider teardown.
          try { ctx.emit?.('yuping/window-catalog-invalidated'); } catch { /* existing grant checks remain */ }
          if (!appRevokes.has(id) && appRevokes.size >= 128) {
            appRevokes.clear();
            revokeGlobal += 1;
          }
          appRevokes.set(id, ++revokeGeneration);
          const inFlight = (revokingApps.get(id) ?? 0) + 1;
          revokingApps.set(id, inFlight);
          try {
            await pointers.revokeApplication(id, change);
          } finally {
            const remaining = (revokingApps.get(id) ?? 1) - 1;
            if (remaining > 0) revokingApps.set(id, remaining);
            else revokingApps.delete(id);
          }
          logger(`已撤销应用持久化授权：${body?.name || id.slice(0, 12)}`);
          invalidateAppIconCache(appIconCache);
          return { ok: true };
        } catch (error) {
          return { ok: false, error: String(error?.message ?? error) };
        }
      }
      if (kind === 'save_note') {
        const r = notes.save(body?.app, body?.note, {
          aliases: body?.aliases,
          kind: body?.noteKind,
          scene: body?.scene,
          tags: body?.tags,
        });
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已添加应用笔记：${r.app}`);
        return { ok: true, app: r.app, aliases: r.aliases, note: r.note, kind: r.kind, scene: r.scene, noteId: r.id, count: r.count };
      }
      if (kind === 'note_feedback') {
        const r = notes.feedback(body?.app, body?.index, body?.outcome, { aliases: body?.aliases, noteId: body?.noteId });
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已更新应用笔记反馈：${r.app} #${r.index} (${r.item?.stale ? 'stale' : 'helpful'})`);
        return { ok: true, app: r.app, index: r.index, item: r.item };
      }
      if (kind === 'delete_note') {
        const app = String(body?.app ?? '').trim();
        const idx = body?.index;
        const r = notes.remove(app, idx, { aliases: body?.aliases, noteId: body?.noteId, clearAll: body?.clearAll === true });
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已删除应用笔记：${app}${body?.noteId ? '（单条）' : idx !== undefined ? ` #${idx}` : '（全部）'}`);
        return { ok: true, count: r.count };
      }
      if (kind === 'save_recipe') {
        const prevName = String(body?.previousName ?? '').trim();
        const r = recipes.save({
          name: body?.name,
          app: body?.app ?? '',
          aliases: body?.aliases ?? [],
          tags: body?.tags ?? [],
          description: body?.description ?? '',
          code: body?.code,
        });
        if (!r.ok) return { ok: false, error: r.error };
        if (prevName && prevName.toLowerCase() !== r.recipe.name.toLowerCase()) {
          recipes.remove(prevName);
        }
        logger(`已保存自动化配方：${r.recipe.name}`);
        return { ok: true, recipe: r.recipe };
      }
      if (kind === 'rollback_recipe') {
        const recName = String(body?.name ?? body?.slug ?? '').trim();
        const r = recipes.rollback(recName);
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已回滚自动化配方：${r.recipe.name} -> v${r.recipe.version}`);
        return { ok: true, recipe: r.recipe };
      }
      if (kind === 'recipe_feedback') {
        const recName = String(body?.name ?? body?.slug ?? '').trim();
        const r = recipes.feedback(recName, body?.outcome);
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已更新配方反馈：${r.recipe.name} (${r.recipe.stale ? 'stale' : 'helpful'})`);
        return { ok: true, recipe: r.recipe };
      }
      if (kind === 'prune_legacy_recipes') {
        const r = recipes.pruneLegacy();
        logger(`已清理旧格式空白配方：${r.removed} 个`);
        return r;
      }
      if (kind === 'import_recipes') {
        const r = recipes.importMany(body?.payload ?? body?.recipes);
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已导入自动化配方：成功 ${r.imported} 个${r.skipped > 0 ? `，跳过 ${r.skipped} 个` : ''}`);
        return r;
      }
      if (kind === 'delete_recipe') {
        const recName = String(body?.name ?? body?.slug ?? '').trim();
        const r = recipes.remove(recName);
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已删除自动化配方：${recName}`);
        return { ok: true };
      }
      if (kind === 'kill') {
        triggerHalt();
        disarmIdle();
        await activity.end({ reason: '已从插件面板终止', emergency: true });
        logger('已从插件详情页请求中止御屏可控的操作', 'warn');
        return { ok: true };
      }
      if (kind === 'doctor') {
        const report = await buildDoctorReport({ dataDir, vision, store, prefs, optional, ctx, kernelLifecycle });
        const failed = report.failed ?? [];
        const passed = report.checks.filter((item) => item.ok).length;
        logger(`御屏自检完成：${passed}/${report.checks.length} 项通过${failed.length ? `（未通过：${failed.join('、')}）` : ''}`);
        return { ok: true, report };
      }
      return { ok: false, error: `未知操作 "${kind}"` };
    },
  };

  const dashboard = new Dashboard({
    protection,
    performanceMetrics: perfMetrics,
    host,
    port,
    store,
    policy: POLICY,
    commands,
    allowedOrigins: () => {
      // dsh-app://app is the Electron renderer origin of DSH Desktop's main window.
      const origins = ['dsh-app://app'];
      try {
        const webOrigin = optional('webServer')?.getOrigin?.();
        if (webOrigin) origins.push(webOrigin);
      } catch { /* webServer may not be available in standalone/test contexts */ }
      if (config.dashboardOrigin) origins.push(config.dashboardOrigin);
      if (Array.isArray(config.dashboardAllowedOrigins)) origins.push(...config.dashboardAllowedOrigins);
      // DSH Web is often opened as either 127.0.0.1 or localhost. Both are the exact same
      // loopback UI on the same port; expand aliases only for loopback URLs, never for a
      // remote origin configured by the user.
      const expanded = [];
      for (const value of origins) {
        if (String(value).trim().toLowerCase().startsWith('dsh-app://')) {
          expanded.push('dsh-app://app');
          continue;
        }
        try {
          const url = new URL(String(value));
          if (url.protocol === 'http:' || url.protocol === 'https:') expanded.push(url.origin);
          if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]') {
            for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
              const alias = new URL(url.origin);
              alias.hostname = host === '[::1]' ? '::1' : host;
              expanded.push(alias.origin);
            }
          }
        } catch { /* 清理/通知类副作用失败不影响主流程 */ }
      }
      return [...new Set(expanded)];
    },
    config: () => ({
      host,
      port,
      readOnly: store.readOnly === true,
      leaseMs,
      idleMs: envMs('DSH_NATIVE_UIA_IDLE_MS', 120000, 1000),
      kernel: `dsh-cua-windows ${HELPER_VERSION ?? 'unknown'} (MIT)`,
      kernelLifecycle: kernelLifecycle.snapshot(),
      capabilities: currentProtection(),
      gpuCastAvailable: prefs.gpuCastAvailable(),
      winAnimAvailable: prefs.winAnimAvailable(),
      themes: THEMES,
      styles: STYLES,
      takeoverMotions: TAKEOVER_MOTIONS,
      brandSignatureFonts: BRAND_SIGNATURE_FONTS,
      defaultTheme: DEFAULT_THEME,
      defaultStyle: DEFAULT_STYLE,
      defaultTakeoverMotion: DEFAULT_TAKEOVER_MOTION,
      defaultBrandSignatureFont: DEFAULT_BRAND_SIGNATURE_FONT,
    }),
    summaryExtra: async (include = new Set()) => {
      const wanted = include instanceof Set ? include : new Set();
      // Counts stay in the always-on payload but come from the libraries' lightweight counters
      // (directory signature + cache). The heavy bodies (recipe code up to 32 KiB per entry) are
      // opt-in: only the `native-uia` row panel asks for them, the bundle config panel polls the
      // light document, and a plain poll never reads a recipe or note body.
      const extra = {
        gpuCastAvailable: prefs.gpuCastAvailable(),
        winAnimAvailable: prefs.winAnimAvailable(),
        visionStatus: vision.status(),
        pointerVisual: pointers.visualStatus(),
        ...(pointers.parallelTimings() ? { parallelTimings: pointers.parallelTimings() } : {}),
        auditTail: audit.tail(20),
        ...summaryLibraryExtra(wanted, notes, recipes),
        appGrants: [],
        appGrantsPersistent: false,
        appGrantsAvailable: false,
        appGrantsError: null,
        appIcons: {},
        appIconsError: null,
      };
      const cuaAccess = optional('cuaAccess');
      if (cuaAccess && typeof cuaAccess.applications === 'function') {
        try {
          const state = await readAppGrants(cuaAccess, appIconCache);
          extra.appGrants = state.appGrants;
          extra.appGrantsPersistent = state.appGrantsPersistent;
          extra.appIcons = state.appIcons;
          extra.appGrantsAvailable = state.available;
          extra.appGrantsError = state.error ?? null;
          extra.appIconsError = state.iconError ?? null;
        } catch { /* best-effort */ }
      }
      return extra;
    },
  });

  ctx.inject?.(['connection', 'webServer'], (scope) => { dashboard.bindHost(scope.connection, scope.webServer); });

  const unregisterTools = registerYupingTools(ctx, {
    minimalModePolicy: config.minimalModePolicy,
    windowGainProvider,
    vision,
    metrics: perfMetrics,
    store,
    activity,
    notes,
    recipes,
    dataDir,
    stateCache: registry.stateCache,
    audit,
    pointers,
    invalidateVisualState,
    currentWriteGuard,
    sceneMutation: sceneLedger.beginExternal,
  });
  toolVisibility = unregisterTools.visibility ?? null;

  gainToolsReady = true;

  return ctx.effect(async () => {
    // A fast DSH restart can overlap the old process still releasing 3099. Retry in the
    // background so the rest of the plugin (tools, guards, desktop actions) is available now.
    void listenDashboardWithRetry(dashboard, {
      logger,
      shouldStop: () => lifecycleDisposed,
    }).then((ready) => {
      if (ready) logger(`御屏本机接口就绪：${dashboard.url}（内核：官方原生 dsh-cua-windows）`);
    }).catch((error) => {
      logger(`本机状态接口启动异常（操控照常）：${error?.message ?? error}`, 'error');
    });

    // Do not rewrite official profile preferences on install or conflict. Startup keeps 御屏's
    // saved pointer mode; prefs.reconcileInput() aligns only the official input switch, only
    // right before this supervisor mounts the embedded kernel (never on yield/restart loops).

    // One pointer host and one border/hint animator share their chosen runtime identity.
    // Both own their event subscriptions and cancel them in dispose().
    pointers.attach();

    // Bridge embedded CUA kernel lifecycle events ->御屏 desktop overlay.
    const offEvents = [];
    const sessionIdFrom = (session, event) => String(
      typeof session === 'string'
        ? session
        : session?.id
          ?? session?.sessionId
          ?? session?.header?.id
          ?? session?.session?.id
          ?? event?.sessionId
          ?? '',
    );
    if (typeof ctx.on === 'function') {
      const offSubmit = ctx.on('cua/operation-submit', (ev) => {
        if (isYieldedToOtherProvider()) return;
        const method = String(ev?.method ?? '');
        const target = ev?.target;
        // Target bookkeeping, active-agent tracking and "who is current" all live in the registry;
        // the store is updated at the exact same moments as before via the injected setTarget.
        const { sid, sessionTarget } = registry.beginOperation({ rawSid: ev?.sessionId, target });
        touchIdle();
        const isObserve = OBSERVE_METHODS.has(method);
        const label = METHOD_LABELS[method] ?? method;
        if (isObserve) {
          store.step({ label, kind: 'observe', status: 'passed', detail: target?.appName ?? '' });
          activity.observe();
        } else {
          invalidateVisualState(target?.windowId);
          const key = officialKey(ev?.sessionId, method, target?.appId, target?.windowId);
          const candidates = waitingOfficial.get(key);
          const op = candidates?.size === 1 ? candidates.values().next().value : null;
          if (op) waitingOfficial.delete(key);
          inflightOps += 1;
          store.busy = true;
          activity.claim();
          Promise.resolve(ev?.finished).then((res) => {
            if (!op?.signal?.aborted) registry.recordOperationResult(sid, target, res, sessionTarget);
          }).catch(() => { /* Only the exact native disposition updates its audit record. */ }).finally(() => {
            invalidateVisualState(target?.windowId);
            inflightOps = Math.max(0, inflightOps - 1);
            if (inflightOps === 0) {
              store.busy = false;
              // A turn may end while its last native action is still in flight. Settle only after
              // it finishes AND no other session still has an open turn.
              settleIfIdle();
            }
          });
        }
      });
      if (typeof offSubmit === 'function') offEvents.push(offSubmit);

      const offTurn = ctx.on('session/event', (_session, event) => {
        const type = event?.type ?? event?.kind;
        const sid = sessionIdFrom(_session, event);
        if (sid === '') return;
        if (type === 'turn/start') {
          const shown = registry.startTurn(sid);
          if (shown) store.setTarget(shown);
          if (activity.active && activity.phase === 'holding') void activity.resume();
        }
        if (type === 'turn/end') {
          const shown = registry.endTurn(sid);
          if (shown) store.setTarget(shown);
          settleIfIdle(true);
        }
      });
      if (typeof offTurn === 'function') offEvents.push(offTurn);

      const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
        if (agent) {
          const sid = String(agent.id ?? '');
          if (typeof agent === 'object') retiredAgents.add(agent);
          // clearSessionApprovals runs at the same point as before: right after the agent leaves
          // activeAgents and before its snapshots/targets/turns are deleted.
          const shown = registry.disposeAgent(sid, { beforeForget: () => clearSessionApprovals(agent, ctx) });
          if (shown) store.setTarget(shown);
          settleIfIdle(true);
        }
      });
      if (typeof offDisposed === 'function') offEvents.push(offDisposed);
    }

    return async () => {
      lifecycleDisposed = true;
      clearSessionApprovals(undefined, ctx);
      gainToolsReady = false;
      stopWindowProviderRefresh();
      windowGainProvider.close();
      protection.close();
      for (const op of activeOfficial) completeOfficial(op, classifyDispatch(), 'PLUGIN_DISPOSED');
      try { hostCompat?.dispose?.(); } catch { /* best effort */ }
      prefs.dispose?.();
      clearHalt();
      escWatchdog.stop();
      disarmIdle();
      // 桌面端 shutdown(0) 有 5 秒强杀看门狗；每个收尾步骤单独限时、异常只记日志不向外抛，
      // 避免单个子进程不退出把整机交接卡死。
      const settleWithin = (label, budgetMs, run) => {
        let timer = null;
        const work = Promise.resolve()
          .then(run)
          .catch((error) => { logger(`${label}关闭异常：${error?.message ?? error}`, 'warn'); });
        const deadline = new Promise((resolve) => {
          timer = setTimeout(() => {
            logger(`关闭${label}超过 ${budgetMs}ms，不再等待，继续退出`, 'warn');
            resolve();
          }, budgetMs);
        });
        return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
      };
      // Stop all gain-layer pointer writes and release their subscriptions/child processes before
      // the tool surface is unregistered; BorderRelay disposes its animator child next.
      await settleWithin('多路虚拟鼠标', 1200, async () => {
        await pointers.dispose();
      });
      await settleWithin('内核生命周期', 800, async () => {
        await kernelLifecycle.dispose();
      });
      for (const off of offEvents) { try { off(); } catch { /* 单个注销抛错不应阻断其余注销 */ } }
      unregisterTools();
      postWritePrefetch.dispose();
      vision.dispose();
      // 并行收尾硬上限：1200ms（指针）+ 800ms（内核）+ 1800ms（并行批）= 3.8s，远离宿主 5s 强杀线。
      // activity.dispose() 与 indicator.shutdown() 的 shutdown 请求已在 CuaWorker 内合并为一次。
      await Promise.all([
        settleWithin('悬浮胶囊', 1800, () => activity.dispose()),
        settleWithin('指示层进程', 1800, () => indicator.shutdown()),
        settleWithin('管理面板', 1800, () => dashboard.close()),
      ]);
    };
  }, 'dsh-native-uia.lifecycle');
}

export default { name, inject, apply };
