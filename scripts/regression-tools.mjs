import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadToolsSource } from './lib/load-tools-source.mjs';

// Exercise production tool definitions with a fake host and fake worker: no desktop input.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const registerTools = await loadToolsSource('registerTools');
const dataDir = join(root, '.test-output', 'tools');
await fs.mkdir(dataDir, { recursive: true });
function fixture(call, activity, { armed = true, authorizeManual } = {}) {
  const tools = new Map();
  const store = { running: false, windows: [], pointerMode: 'background', counters: { refused: 0 }, heldButtons: new Set(), attempts: new Map(), ctrlCAt: 0, block() { return { id: 1 }; }, line() {}, step() {}, actionDone() {}, setWindows(w) { this.windows = w; }, holdButton(b) { this.heldButtons.add(b); }, releaseButton(b) { return this.heldButtons.delete(b); }, noteAttempt(sig, ok) { const cur = this.attempts.get(sig) ?? { total: 0, misses: 0 }; cur.total += 1; cur.misses = ok ? 0 : cur.misses + 1; this.attempts.set(sig, cur); return cur; }, clearAttempts() { this.attempts.clear(); }, setTree(nodes) { this.tree = { nodes }; }, setTarget(target) { this.target = target; } };
  const dispose = registerTools({ tools: { register(def) { tools.set(def.name, def); return () => {}; } } }, {
    worker: { call, epoch: 1 },
    store,
    dataDir,
    owned: new Map(),
    // The session permission gate is a callback in production (ctx.userQuestions behind it); the
    // fixtures default to an armed session so tool bodies stay the thing under test.
    ensureArmed: async () => armed,
    ...(authorizeManual === undefined ? {} : { authorizeManual }),
    ...(activity === undefined ? {} : { activity }),
  });
  return { tools, store, dispose, execute: (name, args) => tools.get(name).execute(args, { signal: new AbortController().signal }) };
}
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`PASS ${name}`); }
await test('failed prepare never commits or classifies as success', async () => {
  const calls = [];
  const f = fixture(async (cmd) => { calls.push(cmd); return { allResolved: false, descriptors: [{ index: 0, code: 'descriptor_unresolved', error: 'missing' }] }; });
  try { const result = await f.execute('computer_run', { windowId: 'w1', goal: 'preflight', steps: [{ by: { name: 'missing' }, action: 'invoke' }] }); assert.match(result, /performedCount=0/); assert.match(result, /descriptor_unresolved/); assert.deepEqual(calls, ['prepare_batch']); } finally { f.dispose(); }
});
await test('replay stops on failed preflight', async () => {
  const recipes = join(dataDir, 'recipes'); await fs.mkdir(recipes, { recursive: true });
  await fs.writeFile(join(recipes, 'preflight.json'), JSON.stringify({ goal: 'preflight', window: { windowId: 'w1' }, steps: [{ by: { name: 'missing' }, action: 'invoke' }] }));
  const calls = [];
  const f = fixture(async (cmd) => { calls.push(cmd); return { allResolved: false, descriptors: [{ index: 0, code: 'descriptor_unresolved', error: 'missing' }] }; });
  try { assert.match(await f.execute('computer_replay', { name: 'preflight' }), /performedCount=0/); assert.deepEqual(calls, ['prepare_batch']); } finally { f.dispose(); }
});
await test('OCR failure preserves current UIA refs and panel tree', async () => {
  const f = fixture(async (cmd) => { if (cmd === 'snapshot') return { nodes: [{ ref: 'e9', controlType: 'Button', name: 'Submit', patterns: ['Invoke'] }], revision: 9, partialReason: ['provider unavailable'] }; throw Object.assign(new Error('no OCR engine'), { code: 'ocr_unavailable' }); });
  try { const result = await f.execute('computer_parse', { windowId: 'w1' }); assert.match(result, /ocr_unavailable/); assert.match(result, /e9 Button/); assert.match(result, /provider unavailable/); assert.equal(f.store.tree.nodes[0].ref, 'e9'); } finally { f.dispose(); }
});
await test('recipe retains substring, duplicate index and proximity selector', async () => {
  const by = { controlType: 'Button', name: 'stable', nameExact: false, nth: 2, nearPoint: { x: 40, y: 70 } };
  const f = fixture(async (cmd) => cmd === 'prepare_batch' ? { allResolved: true, revision: 2, descriptors: [{ name: 'truncated display', controlType: 'Button', ownerWindow: { windowId: 'w1' } }] } : { stoppedAt: null, performedCount: 1, results: [{ index: 0, action: 'invoke', status: 'passed', performed: true }] });
  try { const result = await f.execute('computer_run', { windowId: 'w1', goal: 'selector-regression', steps: [{ by, action: 'invoke' }] }); const name = result.match(/已存配方：([^（\n]+)/)[1]; const recipe = JSON.parse(await fs.readFile(join(dataDir, 'recipes', name + '.json'), 'utf8')); assert.deepEqual(recipe.steps[0].by, by); } finally { f.dispose(); }
});
await test('verification failure reports delivered action without object-string noise', async () => {
  // Name is deliberately neutral: "Submit" would (correctly) stop at the confirm gate now.
  const f = fixture(async (cmd) => cmd === 'prepare_batch' ? { allResolved: true, revision: 1, descriptors: [{ name: 'Run', controlType: 'Button' }] } : { stoppedAt: 0, performedCount: 1, results: [{ index: 0, action: 'invoke', performed: true, status: 'verify_failed', verify: { type: 'element_appears', matched: false } }] });
  try { const result = await f.execute('computer_run', { windowId: 'w1', goal: 'verify', steps: [{ by: { name: 'Submit' }, action: 'invoke' }] }); assert.match(result, /performedCount=1/); assert.match(result, /勿直接重试/); assert.match(result, /未命中\(element_appears\)/); assert.doesNotMatch(result, /\[object Object\]/); } finally { f.dispose(); }
});
await test('computer_snapshot depth is an optional integer forwarded as maxDepth', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => { calls.push({ cmd, body }); return { nodes: [], revision: 1 }; });
  try {
    const def = f.tools.get('computer_snapshot');
    assert.ok(def, 'computer_snapshot is not registered');
    // DSL shape: depth stays optional (omitted = worker default maxDepth 30) and integer-typed.
    const depth = def.parameters.depth;
    assert.ok(depth, 'depth parameter missing from the computer_snapshot schema');
    assert.equal(depth.type, 'integer');
    assert.notEqual(depth.required, true);
    // Behaviour: an omitted depth must not smuggle a maxDepth into the worker call (the worker
    // keeps its own default), while a given depth is forwarded verbatim.
    await f.execute('computer_snapshot', { windowId: 'w1' });
    assert.equal(calls.at(-1).body.maxDepth, undefined, 'omitted depth must not reach the worker as a maxDepth key');
    await f.execute('computer_snapshot', { windowId: 'w1', depth: 5 });
    assert.equal(calls.at(-1).body.maxDepth, 5);
  } finally { f.dispose(); }
});
await test('computer_done declares done/blocked/failed endings distinctly', async () => {
  const steps = [];
  const f = fixture(async () => ({}));
  f.store.step = (s) => steps.push(s);
  try {
    const done = await f.execute('computer_done', { summary: '打开记事本并输入内容' });
    assert.match(done, /已完成并收起御屏指示层/);
    assert.doesNotMatch(done, /受阻未完成|失败放弃/);
    const blocked = await f.execute('computer_done', { outcome: 'blocked', reason: '通道权限不足，无法点击目标' });
    assert.match(blocked, /受阻未完成/);
    assert.match(blocked, /原因：通道权限不足，无法点击目标/);
    assert.doesNotMatch(blocked, /已完成/, 'a blocked ending must not render as 已完成');
    const failed = await f.execute('computer_done', { outcome: 'failed', reason: '目标窗口持续失焦' });
    assert.match(failed, /失败放弃/);
    assert.doesNotMatch(failed, /已完成/, 'a failed ending must not render as 已完成');
    // The step records carry the three statuses verbatim (the panel colours blocked/failed as
    // bad); only the done ending counts as passed.
    assert.deepEqual(steps.map((s) => s.status), ['passed', 'blocked', 'failed']);
    assert.deepEqual(steps.map((s) => s.label), ['任务完成，收起指示层', '受阻未完成，收起指示层', '失败放弃，收起指示层']);
    // An unknown/omitted outcome falls back to done.
    const fallback = await f.execute('computer_done', {});
    assert.match(fallback, /已完成并收起御屏指示层/);
  } finally { f.dispose(); }
});
await test('lazy batches resolve and deliver one step at a time', async () => {
  const calls = [];
  const f = fixture(async (cmd) => {
    calls.push(cmd);
    if (cmd === 'prepare_batch') return { allResolved: true, revision: 7, descriptors: [{ index: 0, name: '确定', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 1, y: 1, w: 10, h: 10 } }] };
    if (cmd === 'commit_batch') return { results: [{ index: 0, status: 'passed', performed: true, action: 'invoke', ms: 2 }], performedCount: 1 };
    return {};
  });
  try {
    const res = await f.execute('computer_run', { windowId: 'w1', goal: '两级菜单', lazy: true, saveRecipe: false, steps: [{ by: { name: '文件' }, action: 'invoke' }, { by: { name: '新建' }, action: 'invoke' }] });
    assert.deepEqual(calls, ['prepare_batch', 'commit_batch', 'prepare_batch', 'commit_batch'], 'lazy mode must not pre-resolve the whole batch');
    assert.match(res, /逐段模式/);
    assert.match(res, /performedCount=2/);
    assert.doesNotMatch(res, /逐段执行在第/);
  } finally { f.dispose(); }
});

await test('repeating the same failing action is called out instead of invited', async () => {
  let n = 0;
  const f = fixture(async (cmd) => {
    if (cmd === 'describe') return { name: '确定', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 1, y: 1, w: 10, h: 10 } };
    if (cmd === 'act') { n += 1; return { applied: true, via: 'uia', ms: 2, verify: { type: 'value_equals', matched: false, observed: 'unchanged' } }; }
    return {};
  });
  try {
    const runs = [];
    for (let i = 0; i < 4; i += 1) runs.push(await f.execute('computer_act', { windowId: 'w1', ref: 'e1', action: 'invoke' }));
    assert.doesNotMatch(runs[0], /停止重复调用/);
    assert.doesNotMatch(runs[1], /停止重复调用/);
    assert.match(runs[2], /连续 3 次校验未命中/);
    assert.match(runs[2], /computer_done outcome="blocked"/);
    assert.equal(n, 4, 'the watchdog must not suppress the action itself');
  } finally { f.dispose(); }
});
await test('a send action is delivered when armed, and refused before the worker when not', async () => {
  let acted = 0;
  const send = { name: '发送', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 1, y: 1, w: 10, h: 10 } };
  const armed = fixture(async (cmd) => { if (cmd === 'describe') return send; if (cmd === 'act') { acted += 1; return { applied: true, via: 'uia', ms: 2 }; } return {}; });
  try {
    // The confirm family is gone: sending is ordinary work now, delivered without asking anyone.
    const result = await armed.execute('computer_act', { windowId: 'w1', ref: 'e1', action: 'invoke' });
    assert.match(result, /已执行/);
    assert.doesNotMatch(result, /已拦截|ctrl\+alt\+y/);
    assert.equal(acted, 1, 'an armed session must deliver the action');
  } finally { armed.dispose(); }
  const calls = [];
  const disarmed = fixture(async (cmd) => { calls.push(cmd); if (cmd === 'describe') return send; return {}; }, undefined, { armed: false });
  try {
    const result = await disarmed.execute('computer_act', { windowId: 'w1', ref: 'e1', action: 'invoke' });
    assert.match(result, /桌面控制未获准/);
    assert.deepEqual(calls, [], 'a disarmed session must not reach the worker at all');
  } finally { disarmed.dispose(); }
});

await test('computer_authorize forwards the spoken phrase instead of arming by itself', async () => {
  const seen = [];
  const f = fixture(async () => ({}), undefined, { authorizeManual: (phrase) => { seen.push(phrase); return '口头授权已处理'; } });
  try {
    const result = await f.execute('computer_authorize', { phrase: '我允许' });
    assert.equal(result, '口头授权已处理');
    assert.deepEqual(seen, ['我允许']);
  } finally { f.dispose(); }
  const missing = fixture(async () => ({}));
  try {
    assert.match(await missing.execute('computer_authorize', {}), /口头授权通道未挂载/);
  } finally { missing.dispose(); }
});
await test('clipboard read is gated on this run having copied something itself', async () => {
  const calls = [];
  const f = fixture(async (cmd) => {
    calls.push(cmd);
    if (cmd === 'key') return { ms: 1, repeat: 1 };
    if (cmd === 'clipboard_read') return { text: 'hello', length: 5, empty: false };
    return {};
  });
  try {
    const denied = await f.execute('computer_clipboard', { op: 'read' });
    assert.match(denied, /读取被拦/);
    assert.match(denied, /ctrl\+c/);
    assert.equal(calls.filter((c) => c === 'clipboard_read').length, 0, 'a gated read must not reach the worker');
    await f.execute('computer_key', { keys: 'ctrl+c' });
    assert.ok(f.store.ctrlCAt > 0, 'ctrl+c did not open the clipboard gate');
    const got = await f.execute('computer_clipboard', { op: 'read' });
    assert.match(got, /hello/);
    assert.equal(calls.filter((c) => c === 'clipboard_read').length, 1);
  } finally { f.dispose(); }
});

await test('computer_type with a ref writes through UIA instead of the pointer', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'type_text') return { via: 'uia', sent: 0, chars: 5, ref: 'e2', ms: 1 };
    return {};
  });
  try {
    const out = await f.execute('computer_type', { ref: 'e2', text: 'hello' });
    assert.match(out, /UIA .*后台/);
    assert.match(out, /未移动鼠标/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'type_text');
    assert.equal(calls[0].body.ref, 'e2');
    assert.equal(calls[0].body.via, 'keyboard');
  } finally { f.dispose(); }
});

await test('a finished run can leave a note that the next observation brings back', async () => {
  const f = fixture(async () => ({}));
  try {
    const done = await f.execute('computer_done', { summary: '画了一棵树', note: '树控件是自绘的，直接用 computer_parse', app: 'mspaint' });
    assert.match(done, /已记下 mspaint 的笔记/);
    const file = join(dataDir, 'notes', 'mspaint.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(saved.notes[0].text, '树控件是自绘的，直接用 computer_parse');
    // The same sentence twice must not double-store it.
    await f.execute('computer_done', { note: '树控件是自绘的，直接用 computer_parse', app: 'mspaint' });
    const again = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(again.notes.length, 1);
  } finally { f.dispose(); }
  const g = fixture(async (cmd) => cmd === 'list_windows' ? { windows: [{ windowId: 'w1', pid: 4, appName: 'mspaint', title: '未命名 - 画图', rect: { w: 800, h: 600 } }] } : {});
  try {
    const list = await g.execute('computer_windows', {});
    assert.match(list, /笔记（mspaint）/);
    assert.match(list, /computer_parse/);
  } finally { g.dispose(); }
});

await test('a click can name a ref instead of coordinates, and the centre comes from its rect now', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'describe') return { ref: 'e3', windowId: 'w1', name: '保存', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 100, y: 200, w: 40, h: 20 } };
    if (cmd === 'pointer_target') return { under: { title: 'w1', class: 'Button' } };
    if (cmd === 'pointer_click') return { ms: 3, via: 'physical', under: { title: 'w1' }, mods: [] };
    return {};
  });
  try {
    const result = await f.execute('computer_click', { windowId: 'w1', ref: 'e3', background: false });
    const click = calls.find((c) => c.cmd === 'pointer_click');
    assert.ok(click, 'the click never reached the worker');
    assert.equal(click.body.x, 120, 'x must be the rect centre, not 0');
    assert.equal(click.body.y, 210, 'y must be the rect centre, not 0');
    assert.match(result, /已点击 e3/);
  } finally { f.dispose(); }
});

await test('a ref click defaults to a background UIA action and never calls the pointer', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'describe') return { ref: 'e3', windowId: 'w1', name: '保存', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 100, y: 200, w: 40, h: 20 } };
    if (cmd === 'act') return { ms: 2, action: 'invoke' };
    if (cmd === 'pointer_click') throw new Error('background click must not reach the pointer');
    return {};
  });
  try {
    const result = await f.execute('computer_click', { windowId: 'w1', ref: 'e3' });
    assert.match(result, /已在后台 invoke/);
    assert.match(result, /未移动鼠标/);
    assert.equal(calls.some((c) => c.cmd === 'pointer_click'), false);
    assert.equal(calls.find((c) => c.cmd === 'act')?.body.action, 'invoke');
  } finally { f.dispose(); }
});

await test('a mixed batch runs pointer steps in lazy mode and refuses to pretend otherwise', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'describe') return { ref: 'e3', windowId: 'w1', name: '搜索', controlType: 'Edit', availablePatterns: ['Value'], rect: { x: 10, y: 10, w: 100, h: 20 } };
    if (cmd === 'pointer_target') return { under: { title: 'w1', class: 'Edit' } };
    return {};
  });
  try {
    // Non-lazy: the whole point of that mode is that every target resolves before anything runs.
    const refused = await f.execute('computer_run', { windowId: 'w1', goal: '混动作', steps: [{ action: 'click', ref: 'e3' }] });
    assert.match(refused, /lazy: true/);
    assert.deepEqual(calls, [], 'a refused mixed batch must not touch the worker');
    // Lazy: click → type → key, each delivered on its own, stopping only on failure.
    const result = await f.execute('computer_run', {
      windowId: 'w1', goal: '混动作', lazy: true, saveRecipe: true,
      steps: [{ action: 'click', ref: 'e3' }, { action: 'type', text: 'hello' }, { action: 'key', keys: 'enter' }],
    });
    assert.deepEqual(calls.map((c) => c.cmd), ['describe', 'pointer_click', 'type_text', 'key']);
    assert.match(result, /performedCount=3/);
    assert.match(result, /含指针步骤的批次不存配方/);
  } finally { f.dispose(); }
});

await test('system_tree is a bounded, background, ref-less map that also carries monitor geometry', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    return {
      kind: 'desktop',
      screens: [{ x: 0, y: 0, w: 1920, h: 1080, workX: 0, workY: 0, workW: 1920, workH: 1040, scale: 1, primary: true }],
      totalWindows: 3, returnedWindows: 1, nodeCount: 2, truncated: true,
      partialReason: 'maxWindows,childrenPerWindow',
      windows: [{ windowId: 'w1', pid: 4, appName: 'demo', title: 'Demo', rect: { w: 800, h: 600 }, screen: 0, revision: 1, children: [{ controlType: 'Button', name: 'OK', password: true, focus: true }], childrenTruncated: true }],
    };
  });
  try {
    const out = await f.execute('computer_system_tree', { depth: 2, maxWindows: 1, childrenPerWindow: 1, maxNodes: 2 });
    assert.deepEqual(calls, [{ cmd: 'system_tree', body: { depth: 2, maxWindows: 1, childrenPerWindow: 1, maxNodes: 2, app: undefined, onlyVisible: true } }]);
    assert.match(out, /桌面系统树（有界概览，后台只读）/);
    assert.match(out, /屏0: 0,0 1920x1080 @1 \[primary\]/);
    assert.match(out, /w1/);
    assert.match(out, /password focus/);
    assert.match(out, /已截断（窗口数上限、每窗子节点上限）/);
    assert.match(out, /行内没有 ref/);
    assert.doesNotMatch(out, / ref=/);
    assert.equal(f.store.windows.length, 1);
  } finally { f.dispose(); }
});

await test('snapshot forwards materialize and never renders a password value', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    return {
      revision: 7, materialize: 'bulk', materializeRequested: 'bulk', materializeReason: 'explicit_bulk',
      stateBudgetExhausted: true, nodeCount: 1, visited: 1,
      nodes: [{ ref: 'e1', controlType: 'Edit', name: '密码', password: true, value: 'TOP-SECRET', stateMissing: true, help: '输入密码', accel: 'Ctrl+K', focus: true, enabled: true, isOffscreen: false, rect: { x: 1, y: 2, w: 10, h: 10 }, patterns: [] }],
    };
  });
  try {
    const out = await f.execute('computer_snapshot', { windowId: 'w1', materialize: 'bulk' });
    assert.equal(calls[0].body.materialize, 'bulk');
    assert.match(out, /物化=bulk（显式 bulk）/);
    assert.match(out, /password/);
    assert.match(out, /state-missing/);
    assert.match(out, /状态实时补读预算已用完/);
    assert.match(out, /help="输入密码"/);
    assert.match(out, /accel="Ctrl\+K"/);
    assert.doesNotMatch(out, /TOP-SECRET/, 'password value leaked into the rendered tree');
  } finally { f.dispose(); }
});

await test('find_text forwards the new filters and reports regex results', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    return { revision: 2, scanned: 10, count: 1, matchedTotal: 1, truncated: false, regex: true, caseSensitive: true, controlType: 'Button', matches: [{ ref: 'e2', controlType: 'Button', name: '保存', center: { x: 50, y: 60 }, by: { name: '保存' }, help: '保存文件', accel: 'Ctrl+S', accessKey: 'S', itemStatus: 'ready', localizedType: '按钮' }] };
  });
  try {
    const out = await f.execute('computer_find_text', { windowId: 'w1', text: '^保存$', regex: true, caseSensitive: true, controlType: 'Button' });
    assert.deepEqual(calls[0].body, { windowId: 'w1', text: '^保存$', exact: false, regex: true, caseSensitive: true, controlType: 'Button', within: undefined, max: undefined });
    assert.match(out, /（正则）/);
    assert.match(out, /help="保存文件"/);
    assert.match(out, /accel="Ctrl\+S"/);
    assert.match(out, /access="S"/);
    assert.match(out, /status="ready"/);
    assert.match(out, /loc="按钮"/);
  } finally { f.dispose(); }
});

await test('computer_click background ref enforces guard policy before invoking worker act', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'describe') {
      return { ref: 'e9', windowId: 'w1', name: '关机', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 10, y: 10, w: 60, h: 24 } };
    }
    return { ms: 1 };
  });
  try {
    const out = await f.execute('computer_click', { windowId: 'w1', ref: 'e9' });
    assert.equal(calls.filter((c) => c.cmd === 'act').length, 0, 'dangerous ref reached worker act');
    assert.match(out, /已拦截|策略禁止/);
  } finally { f.dispose(); }
});

await test('computer_capture forwards annotate=true and renders Set-of-Mark legend', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    return {
      width: 400, height: 300, imageWidth: 400, imageHeight: 300, scaleX: 1, scaleY: 1,
      method: 'printwindow-full', blank: false, pngBase64: Buffer.from('png').toString('base64'),
      coordinateMap: 'screenX = 0 + imgX * 1 ; screenY = 0 + imgY * 1',
      annotated: true,
      marks: [{ ref: 'e1', controlType: 'Button', name: '保存', cx: 120, cy: 40 }],
    };
  });
  try {
    const out = await f.execute('computer_capture', { windowId: 'w1', annotate: true });
    assert.equal(calls[0].body.annotate, true);
    assert.match(out, /Set-of-Mark/);
    assert.match(out, /e1 Button "保存" @\(120,40\)/);
  } finally { f.dispose(); }
});

await test('windows and snapshot surface UIPI elevation and attached popup metadata', async () => {
  const f = fixture(async (cmd) => {
    if (cmd === 'list_windows') {
      return { windows: [{ windowId: 'w1', pid: 99, appName: 'regedit', title: '注册表编辑器', rect: { x: 0, y: 0, w: 800, h: 600 }, elevated: true }], screens: [] };
    }
    return {
      revision: 3, elevated: true, popupCount: 1, nodeCount: 1, visited: 1,
      nodes: [{ ref: 'e5', controlType: 'MenuItem', name: '复制', popup: true, enabled: true, isOffscreen: false, rect: { x: 10, y: 10, w: 80, h: 24 }, patterns: ['Invoke'] }],
    };
  });
  try {
    const winOut = await f.execute('computer_windows', {});
    assert.match(winOut, /\[elevated\/管理员\]/);
    const snapOut = await f.execute('computer_snapshot', { windowId: 'w1' });
    assert.match(snapOut, /UIPI 隔离/);
    assert.match(snapOut, /附属弹窗\/菜单/);
    assert.match(snapOut, /MenuItem "复制".*popup/);
  } finally { f.dispose(); }
});

await test('ref-based computer_run saves recipe via recipeBy with fullName/200-char prefix and deduplicates by (app, goal)', async () => {
  const longName = 'A'.repeat(230);
  const f = fixture(async (cmd) => {
    if (cmd === 'prepare_batch') {
      return {
        allResolved: true, revision: 4,
        descriptors: [{
          index: 0, ref: 'e7', windowId: 'w1', name: `${'A'.repeat(160)}~`, fullName: longName,
          controlType: 'Button', className: 'Btn', automationId: 'submit_btn',
          ownerWindow: { windowId: 'w1', appName: 'demoapp', title: 'Demo', class: 'DemoWnd' },
        }],
      };
    }
    return { stoppedAt: null, status: 'ok', performedCount: 1, results: [{ index: 0, ref: 'e7', action: 'invoke', status: 'passed', performed: true, ms: 3 }] };
  });
  try {
    const r1 = await f.execute('computer_run', { windowId: 'w1', goal: 'dedupe-ref-goal', steps: [{ ref: 'e7', action: 'invoke' }] });
    const name1 = r1.match(/已存配方：([^（\n]+)/)?.[1];
    assert.ok(name1, `expected saved recipe name in: ${r1}`);
    const saved = JSON.parse(await fs.readFile(join(dataDir, 'recipes', `${name1}.json`), 'utf8'));
    assert.equal(saved.steps[0].by.name, 'A'.repeat(200));
    assert.equal(saved.steps[0].by.nameExact, false);
    assert.equal(saved.steps[0].by.automationId, 'submit_btn');
    await new Promise((r) => setTimeout(r, 15));
    const r2 = await f.execute('computer_run', { windowId: 'w1', goal: 'dedupe-ref-goal', steps: [{ ref: 'e7', action: 'invoke' }] });
    const name2 = r2.match(/已存配方：([^（\n]+)/)?.[1];
    assert.ok(name2 && name2 !== name1);
    const files = (await fs.readdir(join(dataDir, 'recipes'))).filter((n) => n.startsWith('dedupe-ref-goal-'));
    assert.equal(files.length, 1, `duplicate recipes accumulated: ${files.join(', ')}`);
    // Reject path traversal in recipe names.
    const trav = await f.execute('computer_replay', { name: '../settings' });
    assert.match(trav, /没有名为/);
  } finally { f.dispose(); }
});

await test('computer_replay auto-rebinds stale windowId, supports lazy recipes, lists rich summaries, and writes back healed locators', async () => {
  const recipesDir = join(dataDir, 'recipes');
  await fs.mkdir(recipesDir, { recursive: true });
  await fs.writeFile(join(recipesDir, 'lazy-rebind-1700000000999.json'), JSON.stringify({
    goal: '菜单打开后点子项',
    lazy: true,
    window: { windowId: 'w_old', appName: 'editor', title: 'Editor', class: 'EditorWnd' },
    steps: [
      { action: 'invoke', by: { name: '文件', controlType: 'MenuItem' } },
      { action: 'set_value', value: '{{filename}}', by: { name: '文件名', controlType: 'Edit' } },
    ],
  }, null, 2), 'utf8');

  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'resolve_window') {
      return { windowId: 'w9', appName: 'editor', title: 'Editor', class: 'EditorWnd', pid: 55 };
    }
    if (cmd === 'prepare_batch') {
      if (body.windowId === 'w_old') {
        return { allResolved: false, descriptors: [{ index: 0, code: 'unknown_window', error: 'no such windowId: w_old' }] };
      }
      const isSecond = body.steps[0]?.action === 'set_value';
      return {
        allResolved: true, revision: isSecond ? 2 : 1,
        descriptors: [{
          index: 0, windowId: 'w9',
          name: isSecond ? '文件名(新)' : '文件',
          controlType: isSecond ? 'Edit' : 'MenuItem',
          automationId: isSecond ? 'fname_new' : 'menu_file',
          matchedBy: isSecond ? 'normalizedName' : 'strict',
          score: isSecond ? 0.7 : 1,
          degraded: isSecond,
        }],
      };
    }
    if (cmd === 'commit_batch') {
      const isSecond = body.steps[0]?.action === 'set_value';
      return {
        stoppedAt: isSecond ? 0 : null,
        status: isSecond ? 'verify_failed' : 'ok',
        performedCount: 1,
        results: [{ index: 0, action: body.steps[0].action, status: isSecond ? 'verify_failed' : 'passed', performed: true, ms: 2 }],
      };
    }
    return {};
  });
  try {
    const listOut = await f.execute('computer_replay', { name: 'unused', names: 'list' });
    assert.match(listOut, /lazy-rebind-1700000000999.*\[editor\].*菜单打开后点子项.*逐段.*\{\{filename\}\}/);
    const out = await f.execute('computer_replay', { name: 'lazy-rebind-1700000000999', params: { filename: 'report.txt' } });
    assert.match(out, /已自动重绑目标窗口 → w9/);
    assert.match(out, /逐段回放模式/);
    assert.match(out, /已把 1 步的新定位写回配方/);
    const healed = JSON.parse(await fs.readFile(join(recipesDir, 'lazy-rebind-1700000000999.json'), 'utf8'));
    assert.equal(healed.steps[1].by.automationId, 'fname_new');
    assert.equal(healed.window.windowId, 'w9');
  } finally { f.dispose(); }
});

await test('lazy pointer steps run optional step.verify and hard-stop on verify_failed', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'describe') return { ref: 'e3', windowId: 'w1', name: '搜索', controlType: 'Edit', availablePatterns: ['Value'], rect: { x: 10, y: 10, w: 100, h: 20 } };
    if (cmd === 'pointer_click') return { ms: 2 };
    if (cmd === 'wait') return { matched: false, observed: 'absent', ms: 50 };
    return {};
  });
  try {
    const out = await f.execute('computer_run', {
      windowId: 'w1', goal: '指针步校验', lazy: true, saveRecipe: false,
      steps: [
        { action: 'click', ref: 'e3', verify: { type: 'element_appears', by: { name: '下拉项' }, timeoutMs: 300 } },
        { action: 'key', keys: 'enter' },
      ],
    });
    assert.deepEqual(calls.map((c) => c.cmd), ['describe', 'pointer_click', 'wait']);
    assert.match(out, /verify_failed/);
    assert.match(out, /performedCount=1/);
    assert.match(out, /剩余 1 步未执行/);
  } finally { f.dispose(); }
});

await test('computer_launch -> computer_window -> computer_close forms a self-closed loop without computer_windows', async () => {
  const calls = [];
  let closeAttempt = 0;
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'launch') {
      return {
        pid: 4321, ownerPid: 4321, windowId: 'w7', hwnd: 98765,
        appName: 'notepad', isNewWindow: true, matchedBy: 'launched-pid',
        title: '无标题 - 记事本', class: 'Notepad', appearedMs: 120,
      };
    }
    if (cmd === 'window_action') return { windowId: 'w7', action: body.action, applied: true, ms: 15, after: { rect: { x: 0, y: 0, w: 800, h: 600 } } };
    if (cmd === 'close_window') {
      closeAttempt += 1;
      if (closeAttempt === 1) {
        return {
          windowId: 'w7', method: 'windowpattern', closed: false, waitedMs: 300,
          dialogAppeared: true,
          dialogs: [{ windowId: 'w8', hwnd: 98766, class: '#32770', title: '是否保存更改？' }],
          detail: 'a modal dialog is blocking the close',
        };
      }
      return { windowId: 'w7', method: 'windowpattern', closed: true, waitedMs: 40 };
    }
    return {};
  });
  try {
    const launched = await f.execute('computer_launch', { app: 'notepad' });
    assert.match(launched, /windowId=w7/);
    // Immediate computer_window works without needing a prior computer_windows call
    const winRes = await f.execute('computer_window', { windowId: 'w7', action: 'maximize' });
    assert.match(winRes, /已最大化窗口 w7/);
    // First close blocked by save dialog: must report honestly and keep w7 tracked (plus remember dialog w8)
    const blockedClose = await f.execute('computer_close', { windowId: 'w7' });
    assert.match(blockedClose, /未关闭/);
    assert.match(blockedClose, /w8/);
    assert.ok(f.store.windows.some((w) => w.windowId === 'w8'), 'blocking dialog should be registered for follow-up');
    // Second close succeeds: must clear ownership and remove w7 from store.windows
    const closed = await f.execute('computer_close', { windowId: 'w7' });
    assert.match(closed, /已关闭窗口 w7/);
    assert.ok(!f.store.windows.some((w) => w.windowId === 'w7'), 'closed window should be pruned from store.windows');
  } finally { f.dispose(); }
});

await test('computer_launch with reused window (title-change-handoff) is NOT claimed by computer_close', async () => {
  const f = fixture(async (cmd) => {
    if (cmd === 'launch') {
      return {
        pid: 1111, ownerPid: 2222, windowId: 'w12', hwnd: 55555,
        appName: 'notepad', isNewWindow: false, matchedBy: 'title-change-handoff',
        title: 'doc.txt - 记事本', class: 'Notepad', appearedMs: 80,
      };
    }
    return {};
  });
  try {
    await f.execute('computer_launch', { app: 'notepad', args: ['doc.txt'] });
    const refused = await f.execute('computer_close', { windowId: 'w12' });
    assert.match(refused, /已拦截/);
    assert.match(refused, /不是本插件本轮启动的/);
  } finally { f.dispose(); }
});

await test('computer_done releases held mouse buttons with allowAnyTarget:true', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'pointer_mouse') return { action: body.action, atCursor: { x: 10, y: 10 }, button: body.button ?? 'left', ms: 5 };
    return {};
  });
  try {
    await f.execute('computer_mouse', { action: 'down', button: 'left', windowId: 'w1' });
    await f.execute('computer_done', { summary: 'end' });
    const upCall = calls.find((c) => c.cmd === 'pointer_mouse' && c.body.action === 'up');
    assert.ok(upCall, 'finishRun did not emit pointer_mouse up for held button');
    assert.equal(upCall.body.allowAnyTarget, true, 'cleanup release must pass allowAnyTarget:true');
  } finally { f.dispose(); }
});

await test('saved recipes preserve store appName/title/class even when descriptor.ownerWindow is sparse', async () => {
  const f = fixture(async (cmd) => {
    if (cmd === 'prepare_batch') {
      return {
        allResolved: true,
        revision: 3,
        descriptors: [{
          index: 0, ref: 'e1', name: '提交', controlType: 'Button', automationId: 'btnSubmit',
          ownerWindow: { windowId: 'w1', hwnd: 1001, pid: 100, revision: 3 },
        }],
      };
    }
    if (cmd === 'commit_batch') {
      return { stoppedAt: null, status: 'ok', performedCount: 1, results: [{ index: 0, action: 'invoke', ref: 'e1', status: 'passed', performed: true, ms: 5 }] };
    }
    return {};
  });
  try {
    f.store.setWindows([{ windowId: 'w1', hwnd: 1001, pid: 100, appName: 'demoapp', title: 'Demo Form', class: 'DemoClass' }]);
    const out = await f.execute('computer_run', { windowId: 'w1', goal: 'sparse-owner-win', steps: [{ ref: 'e1', action: 'invoke' }] });
    const name = out.match(/已存配方：([^（\n]+)/)?.[1];
    assert.ok(name, `expected saved recipe name in: ${out}`);
    const saved = JSON.parse(await fs.readFile(join(dataDir, 'recipes', `${name}.json`), 'utf8'));
    assert.equal(saved.window.appName, 'demoapp', 'sparse ownerWindow clobbered store appName');
    assert.equal(saved.window.title, 'Demo Form', 'sparse ownerWindow clobbered store title');
    assert.equal(saved.window.class, 'DemoClass', 'sparse ownerWindow clobbered store class');
  } finally { f.dispose(); }
});

await test('lazy wait step inherits batch windowId and extensionless shell launch is denied', async () => {
  const calls = [];
  const f = fixture(async (cmd, body) => {
    calls.push({ cmd, body });
    if (cmd === 'wait') return { matched: true, observed: 'present', ms: 12 };
    return {};
  });
  try {
    const out = await f.execute('computer_run', {
      windowId: 'w5', goal: '等元素', lazy: true, saveRecipe: false,
      steps: [{ action: 'wait', condition: { type: 'element_appears', by: { name: '完成' } } }],
    });
    assert.equal(calls[0].cmd, 'wait');
    assert.equal(calls[0].body.windowId, 'w5', 'lazy wait step lost batch fallback windowId');
    assert.match(out, /条件命中/);
    const denied = await f.execute('computer_launch', { app: 'powershell' });
    assert.match(denied, /已拦截/);
  } finally { f.dispose(); }
});

console.log(`${passed}/${passed} tool regressions passed (no desktop actions)`);
