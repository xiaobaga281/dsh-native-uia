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
// Preserve the official distinction between an in-use window and ordinary task activity.
assert.match(skill,/work in a window in use,.*an activity notice.*stop and ask whether to continue/);
assert.match(skill,/If their action conflicts with your task, stop and ask; otherwise continue from the state they left/);
assert.match(skill,/Do not ask again for what the user spelled out or approved for the same scope, except for a new handover and the confirm-every-time actions/);
assert.match(skill,/when the user spelled out both, proceed directly after checking the live destination/);
assert.doesNotMatch(skill,/Window given explicitly:|use UIA only on the front window/);
assert.match(skill,/foregroundChanged:true.*could have caused it.*busy elsewhere.*ask before continuing/);
assert.match(skill,/User-only:.*sign-in\/authorization/);
assert.match(skill,/Confirm immediately every time.*deleting/);
// DSH spill-policy (default maxInlineTokens=12500) elides the middle of oversized tool
// results. Keep the full skill plus its API guidance/render wrapper under the inline limit.
const skillInlineTokens=Math.ceil((skill.length+COMMON_GUIDANCE.length+6100+120)/4)+8;
assert.ok(skillInlineTokens<=12400,`skill plus API guidance would be elided by DSH spill-policy: ~${skillInlineTokens} tokens`);
assert.match(indexSource,/registerEnvironmentInitializer\([\s\S]*?connectCua\(\(\) => tools\.cua, \(\) => tools\.computer_mouse\)/);
assert.match(indexSource,/var cua = connectCua\(\(\) => tools\.cua, \(\) => tools\.computer_mouse\)/);
assert.match(indexSource,/const initializerSource = \[`globalThis\.cua = \(await import\(\$\{programBridgeUrl\}\)\)\.connectCua\(\(\) => tools\.cua\);`,[\s\S]*?owner\.ptcRuntime\.registerEnvironmentInitializer\(initializerSource\)/);
assert.match(skill,/connectCua\(\(\) => tools\.cua, \(\) => tools\.computer_mouse\)/);
assert.match(skill,/Dedicated `cua_run_code`.*computer_find.*computer_wait.*computer_parse/);
assert.match(skill,/Only these 3 text reads are nested/);
assert.match(skill,/Pick ONE route\./);
assert.match(skill,/Custom-drawn buttons/);
assert.match(skill,/paste` accepts text or HTML, not images/);
assert.match(skill,/Never switch routes to repeat an unconfirmed action/);
assert.doesNotMatch(skill,/read field to clear IME|rich text\/images|switch to coordinate click on a fresh observation/);
assert.match(indexSource,/includeProgramReads\(registry, consumer\.tools\)/);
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
// Two concurrent refresh failures must not leave a rejected Promise pinned
// to this persistent program. Mutating a returned list must not change the bridge.
{
  let probes=0, writes=0;
  const bridge=connectCua(()=>async ({method})=>{
    if(method==='getCapabilities'){
      if(++probes<=2) throw new Error('temporary provider failure');
      return capabilities;
    }
    if(method==='getApp') return {appHandle:'handle',name:'Fixture',running:true};
    if(method==='paste'){writes++;return {dispatched:true};}
    assert.fail('unexpected call '+method);
  });
  const failed=await Promise.allSettled([bridge.getCapabilities(),bridge.getCapabilities()]);
  assert(failed.every(r=>r.status==='rejected'));
  await bridge.getApp('fixture');
  assert.equal(probes,3,'a later call can recover without retrying the failed operation');
  const publicCaps=await bridge.getCapabilities();
  publicCaps.keyboard.length=0;
  const w=await (await bridge.getApp('fixture')).getWindow('123');
  const app=await bridge.getApp('fixture');
  const methods=Object.entries({cua:bridge,app,window:w}).flatMap(([scope,obj])=>
    Object.keys(obj).filter(key=>typeof obj[key]==='function').map(key=>`${scope}.${key}`));
  assert.deepEqual([...publicCaps.apiMethods].sort(),methods.sort(),'object catalog must match every exposed method');
  await assert.rejects(app.getAccessibilityTree(),/observe a window/);
  await assert.rejects(app.typeText('fixture'),/App-scoped keyboard/);
  await assert.rejects(w.paste('x',{format:'image'}),/format/);
  await w.paste('<b>x</b>',{format:'html'});
  assert.equal(writes,1);
  assert.equal(probes,4);
}
for(const name of ['window.getAccessibilityTree','window.getScreenshot','window.sequence','app.getWindows','cua.getApp','cua.waitForApps']) {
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
assert.equal(examples.length,5,'Exercise every skill example when adding or removing one');
const run = (index,scope,tail='')=>runInNewContext('(async()=>{\n'+examples[index]+'\n'+tail+'\n})()',scope,{timeout:1000});
const calls=[];
const row={id:'catalog-selector'};
const windowId='1234';
const sample={windowId,appName:'Fixture',title:'Settings',bounds:{x:0,y:0,width:400,height:200},
  isOnScreen:true,onCurrentSpace:true};
// A launcher disappears, then two same-name processes appear. Polling the
// original handle cannot find the new owner; global discovery must stay read-only.
{
  const events=[];
  const live=id=>({id,name:'Same label',identity:null,isRunning:true});
  const pages=[[live('launcher')],[],[live('other'),live('main')]];
  let visible=true, opened=0, rejectRead=false;
  const client=connectCua(()=>async ({method,params})=>{
    events.push(method);
    if(method==='listApps'){
      if(rejectRead)throw accessDenied;
      return pages.shift()??[live('other'),live('main')];
    }
    if(method==='getCapabilities')return {...capabilities,systemInput:false};
    if(method==='getApp'){
      assert.deepEqual(params,{selector:'main',runningOnly:true});
      return {appHandle:'selection-'+(++opened),name:'Same label',running:true};
    }
    if(method==='listWindows')return visible?[sample]:[];
    if(method==='getState')return {...params,tree:'Ready',windows:[sample],truncated:false,snapshotId:'s-'+params.appHandle};
    if(method==='listActions')return ['Invoke.Invoke'];
    assert.fail('unexpected action: '+method);
  });
  await assert.rejects(client.waitForApps(()=>true,{timeoutMs:10001}),/timeoutMs/);
  assert.deepEqual(events,[]);
  const result=await client.waitForApps(rows=>rows.some(r=>r.id==='main'),{timeoutMs:2000});
  assert(result.matched);
  assert.deepEqual(events,['listApps','listApps','listApps']);
  assert.deepEqual(result.value.map(r=>r.id),['other','main']);
  assert(result.value.every(r=>r.discoverySource==='live'));
  const ambiguous=await client.waitForApps(rows=>rows.filter(r=>r.displayName==='Same label').length===1,{timeoutMs:0});
  assert(!ambiguous.matched);
  assert.equal(events.length,4);
  rejectRead=true;
  await assert.rejects(client.waitForApps(()=>true),e=>e===accessDenied);
  assert.equal(events.length,5,'no retry on provider refusal');
  const select=()=>client.getApp(result.value.find(r=>r.id==='main').id,{runningOnly:true});
  const first=await select(), w1=await first.getWindow(windowId);
  await w1.getAccessibilityTree();
  const second=await select(), w2=await second.getWindow(windowId);
  assert.notEqual(second.appHandle,first.appHandle);
  assert.deepEqual(w2.target,{appHandle:second.appHandle,windowId});
  assert(Object.isFrozen(w2.target));
  assert.throws(()=>{w2.target.appHandle=first.appHandle;},TypeError);
  await assert.rejects(w2.listActions('42/8'),/latest successful read/);
  await w2.getAccessibilityTree();
  visible=false;
  await second.waitForWindows(rows=>!rows.length,{timeoutMs:0});
  visible=true;
  await second.getWindows();
  await assert.rejects(w2.listActions('42/8'),/latest successful read/);
  assert.deepEqual(await w1.listActions('42/8'),['Invoke.Invoke'],'no cross-handle eviction');
  await w2.getAccessibilityTree();
  assert.deepEqual(await w2.listActions('42/8'),['Invoke.Invoke']);
  assert.equal(opened,2);
}
const motions=[];
const cua=connectCua(()=>async ({method,params})=>{
  calls.push(method);
  if(method==='mouseMove'){
    motions.push(params);
    return {dispatched:true,hoverRoute:'window-message',systemPointerMoved:false};
  }
  if(method==='getCapabilities')return capabilities;
  if(method==='getApp'){
    assert.deepEqual(params,{selector:row.id,runningOnly:true});
    return {appHandle:'granted-handle',name:'Fixture',running:true,memoryHint:'[YuPing Memory: 1 note saved for this app.]'};
  }
  if(method==='listWindows')return [sample];
  if(method==='getState'){
    assert.equal(params.details,true);
    return {...params,tree:'fixture tree',windows:[sample],snapshotId:'fixture',truncated:false};
  }
  assert.fail('Unexpected call from read example: '+method);
});
const cues=[];
const showCue=value=>{ cues.push(value); assert(!calls.includes('getState')); };
const observed=await run(0,{cua,row,windowId,inspect:showCue},'return {target,app,tree}');
assert.deepEqual(cues,['[YuPing Memory: 1 note saved for this app.]'],'the skill exposes saved counts before tree use');
assert.equal(observed.target.appHandle,'granted-handle');
assert.equal(observed.target.windowId,windowId);
assert.equal(observed.tree,'fixture tree');
await assert.rejects(run(0,{cua,row,windowId:'999',inspect:()=>{}}),/Refresh windows/);
assert.equal(calls.filter(m=>m==='getState').length,1);
// Signed motion must not borrow the last tree's snapshot or become a normalized point.
{
  const win=await observed.app.getWindow(windowId);
  const [move]=skill.match(/win\.mouseMove\(\[40,-20\], \{moveBy:true\}\)/);
  for(let i=0;i<2;i++){
    const receipt=await runInNewContext(move,{win},{timeout:1000});
    assert.equal(receipt.hoverRoute,'window-message');
    assert.equal(receipt.systemPointerMoved,false);
    assert.deepEqual(motions[i],{...observed.target,x:40,y:-20,moveBy:true});
  }
  await assert.rejects(win.mouseMove([1,2],{moveBy:true,normalized:false}),/normalized/);
  await assert.rejects(win.mouseMove('id',{moveBy:true}),/pair/);
  await assert.rejects(win.mouseMove([2**31,0],{moveBy:true}),/mouseMove/);
  assert.equal(motions.length,2);
}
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
// Exercise the published same-window example with IDs that change at each redraw.
{
  let reads=0, writes=0, result;
  const rows=['','B','',''];
  const fixture=connectCua(()=>async ({method,params})=>{
    if(method==='getCapabilities')return {...capabilities,systemInput:false};
    if(method==='getApp')return {appHandle:'granted',name:'Fixture',running:true};
    if(method==='getState'){
      const n=++reads;
      return {...params,tree:JSON.stringify(rows.map((value,i)=>({value,id:'42/'+n+i}))),
        windows:[sample],snapshotId:'s'+n,truncated:false};
    }
    assert.equal(method,'setValue');
    assert.equal(params.snapshotId,'s'+reads);
    const i=['A','B','C','D'].indexOf(params.value);
    assert.equal(params.elementId,'42/'+reads+i);
    assert.equal(rows[i],'');
    rows[i]=params.value; writes++;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  });
  const win=await (await fixture.getApp('owner')).getWindow(windowId);
  const fields=['A','B','C','D'].map((value,i)=>({value,
    blank:t=>JSON.parse(t)[i].value==='',id:t=>JSON.parse(t)[i].id,
    matches:t=>JSON.parse(t)[i].value===value}));
  await run(3,{win,fields,inspect:v=>{result=v;}});
  assert(result.matched);
  assert.deepEqual(result.results.map(v=>v.status),['matched','already_matched','matched','matched']);
  assert.deepEqual(rows,['A','B','C','D']);
  assert.deepEqual({reads,writes},{reads:4,writes:3});
}
assert.match(invokeUnverified.note,/unchanged view alone does not prove failure/i);
const apiApp = await (await import('../kernel/cua/lib/bridge.js')).connectCua(() => async ({method,params}) => {
  if(method === 'getCapabilities') return {...capabilities};
  if(method === 'getApp') return {appHandle:'h',name:'App',running:true};
  if(method === 'listWindows') return [];
  throw new Error('unexpected ' + method);
}).getApp('row', {runningOnly:true});
await assert.rejects(apiApp.waitForWindows(() => false, {timeoutMs:15000}),/timeoutMs.*0\.\.10000.*15000/);
await assert.rejects(apiApp.waitForWindows(null),/synchronous predicate/);
for (const status of [...CUA_EFFECT_STATUSES,CUA_NEXT.inspectWithoutReplay])
  assert(skill.includes(status),'missing outcome guidance: '+status);
assert(skill.includes('FOREGROUND_DENIED'),'missing FOREGROUND_DENIED guidance');
assert(skill.includes('Popup/picker/menu'),'missing popup/picker/menu routing guidance');
console.log('PASS shared desktop next, native receipt/effect separation, conservative discovery and strict read-only query compatibility');
