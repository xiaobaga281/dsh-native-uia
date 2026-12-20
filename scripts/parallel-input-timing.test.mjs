// Synthetic anonymous timing tests: no desktop, no PowerShell, no native input.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { parallelInput, bindInputProvider } from '../src/parallel-input.js';

const PHASES = ['openMs', 'prepareReadMs', 'barrierMs', 'writeMs', 'verifyReadMs', 'closeMs'];
const SECRET = 'secret-timing-fixture-9f3a';
const items = [
  { appHandle: SECRET + '-app1', windowId: '11', elementId: '42/11/1', name: SECRET + '-field1', text: SECRET + '-text1' },
  { appHandle: SECRET + '-app2', windowId: '22', elementId: '42/22/2', name: SECRET + '-field2', text: SECRET + '-text2' },
];
const row = (item, value) => `- [${item.elementId}] Edit valueWritable=true "${item.name}" = ${JSON.stringify(value)}`;
const savedEnv = process.env.DSH_NATIVE_UIA_POINTER_TIMINGS;
afterEach(() => {
  if (savedEnv === undefined) delete process.env.DSH_NATIVE_UIA_POINTER_TIMINGS;
  else process.env.DSH_NATIVE_UIA_POINTER_TIMINGS = savedEnv;
});

function fakeClock() {
  const state = { now: 0, calls: 0, hook: null };
  state.hook = () => {
    state.calls++;
    state.now++;
    return state.now;
  };
  return state;
}

// The fake clock advances one unit per call, so every awaited stage consumes a
// distinct interval and can be asserted without any wall-clock or desktop wait.
function fixture({ mode = 'ok', clock } = {}) {
  const values = new Map();
  const calls = [];
  const closed = [];
  const check = async () => {};
  const tool = bindInputProvider({
    async execute({ method, params: p }, exec) {
      const item = items.find(x => x.windowId === p.windowId);
      assert.ok(item, 'fixture received a known window');
      clock?.hook();
      calls.push(method);
      if (method === 'getState') {
        const value = values.get(p.windowId) ?? '';
        return { ...p, snapshotId: 'snapshot-' + p.windowId, truncated: false,
          appHandle: item.appHandle, tree: row(item, value), scene: { status: 'ready' } };
      }
      assert.equal(method, 'setValue');
      assert.equal(p.value, item.text);
      values.set(p.windowId, item.text);
      if (mode === 'partial' && p.windowId === '22')
        throw Object.assign(new Error('write refused'), { code: 'UNCONFIRMED' });
      return { dispatched: true, effectStatus: 'dispatched_unverified' };
    },
  }, { finishProgram() { clock?.hook(); } }, async (_exec, target, gate) => {
    clock?.hook();
    await gate(check);
    return { application: target.appHandle, async close() { clock?.hook(); closed.push(target.windowId); } };

  });
  const deps = {
    store: { multiPointer: true, parallelWindows: true },
    pointers: { inputSignal: new AbortController().signal },
    resolve: () => tool,
  };
  const run = () => parallelInput(items, {
    agent: {}, signal: new AbortController().signal, callId: 'timing-test',
    ...(clock ? { timings: clock.hook } : {}),
  }, deps);
  return { run, calls, closed };
}

function assertAnonymous(timings, lanes) {
  assert.ok(Object.isFrozen(timings));
  assert.deepEqual(Object.keys(timings).sort(), ['lanes', 'totalMs', ...PHASES].sort());
  assert.equal(timings.lanes, lanes);
  for (const key of ['totalMs', ...PHASES]) {
    assert.equal(typeof timings[key], 'number', key);
    assert.ok(Number.isFinite(timings[key]) && timings[key] >= 0, key);
  }
  const text = JSON.stringify(timings);
  assert.ok(!text.includes(SECRET), 'timings leaked target text or identifiers');
}

test('default response has no timing field and performs no timing work', async () => {
  const clock = fakeClock();
  const x = fixture();
  const before = clock.calls;
  const result = await x.run();
  assert.equal(result.ok, true);
  assert.ok(!Object.hasOwn(result, 'timings'));
  assert.equal(clock.calls, before, 'no injected clock was touched by default');
});

test('env enables anonymous numeric aggregates without changing the default tool surface', async () => {
  process.env.DSH_NATIVE_UIA_POINTER_TIMINGS = '1';
  const x = fixture();
  const result = await x.run();
  assert.equal(result.ok, true);
  assertAnonymous(result.timings, 2);
  assert.ok(Object.isFrozen(result));
  for (const phase of PHASES)
    assert.ok(result.timings[phase] <= result.timings.totalMs, phase + ' exceeds wall total');
});

test('injected clock records all phases for two successful lanes', async () => {
  const clock = fakeClock();
  const x = fixture({ clock });
  const result = await x.run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assertAnonymous(result.timings, 2);
  assert.equal(x.calls.filter(m => m === 'getState').length, 4, 'fresh readback remains intact');
  assert.ok(result.timings.closeMs > 0, 'cleanup is included in the measured phases');
  assert.ok(result.timings.totalMs >= result.timings.closeMs, 'wall total includes cleanup');
});

test('partial write error returns safe timings with one unknown lane', async () => {
  const clock = fakeClock();
  const partial = await fixture({ mode: 'partial', clock }).run();
  assert.equal(partial.ok, false);
  assert.equal(partial.next, 'inspect_without_replay');
  assert.deepEqual(partial.results.map(r => r.status), ['verified_value', 'unknown']);
  assertAnonymous(partial.timings, 2);
});

test('early rejects also return timings when enabled', async () => {
  const clock = fakeClock();
  const invalid = await parallelInput([items[0]], {
    agent: {}, signal: new AbortController().signal, callId: 'timing-test', timings: clock.hook,
  }, { store: { multiPointer: true, parallelWindows: true }, pointers: { inputSignal: new AbortController().signal }, resolve: () => null });
  assert.equal(invalid.code, 'INVALID_ARGUMENT');
  assertAnonymous(invalid.timings, 0);
});
