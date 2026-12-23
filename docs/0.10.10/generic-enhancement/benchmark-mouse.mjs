#!/usr/bin/env node
// SC-15 real-window single-window background virtual mouse (move subpath) via each tree's
// real PointerHub + real pointerhost.exe against the already-authorized Edge window.
// No system mouse/focus input: pointerhost uses window messages only. We measure move only.
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const argv = Object.fromEntries(process.argv.slice(2).flatMap((v, i, a) => v.startsWith('--') ? [[v.slice(2), a[i + 1]]] : []));
const root = resolve(argv.root || process.cwd());
const phase = String(argv.phase || 'after');
const N = Number(argv.n || 10);
const hwnd = String(argv.windowId || '7670420');
const appHandle = String(argv.appHandle);
const exe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const outDir = resolve(argv.out || join(root, 'docs/0.10.10/generic-enhancement', phase));
const { PointerHub } = await import(pathToFileURL(join(root, 'src/pointers/hub.js')).href);
const identity = { id: createHash('sha256').update(exe).digest('hex'), name: 'Microsoft Edge', executablePath: exe };
const access = { async authorizeWindowRead(_agent, handle, window) { return handle === appHandle && window === hwnd ? identity : undefined; } };
const ctx = { get(k) { return k === 'cuaAccess' ? access : undefined; } };
const store = { multiPointer: true, parallelWindows: true, readOnly: false, pointerMode: 'background', customKeywords: [], customApps: [], winAnimOn: false };
const audit = { records: 0, record() { this.records++; } };
const hostExe = argv.hostExe ? resolve(String(argv.hostExe)) : join(root, 'worker', 'bin', 'pointerhost.exe');
const hub = new PointerHub(ctx, { store, audit, logger: () => {}, exePath: hostExe, canRenderOfficialCue: () => false });
const execution = { agent: { id: 'benchmark-real-window' }, signal: new AbortController().signal };
let pointerId = '';
const runs = [];
try {
  const created = await hub.perform('create', { appHandle, windowId: hwnd }, execution);
  pointerId = created?.pointer?.pointerId || '';
  if (!created?.ok || !pointerId) throw new Error('create failed: ' + JSON.stringify(created).slice(0, 500));
  // Warm up one move outside the counted series.
  await hub.perform('move', { pointerId, x: 600, y: 500 }, execution);
  for (let i = 0; i < N; i++) {
    const t0 = performance.now();
    const r = await hub.perform('move', { pointerId, x: 600 + (i % 3), y: 500 + (i % 2) }, execution);
    if (i === 0) console.error('first move raw:', JSON.stringify(r).slice(0, 1000));
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    const ok = r?.ok === true && r?.posted === true && Number(r?.messages) > 0;
    runs.push({ i: i + 1, durationMs: ms, ok, detail: `posted=${r?.posted === true}; messages=${Number(r?.messages) || 0}; outcome=${String(r?.outcome || '')}` });
  }
} finally {
  try { if (pointerId) await hub.perform('close', { pointerId }, execution); } catch {}
  try { await hub.dispose(); } catch {}
}
const ds = runs.map(r => r.durationMs).sort((a, b) => a - b);
const med = ds.length % 2 ? ds[(ds.length - 1) / 2] : (ds[ds.length / 2 - 1] + ds[ds.length / 2]) / 2;
const ok = runs.filter(r => r.ok).length;
const obj = {
  schema: 'yuping.real-bench.v1', sceneId: 'mouse_move', scene: '单窗后台虚拟鼠标 move（computer_mouse / PointerHub，窗口消息，不动系统光标）', phase,
  root, commit: '58c47b734eab32ceedbbb0d07c8e48f89487d05f', version: phase === 'after' ? '0.10.10' : '0.10.9',
  command: `node docs/0.10.10/generic-enhancement/benchmark-mouse.mjs --root <tree> --phase ${phase} --n ${N} --out <dir> --windowId ${hwnd} --appHandle <session handle>`,
  startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
  protocol: { n: N, warmup: '1 move (600,500) after create; counted moves at x=600..602,y=500..501; same authorized Edge window; winAnimOn=false; canRenderOfficialCue=false (no visible overlay)' },
  window: { hwnd, appName: 'Microsoft Edge' }, runs,
  summary: { n: runs.length, successes: ok, successRatePct: Math.round(1000 * ok / runs.length) / 10, medianMs: Math.round(med * 10) / 10, p95Ms: ds[Math.max(0, Math.ceil(0.95 * ds.length) - 1)] },
  note: 'SC-15 primary move subpath. Remaining click/drag/scroll subpaths are measured in mouse_actions.json. The PointerHub and pointerhost.exe are unchanged between trees; same script run separately against each tree.',
};
mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'mouse_move.json'), JSON.stringify(obj, null, 2) + '\n');
console.log('SUMMARY', JSON.stringify(obj.summary));
