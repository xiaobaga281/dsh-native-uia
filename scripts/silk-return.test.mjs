import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {join} from 'node:path';
const root=process.argv[2]??fileURLToPath(new URL('..',import.meta.url));
const relayRoot=process.argv[3]??root;
const {ActivityWindow}=await import(pathToFileURL(join(root,'src/activity-window.js')));
const {BorderRelay}=await import(pathToFileURL(join(relayRoot,'src/pointers/border-relay.js')));
const tick=()=>new Promise(r=>setImmediate(r)),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const win=(window,owners,visible=true,phase='running',deferRevision=null)=>({
  window:String(window),pid:1234,owners,phase,visible,deferRevision,
  rect:{x:370,y:454,width:160,height:32},anchor:{x:450,y:470},bounds:{x:100,y:100,width:700,height:400}
});
const fixtures=[];
function fixture({motion=true,rejectIngress=false}={}){
  const b=new EventEmitter(),wire=[],calls=[],children=[],grants=new Map();
  let handlesChanged,target=111,build=1;
  const store={winAnimOn:motion,pillOn:true,styleId:'orb'};
  const ctx={on(n,f){b.on(n,f);return()=>b.off(n,f)},get(n){return n==='cuaAccess'?{policy:{
    activeApplications:()=>[...grants].map(([id,apps])=>[{id},apps]),
    onHandlesChanged(cb){handlesChanged=cb;return()=>{}}
  }}:null}};
  const spawn=()=>{
    const p=new EventEmitter();p.stdout=new PassThrough();p.stderr=new PassThrough();
    p.stdin=new Writable({write(ch,e,cb){wire.push(JSON.parse(String(ch)));cb()},final(cb){cb();queueMicrotask(()=>p.emit('close',0))}});
    p.kill=()=>p.emit('close',0);children.push(p);return p;
  };
  const indicator={epoch:7,running:true,call(cmd,args){
    calls.push({cmd,args});
    if(cmd==='silk'){
      if(args.state==='engaged'&&args.forcedStatic)return Promise.resolve({accepted:false,phase:'held'});
      return Promise.resolve({accepted:!rejectIngress||args.state==='returned'});
    }
    return Promise.resolve({ok:true,layoutBuilds:build});
  }};
  const activity=new ActivityWindow({indicator,resolveTargetHwnd:()=>target,resolveReducedMotion:()=>!store.winAnimOn,
    resolvePill:()=>store.pillOn,onSilkLanded:w=>relay.showHint(w),onSilkReturnStarted:w=>relay.hideReturn?.(w)});
  const relay=new BorderRelay({ctx,store,exePath:'fixture-no-launch',privateProtocol:true,spawn,onPresence:e=>activity.receivePresence(e),canFly:()=>activity.canFly()}).attach();
  // Same event names/shape and ordering as actual index/host; the visual-only test does not
  // start or wait on real input, native permission prompts, or a daily application.
  b.on('cua/operation-submit',()=>activity.claim());
  let hold=5000;b.on('session/event',(_session,e)=>{if(e.type==='turn/end')void activity.settle({holdMs:hold})});
  const commands=method=>wire.filter(w=>w.method===method);
  const silk=()=>calls.filter(c=>c.cmd==='silk'&&c.args.state!=='landed-visible').map(c=>c.args);
  const confirmations=()=>calls.filter(c=>c.cmd==='silk'&&c.args.state==='landed-visible').map(c=>c.args);
  const last=()=>silk().at(-1);
  const snapshot=(windows,extra={})=>children.at(-1).stdout.write(JSON.stringify({event:'presence',revision:wire.at(-1).id,windows,...extra})+'\n');
  const begin=async(owner='a',hwnd=111)=>{
    target=hwnd;grants.set(owner,new Map([['app'+owner,'']]));
    b.emit('cua/operation-submit',{sessionId:owner,method:'click',target:{appId:'app'+owner,windowId:String(hwnd)},finished:Promise.resolve({})});
    await tick();
  };
  const end=async(owner='a',kind='completed',holdMs=5000)=>{
    hold=holdMs;b.emit('session/event',{id:owner},{type:'turn/end',data:{reason:{kind}}});
    await tick();
  };
  const returnSnapshot=async(w,windows=[])=>{
    const rev=commands('clear').at(-1)?.id??wire.at(-1).id;
    snapshot(windows,{returned:w,returnRevision:rev});await tick();return rev;
  };
  const event=(phase,w=last(),epoch=w?.epoch,worker=indicator.epoch)=>
    activity.onSilkEvent({phase,epoch,owner:w?.owner,targetHwnd:w?.targetHwnd},worker);
  const f={relay,activity,calls,wire,last,silk,confirmations,commands,snapshot,begin,end,returnSnapshot,event,
    target:n=>target=n,rebuild:()=>{build++},revoke:o=>{grants.delete(o);handlesChanged?.()},store,indicator};
  fixtures.push(f);return f;
}
const cases=[
 ['already-visible native shell adopts held; last completed turn returns',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a']);f.snapshot([w]);await tick();
   assert.equal(f.last().forcedStatic,true);assert.equal(f.last().reducedMotion,false);
   await f.end();assert.equal(f.commands('clear').at(-1).returnVisual,true);const rev=await f.returnSnapshot(w);
   assert.equal(f.last().state,'returned');assert.equal(f.last().returnRevision,rev);assert.equal(f.activity.active,false);
   assert(f.calls.some(c=>c.cmd==='phase'&&c.args.phase==='stopped'));
   f.event('return-started',f.last(),f.last().epoch-1);assert.equal(f.commands('hide-return').length,0);
   f.event('return-started');assert.deepEqual(f.commands('hide-return').at(-1),{id:f.commands('hide-return').at(-1).id,method:'hide-return',owner:'1234:111',window:'111',pid:1234,returnRevision:rev});
 }],
 ['completed ingress and return use actual physical owner without another ingress',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();assert.equal(f.last().forcedStatic,false);
   const previous=f.last();f.event('landed');await tick();
   const visible={...w,visible:true,deferRevision:null};f.snapshot([visible]);await tick();
   assert.equal(f.last().epoch,previous.epoch,'normal landing must not repeat');
   assert.deepEqual(f.confirmations(),[{state:'landed-visible',epoch:previous.epoch,owner:previous.owner,
     targetHwnd:previous.targetHwnd,target:previous.target,bounds:previous.bounds}]);
   f.snapshot([visible]);await tick();f.event('landed',previous);assert.equal(f.confirmations().length,1);
   await f.end();await f.returnSnapshot(visible);assert.equal(f.last().state,'returned');
 }],
 ['endpoint acknowledgment rejects pending deferral and requires real visible exact geometry',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();const previous=f.last();f.event('landed',previous);await tick();
   f.snapshot([{...w,visible:true}]);await tick();assert.equal(f.confirmations().length,0);
   f.snapshot([{...w,deferRevision:null,visible:true}]);await tick();assert.equal(f.confirmations().length,1);
 }],
 ['endpoint acknowledgment rejects moved geometry and a changed native owner',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();const previous=f.last();f.event('landed',previous);await tick();
   f.snapshot([{...w,visible:true,deferRevision:null,owners:['different']}]);await tick();assert.equal(f.confirmations().length,0);
   f.snapshot([{...w,visible:true,deferRevision:null,bounds:{...w.bounds,x:w.bounds.x+1}}]);await tick();
   assert.equal(f.confirmations().length,0);
   f.event('landed',previous);assert.equal(f.confirmations().length,0);
 }],
 ['early native visibility or cancelled/stale frame never acknowledges a material endpoint',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();const previous=f.last();
   f.event('landed',previous,previous.epoch-1);f.event('landed',previous,previous.epoch,f.indicator.epoch-1);
   f.event('cancelled',previous);await tick();
   f.snapshot([{...w,visible:true,deferRevision:null}]);await tick();assert.equal(f.confirmations().length,0);
   f.event('landed',previous);assert.equal(f.confirmations().length,0);
 }],
 ['short completed before the endpoint never acknowledges or resurrects the deferred shell',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();const previous=f.last();
   await f.end('a','completed',0);await sleep(30);f.snapshot([]);await tick();
   f.event('landed',previous);assert.equal(f.confirmations().length,0);assert.equal(f.activity.active,false);
 }],
 ['exact normal clear of the current unseen flight allows bounded local soft retirement only',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();const previous=f.last();
   await f.end();f.snapshot([]);await tick();
   const retired=f.last();assert.equal(retired.state,'short-completed');assert.equal(retired.fromEpoch,previous.epoch);
   assert.equal(retired.owner,previous.owner);assert(retired.shortDeadline>Date.now());
   assert.equal(f.confirmations().length,0);assert.equal(f.commands('hide-return').length,0);
   f.snapshot([]);await tick();assert.equal(f.last().epoch,retired.epoch,'empty refresh must not restart short retirement');
   await f.begin('b',222);assert.equal(f.last().state,'idle','new operation immediately cancels retired visual');
   f.snapshot([win(222,['b'])]);await tick();assert.equal(f.last().owner,'1234:222');
 }],
 ['aborted, expired and already-landed clears do not create a short-completed visual',async()=>{
   for(const mode of ['aborted','expired','landed']){
    const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
    f.snapshot([w]);await tick();const previous=f.last();
    if(mode==='landed')f.event('landed',previous);
    await f.end('a',mode==='aborted'?'aborted':'completed');
    if(mode==='expired')await sleep(330);
    f.snapshot([]);await tick();assert(!f.silk().some(v=>v.state==='short-completed'),mode);
   }
 }],
 ['a native clear with another actual holder or a superseding configure is not short completion',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();await f.begin('b',222);await f.end('a');
   const b=win(222,['b']);f.snapshot([b]);await tick();assert(!f.silk().some(v=>v.state==='short-completed'));
   await f.end('b');f.snapshot([]);await tick();assert(!f.silk().some(v=>v.state==='short-completed'));
   const g=fixture();await g.begin();const q=win(111,['a'],false,'running',g.commands('settle')[0].id);
   g.snapshot([q]);await tick();await g.end();const clearRevision=g.commands('clear').at(-1).id;
   g.relay.configure();g.snapshot([]);await tick();assert(!g.silk().some(v=>v.state==='short-completed'));
   g.snapshot([],{revision:clearRevision});await tick();assert(!g.silk().some(v=>v.state==='short-completed'));
 }],
 ['failed ingress then actual visible fallback still adopts and returns',async()=>{
   const f=fixture({rejectIngress:true});await f.begin();
   const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();assert(f.commands('show-hint').length>0);
   const visible={...w,visible:true,deferRevision:null};f.snapshot([visible]);await tick();
   assert.equal(f.last().forcedStatic,true);assert.equal(f.last().reducedMotion,false);
   await f.end();await f.returnSnapshot(visible);assert.equal(f.last().state,'returned');
 }],
 ['end-before-native-clear receipt accepts only bounded actual last shell',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a']);f.snapshot([w]);await tick();
   await f.end('a','completed',0);await sleep(30);assert.equal(f.activity.active,false);
   await f.returnSnapshot(w);assert.equal(f.last().state,'returned');assert.equal(f.activity.active,false);
 }],
 ['two owners: no global return while other owns actual window',async()=>{
   const f=fixture();await f.begin();const a=win(111,['a']);f.snapshot([a]);await tick();
   await f.begin('b',222);const b=win(222,['b']);f.snapshot([a,b]);await tick();
   await f.end('a');await f.returnSnapshot(a,[b]);assert.equal(f.last().state,'engaged');assert.equal(f.last().targetHwnd,222);
   // Host reopens current global activity in this synthetic event after the other owner's hold.
   f.activity.claim();await f.end('b');await f.returnSnapshot(b);assert.equal(f.last().state,'returned');assert.equal(f.last().owner,'1234:222');
 }],
 ['paused visible native shell adopts instead of full upper capsule',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();const incoming=f.last();
   const paused={...w,visible:true,deferRevision:null,phase:'paused'};f.snapshot([paused]);await tick();
   assert(f.last().epoch>incoming.epoch);assert.equal(f.last().forcedStatic,true);assert.equal(f.last().reducedMotion,false);
   await f.end();await f.returnSnapshot(paused);assert.equal(f.last().state,'returned');
 }],
 ['explicit user/host reduced motion adopts statically, no animated return',async()=>{
   const f=fixture({motion:false});await f.begin();const w=win(111,['a']);f.snapshot([w]);await tick();
   assert.equal(f.last().forcedStatic,true);assert.equal(f.last().reducedMotion,true);
   await f.end();assert.equal(f.commands('clear').at(-1).returnVisual,undefined);await f.returnSnapshot(w);assert.notEqual(f.last().state,'returned');
 }],
 ['hidden never-visible short task and aborted stop cannot fake return',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a'],false,'running',f.commands('settle')[0].id);
   f.snapshot([w]);await tick();await f.end('a','aborted');assert.equal(f.commands('clear').at(-1).returnVisual,undefined);
   await f.returnSnapshot({...w,visible:true});assert.notEqual(f.last().state,'returned');
 }],
 ['layout rebuild re-adopts already-visible shell',async()=>{
   const f=fixture();await f.begin();f.snapshot([win(111,['a'])]);await tick();const old=f.last().epoch;
   f.rebuild();await f.activity.refresh();await tick();assert(f.last().epoch>old);assert.equal(f.last().forcedStatic,true);
 }],
 ['expired native handoff and new owner never replay a stale shell',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a']);f.snapshot([w]);await tick();
   await f.end();await sleep(330);await f.returnSnapshot(w);assert.notEqual(f.last().state,'returned');
   await f.begin('b',222);const b=win(222,['b']);f.snapshot([b]);await tick();
   assert.equal(f.last().state,'engaged');assert.equal(f.last().owner,'1234:222');
   // Superseded A normal clear cannot return in B's new lifecycle.
   const oldRevision=f.commands('clear').at(-1).id;
   f.snapshot([b],{returned:w,returnRevision:oldRevision});await tick();
   assert.equal(f.last().owner,'1234:222');assert.notEqual(f.last().state,'returned');
 }],
 ['emergency reset rejects late normal token',async()=>{
   const f=fixture();await f.begin();const w=win(111,['a']);f.snapshot([w]);await tick();
   await f.end();f.relay.reset();await f.activity.end({emergency:true});await f.returnSnapshot(w);assert.notEqual(f.last().state,'returned');
 }],
 ['active standby keeps detached whale between windows and fades next window without re-flying silk',async()=>{
   const f=fixture();await f.begin('a',111);assert(f.commands('settle').some(s=>s.deferHintMs===3000));
   const w1=win(111,['a']);f.snapshot([w1]);await tick();assert.equal(f.last().state,'engaged');
   f.snapshot([]);await tick();assert.equal(f.last().state,'standby');
   const n222=f.commands('settle').length;await f.begin('a',222);
   assert(f.commands('settle').slice(n222).every(s=>s.deferHintMs===undefined));
   const w2=win(222,['a']);f.snapshot([w2]);await tick();
   assert.equal(f.last().state,'engaged');assert.equal(f.last().targetHwnd,222);assert.equal(f.last().forcedStatic,true);
   await f.end('a');await f.returnSnapshot(w2);assert.equal(f.last().state,'returned');
   const n333=f.commands('settle').length;await f.begin('a',333);
   assert(f.commands('settle').slice(n333).some(s=>s.deferHintMs===3000));
   const w3=win(333,['a']);f.snapshot([w3]);await tick();
   f.snapshot([]);await tick();assert.equal(f.last().state,'standby');
   await f.end('a','completed',0);await sleep(25);
   assert.equal(f.last().state,'idle');assert.equal(f.activity.canFly(),false);
   const n444=f.commands('settle').length;await f.begin('a',444);
   assert(f.commands('settle').slice(n444).some(s=>s.deferHintMs===3000));
 }]
];
let passed=0,failed=0;
for(const [name,run] of cases){
  try{await run();passed++;console.log('PASS',name)}
  catch(e){failed++;console.error('FAIL',name,String(e.message).replace(/\s+/g,' '))}
  finally{for(const f of fixtures.splice(0)){await f.activity.dispose();await f.relay.dispose()}}
}
console.log(JSON.stringify({passed,failed}));
if(failed)process.exitCode=1;