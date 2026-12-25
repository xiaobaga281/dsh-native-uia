import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
const [clientPath,samplePath]=process.argv.slice(2);
let client=fs.readFileSync(clientPath,'utf8');
const exportAnchor='    exports.apply = apply;';
assert(client.includes(exportAnchor));
client=client.replace(exportAnchor,'    window.__flight=makePreviewCapsuleFlight;\n'+exportAnchor);
const host={window:{__ModuleLoader__:{load(o){o.factory(name=>{if(name==='react')return{createElement(){}};throw Error(name);});}}}};
vm.runInNewContext(client,host);
const make=host.window.__flight;
assert.equal(typeof make,'function');
const native=JSON.parse(fs.readFileSync(samplePath,'utf8'));
let count=0,pointChecks=0,maxRect=0,maxPoly=0,maxBottom=0;
const dsegment=(p,a,b)=>{
 let dx=b.x-a.x,dy=b.y-a.y,k=dx*dx+dy*dy;
 let t=k?Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/k)):0;
 return Math.hypot(p.x-(a.x+t*dx),p.y-(a.y+t*dy));
};
const directed=(a,b)=>Math.max(...a.map(p=>{let best=Infinity;for(let i=0;i<b.length;i++)best=Math.min(best,dsegment(p,b[i],b[(i+1)%b.length]));return best;}));
for(const c of native.cases){
 const f=make(c.from,c.to,c.screen,c.back,c.scale);
 assert.equal(f.total,c.total,c.name+' total');
 assert(Math.abs(f.settle-c.settle)<1e-9,c.name+' settle');
 assert.equal(f.release,c.release,c.name+' release');
 for(const n of c.samples){
  const q=f.sample(n.ms);
  const err=Math.max(...['x','y','w','h'].map(k=>Math.abs(q.rect[k]-n.rect[k])));
  maxRect=Math.max(maxRect,err);maxBottom=Math.max(maxBottom,Math.abs(q.bottom-n.bottom));
  assert(err<=1e-6,c.name+' sample '+n.ms+' exact rect error '+err);
  assert(Math.abs(q.bottom-n.bottom)<1e-9,c.name+' bottom material');
  if(n.outline){
   assert(q.outline,c.name+' closed contour');
   const errPoly=Math.max(directed(q.outline,n.outline),directed(n.outline,q.outline));
   maxPoly=Math.max(maxPoly,errPoly);pointChecks+=q.outline.length+n.outline.length;
   assert(errPoly<1e-5,c.name+' outline alignment '+n.ms+': '+errPoly);
  }else{
   assert(!q.outline,c.name+' exact round endpoint');
   assert(Math.abs(q.radius-n.radius)<1e-9,c.name+' radius exact');
  }
  count++;
 }
}
console.log(JSON.stringify({status:'PASS',nativeSha256:native.nativeSha256,clientSha256:crypto.createHash('sha256').update(fs.readFileSync(clientPath)).digest('hex'),cases:native.cases.length,samples:count,vertexChecks:pointChecks,maxRect,maxPoly,maxBottom}));
