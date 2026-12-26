// Deterministic synthetic checks for off-mode mutation lanes. No desktop, no native
// input, no wall-clock delays: overlap is proved with promise-controlled reservations.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSceneFence, createSceneMutationLedger } from '../src/scene-fence.js';

import { beginGainSceneWrite } from '../src/scene-gain-mutation.js';

const appA = 'a'.repeat(64), appB = 'b'.repeat(64);
const target = (handleNumber, windowId) => ({ appHandle: 'h'.repeat(handleNumber), windowId, snapshotId: 's' + windowId, elementId: '42/' + windowId + '/1' });
const a1 = target(1, '101'), a2 = target(2, '102'), b1 = target(3, '201');
const standalone = { agent: {}, callId: 'gain', rootCallId: 'gain' };
const setup = () => {
  const ledger = createSceneMutationLedger({ mode: 'off', clock: () => 0 });
  const fence = createSceneFence({ ledger, now: () => 0 });
  return { ledger, fence };
};
const begin = (fence, method, params, application, systemInput = false) => {
  const next = systemInput ? { ...params, useSystemInput: true } : params;
  return fence.startWrite(standalone, method, next, application, systemInput);
};

test('off mode allows independent window element writes to overlap', async () => {
  const { fence } = setup();
  const first = begin(fence, 'click', a1, appA);
  const second = begin(fence, 'setValue', b1, appB);
  assert(first && second, 'both independent HWNDs must be admitted');
  first.assertCurrent();
  second.assertCurrent();
  const overlaps = await Promise.all([
    Promise.resolve().then(() => { first.finish({}); return 'first'; }),
    Promise.resolve().then(() => { second.finish({}); return 'second'; }),
  ]);
  assert.deepEqual(overlaps, ['first', 'second']);
});

test('same HWND, app-surface writes, foreground and unknown targets retain shared lanes', () => {
  {
    const { fence } = setup();
    const first = begin(fence, 'click', a1, appA);
    assert.throws(() => begin(fence, 'setValue', { ...a1, elementId: '42/101/2' }, appA), { code: 'SCENE_REOBSERVE' });
    const sibling = begin(fence, 'click', a2, appA);
    assert(sibling, 'distinct HWNDs of the same app may click concurrently');
    sibling.finish({}); first.finish({});
    assert.doesNotThrow(() => begin(fence, 'setValue', { ...a1, elementId: '42/101/2' }, appA));
  }
  for (const [method, params, application] of [
    ['activate', { appHandle: a1.appHandle }, appA],
    ['show', { appHandle: a1.appHandle }, appA],
    ['pressKey', { appHandle: a1.appHandle, windowId: a1.windowId, key: 'Enter' }, appA],
    ['click', { ...a1, useSystemInput: true }, appA],
    ['paste', { appHandle: a1.appHandle }, appA],
    ['click', { ...a1, windowId: 'bad' }, appA],
    ['click', a1, undefined],
  ]) {
    const { fence } = setup();
    const first = begin(fence, 'click', b1, appB);
    assert.throws(() => begin(fence, method, params, application, false), { code: 'SCENE_REOBSERVE' }, `${method} must share the global lane`);
    first.finish({});
    assert.doesNotThrow(() => begin(fence, method, params, application, false));
  }
});

test('focus-facing writes and sibling pointers exclude one another in both orders without blocking other apps', () => {
  for (const method of ['typeText','setValue','selectText']) {
    const { ledger, fence } = setup();
    const first = ledger.beginExternal(a1.windowId, { applicationId: appA });
    const sibling = begin(fence, 'click', a2, appA);
    first({});
    assert.throws(() => begin(fence, method, a1, appA), { code: 'SCENE_REOBSERVE' });
    sibling.finish();
    const edit = begin(fence, method, a1, appA);
    assert.equal(ledger.beginExternal(a2.windowId, { applicationId: appA }), undefined);
    assert.throws(() => begin(fence, method, a2, appA), { code: 'SCENE_REOBSERVE' });
    assert.throws(() => begin(fence, 'click', a1, appB), { code: 'SCENE_REOBSERVE' });
    begin(fence, method, b1, appB).finish();
    edit.finish();
    ledger.beginExternal(a2.windowId, { applicationId: appA })({});
    assert.equal(ledger.isBusy(), false);
  }
});

test('off-mode completion releases its window lane, not unrelated windows', async () => {
  const { fence } = setup();
  const first = begin(fence, 'click', a1, appA);
  assert.equal(first.finish({}), true);
  assert.equal(first.finish({}), false, 'a duplicate completion cannot release another lane');
  assert.doesNotThrow(() => begin(fence, 'click', a2, appA));
});

test('queued completions cannot invalidate an independent off-mode window', async () => {
  const { fence } = setup();
  const first = begin(fence, 'click', a1, appA);
  const second = begin(fence, 'setValue', b1, appB);
  const queued = Promise.resolve().then(() => {
    assert.equal(first.finish({}), true);
    second.assertCurrent();
  });
  await queued;
  second.assertCurrent();
  second.finish({});
});

test('gain-layer external writes serialize per HWND and parallelize sibling HWNDs of one app', () => {
  const { ledger } = setup();
  const first = ledger.beginExternal(a1.windowId, { applicationId: appA });
  const sibling = ledger.beginExternal('102', { applicationId: appA });
  assert(sibling, 'sibling HWND of the same app must run concurrently');
  assert.equal(ledger.beginExternal(a1.windowId, { applicationId: appA }), undefined, 'same HWND must stay exclusive');
  const other = ledger.beginExternal(b1.windowId, { applicationId: appB });
  assert(other);
  other({}); sibling({});
  first({});
  assert(ledger.beginExternal('102', { applicationId: appA }));
});

test('Windows official wheel reserves system-input lane in both directions; gain WM wheel remains scoped', { skip: process.platform !== 'win32' }, () => {
  const { ledger, fence } = setup();
  const officialWheel = () => begin(fence, 'scroll', { ...a1, useSystemInput:false }, appA, false).finish;
  const otherApp = () => begin(fence, 'setValue', b1, appB).finish;
  const wheel = (params, app) => beginGainSceneWrite({}, params.windowId, { applicationId:app }, ledger.beginExternal);
  const otherWheel = () => wheel(b1, appB);
  const explicitSystem = () => begin(fence, 'click', a1, appA, true).finish;
  for (const [first, second] of [
    [officialWheel, otherApp], [otherApp, officialWheel],
    [officialWheel, otherWheel], [otherWheel, officialWheel], [explicitSystem, otherWheel],
  ]) {
    const finish = first();
    assert.throws(second, {code:'SCENE_REOBSERVE'});
    finish({});
    second()({});
  }
  const a = wheel(a1, appA);
  const b = otherApp();
  b({});
  const c = otherWheel();
  c({});
  a({});
});

test('emergency program stop still aborts in-flight off-mode writes at the wire', () => {
  const { ledger, fence } = setup();
  const left = begin(fence, 'click', a1, appA);
  const right = begin(fence, 'click', b1, appB);
  left.assertCurrent();
  right.assertCurrent();
  ledger.stopPrograms('emergency_stop');
  assert.throws(() => left.assertCurrent(), { code: 'SCENE_CHANGED' });
  assert.throws(() => right.assertCurrent(), { code: 'SCENE_CHANGED' });
  left.finish({});
  right.finish({});
});
