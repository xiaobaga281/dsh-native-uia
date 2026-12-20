// Exercise the actual VisionDaemon command encoder, LineDaemon FIFO and generation retirement
// with a synthetic stdio peer. This test never starts an EXE, captures a desktop or inputs anything.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { VisionDaemon } from '../src/vision-daemon.js';

const makeLease = (char) => ({ id:char.repeat(32), executablePath:'C:/Synthetic/Fixture.exe' });
const ga = 'a'.repeat(32), gb = 'b'.repeat(32), h = 'c'.repeat(16);
const decode = (parts) => ({ op:parts[0],hwnd:Number(parts[1]),maxDim:Number(parts[2]),
  timeout:Number(parts[3]),mode:parts[4],leaseId:parts[5],path:parts[6],prior:parts[7],seq:parts[8],
  expected:parts[9],attemptId:parts[10],resume:parts[11] });
const pending = (r,g=ga) => ({ ok:false, fresh:false, pending:true, code:'fresh_pending', hwnd:r.hwnd,
  leaseId:r.leaseId, attemptId:r.attemptId, attemptGeneration:g });
const fresh = (r,g=ga) => ({ ok:true, fresh:true, method:'wgc', hwnd:r.hwnd, leaseId:r.leaseId,
  sessionGeneration:g, ...(r.op === 'CAPV2TRY' ? {attemptId:r.attemptId} : {}), sequence:Number(r.seq || 0)+1,
  hash:h, hashScheme:'wgc-bgra-mix64-v1', rect:{x:0,y:0,w:640,h:480}, width:640,height:480 });
const waitFor = (p, timeout=2500) => {
  let timer; return Promise.race([p,new Promise((_,rej)=>{timer=setTimeout(()=>rej(new Error('fixture stalled')),timeout);})])
    .finally(()=>clearTimeout(timer));
};
function harness(fn,{old=false}={}) {
  const v = new VisionDaemon(), calls=[], children=[], phases=[], counts=[];
  v.metrics={elapsed:(...args)=>phases.push(args),increment:(...args)=>counts.push(args)};
  v.wgc.stage = false; // Never use the real user's cached helper location.
  Object.defineProperty(v.wgc,'available',{value:true});
  v.wgc.transport.spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 760 + children.length;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.killed = false; child.exitCode = null;
    child.kill=()=>{child.killed=true;child.exitCode=1;child.emit('exit',1);return true;};
    const emit = value=>{ if(!child.killed) child.stdout.write(JSON.stringify(value)+'\n'); };
    child.stdin=new Writable({write(chunk,enc,done){
      const r=decode(chunk.toString().trimEnd().split('|')); calls.push(r); fn(r,emit,child);
      done();
    }});
    children.push(child); setImmediate(()=>emit({ready:true,wgc:true,...(!old?{capV2Try:true}:{})}));
    return child;
  };
  return {v,calls,children,phases,counts};
}

// A is quiet initially. B proves its distinct window first, and A's retry keeps its native ticket.
{
  let announce, firstA;
  const sentA = new Promise(r=>{announce=r;});
  const x = harness((r,reply)=>{
    assert.equal(r.op,'CAPV2TRY'); assert.match(r.attemptId,/^[0-9a-f]{32}$/);
    assert.equal(r.mode,'hash'); assert.ok(r.timeout>0);
    if (r.hwnd===20) { assert.equal(r.resume,''); return reply(fresh(r,gb)); }
    if (!firstA) { firstA=r; announce(); return reply(pending(r)); }
    assert.equal(r.attemptId,firstA.attemptId);
    assert.equal(r.resume,ga);
    assert.ok(r.timeout < firstA.timeout);
    return reply(fresh(r));
  });
  try {
    let auth=0;
    const a=x.v.captureWindowFresh(10,{lease:makeLease('1'),mode:'hash',timeoutMs:600,recheck:async()=>{auth++;}});
    await waitFor(sentA);
    const b=x.v.captureWindowFresh(20,{lease:makeLease('2'),mode:'hash',timeoutMs:600});
    const results=await waitFor(Promise.all([a,b]));
    assert.ok(results.every(r=>r.ok&&r.fresh&&r.hash===h));
    assert.deepEqual(x.calls.map(r=>r.hwnd),[10,20,10]);
    assert.equal(auth,1);
    assert.equal(x.children.length,1); assert.equal(x.children[0].killed,false);
    assert.equal(x.phases.filter(([p])=>p==='wgc.queue').length,3);
    assert.equal(x.phases.filter(([p])=>p==='wgc.ipc').length,3);
    assert.equal(x.counts.length,0);
  } finally {x.v.dispose();}
}

// Reject forged / data-bearing pending, revocation, and reported rebound before output.
for (const [bad, expected] of [
  ['data','no_fresh_frame'], ['id','no_fresh_frame'], ['revoked','FRAME_INVALIDATED'], ['ticket','no_fresh_frame'],
  ['sequence','no_fresh_frame'],
]) {
  let n=0;
  const x=harness((r,reply)=>{
    n++;
    if (bad==='data') return reply({...pending(r),hash:h});
    if (bad==='id') return reply({...pending(r),attemptId:'f'.repeat(32)});
    if (n===1) return reply(pending(r));
    if (bad==='sequence') return reply({...fresh(r,ga),sequence:2});
    return reply(fresh(r,gb));
  });
  try {
    const res=await x.v.captureWindowFresh(30,{lease:makeLease('3'),mode:'hash',timeoutMs:250,recheck:()=>{
      if (bad==='revoked') throw Object.assign(new Error('test revoke'),{code:'FRAME_INVALIDATED'});
    }});
    assert.deepEqual([res.fresh,res.code],[false,expected],bad);
    assert.equal(n,['ticket','sequence'].includes(bad)?2:1,bad);
    assert.ok(!Object.hasOwn(res,'hash'));
  } finally {x.v.dispose();}
}

// A's short request deadline expires while a real queued write is outstanding. Its eventual
// valid-looking reply must be drained, not returned to A or misassociated with B.
{
  let started;
  const wireReady=new Promise(r=>{started=r;});
  let timer;
  const x=harness((r,reply)=>{
    if (r.hwnd===40) { started(); timer=setTimeout(()=>reply(fresh(r)),190); }
    else reply(fresh(r,gb));
  });
  try {
    const a=x.v.captureWindowFresh(40,{lease:makeLease('4'),mode:'hash',timeoutMs:90});
    await waitFor(wireReady);
    const b=x.v.captureWindowFresh(50,{lease:makeLease('5'),mode:'hash',timeoutMs:650});
    const ar=await a; assert.equal(ar.code,'transport_timeout'); assert.equal(ar.fresh,false);
    assert.equal((await x.v.captureWindowFresh(40,{lease:makeLease('4'),mode:'hash',timeoutMs:300})).code,'capture_in_progress');
    const br=await b; assert.ok(br.ok && br.hwnd===50);
    assert.equal(x.children[0].killed,false);
  } finally { clearTimeout(timer); x.v.dispose(); }
}

// A truly hung helper still retires its transport; a queued B cannot consume A's reply,
// and a fresh request can use a different actual child generation.
{
  const x=harness((r,reply)=>{if(r.hwnd!==60) reply(fresh(r));});
  try {
    const a=x.v.captureWindowFresh(60,{lease:makeLease('6'),mode:'hash',timeoutMs:350});
    while (x.calls.length === 0) await new Promise(r=>setImmediate(r));
    const b=x.v.captureWindowFresh(61,{lease:makeLease('7'),mode:'hash',timeoutMs:1900});
    const early=await a;
    assert.equal(early.code,'transport_timeout'); assert.equal(x.children[0].killed,false);
    const out=[early,await waitFor(b)];
    assert.ok(['transport_timeout','worker_unresponsive'].includes(out[1].code),JSON.stringify(out));
    assert.equal(x.calls.length,1); assert.ok(x.children[0].killed);
    assert.equal((await x.v.captureWindowFresh(62,{lease:makeLease('8'),mode:'hash',timeoutMs:650})).ok,true);
    assert.deepEqual(x.counts.filter(([k])=>k==='wgcRestarts').length,1);
  } finally{x.v.dispose();}
}

// Exercise pre-send authorization cancellation (aborts and throws before any race) and ensure
// there was no rejected orphan stop promise / command sent after cancellation.
{
  const x=harness(()=>assert.fail('pre-send abort dispatched a command'));
  try {
    const abort = new AbortController();
    const result = await x.v.captureWindowFresh(69,{lease:makeLease('9'),mode:'hash',signal:abort.signal,
      beforeSend:()=>{abort.abort();throw Object.assign(new Error('test revoke'),{code:'FRAME_INVALIDATED'});}});
    assert.equal(result.code,'FRAME_INVALIDATED');
    await new Promise(r=>setImmediate(r));
    const pre = await x.v.captureWindowFresh(69,{lease:makeLease('9'),mode:'hash',signal:abort.signal});
    assert.equal(pre.code,'FRAME_INVALIDATED');
    assert.equal(x.calls.length,0);
  } finally {x.v.dispose();}
}

// Positive legacy handshake compatibility; never downgrade a TRY-negative/invalid reply.
{
  const old=harness((r,reply)=>{assert.equal(r.op,'CAPV2');reply(fresh(r));},{old:true});
  try { assert.equal((await old.v.captureWindowFresh(70,{lease:makeLease('9'),mode:'hash'})).ok,true); }
  finally {old.v.dispose();}
  const x=harness((r,reply)=>{assert.equal(r.op,'CAPV2TRY');reply({ok:false,code:'bad_cmd'});});
  try { assert.ok(!(await x.v.captureWindowFresh(71,{lease:makeLease('d'),mode:'hash'})).ok);assert.equal(x.calls.length,1); }
  finally {x.v.dispose();}
}
console.log('PASS WGC TRY: A yields for B before verified retry; exact ticket and reauthorization; late reply drain, lost helper retirement and legacy negotiation.');
