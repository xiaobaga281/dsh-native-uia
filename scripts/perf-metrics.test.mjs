import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ActivityWindow } from '../src/activity-window.js';
import { AuditLog } from '../src/audit.js';
import { createPerfMetrics } from '../src/perf-metrics.js';

test('diagnostics are opt-in and aggregate fixed keys only', () => {
  assert.equal(createPerfMetrics({ enabled: false }), null);
  let tick = 20;
  const metrics = createPerfMetrics({ enabled: true, clock: () => tick });
  const start = metrics.now();
  tick += 2;
  metrics.elapsed('audit.record',start,true);
  metrics.add('audit.record',1);
  for (const value of [-1, Infinity, NaN, '1']) metrics.add('audit.record',value);
  for (let i=0;i<250;i++) metrics.add('no-dynamic-id:'+i,i);
  const out = metrics.snapshot();
  assert.deepEqual(Object.keys(out.phases),['audit.record']);
  assert.deepEqual(out.phases['audit.record'],{count:2,failed:1,mean:1.5,max:2,p50:1,p95:2,p99:2});
});

test('visual diagnostics accept bounded phase/counter/peak fields without recording arbitrary identifiers', () => {
  const m=createPerfMetrics({enabled:true});
  m.increment('wgcNoFreshFrames');m.increment('wgcNoFreshFrames',2);
  m.increment('wgcRestarts',Number.MAX_SAFE_INTEGER);m.increment('wgcRestarts',1);
  m.increment('ocrRoiHits',-1);m.increment('ocrRoiHits',Infinity);m.increment('id/123');
  m.highWater('ocrQueueHighWatermark',8);m.highWater('ocrQueueHighWatermark',3);
  m.highWater('ocrWorkerCount',3);m.highWater('id/123',2);
  m.add('wgc.ipc',10);m.add('ocr.crop',4,true);m.add('wait.confirm',5);m.add('id/123',5);
  // The discarded scene-feedback route cannot emit its old diagnostics.
  for (const key of ['sceneFullReads','sceneLightReads']) m.increment(key);
  for (const phase of ['scene.observe','scene.validate','scene.invalidate']) m.add(phase,1);
  const out=m.snapshot();
  assert.deepEqual(out.counters,{wgcNoFreshFrames:3,wgcRestarts:Number.MAX_SAFE_INTEGER});
  assert.deepEqual(out.highWater,{ocrQueueHighWatermark:8});
  assert.deepEqual(Object.keys(out.phases),['wgc.ipc','ocr.crop','wait.confirm']);
  assert.equal(out.phases['ocr.crop'].failed,1);
  out.counters.wgcRestarts=0;
  assert.equal(m.snapshot().counters.wgcRestarts,Number.MAX_SAFE_INTEGER);
  assert.deepEqual(createPerfMetrics({enabled:true}).snapshot().counters,{});
});

test('audit instrumentation preserves every synchronous append and exact compacted rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-uia-perf-metrics-'));
  let tick = 20;
  const metrics = createPerfMetrics({ enabled: true, clock: () => ++tick });
  try {
    const on = new AuditLog(dir,{fileName:'on.jsonl',maxBytes:16*1024,metrics});
    const off = new AuditLog(dir,{fileName:'off.jsonl',maxBytes:16*1024});
    const rows = log => readFileSync(log.file,'utf8').trimEnd().split('\n').map(row=>{
      const {at:_at,...data}=JSON.parse(row); return data;
    });
    for (let i=0;i<65;i++) {
      const entry = { operationId:String(i), agentId:'private-fixture-agent', windowId:'private-fixture-window',
        method:'fixture',params:{ text:'synthetic-private-text',label:'示例'.repeat(65)} };
      if (i%2===0) entry.decision='blocked';
      on.record(entry);off.record(entry);
      assert.deepEqual(rows(on),rows(off),'on and off must keep the same disk rows before returning');
      assert.equal(rows(on).at(-1).operationId,String(i));
    }
    const phases=metrics.snapshot().phases;
    assert.equal(phases['audit.record'].count,65);assert.equal(phases['audit.encode'].count,65);
    assert(phases['audit.compact'].count > 0);
    assert.equal(phases['audit.append'].count + phases['audit.compact'].count,65);
    assert(!JSON.stringify(phases).includes('private'));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('overlay instrumentation separates worker time and host round trip without changing wire actions', async () => {
  let tick=0;
  const metrics=createPerfMetrics({enabled:true,clock:()=>tick});
  const drive = async metrics => {
    const calls = [];
    const window=new ActivityWindow({metrics,resolveCaptureExclude:()=>true,resolveLabel:()=> 'private-fixture-label',
      indicator:{call(cmd,payload,options){
        calls.push({cmd,payload,options}); tick+=7;
        if(cmd==='beat') throw Error('private-fixture-error');
        return {ms:2,captureExcluded:true,framesRendered:100};
      }}
    });
    window.claim(); await Promise.resolve();
    window.claim(); await window.end(); await window.dispose();
    return calls;
  };
  assert.deepEqual(await drive(metrics),await drive(null));
  const phases=metrics.snapshot().phases;
  assert.equal(phases['overlay.show.rtt'].mean,7);
  assert.equal(phases['overlay.show.worker'].mean,2);
  assert.equal(phases['overlay.beat.rtt'].failed,1);
  assert(!('overlay.beat.worker' in phases));
  assert(!JSON.stringify(phases).includes('private'));
});
