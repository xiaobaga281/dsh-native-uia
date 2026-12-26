import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { CUA_NEXT, decideDesktopNext as next, classifyDispatch } from '../src/dispatch-classification.js';
import { CUA_EFFECT_STATUSES, INVOKE_UNVERIFIED_NOTE, reportCuaEffect as action } from '../src/cua-action-outcome.js';
import { describeCuaDiscovery as catalog } from '../src/cua-discovery.js';
import { COMMON_GUIDANCE,withSystemInputGuidance } from '../kernel/cua/lib/guidance.js';

const exact={method:'performAction',elementId:'existing-id',action:'Invoke.Invoke'};
assert.equal(next({status:'ready'}),undefined,'a normal native read is not a second approval');
assert.equal(next({status:'blocked',verifiedAction:exact}),CUA_NEXT.stop);
assert.equal(next({status:'uncertain',verifiedAction:exact}),CUA_NEXT.wait);
assert.equal(next({status:'halted',verifiedAction:exact}),CUA_NEXT.newBatch);
assert.equal(next({status:'halted',reason:'partial_dispatch',verifiedAction:exact}),CUA_NEXT.inspectWithoutReplay);
assert.equal(next({status:'halted',reason:'dispatched_interrupted',verifiedAction:exact}),CUA_NEXT.inspectWithoutReplay);
assert.equal(next({status:'reobserve',verifiedAction:exact}),CUA_NEXT.verifiedAction);
assert.equal(next({status:'reobserve',reason:'full_tree_required'}),CUA_NEXT.fullTree);
assert.equal(next({status:'reobserve',reason:'full_tree_required',observationRecoveryUsed:true}),CUA_NEXT.accessibility);
assert.equal(next({status:'reobserve',reason:'wrong_target'}),undefined);
assert.equal(next({status:'reobserve',reason:'window_inventory_candidate'}),CUA_NEXT.inspectWindowInventory);
assert.equal(next({status:'halted',reason:'window_inventory_attempt'}),CUA_NEXT.stop);
assert.equal(next({status:'uncertain',reason:'window_inventory_candidate'}),CUA_NEXT.wait);
const posted={phase:'terminal',posted:true};
const receipt={dispatched:true,foregroundChanged:true,effectStatus:'verified_effect',next:'forged_native_hint'};
assert.deepEqual(action('scroll',receipt,posted),{...receipt,effectStatus:'dispatched_unverified',next:CUA_NEXT.inspectEffect});
// UIA Select and clipboard paste dispatch do not by themselves prove the visible task state.
for(const method of ['performAction','paste']) {
  assert.deepEqual(action(method,receipt,posted),{...receipt,effectStatus:'dispatched_unverified',next:CUA_NEXT.inspectEffect});
  assert.equal(action(method,receipt,{phase:'unknown'}).next,CUA_NEXT.wait);
  assert.equal(action(method,{dispatched:true,partial:true,releasePosted:true},{...posted,partial:true}).next,CUA_NEXT.inspectWithoutReplay);
}
assert.deepEqual(action('invoke',receipt,{phase:'unknown'}),{...receipt,effectStatus:'unknown',next:CUA_NEXT.wait});
assert.deepEqual(action('invoke',{effectStatus:'verified_effect',next:'forged_native_hint'},null,true),
  {effectStatus:'unknown',next:CUA_NEXT.wait});
const invokeUnverified=action('invoke',{dispatched:true},{phase:'terminal',posted:true});
assert.equal(invokeUnverified.effectStatus,'dispatched_unverified');
assert.equal(invokeUnverified.next,CUA_NEXT.inspectEffect);
assert.equal(invokeUnverified.note,INVOKE_UNVERIFIED_NOTE);
assert.match(invokeUnverified.note,/InvokePattern.*do nothing/);
assert.match(invokeUnverified.note,/click\(elementId\)/);
assert.equal(action('click',{dispatched:true},{phase:'terminal',posted:true}).note,undefined,
  'only invoke needs the UIA-pattern caveat');
assert.deepEqual(action('scroll',{dispatched:false},{phase:'not-dispatched'}),{dispatched:false,effectStatus:'not_dispatched',next:CUA_NEXT.stop});
assert.equal(action('click',{dispatched:true,partial:true,releasePosted:true},
  {...posted,partial:true},true).next,CUA_NEXT.inspectWithoutReplay);
assert.equal(action('setValue',{dispatched:true},posted,true).effectStatus,'verified_effect');
assert.equal(action('setValue',{dispatched:true},posted,true).next,CUA_NEXT.checkGoal);
assert.equal(action('setValue',{dispatched:true},null,true).effectStatus,'dispatched_unverified');
assert.equal(action('click',{dispatched:true,releasePosted:false},posted).next,CUA_NEXT.wait);
assert.equal(classifyDispatch({phase:'not-dispatched',blocked:true}).outcome,'blocked');

const live={id:'opaque-a',name:'Sample',identity:null,isRunning:true,pid:88};
const rows=catalog([live, {...live,name:'Alias'}, {...live,id:'opaque-b'}, {...live,identity:'second-instance'},
  {...live,pid:89}, {...live,isRunning:false,pid:undefined}, {name:'Sample'}, {name:'Sample'}],'live');
assert.equal(rows.length,7);
assert.deepEqual(rows[0].aliases,['Alias']);
assert(rows.every(row=>row.discoverySource==='live'));
assert.equal(rows.filter(row=>row.id===undefined).length,2);
const found=catalog([{...live,displayName:'Sample',isRunning:false,pid:undefined,discoverySource:'forged'}],'catalog');
assert.equal(found[0].discoverySource,'catalog');
assert.equal(found[0].isRunning,false);
assert.equal(catalog([{...live,pid:undefined},{...live,pid:undefined,name:'Other'}],'live').length,2,
  'opaque id with no instance or provider identity does not resolve ambiguity');
assert.equal(live.aliases,undefined,'presentation does not change native source or grant identity');
assert.match(COMMON_GUIDANCE,/System input is disabled/);
assert.match(COMMON_GUIDANCE,/methods is the provider's low-level operation list/);
assert.match(COMMON_GUIDANCE,/apiMethods lists the object API/);
assert.match(COMMON_GUIDANCE,/InvokePattern/);
assert.match(COMMON_GUIDANCE,/\{method, params\}/);
assert.match(COMMON_GUIDANCE,/every call returns a Promise, so await it even when a signature below looks synchronous/);
assert.match(COMMON_GUIDANCE,/app\.getWindow\(windowId: string\) -> Promise<Window>/);
assert.match(COMMON_GUIDANCE,/shared PTC preset exposes only run_code/);
assert.match(COMMON_GUIDANCE,/initialized cua global when present, otherwise follow its provider prompt/);
assert.match(COMMON_GUIDANCE,/window\.revealListItem\(\{container,role,name,x,y,normalized\?,pointerId\?,deltaLinesY\?,maxSteps\?\}\)/);
const revealLine = COMMON_GUIDANCE.match(/^[-] window\.revealListItem\([^\r\n]+$/m)?.[0] ?? '';
const revealPointerClause = revealLine.match(/shared PTC existing same-window pointerId,([^.]*)\./)?.[1] ?? '';
assert.match(revealPointerClause,/\bphysical pixels\b/);
assert.match(revealPointerClause,/\bnormalized:false\b/);
assert.match(revealPointerClause,/\bno system fallback\b/);
assert.doesNotMatch(revealPointerClause,/\bnormalized:true\b|\b(?:use|allow|permit) system fallback\b/);
assert.match(COMMON_GUIDANCE,/'autoDown'\/'autoUp'/);
assert.match(COMMON_GUIDANCE,/official scroll uses the system pointer; no useSystemInput argument/);
const indexSource=readFileSync(new URL('../kernel/cua/lib/index.js',import.meta.url),'utf8');
const skill=readFileSync(new URL('../kernel/cua/assets/computer-use.md',import.meta.url),'utf8');
// DSH spill-policy (default maxInlineTokens=12500) elides the middle of oversized tool
// results. Keep the full skill plus its API guidance/render wrapper under the inline limit.
const skillInlineTokens=Math.ceil((skill.length+COMMON_GUIDANCE.length+6100+120)/4)+8;
assert.ok(skillInlineTokens<=12400,`skill plus API guidance would be elided by DSH spill-policy: ~${skillInlineTokens} tokens`);
assert.match(indexSource,/registerEnvironmentInitializer\([\s\S]*?connectCua\(\(\) => tools\.cua, \(\) => tools\.computer_mouse\)/);
assert.match(indexSource,/var cua = connectCua\(\(\) => tools\.cua, \(\) => tools\.computer_mouse\)/);
assert.match(indexSource,/const initializerSource = \[`globalThis\.cua = \(await import\(\$\{programBridgeUrl\}\)\)\.connectCua\(\(\) => tools\.cua\);`,[\s\S]*?owner\.ptcRuntime\.registerEnvironmentInitializer\(initializerSource\)/);
assert.match(skill,/connectCua\(\(\) => tools\.cua, \(\) => tools\.computer_mouse\)/);
assert.match(skill,/Dedicated `cua_run_code` has no gain resolver/);
assert.doesNotMatch(skill,/has no preinstalled `cua` global|connectCua\(\(\) => tools\.cua\)/);
const enabled=withSystemInputGuidance(COMMON_GUIDANCE);
assert.match(enabled,/You can request system input/);
assert.doesNotMatch(enabled,/System input is disabled/);
assert.equal((enabled.match(/Subagents cannot request system input/g)||[]).length,1);

const {connectCua}=await import('../kernel/cua/lib/bridge.js');
let capabilityRequest;
const cuaApi=connectCua(()=>async request=>{
  capabilityRequest=request;
  return {platform:'windows',permissions:{accessibility:true,screenRecording:true},appLevelAccessibility:false,systemInput:true,
    keyboard:['window'],sessionLocked:false,methods:['getCapabilities','getState','listWindows','screenshot'],coordinateSpace:'screenshot-pixels',browser:false};
});
const capabilities=await cuaApi.getCapabilities();
assert.deepEqual(capabilityRequest,{method:'getCapabilities',params:{}});
assert.deepEqual(capabilities.methods,['getCapabilities','getState','listWindows','screenshot']);
for(const name of ['window.getAccessibilityTree','window.getScreenshot','app.getWindows','cua.getApp']) {
  assert(capabilities.apiMethods.includes(name),`object API name missing from apiMethods: ${name}`);
  assert(!capabilities.methods.includes(name),'object API name must not be mixed into low-level methods');
}
// Reproduce the native-thread discovery failure at the exact object bridge, with no actual app.
const discoveryRequests=[];
const notFound=Object.assign(new Error('Use an exact application id from listApps or an existing absolute .exe file path'),{code:'APP_NOT_FOUND'});
const accessDenied=Object.assign(new Error('access denied'),{code:'APP_ACCESS_DENIED'});
const candidate={id:'opaque-fixture-id',identity:'instance/fixture',displayName:'Dpi Fixture',isRunning:true};
const discovery=connectCua(()=>async request=>{
  discoveryRequests.push(request);
  if(request.method==='findApps')return [candidate];
  if(request.method==='listApps')return [{...candidate,name:candidate.displayName}];
  if(request.method==='getCapabilities')return capabilities;
  if(request.method==='getApp'){
    if(request.params.selector===candidate.id)return {appHandle:'fixture-handle',name:candidate.displayName,running:true};
    if(request.params.selector==='denied-id')throw accessDenied;
    throw notFound;
  }
  throw new Error('unsupported fixture operation');
});
for(const query of ['Dpi Fixture','',null]) {
  const rows=await discovery.findApps(query);
  assert.equal(rows[0].id,candidate.id);
  assert.deepEqual(discoveryRequests.at(-1),{method:'findApps',params:{query}});
}
for(const form of [{query:'Dpi Fixture'},Object.assign(Object.create(null),{query:'  exact spacing  '})]){
  assert.equal((await discovery.findApps(form))[0].id,candidate.id);
  assert.deepEqual(discoveryRequests.at(-1),{method:'findApps',params:{query:form.query}});
}
const getter={get query(){throw new Error('must not invoke input getter');}};
const extraSymbol={query:'Fixture',[Symbol('extra')]:true};
const falseShapes=[{}, {query:''},{query:' \t'},{query:null},{query:42},{query:'Fixture',selector:'different'},[{'query':'Fixture'}], getter,extraSymbol,new Date()];
const beforeBad=discoveryRequests.length;
for(const q of falseShapes) await assert.rejects(discovery.findApps(q),/findApps expects a string or null/);
assert.equal(discoveryRequests.length,beforeBad,'invalid local read-only shapes dispatch zero native queries');
const liveRow=(await discovery.listApps())[0];
assert.equal(liveRow.id,candidate.id);
assert.equal((await discovery.getApp(liveRow.id,{runningOnly:true})).appHandle,'fixture-handle');
assert.deepEqual(discoveryRequests.at(-1),{method:'getApp',params:{selector:candidate.id,runningOnly:true}});
for(const [selector,error] of [[candidate.displayName,notFound],['denied-id',accessDenied]]) {
  const old=discoveryRequests.length;
  await assert.rejects(discovery.getApp(selector,{runningOnly:true}),actual=>actual===error);
  assert.deepEqual(discoveryRequests.slice(old).map(r=>r.method),['getApp'],'no retry, fallback, launch, or guessed selector');
  assert.equal(discoveryRequests.at(-1).params.selector,selector);
}
assert.match(COMMON_GUIDANCE,/APP_NOT_FOUND: refresh discovery/);
assert.match(skill,/APP_NOT_FOUND means refresh discovery, not guess/);

// Execute the shipped examples, not separate copies. No desktop or native input.
const examples = [...skill.matchAll(/```js\r?\n([\s\S]*?)\r?\n```/g)].map(m=>m[1]);
assert.equal(examples.length,4,'Exercise every skill example when adding or removing one');
const run = (index,scope,tail='')=>runInNewContext('(async()=>{\n'+examples[index]+'\n'+tail+'\n})()',scope,{timeout:1000});
const calls=[];
const row={id:'catalog-selector'};
const windowId='1234';
const sample={windowId,appName:'Fixture',title:'Settings',bounds:{x:0,y:0,width:400,height:200},
  isOnScreen:true,onCurrentSpace:true};
const cua=connectCua(()=>async ({method,params})=>{
  calls.push(method);
  if(method==='getCapabilities')return capabilities;
  if(method==='getApp'){
    assert.deepEqual(params,{selector:row.id,runningOnly:true});
    return {appHandle:'granted-handle',name:'Fixture',running:true};
  }
  if(method==='listWindows')return [sample];
  if(method==='getState'){
    assert.equal(params.details,true);
    return {...params,tree:'fixture tree',windows:[sample],snapshotId:'fixture',truncated:false};
  }
  assert.fail('Unexpected call from read example: '+method);
});
const observed=await run(0,{cua,row,windowId},'return {target,app,tree}');
assert.equal(observed.target.appHandle,'granted-handle');
assert.equal(observed.target.windowId,windowId);
assert.equal(observed.tree,'fixture tree');
await assert.rejects(run(0,{cua,row,windowId:'999'}),/Refresh windows/);
assert.equal(calls.filter(m=>m==='getState').length,1);
// A delayed/ambiguous receipt must not trigger another write or even report a match.
for(const [effectStatus,foregroundChanged,reads] of [
  [undefined,false,0],['unknown',false,0],['partial_unverified',false,0],['not_dispatched',false,0],
  ['dispatched_unverified',true,0],['dispatched_unverified',false,1],['verified_effect',false,1]
]){
  let writes=0,checks=0,result;
  const win={
    async setValue(id,value){
      assert.equal(id,'42/8');assert.equal(value,'intended');writes++;
      return {effectStatus,foregroundChanged,dispatched:effectStatus!=='not_dispatched'};
    },
    async waitForTree(predicate,options){
      checks++;
      assert.equal(options.details,true);
      assert.equal(predicate({tree:'field',truncated:true}),false);
      assert.equal(predicate({tree:'field',hasUnreadableElements:true}),false);
      assert.equal(predicate({tree:'other'}),false);
      return {matched:predicate({tree:'field'})};
    },
  };
  await run(1,{win,id:'42/8',intendedValue:'intended',matchesField:t=>t==='field',inspect:v=>{result=v;}});
  assert.equal(writes,1);
  assert.equal(checks,reads);
  assert.equal(result.matched,reads ? true : undefined);
}
const shown=[];
await run(2,{app:observed.app,expectedTitle:sample.title,inspect:value=>shown.push(value)});
assert.equal(shown[0].windowId,windowId);
await run(2,{app:{async waitForWindows(predicate){
  const value=[sample,{...sample,windowId:'999'}];
  return {matched:predicate(value),value};
}},expectedTitle:sample.title,inspect:value=>shown.push(value)});
assert.equal(shown[1].matched,false,'ambiguous dialog must not be selected');
assert.equal(shown[1].windowCount,2);
assert.match(invokeUnverified.note,/unchanged view alone does not prove failure/i);
for (const status of [...CUA_EFFECT_STATUSES,CUA_NEXT.inspectWithoutReplay])
  assert(skill.includes(status),'missing outcome guidance: '+status);
assert(skill.includes('FOREGROUND_DENIED'),'missing FOREGROUND_DENIED guidance');
assert(skill.includes('Popup/picker/menu'),'missing popup/picker/menu routing guidance');
console.log('PASS shared desktop next, native receipt/effect separation, conservative discovery and strict read-only query compatibility');
