// Behavior tests for the native-hash fast path in vision-daemon + wait tools (no native helpers).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';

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


const { VisionDaemon } = await import('../src/vision-daemon.js');
const { registerYupingTools } = await import('../src/yuping-tools.js');

// 1) vision-daemon protocol: expectedHash forwarded, unchanged fast path, fallback captures keep hash.
{
  const v = new VisionDaemon({ cacheTtlMs: 0 });
  const calls = [];
  v.wgc.call = async (payload) => {
    calls.push(payload);
    if (payload.expectedHash === 'abc12345') {
      return { ok: true, unchanged: true, hash: 'abc12345', width: 1920, height: 1080, nativeWidth: 1920, nativeHeight: 1080 };
    }
    if (payload.expectedHash === 'deadbeef') {
      return { ok: true, hash: 'feedface', width: 1600, height: 900, nativeWidth: 1920, nativeHeight: 1080, rect: { x: 0, y: 0, w: 1920, h: 1080 }, pngBase64: 'cG5n', method: 'wgc' };
    }
    return { ok: true, hash: 'abc12345', width: 1600, height: 900, nativeWidth: 1920, nativeHeight: 1080, rect: { x: 0, y: 0, w: 1920, h: 1080 }, pngBase64: 'cG5n', method: 'wgc' };
  };
  const full = await v.captureWindow(42, { maxDim: 1600, timeoutMs: 3000 });
  assert.equal(full.ok, true);
  assert.equal(full.hash, 'abc12345', 'a normal capture must expose the native hash');
  assert.equal(full.pngBase64, 'cG5n');
  assert.equal(calls[0].expectedHash, undefined, 'no expectedHash on a fresh capture');
  const same = await v.captureWindow(42, { maxDim: 1600, timeoutMs: 3000, expectedHash: 'abc12345' });
  assert.equal(same.ok, true);
  assert.equal(same.unchanged, true, 'unchanged:true must be surfaced');
  assert.equal(same.pngBase64, undefined, 'unchanged result must carry no PNG');
  assert.equal(calls[1].expectedHash, 'abc12345', 'expectedHash must be forwarded to the helper payload');
  const changed = await v.captureWindow(42, { maxDim: 1600, timeoutMs: 3000, expectedHash: 'deadbeef' });
  assert.equal(changed.unchanged, undefined);
  assert.equal(changed.hash, 'feedface', 'a changed frame returns the new native hash');
  assert.equal(changed.pngBase64, 'cG5n');
  const invalid = await v.captureWindow(42, { maxDim: 1600, expectedHash: 'not a hash' });
  assert.equal(calls[3].expectedHash, undefined, 'malformed expectedHash must not be forwarded');
  v.dispose();
  console.log('  ✅ vision-daemon captureWindow hash protocol + fallback');
}

// 2) Tool wait loop: unchanged rounds (no PNG) do not OCR; changed frame does; changed-wait uses expectedHash and fast unchanged.
{
  const defs = {};
  const calls = [];
  let mode = 'text';
  const ocrCalls = [];
  const vision = {
    captureWindow: async (hwnd, opts) => {
      calls.push({ hwnd, ...opts });
      if (mode === 'changed') {
        if (calls.filter((c) => c.hwnd === 42 && c.maxDim === 1600).length === 1) {
          return { ok: true, hash: 'h1', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'frame-a', ms: 1 };
        }
        if (opts.expectedHash === 'h1') return { ok: true, unchanged: true, hash: 'h1', method: 'wgc', ms: 2 };
        return { ok: true, hash: 'h2', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'frame-b', ms: 2 };
      }
      // text wait: first full frame, then 3 unchanged fast results, then a changed frame
      const n = calls.length;
      if (n === 1) return { ok: true, method: 'wgc', hash: 't1', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'frame-1', ms: 1 };
      if (n <= 3) return { ok: true, unchanged: true, hash: 't1', method: 'wgc', ms: 1 };
      return { ok: true, method: 'wgc', hash: 't2', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'frame-2', ms: 2 };
    },
    ocrBase64: async (png, opts) => {
      ocrCalls.push(png);
      if (png === 'frame-1') return { ok: true, lines: [{ text: 'Loading', cx: 10, cy: 10, x: 0, y: 0, w: 20, h: 20 }], ms: 1 };
      return { ok: true, lines: [{ text: 'Done', cx: 10, cy: 10, x: 0, y: 0, w: 20, h: 20 }], ms: 1 };
    },
    invalidateCache: () => {},
  };
  const ctx = {
    get: (n) => n === 'cuaAccess' ? { authorizeWindowRead: async () => ({ id: 'app', name: 'Notepad' }) } : undefined,
    tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-hash-'));
  const dispose = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
  try {
    // text wait hits on the 5th poll; OCR must run only twice (frame-1 and frame-2), not on unchanged rounds.
    // Speed up: interval 100ms => ~400ms for 5 polls.
    const out = await defs.computer_wait.execute({ appHandle: 'h', windowId: '42', until: 'text', text: 'Done', timeoutMs: 4000, intervalMs: 100 }, { agent: { id: 's1' } });
    assert(out.includes('已检测到文字 "Done"'), `text wait should find Done: ${out}`);
    assert.equal(ocrCalls.length, 2, `OCR expected 2 full frames, got ${ocrCalls.length}`);
    assert.equal(calls[1].expectedHash, 't1', 'unchanged polls must send the previous native hash');
  } finally { dispose(); rmSync(dataDir, { recursive: true, force: true }); }
  console.log('  ✅ computer_wait text: unchanged rounds skip OCR, changed frame is OCRed');
}

if (true) {
  // changed wait: baseline full, then fast unchanged, then changed full.
  const defs = {};
  const calls = [];
  let count = 0;
  const vision = {
    captureWindow: async (hwnd, opts) => {
      calls.push({ ...opts, at: Date.now() });
      count += 1;
      if (opts.expectedHash === 'h1') {
        // first unchanged round: fast response; after that the frame changes (helper sees new pixels)
        if (count <= 2) return { ok: true, unchanged: true, hash: 'h1', method: 'wgc', ms: 1 };
        return { ok: true, method: 'wgc', hash: 'h2', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'new', ms: 2 };
      }
      return { ok: true, method: 'wgc', hash: 'h1', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'first', ms: 1 };
    },
  };
  const ctx = {
    get: (n) => n === 'cuaAccess' ? { authorizeWindowRead: async () => ({ id: 'app', name: 'Notepad' }) } : undefined,
    tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-hash2-'));
  const dispose = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
  try {
    const out = await defs.computer_wait.execute({ appHandle: 'h', windowId: '42', until: 'changed', timeoutMs: 3000, intervalMs: 100 }, { agent: { id: 's1' } });
    assert(out.includes('画面已发生变化'), `changed wait must succeed: ${out}`);
    assert(out.includes('800x600'), `changed wait must still report dimensions: ${out}`);
    assert.equal(calls[1].expectedHash, 'h1', 'changed wait must send expectedHash on the next poll');
  } finally { dispose(); rmSync(dataDir, { recursive: true, force: true }); }
  console.log('  ✅ computer_wait changed: expectedHash sent, success message keeps dimensions');
}

// 3) Old helper: no hash field, no unchanged support → behavior must remain exactly as before.
{
  const defs = {};
  let n = 0;
  const vision = {
    captureWindow: async (hwnd, opts) => {
      n += 1;
      assert.equal(opts.expectedHash, undefined, 'without a native hash the tool must not fabricate an expectedHash');
      return { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: n === 1 ? 'a' : 'b', ms: 1 };
    },
    ocrBase64: async () => ({ ok: true, lines: [{ text: n > 1 ? 'Done' : 'Loading', cx: 1, cy: 1, x: 0, y: 0, w: 2, h: 2 }], ms: 1 }),
    invalidateCache: () => {},
  };
  const ctx = {
    get: (nm) => nm === 'cuaAccess' ? { authorizeWindowRead: async () => ({ id: 'app', name: 'Notepad' }) } : undefined,
    tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'yp-hash3-'));
  const dispose = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
  try {
    const out = await defs.computer_wait.execute({ appHandle: 'h', windowId: '42', until: 'text', text: 'Done', timeoutMs: 3000, intervalMs: 100 }, { agent: { id: 's1' } });
    assert(out.includes('已检测到文字 "Done"'), `old helper wait must keep working: ${out}`);
  } finally { dispose(); rmSync(dataDir, { recursive: true, force: true }); }
  console.log('  ✅ old helper (no hash) keeps the pre-0.10 wait behavior');
}
