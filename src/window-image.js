// Only sends a requested window region. No full-frame fallback when cropping is unsupported.
import { Worker } from 'node:worker_threads';
import { resolveRegionBounds } from './vision-format.js';
function windowImageBox(cap, region) {
  const b=resolveRegionBounds(region,cap), [w,h,iw,ih]=[cap.width,cap.height,cap.imageWidth,cap.imageHeight];
  if (!b || [w,h,iw,ih].some(n=>!Number.isSafeInteger(n)||n<=0)) return null;
  const x=Math.max(0,Math.ceil(b.x1*iw/w)), y=Math.max(0,Math.ceil(b.y1*ih/h));
  const right=Math.min(iw,Math.floor(b.x2*iw/w)), bottom=Math.min(ih,Math.floor(b.y2*ih/h));
  return right>x && bottom>y ? [x,y,right-x,bottom-y] : null;
}
let sharedWorker=null;
let sharedIdle=null;
let msgSeq=0;
let queueTail=Promise.resolve();
let pendingTerminate=0;
const terminatingWorkers=new WeakSet();
const WORKER_IDLE_MS=30000;

function dropWorker(w){
  if(!w)return;
  if(sharedWorker===w)sharedWorker=null;
  if(sharedIdle!==null){clearTimeout(sharedIdle);sharedIdle=null;}
  if(terminatingWorkers.has(w))return;
  terminatingWorkers.add(w);
  pendingTerminate++;
  w.terminate().catch(()=>{}).finally(()=>{pendingTerminate=Math.max(0,pendingTerminate-1);});
}
function armIdle(w){
  if(sharedIdle!==null)clearTimeout(sharedIdle);
  sharedIdle=setTimeout(()=>{if(sharedWorker===w)dropWorker(w);},WORKER_IDLE_MS);
  sharedIdle.unref?.();
}
function getWorker(){
  if(sharedWorker)return sharedWorker;
  const w=new Worker(new URL('./window-image-worker.js',import.meta.url),{execArgv:[]});
  w.unref?.();
  w.on('exit',()=>{if(sharedWorker===w){sharedWorker=null;if(sharedIdle!==null){clearTimeout(sharedIdle);sharedIdle=null;}}});
  w.on('error',()=>dropWorker(w));
  sharedWorker=w;
  return w;
}
export async function windowImage(cap,region,signal) {
  if (!region) return {base64:cap.pngBase64,width:cap.imageWidth,height:cap.imageHeight};
  const box=windowImageBox(cap,region);
  if (!box || !cap.pngBase64 || cap.pngBase64.length>32*1024*1024 || cap.imageWidth*cap.imageHeight>16e6 || signal?.aborted || pendingTerminate>=2) return null;
  const run=()=>new Promise(resolve=>{
    if(signal?.aborted)return resolve(null);
    let done=false,timer,w;
    const id=++msgSeq;
    const finish=(base64,kill=false)=>{
      if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      if(w){w.off('message',onMsg);w.off('exit',onExit);w.off('error',onErr);}
      if(kill&&w)dropWorker(w);
      else if(w&&sharedWorker===w)armIdle(w);
      resolve(base64 && !signal?.aborted ? {base64,width:box[2],height:box[3],box} : null);
    };
    const onMsg=msg=>{if(msg?.id===id)finish(msg.result);};
    const onExit=()=>finish(null);
    const onErr=()=>finish(null,true);
    const abort=()=>finish(null,true);
    try{
      if(sharedIdle!==null){clearTimeout(sharedIdle);sharedIdle=null;}
      w=getWorker();
      w.on('message',onMsg);w.once('exit',onExit);w.once('error',onErr);
      timer=setTimeout(abort,2000);timer.unref?.();
      signal?.addEventListener('abort',abort,{once:true});
      w.postMessage({id,png:cap.pngBase64,w:cap.imageWidth,h:cap.imageHeight,box});
    }catch{finish(null,true);}
  });
  const next=queueTail.then(run,run);
  queueTail=next.then(()=>{},()=>{});
  return await next;
}
