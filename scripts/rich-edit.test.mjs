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
  const api = connectCua(() => async ({method, params}) => {
    if (method === 'getCapabilities') return {
      platform:'windows', permissions:{accessibility:true,screenRecording:true}, appLevelAccessibility:true,
      systemInput:false, keyboard:['window'], sessionLocked:false, methods:[], coordinateSpace:'screenshot-pixels', browser:false,
    };
    if (method === 'getApp') return {appHandle,name:'Fixture',running:true};
    assert.equal(params.appHandle, appHandle);
    assert.equal(params.windowId, windowId);
    calls.push({method,params});
    if (method === 'getState') {
      const n = ++reads, sample = await views[Math.min(n-1, views.length-1)];
      return {appHandle,windowId,windows:[],snapshotId:'s'+n,truncated:false,...typeof sample==='string'?{tree:sample}:sample};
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
test('waitForTree exposes actual incomplete/readability and diff-request evidence for absence checks', async () => {
  const visible = view(expected,'Ready');
  const absent = '- [42/100] Window "Draft"';
  const absentOnly = ({tree,truncated,hasUnreadableElements,superseded,diffRequested}) =>
    truncated===false && hasUnreadableElements===false && superseded===false && diffRequested===false && !tree.includes(field);
  const {win,calls,methods}=await fixture([{tree:absent,truncated:true},{tree:absent,hasUnreadableElements:true},visible,absent]);
  const result=await win.waitForTree(absentOnly,{timeoutMs:1500});
  assert.equal(result.matched,true);
  assert.equal(result.value.tree,absent);
  assert.deepEqual(result.value,{tree:absent,truncated:false,hasUnreadableElements:false,superseded:false,diffRequested:false});
  assert.deepEqual(methods(),Array(4).fill('getState'));
  assert.ok(calls.every(c=>c.params.showDiff!==true));
  const diff=await win.waitForTree(absentOnly,{showDiff:true,timeoutMs:0});
  assert.equal(diff.matched,false);
  assert.equal(diff.value.diffRequested,true);
  assert.equal(calls.at(-1).params.showDiff,true);
});

test('waitForTree keeps a positive match from an admitted partial tree and returns the native completeness flags; ordinary reads stay strings', async () => {
  const {win,methods}=await fixture([{tree:before,truncated:true,hasUnreadableElements:true}]);
  assert.equal(await win.getAccessibilityTree(),before);
  const found=await win.waitForTree(({tree})=>tree.includes(field),{timeoutMs:0});
  assert.equal(found.matched,true);
  assert.equal(found.value.truncated,true);
  assert.equal(found.value.hasUnreadableElements,true);
  assert.equal(found.value.superseded,false);
  assert.deepEqual(methods(),['getState','getState']);
});

test('a superseded tree cannot satisfy waitForTree even if its text matches; current snapshot stays with the newer observation', async () => {
  const gate=Promise.withResolvers(), latest=before.replace('Ready','Updated');
  const {win,calls,methods}=await fixture([gate.promise,latest]);
  let predicates=0;
  const wait=win.waitForTree(({tree})=>{predicates++;return tree.includes('Ready')},{timeoutMs:0});
  while(calls.length===0) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await win.getAccessibilityTree(),latest);
  gate.resolve(before);
  const result=await wait;
  assert.equal(result.matched,false);
  assert.equal(result.value.superseded,true);
  assert.equal(result.value.tree,before);
  assert.equal(predicates,0);
  await win.click(field);
  assert.equal(calls.at(-1).params.snapshotId,'s2');
  assert.deepEqual(methods(),['getState','getState','click']);
});

test('waitForTree validates malformed predicates before reading and never dispatches input on timeout', async ()=>{
  const {win,methods}=await fixture([before]);
  await assert.rejects(win.waitForTree(null),/synchronous predicate/);
  await assert.rejects(win.waitForTree(()=>true,{timeoutMs:-1}),/timeout/);
  assert.deepEqual(methods(),[]);
  await assert.rejects(win.waitForTree(()=>Promise.resolve(true),{timeoutMs:0}),/boolean observation predicate/);
  assert.deepEqual(methods(),['getState']);
});

test('sequence: expand, select, fill, filter and click with fresh evidence and no duplicate reads',async()=>{
  const {win,calls,methods}=await fixture(['closed','closed','open','selected','filled','filtered','checked']);
  const step=(a,b,act)=>({ready:t=>t===a,done:t=>t===b,act});
  const result=await win.sequence([
    step('closed','open',()=>win.performAction('42/1','ExpandCollapse.Expand')),
    step('open','selected',()=>win.performAction('42/2','SelectionItem.Select')),
    step('selected','filled',()=>win.setValue('42/3','value')),
    step('filled','filtered',()=>win.pressKey('Tab')),
    step('filtered','checked',()=>win.click('42/5')),
  ]);
  assert(result.matched);
  assert.equal(result.results.length,5);
  assert(result.results.every(r=>r.receipt.effectStatus==='dispatched_unverified'));
  assert.deepEqual(methods(),['getState','performAction','getState','getState','performAction','getState',
    'setValue','getState','pressKey','getState','click','getState']);
  assert.deepEqual(calls.filter(c=>c.params.elementId).map(c=>c.params.snapshotId),['s1','s3','s4','s6']);
});

test('sequence: incomplete, changed, refused and ambiguous outcomes stop without replay or later writes',async()=>{
  for(const [initial,receipt,status,expected] of [
    [{tree:'ready',truncated:true},undefined,'incomplete',['getState']],
    [{tree:'ready',hasUnreadableElements:true},undefined,'incomplete',['getState']],
    ['other',undefined,'not_ready',['getState']],
    ['ready',{dispatched:false,effectStatus:'not_dispatched'},'interrupted',['getState','invoke']],
    ['ready',{dispatched:true,effectStatus:'partial_unverified'},'interrupted',['getState','invoke']],
    ['ready',{dispatched:true,effectStatus:'unknown'},'interrupted',['getState','invoke']],
    ['ready',{dispatched:true,effectStatus:'dispatched_unverified',foregroundChanged:true},'interrupted',['getState','invoke']],
    ['ready',undefined,'unconfirmed',['getState','invoke','getState']],
  ]){
    const {win,methods}=await fixture([initial],receipt);
    const result=await win.sequence([
      {ready:t=>t==='ready',done:t=>t==='done',act:()=>win.invoke(field)},
      {ready:()=>true,done:()=>false,act:()=>win.typeText('must not run')},
    ],{timeoutMs:0});
    assert(!result.matched);
    assert.deepEqual(result.results.map(r=>r.status),[status]);
    assert.deepEqual(methods(),expected);
  }
});

test('sequence: validate whole plan first and preserve native failures',async()=>{
  const err=Object.assign(new Error('interrupted'),{code:'NATIVE_OUTCOME_UNKNOWN'});
  const {win,methods}=await fixture(['ready','ready'],err);
  const step={ready:()=>true,done:()=>false,act:()=>win.typeText('test')};
  await assert.rejects(win.sequence([step,null]),/Each step/);
  await assert.rejects(win.sequence([step],{showDiff:true}),/full tree/);
  await assert.rejects(win.sequence([step],{timeoutMs:10001}),/timeoutMs/);
  assert.deepEqual(methods(),[]);
  await assert.rejects(win.sequence([{...step,ready:async()=>true}]),/synchronous/);
  await assert.rejects(win.sequence([step,step]),e=>e===err);
  assert.deepEqual(methods(),['getState','getState','typeText']);
});
