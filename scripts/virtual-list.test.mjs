import assert from 'node:assert/strict';
import { connectCua } from '../kernel/cua/lib/bridge.js';

// Real public bridge, synthetic native responses; this is not desktop evidence.
const base={container:{role:'List',name:'Orders'},role:'ListItem',name:'target',x:180,y:260,maxSteps:8};
function fixture({frames, mouseMode, onWheel, receipt, tick, revokeAt, swap, duplicates, changedOwner, changeIds=true, partialAt, unreadableAt, parentHidden, raceAt, geometry=(s,j)=>j<0?[57,356,960,541]:[57,356+j*60,937,61], windowBox, readError, writeError, generationAt, idPerRead}) {
  let reads=0, wheels=0, snapshot='', lastId='', clicks=0, activeWin; const routes=[],mouseCalls=[];
  const caps={platform:'windows',permissions:{accessibility:true,screenRecording:true},appLevelAccessibility:false,
    systemInput:false,keyboard:['window'],sessionLocked:false,methods:[],coordinateSpace:'screenshot-pixels',browser:false};
  const winInfo={appHandle:'app',windowId:'31'};
  const cua=connectCua(()=>async({method,params:p})=>{
    if(method==='getCapabilities')return caps;
    if(method==='getApp')return {appHandle:'app',name:'Synthetic',running:true};
    routes.push([method,p.windowId]);assert.equal(p.appHandle,'app');assert.equal(p.windowId,'31');
    if(method==='getState'){
      assert.equal(p.showDiff,false); snapshot='s'+ ++reads;
      const err=readError?.(reads); if(err) throw err;
      const generation=generationAt ? generationAt(wheels,reads) : changeIds ? (idPerRead ? reads : wheels+1) : 0;
      const id=i=>'42/'+generation+'/'+i;
      const line=(d,i,role,name,flags='')=>'  '.repeat(d)+'- ['+id(i)+'] '+role+' '+flags+JSON.stringify(name);
      const f=typeof frames==='function' ? frames(wheels,reads) : frames[Math.min(wheels,frames.length-1)];
      const otherLabel=tick?'Other '+reads:'Other';
      const lines=[line(0,1,'Window','Fixture')+(windowBox ? ' bounds=['+windowBox.join(',')+']' : ''),line(1,2,'Text','target'),line(1,3,'List',otherLabel),line(2,4,'ListItem','target'),
                   line(1,5,'Group',changedOwner&&wheels?'New parent':'Pane A')+(parentHidden?' offscreen=true':''),
                   line(2,6,'List','Orders')+(geometry ? ' bounds=['+geometry(wheels,-1,reads).join(',')+']' : '')];
      // A nested collection's same-named row is not owned by the enclosing list.
      lines.push(line(3,7,'Tree','Nested'),line(4,8,'ListItem','target'));
      lines.push(line(3,9,'ListItem','target')+' isOffscreen=true');
      for(let j=0;j<f.length;j++){
        const k=(swap ? (j+wheels)%f.length : j) + 12;
        lines.push(line(3,k,'ListItem',f[j],'selected=false ')+(geometry ? ' bounds=['+geometry(wheels,j,reads).join(',')+']' : ''));if(f[j]==='target')lastId=id(k);
      }
      if(duplicates)lines.push(line(1,90,'Group','Pane B'),line(2,91,'List','Orders')+' bounds=[0,0,400,400]',line(3,92,'ListItem','target')+' bounds=[0,100,100,40]');
      const state={...winInfo,snapshotId:snapshot,tree:lines.join('\n'),windows:[],truncated:reads===partialAt,hasUnreadableElements:reads===unreadableAt};
      if (reads===raceAt) await activeWin.getAccessibilityTree({showDiff:false});
      return state;
    }
    if(method==='scroll') {
      assert.equal(p.snapshotId,snapshot);assert.deepEqual([p.x,p.y,p.deltaLinesX,p.normalized],[180,260,0,true]);assert.equal(Object.hasOwn(p,'relative'),false);
      assert.equal(Object.hasOwn(p,'useSystemInput'),false);
      ++wheels;onWheel?.(p);
      if(writeError) throw writeError;
      if(wheels===revokeAt)throw Object.assign(new Error('official route revoked'),{code:'APP_ACCESS_REQUIRED'});
      return {...{dispatched:true,effectStatus:'dispatched_unverified'},...receipt};
    }
    if(method==='click'){assert.equal(p.elementId,lastId);assert.equal(p.snapshotId,snapshot);++clicks;return {dispatched:true};}
    throw new Error('unexpected '+method);
  }, mouseMode===undefined ? undefined : () => mouseMode==='hidden' ? undefined : async args => {
    mouseCalls.push(args);
    assert.deepEqual(args,{action:'scroll',pointerId:'mp-test',appHandle:'app',windowId:'31',x:180,y:260,deltaLinesX:0,deltaLinesY:-1});
    if(mouseMode==='throw') throw Object.assign(new Error('pointer capability revoked'),{code:'APP_ACCESS_REQUIRED'});
    if(mouseMode==='malformed') return 'bad receipt';
    const result={pointerId:'mp-test',appHandle:'app',windowId:'31',dispatched:true,effectStatus:'dispatched_unverified'};
    if(mouseMode==='wrong') return JSON.stringify({...result,windowId:'99'});
    if(mouseMode==='unknown') return JSON.stringify({...result,dispatched:false,effectStatus:'unknown'});
    if(mouseMode==='blocked') return JSON.stringify({...result,dispatched:false,effectStatus:'not_dispatched'});
    ++wheels;return JSON.stringify(result);
  });
  return {stats:()=>({wheels,reads,clicks,lastId,routes,mouseCalls}), async run(o={},binding){
    const app=await cua.getApp('Synthetic'), win=activeWin=await app.getWindow('31');
    const find=win.revealListItem, opts={...base,...o};
    const found=binding==='foreign' ? await find.call(await app.getWindow('99'),opts)
      : binding==='detached' ? await find(opts) : await win.revealListItem(opts);
    return {found,win};
  }};
}
let n=0;
async function test(name,fn){await fn();n++;console.log('PASS '+name);}
await test('find through overlapping scoped ranges, return current id; only caller selects',async()=>{
  const f=fixture({frames:[['a','b','c'],['b','c','d'],['c','d','target']],swap:true});
  const {found,win}=await f.run();assert.deepEqual(found,{status:'found',elementId:f.stats().lastId,steps:2,selection:{selected:false}});
  assert.equal(f.stats().clicks,0);await win.click(found.elementId);assert.equal(f.stats().clicks,1);
});
await test('already present makes no dispatch',async()=>{
  const f=fixture({frames:[['a','target']]});assert.equal((await f.run()).found.steps,0);assert.equal(f.stats().wheels,0);
});
await test('offscreen, headings, nested and sibling list targets are not hits; no-progress stops once despite id and unrelated changes',async()=>{
  const f=fixture({frames:[['a','b','c']],tick:true,idPerRead:true});assert.deepEqual((await f.run()).found,{status:'no_progress',steps:1});assert.equal(f.stats().wheels,1);
});
await test('reverse direction requires real overlapping progress',async()=>{
  const f=fixture({frames:[['d','e','f'],['c','d','e'],['target','c','d']]});
  assert.equal((await f.run({deltaLinesY:1})).found.steps,2);
});
await test('range jump is not proof of an exhaustive search',async()=>{
  const f=fixture({frames:[['a','b','c'],['u','v','w']]});assert.deepEqual((await f.run()).found,{status:'range_unconfirmed',steps:1});
});
await test('wrong direction or reordering never authorizes another wheel',async()=>{
  const f=fixture({frames:[['b','c','d'],['a','b','c']]});assert.deepEqual((await f.run()).found,{status:'range_unconfirmed',steps:1});
});
await test('duplicate item and container names stop without input; named ancestor disambiguates',async()=>{
  const f=fixture({frames:[['target','target']]});assert.equal((await f.run()).found.status,'ambiguous_item');assert.equal(f.stats().wheels,0);
  const g=fixture({frames:[['a']],duplicates:true});assert.equal((await g.run()).found.status,'ambiguous_container');assert.equal(g.stats().wheels,0);
  const r=await g.run({container:[{role:'Group',name:'Pane B'},base.container]});assert.equal(r.found.status,'found');assert.equal(g.stats().wheels,0);
});
await test('reused/replaced owner id with different ancestor never retargets',async()=>{
  const f=fixture({frames:[['a'],['target']],changedOwner:true,changeIds:false});assert.equal((await f.run()).found.status,'container_changed');
  assert.equal(f.stats().wheels,1);assert.equal(f.stats().clicks,0);
});
await test('unknown, partial and declined receipts never cause a replay',async()=>{
  for (const receipt of [{dispatched:true,effectStatus:'unknown'},{dispatched:true,effectStatus:'partial_unverified'},{dispatched:false,effectStatus:'not_dispatched'}]){
    const f=fixture({frames:[['a'],['target']],receipt});assert.deepEqual((await f.run()).found,{status:'scroll_unconfirmed',steps:1});
    assert.equal(f.stats().reads,1);assert.equal(f.stats().wheels,1);
  }
});
await test('official revocation propagates; no fallback route',async()=>{
  const f=fixture({frames:[['a','b','c'],['b','c','d']],revokeAt:2});await assert.rejects(f.run(),{code:'APP_ACCESS_REQUIRED'});
  assert.equal(f.stats().wheels,2);assert.equal(f.stats().clicks,0);
});
await test('step limit and invalid points are bounded before any extra dispatch',async()=>{
  const f=fixture({frames:[['a','b'],['b','c'],['c','d']]});assert.deepEqual((await f.run({maxSteps:1})).found,{status:'limit',steps:1});
  const g=fixture({frames:[['a']]});for(const invalid of [{maxSteps:129},{x:1000},{normalized:false},{deltaLinesY:0},{container:[]}]){
    await assert.rejects(g.run(invalid),TypeError);
  }
  assert.equal(g.stats().wheels,0);
});
await test('0.4 normalized coordinates: omitted/undefined/true accepted; obsolete relative and moveBy rejected before any read',async()=>{
  for(const normalized of [undefined,true]) {
    const f=fixture({frames:[['a','b'],['b','target']]});
    assert.equal((await f.run({normalized,relative:undefined,moveBy:undefined})).found.status,'found');
    assert.equal(f.stats().wheels,1);
  }
  for(const value of [false,true,null,'true',0]) {
    for(const [field,hint] of [['relative',/Use normalized instead of relative/],['moveBy',/Only mouseMove accepts moveBy/]]) {
      const f=fixture({frames:[['a']]});
      await assert.rejects(f.run({[field]:value}),hint);
      assert.deepEqual(f.stats().routes,[]);
    }
  }
});
await test('incomplete initial or post-scroll trees never prove uniqueness',async()=>{
  for (const opts of [{partialAt:1},{unreadableAt:1},{partialAt:2},{unreadableAt:2}]){
    const f=fixture({frames:[['a','b'],['b','target']],...opts});assert.equal((await f.run()).found.status,'incomplete_tree');
    assert.equal(f.stats().wheels,opts.partialAt===1 || opts.unreadableAt===1 ? 0 : 1);
  }
});
await test('offscreen text in an accessible name is data, not a visibility flag',async()=>{
  const f=fixture({frames:[['flag isOffscreen=true row']]});
  assert.equal((await f.run({name:'flag isOffscreen=true row'})).found.status,'found');assert.equal(f.stats().wheels,0);
});
await test('a hidden ancestor cannot expose a visible match',async()=>{
  const f=fixture({frames:[['target']],parentHidden:true});
  assert.equal((await f.run()).found.status,'container_offscreen');assert.equal(f.stats().wheels,0);
});
await test('an overlapping read supersedes a candidate before it can return stale IDs',async()=>{
  for(const raceAt of [1,2]){
    const f=fixture({frames:[['a','b'],['b','target']],raceAt});
    assert.equal((await f.run()).found.status,'observation_changed');assert.equal(f.stats().wheels,raceAt-1);
  }
});
await test('forward-looking position cycles terminate without selecting or issuing an extra wheel',async()=>{
  const f=fixture({frames:[['a','b','c'],['b','c','d'],['c','d','a'],['d','a','b'],['a','b','c']]});
  assert.deepEqual((await f.run()).found,{status:'repeated_view',steps:4});assert.equal(f.stats().clicks,0);
});
await test('detached and foreign-receiver helpers read and scroll only the original window',async()=>{
  for (const binding of ['detached','foreign']){
    const f=fixture({frames:[['a','b'],['b','target']]});
    assert.equal((await f.run({},binding)).found.status,'found');
    const rr=f.stats().routes;assert.deepEqual(rr.slice(0,3),[['getState','31'],['scroll','31'],['getState','31']]);
    assert.ok(rr.length>3 && rr.slice(3).every(([m,id])=>m==='getState' && id==='31'));
  }
});
const first=['r0','r1','r2','r3','r4','r5','r6','r7','r8'];
const geometry=(mode)=>(step,j)=>{
  const page=mode==='page' ? -50*step : 0;
  if(j<0)return [57,356+page,960,541];
  const d=mode==='subrow' ? -50*step : mode==='wrong' ? 50*step : mode==='one' && j===4 ? -50*step : mode==='inconsistent' ? -(j%2?45:50)*step : 0;
  return [57,356+60*j+page+d,937,61];
};
await test('1.5x provider: a 33.33 CSS-px wheel moves the same nine rendered labels 50 physical pixels',async()=>{
  const f=fixture({frames:[first,first,[...first.slice(1),'target']],geometry:geometry('subrow')});
  const {found}=await f.run();assert.equal(found.status,'found');assert.equal(found.steps,2);
  assert.equal(f.stats().wheels,2);assert.equal(f.stats().clicks,0);
});
await test('whole-page translation, single-row jitter, wrong direction and inconsistent deltas are not list motion',async()=>{
  for (const mode of ['page','one','wrong','inconsistent','stationary']){
    const f=fixture({frames:[first,first],geometry:geometry(mode)});
    assert.deepEqual((await f.run()).found,{status:'no_progress',steps:1});assert.equal(f.stats().wheels,1);
  }
});
await test('overscan rows do not match and a 1px visible edge alone is not an actionable center',async()=>{
  const a=[57,356,960,541];
  const f=fixture({frames:[['a','b','target'],['b','target','d']],geometry:(s,j)=>
    j<0 ? a : [57,j===2 && !s ? 897 : 356+j*60,937,61]});
  assert.equal((await f.run()).found.steps,1);
  const g=fixture({frames:[['target','target']],geometry:(_s,j)=> j<0 ? a : [57,j===0?897:896,937,61]});
  const {found}=await g.run();assert.deepEqual(found,{status:'target_partially_visible',steps:0});assert.equal(g.stats().wheels,0);
});
await test('a large content extent cannot make an off-window overscan row visible',async()=>{
  const f=fixture({frames:[['a','b','target']],windowBox:[10,30,1920,1080],
    geometry:(_s,j)=> j<0 ? [57,356,960,80000] : [57,j===2?8000:356+j*60,937,61]});
  assert.deepEqual((await f.run()).found,{status:'no_progress',steps:1});assert.equal(f.stats().clicks,0);
});
await test('only overscan rows move or change labels: no visible progress and no second wheel',async()=>{
  for(const swapLabels of [false,true]){
    const first=['same','same','Off A','Off B','Off C'];
    const f=fixture({frames:[first,swapLabels?['same','same','Off B','Off C','Off D']:first],windowBox:[0,0,1000,800],
      geometry:(s,j)=>j<0?[0,0,950,80000]:[15,j<2 ? 30+j*65 : 4000+j*100-s*25,900,60]});
    assert.deepEqual((await f.run({maxSteps:3})).found,{status:'no_progress',steps:1});
    assert.equal(f.stats().wheels,1);
  }
});
const staleError=()=>Object.assign(new Error('STALE_SNAPSHOT: An element has no RuntimeId; read fresh state'),{code:'STALE_SNAPSHOT'});
await test('native RuntimeId can disappear mid-read; fresh verified state after up to two read-only retries',async()=>{
  const f=fixture({frames:[['a','b'],['b','target']],readError:n=>n===2?staleError():n===3?new Error(staleError().message):undefined});
  assert.equal((await f.run()).found.status,'found');
  const methods=f.stats().routes.map(r=>r[0]);assert.deepEqual(methods.slice(0,5),['getState','scroll','getState','getState','getState']);
  assert.ok(methods.length>5 && methods.slice(5).every(m=>m==='getState'));
  assert.equal(f.stats().clicks,0);
});
await test('repeated post-scroll staleness is bounded and the last original error survives',async()=>{
  const e=staleError(), f=fixture({frames:[['a','b'],['b','c']],readError:n=> n>=2 ? e : undefined});
  await assert.rejects(f.run(),err=>err===e);
  assert.equal(f.stats().reads,4);assert.equal(f.stats().wheels,1);
});
await test('other read errors, initial staleness or stale input dispatch are never replayed',async()=>{
  for(const code of ['APP_ACCESS_DENIED','NATIVE_OUTCOME_UNKNOWN']){
    const e=Object.assign(new Error(staleError().message),{code});
    const f=fixture({frames:[['a','b']],readError:n=>n===2?e:undefined});
    await assert.rejects(f.run(),err=>err===e);assert.equal(f.stats().reads,2);assert.equal(f.stats().wheels,1);
  }
  const e=staleError(), initial=fixture({frames:[['a']],readError:n=>n===1?e:undefined});
  await assert.rejects(initial.run(),err=>err===e);assert.equal(initial.stats().wheels,0);
  const write=fixture({frames:[['a']],writeError:e});
  await assert.rejects(write.run(),err=>err===e);assert.equal(write.stats().reads,1);assert.equal(write.stats().wheels,1);
});
await test('a stale read followed by an unchanged viewport never licenses another wheel',async()=>{
  const f=fixture({frames:[['a','b']],readError:n=>n===2?staleError():undefined});
  assert.deepEqual((await f.run()).found,{status:'no_progress',steps:1});assert.equal(f.stats().wheels,1);
});
await test('live 150% geometry: 2px entry, recycled RuntimeId, then stable centered 250 returns the final ID',async()=>{
  const f=fixture({frames:[['a','b'],['b','target']],generationAt:(w,r)=>!w?1:r<4?3043:3059,
    geometry:(w,j,r)=>j<0?[57,356,960,541]:[57,j===1 && w?(r<4?895:756):400,937,61]});
  const {found,win}=await f.run();
  assert.deepEqual(found,{status:'found',elementId:'42/3059/13',steps:1,selection:{selected:false}});
  assert.equal(f.stats().clicks,0);await win.click(found.elementId);assert.equal(f.stats().clicks,1);
});
await test('an ever-changing ID/target position or unavailable geometry never yields a click-ready ID',async()=>{
  const f=fixture({frames:[['target']],idPerRead:true});
  assert.deepEqual((await f.run()).found,{status:'target_unsettled',steps:0});assert.equal(f.stats().clicks,0);
  const g=fixture({frames:[['target']],geometry:false});
  assert.deepEqual((await g.run()).found,{status:'target_geometry_unavailable',steps:0});
});
// Deterministic, geometric provider behind connectCua, not a timing model of Edge.
// Labels are opaque, so index extraction cannot account for any reduction in wheels.
function movingList({start=0, target=250, unit=200, viewport=540, rowSize=60, override, geometryShift, duplicate=false}={}) {
  let offset=start, deltas=[], from=()=>Math.floor(offset/rowSize), cap=(17*1000*rowSize)-viewport;
  const label=i=>i===target?'target':duplicate && i%5===0?'duplicate':String.fromCodePoint(0x4e00+Math.floor(i/256),0x4e00+i%256);
  const f=fixture({frames:()=>Array.from({length:Math.ceil((offset%rowSize+viewport)/rowSize)},(_,j)=>label(from()+j)),
    geometry:(w,j)=>j<0?[57,356,960,viewport]:[57,356+(from()+j)*rowSize-offset+(geometryShift?.(w,j)??0),937,rowSize],
    onWheel:p=>{deltas.push(p.deltaLinesY); const dx=override?.(deltas.length,p.deltaLinesY);
      offset=Math.max(0,Math.min(cap,offset+(dx??(-p.deltaLinesY*unit))));}
  });
  return {...f, deltas};
}
await test('opaque labels in 9-row viewport: old fixed -1 / explicit autoDown both locate and yield one explicit correct click',async()=>{
  for(const [option,steps] of [[{},73],[{deltaLinesY:'autoDown'},37]]){
    const f=movingList(), {found,win}=await f.run({...option,maxSteps:128});
    assert.deepEqual(found,{status:'found',elementId:f.stats().lastId,steps,selection:{selected:false}});
    assert.equal(f.deltas[0],-1);assert.ok(f.deltas.every((d,i)=>d===(i && steps===37?-2:-1)));
    assert.equal(f.stats().clicks,0);await win.click(found.elementId);assert.equal(f.stats().clicks,1);
  }
});
await test('same 48-step limit is retained: only opt-in autoDown reaches the far row',async()=>{
  const old=movingList(), faster=movingList();
  assert.deepEqual((await old.run({deltaLinesY:-1,maxSteps:48})).found,{status:'limit',steps:48});
  const {found}=await faster.run({deltaLinesY:'autoDown',maxSteps:48});assert.equal(found.status,'found');assert.equal(found.steps,37);
});
await test('explicit up/down magnitudes remain exact and are not tuned or reversed',async()=>{
  for(const direction of [-1,1]) {
    const f=movingList({start:direction===1?3000:0,target:direction===1?20:40,unit:60});
    const {found}=await f.run({deltaLinesY:direction*3,maxSteps:128});
    assert.equal(found.status,'found');assert.ok(f.deltas.length>1);assert.ok(f.deltas.every(d=>d===direction*3));assert.equal(f.stats().clicks,0);
  }
});
await test('abrupt larger wheel skips a range: never dispatch, reverse, or click after losing overlap',async()=>{
  const f=movingList({target:16,override:w=>w===2?1200:undefined});
  assert.deepEqual((await f.run({deltaLinesY:'autoDown',maxSteps:128})).found,{status:'range_unconfirmed',steps:2});
  assert.deepEqual(f.deltas,[-1,-2]);assert.equal(f.stats().clicks,0);
});
await test('only one shared row on a larger step is insufficient to continue',async()=>{
  const f=movingList({unit:60,override:w=>w===2?480:undefined,target:40});
  assert.deepEqual((await f.run({deltaLinesY:'autoDown',maxSteps:12})).found,{status:'range_unconfirmed',steps:2});
  assert.deepEqual(f.deltas,[-1,-2]);
});
await test('missing row geometry never increases adaptive wheel; reordered geometry denies a larger step',async()=>{
  const deltas=[];const a=fixture({frames:[['a','b','c'],['b','c','d'],['c','d','e'],['d','e','f']],geometry:false,onWheel:p=>deltas.push(p.deltaLinesY)});
  assert.deepEqual((await a.run({deltaLinesY:'autoDown',maxSteps:3})).found,{status:'limit',steps:3});assert.deepEqual(deltas,[-1,-1,-1]);
  const b=movingList({unit:60,geometryShift:(w,j)=>w===2 && j===0?15:0,target:100});
  assert.deepEqual((await b.run({deltaLinesY:'autoDown',maxSteps:12})).found,{status:'range_unconfirmed',steps:2});assert.deepEqual(b.deltas,[-1,-2]);
});
await test('repeated labels and uneven row layout do not accelerate an opt-in adaptive scan',async()=>{
  for (const opts of [{duplicate:true},{geometryShift:(_w,j)=>j%2?5:0}]) {
    const f=movingList({unit:60,...opts});
    const {found}=await f.run({deltaLinesY:'autoDown',maxSteps:3});assert.ok(['limit','range_unconfirmed'].includes(found.status));
    assert.ok(f.deltas.length>0 && f.deltas.every(d=>d===-1));
  }
});
await test('automatic uphill search returns only a current exact match; the host sees integer positive wheels',async()=>{
  const f=movingList({start:250*60,target:4});
  const {found,win}=await f.run({deltaLinesY:'autoUp',maxSteps:128});assert.equal(found.status,'found');
  assert.equal(f.deltas[0],1);assert.ok(f.deltas.includes(2));assert.ok(f.deltas.every(d=>Number.isInteger(d)&&d>=1&&d<=10));
  assert.equal(f.stats().clicks,0);await win.click(found.elementId);assert.equal(f.stats().clicks,1);
});
await test('a nonlinear wheel can skip a target: opt-in stops, legacy omitted/-1 still find it and never receive >1',async()=>{
  const opts={target:15,unit:60,override:(_n,d)=>d===-2?1500:undefined};
  const a=movingList(opts);assert.deepEqual((await a.run({deltaLinesY:'autoDown'})).found,{status:'range_unconfirmed',steps:2});
  assert.deepEqual(a.deltas,[-1,-2]);
  for(const arg of [{},{deltaLinesY:undefined},{deltaLinesY:-1}]) {
    const f=movingList(opts);assert.equal((await f.run(arg)).found.status,'found');assert.ok(f.deltas.every(d=>d===-1));assert.equal(f.stats().clicks,0);
  }
});
await test('even a matching name after an accelerated jump cannot bypass continuous coverage',async()=>{
  const f=movingList({target:28,unit:60,override:(_n,d)=>d===-2?1500:undefined});
  assert.deepEqual((await f.run({deltaLinesY:'autoDown'})).found,{status:'range_unconfirmed',steps:2});
  assert.deepEqual(f.deltas,[-1,-2]);assert.equal(f.stats().clicks,0);
});
await test('only the two documented strings extend the signed wheel type, rejecting all others before a read',async()=>{
  for(const value of ['auto','up','-1','AUTOdown',null,{},0,1.5,11]) {
    const f=movingList();await assert.rejects(f.run({deltaLinesY:value}),TypeError);assert.deepEqual(f.stats().routes,[]);
  }
});
await test('explicit existing pointer route: same window and physical point, native scroll never called',async()=>{
  const f=fixture({mouseMode:'ok',frames:[['a','b'],['b','target']]});
  const {found,win}=await f.run({pointerId:'mp-test',normalized:false},'detached');
  assert.equal(found.status,'found');assert.equal(f.stats().mouseCalls.length,1);assert.ok(f.stats().routes.every(([m])=>m==='getState'));assert.equal(f.stats().clicks,0);
  await win.click(found.elementId);assert.equal(f.stats().clicks,1);
});
await test('missing/hidden binding, invalid coordinate mode, unconfirmed/mismatched receipts never replay or call official scroll',async()=>{
  const opts={pointerId:'mp-test',normalized:false};
  for(const mouseMode of [undefined,'hidden','throw']){
    const f=fixture({mouseMode,frames:[['a','b'],['b','target']]});
    await assert.rejects(f.run(opts));assert.ok(f.stats().routes.every(([m])=>m==='getState'));assert.equal(f.stats().mouseCalls.length,mouseMode==='throw'?1:0);
  }
  for(const mouseMode of ['unknown','blocked','wrong','malformed']) {
    const f=fixture({mouseMode,frames:[['a','b'],['b','target']]});
    assert.deepEqual((await f.run(opts)).found,{status:'scroll_unconfirmed',steps:1});assert.equal(f.stats().mouseCalls.length,1);assert.ok(f.stats().routes.every(([m])=>m==='getState'));assert.equal(f.stats().clicks,0);
  }
  for(const args of [{pointerId:'mp-test'},{pointerId:' ',normalized:false},{pointerId:42,normalized:false},{normalized:false}]) {
    const f=fixture({mouseMode:'ok',frames:[['a']]});await assert.rejects(f.run(args),TypeError);assert.deepEqual(f.stats().routes,[]);
  }
});

// These trees use the actual alpha.1 formatter's global bounds and patterns=[Scroll].
// A Pane is emitted as Other by the Windows helper; an arbitrary Other node is not
// automatically a clipping viewport. Only the existing public bridge is exercised.
const node=(depth,id,role,name,flags='')=>'  '.repeat(depth)+'- [42/1/'+id+'] '+role+' '+JSON.stringify(name)+(flags?' '+flags:'');
const windowInfo=(id,bounds)=>({windowId:id,appName:'Synthetic',title:'Fixture',bounds:{x:bounds[0],y:bounds[1],width:bounds[2],height:bounds[3]},isOnScreen:true,onCurrentSpace:null});
function nestedFixture(render, windows=[]){
  let reads=0,wheels=0,clicks=0,snapshot='';const options=[],deltas=[];
  const cua=connectCua(()=>async({method,params:p})=>{
    if(method==='getCapabilities')return {platform:'windows',permissions:{accessibility:true,screenRecording:true},appLevelAccessibility:false,systemInput:false,keyboard:['window'],sessionLocked:false,methods:[],coordinateSpace:'screenshot-pixels',browser:false};
    if(method==='getApp')return {appHandle:'app',name:'Synthetic',running:true};
    assert.equal(p.appHandle,'app');assert.equal(p.windowId,'31');
    if(method==='getState'){
      snapshot='s'+ ++reads;options.push(p);
      assert.equal(p.showDiff,false);assert.equal(p.details,true);
      const out=render(wheels,reads,p);
      return {appHandle:'app',windowId:'31',snapshotId:snapshot,tree:Array.isArray(out)?out.join('\n'):out.tree,windows,truncated:out.truncated===true,hasUnreadableElements:out.hasUnreadableElements===true};
    }
    if(method==='scroll'){
      assert.equal(p.snapshotId,snapshot);++wheels;deltas.push(p.deltaLinesY);
      return {dispatched:true,effectStatus:'dispatched_unverified'};
    }
    if(method==='click'){assert.equal(p.snapshotId,snapshot);++clicks;return {dispatched:true};}
    throw new Error('unexpected '+method);
  });
  return {stats:()=>({reads,wheels,clicks,options,deltas}),async run(o={}){
    const app=await cua.getApp('Synthetic'),win=await app.getWindow('31');
    return {found:await win.revealListItem({...base,...o}),win};
  }};
}
const outerList=(w,flags='patterns=[Scroll] bounds=[50,350,800,120]',role='Other',rootBox='bounds=[0,0,1000,1000]')=>[
  node(0,1,'Window','Fixture',rootBox),
  node(1,2,role,'Outer viewport',flags),
  node(2,3,'List','Orders','patterns=[Selection] bounds=[50,350,800,80000]'),
  node(3,12,'ListItem',w?'b':'a','bounds=[50,366,780,40]'),
  node(3,13,'ListItem',w?'target':'b','bounds=[50,426,780,40]'),
  node(3,14,'ListItem',w?'c':'target','bounds=[50,720,780,40]'),
];
await test('nested real ScrollPattern viewport clips the content extent: overscan target is not found until visible',async()=>{
  for(const role of ['Other','Group']){
    const f=nestedFixture(w=>outerList(w,role==='Group'?'patterns=["Scroll", "Selection"] bounds=[50,350,800,120]':undefined,role));
    const {found,win}=await f.run();assert.deepEqual(found,{status:'found',elementId:'42/1/13',steps:1});
    assert.equal(f.stats().wheels,1);assert.equal(f.stats().clicks,0);
    assert.ok(f.stats().options.every(o=>!Object.hasOwn(o,'includeMenus'))); // ordinary read unchanged
    await win.click(found.elementId);assert.equal(f.stats().clicks,1);
  }
});
await test('overscan stays outside nested Scroll viewport: no second scroll or returned target ID',async()=>{
  const f=nestedFixture(()=>outerList(0));
  assert.deepEqual((await f.run()).found,{status:'no_progress',steps:1});
  assert.equal(f.stats().wheels,1);assert.equal(f.stats().clicks,0);
});
await test('generic layout bounds and ScrollItem/name data are not viewport evidence',async()=>{
  for(const flags of ['bounds=[50,350,800,120]', 'patterns=[ScrollItem, Selection] bounds=[50,350,800,120]', 'helpText="patterns=[Scroll]" bounds=[50,350,800,120]']){
    const f=nestedFixture(()=>outerList(0,flags));
    assert.deepEqual((await f.run()).found,{status:'found',elementId:'42/1/14',steps:0});
    assert.equal(f.stats().wheels,0);
  }
});
await test('explicit ancestor ScrollPattern with missing geometry cannot yield a click-ready target',async()=>{
  const f=nestedFixture(()=>outerList(0,'patterns=[Scroll]'));
  assert.deepEqual((await f.run()).found,{status:'target_geometry_unavailable',steps:0});
  assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
});
await test('an independent nested collection does not lend its item to the outer list',async()=>{
  const f=nestedFixture(()=>[
    node(0,1,'Window','Fixture','bounds=[0,0,1000,1000]'),
    node(1,2,'List','Orders','patterns=[Scroll] bounds=[50,350,800,500]'),
    node(2,3,'ListItem','a','bounds=[50,360,780,40]'),
    node(2,4,'Other','Independent comments','patterns=[Scroll] bounds=[50,410,780,160]'),
    node(3,5,'List','Comments','bounds=[50,410,780,160]'),
    node(4,7,'ListItem','target','bounds=[50,426,780,40]'),
    node(2,6,'ListItem','b','bounds=[50,580,780,40]'),
  ]);
  assert.deepEqual((await f.run()).found,{status:'no_progress',steps:1});
  assert.equal(f.stats().wheels,1);assert.equal(f.stats().clicks,0);
});
await test('an anonymous descendant ScrollPresenter preserves valid existing item ownership and clips its overscan',async()=>{
  const underPresenter=(w,flags='patterns=[Scroll] bounds=[50,350,800,120]')=>[
    node(0,1,'Window','Fixture','bounds=[0,0,1000,1000]'),
    node(1,2,'List','Orders','patterns=[Selection] bounds=[50,350,800,80000]'),
    node(2,3,'Other','Only scroll presenter',flags),
    node(3,12,'ListItem',w?'b':'a','bounds=[50,366,780,40]'),
    node(3,13,'ListItem',w?'target':'b','bounds=[50,426,780,40]'),
    node(3,14,'ListItem',w?'c':'target','bounds=[50,720,780,40]')
  ];
  const visible=nestedFixture(()=>underPresenter(1));
  assert.deepEqual((await visible.run()).found,{status:'found',elementId:'42/1/13',steps:0});
  assert.equal(visible.stats().wheels,0);assert.equal(visible.stats().clicks,0);
  const overscan=nestedFixture(w=>underPresenter(w));
  assert.deepEqual((await overscan.run()).found,{status:'found',elementId:'42/1/13',steps:1});
  assert.equal(overscan.stats().wheels,1);assert.equal(overscan.stats().clicks,0);
  const unknown=nestedFixture(()=>underPresenter(1,'patterns=[Scroll]'));
  assert.deepEqual((await unknown.run()).found,{status:'target_geometry_unavailable',steps:0});
  assert.equal(unknown.stats().wheels,0);
});
await test('same visible item name in different scroll presenters is ambiguous; no arbitrary owner inference',async()=>{
  const f=nestedFixture(()=>[
    node(0,1,'Window','Fixture','bounds=[0,0,1000,1000]'),
    node(1,2,'List','Orders','bounds=[50,350,800,500]'),
    node(2,3,'ListItem','target','bounds=[50,360,780,40]'),
    node(2,4,'Other','Only scroll presenter','patterns=[Scroll] bounds=[50,410,780,160]'),
    node(3,5,'ListItem','target','bounds=[50,426,780,40]'),
    node(2,6,'ListItem','b','bounds=[50,580,780,40]'),
  ]);
  assert.deepEqual((await f.run()).found,{status:'ambiguous_item',steps:0});
  assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
});
await test('mixed visible Scroll presenters cannot prove a larger wheel; default -1 and autoDown stay integer -1',async()=>{
  const render=w=>[
    node(0,1,'Window','Fixture','bounds=[0,0,1000,1000]'),
    node(1,2,'List','Orders','bounds=[50,200,800,600]'),
    ...Array.from({length:8},(_,i)=>[
      ...(i===0?[node(2,3,'Other','Presenter A','patterns=[Scroll] bounds=[50,200,800,240]')]:i===4?[node(2,4,'Other','Presenter B','patterns=[Scroll] bounds=[50,440,800,240]')]:[]),
      node(3,12+i,'ListItem','row '+(w+i),'bounds=[50,'+(200+60*i)+',780,60]')
    ]).flat(),
  ];
  for(const arg of [{},{deltaLinesY:'autoDown'}]){
    const f=nestedFixture(render);const result=(await f.run({...arg,maxSteps:3})).found;
    assert.equal(result.status,'limit');assert.deepEqual(f.stats().deltas,[-1,-1,-1]);assert.equal(f.stats().clicks,0);
  }
});
await test('actual selected WindowInfo bounds supplement a root without bounds, never another window',async()=>{
  const windows=[windowInfo('31',[0,0,1000,470]),windowInfo('99',[9000,9000,1,1])];
  const f=nestedFixture(w=>outerList(w,'bounds=[50,350,800,80000]','Other',''),windows);
  assert.deepEqual((await f.run()).found,{status:'found',elementId:'42/1/13',steps:1,screenPoint:{x:440,y:446,windowBounds:{x:0,y:0,width:1000,height:470}}});
  assert.equal(f.stats().wheels,1);assert.equal(f.stats().clicks,0);
  const g=nestedFixture(()=>outerList(0,'bounds=[50,350,800,120]','Other',''),[windowInfo('99',[0,0,1,1])]);
  assert.deepEqual((await g.run()).found,{status:'found',elementId:'42/1/14',steps:0}); // foreign window is not proof
  assert.equal(g.stats().wheels,0);
});
await test('nested viewport geometry changing while target settles is sampled again before returning the current ID',async()=>{
  const f=nestedFixture((_w,r)=>[
    node(0,1,'Window','Fixture','bounds=[0,0,1000,1000]'),
    node(1,2,'Other','Viewport','patterns=[Scroll] bounds=[50,350,800,'+(r===1?150:100)+']'),
    node(2,3,'List','Orders','bounds=[50,350,800,80000]'),
    node(3,12,'ListItem','target','bounds=[50,430,780,40]'), // outside new visible center
  ]);
  assert.deepEqual((await f.run()).found,{status:'target_partially_visible',steps:0});
  assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
});
const menuRows=(p,withChain=false)=>{
  const lines=[node(0,1,'Window','Fixture','bounds=[0,0,1000,1000]')];
  if(withChain)lines.push(node(1,2,'MenuBar','Primary menus','bounds=[0,20,1000,50]'));
  const d=withChain?2:1;
  lines.push(node(d,3,'Menu','Orders','bounds=[50,350,800,400]'));
  if(p.includeMenus)lines.push(node(d+1,12,'MenuItem','target','patterns=[Invoke] bounds=[60,390,200,50]'));
  else lines.push('  '.repeat(d+1)+'[menu contents omitted; includeMenus:true]');
  return lines;
};
await test('explicit Menu or MenuItem search requests the native traversal option; no automatic opening or scrolling',async()=>{
  for (const withChain of [false,true]){
    const f=nestedFixture((_w,_r,p)=>menuRows(p,withChain));
    const leaf={role:'Menu',name:'Orders'},container=withChain?[{role:'MenuBar',name:'Primary menus'},leaf]:leaf;
    assert.deepEqual((await f.run({container,role:'MenuItem'})).found,{status:'found',elementId:'42/1/12',steps:0});
    assert.ok(f.stats().options.every(o=>o.includeMenus===true));
    assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
  }
});
await test('includeMenus does not turn incomplete or unresolved menu trees into a successful locate',async()=>{
  const container={role:'Menu',name:'Orders'},opts={container,role:'MenuItem'};
  for(const kind of ['truncated','hasUnreadableElements']){
    const f=nestedFixture((_w,_r,p)=>({tree:menuRows(p).join('\n'),[kind]:true}));
    assert.deepEqual((await f.run(opts)).found,{status:'incomplete_tree',steps:0});
    assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
  }
  const f=nestedFixture(()=>menuRows({includeMenus:false}));
  assert.deepEqual((await f.run(opts)).found,{status:'no_visible_items',steps:0});
  assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
});


// The existing poll loop must align only the considered stable list target's final
// read to its current 220 ms deadline. Deterministic clock, transient state and
// dispatch/read counts: no GUI, helper, or real-time scheduler involved.
async function withPollClock(run) {
  let elapsed=0;
  const delays=[];
  const originalDateNow=Date.now, originalTimeout=globalThis.setTimeout;
  const ownNow=Object.getOwnPropertyDescriptor(performance,'now');
  Date.now=()=>1700000000000+elapsed;
  Object.defineProperty(performance,'now',{configurable:true,value:()=>elapsed});
  globalThis.setTimeout=(fn,ms,...args)=>{
    assert(Number.isInteger(ms)&&ms>0,'poll delay must be positive whole ms');
    delays.push(ms);elapsed+=ms;queueMicrotask(()=>fn(...args));return 0;
  };
  try { return await run({now:()=>elapsed,delays,advance:ms=>{elapsed+=ms;}}); }
  finally {
    Date.now=originalDateNow;globalThis.setTimeout=originalTimeout;
    if(ownNow) Object.defineProperty(performance,'now',ownNow);else delete performance.now;
  }
}
await test('slow UIA samples count towards the polling interval without skipping the independent stable observation',async()=>{
  await withPollClock(async clock=>{
    const f=fixture({frames:()=>{clock.advance(150);return ['a','target'];}});
    const {found}=await f.run();
    assert.equal(found.status,'found');
    assert.equal(f.stats().reads,3);
    assert.deepEqual(clock.delays,[1]);
    assert.equal(clock.now(),451);
  });
});
await test('stable visible target consumes exactly the original 220ms proof, not a 420ms poll overshoot',async()=>{
  await withPollClock(async clock=>{
    const f=fixture({frames:[['a','target']]});
    const {found}=await f.run();
    assert.equal(found.status,'found');assert.equal(found.elementId,f.stats().lastId);
    assert.deepEqual(clock.delays,[60,120,40]);assert.equal(clock.now(),220);
    assert.equal(f.stats().reads,5);assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
  });
});
await test('stable seen after two overlapping scrolls uses the same proof/read count and returns fresh ID',async()=>{
  await withPollClock(async clock=>{
    const f=fixture({frames:[['a','b','c'],['b','c','d'],['c','d','target']],swap:true});
    const {found}=await f.run();
    assert.equal(found.status,'found');assert.equal(found.elementId,f.stats().lastId);assert.equal(found.steps,2);
    assert.deepEqual(clock.delays,[60,120,40]);assert.equal(clock.now(),220);
    assert.equal(f.stats().reads,7);assert.equal(f.stats().wheels,2);assert.equal(f.stats().clicks,0);
  });
});
await test('geometry changed at 180ms resets the proof: no old-deadline acceptance',async()=>{
  await withPollClock(async clock=>{
    const f=fixture({frames:[['a','target']],geometry:(s,j,r)=>j<0?[57,356,960,541]:[57,356+j*60+(j===1&&r>=4?2:0),937,61]});
    const {found}=await f.run();
    assert.equal(found.status,'found');assert.equal(found.elementId,f.stats().lastId);
    assert.deepEqual(clock.delays,[60,120,220]);assert.equal(clock.now(),400);
    assert.equal(f.stats().reads,5);assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
  });
});
await test('ordinary waitForTree retains its original exponential cadence and timeout',async()=>{
  await withPollClock(async clock=>{
    const f=fixture({frames:[['a','target']]});
    const {win}=await f.run();const before=clock.now();clock.delays.length=0;
    const waited=await win.waitForTree(()=>false,{timeoutMs:500,details:true,showDiff:false});
    assert.equal(waited.matched,false);assert.deepEqual(clock.delays,[60,120,240,80]);
    assert.equal(clock.now()-before,500);assert.equal(f.stats().wheels,0);assert.equal(f.stats().clicks,0);
  });
});

console.log('Virtual-list public-bridge synthetic checks: '+n+'/'+n);
