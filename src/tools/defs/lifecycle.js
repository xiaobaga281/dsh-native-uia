import { classifyClose, classifyLaunch } from '../../guard.js';
import { saveNote } from '../../notes.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { STR, INT, JSON_ARR, text, str, windowOf, aborted, DISARMED_MSG } from '../runtime.js';

/**
 * Tools of the lifecycle domain. Every one takes the shared `d` bundle built by registerTools: the
 * register wrapper (idle touch + dispose tracking), the worker, the store and the run's finish
 * hook. Policy is never decided here — `d.refuse` renders what guard.js already judged.
 */
export function registerLifecycle(d) {
  const { worker, store, dataDir, owned, finishRun, register, refuse, disarmIdle, ensureArmed } = d;
  // Keep this indentation: scripts/verify.mjs matches the concatenated source assembled by
  // scripts/lib/sources.mjs, so changing the block shape can break a gate anchor.

  const NEW_WINDOW_MATCHES = new Set(['new-window', 'launched-pid', 'new-pid-handoff', 'new-hwnd']);
  const rememberWindow = (entry, setTarget = true) => {
    if (!entry?.windowId) return;
    const byId = new Map((store.windows ?? []).map((w) => [String(w.windowId), w]));
    const prev = byId.get(String(entry.windowId)) ?? {};
    const merged = { ...prev, ...entry, windowId: String(entry.windowId) };
    byId.set(merged.windowId, merged);
    store.setWindows([...byId.values()]);
    if (setTarget) store.setTarget(merged);
  };

  d.disposers.push(register(defineTool({
    name: 'computer_launch',
    description: 'Start an application and wait until its window appears (polled). Returns its windowId.',
    parameters: {
      app: { ...STR, required: true, description: 'Executable, store alias (notepad, calc, mspaint), URI, or absolute path' },
      args: { ...JSON_ARR, description: 'Argument list' },
      timeoutMs: { ...INT, description: 'How long to wait for the window to appear (default 8000). Effective cap ~60s: a longer value is cut off by this tool budget.' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 60000,
    async execute(args, exec) {
      await aborted(exec.signal);
      // launch puts a new program on the desktop, so it passes the permission gate like any delivery.
      if (!(await ensureArmed(exec?.agent, exec.signal))) {
        return DISARMED_MSG;
      }
      const outcome = classifyLaunch(args.app);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_launch', app: args.app });
      // Pass the tool budget down: the worker widens its own budget to args.timeoutMs+2500, so
      // with the Node default (30 s) as the only cap, any wait over ~27.5 s died on the Node side
      // and the late "window appeared" reply was dropped as an unknown id.
      let result;
      try {
        result = await worker.call('launch', { app: args.app, args: args.args, timeoutMs: args.timeoutMs }, { timeoutMs: 68000 });
      } catch (error) {
        if (error.code !== 'timeout') throw error;
        // Node gave up while the worker was still polling: the window may be up by now. Probe
        // resolve_window once by the app's leaf name — if it hits, the launch DID succeed and must
        // still be claimed and reported, otherwise the model retries a launch that already worked
        // and the window can never be closed (owned was never set). Best effort: a probe failure
        // rethrows the original timeout.
        const leaf = String(args.app).trim().split(/[\\/]/).pop()?.replace(/\.[A-Za-z0-9]{1,8}$/i, '') ?? '';
        if (leaf !== '') {
          await aborted(exec.signal);
          try {
            const win = await worker.call('resolve_window', { title: leaf, timeoutMs: 3000 }, { timeoutMs: 12000 });
            if (win?.windowId) {
              owned.set(`${worker.epoch}:${win.windowId}`, { hwnd: win.hwnd, pid: win.pid });
              rememberWindow(win);
              store.step({ label: `启动 ${str(args.app, 24)}`, kind: 'lifecycle', status: 'passed', ms: win.appearedMs ?? 0, detail: `pid=${win.pid} window=${win.windowId}（launch 等待超时后补查确认）` });
              return `已启动 ${args.app}：pid=${win.pid} windowId=${win.windowId}（launch 等待超时，经 resolve_window 补查确认窗口已出现并认领）`;
            }
          } catch { /* probe failed; fall through and report the original timeout */ }
        }
        throw error;
      }
      // Close authority is claimed per window identity inside one worker session, and ONLY when
      // launch actually created a new window (launched-pid / new-pid-handoff / new-hwnd).
      // A Win11 store app can fold a new document into an existing user window under the same
      // process (title-change-handoff / title-hint-reuse), so those are never claimed.
      const isNewWindow = result.isNewWindow === true || NEW_WINDOW_MATCHES.has(result.matchedBy);
      if (isNewWindow && result.windowId !== undefined) {
        owned.set(`${worker.epoch}:${result.windowId}`, { hwnd: result.hwnd, pid: result.ownerPid ?? result.pid });
      }
      if (result.windowId !== undefined) {
        rememberWindow({
          windowId: result.windowId,
          hwnd: result.hwnd,
          pid: result.ownerPid ?? result.pid,
          appName: result.appName ?? '',
          title: result.title ?? '',
          class: result.class ?? '',
        });
      }
      store.step({ label: `启动 ${str(args.app, 24)}`, kind: 'lifecycle', status: 'passed', ms: result.appearedMs, detail: `pid=${result.pid} window=${result.windowId}` });
      return `已启动 ${args.app}：pid=${result.pid} windowId=${result.windowId} 窗口出现耗时=${result.appearedMs}ms`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_close',
    description: 'Close a window you opened in this session. Application exit is blocked by policy, so a window the plugin did not launch cannot be closed.',
    parameters: {
      windowId: { ...STR, required: true },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      // Closing is a delivery like launch/window_action: the first one asks for permission, and a
      // disarmed or read-only session gets the same honest refusal instead of a raw worker error.
      if (!(await ensureArmed(exec?.agent, exec.signal))) {
        return DISARMED_MSG;
      }
      const win = windowOf(store, args.windowId);
      // A mistyped/stale windowId is a parameter error, not a policy refusal: windowOf returning
      // null made ownedNow false and classifyClose wrapped "no such window" as 退出应用程序 — the
      // model read a permission problem where the real answer is "get a valid id first", and the
      // block log recorded a non-policy refusal. Split the two cases before classifying.
      if (win === null) {
        return `windowId ${args.windowId} 不在当前窗口列表里——先 computer_windows 拿有效 id（窗口是刚启动或改过标题的话，用 computer_resolve_window 重新解析）。`;
      }
      const claim = owned.get(`${worker.epoch}:${args.windowId}`);
      const ownedNow = claim !== undefined && (claim.hwnd === undefined || win.hwnd === claim.hwnd);
      const outcome = classifyClose({ ...win, ownedByPlugin: ownedNow });
      if (outcome.verdict === 'deny') {
        const note = ownedNow
          ? ''
          : `\n说明：窗口 ${args.windowId}（pid=${win.pid}）不是本插件本轮启动的，所以不能由本插件关闭；应用退出请让用户自己操作。`;
        return refuse(outcome, { tool: 'computer_close', windowId: args.windowId, window: win }) + note;
      }
      const result = await worker.call('close_window', { windowId: args.windowId });
      const ms = result.waitedMs ?? result.ms;
      if (result.closed === false) {
        const dialogs = Array.isArray(result.dialogs) ? result.dialogs : [];
        for (const dlg of dialogs) rememberWindow(dlg, false);
        const dlgText = dialogs.length > 0
          ? `；弹出阻塞对话框：${dialogs.map((d0) => `${d0.windowId} "${str(d0.title || d0.class, 40)}"`).join('、')}（请先用 computer_find_text / computer_act 处理，worker 不会替你点击保存/放弃）`
          : '';
        const detail = result.detail ? `（${result.detail}）` : '';
        store.step({ label: `关闭窗口 ${args.windowId} 未关闭`, kind: 'lifecycle', status: 'failed', ms, detail: result.detail ?? result.method });
        return `窗口 ${args.windowId} 未关闭（方式 ${result.method ?? 'WM_CLOSE'}）${detail}${dlgText}`;
      }
      owned.delete(`${worker.epoch}:${args.windowId}`);
      if (Array.isArray(store.windows)) {
        store.setWindows(store.windows.filter((w) => String(w?.windowId) !== String(args.windowId)));
      }
      if (store.target && String(store.target.windowId) === String(args.windowId)) {
        store.setTarget(null);
      }
      store.step({ label: `关闭窗口 ${args.windowId}`, kind: 'lifecycle', status: 'passed', ms, detail: result.method });
      return `已关闭窗口 ${args.windowId}，方式 ${result.method ?? 'WM_CLOSE'}`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_window',
    description: 'Change a window\'s state instead of its contents: activate (bring to front — the one deliberate focus theft, and the fix when a background delivery is refused), restore from minimized, minimize, maximize, move (x,y keeps the size) or resize (w,h at the current position). Only windows already in computer_windows can be addressed; the caller never supplies an hwnd.',
    parameters: {
      windowId: { ...STR, required: true, description: 'windowId from computer_windows / computer_resolve_window' },
      action: { type: 'string', enum: ['activate', 'restore', 'minimize', 'maximize', 'move', 'resize'], required: true },
      x: { ...INT, description: 'move only: new physical left edge' },
      y: { ...INT, description: 'move only: new physical top edge' },
      w: { ...INT, description: 'resize only: new width (>=80)' },
      h: { ...INT, description: 'resize only: new height (>=60)' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      // Window state changes rearrange the person's desktop (activate steals focus by design), so
      // this is a delivery: it passes the permission gate like everything else.
      if (!(await ensureArmed(exec?.agent, exec.signal))) {
        return DISARMED_MSG;
      }
      const win = windowOf(store, args.windowId);
      if (win === null) {
        return `windowId ${args.windowId} 不在当前窗口列表里——先 computer_windows 拿有效 id（窗口可能已关闭或改了标题）。`;
      }
      // A move/resize with no destination would silently keep the old rect; say so instead.
      if (args.action === 'move' && (args.x === undefined || args.y === undefined)) return 'move 需要 x 和 y（物理坐标）。';
      if (args.action === 'resize' && (args.w === undefined || args.h === undefined)) return 'resize 需要 w 和 h（至少 80x60）。';
      const r = await worker.call('window_action', { windowId: String(args.windowId), action: args.action, x: args.x, y: args.y, w: args.w, h: args.h });
      const labels = { activate: '切到前台', restore: '还原', minimize: '最小化', maximize: '最大化', move: '移动', resize: '调整大小' };
      const label = labels[r.action ?? args.action] ?? args.action;
      const rect = r.after?.rect;
      const where = rect ? `，现在位于 (${rect.x},${rect.y}) ${rect.w}x${rect.h}` : '';
      store.step({
        label: `${label}窗口 ${args.windowId}`,
        kind: 'lifecycle',
        status: r.applied === false ? 'failed' : 'passed',
        ms: r.ms,
        detail: where ? where.replace(/^，/, '') : undefined,
      });
      if (r.applied === false) return `${label}窗口 ${args.windowId} 未生效（worker 报告 applied=false）${where}；activate 失败通常是对前台锁，等一次真实用户输入后再试。`;
      return `已${label}窗口 ${args.windowId}${where}，耗时 ${r.ms}ms`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_done',
    description: 'Call this as your FINAL step to end the run. It dismisses the on-screen control overlay immediately instead of leaving it up until the idle lease expires. Do not rely on the overlay timing out on its own. outcome declares HOW the run ends: done = the task completed; blocked = you could NOT finish because something outside your control is in the way (permission refused, focus keeps being stolen, target never becomes visible); failed = you tried and give up. When you recognise the task is infeasible or the channel is stuck, declaring outcome=blocked/failed with a one-line reason is better than retrying the same failing action forever.',
    parameters: {
      summary: { ...STR, description: 'optional one-line summary of what was accomplished (or attempted)' },
      outcome: { type: 'string', enum: ['done', 'blocked', 'failed'], description: 'how the run ends (default done)' },
      reason: { ...STR, description: 'with outcome=blocked/failed: one line naming what is in the way' },
      note: { ...STR, description: 'optional one line to remember about THIS application for future runs (e.g. "UIA 树为空，直接用 computer_parse"). Saved under the target window\'s app name unless app is given.' },
      app: { ...STR, description: 'app name the note belongs to (default: the target window\'s process name)' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 10000,
    async execute(args) {
      const summary = str(args.summary ?? '', 80);
      const reason = str(args.reason ?? '', 80);
      const outcome = args.outcome === 'blocked' || args.outcome === 'failed' ? args.outcome : 'done';
      // The note is written BEFORE the overlay is dismissed: finishRun clears the target, so
      // "which app was this about" is only answerable right now.
      const noteText = str(args.note ?? '', 200);
      const noteApp = String(args.app ?? store.target?.appName ?? '');
      const noted = noteText !== '' ? saveNote(dataDir, noteApp, noteText) : null;
      // The overlay belongs to index.js (one owner). This tool only declares the run finished and
      // lets the owner collapse it, so this file holds no reference to the on-screen capsule.
      disarmIdle();
      if (typeof finishRun === 'function') {
        await finishRun({ summary, outcome });
      }
      // A finished run must not keep advertising the window it was driving: the panel read
      // `target` forever after the run ended, so the next session opened showing a stale
      // "目标窗口". Clearing it here is what makes "done" mean done in the state snapshot too.
      store.setTarget(null);
      // Three endings get three words: only outcome=done may say 已完成 — a blocked/failed run
      // rendered as "任务完成" taught the panel (and the model's own next turn) a lie. The panel
      // already draws both 'blocked' and 'failed' steps as bad, so the status values below need no
      // panel change.
      const tail = reason ? `（原因：${reason}）` : summary ? `（${summary}）` : '';
      const verdicts = {
        done: { status: 'passed', label: '任务完成，收起指示层', text: `已完成并收起御屏指示层${summary ? `（${summary}）` : ''}。` },
        blocked: { status: 'blocked', label: '受阻未完成，收起指示层', text: `受阻未完成，已收起御屏指示层${tail}：不要继续重试同一动作，向用户如实说明受阻原因。` },
        failed: { status: 'failed', label: '失败放弃，收起指示层', text: `失败放弃，已收起御屏指示层${tail}：不要继续重试同一动作，向用户如实说明失败经过。` },
      };
      const verdict = verdicts[outcome];
      store.step({ label: verdict.label, kind: 'lifecycle', status: verdict.status, detail: summary || reason });
      // Say where the note went, or why it did not: a silently dropped note is worse than none,
      // because the model believes the next run will know something it will not.
      const noteLine = noted === null
        ? ''
        : noted.saved
          ? `\n已记下 ${noted.app} 的笔记（第 ${noted.count} 条）：${noteText}`
          : `\n笔记没存成（${noted.reason}）：没有可用的应用名时请传 app。`;
      return verdict.text + noteLine;
    },
  })));

}
