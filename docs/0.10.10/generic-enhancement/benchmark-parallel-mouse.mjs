#!/usr/bin/env node
// SC-16 real multi-window parallel virtual mouse (move subpath) via each tree's real PointerHub
// + real pointerhost.exe, using two authorized Edge windows of the same application handle.
// No system mouse/focus input. Measures parallel move only; click/drag/scroll not measured.
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const argv = Object.fromEntries(process.argv.slice(2).flatMap((v, i, a) => v.startsWith('--') ? [[v.slice(2), a[i + 1]]] : []));
const root = resolve(argv.root || process.cwd());
const phase = String(argv.phase || 'after');
const N = Number(argv.n || 10);
const hwnds = String(argv.windowIds || '6816952,7670420').split(',').map(s=>s.trim()).filter(Boolean);
const appHandle = String(argv.appHandle);
const exe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const outDir = resolve(argv.out || join(root, 'docs/0.10.10/generic-enhancement', phase));
const { PointerHub } = await import(pathToFileURL(join(root, 'src/pointers/hub.js')).href);
const identity = { id: createHash('sha256').update(exe).digest('hex'), name: 'Microsoft Edge', executablePath: exe };
const access = { async authorizeWindowRead(_agent, handle, window) { return handle === appHandle && hwnds.includes(window) ? identity : undefined; } };
const ctx = { get(k) { return k === 'cuaAccess' ? access : undefined; } };
const store = { multiPointer: true, parallelWindows: true, readOnly: false, pointerMode: 'background', customKeywords: [], customApps: [], winAnimOn: false };
const audit = { records: 0, record() { this.records++; } };
const hostExe = argv.hostExe ? resolve(String(argv.hostExe)) : join(root, 'worker', 'bin', 'pointerhost.exe');
const hub = new PointerHub(ctx, { store, audit, logger: () => {}, exePath: hostExe, canRenderOfficialCue: () => false });
const execution = { agent: { id: 'benchmark-real-window' }, signal: new AbortController().signal };
const ids = [];
const runs = [];
try {
  for (const hwnd of hwnds) {
    const created = await hub.perform('create', { appHandle, windowId: hwnd }, execution);
    const id = created?.pointer?.pointerId || '';
    if (!created?.ok || !id) throw new Error('create failed for '+hwnd+': '+JSON.stringify(created).slice(0,400));
    ids.push(id);
  }
  if (ids.length < 2) throw new Error('need 2 windows for parallel');
  const actions = () => ids.map((pointerId,i)=>({ action:'move', pointerId, x:600+i, y:500 }));
  await hub.perform('parallel', { actions: actions() }, execution); // warm-up, not counted
  for (let i = 0; i < N; i++) {
    const t0 = performance.now();
    const r = await hub.perform('parallel', { actions: actions() }, execution);
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    const rs = Array.isArray(r?.results) ? r.results : [];
    const ok = r?.ok === true && rs.length === ids.length && rs.every(x=>x.ok===true && x.posted===true && Number(x.messages)>0);
    runs.push({ i: i+1, durationMs: ms, ok, detail: `ok=${r?.ok===true}; results=${rs.length}; posted=${rs.map(x=>x.posted===true).join(',')}; messages=${rs.map(x=>Number(x.messages)||0).join(',')}` });
    if(i===0) console.error('first parallel raw:', JSON.stringify(r).slice(0,1200));
  }
} finally {
  for (const pointerId of ids) { try { await hub.perform('close', { pointerId }, execution); } catch {} }
  try { await hub.dispose(); } catch {}
}
const ds = runs.map(r=>r.durationMs).sort((a,b)=>a-b);
const med = ds.length%2 ? ds[(ds.length-1)/2] : (ds[ds.length/2-1]+ds[ds.length/2])/2;
const ok = runs.filter(r=>r.ok).length;
const obj = {
  schema:'yuping.real-bench.v1', sceneId:'mouse_parallel', scene:'多窗并行虚拟鼠标 parallel move（computer_mouse / PointerHub，两个真实授权 Edge 窗口）', phase,
  root, commit:'58c47b734eab32ceedbbb0d07c8e48f89487d05f', version:phase==='after'?'0.10.10':'0.10.9',
  command:`node docs/0.10.10/generic-enhancement/benchmark-parallel-mouse.mjs --root <tree> --phase ${phase} --n ${N} --out <dir> --windowIds ${hwnds.join(',')} --appHandle <session handle>`,
  startedAt:new Date().toISOString(), finishedAt:new Date().toISOString(),
  protocol:{n:N,warmup:'1 parallel move after creating 2 pointers; counted parallel move at (600,500) and (601,500); winAnimOn=false; canRenderOfficialCue=false'},
  window:{hwnds,appName:'Microsoft Edge',note:'two real top-level Edge windows under the same appHandle, opened by Ctrl+N in the authorized Edge app'},
  runs, summary:{n:runs.length,successes:ok,successRatePct:Math.round(1000*ok/runs.length)/10,medianMs:Math.round(med*10)/10,p95Ms:ds[Math.max(0,Math.ceil(0.95*ds.length)-1)]},
  note:'SC-16 primary parallel move subpath. Remaining click/drag/scroll subpaths are measured in mouse_parallel_actions.json. Both windows belong to the same authorized Edge application handle; PointerHub #parallel checks distinct top-level HWNDs. PointerHub and pointerhost.exe are unchanged between trees; script run separately against each tree.',
};
mkdirSync(outDir,{recursive:true}); writeFileSync(join(outDir,'mouse_parallel.json'),JSON.stringify(obj,null,2)+'\n');
console.log('SUMMARY',JSON.stringify(obj.summary));
