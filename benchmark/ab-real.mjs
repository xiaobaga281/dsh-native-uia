// A/B benchmark: runs the same real tool calls against a plugin checkout root (v0.9.9 or working tree).
// Usage: node yp-ab-bench.mjs <pluginRoot> <outJson>
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ROOT = process.argv[2];
const OUT = process.argv[3];
const HWND = process.argv[4] || '2032410';
const FLAG = join(tmpdir(), 'yp-ab-trigger.flag');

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defs = {};
const vision = new VisionDaemon();
const counts = { capture: 0, ocr: 0 };
const rc = vision.captureWindow.bind(vision);
const ro = vision.ocrBase64.bind(vision);
vision.captureWindow = async (...a) => { counts.capture += 1; return rc(...a); };
vision.ocrBase64 = async (...a) => { counts.ocr += 1; return ro(...a); };
const dataDir = mkdtempSync(join(tmpdir(), 'yp-ab-bench-'));
const ctx = {
  get: (name) => (name === 'cuaAccess' ? { authorizeWindowRead: async () => ({ id: 'app', name: 'ABWindow' }) } : undefined),
  tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
};
const dispose = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
const execution = { agent: { id: 's1' } };
const resetFlag = async () => {
  if (existsSync(FLAG)) unlinkSync(FLAG);
  await sleep(600);
};
const armFlag = (atMs) => setTimeout(() => { try { writeFileSync(FLAG, '1'); } catch {} }, atMs);
const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const results = { root: ROOT, version: JSON.parse(await (await import('node:fs/promises')).readFile(join(ROOT, 'package.json'), 'utf8')).version };

try {
  // ---- M1/M2: computer_wait default interval -> immediate computer_find cache reuse ----
  const waitRuns = [];
  const findRuns = [];
  for (let i = 0; i < 5; i++) {
    await resetFlag();
    counts.capture = 0; counts.ocr = 0;
    let timer;
    const pending = defs.computer_wait.execute({ appHandle: 'h', windowId: HWND, until: 'text', text: 'SpeedReady', timeoutMs: 8000 }, execution);
    timer = armFlag(600);
    const t0 = Date.now();
    const out = await pending;
    const elapsed = Date.now() - t0;
    clearTimeout(timer);
    const attempts = Number((out.match(/轮询 (\d+) 次/) || [])[1] || 0);
    waitRuns.push({ elapsed, attempts, ok: out.includes('已检测到文字 "SpeedReady"'), captures: counts.capture, ocrs: counts.ocr });

    // immediately find the same text (default cache path)
    counts.capture = 0; counts.ocr = 0;
    const f0 = Date.now();
    const found = await defs.computer_find.execute({ appHandle: 'h', windowId: HWND, query: 'SpeedReady' }, execution);
    const findElapsed = Date.now() - f0;
    findRuns.push({
      elapsed: findElapsed,
      ok: found.includes('SpeedReady'),
      cacheHit: found.includes('缓存命中'),
      hitText: (found.match(/缓存[^\n]*/) || [''])[0],
      captures: counts.capture,
      ocrs: counts.ocr,
    });
  }

  // ---- M3: fresh computer_find (no cache) ----
  const freshRuns = [];
  for (let i = 0; i < 2; i++) {
    counts.capture = 0; counts.ocr = 0;
    const t0 = Date.now();
    const out = await defs.computer_find.execute({ appHandle: 'h', windowId: HWND, query: 'SpeedReady', fresh: true }, execution);
    freshRuns.push({ elapsed: Date.now() - t0, ok: out.includes('SpeedReady'), captures: counts.capture, ocrs: counts.ocr });
  }

  // ---- M4: computer_parse(waitText) default pollMs ----
  const parseRuns = [];
  for (let i = 0; i < 5; i++) {
    await resetFlag();
    counts.capture = 0; counts.ocr = 0;
    let timer;
    const pending = defs.computer_parse.execute({ appHandle: 'h', windowId: HWND, waitText: 'SpeedReady', waitTimeoutMs: 8000 }, execution);
    timer = armFlag(600);
    const t0 = Date.now();
    const out = await pending;
    const elapsed = Date.now() - t0;
    clearTimeout(timer);
    const attempts = Number((out.match(/轮询 (\d+) 次/) || [])[1] || 0);
    parseRuns.push({ elapsed, attempts, ok: out.includes('已检测到文字 "SpeedReady"'), captures: counts.capture, ocrs: counts.ocr });
  }

  // ---- M5: computer_screen capture-only, 3 consecutive calls (isolates PowerShell cost) ----
  const screenCaptureRuns = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const out = await defs.computer_screen.execute({ monitor: 'primary', maxDim: 1280, ocr: false }, execution);
    screenCaptureRuns.push({ elapsed: Date.now() - t0, ok: out.includes('整屏截图（'), msLine: (out.match(/耗时 (\d+)ms/) || [])[0] || '' });
  }
  await sleep(300);

  // ---- M6: computer_screen full 2560 OCR (default) ----
  const screenOcrRuns = [];
  for (let i = 0; i < 2; i++) {
    const t0 = Date.now();
    const out = await defs.computer_screen.execute({ monitor: 'primary', maxDim: 2560 }, execution);
    const ocrMs = Number((out.match(/OCR 耗时 (\d+)ms/) || [])[1] || 0);
    const lines = Number((out.match(/识别 (\d+) 行/) || [])[1] || 0);
    screenOcrRuns.push({ elapsed: Date.now() - t0, ok: out.includes('整屏截图（'), ocrMs, lines, upscaleNote: (out.match(/OCR 参数：[^\n]*/) || [''])[0] });
  }

  results.wait = waitRuns;
  results.findAfterWait = findRuns;
  results.findFresh = freshRuns;
  results.parseWaitText = parseRuns;
  results.screenCaptureOnly = screenCaptureRuns;
  results.screenFullOcr = screenOcrRuns;
  results.medians = {
    wait: median(waitRuns.map((r) => r.elapsed)),
    findAfterWait: median(findRuns.map((r) => r.elapsed)),
    parseWaitText: median(parseRuns.map((r) => r.elapsed)),
    screenFirst: screenCaptureRuns[0].elapsed,
    screenWarm: median(screenCaptureRuns.slice(1).map((r) => r.elapsed)),
    screenFullOcr: median(screenOcrRuns.map((r) => r.elapsed)),
  };
  writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally {
  dispose();
  vision.dispose();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { if (existsSync(FLAG)) unlinkSync(FLAG); } catch {}
  await sleep(400);
}
process.exit(0);
