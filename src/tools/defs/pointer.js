import { classifyKeys } from '../../guard.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { STR, INT, BOOL, text, str, aborted } from '../runtime.js';

/**
 * Tools of the pointer domain. Every one takes the shared `d` bundle built by registerTools: the
 * register wrapper (idle touch + dispose tracking), the worker, the store and the run's finish
 * hook. Policy is never decided here — `d.refuse` renders what guard.js already judged.
 */
export function registerPointer(d) {
  const { worker, store, register, refuse, touch } = d;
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
      durationMs: { ...INT, description: 'cursor glide time (default auto by distance)' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const bad = needPoint(args); if (bad) return bad;
      const { x, y } = pointArgs(args);
      const outcome = await classifyPoint(x, y);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_click', ...args });
      const r = await worker.call('pointer_click', { x, y, button: args.button, double: args.double, durationMs: args.durationMs, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `点击 (${x},${y})`, kind: 'pointer', status: 'passed', ms: r.ms, detail: `via=${r.via} under=${str(r.under?.title ?? r.under?.class, 40)}` });
      return `已点击 (${x},${y}) ${args.button || 'left'}${args.double ? ' 双击' : ''}，耗时 ${r.ms}ms，落点窗口 "${str(r.under?.title ?? '', 50)}"`;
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
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const bad = needPoint(args); if (bad) return bad;
      const { x, y } = pointArgs(args);
      const outcome = await classifyPoint(x, y);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_scroll', ...args });
      const r = await worker.call('pointer_scroll', { x, y, direction: args.direction, clicks: args.clicks, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `滚动 ${args.direction || 'down'} @(${x},${y})`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已在 (${x},${y}) ${args.direction || 'down'} 滚动 ${r.clicks} 格，耗时 ${r.ms}ms`;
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
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 15000,
    async execute(args, exec) {
      await aborted(exec.signal);
      const combo = String(args.keys ?? '').trim().toLowerCase();
      if (combo === '') return 'keys 为空';
      // The combo has no UIA descriptor to feed the name table, so classification runs on the combo
      // text itself — in guard.js, like every other policy decision: the session-ending combos deny
      // there with the shared CATEGORIES wording, ordinary combos pass. No policy is matched here.
      const outcome = classifyKeys(combo);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_key', keys: combo });
      const r = await worker.call('key', { keys: combo });
      store.actionDone(1);
      store.step({ label: `按键 ${combo}`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已按下 ${combo}，耗时 ${r.ms ?? '?'}ms`;
    },
  })));

}
