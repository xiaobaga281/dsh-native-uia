#!/usr/bin/env node
// Deterministic clock/queue and CAPV2 protocol fixtures. No native helper or real window.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { runVisionWait, clampRoundTimeoutMs, WAIT_CANCELLED_TEXT } from '../src/vision-wait.js';
import { VisionDaemon } from '../src/vision-daemon.js';
import { authorizeVisionWindow } from '../src/toolkit/shared.js';

assert.equal(clampRoundTimeoutMs(50, 8000),50);
assert.equal(clampRoundTimeoutMs(.9, 8000),0);
assert.equal(clampRoundTimeoutMs(7000, 5000),5000);

let clock = 0;
let polls = 0, commits = 0, closes = 0;
const timed = await runVisionWait({
  now:()=>clock,budgetMs:100,intervalMs:10,
  authorize:async()=>{clock += 44; return {ok:true};},
  poll:async (scope)=>{
    polls++;
    assert.equal(scope.captureTimeoutMs,56);
    clock += 42;
    assert.equal(scope.phaseTimeoutMs(15000),14);
    clock += 14;
    assert.throws(scope.beforeSend,{code:'VISION_WAIT_DEADLINE'});
    return {ok:true};
  },
  onStep:()=>({done:true,commit(){commits++;return 'hit';}}),
  onTimeout:({elapsed})=>`expired:${elapsed}`,
  onClose(){closes++;},
});
assert.equal(timed,'expired:100');
assert.equal(polls,1);
assert.equal(commits,0);
assert.equal(closes,1);

const never = new Promise(()=>{});
const waiting = performance.now();
assert.equal(await runVisionWait({
  budgetMs:32,intervalMs:20,
  authorize:()=>never,
  poll:()=>assert.fail('a stuck authorization must not start native capture'),
  onStep:()=>assert.fail('a stuck authorization must not publish'),
  onTimeout:()=>'expired',
}),'expired');
assert(performance.now()-waiting<1000);

const controller = new AbortController();
const pending = runVisionWait({
  budgetMs:1000,intervalMs:100,signal:controller.signal,authorize:async()=>({ok:true}),
  poll:()=>{controller.abort();return never;},
  onStep:()=>assert.fail('a cancelled observation cannot commit'),onTimeout:()=>assert.fail('caller cancel takes priority'),
});
assert.equal(await pending,WAIT_CANCELLED_TEXT);

clock=0; let staged=false;
assert.equal(await runVisionWait({
  now:()=>clock,budgetMs:80,intervalMs:20,authorize:async()=>({ok:true}),poll:async()=>({ok:true}),
  onStep:()=>({done:true,prepare:async()=>{staged=true;clock=81;return true;},commit:()=>assert.fail('a late preparation cannot publish')}),
  onTimeout:()=> 'late',
}),'late');
assert(staged);

const define = 'data:text/javascript,' + encodeURIComponent('export const defineTool=(x)=>x;');
const hook = registerHooks({resolve(spec,ctx,next){return spec==='@deepseek-ai/dsh-tools'
  ? {url:define,shortCircuit:true} : next(spec,ctx);}});
const { registerOcrTools } = await import('../src/toolkit/ocr-tools.js');
hook.deregister();
{
  const identity={id:'a'.repeat(64),name:'Synthetic PowerShell',iconPath:'C:/Synthetic/powershell.exe'};
  const access={async authorizeWindowRead(){return identity;}};
  const auth=await authorizeVisionWindow({get:key=>key==='cuaAccess'?access:undefined},
    {appHandle:'h',windowId:'100'},{agent:{id:'synthetic'},signal:new AbortController().signal});
  assert.equal(auth.ok,true);
  assert.equal(auth.application.executablePath,'C:/Synthetic/powershell.exe','Windows iconPath fallback feeds fresh capture lease');
  const nonExe={...identity,iconPath:'C:/Synthetic/icon.png'};
  const accessNoPath={async authorizeWindowRead(){return nonExe;}};
  const noPath=await authorizeVisionWindow({get:key=>key==='cuaAccess'?accessNoPath:undefined},
    {appHandle:'h',windowId:'100'},{agent:{id:'synthetic'},signal:new AbortController().signal});
  assert.equal(noPath.ok,true);assert.equal(noPath.application.executablePath,undefined,'non-executable icon path stays unusable for WGC');
}
const original = {id:'a'.repeat(64),name:'Synthetic',executablePath:'C:/Synthetic/fixture.exe'};
const generation = 'b'.repeat(32), hA = '0'.repeat(16), hB = '1'.repeat(16);
function fixture({ replies, auth = ()=>original, ocrTexts = ['ready'], image, scoped=false, nextScope } = {}) {
  const tools = new Map(), deltas={cap:[],ocr:0,seed:0,drop:0,published:0,authorized:0};
  const vision = new VisionDaemon();
  vision.releaseFreshWindow = async id => { assert.match(id,/^[0-9a-f]{32}$/); deltas.drop++; };
  vision.wgc.call = async (req,_timeout,options)=>{
    options.beforeSend();
    assert(['hash','image'].includes(req.mode), 'legacy helper CAP must never become evidence');
    deltas.cap.push(req);
    const selected = replies.shift() ?? {ok:false,code:'no_fresh_frame'};
    if (selected.ok === false || selected.raw) return selected.raw ?? selected;
    return {
      ok:true,fresh:true,hwnd:req.hwnd,leaseId:req.lease.id,sessionGeneration:generation,
      sequence:deltas.cap.length,hashScheme:'wgc-bgra-mix64-v1',hash:selected.hash ?? hA,
      width:800,height:400,rect:{x:0,y:0,w:800,h:400},
      ...(req.mode === 'image' && !selected.unchanged ? { pngBase64:'c3ludGhldGlj' } : {}),
      ...(selected.unchanged ? { unchanged:true } : {}),
    };
  };
  vision.ocrBase64 = async (_base64,options)=>{
    options.beforeSend();
    assert(options.timeoutMs<=options.deadlineMs-performance.now()+5);
    const text = ocrTexts[deltas.ocr++] ?? 'not the waiting condition';
    return {ok:true,lines:[{text,cx:10,cy:20,w:50,h:20}],ms:1};
  };
  vision.seedCache = () => {deltas.seed++;return true;};
  const access = { async authorizeWindowRead(_agent,_h,_w,signal) {
    if(signal.aborted) return undefined;
    return auth(++deltas.authorized);
  }};
  if(scoped) {
    const binding=Symbol(),life=new AbortController();
    access.authorizeObservationBinding=async(_id,_h,_w,sig)=>{
      const identity=auth(++deltas.authorized); if(!identity || sig.aborted)return undefined;
      const tag=nextScope?.(deltas.authorized) ?? binding;
      return {binding:tag,identity,signal:life.signal,current:()=>!life.signal.aborted};
    };
  }
  registerOcrTools({get:key=>key==='cuaAccess'?access:undefined,
    tools:{register(tool){tools.set(tool.name,tool);return ()=>{};}}}, {
    vision,store:{step(){}},activity:{observe(){}},
    stateCache:new Map(),captureDir:'C:/Synthetic/not-created',images:{
      project(){},
      async attachBase64(_exec,_png,opts){
        assert(opts.deferPublish===true);
        if(image) await image(opts);
        return ()=>{deltas.published++;return true;};
      },
    },
  });
  return {deltas,vision,execute(name,args,signal=new AbortController().signal){
    return tools.get(name).execute({appHandle:'fixture',windowId:'100',...args},{
      agent:{id:'synthetic'},signal,callId:name,
    });
  }};
}
{
  const f=fixture({replies:[{hash:hA},{hash:hB}]});
  try {
    assert.match(await f.execute('computer_wait',{until:'changed',timeoutMs:500,intervalMs:100}),/新帧与基准帧不同/);
    assert.equal(f.deltas.cap.length,2);
    assert.equal(f.deltas.ocr,0);
    assert(f.deltas.cap.every(req=>req.mode==='hash'));
    assert.equal(f.deltas.drop,1);
  } finally { f.vision.dispose(); }
}
{
  const iconOnly={id:'a'.repeat(64),name:'Synthetic',iconPath:'C:/Synthetic/fixture.exe'};
  const f=fixture({replies:[{hash:hA},{hash:hB}],auth:()=>iconOnly});
  try {
    const result=await f.execute('computer_wait',{until:'changed',timeoutMs:500,intervalMs:100});
    assert.match(result,/新帧与基准帧不同/,'iconPath fallback reaches fresh capture binding');
    assert.equal(f.deltas.cap.length,2);
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({replies:[{hash:hA},{hash:hB},{hash:hB}]});
  const regionHashes=[hA,hA,hB];
  let regionCalls=0;
  f.vision.hashWindowRegion=async (cap,{region,expectedHash})=>{
    assert.equal(cap.pngBase64,'c3ludGhldGlj');
    assert.deepEqual(region,{x:10,y:20,w:30,h:40,relative:false});
    assert.equal(expectedHash,regionCalls===0?undefined:hA);
    return {ok:true,roiHash:regionHashes[regionCalls++]};
  };
  try {
    const result=await f.execute('computer_wait',{until:'changed',region:'10,20,30,40',timeoutMs:500,intervalMs:100});
    assert.match(result,/指定区域画面已发生变化/);
    assert.match(result,/裁剪区域=\(10,20,30x40\)/);
    assert.equal(regionCalls,3);
    assert.equal(f.deltas.cap.length,3);
    assert(f.deltas.cap.every(req=>req.mode==='image'));
    assert.equal(f.deltas.ocr,0);
    assert.equal(f.deltas.seed,0);
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({replies:Array.from({length:8},(_,i)=>({hash:i%2?hB:hA}))});
  f.vision.hashWindowRegion=async ()=>({ok:true,roiHash:hA});
  try {
    const result=await f.execute('computer_wait',{until:'changed',region:'10,20,30,40',timeoutMs:300,intervalMs:100});
    assert.match(result,/等待超时/);
    assert.ok(f.deltas.cap.length>=2);
    assert(f.deltas.cap.every(req=>req.mode==='image'));
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({replies:[{hash:hA}]});
  f.vision.hashWindowRegion=async ()=>({ok:false,code:'REGION_HASH_UNAVAILABLE',error:'synthetic unavailable'});
  try {
    const result=await f.execute('computer_wait',{until:'changed',region:'10,20,30,40',timeoutMs:500,intervalMs:100});
    assert.match(result,/区域画面核对失败.*synthetic unavailable/);
  } finally { f.vision.dispose(); }
}
{
  let allowed=true;
  const f=fixture({replies:[{hash:hA},{hash:hB}],auth:()=>allowed?original:undefined});
  let hashCalls=0;
  f.vision.hashWindowRegion=async ()=>{
    hashCalls++;
    if(hashCalls===2){allowed=false;return {ok:true,roiHash:hB};}
    return {ok:true,roiHash:hA};
  };
  try {
    const result=await f.execute('computer_wait',{until:'changed',region:'10,20,30,40',timeoutMs:1500,intervalMs:100});
    assert.equal(hashCalls,2);
    assert.doesNotMatch(result,/指定区域画面已发生变化/);
    assert.match(result,/未获准读取/);
    assert.equal(f.deltas.seed,0);
  } finally { f.vision.dispose(); }
}
{
  const controller=new AbortController();
  const f=fixture({replies:[{hash:hA},{hash:hB}]});
  let hashCalls=0;
  f.vision.hashWindowRegion=async (_cap,{signal})=>{
    hashCalls++;
    if(hashCalls===1)return {ok:true,roiHash:hA};
    return await new Promise((_resolve,reject)=>{
      const stop=()=>reject(signal.reason??new Error('aborted'));
      if(signal.aborted)return stop();
      signal.addEventListener('abort',stop,{once:true});
      setTimeout(()=>controller.abort(),10);
    });
  };
  try {
    const result=await f.execute('computer_wait',{until:'changed',region:'10,20,30,40',timeoutMs:1200,intervalMs:100},controller.signal);
    assert.equal(hashCalls,2);
    assert.equal(result,WAIT_CANCELLED_TEXT);
    assert.doesNotMatch(result,/指定区域画面已发生变化/);
    assert.equal(f.deltas.seed,0);
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({replies:[{hash:hA},{hash:hA,unchanged:true},{hash:hB}],ocrTexts:['not yet','ready']});
  try {
    assert.match(await f.execute('computer_wait',{until:'text',text:'ready',timeoutMs:700,intervalMs:100}),/新帧已识别到文字/);
    assert.equal(f.deltas.cap.length,3);
    assert.equal(f.deltas.ocr,2);
    assert.equal(f.deltas.seed,1);
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({
    replies:[{raw:{ok:true,unchanged:true,hash:hA}},{ok:false,code:'no_fresh_frame'}],
  });
  try {
    const msg=await f.execute('computer_wait',{until:'changed',timeoutMs:500,intervalMs:100});
    assert.match(msg,/未观察到.*相对首帧的画面变化/);
    assert.equal(f.deltas.ocr,0);
    assert.equal(f.deltas.seed,0);
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({scoped:true,replies:[{hash:hA}],auth:i=>i<3?original:undefined});
  try {
    assert.match(await f.execute('computer_parse',{waitText:'ready',waitTimeoutMs:500,includeImage:true}),/授权已变化|未获准/);
    assert.equal(f.deltas.published,0);
    assert.equal(f.deltas.seed,0);
    assert.equal(f.deltas.drop,1);
  } finally { f.vision.dispose(); }
}
{
  const a=Symbol(),b=Symbol();
  const f=fixture({scoped:true,nextScope:n=>n===1?a:b,replies:[{hash:hA},{hash:hB}]});
  try {assert.doesNotMatch(await f.execute('computer_wait',{until:'changed',timeoutMs:500,intervalMs:100}),/新帧与基准帧不同/);
    assert.equal(f.deltas.cap.length,1);assert.equal(f.deltas.seed,0);}
  finally {f.vision.dispose();}
}
{
  const f=fixture({replies:[{hash:hA}]});
  try {assert.match(await f.execute('computer_parse',{waitText:'ready',waitTimeoutMs:500,includeImage:true}),/新帧已识别/);
    assert.equal(f.deltas.published,0);}
  finally {f.vision.dispose();}
}
// Inject untrusted success-shaped replies below the consumer (independent of the native decoder).
for (const bad of ['generation','sequence']) {
  const f=fixture({}); let attempts=0;
  f.vision.captureWindowFresh=async (hwnd,{lease})=>{
    attempts++; return {ok:true,fresh:true,hwnd,leaseId:lease.id,sessionGeneration: attempts>1 && bad==='generation' ? 'c'.repeat(32) : generation,
      sequence: attempts>1 && bad==='sequence' ? 1 : attempts, hashScheme:'wgc-bgra-mix64-v1',hash:attempts===1?hA:hB,width:800,height:400};
  };
  try {
    assert.doesNotMatch(await f.execute('computer_wait',{until:'changed',timeoutMs:500,intervalMs:100}), /新帧与基准帧不同/);
    assert.equal(f.deltas.seed,0);assert(attempts>=2);assert.equal(f.deltas.ocr,0);
  } finally { f.vision.dispose(); }
}
// A WGC lease can be idle-recycled between a long interval (up to 5000ms). The frame from the
// next lease is still a fresh observation of the same window: compare it with the original
// first-frame anchor instead of silently making it the new baseline.
{
  const f=fixture({replies:[{hash:hA},{ok:false,code:'window_changed'},{hash:hB}]});
  try {
    const msg=await f.execute('computer_wait',{until:'changed',timeoutMs:500,intervalMs:100});
    assert.match(msg,/新帧与基准帧不同/,'a post-recycle frame still reports the real change');
    assert.equal(f.deltas.cap.length,3);
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({replies:[{hash:hA},{ok:false,code:'window_changed'},{hash:hB}]});
  let calls=0;
  f.vision.hashWindowRegion=async()=>({ok:true,roiHash:calls++===0?hA:hB});
  try {
    const msg=await f.execute('computer_wait',{until:'changed',region:'10,20,30,40',timeoutMs:500,intervalMs:100});
    assert.match(msg,/指定区域画面已发生变化/,'region baseline also survives a lease recycle');
    assert.equal(f.deltas.cap.length,3);
  } finally { f.vision.dispose(); }
}
// A queued request that timed out before being sent is not evidence about the window. Keep the
// wait's outer deadline alive and try again instead of returning an early capture failure.
{
  const f=fixture({replies:[{hash:hA},{hash:hB}]});
  const realWgcCall=f.vision.wgc.call;
  let first=true;
  f.vision.wgc.call=async (...args)=>{
    if(first){first=false;throw Object.assign(new Error('wgc timeout after 1000ms'),{code:'LINE_TIMEOUT',notSent:true});}
    return realWgcCall(...args);
  };
  try {
    const msg=await f.execute('computer_wait',{until:'changed',timeoutMs:800,intervalMs:100});
    assert.match(msg,/新帧与基准帧不同/,'a not-dispatched queue timeout is retried within the same wait');
    assert.equal(f.deltas.cap.length,2);
  } finally { f.vision.dispose(); }
}
// A poll's short read slice can expire while a passive WGC request is still in flight
// (transport_timeout without notSent), leaving that lease draining (capture_in_progress).
// Neither is evidence about the window: the wait must keep polling inside its outer deadline.
{
  const f=fixture({replies:[{hash:hA},{hash:hB}]});
  const realFresh=f.vision.captureWindowFresh.bind(f.vision);
  let n=0;
  f.vision.captureWindowFresh=async (...args)=>{
    n++;
    if(n===2) return {ok:false,code:'transport_timeout',fresh:false,error:'采帧未完成或有效性已经改变。'};
    if(n===3) return {ok:false,code:'capture_in_progress',fresh:false,error:'该采帧租约已有请求在途。'};
    return realFresh(...args);
  };
  try {
    const msg=await f.execute('computer_wait',{until:'changed',timeoutMs:800,intervalMs:100});
    assert.match(msg,/新帧与基准帧不同/,'a slice timeout with the lease draining is retried, not terminal');
    assert.equal(f.deltas.cap.length,2);
  } finally { f.vision.dispose(); }
}
// until:"stable": same fresh pixel hash for a continuous span, at least two frames.
{
  const f=fixture({});
  let calls=0;
  f.vision.captureWindow=async()=>({ok:true,hash:hA,width:800,height:400,imageWidth:800,imageHeight:400,pngBase64:'x',ms:1});
  const origCapture=f.vision.captureWindow;
  f.vision.captureWindow=async(...a)=>{calls++;return origCapture(...a);};
  try {
    const msg=await f.execute('computer_wait',{until:'stable',timeoutMs:900,intervalMs:100,stableMs:300});
    assert.match(msg,/画面已连续稳定/);
    assert.ok(Number(msg.match(/连续稳定 (\d+)ms/)?.[1])>=300);
    assert.ok(calls>=4,'stable needs a continuous span, not one frame');
    assert.equal(f.deltas.ocr,0);
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({});
  const seq=[hA,hA,hB,hB,hB,hB,hB,hB];
  let calls=0;
  f.vision.captureWindow=async()=>({ok:true,hash:seq[Math.min(calls++,seq.length-1)],width:800,height:400,imageWidth:800,imageHeight:400,pngBase64:'x',ms:1});
  try {
    const msg=await f.execute('computer_wait',{until:'stable',timeoutMs:1500,intervalMs:100,stableMs:300});
    assert.match(msg,/画面已连续稳定/);
    assert.ok(calls>=5,'a transient change resets the stable span');
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({});
  let calls=0;
  f.vision.captureWindow=async()=>({ok:true,hash:calls++%2?hB:hA,width:800,height:400,imageWidth:800,imageHeight:400,pngBase64:'x',ms:1});
  try {
    const msg=await f.execute('computer_wait',{until:'stable',timeoutMs:500,intervalMs:100,stableMs:200});
    assert.match(msg,/等待超时.*条件 stable/,'continuous changes cannot prove stable');
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({});
  f.vision.captureWindow=async()=>({ok:true,hash:hA,width:800,height:400,imageWidth:800,imageHeight:400,pngBase64:'x',ms:1});
  f.vision.hashWindowRegion=async()=>({ok:true,roiHash:hA});
  try {
    const msg=await f.execute('computer_wait',{until:'stable',region:'10,20,30,40',timeoutMs:900,intervalMs:100,stableMs:200});
    assert.match(msg,/指定区域画面已连续稳定/);
    assert.match(msg,/仅比较该区域/);
    assert.equal(f.deltas.ocr,0);
  } finally { f.vision.dispose(); }
}
{
  const f=fixture({replies:[]});
  try {
    const msg=await f.execute('computer_wait',{until:'stable',timeoutMs:500,stableMs:500});
    assert.match(msg,/stableMs=500 必须小于 timeoutMs=500/);
    assert.equal(f.deltas.cap.length,0);
  } finally { f.vision.dispose(); }
}
console.log('PASS monotonic visual wait: strict shared deadline, late commit and revoked attachment refused, real CAPV2 decoder exercises hash-only change and OCR reuse; old/no fresh frame never proves a hit; stable wait, lease-recycled baseline and queued-timeout retry covered.');
