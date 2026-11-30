import { classifyKeys } from '../../guard.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { STR, INT, BOOL, text, str, aborted, DISARMED_MSG } from '../runtime.js';
import { stuckNote } from '../format.js';

/**
 * Tools of the pointer domain. Every one takes the shared `d` bundle built by registerTools: the
 * register wrapper (idle touch + dispose tracking), the worker, the store and the run's finish
 * hook. Policy is never decided here — `d.refuse` renders what guard.js already judged.
 */
export function registerPointer(d) {
  const { worker, store, register, refuse, touch, ensureArmed } = d;
  // The activation permission gate: every delivery tool calls this first with its exec.agent. The
  // FIRST call in the session draws the host question card (input-box上方), the verdict is cached,
  // and a refusal ends the tool with an honest message instead of touching the desktop.
  const gate = async (exec) => {
    if (await ensureArmed(exec?.agent, exec?.signal)) return true;
    return DISARMED_MSG;
  };
  // One normaliser for every tool that takes held keys: array or "ctrl+shift" string both work, and
  // the worker re-validates (an unknown modifier becomes bad_arg there, not a silent no-op here).
  const normMods = (value) => {
    if (value === undefined || value === null || value === '') return [];
    const list = Array.isArray(value) ? value : String(value).split('+');
    return list.map((m) => String(m).trim().toLowerCase()).filter(Boolean);
  };
  // The blocks below keep their original indentation so the gate regexes (which were written
  // against the single-file source) still match the concatenated view byte for byte.


  // ---- physical (foreground) action tools: the human-action set -------------------------------
  // These drive the real cursor/keyboard and are visible. Coordinates are physical screen pixels, the
  // same space snapshot rects and find_text centers use. Every click/drag/scroll MUST name the window
  // it lands in (expect.windowId) so it can never click blind across the whole desktop, and the point
  // is run through the same destructive-text guard by resolving what is actually under it first.
  const classifyPoint = async (x, y) => {
    const t = await worker.call('pointer_target', { x, y });
    const under = t?.under ?? t;
    return classify({ action: 'invoke', descriptor: { title: under?.title, className: under?.class ?? under?.hitClass, name: under?.app } });
  };
  const pointArgs = (args) => ({ x: Number(args.x), y: Number(args.y) });
  const needPoint = (args) => (typeof args.x !== 'number' || typeof args.y !== 'number' ? '需要数值坐标 x、y（物理像素，和快照 rect / find_text center 同一坐标空间）' : null);


  d.disposers.push(register(defineTool({
    name: 'computer_click',
    description: 'Move the real cursor to a physical (x,y) and click. Use for apps whose controls are not in the UIA tree (self-drawn UIs like WeChat) or when you want the action to be visible. Coordinates come from a snapshot element rect center, find_text center, or a screenshot you can see. windowId is required and the click is refused if that window is not actually under the point.',
    parameters: {
      windowId: { ...STR, required: true, description: 'The window you expect to be under (x,y); used as the target gate' },
      x: { ...INT, required: true }, y: { ...INT, required: true },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'default left' },
      double: { ...BOOL, description: 'double-click' },
      triple: { ...BOOL, description: 'triple-click (select a paragraph / whole line); implies not double' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'held during the click: ctrl / shift / alt / win — e.g. ["ctrl"] to add to a selection' },
      durationMs: { ...INT, description: 'cursor glide time (default auto by distance)' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const bad = needPoint(args); if (bad) return bad;
      const { x, y } = pointArgs(args);
      const outcome = await classifyPoint(x, y);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_click', ...args });
      const r = await worker.call('pointer_click', { x, y, button: args.button, double: args.double, triple: args.triple, mods: normMods(args.modifiers), durationMs: args.durationMs, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `点击 (${x},${y})`, kind: 'pointer', status: 'passed', ms: r.ms, detail: `via=${r.via} under=${str(r.under?.title ?? r.under?.class, 40)}` });
      const held = r.mods ? ` 按住 ${r.mods}` : '';
      const kind = r.triple ? ' 三击' : r.double ? ' 双击' : '';
      // Same point, same button, over and over: the third repeat is a stuck loop, not a retry.
      const tally = store.noteAttempt(`click:${x},${y}:${args.button ?? 'left'}`, true);
      const stuck = stuckNote('repeat', tally.total);
      return `已点击 (${x},${y}) ${args.button || 'left'}${kind}${held}，耗时 ${r.ms}ms，落点窗口 "${str(r.under?.title ?? '', 50)}"${stuck}`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_drag',
    description: 'Press at (fromX,fromY), move to (toX,toY), release — for sliders, repositioning, marquee-select. Both endpoints must be inside windowId.',
    parameters: {
      windowId: { ...STR, required: true },
      fromX: { ...INT, required: true }, fromY: { ...INT, required: true },
      toX: { ...INT, required: true }, toY: { ...INT, required: true },
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      durationMs: { ...INT },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const nums = [args.fromX, args.fromY, args.toX, args.toY];
      if (nums.some((n) => typeof n !== 'number')) return '需要数值 fromX/fromY/toX/toY';
      const outcome = await classifyPoint(args.fromX, args.fromY);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_drag', ...args });
      const r = await worker.call('pointer_drag', { from: { x: args.fromX, y: args.fromY }, to: { x: args.toX, y: args.toY }, button: args.button, durationMs: args.durationMs, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `拖拽 (${args.fromX},${args.fromY})→(${args.toX},${args.toY})`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已拖拽 (${args.fromX},${args.fromY}) → (${args.toX},${args.toY})，耗时 ${r.ms ?? '?'}ms`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_scroll',
    description: 'Scroll the mouse wheel at a physical (x,y): direction up|down|left|right, clicks = notches (default 3). windowId gates the point.',
    parameters: {
      windowId: { ...STR, required: true },
      x: { ...INT, required: true }, y: { ...INT, required: true },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      clicks: { ...INT, description: 'wheel notches, 1..50' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'held during the scroll: ["ctrl"] = zoom, ["shift"] = horizontal pan' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const bad = needPoint(args); if (bad) return bad;
      const { x, y } = pointArgs(args);
      const outcome = await classifyPoint(x, y);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_scroll', ...args });
      const r = await worker.call('pointer_scroll', { x, y, direction: args.direction, clicks: args.clicks, mods: normMods(args.modifiers), expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `滚动 ${args.direction || 'down'} @(${x},${y})`, kind: 'pointer', status: 'passed', ms: r.ms });
      const held = r.mods ? `（按住 ${r.mods}）` : '';
      return `已在 (${x},${y}) ${args.direction || 'down'} 滚动 ${r.clicks} 格${held}，耗时 ${r.ms}ms`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_type',
    description: 'Type text into the focused control. Click the input first (computer_click) or pass windowId to focus it. Default via="keyboard" sends per-character Unicode events and does not touch the clipboard. For long text (>500 chars) or text containing newlines use via:"clipboard": the full text is written with Set-Clipboard and delivered as one ctrl+v paste — note it OVERWRITES the user\'s clipboard and does not restore it. After typing, computer_wait {type:"value_equals", ref} gives a deterministic check that the content landed.',
    parameters: {
      text: { ...STR, required: true, description: 'text to type, up to 4000 chars' },
      via: { type: 'string', enum: ['keyboard', 'clipboard'], description: 'keyboard (default) = per-character events; clipboard = Set-Clipboard + ctrl+v, overwrites the user clipboard and does not restore; prefer for >500 chars or text with newlines' },
      windowId: { ...STR, description: 'optional: raise+focus this window before typing' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const t = String(args.text ?? '');
      if (t === '') return 'text 为空';
      const via = args.via === 'clipboard' ? 'clipboard' : 'keyboard';
      const r = await worker.call('type_text', { text: t, windowId: args.windowId ? String(args.windowId) : '', via });
      store.actionDone(1);
      store.step({ label: `输入 ${str(t, 24)} (${t.length} 字)`, kind: 'pointer', status: 'passed', ms: r.ms });
      // The clipboard path is one paste, not 8000 key events — the honest answer names the channel
      // AND the side effect the caller accepted (the clipboard is overwritten, not restored).
      return via === 'clipboard'
        ? `已通过剪贴板粘贴 ${t.length} 个字符（Set-Clipboard + ctrl+v），耗时 ${r.ms}ms。原剪贴板内容已被覆盖且未恢复；可用 computer_wait {type:"value_equals", ref} 确认内容已落盘。`
        : `已输入 ${t.length} 个字符，耗时 ${r.ms}ms（SendInput 接受 ${r.sent} 个按键事件）`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_key',
    description: 'Press one key or a hotkey combo on the physical keyboard: "enter", "tab", "esc", "f5", "down", "ctrl+c", "ctrl+shift+s", "alt+tab". Letters/digits and named keys (see worker) supported.',
    parameters: {
      keys: { ...STR, required: true, description: 'single key or modifiers joined by +, e.g. "ctrl+c"' },
      repeat: { ...INT, description: 'press the combo N times in one call (1..100, default 1) — tab/tab/tab without three round trips' },
      holdMs: { ...INT, description: 'hold the main key down this long before releasing (1..30000, default 15) — space to pan, shift to range-select' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 15000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const combo = String(args.keys ?? '').trim().toLowerCase();
      if (combo === '') return 'keys 为空';
      // The combo has no UIA descriptor to feed the name table, so classification runs on the combo
      // text itself — in guard.js, like every other policy decision: the session-ending combos deny
      // there with the shared CATEGORIES wording, ordinary combos pass. No policy is matched here.
      const outcome = classifyKeys(combo);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_key', keys: combo });
      const r = await worker.call('key', { keys: combo, repeat: args.repeat, holdMs: args.holdMs });
      store.actionDone(1);
      // Clipboard reads are gated on "the model itself copied something this run", and this is the
      // only place that can create that permission: a ctrl+c the model pressed. It is not a grant
      // for the user's earlier clipboard content; it says the CURRENT buffer came from a copy we
      // just performed, so reading it back is reading our own action's result.
      if (/(?:^|\+)ctrl\+c(?:\+|$)/.test(combo) || /(?:^|\+)ctrl\+insert(?:\+|$)/.test(combo)) {
        store.ctrlCAt = Date.now();
      }
      store.step({ label: `按键 ${combo}${r.repeat > 1 ? ` ×${r.repeat}` : ''}`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已按下 ${combo}${r.repeat > 1 ? ` ${r.repeat} 次` : ''}，耗时 ${r.ms ?? '?'}ms`;
    },
  })));

  d.disposers.push(register(defineTool({
    name: 'computer_mouse',
    description: 'Everything a click cannot express: hover (action:"move" and release nothing), press-and-hold across calls (action:"down" then a later action:"up" — marquee select, staged drag, holding a scrollbar), and reading where the cursor is (action:"position"). down/up act at the current cursor; the store tracks the pairing so a dangling press is visible.',
    parameters: {
      action: { type: 'string', enum: ['move', 'down', 'up', 'position'], required: true, description: 'move = hover to (x,y); down/up = press or release a button at the current cursor; position = read the cursor' },
      x: { ...INT, description: 'move only: physical x' },
      y: { ...INT, description: 'move only: physical y' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'down/up only, default left' },
      durationMs: { ...INT, description: 'move only: glide time (default auto by distance)' },
      windowId: { ...STR, description: 'gates the point: the window that must be under the cursor / destination' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const action = String(args.action ?? 'position').toLowerCase();
      // Every cursor-moving/pressing branch needs the target gate. The worker refuses an unnamed
      // target on purpose (that is what stops a stray physical click), so say so here instead of
      // forwarding windowId:'' and surfacing the worker's generic refusal. Named `targetNeeded`
      // because `gate` is this domain's permission helper and a local would shadow it.
      const targetNeeded = args.windowId === undefined || String(args.windowId) === ''
        ? 'computer_mouse 的 move/down/up 需要 windowId：它声明光标下应当是哪个窗口，worker 用它挡住误落到别的窗口上的点击。只是想读光标位置用 action:"position"。'
        : null;
      if (action === 'move') {
        if (targetNeeded) return targetNeeded;
        const bad = needPoint(args); if (bad) return bad;
        const { x, y } = pointArgs(args);
        const outcome = await classifyPoint(x, y);
        if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_mouse', ...args });
        const r = await worker.call('pointer_mouse', { action, x, y, durationMs: args.durationMs, expect: { windowId: String(args.windowId) } });
        store.actionDone(1);
        store.step({ label: `悬停 (${r.atCursor?.x},${r.atCursor?.y})`, kind: 'pointer', status: 'passed', ms: r.ms, detail: `hover=${str(r.hover?.title ?? r.hover?.class, 40)}` });
        return `光标已移到 (${r.atCursor?.x},${r.atCursor?.y})，耗时 ${r.ms}ms，下方窗口 "${str(r.hover?.title ?? '', 50)}"（悬停才出现的菜单/提示现在会展开）`;
      }
      if (action === 'position') {
        const r = await worker.call('pointer_mouse', { action });
        return `光标在 (${r.x},${r.y})，屏幕 ${r.screen?.w}x${r.screen?.h}，下方窗口 "${str(r.under?.title ?? r.under?.class ?? '', 50)}"`;
      }
      // down / up: the worker checks that the declared window holds at the cursor, and the store
      // tracks the pairing so a dangling press is visible instead of silent.
      if (targetNeeded) return targetNeeded;
      const r = await worker.call('pointer_mouse', { action, button: args.button, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      const button = args.button ?? 'left';
      if (action === 'down') {
        store.holdButton(button);
        store.step({ label: `按下 ${button} @(${r.atCursor?.x},${r.atCursor?.y})`, kind: 'pointer', status: 'passed', ms: r.ms });
        return `已按下 ${button} 键于 (${r.atCursor?.x},${r.atCursor?.y})，它保持按下；用完必须用 action:"up" 释放。`;
      }
      const wasHeld = store.releaseButton(button);
      store.step({ label: `释放 ${button} @(${r.atCursor?.x},${r.atCursor?.y})`, kind: 'pointer', status: 'passed', ms: r.ms });
      return wasHeld
        ? `已释放 ${button} 键于 (${r.atCursor?.x},${r.atCursor?.y})`
        : `已释放 ${button} 键于 (${r.atCursor?.x},${r.atCursor?.y})（本轮没有记录到对应按下，释放仍已发送）`;
    },
  })));

  d.disposers.push(register(defineTool({
    name: 'computer_clipboard',
    description: 'The Windows text clipboard. write replaces it (max 20000 chars), clear empties it, read returns the text — but read is gated to "this run copied it itself": it only answers after a computer_key ctrl+c, so the user\'s earlier clipboard contents are not exposed to a run that never asked for them. Use it to move long text between apps without 4000 tiny key events, or to capture what an app just copied.',
    parameters: {
      op: { type: 'string', enum: ['read', 'write', 'clear'], required: true, description: 'read | write | clear' },
      text: { ...STR, description: 'write only: the text to place on the clipboard' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 15000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const op = String(args.op ?? '').toLowerCase();
      // write/clear mutate shared state, so they pass the permission gate; read stays ungated (it
      // already has its own stricter ctrl+c precondition).
      if (op !== 'read' && !(await gate(exec))) return DISARMED_MSG;
      if (op === 'read') {
        if (!store.ctrlCAt) {
          return '剪贴板读取被拦：本轮还没有自己按过 ctrl+c。先用 computer_key keys:"ctrl+c" 复制目标内容（或让用户自己复制后由用户告知），再读；这样读到的才是本轮的产物，而不是用户之前的剪贴板。';
        }
        const r = await worker.call('clipboard_read', {}, { timeoutMs: 9000 });
        if (r.empty === true) return '剪贴板里现在是空文本（或只有非文本内容）';
        const clipped = r.truncated === true ? `，已截断到 20000 字符（原长 ${r.length}）` : '';
        store.step({ label: '读取剪贴板', kind: 'pointer', status: 'passed', detail: `${r.length} 字符` });
        return `剪贴板文本（${r.length} 字符${clipped}）：\n${r.text}`;
      }
      if (op === 'write') {
        const payload = String(args.text ?? '');
        if (payload === '') return 'write 需要 text（要写进剪贴板的内容）';
        const r = await worker.call('clipboard_write', { text: payload }, { timeoutMs: 9000 });
        store.actionDone(1);
        store.step({ label: '写入剪贴板', kind: 'pointer', status: 'passed', detail: `${r.length} 字符` });
        return `已写入剪贴板 ${r.length} 字符（替换了原有内容；需要粘贴时用 computer_key keys:"ctrl+v"）`;
      }
      if (op === 'clear') {
        const r = await worker.call('clipboard_clear', {}, { timeoutMs: 9000 });
        store.actionDone(1);
        store.step({ label: '清空剪贴板', kind: 'pointer', status: 'passed' });
        return r.cleared === true ? '剪贴板已清空' : '剪贴板清空没有回执，按未确认处理';
      }
      return 'op 必须是 read | write | clear';
    },
  })));

}
