/**
 * Regression checks for the pointer / parallel-input / virtual-list review fixes.
 * Pure in-memory fakes only: no pointerhost.exe, no real window and no system input.
 * Run: node scripts/review-fixes-pointer.test.mjs
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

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

const { PointerHub } = await import('../src/pointers/hub.js');
const { registerPointerTools } = await import('../src/toolkit/pointer-tools.js');
const { revealListItem } = await import('../src/virtual-list.js');
const { bindInputProvider, parallelInput } = await import('../src/parallel-input.js');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  FAIL ${name}\n     ${String(error?.stack ?? error).split('\n').slice(0, 8).join('\n     ')}`);
  }
}
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const IDENTITY = { id: 'app-1', name: '记事本', executablePath: 'C:\\Windows\\System32\\notepad.exe' };
const exec = (id = 'agent-1', signal) => ({ agent: { id }, ...(signal ? { signal } : {}) });
const press = (p) => ({ pointerId: p.pointerId, x: 5, y: 5 });

class FakeHost {
  constructor() {
    this.calls = [];
    this.running = false;
    this.onRequest = null;
  }
  async ensureReady() { this.running = true; return 4242; }
  async request(op, payload = {}, opts) {
    this.calls.push({ op, payload, opts });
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
  async stop() { this.running = false; }
  ops(name) { return this.calls.filter((call) => call.op === name); }
}

function makeHub({ host = new FakeHost(), customKeywords = [], officialWaitMs = 60 } = {}) {
  const handlers = new Map();
  const cuaAccess = { authorizeWindowRead: async () => IDENTITY };
  const ctx = {
    get(name) {
      if (name === 'cuaAccess') return cuaAccess;
      return undefined;
    },
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(handler);
      return () => { handlers.get(name)?.delete(handler); };
    },
    emit(name, ...args) { for (const handler of [...(handlers.get(name) ?? [])]) handler(...args); },
  };
  const store = { multiPointer: true, readOnly: false, parallelWindows: true, customKeywords: [...customKeywords], customApps: [] };
  const audit = { entries: [], record(entry) { this.entries.push(entry); return entry; } };
  const hub = new PointerHub(ctx, {
    store, audit, logger: () => {}, host, officialWaitMs,
    onWriteStart: () => null, onWriteEnd: () => {},
  });
  return { hub, ctx, store, host, audit };
}

async function makePointer(h, windowId, appHandle = 'app-1') {
  const created = await h.hub.perform('create', { appHandle, windowId: String(windowId) }, exec());
  assert.equal(created.ok, true, 'create pointer failed: ' + JSON.stringify(created));
  return created.pointer;
}

const waitForObs = async (readFn, pred, timeoutMs) => {
  const start = Date.now();
  let value = await readFn();
  while (!pred(value) && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    value = await readFn();
  }
  return { matched: pred(value), value };
};

console.log('=== review fixes: pointer / parallel-input / virtual-list ===');

await test('virtual-list: two horizontal scrolls (same names shifted on x, then target enters) locate the item; center/viewport checks remain', async () => {
  const make = (targetX) => {
    let step = 0;
    const scrolls = [];
    const frames = [
      [['A', 0], ['B', 100], ['C', 200], ['Zed', 500]],
      [['A', 100], ['B', 200], ['C', 300], ['Zed', 400]],
      [['A', 200], ['B', 300], ['C', 400], ['Zed', targetX]],
    ];
    const win = { async scroll(args) { scrolls.push(args); step += 1; return { dispatched: true, effectStatus: 'dispatched_unverified' }; } };
    const readTree = async () => {
      const tree = ['- [l1] List "Items" patterns=["Scroll"] bounds=[0,0,400,200]',
        ...frames[Math.min(step, 2)].map(([name, x]) => `  - [${name}] ListItem "${name}" bounds=[${x},10,90,30]`)].join('\n');
      return { snapshotId: 's' + step, windowId: '1001', windows: [{ windowId: '1001', bounds: { x: 0, y: 0, width: 400, height: 200 } }], truncated: false, hasUnreadableElements: false, superseded: false, tree };
    };
    return { win, scrolls, readTree };
  };
  const ok = make(300);
  const found = await revealListItem(ok.win, { container: { role: 'List', name: 'Items' }, role: 'ListItem', name: 'Zed', x: 100, y: 100, deltaLinesX: 2, deltaLinesY: 0, maxSteps: 5 }, ok.readTree, waitForObs);
  assert.equal(found.status, 'found', JSON.stringify(found));
  assert.equal(found.elementId, 'Zed');
  assert.equal(found.steps, 2);
  assert.equal(ok.scrolls.length, 2);
  assert.ok(ok.scrolls.every((s) => s.deltaLinesX === 2 && s.deltaLinesY === 0), 'horizontal wheel only');
  assert.ok(found.screenPoint === undefined, 'bridge-less fixture has no physical window frame');

  // Partially clipped on the right: the target is visible but not centered, so it must not be reported found.
  const clipped = make(380);
  const partial = await revealListItem(clipped.win, { container: { role: 'List', name: 'Items' }, role: 'ListItem', name: 'Zed', x: 100, y: 100, deltaLinesX: 2, deltaLinesY: 0, maxSteps: 5 }, clipped.readTree, waitForObs);
  assert.notEqual(partial.status, 'found');
  assert.equal(partial.status, 'target_partially_visible');
  assert.equal(clipped.scrolls.length, 2, 'no extra wheel for an off-center target');
});

await test('virtual-list: maxDepth/maxElements reject out-of-range values locally and forward official bounds', async () => {
  const readOpts = [];
  const read = async (opts) => {
    readOpts.push(opts);
    return { snapshotId: 's1', windowId: '1001', windows: [{ windowId: '1001', bounds: { x: 0, y: 0, width: 100, height: 100 } }], truncated: false, hasUnreadableElements: false, superseded: false,
      tree: '- [l1] List "L" bounds=[0,0,100,100]\n  - [i] ListItem "X" bounds=[10,10,20,20]' };
  };
  const win = { scroll: async () => ({ dispatched: true }) };
  const base = { container: { role: 'List', name: 'L' }, role: 'ListItem', name: 'X', x: 10, y: 10 };
  for (const bad of [{ maxDepth: 101 }, { maxDepth: 0 }, { maxDepth: 1.5 }, { maxElements: 10001 }, { maxElements: 9 }, { maxElements: 20001 }]) {
    await assert.rejects(() => revealListItem(win, { ...base, ...bad }, read, waitForObs), TypeError, JSON.stringify(bad));
  }
  const ok = await revealListItem(win, { ...base, maxDepth: 100, maxElements: 10000 }, read, waitForObs);
  assert.equal(ok.status, 'found');
  assert.equal(readOpts[0].maxDepth, 100);
  assert.equal(readOpts[0].maxElements, 10000);
});

await test('parallel-input: real official flag tokens accepted; disabled/valueWritable=false rejected before posting; label/value text never parsed as flags', async () => {
  const mk = (flagFor) => {
    const values = new Map([['1001', ''], ['1002', '']]);
    const state = { name: 'Body' };
    const tool = {
      async execute({ method, params }) {
        if (method === 'getState') {
          const flag = flagFor(params.windowId);
          return { appHandle: params.appHandle, windowId: params.windowId, snapshotId: `s-${params.windowId}-${values.get(params.windowId).length}`, truncated: false, hasUnreadableElements: false, superseded: false, diffRequested: false,
            tree: `- [42/0] Window "W${params.windowId}"\n  - [42/1] Edit ${flag} ${JSON.stringify(state.name)} = ${JSON.stringify(values.get(params.windowId))}` };
        }
        if (method === 'setValue') { values.set(params.windowId, params.value); return { dispatched: true, effectStatus: 'dispatched_unverified' }; }
        throw new Error('unexpected ' + method);
      },
    };
    bindInputProvider(tool, { finishProgram() {} }, (_exec, target, before) => {
      before(async () => {});
      return { application: 'app-' + target.windowId, current: () => true, close: () => {} };
    });
    return { tool, values, state };
  };
  const ac = new AbortController();
  const deps = (tool) => ({ store: { multiPointer: true, parallelWindows: true, readOnly: false }, pointers: { inputSignal: ac.signal }, resolve: () => tool });
  const run = (fixture, name, text) => {
    fixture.state.name = name;
    return parallelInput([
      { appHandle: 'h1', windowId: '1001', elementId: '42/1', name, text },
      { appHandle: 'h2', windowId: '1002', elementId: '42/1', name, text },
    ], { agent: { id: 'a1' }, signal: ac.signal, callId: 'c1' }, deps(fixture.tool));
  };

  const real = 'selected=false expanded=false valueWritable=true selectionWritable=true';
  const accepted = mk(() => real);
  const ok = await run(accepted, 'Body', 'ok');
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.ok(ok.results.every((r) => r.status === 'verified_value'));

  for (const flag of ['disabled valueWritable=true', 'valueWritable=false']) {
    const rejected = mk(() => flag);
    const out = await run(rejected, 'Body', 'ok');
    assert.equal(out.ok, false, flag);
    assert.equal(out.posted, false, flag);
    assert.equal(out.code, 'INPUT_NOT_READY', flag);
    assert.equal(rejected.values.get('1001'), '', flag + ' must not write');
  }

  const trickyName = 'enabled=false readonly=true disabled';
  const trickyValue = 'x enabled=false readonly=true offscreen\n"quoted" = y';
  const tricky = mk(() => real);
  const trickyOut = await run(tricky, trickyName, trickyValue);
  assert.equal(trickyOut.ok, true, JSON.stringify(trickyOut));
  assert.equal(tricky.values.get('1001'), trickyValue);

  const longText = 'x'.repeat(4096);
  const long = mk(() => real);
  const longOut = await run(long, 'Body', longText);
  assert.equal(longOut.ok, true, '4096 UTF-16 units remain accepted');
  assert.equal(long.values.get('1002'), longText);
});

await test('hub: quarantine overflow is fail-closed; oldest quarantined window is never evicted', async () => {
  const host = new FakeHost();
  host.onRequest = async (op) => {
    if (op === 'pointer.click') throw Object.assign(new Error('uncertain timeout'), { code: 'WORKER_TIMEOUT' });
  };
  const h = makeHub({ host, officialWaitMs: 40 });
  try {
    h.hub.attach();
    const first = await makePointer(h, '1001');
    const failed = await h.hub.perform('click', press(first), exec());
    assert.equal(failed.ok, false);
    assert.equal(failed.outcome, 'unknown');
    for (let w = 1002; w <= 1065; w++) {
      const p = await makePointer(h, w);
      const r = await h.hub.perform('click', press(p), exec());
      assert.equal(r.ok, false, 'window ' + w);
      const closed = await h.hub.perform('close', { pointerId: p.pointerId }, exec());
      assert.equal(closed.ok, true);
    }
    const before = host.ops('pointer.click').length;
    assert.equal(before, 65);
    const oldest = await h.hub.perform('click', press(first), exec());
    assert.equal(oldest.ok, false, 'oldest quarantined window must stay blocked');
    assert.equal(oldest.code, 'WORKER_UNCERTAIN');
    assert.equal(host.ops('pointer.click').length, before, 'no native dispatch after overflow');
    const fresh = await h.hub.perform('create', { appHandle: 'app-1', windowId: '2001' }, exec());
    assert.equal(fresh.ok, false, 'overflow blocks new pointers too');
    assert.equal(fresh.code, 'WORKER_UNCERTAIN');
  } finally { await h.hub.dispose(); }
});

await test('hub: windowless typeText/paste count as global system input; explicit useSystemInput:false stays app-scoped; all settle paths decrement', async () => {
  const h = makeHub({ officialWaitMs: 40 });
  try {
    h.hub.attach();
    const p = await makePointer(h, '1001');
    for (const method of ['typeText', 'paste']) {
      let finish;
      const finished = new Promise((resolve) => { finish = resolve; });
      h.ctx.emit('cua/operation-submit', { sessionId: 's', method, target: { appId: 'app-2', appName: 'Other' }, finished });
      assert.equal(h.hub.officialPending('1001', 'app-1'), 1, method + ' blocks other apps');
      assert.equal(h.hub.officialPending('1001', 'app-2'), 1, method + ' counts globally');
      const blocked = await h.hub.perform('move', { pointerId: p.pointerId, x: 1, y: 1 }, exec());
      assert.equal(blocked.ok, false, method);
      assert.equal(blocked.code, 'OFFICIAL_IN_FLIGHT', method);
      finish({});
      await tick(15);
      assert.equal(h.hub.officialPending(), 0, method + ' fulfilled decrements');
    }
    const rejected = Promise.reject(new Error('nope'));
    rejected.catch(() => {});
    h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'typeText', target: { appId: 'app-2', appName: 'Other' }, finished: rejected });
    assert.equal(h.hub.officialPending(), 1);
    await tick(15);
    assert.equal(h.hub.officialPending(), 0, 'rejected decrements');
    h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'paste', target: { appId: 'app-2', appName: 'Other' } });
    assert.equal(h.hub.officialPending(), 0, 'missing finished does not stay in flight');

    let finishLocal;
    h.ctx.emit('cua/operation-submit', { sessionId: 's', method: 'typeText', useSystemInput: false, target: { appId: 'app-2', appName: 'Other' }, finished: new Promise((resolve) => { finishLocal = resolve; }) });
    assert.equal(h.hub.officialPending('1001', 'app-1'), 0, 'explicit useSystemInput:false is app-scoped');
    assert.equal((await h.hub.perform('move', { pointerId: p.pointerId, x: 2, y: 2 }, exec())).ok, true);
    finishLocal({});
    await tick(15);
    assert.equal(h.hub.officialPending(), 0);
  } finally { await h.hub.dispose(); }
});

await test('hub: explicit holdMs cohorts require independentHold; plain click/move cohorts and zero hold do not', async () => {
  const host = new FakeHost();
  host.parallelBatch = true;
  host.scopedCancellation = true;
  host.independentHold = false;
  host.onRequest = async (op) => op === 'pointer.inspect' ? { ok: true, windowTitle: 'Fixture', width: 200, height: 100 } : undefined;
  const h = makeHub({ host });
  try {
    const a = await makePointer(h, '1001'), b = await makePointer(h, '1002');
    let r = await h.hub.perform('parallel', { actions: [a, b].map((p) => ({ action: 'click', ...press(p), holdMs: 5000 })) }, exec());
    assert.ok(r.results.every((x) => x.ok), JSON.stringify(r));
    assert.ok(host.ops('pointer.click').every((c) => c.payload.cohortId === undefined), 'old helper: explicit hold falls back to per-window dispatch');
    assert.equal(host.ops('pointer.click').length, 2);

    host.calls.length = 0;
    r = await h.hub.perform('parallel', { actions: [a, b].map((p) => ({ action: 'click', ...press(p) })) }, exec());
    assert.ok(r.results.every((x) => x.ok), JSON.stringify(r));
    assert.ok(host.ops('pointer.click').every((c) => typeof c.payload.cohortId === 'string'), 'ordinary click still cohorts');

    host.calls.length = 0;
    r = await h.hub.perform('parallel', { actions: [a, b].map((p) => ({ action: 'click', ...press(p), holdMs: 0 })) }, exec());
    assert.ok(r.results.every((x) => x.ok), JSON.stringify(r));
    assert.ok(host.ops('pointer.click').every((c) => typeof c.payload.cohortId === 'string'), 'holdMs:0 has nothing to release independently');

    host.independentHold = true;
    host.calls.length = 0;
    r = await h.hub.perform('parallel', { actions: [a, b].map((p) => ({ action: 'click', ...press(p), holdMs: 5000 })) }, exec());
    assert.ok(r.results.every((x) => x.ok), JSON.stringify(r));
    assert.ok(host.ops('pointer.click').every((c) => typeof c.payload.cohortId === 'string'), 'new helper cohorts explicit holds');
    assert.equal(host.ops('pointer.inspect').length, 0);
  } finally { await h.hub.dispose(); }
});

await test('hub: custom keyword hit in one cohort lane blocks the whole group before any native input', async () => {
  const host = new FakeHost();
  host.parallelBatch = true;
  host.scopedCancellation = true;
  host.independentHold = true;
  let h;
  let b;
  host.onRequest = async (op, payload) => {
    if (op !== 'pointer.inspect') return undefined;
    return { ok: true, windowTitle: b && payload.pointerId === b.pointerId ? 'Forbidden Window' : 'Allowed Window', width: 200, height: 100 };
  };
  h = makeHub({ host, customKeywords: ['Forbidden'] });
  try {
    const a = await makePointer(h, '1001');
    b = await makePointer(h, '1002');
    const r = await h.hub.perform('parallel', { actions: [a, b].map((p) => ({ action: 'click', ...press(p) })) }, exec());
    assert.equal(host.ops('pointer.click').length, 0, 'no lane may dispatch');
    assert.deepEqual(r.results.map((x) => x.code).sort(), ['PARALLEL_NOT_STARTED', 'PARALLEL_RISK']);
    assert.equal(host.ops('pointer.inspect').length, 2, 'both lanes inspect their current title');
    assert.equal(h.audit.entries.filter((e) => e.outcome === 'dispatched').length, 0);
  } finally { await h.hub.dispose(); }
});

await test('pointer-tools: structured screenPoint receipt carries partial failure fields and leaves success shape unchanged', async () => {
  const host = new FakeHost();
  host.scopedCancellation = true;
  let fail = true;
  host.onRequest = async (op, payload) => {
    if (op === 'pointer.inspect') return { ok: true, windowTitle: 'Fixture', width: 200, height: 100, rawRect: [0, 0, 200, 100], frameRect: [0, 0, 200, 100] };
    if (op === 'pointer.click') {
      if (!fail) return { ok: true, posted: true, messages: 3, x: payload.x, y: payload.y };
      const error = Object.assign(new Error('助手未确认窗口消息完整投递'), { code: 'POST_FAILED' });
      error.response = { ok: false, code: 'POST_FAILED', posted: true, messages: 2, releasePosted: true };
      throw error;
    }
    return undefined;
  };
  const h = makeHub({ host });
  try {
    const regs = [];
    registerPointerTools(h.ctx, { pointers: h.hub }, (tool) => { regs.push(tool); return () => {}; });
    const tool = regs[0];
    const p = await makePointer(h, '1001');
    const args = { action: 'click', pointerId: p.pointerId, appHandle: p.appHandle, windowId: p.windowId, clickCount: 2, screenPoint: { x: 10, y: 10, windowBounds: { x: 0, y: 0, width: 200, height: 100 } } };
    const partial = JSON.parse(await tool.execute(args, exec()));
    assert.equal(partial.dispatched, false);
    assert.equal(partial.effectStatus, 'partial_unverified');
    assert.equal(partial.code, 'POST_FAILED');
    assert.equal(partial.outcome, 'partial');
    assert.equal(partial.partial, true);
    assert.equal(partial.messages, 2);
    assert.equal(partial.releasePosted, true);
    assert.equal(typeof partial.error, 'string');
    assert.ok(partial.error.length > 0);

    fail = false;
    const ok = JSON.parse(await tool.execute(args, exec()));
    assert.equal(ok.dispatched, true);
    assert.equal(ok.effectStatus, 'dispatched_unverified');
    assert.deepEqual(Object.keys(ok).sort(), ['appHandle', 'dispatched', 'effectStatus', 'pointerId', 'windowId']);
  } finally { await h.hub.dispose(); }
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
