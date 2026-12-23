import assert from 'node:assert/strict';
import { connectCua } from '../kernel/cua/lib/bridge.js';

// Real public bridge, synthetic native responses; this is not desktop evidence.
const base={container:{role:'List',name:'Orders'},role:'ListItem',name:'target',x:180,y:260,maxSteps:8};
function fixture({frames, receipt, tick, revokeAt, swap, duplicates, changedOwner, changeIds=true, partialAt, unreadableAt, parentHidden, raceAt, geometry=(s,j)=>j<0?[57,356,960,541]:[57,356+j*60,937,61], windowBox, readError, writeError, generationAt, idPerRead}) {
  let reads=0, wheels=0, snapshot='', lastId='', clicks=0, activeWin; const routes=[];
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
      const f=frames[Math.min(wheels,frames.length-1)];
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
      assert.equal(p.snapshotId,snapshot);assert.deepEqual([p.x,p.y,p.deltaLinesX,p.relative],[180,260,0,true]);
      assert.equal(Object.hasOwn(p,'useSystemInput'),false);
      ++wheels;
      if(writeError) throw writeError;
      if(wheels===revokeAt)throw Object.assign(new Error('official route revoked'),{code:'APP_ACCESS_REQUIRED'});
      return {...{dispatched:true,effectStatus:'dispatched_unverified'},...receipt};
    }
    if(method==='click'){assert.equal(p.elementId,lastId);assert.equal(p.snapshotId,snapshot);++clicks;return {dispatched:true};}
    throw new Error('unexpected '+method);
  });
  return {stats:()=>({wheels,reads,clicks,lastId,routes}), async run(o={},binding){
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
  const {found,win}=await f.run();assert.deepEqual(found,{status:'found',elementId:f.stats().lastId,steps:2});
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
  const g=fixture({frames:[['a']]});for(const invalid of [{maxSteps:129},{x:1000},{relative:false},{deltaLinesY:0},{container:[]}]){
    await assert.rejects(g.run(invalid),TypeError);
  }
  assert.equal(g.stats().wheels,0);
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
  assert.deepEqual(found,{status:'found',elementId:'42/3059/13',steps:1});
  assert.equal(f.stats().clicks,0);await win.click(found.elementId);assert.equal(f.stats().clicks,1);
});
await test('an ever-changing ID/target position or unavailable geometry never yields a click-ready ID',async()=>{
  const f=fixture({frames:[['target']],idPerRead:true});
  assert.deepEqual((await f.run()).found,{status:'target_unsettled',steps:0});assert.equal(f.stats().clicks,0);
  const g=fixture({frames:[['target']],geometry:false});
  assert.deepEqual((await g.run()).found,{status:'target_geometry_unavailable',steps:0});
});
console.log('Virtual-list public-bridge synthetic checks: '+n+'/'+n);
