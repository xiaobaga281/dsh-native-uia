import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';import crypto from 'node:crypto';
const [clientPath,nativeSamples,baselineClient,baselineNative,newNative]=process.argv.slice(2);
let client=fs.readFileSync(clientPath,'utf8');
const anchor='    exports.apply = apply;';
assert(client.includes(anchor));
client=client.replace(anchor,'    window.__pose={previewTakeoverMarkPose,TAKEOVER_MARK_READY_MS};\n'+anchor);
const host={window:{__ModuleLoader__:{load(o){o.factory(n=>{if(n==='react')return{createElement(){}};throw Error(n);});}}}};
vm.runInNewContext(client,host);
const {previewTakeoverMarkPose,TAKEOVER_MARK_READY_MS}=host.window.__pose;
const s=JSON.parse(fs.readFileSync(nativeSamples,'utf8'));
let maxPosition=0,maxScale=0,maxText=0,maxLogo=0,nativeReturnChecks=0;
assert.equal(s.signatureStartMs,TAKEOVER_MARK_READY_MS);
for(const n of s.outbound){
 const p=previewTakeoverMarkPose(n.ms);
 const position=Math.max(Math.abs(p.x-(-63*(1-n.center))),Math.abs(p.y-(-26*(1-n.center))));
 const scale=Math.abs(p.scale-n.size/4.5),text=Math.abs(p.text-n.text),logo=Math.abs(p.logo-n.logo);
 maxPosition=Math.max(maxPosition,position);maxScale=Math.max(maxScale,scale);maxText=Math.max(maxText,text);maxLogo=Math.max(maxLogo,logo);
 assert(position<=1e-11&&scale<=1e-12&&text<=1e-12&&logo<=1e-12,'native/client pose mismatch at '+n.ms+'ms');
 if(n.ms<=360)assert(Math.abs(n.size-1)<1e-12);
 if(n.ms>=360)assert(Math.abs(n.center-1)<1e-12);
}
let prev=s.returning[0];
for(const n of s.returning){
 assert(n.size<=prev.size+1e-12&&n.center<=prev.center+1e-12,'return monotonic');
 if(n.ms<=1040)assert(Math.abs(n.center-1)<1e-12,'before shrink completes no slide');
 if(n.ms>=1040)assert(Math.abs(n.size-1)<1e-12,'after slide begins no enlarged whale');
 if(n.ms<1270)assert(n.material===0,'shell exact anchor lock precedes shell crossfade');
 nativeReturnChecks++;prev=n;
}
const end=s.returning.at(-1);assert.deepEqual([end.center,end.size,end.text,end.material,end.logo],[0,1,1,1,0]);
const digest=t=>crypto.createHash('sha256').update(t).digest('hex');
const slice=(raw,start,stop)=>{const a=raw.indexOf(start),b=raw.indexOf(stop,a);assert(a>=0&&b>a);return raw.slice(a,b);};
const oldClient=fs.readFileSync(baselineClient,'utf8'),actual=fs.readFileSync(clientPath,'utf8');
const geomClient0=slice(oldClient,'    function makePreviewCapsuleFlight','    function CapsulePreview');
const geomClient1=slice(actual,'    function makePreviewCapsuleFlight','    function CapsulePreview');
assert.equal(geomClient0,geomClient1,'client geometry byte-identical');
const oldN=fs.readFileSync(baselineNative,'utf8'),newN=fs.readFileSync(newNative,'utf8');
const geomN0=slice(oldN,'public sealed class CapsuleFlight','// The original renderer');
const geomN1=slice(newN,'public sealed class CapsuleFlight','// The original renderer');
assert.equal(geomN0,geomN1,'native CapsuleFlight geometry byte-identical');
const cloud0=slice(oldClient,'        // Same three IndSmoke sources','        const start=performance.now();');
const cloud1=slice(actual,'        // Same three IndSmoke sources','        let raf=0;');
assert.equal(cloud0,cloud1,'preview material byte-identical');
console.log(JSON.stringify({status:'PASS',nativeSha256:s.nativeSha256,clientSha256:digest(fs.readFileSync(clientPath)),outboundSamples:s.outbound.length,nativeReturnSamples:nativeReturnChecks,signatureStartMs:s.signatureStartMs,maxPositionDip:maxPosition,maxScale,maxText,maxLogo,clientGeometrySha256:digest(geomClient0),nativeGeometrySha256:digest(geomN0),previewMaterialSha256:digest(cloud0)}));
