// Local capability-gap test pages for YuPing. Loopback only, no external network.
// Usage: node server.mjs 8765
import http from 'node:http';

const PORT = Number(process.argv[2] || 8765);
const states = new Map();
const getState = (name) => states.get(name) || { name, attempts: 0, successes: 0, last: null };
function reset(name) { states.set(name, { name, attempts: 0, successes: 0, last: null }); return getState(name); }

const page = (title, body, script = '') => `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>html,body{margin:0;font-family:Segoe UI,Arial,sans-serif;background:#fff;color:#111}h1{font-size:22px;margin:12px 16px}.row{box-sizing:border-box;border-bottom:1px solid #ccc;padding:6px 12px;font-size:18px}#list{height:360px;width:640px;overflow-y:auto;border:2px solid #333;margin-left:16px}#editor{width:840px;min-height:280px;border:2px solid #333;padding:16px;margin-left:16px;font-size:20px;background:#fff}#editor b{font-weight:700}#status{margin:12px 16px;font-size:18px}</style></head>
<body>${body}<div id="status"></div><script>${script}</script></body></html>`;

const canvasPage = page('Gap Canvas', '<canvas id="board" width="1100" height="640" style="display:block;width:1100px;height:640px"></canvas>', `
const c=document.getElementById('board'),g=c.getContext('2d');
g.fillStyle='#fff';g.fillRect(0,0,1100,640);
g.fillStyle='#e8f0fe';g.fillRect(300,200,400,140);g.strokeStyle='#1a73e8';g.lineWidth=4;g.strokeRect(300,200,400,140);
g.fillStyle='#1a73e8';g.font='bold 36px sans-serif';g.textAlign='center';g.textBaseline='middle';g.fillText('提交订单',500,270);
c.addEventListener('click',e=>{const r=c.getBoundingClientRect();const x=e.clientX-r.left,y=e.clientY-r.top;const ok=x>=300&&x<=700&&y>=200&&y<=340;document.getElementById('status').textContent=ok?'CANVAS_SUCCESS':'CANVAS_MISS';fetch('/api/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'canvas',ok,detail:'click '+Math.round(x)+','+Math.round(y)})})});
`);

function iframePage(name, src) {
  return page('Gap iframe ' + name, `<h1>iframe 测试（${name}）</h1><iframe id="fr" src="${src}" style="width:900px;height:420px;border:2px solid #333;margin-left:16px"></iframe>`, `
window.addEventListener('message',e=>{if(e.data&&e.data.type==='frame-result'){document.getElementById('status').textContent=e.data.ok?'IFRAME_SUCCESS':'IFRAME_MISS';fetch('/api/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'${name}',ok:e.data.ok,detail:'origin '+e.origin})})}});
`);
}
const frameChild = page('Gap iframe child', '<h1>iframe 内页</h1><button id="go" style="font-size:28px;padding:16px 28px">iframe 确认</button>', `
document.getElementById('go').addEventListener('click',()=>window.parent.postMessage({type:'frame-result',ok:true},'*'));
`);

function shadowPage(name, closed) {
  return page('Gap Shadow DOM ' + name, `<h1>Shadow DOM 测试（${name}）</h1><div id="host" style="margin:16px"></div>`, `
const host=document.getElementById('host');const root=host.attachShadow({mode:'${closed ? 'closed' : 'open'}'});
root.innerHTML='<style>button{font-size:28px;padding:16px 28px}</style><button id="go">Shadow 确认</button>';
root.getElementById('go').addEventListener('click',()=>{document.getElementById('status').textContent='SHADOW_SUCCESS';fetch('/api/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'${name}',ok:true,detail:'click'})})});
`);
}

const vlistPage = page('Gap Virtual List', '<h1>虚拟列表测试：点击项目 250</h1><div id="list" role="listbox" tabindex="0"></div>', `
const list=document.getElementById('list'),TOTAL=2000,ROWS=9,ROW_H=40;let first=-1;
function draw(){list.innerHTML='';const start=Math.floor(list.scrollTop/ROW_H);for(let i=start;i<Math.min(start+ROWS,TOTAL);i++){const d=document.createElement('div');d.className='row';d.setAttribute('role','option');d.setAttribute('data-i',String(i));d.style.height=ROW_H+'px';d.textContent='项目 '+i+' —— 选择这一项';d.addEventListener('click',()=>{const ok=i===250;document.getElementById('status').textContent=ok?'VLIST_SUCCESS':'VLIST_WRONG:'+i;fetch('/api/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'vlist',ok,detail:'clicked '+i})})});list.appendChild(d)}}
list.addEventListener('scroll',draw);draw();
`);

const richtextPage = page('Gap Rich Text', '<h1>富文本编辑器测试：在末尾追加 GAP_RICHTEXT_OK</h1><div id="editor" contenteditable="true" role="textbox" aria-label="富文本编辑器"><p>第一段：<b>已存在的粗体文字</b>。</p><p>第二段：普通文本。</p></div>', `
const ed=document.getElementById('editor');
ed.addEventListener('input',()=>{const t=ed.innerText;const ok=t.includes('GAP_RICHTEXT_OK')&&ed.querySelector('b')&&ed.querySelector('b').textContent.includes('已存在的粗体文字');document.getElementById('status').textContent=ok?'RICHTEXT_SUCCESS':'RICHTEXT_PARTIAL';fetch('/api/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'richtext',ok,detail:'len '+t.length})})});
`);

function readBody(req){return new Promise(r=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>r(b));});}

const srv=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://127.0.0.1:'+PORT); const p=u.pathname;
  const send=(code,body,type='application/json')=>{res.writeHead(code,{'content-type':type,'cache-control':'no-store'});res.end(body);};
  if(p==='/api/reset'){return send(200,JSON.stringify(reset(u.searchParams.get('name')||'')));}
  if(p==='/api/state'){return send(200,JSON.stringify(getState(u.searchParams.get('name')||'')));}
  if(p==='/api/result'&&req.method==='POST'){
    try{const j=JSON.parse(await readBody(req));const s=states.get(j.name)||reset(j.name);s.attempts++;if(j.ok)s.successes++;s.last=j;return send(200,'{"ok":true}');}catch{return send(400,'{"ok":false}');}
  }
  if(p==='/canvas') return send(200,canvasPage,'text/html; charset=utf-8');
  if(p==='/iframe-same') return send(200,iframePage('iframe_same','/frame-child'),'text/html; charset=utf-8');
  if(p==='/iframe-cross') return send(200,iframePage('iframe_cross','http://localhost:'+PORT+'/frame-child'),'text/html; charset=utf-8');
  if(p==='/frame-child') return send(200,frameChild,'text/html; charset=utf-8');
  if(p==='/shadow-open') return send(200,shadowPage('shadow_open',false),'text/html; charset=utf-8');
  if(p==='/shadow-closed') return send(200,shadowPage('shadow_closed',true),'text/html; charset=utf-8');
  if(p==='/vlist') return send(200,vlistPage,'text/html; charset=utf-8');
  if(p==='/richtext') return send(200,richtextPage,'text/html; charset=utf-8');
  if(p==='/') return send(200,'<!doctype html><h1>Gap server</h1><a href=/canvas>canvas</a> <a href=/iframe-same>iframe-same</a> <a href=/iframe-cross>iframe-cross</a> <a href=/shadow-open>shadow-open</a> <a href=/shadow-closed>shadow-closed</a> <a href=/vlist>vlist</a> <a href=/richtext>richtext</a>','text/html; charset=utf-8');
  send(404,'not found','text/plain');
});
srv.listen(PORT,'127.0.0.1',()=>console.log('gap-server listening '+PORT));
