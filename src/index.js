import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { CuaWorker } from './worker-client.js';
import { ActivityWindow } from './activity-window.js';
import { Store } from './state.js';
import { Dashboard } from './dashboard.js';
import { registerTools, POLICY } from './tools.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'dsh-native-uia/desktop';
export const inject = ['tools', 'systemPrompt'];

const INDICATOR_SCRIPT = fileURLToPath(new URL('../worker/indicator-server.ps1', import.meta.url));

const GUIDANCE = `Native UIA computer-use tools operate this Windows desktop. Observe with the element tree, not with pictures: computer_windows to find a window, computer_snapshot to read its interactive elements as refs (e1, e2, ...) with a revision number, then act on those refs. Refs belong to one revision: after a newer snapshot of that window the older refs are rejected, so re-snapshot rather than guessing. To locate one control in a big window without pulling the whole tree, computer_find_text searches by text and returns click-ready centers and by descriptors.

Prefer computer_run with a planned batch over one call per click; the batch is policy-checked and verified step by step inside the machine, and it reports performedCount, which is how many actions actually reached the desktop. A delivered click does not prove the outcome: verify from fresh state, and after any cancellation inspect the tree again before retrying because completed input is not rolled back.

Actions are delivered in the background: the cursor does not move and focus is not taken. Do not retry a refused foreground action by forcing the window up. Other sessions and applications may change the same desktop underneath you.

computer_parse exists for surfaces the element tree cannot describe (canvas, games, some Electron and Chromium content, custom-drawn controls): it fuses the UIA tree with OCR of the rendered pixels and returns clickable screen coordinates for any on-screen text UIA did not already expose — this is how you drive a self-drawn app when you cannot see the screen. Use those x,y with computer_click; use a ref with computer_act for real UIA elements. computer_capture returns a raw PNG path instead, for a model that can look at pictures.

Policy is enforced before input, by this plugin and not by you: OS power or sign-out actions, application exit, and destructive deletes are refused outright, are not approvable, and the refusal names the step that triggered it. Remove that step and continue with an undoable route, or ask the user to perform it.

When the desktop task is finished (or you decide to stop), call computer_done as your final step: it dismisses the on-screen control overlay immediately. Do not rely on the overlay timing out on its own. The person at the keyboard can press Esc at any time to stop the run and hide the overlay.`;

export function apply(ctx, config = {}) {
  const dataDir = config.dataDir ?? join(homedir(), '.dsh', 'native-uia');
  const host = config.dashboardHost ?? '127.0.0.1';
  const port = config.dashboardPort ?? 3099;
  mkdirSync(join(dataDir, 'recipes'), { recursive: true });

  const store = new Store();
  // The chosen action-delivery mode must survive an app restart; without this the store resets to
  // its hardcoded default ('background') every launch, so the control-page toggle looked like it
  // forgot the user's pick.
  const settingsPath = join(dataDir, 'settings.json');
  const saveSettings = () => { try { writeFileSync(settingsPath, JSON.stringify({ pointerMode: store.pointerMode })); } catch { /* best-effort */ } };
  try {
    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (saved && (saved.pointerMode === 'auto' || saved.pointerMode === 'foreground' || saved.pointerMode === 'background')) {
      store.setPointerMode(saved.pointerMode);
    }
  } catch { /* no settings file yet */ }
  const owned = new Map();
  // Optional services: the desktop profile mounts neither `computerUse` nor
  // `attachments`, and reading an unmounted service throws rather than returning
  // undefined, which would fail activation for the whole plugin.
  const optional = (name) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  };
  const logger = (text, level = 'info') => store.line(text, level);

  const indicator = new CuaWorker({
    script: INDICATOR_SCRIPT,
    logger,
    // The overlay process dying used to be nearly silent (a WPF composition-thread COM crash was
    // observed in the wild: WER event 1001, DUCE.Channel.SyncFlush, Node only saw "exit 2"). The
    // exit handler logs one info line; this warn-level event makes the crash readable from the
    // control page. Recovery needs no new code: the lazy start in CuaWorker.call respawns the
    // process on the next indicator command, and Cmd-Beat/Cmd-Show re-light an invisible window.
    onEvent: (kind, payload) => {
      if (kind === 'worker' && payload?.started === false) {
        logger(`指示层进程已退出（第 ${payload.epoch} 代）：${payload.reason ?? ''}；下一次指示层命令会自动重新派生`, 'warn');
      }
    },
  });
  const activity = new ActivityWindow({
    indicator,
    logger,
    resolveBounds: () => store.target?.rect ?? null,
    resolveLabel: () => store.target?.appName ?? '',
    resolveMode: () => store.pointerMode,
    // The lease IS the auto-stop backstop, and it renews only on real tool traffic (actions claim,
    // observations observe) — the plugin's own heartbeat feeds the renderer but cannot extend it.
    // A think gap under leaseMs keeps the capsule lit; a run the model forgot to close with
    // computer_done goes out within leaseMs instead of beating forever. Expiry defers while one
    // command is still in flight. DSH_NATIVE_UIA_LEASE_MS overrides both ends.
    leaseMs: Number(config.leaseMs ?? process.env.DSH_NATIVE_UIA_LEASE_MS ?? 300000) || 300000,
    canEnd: () => store.busy !== true,
    onState: (running) => {
      store.running = running;
      store.emit('state', { reason: 'running' });
    },
  });

  const worker = new CuaWorker({
    logger,
    // One latch, not two: after the person kills a run (control page or Esc) the first mutating
    // command is refused at this choke point, and the latch clears HERE. Clearing it inside
    // onActionStart was unreachable: call() throws HaltedError before onActionStart ever runs,
    // so the flag stayed true forever and every later action — and with it the overlay restart
    // (claim respawns a crashed indicator lazily) — was blocked until a plugin reload.
    // One-shot: this refusal is the message; the NEXT action passes and restarts the worker.
    halt: () => {
      if (!store.killed) return null;
      store.setKilled(false);
      logger('上一轮已被终止：本次动作被拦下，闩锁已清除，下一次桌面操作将重新派生 worker');
      return '本轮已被终止：本次没有在桌面上执行任何动作。再发起一次桌面操作即可重新派生 worker。';
    },
    busy: (value) => {
      store.busy = value;
      store.emit('state', { reason: 'busy' });
    },
    // Single owner of the overlay: input claims it, observation (already-lit runs only) renews
    // its lease. Both fire from the worker client's one choke point, so no tool drives it.
    onActionStart: (cmd) => {
      activity.claim(cmd.startsWith('pointer_') ? { visible: true } : undefined);
    },
    onObserve: () => activity.observe(),
    onEvent: (kind, payload) => {
      if (kind === 'worker') store.line(payload.started ? `worker 已启动（第 ${payload.epoch} 代）` : `worker 已停止：${payload.reason ?? ''}（第 ${payload.epoch} 代）`);
    },
  });

  const commands = {
    async action(body) {
      const kind = String(body?.kind ?? '');
      if (kind === 'mode') {
        const m = String(body?.mode ?? '');
        if (!store.setPointerMode(m)) return { ok: false, error: `未知模式 "${m}"（background|auto|foreground）` };
        // Push to a live worker now; if it is not running, the mode rides on every act/commit_batch
        // call's `mode` arg, so a lazily-respawned worker still picks it up on the next action.
        if (worker.running) { try { await worker.call('set_pointer_mode', { mode: store.pointerMode }, { timeoutMs: 5000 }); } catch { /* next act carries it */ } }
        saveSettings();
        logger(`桌面动作模式已切换为 ${store.pointerMode}`);
        return { ok: true, mode: store.pointerMode };
      }
      if (kind === 'kill') {
        store.setKilled(true);
        await activity.end({ reason: '已在控制页终止' });
        await worker.shutdown();
        logger('已在控制页终止：worker 停止，在飞动作中断', 'error');
        return { ok: true };
      }
      if (kind === 'setTarget') {
        const win = store.windows.find((w) => w.windowId === String(body?.windowId));
        if (win === undefined) return { ok: false, error: `windowId ${body?.windowId} 不在当前窗口列表里` };
        store.setTarget(win);
        return { ok: true };
      }
      if (kind === 'deny') {
        const index = store.blocked.findIndex((b) => b.id === body?.blockedId);
        if (index < 0) return { ok: false, error: '这条拦截记录已经不在了' };
        store.blocked.splice(index, 1);
        store.emit('state', { reason: 'blocked' });
        return { ok: true };
      }
      if (kind === 'approve') {
        return { ok: false, error: '策略拒绝不可批准；只能用「忽略」清掉这条记录' };
      }
      return { ok: false, error: `未知操作 "${kind}"` };
    },
  };

  const dashboard = new Dashboard({ host, port, store, policy: POLICY, commands, dataDir });
  // The native client channel: the panel component calls ctx.remote.nativeUia.*
  // instead of fetching a loopback port, so it inherits host theme tokens and locale.
  // Imported lazily and guarded: a resolution or decorator failure must not take
  // the plugin down, and the reason has to be readable from the panel's own log.
  let remoteService = null;
  store.remoteChannel = 'pending';
  const mountRemoteChannel = async () => {
    try {
      const { NativeUiaRemote } = await import('./native-uia-remote.js');
      remoteService = new NativeUiaRemote(ctx, { store, commands, policy: POLICY });
      store.remoteChannel = 'mounted';
      logger('宿主通道已挂载：ctx.remote.nativeUia');
    } catch (error) {
      remoteService = null;
      store.remoteChannel = { failed: true, reason: String(error?.message ?? error) };
      logger(`宿主通道挂载失败，面板回退回环页：${store.remoteChannel.reason}`, 'error');
      // Control experiment: both specifiers sit at the same level of the app's own
      // node_modules. If one resolves and the other does not, the host resolver is
      // composition-scoped, not Node-scoped, and a plugin cannot import a library
      // that no bundle depends on.
      const probed = [];
      for (const spec of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/cordis']) {
        try {
          await import(spec);
          probed.push(`${spec}=ok`);
        } catch (probeError) {
          probed.push(`${spec}=${String(probeError?.code ?? probeError?.message ?? 'fail')}`);
        }
      }
      logger(`解析对照：${probed.join(' ')}`, 'warn');
    }
    store.emit('state', { reason: 'remote' });
  };
  void remoteService;
  const unregisterTools = registerTools(ctx, {
    worker,
    store,
    dataDir,
    owned,
    activity,
    // The tool says "the run is over"; the overlay's owner decides what that looks like.
    finishRun: ({ summary = '' } = {}) => activity.end({
      reason: summary ? `模型宣告完成：${summary}` : '模型宣告完成',
    }),
  });

  return ctx.effect(async () => {
    await dashboard.listen();
    logger(`控制页地址：${dashboard.url}`);
    // Code-generation banner: every contract fix lives in the plugin process, and the running
    // host only carries it after a restart. Logging it at activation makes "did the loaded
    // build really change?" answerable from /api/state instead of from memory (verify-live
    // asserts this line); if a fix seems missing, restart the host first.
    logger('契约：心跳只喂渲染不续租，静默 run 在租约内自动收尾；Esc 主通道=指示层进程；find_text 已暴露为工具');
    void mountRemoteChannel();
    const reservation = optional('computerUse');
    if (reservation !== undefined && reservation !== null) {
      try {
        reservation.register('native-uia');
        logger('已占用宿主共享的 computer-use provider 槽位');
      } catch (error) {
        logger(`computer-use 槽位已被其它 provider 占用：${error?.message ?? error}`, 'error');
      }
    }
    store.visionRoute = optional('attachments') !== undefined;

    const unregisterPrompt = ctx.systemPrompt.section({
      name: 'computer-use:native-uia',
      order: 3000,
      text: GUIDANCE,
    });

    try {
      await worker.call('ping', {}, { timeoutMs: 20000 });
      logger('worker 握手成功');
    } catch (error) {
      logger(`worker 握手失败：${error?.message ?? error}`, 'error');
      throw error;
    }

    try {
      const screens = await indicator.call('ping', {}, { timeoutMs: 20000 });
      logger(`屏幕指示层就绪（${(screens.screens ?? []).length} 块屏）`);
      store.indicatorReady = true;
    } catch (error) {
      store.indicatorReady = false;
      logger(`屏幕指示层不可用，桌面动作照常执行：${error?.message ?? error}`, 'warn');
    }

    // Global Esc-to-stop: the control-page keydown only fires when the browser has focus, so while
    // the overlay is up the host also polls for a physically-held VK_ESCAPE and ends the run.
    // The INDICATOR process is the primary channel: it is idle by design and answers in ms, while
    // the worker may sit inside a 40 s OCR or a long batch, where a queued probe cannot even run —
    // a tapped Esc is released long before that queue drains. The worker stays as fallback for
    // when the overlay itself is down. A batch already mid-flight is still aborted by the worker's
    // own per-step Esc check (that one needs the key held across a step boundary).
    let escBusy = false;
    const escTimer = setInterval(() => {
      // 40 ms, not 120: the probe is one user32 call on an idle process, and the latch (low bit)
      // only helps if something reads it soon after the tap. The old 120 ms interval plus queueing
      // is what made "点 ESC 停止" feel slow even when the press was caught.
      if (escBusy || !activity.active) return;
      // Never queue a probe behind real work on both channels: a probe stuck behind an OCR on the
      // worker (or behind a beat on the indicator) reports the key long after the press, which is
      // how quick Esc taps went unseen. Both queues empty → probe the always-fast indicator;
      // indicator busy but worker idle → the worker; both busy → skip this 120 ms tick.
      const probe = indicator.pending.size === 0
        ? indicator
        : (worker.pending.size === 0 ? worker : null);
      if (probe === null) return;
      escBusy = true;
      probe.call('escape_pressed', {}, { timeoutMs: 1200 })
        .then((r) => {
          if (r && r.pressed === true) {
            store.setKilled(true);
            void activity.end({ reason: '用户按下 Esc' });
            logger('检测到 Esc：已停止本轮并收起指示层', 'warn');
          }
        })
        .catch(() => { /* channel died or timed out; its exit is logged and the next poll retargets */ })
        .finally(() => { escBusy = false; });
    }, 40);
    escTimer.unref?.();

    return async () => {
      clearInterval(escTimer);
      await activity.dispose();
      unregisterTools();
      if (typeof unregisterPrompt === 'function') unregisterPrompt();
      await worker.shutdown();
      await indicator.shutdown();
      dashboard.close();
    };
  }, 'dsh-native-uia');
}
