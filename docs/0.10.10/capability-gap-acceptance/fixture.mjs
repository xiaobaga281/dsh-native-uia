// Isolated QA pages. Never used by production; the driver reads the page receipt, not the reverse.
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const historic=new URL('../capability-gap/server.mjs',import.meta.url);
const runListen=async(s,p=0)=>{s.listen(p,'127.0.0.1');await once(s,'listening');return s.address().port};
const close=async(s)=>{if(!s.listening)return;const done=once(s,'close');s.close();s.closeAllConnections?.();await done;};
async function startHistoric(){
  const probe=net.createServer(), port=await runListen(probe);await close(probe);
  const proc=spawn(process.execPath,[fileURLToPath(historic),String(port)],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let timer;try {await new Promise((res,rej)=>{timer=setTimeout(()=>rej(Error('historic fixture startup timeout')),8000);
  proc.stdout.on('data',b=>{if(String(b).includes('gap-server listening '+port))res()});
  proc.once('error',rej);proc.once('exit',(code)=>rej(Error('historic fixture exited '+code)))});}
  catch(e){proc.kill();throw e}finally{clearTimeout(timer)}
  return {port,stop:()=>proc.kill()};
}
function corrected(run){return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>Gap verified scroll ${run}</title>
<style>*{box-sizing:border-box}body{font:18px "Segoe UI",sans-serif}#pane{width:720px;padding:12px;overflow:auto;height:500px;border:1px solid}#list{width:640px;height:360px;overflow-y:auto;position:relative;border:0;overflow-anchor:none}#space{position:relative;height:80000px}.row{position:absolute;height:40px;width:100%;padding:6px;border-bottom:1px solid #aaa;background:white}</style>
<h1>虚拟列表：项目 250（标题不能作为结果）</h1><div id="pane"><h2>滚动对象</h2><div id="list" role="listbox" aria-label="项目列表" tabindex="0"><div id="space" role="presentation"></div></div><div style="height:450px" aria-hidden="true"></div></div>
<div id="status" role="status"></div><script>const run=${JSON.stringify(run)},list=document.getElementById('list'),space=document.getElementById('space'),status=document.getElementById('status');let last=-1;
function draw(){const start=Math.floor(list.scrollTop/40);if(start===last)return;last=start;space.replaceChildren();
for(let i=start;i<Math.min(2000,start+10);i++){const row=document.createElement('div');row.className='row';row.setAttribute('role','option');row.setAttribute('aria-setsize','2000');row.setAttribute('aria-posinset',String(i+1));row.style.top=(i*40)+'px';row.textContent='项目 '+i+' —— 选择这一项';
row.onclick=()=>{const ok=i===250;status.textContent=ok?'VLIST_SUCCESS':'VLIST_WRONG:'+i;fetch('result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({run,ok,item:i,first:Math.floor(list.scrollTop/40)})})};space.append(row)}}
draw();list.addEventListener('scroll',draw);</script></html>`;}
function diagnostic(){return `<!doctype html><meta charset="utf-8"><title>Geometry only; not a plugin pass</title><iframe src="flat"></iframe><iframe src="virtual"></iframe><pre id="report">pending</pre><script>
window.onload=async()=>{const rows=[];for(const frame of document.querySelectorAll('iframe')){const el=frame.contentDocument.querySelector('#list'),sample=()=>({clientHeight:el.clientHeight,scrollHeight:el.scrollHeight,top:el.scrollTop,first:el.querySelector('[role=option]')?.textContent});const before=sample(),seen=new Promise(r=>el.addEventListener('scroll',r,{once:true}));el.scrollTop=10000;if(el.scrollTop!==before.top){await Promise.race([seen,new Promise(r=>setTimeout(r,1500))]);await new Promise(r=>setTimeout(r,32))}const after=sample();rows.push({path:frame.getAttribute('src'),before,after})}document.querySelector('#report').textContent=JSON.stringify(rows);await fetch('geometry-observed',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(rows)})};
</script>`;}
export async function startFixture(){
  const original=await startHistoric(),token=randomUUID(),recent=new Map();let port;
  const srv=http.createServer(async(req,res)=>{const u=new URL(req.url,'http://127.0.0.1'),pieces=u.pathname.split('/');
  const reply=(n,v,type='text/plain; charset=utf-8')=>{res.writeHead(n,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff'});res.end(v)};
  if(req.headers.host!=='127.0.0.1:'+port||pieces[1]!==token||!/^[-a-zA-Z0-9_]{1,72}$/.test(pieces[2]||''))return reply(404,'');
  const run=pieces[2],action=pieces[3];try{
    if(req.method==='POST'&&action==='geometry-observed'&&req.headers.origin==='http://127.0.0.1:'+port){let b='';for await(const c of req){b+=c;if(b.length>4096)return reply(413,'')};recent.set('geometry:'+run,JSON.parse(b));return reply(200,'ok')}
    if(req.method==='GET'&&action==='flat'){const r=await fetch('http://127.0.0.1:'+original.port+'/vlist');if(!r.ok)return reply(502,'historic fixture error');return reply(200,Buffer.from(await r.arrayBuffer()),'text/html; charset=utf-8')}
    if(req.method==='GET'&&action==='virtual')return reply(200,corrected(run),'text/html; charset=utf-8');
    if(req.method==='GET'&&action==='geometry')return reply(200,diagnostic(),'text/html; charset=utf-8');
    if(req.method==='GET'&&action==='state')return reply(200,JSON.stringify(recent.get(run)||[]),'application/json');
    if(req.method==='POST'&&action==='result'&&req.headers.origin==='http://127.0.0.1:'+port){let b='';for await(const c of req){b+=c;if(b.length>1024)return reply(413,'too large')};const j=JSON.parse(b);if(j.run!==run||!Number.isInteger(j.item)||j.item<0||j.item>=2000||typeof j.ok!=='boolean'||j.ok!==(j.item===250))return reply(400,'invalid');const prev=recent.get(run)||[];recent.set(run,[...prev.slice(-9),j]);return reply(200,'ok')}
    return reply(404,'');
  }catch{return reply(500,'fixture error')}});
  try{port=await runListen(srv);}catch(e){original.stop();throw e}
  return {geometry:run=>recent.get('geometry:'+run),base:'http://127.0.0.1:'+port+'/'+token,history:'http://127.0.0.1:'+original.port,
  stop:async()=>{await close(srv);original.stop()}};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){const f=await startFixture();console.log(JSON.stringify({base:f.base,historic:f.history}));for(const s of ['SIGINT','SIGTERM'])process.once(s,async()=>{await f.stop();process.exit(0)});}

