// Real-machine phase-swept A/B: the awaited label changes at several moments after the call
// starts, so neither the old nor the new poll interval is favoured by a single lucky phase.
// Usage: node ab-real-sweep.mjs <pluginRoot> <outJson> <hwnd>
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ROOT = process.argv[2];
const OUT = process.argv[3];
const HWND = process.argv[4] || '8128300';
const FLAG = join(tmpdir(), 'yp-ab-trigger.flag');
const PHASES = [150, 320, 500, 690, 880, 1080, 1280];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const avg = (arr) => Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'dsh-stub://tools') return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
    return nextLoad(url, context);
  },
});
const { registerYupingTools } = await import(pathToFileURL(join(ROOT, 'src', 'yuping-tools.js')).href);
const { VisionDaemon } = await import(pathToFileURL(join(ROOT, 'src', 'vision-daemon.js')).href);
const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

const defs = {};
const vision = new VisionDaemon();
const ctx = {
  get: (name) => (name === 'cuaAccess' ? { authorizeWindowRead: async () => ({ id: 'app', name: 'ABWindow' }) } : undefined),
  tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
};
const dataDir = mkdtempSync(join(tmpdir(), 'yp-ab-sweep-'));
const dispose = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
const execution = { agent: { id: 's1' } };

async function resetFlag() {
  if (existsSync(FLAG)) unlinkSync(FLAG);
  await sleep(700);
}
async function one(kind, phase) {
  await resetFlag();
  let timer;
  const start = Date.now();
  let pending;
  if (kind === 'waitText') {
    pending = defs.computer_wait.execute({ appHandle: 'h', windowId: HWND, until: 'text', text: 'SpeedReady', timeoutMs: 9000 }, execution);
  } else if (kind === 'waitChanged') {
    pending = defs.computer_wait.execute({ appHandle: 'h', windowId: HWND, until: 'changed', timeoutMs: 9000 }, execution);
  } else {
    pending = defs.computer_parse.execute({ appHandle: 'h', windowId: HWND, waitText: 'SpeedReady', waitTimeoutMs: 9000 }, execution);
  }
  timer = setTimeout(() => { try { writeFileSync(FLAG, '1'); } catch {} }, phase);
  const out = await pending;
  const elapsed = Date.now() - start;
  clearTimeout(timer);
  const ok = kind === 'waitChanged' ? out.includes('画面已发生变化') : out.includes('已检测到文字 "SpeedReady"');
  return { phase, elapsed, attempts: Number((out.match(/轮询 (\d+) 次/) || [])[1] || 0), ok };
}

const results = { root: ROOT, version, hwnd: HWND, phases: PHASES, tools: {} };
try {
  for (const kind of ['waitText', 'parseWaitText', 'waitChanged']) {
    const runs = [];
    for (const phase of PHASES) {
      runs.push(await one(kind, phase));
      await sleep(120);
    }
    results.tools[kind] = runs;
  }
  results.summary = {};
  for (const [kind, runs] of Object.entries(results.tools)) {
    const times = runs.map((r) => r.elapsed);
    results.summary[kind] = { avg: avg(times), median: median(times), allOk: runs.every((r) => r.ok), avgAttempts: Number((runs.reduce((a, r) => a + r.attempts, 0) / runs.length).toFixed(1)) };
  }
  writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ version, summary: results.summary }, null, 2));
} finally {
  dispose();
  vision.dispose();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { if (existsSync(FLAG)) unlinkSync(FLAG); } catch {}
  await sleep(400);
}
process.exit(0);
