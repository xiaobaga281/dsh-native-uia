// Bounded PNG crop for internally generated Windows captures. Reject unsupported formats rather than sending the original.
import { parentPort } from 'node:worker_threads';
import { inflateSync,deflateSync,crc32 } from 'node:zlib';
function cropPng({png,w,h,box:[x,y,cw,ch]}) {
  if (![w,h,x,y,cw,ch].every(Number.isSafeInteger)||w<=0||h<=0||w*h>16e6||x<0||y<0||cw<1||ch<1||x+cw>w||y+ch>h) return null;
  const raw=Buffer.from(png,'base64');
  if (raw.length>24*1024*1024 || !raw.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return null;
  let head, parts=[], end=false;
  for(let at=8;at+12<=raw.length;){
    const n=raw.readUInt32BE(at); if(n+12>raw.length-at)return null;
    const t=raw.toString('ascii',at+4,at+8),d=raw.subarray(at+8,at+8+n);
    if(crc32(raw.subarray(at+4,at+8+n))!==raw.readUInt32BE(at+8+n))return null;
    if(t==='IHDR'){if(head||at!==8||n!==13)return null;head=d;}
    if(t==='IDAT')parts.push(d);
    if(t==='IEND'){end=true;break;}
    at+=n+12;
  }
  if(!end||!head||!parts.length||head.readUInt32BE(0)!==w||head.readUInt32BE(4)!==h||head[8]!==8||![2,6].includes(head[9])||head[10]||head[11]||head[12])return null;
  const bpp=head[9]===6?4:3,stride=w*bpp,rawLen=h*(stride+1),src=inflateSync(Buffer.concat(parts),{maxOutputLength:rawLen});
  if(src.length!==rawLen)return null;
  const outStride=cw*bpp+1,out=Buffer.alloc(ch*outStride);
  for(let r=0;r<y+ch;r++){
    const s=r*(stride+1)+1,f=src[s-1]; if(f>4)return null;
    if(f)for(let j=0;j<stride;j++){
      const l=j>=bpp?src[s+j-bpp]:0,u=r?src[s+j-stride-1]:0,d=r&&j>=bpp?src[s+j-stride-1-bpp]:0;
      let v=0;if(f===1)v=l;else if(f===2)v=u;else if(f===3)v=(l+u)>>1;else {const p=l+u-d,a=Math.abs(p-l),b=Math.abs(p-u),c=Math.abs(p-d);v=a<=b&&a<=c?l:b<=c?u:d;}
      src[s+j]=(src[s+j]+v)&255;
    }
    if(r>=y)src.copy(out,(r-y)*outStride+1,s+x*bpp,s+(x+cw)*bpp);
  }
  function chunk(t,d){const r=Buffer.alloc(12+d.length);r.writeUInt32BE(d.length);r.write(t,4,4,'ascii');d.copy(r,8);r.writeUInt32BE(crc32(r.subarray(4,8+d.length)),8+d.length);return r;}
  const hdr=Buffer.from(head);hdr.writeUInt32BE(cw);hdr.writeUInt32BE(ch,4);
  return Buffer.concat([raw.subarray(0,8),chunk('IHDR',hdr),chunk('IDAT',deflateSync(out,{level:2})),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}
if(parentPort){
  parentPort.on('message',msg=>{
    const id=msg?.id;
    let result=null;
    try{result=cropPng(msg);}catch{result=null;}
    parentPort.postMessage({id,result});
  });
}
