import assert from 'node:assert/strict';
import { CUA_NEXT, decideDesktopNext as next, classifyDispatch } from '../src/dispatch-classification.js';
import { INVOKE_UNVERIFIED_NOTE, reportCuaEffect as action } from '../src/cua-action-outcome.js';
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
console.log('PASS shared desktop next, native receipt/effect separation, and conservative discovery');
