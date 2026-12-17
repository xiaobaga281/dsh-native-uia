import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ComputerUseRegistry from '../kernel/computer-use/lib/index.js';
import * as cuaWindows from '../kernel/cua-windows/lib/index.js';
import { THEMES, STYLES, DEFAULT_THEME, DEFAULT_STYLE, themeOf, styleOf, paletteOf } from './themes.js';
import { Store } from './state.js';
import { SessionRegistry } from './session-registry.js';
import { OBSERVE_METHODS, POLICY, confirmHighRisk, clearSessionApprovals } from './guard.js';
import { Dashboard, listenDashboardWithRetry } from './dashboard.js';
import { ActivityWindow, composeSubtext } from './activity-window.js';
import { CuaWorker } from './worker-client.js';
import { VisionDaemon, enrichSparseState } from './vision-daemon.js';
import { registerYupingTools } from './yuping-tools.js';
import { createPreferenceBridge } from './preferences.js';
import { AppNotes } from './notes.js';
import { RecipeLibrary } from './recipes.js';
import { AuditLog } from './audit.js';
import { buildDoctorReport } from './doctor.js';
import { readAppGrants, invalidateAppIconCache } from './application-grants.js';
import { createEscWatchdog } from './esc-watchdog.js';
import { UserQuestionError as HostUserQuestionError } from '@deepseek-ai/dsh-user-questions';
import { installHostCompat, RC3_HOST, detectHostVersion, hasNativeQuestionTimeout } from './host-compat.js';

export const name = 'dsh-native-uia';
export const inject = ['tools', 'systemPrompt', 'subprocess', 'agents'];

const INDICATOR_SCRIPT = fileURLToPath(new URL('../worker/indicator-server.ps1', import.meta.url));
const CUA_WIN_BIN_DIR = fileURLToPath(new URL(`../kernel/cua-windows/native/bin/win-${process.arch}/`, import.meta.url));

/**
 * Mirror the embedded `dsh-cua-windows.exe` directory into `~/.dsh/native-uia/bin/cua-windows/`
 * so the native helper launches at normal Medium Integrity even when the plugin repo sits under
 * a Low Mandatory Level directory (avoiding Windows UIPI blocks on WGC / UIA / input).
 */
function stageCuaHelper(dataDir) {
  if (process.platform !== 'win32' || !existsSync(join(CUA_WIN_BIN_DIR, 'dsh-cua-windows.exe'))) return undefined;
  try {
    const destRoot = join(dataDir, 'bin', `cua-windows-${process.arch}`);
    const syncDir = (src, dst) => {
      mkdirSync(dst, { recursive: true });
      for (const name of readdirSync(src)) {
        const s = join(src, name);
        const d = join(dst, name);
        const st = statSync(s);
        if (st.isDirectory()) { syncDir(s, d); continue; }
        let need = true;
        if (existsSync(d)) {
          const dt = statSync(d);
          need = dt.size !== st.size || dt.mtimeMs < st.mtimeMs;
        }
        if (need) copyFileSync(s, d);
      }
    };
    syncDir(CUA_WIN_BIN_DIR, destRoot);
    return join(destRoot, 'dsh-cua-windows.exe');
  } catch {
    return undefined;
  }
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
  const leaseMs = Math.min(2_147_483_647, Math.max(1000, Number(config.leaseMs ?? envMs('DSH_NATIVE_UIA_LEASE_MS', 300000, 1000))));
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
        captureExclude: store.captureExclude === true,
        livePreview: store.livePreview === true,
        winAnim: store.winAnimOn === true,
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
    if (saved && STYLES.some((s) => s.id === saved.style)) store.styleId = saved.style;
    if (saved && typeof saved.ring === 'boolean') store.ringOn = saved.ring;
    if (saved && typeof saved.pill === 'boolean') store.pillOn = saved.pill;
    if (saved && typeof saved.mist === 'boolean') store.mistOn = saved.mist;
    if (saved && typeof saved.captureExclude === 'boolean') store.captureExclude = saved.captureExclude;
    if (saved && typeof saved.livePreview === 'boolean') store.livePreview = saved.livePreview;
    if (saved && typeof saved.winAnim === 'boolean') store.winAnimOn = saved.winAnim;
    if (saved && typeof saved.readOnly === 'boolean') store.setReadOnly(saved.readOnly);
    if (saved && (Array.isArray(saved.customKeywords) || Array.isArray(saved.customApps))) {
      store.setCustomGuard({ keywords: saved.customKeywords, apps: saved.customApps });
    }
  } catch { /* no settings file yet */ }

  const optional = (svc) => {
    try { return typeof ctx.get === 'function' ? ctx.get(svc) : undefined; } catch { return undefined; }
  };

  // ---- Host compatibility shim: rc.2 lacks userQuestions.ask({ timeoutMs }) ----
  // The embedded rc.3 kernel asks with a 30s deadline; on an rc.2 host the gain layer
  // supplies the missing deadline (abort card + UserQuestionError ASK_TIMED_OUT).
  // rc.3 hosts are untouched and use their native implementation.
  let hostCompat = null;
  try {
    const hostVersion = detectHostVersion(ctx);
    const uq = optional('userQuestions');
    const nativeAsk = hasNativeQuestionTimeout(uq);
    if (hostVersion === RC3_HOST || nativeAsk) {
      hostCompat = installHostCompat({ ctx, optional, logger, errorClass: null });
    } else {
      // rc.2: keep the host's own UserQuestionError so instanceof checks in the
      // embedded kernel and the host service keep matching after wrapping.
      hostCompat = installHostCompat({ ctx, optional, logger, errorClass: HostUserQuestionError });
    }
  } catch (error) {
    logger(`宿主兼容补偿安装失败（不影响其它功能）：${error?.message ?? error}`, 'warn');
  }
  // ---- Desktop whale capsule + ambient glow overlay (indicator-server.ps1) ----
  const indicator = new CuaWorker({
    script: INDICATOR_SCRIPT,
    logger,
    onEvent: (kind, payload) => {
      if (kind === 'worker' && payload?.started === false) {
        logger(`指示层进程已退出（第 ${payload.epoch} 代）：${payload.reason ?? ''}；下一次命令自动派生`, 'warn');
      }
    },
  });

  const activity = new ActivityWindow({
    indicator,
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
    resolveCaptureExclude: () => store.captureExclude === true,
    leaseMs,
    canEnd: () => store.busy !== true,
    onState: (running) => {
      store.running = running;
      if (running === false) store.setTarget(null);
    },
  });

  // ---- Pure-gain native vision daemon (WGC + WinRT OCR/SoM), app notes & recipe library ----
  const vision = new VisionDaemon();
  const notes = new AppNotes(dataDir);
  const recipes = new RecipeLibrary(dataDir);
  const audit = new AuditLog(dataDir);
  const appIconCache = {};

  // One registry owns session targets, active turns/agents, the current session and the per-agent
  // recent raw UIA snapshots. The snapshots are only optional context for computer_find; the
  // model-facing source of truth remains the official getState result it already received.
  // `registry.stateCache` is the Map handed to registerYupingTools as `stateCache`.
  const registry = new SessionRegistry({
    setTarget: (target) => store.setTarget(target),
  });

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
    haltUntil = Date.now() + HALT_LATCH_MS;
    store.setKilled(true);
    if (haltTimer !== null) clearTimeout(haltTimer);
    haltTimer = setTimeout(() => {
      haltTimer = null;
      if (Date.now() >= haltUntil) store.setKilled(false);
    }, HALT_LATCH_MS + 50);
    haltTimer.unref?.();
    releaseActivePrograms();
    const emergency = optional('cuaEmergency');
    if (emergency && typeof emergency.abortAll === 'function') {
      void Promise.resolve(emergency.abortAll('用户按下 Esc 或从面板终止了电脑操控'))
        .catch((error) => logger(`中止在途 CUA 操作失败：${error?.message ?? error}`, 'warn'));
    }
  };

  // ---- Unified preference bridge (syncs to ui-cua via configEditor, zero duplicate services) ----
  const prefs = createPreferenceBridge(ctx, store, optional);
  if (typeof ctx.provide === 'function') {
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
      try {
        await confirmHighRisk(ctx, request, {
          agent: exec?.agent,
          signal: exec?.signal,
          logger,
          readOnly: store.readOnly === true,
          haltUntil,
          customKeywords: store.customKeywords,
          customApps: store.customApps,
          targetApp: registry.sessionTargets.get(String(exec?.agent?.id ?? ''))?.appName ?? store.target?.appName ?? '',
          application: exec?.application ?? null,
        });
        if (!isObserve) {
          audit.record({ ...auditBase, decision: 'allowed' });
          vision.invalidateCache(request?.params?.windowId);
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
    ctx.provide('yupingEnrich', (request, result, exec) => {
      if (request?.method === 'getState'
        && request?.params?.showDiff !== true
        && result?.truncated !== true
        && exec?.agent?.id) {
        registry.rememberState(exec.agent.id, request, result);
      }
      return enrichSparseState(vision, request, result, { logger });
    });
  }

  // ---- Mount embedded official MIT CUA Windows kernel (kernel/) ----
  if (typeof ctx.plugin === 'function' && process.platform === 'win32') {
    // The computer-use service admits exactly one provider. Official `ui-cua` claims the same
    // slot, so a second kernel mount fails with "already registered" rather than degrading.
    // Report the owner and skip instead of surfacing an opaque plugin failure.
    const existingProvider = () => {
      try { return optional('computerUse')?.providerName; } catch { return undefined; }
    };
    const skipFor = (provider) => {
      logger(`Computer Use 已由 ${String(provider)} 提供，跳过内嵌内核：御屏与官方 @deepseek-ai/dsh-cua 只能二选一。`, 'warn');
    };
    const stagedHelper = config.helperPath ?? stageCuaHelper(dataDir);
    const mountKernel = (scope) => {
      // Re-check here: the injected scope resolves later, after a competing provider may have won.
      const provider = existingProvider();
      if (provider !== undefined) { skipFor(provider); return; }
      scope.plugin(cuaWindows, {
        agentPreset: config.agentPreset ?? 'ptc',
        // rc.3 defaults this on and the skill is not redundant with the kernel prompt section: it
        // carries the handover, privacy, untrusted-screen-text and irreversible-deletion rules that
        // the operation guidance never states. Keep the upstream default; opt out only explicitly.
        offerSkill: config.offerSkill ?? true,
        ...(stagedHelper ? { helperPath: stagedHelper } : {}),
      });
    };
    const provider = existingProvider();
    if (provider !== undefined) skipFor(provider);
    else {
      if (!optional('computerUse')) ctx.plugin(ComputerUseRegistry);
      if (typeof ctx.inject === 'function') ctx.inject(['computerUse'], mountKernel);
      else mountKernel(ctx);
    }
  }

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
      if (store.busy === true) { touchIdle(); return; }
      void activity.end({ reason: '静默超时自动收尾' });
    }, ms);
    idleTimer.unref?.();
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
        if (!await activity.refresh()) void activity.preview();
        logger(`指示层配色已切换为 ${themeOf(id).name}`);
        return { ok: true, theme: id };
      }
      if (kind === 'style') {
        const id = String(body?.style ?? '');
        if (!STYLES.some((s) => s.id === id)) return { ok: false, error: `未知胶囊样式 "${id}"` };
        store.setStyle(id);
        saveSettings();
        if (!await activity.refresh()) void activity.preview();
        logger(`胶囊样式已切换为 ${styleOf(id).name}`);
        return { ok: true, style: id };
      }
      if (kind === 'ring') {
        if (typeof body?.ring !== 'boolean') return { ok: false, error: 'ring 需要一个布尔值' };
        store.setRing(body.ring);
        saveSettings();
        if (!await activity.refresh()) void activity.preview();
        logger(`屏幕氛围光${store.ringOn ? '已开启' : '已关闭'}`);
        return { ok: true, ring: store.ringOn };
      }
      if (kind === 'pill') {
        if (typeof body?.pill !== 'boolean') return { ok: false, error: 'pill 需要一个布尔值' };
        store.setPill(body.pill);
        saveSettings();
        if (!await activity.refresh()) void activity.preview();
        logger(`顶部控制胶囊${store.pillOn ? '已开启' : '已关闭'}`);
        return { ok: true, pill: store.pillOn };
      }
      if (kind === 'mist') {
        if (typeof body?.mist !== 'boolean') return { ok: false, error: 'mist 需要一个布尔值' };
        store.setMist(body.mist);
        saveSettings();
        if (!await activity.refresh()) void activity.preview();
        logger(`薄云${store.mistOn ? '已开启' : '已关闭'}`);
        return { ok: true, mist: store.mistOn };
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
        saveSettings();
        prefs.notifyAnim();
        logger(`逐窗与点击动效已${store.winAnimOn ? '开启（完整动效）' : '切为低动态模式'}`);
        return { ok: true, winAnim: store.winAnimOn, winAnimAvailable: prefs.winAnimAvailable() };
      }
      if (kind === 'read_only') {
        if (typeof body?.readOnly !== 'boolean') return { ok: false, error: 'readOnly 需要一个布尔值' };
        store.setReadOnly(body.readOnly);
        saveSettings();
        logger(`只读观察模式已${store.readOnly ? '开启（仅观察、禁止键鼠操控）' : '关闭（恢复完整操控）'}`);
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
          if (decision === 'always_deny' && typeof cuaAccess.retryApproval === 'function') {
            await cuaAccess.retryApproval(id);
          } else if (typeof cuaAccess.revoke === 'function') {
            await cuaAccess.revoke(id);
          } else {
            return { ok: false, error: '当前内核不支持撤销授权' };
          }
          logger(`已撤销应用持久化授权：${body?.name || id.slice(0, 12)}`);
          invalidateAppIconCache(appIconCache);
          return { ok: true };
        } catch (error) {
          return { ok: false, error: String(error?.message ?? error) };
        }
      }
      if (kind === 'save_note') {
        const r = notes.save(body?.app, body?.note);
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已添加应用笔记：${r.app}`);
        return { ok: true, app: r.app, note: r.note, count: r.count };
      }
      if (kind === 'delete_note') {
        const app = String(body?.app ?? '').trim();
        const idx = body?.index === undefined || body?.index === null ? undefined : Number(body.index);
        const r = notes.remove(app, idx);
        if (!r.ok) return { ok: false, error: r.error };
        logger(`已删除应用笔记：${app}${idx !== undefined ? ` #${idx}` : '（全部）'}`);
        return { ok: true, count: r.count };
      }
      if (kind === 'save_recipe') {
        const prevName = String(body?.previousName ?? '').trim();
        const r = recipes.save({
          name: body?.name,
          app: body?.app ?? '',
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
        await activity.end({ reason: '已从插件面板终止' });
        logger('已从插件面板中止本轮操控', 'warn');
        return { ok: true };
      }
      if (kind === 'doctor') {
        const report = await buildDoctorReport({ dataDir, vision, store, prefs, optional, ctx });
        const failed = report.failed ?? [];
        const passed = report.checks.length - report.checks.filter((item) => !item.ok).length;
        logger(`御屏自检完成：${passed}/${report.checks.length} 项通过${failed.length ? `（未通过：${failed.join('、')}）` : ''}`);
        return { ok: true, report };
      }
      return { ok: false, error: `未知操作 "${kind}"` };
    },
  };

  const dashboard = new Dashboard({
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
      kernel: 'dsh-cua-windows 0.3.0-rc.3 (MIT)',
      gpuCastAvailable: prefs.gpuCastAvailable(),
      winAnimAvailable: prefs.winAnimAvailable(),
      themes: THEMES,
      styles: STYLES,
      defaultTheme: DEFAULT_THEME,
      defaultStyle: DEFAULT_STYLE,
    }),
    summaryExtra: async (include = new Set()) => {
      const allNotes = notes.listAll();
      const allRecipes = recipes.list();
      const wanted = include instanceof Set ? include : new Set();
      const extra = {
        gpuCastAvailable: prefs.gpuCastAvailable(),
        winAnimAvailable: prefs.winAnimAvailable(),
        visionStatus: vision.status(),
        auditTail: audit.tail(20),
        notesCount: allNotes.reduce((acc, e) => acc + e.notes.length, 0),
        recipesCount: allRecipes.length,
        appGrants: [],
        appGrantsPersistent: false,
        appGrantsAvailable: false,
        appGrantsError: null,
        appIcons: {},
        appIconsError: null,
      };
      // The heavy half of this payload (recipe code is ~16 KB per entry) is opt-in: only the
      // `native-uia` row panel asks for it, the bundle config panel polls the light document.
      if (wanted.has('notes')) {
        extra.notes = allNotes.slice(0, 20).map((e) => ({ app: e.app, slug: e.slug, notes: e.notes }));
      }
      if (wanted.has('recipes')) {
        extra.recipes = allRecipes.slice(0, 30).map((r) => ({
          name: r.name,
          slug: r.slug,
          app: r.app,
          description: r.description,
          params: r.params ?? [],
          useCount: Number(r.useCount ?? 0),
          lastUsedAt: Number(r.lastUsedAt ?? 0),
          version: Number(r.version ?? 1),
          historyCount: Array.isArray(r.history) ? r.history.length : 0,
          code: r.code.slice(0, 16000),
          updatedAt: r.updatedAt,
        }));
      }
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

  const unregisterTools = registerYupingTools(ctx, {
    vision,
    store,
    activity,
    notes,
    recipes,
    dataDir,
    stateCache: registry.stateCache,
    audit,
  });

  // 投屏传输层、实时预览与窗口动效模块由 cordis.patch.yml 中的御屏自有行 id
  // （native-uia-frame-forwarding / native-uia-app-cast / native-uia-cua-animations）挂载，
  // 宿主同名行则被补丁 disabled 覆盖关闭。这样：
  //   1. 客户端半仍在启动时进入 DSH 模块清单（实时小屏与动效不会被移除）；
  //   2. 同一模块只有一个活跃实例；
  //   3. 卸载时宿主行自动恢复，且行 id 与御屏声明不同，DSH 不会再误判 bundle-in-use。
  let lifecycleDisposed = false;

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

    // Push persisted 御屏 preferences to ui-cua once the profile finishes booting.
    void prefs.syncAll();

    // Warm the resident WGC/OCR helpers in the background: the first computer_parse then skips
    // the daemon handshake and the WinRT engine load instead of paying them on the hot path.
    void vision.prewarm?.();

    // Warm indicator process asynchronously without blocking plugin activation.
    if (process.platform === 'win32') {
      void indicator.call('ping', {}, { timeoutMs: 20000 })
        .then((info) => {
          const screens = (info?.screens ?? []).length;
          store.setIndicatorScreens(screens);
          logger(`屏幕指示层就绪（${screens} 块屏）`);
        })
        .catch((error) => logger(`屏幕指示层不可用，桌面动作照常执行：${error?.message ?? error}`, 'warn'));
    }

    // Bridge official CUA kernel lifecycle events -> 御屏 desktop overlay.
    const offEvents = [];
    let inflightOps = 0;
    let settleAfterInflight = false;
    const settleIfIdle = (fromTurnBoundary = false) => {
      if (fromTurnBoundary) settleAfterInflight = true;
      if (registry.activeTurns.size !== 0 || inflightOps !== 0 || !settleAfterInflight) return;
      settleAfterInflight = false;
      if (store.running !== true) return;
      disarmIdle();
      void activity.settle({ reason: '本轮对话结束', holdMs: envMs('DSH_NATIVE_UIA_SETTLE_MS', 15000, 0) });
    };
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
        const method = String(ev?.method ?? '');
        const target = ev?.target;
        // Target bookkeeping, active-agent tracking and "who is current" all live in the registry;
        // the store is updated at the exact same moments as before via the injected setTarget.
        const { sid, sessionTarget } = registry.beginOperation({ rawSid: ev?.sessionId, target });
        touchIdle();
        const isObserve = OBSERVE_METHODS.has(method);
        if (!isObserve) vision.invalidateCache(target?.windowId);
        const label = METHOD_LABELS[method] ?? method;
        store.step({ label, kind: isObserve ? 'observe' : 'cua', status: 'passed', detail: target?.appName ?? '' });
        if (isObserve) {
          activity.observe();
        } else {
          store.actionDone(1);
          inflightOps += 1;
          store.busy = true;
          activity.claim();
          Promise.resolve(ev?.finished).then((res) => {
            registry.recordOperationResult(sid, target, res, sessionTarget);
          }).catch(() => {}).finally(() => {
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
          // clearSessionApprovals runs at the same point as before: right after the agent leaves
          // activeAgents and before its snapshots/targets/turns are deleted.
          const shown = registry.disposeAgent(sid, { beforeForget: () => clearSessionApprovals(agent) });
          if (shown) store.setTarget(shown);
          settleIfIdle(true);
        }
      });
      if (typeof offDisposed === 'function') offEvents.push(offDisposed);
    }

    // Global Esc-to-stop watchdog polled via indicator-server.ps1 (40ms while acting/busy).
    // It keeps polling through a dead worker so CuaWorker.call() restarts the indicator.
    const escWatchdog = createEscWatchdog({
      indicator,
      store,
      activity,
      logger,
      onHalt: () => {
        triggerHalt();
        disarmIdle();
        void activity.end({ reason: '用户按下 Esc' });
        logger('检测到 Esc：已中止本轮操控', 'warn');
      },
    });
    escWatchdog.start();

    return async () => {
      lifecycleDisposed = true;
      try { hostCompat?.dispose?.(); } catch { /* best effort */ }
      clearHalt();
      escWatchdog.stop();
      disarmIdle();
      for (const off of offEvents) { try { off(); } catch { /* 单个注销抛错不应阻断其余注销 */ } }
      unregisterTools();
      vision.dispose();
      await Promise.allSettled([
        activity.dispose(),
        indicator.shutdown(),
        dashboard.close(),
      ]);
    };
  }, 'dsh-native-uia.lifecycle');
}

export default { name, inject, apply };
