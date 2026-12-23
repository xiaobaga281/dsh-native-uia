#!/usr/bin/env node
// SC-16 remaining subpaths: two-window parallel background virtual mouse click+drag+scroll.
// Uses each tree's real PointerHub + real pointerhost.exe against two authorized Edge windows.
// One counted cycle performs three parallel groups: click both -> drag both -> scroll both.
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const argv = Object.fromEntries(process.argv.slice(2).flatMap((v, i, a) => v.startsWith('--') ? [[v.slice(2), a[i + 1]]] : []));
const root = resolve(argv.root || process.cwd());
const phase = String(argv.phase || 'after');
const N = Number(argv.n || 10);
const hwnds = String(argv.windowIds || '').split(',').map(s => s.trim()).filter(Boolean);
const appHandle = String(argv.appHandle);
const exe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const outDir = resolve(argv.out || join(root, 'docs/0.10.10/generic-enhancement', phase));
const { PointerHub } = await import(pathToFileURL(join(root, 'src/pointers/hub.js')).href);
const identity = { id: createHash('sha256').update(exe).digest('hex'), name: 'Microsoft Edge', executablePath: exe };
const access = { async authorizeWindowRead(_agent, handle, window) { return handle === appHandle && hwnds.includes(window) ? identity : undefined; } };
const ctx = { get(k) { return k === 'cuaAccess' ? access : undefined; } };
const store = { multiPointer: true, parallelWindows: true, readOnly: false, pointerMode: 'background', customKeywords: [], customApps: [], winAnimOn: false };
const hub = new PointerHub(ctx, { store, audit: { record() {} }, logger: () => {}, exePath: argv.hostExe ? resolve(String(argv.hostExe)) : join(root, 'worker', 'bin', 'pointerhost.exe'), canRenderOfficialCue: () => false });
const execution = { agent: { id: 'benchmark-real-window' }, signal: new AbortController().signal };
const ids = [];
const runs = [];
try {
  for (const hwnd of hwnds) {
    const created = await hub.perform('create', { appHandle, windowId: hwnd }, execution);
    const id = created?.pointer?.pointerId || '';
    if (!created?.ok || !id) throw new Error('create failed '+hwnd+': '+JSON.stringify(created).slice(0,300));
    ids.push(id);
  }
  if (ids.length !== 2) throw new Error('need exactly two windows for this action-set');
  const mk = (action) => ids.map((pointerId, i) => action === 'click'
    ? { action, pointerId, x: 2214, y: 90, button: 'left', clickCount: 1, holdMs: 30 }
    : action === 'drag'
      ? { action, pointerId, fromX: 2100, fromY: 90, toX: 2300, toY: 90, durationMs: 60, button: 'left' }
      : { action, pointerId, x: 1280, y: 700, deltaLinesX: 0, deltaLinesY: 1 });
  const one = async () => {
    const t0 = performance.now();
    const c = await hub.perform('parallel', { actions: mk('click') }, execution);
    const cms = Math.round((performance.now() - t0) * 10) / 10;
    const t1 = performance.now();
    const d = await hub.perform('parallel', { actions: mk('drag') }, execution);
    const dms = Math.round((performance.now() - t1) * 10) / 10;
    const t2 = performance.now();
    const s = await hub.perform('parallel', { actions: mk('scroll') }, execution);
    const sms = Math.round((performance.now() - t2) * 10) / 10;
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    const good = (r) => r?.ok === true && Array.isArray(r.results) && r.results.length === 2 && r.results.every(x => x.ok === true && x.posted === true && Number(x.messages) > 0);
    const ok = good(c) && good(d) && good(s);
    return { durationMs: ms, ok, detail: `click.ok=${good(c)} posted=${c?.results?.map(x=>x.posted===true).join(',')} msg=${c?.results?.map(x=>Number(x.messages)||0).join(',')}; drag.ok=${good(d)} msg=${d?.results?.map(x=>Number(x.messages)||0).join(',')}; scroll.ok=${good(s)} msg=${s?.results?.map(x=>Number(x.messages)||0).join(',')}`, stepMs: { click: cms, drag: dms, scroll: sms } };
  };
  await one(); // warm-up, not counted
  for (let i = 0; i < N; i++) runs.push({ i: i + 1, ...(await one()) });
  if (runs[0]) console.error('first parallel action cycle:', JSON.stringify(runs[0]).slice(0, 800));
} finally {
  for (const pointerId of ids) { try { await hub.perform('close', { pointerId }, execution); } catch {} }
  try { await hub.dispose(); } catch {}
}
const ds = runs.map(r => r.durationMs).sort((a, b) => a - b);
const med = ds.length % 2 ? ds[(ds.length - 1) / 2] : (ds[ds.length / 2 - 1] + ds[ds.length / 2]) / 2;
const ok = runs.filter(r => r.ok).length;
const obj = {
  schema: 'yuping.real-bench.v1', sceneId: 'mouse_parallel_actions', scene: '多窗并行虚拟鼠标 click+drag+scroll 子路径（computer_mouse parallel）', phase,
  root, commit: '58c47b734eab32ceedbbb0d07c8e48f89487d05f', version: phase === 'after' ? '0.10.10' : '0.10.9',
  command: `node docs/0.10.10/generic-enhancement/benchmark-parallel-mouse-actions.mjs --root <tree> --phase ${phase} --n ${N} --out <dir> --windowIds ${hwnds.join(',')} --appHandle <session handle>`,
  startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
  protocol: { n: N, warmup: '1 full three-group cycle after creating 2 pointers', cycle: 'parallel click both at (2214,90) -> parallel drag both (2100,90)->(2300,90) -> parallel scroll both at (1280,700) deltaLinesY=1; window-local physical px; winAnimOn=false; canRenderOfficialCue=false' },
  window: { hwnds, appName: 'Microsoft Edge' }, runs,
  summary: { n: runs.length, successes: ok, successRatePct: Math.round(1000 * ok / runs.length) / 10, medianMs: Math.round(med * 10) / 10, p95Ms: ds[Math.max(0, Math.ceil(0.95 * ds.length) - 1)] },
  note: 'SC-16 remaining subpaths: parallel click/drag/scroll. success = each group ok, both results ok+posted+messages>0. Two Edge windows under same appHandle; PointerHub #parallel checks distinct HWNDs.',
};
mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'mouse_parallel_actions.json'), JSON.stringify(obj, null, 2) + '\n');
console.log('SUMMARY', JSON.stringify(obj.summary));
