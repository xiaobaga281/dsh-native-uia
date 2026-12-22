import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parallelInput,bindInputProvider} from '../src/parallel-input.js';

const inputs=[1,2].map(i=>({appHandle:'app'+i,windowId:String(i),elementId:'42/'+i,name:'field'+i,text:'sample'+i}));
export const tree=(elementId,name,value)=>'- ['+elementId+'] Edit valueWritable=true "'+name+'" = '+JSON.stringify(value);
function fixture(mode='ok', hooks={}){
  const active=new Map(), writes=[], closed=[], values=new Map(), signals=new AbortController();
  let peak=0;
  const tool=bindInputProvider({async execute({method,params:p},exec){
    const i=Number(p.windowId), item=inputs[i-1];
    const gate=active.get(exec.parent);
    assert(gate);
    if(method==='getState'){
      const mirrored=mode==='mirrored' || mode==='unverified_mirror';
      const value=values.get(i)??(mirrored?item.name:i===2 && mode==='busy'?'draft':'');
      return {...p,snapshotId:'v'+i,truncated:mode==='truncated'&&i===2,scene:{status:'ready',writable:true,
        ...(mode==='mirrored' && !values.has(i) && {empty:[item.elementId]})},
        tree:tree(item.elementId,item.name,value)};
    }
    assert.equal(method,'setValue');assert.equal(p.snapshotId,'v'+i);
    if(i===2 && mode==='deny') throw new Error('refused');
    if(i===2 && mode==='guard-denied') throw Object.assign(new Error('高风险操作被拒绝'),{code:'USER_DENIED_HIGH_RISK'});
    if(i===2 && mode==='cancel') signals.abort();
    await gate(()=>{
      if(i===1 && mode==='stale') throw Object.assign(new Error('expired'),{code:'SCENE_REOBSERVE'});
    });
    writes.push(i);
    peak=Math.max(peak,writes.length-closed.length);
    await new Promise(resolve=>setTimeout(resolve,10));
    values.set(i,item.text);
    if(i===2 && mode==='partial') throw new Error('uncertain');
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram({token}){closed.push(token);}},async(exec,target,gate)=>{
    active.set(exec.parent,gate);
    return {application:mode==='same'?'shared':target.appHandle,async close(){await hooks.close?.();active.delete(exec.parent);}};
  });
  const deps={store:{multiPointer:true,parallelWindows:true},pointers:{inputSignal:signals.signal},resolve:()=>tool};
  const run=(rows=inputs)=>parallelInput(rows,{agent:{},signal:new AbortController().signal,callId:'test'},deps);
  return {run,writes,active,closed,deps,peak:()=>peak};
}
test('two fresh scenes, group rendezvous and exact readback without echoing content',async()=>{
  const x=fixture(),first=x.run();
  assert.equal((await x.run()).code,'WINDOW_BUSY');
  const r=await first;
  assert(r.ok);assert.equal(x.peak(),2);assert.equal(x.active.size,0);
  assert.equal(new Set(x.closed).size,2);assert.doesNotMatch(JSON.stringify(r),/sample/);
});
for(const mode of ['busy','deny','guard-denied','cancel','same','stale','truncated']) test(mode+' stops the entire pre-dispatch group',async()=>{
  const x=fixture(mode);
  const result=await x.run();
  assert.equal(result.ok,false);assert.deepEqual(x.writes,[]);assert.equal(x.active.size,0);
  if(result.results) assert(result.results.every(lane=>lane.status==='not_dispatched'));
});
test('one guard rejection stops peers before either write',async()=>{
  const x=fixture('guard-denied'),r=await x.run();
  assert.equal(r.ok,false);assert.deepEqual(x.writes,[]);
  assert.equal(r.results.find(l=>l.windowId==='2')?.code,'USER_DENIED_HIGH_RISK');
  assert.equal(r.results.find(l=>l.windowId==='1')?.code,'INPUT_GROUP_STOPPED');
  assert.equal(x.active.size,0);
});
for(const mode of ['mirrored','unverified_mirror']) test(mode+' empty Edit may mirror its label without a special scene adapter',async()=>{
  const x=fixture(mode);
  assert.equal((await x.run()).ok,true);
  assert.deepEqual(x.writes.sort(),[1,2]);
});
test('window reservation survives until all private channels are closed',async()=>{
  const closing=Promise.withResolvers(), release=Promise.withResolvers();
  const x=fixture('ok',{close(){closing.resolve();return release.promise;}});
  const first=x.run();
  await closing.promise;
  try { assert.equal((await x.run()).code,'WINDOW_BUSY'); }
  finally {release.resolve();}
  assert.equal((await first).ok,true);
});
test('partial result stays per window, never repeated',async()=>{
  const x=fixture('partial'),r=await x.run();
  assert.deepEqual(r.results.map(v=>v.status),['verified_value','unknown']);
  assert.equal(r.next,'inspect_without_replay');assert.equal(x.writes.length,2);
});
test('readOnly is rejected before opening any input lane',async()=>{
  const x=fixture();x.deps.store.readOnly=true;
  const r=await x.run();
  assert.equal(r.code,'READ_ONLY_MODE');assert.deepEqual(x.writes,[]);assert.equal(x.active.size,0);
});
test('strict arguments, switches and provider binding',async()=>{
  const x=fixture();
  for(const bad of [[inputs[0],inputs[0]],
    [inputs[0],{...inputs[1],send:true}],inputs.slice(1)])
     assert.equal((await x.run(bad)).code,'INVALID_ARGUMENT');
  x.deps.store.parallelWindows=false;
  assert.equal((await x.run()).code,'PARALLEL_WINDOWS_DISABLED');
  x.deps.store.parallelWindows=true;
  x.deps.resolve=()=>null;
  assert.equal((await x.run()).code,'WINDOW_PROVIDER_UNSUPPORTED');
});
test('a preparation rejection releases sibling lanes waiting at the rendezvous',{timeout:2000},async()=>{
  let dispatched=0;
  const tool=bindInputProvider({
    async execute(){dispatched++;throw new Error('must not dispatch');},
  },{finishProgram(){}},async(exec,target,gate)=>{
    if(target.windowId==='2') throw Object.assign(new Error('window gone'),{code:'WINDOW_CHANGED'});
    await gate(()=>{});
    return {application:target.appHandle,close(){}};
  });
  let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('parallelInput hung after sibling prepare failed')),500);});
  try{
    const result=await Promise.race([
      parallelInput(inputs,{agent:{},signal:new AbortController().signal,callId:'prepare-failure'},
        {store:{multiPointer:true,parallelWindows:true},pointers:{inputSignal:new AbortController().signal},resolve:()=>tool}),
      timeout,
    ]);
    assert.equal(result.code,'INPUT_NOT_READY');
    assert.equal(result.unready.find(x=>x.windowId==='2')?.code,'WINDOW_CHANGED');
    assert.equal(dispatched,0);
  } finally { clearTimeout(timer); }
});
