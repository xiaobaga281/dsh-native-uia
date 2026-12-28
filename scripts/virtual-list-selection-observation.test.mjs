import assert from 'node:assert/strict';
import { connectCua } from '../kernel/cua/lib/bridge.js';
// Public facade over a mock provider: no real windows, input or authorization.
const caps={platform:'windows',permissions:{accessibility:true,screenRecording:false},
  appLevelAccessibility:false,systemInput:false,keyboard:['window'],sessionLocked:false,
  methods:[],coordinateSpace:'screenshot-pixels',browser:false};
const box={x:-50,y:10,width:500,height:300};
const windowInfo={windowId:'31',appName:'Fixture',title:'Fixture',bounds:box,isOnScreen:true,onCurrentSpace:null};
const opts={container:{role:'List',name:'Choices'},role:'ListItem',name:'Item',x:300,y:200,maxSteps:0};
function setup({flags='',name='Item',race=false,constantSnapshot=false,missing=false,duplicate=false,advertised=['SelectionItem.Select'],platform='windows',windows=()=>[windowInfo],targetBounds='bounds=[0,50,100,15]'}={}) {
  const calls=[];let reads=0,snapshot,win,raceTriggered=false,started;
  const row=(depth,id,role,label,rest)=>'  '.repeat(depth)+'- ['+id+'] '+role+' '+JSON.stringify(label)+' '+rest;
  const cua=connectCua(()=>async({method,params:p})=>{
    if(method==='getCapabilities')return {...caps,platform};
    if(method==='getApp')return {appHandle:'app',name:'Fixture',running:true};
    calls.push(method);
    assert.equal(p.appHandle,'app');assert.equal(p.windowId,'31');
    if(method==='getState') {
      ++reads;started??=performance.now();
      snapshot=constantSnapshot?'reused-id':'s'+reads;
      const current={
        appHandle:'app',windowId:'31',snapshotId:snapshot,truncated:false,hasUnreadableElements:false,
        windows:windows(reads),
        tree:[row(0,'1','Window','Fixture','bounds=[-50,10,500,300]'),
          row(1,'2','List','Choices','patterns=[Selection] bounds=[-20,30,200,200]'),
          ...missing?[]:[row(2,'3','ListItem',name,targetBounds+' '+(typeof flags==='function'?flags(reads):flags))],
          ...(duplicate?[row(2,'5','ListItem',name,'bounds=[0,90,100,15] selected=false')]:[]),
          row(2,'4','ListItem','Other','bounds=[0,70,100,15] selected=true patterns=[SelectionItem]')].join('\n')
      };
      if(race && !raceTriggered && performance.now()-started>=220){
        raceTriggered=true;
        queueMicrotask(()=>queueMicrotask(()=>{void win.getAccessibilityTree({showDiff:false});}));
      }
      return current;
    }
    if(method==='listActions'){
      assert.equal(p.snapshotId,snapshot);assert.equal(p.elementId,'3');
      return advertised;
    }
    throw new Error('Unexpected input, clock, or fallback call: '+method);
  });
  return {calls,get reads(){return reads;},get raceTriggered(){return raceTriggered;},async run(extra={}){
    win=await (await cua.getApp('Fixture')).getWindow('31');
    return {value:await win.revealListItem({...opts,...extra}),win};
  }};
}
async function found(config,selection,extra={}){
  const f=setup(config), {value,win}=await f.run(extra);
  assert.deepEqual(value,{status:'found',elementId:'3',steps:0,...selection && {selection},screenPoint:{x:50,y:57,windowBounds:box}});
  assert(f.calls.length>=2); assert(f.calls.every(m=>m==='getState'));
  return {f,win,value};
}
let n=0;
async function check(label,fn){await fn();n++;console.log('PASS '+label);}
await check('only identical synchronous tree consumers on one current binding may coalesce',async()=>{
  let issued=0;
  const makeTool=()=>async({method,params})=>{
    if(method==='getCapabilities')return caps;
    if(method==='getApp')return {appHandle:'app',name:'Fixture',running:true};
    assert.equal(method,'getState');
    return {...params,tree:'r'+(++issued),snapshotId:'s'+issued,windows:[],truncated:false};
  };
  let tool=makeTool();
  const app=await connectCua(()=>tool).getApp('Fixture'),w=await app.getWindow('31');
  const read=o=>w.getAccessibilityTree(o);
  assert.deepEqual(await Promise.all([read(),read()]),['r1','r1']);
  assert.deepEqual(await Promise.all([read({details:true}),read()]),['r2','r3']);
  assert.deepEqual(await Promise.all([read({showDiff:true}),read({showDiff:true})]),['r4','r5']);
  const first=read();
  tool=makeTool();
  assert.deepEqual(await Promise.all([first,read()]),['r6','r7']);
  const next=read();
  await Promise.resolve();
  assert.deepEqual(await Promise.all([next,read()]),['r8','r9']);
  await Promise.all([read(),w.waitForTree(()=>true,{timeoutMs:0})]);
  assert.equal(issued,11);
});
await check('selected true allows pure selection consumer to omit write',async()=>{
  const {f,value}=await found({flags:'selected=true patterns=[SelectionItem]'}, {selected:true,pattern:'SelectionItem'});
  assert.equal(value.selection.selected,true);
  assert.equal(f.calls.filter(m=>m!=='getState').length,0);
});
await check('selected false is observed not success; caller may consult existing advertised action list',async()=>{
  const {f,win,value}=await found({flags:'selected=false patterns=[SelectionItem, ScrollItem]'}, {selected:false,pattern:'SelectionItem'});
  const actions=await win.listActions(value.elementId);
  assert.deepEqual(actions,['SelectionItem.Select']);assert.equal(f.calls.filter(c=>c==='listActions').length,1);
});
await check('no selection fields => no selected fact, no sibling influence',()=>found({},null));
await check('selected without action advertisement stays a state fact',()=>found({flags:'selected=true'},{selected:true}));
await check('pattern without selected state does not guess selected false',()=>found({flags:'patterns=[SelectionItem]'}, {pattern:'SelectionItem'}));
await check('rc.1 quoted native pattern arrays retain exact capabilities, never quoted data',async()=>{
  await found({flags:'selected=false patterns=["SelectionItem", "ScrollItem"]'}, {selected:false,pattern:'SelectionItem'});
  await found({flags:'helpText='+JSON.stringify('sample patterns=["SelectionItem"]')},null);
  await found({flags:'patterns=["SelectionItem"] patterns=["ScrollItem"]'},null);
});
await check('native values quoted and embedded property labels never become selection evidence',async()=>{
  await found({flags:'helpText="selected=true patterns=[SelectionItem]" selected="true" patterns=[SelectionItemExtra]'},null);
  await found({name:'Item selected=true patterns=[SelectionItem]'},null,{name:'Item selected=true patterns=[SelectionItem]'});
});
await check('conflicting or malformed fields do not choose a value',async()=>{
  await found({flags:'selected=false selected=true patterns=[SelectionItem] patterns=[ScrollItem]'},null);
  await found({flags:'selected=unknown'},null);
  await found({flags:'patterns=[Unrecognized, selected=true]'},null);
  await found({flags:'patterns=[SelectionItem] patterns=broken'},null);
});
await check('newest native selection state wins; no stale flag from a prior read',()=>found(
  {flags:r=>r===1?'selected=true':'selected=false'}, {selected:false}));
await check('an explicit returned selection pattern is not proof listActions has it',async()=>{
  const {f,win,value}=await found({flags:'patterns=[SelectionItem]',advertised:['ScrollItem.ScrollIntoView']},{pattern:'SelectionItem'});
  assert.deepEqual(await win.listActions(value.elementId),['ScrollItem.ScrollIntoView']);
  assert.equal(f.calls.filter(c=>c==='listActions').length,1);
});
await check('new selection evidence shares existing tree reads; no additional I/O',async()=>{
  const none=await found({},null), some=await found({flags:'selected=true patterns=[SelectionItem]'},{selected:true,pattern:'SelectionItem'});
  // Poll counts can differ under scheduler load; both use only the existing read loop.
  assert(none.f.calls.every(m=>m==='getState'));
  assert(some.f.calls.every(m=>m==='getState'));
});
await check('new evidence not returned for unresolved/ambiguous targets',async()=>{
  const f=setup({flags:'selected=true',duplicate:true}), v=(await f.run()).value;
  assert.deepEqual(v,{status:'ambiguous_item',steps:0});
  assert(f.calls.every(m=>m==='getState'));
});
await check('timestamp-matched but superseded read invalidates selection evidence, even reused snapshot ID',async()=>{
  for(const constantSnapshot of [false,true]){
    const f=setup({flags:'selected=true patterns=[SelectionItem]',race:true,constantSnapshot});
    const {value}=await f.run();
    assert.equal(f.raceTriggered,true);
    assert.deepEqual(value,{status:'observation_changed',steps:0});
    assert(f.calls.every(m=>m==='getState'));
  }
});

await check('no physical target candidate on non-Windows, missing/foreign/duplicate frames or tiny row',async()=>{
  for(const config of [
    {platform:'macos'},{windows:()=>[]},{windows:()=>[{...windowInfo,windowId:'99'}]},
    {windows:()=>[windowInfo,windowInfo]},{targetBounds:'bounds=[0,50,1,1]'}
  ]){
    const f=setup({flags:'selected=true',...config});
    const {value}=await f.run();
    assert.deepEqual(value,{status:'found',elementId:'3',steps:0,selection:{selected:true}});
  }
});
await check('moving global frame is not a stable point even if row and clip are unchanged',async()=>{
  const f=setup({windows:r=>[{...windowInfo,bounds:{...box,x:box.x-r}}],flags:'selected=true'});
  const {value}=await f.run();assert.deepEqual(value,{status:'target_unsettled',steps:0});
});
await check('negative screen coordinates remain global physical pixels (not normalized/clamped)',async()=>{
  const f=setup({targetBounds:'bounds=[-19,50,10,10]'}), {value}=await f.run();
  assert.deepEqual(value.screenPoint,{x:-14,y:55,windowBounds:box});
});

console.log('selection-observation public bridge: '+n+'/'+n+'; no real Windows input or fixture');
