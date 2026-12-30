import { parallelInput, programInputTool } from '../parallel-input.js';
import { lookupScopeRegistration } from '../host/preset-adapter.js';
import { currentGainBinding } from '../host/preset-adapter.js';
/**
 * `computer_mouse`: the single gain-layer tool for mult-pointer virtual mice.
 *
 * One `defineTool` with ordinary pointer operations and an explicit bounded parallel action. The tool only
 * delegates gestures to PointerHub and text batches to the authorized embedded provider.
 *
 * When `deps.pointers` is missing (old verify mocks / older wiring) registration is a no-op so
 * the rest of the tool surface keeps working unchanged.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { INT, STR, text } from './shared.js';
import { describeDesktopNext, effectStatusForDispatch } from '../dispatch-classification.js';

const NUM = { type: 'number' };
const BOOL = { type: 'boolean' };

const MOUSE_ACTIONS = ['create', 'list', 'move', 'click', 'drag', 'scroll', 'close', 'parallel', 'parallelInput'];
const SCREEN_POINT_SCHEMA = {
  type:'object', additionalProperties:false, description:'Bound global physical point with current window frame.',
  properties:{
    x:{...INT,required:true}, y:{...INT,required:true},
    windowBounds:{type:'object',required:true,additionalProperties:false,properties:{
      x:{...INT,required:true},y:{...INT,required:true},width:{...INT,required:true},height:{...INT,required:true}
    }}
  }
};
const PARALLEL_STEP = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['move', 'click', 'drag', 'scroll'], required: true },
    pointerId: { ...STR, required: true },
    appHandle: STR, windowId: STR,
    x: NUM, y: NUM, fromX: NUM, fromY: NUM, toX: NUM, toY: NUM,
    screenPoint: SCREEN_POINT_SCHEMA,
    button: { type: 'string', enum: ['left', 'right', 'middle'] },
    clickCount: INT, holdMs: INT, hoverMs: INT, durationMs: INT, deltaLinesX: INT, deltaLinesY: INT,
    modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift'] } },
  },
};

/** Pure, testable formatter for `PointerHub.perform()` results. */
export function formatMouseResult(action, result, grouped = false) {
  const act = String(action ?? '').trim().toLowerCase() || 'unknown';
  const r = result && typeof result === 'object' ? result : {};
  if (r.ok !== true) {
    const code = String(r.code || 'INTERNAL_ERROR');
    const message = String(r.error || '鼠标操作失败（没有返回错误说明）。');
    const next = describeDesktopNext({effectStatus:effectStatusForDispatch(r.outcome)});
    if (act === 'drag' && r.partial === true) {
      return `[${code}] ${message} 拖拽已部分执行（${r.messages ?? 0} 条消息；阶段 ${r.dragStage ?? '未知'}，原因 ${r.finishReason ?? '未知'}，抬键${r.releasePosted === true ? '已投递' : '未确认'}）${r.outcome === 'unknown' ? '，整体结果未知' : ''}。${next}`;
    }
    if (r.outcome === 'unknown') return `[${code}] ${message} 整体结果未知。${next}`;
    if (r.outcome === 'partial') return `[${code}] ${message} 已部分执行。${next}`;
    if (r.outcome === 'not-dispatched') return `[${code}] ${message} 已确认未派发。${next}`;
    return `[${code}] ${message}`;
  }

  if (act === 'parallel') {
    const items = Array.isArray(r.results) ? r.results : [];
    const posted = items.filter((item) => item.ok && item.posted === true).length;
    return [
      '多窗口并行结果：' + posted + '/' + items.length + ' 路确认消息已投递，不代表控件已响应。逐路结果如下。',
      ...items.map((item, index) => '#' + (index + 1) + ' ' + formatMouseResult(item.action, item, true)),
    ].join('\n');
  }

  if (act === 'list') {
    const pointers = Array.isArray(r.pointers) ? r.pointers : [];
    if (pointers.length === 0) {
      return '当前会话没有虚拟鼠标。请先 action:"create"（需要 cua getApp 的 appHandle 与同一会话观察过的 windowId）创建。';
    }
    const lines = [`当前会话的虚拟鼠标（${pointers.length} 个）：`];
    for (const p of pointers) {
      const pos = p?.position ?? {};
      lines.push(
        `- pointerId=${String(p?.pointerId ?? '')} colorName=${String(p?.colorName ?? '')} colorIndex=${String(p?.colorIndex ?? '')} `
        + `windowId=${String(p?.windowId ?? '')} appName=${String(p?.appName ?? '')} state=${String(p?.state ?? '')} `
        + `position=(${Number(pos.x) || 0},${Number(pos.y) || 0})`
        + (p?.queueDepth ? ` queueDepth=${Number(p.queueDepth) || 0}` : ''),
      );
    }
    lines.push('提示：同一窗口不要同时混用官方 cua 写操作与 computer_mouse；用完请 action:"close"。');
    return lines.join('\n');
  }

  const pointer = r.pointer && typeof r.pointer === 'object' ? r.pointer : {};
  const pointerId = String(pointer.pointerId ?? '');
  const colorName = String(pointer.colorName ?? '');
  const windowId = String(pointer.windowId ?? '');

  if (act === 'create') {
    return [
      `已创建虚拟鼠标：pointerId=${pointerId}，colorName=${colorName}，colorIndex=${String(pointer.colorIndex ?? '')}，windowId=${windowId}，appName=${String(pointer.appName ?? '')}。`,
      '坐标 = 顶层窗口矩形内的物理像素（GetWindowRect 原点，包含不可见边框；不可直接套用可见截图像素）。接下来用该 pointerId 调用 action:"move"|"click"|"drag"|"scroll"；不需要时 action:"close"。',
    ].join('\n');
  }

  if (act === 'close') {
    return `已关闭虚拟鼠标：pointerId=${pointerId}，colorName=${colorName}，windowId=${windowId}。${r.warning ? `注意：${String(r.warning)}` : ''}`;
  }

  const position = r.position && typeof r.position === 'object' ? r.position : (pointer.position ?? {});
  const lines = [
    `computer_mouse ${act} 已提交：pointerId=${pointerId}，colorName=${colorName}，windowId=${windowId}，position=(${Number(position.x) || 0},${Number(position.y) || 0})，posted=${r.posted === true}，messages=${Number(r.messages) || 0}${r.hoverPosted === true ? '，hoverPosted=true' : ''}。`,
    'posted=true 只表示已投递，不代表控件已响应。'+
      describeDesktopNext({effectStatus:effectStatusForDispatch(r.posted===true?'dispatched':'unknown')}),
  ];
  return lines.join('\n');
}

const MOUSE_DESCRIPTION = 'parallelInput fills 2-4 authorized windows (apps in parallel, same app in order). Give exact writable value control IDs and labels. Fills blanks by default and accepts multiline. replace:true rewrites or clears (text:""). Exact readback, no replay. Use create for mouse gestures. PostMessage uses raw window-local physical pixels. click, move or scroll accepts same-window global screenPoint. Background delivery does not move the system cursor or request foreground focus (even when pointerMode is foreground). Verify actual result. MULTI_POINTER_DISABLED when off.';

/**
 * Register `computer_mouse` on `ctx`; returns its disposers. Returns `[]` when no pointer hub
 * was wired (legacy mocks), never touching `ctx.tools`.
 */
export function resolveInputTool(ctx,execution) {
  for (const name of ['cua','cua_run_code']) {
    const tool=lookupScopeRegistration(ctx,name,execution.agent);
    if (tool && currentGainBinding(ctx,name,execution.agent,tool,execution))
      return name==='cua' ? tool : programInputTool(tool,execution.agent);
  }
  return null;
}

export function registerPointerTools(ctx, deps = {}, register = (tool) => ctx.tools.register(tool)) {
  const pointers = deps?.pointers;
  if (!pointers || typeof pointers.perform !== 'function') return [];
  const disposers = [];
  disposers.push(register(defineTool({
    name: 'computer_mouse',
    description: MOUSE_DESCRIPTION,
    parameters: {
      action: { type: 'string', enum: MOUSE_ACTIONS, required: true, description: 'Pointer operation.' },
      inputs: { type:'array', description:'parallelInput only. name is the exact UIA control label.', items:{
        type:'object', additionalProperties:false, properties:Object.fromEntries([
          ...['appHandle','windowId','elementId','name','text'].map(k=>[k,{...STR,required:true}]),
          ['replace',{...BOOL,description:'Explicitly replace non-empty text.'}],
        ]) } },
      actions: { type: 'array', items: PARALLEL_STEP, description: '2..4 distinct owned windows; cross-window switch required.' },
      appHandle: { ...STR, description: 'create, bound scroll or screenPoint: same-agent app handle.' },
      windowId: { ...STR, description: 'create, bound scroll or screenPoint: observed top-level HWND.' },
      pointerId: { ...STR, description: 'Session-owned pointer from create.' },
      x: { ...NUM, description: 'move/click/scroll x (physical px).' },
      y: { ...NUM, description: 'move/click/scroll y (physical px).' },
      screenPoint: { ...SCREEN_POINT_SCHEMA, description:'click, move or scroll with the exact bound appHandle/windowId. Global physical point with current window frame. Pass revealListItem.screenPoint unchanged when available. Omit x/y.' },
      fromX: { ...NUM, description: 'drag start x.' },
      fromY: { ...NUM, description: 'drag start y.' },
      toX: { ...NUM, description: 'drag end x.' },
      toY: { ...NUM, description: 'drag end y.' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'click/drag: mouse button (default left)' },
      clickCount: { ...INT, description: 'click only: 1 (default) or 2 (double click)' },
      holdMs: { ...INT, description: 'click only: how long the button is held, 0..5000 ms (default 40)' },
      hoverMs: { ...INT, description: 'move only. Stay 1–5000 ms before posting hover. Try 400 and verify the popup.' },
      durationMs: { ...INT, description: 'drag only: gesture duration, 60..5000 ms (default 300)' },
      deltaLinesX: { ...INT, description: 'scroll: horizontal lines, -10..10 (+ reveals left).' },
      deltaLinesY: { ...INT, description: 'scroll: vertical lines, -10..10 (+ reveals above).' },
      modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift'] }, description: 'click/drag/scroll: ctrl/shift flags.' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 30000,
    async execute(args, execution) {
      if(args?.action==='parallelInput'){
        if(Object.keys(args).some(k=>k!=='action' && k!=='inputs')) return '[INVALID_ARGUMENT] parallelInput requires only inputs.';
        const resolve=()=>resolveInputTool(ctx,execution);
        return JSON.stringify(await parallelInput(args.inputs,execution,{store:deps.store,pointers,resolve}));
      }
      if(args?.inputs!==undefined) return '[INVALID_ARGUMENT] inputs requires parallelInput.';
      const r = await pointers.perform(args?.action, args ?? {}, execution);
      if (args?.action === 'scroll' && (args.appHandle !== undefined || args.windowId !== undefined) ||
          (args?.action === 'click' || args?.action === 'move') && args.screenPoint!==undefined) {
        const effectStatus = effectStatusForDispatch(r?.outcome);
        const dispatched = r?.ok === true && r.posted === true && effectStatus === 'dispatched_unverified';
        const pointer = dispatched ? r.pointer : args;
        return JSON.stringify({ pointerId: pointer?.pointerId, appHandle: pointer?.appHandle, windowId: pointer?.windowId,
          dispatched, effectStatus, ...(r?.hoverPosted === true && { hoverPosted: true }), ...(r?.code ? { code: r.code } : {}),
          ...(r?.ok !== true && typeof r?.outcome === 'string' && { outcome: r.outcome }),
          ...(r?.partial === true && { partial: true }),
          ...(r?.ok !== true && Number.isFinite(Number(r?.messages)) && Number(r.messages) > 0 && { messages: Number(r.messages) }),
          ...(r?.ok !== true && typeof r?.releasePosted === 'boolean' && { releasePosted: r.releasePosted }),
          ...(typeof r?.error === 'string' && r.error !== '' && { error: r.error }) });
      }
      return formatMouseResult(args?.action, r);
    },
  })));
  return disposers;
}

export { MOUSE_ACTIONS };
