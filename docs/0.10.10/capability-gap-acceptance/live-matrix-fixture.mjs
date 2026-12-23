import http from 'node:http';
import {once} from 'node:events';
import {startFixture} from './fixture.mjs';
// The QA control channel only resets the isolated synthetic page. It never performs a tested input.
export async function startMatrix(run) {
 const old=await startFixture();let seq=0,which='virtual',metrics={},receipts=[],history=[];
 const valid=new Set(['flat','virtual','canvas','iframe-same','iframe-cross','shadow-open','shadow-closed','richtext']);
 let base,title='Gap verified scroll '+run;
 const server=http.createServer(async(req,res)=>{const url=new URL(req.url,'http://127.0.0.1');const reply=(n,body,type='application/json')=>{res.writeHead(n,{'content-type':type,'cache-control':'no-store'});res.end(body)};
 if(req.headers.host!==new URL(base).host||!url.pathname.startsWith('/'+run+'/'))return reply(404,'');const route=url.pathname.slice(run.length+2);
 if(route==='active')return reply(200,JSON.stringify({seq,which}));
 if(route==='state')return reply(200,JSON.stringify({seq,which,metrics,receipts}));
 if(route==='frame-child')return reply(200,await(await fetch(old.history+'/frame-child')).text(),'text/html; charset=utf-8');
 if(route==='report'&&req.method==='POST'&&req.headers.origin===new URL(base).origin){let b='';for await(const chunk of req){b+=chunk;if(b.length>4096)return reply(413,'')};const j=JSON.parse(b);if(j.seq!==seq)return reply(409,'late');if(j.kind==='receipt'){receipts.push(j);if(receipts.length>128)receipts.shift()}else if(j.kind==='metrics')metrics=j;return reply(200,'{}')}
 if(route!=='page')return reply(404,'');const epoch=seq,mode=which;
 let doc=await(await fetch(mode==='virtual'||mode==='flat'?old.base+'/'+run+'/'+mode:old.history+'/'+mode)).text();
 if(mode==='iframe-same')doc=doc.replace('src="/frame-child"','src="frame-child"');
 doc=doc.replace(/<title>[^<]*<\/title>/,'<title>'+title+'</title>');
 const pre=`<script>const QA_EPOCH=${epoch},QA_PAGE=${JSON.stringify(mode)},nativeFetch=window.fetch.bind(window);let inputCountQA=0;
 function postQA(record){return nativeFetch('report',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...record,seq:QA_EPOCH})})}
 function metricsQA(){const list=document.querySelector('#list'),ed=document.querySelector('#editor');let m={kind:'metrics',mode:QA_PAGE,status:document.querySelector('#status')?.textContent||'',inputCount:inputCountQA,first:list?.querySelector('[role=option]')?.textContent||'',top:list?.scrollTop??null,edText:ed?.innerText??null,bold:ed?.querySelector('b')?.textContent??null};return postQA(m)}
 window.fetch=(u,opts)=>{if((u==='/api/result'||u==='result')&&opts?.method==='POST'){let detail=JSON.parse(opts.body);return postQA({kind:'receipt',...detail})}return nativeFetch(u,opts)};
 document.addEventListener('input',()=>inputCountQA++,true);window.addEventListener('load',()=>{metricsQA();setInterval(async()=>{try{const v=await (await nativeFetch('active')).json();if(v.seq!==QA_EPOCH){location.reload();return}await metricsQA()}catch{}},220)});</script>`;
 doc=doc.replace(/(<title>[^<]*<\/title>)/,'$1'+pre);return reply(200,doc,'text/html; charset=utf-8')});
 server.listen(0,'127.0.0.1');await once(server,'listening');base='http://127.0.0.1:'+server.address().port+'/'+run;
 return {base,entry:base+'/page',read:()=>({seq,which,metrics,receipts}),switchPage(mode){if(!valid.has(mode))throw Error('unknown synthetic route');history.push({seq,which,metrics,receipts});which=mode;seq++;metrics={};receipts=[];return seq},stop:async()=>{server.close();server.closeAllConnections?.();await old.stop()}};
}
