/**
 * Behavior tests for the multi-pointer core (no real pointerhost.exe / no real window needed):
 *   - colours + registry (slot allocation, limits, ownership, position)
 *   - PointerHub: disabled gate, create authorization, guard order, official in-flight wait,
 *     audit fields, overlay events, agent disposal, abortAll / dispose
 *   - PointerHostClient JSONL line protocol against a fake Node helper script (hello, partial
 *     lines, error responses, timeout kill/restart, dead worker, stop)
 *   - computer_mouse tool registration/formatting + prompt gating
 *
 * Run: node scripts/pointer-hub.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'dsh-stub://tools') return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
    return nextLoad(url, context);
  },
});

const { POINTER_COLORS, POINTER_COLOR_COUNT, colorOf, colorIndexOf } = await import('../src/pointers/colors.js');
const { PointerRegistry } = await import('../src/pointers/registry.js');
const { PointerHostClient, PointerHostError } = await import('../src/pointers/host-client.js');
const { PointerHub } = await import('../src/pointers/hub.js');
const { registerPointerTools, formatMouseResult } = await import('../src/toolkit/pointer-tools.js');
const { registerYupingPrompt } = await import('../src/toolkit/prompt.js');
const { registerYupingTools } = await import('./tool-catalog-fixture.mjs');

// ---------------------------------------------------------------- tiny test harness
let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ❌ ${name}\n     ${String(error?.stack ?? error).split('\n').slice(0, 8).join('\n     ')}`);
  }
}
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 1000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) return false;
    await tick(10);
  }
  return true;
}

// ---------------------------------------------------------------- fakes
const IDENTITY = { id: 'app-1', name: '记事本', executablePath: 'C:\\Windows\\System32\\notepad.exe' };

function makeCtx({ authorize, userQuestions, sceneService, withCuaAccess = true } = {}) {
  const handlers = new Map();
  const cuaAccess = {
    authorizeWindowRead: async (agentId, appHandle, windowId) => (authorize ? authorize(agentId, appHandle, windowId) : IDENTITY),
  };
  return {
    handlers,
    cuaAccess,
    get(name) {
      if (name === 'cuaAccess') return withCuaAccess ? cuaAccess : undefined;
      if (name === 'userQuestions') return userQuestions;
      if (name === 'yupingSceneMutation') return sceneService?.();
      return undefined;
    },
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(handler);
      return () => { handlers.get(name)?.delete(handler); };
    },
    emit(name, ...args) {
      for (const handler of [...(handlers.get(name) ?? [])]) handler(...args);
    },
    count(name) { return handlers.get(name)?.size ?? 0; },
  };
}

function makeAudit() {
  return { entries: [], record(entry) { this.entries.push(entry); return entry; } };
}

class FakeHost {
  constructor({ fail = {} } = {}) {
    this.calls = [];
    this.running = false;
    this.readyCalls = 0;
    this.stopped = 0;
    this.fail = { ...fail };
    this.onRequest = null;
  }
  async ensureReady() {
    this.readyCalls += 1;
    this.running = true;
    return 4242;
  }
  async request(op, payload = {}, opts) {
    this.calls.push({ op, payload, opts });
    const failure = this.fail[op];
    if (failure) {
      const error = new Error(failure.message || 'fake host failure');
      error.code = failure.code || 'POST_FAILED';
      if (failure.response) error.response = failure.response;
      throw error;
    }
    if (this.onRequest) {
      const custom = await this.onRequest(op, payload, opts);
      if (custom !== undefined) return custom;
    }
    if (op === 'pointer.create') return { ok: true, pid: 4242 };
    if (op === 'pointer.move') return { ok: true, posted: true, messages: 1, x: payload.x, y: payload.y };
    if (op === 'pointer.click') return { ok: true, posted: true, messages: 3, x: payload.x, y: payload.y };
    if (op === 'pointer.drag') return { ok: true, posted: true, messages: 5, x: payload.toX, y: payload.toY };
    if (op === 'pointer.scroll') return { ok: true, posted: true, messages: 3, x: payload.x, y: payload.y };
    return { ok: true };
  }
  async stop() { this.stopped += 1; this.running = false; }
  ops(name) { return this.calls.filter((call) => call.op === name); }
}

function makeHub({
  multiPointer = true,
  measureParallel = false,
  readOnly = false,
  customKeywords = [],
  customApps = [],
  halted = false,
  authorize,
  userQuestions,
  sceneService,
  host = new FakeHost(),
  audit = makeAudit(),
  officialWaitMs,
  windowQueueMs,
  logger,
  onWriteStart,
} = {}) {
  const ctx = makeCtx({ authorize, userQuestions, sceneService });
  const store = { multiPointer, readOnly, scenarioBatches: true, parallelWindows: true, customKeywords: [...customKeywords], customApps: [...customApps] };
  const events = [];
  const logs = [];
  const hub = new PointerHub(ctx, {
    store,
    audit,
    logger: logger ?? ((message, level = 'info') => logs.push({ message, level })),
    measureParallel,
    isHalted: () => (typeof halted === 'function' ? halted() : halted),
    onWriteStart: onWriteStart ?? (({ action, pointer }) => events.push({ type: 'start', action, pointerId: pointer.pointerId })),
    onWriteEnd: ({ action, pointer }) => events.push({ type: 'end', action, pointerId: pointer.pointerId }),
    host,
    officialWaitMs,
    windowQueueMs,
  });
  return { hub, ctx, store, host, audit, events, logs };
}

const exec = (id = 'agent-1', signal) => ({ agent: { id }, ...(signal ? { signal } : {}) });
const createArgs = { appHandle: 'app-1', windowId: '1001' };

// ---------------------------------------------------------------- 1. colours
console.log('\n[1] colours');
await test('palette has the 8 contract colours; index 0 is official cobalt', () => {
  assert.equal(POINTER_COLORS.length, 8);
  assert.equal(POINTER_COLOR_COUNT, 8);
  assert.deepEqual(POINTER_COLORS[0], { name: 'cobalt', label: '钴蓝', dark: '#2855A1', base: '#3972CB', light: '#6096E4' });
  assert.deepEqual(POINTER_COLORS.map((c) => c.name), ['cobalt', 'teal', 'amber', 'coral', 'violet', 'rose', 'lime', 'sky']);
  for (const color of POINTER_COLORS) {
    assert.match(color.dark, /^#[0-9A-F]{6}$/i);
    assert.match(color.base, /^#[0-9A-F]{6}$/i);
    assert.match(color.light, /^#[0-9A-F]{6}$/i);
  }
});
await test('colorOf / colorIndexOf validate input', () => {
  assert.equal(colorOf(0).name, 'cobalt');
  assert.equal(colorOf(7).name, 'sky');
  assert.equal(colorOf(8), null);
  assert.equal(colorOf(-1), null);
  assert.equal(colorOf('abc'), null);
  assert.equal(colorOf(1.5), null);
  assert.equal(colorIndexOf('sky'), 7);
  assert.equal(colorIndexOf(' SKY '), 7);
  assert.equal(colorIndexOf('nope'), -1);
  assert.equal(colorIndexOf(''), -1);
});

// ---------------------------------------------------------------- 2. registry
console.log('\n[2] PointerRegistry');
await test('create assigns mp_ ids, ascending colour slots and ready state', () => {
  let n = 0;
  const reg = new PointerRegistry({ idFactory: () => `mp_${(++n).toString(16).padStart(8, '0')}` });
  const first = reg.create('agent-1', { appHandle: 'h', appName: 'App', windowId: 101, hwnd: 101, application: { id: 'a', name: 'App' } });
  assert.equal(first.ok, true);
  assert.equal(first.pointer.pointerId, 'mp_00000001');
  assert.equal(first.pointer.agentId, 'agent-1');
  assert.equal(first.pointer.colorIndex, 0);
  assert.equal(first.pointer.colorName, 'cobalt');
  assert.equal(first.pointer.state, 'ready');
  assert.deepEqual(first.pointer.position, { x: 0, y: 0 });
  assert.equal(first.pointer.windowId, '101');
  assert.equal(first.pointer.hwnd, '101');
  assert.equal(typeof first.pointer.createdAt, 'number');
  assert.equal(typeof first.pointer.lastUsedAt, 'number');
  const second = reg.create('agent-1', { appHandle: 'h', appName: 'App', windowId: '102' });
  assert.equal(second.pointer.colorIndex, 1);
  assert.equal(second.pointer.colorName, 'teal');
  const other = reg.create('agent-2', { appHandle: 'h', appName: 'App', windowId: '103' });
  assert.equal(other.pointer.colorIndex, 2);
  assert.match(first.pointer.pointerId, /^mp_[0-9a-f]{8}$/);
});
await test('ownership: get/list/close are owner-scoped; findById is global', () => {
  const reg = new PointerRegistry();
  const a = reg.create('agent-1', { windowId: '10' }).pointer;
  const b = reg.create('agent-2', { windowId: '20' }).pointer;
  assert.equal(reg.get('agent-1', a.pointerId), a);
  assert.equal(reg.get('agent-2', a.pointerId), null);
  assert.equal(reg.get('nobody', b.pointerId), null);
  assert.deepEqual(reg.list('agent-1').map((p) => p.pointerId), [a.pointerId]);
  assert.deepEqual(reg.list('agent-2').map((p) => p.pointerId), [b.pointerId]);
  assert.deepEqual(reg.list('agent-3'), []);
  assert.equal(reg.close('agent-2', a.pointerId).code, 'POINTER_NOT_FOUND');
  assert.ok(reg.get('agent-1', a.pointerId));
  assert.equal(reg.findById(b.pointerId), b);
  assert.equal(reg.findById('mp_missing'), null);
  assert.equal(reg.close('nobody', b.pointerId).code, 'POINTER_NOT_FOUND');
  const closed = reg.close('agent-2', b.pointerId);
  assert.equal(closed.ok, true);
  assert.equal(closed.pointer, b);
  assert.equal(reg.findById(b.pointerId), null);
  assert.equal(reg.close('agent-2', b.pointerId).code, 'POINTER_NOT_FOUND');
});
await test('per-agent limit (4), global limit and colour exhaustion', () => {
  const reg = new PointerRegistry();
  for (let i = 0; i < 4; i += 1) assert.equal(reg.create('agent-1', { windowId: String(i) }).ok, true);
  const fifth = reg.create('agent-1', { windowId: '5' });
  assert.deepEqual(fifth, { ok: false, code: 'POINTER_LIMIT' });
  for (let i = 0; i < 4; i += 1) assert.equal(reg.create('agent-2', { windowId: String(i) }).ok, true);
  const ninth = reg.create('agent-3', { windowId: '9' });
  assert.equal(ninth.ok, false);
  assert.equal(ninth.code, 'POINTER_LIMIT');

  const capped = new PointerRegistry({ maxPerAgent: 10, maxTotal: 2 });
  assert.equal(capped.create('a', { windowId: '1' }).ok, true);
  assert.equal(capped.create('a', { windowId: '2' }).ok, true);
  assert.deepEqual(capped.create('a', { windowId: '3' }), { ok: false, code: 'POINTER_LIMIT' });

  const colors = new PointerRegistry({ maxPerAgent: 20, maxTotal: 20 });
  for (let i = 0; i < 8; i += 1) assert.equal(colors.create('a', { windowId: String(i) }).ok, true);
  assert.deepEqual(colors.create('a', { windowId: '9' }), { ok: false, code: 'COLOR_EXHAUSTED' });
});
await test('close / removeAgent / clear release colour slots; positions and touch update', async () => {
  const reg = new PointerRegistry({ maxPerAgent: 8, maxTotal: 8 });
  const ps = [];
  for (let i = 0; i < 8; i += 1) ps.push(reg.create('agent-1', { windowId: String(i) }).pointer);
  assert.equal(ps[3].colorIndex, 3);
  const closed = reg.close('agent-1', ps[3].pointerId);
  assert.equal(closed.ok, true);
  const recreated = reg.create('agent-2', { windowId: 'new' });
  assert.equal(recreated.pointer.colorIndex, 3);
  assert.equal(recreated.pointer.colorName, 'coral');

  const removed = reg.removeAgent('agent-1');
  assert.equal(removed.length, 7);
  assert.deepEqual(reg.list('agent-1'), []);
  assert.equal(reg.findById(ps[0].pointerId), null);
  assert.equal(reg.list('agent-2').length, 1);
  assert.equal(reg.removeAgent('agent-1').length, 0);

  const p = recreated.pointer;
  const before = p.lastUsedAt;
  await tick(3);
  const updated = reg.updatePosition(p.pointerId, 123.4, -7);
  assert.deepEqual(updated.position, { x: 123.4, y: -7 });
  assert.ok(updated.lastUsedAt >= before);
  const touched = reg.touch(p.pointerId);
  assert.equal(touched, p);
  assert.equal(reg.updatePosition('mp_missing', 1, 2), null);
  assert.equal(reg.touch('mp_missing'), null);

  const all = reg.clear();
  assert.equal(all.length, 1);
  assert.equal(reg.listAll().length, 0);
  const freed = reg.create('agent-9', { windowId: 'z' });
  assert.equal(freed.pointer.colorIndex, 0);
});

// ---------------------------------------------------------------- 3. hub: disabled + create
console.log('\n[3] PointerHub: gating / create');
await test('multiPointer off (false/undefined) returns MULTI_POINTER_DISABLED for every action, no host call', async () => {
  for (const flag of [false, undefined]) {
    const h = makeHub();
    h.store.multiPointer = flag; // explicit undefined must also be treated as off
    for (const action of ['create', 'list', 'move', 'click', 'drag', 'close']) {
      const r = await h.hub.perform(action, createArgs, exec());
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MULTI_POINTER_DISABLED', `action=${action}`);
      assert.match(r.error, /未开启/);
    }
    assert.equal(h.host.calls.length, 0);
    assert.equal(h.host.readyCalls, 0);
    assert.equal(h.hub.registry.listAll().length, 0);
  }
});
await test('unknown action is INVALID_ARGUMENT; missing execution agent is NOT_AUTHORIZED', async () => {
  const h = makeHub();
  assert.equal((await h.hub.perform('fly', {}, exec())).code, 'INVALID_ARGUMENT');
  assert.equal((await h.hub.perform('list', {}, {})).code, 'NOT_AUTHORIZED');
  assert.equal(h.host.calls.length, 0);
});
await test('create calls authorizeVisionWindow; authorization rejection returns NOT_AUTHORIZED and creates nothing', async () => {
  const seen = [];
  const h = makeHub({ authorize: async (agentId, appHandle, windowId) => { seen.push([agentId, appHandle, windowId]); return null; } });
  const r = await h.hub.perform('create', createArgs, exec());
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NOT_AUTHORIZED');
  assert.match(r.error, /未获准/);
  assert.deepEqual(seen, [['agent-1', 'app-1', '1001']]);
  assert.equal(h.hub.registry.listAll().length, 0);
  assert.equal(h.host.calls.length, 0);
  assert.equal(h.audit.entries.at(-1).decision, 'blocked');
  assert.equal(h.audit.entries.at(-1).outcome, 'blocked');
  assert.equal(h.audit.entries.at(-1).code, 'NOT_AUTHORIZED');

  const throwing = makeHub({ authorize: async () => { throw new Error('boom'); } });
  const r2 = await throwing.hub.perform('create', createArgs, exec());
  assert.equal(r2.code, 'NOT_AUTHORIZED');

  const noHandle = makeHub();
  const r3 = await noHandle.hub.perform('create', { windowId: '1001' }, exec());
  assert.equal(r3.code, 'NOT_AUTHORIZED');
  assert.match(r3.error, /缺少 appHandle/);
  assert.equal(noHandle.host.calls.length, 0);
});
await test('create success sends pointer.create with hwnd/colorIndex and audits created', async () => {
  const h = makeHub();
  const r = await h.hub.perform('create', createArgs, exec());
  assert.equal(r.ok, true);
  const p = r.pointer;
  assert.match(p.pointerId, /^mp_[0-9a-f]{8}$/);
  assert.equal(p.windowId, '1001');
  assert.equal(p.hwnd, '1001');
  assert.equal(p.appHandle, 'app-1');
  assert.equal(p.appName, '记事本');
  assert.deepEqual(p.application, IDENTITY);
  assert.equal(p.colorIndex, 0);
  assert.equal(p.colorName, 'cobalt');
  const creates = h.host.ops('pointer.create');
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].payload, { pointerId: p.pointerId, hwnd: '1001', colorIndex: 0 });
  assert.equal(creates[0].opts.timeoutMs, 6000);
  assert.equal(h.hub.registry.get('agent-1', p.pointerId), p);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.method, 'computer_mouse');
  assert.equal(entry.decision, 'allowed');
  assert.equal(entry.outcome, 'created');
  assert.equal(entry.pointerId, p.pointerId);
  assert.equal(entry.color, 'cobalt');
  assert.equal(entry.windowId, '1001');
  assert.deepEqual(entry.application, IDENTITY);
});
await test('create host failure rolls the registry back (colour/limit slot freed) and audits failed', async () => {
  const h = makeHub({ host: new FakeHost({ fail: { 'pointer.create': { code: 'WINDOW_GONE', message: '窗口不存在' } } }) });
  const bad = await h.hub.perform('create', createArgs, exec());
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'WINDOW_GONE');
  assert.match(bad.error, /创建虚拟鼠标失败/);
  assert.equal(h.hub.registry.list('agent-1').length, 0);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'failed');
  assert.equal(entry.outcome, 'failed');
  assert.equal(entry.code, 'WINDOW_GONE');
  assert.match(String(entry.pointerId), /^mp_[0-9a-f]{8}$/);
  assert.equal(entry.color, 'cobalt');

  h.host.fail = {};
  const ok = await h.hub.perform('create', createArgs, exec());
  assert.equal(ok.ok, true);
  assert.equal(ok.pointer.colorIndex, 0, 'rolled-back colour slot must be reused');
});
await test('create enforces per-agent limit through the hub', async () => {
  const h = makeHub();
  for (let i = 0; i < 4; i += 1) assert.equal((await h.hub.perform('create', createArgs, exec())).ok, true);
  const fifth = await h.hub.perform('create', createArgs, exec());
  assert.equal(fifth.ok, false);
  assert.equal(fifth.code, 'POINTER_LIMIT');
  assert.equal(h.host.ops('pointer.create').length, 4);
  assert.equal((await h.hub.perform('create', createArgs, exec('agent-2'))).ok, true);
  assert.equal(h.hub.registry.list('agent-2').length, 1);
});
await test('list only exposes this session pointers in the contract shape', async () => {
  const h = makeHub();
  const a = (await h.hub.perform('create', createArgs, exec())).pointer;
  await h.hub.perform('create', createArgs, exec('agent-2'));
  const listed = await h.hub.perform('list', {}, exec());
  assert.equal(listed.ok, true);
  assert.equal(listed.pointers.length, 1);
  assert.deepEqual(listed.pointers[0], {
    pointerId: a.pointerId,
    colorName: 'cobalt',
    colorIndex: 0,
    windowId: '1001',
    appName: '记事本',
    state: 'ready',
    position: { x: 0, y: 0 },
    queueDepth: 0,
  });
  assert.equal((await h.hub.perform('list', {}, exec('agent-3'))).pointers.length, 0);
});

// ---------------------------------------------------------------- 4. hub: guarded write path
console.log('\n[4] PointerHub: write path / guard / audit');
await test('guard order: authorize -> confirm card -> onWriteStart -> host -> onWriteEnd; custom keyword confirm', async () => {
  const order = [];
  let ask = null;
  let h;
  const userQuestions = { ask: async (req) => { order.push('guard:ask'); ask = req; return { answers: [{ selected: ['允许本次操作'] }] }; } };
  h = makeHub({
    customKeywords: ['记事本'],
    userQuestions,
    authorize: async () => { order.push('authorize'); return IDENTITY; },
  });
  const created = await h.hub.perform('create', createArgs, exec());
  h.host.onRequest = async (op) => {
    order.push(`host:${op}`);
    assert.equal(h.events.filter((e) => e.type === 'start').length, 1, 'onWriteStart must run before the host request');
    assert.equal(h.events.filter((e) => e.type === 'end').length, 0, 'onWriteEnd must not run before the host reply');
    assert.equal(h.hub.pendingCount(), 1, 'pendingCount covers the in-flight write');
    return undefined;
  };
  order.length = 0;
  h.host.calls.length = 0;
  h.audit.entries.length = 0;
  h.events.length = 0;

  const r = await h.hub.perform('click', { pointerId: created.pointer.pointerId, x: 50, y: 60, holdMs: 77 }, exec());
  assert.equal(r.ok, true);
  assert.equal(r.posted, true);
  assert.equal(r.messages, 3);
  assert.deepEqual(r.position, { x: 50, y: 60 });
  assert.deepEqual(r.pointer.position, { x: 50, y: 60 });
  assert.deepEqual(order, ['authorize', 'guard:ask', 'authorize', 'host:pointer.click']);
  const clicks = h.host.ops('pointer.click');
  assert.equal(clicks.length, 1);
  assert.deepEqual(clicks[0].payload, { pointerId: created.pointer.pointerId, x: 50, y: 60, button: 'left', clickCount: 1, holdMs: 77 });
  assert.equal(clicks[0].opts.timeoutMs, 5000 + 77 + 2000);
  assert.deepEqual(h.events, [
    { type: 'start', action: 'click', pointerId: created.pointer.pointerId },
    { type: 'end', action: 'click', pointerId: created.pointer.pointerId },
  ]);
  assert.equal(h.hub.pendingCount(), 0);
  assert.ok(ask?.questions?.[0]?.question.includes('命中自定义高危关键词'));
  assert.equal(ask.questions[0].header, '高危操作确认');
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.agentId, 'agent-1');
  assert.equal(entry.method, 'computer_mouse');
  assert.equal(entry.decision, 'allowed');
  assert.equal(entry.outcome, 'dispatched');
  assert.equal(entry.pointerId, created.pointer.pointerId);
  assert.equal(entry.color, 'cobalt');
  assert.equal(entry.windowId, '1001');
  assert.deepEqual(entry.application, IDENTITY);
  assert.equal(entry.params.action, 'click');
  assert.equal(entry.params.x, 50);
  assert.equal(entry.params.holdMs, 77);
});
await test('write re-checks authorizeVisionWindow every time; revoked consent is NOT_AUTHORIZED (blocked audit)', async () => {
  let allowed = true;
  const authorizations = [];
  const h = makeHub({ authorize: async (...args) => { authorizations.push(args); return allowed ? IDENTITY : null; } });
  const created = await h.hub.perform('create', createArgs, exec());
  allowed = false;
  const r = await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 1, y: 2 }, exec());
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NOT_AUTHORIZED');
  assert.equal(authorizations.length, 3, 'create verifies before/after binding + first write check');
  assert.equal(h.host.ops('pointer.move').length, 0);
  assert.equal(h.events.length, 0);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'blocked');
  assert.equal(entry.outcome, 'blocked');
  assert.equal(entry.code, 'NOT_AUTHORIZED');
  assert.equal(entry.pointerId, created.pointer.pointerId);
  assert.equal(entry.color, 'cobalt');
  assert.equal(h.hub.pendingCount(), 0);
});
await test('readOnly blocks before host; blocked audit carries pointerId/color/outcome', async () => {
  const h = makeHub({ readOnly: true });
  const created = await h.hub.perform('create', createArgs, exec());
  h.host.calls.length = 0;
  const r = await h.hub.perform('click', { pointerId: created.pointer.pointerId, x: 1, y: 2 }, exec());
  assert.equal(r.ok, false);
  assert.equal(r.code, 'READ_ONLY_MODE');
  assert.match(r.error, /只读观察模式/);
  assert.ok(!r.error.startsWith('READ_ONLY_MODE:'), 'error text should not duplicate the code prefix');
  assert.equal(h.host.ops('pointer.click').length, 0);
  assert.equal(h.events.length, 0);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'blocked');
  assert.equal(entry.outcome, 'blocked');
  assert.equal(entry.code, 'READ_ONLY_MODE');
  assert.equal(entry.pointerId, created.pointer.pointerId);
  assert.equal(entry.color, 'cobalt');
  assert.equal(h.hub.pendingCount(), 0);
});
await test('Esc halt blocks the write (HALTED_BY_USER) and never touches the host', async () => {
  const h = makeHub({ halted: true });
  const created = await h.hub.perform('create', createArgs, exec());
  h.host.calls.length = 0;
  const r = await h.hub.perform('drag', { pointerId: created.pointer.pointerId, fromX: 1, fromY: 2, toX: 3, toY: 4 }, exec());
  assert.equal(r.ok, false);
  assert.equal(r.code, 'HALTED_BY_USER');
  assert.equal(h.host.ops('pointer.drag').length, 0);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'blocked');
  assert.equal(entry.code, 'HALTED_BY_USER');
  assert.equal(entry.outcome, 'blocked');
});
await test('protected (custom) app: user rejection returns USER_DENIED_HIGH_RISK and audits blocked', async () => {
  let questions = 0;
  let lastQuestion = null;
  const h = makeHub({
    customApps: ['notepad'],
    userQuestions: { ask: async (req) => { questions += 1; lastQuestion = req; return { answers: [{ selected: ['拒绝'] }] }; } },
  });
  const created = await h.hub.perform('create', createArgs, exec());
  h.host.calls.length = 0;
  const r = await h.hub.perform('click', { pointerId: created.pointer.pointerId, x: 9, y: 8 }, exec());
  assert.equal(r.ok, false);
  assert.equal(r.code, 'USER_DENIED_HIGH_RISK');
  assert.match(r.error, /用户已拒绝/);
  assert.equal(questions, 1);
  assert.ok(lastQuestion.questions[0].question.includes('操控受保护敏感应用'));
  assert.equal(h.host.ops('pointer.click').length, 0);
  assert.equal(h.events.length, 0);
  assert.equal(h.hub.pendingCount(), 0);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'blocked');
  assert.equal(entry.code, 'USER_DENIED_HIGH_RISK');
  assert.equal(entry.outcome, 'blocked');
  assert.equal(entry.pointerId, created.pointer.pointerId);
  assert.equal(entry.color, 'cobalt');
});
await test('invalid arguments are rejected before the guard/host (blocked audit keeps pointer fields)', async () => {
  let asks = 0;
  const h = makeHub({ customKeywords: ['记事本'], userQuestions: { ask: async () => { asks += 1; return { answers: [{ selected: ['允许本次操作'] }] }; } } });
  const created = await h.hub.perform('create', createArgs, exec());
  h.host.calls.length = 0;
  for (const args of [
    { pointerId: created.pointer.pointerId, x: 1 },
    { pointerId: created.pointer.pointerId, x: 'abc', y: 2 },
    { pointerId: created.pointer.pointerId, x: 1, y: 2, clickCount: 3 },
    { pointerId: created.pointer.pointerId, x: 1, y: 2, button: 'side' },
    { pointerId: created.pointer.pointerId, x: 1, y: 2, holdMs: 'soon' },
  ]) {
    const r = await h.hub.perform('click', args, exec());
    assert.equal(r.code, 'INVALID_ARGUMENT');
  }
  const drag = await h.hub.perform('drag', { pointerId: created.pointer.pointerId, fromX: 1, fromY: 2, toX: 3 }, exec());
  assert.equal(drag.code, 'INVALID_ARGUMENT');
  assert.equal(asks, 0, 'guard must not be consulted for malformed arguments');
  assert.equal(h.host.calls.length, 0);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'blocked');
  assert.equal(entry.code, 'INVALID_ARGUMENT');
  assert.equal(entry.pointerId, created.pointer.pointerId);
  assert.equal(entry.color, 'cobalt');
  assert.equal(h.hub.pendingCount(), 0);
});
await test('pointer not found / other agent pointer -> POINTER_NOT_FOUND, no host call', async () => {
  const h = makeHub();
  const created = await h.hub.perform('create', createArgs, exec());
  h.host.calls.length = 0;
  const missing = await h.hub.perform('move', { x: 1, y: 2 }, exec());
  assert.equal(missing.code, 'POINTER_NOT_FOUND');
  const unknown = await h.hub.perform('move', { pointerId: 'mp_deadbeef', x: 1, y: 2 }, exec());
  assert.equal(unknown.code, 'POINTER_NOT_FOUND');
  const foreign = await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 1, y: 2 }, exec('agent-2'));
  assert.equal(foreign.code, 'POINTER_NOT_FOUND');
  assert.equal(h.host.calls.length, 0);
  for (const entry of h.audit.entries.slice(-3)) {
    assert.equal(entry.decision, 'blocked');
    assert.equal(entry.code, 'POINTER_NOT_FOUND');
    assert.equal(entry.outcome, 'blocked');
  }
  assert.ok(h.hub.registry.get('agent-1', created.pointer.pointerId));
});
await test('defaults and payloads: move / click / drag, timeouts, position updates, posted audit', async () => {
  const h = makeHub();
  const created = await h.hub.perform('create', createArgs, exec());
  const pointerId = created.pointer.pointerId;
  h.host.calls.length = 0;
  h.audit.entries.length = 0;

  const click = await h.hub.perform('click', { pointerId, x: 11, y: 22 }, exec());
  assert.equal(click.ok, true);
  assert.deepEqual(h.host.ops('pointer.click')[0].payload, { pointerId, x: 11, y: 22, button: 'left', clickCount: 1, holdMs: 40 });
  assert.equal(h.host.ops('pointer.click')[0].opts.timeoutMs, 7040);
  assert.deepEqual(h.hub.registry.get('agent-1', pointerId).position, { x: 11, y: 22 });

  const drag = await h.hub.perform('drag', { pointerId, fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 120, button: 'right' }, exec());
  assert.equal(drag.ok, true);
  assert.deepEqual(h.host.ops('pointer.drag')[0].payload, { pointerId, fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 120, button: 'right' });
  assert.equal(h.host.ops('pointer.drag')[0].opts.timeoutMs, 5000 + 120 + 2000);
  assert.deepEqual(drag.position, { x: 3, y: 4 });
  assert.deepEqual(h.hub.registry.get('agent-1', pointerId).position, { x: 3, y: 4 });

  const move = await h.hub.perform('move', { pointerId, x: 5, y: 6 }, exec());
  assert.equal(move.ok, true);
  assert.deepEqual(move.position, { x: 5, y: 6 });
  assert.deepEqual(h.host.ops('pointer.move')[0].payload, { pointerId, x: 5, y: 6 });
  assert.equal(h.host.ops('pointer.move')[0].opts.timeoutMs, 4000);

  const posted = h.audit.entries.filter((e) => e.outcome === 'dispatched');
  assert.equal(posted.length, 3);
  for (const entry of posted) {
    assert.equal(entry.decision, 'allowed');
    assert.equal(entry.pointerId, pointerId);
    assert.equal(entry.color, 'cobalt');
  }
  assert.deepEqual(posted.map((e) => e.params.action), ['click', 'drag', 'move']);
  assert.equal(h.hub.pendingCount(), 0);
});
await test('host error -> {ok:false,code,error} with Chinese hint + failed audit; onWriteEnd still runs', async () => {
  const host = new FakeHost({ fail: { 'pointer.click': { code: 'OUT_OF_BOUNDS', message: 'point outside window', response: { ok: false, dispatched: false } } } });
  const h = makeHub({ host });
  const created = await h.hub.perform('create', createArgs, exec());
  h.audit.entries.length = 0;
  const r = await h.hub.perform('click', { pointerId: created.pointer.pointerId, x: 9999, y: 9999 }, exec());
  assert.equal(r.ok, false);
  assert.equal(r.code, 'OUT_OF_BOUNDS');
  assert.match(r.error, /坐标超出目标范围；窗口本地坐标以原始 GetWindowRect 为原点，不能直接套用可见截图像素/);
  assert.deepEqual(h.events.map((e) => e.type), ['start', 'end']);
  assert.equal(h.hub.pendingCount(), 0);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'failed');
  assert.equal(entry.outcome, 'not-dispatched');
  assert.equal(entry.code, 'OUT_OF_BOUNDS');
  assert.equal(entry.pointerId, created.pointer.pointerId);
  assert.equal(entry.color, 'cobalt');
  assert.deepEqual(h.hub.registry.get('agent-1', created.pointer.pointerId).position, { x: 0, y: 0 });
});

// ---------------------------------------------------------------- 5. official in-flight
console.log('\n[5] PointerHub: official cua in-flight wait');
await test('official write counts; our writes wait until finished resolves; observe/other-window do not block', async () => {
  const h = makeHub();
  await h.hub.attach();
  const created = await h.hub.perform('create', createArgs, exec());
  const pointerId = created.pointer.pointerId;
  h.host.calls.length = 0;

  // Observe method on the same window and a write on another window must not block us.
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'getState', target: { windowId: '1001' }, finished: Promise.resolve({}) });
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '9999' }, finished: Promise.resolve({}) });
  await tick(5);
  assert.equal(h.hub.officialPending('1001'), 0);
  assert.equal(h.hub.officialPending('9999'), 0);
  const quick = await h.hub.perform('move', { pointerId, x: 1, y: 1 }, exec());
  assert.equal(quick.ok, true);
  assert.equal(h.host.ops('pointer.move').length, 1);

  // Real official click in flight on our window. A real click is preceded by prepare (the overlay cue).
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const prepare1 = [...h.ctx.handlers.get('cua/operation-prepare')][0];
  prepare1({ sessionId: 'sess-1', windowId: '1001', input: { type: 'pointer', x: 5, y: 5, gesture: { kind: 'click', count: 1, holdMs: 40 } } });
  h.ctx.emit('cua/operation-submit', { sessionId: 'sess-1', method: 'click', target: { windowId: '1001' }, finished });
  assert.equal(h.hub.officialPending('1001'), 1);
  assert.equal(h.hub.officialPending(), 1);
  h.host.calls.length = 0;
  h.events.length = 0;

  const p1 = h.hub.perform('move', { pointerId, x: 10, y: 20 }, exec());
  const p2 = h.hub.perform('move', { pointerId, x: 30, y: 40 }, exec());
  await tick(60);
  assert.equal(h.host.ops('pointer.move').length, 0, 'no pointer write may dispatch while official is in flight');
  assert.equal(h.hub.pendingCount(), 2);
  assert.equal(h.events.filter((e) => e.type === 'start').length, 0);
  assert.equal((await h.hub.perform('list', {}, exec())).pointers[0].queueDepth, 2);

  finish({});
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(h.host.ops('pointer.move').length, 2);
  assert.equal(h.hub.officialPending('1001'), 0);
  assert.equal(h.hub.officialPending(), 0);
  assert.equal(h.hub.pendingCount(), 0);
  assert.equal(h.events.filter((e) => e.type === 'end').length, 2);
  await tick(10);
  assert.ok(h.host.ops('overlay.settle').some((c) => c.payload.slot === 'cua:sess-1:1001'));
});
await test('official wait timeout (injected 60ms) -> OFFICIAL_IN_FLIGHT, blocked audit, no host write', async () => {
  const h = makeHub({ officialWaitMs: 60 });
  await h.hub.attach();
  const created = await h.hub.perform('create', createArgs, exec());
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'drag', target: { windowId: '1001' }, finished });
  h.host.calls.length = 0;
  const move = await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 1, y: 2 }, exec());
  assert.equal(move.ok, false);
  assert.equal(move.code, 'OFFICIAL_IN_FLIGHT');
  assert.match(move.error, /目标窗口.*官方 cua 写操作/);
  assert.equal(h.host.ops('pointer.move').length, 0);
  assert.equal(h.events.length, 0);
  assert.equal(h.hub.pendingCount(), 0);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'blocked');
  assert.equal(entry.code, 'OFFICIAL_IN_FLIGHT');
  assert.equal(entry.outcome, 'blocked');
  assert.equal(entry.pointerId, created.pointer.pointerId);
  assert.equal(entry.color, 'cobalt');
  finish({});
  await tick(10);
  assert.equal(h.hub.officialPending('1001'), 0);
});
await test('abort signal interrupts the official wait with CANCELLED', async () => {
  const h = makeHub();
  await h.hub.attach();
  const created = await h.hub.perform('create', createArgs, exec());
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '1001' }, finished });
  h.host.calls.length = 0;
  const controller = new AbortController();
  const p = h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 1, y: 2 }, exec('agent-1', controller.signal));
  await tick(25);
  assert.equal(h.host.ops('pointer.move').length, 0);
  assert.equal(h.hub.pendingCount(), 1);
  controller.abort();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CANCELLED');
  assert.equal(h.host.ops('pointer.move').length, 0);
  assert.equal(h.hub.pendingCount(), 0);
  assert.equal(h.audit.entries.at(-1).decision, 'blocked');
  assert.equal(h.audit.entries.at(-1).code, 'CANCELLED');
  finish({});
  await tick(10);
  assert.equal(h.hub.officialPending('1001'), 0);
});
await test('isHalted is checked each wait round and interrupts the wait with HALTED_BY_USER', async () => {
  let halted = false;
  const h = makeHub({ halted: () => halted });
  await h.hub.attach();
  const created = await h.hub.perform('create', createArgs, exec());
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '1001' }, finished });
  h.host.calls.length = 0;
  const p = h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 1, y: 2 }, exec());
  await tick(20);
  halted = true;
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.code, 'HALTED_BY_USER');
  assert.equal(h.host.ops('pointer.move').length, 0);
  assert.equal(h.hub.pendingCount(), 0);
  finish({});
  await tick(10);
  assert.equal(h.hub.officialPending('1001'), 0);
});
await test('rejected finished still decrements the official counter', async () => {
  const h = makeHub();
  await h.hub.attach();
  const finished = Promise.reject(new Error('native failed'));
  finished.catch(() => {});
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '1001' }, finished });
  assert.equal(h.hub.officialPending('1001'), 1);
  await tick(10);
  assert.equal(h.hub.officialPending('1001'), 0);
});

// ---------------------------------------------------------------- 6. attach: overlay events + disposal
console.log('\n[6] PointerHub: attach / overlay / close / abortAll / dispose');
await test('attach is idempotent; prepare is synchronous, pointer-only, and only then lazily starts the host', async () => {
  const h = makeHub();
  const offs = h.hub.attach();
  assert.equal(Array.isArray(offs), true);
  assert.equal(offs.length, 4);
  assert.equal(h.hub.attach().length, 0);
  for (const name of ['cua/operation-submit', 'cua/operation-prepare', 'session/event', 'agent/disposed']) {
    assert.equal(h.ctx.count(name), 1, name);
  }
  const prepare = [...h.ctx.handlers.get('cua/operation-prepare')][0];
  assert.equal(prepare({ sessionId: 'sess-A', windowId: '2002', input: { type: 'key', key: 'secret-key' } }), undefined);
  assert.equal(prepare({ sessionId: 'sess-A', input: { type: 'pointer', x: 1, y: 2, gesture: { kind: 'move' } } }), undefined);
  await tick(15);
  assert.equal(h.host.ops('overlay.cue').length, 0);
  assert.equal(h.host.readyCalls, 0, 'non-pointer / windowless prepare must not start the helper');
  assert.equal(h.logs.some((l) => String(l.message).includes('secret-key')), false, 'key/text payloads must never be logged');

  const gesture = { kind: 'click', count: 1, holdMs: 40 };
  const returned = prepare({ sessionId: 'sess-A', windowId: 2002, input: { type: 'pointer', x: 10, y: 20, gesture } });
  assert.equal(returned, undefined, 'prepare listener must return synchronously (never a Promise)');
  await tick(20);
  const cues = h.host.ops('overlay.cue');
  assert.equal(cues.length, 1);
  assert.deepEqual(cues[0].payload, {
    slot: 'cua:sess-A:2002',
    hwnd: '2002',
    colorIndex: 0,
    x: 10,
    y: 20,
    gesture,
  });
  assert.ok(cues[0].opts.timeoutMs > 0);
});
await test('submit.finished settles the overlay using target.windowId ?? finished.windowId', async () => {
  const h = makeHub();
  await h.hub.attach();
  const prepare = [...h.ctx.handlers.get('cua/operation-prepare')][0];
  prepare({ sessionId: 'sess-A', windowId: '2002', input: { type: 'pointer', x: 1, y: 2, gesture: { kind: 'move' } } });
  await tick(15);
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 'sess-A', method: 'click', target: { windowId: '2002' }, finished });
  assert.equal(h.hub.officialPending('2002'), 1);
  finish({});
  await tick(20);
  assert.equal(h.hub.officialPending('2002'), 0);
  assert.deepEqual(h.host.ops('overlay.settle').map((c) => c.payload), [{ slot: 'cua:sess-A:2002' }]);

  // activate/show: target has no windowId. It never cues a pointer overlay (show/activate do not emit prepare with pointer input),
  // so finished.windowId 3003 has no cued slot and must NOT settle/start an overlay for it.
  h.ctx.emit('cua/operation-submit', { sessionId: 'sess-A', method: 'activate', target: { appName: '记事本' }, finished: Promise.resolve({ windowId: 3003 }) });
  await tick(20);
  assert.deepEqual(h.host.ops('overlay.settle').map((c) => c.payload), [{ slot: 'cua:sess-A:2002' }]);
  // A pointer-capable write that reported its window only on finished still settles when that slot was cued.
  prepare({ sessionId: 'sess-A', windowId: '3003', input: { type: 'pointer', x: 3, y: 4, gesture: { kind: 'move' } } });
  await tick(15);
  h.ctx.emit('cua/operation-submit', { sessionId: 'sess-A', method: 'show', target: { appName: '记事本' }, finished: Promise.resolve({ windowId: 3003 }) });
  await tick(20);
  assert.deepEqual(h.host.ops('overlay.settle').map((c) => c.payload), [{ slot: 'cua:sess-A:2002' }, { slot: 'cua:sess-A:3003' }]);
});
await test('turn/end clears only that session cua overlay slots; computer_mouse pointers survive', async () => {
  const h = makeHub();
  await h.hub.attach();
  const created = await h.hub.perform('create', createArgs, exec('agent-1'));
  const prepare = [...h.ctx.handlers.get('cua/operation-prepare')][0];
  prepare({ sessionId: 'agent-1', windowId: '1001', input: { type: 'pointer', x: 1, y: 2, gesture: { kind: 'move' } } });
  prepare({ sessionId: 'other-session', windowId: '2002', input: { type: 'pointer', x: 3, y: 4, gesture: { kind: 'move' } } });
  await tick(20);
  h.host.calls.length = 0;

  h.ctx.emit('session/event', { id: 'agent-1' }, { type: 'turn/end' });
  await tick(20);
  const clears = h.host.ops('overlay.clear');
  assert.deepEqual(clears.map((c) => c.payload), [{ slot: 'cua:agent-1:1001', graceful: true }]);
  assert.equal(h.host.ops('pointer.close').length, 0);
  assert.ok(h.hub.registry.get('agent-1', created.pointer.pointerId), 'turn/end must not remove computer_mouse pointers');
  assert.equal(h.hub.registry.listAll().length, 1);

  // Same turn/end again is a no-op (slot was already cleared); another session is untouched.
  h.ctx.emit('session/event', { id: 'agent-1' }, { type: 'turn/end' });
  h.ctx.emit('session/event', 'unknown', { type: 'turn/start' });
  await tick(15);
  assert.equal(h.host.ops('overlay.clear').length, 1);
  assert.ok((await h.hub.perform('list', {}, exec('other-session'))).ok);
});
await test('agent/disposed closes that agent pointers + clears its cua overlay slots', async () => {
  const h = makeHub();
  await h.hub.attach();
  const a = (await h.hub.perform('create', createArgs, exec('agent-1'))).pointer;
  const b = (await h.hub.perform('create', createArgs, exec('agent-2'))).pointer;
  const prepare = [...h.ctx.handlers.get('cua/operation-prepare')][0];
  prepare({ sessionId: 'agent-1', windowId: '1001', input: { type: 'pointer', x: 1, y: 2, gesture: { kind: 'move' } } });
  prepare({ sessionId: 'agent-2', windowId: '1001', input: { type: 'pointer', x: 5, y: 6, gesture: { kind: 'move' } } });
  await tick(20);
  h.host.calls.length = 0;

  h.ctx.emit('agent/disposed', { agent: { id: 'agent-1' } });
  await tick(20);
  assert.deepEqual(h.host.ops('pointer.close').map((c) => c.payload), [{ pointerId: a.pointerId }]);
  assert.deepEqual(h.host.ops('overlay.clear').map((c) => c.payload), [{ slot: 'cua:agent-1:1001', graceful:false }]);
  assert.equal(h.hub.registry.list('agent-1').length, 0);
  assert.equal(h.hub.registry.list('agent-2').length, 1);
  assert.equal(h.hub.registry.findById(a.pointerId), null);
  assert.ok(h.hub.registry.findById(b.pointerId));

  const stale = await h.hub.perform('move', { pointerId: a.pointerId, x: 1, y: 1 }, exec('agent-1'));
  assert.equal(stale.code, 'POINTER_NOT_FOUND');
  assert.equal(h.host.ops('pointer.move').length, 0);
  // agent-2 still works
  const ok = await h.hub.perform('move', { pointerId: b.pointerId, x: 7, y: 8 }, exec('agent-2'));
  assert.equal(ok.ok, true);
});
await test('close removes the pointer, calls pointer.close and no-ops on host failure (warning kept)', async () => {
  const h = makeHub();
  const created = await h.hub.perform('create', createArgs, exec());
  const pid = created.pointer.pointerId;
  h.audit.entries.length = 0;
  const closed = await h.hub.perform('close', { pointerId: pid }, exec());
  assert.equal(closed.ok, true);
  assert.equal(closed.pointer.pointerId, pid);
  assert.deepEqual(h.host.ops('pointer.close').map((c) => c.payload), [{ pointerId: pid, graceful: true }]);
  assert.equal(h.hub.registry.get('agent-1', pid), null);
  assert.equal(h.audit.entries.at(-1).outcome, 'closed');
  assert.equal(h.audit.entries.at(-1).pointerId, pid);
  assert.equal((await h.hub.perform('close', { pointerId: pid }, exec())).code, 'POINTER_NOT_FOUND');
  assert.equal((await h.hub.perform('close', {}, exec())).code, 'POINTER_NOT_FOUND');
  // other agent cannot close it
  const p2 = (await h.hub.perform('create', createArgs, exec())).pointer;
  assert.equal((await h.hub.perform('close', { pointerId: p2.pointerId }, exec('agent-2'))).code, 'POINTER_NOT_FOUND');
  assert.ok(h.hub.registry.get('agent-1', p2.pointerId));

  h.host.fail['pointer.close'] = { code: 'WORKER_DEAD', message: 'helper gone' };
  const r = await h.hub.perform('close', { pointerId: p2.pointerId }, exec());
  assert.equal(r.ok, true);
  assert.equal(h.hub.registry.get('agent-1', p2.pointerId), null);
  assert.match(String(r.warning), /pointerhost 关闭失败/);
  const entry = h.audit.entries.at(-1);
  assert.equal(entry.decision, 'failed');
  assert.equal(entry.outcome, 'failed');
});
async function paletteHarness() {
  const h = makeHub(); await h.hub.attach();
  const paint = async (sid, wid) => {
    h.ctx.emit('cua/operation-prepare', { sessionId: sid, windowId: wid,
      input: { type: 'pointer', x: 5, y: 6, gesture:{kind:'move'} } });
    await tick();
    return h.host.ops('overlay.cue').at(-1).payload.colorIndex;
  };
  const end = sid => h.ctx.emit('session/event', sid, {type:'turn/end'});
  return {h,paint,end};
}
await test('first official target always starts cobalt across independent turns regardless of session or handle', async () => {
  const {h,paint,end}=await paletteHarness();
  assert.equal(await paint('session-0','201'),0);
  end('session-0');
  assert.equal(await paint('session-8','988'),0);
  await h.hub.dispose();
});
await test('every complete round follows the same fixed sequence even when target and session order are reversed', async () => {
  const {h,paint,end}=await paletteHarness(), targets=['201','202','203','204','205','206','207','208'];
  const first=[],second=[];
  for (const id of targets) first.push(await paint('round-a',id));
  end('round-a');
  for (const id of [...targets].reverse()) second.push(await paint('round-b',id));
  assert.deepEqual(first,[0,1,2,3,4,5,6,7]); assert.deepEqual(second,first);
  await h.hub.dispose();
});
await test('explicit pointer lifetimes use the same deterministic sequence; a close and recreate is a new appearance', () => {
  const r=new PointerRegistry(); const create=id=>r.create('a',{windowId:id}).pointer;
  const close=p=>r.close('a',p.pointerId);
  const a=create('A'),b=create('B'),c=create('C'); assert.deepEqual([a,b,c].map(p=>p.colorIndex),[0,1,2]);
  [a,b,c].forEach(close);
  const cc=create('C'),bb=create('B'),aa=create('A'); assert.deepEqual([cc,bb,aa].map(p=>p.colorIndex),[0,1,2]);
  close(cc); assert.equal(r.get('a',bb.pointerId).colorIndex,1,'a still-live teal pointer never changes');
  assert.equal(create('new').colorIndex,0,'reuse the first free colour, not an old target preference');
});
await test('same-turn overlay settle/hide then show retains colour when other pointers disappear', async () => {
  const {h,paint,end}=await paletteHarness();
  assert.equal(await paint('s1','101'),0); assert.equal(await paint('s2','202'),1);
  h.ctx.emit('cua/operation-submit',{method:'click',sessionId:'s2',target:{windowId:'202'},finished:Promise.resolve({windowId:'202'})});
  await tick(); assert.ok(h.host.ops('overlay.settle').length);
  end('s1'); assert.equal(await paint('s2','202'),1);
  assert.equal(await paint('s3','303'),0,'earlier object finished and freed cobalt');
  await h.hub.dispose();
});
await test('official and explicit pointers share first-free order and do not take colours from earlier active objects', async () => {
  const {h,paint,end}=await paletteHarness();
  const fixed=await h.hub.perform('create',createArgs,exec()); assert.equal(fixed.pointer.colorIndex,0);
  assert.equal(await paint('a','202'),1); end('a');
  assert.equal(await paint('b','303'),1,'a previous active explicit pointer still owns cobalt across turns');
  await h.hub.perform('close',{pointerId:fixed.pointer.pointerId},exec());
  assert.equal(await paint('b','303'),1); assert.equal(await paint('b','404'),0);
  end('b'); const fresh=await h.hub.perform('create',{...createArgs,windowId:'303'},exec());
  assert.equal(fresh.pointer.colorIndex,0); await h.hub.dispose();
});
await test('renderer reset releases all official overlay bindings and keeps explicit pointer ownership intact', async () => {
  const {h,paint}=await paletteHarness();
  assert.equal(await paint('s','901'),0); assert.equal(await paint('s','902'),1);
  h.hub.clearOfficialCues(); assert.equal(await paint('other','902'),0);
  const p=await h.hub.perform('create',createArgs,exec()); assert.equal(p.pointer.colorIndex,1);
  h.hub.clearOfficialCues(); assert.equal(h.hub.registry.get('agent-1',p.pointer.pointerId).colorIndex,1);
  await h.hub.dispose();
});
await test('eight occupied colours keep the original COLOR_EXHAUSTED result and no native pointer.create is sent until a slot is released', async () => {
  const {h,paint}=await paletteHarness(); const colors=[];
  for(let i=0;i<8;i++)colors.push(await paint('s',String(200+i)));
  assert.deepEqual(colors,[0,1,2,3,4,5,6,7]);
  assert.equal(await paint('overflow','999'),0);
  const blocked=await h.hub.perform('create',createArgs,exec());
  assert.equal(blocked.code,'COLOR_EXHAUSTED'); assert.equal(h.host.ops('pointer.create').length,0);
  h.ctx.emit('session/event','s',{type:'turn/end'});
  const real=await h.hub.perform('create',createArgs,exec()); assert.equal(real.ok,true);
  assert.equal(real.pointer.colorIndex,1,'the only remaining live official colour is cobalt');
  await h.hub.dispose();
});
await test('abortAll clears virtual registry and overlay slots, not official counters; clearAll only when host was started', async () => {
  const fresh = makeHub();
  const noop = await fresh.hub.abortAll('nothing-started');
  assert.equal(noop.ok, true);
  assert.equal(fresh.host.calls.length, 0);
  assert.equal(fresh.host.readyCalls, 0);

  const h = makeHub();
  await h.hub.attach();
  const created = await h.hub.perform('create', createArgs, exec());
  const prepare = [...h.ctx.handlers.get('cua/operation-prepare')][0];
  prepare({ sessionId: 'sess-A', windowId: '1001', input: { type: 'pointer', x: 1, y: 2, gesture: { kind: 'move' } } });
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 'sess-A', method: 'click', target: { windowId: '1001' }, finished });
  await tick(20);
  h.host.calls.length = 0;
  const r = await h.hub.abortAll('esc');
  assert.equal(r.ok, true);
  assert.equal(r.pointers, 1);
  assert.equal(h.hub.registry.listAll().length, 0);
  assert.equal(h.hub.officialPending(), 1);
  assert.equal(h.host.ops('clearAll').length, 1);
  const stale = await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 1, y: 2 }, exec());
  assert.equal(stale.code, 'POINTER_NOT_FOUND');
  // overlay slots were dropped by abortAll: a later turn/end sends no more clears.
  const clearsBefore = h.host.ops('overlay.clear').length;
  h.ctx.emit('session/event', { id: 'sess-A' }, { type: 'turn/end' });
  await tick(15);
  assert.equal(h.host.ops('overlay.clear').length, clearsBefore);
  finish({});
  await tick(10);
  assert.equal(h.hub.officialPending(), 0);

  // A failing clearAll is swallowed.
  const h2 = makeHub({ host: new FakeHost({ fail: { clearAll: { code: 'WORKER_DEAD', message: 'gone' } } }) });
  await h2.hub.perform('create', createArgs, exec());
  const r2 = await h2.hub.abortAll('test');
  assert.equal(r2.ok, true);
  assert.equal(h2.hub.registry.listAll().length, 0);
});
await test('dispose unsubscribes, aborts everything, stops the host; safe to call twice', async () => {
  const h = makeHub();
  h.hub.attach();
  await h.hub.perform('create', createArgs, exec());
  await h.hub.dispose();
  assert.equal(h.host.ops('clearAll').length, 1);
  assert.equal(h.host.stopped, 1);
  assert.equal(h.hub.registry.listAll().length, 0);
  for (const name of ['cua/operation-submit', 'cua/operation-prepare', 'session/event', 'agent/disposed']) {
    assert.equal(h.ctx.count(name), 0, name);
  }
  const callsBefore = h.host.calls.length;
  h.ctx.emit('cua/operation-prepare', { sessionId: 'x', windowId: '1', input: { type: 'pointer', x: 1, y: 2, gesture: { kind: 'move' } } });
  h.ctx.emit('cua/operation-submit', { sessionId: 'x', method: 'click', target: { windowId: '1' }, finished: Promise.resolve({}) });
  await tick(20);
  assert.equal(h.host.calls.length, callsBefore);
  assert.equal(h.host.ops('overlay.cue').length, 0);
  await h.hub.dispose();
});

// ---------------------------------------------------------------- 7. host client (fake node helper)
console.log('\n[7] PointerHostClient (fake Node helper)');
const helperDir = mkdtempSync(join(tmpdir(), 'yuping-pointer-hub-'));
const helperPath = join(helperDir, 'fake-pointerhost.mjs');
const startsLog = join(helperDir, 'starts.log');
writeFileSync(helperPath, [
  "import { appendFileSync } from 'node:fs';",
  "import readline from 'node:readline';",
  `appendFileSync(${JSON.stringify(startsLog)}, process.pid + '\\n');`,
  "process.stderr.write('fake-stderr-line\\n');",
  "process.stdout.write('this is not json\\n');",
  "const reply = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
  "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
  "const pending = new Map();",
  "rl.on('line', (line) => {",
  "  let req; try { req = JSON.parse(line); } catch { return; }",
  "  switch (req.op) {",
  "    case 'hello': reply({ id: req.id, ok: true, protocol: 1, pid: process.pid, scopedCancellation: true }); break;",
  "    case 'echo': reply({ id: req.id, ok: true, echo: req.value, gotOp: req.op }); break;",
  "    case 'fail': reply({ id: req.id, ok: false, code: 'WINDOW_GONE', message: '窗口不存在' }); break;",
  "    case 'split': { const s = JSON.stringify({ id: req.id, ok: true, split: true }); process.stdout.write(s.slice(0, 8)); setTimeout(() => process.stdout.write(s.slice(8) + '\\n'), 15); break; }",
  "    case 'split-utf8': { const b = Buffer.from(JSON.stringify({ id: req.id, ok: false, code: 'WINDOW_GONE', message: '中' }) + '\\n'); const i = b.indexOf(Buffer.from('中')) + 1; process.stdout.write(b.subarray(0, i)); setTimeout(() => process.stdout.write(b.subarray(i)), 30); break; }",
  "    case 'two': { const a = JSON.stringify({ id: req.id, ok: true, first: true }); process.stdout.write(a + '\\n' + JSON.stringify({ id: 999999, ok: true }) + '\\n'); break; }",
  "    case 'pointer.create': reply({ id: req.id, ok: true, windowTitle: 'Fixture' }); break;",
  "    case 'pointer.inspect': reply({ id: req.id, ok: true, windowTitle: 'Fixture', width: 200, height: 100 }); break;",
  "    case 'pointer.click': { const t = setTimeout(() => { pending.delete(req.id); reply({id:req.id,ok:true,posted:true,messages:3}); }, req.holdMs); pending.set(req.id,t); break; }",
  "    case 'pointer.cancel': { const t = pending.get(req.requestId); if (t) { clearTimeout(t); pending.delete(req.requestId); reply({id:req.requestId,ok:false,code:'CANCELLED',posted:true,releasePosted:true}); } reply({id:req.id,ok:true,found:!!t}); break; }",
  "    case 'pointer.close': if (!req.fixtureIgnore) reply({ id: req.id, ok: true }); break;",
  "    case 'slow': break;",

  "    case 'die': process.exit(3); break;",
  "    case 'shutdown': reply({ id: req.id, ok: true }); setTimeout(() => process.exit(0), 10); break;",
  "    default: reply({ id: req.id, ok: true, op: req.op });",
  "  }",
  "});",
  "process.stdin.on('end', () => process.exit(0));",
  '',
].join('\n'));
const startCount = () => { try { return readFileSync(startsLog, 'utf8').split(/\r?\n/).filter(Boolean).length; } catch { return 0; } };

await test('ensureReady shares one spawn; hello protocol check; echo keeps client id; partial line + multi-line stdout; error response', async () => {
  const logs = [];
  const client = new PointerHostClient({ exePath: helperPath, logger: (message, level) => logs.push({ message, level }), timeoutMs: 2000 });
  try {
    await assert.rejects(() => client.request('echo', { value: 1 }), (e) => e instanceof PointerHostError && e.code === 'WORKER_DEAD');
    assert.equal(client.running, false);
    const [pid1, pid2] = await Promise.all([client.ensureReady(), client.ensureReady()]);
    assert.equal(pid1, pid2);
    assert.ok(Number.isInteger(pid1) && pid1 > 0);
    assert.equal(client.running, true);
    assert.equal(await client.ensureReady(), pid1);
    assert.equal(startCount(), 1, 'concurrent ensureReady must share one spawn/handshake');

    const echo = await client.request('echo', { value: 42, id: 999 });
    assert.equal(echo.ok, true);
    assert.equal(echo.echo, 42);
    const split = await client.request('split');
    assert.equal(split.split, true);
    await assert.rejects(() => client.request('split-utf8'), e => e.code === 'WINDOW_GONE' && e.message === '中');
    const two = await client.request('two');
    assert.equal(two.first, true);
    await assert.rejects(() => client.request('fail'), (e) => e instanceof PointerHostError && e.code === 'WINDOW_GONE' && e.message.includes('窗口不存在'));
    await tick(30);
    assert.ok(logs.some((l) => String(l.message).includes('fake-stderr-line')), 'stderr is forwarded to the logger');
    assert.ok(logs.some((l) => String(l.message).includes('非 JSON')), 'non-JSON stdout lines are ignored with a log');
    assert.equal((await client.request('echo', { value: 'still-alive' })).echo, 'still-alive');
  } finally {
    await client.stop();
  }
  assert.equal(client.running, false);
});
await test('request timeout kills the helper (WORKER_TIMEOUT) and the next ensureReady restarts it', async () => {
  const logs = [];
  const client = new PointerHostClient({ exePath: helperPath, logger: (message, level) => logs.push({ message, level }), timeoutMs: 1500 });
  try {
    const pid1 = await client.ensureReady();
    await assert.rejects(() => client.request('slow', {}, { timeoutMs: 80 }), (e) => e instanceof PointerHostError && e.code === 'WORKER_TIMEOUT');
    assert.ok(await waitFor(() => !client.running), 'timed-out helper must be killed');
    const pid2 = await client.ensureReady();
    assert.notEqual(pid2, pid1);
    assert.equal((await client.request('echo', { value: 'restarted' })).echo, 'restarted');
    assert.ok(logs.some((l) => String(l.message).includes('超时')));
  } finally {
    await client.stop();
  }
});
await test('worker exit rejects pending with WORKER_DEAD; request without ready rejects; ensureReady restarts', async () => {
  const client = new PointerHostClient({ exePath: helperPath, logger: () => {}, timeoutMs: 1500 });
  try {
    const pid1 = await client.ensureReady();
    await assert.rejects(() => client.request('die'), (e) => e instanceof PointerHostError && e.code === 'WORKER_DEAD');
    assert.ok(await waitFor(() => !client.running));
    await assert.rejects(() => client.request('echo', { value: 1 }), (e) => e.code === 'WORKER_DEAD');
    const pid2 = await client.ensureReady();
    assert.notEqual(pid2, pid1);
    assert.equal((await client.request('echo', { value: 2 })).echo, 2);
  } finally {
    await client.stop();
  }
});
await test('stop rejects a pending request with WORKER_DEAD, sends shutdown and is idempotent', async () => {
  const client = new PointerHostClient({ exePath: helperPath, logger: () => {}, timeoutMs: 5000 });
  await client.ensureReady();
  const slow = client.request('slow', {}).catch((error) => error);
  await tick(20);
  await client.stop();
  const slowError = await slow;
  assert.ok(slowError instanceof PointerHostError);
  assert.equal(slowError.code, 'WORKER_DEAD');
  assert.equal(client.running, false);
  await client.stop();
  assert.equal(client.running, false);
});
await test('spawn failure rejects WORKER_DEAD and can be retried', async () => {
  const client = new PointerHostClient({ exePath: join(helperDir, 'definitely-missing-helper.exe'), logger: () => {}, timeoutMs: 500 });
  await assert.rejects(() => client.ensureReady(), (e) => e instanceof PointerHostError && e.code === 'WORKER_DEAD');
  assert.equal(client.running, false);
  await assert.rejects(() => client.ensureReady(), (e) => e instanceof PointerHostError && e.code === 'WORKER_DEAD');
});

// ---------------------------------------------------------------- 8. tool + prompt
console.log('\n[8] computer_mouse tool + prompt gating');
await test('registerPointerTools returns [] without deps.pointers and never touches ctx.tools', async () => {
  const registered = [];
  const ctx = { tools: { register: (tool) => { registered.push(tool); return () => {}; } } };
  assert.deepEqual(registerPointerTools(ctx, {}), []);
  assert.deepEqual(registerPointerTools(ctx, { pointers: undefined }), []);
  assert.deepEqual(registerPointerTools(ctx), []);
  assert.equal(registered.length, 0);
  assert.equal(typeof registerYupingTools, 'function');
});
await test('registerPointerTools registers one computer_mouse defineTool with the contract parameters', async () => {
  const registered = [];
  let disposerCalled = 0;
  const ctx = { tools: { register: (tool) => { registered.push(tool); return () => { disposerCalled += 1; }; } } };
  const pointers = { perform: async (action, args, execution) => ({ ok: true, action, args, agentId: execution?.agent?.id }) };
  const disposers = registerPointerTools(ctx, { pointers });
  assert.equal(registered.length, 1);
  assert.equal(disposers.length, 1);
  const tool = registered[0];
  assert.equal(tool.name, 'computer_mouse');
  assert.equal(tool.timeoutMs, 30000);
  assert.deepEqual(tool.parameters.action.enum, ['create', 'list', 'move', 'click', 'drag', 'scroll', 'close', 'parallel', 'parallelInput']);
  assert.equal(tool.parameters.actions.type, 'array');
  assert.equal(tool.parameters.inputs.type, 'array', 'parallelInput must keep its own fields');
  assert.deepEqual(Object.keys(tool.parameters.inputs.items.properties).sort(), ['appHandle','elementId','name','replace','text','windowId']);
  assert.equal(tool.parameters.inputs.items.properties.replace.type, 'boolean');
  assert.equal(Object.hasOwn(tool.parameters.inputs.items.properties.replace, 'required'), false);
  assert.equal(tool.isConcurrencySafe, undefined, 'DSH must not run arbitrary mixed calls concurrently');
  assert.equal(tool.parameters.action.required, true);
  assert.deepEqual(tool.parameters.action.type, 'string');
  assert.equal(tool.parameters.x.type, 'number');
  assert.equal(tool.parameters.y.type, 'number');
  assert.equal(tool.parameters.fromX.type, 'number');
  assert.equal(tool.parameters.toY.type, 'number');
  assert.equal(tool.parameters.clickCount.type, 'integer');
  assert.equal(tool.parameters.holdMs.type, 'integer');
  assert.equal(tool.parameters.durationMs.type, 'integer');
  assert.deepEqual(tool.parameters.button.enum, ['left', 'right', 'middle']);
  for (const key of ['appHandle', 'windowId', 'pointerId']) assert.equal(tool.parameters[key].type, 'string', key);
  assert.match(tool.description, /PostMessage/);
  assert.match(tool.description, /does not move the system cursor or request foreground focus/i);
  assert.match(tool.description, /window-local physical pixels/);
  assert.match(tool.description, /MULTI_POINTER_DISABLED/);
  assert.match(tool.description, /create/);
  assert.doesNotMatch(tool.description, /已实现 WPF/);
  const out = await tool.execute({ action: 'click', pointerId: 'mp_x', x: 1, y: 2 }, { agent: { id: 'agent-9' } });
  assert.equal(typeof out, 'string');
  assert.ok(out.startsWith('computer_mouse click 已提交'));
  assert.ok(out.includes('posted=false'));
  disposers[0]();
  assert.equal(disposerCalled, 1);
});
await test('formatMouseResult: success lists pointerId/colorName/windowId/position/posted/messages + verification note; failure is [CODE] message', () => {
  const pointer = { pointerId: 'mp_12345678', colorName: 'teal', colorIndex: 1, windowId: '1001', appName: '记事本' };
  const click = formatMouseResult('click', { ok: true, pointer, posted: true, messages: 3, position: { x: 12, y: 34 } });
  for (const fragment of ['pointerId=mp_12345678', 'colorName=teal', 'windowId=1001', 'position=(12,34)', 'posted=true', 'messages=3']) {
    assert.ok(click.includes(fragment), `missing ${fragment}`);
  }
  assert.match(click, /posted=true.*已投递.*不代表控件已响应.*(复核|重新观察)/);
  const create = formatMouseResult('create', { ok: true, pointer });
  assert.ok(create.includes('pointerId=mp_12345678') && create.includes('colorName=teal') && create.includes('windowId=1001'));
  const list = formatMouseResult('list', { ok: true, pointers: [{ pointerId: 'mp_12345678', colorName: 'teal', colorIndex: 1, windowId: '1001', appName: '记事本', state: 'ready', position: { x: 12, y: 34 } }] });
  assert.ok(list.includes('mp_12345678') && list.includes('teal') && list.includes('1001'));
  assert.ok(formatMouseResult('list', { ok: true, pointers: [] }).includes('没有虚拟鼠标'));
  const failure = formatMouseResult('move', { ok: false, code: 'MULTI_POINTER_DISABLED', error: '多路虚拟鼠标未开启' });
  assert.equal(failure, '[MULTI_POINTER_DISABLED] 多路虚拟鼠标未开启');
  assert.equal(formatMouseResult('move', { ok: false, code: 'POINTER_NOT_FOUND' }), '[POINTER_NOT_FOUND] 鼠标操作失败（没有返回错误说明）。');
});
await test('foreground pointer mode still allows background PostMessage writes (keeps readOnly/halted guards)', async () => {
  let haltedFlag = false;
  const h = makeHub({ halted: () => haltedFlag });
  h.store.pointerMode = 'foreground';
  assert.equal((await h.hub.perform('create', createArgs, exec())).ok, true, 'create stays available in foreground mode');
  const pointerId = h.hub.registry.list('agent-1')[0].pointerId;
  for (const [action, args] of [
    ['move', { pointerId, x: 10, y: 10 }],
    ['click', { pointerId, x: 10, y: 10 }],
    ['drag', { pointerId, fromX: 10, fromY: 10, toX: 40, toY: 40 }],
    ['scroll', { pointerId, x: 10, y: 10, deltaLinesY: -2 }],
  ]) {
    const before = h.host.calls.filter((c) => c.op === `pointer.${action}`).length;
    const r = await h.hub.perform(action, args, exec());
    assert.equal(r.ok, true, `${action} must stay allowed in foreground mode`);
    assert.equal(h.host.calls.filter((c) => c.op === `pointer.${action}`).length, before + 1, `${action} reaches background host`);
    assert.equal(h.audit.entries.at(-1).decision, 'allowed');
  }
  h.store.readOnly = true;
  const ro = await h.hub.perform('click', { pointerId, x: 10, y: 10 }, exec());
  assert.equal(ro.ok, false);
  assert.equal(ro.code, 'READ_ONLY_MODE');
  h.store.readOnly = false;
  haltedFlag = true;
  const halted = await h.hub.perform('click', { pointerId, x: 10, y: 10 }, exec());
  assert.equal(halted.ok, false);
  assert.equal(halted.code, 'HALTED_BY_USER');
  haltedFlag = false;
  h.store.pointerMode = 'background';
  assert.equal((await h.hub.perform('click', { pointerId, x: 10, y: 10 }, exec())).ok, true, 'background mode writes');
  h.store.pointerMode = 'auto';
  assert.equal((await h.hub.perform('move', { pointerId, x: 11, y: 11 }, exec())).ok, true, 'auto is a background mode');
});
await test('create response windowTitle feeds the risk guard; custom keyword in title triggers confirm', async () => {
  const asks = [];
  const userQuestions = { ask: async (q) => { asks.push(q); return { answers: [{ selected: ['拒绝'] }] }; } };
  const host = new FakeHost();
  host.onRequest = async (op, payload) => {
    if (op === 'pointer.create') return { ok: true, pid: 1, windowTitle: '  订单审核 - 机密KEY  ' };
    return undefined;
  };
  const h = makeHub({ host, userQuestions, customKeywords: ['机密key'] });
  const created = await h.hub.perform('create', createArgs, exec());
  assert.equal(created.ok, true);
  assert.equal(created.pointer.windowTitle, '订单审核 - 机密KEY');
  const denied = await h.hub.perform('click', { pointerId: created.pointer.pointerId, x: 5, y: 5 }, exec());
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'USER_DENIED_HIGH_RISK');
  assert.equal(asks.length, 1, 'title keyword must reach the confirmation card');
  assert.match(asks[0].questions[0].question, /命中自定义高危关键词/);
  assert.equal(host.ops('pointer.click').length, 0, 'denied click must not reach the host');
});
await test('pointer guidance requires both an enabled feature and a scope that selected it', async () => {
  let section; const agent={}, other={};
  const names=new Set(['computer_find','computer_mouse']);
  const ctx={systemPrompt:{section:s=>{section=s;return ()=>{};}}};
  const store={multiPointer:false,scenarioBatches:true};
  const visible=(scope)=>scope===agent?names:new Set();
  registerYupingPrompt(ctx,{store,toolVisibility:s=>({mode:s===agent?'expert':'chat',names:visible(s)})});
  const text=(scope=agent)=>section.text({scope});
  assert(!text().includes('computer_mouse'));
  assert.match(text(), /Execution preference \(multi-step\)/);
  assert.doesNotMatch(text(), /withScene|scene\.next|verifiedAction/);
  store.multiPointer=true; assert(text().includes('computer_mouse') && text().includes('PostMessage'));
  assert.equal(text(other), '');
  names.delete('computer_mouse'); assert(!text().includes('computer_mouse'));
  names.add('computer_mouse');store.scenarioBatches=false;
  assert(text().includes('computer_mouse') && text().includes('Execution preference (conservative single-step)') && !text().includes('Execution preference (multi-step)'));
});

await test('pointer discovery shares a turn reservation with window selection and never generates input', async () => {
  const h = makeHub();
  h.hub.attach();
  const starts = [];
  const ready = h.host.ensureReady.bind(h.host);
  h.host.ensureReady = options => { starts.push(options); return ready(); };
  for (const flags of [{multiPointer:false},{multiPointer:true,winAnimOn:false},{winAnimOn:true,readOnly:true}]) {
    Object.assign(h.store, flags);
    h.hub.preparePointerTurn('skip');
    await tick(5);
    assert.equal(starts.length,0);
  }
  h.store.readOnly = false;
  h.hub.preparePointerTurn('warm');
  h.hub.preparePointerTurn('warm');
  assert.equal(starts.length,0);
  h.ctx.emit('cua/operation-submit', {sessionId:'warm',method:'getApp',finished:Promise.resolve({})});
  assert.ok(await waitFor(()=>h.host.ops('overlay.reserve').length===1));
  assert.deepEqual(starts,[{warmOverlay:true}]);
  h.ctx.emit('session/event','warm',{type:'turn/end'});
  assert.ok(await waitFor(()=>h.host.ops('overlay.reserve').length===2));
  assert.deepEqual(h.host.ops('overlay.reserve').map(c=>c.payload.enabled),[true,false]);
  assert.equal(h.host.ops('pointer.create').length,0);
  assert.equal(h.host.ops('overlay.cue').length,0);
  await h.hub.dispose();
});
await test('application selection schedules one asynchronous, target-free warmup, without waiting for a click', async () => {
  for (const enabled of [false, true]) {
    const h = makeHub();
    Object.assign(h.store, { multiPointer: enabled, parallelWindows: enabled });
    h.hub.attach();
    const starts = [];
    const ready = h.host.ensureReady.bind(h.host);
    h.host.ensureReady = options => { starts.push(options); return ready(); };
    const submit = method => h.ctx.emit('cua/operation-submit', {sessionId:'warm', method, finished:Promise.resolve({})});
    submit('getApp');
    submit('listWindows');
    assert.equal(starts.length, 0);
    assert.ok(await waitFor(() => starts.length === 1));
    assert.deepEqual(starts, [{warmOverlay:true}]);
    const reservations = () => h.host.ops('overlay.reserve').map(c => c.payload.enabled);
    assert.deepEqual(reservations(), [true]);
    h.ctx.emit('cua/operation-submit', {sessionId:'second', method:'getApp', finished:Promise.resolve({})});
    h.ctx.emit('session/event', 'warm', {type:'turn/end'});
    await tick(5);
    assert.deepEqual(reservations(), [true]);
    h.ctx.emit('agent/disposed', {agent:{id:'second'}});
    await tick(5);
    assert.deepEqual(reservations(), [true, false]);
    submit('getApp');
    assert.ok(await waitFor(() => reservations().length === 3));
    h.ctx.emit('session/event', 'warm', {type:'turn/end'});
    await tick(5);
    assert.deepEqual(reservations(), [true, false, true, false]);
    assert.equal(h.host.ops('overlay.cue').length, 0);
    await h.hub.dispose();
  }
});
await test('later turns only reacquire a running renderer on targeted activity, once per turn', async () => {
  for (const enabled of [false, true]) {
    const h = makeHub();
    Object.assign(h.store, { multiPointer: enabled, parallelWindows: enabled });
    h.hub.attach();
    const submit = (method, target) => h.ctx.emit('cua/operation-submit', {
      sessionId: 'existing', method, target, finished: Promise.resolve({}),
    });
    const turn = type => h.ctx.emit('session/event', 'existing', { type });
    const flags = () => h.host.ops('overlay.reserve').map(c => c.payload.enabled);
    submit('getApp');
    assert.ok(await waitFor(() => flags().length === 1));
    turn('turn/end');
    assert.ok(await waitFor(() => flags().length === 2));
    turn('turn/start');
    submit('getCapabilities');
    submit('screenshot');
    await tick(10);
    assert.deepEqual(flags(), [true, false]);
    turn('turn/end');
    for (const method of ['getState', 'screenshot', 'click']) {
      turn('turn/start');
      const n = flags().length;
      for (let i = 0; i < 3; i++) submit(method, { windowId: '55' });
      assert.ok(await waitFor(() => flags().length === n + 1));
      turn('turn/end');
      assert.ok(await waitFor(() => flags().length === n + 2));
      assert.deepEqual(flags().slice(n), [true, false]);
    }
    assert.equal(h.host.ops('overlay.cue').length, 0);
    assert.equal(h.host.ops('pointer.click').length, 0);
    await h.hub.dispose();
  }
});
await test('turn end during a cold handshake drops the unused surface only after ready', async () => {
  const h = makeHub();
  const gate = Promise.withResolvers();
  h.host.ensureReady = async () => { h.host.running = true; await gate.promise; };
  h.hub.attach();
  h.ctx.emit('cua/operation-submit', {sessionId:'short',method:'getApp',finished:Promise.resolve({})});
  assert.ok(await waitFor(() => h.host.running));
  h.ctx.emit('session/event', 'short', {type:'turn/end'});
  assert.equal(h.host.calls.length, 0);
  gate.resolve();
  assert.ok(await waitFor(() => h.host.ops('overlay.reserve').length === 1));
  assert.equal(h.host.ops('overlay.reserve')[0].payload.enabled, false);
  await h.hub.dispose();
});
await test('read-only or revoked app selection never starts a renderer', async () => {
  for (const readOnly of [false, true]) {
    const h = makeHub({readOnly});
    h.hub.attach();
    h.ctx.emit('cua/operation-submit', { sessionId:'warm', method:'getApp', finished:Promise.resolve({}) });
    if (!readOnly) h.hub.clearOfficialCues();
    await tick(20);
    assert.equal(h.host.readyCalls, 0);
    await h.hub.dispose();
  }
});
await test('ordinary CUA first click and burst are independent of multi-pointer settings', async () => {
  for (const enabled of [false, true]) {
    const h = makeHub();
    Object.assign(h.store, { multiPointer: enabled, parallelWindows: enabled });
    h.hub.attach();
    for (let x = 1; x <= 21; x++) {
      h.ctx.emit('cua/operation-prepare', {
        sessionId: 'ordinary', windowId: '55',
        input: { type: 'pointer', x, y: 12, gesture: { kind: 'click', count: 1, holdMs: 0 } },
      });
    }
    h.ctx.emit('session/event', 'ordinary', { type: 'turn/end' });
    assert.ok(await waitFor(() => h.host.ops('overlay.clear').length === 1));
    const cues = h.host.ops('overlay.cue');
    assert.deepEqual(cues.map(c => c.payload.x), Array.from({ length: 21 }, (_, i) => i + 1));
    assert.ok(cues.every(c => c.payload.slot === 'cua:ordinary:55'));
    assert.equal(h.host.ops('overlay.clear')[0].payload.graceful, true);
    assert.equal(h.host.ops('pointer.click').length, 0);
    await h.hub.dispose();
  }
});
await test('fractional CUA positions are rounded for drawing only', async () => {
  const h = makeHub();
  h.hub.attach();
  const input = {type:'pointer',x:10.6,y:8.2,gesture:{kind:'drag',toX:6.3,toY:5.8,durationMs:70.5}};
  h.ctx.emit('cua/operation-prepare',{sessionId:'qa',windowId:'12',input});
  await tick(15);
  const {x,y,gesture} = h.host.ops('overlay.cue')[0].payload;
  assert.deepEqual([x,y,gesture.toX,gesture.toY,gesture.durationMs],[11,8,6,6,71]);
  assert.equal(input.gesture.toX,6.3);
  await h.hub.dispose();
});
await test('popup and completed input share a slot without forwarding any text', async () => {
  const h = makeHub();
  await h.hub.attach();
  h.hub.popupCue('qa', '55', 10, 15, 'click');
  h.ctx.emit('cua/operation-submit', { sessionId:'qa', method:'setValue', target:{windowId:'55'},
    finished:Promise.resolve({visualHint:{space:'target',child:'22',x:0,y:0,gesture:{kind:'move'},text:'private'}}) });
  await tick(20);
  const cues = h.host.ops('overlay.cue').map(c=>c.payload);
  assert.deepEqual(cues.map(c=>c.space), ['client','target']);
  assert.equal(cues[0].slot, cues[1].slot);
  assert.equal(cues[1].child, '22');
  assert.equal(h.hub.visualStatus().accepted, 2);
  assert(!JSON.stringify(cues).includes('private'));
  await h.hub.dispose();
});

// ---------------------------------------------------------------- 9. audit follow-ups
console.log('\n[9] PointerHub: audit follow-ups');
await test('observe-only official finished never settles or starts pointerhost; cued slot does', async () => {
  const h = makeHub();
  await h.hub.attach();
  h.ctx.emit('cua/operation-submit', { sessionId: 'obs', method: 'getState', target: { windowId: '55' }, finished: Promise.resolve({}) });
  h.ctx.emit('cua/operation-submit', { sessionId: 'obs', method: 'screenshot', target: { windowId: '55' }, finished: Promise.resolve({}) });
  await tick(20);
  assert.equal(h.host.ops('overlay.settle').length, 0, 'no cued overlay -> no settle');
  assert.equal(h.host.readyCalls, 0, 'observation must not start pointerhost');
  assert.equal(h.host.calls.length, 0);
});
await test('late official finished after dispose does not respawn pointerhost', async () => {
  const h = makeHub();
  await h.hub.attach();
  const prepare = [...h.ctx.handlers.get('cua/operation-prepare')][0];
  prepare({ sessionId: 's1', windowId: '1001', input: { type: 'pointer', x: 5, y: 5, gesture: { kind: 'click', count: 1, holdMs: 40 } } });
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 's1', method: 'click', target: { windowId: '1001' }, finished });
  await tick(15);
  await h.hub.dispose();
  const callsAfterStop = h.host.calls.length;
  const readyAfterStop = h.host.readyCalls;
  finish({});
  await tick(25);
  assert.equal(h.host.calls.length, callsAfterStop, 'no new host request may be issued after dispose');
  assert.equal(h.host.readyCalls, readyAfterStop, 'pointerhost must not be ensured/restarted after dispose');
  const write = await h.hub.perform('move', { pointerId: 'x', x: 1, y: 1 }, exec());
  assert.equal(write.ok, false);
  assert.equal(write.code, 'POINTER_NOT_FOUND');
});
await test('windowless official write counts globally and blocks pointer writes until finished; rejected finished decrements', async () => {
  const h = makeHub({ officialWaitMs: 70 });
  await h.hub.attach();
  const created = await h.hub.perform('create', createArgs, exec());
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'typeText', target: { appId: 'app-1', appName: 'Notepad' }, finished });
  assert.equal(h.hub.officialPending(), 1, 'application-level write counted globally');
  assert.equal(h.hub.officialPending('1001'), 1, 'unspecified app yields to any application-level official write');
  assert.equal(h.hub.officialPending('1001', 'app-1'), 1, 'same-app write yields to application-level official write');
  assert.equal(h.hub.officialPending('1001', 'app-2'), 1, 'windowless typeText is system input and blocks unrelated apps');
  h.host.calls.length = 0;
  const blocked = await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 1, y: 1 }, exec());
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'OFFICIAL_IN_FLIGHT');
  assert.equal(h.host.ops('pointer.move').length, 0);
  finish({});
  await tick(15);
  assert.equal(h.hub.officialPending(), 0);
  assert.equal((await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 1, y: 1 }, exec())).ok, true);

  let finishOtherApp;
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'typeText', target: { appId: 'app-2', appName: 'Other' }, finished: new Promise((r) => { finishOtherApp = r; }) });
  const otherBlocked = await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 2, y: 2 }, exec());
  assert.equal(otherBlocked.ok, false, 'windowless typeText without useSystemInput blocks other apps');
  assert.equal(otherBlocked.code, 'OFFICIAL_IN_FLIGHT');
  finishOtherApp({});
  await tick(15);
  assert.equal(h.hub.officialPending(), 0);

  let finishExplicitLocal;
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'typeText', useSystemInput: false, target: { appId: 'app-2', appName: 'Other' }, finished: new Promise((r) => { finishExplicitLocal = r; }) });
  assert.equal((await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 2, y: 2 }, exec())).ok, true, 'explicit useSystemInput:false stays app-scoped');
  finishExplicitLocal({});
  await tick(15);
  assert.equal(h.hub.officialPending(), 0);

  let finishSys;
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'pressKey', useSystemInput: true, target: { appId: 'app-2', appName: 'Other' }, finished: new Promise((r) => { finishSys = r; }) });
  const sysBlocked = await h.hub.perform('move', { pointerId: created.pointer.pointerId, x: 3, y: 3 }, exec());
  assert.equal(sysBlocked.ok, false, 'windowless useSystemInput write blocks all apps');
  assert.equal(sysBlocked.code, 'OFFICIAL_IN_FLIGHT');
  finishSys({});
  await tick(15);

  const rejected = Promise.reject(new Error('nope'));
  rejected.catch(() => {});
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'pressKey', target: { appName: 'Notepad' }, finished: rejected });
  assert.equal(h.hub.officialPending(), 1);
  await tick(15);
  assert.equal(h.hub.officialPending(), 0, 'rejected windowless finished decrements');
});
await test('old and new official operations count independently across a virtual reset', async () => {
  const h = makeHub({ officialWaitMs: 60 });
  await h.hub.attach();
  const created = await h.hub.perform('create', createArgs, exec());
  let finishOld;
  const oldFinished = new Promise((resolve) => { finishOld = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '1001' }, finished: oldFinished });
  await h.hub.abortAll('test');
  const again = await h.hub.perform('create', createArgs, exec());
  let finishNew;
  const newFinished = new Promise((resolve) => { finishNew = resolve; });
  h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '1001' }, finished: newFinished });
  assert.equal(h.hub.officialPending('1001'), 2);
  finishOld({});
  await tick(15);
  assert.equal(h.hub.officialPending('1001'), 1, 'stale finished from before abortAll must not decrement the new count');
  const blocked = await h.hub.perform('move', { pointerId: again.pointer.pointerId, x: 1, y: 1 }, exec());
  assert.equal(blocked.code, 'OFFICIAL_IN_FLIGHT', 'new official write still blocks pointer writes');
  finishNew({});
  await tick(15);
  assert.equal(h.hub.officialPending('1001'), 0);
  assert.ok(created.pointer.pointerId !== again.pointer.pointerId);
});
await test('POINTER_NOT_FOUND from pointerhost drops the stale registry entry and frees the colour slot', async () => {
  const host = new FakeHost({ fail: { 'pointer.click': { code: 'POINTER_NOT_FOUND', message: 'pointer 不存在或已关闭', response: { ok: false, dispatched: false } } } });
  const h = makeHub({ host });
  const created = await h.hub.perform('create', createArgs, exec());
  assert.equal(h.hub.registry.listAll().length, 1);
  const r = await h.hub.perform('click', { pointerId: created.pointer.pointerId, x: 5, y: 5 }, exec());
  assert.equal(r.ok, false);
  assert.equal(r.code, 'POINTER_NOT_FOUND');
  assert.equal(h.hub.registry.listAll().length, 0, 'stale pointer removed from registry');
  const listed = await h.hub.perform('list', {}, exec());
  assert.equal(listed.pointers.length, 0);
  const again = await h.hub.perform('create', createArgs, exec());
  assert.equal(again.ok, true);
  assert.equal(again.pointer.colorIndex, 0, 'colour slot reused after stale removal');
});
await test('official cua session colour is stable across computer_mouse create/close and reserved slots are avoided', async () => {
  const h = makeHub();
  await h.hub.attach();
  const prepare = [...h.ctx.handlers.get('cua/operation-prepare')][0];
  prepare({ sessionId: 'sess-stable', windowId: '2002', input: { type: 'pointer', x: 1, y: 2, gesture: { kind: 'move' } } });
  await tick(15);
  const first = h.host.ops('overlay.cue').at(-1);
  const created = await h.hub.perform('create', createArgs, exec());
  assert.notEqual(created.pointer.colorIndex, first.payload.colorIndex, 'new pointer avoids the live cua session colour');
  prepare({ sessionId: 'sess-stable', windowId: '2002', input: { type: 'pointer', x: 3, y: 4, gesture: { kind: 'move' } } });
  await tick(15);
  const second = h.host.ops('overlay.cue').at(-1);
  assert.equal(second.payload.colorIndex, first.payload.colorIndex, 'session overlay keeps its colour while a pointer appears');
  await h.hub.perform('close', { pointerId: created.pointer.pointerId }, exec());
  prepare({ sessionId: 'sess-stable', windowId: '2002', input: { type: 'pointer', x: 5, y: 6, gesture: { kind: 'move' } } });
  await tick(15);
  assert.equal(h.host.ops('overlay.cue').at(-1).payload.colorIndex, first.payload.colorIndex, 'closing a pointer does not change the session overlay colour');
});


console.log('\n[10] Real dispatch contract over isolated mock hosts');
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const press = (pointer, x = 5, holdMs = 80) => ({ pointerId: pointer.pointerId, x, y: 8, holdMs });
const makePointer = async (h, windowId, agent = 'agent-1') => {
  const result = await h.hub.perform('create', { ...createArgs, windowId }, exec(agent));
  assert.equal(result.ok, true, result.error);
  return result.pointer;
};

await test('same HWND aliases share FIFO; queued cancellation and timeout do not kill peer or send input', async () => {
  const gate = deferred();
  let delayed = false;
  let entered = false;
  const h = makeHub({ windowQueueMs: 60, authorize: async (_id, _app, win) => {
    if (delayed && win === '1001' && !entered) { entered = true; await gate.promise; }
    return IDENTITY;
  } });
  const a = await makePointer(h, '1001');
  const alias = await makePointer(h, '01001');
  const b = await makePointer(h, '1002');
  delayed = true;
  const first = h.hub.perform('click', press(a, 10), exec());
  assert.ok(await waitFor(() => entered));
  const control = new AbortController();
  const cancelled = h.hub.perform('click', press(alias, 11), exec('agent-1', control.signal));
  const expired = h.hub.perform('click', press(alias, 12), exec());
  control.abort();
  try {
    assert.equal((await h.hub.perform('click', press(b, 30), exec())).ok, true);
    assert.equal((await cancelled).code, 'CANCELLED');
    assert.equal((await expired).code, 'WINDOW_QUEUE_TIMEOUT');
    assert.deepEqual(h.host.ops('pointer.click').map(({payload}) => payload.x), [30]);
    assert.equal(h.host.stopped, 0);
  } finally { gate.resolve(); }
  assert.equal((await first).ok, true);
  assert.equal((await h.hub.perform('click', press(alias, 40), exec())).ok, true);
  assert.deepEqual(h.host.ops('pointer.click').map(({payload}) => payload.x), [30, 10, 40]);
});

await test('revoke during official wait and disable during initial authorization cannot dispatch or bind', async () => {
  let granted = true;
  let checks = 0;
  const h = makeHub({ authorize: async () => { checks++; return granted ? IDENTITY : null; } });
  h.hub.attach();
  const p = await makePointer(h, '1001');
  const official = deferred();
  h.ctx.emit('cua/operation-submit', { method: 'click', target: { windowId: '1001' }, finished: official.promise });
  const waiting = h.hub.perform('click', press(p), exec());
  assert.ok(await waitFor(() => checks === 3));
  await h.hub.revokeApplication(IDENTITY.id, async () => { granted = false; });
  official.resolve();
  assert.equal((await waiting).code, 'NOT_AUTHORIZED');
  assert.equal(h.host.ops('pointer.click').length, 0);
  assert.equal(h.host.ops('pointer.close').length, 1);
  assert.equal((await h.hub.perform('list', {}, exec())).pointers.length, 0);

  const lateAuth = deferred();
  let entered = false;
  const late = makeHub({ authorize: () => { entered = true; return lateAuth.promise; } });
  const bind = late.hub.perform('create', createArgs, exec());
  assert.ok(await waitFor(() => entered));
  late.store.multiPointer = false;
  await late.hub.abortAll('disabled');
  lateAuth.resolve(IDENTITY);
  assert.equal((await bind).code, 'MULTI_POINTER_DISABLED');
  assert.equal(late.host.ops('pointer.create').length, 0);
  assert.deepEqual(late.hub.registry.listAll(), []);
});

await test('late binding after agent disposal removes the reserved pointer and rolls native binding back', async () => {
  const nativeBound = deferred();
  const h = makeHub();
  h.hub.attach();
  h.host.onRequest = async (op) => { if (op === 'pointer.create') await nativeBound.promise; };
  const bind = h.hub.perform('create', createArgs, exec());
  assert.ok(await waitFor(() => h.host.ops('pointer.create').length === 1));
  assert.equal((await h.hub.perform('list', {}, exec())).pointers.length, 0);
  h.ctx.emit('agent/disposed', { agent: { id: 'agent-1' } });
  nativeBound.resolve();
  assert.equal((await bind).code, 'CANCELLED');
  assert.ok(h.host.ops('pointer.close').length >= 1);
  assert.deepEqual(h.hub.registry.listAll(), []);
});

await test('fresh native title triggers guard; switching read-only while confirming ignores late answer', async () => {
  let seen = 0;
  const answering = deferred();
  const host = new FakeHost();
  host.scopedCancellation = true;
  host.onRequest = async (op) => {
    if (op === 'pointer.inspect') return { ok: true, windowTitle: 'Restricted settings', width: 100, height: 90 };
  };
  const h = makeHub({ host, customKeywords: ['restricted'], userQuestions: {
    ask: () => { seen++; return answering.promise; },
  } });
  const p = await makePointer(h, '1001');
  const write = h.hub.perform('click', press(p), exec());
  assert.ok(await waitFor(() => seen === 1));
  h.store.readOnly = true;
  await h.hub.abortAll('read_only');
  answering.resolve({ answers: [{ selected: ['本会话允许此类操作'] }] });
  assert.equal((await write).code, 'READ_ONLY_MODE');
  assert.equal(host.ops('pointer.click').length, 0);
});

await test('registered parallel action uses two guarded lanes; disabled, unowned, malformed or risky peer sends nothing', async () => {
  let blockPeer = false;
  const titles = new Map();
  const host = new FakeHost();
  host.scopedCancellation = true;
  let asks = 0;
  const h = makeHub({ host, customKeywords: ['restricted'],
    authorize: async (_id, _app, win) => (blockPeer && win === '1002' ? null : IDENTITY),
    userQuestions: { ask: () => { asks++; throw Error('parallel must not ask for concurrent approvals'); } },
  });
  const a = await makePointer(h, '1001');
  const b = await makePointer(h, '1002');
  const foreign = await makePointer(h, '1003', 'agent-2');
  const alias = await makePointer(h, '01001');
  const released = deferred();
  host.onRequest = async (op, payload) => {
    if (op === 'pointer.inspect') return { ok: true, windowTitle: titles.get(payload.pointerId) ?? 'Public', width: 100, height: 90 };
    if (op === 'pointer.click') await released.promise;
  };
  const tools = [];
  registerPointerTools({ tools: { register: (tool) => { tools.push(tool); return () => {}; } } }, { pointers: h.hub });
  const step = (p, x) => ({ action: 'click', ...press(p, x) });
  const pair = (p, x = 15) => ({ action: 'parallel', actions: [step(a, 10), step(p, x)] });
  const invoke = (args) => tools[0].execute(args, exec());
  for (const scenarioBatches of [true, false]) {
    h.store.scenarioBatches = scenarioBatches;
    h.store.parallelWindows = false;
    assert.match(await invoke(pair(b)), /PARALLEL_WINDOWS_DISABLED/);
    h.store.parallelWindows = true;
    h.store.multiPointer = false;
    assert.match(await invoke(pair(b)), /MULTI_POINTER_DISABLED/);
    h.store.multiPointer = true;
  }
  assert.match(await invoke(pair(foreign)), /POINTER_NOT_FOUND/);
  assert.match(await invoke(pair(alias)), /INVALID_ARGUMENT/);
  assert.match(await invoke(pair(b, 111)), /OUT_OF_BOUNDS/);
  blockPeer = true;
  assert.match(await invoke(pair(b)), /NOT_AUTHORIZED/);
  blockPeer = false;
  titles.set(b.pointerId, 'Restricted settings');
  assert.match(await invoke(pair(b)), /PARALLEL_RISK/);
  assert.equal(asks, 0);
  assert.equal(host.ops('pointer.click').length, 0);
  titles.clear();
  const parallel = invoke(pair(b));
  try { assert.ok(await waitFor(() => host.ops('pointer.click').length === 2)); }
  finally { released.resolve(); }
  assert.match(await parallel, /2\/2/);
});

await test('single visible pointer/parallel preference persists; old flags cannot independently enable it', async () => {
  const { Store } = await import('../src/state.js');
  // Execute the actual settings-load branch against a private Store, not the old unused migration helper.
  const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const branch = source.match(/if \(saved && typeof saved\.multiPointer === 'boolean'\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(branch, 'production settings branch must be present');
  const load = new Function('store', 'saved', branch);
  for (const saved of [null, {}, { parallelWindows: true }, { multiPointer: 'true', parallelWindows: true },
    { multiPointer: false, parallelWindows: true }, { multiPointer: false, scenarioBatches: true }]) {
    const state = new Store();
    load(state, saved);
    assert.equal(state.summary().multiPointer, false);
    assert.equal(state.summary().parallelWindows, false);
  }
  for (const saved of [{ multiPointer: true }, { multiPointer: true, parallelWindows: false, scenarioBatches: false }]) {
    const state = new Store();
    load(state, saved);
    assert.equal(state.summary().multiPointer, true);
    assert.equal(state.summary().parallelWindows, true);
    const changes = [];
    state.onMultiPointerChange(value => changes.push(value));
    assert.equal(state.setPointerCapability('false'), false);
    assert.equal(state.summary().parallelWindows, true);
    assert.equal(state.setParallelWindows(false), true, 'legacy runtime RPC setter remains compatible');
    assert.equal(state.setPointerCapability(true), true);
    assert.equal(state.summary().parallelWindows, true);
    assert.equal(state.setPointerCapability(false), true);
    assert.deepEqual(changes, [false]);
    const reloaded = new Store();
    load(reloaded, JSON.parse(JSON.stringify(state.summary())));
    assert.equal(reloaded.summary().multiPointer, false);
    assert.equal(reloaded.summary().parallelWindows, false);
  }
});

await test('batch-capable host cohorts simple parallel click/move and keeps inspect fallback for other gestures', async () => {
  const host = new FakeHost();
  host.parallelBatch = true;
  host.scopedCancellation = true;
  host.independentHold = true;
  host.onRequest = async (op) => op === 'pointer.inspect' ? { ok: true, windowTitle: 'Fixture', width: 200, height: 100 } : undefined;
  const h = makeHub({ host });
  try {
    const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
    const r = await h.hub.perform('parallel', { actions: [a, b].map(p => ({ action: 'click', ...press(p) })) }, exec());
    assert.ok(r.results.every(x => x.ok), JSON.stringify(r));
    assert.equal(host.ops('pointer.inspect').length, 0);
    const clicks = host.ops('pointer.click');
    assert.equal(clicks.length, 2);
    assert.ok(clicks[0].payload.cohortId && clicks[0].payload.cohortId === clicks[1].payload.cohortId);
    assert.equal(clicks[0].payload.cohortSize, 2);

    host.calls.length = 0;
    const mixed = await h.hub.perform('parallel', { actions: [
      { action: 'move', pointerId: a.pointerId, x: 1, y: 2 },
      { action: 'click', ...press(b), holdMs: 5000 },
    ] }, exec());
    assert.ok(mixed.results.every(x => x.ok), JSON.stringify(mixed));
    assert.equal(host.ops('pointer.move')[0].opts.timeoutMs, 12000, 'short lane waits for the whole native batch receipt');
    assert.equal(host.ops('pointer.click')[0].payload.holdMs, 5000);

    host.calls.length = 0;
    const dbl = await h.hub.perform('parallel', { actions: [{ action: 'click', ...press(a), clickCount: 2 }, { action: 'click', ...press(b) }] }, exec());
    assert.ok(Array.isArray(dbl.results), 'missing results: ' + JSON.stringify(dbl));
    assert.ok(dbl.results.every(x => x.ok), JSON.stringify(dbl));
    assert.equal(host.ops('pointer.inspect').length, 2);
    assert.ok(host.ops('pointer.click').every(c => c.payload.cohortId === undefined));

    host.calls.length = 0;
    const drag = await h.hub.perform('parallel', { actions: [a, b].map(p => ({ action: 'drag', pointerId: p.pointerId, fromX: 1, fromY: 1, toX: 2, toY: 2 })) }, exec());
    assert.ok(drag.results.every(x => x.ok), JSON.stringify(drag));
    assert.equal(host.ops('pointer.inspect').length, 2);
    assert.ok(host.ops('pointer.drag').every(c => c.payload.cohortId === undefined));
  } finally { await h.hub.dispose(); }
});

await test('revoking cross-window consent during the final grant cancels the whole group without disabling single writes', async () => {
  const gate = deferred(), entered = deferred();
  let count = 0, inGroup = false;
  const h = makeHub({ authorize: async (_agent, _handle, w) => {
    if (inGroup && w === '1002' && ++count === 3) { entered.resolve(); await gate.promise; }
    return IDENTITY;
  } });
  const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
  inGroup = true;
  const started = h.hub.perform('parallel', { actions: [a,b].map(p => ({action:'click', ...press(p)})) }, exec());
  try {
    await Promise.race([entered.promise, tick(800).then(() => { throw Error('final grant not reached'); })]);
    h.store.parallelWindows = false;
    h.hub.stopParallel();
  } finally { gate.resolve(); }
  const result = await started;
  assert.ok(result.results.every(lane => !lane.ok)); assert.equal(h.host.ops('pointer.click').length, 0);
  assert.equal((await h.hub.perform('click', press(a), exec())).ok, true);
});

await test('gain mutation receipt encloses native write and settles on the exact service after replacement', async () => {
  const entered = deferred(), release = deferred(), sequence = [];
  let service = (hwnd, { applicationId, global }) => {
    assert.equal(hwnd, '1001'); assert.equal(applicationId, IDENTITY.id); assert.equal(global, false);
    sequence.push('start');
    return (result) => { sequence.push('old-finish'); sequence.result = result; };
  };
  const h = makeHub({ sceneService: () => service });
  const p = await makePointer(h, '001001');
  const tools = [];
  registerPointerTools({ tools: { register: (tool) => { tools.push(tool); return () => {}; } } }, { pointers: h.hub });
  const invoke = (args) => tools[0].execute(args, exec());
  await invoke({ action: 'list' });
  h.store.readOnly = true;
  await invoke({ action: 'click', ...press(p) });
  h.store.readOnly = false;
  assert.deepEqual(sequence, []);
  h.host.onRequest = async op => {
    if (op !== 'pointer.drag') return;
    sequence.push('native');
    entered.resolve();
    await release.promise;
    throw Object.assign(new Error('point changed'), { code: 'WINDOW_CHANGED',
      response: { posted: false, partial: true, releasePosted: true, messages: 2 } });
  };
  const drag = invoke({ action: 'drag', pointerId: p.pointerId, fromX: 1, fromY: 1, toX: 2, toY: 2 });
  try {
    assert.ok(await waitFor(() => sequence.includes('native')));
    await entered.promise;
    assert.deepEqual([...sequence], ['start', 'native']);
    service = () => { throw Error('needlessly looked up replacement'); };
  } finally { release.resolve(); }
  assert.match(await drag, /部分执行/);
  assert.deepEqual([...sequence], ['start', 'native', 'old-finish']);
  assert.deepEqual(sequence.result, { uncertain: false });
  service = (hwnd, { global }) => {
    assert.equal(hwnd, '1001'); assert.equal(global, false);
    return (result) => { sequence.result = result; };
  };
  h.host.onRequest = async op => {
    if (op === 'pointer.click') throw Object.assign(new Error('native not settled'), { code: 'WORKER_UNCERTAIN' });
  };
  assert.match(await invoke({ action: 'click', ...press(p) }), /WORKER_UNCERTAIN.*结果未知/);
  assert.equal(h.audit.entries.at(-1).outcome, 'unknown');
  assert.deepEqual(sequence.result, { uncertain: true });

  const q = await makePointer(h, '1002');
  const fallback = [];
  service = (_id, { global }) => { fallback.push(global); return null; };
  assert.match(await invoke({ action: 'click', ...press(q) }), /SCENE_REOBSERVE/);
  assert.deepEqual(fallback, [false,true]);
  assert.equal(h.host.ops('pointer.click').length, 1);
});

await test('registered gain write coordinates per HWND while sibling HWNDs of same app and other apps stay concurrent', async () => {
  const { createSceneMutationLedger, createSceneFence } = await import('../src/scene-fence.js');
  const ledger = createSceneMutationLedger(), fence = createSceneFence({ ledger });
  const currentApp = 'a'.repeat(64), otherApp = 'b'.repeat(64);
  const h = makeHub({ authorize: async () => ({ ...IDENTITY, id: currentApp }), sceneService: () => ledger.beginExternal });
  const pointer = await makePointer(h, '1001');
  const tools = [];
  registerPointerTools({ tools: { register: (tool) => { tools.push(tool); return () => {}; } } }, { pointers: h.hub });
  const fixture = (windowId, appId) => {
    const exec = { agent: {}, parent: { token: Symbol() } };
    const args = { appHandle: 'observed', windowId };
    return { write: () => fence.startWrite(exec, 'click', args, appId, false) };
  };
  const same = fixture('1001', currentApp), sibling = fixture('1002', currentApp), other = fixture('1003', otherApp);
  const pending = deferred();
  h.host.onRequest = async op => { if (op === 'pointer.click') await pending.promise; };
  const gain = tools[0].execute({ action: 'click', ...press(pointer) }, exec());
  const completed = { disposition: { phase: 'terminal', posted: true } };
  try {
    assert.ok(await waitFor(() => h.host.ops('pointer.click').length === 1));
    assert.throws(same.write, { code: 'SCENE_REOBSERVE' }, 'in-flight gain write holds same-HWND lane');
    assert.equal(sibling.write().finish(completed), true, 'sibling HWND of the same app proceeds concurrently');
    assert.equal(other.write().finish(completed), true, 'an unrelated app proceeds concurrently');
  } finally { pending.resolve(); }
  const receipt = await gain;
  assert.match(receipt, /posted=true/);
  assert.match(receipt, /Next: verify_expected_effect\./);
  for (const windowId of ['1001', '1002']) {
    const fresh = fixture(windowId, currentApp);
    assert.equal(fresh.write().finish(completed), true, 'after gain write finishes, same HWND/app writes succeed');
  }
});

await test('timings are opt-in numeric group aggregates; final authorization still runs three times per lane', async () => {
  for (const enabled of [false, true]) {
    let reads = 0;
    const h = makeHub({ measureParallel: enabled, authorize: async () => { reads++; return IDENTITY; } });
    const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
    const args = { actions: [a,b].map(p => ({ action: 'click', ...press(p) })) };
    assert.equal(h.hub.parallelTimings(), null);
    for (const scenario of [true, false]) {
      h.store.scenarioBatches = scenario;
      reads = 0;
      assert.ok((await h.hub.perform('parallel', args, exec())).results.every(r => r.ok));
      assert.equal(reads, 6, 'no grant check was removed');
      const t = h.hub.parallelTimings();
      if (!enabled) { assert.equal(t, null); continue; }
      assert.equal(t.authorizationChecks, 6); assert.equal(t.lanes, 2);
      assert.deepEqual(Object.keys(t).sort(), ['lanes','authorizationChecks','authorizationMs','guardMs','queueWaitMs','preflightMs','nativeDispatchMs','totalMs'].sort());
      assert.ok(Object.values(t).every(v => Number.isFinite(v) && v >= 0));
      assert.ok(Object.isFrozen(t));
    }
  }
});

await test('partial native drag is not misreported as no effect; release evidence reaches tool and audit', async () => {
  const h = makeHub();
  const pointer = await makePointer(h, '1001');
  h.host.onRequest = async op => {
    if (op === 'pointer.drag') throw Object.assign(new Error('target changed'), { code: 'WINDOW_CHANGED',
      response: { posted: false, partial: true, messages: 2, releasePosted: true, dragStage: 'move', finishReason: 'geometry', ignored: 'untrusted value' } });
  };
  const out = await h.hub.perform('drag', { pointerId: pointer.pointerId, fromX: 2, fromY: 3, toX: 4, toY: 6 }, exec());
  assert.equal(out.code, 'WINDOW_CHANGED'); assert.equal(out.partial, true); assert.equal(out.releasePosted, true);
  assert.equal(out.messages, 2); assert.equal(out.dragStage, 'move'); assert.equal(out.finishReason, 'geometry');
  assert.match(formatMouseResult('drag', out), /部分执行/); assert.equal(h.audit.entries.at(-1).partial, true);
  const { safeDragFields } = await import('../src/audit.js');
  assert.deepEqual(safeDragFields('drag', { partial: true, dragStage: 'secret', finishReason: 'privatedata', messages: -100 }), { partial: true });
});

await test('transport cancellation and timeout affect only one request, preserve release evidence and PID', async () => {
  const client = new PointerHostClient({ exePath: helperPath, logger: () => {} });
  try {
    const pid = await client.ensureReady();
    const control = new AbortController();
    const aborted = client.request('pointer.click', { pointerId: 'A', holdMs: 400 }, { signal: control.signal }).catch((e) => e);
    const peer = client.request('pointer.click', { pointerId: 'B', holdMs: 90 });
    control.abort();
    const cancelled = await aborted;
    assert.equal(cancelled.code, 'CANCELLED');
    assert.equal(cancelled.response?.releasePosted, true);
    assert.equal((await peer).posted, true);
    await assert.rejects(client.request('pointer.click', { pointerId: 'A', holdMs: 400 }, { timeoutMs: 20 }),
      (e) => e.code === 'WORKER_TIMEOUT' && e.response?.releasePosted === true);
    assert.equal(await client.ensureReady(), pid);
    assert.equal((await client.request('pointer.click', { pointerId: 'C', holdMs: 5 })).posted, true);
  } finally { await client.stop(); }
});

await test('official visual cue rechecks low motion after starting the helper', async () => {
  const ready = deferred();
  const host = new FakeHost();
  const baseReady = host.ensureReady.bind(host);
  host.ensureReady = async () => { await ready.promise; return baseReady(); };
  const h = makeHub({ host });
  h.store.winAnimOn = true;
  h.hub.attach();
  const prepare = { sessionId: 'late', windowId: '1001', input: { type: 'pointer', x: 2, y: 3, gesture: { kind: 'move' } } };
  h.ctx.emit('cua/operation-prepare', prepare);
  h.store.winAnimOn = false;
  h.hub.syncMotion();
  assert.equal(host.readyCalls, 0);
  ready.resolve();
  assert.ok(await waitFor(() => host.ops('overlay.cue').length === 1));
  assert.equal(host.ops('overlay.cue')[0].payload.animate, false);
  h.store.winAnimOn = true;
  h.ctx.emit('cua/operation-prepare', prepare);
  assert.ok(await waitFor(() => host.ops('overlay.cue').length === 2));
  assert.notEqual(host.ops('overlay.cue')[1].payload.animate, false);
  await h.hub.dispose();
});

await test('WINDOW_GONE drops the stale native binding without cycling the live helper', async () => {
  const host = new FakeHost();
  host.scopedCancellation = true;
  const h = makeHub({ host });
  const a = await makePointer(h, '1001');
  const b = await makePointer(h, '1002');
  host.onRequest = (op, payload) => {
    if (op !== 'pointer.inspect' && op !== 'pointer.click') return;
    if (payload.pointerId === a.pointerId) throw Object.assign(new Error('fixture gone'), { code: 'WINDOW_GONE' });
    return { ok: true, windowTitle: 'Fixture B', width: 200, height: 100, posted: true, messages: 3 };
  };
  assert.equal((await h.hub.perform('click', press(a), exec())).code, 'WINDOW_GONE');
  const [cleanup] = host.ops('pointer.close');
  assert.equal(cleanup?.payload.pointerId, a.pointerId);
  assert.equal(cleanup?.opts.cleanupOnly, true);
  assert.equal((await h.hub.perform('click', press(b), exec())).posted, true);
  assert.equal(host.stopped, 0);

  const client = new PointerHostClient({ exePath: helperPath, logger: () => {} });
  try {
    const pid = await client.ensureReady();
    await assert.rejects(client.request('pointer.close', { pointerId: 'A', fixtureIgnore: true }, { timeoutMs: 35, cleanupOnly: true }),
      (error) => error.code === 'WORKER_TIMEOUT');
    assert.equal(await client.ensureReady(), pid);
    assert.equal((await client.request('pointer.click', { pointerId: 'B', holdMs: 5 })).posted, true);
  } finally { await client.stop(); }
});

await test('cold CUA discovery starts one renderer, a crash recovers visuals only and repeated exits are bounded', async () => {
  const h = makeHub();
  const hub = new PointerHub(h.ctx, {store:h.store, exePath:helperPath, logger:()=>{}});
  const before = startCount();
  const submit = method => h.ctx.emit('cua/operation-submit', {
    sessionId:'agent-1', method, target:{windowId:'1001'}, finished:Promise.resolve({}),
  });
  const ops = [];
  const request = hub.host.request.bind(hub.host);
  hub.host.request = (name,...args) => { ops.push(name); return request(name,...args); };
  hub.attach();
  try {
    h.ctx.emit('session/event','agent-1',{type:'turn/start'});
    await tick(15);
    assert.equal(hub.host.running,false);
    submit('getCapabilities');
    assert.ok(await waitFor(()=>hub.host.scopedCancellation,3000));
    submit('getApp');
    const pointer = await makePointer({hub},'1001');
    assert.equal(startCount()-before,1);
    const die = () => assert.rejects(hub.host.request('die'),e=>e.code==='WORKER_DEAD');
    await die();
    assert.ok(await waitFor(()=>hub.host.scopedCancellation,3000));
    assert.equal(hub.visualStatus().restarts,1);
    assert.equal(startCount()-before,2);
    assert.equal(hub.registry.listAll().length,0);
    assert.equal((await hub.perform('click',{pointerId:pointer.pointerId,x:1,y:1},exec())).code,'POINTER_NOT_FOUND');
    assert.equal(ops.includes('pointer.click'),false);
    assert.equal(ops.includes('overlay.cue'),false);
    await die();
    await tick(150);
    assert.equal(hub.host.running,false);
    assert.equal(startCount()-before,2);
    submit('getState');
    assert.ok(await waitFor(()=>hub.host.scopedCancellation,3000));
    assert.equal(startCount()-before,3);
    await hub.host.stop();
    await tick(100);
    assert.equal(hub.host.running,false);
    assert.equal(startCount()-before,3);
  } finally { await hub.dispose(); }
});

await test('helper exit invalidates all bindings in one step', async () => {
  const h = makeHub();
  const hub = new PointerHub(h.ctx, { store: h.store, exePath: helperPath, logger: () => {} });
  try {
    await makePointer({ hub }, '1001');
    await makePointer({ hub }, '1002');
    assert.equal((await hub.perform('list', {}, exec())).pointers.length, 2);
    await assert.rejects(hub.host.request('die'), (e) => e.code === 'WORKER_DEAD');
    assert.equal((await hub.perform('list', {}, exec())).pointers.length, 0);
  } finally { await hub.dispose(); }
});

await test('cold concurrent hub bindings share the pending hello, not just the spawned process', async () => {
  const path = join(helperDir, 'slow-hello.mjs');
  const fixture = readFileSync(helperPath, 'utf8');
  const delayed = fixture.replace(/(case 'hello': )reply\((.+?)\); break;/,
    '$1setTimeout(() => reply($2), 100); break;');
  assert.notEqual(delayed, fixture);
  writeFileSync(path, delayed);
  const client = new PointerHostClient({ exePath: path, logger: () => {} });
  const h = makeHub({ host: client });
  const before = startCount();
  try {
    const first = h.hub.perform('create', createArgs, exec());
    assert.ok(await waitFor(() => client.running));
    assert.equal(client.scopedCancellation, false, 'child has started but hello is pending');
    const second = h.hub.perform('create', { ...createArgs, windowId: '1002' }, exec());
    const results = await Promise.all([first, second]);
    assert.deepEqual(results.map(r => r.code ?? r.ok), [true, true]);
    assert.equal(startCount() - before, 1);
    assert.equal(h.hub.registry.listAll().length, 2);
  } finally { await h.hub.dispose(); }
});

await test('disable then enable virtual pointers preserves overlapping official window and global writes', async () => {
  const h = makeHub({ officialWaitMs: 60 });
  h.hub.attach();
  const windowDone = deferred();
  const appDone = deferred();
  h.ctx.emit('cua/operation-submit', { method: 'click', target: { windowId: '1001' }, finished: windowDone.promise });
  h.store.multiPointer = false;
  await h.hub.abortAll('disabled');
  h.ctx.emit('cua/operation-submit', { method: 'typeText', target: { appHandle: 'app-1' }, finished: appDone.promise });
  h.store.multiPointer = true;
  const a = await makePointer(h, '1001');
  const b = await makePointer(h, '1002');
  assert.equal(h.hub.officialPending(a.windowId), 2, 'window and global submissions remain in flight');
  const click = p => h.hub.perform('click', press(p), exec());
  assert.equal((await click(b)).code, 'OFFICIAL_IN_FLIGHT', 'global still blocks other HWND');
  appDone.resolve(); await tick();
  assert.equal((await click(b)).posted, true);
  assert.equal((await click(a)).code, 'OFFICIAL_IN_FLIGHT');
  assert.deepEqual(h.host.ops('pointer.click').map(c => c.payload.pointerId), [b.pointerId]);
  windowDone.resolve(); await tick();
  assert.equal((await click(a)).posted, true);
  await h.hub.dispose();
});

await test('a disposed subscription cannot release new official writes after reattach', async () => {
  const h = makeHub();
  h.hub.attach();
  const old = deferred();
  const current = deferred();
  const submit = p => h.ctx.emit('cua/operation-submit', { method: 'typeText', target: { appHandle: 'app-1' }, finished: p });
  submit(old.promise);
  await h.hub.dispose();
  assert.equal(h.hub.officialPending(), 0);
  h.hub.attach();
  submit(current.promise);
  old.resolve(); await tick();
  assert.equal(h.hub.officialPending(), 1);
  current.resolve(); await tick();
  assert.equal(h.hub.officialPending(), 0);
  await h.hub.dispose();
});

await test('parallel final authorization is all-before-any even with a delayed denial', async () => {
  const finalRead = deferred(), answer = deferred();
  let active = false;
  const calls = new Map();
  const h = makeHub({ authorize: async (_agent, _app, win) => {
    if (active) {
      const count = (calls.get(win) ?? 0) + 1;
      calls.set(win, count);
      if (win === '1002' && count === 3) { finalRead.resolve(); return answer.promise; }
    }
    return IDENTITY;
  } });
  const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
  active = true;
  const run = h.hub.perform('parallel', { actions: [a, b].map(p => ({ action: 'click', ...press(p) })) }, exec());
  assert.ok(await waitFor(() => calls.get('1002') === 3 && calls.get('1001') === 3), 'reached both final reads');
  await finalRead.promise; await tick();
  const sentWhileWaiting = h.host.ops('pointer.click').length;
  answer.resolve(null);
  const result = await run;
  assert.equal(sentWhileWaiting, 0, 'no peer is posted while the final check is pending');
  assert.deepEqual(result.results.map(r => r.code), ['PARALLEL_NOT_STARTED', 'NOT_AUTHORIZED']);
  assert.equal(h.host.ops('pointer.click').length, 0);
  assert.equal(h.audit.entries.filter(e => e.outcome === 'dispatched').length, 0);
});

await test('a local guard changing during another final check blocks the whole group before dispatch', async () => {
  let count = 0, active = false;
  const answer = deferred(), official = deferred();
  const h = makeHub({ authorize: async (_agent, _app, win) =>
    active && win === '1002' && ++count === 3 ? answer.promise : IDENTITY });
  h.hub.attach();
  const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
  active = true;
  const run = h.hub.perform('parallel', { actions: [a, b].map(p => ({ action: 'click', ...press(p) })) }, exec());
  assert.ok(await waitFor(() => count === 3)); await tick();
  h.ctx.emit('cua/operation-submit', { method: 'click', target: { windowId: '1001' }, finished: official.promise });
  answer.resolve(IDENTITY);
  const result = await run;
  official.resolve();
  assert.deepEqual(result.results.map(r => r.code), ['OFFICIAL_IN_FLIGHT', 'PARALLEL_NOT_STARTED']);
  assert.equal(h.host.ops('pointer.click').length, 0);
  await h.hub.dispose();
});

await test('a synchronous hook changing a peer before the first native send cannot partially dispatch', async () => {
  let h, peer;
  const finished = deferred();
  h = makeHub({ onWriteStart: ({ pointer }) => {
    if (peer) return;
    peer = pointer.windowId === '1001' ? '1002' : '1001';
    h.ctx.emit('cua/operation-submit', { method: 'click', target: { windowId: peer }, finished: finished.promise });
  } });
  h.hub.attach();
  const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
  const { results } = await h.hub.perform('parallel', { actions: [a, b].map(p => ({ action: 'click', ...press(p) })) }, exec());
  finished.resolve();
  assert.equal(h.host.ops('pointer.click').length, 0);
  assert.deepEqual(results.map(r => r.code).sort(), ['OFFICIAL_IN_FLIGHT', 'PARALLEL_NOT_STARTED']);
  assert.equal(h.audit.entries.filter(e => e.params.action === 'click' && e.outcome === 'blocked').length, 2);
  await h.hub.dispose();
});

await test('scene reservation refusal before the first send stops the remaining lanes synchronously', async () => {
  let first = true;
  const h = makeHub({ sceneService: () => (windowId, { global }) => {
    if (global && first) { first = false; return null; }
    if (first) return null;
    return () => {};
  } });
  const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
  const { results } = await h.hub.perform('parallel', { actions: [a, b].map(p => ({ action: 'click', ...press(p) })) }, exec());
  assert.equal(h.host.ops('pointer.click').length, 0);
  assert.deepEqual(results.map(r => r.code).sort(), ['PARALLEL_NOT_STARTED', 'SCENE_REOBSERVE']);
  assert.equal((await h.hub.perform('click', press(b), exec())).posted, true);
});

await test('after group dispatch, native failure stays per branch without suppressing a successful peer', async () => {
  const h = makeHub();
  const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
  h.host.onRequest = async (op, args) => {
    if (op === 'pointer.click' && args.pointerId === b.pointerId)
      throw Object.assign(new Error('fixture post failed'), { code: 'POST_FAILED' });
  };
  const result = await h.hub.perform('parallel', { actions: [a, b].map(p => ({ action: 'click', ...press(p) })) }, exec());
  assert.equal(h.host.ops('pointer.click').length, 2);
  assert.deepEqual(result.results.map(r => r.code ?? r.posted), [true, 'POST_FAILED']);
});

await test('foreign/official CUA keeps its own cursor; in-flight arbitration is still live', async () => {
  const h = makeHub();
  h.hub.canRenderOfficialCue = () => false;
  await h.hub.attach();
  let finish;
  const finished = new Promise(r=>{finish=r;});
  h.ctx.emit('cua/operation-submit', {sessionId:'s', method:'typeText', target:{appId:'app'}, finished});
  h.ctx.emit('cua/operation-prepare', {sessionId:'s',windowId:'1001',input:{type:'pointer',x:1,y:2}});
  assert.equal(h.hub.officialPending('1001'),1);
  await tick(); assert.equal(h.host.ops('overlay.cue').length,0);
  finish({}); await tick(); assert.equal(h.hub.officialPending('1001'),0);
  await h.hub.dispose();
});

await test('scroll: validates deltas, dispatches pointer.scroll, and composes in parallel', async () => {
  const h = makeHub();
  const a = await makePointer(h, '1001');
  const b = await makePointer(h, '1002');
  assert.equal((await h.hub.perform('scroll', { pointerId: a.pointerId, x: 10, y: 10 }, exec())).code, 'INVALID_ARGUMENT');
  assert.equal((await h.hub.perform('scroll', { pointerId: a.pointerId, x: 10, y: 10, deltaLinesY: 11 }, exec())).code, 'INVALID_ARGUMENT');
  assert.equal((await h.hub.perform('scroll', { pointerId: a.pointerId, x: 10, y: 10, deltaLinesX: 1.5 }, exec())).code, 'INVALID_ARGUMENT');
  const single = await h.hub.perform('scroll', { pointerId: a.pointerId, x: 25, y: 35, deltaLinesX: 2, deltaLinesY: -3 }, exec());
  assert.equal(single.ok, true);
  assert.equal(single.posted, true);
  const sent = h.host.ops('pointer.scroll').at(-1);
  assert.deepEqual({ x: sent.payload.x, y: sent.payload.y, deltaLinesX: sent.payload.deltaLinesX, deltaLinesY: sent.payload.deltaLinesY },
    { x: 25, y: 35, deltaLinesX: 2, deltaLinesY: -3 });
  const par = await h.hub.perform('parallel', {
    actions: [
      { action: 'scroll', pointerId: a.pointerId, x: 12, y: 18, deltaLinesY: -4 },
      { action: 'click', pointerId: b.pointerId, x: 22, y: 28 },
    ],
  }, exec());
  assert.equal(par.ok, true);
  assert.deepEqual(par.results.map((r) => [r.action, r.posted]), [['scroll', true], ['click', true]]);
  assert.equal((await h.hub.perform('click', { pointerId: a.pointerId, x: 10, y: 10, modifiers: ['alt'] }, exec())).code, 'INVALID_ARGUMENT');
  assert.equal((await h.hub.perform('scroll', { pointerId: a.pointerId, x: 10, y: 10, deltaLinesY: -1, modifiers: 'ctrl' }, exec())).code, 'INVALID_ARGUMENT');
  const modClick = await h.hub.perform('click', { pointerId: a.pointerId, x: 15, y: 25, modifiers: ['ctrl', 'shift', 'ctrl'] }, exec());
  assert.equal(modClick.ok, true);
  assert.deepEqual(h.host.ops('pointer.click').at(-1).payload.modifiers, ['ctrl', 'shift']);
  const modScroll = await h.hub.perform('scroll', { pointerId: a.pointerId, x: 15, y: 25, deltaLinesY: 2, modifiers: ['ctrl'] }, exec());
  assert.equal(modScroll.ok, true);
  assert.deepEqual(h.host.ops('pointer.scroll').at(-1).payload.modifiers, ['ctrl']);
  const noMod = await h.hub.perform('click', { pointerId: a.pointerId, x: 15, y: 25 }, exec());
  assert.equal(noMod.ok, true);
  assert.equal(Object.hasOwn(h.host.ops('pointer.click').at(-1).payload, 'modifiers'), false);
  await h.hub.dispose();
});
await test('hover is opt-in, reuses the authorized window, and requires the two-message receipt', async () => {
  const host = new FakeHost();
  host.scopedCancellation = true;
  const fixture = makeHub({ host });
  try {
    const pointer = await makePointer(fixture, '1001');
    const sibling = await makePointer(fixture, '1002');
    const controller = new AbortController();
    let reads = 0;
    fixture.ctx.cuaAccess.authorizeObservationBinding = async (_agent, app, window) => {
      assert.equal(app, pointer.appHandle);
      assert.ok(['1001', '1002'].includes(window));
      reads++;
      return { identity: IDENTITY, signal: controller.signal, current: () => !controller.signal.aborted };
    };
    const raw = [-300, 30, 100, 330], frame = [-290, 30, 90, 320];
    const hostInspect = { ok: true, windowTitle: 'Fixture', rawRect: raw, frameRect: frame, width: 400, height: 300 };
    let hoverReply = { ok: true, posted: true, messages: 2, hoverPosted: true };
    host.onRequest = async (operation, payload) => operation === 'pointer.inspect' ? hostInspect
      : operation === 'pointer.move' && payload.hoverMs !== undefined ? hoverReply : undefined;
    let tool;
    registerPointerTools(fixture.ctx, { pointers: fixture.hub }, definition => { tool = definition; return () => {}; });
    const plain = { action: 'move', pointerId: pointer.pointerId, x: 12, y: 30 };
    const hold = { ...plain, hoverMs: 400 };
    assert.match(await tool.execute(plain, exec()), /messages=1/);
    assert.equal(reads, 2, 'ordinary move also rechecks persistent access after the guard');
    for (const invalidDuration of [0, -1, 5001, 1.5, '400', null])
      assert.match(await tool.execute({ ...plain, hoverMs: invalidDuration }, exec()), /INVALID_ARGUMENT/);
    assert.match(await tool.execute({ ...hold, action: 'click' }, exec()), /INVALID_ARGUMENT/);
    assert.match(await tool.execute(hold, exec()), /PROTOCOL_MISMATCH/);
    assert.equal(host.ops('pointer.move').length, 1);

    host.hoverDwell = true;
    assert.match(await tool.execute(hold, exec()), /hoverPosted=true/);
    assert.equal(host.ops('pointer.move').at(-1).payload.hoverMs, 400);
    assert.equal(fixture.audit.entries.at(-1).params.hoverMs, 400);
    const point = {
      action: 'move', hoverMs: 400, pointerId: pointer.pointerId, appHandle: pointer.appHandle, windowId: pointer.windowId,
      screenPoint: { x: -270, y: 76, windowBounds: { x: -290, y: 30, width: 380, height: 290 } },
    };
    const result = JSON.parse(await tool.execute(point, exec()));
    assert.equal(result.hoverPosted, true);
    assert.equal(result.effectStatus, 'dispatched_unverified');
    const payload = host.ops('pointer.move').at(-1).payload;
    assert.deepEqual([payload.x, payload.y, payload.expectedRawRect, payload.expectedFrameRect], [30, 46, raw, frame]);
    const beforeMismatch = host.ops('pointer.move').length;
    assert.equal(JSON.parse(await tool.execute({ ...point, windowId: sibling.windowId }, exec())).code, 'WINDOW_CHANGED');
    assert.equal(host.ops('pointer.move').length, beforeMismatch);
    const batch = await fixture.hub.perform('parallel', { actions: [hold, { ...hold, pointerId: sibling.pointerId }] }, exec());
    assert.deepEqual(batch.results.map(result => result.hoverPosted), [true, true]);

    hoverReply = { ok: true, posted: true, messages: 1 };
    const partial = await fixture.hub.perform('move', hold, exec());
    assert.equal(partial.ok, false);
    assert.equal(partial.outcome, 'partial');
    assert.equal(partial.hoverPosted, undefined);
    assert.equal(fixture.audit.entries.at(-1).outcome, 'partial');
  } finally { await fixture.hub.dispose(); }
});

await test('live binding lease checks revocation synchronously and ignores ordinary window title changes', async () => {
  const host = new FakeHost();
  host.scopedCancellation = true;
  host.hoverDwell = true;
  const leaseController = new AbortController();
  let leaseReads = 0;
  let title = 'Untitled - Notepad';
  const fixture = makeHub({ host });
  fixture.ctx.cuaAccess.authorizeObservationBinding = async () => {
    leaseReads++;
    return { identity: IDENTITY, signal: leaseController.signal, current: () => !leaseController.signal.aborted };
  };
  host.onRequest = async (operation, payload) => {
    if (operation === 'pointer.inspect') return { ok: true, windowTitle: title, width: 200, height: 100 };
    if (operation === 'pointer.click') {
      assert.equal(payload.expectedTitle, undefined, 'no title freeze for ordinary clicks');
      title = '*Modified - Notepad';
      return { ok: true, posted: true, messages: 3 };
    }
  };
  try {
    const pointer = await makePointer(fixture, '1001');
    const readsAfterCreate = leaseReads;
    assert.equal((await fixture.hub.perform('click', press(pointer), exec())).ok, true);
    assert.equal((await fixture.hub.perform('click', press(pointer), exec())).ok, true, 'title edit after click 1 does not block click 2');
    assert.equal(leaseReads, readsAfterCreate + 4, 'initial grant and final persistent check per click');
    assert.equal(host.ops('pointer.inspect').length, 0, 'ordinary clicks skip the inspect IPC round trip');

    leaseController.abort();
    const denied = await fixture.hub.perform('click', press(pointer), exec());
    assert.equal(denied.code, 'NOT_AUTHORIZED');
    assert.equal(host.ops('pointer.click').length, 2, 'revoked binding blocks before native send');
  } finally { await fixture.hub.dispose(); }
});

await test('external denial during confirmation blocks dispatch even when the local binding stays current', async () => {
  const host = new FakeHost();
  host.scopedCancellation = true;
  let denied = false;
  const h = makeHub({ host, customKeywords: ['restricted'], userQuestions: {
    ask: async () => { denied = true; return { answers: [{ selected: ['允许本次操作'] }] }; },
  } });
  try {
    const pointer = await makePointer(h, '1001');
    const signal = new AbortController().signal;
    h.ctx.cuaAccess.authorizeObservationBinding = async () => denied ? null : { identity: IDENTITY, signal, current: () => true };
    host.onRequest = async op => op === 'pointer.inspect' ? { ok: true, windowTitle: 'Restricted' } : undefined;
    assert.equal((await h.hub.perform('click', press(pointer), exec())).code, 'NOT_AUTHORIZED');
    assert.equal(denied, true);
    assert.equal(host.ops('pointer.click').length, 0);
  } finally { await h.hub.dispose(); }
});

await test('revoking the official window binding cancels a dwell while the move receipt is preserved', async () => {
  const host = new FakeHost();
  host.hoverDwell = true;
  const fixture = makeHub({ host });
  const controller = new AbortController();
  const entered = deferred();
  try {
    const pointer = await makePointer(fixture, '1001');
    fixture.ctx.cuaAccess.authorizeObservationBinding = async () => ({
      identity: IDENTITY, signal: controller.signal, current: () => !controller.signal.aborted,
    });
    host.onRequest = async (operation, payload, options) => {
      if (operation !== 'pointer.move') return;
      const reply = new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('native dwell cancelled'), { code: 'CANCELLED', response: { posted: true, messages: 1 } }));
      }, { once: true }));
      assert.equal(payload.hoverMs, 500);
      entered.resolve();
      return reply;
    };
    const hovering = fixture.hub.perform('move', { pointerId: pointer.pointerId, x: 12, y: 30, hoverMs: 500 }, exec());
    try {
      assert.ok(await waitFor(() => host.ops('pointer.move').length === 1), 'native move began');
      await entered.promise;
    } finally { controller.abort(); }
    const result = await hovering;
    assert.equal(result.code, 'CANCELLED');
    assert.equal(result.outcome, 'partial');
    assert.equal(result.posted, true);
    assert.equal(host.ops('pointer.move').length, 1);
  } finally { await fixture.hub.dispose(); }
});

await test('explicit bound scroll returns a structured receipt; wrong app/window/agent, revocation and incomplete native send never authorize another route', async () => {
  let allowed=true;
  const h = makeHub({authorize:async()=>allowed?IDENTITY:null});
  const p = await makePointer(h,'1001');
  const registrations=[];registerPointerTools(h.ctx,{pointers:h.hub},tool=>{registrations.push(tool);return ()=>{};});
  const tool=registrations[0];
  const args={action:'scroll',pointerId:p.pointerId,appHandle:p.appHandle,windowId:p.windowId,x:15,y:25,deltaLinesY:-2};
  const call=async (changes={},agent='agent-1')=>JSON.parse(await tool.execute({...args,...changes},exec(agent)));
  assert.deepEqual(await call(),{pointerId:p.pointerId,appHandle:p.appHandle,windowId:p.windowId,dispatched:true,effectStatus:'dispatched_unverified'});
  assert.equal(h.host.ops('pointer.scroll').length,1);
  for(const wrong of [{appHandle:'other'},{windowId:'9999'},{windowId:undefined},{appHandle:undefined}]){
    const r=await call(wrong);assert.equal(r.dispatched,false);assert.equal(r.effectStatus,'not_dispatched');assert.equal(h.host.ops('pointer.scroll').length,1);
  }
  assert.equal((await call({},'agent-other')).dispatched,false);assert.equal(h.host.ops('pointer.scroll').length,1);
  allowed=false;assert.equal((await call()).dispatched,false);assert.equal(h.host.ops('pointer.scroll').length,1);
  allowed=true;h.host.onRequest=async op=>op==='pointer.scroll'?{ok:false,posted:false,messages:1,partial:true}:undefined;
  const uncertain=await call();assert.equal(uncertain.dispatched,false);assert.equal(uncertain.effectStatus,'partial_unverified');assert.equal(h.host.ops('pointer.scroll').length,2);
  // Existing unbound API still returns its original Chinese text.
  assert.match(await tool.execute({action:'scroll',pointerId:p.pointerId,x:15,y:25,deltaLinesY:-1},exec()),/\[|computer_mouse scroll/);
  await h.hub.dispose();
});


await test('screenPoint explicit click: public tool reuses native inspect+click, single raw-origin conversion at four DPI and negative origin', async()=>{
  const host=new FakeHost(); host.scopedCancellation=true;
  const h=makeHub({host});
  const p=await makePointer(h,'1001');
  const registrations=[];registerPointerTools(h.ctx,{pointers:h.hub},t=>{registrations.push(t);return ()=>{};});
  const tool=registrations[0];
  const base={action:'click',pointerId:p.pointerId,appHandle:p.appHandle,windowId:p.windowId};
  let inspected;
  for(const [dpi,inset] of [[96,7],[120,9],[144,11],[192,14]]) {
    const raw=[dpi===144?-1200:270,240,dpi===144?-200:1074,929];
    const frame=[raw[0]+inset,raw[1],raw[2]-inset,raw[3]-inset];
    const x=frame[0]+142,y=frame[1]+128;
    const screenPoint={x,y,windowBounds:{x:frame[0],y:frame[1],width:frame[2]-frame[0],height:frame[3]-frame[1]}};
    host.onRequest=async(op,payload)=>{
      if(op==='pointer.inspect'){
        assert.equal(payload.screenGeometry,true);assert.equal(payload.pointerId,p.pointerId);inspected=payload;
        return {ok:true,windowTitle:'Fixture',rawRect:raw,frameRect:frame,width:raw[2]-raw[0],height:raw[3]-raw[1]};
      }
    };
    const before=host.ops('pointer.click').length;
    const result=JSON.parse(await tool.execute({...base,screenPoint},exec()));
    assert.deepEqual(result,{pointerId:p.pointerId,appHandle:p.appHandle,windowId:p.windowId,dispatched:true,effectStatus:'dispatched_unverified'});
    assert(inspected);assert.equal(host.ops('pointer.click').length,before+1);
    const payload=host.ops('pointer.click').at(-1).payload;
    assert.deepEqual([payload.x,payload.y],[142+inset,128]);
    assert.deepEqual(payload.expectedRawRect,raw); assert.deepEqual(payload.expectedFrameRect,frame);
    assert.equal(Object.hasOwn(payload,'screenPoint'),false);
    assert.equal(h.audit.entries.at(-1).params.x,payload.x);
    assert.equal(h.audit.entries.at(-1).params.y,payload.y);
  }
  // Existing input uses its exact former window-local payload and inspect request.
  host.onRequest=async(op,payload)=>op==='pointer.inspect'?(assert.equal(payload.screenGeometry,undefined),{ok:true,windowTitle:'Fixture',width:804,height:689}):undefined;
  assert.match(await tool.execute({action:'click',pointerId:p.pointerId,x:153,y:128},exec()),/posted=true/);
  const legacy=host.ops('pointer.click').at(-1).payload;
  assert.equal(legacy.expectedRawRect,undefined);assert.equal(legacy.expectedFrameRect,undefined);assert.equal(legacy.x,153);
  await h.hub.dispose();
});
await test('screenPoint rejects stale geometry, ambiguous input, wrong window/agent and missing verified raw rect without dispatch or fallback', async()=>{
  const host=new FakeHost(); host.scopedCancellation=true;
  let allow=true;
  const h=makeHub({host,authorize:async()=>allow?IDENTITY:null});
  const p=await makePointer(h,'1001');
  const registrations=[];registerPointerTools(h.ctx,{pointers:h.hub},t=>{registrations.push(t);return ()=>{};});
  const tool=registrations[0];
  const screenPoint={x:463,y:342,windowBounds:{x:281,y:240,width:782,height:678}};
  const base={action:'click',pointerId:p.pointerId,appHandle:p.appHandle,windowId:p.windowId,screenPoint};
  const reply={ok:true,windowTitle:'Fixture',rawRect:[270,240,1074,929],frameRect:[281,240,1063,918],width:804,height:689};
  let info=reply;
  host.onRequest=async op=>op==='pointer.inspect'?info:undefined;
  for(const changes of [
    {x:142,y:128},{windowId:'1002'},{appHandle:'other'},{windowId:undefined},{screenPoint:{...screenPoint,x:1.5}},
    {screenPoint:{...screenPoint,x:1063}},{screenPoint:{...screenPoint,windowBounds:{...screenPoint.windowBounds,width:0}}},
    {screenPoint:{...screenPoint,windowBounds:{...screenPoint.windowBounds,width:2147483647}}},
    {screenPoint:{...screenPoint,unrelated:true}},{screenPoint:null}
  ]) {
    const r=JSON.parse(await tool.execute({...base,...changes},exec()));assert.equal(r.dispatched,false);
    assert.equal(host.ops('pointer.click').length,0);
  }
  assert.equal(JSON.parse(await tool.execute(base,exec('other-agent'))).dispatched,false);
  assert.equal(host.ops('pointer.click').length,0);
  for(const altered of [
    {...reply,rawRect:undefined},{...reply,width:805},{...reply,frameRect:[282,240,1064,918]},
    {...reply,frameRect:[281,240,1063,919]},{...reply,rawRect:[500,240,1304,929]},
    {...reply,rawRect:[270,240,1074.2,929]}
  ]) {
    info=altered;assert.equal(JSON.parse(await tool.execute(base,exec())).dispatched,false);
    assert.equal(host.ops('pointer.click').length,0);
  }
  allow=false; info=reply;
  assert.equal(JSON.parse(await tool.execute(base,exec())).dispatched,false);
  assert.equal(host.ops('pointer.click').length,0);
  allow=true;
  host.fail['pointer.click']={code:'WINDOW_CHANGED', response:{ok:false,posted:false,messages:0}};
  const stopped=JSON.parse(await tool.execute(base,exec()));
  assert.equal(stopped.dispatched,false);assert.equal(host.ops('pointer.click').length,1);
  assert.equal(host.ops('pointer.move').length,0);assert.equal(host.ops('pointer.scroll').length,0);
  await h.hub.dispose();
});

await test('screenPoint supports clickCount:2, scroll, and parallel; drag modifiers gated by host.dragModifiers; batchScroll cohorts scroll', async () => {
  const host = new FakeHost();
  host.scopedCancellation = true;
  host.parallelBatch = true;
  host.dragModifiers = false;
  host.batchScroll = true;
  const h = makeHub({ host });
  const p1 = await makePointer(h, '1001');
  const p2 = await makePointer(h, '1002');
  const registrations = [];
  registerPointerTools(h.ctx, { pointers: h.hub }, (t) => { registrations.push(t); return () => {}; });
  const tool = registrations[0];
  const sp = { x: 381, y: 340, windowBounds: { x: 281, y: 240, width: 782, height: 678 } };
  host.onRequest = async (op) => op === 'pointer.inspect'
    ? { ok: true, windowTitle: 'Fixture', rawRect: [270, 240, 1074, 929], frameRect: [281, 240, 1063, 918], width: 804, height: 689 }
    : undefined;

  // Double-click with screenPoint (returns structured JSON receipt)
  const dbl = JSON.parse(await tool.execute({ action: 'click', pointerId: p1.pointerId, appHandle: p1.appHandle, windowId: p1.windowId, clickCount: 2, screenPoint: sp }, exec()));
  assert.equal(dbl.dispatched, true);
  assert.equal(host.ops('pointer.click').at(-1).payload.clickCount, 2);
  assert.equal(host.ops('pointer.click').at(-1).payload.x, 111);

  // Scroll with screenPoint (bound scroll returns structured JSON receipt)
  const scr = JSON.parse(await tool.execute({ action: 'scroll', pointerId: p1.pointerId, appHandle: p1.appHandle, windowId: p1.windowId, deltaLinesY: -2, screenPoint: sp }, exec()));
  assert.equal(scr.dispatched, true);
  assert.equal(host.ops('pointer.scroll').at(-1).payload.x, 111);

  // Parallel with screenPoint
  const parSp = await tool.execute({
    action: 'parallel',
    actions: [
      { action: 'click', pointerId: p1.pointerId, appHandle: p1.appHandle, windowId: p1.windowId, screenPoint: sp },
      { action: 'scroll', pointerId: p2.pointerId, appHandle: p2.appHandle, windowId: p2.windowId, deltaLinesY: -1, screenPoint: sp },
    ],
  }, exec());
  assert.match(parSp, /2\/2/);

  // drag modifiers gated by host.dragModifiers
  const blockedDrag = await h.hub.perform('drag', { pointerId: p1.pointerId, fromX: 10, fromY: 10, toX: 50, toY: 50, modifiers: ['ctrl'] }, exec());
  assert.equal(blockedDrag.ok, false);
  assert.equal(blockedDrag.code, 'PROTOCOL_MISMATCH');
  host.dragModifiers = true;
  const okDrag = await h.hub.perform('drag', { pointerId: p1.pointerId, fromX: 10, fromY: 10, toX: 50, toY: 50, modifiers: ['ctrl', 'shift'] }, exec());
  assert.equal(okDrag.ok, true);
  assert.deepEqual(host.ops('pointer.drag').at(-1).payload.modifiers, ['ctrl', 'shift']);

  // batchScroll cohorts simple parallel scroll
  host.calls.length = 0;
  const parScroll = await h.hub.perform('parallel', {
    actions: [
      { action: 'scroll', pointerId: p1.pointerId, x: 20, y: 20, deltaLinesY: -2 },
      { action: 'scroll', pointerId: p2.pointerId, x: 30, y: 30, deltaLinesY: 2 },
    ],
  }, exec());
  assert.equal(parScroll.ok, true);
  const scrollPayloads = host.ops('pointer.scroll').map((c) => c.payload);
  assert.equal(scrollPayloads.length, 2);
  assert.ok(scrollPayloads[0].cohortId && scrollPayloads[0].cohortId === scrollPayloads[1].cohortId, 'batchScroll shares cohortId');
  assert.equal(scrollPayloads[0].cohortSize, 2);
  await h.hub.dispose();
});

// ---------------------------------------------------------------- cleanup + summary
try { rmSync(helperDir, { recursive: true, force: true }); } catch { /* helper may still be exiting on Windows */ }
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const f of failures) console.error(`FAILED: ${f.name}\n${f.error?.stack ?? f.error}`);
  process.exit(1);
}
