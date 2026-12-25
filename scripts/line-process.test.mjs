import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {LineProcess} from '../src/line-process.js';
const MAX=64*1024*1024;
function child(raw=false){
  const p=new EventEmitter();
  p.exitCode=null; p.killed=false;
  p.stdout=raw?new PassThrough():new EventEmitter();
  if(!raw)p.stdout.setEncoding=encoding=>assert.equal(encoding,'utf8');
  p.stderr=new EventEmitter();p.stderr.setEncoding=encoding=>assert.equal(encoding,'utf8');
  const writes=[];p.stdin={destroyed:false,writable:true,end(){this.ended=true;},write(line,cb){writes.push(line);cb?.();}};
  p.kill=()=>{p.killed=true};p.writes=writes;
  return p;
}
function fixture(options={}){
  const children=[];
  const transport=new LineProcess({spawnImpl:()=>{const p=child(options.raw===true);children.push(p);return p;},...options});
  const current=()=>children.at(-1);
  const start=()=>transport.start('fixture',[],{});
  const emit=s=>current().stdout.emit('data',s);
  start();
  return {transport,children,current,start,emit};
}
let n=0;
function test(label,fn){fn();n++;console.log('PASS '+label);}
test('JSON values, blank/CRLF, noise and public remainder across arbitrary chunks',()=>{
  const source=' \r\n{"v":"鲸🐋"}\r\nnull\ntrue\r\n  bad-json  \n[1,2]\n  \n{"tail":';
  const expected=[{v:'鲸🐋'},null,true,'noise:bad-json',[1,2]];
  for(let width=1;width<=source.length+1;width++){
    const trace=[], f=fixture({onLine:x=>trace.push(x),onNoise:x=>trace.push('noise:'+x)});
    for(let i=0;i<source.length;i+=width)f.emit(source.slice(i,i+width));
    assert.deepEqual(trace,expected);
    assert.equal(f.transport.buffer,'{"tail":');
    f.emit('3}\n');
    assert.deepEqual(trace.at(-1),{tail:3});assert.equal(f.transport.buffer,'');
  }
});
test('complete line assembled across >64KiB blocks, adjacent short lines and remainder',()=>{
  const trace=[],f=fixture({onLine:x=>trace.push(x),onNoise:x=>assert.fail(x)});
  const payload='ab🐋'.repeat(35000);
  const s=JSON.stringify({payload})+'\n{"id":2}\n{"id":';
  for(let i=0;i<s.length;i+=65533)f.emit(s.slice(i,i+65533));
  assert.deepEqual(trace,[{payload},{id:2}]);assert.equal(f.transport.buffer,'{"id":');
  f.emit('3}\n');assert.deepEqual(trace.at(-1),{id:3});
});
test('actual UTF-8 stream decoder retains every split byte inside multibyte characters',()=>{
  const trace=[],f=fixture({raw:true,onLine:x=>trace.push(x),onNoise:x=>assert.fail(x)});
  const bytes=Buffer.from(JSON.stringify({text:'鲸鱼🐋日本語'})+'\r\n');
  for(const byte of bytes)f.current().stdout.write(Buffer.from([byte]));
  assert.deepEqual(trace,[{text:'鲸鱼🐋日本語'}]);assert.equal(f.transport.buffer,'');
});
test('reentrant data receives the existing remainder before appended lines',()=>{
  const trace=[];let f;
  f=fixture({onLine:x=>{
    trace.push([x.id,f.transport.buffer]);
    if(x.id===1)f.emit('3}\n');
  }});
  f.emit('{"id":1}\n{"id":2}\n{"id":');
  assert.deepEqual(trace,[[1,'{"id":2}\n{"id":'],[2,'{"id":3}\n'],[3,'']]);
  assert.equal(f.transport.buffer,'');
});
test('reentrant noise callback preserves FIFO and exact unconsumed text',()=>{
  const trace=[];let f;
  f=fixture({onLine:x=>trace.push([x.id,f.transport.buffer]),onNoise:x=>{
    trace.push([x,f.transport.buffer]);f.emit('{"id":3}\n');
  }});
  f.emit('bad line\r\n{"id":2}\n');
  assert.deepEqual(trace,[['bad line','{"id":2}\n'],[2,'{"id":3}\n'],[3,'']]);
});
test('callback throw consumes only that line; later event can drain remaining lines',()=>{
  const trace=[],f=fixture({onLine:x=>{trace.push(x.id);if(x.id===1)throw Error('fixture callback');}});
  assert.throws(()=>f.emit('{"id":1}\n{"id":2}\n{"tail":'),/fixture callback/);
  assert.equal(f.transport.buffer,'{"id":2}\n{"tail":');
  f.emit('');assert.deepEqual(trace,[1,2]);assert.equal(f.transport.buffer,'{"tail":');
});
test('callback stop/restart drops old bytes, errors, exits and remaining lines',()=>{
  const trace=[],exits=[];let f,old;
  f=fixture({onExit:(...args)=>exits.push(args),onLine:x=>{
    trace.push(x.id);
    if(x.id===1){old=f.current();f.transport.stop();assert.equal(f.transport.buffer,'');f.start();f.emit('{"id":9}\n{"next":');}
  }});
  f.emit('{"id":1}\n{"id":2}\npartial');
  old.stdout.emit('data','{"id":77}\n');old.emit('exit',1,null);old.emit('error',Error('stale'));
  assert.deepEqual(trace,[1,9]);assert.equal(f.transport.generation,2);
  assert.equal(f.transport.buffer,'{"next":');assert.deepEqual(exits,[]);
  assert.equal(old.killed,true);assert.equal(old.stdin.ended,true);
});
test('first exit/error retains partial diagnostic buffer and next generation clears it',()=>{
  const exits=[],trace=[];const f=fixture({onExit:(kind,info)=>exits.push([kind,info]),onLine:x=>trace.push(x)});
  const first=f.current();f.emit('partial');first.emit('exit',7,null);first.emit('error',Error('late'));
  assert.equal(f.transport.running,false);assert.equal(f.transport.buffer,'partial');assert.equal(exits.length,1);
  assert.deepEqual(exits[0],['exit',{code:7,signal:null}]);f.start();assert.equal(f.transport.buffer,'');
  first.stdout.emit('data','{}\n');f.emit('{"ok":true}\n');assert.deepEqual(trace,[{ok:true}]);
});
test('many tiny no-newline chunks join without losing characters or delimiter',()=>{
  const trace=[],f=fixture({onLine:x=>trace.push(x),onNoise:x=>assert.fail(x)});
  const expected='A'.repeat(240000);
  f.emit('"');for(let i=0;i<expected.length;i+=3)f.emit('AAA');
  assert.equal(f.transport.buffer.length,expected.length+1);f.emit('"\n');
  assert.deepEqual(trace,[expected]);assert.equal(f.transport.buffer,'');
});
test('exact 64MiB pending limit and next non-newline byte retain legacy drop count',()=>{
  const noise=[],trace=[],f=fixture({onNoise:x=>noise.push(x),onLine:x=>trace.push(x)});
  const block='x'.repeat(8*1024*1024);
  for(let i=0;i<8;i++)f.emit(block);
  assert.deepEqual(noise,[]);assert.equal(f.transport.buffer.length,MAX);
  f.emit('!');assert.equal(f.transport.buffer,'');assert.deepEqual(noise,[`line-process stdout exceeded ${MAX} bytes without newline (dropped ${MAX+1} bytes)`]);
  f.emit('{"after":true}\n');assert.deepEqual(trace,[{after:true}]);
});
test('completed over-limit line in delimiter event retains legacy acceptance',()=>{
  const lengths=[],noise=[],f=fixture({onLine:x=>lengths.push(x.length),onNoise:x=>noise.push(x)});
  const block='a'.repeat(8*1024*1024);
  f.emit('"'+block.slice(1));for(let i=1;i<8;i++)f.emit(block);
  assert.deepEqual(noise,[]);
  f.emit('"\n');assert.deepEqual(lengths,[MAX-1]);assert.deepEqual(noise,[]);assert.equal(f.transport.buffer,'');
});
test('oversized incomplete suffix after a complete line is dropped on the next event, not prematurely',()=>{
  const noise=[],trace=[],f=fixture({onNoise:x=>noise.push(x),onLine:x=>trace.push(x)});
  f.emit('{"ok":1}\n'+'x'.repeat(MAX+1));assert.deepEqual(trace,[{ok:1}]);assert.deepEqual(noise,[]);
  assert.equal(f.transport.buffer.length,MAX+1);f.emit('');
  assert.equal(f.transport.buffer,'');assert.deepEqual(noise,[`line-process stdout exceeded ${MAX} bytes without newline (dropped ${MAX+1} bytes)`]);
});
test('public buffer assignment and newline terminated stdin contract remain compatible',()=>{
  const trace=[],f=fixture({onLine:x=>trace.push(x)});
  f.transport.buffer='{"id":';
  f.emit('10}\n');assert.deepEqual(trace,[{id:10}]);
  assert.equal(f.transport.writeLine('request'),true);assert.deepEqual(f.current().writes,['request\n']);
  f.transport.stop();assert.equal(f.transport.writeLine('later'),false);assert.equal(f.transport.buffer,'');
});
console.log('LineProcess transport checks: '+n+'/'+n+' (synthetic child/real UTF8 stream, no native window input)');
