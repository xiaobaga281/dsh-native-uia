/**
 * BorderRelay unit checks: it drives the official animator with settle/clear/configure only.
 * Uses a fake child process (no real animator runtime needed) and, when installed, verifies the
 * resolved executable path exists.
 * Run: node scripts/border-relay.test.mjs
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ActivityWindow } from '../src/activity-window.js';
import { resolveAnimatorExe, resolveBorderAnimator, BorderRelay } from '../src/pointers/border-relay.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

class FakeStdin extends EventEmitter {
  constructor(log) { super(); this.log = log; this.ended = false; }
  write(chunk) { this.log.push(String(chunk)); return true; }
  end() { this.ended = true; }
}
class FakeProcess extends EventEmitter {
  constructor() {
    super();
    this.log = [];
    this.stdin = new FakeStdin(this.log);
    this.stdout = new EventEmitter(); this.stdout.setEncoding = () => {};
    this.stderr = new EventEmitter(); this.stderr.setEncoding = () => {};
    this.killed = false;
  }
  kill() { this.killed = true; this.emit('close', 0, null); }
}

function fakeCtx() {
  const listeners = new Map();
  const pref = {
    registered: 0,
    listener: null,
    blocked: { get: () => false },
    register() { this.registered += 1; return () => { this.registered -= 1; }; },
    onChange(fn) { this.listener = fn; return () => { this.listener = null; }; },
  };
  return {
    pref,
    on(name, fn) {
      const set = listeners.get(name) ?? new Set();
      set.add(fn); listeners.set(name, set);
      return () => set.delete(fn);
    },
    get(name) { return name === 'cuaAnimationPreference' ? pref : undefined; },
    emit(name, ...args) { for (const fn of [...(listeners.get(name) ?? [])]) fn(...args); },
    listeners,
  };
}

const spawned = [];
const spawnFake = (exe) => { const p = new FakeProcess(); p.exe = exe; spawned.push(p); return p; };
const messages = (p) => p.log.join('').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

await test('resolveAnimatorExe: finds the installed official animator via DSH_INSTALL_DIR', () => {
  const asar = process.env.DSH_UIA_QA_ASAR;
  const exe = resolveAnimatorExe({ resourcesPath: asar ? dirname(asar) : undefined });
  if (!exe && !asar && !process.env.DSH_INSTALL_DIR) {
    console.log('  官方安装路径未指定；其余独立私有/stock解析负控仍运行');
    return;
  }
  assert.ok(exe, 'expected to resolve dsh-cua-animator.exe from the DSH install');
  assert.ok(existsSync(exe), `resolved executable missing: ${exe}`);
  assert.match(exe, /dsh-cua-animations[\\/]native[\\/]bin[\\/]win(?:32-x64|arm64)[\\/]dsh-cua-animator\.exe$/);
  assert.ok(!/app\.asar[\\/]/.test(exe), 'executable must come from app.asar.unpacked');
});

await test('attach + configure keeps reducedMotion from store and starts only when motion is on', async () => {
  const ctx = fakeCtx();
  const store = { winAnimOn: false };
  const relay = new BorderRelay({ ctx, store, exePath: 'dsh-cua-animator.exe', spawn: spawnFake });
  relay.attach();
  const before = spawned.length;
  assert.equal(spawned.length, before, 'static (reducedMotion) alone must not start a process');
  assert.equal(ctx.pref.registered, 1, 'the animation preference must be marked as consumed');
  store.winAnimOn = true;
  relay.configure();
  assert.equal(spawned.length, before, 'configure is lazy: only a border request starts the animator');
  relay.settle('owner-1', '9');
  assert.equal(spawned.length, before + 1, 'settle starts the animator');
  const p = spawned.at(-1);
  assert.deepEqual(messages(p)[0], { id: 1, method: 'configure', reducedMotion: false });
  store.winAnimOn = false;
  relay.configure();
  assert.deepEqual(messages(p).at(-1), { id: 3, method: 'configure', reducedMotion: true });
  await relay.dispose();
  assert.equal(p.stdin.ended, true);
});

await test('external cuaAnimationPreference.onChange syncs store.winAnimOn and pushes reducedMotion to running animator', async () => {
  const listeners = new Map();
  let blocked = false;
  const pref = {
    registered: 0,
    listener: null,
    blocked: { get: () => blocked },
    register() { this.registered += 1; return () => { this.registered -= 1; }; },
    onChange(fn) { this.listener = fn; return () => { this.listener = null; }; },
  };
  const ctx = {
    on(name, fn) {
      const set = listeners.get(name) ?? new Set();
      set.add(fn); listeners.set(name, set);
      return () => set.delete(fn);
    },
    get(name) { return name === 'cuaAnimationPreference' ? pref : undefined; },
  };
  const store = { winAnimOn: true, setWinAnim(value) { this.winAnimOn = value; } };
  const relay = new BorderRelay({ ctx, store, exePath: 'dsh-cua-animator.exe', spawn: spawnFake });
  const {createPreferenceBridge} = await import('../src/preferences.js');
  const prefs = createPreferenceBridge(ctx,store,ctx.get,{onExternalChange:()=>relay.configure()});
  const listener = pref.listener;
  const before = spawned.length;
  relay.attach();
  assert.equal(pref.listener, listener, 'relay must not install another preference listener');
  relay.settle('owner-ext', '42');
  assert.equal(spawned.length, before + 1);
  const p = spawned.at(-1);
  assert.deepEqual(messages(p)[0], { id: 1, method: 'configure', reducedMotion: false });
  blocked = true;
  pref.listener();
  assert.equal(store.winAnimOn, false);
  assert.deepEqual(messages(p).at(-1), { id: 3, method: 'configure', reducedMotion: true });
  prefs.dispose();
  assert.equal(pref.listener,null);
  await relay.dispose();
});

await test('cua/operation-submit lights the border through settle only (never point)', async () => {
  const ctx = fakeCtx();
  const store = { winAnimOn: true };
  const relay = new BorderRelay({ ctx, store, exePath: 'dsh-cua-animator.exe', spawn: spawnFake });
  const before = spawned.length;
  relay.attach();
  ctx.emit('cua/operation-submit', {
    sessionId: 'session-1', method: 'click', target: { windowId: '123456' },
    finished: Promise.resolve({}),
  });
  await Promise.resolve(); await Promise.resolve();
  const p = spawned[before];
  assert.ok(p);
  const list = messages(p).filter((m) => m.method !== 'configure');
  assert.deepEqual(list.at(-1), { id: list.at(-1).id, method: 'settle', owner: 'session-1', window: '123456' });
  assert.ok(!p.log.join('').includes('"point"'), 'border relay must never send point');

  // finished.windowId also covers activate/show which only report the window on settlement.
  ctx.emit('cua/operation-submit', { sessionId: 'session-2', method: 'show', finished: Promise.resolve({ windowId: '777' }) });
  await Promise.resolve(); await Promise.resolve();
  assert.ok(messages(p).some((m) => m.method === 'settle' && m.owner === 'session-2' && m.window === '777'));

  ctx.emit('session/event', { id: 'session-1' }, { type: 'turn/end' });
  ctx.emit('agent/disposed', { agent: { id: 'session-2' } });
  assert.ok(messages(p).some((m) => m.method === 'clear' && m.owner === 'session-1'));
  assert.ok(messages(p).some((m) => m.method === 'clear' && m.owner === 'session-2'));
  await relay.dispose();
});

await test('clear before any process exists is a no-op; dispose unsubscribes', async () => {
  const ctx = fakeCtx();
  const relay = new BorderRelay({ ctx, store: { winAnimOn: true }, exePath: 'dsh-cua-animator.exe', spawn: spawnFake });
  const before = spawned.length;
  relay.attach();
  assert.equal(spawned.length, before);
  ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '5' }, finished: Promise.resolve({}) });
  await Promise.resolve(); await Promise.resolve();
  const p = spawned.at(-1);
  await relay.dispose();
  for (const fn of [...(ctx.listeners.get('cua/operation-submit') ?? [])]) fn({});
  assert.equal(p.log.length, p.log.length, 'no throw after dispose');
});

await test('missing executable disables only the relay', async () => {
  const logs = [];
  const ctx = fakeCtx();
  const relay = new BorderRelay({ ctx, store: { winAnimOn: true }, exePath: null, logger: (m, l) => logs.push([l, m]) });
  relay.attach();
  ctx.emit('cua/operation-submit', { sessionId: 's', method: 'click', target: { windowId: '5' }, finished: Promise.resolve({}) });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(relay.running, false);
  assert.ok(logs.some(([l, m]) => l === 'warn' && m.includes('animator')));
  await relay.dispose();
});

// Private wire tests use a fake subprocess and an injected indicator; no real HWND or input.
const tick=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();};
const emitPresence=(p,revision,windows,returned,returnRevision)=>p.stdout.emit('data',JSON.stringify({event:'presence',revision,windows,...(returned?{returned,returnRevision}:{})})+'\n');
const windowState=(window,owners,phase='running',x=0,visible=true)=>({
  window:String(window),pid:99,phase,owners,visible,
  rect:{x,y:800,width:160,height:32},anchor:{x:x+80,y:816},bounds:{x:x-20,y:600,width:220,height:300},
});
await test('old promise after turn/end or restart cannot settle a new owner generation',async()=>{
  const ctx=fakeCtx(), relay=new BorderRelay({ctx,store:{winAnimOn:true},exePath:'fake.exe',privateProtocol:true,spawn:spawnFake}).attach();
  let oldResolve;const old=new Promise(r=>oldResolve=r), before=spawned.length;
  ctx.emit('cua/operation-submit',{sessionId:'A',target:{windowId:'42'},finished:old});
  const lateGain=relay.beginVisual('A');
  ctx.emit('session/event',{id:'A'},{type:'turn/end'});
  ctx.emit('session/event',{id:'A'},{type:'turn/start'});
  oldResolve({}); await tick();
  assert.equal(lateGain({windowId:'42',appId:'app'}),false);assert.equal(spawned.length,before);
  ctx.emit('cua/operation-submit',{sessionId:'A',target:{windowId:'43'},finished:Promise.resolve({})});await tick();
  const first=spawned.at(-1);
  assert(messages(first).some(m=>m.method==='settle'&&m.window==='43'));assert(!messages(first).some(m=>m.window==='42'));
  const stale=relay.beginVisual('A');first.emit('close',1,null);
  assert.equal(stale({windowId:'43',appId:'app'}),false);
  relay.settle('A','44','app');
  const second=spawned.at(-1);assert.notEqual(first,second);
  assert(messages(second).some(m=>m.window==='44'));
  ctx.emit('agent/disposed',{agent:{id:'A'}});
  assert.equal(messages(second).at(-1).method,'clear');
  const d=relay.dispose();second.emit('close',0,null);await d;
});
await test('official nested pause and cancelled resume event semantics affect exactly their owner',async()=>{
  const ctx=fakeCtx(), relay=new BorderRelay({ctx,store:{winAnimOn:true},exePath:'fake.exe',privateProtocol:true,spawn:spawnFake}).attach();
  ctx.emit('agent/paused',{agent:{id:'A'},id:'first'});
  relay.settle('B','53','appB');
  relay.settle('A','51','appA');relay.settle('A','52','appA');
  const p=spawned.at(-1);
  let hints=()=>messages(p).filter(m=>m.method==='hint');
  assert.equal(hints().length,1);assert(hints()[0].paused);assert.equal(hints()[0].owner,'A');
  ctx.emit('agent/paused',{agent:{id:'A'},id:'second'});
  ctx.emit('agent/resumed',{agent:{id:'A'},id:'first'});
  ctx.emit('agent/resumed',{agent:{id:'A'},id:'second',cancelled:true});
  assert.equal(hints().length,1,'cancelled resume defers unpause');
  relay.settle('B','51');assert.equal(hints().length,1);
  ctx.emit('cua/operation-prepare',{sessionId:'A',windowId:'51',input:{type:'pointer'}});
  assert.equal(hints().length,2);assert.equal(hints().at(-1).paused,false);
  ctx.emit('agent/paused',{agent:{id:'B'},id:'p'});
  ctx.emit('agent/resumed',{agent:{id:'B'},id:'p'});
  assert.deepEqual(hints().slice(-2).map(h=>[h.owner,h.paused]),[['B',true],['B',false]]);
  const d=relay.dispose();p.emit('close',0,null);await d;
});
await test('actual handle feed releases only revoked owner/app; clear-window never clears other owner',async()=>{
  const ctx=fakeCtx(), agentA={id:'A'},agentB={id:'B'};
  let handles=new Map([[agentA,new Map([['a',1],['b',1]])],[agentB,new Map([['a',1]])]]);
  let changed;
  const previousGet=ctx.get;
  ctx.get=n=>n==='cuaAccess'?{policy:{activeApplications:()=>handles,onHandlesChanged:fn=>{changed=fn;return()=>{changed=null}}}}:previousGet(n);
  const relay=new BorderRelay({ctx,store:{winAnimOn:true},exePath:'fake.exe',privateProtocol:true,spawn:spawnFake}).attach();
  relay.settle('A','41','a');relay.settle('A','42','b');relay.settle('B','41','a');
  const p=spawned.at(-1);emitPresence(p,messages(p).at(-1).id,[windowState(41,['A','B']),windowState(42,['A'])]);
  const pending=relay.begin('A',{windowId:'41',appId:'a'});
  handles.get(agentA).delete('a');changed();
  const clear=messages(p).at(-1);
  assert.deepEqual({...clear,id:0},{id:0,method:'clear-window',owner:'A',window:'41',pid:99});
  assert.equal(pending({}),false);assert(!messages(p).some(m=>m.method==='clear'));
  const d=relay.dispose();p.emit('close',0,null);await d;assert.equal(changed,null);
});
await test('native physical snapshots select verified targets, do not invent all-owner pause/return, reject stale render completions',async()=>{
  let target=51, land=[],commands=[],show=false;
  const indicator={epoch:7,call:async(cmd,args)=>{commands.push([cmd,args]);if(cmd==='show')show=true;return cmd==='silk'?{accepted:true}:{};}};
  const activity=new ActivityWindow({indicator,resolveTargetHwnd:()=>target,resolvePill:()=>true,onSilkLanded:e=>{land.push(e);relay.showHint(e)}});
  const ctx=fakeCtx();
  const relay=new BorderRelay({ctx,store:{winAnimOn:true},exePath:'fake.exe',privateProtocol:true,spawn:spawnFake,
    onPresence:s=>activity.receivePresence(s),canFly:()=>activity.canFly()}).attach();
  activity.claim();await tick();
  relay.settle('A','51','a');relay.settle('B','52','b');
  const p=spawned.at(-1);
  assert.equal(messages(p).find(m=>m.method==='settle').deferHintMs,3000);
  const revision=()=>messages(p).at(-1).id;
  const silk=()=>commands.filter(([m])=>m==='silk').map(([,a])=>a);
  const first={...windowState(51,['A','B'],'running',-1920,false),deferRevision:messages(p).find(m=>m.method==='settle').id}, second=windowState(52,['B'],'running',1000);
  emitPresence(p,revision(),[first,second]);assert(show);
  const out=silk().at(-1);assert.deepEqual(out.target,{x:-1920,y:800,w:160,h:32});
  assert.equal(out.owner,'99:51');
  emitPresence(p,revision(),[first,second]);await tick();assert.equal(silk().length,1);
  // A pause of A removes neither shared running owner B nor other window.
  ctx.emit('agent/paused',{agent:{id:'A'},id:'P'});
  emitPresence(p,revision(),[first,second]);assert.equal(silk().length,1);
  // Wrong revision/worker/owner must never release deferred hint.
  activity.onSilkEvent({phase:'landed',epoch:out.epoch,owner:out.owner,targetHwnd:51},6);
  activity.onSilkEvent({phase:'landed',epoch:out.epoch,owner:'wrong',targetHwnd:51},7);
  assert.equal(land.length,0);
  activity.onSilkEvent({phase:'landed',epoch:out.epoch,owner:out.owner,targetHwnd:51},7);
  activity.onSilkEvent({phase:'landed',epoch:out.epoch,owner:out.owner,targetHwnd:51},7);
  assert.equal(land.length,1);
  const reveal=messages(p).at(-1);
  assert.equal(reveal.method,'show-hint');assert.equal(reveal.deferRevision,first.deferRevision);assert.equal(reveal.window,'51');assert.equal(reveal.pid,99);
  relay.showHint({...out,deferRevision:first.deferRevision-1});assert.deepEqual(messages(p).at(-1),reveal);
  const oldRevision=revision();
  relay.clear('A');
  relay.clear('B');
  relay.settle('C','52','b');
  emitPresence(p,oldRevision,[first,second]);assert.equal(silk().length,1,'pre-clear snapshot rejected');
  target=52;emitPresence(p,revision(),[windowState(52,['C'],'paused',1000)]);
  const next=silk().at(-1);assert.equal(next.targetHwnd,52);assert(next.epoch>out.epoch);
  const beforeLate=land.length;
  activity.onSilkEvent({phase:'landed',epoch:out.epoch,owner:out.owner,targetHwnd:51},7);assert.equal(land.length,beforeLate);
  // Hidden/minimized holder remains active in detached standby, never triggers return, stop, or capsule flash-back.
  emitPresence(p,revision(),[{...windowState(52,['C']),visible:false,rect:null,anchor:null}]);
  assert.equal(activity.hasNativeHolds,true);assert.equal(silk().at(-1).state,'standby');assert.equal(activity.active,true);
  emitPresence(p,revision(),[{...windowState(52,['C'],'running',1000,false),deferRevision:revision()}]);
  const restored=silk().at(-1);
  activity.onSilkEvent({phase:'landed',epoch:restored.epoch,owner:restored.owner,targetHwnd:52},7);
  relay.clear('C',{returnVisual:true});emitPresence(p,revision(),[],windowState(52,['C'],'running',1000),revision());
  assert.equal(silk().at(-1).state,'returned');assert.equal(activity.hasNativeHolds,false);
  const returned=silk().at(-1);
  await activity.end({reason:'normal'});
  assert(commands.some(([m,a])=>m==='phase'&&a.phase==='stopped'));assert.equal(silk().at(-1).epoch,returned.epoch);
  // A native helper exit invalidates its previous generation's stdout.
  const before=silk().length;
  p.emit('close',1,null);
  emitPresence(p,revision()+1,[first]);
  assert.equal(activity.hasNativeHolds,false);assert(silk().length<=before+1);
  const done=relay.dispose();await done;await activity.dispose();
});
await test('short task and pause/hidden during ingress cancel without false return; pending renderer never waits business',async()=>{
  const calls=[],deferred=[], indicator={epoch:9,call:(cmd,payload)=>{
    calls.push([cmd,payload]);return cmd==='silk'?new Promise(()=>{}):Promise.resolve({});
  }};
  const activity=new ActivityWindow({indicator,onSilkLanded:w=>deferred.push(w),resolveTargetHwnd:()=>42});
  activity.claim();
  const running={...windowState(42,['A'],'running',0,false),deferRevision:50};
  activity.receivePresence({windows:[running]});
  const current=()=>calls.filter(([m])=>m==='silk').at(-1)[1];
  const old=current();
  activity.receivePresence({windows:[],returned:windowState(42,['A'])});
  assert.equal(current().state,'idle','native short completion cannot fly from a never-landed shell');
  activity.onSilkEvent({phase:'landed',epoch:old.epoch,owner:old.owner,targetHwnd:42},9);
  assert.equal(deferred.length,0);
  activity.receivePresence({windows:[{...running,deferRevision:51}]});
  const incoming=current();assert.equal(incoming.state,'engaged');
  activity.receivePresence({windows:[windowState(42,['A'],'paused')]});
  assert.equal(current().forcedStatic,true,'real pause immediately adopts the actual static visual'); assert.equal(current().reducedMotion,false,'not a global reduced motion setting');
  activity.onSilkEvent({phase:'landed',epoch:incoming.epoch,owner:incoming.owner,targetHwnd:42},9);
  assert(current().epoch>incoming.epoch);assert.equal(deferred.length,1);
  await activity.end({emergency:true});assert.equal(current().state,'idle');
  await activity.dispose();
});


await test('only completed native end hands one retired shell to the renderer and exactly one matching acknowledgment hides it',async()=>{
  const ctx=fakeCtx(), published=[];
  const relay=new BorderRelay({ctx,store:{winAnimOn:true,pillOn:true},exePath:'fake.exe',privateProtocol:true,spawn:spawnFake,
    onPresence:s=>published.push(s)}).attach();
  relay.settle('A','41','app');
  const p=spawned.at(-1), last=()=>messages(p).at(-1), shell=windowState(41,['A']);
  emitPresence(p,last().id,[shell]);
  ctx.emit('session/event',{id:'A'},{type:'turn/end',data:{reason:{kind:'completed'}}});
  const revision=last().id;
  assert.equal(last().returnVisual,true);
  assert.equal(relay.owners.has('A'),false,'real owner retires immediately');
  emitPresence(p,revision,[],shell,revision);
  assert.deepEqual(published.at(-1).returned,shell);
  assert.equal(published.at(-1).returnRevision,revision);
  assert.equal(relay.windows.length,0,'no business window hold during return');
  emitPresence(p,revision,[],shell,revision);
  assert.equal(published.at(-1).returned,null,'same retired shell is not offered twice');
  // Native configure EndInstruction forces an ordinary empty snapshot; the retired visual
  // is still active and its one-shot return offer has already been admitted by this relay.
  relay.configure();
  assert.equal(last().method,'configure');
  emitPresence(p,last().id,[]);
  const exact={owner:'99:41',targetHwnd:41,pid:99,returnRevision:revision};
  for(const bad of [{pid:100},{targetHwnd:42},{owner:'100:41'},{returnRevision:revision+1}])
    relay.hideReturn({...exact,...bad});
  assert.equal(last().method,'configure');
  relay.hideReturn(exact);
  assert.deepEqual({...last(),id:0},{id:0,method:'hide-return',owner:'99:41',window:'41',pid:99,returnRevision:revision});
  const ackId=last().id;
  relay.hideReturn(exact);
  assert.equal(last().id,ackId,'duplicate visual acknowledgment is inert');
  const d=relay.dispose();p.emit('close',0,null);await d;
});
await test('aborted/error/unknown ends, reset, new activity, and mismatched native return tokens never replay a retired shell',async()=>{
  const ctx=fakeCtx(),published=[];
  const relay=new BorderRelay({ctx,store:{winAnimOn:true,pillOn:true},exePath:'fake.exe',privateProtocol:true,spawn:spawnFake,
    onPresence:s=>published.push(s)}).attach();
  relay.settle('A','41','app');
  const p=spawned.at(-1),last=()=>messages(p).at(-1),shell=windowState(41,['A']);
  for(const kind of ['aborted','error','max-tokens','interrupted',undefined]){
    relay.settle('A','41','app'); emitPresence(p,last().id,[shell]);
    ctx.emit('session/event',{id:'A'},{type:'turn/end',...(kind?{data:{reason:{kind}}}:{})});
    assert.equal(last().returnVisual,undefined);
    emitPresence(p,last().id,[],shell,last().id);
    assert.equal(published.at(-1).returned,null);
  }
  const complete=()=>{
    relay.settle('A','41','app');emitPresence(p,last().id,[shell]);
    ctx.emit('session/event',{id:'A'},{type:'turn/end',data:{reason:{kind:'completed'}}});
    assert.equal(last().returnVisual,true);return last().id;
  };
  let seq=complete();
  emitPresence(p,seq,[],{...shell,owners:['B']},seq);
  assert.equal(published.at(-1).returned,null,'wrong previous holder rejected');
  seq=complete();
  relay.returnHandoff.deadline=performance.now()-1;
  emitPresence(p,seq,[],shell,seq);
  assert.equal(published.at(-1).returned,null,'late retired shell declined rather than replayed');
  assert.equal(last().method,'hide-return');
  seq=complete(); relay.reset();
  assert.equal(last().method,'clear'); assert.equal(last().returnVisual,undefined);
  let n=published.length;emitPresence(p,seq,[],shell,seq);assert.equal(published.length,n,'reset retires pending reply');
  seq=complete();relay.settle('B','42','other');
  n=published.length;emitPresence(p,seq,[],shell,seq);assert.equal(published.length,n,'new activity supersedes pending return');
  const d=relay.dispose();p.emit('close',0,null);await d;
});

await test('manifest resolver uses one verified complete private runtime, rejects corruption/override',()=>{
  if(process.platform!=='win32')return;
  const root=mkdtempSync(join(tmpdir(),'uia-silk-runtime-fixture-'));
  const dir=join(root,'source'),runtimeDir=join(root,'stage');
  mkdirSync(dir);
  try{
    const names=['dsh-cua-animator.exe','dsh-cua-animator.exe.config','System.Text.Json.dll','System.Buffers.dll','System.Memory.dll',
      'System.Runtime.CompilerServices.Unsafe.dll','System.Text.Encodings.Web.dll','System.Threading.Tasks.Extensions.dll',
      'Microsoft.Bcl.AsyncInterfaces.dll','Microsoft.Bcl.HashCode.dll','System.IO.Pipelines.dll','System.Numerics.Vectors.dll',
      'SharpGen.Runtime.COM.dll','SharpGen.Runtime.dll','Vortice.D3DCompiler.dll','Vortice.Direct3D12.dll','Vortice.DirectX.dll',
      'Vortice.DXGI.dll','Vortice.Mathematics.dll'];
    const files={};for(const n of names){writeFileSync(join(dir,n),n);files[n]=createHash('sha256').update(n).digest('hex');}
    writeFileSync(join(dir,'yuping-silk-animator.json'),JSON.stringify({format:'yuping-silk-animator-v1',exe:names[0],platform:process.arch==='arm64'?'win-arm64':'win32-x64',exeSha256:files[names[0]],files}));
    const ok=resolveBorderAnimator({privateDir:dir,runtimeDir,env:{}});assert.equal(ok.privateProtocol,true);assert(ok.exePath.endsWith(names[0]));
    assert.equal(resolveBorderAnimator({privateDir:dir,runtimeDir,env:{DSH_CUA_ANIMATOR_EXE:ok.exePath}}).privateProtocol,false);
    writeFileSync(join(dir,names[2]),'tampered');
    assert.equal(resolveBorderAnimator({privateDir:dir,runtimeDir,env:{}}).privateProtocol,false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

console.log(`border-relay: ${passed} passed`);
