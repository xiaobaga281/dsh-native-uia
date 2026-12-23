import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const dir = process.argv[2];
const {exe, usage, rows, earlyOverlay} = JSON.parse(fs.readFileSync(path.join(dir,'stress.json')));
const trace = new Map();
const file = path.join(dir,'qpc.tsv');
if (fs.existsSync(file)) {
  for (const line of fs.readFileSync(file,'utf8').trim().split(/\r?\n/)) {
    const [time,tag,id,key,x,y,press,moving] = line.split('\t');
    if (!trace.has(+id)) trace.set(+id,[]);
    trace.get(+id).push({t:+time,tag,key,x:+x,y:+y,press:+press,moving:+moving});
  }
}
function stats(values) {
  const a = values.sort((x,y)=>x-y);
  return [0.5,0.95,1].map(p=>a.length?+a[Math.ceil(a.length*p)-1].toFixed(2):null);
}
const coldOnly = rows.some(r=>r.label==='recovery');
assert.equal(rows.length,coldOnly?20:909);
const result = {exe, usage, earlyOverlay};
for (const label of coldOnly?['cold','recovery']:['cold','stationary','rapid','spaced','dual','four']) {
  const group = rows.filter(r=>r.label===label);
  const n = label==='four'?4:label==='dual'?2:1;
  const count = label==='cold'?5:100;
  const data = result[label] = {n:group.length,downMs:stats(group.map(r=>r.down-r.begin))};
  if(group[0].launched!=null){
    assert.equal(group.length,coldOnly?10:5);
    data.launchToDownMs=stats(group.map(r=>r.down-r.launched));
    if(group[0].requestAt) data.requestToDownMs=stats(group.map(r=>r.down-r.requestAt));
    if(fs.existsSync(path.join(dir,'cold-0.tsv'))){
      data.confirmed=0;
      for(const r of group){
        const events=fs.readFileSync(path.join(dir,'cold-'+r.round+'.tsv'),'utf8').trim().split(/\r?\n/).map(x=>x.split('\t'));
        const when=tag=>+events.find(e=>e[1]===tag && +e[2]===r.id)?.[0];
        const ready=when('ready');
        assert(Number.isFinite(when('postDown')));
        if(!Number.isFinite(ready)) continue;
        assert(events.some(([t,tag,id,key,x,y,press,moving])=>['render','match'].includes(tag)&&+id===r.id&&
          key==='p:p0'&&+press&&!+moving&&Math.abs(x-r.point.x)<1&&Math.abs(y-r.point.y)<1&&+t<=ready));
        assert(ready<=when('postDown'));
        data.confirmed++;
      }
    }
    continue;
  }
  if(n>1) data.overlap=0;
  for(let k=0;k<count;k++) {
    const batch = group.filter(r=>r.round===k);
    assert.equal(batch.length,n);
    assert.equal(new Set(batch.map(r=>r.i)).size,n);
    if(n>1 && Math.min(...batch.map(r=>r.up))>Math.max(...batch.map(r=>r.down))) data.overlap++;
  }
  if(!trace.size || label==='cold') continue; // Restarted workers overwrite their own trace.
  const delta=[];
  let second=0, fallback=0;
  for(const r of group) {
    const events=trace.get(r.id);
    const ready=events.find(e=>e.tag==='ready');
    const post=events.find(e=>e.tag==='postDown');
    assert(post && post.key==='p'+r.i);
    if(!ready) { assert(events.some(e=>e.tag==='timeout')); fallback++; continue; }
    const frames=events.filter(e=>(e.tag==='render'||e.tag==='match') && e.press && !e.moving &&
      e.key==='p:p'+r.i && Math.abs(e.x-r.point.x)<1 && Math.abs(e.y-r.point.y)<1);
    assert(frames.length && frames[0].t<=ready.t && ready.t<=post.t, 'frame order '+r.id);
    if(frames.some(e=>e.tag==='render' && e.t>ready.t)) second++;
    delta.push(Math.abs(r.down-frames[0].t));
  }
  Object.assign(data,{renderDeltaMs:stats(delta),fallback,second});
}
console.log(JSON.stringify(result,null,2));
