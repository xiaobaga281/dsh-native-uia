"""Optional real Chromium Canvas regression; no network, user profile, GUI or npm deps.
Usage (from plugin root): python docs/1.0.0/capsule-morph-signature/preview-browser.test.py .
Uses the installed Edge Chromium and a private auto-cleaned temporary profile. The actual client
module and native browser Canvas/fonts run; only the React hook/host scaffolding and RAF clock
are fixtures. This complements capture-exclude.test.mjs; does not exercise native window input.
"""
from pathlib import Path
import sys,os,tempfile,subprocess,re,html as html_module
root=Path(sys.argv[1]).resolve() if len(sys.argv)>1 else Path(__file__).resolve().parents[3]
s=(root/'client'/'client.js').read_text(encoding='utf-8-sig')
s=s.replace('    exports.apply = apply;', '    window.__qa={CapsulePreview,SignaturePreview,getSignatureMask,signatureTrace,css,makePreviewCapsuleFlight};\n    exports.apply = apply;')
harness=r"""
let effects=[], cleanups=[], pending=new Map(), serial=0, t=0, currentType="", lastSignatureProps=null;
Object.defineProperty(performance,'now',{value:()=>t});
window.requestAnimationFrame=cb=>{const id=++serial;pending.set(id,cb);return id;};
window.cancelAnimationFrame=id=>pending.delete(id);
const React={
  createElement:(type,props,...children)=>{if(type===window.__qa?.SignaturePreview)lastSignatureProps=props;return {type,props:props||{},children};},
  useRef:v=>({current:v}),
  useState:v=>[v?.mode==='acting'?{mode:'takeover',paused:false,replay:1}:v,()=>{}],
  useLayoutEffect:f=>effects.push({type:currentType,run:f}), useEffect:f=>effects.push({type:currentType,run:f}),
  useId:()=>String(++serial),
  Fragment:Symbol('Fragment')
};
window.__ModuleLoader__={load:o=>o.factory(n=>{if(n==='react')return React;throw Error(n);})};
function insert(v,parent,svg=false){
 if(v==null||v===false||v===true)return;
 if(Array.isArray(v)){v.forEach(x=>insert(x,parent,svg));return;}
 if(typeof v==='string'||typeof v==='number'){parent.append(document.createTextNode(v));return;}
 if(typeof v.type==='function'){const prior=currentType;currentType=v.type.name;const rendered=v.type({...v.props,children:v.children});currentType=prior;insert(rendered,parent,svg);return;}
 if(v.type===React.Fragment){insert(v.children,parent,svg);return;}
 const isSvg=svg||v.type==='svg',el=isSvg?document.createElementNS('http://www.w3.org/2000/svg',v.type):document.createElement(v.type);
 for(const [k,val] of Object.entries(v.props)){if(val===undefined||val===null||k==='key')continue;if(k==='ref'){val.current=el;continue;}if(k==='style'){Object.assign(el.style,val);continue;}if(k==='className'){el.setAttribute('class',val);continue;}if(k.startsWith('on')){el.addEventListener(k.slice(2).toLowerCase(),val);continue;}if(k==='children')continue;el.setAttribute(k,val);}
 parent.append(el);insert(v.children,el,isSvg);
}
function cleanup(){for(const f of cleanups){if(typeof f.stop==='function')f.stop();}cleanups=[];effects=[];pending.clear();}
function flushEffects(){for(const f of effects)cleanups.push({...f,stop:f.run()});effects=[];}
function mount(theme,enabled,motion='droplet'){
 cleanup();document.querySelector('#stage').replaceChildren();t=0;const props={theme:{},styleId:theme,pillOn:true,ringOn:false,mistOn:true,takeoverMotion:motion};
 if(enabled!==undefined)props.showBrandSignature=enabled;
 currentType='CapsulePreview';const rendered=window.__qa.CapsulePreview(props);currentType='';insert(rendered,document.querySelector('#stage'));
 flushEffects();
}
function step(ms){t=ms;const jobs=[...pending.values()];pending.clear();for(const f of jobs)f(t);}
function ink(c){if(!c)return 0;const im=c.getContext('2d').getImageData(0,0,c.width,c.height);let n=0;for(let i=3;i<im.data.length;i+=4)if(im.data[i]>2)n++;return n;}
function mark(el){
 const m=new DOMMatrix(getComputedStyle(el).transform);return{x:m.e,y:m.f,scale:m.a*4.5,width:el.getBoundingClientRect().width};
}
function expectedMark(ms){
 const E=x=>{let p=Math.max(0,Math.min(1,x));return p*p*p*(10+p*(-15+6*p));};
 const center=E((ms-140)/363),scale=1+3.5*E((ms-403)/477);return{x:-63*(1-center),y:-26*(1-center),scale,width:18*scale};
}
function poseMatches(p,ms){
 const ex=expectedMark(ms);return Math.abs(p.x-ex.x)<.002&&Math.abs(p.y-ex.y)<.002&&Math.abs(p.scale-ex.scale)<.00002&&Math.abs(p.width-ex.width)<.003;
}
function bbox(c){const im=c.getContext('2d').getImageData(0,0,c.width,c.height);let minx=c.width,miny=c.height,maxx=-1,maxy=-1;for(let i=0;i<c.width*c.height;i++)if(im.data[i*4+3]>2){const x=i%c.width,y=Math.floor(i/c.width);minx=Math.min(minx,x);maxx=Math.max(maxx,x);miny=Math.min(miny,y);maxy=Math.max(maxy,y);}return [minx,miny,maxx,maxy];}
let checks=0;const log=[];
function check(v,msg){if(!v)throw Error('FAIL '+msg);checks++;log.push('PASS '+msg);}
const stage=document.querySelector('#stage');
document.querySelector('style').textContent=window.__qa.css;
try{
 for(const theme of ['orb','inverse']){
   for(const val of [undefined,false,true]){
    mount(theme,val);const flight=stage.querySelector('.dsh-uia-tk-morph'),app=stage.querySelector('.dsh-uia-tk-app'),brand=stage.querySelector('.dsh-uia-tk-signature'),whale=stage.querySelector('.dsh-uia-tk-whale');
    check(!!brand===(val===true),theme+' explicit true only, no false placeholder');step(0);
    const start=bbox(flight);check(start[0]>=43&&start[0]<=45&&start[1]===0&&start[2]>=214&&start[2]<=216&&start[3]>=34&&start[3]<=36,theme+' source exact '+start);
    check(poseMatches(mark(whale),0),theme+' initial 1x whale at original left slot');
    const whalePath=whale.querySelector('path'),initialWhalePath=whalePath.getAttribute('d');
    step(100);check(poseMatches(mark(whale),0)&&bbox(flight).join()===start.join()&&whalePath.getAttribute('d')===initialWhalePath,theme+' whale remains inside stationary capsule during material handoff');
    step(140);check(bbox(flight).join()===start.join(),theme+' source 140ms lock');
    check(poseMatches(mark(whale),0),theme+' original 1x whale position until both release '+JSON.stringify(mark(whale)));
    let firstWhale,firstShell;
    for(let i=9;i<=12;i++){
     step(i*1000/60);
     const frame=bbox(flight);
     if(firstWhale===undefined&&Math.abs(mark(whale).x+63)>=1)firstWhale=i;
     if(firstShell===undefined&&frame.some((v,k)=>Math.abs(v-start[k])>=1))firstShell=i;
    }
    check(Number.isFinite(firstWhale)&&Number.isFinite(firstShell)&&Math.abs(firstWhale-firstShell)<=1&&whalePath.getAttribute('d')!==initialWhalePath,theme+' whale and shell begin visible motion together');
    step(200);const shell200=bbox(flight);
    check(shell200[2]-shell200[0]<start[2]-start[0],theme+' shell has entered real geometric contraction');
    check(poseMatches(mark(whale),200)&&Math.abs(mark(whale).scale-1)<.00002,theme+' 200ms whale still 1x while sliding '+JSON.stringify(mark(whale)));
    step(346);const gather=bbox(flight);
    check(gather[0]-start[0]>(start[2]-gather[2])+8,theme+' real canvas source narrows toward departure shoulder '+gather);
    step(475);check(poseMatches(mark(whale),475)&&mark(whale).x<0&&mark(whale).scale>1.08,theme+' last slide overlaps gradual scale '+JSON.stringify(mark(whale)));
    step(503);check(poseMatches(mark(whale),503)&&Math.abs(mark(whale).x)<.001&&mark(whale).scale>=1.14,theme+' still growing as slide reaches center');
    step(580);check(poseMatches(mark(whale),580)&&mark(whale).scale>1&&mark(whale).scale<4.5,theme+' 580ms smooth growth only at fixed center '+JSON.stringify(mark(whale)));
    step(745);const mid=bbox(flight);check(mid[2]-mid[0]<120&&mid[3]-mid[1]>15,theme+' one narrower drop '+mid);
    check(!app.dataset.landed,theme+' no premature target');
    if(brand)check(ink(brand)===0,theme+' signature does not appear before whale is fully grown');
    step(880);check(poseMatches(mark(whale),880)&&Math.abs(mark(whale).scale-4.5)<.00002,theme+' 880ms original 4.5x whale, no overshoot');
    if(brand){check(ink(brand)===0,theme+' no premature ink at exact ready instant');step(950);check(ink(brand)>0,theme+' partial ink at 950ms after approved 880ms trigger');}
    step(1092);const precontact=bbox(flight);
    step(1109);const contact=bbox(flight);
    check(contact[3]===167&&contact[2]-contact[0]<75,theme+' first locked lip stays narrow '+contact);
    step(1126);const postcontact=bbox(flight);
    check(contact[2]-contact[0]>precontact[2]-precontact[0]&&postcontact[2]-postcontact[0]>contact[2]-contact[0],theme+' opening spans contact with no stationary-width frame');
    step(1250);const unfold=bbox(flight);
    check(unfold[3]===167&&unfold[2]-unfold[0]>contact[2]-contact[0]+25,theme+' later shoulder expansion keeps the same contact lip '+unfold);
    step(1350);const target=bbox(flight);check(target[0]>=49&&target[0]<=51&&target[1]>=135&&target[1]<=137&&target[2]>=208&&target[2]<=210&&target[3]>=166&&target[3]<=167,theme+' exact target final frame '+target);
    check(!app.dataset.landed,theme+' still single flight shell at last exact frame');
    step(1367);check(app.dataset.landed==='true'&&ink(flight)===0,theme+' next frame atomic native handoff');
    const partial=brand?ink(brand):0;step(2675);if(brand){check(ink(brand)>partial&&partial>0,theme+' handwriting partial then complete at unchanged 1.78s duration');check(window.__qa.getSignatureMask()!==null,theme+' real installed Segoe Script mask');const complete=ink(brand);step(3200);check(ink(brand)===complete,theme+' completed signature stays fixed');}
   }
 }


 // First frame starts the only elapsed clock, even after intentionally delayed preparation.
 mount('orb',true);
 let flight=stage.querySelector('.dsh-uia-tk-morph'),whale=stage.querySelector('.dsh-uia-tk-whale'),brand=stage.querySelector('.dsh-uia-tk-signature');
 step(173);check(poseMatches(mark(whale),0)&&bbox(flight).join()==='44,0,215,35','late first RAF begins at t=0 for BOTH shell and whale');
 step(313);check(poseMatches(mark(whale),140)&&bbox(flight).join()==='44,0,215,35','late first RAF relative 140ms exact shell and 1x whale');
 step(373);const beforeRefresh=bbox(flight),beforeMark=mark(whale);
 const flightEffect=cleanups.filter(f=>f.type==='CapsulePreview')[1];
 check(flightEffect&&typeof flightEffect.stop==='function','live parent flight effect available for appearance refresh fixture');
 flightEffect.stop();flightEffect.stop=flightEffect.run();
 check(poseMatches(mark(whale),200)&&bbox(flight).join()===beforeRefresh.join()&&Math.abs(mark(whale).scale-beforeMark.scale)<.00002,'same replay appearance refresh preserves both elapsed tracks, no jump');
 step(533);check(poseMatches(mark(whale),360)&&ink(brand)===0,'delayed first frame: shared release before scale, signature remains hidden');
 step(753);check(poseMatches(mark(whale),580)&&ink(brand)===0,'delayed first frame: centered growth, no premature signature');
 step(1053);check(poseMatches(mark(whale),880)&&ink(brand)===0,'delayed first frame: final 4.5x exactly at shared signature deadline');
 step(1123);check(ink(brand)>0,'delayed first frame: pen begins only after shared deadline');
 // Disable during a half-written signature; unmount runs the real effect cleanup.
 const signatureEffect=cleanups.find(f=>f.type==='SignaturePreview'),props=lastSignatureProps;
 check(signatureEffect&&props?.clock&&typeof signatureEffect.stop==='function','signature uses the real scene clock object');
 signatureEffect.stop();cleanups=cleanups.filter(f=>f!==signatureEffect);brand.remove();
 check(ink(brand)===0&&!stage.querySelector('.dsh-uia-tk-signature'),'mid-signature disable clears canvas and removes node');
 step(1150);const continuing=bbox(flight);
 check(poseMatches(mark(whale),977)&&continuing[1]>100&&continuing[3]<=167,'signature disable never resets whale or flight');
 // Remount the actual SignaturePreview child with the same object the parent supplies.
 const topScene=stage.querySelector('.dsh-uia-tk-top');
 insert(React.createElement(window.__qa.SignaturePreview,{...props}),topScene);flushEffects();
 const resumed=stage.querySelector('.dsh-uia-tk-signature');
 check(ink(resumed)===0&&poseMatches(mark(whale),977),'mid-flight reenable restarts only the signature; whale remains held');
 step(1220);check(ink(resumed)>0&&ink(brand)===0&&poseMatches(mark(whale),1047),'reenabled signature writes once with no stale ink or whale replay');
 // Stop/switch away from the real scene: run each effect cleanup, but do not artificially
 // clear the RAF set; absence of callbacks proves cleanup rather than a mock reset.
 for(const f of cleanups)if(typeof f.stop==='function')f.stop();
 cleanups=[];effects=[];stage.replaceChildren();
 check(pending.size===0&&ink(resumed)===0&&ink(flight)===0,'stopping/removing scene cancels all actual preview RAFs and clears both canvases');

 // Existing reduced-motion and missing Canvas fallbacks stay an immediate settled visual.
 const realMatchMedia=window.matchMedia.bind(window);
 window.matchMedia=q=>q.includes('prefers-reduced-motion')?{matches:true}:realMatchMedia(q);
 mount('orb',true);
 const reducedWhale=stage.querySelector('.dsh-uia-tk-whale'),reducedApp=stage.querySelector('.dsh-uia-tk-app');
 const reducedFlight=stage.querySelector('.dsh-uia-tk-morph'),reducedBrand=stage.querySelector('.dsh-uia-tk-signature');
 check(poseMatches(mark(reducedWhale),880)&&reducedApp.dataset.landed==='true'&&ink(reducedFlight)===0,'reduced motion immediately settles whale and target without a flying surface');
 check(ink(reducedBrand)>0,'reduced motion explicitly enabled branding remains instantly complete');
 cleanup();window.matchMedia=realMatchMedia;
 const realContext=HTMLCanvasElement.prototype.getContext;
 HTMLCanvasElement.prototype.getContext=function(...args){if(this.classList.contains('dsh-uia-tk-morph'))return null;return realContext.apply(this,args);};
 mount('inverse',true);
 const fallbackWhale=stage.querySelector('.dsh-uia-tk-whale'),fallbackApp=stage.querySelector('.dsh-uia-tk-app');
 check(poseMatches(mark(fallbackWhale),880)&&fallbackApp.dataset.landed==='true','missing flight Canvas cleanly settles same held pose');
 check(ink(stage.querySelector('.dsh-uia-tk-signature'))>0,'Canvas fallback does not leave optional signature waiting forever');
 cleanup();HTMLCanvasElement.prototype.getContext=realContext;
 const make=window.__qa.makePreviewCapsuleFlight;
 const box=(x,y,w,h)=>({x,y,w,h}),eqRect=(a,b)=>['x','y','w','h'].every(k=>Math.abs(a[k]-b[k])<1e-7);
 const at=(f,u)=>f.sample(f.release+(f.settle-f.release)*u);
 const cx=r=>r.x+r.w/2,cy=r=>r.y+r.h/2,close=(x,y)=>Math.abs(x-y)<1e-6;
 function healthy(f,minH){
   for(let j=1;j<60;j++){
     const q=at(f,j/60);if(!q.outline||q.outline.length<3||q.rect.h<minH||!Object.values(q.rect).every(Number.isFinite))return false;
     let area=0;const p=q.outline;
     for(let i=0;i<p.length;i++){
       const a=p[i],b=p[(i+1)%p.length],c=p[(i+2)%p.length];
       if(!Number.isFinite(a.x)||!Number.isFinite(a.y)||(b.x-a.x)*(c.y-b.y)-(b.y-a.y)*(c.x-b.x)<-1e-6)return false;
       area+=a.x*b.y-a.y*b.x;
     }
     if(area<100)return false;
   }return true;
 }
 const small=box(0,0,260,168),top=box(44,0,172,36),bottom=box(50,136,160,32);
 const ret=make(bottom,top,small,true);
 check(ret.total===1450&&ret.settle===1270&&ret.release===0,'return 1.45s with original 180ms endpoint hold');
 check(eqRect(ret.sample(0).rect,bottom)&&eqRect(ret.sample(1270).rect,top)&&eqRect(ret.sample(1450).rect,top),'reverse exact endpoint/hold');
 const rg=at(ret,.17).rect;
 check(rg.x-bottom.x>(bottom.x+bottom.w)-(rg.x+rg.w)+8,'reverse retracts toward the same side as the outbound path');
 const outward=make(top,bottom,small);
 check(cx(at(outward,.48).rect)>cx(top)+5&&cx(at(ret,.48).rect)>cx(top)+5,'centered window uses the same side of the shared arc both ways');
 const rc=at(ret,.80).rect,re=at(ret,.925).rect;
 check(close(rc.y,top.y)&&close(re.y,top.y)&&re.w>rc.w+35,'reverse opens through contact while keeping the top lip fixed');
 const screen=box(-600,-400,2400,1600);
 for(const dir of [1,-1]){
   const from=dir>0?box(200,80,172,36):box(480,80,172,36);
   const to=dir>0?box(480,85,160,32):box(200,85,160,32);
   const f=make(from,to,screen,false),g=at(f,.17).rect,c=at(f,.80).rect,e=at(f,.925).rect;
   check(dir*(cx(g)-cx(from))>15,'horizontal '+dir+' gathering advances in actual direction');
   check(healthy(f,24),'horizontal '+dir+' no opposite-angle collapse or invalid hull');
   check([.80,.85,.90,.95].every(u=>close(cx(at(f,u).rect),cx(to))),'horizontal '+dir+' locks center, never a fictional far edge');
   check(e.w>c.w+35&&eqRect(f.sample(f.total).rect,to),'horizontal '+dir+' shoulders spread to exact rectangle after arrival');
 }
 const nearFrom=box(200,80,172,36);
 for(const nearTo of [box(220,84,160,32),box(208,82,160,32)])for(const back of [false,true]){
   const from=back?nearTo:nearFrom,to=back?nearFrom:nearTo;
   const f=make(from,to,screen,back);let deviation=0;
   const lo=Math.min(cx(from),cx(to)),hi=Math.max(cx(from),cx(to));
   const span=Math.hypot(cx(to)-cx(from),cy(to)-cy(from));
   for(let j=0;j<=100;j++){const r=at(f,j/100).rect;deviation=Math.max(deviation,lo-cx(r),cx(r)-hi);}
   check(deviation<Math.max(.5,span*.15),'short overlapping '+span.toFixed(2)+' DIP / reverse '+back+' bounds reverse drift (max '+deviation.toFixed(3)+' DIP)');
   check(healthy(f,24),'short overlapping '+span.toFixed(2)+' DIP / reverse '+back+' remains finite, convex and thick');
   check(eqRect(f.sample(0).rect,from)&&eqRect(f.sample(f.total).rect,to),'short overlapping '+span.toFixed(2)+' DIP / reverse '+back+' exact boundaries');
 }
 const coincidentFrom=box(200,80,172,36),coincidentTo=box(206,82,160,32),cf=make(coincidentFrom,coincidentTo,screen,false);
 check(Array.from({length:101},(_,j)=>at(cf,j/100).rect).every(r=>close(cx(r),cx(coincidentFrom))&&close(cy(r),cy(coincidentFrom))),'coincident center retains zero invented movement at all 101 samples');
 check(healthy(cf,24)&&eqRect(cf.sample(cf.total).rect,coincidentTo),'coincident center still owns a single valid hull and exact target');
 for(const dir of [1,-1]){
   const from=dir>0?box(100,20,172,36):box(810,20,172,36),to=dir>0?box(810,790,160,32):box(100,790,160,32);
   const f=make(from,to,screen,false),c=at(f,.80).rect,e=at(f,.925).rect;
   check(healthy(f,24),'long diagonal '+dir+' single convex shape, never compressed into a line');
   check(close(c.y+c.h,to.y+to.h)&&close(e.y+e.h,to.y+to.h)&&e.w>c.w+35,'long diagonal '+dir+' touches destination lip before unfolding');
 }
 // Fade takeover mode (default) with both orb/inverse themes and explicit signature opt-in.
 for(const theme of ['orb','inverse']){
  for(const val of [undefined,false,true]){
   mount(theme,val,'fade');const brand=stage.querySelector('.dsh-uia-tk-signature'),whale=stage.querySelector('.dsh-uia-tk-whale');
   check(!!brand===(val===true),theme+' fade explicit true only, no false placeholder');
   step(0);
   const m0=mark(whale);
   check(Math.abs(m0.x+63)<.002&&Math.abs(m0.y+26)<.002&&Math.abs(m0.scale-1)<.00002,theme+' fade initial 1x whale at original left slot');
   step(80);
   const m80=mark(whale);
   check(Math.abs(m80.x+63)<.002&&Math.abs(m80.y+26)<.002&&Math.abs(m80.scale-1)<.00002,theme+' fade 80ms whale stays locked at slot');
   if(brand){
    step(620);const m620=mark(whale);
    check(Math.abs(m620.x)<.002&&Math.abs(m620.y)<.002&&Math.abs(m620.scale-4.5)<.00002,theme+' fade 620ms whale centered at 4.5x');
    check(ink(brand)===0,theme+' fade no premature ink at 620ms');
    step(750);check(ink(brand)>0&&brand.style.opacity==='1',theme+' fade partial ink at 750ms with opacity 1');
    const partialFade=ink(brand);
    step(2410);const fullFade=ink(brand);
    check(fullFade>partialFade&&brand.style.opacity==='1',theme+' fade signature completes by 2410ms');
    step(2900);check(ink(brand)===fullFade,theme+' fade completed signature stays fixed');
   }
  }
 }
 // Stateful SignaturePreview regression: switching clock droplet <-> fade (and toggling inverse
 // at elapsed=0) must reset origin, wait for clock.start, never lock at opacity:0, and complete.
 cleanup();document.querySelector('#stage').replaceChildren();t=1000;
 const sigRefs=[],sigCanvas=document.createElement('canvas');sigCanvas.className='dsh-uia-tk-signature';
 document.querySelector('#stage').append(sigCanvas);
 const realUseRef=React.useRef,realUseLayout=React.useLayoutEffect,realUseEffect=React.useEffect;
 let sigRefIdx=0,sigEffectFn=null,sigCleanup=null;
 React.useRef=v=>{if(!(sigRefIdx in sigRefs))sigRefs[sigRefIdx]={current:v};return sigRefs[sigRefIdx++];};
 React.useLayoutEffect=f=>{sigEffectFn=f;};React.useEffect=f=>{sigEffectFn=f;};
 const renderSig=(inv,clk)=>{
  if(sigCleanup){sigCleanup();sigCleanup=null;}
  pending.clear();sigRefIdx=0;sigEffectFn=null;
  const vnode=window.__qa.SignaturePreview({inverse:inv,clock:clk,fontId:'segoe-script'});
  vnode.props.ref.current=sigCanvas;
  sigCleanup=sigEffectFn();
 };
 const dropletClk={replay:1,motion:'droplet',start:1000,locked:false,landed:false,instant:false};
 renderSig(false,dropletClk);
 step(1880);step(2000);step(3700);
 const dropletDoneInk=ink(sigCanvas);
 check(dropletDoneInk>0&&sigCanvas.style.opacity==='1','stateful droplet signature finishes visible');
 const fadeClk={replay:1,motion:'fade',start:null,locked:false,landed:false,instant:false};
 renderSig(false,fadeClk);
 check(ink(sigCanvas)===0&&sigCanvas.style.opacity==='0','clock switch to fade with start=null clears ink and stays opacity 0 while waiting');
 step(3800);
 check(ink(sigCanvas)===0&&sigCanvas.style.opacity==='0'&&pending.size>0,'clock switch keeps RAF waiting while start=null');
 fadeClk.start=3800;
 renderSig(true,fadeClk);
 check(sigCanvas.style.opacity==='0'&&pending.size>0,'inverse switch at fade elapsed=0 keeps RAF alive instead of locking opacity 0');
 step(4299);check(ink(sigCanvas)===0&&sigCanvas.style.opacity==='0'&&pending.size>0,'fade mid-motion waits before logo reveal');
 step(4550);check(ink(sigCanvas)>0&&sigCanvas.style.opacity==='1','fade after clock+inverse switch writes visible ink with opacity 1');
 step(6250);check(ink(sigCanvas)===dropletDoneInk&&sigCanvas.style.opacity==='1','fade after clock+inverse switch completes cleanly');
 const dropletClk2={replay:1,motion:'droplet',start:6250,locked:false,landed:false,instant:false};
 renderSig(false,dropletClk2);
 check(ink(sigCanvas)===0&&sigCanvas.style.opacity==='0'&&pending.size>0,'clock switch to pre-started droplet resets origin and keeps RAF alive');
 step(7300);check(ink(sigCanvas)>0&&sigCanvas.style.opacity==='1','pre-started droplet switch writes visible ink');
 step(9000);check(ink(sigCanvas)===dropletDoneInk&&sigCanvas.style.opacity==='1','pre-started droplet switch completes cleanly');
 // Verify all 4 built-in brand signature font presets (default gabriola, palatino-italic, minimal-sans, segoe-script)
 // render real Canvas ink and replay cleanly on live font switches without locking opacity:0.
 const presetClk={replay:2,motion:'fade',start:9000,locked:false,landed:false,instant:false};
 const renderSigFont=(inv,clk,fontId)=>{
  if(sigCleanup){sigCleanup();sigCleanup=null;}
  pending.clear();sigRefIdx=0;sigEffectFn=null;
  const vnode=window.__qa.SignaturePreview({inverse:inv,clock:clk,fontId});
  vnode.props.ref.current=sigCanvas;
  sigCleanup=sigEffectFn();
 };
 t=9800;
 renderSigFont(false,presetClk,undefined);
 step(11400);const gabInk=ink(sigCanvas);
 check(gabInk>100&&sigCanvas.style.opacity==='1','default omitted fontId renders gabriola ink');
 renderSigFont(false,presetClk,'palatino-italic');
 check(ink(sigCanvas)===0&&pending.size>0,'live font switch to palatino-italic replays signature cleanly');
 step(12300);check(ink(sigCanvas)>100&&sigCanvas.style.opacity==='1','palatino-italic completes with visible ink');
 renderSigFont(true,presetClk,'minimal-sans');
 check(ink(sigCanvas)===0&&pending.size>0,'live font switch to minimal-sans replays glint reveal cleanly');
 step(13100);check(ink(sigCanvas)>100&&sigCanvas.style.opacity==='1','minimal-sans completes with visible ink on paper theme');
 renderSigFont(false,presetClk,'segoe-script');
 check(ink(sigCanvas)===0&&pending.size>0,'live font switch to segoe-script replays 22-stroke mask');
 step(15000);check(ink(sigCanvas)>100&&sigCanvas.style.opacity==='1','segoe-script completes with visible ink');
 if(sigCleanup)sigCleanup();
 React.useRef=realUseRef;React.useLayoutEffect=realUseLayout;React.useEffect=realUseEffect;
 document.querySelector('#result').textContent='PASS '+checks+' browser checks\n'+log.join('\n');
}catch(e){document.querySelector('#result').textContent=e.stack+'\n'+log.join('\n');}
"""
# Split harness around module load: install fake host, then run actual component code and remainder.
mark=harness.index('function insert(')
html='<!doctype html><html><head><meta charset="utf-8"><style></style></head><body style="background:#C5D0DD"><div id="stage"></div><pre id="result"></pre><script>'+harness[:mark]+'</script><script>'+s+'</script><script>'+harness[mark:]+'</script></body></html>'

edge=Path(os.environ.get('YUPING_BROWSER_TEST_EDGE',r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'))
if not edge.is_file(): raise SystemExit('Installed Edge Chromium required for optional real browser test')
with tempfile.TemporaryDirectory(prefix='yuping-preview-browser-') as tmp:
    tmp=Path(tmp);page=tmp/'preview-fixture.html';page.write_text(html,encoding='utf8')
    cp=subprocess.run([str(edge),'--headless=new','--disable-gpu','--disable-extensions','--disable-background-networking','--disable-sync','--no-first-run','--no-default-browser-check',f'--user-data-dir={tmp/"profile"}','--dump-dom',page.as_uri()],
      capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=60,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    m=re.search(r'<pre id="result">([^<]*)</pre>',cp.stdout,re.S)
    result=html_module.unescape(m.group(1)) if m else ''
    print(result)
    cm=re.match(r'^PASS (\d+) browser checks\b',result)
    if cp.returncode or not cm or int(cm.group(1))<205:
        sys.stderr.write(cp.stderr)
        raise SystemExit('Browser preview contract failed')

