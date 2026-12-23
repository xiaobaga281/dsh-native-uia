// Only synthetic in-memory inputs; never captures the user's desktop, calls a model, or writes an image.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { deflateSync,inflateSync,crc32 } from 'node:zlib';
import { mkdtempSync,writeFileSync,readdirSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOcrLines } from '../src/vision-format.js';
import { enrichSparseState } from '../src/vision-enrich.js';
import { createObservationResults, REF_MISS } from '../src/observation-results.js';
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
  assert.equal(ir.project({...s},o)?.length,1);assert.equal(ir.project(s,o),undefined);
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
await test('find: only one exact current rendered row can guide an official click; rankings are not locators',async()=>{
  const orig=vision.captureAndOcr,find=(args={})=>defs.computer_find.execute({...common,query:'Target',fresh:true,...args},exec);
  let rows,extra={},last,wasSent=0;
  vision.captureAndOcr=async(_h,o)=>{last=o;o.beforeSend();wasSent++;return {ok:true,cap,ocr:{ok:true,lines:rows,...extra}};};
  const item=(text,cx=1,cy=1)=>({text,cx,cy});
  try {
    rows=[item('Target')];assert.match(await find(),/win\.click\(\[250,500\]/);assert.equal(wasSent,1);assert.equal(last.scope,null);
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
  } finally {vision.captureAndOcr=orig;stateCache.clear();}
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
