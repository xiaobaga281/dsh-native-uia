// Reproduce the shared IPC parsing comparison; no desktop, native helper or user data.
// From any working directory: node path/to/ipc-benchmark.mjs > results.json
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import readline from 'node:readline';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

if(process.argv[2]==='--child'){
  // This private loopback worker only emits synthetic JSON and exits on stdin end.
  const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
  const payloads=new Map([4,8].map(m=>[m,'a'.repeat(m*1024*1024)]));
  for await(const line of input){
    const {id,miB}=JSON.parse(line), payload=payloads.get(miB);
    const body='{"id":'+id+',"payload":"'+payload+'"}\n';
    for(let i=0;i<body.length;i+=65536)
      if(!process.stdout.write(body.slice(i,i+65536)))await once(process.stdout,'drain');
  }
}else{
  const commit='40da7525351a61216ba2c87aaf783046859e3bcb';
  const expected='701b3a44e0b387107076aaa5a59b6a8288fa7b23c25c873ec3ff7c271582e62f';
  const root=fileURLToPath(new URL('../../../',import.meta.url));
  const source=join(root,'src/line-process.js');
  const old=execFileSync('git',['show',commit+':src/line-process.js'],{cwd:root});
  const hash=x=>createHash('sha256').update(x).digest('hex');
  assert.equal(hash(old),expected,'baseline source checksum');
  // No archived old source file is written.
  const {LineProcess:Before}=await import('data:text/javascript;base64,'+old.toString('base64'));
  const {LineProcess:After}=await import(pathToFileURL(source).href);
  const N=21;
  const stats=values=>{const s=[...values].sort((a,b)=>a-b);return {n:s.length,p50:s[Math.ceil(.5*s.length)-1],p95:s[Math.ceil(.95*s.length)-1],min:s[0],max:s.at(-1),samples:values};};
  const output={schema:1,baselineCommit:commit,baselineSha256:expected,sourceSha256:hash(readFileSync(source)),node:process.version,unit:'milliseconds',scope:'Shared LineProcess parser and local Node JSONL pipe only; no WGC/OCR/DSH/window operations.',direct:[],pipe:[]};

  function emitterSetup(Class){
    const child=new EventEmitter();
    child.exitCode=null;child.killed=false;
    child.stdout=new EventEmitter();child.stdout.setEncoding=enc=>assert.equal(enc,'utf8');
    child.stderr=new EventEmitter();child.stderr.setEncoding=()=>{};
    child.stdin={destroyed:false,writable:true,write(){},end(){}};child.kill=()=>{child.killed=true};
    let count=0,sum=0,errors=0;
    const t=new Class({spawnImpl:()=>child,onLine:value=>{count++;sum+=value.payload.length;},onNoise:()=>errors++});
    t.start('fixture',[],{});
    return {send(chunks){
      const count0=count,sum0=sum,start=performance.now();
      for(const chunk of chunks)child.stdout.emit('data',chunk);
      const ms=performance.now()-start;
      assert.equal(errors,0);assert.equal(t.buffer,'');
      return {ms,count:count-count0,sum:sum-sum0};
    }};
  }
  const a=emitterSetup(Before), b=emitterSetup(After);
  const split=(s,size)=>Array.from({length:Math.ceil(s.length/size)},(_,i)=>s.slice(i*size,(i+1)*size));
  const fixtures=[
    {name:'4MiB',count:1,payloadSize:4*1024*1024,chunk:65536},
    {name:'8MiB',count:1,payloadSize:8*1024*1024,chunk:65536},
    {name:'small-single',count:2000,payloadSize:48,chunk:0},
    {name:'small-batch',count:4000,payloadSize:48,chunk:65536},
    {name:'small-fragmented',count:1000,payloadSize:48,chunk:13}
  ];
  for(const f of fixtures){
    const line=JSON.stringify({id:1,payload:'a'.repeat(f.payloadSize)})+'\n';
    const chunks=f.chunk?split(line.repeat(f.count),f.chunk):Array(f.count).fill(line);
    const before=[],after=[];
    const sample=(worker,values)=>{const o=worker.send(chunks);assert.equal(o.count,f.count);assert.equal(o.sum,f.count*f.payloadSize);values.push(o.ms);};
    for(let i=0;i<3;i++){sample(a,[]);sample(b,[]);}
    for(let i=0;i<N;i++){
      if(i%2){sample(b,after);sample(a,before);}
      else {sample(a,before);sample(b,after);}
    }
    output.direct.push({...f,chunks:chunks.length,before:stats(before),after:stats(after)});
  }

  function pipeSetup(Class){
    let pending,calls=0,count=0;
    const fail=error=>{if(pending){const p=pending;pending=null;clearTimeout(p.timer);p.reject(error);}};
    const t=new Class({onLine:response=>{
      if(!pending)return;
      try {
        assert.equal(response.id,pending.id);
        assert.equal(response.payload.length,pending.miB*1024*1024);
        count++;const p=pending;pending=null;clearTimeout(p.timer);p.resolve(performance.now()-p.start);
      }catch(error){fail(error);}
    },onNoise:line=>fail(Error('noise:'+line.slice(0,50))),onExit:kind=>fail(Error(kind))});
    t.start(process.execPath,[fileURLToPath(import.meta.url),'--child'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    return {query:miB=>new Promise((resolve,reject)=>{
      assert(!pending);
      const id=++calls,start=performance.now();
      pending={id,miB,resolve,reject,start,timer:setTimeout(()=>fail(Error('loopback timeout')),5000)};
      if(!t.writeLine(JSON.stringify({id,miB}),fail))fail(Error('closed input'));
    }),count:()=>({calls,count}),stop:()=>t.stop()};
  }
  const p=pipeSetup(Before), q=pipeSetup(After);
  try{
    for(const miB of [4,8]){
      for(let i=0;i<2;i++){await p.query(miB);await q.query(miB);}
      const before=[],after=[];
      for(let i=0;i<N;i++){
        if(i%2){after.push(await q.query(miB));before.push(await p.query(miB));}
        else {before.push(await p.query(miB));after.push(await q.query(miB));}
      }
      output.pipe.push({miB,writeChunkChars:65536,before:stats(before),after:stats(after)});
    }
    output.pipeCounts=[p.count(),q.count()];
    assert.deepEqual(output.pipeCounts,[{calls:46,count:46},{calls:46,count:46}]);
  }finally{p.stop();q.stop();}
  console.log(JSON.stringify(output,null,2));
}
