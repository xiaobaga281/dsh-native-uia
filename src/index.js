import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ComputerUseRegistry from '../kernel/computer-use/lib/index.js';
import * as cuaWindows from '../kernel/cua-windows/lib/index.js';
import { THEMES, STYLES, DEFAULT_THEME, DEFAULT_STYLE, themeOf, styleOf, paletteOf } from './themes.js';
import { Store } from './state.js';
import { OBSERVE_METHODS, POLICY, confirmHighRisk, clearSessionApprovals } from './guard.js';
import { Dashboard } from './dashboard.js';
import { ActivityWindow, composeSubtext } from './activity-window.js';
import { CuaWorker } from './worker-client.js';
import { VisionDaemon, enrichSparseState } from './vision-daemon.js';
import { registerYupingTools } from './yuping-tools.js';
import { createPreferenceBridge } from './preferences.js';
import { AppNotes } from './notes.js';
import { RecipeLibrary } from './recipes.js';

export const name = 'dsh-native-uia';
export const inject = ['tools', 'systemPrompt', 'subprocess', 'agents'];

const INDICATOR_SCRIPT = fileURLToPath(new URL('../worker/indicator-server.ps1', import.meta.url));
const POINTER_METHODS = new Set(['click', 'drag', 'scroll', 'mouseMove', 'toggleMouse']);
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
  } catch { /* no settings file yet */ }

  const optional = (svc) => {
    try { return typeof ctx.get === 'function' ? ctx.get(svc) : undefined; } catch { return undefined; }
  };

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

  // Count of in-flight physical system-mouse operations (`useSystemInput === true` + pointer method).
  // The cursor outline halo ONLY lights up while this counter is > 0.
  let inflightPointerOps = 0;

  const activity = new ActivityWindow({
    indicator,
    logger,
    resolveBounds: () => null,
    resolveLabel: () => composeSubtext(store),
    resolveMode: () => (inflightPointerOps > 0 ? 'foreground' : 'background'),
    resolvePalette: () => paletteOf(store.themeId),
    resolveStyle: () => store.styleId,
    resolveRing: () => store.ringOn !== false,
    resolvePill: () => store.pillOn !== false,
    resolveMist: () => store.mistOn !== false,
    resolveCaptureExclude: () => store.captureExclude !== false,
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

  // Short Esc / Kill halt latch (1500ms) enforced at the kernel beforeDispatch choke point.
  let haltUntil = 0;

  // ---- Unified preference bridge (syncs to ui-cua via configEditor, zero duplicate services) ----
  const prefs = createPreferenceBridge(ctx, store, optional);
  if (typeof ctx.provide === 'function') {
    ctx.provide('yupingGuard', (request, exec) => confirmHighRisk(ctx, request, {
      agent: exec?.agent,
      signal: exec?.signal,
      logger,
      readOnly: store.readOnly === true,
      haltUntil,
    }));
    ctx.provide('yupingEnrich', (request, result) => enrichSparseState(vision, request, result, { logger }));
  }

  // ---- Mount embedded official MIT CUA Windows kernel (kernel/) ----
  if (typeof ctx.plugin === 'function' && process.platform === 'win32') {
    if (!optional('computerUse')) ctx.plugin(ComputerUseRegistry);
    const stagedHelper = config.helperPath ?? stageCuaHelper(dataDir);
    const mountKernel = (scope) => {
      scope.plugin(cuaWindows, {
        agentPreset: config.agentPreset ?? 'ptc',
        offerSkill: config.offerSkill ?? false,
        ...(stagedHelper ? { helperPath: stagedHelper } : {}),
      });
    };
    if (typeof ctx.inject === 'function') ctx.inject(['computerUse'], mountKernel);
    else mountKernel(ctx);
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
          try { await indicator.call('capture_exclude', { enabled: store.captureExclude }, { timeoutMs: 5000 }); } catch { }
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
          return { ok: true };
        } catch (error) {
          return { ok: false, error: String(error?.message ?? error) };
        }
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
        haltUntil = Date.now() + 1500;
        store.setKilled(true);
        disarmIdle();
        await activity.end({ reason: '已从插件面板终止' });
        logger('已从插件面板终止指示层与本轮状态', 'warn');
        return { ok: true };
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
    config: () => ({
      host,
      port,
      readOnly: store.readOnly === true,
      leaseMs,
      idleMs: envMs('DSH_NATIVE_UIA_IDLE_MS', 120000, 1000),
      kernel: 'dsh-cua-windows 0.3.0-rc.1 (MIT)',
      gpuCastAvailable: prefs.gpuCastAvailable(),
      winAnimAvailable: prefs.winAnimAvailable(),
      themes: THEMES,
      styles: STYLES,
      defaultTheme: DEFAULT_THEME,
      defaultStyle: DEFAULT_STYLE,
    }),
    summaryExtra: async () => {
      const allNotes = notes.listAll();
      const allRecipes = recipes.list();
      const extra = {
        gpuCastAvailable: prefs.gpuCastAvailable(),
        winAnimAvailable: prefs.winAnimAvailable(),
        notesCount: allNotes.reduce((acc, e) => acc + e.notes.length, 0),
        recipesCount: allRecipes.length,
        notes: allNotes.slice(0, 20).map((e) => ({ app: e.app, slug: e.slug, notes: e.notes })),
        recipes: allRecipes.slice(0, 30).map((r) => ({
          name: r.name,
          slug: r.slug,
          app: r.app,
          description: r.description,
          params: r.params ?? [],
          code: r.code.slice(0, 16000),
          updatedAt: r.updatedAt,
        })),
        appGrants: [],
      };
      const cuaAccess = optional('cuaAccess');
      if (cuaAccess && typeof cuaAccess.applications === 'function') {
        try {
          const st = await cuaAccess.applications();
          extra.appGrants = [
            ...(st?.allowedApps ?? []).map((a) => ({ id: a.id, name: a.name || a.id.slice(0, 10), decision: 'always_allow' })),
            ...(st?.blockedApps ?? []).map((a) => ({ id: a.id, name: a.name || a.id.slice(0, 10), decision: 'always_deny' })),
          ];
        } catch { /* best-effort */ }
      }
      return extra;
    },
  });

  const unregisterTools = registerYupingTools(ctx, { vision, store, activity, notes, recipes, dataDir });

  // ---- 投屏传输层兜底：宿主没提供 frame-forwarding 时，御屏自己挂一份 ----
  // app-cast（应用内 GPU 投屏）强依赖宿主的 frameForwarding 服务，而提供这行的
  // office 组合包在 DSH 里是可选组合包（出厂模板默认不勾选），新 profile 可能没有。
  // 补丁里不能声明这一行：声明了会被 DSH 卸载判定算成"别的配置仍在使用"，宿主已有时
  // 还会变成第二个实例、重复注册服务导致启用失败。所以这里只在确认宿主既没有该服务、
  // 也没有声明该模块时才挂，并且随御屏卸载一起释放。
  let lifecycleDisposed = false;
  let frameForwardingFiber = null;
  const ensureFrameForwarding = async () => {
    const loader = optional('loader');
    const root = loader?.ctx;
    if (!loader || typeof loader.entries !== 'function' || typeof root?.plugin !== 'function') return;
    const hostProvides = () => {
      try {
        if (optional('frameForwarding')) return true;
        return [...loader.entries()].some((entry) => entry?.options?.name === '@deepseek-ai/dsh-frame-forwarding');
      } catch {
        return true; // 查不到就当宿主有：宁可不挂，也不重复注册服务
      }
    };
    for (const delay of [0, 800, 2500]) {
      if (delay > 0) await new Promise((resolve) => { setTimeout(resolve, delay); });
      if (lifecycleDisposed || hostProvides()) return;
    }
    const mod = await import('@deepseek-ai/dsh-frame-forwarding');
    if (lifecycleDisposed) return;
    frameForwardingFiber = root.plugin(mod?.default ?? mod);
    logger('宿主未提供 frame-forwarding：御屏已自行挂载投屏传输层');
  };

  return ctx.effect(async () => {
    try {
      await dashboard.listen();
      logger(`御屏本机接口就绪：${dashboard.url}（内核：官方原生 dsh-cua-windows）`);
    } catch (error) {
      logger(`本机状态接口未启动（${host}:${port} 被占用，操控照常）：${error?.message ?? error}`, 'error');
    }

    // Push persisted 御屏 preferences to ui-cua once the profile finishes booting.
    void prefs.syncAll();

    // 宿主没提供 frame-forwarding 时自行挂载传输层（已有则什么都不做）。
    void ensureFrameForwarding().catch((error) => {
      logger(`投屏传输层兜底未生效（宿主未提供 frame-forwarding 时投屏不可用）：${error?.message ?? error}`, 'warn');
    });

    // Warm indicator process asynchronously without blocking plugin activation.
    if (process.platform === 'win32') {
      void indicator.call('ping', {}, { timeoutMs: 20000 })
        .then((info) => logger(`屏幕指示层就绪（${(info?.screens ?? []).length} 块屏）`))
        .catch((error) => logger(`屏幕指示层不可用，桌面动作照常执行：${error?.message ?? error}`, 'warn'));
    }

    // Bridge official CUA kernel lifecycle events -> 御屏 desktop overlay.
    const offEvents = [];
    let inflightOps = 0;
    const activeAgents = new Set();
    if (typeof ctx.on === 'function') {
      const offSubmit = ctx.on('cua/operation-submit', (ev) => {
        if (store.killed === true && Date.now() >= haltUntil) store.setKilled(false);
        const method = String(ev?.method ?? '');
        const target = ev?.target;
        const sid = ev?.sessionId;
        if (sid) activeAgents.add(sid);
        if (target?.windowId !== undefined && target.windowId !== '') {
          const hwnd = Number(target.windowId);
          store.setTarget({
            windowId: String(target.windowId),
            hwnd: Number.isFinite(hwnd) ? hwnd : 0,
            appName: String(target.appName ?? ''),
            title: String(target.appName ?? ''),
          });
        }
        touchIdle();
        const isObserve = OBSERVE_METHODS.has(method);
        const label = METHOD_LABELS[method] ?? method;
        store.step({ label, kind: isObserve ? 'observe' : 'cua', status: 'passed', detail: target?.appName ?? '' });
        if (isObserve) {
          activity.observe();
        } else {
          const drivesPointer = ev?.useSystemInput === true && POINTER_METHODS.has(method);
          store.actionDone(1);
          inflightOps += 1;
          if (drivesPointer) inflightPointerOps += 1;
          store.busy = true;
          activity.claim(drivesPointer ? { visible: true } : undefined);
          Promise.resolve(ev?.finished).then((res) => {
            if (res && typeof res === 'object' && res.windowId) {
              const hwnd = Number(res.windowId);
              store.setTarget({
                windowId: String(res.windowId),
                hwnd: Number.isFinite(hwnd) ? hwnd : 0,
                appName: String(target?.appName ?? store.target?.appName ?? ''),
                title: String(target?.appName ?? store.target?.title ?? ''),
              });
            }
          }).catch(() => {}).finally(() => {
            inflightOps = Math.max(0, inflightOps - 1);
            if (drivesPointer) {
              inflightPointerOps = Math.max(0, inflightPointerOps - 1);
              if (inflightPointerOps === 0 && activity.active) activity.observe();
            }
            if (inflightOps === 0) store.busy = false;
          });
        }
      });
      if (typeof offSubmit === 'function') offEvents.push(offSubmit);

      const offTurn = ctx.on('session/event', (_session, event) => {
        const type = event?.type ?? event?.kind;
        if (type === 'turn/end' && store.running === true && inflightOps === 0) {
          disarmIdle();
          void activity.settle({ reason: '本轮对话结束', holdMs: envMs('DSH_NATIVE_UIA_SETTLE_MS', 15000, 0) });
        }
      });
      if (typeof offTurn === 'function') offEvents.push(offTurn);

      const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
        if (agent) clearSessionApprovals(agent);
      });
      if (typeof offDisposed === 'function') offEvents.push(offDisposed);
    }

    // Global Esc-to-stop watchdog polled via indicator-server.ps1 (40ms).
    let escBusy = false;
    const escTimer = setInterval(() => {
      if (escBusy) return;
      if (store.running !== true && store.busy !== true) return;
      if (indicator.pending.size > 0) return;
      escBusy = true;
      indicator.call('escape_pressed', {}, { timeoutMs: 1200 })
        .then((r) => {
          if (r && r.pressed === true) {
            haltUntil = Date.now() + 1500;
            store.setKilled(true);
            disarmIdle();
            void activity.end({ reason: '用户按下 Esc' });
            const programs = optional('cuaPrograms');
            const agents = optional('agents');
            if (programs && typeof programs.release === 'function' && agents && typeof agents.get === 'function') {
              for (const sid of [...activeAgents]) {
                const ag = agents.get(sid);
                if (ag) void programs.release(ag).catch(() => {});
              }
            }
            activeAgents.clear();
            logger('检测到 Esc：已停止本轮操控并收起指示层（1.5s 急停闩锁生效）', 'warn');
          }
        })
        .catch(() => {})
        .finally(() => { escBusy = false; });
    }, 40);
    escTimer.unref?.();

    return async () => {
      lifecycleDisposed = true;
      if (frameForwardingFiber) {
        try { await frameForwardingFiber.dispose(); } catch { }
        frameForwardingFiber = null;
      }
      clearInterval(escTimer);
      disarmIdle();
      for (const off of offEvents) { try { off(); } catch { } }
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
