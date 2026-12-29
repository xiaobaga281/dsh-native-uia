// Only synthetic in-memory inputs; never captures the user's desktop, calls a model, or writes an image.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { deflateSync,inflateSync,crc32 } from 'node:zlib';
import { mkdtempSync,writeFileSync,readdirSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOcrLines, formatOcrRows, textMatchScore, compileTextMatch } from '../src/vision-format.js';
import { enrichSparseState } from '../src/vision-enrich.js';
import { createObservationResults, REF_MISS, atFrameVersion } from '../src/observation-results.js';
import { VisionDaemon } from '../src/vision-daemon.js';
import { windowImage } from '../src/window-image.js';
import { createImageReturn } from '../src/image-return.js';
const fake='data:text/javascript,export const defineTool=x=>x;';
const loader=registerHooks({resolve(id,c,n){return id==='@deepseek-ai/dsh-tools'?{url:fake,shortCircuit:true}:n(id,c);}});
const {registerOcrTools}=await import('../src/toolkit/ocr-tools.js');loader.deregister();
let checks=0;
async function test(n,f){await f();console.log('PASS',n);checks++;}
function chunk(tag,d){const a=Buffer.alloc(d.length+12);a.writeUInt32BE(d.length);a.write(tag,4);d.copy(a,8);a.writeUInt32BE(crc32(a.subarray(4,8+d.length)),8+d.length);return a;}
const makePng=()=>{const hdr=Buffer.alloc(13);hdr.writeUInt32BE(4);hdr.writeUInt32BE(2,4);hdr[8]=8;hdr[9]=6;
const px=Buffer.from([0,255,0,0,255,0,255,0,255,0,0,255,255,255,0,0,255,0,255,0,0,255,0,255,0,255,0,0,255,255,255,0,0,255]);
return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',hdr),chunk('IDAT',deflateSync(px)),chunk('IEND',Buffer.alloc(0))]).toString('base64');};
const lines=Array.from({length:80},(_,i)=>({text:'row '+i,cx:(i%3)+0.25,cy:1}));
let ncap=0, nowVersion='0:0', permitted=true, token=Symbol(), controller=new AbortController(), duringRead;
const app={id:'a'.repeat(64),name:'Synth',executablePath:'C:/fake/fixture.exe'};
const provider=()=>({
  authorizeWindowRead:async()=>permitted?app:undefined,
  authorizeObservationBinding:async()=>{if(!permitted)return;const saved=token,sig=controller.signal;if(duringRead)await duringRead();
  return {identity:app,binding:saved,signal:sig,current:()=>permitted&&saved===token&&!sig.aborted};}});
let p=provider();const defs={},sent=[];
const ctx={get:(k)=>k==='cuaAccess'?p:undefined,tools:{register:d=>{defs[d.name]=d;return ()=>{};}}};
const cap={method:'wgc',width:8,height:4,imageWidth:4,imageHeight:2,pngBase64:makePng(),ms:1};
const vision={frameVersion:()=>nowVersion,captureAndOcr:async()=>{ncap++;return {ok:true,cap,ocr:{ok:true,lines,ms:2}};}};
const scratch=mkdtempSync(join(tmpdir(),'yuping-observation-synthetic-'));
const stateCache=new Map();
const off=registerOcrTools(ctx,{vision,stateCache,captureDir:scratch,store:{step(){}},images:{project(){},attachBase64:async(_e,b,o)=>()=>{sent.push({png:Buffer.from(b,'base64'),opt:o});return true;}}});
const agent={id:'user-A'},exec={agent,callId:'C'},common={windowId:'31',appHandle:'H'};
const doParse=(args={},ex=exec)=>defs.computer_parse.execute({...common,...args},ex);
const ref=text=>text.match(/obs_[0-9a-f-]{36}/)?.[0];
let id;
await test('parse defaults to 25/80 with truthful count; full is 80; minimal exposes no rows; live offset is supported',async()=>{
  const compact=await doParse(); id=ref(compact);assert.ok(id);assert.equal(compact.split('\n').filter(x=>x.startsWith('#')).length,25);assert.match(compact,/25\/80/);
  assert.equal((await doParse({detail:'full'})).split('\n').filter(x=>x.startsWith('#')).length,80);
  assert.doesNotMatch(await doParse({detail:'minimal'}),/^#\d/m);assert.match(await doParse({offset:50,maxLines:2}),/#51 "row 50"/);
  assert.equal(sent.length,0);
});
await test('historical pagination, query and diff are local, no image, no new frame, never described as input proof',async()=>{
  const prev=ncap;const found=await doParse({observation:id,query:'row 65'});
  assert.match(found,/row 65/);assert.match(found,/非实时/);assert.equal(ncap,prev);
  assert.match(await doParse({observation:id,offset:71,maxLines:2}),/#72 "row 71"/);
  lines[3].text='Updated';const next=ref(await doParse()); assert.ok(next);
  const diff=await doParse({observation:next,diffFrom:id});assert.match(diff,/Updated/);assert.match(diff,/row 3"/);
  assert.equal(await doParse({observation:id,includeImage:true}),REF_MISS);
});
await test('separate agent object, profile/provider, window/handle, revoked permission and window rebind cannot read a previously issued ref',async()=>{
  assert.equal(await doParse({observation:id},{agent:{id:agent.id}}),REF_MISS);
  for(const extra of [{windowId:'91'},{appHandle:'J'}])assert.equal(await doParse({observation:id,...extra}),REF_MISS);
  const orig=p; p=provider();assert.equal(await doParse({observation:id}),REF_MISS);p=orig;
  permitted=false;assert.equal(await doParse({observation:id}),REF_MISS);permitted=true;
  controller.abort();controller=new AbortController();token=Symbol();
  assert.equal(await doParse({observation:id}),REF_MISS);
  const fresh=ref(await doParse());token=Symbol();assert.equal(await doParse({observation:fresh}),REF_MISS);
  const before=ref(await doParse());nowVersion='0:1';assert.equal(await doParse({observation:before}),REF_MISS);
  const race=ref(await doParse());duringRead=async()=>{token=Symbol();};assert.equal(await doParse({observation:race}),REF_MISS);duringRead=null;
  const noScope=p;p={authorizeWindowRead:async()=>app};assert.equal(ref(await doParse()),undefined);assert.equal(await doParse({observation:race}),REF_MISS);p=noScope;
});
await test('bounded history: expiry from capture start, eviction, no truncation masquerading as full, dispose',()=>{
  let t=1;const h=createObservationResults({now:()=>t});const scope={current:()=>true,signal:new AbortController().signal};
  const one=h.remember(scope,cap,lines,{start:t});assert.ok(one);t+=20000;assert.equal(h.read(one,scope),REF_MISS);
  assert.equal(h.remember(scope,cap,lines,{start:1}),null);
  const ids=Array.from({length:25},()=>h.remember(scope,cap,lines,{start:t}));assert.equal(h.read(ids[0],scope),REF_MISS);
  assert.equal(h.remember(scope,cap,Array(500).fill(lines[0]),{start:t}),null);
  assert.equal(h.remember(scope,cap,[{text:'x'.repeat(1000),cx:1,cy:1}],{start:t}),null);
  h.clear();assert.equal(h.read(ids.at(-1),scope),REF_MISS);
});
await test('window ROI: exact cropped pixels under scaling; unsupported/empty crop never sends full image',async()=>{
  const text=await doParse({region:'2,0,4,4',includeImage:true});assert.match(text,/附请求区域裁剪图/);assert.equal(sent.length,1);
  const {png,opt}=sent[0];assert.equal(png.readUInt32BE(16),2);assert.equal(png.readUInt32BE(20),2); assert.equal(opt.width,2);
  const idx=png.indexOf('IDAT');const data=inflateSync(png.subarray(idx+4,idx+4+png.readUInt32BE(idx-4)));
  assert.deepEqual([...data],[0,0,255,0,255,0,0,255,255,0,0,255,0,255,0,0,255,255]);
  assert.equal(await windowImage({...cap,pngBase64:'broken'}, {x:1,y:0,w:2,h:1}),null);
  assert.equal(await windowImage(cap, {x:100,y:100,w:1,h:1}),null);
});
await test('pending images cannot leak to other agent or replay using original vs cloned exec',async()=>{
  const ir=createImageReturn({get:n=>n==='llm'?{resolveModelInfo:()=>({inputModalities:['image']})}:n==='attachments'?{saveImage:()=>({attachmentId:'id'})}:null});
  const s={callId:'same',agent:{options:{model:'m',provider:'p'}}};const o={isError:false,content:[]};
  assert(await ir.attachBase64(s,cap.pngBase64));assert.equal(ir.project({...s,agent:{...s.agent}},o),undefined);
  assert.equal(ir.project({...s},o),undefined);assert.equal(ir.project(s,o)?.length,1);assert.equal(ir.project(s,o),undefined);
});
await test('revoking while current OCR or SoM is pending never publishes old text/image/path',async()=>{
  const prev=vision.captureAndOcr;vision.captureAndOcr=async(...a)=>{const r=await prev(...a);token=Symbol();return r;};
  assert.doesNotMatch(await doParse(),/row 0|obs_/);
  assert.doesNotMatch(await defs.computer_find.execute({...common,query:'row'},exec),/row 0|视觉定位/); vision.captureAndOcr=prev;
  vision.captureWindow=async()=>cap;
  vision.annotateBase64=async(_b,path)=>{writeFileSync(path,Buffer.from(cap.pngBase64,'base64'));token=Symbol();return {ok:true,annotated:true,lines};};
  assert.doesNotMatch(await defs.computer_annotate.execute(common,exec),/row 0|Set-of-Mark|\.png/);
  assert.deepEqual(readdirSync(scratch),[]);
});
await test('prepared and one-off query ranking preserve exact, compact, prefix, substring, tokens and misses',()=>{
  for(const [q,t,n] of [
    [' 保存 ','保存',1],['Info','In-fo',.95],['页面','页面 A',.93],['a','ba!',.9],['A B','Open A/B',.82],
    ['New Doc','Doc (create New)',.7],['é','e\u0301',0],['🐋','🐋',1],['!',null,0],['missing','absent',0]
  ]){assert.equal(textMatchScore(q,t),n);assert.equal(compileTextMatch(q)(t),n);}
});
await test('cached find: actual native names beat help/value/prefix hits; selected rows are bounded and stable, never click targets',async()=>{
  const save=vision.captureAndOcr; let binding;
  vision.captureAndOcr=async(_h,o)=>{binding=o.scope;return {ok:true,cap,ocr:{ok:true,lines:[],ms:0}};};
  const find=(query,args={})=>defs.computer_find.execute({...common,query,...args},exec);
  try {
    const q='保存 "A"', quoted=JSON.stringify(q);
    const tree=['- [42/0] Window "Draft"',
      '- [42/1] Edit "Earlier" = '+quoted,
      '- [42/2] Text "First" helpText='+quoted,
      '- [42/3] Button '+JSON.stringify(q+' As'),
      '- [42/4] Button focused '+quoted+' helpText="primary"',
      '- [42/5] MenuItem '+quoted,
      '- [42/6] Text helpText='+quoted,
      '- [42/7] Text "Legacy target hint"'].join('\r\n');
    await find(q);
    const cached={ts:Date.now(),binding,tree};
    stateCache.set(agent.id,new Map([[common.windowId,cached]]));
    const top=await find(q,{maxResults:1});assert.match(top,/\[42\/4\] Button focused/);
    assert.doesNotMatch(top,/\[42\/[12356]\]|win\.click/);
    const tied=await find(q,{maxResults:2});assert.match(tied,/\[42\/4\][^\n]+\n[^\n]+\[42\/5\]/);
    assert.doesNotMatch(tied,/win\.click/);
    assert.match(await find('legacy target'),/\[42\/7\]/);
    assert.match(await find('not present'),/无可用匹配/);
    let reads=0;Object.defineProperty(cached,'tree',{get(){reads++;return tree;}});
    const minimal=await find(q,{detail:'minimal'});
    assert.equal(reads,0);assert.match(minimal,/不检索历史树/);
    assert.doesNotMatch(minimal,/UIA：无可用匹配|\[42\/|win\.click/);
    cached.ts-=21_000;const stale=await find(q);assert.equal(reads,0);assert.doesNotMatch(stale,/\[42\/|win\.click/);
  } finally {stateCache.clear();vision.captureAndOcr=save;}
});
await test('scoped changed-hash image: ordinary parse/find/sparse reuse one capture, preserve same-hash and conservative legacy fallback',async()=>{
  async function exercise(mode, fault='changed') {
    const v=new VisionDaemon({cacheTtlMs:100,ocrConcurrency:1}), sig=new AbortController(), binding=Symbol();
    const localApp={...app}, calls={capture:[],ocr:[],strict:0};
    let allowed=true, reads=0;
    // Register the actual public OCR tool facade and use the actual VisionDaemon. Only
    // the resident helpers' JSON request/response boundary is synthetic.
    let p;
    const local={
      authorizeWindowRead:async()=>allowed?localApp:undefined,
      authorizeObservationBinding:async()=>{
        reads++;if (['replacedAtPublish','incompatibleAtPublish'].includes(fault) && reads===2) replace(fault.startsWith('incompatible'));
        return allowed?{identity:localApp,binding,signal:sig.signal,current:()=>allowed}:undefined;
      },
    };
    p=local;
    const localDefs={}, localCtx={get:k=>k==='cuaAccess'?p:undefined,tools:{register:d=>{localDefs[d.name]=d;return ()=>{};}}};
    const scope=atFrameVersion(v,{grantCurrent:()=>allowed&&p===local&&!sig.signal.aborted,identity:localApp,agent,provider:local,app:localApp.id,
      handle:common.appHandle,window:common.windowId,binding,signal:sig.signal},v.frameVersion(Number(common.windowId)));
    const h=Number(common.windowId), hashA='a'.repeat(16), hashB='b'.repeat(16), hashC='c'.repeat(16);
    const oldCap={...cap,ok:true,hwnd:h,hash:hashA,rect:{x:-2,y:1,w:cap.width,h:cap.height}};
    const makeResult=text=>({ok:true,lines:[{text,x:1,y:0,w:2,h:1,cx:2,cy:0.5}],ms:1});
    const options={lang:'auto',maxDim:1600,upscale:2,keepImage:false};
    assert(v.seedScopedFrame(scope,h,{...options,cap:oldCap,ocr:makeResult('Old')}));
    v.scopedFrames.get(binding).at-=5000;
    function replace(incompatible=false){ assert(v.seedScopedFrame(scope,h,{...options,lang:incompatible?'other':'auto',cap:{...oldCap,hash:hashC},ocr:makeResult(incompatible?'Unrelated':'Changed newer')})); }
    v.wgc.call=async payload=>{
      calls.capture.push(payload);
      const frame={ok:true,method:'wgc',width:cap.imageWidth,height:cap.imageHeight,
        rect:{x:-2,y:1,w:cap.width,h:cap.height},hash:hashB,pngBase64:cap.pngBase64};
      if(calls.capture.length===1 && payload.expectedHash){
        switch(fault){
          case 'same':return {ok:true,unchanged:true,hash:hashA};
          case 'wrongHashUnchanged':return {ok:true,unchanged:true,hash:hashB};
          case 'legacy':delete frame.hash;break;
          case 'printwindow':frame.method='printwindow';break;
          case 'missingPng':delete frame.pngBase64;break;
          case 'truncatedPng':frame.pngBase64=frame.pngBase64.slice(0,-24);break;
          case 'badDimensions':frame.width++;break;
          case 'badRect':frame.rect.x=NaN;break;
          case 'incompatibleBeforeOcr':replace(true);break;
          case 'sameHashWithPng':frame.hash=hashA;break;
          case 'capError':return {ok:false,error:'synthetic capture error'};
          case 'replacedBeforeOcr':replace();break;
          case 'revokedAfterCap':allowed=false;sig.abort();break;
          case 'versionAfterCap':v.invalidateCache(h);break;
        }
      }
      return frame;
    };
    const realCapture=v.captureWindow.bind(v);
    v.captureWindow=async (target,opts)=>{const value=await realCapture(target,opts);if(fault==='wrongHwnd' && opts.expectedHash)return {...value,hwnd:target+1};return value;};
    v.ocr.call=async payload=>{
      calls.ocr.push(payload);
      assert.equal(payload.lang,'auto');assert.equal(payload.upscale,2);
      if(fault==='ocrError')return {ok:false,error:'Synthetic OCR failed'};
      if(fault==='replacedDuringOcr')replace();
      if(fault==='incompatibleDuringOcr')replace(true);
      if(fault==='versionDuringOcr')v.invalidateCache(h);
      if(fault==='revokedDuringOcr'){allowed=false;sig.abort();}
      return {ok:true,lines:[{text:'Changed',x:1,y:0,w:2,h:1}]};
    };
    v.captureWindowFresh=async (number,{lease})=>{
      calls.strict++;assert.equal(number,h);
      return {...oldCap,ok:true,fresh:true,hwnd:h,leaseId:lease.id,hash:hashB,hashScheme:'wgc-bgra-mix64-v1',
        sessionGeneration:'d'.repeat(32),sequence:1};
    };
    v.releaseFreshWindow=async()=>true;
    const offs=registerOcrTools(localCtx,{vision:v,stateCache:new Map(),captureDir:scratch,store:{step(){}},
      images:{project(){},protect(){},finalize(){},attachBase64:async()=>()=>true}});
    const raw={tree:'Pane',windowId:common.windowId};
    try {
      const args={...common,...(mode==='find' || mode==='strict'?{query:'Changed'}:{})};
      const invoke=async()=>mode==='sparse'?enrichSparseState(v,{method:'getState',params:{windowId:common.windowId}},raw,
        {scope,current:()=>scope.current(),confirm:async()=>{if(['replacedAtPublish','incompatibleAtPublish'].includes(fault))replace(fault.startsWith('incompatible'));return scope.current()}}):
        localDefs[mode==='parse'||mode==='image'?'computer_parse':'computer_find'].execute({...args,...(mode==='strict'?{fresh:true}:mode==='image'?{includeImage:true}:{})},exec);
      const outputs=fault==='parallel'?await Promise.all([invoke(),invoke()]):[await invoke()];
      const value=outputs[0].tree??outputs[0];
      if(fault==='parallel')for(const out of outputs)assert.match(out.tree??out,/Changed/,'both compatible concurrent reads settle normally');
      const seed=v.scopedFrames.get(binding);
      return {value,calls,seed:seed?.ocr?.lines?.[0]?.text};
    } finally {offs.forEach(f=>f());v.dispose();}
  }
  for(const mode of ['parse','find','sparse']){
    const changed=await exercise(mode);
    assert.equal(changed.calls.capture.length,1);assert.equal(changed.calls.ocr.length,1);
    assert.equal(changed.calls.capture[0].expectedHash,'a'.repeat(16));
    assert.equal(changed.calls.ocr[0].base64,cap.pngBase64);
    assert.match(changed.value,/Changed/);assert.doesNotMatch(changed.value,/Old|win\.click|可验证采帧凭据/);
    assert.equal(changed.seed,'Changed');
    const same=await exercise(mode,'same');
    assert.equal(same.calls.capture.length,1);assert.equal(same.calls.ocr.length,0);assert.equal(same.seed,'Old');
    for(const f of ['wrongHashUnchanged','legacy','printwindow','missingPng','truncatedPng','badDimensions','badRect','wrongHwnd','sameHashWithPng','capError']){
      const old=await exercise(mode,f);assert.match(old.value,/Changed/,mode+':'+f);
      assert.equal(old.calls.capture.length,2,mode+':'+f);assert.equal(old.calls.ocr.length,1);assert.equal(old.seed,'Changed');
    }
    for(const f of ['replacedBeforeOcr','replacedDuringOcr','replacedAtPublish']){
      const ok=await exercise(mode,f);assert.match(ok.value,/Changed newer/,mode+':'+f);
      assert.equal(ok.seed,'Changed newer');assert.equal(ok.calls.capture.length,1);assert.equal(ok.calls.ocr.length,f==='replacedBeforeOcr'?0:1);
      assert.doesNotMatch(ok.value,/win\.click|可验证采帧凭据/);
    }
    const two=await exercise(mode,'parallel');
    assert.equal(two.calls.capture.length,1,mode+': one shared pixel check');
    assert.equal(two.calls.capture[0].expectedHash,'a'.repeat(16));
    assert.equal(two.calls.ocr.length,1,mode+': one recognition of the changed frame');
    assert.equal(two.seed,'Changed');
    for(const f of ['revokedAfterCap','versionAfterCap','incompatibleBeforeOcr','incompatibleDuringOcr','incompatibleAtPublish','versionDuringOcr','revokedDuringOcr','ocrError']){
      const bad=await exercise(mode,f);
      assert.doesNotMatch(bad.value,/Changed.*px=|Old.*px=|win\.click/,mode+':'+f);
      assert.notEqual(bad.seed,'Changed');assert.equal(bad.calls.capture.length,1,mode+':'+f);
      const expectedOcr=['revokedAfterCap','versionAfterCap','incompatibleBeforeOcr'].includes(f)?0:1;
      assert.equal(bad.calls.ocr.length,expectedOcr,mode+':'+f);
      if(f.startsWith('incompatible'))assert.equal(bad.seed,'Unrelated',mode+':'+f);
    }
  }
  const image=await exercise('image');assert.equal(image.calls.capture.length,1);assert.equal(image.calls.capture[0].expectedHash,undefined);assert.equal(image.calls.ocr.length,1);assert.match(image.value,/Changed/);
  const strict=await exercise('strict');
  assert.equal(strict.calls.strict,1);assert.equal(strict.calls.capture.length,0);assert.equal(strict.calls.ocr.length,1);
  assert.match(strict.value,/可验证采帧凭据/);
});
await test('find: precise click suggestion requires a strict newly composed WGC receipt, legacy is candidate only',async()=>{
  const orig={captureAndOcr:vision.captureAndOcr, captureWindowFresh:vision.captureWindowFresh, releaseFreshWindow:vision.releaseFreshWindow,ocrWindowFrame:vision.ocrWindowFrame};
  const find=(args={})=>defs.computer_find.execute({...common,query:'Target',fresh:true,...args},exec);
  let rows,extra={},last,wasSent=0,strictSent=0,mode='strict',releases=[];
  vision.captureAndOcr=async(_h,o)=>{last=o;o.beforeSend();wasSent++;return {ok:true,cap:{...cap,method:mode==='print'?'printwindow':cap.method},ocr:{ok:true,lines:rows,...extra}};};
  vision.captureWindowFresh=async(h,o)=>{o.beforeSend();strictSent++;
    if(mode==='legacy'||mode==='print')return {ok:false,code:'no_fresh_frame'};
    if(mode==='old')return {ok:false,code:'fresh_capture_unavailable'};
    if(mode==='identity')return {ok:false,code:'unverified_identity'};
    if(mode==='changed')return {ok:false,code:'window_changed'};
    if(mode==='rejected')return {ok:false,code:'no_fresh_frame',proofRejected:true};
    return {ok:true,...cap,fresh:true,hwnd:mode==='wrong'?h+1:h,leaseId:o.lease.id,
      sessionGeneration:'b'.repeat(32),sequence:1,hashScheme:'wgc-bgra-mix64-v1',hash:'a'.repeat(16)};};
  vision.releaseFreshWindow=async id=>{releases.push(id);};
  vision.ocrWindowFrame=async(_cap,o)=>{o.beforeSend();return {ok:true,lines:rows,...extra};};
  const item=(text,cx=1,cy=1)=>({text,cx,cy});
  try {
    rows=[item('Target')];assert.match(await find(),/win\.click\(\[250,500\]/);assert.equal(strictSent,1);assert.equal(wasSent,0);assert.equal(releases.length,1);
    assert.doesNotMatch(await find({fresh:false}),/win\.click/);assert.ok(last.scope?.current());
    stateCache.set(agent.id,new Map([[common.windowId,{ts:Date.now(),binding:last.scope,tree:'Old UIA Target control'}]]));
    assert.match(await find({fresh:false}),/Old UIA Target control/);
    const current=await find();assert.doesNotMatch(current,/Old UIA Target control/);assert.match(current,/win\.click/);
    assert.doesNotMatch(await find({detail:'minimal'}),/win\.click/);
    rows.push(item('Target',3));assert.match(await find({maxResults:1}),/仅候选/);assert.doesNotMatch(await find({maxResults:1}),/win\.click/);
    assert.match(await find({region:'0,0,3,4'}),/win\.click\(\[250,500\]/);
    for(const denied of [[item('Target extra')],[item('Target'),item('Target extra')],[item('Target',Infinity)],[item('Other')]]){rows=denied;assert.doesNotMatch(await find(),/win\.click/);}
    rows=[item('Target')];extra={partial:true};assert.doesNotMatch(await find(),/win\.click/);
    for(const box of [{},{x:null,y:0,w:1,h:1},{x:0,y:0,w:0,h:1},{x:0,y:NaN,w:1,h:1}]){
      extra=parseOcrLines({ok:true,lines:[{text:'Target',...box}]});rows=extra.lines;const out=await find();
      assert.match(out,/Target.*无可用坐标/);assert.doesNotMatch(out,/win\.click|px=|rel=/);
    }
    extra=parseOcrLines({ok:true,lines:[{text:'Target',x:0,y:0,w:2,h:2}]});rows=extra.lines;assert.match(await find(),/win\.click/);
    for(const m of ['legacy','print','old']){mode=m;const before=wasSent,out=await find();assert.match(out,/未取得可验证的新合成帧/);assert.match(out,/Target/);assert.doesNotMatch(out,/win\.click/);assert.equal(wasSent,before+1);}
    for(const m of ['identity','changed','rejected','wrong']){mode=m;const before=wasSent,out=await find();assert.doesNotMatch(out,/视觉定位|win\.click/);assert.equal(wasSent,before);}
    assert.equal(releases.length,strictSent);
  } finally {Object.assign(vision,orig);stateCache.clear();}
});
await test('find: native word boxes separate merged controls; repeated labels, CJK spans, readback and provenance',async()=>{
  // Recorded WinRT geometry from synthetic (not desktop) toolbar PNGs. No model
  // or real input. Keep both screen-data output and a separate receiver's readback.
  const toolbar={
    ok:true, lines:[{text:'Open Save CanceI',x:34,y:70,w:231,h:27}],
    words:[{t:'Open',x:34,y:72,w:62,h:25},{t:'Save',x:118,y:72,w:51,h:19},{t:'CanceI',x:191,y:70,w:74,h:20}]
  };
  const duplicate={ok:true,lines:[{text:'Save Save Close',x:34,y:70,w:206,h:21}],
    words:[{t:'Save',x:34,y:72,w:51,h:19},{t:'Save',x:107,y:72,w:51,h:19},{t:'Close',x:180,y:70,w:60,h:20}]};
  const chinese={ok:true,lines:[{text:'打开 保存 取消',x:33,y:68,w:195,h:25}],
    words:[{t:'打',x:33,y:68,w:26,h:24},{t:'开',x:59,y:68,w:26,h:24},
      {t:'保',x:105,y:68,w:26,h:24},{t:'存',x:132,y:68,w:26,h:24},
      {t:'取',x:177,y:68,w:26,h:24},{t:'消',x:204,y:68,w:24,h:25}]};
  const phrase={ok:true,lines:[{text:'Search all Open file Cancel',x:34,y:70,w:328,h:27}],
    words:[{t:'Search',x:34,y:70,w:74,h:20},{t:'all',x:118,y:70,w:23,h:20},{t:'Open',x:163,y:72,w:62,h:25},
      {t:'file',x:233,y:70,w:33,h:20},{t:'Cancel',x:288,y:70,w:74,h:20}]};
  const original = {captureAndOcr:vision.captureAndOcr,captureWindowFresh:vision.captureWindowFresh,releaseFreshWindow:vision.releaseFreshWindow,
    ocrWindowFrame:vision.ocrWindowFrame};
  const testCap={...cap,width:1800,height:360,imageWidth:900,imageHeight:180};
  let raw=toolbar, mode='strict', strictCount=0, ordinaryCount=0, ocrCount=0,released=0;
  const find=(query,args={})=>defs.computer_find.execute({...common,query,fresh:true,...args},exec);
  vision.captureWindowFresh=async(h,o)=>{
    o.beforeSend();strictCount++;
    if(mode==='legacy')return {ok:false,code:'fresh_capture_unavailable'};
    if(mode==='wrong')return {ok:true,...testCap,fresh:true,hwnd:h+1,leaseId:o.lease.id,
      sessionGeneration:'b'.repeat(32),sequence:1,hashScheme:'wgc-bgra-mix64-v1',hash:'a'.repeat(16)};
    return {ok:true,...testCap,fresh:true,hwnd:h,leaseId:o.lease.id,
      sessionGeneration:'b'.repeat(32),sequence:1,hashScheme:'wgc-bgra-mix64-v1',hash:'a'.repeat(16)};
  };
  vision.releaseFreshWindow=async()=>{released++;};
  vision.ocrWindowFrame=async(_frame,o)=>{
    o.beforeSend();ocrCount++;
    if(mode==='revoked')token=Symbol();
    return {...parseOcrLines(raw),ms:2};
  };
  vision.captureAndOcr=async(_h,o)=>{
    o.beforeSend();ordinaryCount++;
    return {ok:true,cap:testCap,ocr:{...parseOcrLines(raw),ms:2}};
  };
  const pointRows=output=>[...output.matchAll(/^#\d+ .*?px=\((\d+),(\d+)\)/gm)].map(m=>m.slice(1).map(Number));
  const wholeLine=(source,q,opts={})=>formatOcrRows(parseOcrLines(source).lines,testCap,{query:q,...opts});
  try{
    const old=wholeLine(toolbar,'Open');
    assert.match(old.rows[0],/px=\(300,168\)/);
    const before=ordinaryCount, out=await find('Open');
    assert.match(out,/新帧：已取得本次请求/);
    assert.match(out,/"Open".*px=\(130,170\).*rel=\(72,472\).*词框候选/);
    assert.match(out,/仅候选/);assert.doesNotMatch(out,/win\.click/);
    assert.equal(strictCount,1);assert.equal(ocrCount,1);assert.equal(released,1);assert.equal(ordinaryCount,before);
    // Separate, purely in-memory synthetic hit receiver and independent readback.
    // The old whole-line candidate lands on the Save control, the refined point on Open.
    const controls=[{name:'Open',left:50,right:210},{name:'Save',left:218,right:356},{name:'Cancel',left:364,right:548}];
    let uiValue='none', events=0;
    const simulateAuthorizedClick=([x,y])=>{const hit=y>=106&&y<204?controls.find(b=>x>=b.left&&x<b.right):null;if(hit){uiValue=hit.name;events++;}};
    const readback=()=>({value:uiValue,events});
    simulateAuthorizedClick(pointRows(old.rows[0])[0]);assert.deepEqual(readback(),{value:'Save',events:1});
    uiValue='none';events=0;simulateAuthorizedClick(pointRows(out)[0]);assert.deepEqual(readback(),{value:'Open',events:1});
    // One ROI can contain the entire left word but not the whole line center. Partial
    // overlap, even with the word center in the requested rectangle, is never a word hit.
    const roi=await find('Open',{region:'50,130,160,80'});
    assert.match(roi,/词框候选/);assert.deepEqual(pointRows(roi),[[130,170]]);
    const partial=await find('Open',{region:'120,130,60,80'});
    assert.doesNotMatch(partial,/^#\d/m);assert.doesNotMatch(partial,/win\.click/);
    const relative=await find('Open',{region:'rel:30,360,90,230'});
    assert.deepEqual(pointRows(relative),[[130,170]]);
    // Two complete identical words on one OCR line stay two candidates even when
    // maxResults only displays the first; never upgrade to a unique exact point.
    raw=duplicate;const both=await find('Save');
    assert.match(both,/OCR 命中 2 处/);assert.deepEqual(pointRows(both),[[120,164],[266,164]]);
    const limited=await find('Save',{maxResults:1});assert.match(limited,/2 处.*仅展示前 1 处/);
    assert.doesNotMatch(limited,/win\.click/);
    raw=chinese;const han=await find('保存');assert.deepEqual(pointRows(han),[[264,160]]);assert.match(han,/词框候选/);
    raw=phrase;assert.deepEqual(pointRows(await find('Open file')),[[430,168]]);
    // Word alignment does not invent a box for a substring, reordered words, or
    // a mismatched OCR character. No OCR-based auto-click instruction is added.
    for(const query of ['pen','file Open']) {const fuzzy=await find(query);assert.match(fuzzy,/行中心候选/);assert.doesNotMatch(fuzzy,/词框候选|win\.click/);}
    raw={ok:true,lines:[{text:'Open',x:20,y:25,w:40,h:18},{text:'file',x:20,y:52,w:30,h:18}],
      words:[{t:'Open',x:20,y:25,w:40,h:18},{t:'file',x:20,y:52,w:30,h:18}]};
    assert.doesNotMatch(await find('Open file'),/^#\d/m,'never join words across recognized lines');
    raw=toolbar;assert.doesNotMatch(await find('Cancel'),/^#\d/m);
    for(const damaged of [
      {...toolbar,words:undefined},
      {...toolbar,words:toolbar.words.slice(1)},
      {...toolbar,words:toolbar.words.map((w,i)=>i===0?{...w,w:0}:w)},
      {...toolbar,words:toolbar.words.map((w,i)=>i===0?{...w,x:-1}:w)},
      {...toolbar,words:toolbar.words.map((w,i)=>i===0?{...w,x:99999}:w)},
      {...toolbar,words:toolbar.words.map((w,i)=>i===0?{...w,t:'Other'}:w)},
      {...toolbar,lines:[...toolbar.lines,...toolbar.lines]},
      {...toolbar,partial:true},
      {...toolbar,words:Array(2049).fill(toolbar.words[0])},
    ]){
      raw=damaged;const candidate=await find('Open');
      assert.match(candidate,/行中心候选/);assert.doesNotMatch(candidate,/词框候选|win\.click/);
    }
    // A valid-looking native word outside the input image never yields a coordinate.
    raw={ok:true,lines:[{text:'Earlier Open',x:800,y:70,w:140,h:25}],
      words:[{t:'Earlier',x:800,y:70,w:70,h:24},{t:'Open',x:880,y:70,w:60,h:24}]};
    assert.match(await find('Open'),/无可用坐标/);
    raw=toolbar;
    assert.deepEqual(formatOcrRows(parseOcrLines(toolbar).lines,testCap),formatOcrRows(parseOcrLines({...toolbar,words:undefined}).lines,testCap),
      'parse/annotation/automatic sparse rows preserve original numbering and centers');
    const oldFrame=await find('Open',{fresh:false});assert.match(oldFrame,/词框候选/);assert.doesNotMatch(oldFrame,/win\.click/);
    mode='legacy';const legacy=await find('Open');assert.match(legacy,/未取得可验证的新合成帧/);assert.doesNotMatch(legacy,/win\.click/);
    mode='wrong';const noFallback=ordinaryCount;assert.doesNotMatch(await find('Open'),/视觉定位|词框候选/);assert.equal(ordinaryCount,noFallback);
    mode='revoked';assert.doesNotMatch(await find('Open'),/视觉定位|词框候选|px=/);
    assert.equal(strictCount,released,'every strict request releases its passive lease');
  }finally{Object.assign(vision,original);stateCache.clear();}
});
await test('sparse OCR and delayed image projections recheck the exact live grant at publication',async()=>{
  const raw={tree:'Pane',windowId:'31'};let valid=true;
  const out=await enrichSparseState({captureAndOcr:async(_h,o)=>{assert(o.privateRead);valid=false;return {ok:true,cap,ocr:{lines}};}},{method:'getState',params:{windowId:'31'}},raw,{current:()=>valid,confirm:async()=>valid});
  assert.equal(out,raw);
  const ir=createImageReturn({get:n=>n==='llm'?{resolveModelInfo:()=>({inputModalities:['image']})}:n==='attachments'?{saveImage:()=>({attachmentId:'old'})}:null});
  const e={callId:'guarded',agent:{options:{model:'m',provider:'p'}}};valid=true;
  assert(await ir.attachBase64(e,cap.pngBase64,{canPublish:()=>valid}));valid=false;
  assert.throws(()=>ir.project(e,{content:[{type:'text',text:'old text'}]}),{code:'YUPING_OBSERVATION_REVOKED'});
  valid=true;let discarded=0;const t={callId:'text-after-hook',agent:e.agent};
  const result={isError:false,value:'synthetic protected value',content:[{type:'text',text:'synthetic protected value'}]};
  ir.protect(t,()=>valid,()=>{discarded++;});
  assert.equal(ir.project(t,result),undefined);assert.equal(discarded,0);
  valid=false;assert.throws(()=>ir.finalize(t,result),{code:'YUPING_OBSERVATION_REVOKED'});
  valid=true;assert.throws(()=>ir.finalize(t,result),{code:'YUPING_OBSERVATION_REVOKED'});assert.equal(discarded,1);
  const t2={callId:'text-capability-off',agent:e.agent};
  ir.protect(t2,()=>true,()=>{discarded++;});
  assert.equal(ir.finalize(t2,{isError:true,content:[]}),undefined);assert.equal(discarded,2);
});
off.forEach(f=>f());rmSync(scratch,{recursive:true,force:true});console.log(checks+' synthetic compact-output groups passed');
