#!/usr/bin/env node
// SC-15 remaining subpaths: single-window background virtual mouse click + drag + scroll.
// Uses each tree's real PointerHub + real pointerhost.exe against the authorized Edge window.
// One counted cycle performs click -> drag -> scroll sequentially; each result must be posted.
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const argv = Object.fromEntries(process.argv.slice(2).flatMap((v, i, a) => v.startsWith('--') ? [[v.slice(2), a[i + 1]]] : []));
const root = resolve(argv.root || process.cwd());
const phase = String(argv.phase || 'after');
const N = Number(argv.n || 10);
const hwnd = String(argv.windowId || '2624612');
const appHandle = String(argv.appHandle);
const exe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const outDir = resolve(argv.out || join(root, 'docs/0.10.10/generic-enhancement', phase));
const { PointerHub } = await import(pathToFileURL(join(root, 'src/pointers/hub.js')).href);
const identity = { id: createHash('sha256').update(exe).digest('hex'), name: 'Microsoft Edge', executablePath: exe };
const access = { async authorizeWindowRead(_agent, handle, window) { return handle === appHandle && window === hwnd ? identity : undefined; } };
const ctx = { get(k) { return k === 'cuaAccess' ? access : undefined; } };
const store = { multiPointer: true, parallelWindows: true, readOnly: false, pointerMode: 'background', customKeywords: [], customApps: [], winAnimOn: false };
const hub = new PointerHub(ctx, { store, audit: { record() {} }, logger: () => {}, exePath: argv.hostExe ? resolve(String(argv.hostExe)) : join(root, 'worker', 'bin', 'pointerhost.exe'), canRenderOfficialCue: () => false });
const execution = { agent: { id: 'benchmark-real-window' }, signal: new AbortController().signal };
let pointerId = '';
const runs = [];
try {
  const created = await hub.perform('create', { appHandle, windowId: hwnd }, execution);
  pointerId = created?.pointer?.pointerId || '';
  if (!created?.ok || !pointerId) throw new Error('create failed: '+JSON.stringify(created).slice(0,300));
  const act = async () => {
    const t0 = performance.now();
    const c = await hub.perform('click', { pointerId, x: 2214, y: 90, button: 'left', clickCount: 1, holdMs: 30 }, execution);
    const cms = Math.round((performance.now() - t0) * 10) / 10;
    const t1 = performance.now();
    const d = await hub.perform('drag', { pointerId, fromX: 2100, fromY: 90, toX: 2300, toY: 90, durationMs: 60, button: 'left' }, execution);
    const dms = Math.round((performance.now() - t1) * 10) / 10;
    const t2 = performance.now();
    const s = await hub.perform('scroll', { pointerId, x: 1280, y: 700, deltaLinesX: 0, deltaLinesY: 1 }, execution);
    const sms = Math.round((performance.now() - t2) * 10) / 10;
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    const ok = [c,d,s].every(x => x?.ok === true && x?.posted === true && Number(x?.messages) > 0);
    return { durationMs: ms, ok, detail: `click.ok=${c?.ok===true} posted=${c?.posted===true} msg=${c?.messages||0}; drag.ok=${d?.ok===true} posted=${d?.posted===true} msg=${d?.messages||0}; scroll.ok=${s?.ok===true} posted=${s?.posted===true} msg=${s?.messages||0}`, stepMs: { click: cms, drag: dms, scroll: sms } };
  };
  await act(); // warm-up, not counted
  for (let i = 0; i < N; i++) runs.push({ i: i + 1, ...(await act()) });
  if (runs[0]) console.error('first full action cycle:', JSON.stringify(runs[0]).slice(0, 800));
} finally {
  try { if (pointerId) await hub.perform('close', { pointerId }, execution); } catch {}
  try { await hub.dispose(); } catch {}
}
const ds = runs.map(r => r.durationMs).sort((a, b) => a - b);
const med = ds.length % 2 ? ds[(ds.length - 1) / 2] : (ds[ds.length / 2 - 1] + ds[ds.length / 2]) / 2;
const ok = runs.filter(r => r.ok).length;
const obj = {
  schema: 'yuping.real-bench.v1', sceneId: 'mouse_actions', scene: '单窗后台虚拟鼠标 click+drag+scroll 子路径（computer_mouse / PointerHub）', phase,
  root, commit: '58c47b734eab32ceedbbb0d07c8e48f89487d05f', version: phase === 'after' ? '0.10.10' : '0.10.9',
  command: `node docs/0.10.10/generic-enhancement/benchmark-mouse-actions.mjs --root <tree> --phase ${phase} --n ${N} --out <dir> --windowId ${hwnd} --appHandle <session handle>`,
  startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
  protocol: { n: N, warmup: '1 full action cycle after create', cycle: 'click at (2214,90) on the new-tab 搜索框, drag (2100,90)->(2300,90) inside that edit, scroll at (1280,700) deltaLinesY=1; all window-local physical px; winAnimOn=false; canRenderOfficialCue=false' },
  window: { hwnd, appName: 'Microsoft Edge' }, runs,
  summary: { n: runs.length, successes: ok, successRatePct: Math.round(1000 * ok / runs.length) / 10, medianMs: Math.round(med * 10) / 10, p95Ms: ds[Math.max(0, Math.ceil(0.95 * ds.length) - 1)] },
  note: 'SC-15 remaining subpaths: click/drag/scroll. success = each native result ok+posted+messages>0. PointerHub and pointerhost.exe unchanged between trees; script run separately against each tree.',
};
mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'mouse_actions.json'), JSON.stringify(obj, null, 2) + '\n');
console.log('SUMMARY', JSON.stringify(obj.summary));
