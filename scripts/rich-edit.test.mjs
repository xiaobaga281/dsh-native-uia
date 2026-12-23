// PTC facade regressions with a scripted provider. These are not native-window tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMMON_GUIDANCE } from '../kernel/cua/lib/guidance.js';
import { connectCua } from '../kernel/cua/lib/bridge.js';

const field = '42/12', initial = 'Bold run. End.', added = ' Extra.', expected = initial + added;
const view = (value, formatStatus) => [
  '- [42/9] Text "Instructions: Extra."',
  '- [' + field + '] Edit valueWritable=true "Draft" = ' + JSON.stringify(value),
  '- [42/99] Text ' + JSON.stringify(formatStatus),
].join('\n');
const before = view(initial, 'Ready');
const textMatch = tree => tree.split('\n').includes('- [' + field + '] Edit valueWritable=true "Draft" = ' + JSON.stringify(expected));
const qualityMatch = ({tree}) => textMatch(tree) && tree.split('\n').includes('- [42/99] Text "Original styles retained after edit"');

async function fixture(views, receipt = {dispatched:true, effectStatus:'dispatched_unverified'}) {
  const calls = [];
  let reads = 0;
  const appHandle = 'fixture-app', windowId = '101';
  const api = connectCua(() => ({method, params}) => {
    if (method === 'getCapabilities') return {
      platform:'windows', permissions:{accessibility:true,screenRecording:true}, appLevelAccessibility:true,
      systemInput:false, keyboard:['window'], sessionLocked:false, methods:[], coordinateSpace:'screenshot-pixels', browser:false,
    };
    if (method === 'getApp') return {appHandle,name:'Fixture',running:true};
    assert.equal(params.appHandle, appHandle);
    assert.equal(params.windowId, windowId);
    calls.push({method,params});
    if (method === 'getState') {
      const tree = views[Math.min(reads, views.length - 1)];
      return {appHandle,windowId,tree,windows:[],snapshotId:'s' + ++reads,truncated:false};
    }
    if (method === 'typeText' && receipt instanceof Error) throw receipt;
    return receipt instanceof Error ? {dispatched:true,effectStatus:'dispatched_unverified'} : receipt;
  });
  const win = await (await api.getApp('fixture')).getWindow(windowId);
  return {win, calls, methods:() => calls.map(c => c.method)};
}

test('model-visible native catalog describes setValue as whole-value replacement with potential formatting loss', () => {
  const row = COMMON_GUIDANCE.split('\n').find(s => s.startsWith('- setValue('));
  assert.match(row, /replac|overwrite/i);
  assert.match(row, /format|style/i);
});

test('append via the PTC facade sends one literal edit; read-only polling distinguishes an editor result from formatting evidence', async () => {
  const {win,calls,methods} = await fixture([before,view(expected,'Ready'),view(expected,'Original styles retained after edit')]);
  assert.ok((await win.getAccessibilityTree({details:true})).includes('[' + field + '] Edit'));
  await win.click(field);
  await win.pressKey('End', ['Control']);
  const typed = await win.typeText(added);
  assert.equal(typed.effectStatus, 'dispatched_unverified');
  assert.equal((await win.waitForTree(qualityMatch, {timeoutMs:900})).matched, true);
  assert.deepEqual(methods(), ['getState','click','pressKey','typeText','getState','getState']);
  assert.equal(calls[1].params.snapshotId,'s1');
  assert.equal(calls[1].params.elementId,field);
  assert.deepEqual([calls[2].params.key, calls[2].params.modifiers, calls[3].params.text], ['End',['Control'],added]);
});

test('whole-value setValue remains explicit: even a matching independently reread value is not evidence of style preservation', async () => {
  const {win,calls,methods} = await fixture([before,view(expected,'Ready')]);
  await win.getAccessibilityTree();
  const receipt = await win.setValue(field, expected);
  assert.equal(receipt.effectStatus,'dispatched_unverified');
  const read = await win.waitForTree(qualityMatch, {timeoutMs:0});
  assert.equal(textMatch(read.value.tree),true);
  assert.equal(read.matched,false);
  assert.deepEqual(methods(), ['getState','setValue','getState']);
  assert.deepEqual(calls[1].params,{appHandle:'fixture-app',windowId:'101',snapshotId:'s1',elementId:field,value:expected});
});

test('selection-based editing propagates an uncertain input without fallback or replay, then permits readback', async () => {
  const failure = Object.assign(new Error('response unavailable'), {code:'NATIVE_OUTCOME_UNKNOWN'});
  const {win,calls,methods} = await fixture([before,view(initial,'Ready')], failure);
  await win.getAccessibilityTree();
  await win.selectText(field, 'End.', {prefix:'Bold run. ',selectionType:'text'});
  await assert.rejects(win.typeText('Changed.'), {code:'NATIVE_OUTCOME_UNKNOWN'});
  const read = await win.waitForTree(qualityMatch, {timeoutMs:0});
  assert.equal(read.matched,false);
  assert.deepEqual(methods(), ['getState','selectText','typeText','getState']);
  assert.deepEqual(calls[1].params,{appHandle:'fixture-app',windowId:'101',snapshotId:'s1',elementId:field,text:'End.',prefix:'Bold run. ',selectionType:'text'});
});