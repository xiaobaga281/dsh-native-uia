#!/usr/bin/env node
// Deterministic clock/queue and CAPV2 protocol fixtures. No native helper or real window.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { runVisionWait, clampRoundTimeoutMs, WAIT_CANCELLED_TEXT } from '../src/vision-wait.js';
import { VisionDaemon } from '../src/vision-daemon.js';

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
  return {deltas,vision,execute(name,args){
    return tools.get(name).execute({appHandle:'fixture',windowId:'100',...args},{
      agent:{id:'synthetic'},signal:new AbortController().signal,callId:name,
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
    assert.match(msg,/未取得.*新帧证据/);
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
console.log('PASS monotonic visual wait: strict shared deadline, late commit and revoked attachment refused, real CAPV2 decoder exercises hash-only change and OCR reuse; old/no fresh frame never proves a hit.');
