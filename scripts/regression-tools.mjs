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
function fixture(call, activity) {
  const tools = new Map();
  const store = { running: false, windows: [], pointerMode: 'background', counters: { refused: 0 }, heldButtons: new Set(), attempts: new Map(), confirmTimeoutMs: 8000, ctrlCAt: 0, block() { return { id: 1 }; }, line() {}, step() {}, actionDone() {}, setWindows(w) { this.windows = w; }, holdButton(b) { this.heldButtons.add(b); }, releaseButton(b) { return this.heldButtons.delete(b); }, noteAttempt(sig, ok) { const cur = this.attempts.get(sig) ?? { total: 0, misses: 0 }; cur.total += 1; cur.misses = ok ? 0 : cur.misses + 1; this.attempts.set(sig, cur); return cur; }, clearAttempts() { this.attempts.clear(); }, setTree(nodes, meta) { this.tree = { nodes, ...meta }; }, setTarget(target) { this.target = target; } };
  const dispose = registerTools({ tools: { register(def) { tools.set(def.name, def); return () => {}; } } }, { worker: { call, epoch: 1 }, store, dataDir, owned: new Map(), ...(activity === undefined ? {} : { activity }) });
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
  try { const result = await f.execute('computer_parse', { windowId: 'w1' }); assert.match(result, /ocr_unavailable/); assert.match(result, /e9 Button/); assert.match(result, /provider unavailable/); assert.equal(f.store.tree.revision, 9); assert.equal(f.store.tree.nodes[0].ref, 'e9'); } finally { f.dispose(); }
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
await test('a send/pay style action is held for a human and fails closed without one', async () => {
  let acted = 0;
  const send = { name: '发送', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 1, y: 1, w: 10, h: 10 } };
  const bare = fixture(async (cmd) => { if (cmd === 'describe') return send; if (cmd === 'act') { acted += 1; return { applied: true, via: 'uia', ms: 2 }; } return {}; });
  try {
    const result = await bare.execute('computer_act', { windowId: 'w1', ref: 'e1', action: 'invoke' });
    assert.match(result, /已拦截/);
    assert.match(result, /需要人在键盘前确认/);
    assert.match(result, /指示层不在/);
    assert.match(result, /ctrl\+alt\+y/, 'a held action must tell the model how a person allows it');
    assert.equal(acted, 0, 'an unanswered confirm must not reach the desktop');
  } finally { bare.dispose(); }
  const beats = [];
  const answered = fixture(async (cmd) => {
    if (cmd === 'describe') return send;
    if (cmd === 'confirm') return { decision: 'allow', source: 'key', waitedMs: 120 };
    if (cmd === 'act') { acted += 1; return { applied: true, via: 'uia', ms: 2 }; }
    return {};
  }, { indicator: { call: async (cmd, body) => { beats.push(`${cmd}:${body?.subtext ?? ''}`); return {}; } }, pointerMode: 'background' });
  try {
    const result = await answered.execute('computer_act', { windowId: 'w1', ref: 'e1', action: 'invoke' });
    assert.equal(acted, 1, 'an explicit allow must deliver the action');
    assert.match(result, /已由人工确认/);
    assert.ok(beats.some((b) => /ctrl\+alt\+y/.test(b)), 'the overlay prompt must teach the chord');
  } finally { answered.dispose(); }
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

console.log(`${passed}/${passed} tool regressions passed (no desktop actions)`);
