import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const fields = ['qa-one','qa-two','qa-three'];
const phases = ['clicked','row-down','selected','row-up','row-down','selected','row-up','batch','row-down','selected','row-up','batch'];
const expectedRows = ['Beta','Gamma','Beta'];
const integer = Number.isSafeInteger;
function geometry(g,dpi,scale) {
  for(const r of [g?.windowRectNative,g?.windowRectPx]){
    assert.ok(Array.isArray(r)&&r.length===4&&r.every(integer));assert.ok(r[2]>r[0]&&r[3]>r[1]);
  }
  // Win32 GetScaleFactorForMonitor can report a compatibility bucket (e.g. 140 for 1.5).
  // Use receiver-native DPI and physical/native extent relation, with 2px edge-rounding tolerance.
  const candidates=[100,125,150,200].filter(s=>[0,1].every(i=>{
    const n=g.windowRectNative[i+2]-g.windowRectNative[i],p=g.windowRectPx[i+2]-g.windowRectPx[i];
    return Math.abs(p-n*s*.96/dpi)<=2;
  }));
  assert.deepEqual(candidates,[scale],'native/physical geometry does not uniquely establish the claimed DPI matrix cell');
  assert.ok(Array.isArray(g.clientOriginScreenPx) && g.clientOriginScreenPx.length === 2 && g.clientOriginScreenPx.every(integer));
}

// Outcomes in this file come only from the receiving fixture, never from a dispatch receipt.
export function checkFixture(input,{mode,density,scale,run,hwnd,hostStartedAt}) {
  assert.ok(['unaware','pmv2'].includes(mode), 'provide an explicit awareness');
  assert.ok(['compact','tall'].includes(density), 'provide an explicit density');
  assert.ok([100,125,150,200].includes(scale),'provide an explicit tested display scale');
  assert.ok(input.length < 1024*1024, 'oversized fixture log');
  const rows = input.trim().split(/\r?\n/).map(s=>JSON.parse(s));
  const first=rows[0]; assert.match(first.run,/^[a-f0-9]{32}$/);
  assert.equal(first.run,run,'run must match the title seen by the official authorized host');
  assert.ok(integer(hwnd)&&hwnd>0,'provide the positive HWND independently observed by the host');
  const instant=(v)=>{assert.ok(typeof v==='string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(v),'explicitly zoned UTC/offset time required');const ms=Date.parse(v);assert.ok(Number.isFinite(ms),'invalid wall clock time');return ms;};
  let previous=instant(hostStartedAt);
  for (const [i,r] of rows.entries()) {
    assert.equal(r.schema,1); assert.equal(r.run,first.run); assert.equal(r.seq,i+1);
    const now=instant(r.utc); assert.ok(now>=previous,'fixture predates the host test start or clock moved backwards'); previous=now;
  }
  assert.equal(first.kind,'ready'); const initial=first.data;
  assert.equal(initial.hwnd,hwnd,'HWND mismatch'); assert.equal(initial.mode,mode); assert.equal(initial.density,density); assert.ok(integer(initial.monitorScale)&&initial.monitorScale>=0,'invalid raw monitor API factor');
  assert.equal(initial.title,'YuPing DPI QA '+first.run);
  assert.ok(integer(initial.hwnd)&&initial.hwnd>0 && integer(initial.listHwnd)&&initial.listHwnd>0 && initial.hwnd!==initial.listHwnd);
  assert.equal(initial.rowHeight,density==='compact'?12:26);
  assert.equal(initial.dpi,mode==='unaware'?96:96*scale/100);
  assert.equal(initial.row,null); assert.deepEqual(initial.fields,['','','']); geometry(initial.form,initial.dpi,scale); geometry(initial.list,initial.dpi,scale);
  assert.equal(rows.at(-1).kind,'closed','close this run normally before validating');
  const events=rows.slice(1,-1); assert.deepEqual(events.map(x=>x.kind), phases,'missing, extra or out-of-order receiver event');
  assert.equal(events[0].data.name,'Alpha');
  let downs=0, ups=0, selections=0,batches=0, pressed=null;
  for (const e of events) {
    const d=e.data;
    if(e.kind==='row-down' || e.kind==='row-up'){
      const point=(w)=>w>=32768?w-65536:w;
      assert.ok(integer(d.lParam)&&d.lParam>=0&&d.lParam<=0xffffffff,'invalid lParam');
      assert.equal(d.x,point(d.lParam&0xffff)); assert.equal(d.y,point(d.lParam>>>16));
      if(e.kind==='row-down'){
        assert.equal(pressed,null);assert.equal(d.row,expectedRows[downs++],'actual receiving row mismatch');pressed={x:d.x,y:d.y,row:d.row};
      }else{
        assert.deepEqual({x:d.x,y:d.y,row:d.row},pressed,'UP not paired with the same row and client point');pressed=null;ups++;
      }
      assert.ok(Array.isArray(d.clientRow)&&d.clientRow.length===4&&d.clientRow.every(integer));
      const [x,y,w,h]=d.clientRow; assert.equal(h,initial.rowHeight);
      assert.ok(d.x>=x && d.y>=y && d.x<x+w && d.y<y+h,'outside the receiving item');
      assert.equal(d.dpi,initial.dpi);assert.equal(d.monitorScale,initial.monitorScale);
      // If the fixture moved during a case, rerun as a distinct observation, not as the same baseline.
      geometry(d.form,d.dpi,scale);geometry(d.list,d.dpi,scale);assert.deepEqual(d.form,initial.form);assert.deepEqual(d.list,initial.list);
    } else if(e.kind==='selected') assert.equal(d.row,expectedRows[selections++],'actual selection mismatch');
    else if(e.kind==='batch') { assert.deepEqual(d.fields,fields); assert.equal(d.row,['Gamma','Beta'][batches++]); }
  }
  return {fixtureResult:'pass',hostAudit:'not_checked',hostReadback:'not_checked',releaseAcceptance:'not_established',run:first.run,mode,density,displayScale:scale,rawMonitorScale:initial.monitorScale,hwnd:initial.hwnd,startedAt:first.utc,closedAt:rows.at(-1).utc,down:downs,up:ups,selections,batches};
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [file,mode,density,scale,run,hwnd,hostStartedAt]=process.argv.slice(2);
  try{console.log(JSON.stringify(checkFixture(readFileSync(file,'utf8'),{mode,density,scale:Number(scale),run,hwnd:Number(hwnd),hostStartedAt})));}
  catch(e){console.error('Fixture did not pass:',e.message);process.exitCode=1;}
}
