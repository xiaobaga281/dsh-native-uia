// Controlled A/B: identical stubbed vision (fixed capture/OCR latency) so only the tool layer differs.
// Usage: node yp-ab-controlled.mjs <pluginRoot> <outJson>
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ROOT = process.argv[2];
const OUT = process.argv[3];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;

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
const version = JSON.parse(await (await import('node:fs/promises')).readFile(join(ROOT, 'package.json'), 'utf8')).version;

const CAP_MS = 70;
const OCR_MS = 110;
// Vary the moment the condition becomes true across rounds so neither interval is favoured by a
// fixed phase: averaged over many phases this measures the real "condition met -> tool returns" delay.
const CHANGE_PHASES = [120, 260, 390, 520, 650, 790, 930, 1080];
const ROUNDS = CHANGE_PHASES.length;

function makeHarness(changeAtMs) {
  const defs = {};
  const state = { captures: 0, ocrs: 0 };
  const started = { at: 0 };
  let ocrCache = null;
  const vision = {
    captureWindow: async (hwnd) => {
      state.captures += 1;
      await sleep(CAP_MS);
      const ready = Date.now() - started.at >= changeAtMs;
      const text = ready ? 'SpeedReady' : 'Loading';
      return { ok: true, method: 'wgc', hwnd, width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: text, ms: CAP_MS };
    },
    ocrBase64: async (png) => {
      state.ocrs += 1;
      await sleep(OCR_MS);
      return { ok: true, lang: 'auto', lines: [{ text: png === 'SpeedReady' ? 'SpeedReady' : 'Loading', x: 10, y: 10, w: 80, h: 24, cx: 50, cy: 22 }], ms: OCR_MS };
    },
    invalidateCache: () => {},
  };
  const ctx = {
    get: (name) => (name === 'cuaAccess' ? { authorizeWindowRead: async () => ({ id: 'app', name: 'Stub' }) } : undefined),
    tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-ab-ctl-'));
  const dispose = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
  return { defs, state, started, dispose, dataDir };
}

const results = { root: ROOT, version, capMs: CAP_MS, ocrMs: OCR_MS, changePhases: CHANGE_PHASES, rounds: ROUNDS };
try {
  // 1) computer_wait(until=text) latency: condition becomes true at CHANGE_AT_MS; next poll sees it.
  const wait = [];
  for (let i = 0; i < ROUNDS; i++) {
    const h = makeHarness(CHANGE_PHASES[i]);
    h.started.at = Date.now();
    const t0 = Date.now();
    const out = await h.defs.computer_wait.execute({ appHandle: 'h', windowId: '42', until: 'text', text: 'SpeedReady', timeoutMs: 8000 }, { agent: { id: 's1' } });
    const elapsed = Date.now() - t0;
    wait.push({ elapsed, attempts: Number((out.match(/轮询 (\d+) 次/) || [])[1] || 0), ok: out.includes('已检测到文字 "SpeedReady"'), captures: h.state.captures, ocrs: h.state.ocrs });
    h.dispose(); rmSync(h.dataDir, { recursive: true, force: true });
    await sleep(50);
  }
  // 2) computer_parse(waitText) latency
  const parse = [];
  for (let i = 0; i < ROUNDS; i++) {
    const h = makeHarness(CHANGE_PHASES[i]);
    h.started.at = Date.now();
    const t0 = Date.now();
    const out = await h.defs.computer_parse.execute({ appHandle: 'h', windowId: '42', waitText: 'SpeedReady', waitTimeoutMs: 8000 }, { agent: { id: 's1' } });
    const elapsed = Date.now() - t0;
    parse.push({ elapsed, attempts: Number((out.match(/轮询 (\d+) 次/) || [])[1] || 0), ok: out.includes('已检测到文字 "SpeedReady"'), captures: h.state.captures, ocrs: h.state.ocrs });
    h.dispose(); rmSync(h.dataDir, { recursive: true, force: true });
    await sleep(50);
  }
  // 3) computer_wait(until=changed) latency
  const changed = [];
  for (let i = 0; i < ROUNDS; i++) {
    const h = makeHarness(CHANGE_PHASES[i]);
    h.started.at = Date.now();
    const t0 = Date.now();
    const out = await h.defs.computer_wait.execute({ appHandle: 'h', windowId: '42', until: 'changed', timeoutMs: 8000 }, { agent: { id: 's1' } });
    const elapsed = Date.now() - t0;
    changed.push({ elapsed, attempts: Number((out.match(/轮询 (\d+) 次/) || [])[1] || 0), ok: out.includes('画面已发生变化'), captures: h.state.captures });
    h.dispose(); rmSync(h.dataDir, { recursive: true, force: true });
    await sleep(50);
  }
  results.waitText = wait;
  results.parseWaitText = parse;
  results.waitChanged = changed;
  results.medians = {
    waitText: median(wait.map((r) => r.elapsed)),
    parseWaitText: median(parse.map((r) => r.elapsed)),
    waitChanged: median(changed.map((r) => r.elapsed)),
  };
  results.means = {
    waitText: Math.round(mean(wait.map((r) => r.elapsed))),
    parseWaitText: Math.round(mean(parse.map((r) => r.elapsed))),
    waitChanged: Math.round(mean(changed.map((r) => r.elapsed))),
  };
  writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ version, medians: results.medians, means: results.means }, null, 2));
} finally {
  await sleep(100);
}
process.exit(0);
