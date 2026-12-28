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
      const mirrored=i===2 && (mode==='mirrored' || mode==='unverified_mirror');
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
for(const mode of ['busy','deny','guard-denied','cancel','stale','truncated']) test(mode+' stops the entire pre-dispatch group',async()=>{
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
for(const mode of ['mirrored','unverified_mirror']) test(mode+' label-valued Edit blocks the entire batch unless explicitly replaced',async()=>{
  const x=fixture(mode);
  const blocked=await x.run();
  assert.equal(blocked.code,'INPUT_NOT_READY');
  assert.equal(blocked.posted,false);
  assert.deepEqual(x.writes,[]);
  assert.equal((await x.run([inputs[0],{...inputs[1],replace:true}])).ok,true);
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

// Model the actual provider shape: one official access queue and mutable latest snapshot per
// canonical application, with separate window bindings; only synthetic in-memory controls.
function sameAppFixture(groups,mode='ok'){
  const rows=groups.map((app,i)=>({appHandle:'caller-'+i,windowId:String(i+1),elementId:'42/88',name:'Draft',text:'write-'+i}));
  const values=rows.map(()=>''),active=new Map(),locks=new Map(),snap=new Map(),counts=rows.map(()=>0);
  const writes=[],begun=[],closed=[],tape=[],storedRows=rows.map(x=>({...x})),validBindings=rows.map(()=>true);
  const posting=new Map(); let peakGroups=0,serial=0;
  const activeSignal=new AbortController();
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function withApp(id,task){
    const head=locks.get(id)??Promise.resolve(),release=Promise.withResolvers();
    locks.set(id,release.promise);await head;
    try{return await task();}finally{release.resolve();if(locks.get(id)===release.promise)locks.delete(id);}
  }
  const failure=code=>Object.assign(new Error(code),{code});
  const tool=bindInputProvider({async execute({method,params:p},exec){
    const i=rows.findIndex(x=>x.windowId===p.windowId),id=groups[i],lane=active.get(exec.parent);
    assert.ok(lane && lane.i===i);assert.equal(p.appHandle,rows[i].appHandle);
    return withApp(id,async()=>{
      if(!validBindings[i])throw failure('APP_ACCESS_REVOKED');
      if(method==='getState'){
        const n=++counts[i],target=storedRows[i],v=values[i];
        let label=target.name,runtimeId=target.elementId,role='Edit',windowId=p.windowId,value=v;
        if(i===1 && mode==='bad-prepare')role='ComboBox';
        if(i===1 && n>=2 && mode==='role')role='Document';
        if(i===1 && n>=2 && mode==='name')label+=' changed';
        if(i===1 && n>=2 && mode==='id')runtimeId+='/2';
        if(i===1 && n>=2 && mode==='window')windowId='999';
        if(i===1 && n>=2 && mode==='edit')value='user changed';
        if(mode==='wrong-readback' && i===0 && writes.includes(0))windowId='999';
        if(mode==='revoked-during-prepare' && i===1 && n===1)validBindings[i]=false;
        // Fail the last pre-write snapshot of the head (after sibling qualification).
        if(mode==='stale-first' && i===0 && counts[1]>0 && !writes.length)throw failure('STALE_SNAPSHOT');
        const sid='snap-'+(++serial);tape.push('r'+i);snap.set(id,sid);
        return {appHandle:p.appHandle,windowId,snapshotId:sid,truncated:false,
          scene:{status:'ready'},tree:'- ['+runtimeId+'] '+role+' valueWritable=true '+JSON.stringify(label)+' = '+JSON.stringify(value)};
      }
      assert.equal(method,'setValue');begun.push(i);
      if(i===1 && mode==='late-guard-denied')throw failure('USER_DENIED_HIGH_RISK');
      if(i===groups.length-1 && mode==='head-denied')throw failure('USER_DENIED_HIGH_RISK');
      await lane.gate(()=>{if(!validBindings[i])throw failure('APP_ACCESS_REVOKED');});
      if(!validBindings[i])throw failure('APP_ACCESS_REVOKED');
      if(p.snapshotId!==snap.get(id))throw failure('STALE_SNAPSHOT');
      if(i===0 && mode==='never-sent')return {dispatched:false,effectStatus:'not_dispatched'};
      if(posting.has(id))throw Error('same application dispatches overlapped');
      posting.set(id,i);peakGroups=Math.max(peakGroups,posting.size);writes.push(i);tape.push('w'+i);
      try{
        await wait(4);
        values[i]=p.value; // even an ambiguous native terminal failure may already have written!
        if(i===0 && mode==='uncertain')throw failure('NATIVE_OUTCOME_UNKNOWN');
        if(i===0 && mode==='revoked-after-write')validBindings[1]=false;
        return {dispatched:true,effectStatus:mode==='wrong-readback'?'verified_effect':'dispatched_unverified'};
      }finally{posting.delete(id);}
    });
  }},{finishProgram(){}},async(exec,target,gate)=>{
    const i=rows.findIndex(x=>x.windowId===target.windowId);active.set(exec.parent,{i,gate});
    return {application:groups[i],current:()=>validBindings[i],async close(){active.delete(exec.parent);closed.push(i);}};
  });
  return {run(override=rows){return parallelInput(override,{agent:{},signal:activeSignal.signal,callId:'scoped-drafts'},
    {store:{multiPointer:true,parallelWindows:true},pointers:{inputSignal:activeSignal.signal},resolve:()=>tool});},
    rows,values,counts,writes,begun,closed,tape,active,peak:()=>peakGroups};
}

for(const n of [2,3,4])test(n+' same-app windows reread and verify each unique HWND under the real-shaped app lock',{timeout:1800},async()=>{
  const f=sameAppFixture(Array(n).fill('canonical-a'));
  const res=await f.run();
  assert.equal(res.ok,true,JSON.stringify(res));
  assert.deepEqual(f.writes,Array.from({length:n},(_,i)=>i));assert.equal(f.peak(),1);
  assert.deepEqual(f.values,f.rows.map(x=>x.text));
  assert.deepEqual(res.results.map(x=>[x.windowId,x.status]),f.rows.map(x=>[x.windowId,'verified_value']));
  assert.deepEqual(f.counts,[2,...Array(n-1).fill(3)],'head qualifies last; every successor refreshes after the preceding write');
  assert.equal(f.tape[n-1],'r0');
  assert.equal(f.tape[n],'w0');
  for(let i=0;i<n;i++)assert.ok(f.tape.join(' ').includes('r'+i+' w'+i+' r'+i),'whole window verified before moving on');
  assert.equal(f.closed.length,n);assert.equal(f.active.size,0);
});
test('mixed groups overlap native writes across apps only; preserve caller result order and unique HWNDs',{timeout:1800},async()=>{
  const f=sameAppFixture(['app-a','app-b','app-a','app-b']);
  const r=await f.run();assert.equal(r.ok,true,JSON.stringify(r));assert.equal(f.peak(),2);
  assert.deepEqual(f.counts,[2,2,3,3]);
  assert.ok(f.writes.indexOf(0)<f.writes.indexOf(2));assert.ok(f.writes.indexOf(1)<f.writes.indexOf(3));
  assert.deepEqual(r.results.map(x=>x.windowId),['1','2','3','4']);
  const dup=sameAppFixture(['app-a','app-b']);assert.equal((await dup.run([dup.rows[0],dup.rows[0]])).code,'INVALID_ARGUMENT');
  assert.equal(dup.closed.length,0);
});
for(const mode of ['bad-prepare','revoked-during-prepare','stale-first','head-denied'])
test('mixed group initial refusal: '+mode+' sends nothing',{timeout:1800},async()=>{
  const f=sameAppFixture(['a','a','b'],mode),r=await f.run();
  assert.equal(r.ok,false);assert.deepEqual(f.writes,[]);
  assert.equal(f.active.size,0);assert.equal(f.closed.length,3);
  if(r.results)assert.ok(r.results.every(x=>x.status==='not_dispatched'),JSON.stringify(r));
});
for(const [mode,code] of [['role','TARGET_MISMATCH'],['name','TARGET_MISMATCH'],['id','TARGET_MISMATCH'],
  ['window','TARGET_MISMATCH'],['edit','TARGET_MISMATCH'],['revoked-after-write','APP_ACCESS_REVOKED'],['late-guard-denied','USER_DENIED_HIGH_RISK']])
test('after first window, exact target or current authorization/approval changed: '+mode,{timeout:1800},async()=>{
  const f=sameAppFixture(['a','a','a','b'],mode);f.rows[1].replace=true;
  const r=await f.run();assert.deepEqual(r.results.map(x=>x.status),['verified_value','not_dispatched','not_dispatched','verified_value']);
  assert.equal(r.results[1].code,code);assert.equal(r.results[2].code,'INPUT_GROUP_STOPPED');
  assert.deepEqual(f.writes.sort(),[0,3]);assert.ok(!f.begun.includes(2));assert.equal(f.closed.length,4);
});
for(const [mode,first] of [['uncertain','unknown'],['wrong-readback','inspect_without_replay'],['never-sent','not_dispatched']])
test('unverified earlier write stops its own application without replay or rollback: '+mode,{timeout:2400},async()=>{
  const f=sameAppFixture(['app-a','app-a','app-b'],mode),r=await f.run();
  assert.deepEqual(r.results.map(x=>x.status),[first,'not_dispatched','verified_value']);
  assert.equal(r.next,'inspect_without_replay');assert.equal(f.writes.filter(i=>i===0).length,mode==='never-sent'?0:1);
  assert.ok(!f.begun.includes(1));assert.equal(f.closed.length,3);
});
test('stress: 15 mixed batches finish, retain ordering and release all bindings without deadlock',{timeout:3500},async()=>{
  for(let i=0;i<15;i++){const f=sameAppFixture(['a','a','b']),r=await f.run();
    assert.equal(r.ok,true);assert.equal(f.peak(),2);assert.equal(f.active.size,0);assert.equal(f.closed.length,3);}
});
