import { classify, classifyKeys } from '../../guard.js';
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
  // Keep this indentation: scripts/verify.mjs matches the concatenated source assembled by
  // scripts/lib/sources.mjs, so changing the block shape can break a gate anchor.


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
  // A ref is a better pointer target than arithmetic: the centre comes from the element's own rect,
  // read fresh through the worker's describe (Resolve-Ref re-binds and refuses a stale ref), so a
  // row that moved or a list that scrolled cannot turn into a click at the old coordinates. x/y
  // stays for surfaces with no element at all (canvas, OCR hit).
  const refPoint = async (ref) => {
    const d = await worker.call('describe', { ref: String(ref) });
    const r = d?.rect;
    if (!r || !(r.w > 0) || !(r.h > 0)) return null;
    return { x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2), controlType: d.controlType, name: d.name };
  };
  const resolvePoint = async (args) => {
    if (args.ref !== undefined && String(args.ref) !== '') {
      const p = await refPoint(args.ref);
      if (p === null) return { error: `ref ${args.ref} 没有可点的矩形（元素已不可见或没有布局框）：改用 x,y，或重新 computer_snapshot 后再操作` };
      return p;
    }
    if (typeof args.x !== 'number' || typeof args.y !== 'number') {
      return { error: '需要 ref（推荐，中心由元素 rect 现算）或数值坐标 x、y（物理像素，和快照 rect / find_text center 同一坐标空间）' };
    }
    return pointArgs(args);
  };


  d.disposers.push(register(defineTool({
    name: 'computer_click',
    description: 'Click a target. With a ref and a plain left single click, the DEFAULT is a UIA background action (Invoke / Toggle / Select / Expand): no cursor move, no window raise, no focus theft. Pass background:false when you explicitly need a real physical click, or use x,y for surfaces with no element (canvas, OCR hit, screenshot). Right/double/triple clicks and modifiers always take the physical path. windowId is required and the physical path is refused if that window is not actually under the point.',
    parameters: {
      windowId: { ...STR, required: true, description: 'The window you expect to be under the point; used as the target gate' },
      ref: { ...STR, description: 'Element ref from the newest snapshot of this window — alternative to x,y; the (x,y) is derived from its current rect' },
      x: { ...INT, description: 'physical x (omit when passing ref)' }, y: { ...INT, description: 'physical y (omit when passing ref)' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'default left' },
      double: { ...BOOL, description: 'double-click' },
      triple: { ...BOOL, description: 'triple-click (select a paragraph / whole line); implies not double' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'held during the click: ctrl / shift / alt / win — e.g. ["ctrl"] to add to a selection' },
      durationMs: { ...INT, description: 'cursor glide time (default auto by distance)' },
      background: { ...BOOL, description: 'with ref + left single click: true (default) uses a UIA pattern and never touches the cursor; false forces the physical pointer path' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const plain = !args.double && !args.triple && (args.button ?? 'left') === 'left' && normMods(args.modifiers).length === 0;
      if (args.ref && plain && args.background !== false) {
        const desc = await worker.call('describe', { ref: String(args.ref) });
        if (!desc || String(desc.windowId ?? '') !== String(args.windowId)) {
          return `ref ${args.ref} 不属于窗口 ${args.windowId}（当前 ${desc?.windowId ?? '未知'}）：重新快照后再操作`;
        }
        const pats = Array.isArray(desc.availablePatterns) ? desc.availablePatterns : [];
        const pair = [['Invoke', 'invoke'], ['Toggle', 'toggle'], ['SelectionItem', 'select'], ['ExpandCollapse', 'expand']].find(([p]) => pats.includes(p));
        if (pair) {
          const [pat, action] = pair;
          const outcome = classify({ action, descriptor: desc });
          if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_click', ...args });
          const r = await worker.call('act', { ref: String(args.ref), action, noScrollIntoView: true });
          store.actionDone(1);
          store.step({ label: `后台${action} ${args.ref}`, kind: 'uia', status: 'passed', ms: r.ms, detail: `${pat} on ${str(desc.controlType, 24)}` });
          return `已在后台 ${action}${args.ref}${desc.name ? `「${str(desc.name, 30)}」` : ''}（${pat}），未移动鼠标、未抢焦点、未改剪贴板。`;
        }
        return `ref ${args.ref} 没有可后台点击的 Invoke / Toggle / SelectionItem / ExpandCollapse 模式；未移动鼠标。需要物理点击时显式传 background:false，或改用 computer_act 的 focus/set_value。`;
      }
      const p = await resolvePoint(args);
      if (p.error) return p.error;
      const { x, y } = p;
      const outcome = await classifyPoint(x, y);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_click', ...args });
      const r = await worker.call('pointer_click', { x, y, button: args.button, double: args.double, triple: args.triple, mods: normMods(args.modifiers), durationMs: args.durationMs, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `点击 ${args.ref ? args.ref : ''}(${x},${y})`, kind: 'pointer', status: 'passed', ms: r.ms, detail: `via=${r.via} under=${str(r.under?.title ?? r.under?.class, 40)}` });
      const held = r.mods ? ` 按住 ${r.mods}` : '';
      const kind = r.triple ? ' 三击' : r.double ? ' 双击' : '';
      const on = args.ref ? ` ${args.ref}${p.name ? `「${str(p.name, 30)}」` : ''}` : '';
      // Same point, same button, over and over: the third repeat is a stuck loop, not a retry.
      const tally = store.noteAttempt(`click:${x},${y}:${args.button ?? 'left'}`, true);
      const stuck = stuckNote('repeat', tally.total);
      return `已点击${on} (${x},${y}) ${args.button || 'left'}${kind}${held}，耗时 ${r.ms}ms，落点窗口 "${str(r.under?.title ?? '', 50)}"${stuck}`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_drag',
    description: 'Press at a start point, move to an end point, release — for sliders, repositioning, marquee-select. Either point can be a ref (centre derived from its current rect) or explicit physical coordinates; both must be inside windowId.',
    parameters: {
      windowId: { ...STR, required: true },
      ref: { ...STR, description: 'ref to press at (alternative to fromX/fromY)' },
      fromX: { ...INT, description: 'physical start x (omit when passing ref)' }, fromY: { ...INT, description: 'physical start y (omit when passing ref)' },
      toRef: { ...STR, description: 'ref to release at (alternative to toX/toY)' },
      toX: { ...INT, description: 'physical end x (omit when passing toRef)' }, toY: { ...INT, description: 'physical end y (omit when passing toRef)' },
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      durationMs: { ...INT },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 30000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const from = await resolvePoint({ ref: args.ref, x: args.fromX, y: args.fromY });
      if (from.error) return `起点：${from.error}`;
      const to = await resolvePoint({ ref: args.toRef, x: args.toX, y: args.toY });
      if (to.error) return `终点：${to.error}`;
      const outcome = await classifyPoint(from.x, from.y);
      if (outcome.verdict === 'deny') return refuse(outcome, { tool: 'computer_drag', ...args });
      const r = await worker.call('pointer_drag', { from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y }, button: args.button, durationMs: args.durationMs, expect: { windowId: String(args.windowId) } });
      store.actionDone(1);
      store.step({ label: `拖拽 (${from.x},${from.y})→(${to.x},${to.y})`, kind: 'pointer', status: 'passed', ms: r.ms });
      return `已拖拽 (${from.x},${from.y}) → (${to.x},${to.y})，耗时 ${r.ms ?? '?'}ms`;
    },
  })));


  d.disposers.push(register(defineTool({
    name: 'computer_scroll',
    description: 'Scroll the mouse wheel at a point: direction up|down|left|right, clicks = notches (default 3). The point is either a ref (its rect centre) or physical (x,y); windowId gates it.',
    parameters: {
      windowId: { ...STR, required: true },
      ref: { ...STR, description: 'ref whose centre to scroll over (alternative to x,y)' },
      x: { ...INT, description: 'physical x (omit when passing ref)' }, y: { ...INT, description: 'physical y (omit when passing ref)' },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      clicks: { ...INT, description: 'wheel notches, 1..50' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'held during the scroll: ["ctrl"] = zoom, ["shift"] = horizontal pan' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const p = await resolvePoint(args);
      if (p.error) return p.error;
      const { x, y } = p;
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
    description: 'Type text into one control. Preferred: pass ref from the newest snapshot — the worker writes through UI Automation ValuePattern in the background, never raising the window, moving the pointer or touching the clipboard. Without ref, the legacy path targets the already-focused control (or raises windowId) with per-character SendInput; use that only when the control has no ValuePattern. For long text (>500 chars) or text with newlines without ref, via:"clipboard" writes one Set-Clipboard + ctrl+v paste — note it OVERWRITES the user\'s clipboard and does not restore it. After typing, computer_wait {type:"value_equals", ref} gives a deterministic check that the content landed.',
    parameters: {
      text: { ...STR, required: true, description: 'text to type, up to 4000 chars' },
      ref: { ...STR, description: 'Element ref from the newest snapshot: background ValuePattern.SetValue, no focus/mouse/clipboard side effects. Preferred.' },
      via: { type: 'string', enum: ['keyboard', 'clipboard'], description: 'legacy path only (no ref): keyboard (default) = per-character events; clipboard = Set-Clipboard + ctrl+v, overwrites the user clipboard and does not restore; prefer for >500 chars or text with newlines' },
      windowId: { ...STR, description: 'legacy path only (no ref): raise+focus this window before typing. Omit to use the current focus.' },
    },
    output: { schema: STR, render: (_a, v) => text(v) },
    timeoutMs: 20000,
    async execute(args, exec) {
      await aborted(exec.signal);
      if (!(await gate(exec))) return DISARMED_MSG;
      const t = String(args.text ?? '');
      if (t === '') return 'text 为空';
      const via = args.via === 'clipboard' ? 'clipboard' : 'keyboard';
      const r = await worker.call('type_text', { text: t, ref: args.ref ? String(args.ref) : '', windowId: args.windowId ? String(args.windowId) : '', via });
      store.actionDone(1);
      store.step({ label: `输入 ${str(t, 24)} (${t.length} 字)`, kind: 'pointer', status: 'passed', ms: r.ms });
      if (r.via === 'uia') {
        return `已通过 UIA ValuePattern 后台写入 ${t.length} 个字符，耗时 ${r.ms}ms；未移动鼠标、未抢焦点、未改剪贴板。可用 computer_wait {type:"value_equals", ref:"${args.ref}"} 校验。`;
      }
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
      action: { type: 'string', enum: ['move', 'down', 'up', 'position'], required: true, description: 'move = hover to a ref or (x,y); down/up = press or release a button at the current cursor; position = read the cursor' },
      ref: { ...STR, description: 'move only: hover this element (its rect centre) instead of x,y' },
      x: { ...INT, description: 'move only: physical x (omit when passing ref)' },
      y: { ...INT, description: 'move only: physical y (omit when passing ref)' },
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
        const p = await resolvePoint(args);
        if (p.error) return p.error;
        const { x, y } = p;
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
