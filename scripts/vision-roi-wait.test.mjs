// Synthetic in-memory CAPV2 + native-protocol OCR fixtures. No real windows, files or helpers.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { VisionDaemon } from '../src/vision-daemon.js';
import { createPerfMetrics } from '../src/perf-metrics.js';
const fake='data:text/javascript,export const defineTool=x=>x;';
const hook=registerHooks({resolve(id,c,n){return id==='@deepseek-ai/dsh-tools'?{url:fake,shortCircuit:true}:n(id,c);}});
const {registerOcrTools}=await import('../src/toolkit/ocr-tools.js');hook.deregister();
const aid='a'.repeat(64), gen='a'.repeat(32), region='200,100,100,65';
const target={id:aid,name:'Synthetic',executablePath:'C:/SyntheticOnly/app.exe'};
const line=(t,x=212,y=115)=>({t,x,y,w:34,h:12});
let total=0;
async function run(label,name,args,recognize,check,{staticFrame=false,scoped=true,revokedOn=0}={}){
  const calls=[],frames=[],defs={},metrics=createPerfMetrics({enabled:true});let valid=true,seed=0;
  const binding=Symbol(),life=new AbortController();
  const provider={authorizeWindowRead:async()=>valid?target:null};
  if(scoped)provider.authorizeObservationBinding=async()=>valid?{identity:target,binding,signal:life.signal,current:()=>valid}:null;
  const vision=new VisionDaemon({ocrConcurrency:1,ocrWorkerFactory:()=>({running:true,stop(){},dispose(){},async call(q,timeout,options){
    options?.beforeSend?.();calls.push(q);assert(Number.isFinite(timeout)&&timeout>0);
    const result=recognize(q,calls.length); if(revokedOn===calls.length)valid=false;
    return {...result,...(q.roi?{roi:q.roi}:{})};
  }})});
  vision.captureWindowFresh=async(hwnd,opts)=>{
    opts.beforeSend();const i=frames.length+1;frames.push(opts);
    const hash=staticFrame?'a'.repeat(16):i.toString(16).padStart(16,'0');
    const unchanged=opts.expectedHash===hash;
    return {ok:true,method:'wgc',fresh:true,hwnd,leaseId:opts.lease.id,sessionGeneration:gen,sequence:i,
      hashScheme:'wgc-bgra-mix64-v1',hash,width:800,height:400,rect:{x:0,y:0,w:800,h:400},
      ...(unchanged?{unchanged:true}:{imageWidth:800,imageHeight:400,pngBase64:'c3ludGhldGlj'})};
  };
  vision.releaseFreshWindow=async()=>{};
  const initialVersion=vision.frameVersion(42);
  registerOcrTools({get:n=>n==='cuaAccess'?provider:null,tools:{register:d=>{defs[d.name]=d;return ()=>{};}}},{
    vision,metrics,store:{step(){}},images:{project(){}},stateCache:new Map()});
  try{
    const result=await defs[name].execute({appHandle:'h',windowId:'42',region,timeoutMs:700,intervalMs:100,
      waitTimeoutMs:700,pollMs:100,...args},{agent:{id:'synthetic'},signal:new AbortController().signal});
    seed=vision.scopedFrames.size;
    assert.equal(vision.sparseCache.size,0,'a bound ROI wait never seeds the HWND cache');
    assert.equal(initialVersion !== vision.frameVersion(42),!!seed,'full fallback advances the version only when published');
    if(seed) assert(vision.scopedFrames.get(binding).scope.current(),'published full fallback must belong to the current frame');
    check({result,frames,calls,seed,stats:metrics.snapshot()});total++;console.log('PASS',label);
  }finally{vision.dispose();}
}
for(const name of ['computer_wait','computer_parse']){
  await run(name+' exact native ROI hit, global positions, no whole-window seed',name,
    name==='computer_wait'?{until:'text',text:'Ready'}:{waitText:'Ready'},
    q=>{assert(q.roi);const [left,top]=q.roi;return {ok:true,lines:[line('Ready',212-left,115-top)]};},
    ({result,seed,calls,stats})=>{
      assert.match(result,/新帧已识别到文字/);assert.match(result,/px=\(229,121\)/);assert.equal(seed,0);
      assert.equal(calls.length,1);assert.equal(stats.counters.ocrRoiHits,1);assert(!stats.counters.ocrFullFallbacks);
      for(const n of ['wait.authorize','wait.poll','wait.confirm'])assert(stats.phases[n].count>=1);
    });
}
await run('unchanged regional miss gets one bounded newly acquired full-image recheck','computer_wait',
  {until:'text',text:'Ready',timeoutMs:2400},q=>q.roi?{ok:true,lines:[]}:{ok:true,lines:[line('Ready')]},
  ({result,frames,calls,seed,stats})=>{assert.match(result,/新帧已识别到文字/);assert.equal(frames.length,4);
    assert.equal(calls.filter(x=>x.roi).length,1);assert.equal(calls.filter(x=>!x.roi).length,1);
    assert.equal(frames.at(-1).expectedHash,undefined);assert.equal(seed,1);assert.equal(stats.counters.ocrFullFallbacks,1);},{staticFrame:true});
await run('cropped/edge-clipped pseudo hits cannot succeed; fourth fresh frame checked in full','computer_parse',
  {waitText:'Ready',waitTimeoutMs:2400},q=>q.roi?{ok:true,lines:[line('Ready',1,47)]}:{ok:true,lines:[line('Ready')]},
  ({result,frames,calls,seed})=>{assert.match(result,/新帧已识别到文字/);assert.equal(frames.length,4);
    assert.deepEqual(calls.map(c=>!!c.roi),[true,true,true,false]);assert.equal(seed,1);});
await run('absence needs two distinct, readable, full new frames, no ROI shortcut','computer_wait',
  {until:'text_gone',text:'Ready',timeoutMs:2400},q=>{assert(!q.roi);return {ok:true,lines:[line('Panel')]};},
  ({result,frames,calls,seed})=>{assert.match(result,/连续两帧全窗 OCR 均未识别/);assert.equal(frames.length,2);
    assert.equal(calls.length,2);assert.equal(seed,1);assert(frames.every(x=>!x.expectedHash));},{staticFrame:true});
for(const [n,report] of [['empty',{}],['outside only',{lines:[line('Panel',600,300)]}],
  ['partial',{partial:true,lines:[line('Panel')]}],['truncated',{truncated:true,lines:[line('Panel')]}]]){
  await run(n+' full scan never proves absence','computer_wait',{until:'text_gone',text:'Ready',timeoutMs:500},
    q=>{assert(!q.roi);return {ok:true, ...report};},({result,seed})=>{assert.match(result,/未取得.*新帧证据/);assert.equal(seed,0);},{staticFrame:true});
}
await run('revoking during ROI OCR suppresses old result and never seeds cache','computer_wait',
  {until:'text',text:'Ready'},q=>({ok:true,lines:[line('Ready',212-q.roi[0],115-q.roi[1])]}),
  ({result,seed})=>{assert(!result.includes('新帧已识别到文字'));assert.equal(seed,0);},{revokedOn:1});
{
  const calls=[];
  const vision=new VisionDaemon({ocrConcurrency:1,ocrWorkerFactory:()=>({
    running:true,stop(){},dispose(){},async call(q){calls.push(q);return {ok:true,roi:q.roi,roiHash:q.expectedRoiHash==='1'.repeat(16)?q.expectedRoiHash:'2'.repeat(16)};}
  })});
  try {
    const cap={width:800,height:400,imageWidth:800,imageHeight:400,pngBase64:'c3ludGhldGlj'};
    const first=await vision.hashWindowRegion(cap,{region:{x:200,y:100,w:100,h:65,relative:false},timeoutMs:100});
    assert.equal(first.ok,true);assert.equal(first.roiHash,'2'.repeat(16));
    assert.equal(calls[0].roiHashMode,true);assert.equal(calls[0].expectedRoiHash,'0000000000000000');
    assert.deepEqual(calls[0].roi,[200,100,100,65]);
    const same=await vision.hashWindowRegion(cap,{region:{x:200,y:100,w:100,h:65,relative:false},expectedHash:first.roiHash,timeoutMs:100});
    assert.equal(same.ok,true);assert.equal(same.roiHash,'2'.repeat(16));assert.equal(calls[1].expectedRoiHash,first.roiHash);
    assert.equal(same.unchanged,true);
    console.log('PASS region hash uses existing B64RH crop protocol without OCR rows');
  } finally {vision.dispose();}
}
console.log(total+' strict ROI wait scenarios passed');
