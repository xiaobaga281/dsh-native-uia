
import assert from 'node:assert/strict';
import {connectCua} from '../kernel/cua/lib/bridge.js';
// Public object entry; simulated UIA observations and replies, no desktop writes.
const caps={platform:'windows',permissions:{accessibility:true,screenRecording:false},appLevelAccessibility:false,systemInput:false,keyboard:['window'],sessionLocked:false,methods:[],coordinateSpace:'screenshot-pixels',browser:false};
const bounds={x:-300,y:50,width:200,height:200};
const viewport=[-290,70,170,100];
const snap='app';
const mkLine=(d,id,role,name,b,plus='')=>'  '.repeat(d)+'- [14/1/'+id+'] '+role+' '+JSON.stringify(name)+' bounds=['+b.join(',')+']'+plus;
async function fixture(config={}){
 const {direction='autoDown',supported=true,initialY=direction==='autoUp'?51:169,outcome='ok',pointer=false,stepBudget=3,dropdown=false}=config;
 // Negative Y is intentionally supported via screen origin x=-300.
 let reads=0,writes=0,actions=0,mouse=0,clicks=0,staleReads=0,oldActionSnapshot='',seenSnapshot='',win,called=[],targetY=initialY,presenter='Pane',selected=false;
 let firstPostAt=null, finalRaceTriggered=false, targetGone=false;
 const state=()=>{
  const itemId=writes===0?3:33;
  const target=mkLine(3,itemId,'ListItem','Target',[-280,targetY,130,20],' patterns=[ScrollItem, SelectionItem]');
  const other=mkLine(3,4,'ListItem','Other',[-280,100,130,20]);
  const moved=writes>0 && config.transferPane;
  const tree=[
    mkLine(0,1,'Window','Fixture',[-300,50,200,200]),
    mkLine(1,writes>0 && config.newAnchor?22:2,dropdown?'ComboBox':'List','Choices',[-290,70,170,100],' patterns=[Scroll]'),
    mkLine(2,writes>0 && config.replacePane?88:8,'Other',presenter,viewport,' patterns=[Scroll]'),
    ...(moved || writes>0 && config.targetDisappears || targetGone?[]:[target]),other,
    ...(config.duplicate || writes>0 && config.postDuplicate
      ? [mkLine(3,55,'Other','Hidden wrapper',[-280,199,130,20],' isOffscreen=true'),mkLine(4,5,'ListItem','Target',[-280,200,130,20])] : []),
    ...(config.samePresenter?[mkLine(2,9,'Other',presenter,viewport,' patterns=[Scroll]'),
      moved?target:mkLine(3,6,'ListItem','Other 2',[-280,90,130,20])] : []),
    ...(config.overlay?[mkLine(2,10,'Other','Overlay',viewport,' patterns=[Scroll]')]:[])
  ].join('\n');
  return {appHandle:snap,windowId:'31',snapshotId:seenSnapshot,tree,
    windows:config.noWindow?[]:[{windowId:'31',appName:'Fixture',title:'Fixture',bounds,isOnScreen:true,onCurrentSpace:null}],
    truncated:config.incomplete===reads,hasUnreadableElements:false};
 };
 const effect=()=>{
  if(outcome==='wrongPresenter'){presenter='Another';targetY=110;}
  else if(outcome==='ok')targetY=110;
  return outcome==='unknown' ? {dispatched:false,effectStatus:'unknown'} : {dispatched:true,effectStatus:'dispatched_unverified'};
 };
 const cua=connectCua(()=>async({method,params:p})=>{
    if(method==='getCapabilities')return caps;
    if(method==='getApp')return {appHandle:snap,name:'Fixture',running:true};
    assert.equal(p.appHandle,snap);assert.equal(p.windowId,'31');called.push(method);
    if(method==='getState'){
      ++reads;
      seenSnapshot=writes && config.oldSnapshot ? oldActionSnapshot : writes && config.onlyOneNewSnapshot ? 'one-post-action-snapshot' :
        !writes && config.reusedPreSnapshot ? 'reused-pre-action-snapshot' : 'snapshot-'+reads;
      if(writes && staleReads++<(config.staleReads??0))throw Object.assign(Error('fixture stale'),{code:'STALE_SNAPSHOT'});
      const observed=state();
      if(writes && config.finalRace && !finalRaceTriggered){
        firstPostAt??=performance.now();
        if(performance.now()-firstPostAt>=220){
          finalRaceTriggered=true;
          queueMicrotask(()=>queueMicrotask(()=>{targetGone=true;void win.getAccessibilityTree({showDiff:false});}));
        }
      }
      return observed;
    }
    if(method==='listActions'){
      ++actions;assert.equal(p.snapshotId,seenSnapshot);assert.equal(p.elementId,'14/1/3');
      if(config.race) await win.getAccessibilityTree({showDiff:false});
      if(config.raceAfterList) queueMicrotask(()=>queueMicrotask(()=>{void win.getAccessibilityTree({showDiff:false});}));
      return supported?['SelectionItem.Select','ScrollItem.ScrollIntoView']:['SelectionItem.Select'];
    }
    if(method==='performAction'){
      ++writes;assert.equal(p.snapshotId,seenSnapshot);assert.equal(p.elementId,'14/1/3');assert.equal(p.action,'ScrollItem.ScrollIntoView');
      oldActionSnapshot=p.snapshotId;
      assert.equal(Object.hasOwn(p,'argument'),false);
      return effect();
    }
    if(method==='click'){++clicks;selected=true;return {dispatched:true};}
    throw new Error('unexpected ordinary input: '+method);
 },pointer?()=>async p=>{
    ++mouse;++writes;assert.deepEqual(p,{action:'scroll',appHandle:snap,windowId:'31',pointerId:'ptr',x:config.pointX??40,y:60,deltaLinesX:0,deltaLinesY:direction==='autoUp'?1:-1});
    return JSON.stringify({pointerId:'ptr',appHandle:snap,windowId:'31',...effect()});
 }:undefined);
 win=await (await cua.getApp('Fixture',{runningOnly:true})).getWindow('31');
 const result=await win.revealListItem({container:{role:dropdown?'ComboBox':'List',name:'Choices'},role:'ListItem',name:'Target',x:config.pointX??40,y:60,
  ...(pointer?{pointerId:'ptr',normalized:false}:{}),deltaLinesY:config.mode??direction,maxSteps:stepBudget});
 return {result,reads,writes,actions,mouse,clicks,selected,called,finalRaceTriggered};
}
let checks=0;
function check(name,r,status,steps,writes,actions,mouse=0){
 assert.equal(r.result.status,status,name);assert.equal(r.result.steps,steps,name);
 assert.equal(r.writes,writes,name);assert.equal(r.actions,actions,name);assert.equal(r.mouse,mouse,name);
 assert.equal(r.clicks,0,name);assert.equal(r.selected,false,name);if(status==='found'&&writes) assert.equal(r.result.elementId,'14/1/33',name); else if(status!=='found')assert.equal(Object.hasOwn(r.result,'elementId'),false,name);
 if(status==='found')assert.deepEqual(r.result.selection,{pattern:'SelectionItem'},name);
 checks++;console.log('PASS '+name+' '+JSON.stringify({status,steps,reads:r.reads,writes,actions,mouse}));
}
// 10 independent fresh fixtures per route, no aggregate success inflation.
for(let start=0;start<10;start+=5){
 // Each fresh fixture has its own bridge/receiver; these are not concurrent
 // real-window writes. Batching keeps the offline regression budget bounded.
 const rounds=await Promise.all(Array.from({length:5},()=>Promise.all([
   fixture({}),fixture({direction:'autoUp'}),fixture({supported:false,pointer:true})])));
 for(let j=0;j<rounds.length;j++){
  const [down,up,pointer]=rounds[j],i=start+j;
  check('native down '+i,down, 'found',1,1,1);
  check('native up '+i,up, 'found',1,1,1);
  check('unsupported, bound pointer deliberately not used '+i,pointer, 'target_partially_visible',0,0,1,0);
 }
}
check('fixed direction unchanged',await fixture({mode:-1}), 'target_partially_visible',0,0,0);
check('maxSteps zero',await fixture({stepBudget:0}), 'target_partially_visible',0,0,0);
check('opposite edge never auto reverses',await fixture({direction:'autoDown',initialY:51}), 'target_partially_visible',0,0,0);
check('observed offscreen same label prevents automatic correction',await fixture({duplicate:true}), 'target_partially_visible',0,0,0);
check('missing native action no raw system scroll',await fixture({supported:false}), 'target_partially_visible',0,0,1);
check('unconfirmed native never fallback',await fixture({pointer:true,outcome:'unknown'}), 'scroll_unconfirmed',1,1,1);
check('native unchanged: no replay',await fixture({pointer:true,outcome:'noMotion'}), 'target_partially_visible',1,1,1);
check('presenter changed after correction',await fixture({outcome:'wrongPresenter'}), 'observation_changed',1,1,1);
check('outside point no fallback',await fixture({supported:false,pointer:true,pointX:195}), 'target_partially_visible',0,0,1);
check('missing window geometry no fallback',await fixture({supported:false,pointer:true,noWindow:true}), 'target_partially_visible',0,0,1);
check('concurrent read destroys snapshot before dispatch',await fixture({race:true}), 'observation_changed',0,0,1);
check('incomplete first tree stops before dispatch',await fixture({incomplete:1}), 'incomplete_tree',0,0,0);
check('native recipient recycled before first read, retry observation only',await fixture({staleReads:2}), 'found',1,1,1);
check('unsupported bound pointer never switches to system',await fixture({supported:false,pointer:true,outcome:'unknown'}), 'target_partially_visible',0,0,1,0);
check('same role/name/geometry sibling presenter cannot prove identity before dispatch',await fixture({samePresenter:true,transferPane:true}), 'target_partially_visible',0,0,0);
check('replacement presenter with same path but new RuntimeId after native action',await fixture({replacePane:true}), 'observation_changed',1,1,1);
check('same-path replacement collection with new RuntimeId after native action',await fixture({newAnchor:true}), 'observation_changed',1,1,1);
check('post-correction hidden wrapper contains observed duplicate target',await fixture({postDuplicate:true}), 'observation_changed',1,1,1);
check('target absent immediately after correction does not wait for another presenter',await fixture({targetDisappears:true}), 'observation_changed',1,1,1);
check('unsupported pointer race after listActions: no wheel or fallback',await fixture({supported:false,pointer:true,raceAfterList:true}), 'target_partially_visible',0,0,1,0);
check('empty overlapping Scroll presenter with unsupported action cannot cause a wheel',await fixture({supported:false,pointer:true,overlay:true}), 'target_partially_visible',0,0,1,0);
check('reformatted old snapshot after native action is never fresh evidence',await fixture({oldSnapshot:true}), 'observation_changed',1,1,1);
check('one new snapshot repeated is not two independent stable observations',await fixture({onlyOneNewSnapshot:true}), 'target_unsettled',1,1,1);
check('concurrent read reuses opaque snapshotId but replaces exact observation token',await fixture({race:true,reusedPreSnapshot:true}), 'observation_changed',0,0,1);
const staleReturn=await fixture({finalRace:true});
assert.equal(staleReturn.finalRaceTriggered,true,'post-settle completion race actually started');
check('final accepted corrected tree superseded before public found return',staleReturn,'observation_changed',1,1,1);
console.log('edge-reveal cases '+checks+' passed; synthetic public bridge only, no real window/input');
