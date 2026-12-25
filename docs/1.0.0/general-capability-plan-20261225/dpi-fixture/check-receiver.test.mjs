import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFixture } from './check-receiver.mjs';
const run='0123456789abcdef0123456789abcdef';
function example(mode='unaware',density='compact',scale=150) {
  const h=density==='compact'?12:26,dpi=mode==='pmv2'?scale*.96:96;
  const ratio=scale*.96/dpi;
  const geometry=(x,y,w,h)=>({windowRectNative:[x,y,x+w,y+h],windowRectPx:[x,y,x+Math.round(w*ratio),y+Math.round(h*ratio)],clientOriginScreenPx:[x+2,y+2]});
  const form=geometry(-440,12,410,330),list=geometry(-420,180,230,96);
  const e=[];const add=(kind,data)=>e.push({schema:1,run,seq:e.length+1,utc:new Date(Date.UTC(2026,11,25)+e.length*10).toISOString(),kind,data});
  add('ready',{mode,density,monitorScale:scale,dpi,form,list,hwnd:53,listHwnd:60,title:'YuPing DPI QA '+run,rowHeight:h,row:null,fields:['','','']});
  add('clicked',{name:'Alpha'});
  for(const [row,batch] of [['Beta',false],['Gamma',true],['Beta',true]]) {
    const top=(row==='Beta'?1:2)*h,y=top+2;
    add('row-down',{lParam:(y<<16)|4,x:4,y,row,clientRow:[0,top,225,h],form,list,monitorScale:scale,dpi});
    add('selected',{row});add('row-up',{lParam:(y<<16)|4,x:4,y,row,clientRow:[0,top,225,h],form,list,monitorScale:scale,dpi});
    if(batch) add('batch',{row,fields:['qa-one','qa-two','qa-three']});
  }
  add('closed',{});return e;
}
const serialize=es=>es.map(e=>JSON.stringify(e)).join('\n');
const host={run,hwnd:53,hostStartedAt:'2026-12-24T23:59:00Z'};
const args={mode:'unaware',density:'compact',scale:150,...host};
for(const mode of ['unaware','pmv2']) for(const density of ['compact','tall']) for(const scale of [100,125,150,200]) test(`synthetic checker coverage: ${mode}, ${density}, ${scale}%`,()=>{
  const res=checkFixture(serialize(example(mode,density,scale)),{mode,density,scale,...host});
  assert.equal(res.fixtureResult,'pass');assert.equal(res.releaseAcceptance,'not_established');
});
for(const [name,mutate] of Object.entries({
  'Beta dispatch hits Alpha':a=>a[2].data.row='Alpha',
  'selection never applied':a=>a[3].data.row='Alpha',
  'wrong batch value':a=>a.find(x=>x.kind==='batch').data.fields[2]='wrong',
  'signed lParam differs':a=>a[2].data.lParam=65535,
  'off-row client coord':a=>{a[2].data.y=8;a[2].data.lParam=(8<<16)|4;},
  'unexpected extra writes':a=>a.push(a.at(-1)),
  'ordered receiver events required':a=>[a[3],a[4]]=[a[4],a[3]],
  'other run':a=>a[3].run='0'.repeat(32),
  'missing UP':a=>a.splice(4,1),
  'duplicate UP':a=>a.splice(4,0,a[4]),
  'UP at a different client point':a=>{a[4].data.x=5;a[4].data.lParam+=1;},
  'UP at another row':a=>a[4].data.row='Alpha',
  'event clock moved backwards':a=>a[4].utc=a[1].utc,
  'missing close':a=>a.pop(),
  'wrong DPI mode':a=>a[0].data.mode='pmv2',
  'inconsistent raw factor during receiver events':a=>a[0].data.monitorScale=100,
  'raw factor alone is not physical scale':a=>a[0].data.list={...a[0].data.list,windowRectNative:[0,0,345,144]},
  'per-monitor move':a=>{a[2].data.form={...a[2].data.form,clientOriginScreenPx:[100,44]};},
  'dispatch receipt not a callback':a=>a[2]={...a[2],kind:'dispatched'},
})) test(name,()=>{const a=example();mutate(a);assert.throws(()=>checkFixture(serialize(a),args));});

for(const [name,patch] of Object.entries({wrongRun:{run:'a'.repeat(32)},wrongWindow:{hwnd:42},predatesHost:{hostStartedAt:'2026-12-26T00:00:00Z'},noHostDate:{hostStartedAt:''}})) test(name,()=>{assert.throws(()=>checkFixture(serialize(example()),{...args,...patch}));});

test('compatibility factor 140 does not override measured 1.5x geometry',()=>{const a=example();for(const e of a)if('monitorScale'in e.data)e.data.monitorScale=140;const out=checkFixture(serialize(a),args);assert.equal(out.rawMonitorScale,140);assert.equal(out.displayScale,150);});
