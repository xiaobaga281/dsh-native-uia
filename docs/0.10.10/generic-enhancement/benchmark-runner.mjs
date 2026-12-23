#!/usr/bin/env node
// Real-window benchmark for the 0.10.10 generic waiting candidate.
// Run once against the detached 0.10.9 baseline worktree and once against this worktree.
// The only shared input is a real Microsoft Edge window obtained from cua.getApp in this session;
// capture/OCR runs through each tree's real VisionDaemon and real worker/bin binaries (no mocks).
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const argv = Object.fromEntries(process.argv.slice(2).flatMap((v, i, a) => v.startsWith('--') ? [[v.slice(2), a[i + 1]]] : []));
const root = resolve(argv.root || process.cwd());
const phase = String(argv.phase || 'after');
const scenes = String(argv.scenes || 'stable_full,stable_region,parse,find,text_wait').split(',').filter(Boolean);
const outDir = resolve(argv.out || join(root, 'docs/0.10.10/generic-enhancement', phase));
const hwnd = String(argv.windowId || process.env.BENCH_WINDOW_ID || '2426618');
const appHandle = String(argv.appHandle || process.env.BENCH_APP_HANDLE || '718dd50482194804a900fec42f8ce065');
const exe = String(argv.exe || process.env.BENCH_EXE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
const N = Number(argv.n || 10);
const settleMs = Number(argv.stableMs || 250);
const intervalMs = Number(argv.intervalMs || 100);
const timeoutMs = Number(argv.timeoutMs || 5000);
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const commit = (await import('node:child_process')).execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const stub = 'data:text/javascript,' + encodeURIComponent('export const defineTool=x=>x;');
const hook = registerHooks({ resolve(s, c, n) { return s === '@deepseek-ai/dsh-tools' ? { shortCircuit: true, url: stub } : n(s, c); } });
const { VisionDaemon } = await import(pathToFileURL(join(root, 'src/vision-daemon.js')).href);
const { registerOcrTools } = await import(pathToFileURL(join(root, 'src/toolkit/ocr-tools.js')).href);
const { registerScreenTools } = await import(pathToFileURL(join(root, 'src/toolkit/screen-tools.js')).href);
const { registerPopupTools } = await import(pathToFileURL(join(root, 'src/toolkit/popup-tools.js')).href);
hook.deregister();

const agent = { id: 'benchmark-real-window' };
const identity = { id: createHash('sha256').update(exe).digest('hex'), name: 'Microsoft Edge', executablePath: exe };
const live = new AbortController();
const binding = Symbol('bench-window');
const bindingLife = new AbortController();
const access = { async authorizeWindowRead(_agent, handle, window) {
  return handle === appHandle && window === hwnd && !live.signal.aborted ? identity : undefined;
}, async authorizeObservationBinding(_agent, handle, window, signal) {
  if (handle !== appHandle || window !== hwnd || signal?.aborted || bindingLife.signal.aborted) return undefined;
  return { binding, identity, signal: bindingLife.signal, current: () => !bindingLife.signal.aborted };
} };
const tools = new Map();
const ctx = { get(k) { return k === 'cuaAccess' ? access : undefined; }, tools: { register(t) { tools.set(t.name, t); return () => {}; } } };
const vision = new VisionDaemon();
const store = { step() {} };
registerOcrTools(ctx, { vision, store, activity: { observe() {} }, stateCache: new Map(), captureDir: join(outDir, '_tmp'), images: { project() {} } });
mkdirSync(join(outDir, '_tmp'), { recursive: true });
registerScreenTools(ctx, { vision, store, activity: { observe() {} }, audit: { record() {} }, captureDir: join(outDir, '_tmp'), images: { project() {} } });
registerPopupTools(ctx, { vision, store, activity: { observe() {} }, audit: { record() {} }, captureDir: join(outDir, '_tmp'), images: { project() {} } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (x) => Math.round(x * 10) / 10;
const median = (xs) => { const a = [...xs].sort((x,y) => x-y); const n=a.length; return n ? (n%2 ? a[(n-1)/2] : (a[n/2-1]+a[n/2])/2) : null; };
const p95 = (xs) => { const a=[...xs].sort((x,y)=>x-y); return a[Math.max(0,Math.ceil(0.95*a.length)-1)]; };
const write = (name, obj) => { mkdirSync(dirname(join(outDir, name)), {recursive:true}); writeFileSync(join(outDir, name), JSON.stringify(obj, null, 2) + '\n'); };
function withTimeout(p, ms) { return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('bench budget')), ms))]); }
async function call(name, args) {
  const t = performance.now();
  try { const out = await withTimeout(Promise.resolve(tools.get(name).execute({appHandle, windowId:hwnd, ...args}, {agent, signal:live.signal})), timeoutMs + 7000); return { ms: round(performance.now()-t), out: String(out) }; }
  catch (e) { return { ms: round(performance.now()-t), out: '', error: String(e.message || e) }; }
}
function record(id, title, runs, extra = {}) {
  const okRuns = runs.filter(r => r.ok === true);
  const durations = runs.map(r => r.durationMs).filter(Number.isFinite);
  const obj = {
    schema: 'yuping.real-bench.v1', sceneId: id, scene: title, phase,
    root, commit, version,
    command: `node docs/0.10.10/generic-enhancement/benchmark-runner.mjs --root <tree> --phase ${phase} --scenes ${id} --out <dir> --n ${N} --windowId ${hwnd}`,
    startedAt: process.env.BENCH_STARTED_AT || new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    protocol: { n: N, warmup: 'vision.captureWindow(hwnd, maxDim=800, timeoutMs=5000) once before counting; all samples in one warmed VisionDaemon', timeoutMs },
    window: { hwnd, appName: 'Microsoft Edge', authorizedVia: 'cua.getApp(MSEdge) in the same session; appHandle passed only in-process not recorded' },
    runs, summary: { n: runs.length, successes: okRuns.length, successRatePct: runs.length ? Math.round(1000*okRuns.length/runs.length)/10 : 0, medianMs: durations.length ? round(median(durations)) : null, p95Ms: durations.length ? round(p95(durations)) : null },
    ...extra,
  };
  write(`${id}.json`, obj); return obj;
}
let warm;
{
  const t = performance.now();
  warm = await vision.captureWindow(Number(hwnd), { maxDim: 800, timeoutMs: 5000 });
  if (!warm?.ok) throw new Error('warm-up failed: ' + JSON.stringify(warm));
  console.error(`[warm] ${version} ${Math.round(performance.now()-t)}ms ${warm.width}x${warm.height} hash=${warm.hash}`);
}
const todo = new Set(scenes);
if (todo.delete('stable_full')) {
  const runs = [];
  if (phase === 'baseline') {
    for (let i=0;i<N;i++) { const t=performance.now(); await sleep(1000); const r=await vision.captureWindow(Number(hwnd), {maxDim:800,timeoutMs:5000}); runs.push({i:i+1,durationMs:round(performance.now()-t),ok:!!r.ok,detail:`fixedSleep1000+snapshot ${r.width}x${r.height}`}); }
    const legacy = await call('computer_wait', {until:'stable', timeouts:undefined, stableMs:settleMs, timeoutMs:1000, intervalMs});
    record('stable_full','全窗静稳等待（稳定落定）',runs,{baselineMethod:'pre-change workflow: fixed 1000ms sleep + one real snapshot; old computer_wait stable unsupported',legacyAttempt:{ms:legacy.ms,out:legacy.out.slice(0,300)}});
  } else {
    for (let i=0;i<N;i++) { const r=await call('computer_wait',{until:'stable',stableMs:settleMs,timeoutMs,intervalMs}); const ok=/画面已连续稳定/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:ok?r.out.slice(0,180):r.out.slice(0,180)}); }
    record('stable_full','全窗静稳等待（稳定落定）',runs,{method:'computer_wait until=stable',stableMs:settleMs,intervalMs});
  }
}
if (todo.delete('stable_region')) {
  const region='0,0,800,100'; const runs=[];
  if (phase === 'baseline') {
    for (let i=0;i<N;i++) { const t=performance.now(); await sleep(1000); const c=await vision.captureWindow(Number(hwnd),{maxDim:800,timeoutMs:5000}); let ok=false; try { const h=await vision.hashWindowRegion(c,{region:{x:0,y:0,w:800,h:100,relative:false},timeoutMs:5000}); ok=!!h.ok; } catch{} runs.push({i:i+1,durationMs:round(performance.now()-t),ok,detail:'fixedSleep1000+region snapshot'}); }
    record('stable_region','区域静稳等待（只比较区域）',runs,{region,baselineMethod:'pre-change workflow: fixed 1000ms sleep + hashWindowRegion'});
  } else {
    for (let i=0;i<N;i++) { const r=await call('computer_wait',{until:'stable',stableMs:settleMs,timeoutMs:timeoutMs,intervalMs,region}); const ok=/指定区域画面已连续稳定/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:ok?r.out.slice(0,180):r.out.slice(0,180)}); }
    record('stable_region','区域静稳等待（只比较区域）',runs,{region,method:'computer_wait until=stable region'});
  }
}
if (todo.delete('parse')) {
  const runs=[]; for(let i=0;i<N;i++){const r=await call('computer_parse',{query:'搜索',maxLines:5,includeImage:false}); const ok=/OCR 命中|解析/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:r.out.slice(0,120)});} record('parse','OCR 文本读取（computer_parse）',runs,{});
}
if (todo.delete('find')) {
  const runs=[]; for(let i=0;i<N;i++){const r=await call('computer_find',{query:'搜索',maxResults:5}); const ok=/OCR 命中|视觉定位/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:r.out.slice(0,120)});} record('find','OCR 文本定位（computer_find）',runs,{});
}
if (todo.delete('annotate')) {
  const runs=[]; for(let i=0;i<N;i++){const r=await call('computer_annotate',{maxDim:800,includeImage:false,detail:'compact'}); const ok=/Set-of-Mark 标注图/.test(r.out)&&/已画框：是/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:r.out.slice(0,260)});} record('annotate','OCR 编号标注（computer_annotate）',runs,{includeImage:false,maxDim:800});
}
if (todo.delete('text_wait')) {
  const runs=[]; for(let i=0;i<N;i++){const r=await call('computer_wait',{until:'text',text:'搜索',timeoutMs:3000,intervalMs:100}); const ok=/新帧已识别到文字/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:r.out.slice(0,600)});} record('text_wait','OCR 文本出现等待（computer_wait until=text）',runs,{query:'搜索'});
}
if (todo.delete('changed_full')) {
  const runs=[]; for(let i=0;i<N;i++){const r=await call('computer_wait',{until:'changed',timeoutMs:3000,intervalMs:100}); const ok=/新帧与基准帧不同/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:r.out.slice(0,600)});} record('changed_full','全窗像素变化等待（computer_wait until=changed）',runs,{trigger:'cua_run_code 编排：预热后等 1200ms 调 reWin.click(设置及其他元素) 打开真实菜单，测量结束后 reWin.pressKey(Escape) 关闭'});
}
if (todo.delete('changed_region')) {
  const runs=[]; for(let i=0;i<N;i++){const r=await call('computer_wait',{until:'changed',region:'1900,0,660,1400',timeoutMs:3000,intervalMs:100}); const ok=/指定区域画面已发生变化/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:r.out.slice(0,600)});} record('changed_region','区域像素变化等待（computer_wait until=changed + region）',runs,{region:'1900,0,660,1400'});
}
if (todo.delete('screen')) {
  const runs=[]; for(let i=0;i<N;i++){const r=await call('computer_screen',{ocr:false,includeImage:false,maxDim:1280}); const ok=/整屏截图（monitor=/.test(r.out); runs.push({i:i+1,durationMs:r.ms,ok,detail:r.out.slice(0,200)});} record('screen','整屏截图（computer_screen）',runs,{});
}
if (todo.delete('popup_capture')) {
  const runs=[]; for(let i=0;i<N;i++){const t0=performance.now(); const l=await call('computer_popup',{action:'list',detail:'compact'}); const pm=l.out.match(/popupWindowId=(\d+)/); let ok=false, detail=''; let ms=Math.round(performance.now()-t0); if(pm){const c=await call('computer_popup',{action:'capture',popupWindowId:pm[1],maxDim:500,ocr:false,includeImage:false}); ok=/弹窗截图（hwnd=/.test(c.out)&&/输出图像 \d+x\d+/.test(c.out); detail=c.out.slice(0,260); ms=Math.round(performance.now()-t0);} else detail=l.out.slice(0,260); runs.push({i:i+1,durationMs:ms,ok,detail});} record('popup_capture','独立弹窗枚举与绑定截图（computer_popup list+capture）',runs,{trigger:'cua_run_code: real Edge 设置菜单已打开，保持打开；runner 只做只读 list+capture'});
}
if (todo.delete('popup_probe')) {
  const l=await call('computer_popup',{action:'list',detail:'full'}); console.log('LIST::'+l.out.slice(0,3000)); const pm=l.out.match(/popupWindowId=(\d+)/); console.log('PM::'+pm?.[1]); if(pm){const c=await call('computer_popup',{action:'capture',popupWindowId:pm[1],maxDim:500,ocr:true,detail:'full',query:''}); console.log('CAPTURE::'+c.out.slice(0,6000));}
}
if (todo.delete('popup_scroll')) {
  const runs=[]; for(let i=0;i<N;i++){const l=await call('computer_popup',{action:'list',detail:'compact'}); const pm=l.out.match(/popupWindowId=(\d+)/); if(!pm){runs.push({i:i+1,durationMs:0,ok:false,detail:l.out.slice(0,200)});continue;} const t0=performance.now(); const c=await call('computer_popup',{action:'scroll',popupWindowId:pm[1],x:300,y:500,deltaLinesX:0,deltaLinesY:-1}); const ms=Math.round(performance.now()-t0); const after=await call('computer_popup',{action:'list',detail:'compact'}); const ok=/已向弹窗 hwnd=\d+.*发送滚轮滚动/.test(c.out)&&/可见顶层窗口 2 个/.test(after.out); runs.push({i:i+1,durationMs:ms,ok,detail:c.out.slice(0,260)});} record('popup_scroll','独立弹窗滚动（computer_popup scroll，菜单保持打开）',runs,{trigger:'cua_run_code: real Edge 设置菜单已打开并保持；runner 先 list 得 popupWindowId 再 scroll x=300,y=500,deltaLinesY=-1，随后 list 确认弹窗仍在',coords:{x:300,y:500,deltaLinesY:-1}});
}
if (todo.delete('popup_click')) {
  const runs=[]; for(let i=0;i<N;i++){const l=await call('computer_popup',{action:'list',detail:'compact'}); const pm=l.out.match(/popupWindowId=(\d+)/); if(!pm){runs.push({i:i+1,durationMs:0,ok:false,detail:l.out.slice(0,200)});continue;} const t0=performance.now(); const c=await call('computer_popup',{action:'click',popupWindowId:pm[1],x:133,y:37,button:'left',clickCount:1,waitClose:true}); const ms=Math.round(performance.now()-t0); const after=await call('computer_popup',{action:'list',detail:'compact'}); const ok=/已向弹窗 hwnd=\d+.*发送单击/.test(c.out)&&/可见顶层窗口 1 个/.test(after.out); runs.push({i:i+1,durationMs:ms,ok,detail:c.out.slice(0,260)});} record('popup_click','独立弹窗点击（computer_popup click 新建标签页项）',runs,{trigger:'每一轮 cua_run_code 重新打开 Edge 设置菜单并保持；runner list 得 popupWindowId 后 click (133,37)「新建标签页」，waitClose 确认菜单关闭为 1 个顶层窗口，之后 cua 关闭新标签页',coords:{x:133,y:37,target:'新建标签页'}});
}
if (todo.size) throw new Error('unknown scenes: '+[...todo].join(','));
vision.dispose();
console.error(`[done] ${phase} ${[...scenes].join(',')}`);
