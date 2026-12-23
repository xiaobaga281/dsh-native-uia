#!/usr/bin/env node
// Real local-file measurement for SC-18 (computer_note / computer_recipe storage paths).
// No GUI is involved in these two helpers; no window data is read. Uses each tree's real modules
// and real temp files, seeds once, then times 10 independent search+get cycles.
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const argv = Object.fromEntries(process.argv.slice(2).flatMap((v, i, a) => v.startsWith('--') ? [[v.slice(2), a[i + 1]]] : []));
const root = resolve(argv.root || process.cwd());
const phase = String(argv.phase || 'after');
const N = Number(argv.n || 10);
const outDir = resolve(argv.out || join(root, 'docs/0.10.10/generic-enhancement', phase));
const { AppNotes } = await import(pathToFileURL(join(root, 'src/notes.js')).href);
const { RecipeLibrary } = await import(pathToFileURL(join(root, 'src/recipes.js')).href);
const dir = mkdtempSync(join(tmpdir(), 'yp-bench-memory-'));
const notes = new AppNotes(dir);
const recipes = new RecipeLibrary(dir);
const seedNote = notes.save('MSEdge', '设置菜单可通过标题栏按钮打开');
const seedRecipe = recipes.save({ name: 'benchmark-settings-menu', app: 'MSEdge', description: 'generic benchmark recipe', code: 'await win.pressKey("{{key}}");' });
if (!seedNote?.ok || !seedRecipe?.ok) { console.error('seed failed', seedNote, seedRecipe); process.exit(2); }
const runs = [];
for (let i = 0; i < N; i++) {
  const t0 = performance.now();
  const hits = notes.search('MSEdge', '设置菜单', 3);
  const got = recipes.get('benchmark-settings-menu', { key: 'Escape' });
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  const ok = Array.isArray(hits) && hits.length > 0 && got?.ok === true && got.renderedCode === 'await win.pressKey("Escape");';
  runs.push({ i: i + 1, durationMs: ms, ok, detail: `notesHits=${Array.isArray(hits) ? hits.length : -1}; recipeOk=${got?.ok === true}; renderedCodeOk=${got?.renderedCode === 'await win.pressKey("Escape");'}` });
}
const ds = runs.map(r => r.durationMs).sort((a, b) => a - b);
const med = ds.length % 2 ? ds[(ds.length - 1) / 2] : (ds[ds.length / 2 - 1] + ds[ds.length / 2]) / 2;
const ok = runs.filter(r => r.ok).length;
const obj = {
  schema: 'yuping.real-bench.v1', sceneId: 'notes_recipes', scene: '应用笔记/配方检索与读取（computer_note / computer_recipe 的本地存储路径）', phase,
  root, commit: '58c47b734eab32ceedbbb0d07c8e48f89487d05f', version: phase === 'after' ? '0.10.10' : '0.10.9',
  command: `node docs/0.10.10/generic-enhancement/benchmark-memory.mjs --root <tree> --phase ${phase} --n ${N} --out <dir>`,
  startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
  protocol: { n: N, setup: '1 seeded note + 1 seeded recipe in a fresh per-run temp directory (not counted)', timed: 'notes.search(MSEdge, 设置菜单) + recipes.get(benchmark-settings-menu,{key:Escape}) per cycle' },
  window: { hwnd: null, appName: 'Microsoft Edge (appName label only; local file storage, no GUI read/write)' },
  runs, summary: { n: runs.length, successes: ok, successRatePct: Math.round(1000 * ok / runs.length) / 10, medianMs: Math.round(med * 10) / 10, p95Ms: ds[Math.max(0, Math.ceil(0.95 * ds.length) - 1)] },
  note: 'This is a local persistence helper path, not a desktop window action. Same script executed separately against baseline worktree and current tree.',
};
mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'notes_recipes.json'), JSON.stringify(obj, null, 2) + '\n');
console.log('SUMMARY', JSON.stringify(obj.summary));
try { rmSync(dir, { recursive: true, force: true }); } catch {}
