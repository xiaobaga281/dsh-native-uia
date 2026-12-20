// Only sends a requested window region. No full-frame fallback when cropping is unsupported.
import { Worker } from 'node:worker_threads';
import { resolveRegionBounds } from './vision-format.js';
export function windowImageBox(cap, region) {
  const b=resolveRegionBounds(region,cap), [w,h,iw,ih]=[cap.width,cap.height,cap.imageWidth,cap.imageHeight];
  if (!b || [w,h,iw,ih].some(n=>!Number.isSafeInteger(n)||n<=0)) return null;
  const x=Math.max(0,Math.ceil(b.x1*iw/w)), y=Math.max(0,Math.ceil(b.y1*ih/h));
  const right=Math.min(iw,Math.floor(b.x2*iw/w)), bottom=Math.min(ih,Math.floor(b.y2*ih/h));
  return right>x && bottom>y ? [x,y,right-x,bottom-y] : null;
}
let running=0;
export async function windowImage(cap,region,signal) {
  if (!region) return {base64:cap.pngBase64,width:cap.imageWidth,height:cap.imageHeight};
  const box=windowImageBox(cap,region);
  if (!box || !cap.pngBase64 || cap.pngBase64.length>32*1024*1024 || cap.imageWidth*cap.imageHeight>16e6 || signal?.aborted || running>=2) return null;
  running++;
  return await new Promise(resolve=>{
      let done=false, worker, timer;
      function finish(base64) {
        if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
        const value=()=>resolve(base64 && !signal?.aborted ? {base64,width:box[2],height:box[3],box} : null);
        if (!worker) { value(); return; }
        // The slot is released by the exit event, not by the timeout/cancellation response.
        worker.terminate().catch(()=>{}); value();
      }
      const abort=()=>finish(null);
      try {
        worker=new Worker(new URL('./window-image-worker.js',import.meta.url),{execArgv:[],workerData:{png:cap.pngBase64,w:cap.imageWidth,h:cap.imageHeight,box}});
        worker.once('exit',()=>{running--;abort();});worker.once('message',finish);worker.once('error',abort);
        timer=setTimeout(abort,2000);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
      }catch{if(!worker)running--;abort();}
    });
}