import assert from 'node:assert/strict';
import { createPostWritePrefetch } from '../src/vision-prefetch.js';
import { enrichSparseState } from '../src/vision-enrich.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEnv({ ttl = 60000 } = {}) {
  let version = '0:0';
  const entries = new Map();
  const calls = [];
  let abort = false;
  const binding = Symbol('grant');
  const identity = { id: 'b'.repeat(64), name: 'Fixture', executablePath: 'C:/x/fixture.exe' };
  const controller = new AbortController();
  const vision = {
    frameVersion: () => version,
    bumpVersion: () => { version = '0:1'; },
    captureAndOcr: async (hwnd, opts) => {
      calls.push({ hwnd, opts });
      return { ok: true, cap: { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600, hash: 'a'.repeat(16) }, ocr: { ok: true, lines: [{ text: 'Hello', x: 1, y: 1, w: 10, h: 10 }] } };
    },
    seedScopedFrame: (scope, hwnd, payload) => {
      if (scope.version !== version) return false;
      entries.set(hwnd, { scope, payload });
      return true;
    },
  };
  const provider = {
    authorizeObservationBinding: async () => (abort ? undefined : { identity, binding, signal: controller.signal, current: () => !abort }),
  };
  const ctx = { get: (name) => name === 'cuaAccess' ? provider : undefined };
  return { vision, ctx, calls, entries, abort: () => { abort = true; controller.abort(); } };
}

// 1) a scheduled prefetch reads once, seeds the same-grant scoped cache.
{
  const env = makeEnv();
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 10 });
  assert.equal(p.schedule({ id: 'agent-1' }, 'h', '42'), true);
  await sleep(120);
  assert.equal(env.calls.length, 1, 'one background capture+OCR');
  assert.equal(env.calls[0].opts.privateRead, true, 'prefetch must stay a private read');
  assert.equal(env.calls[0].opts.useCache, false, 'never touches the HWND-only cache');
  assert.equal(env.entries.size, 1, 'seeded the scoped cache');
  p.dispose();
  console.log('PASS post-write prefetch seeds the same-grant scoped cache');
}

// 2) rapid writes coalesce into one prefetch.
{
  const env = makeEnv();
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 30 });
  for (let i = 0; i < 5; i++) p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(150);
  assert.equal(env.calls.length, 1, 'debounced to a single read');
  p.dispose();
  console.log('PASS rapid writes coalesce');
}

// 3) a revoked grant performs no read.
{
  const env = makeEnv();
  env.abort();
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 10 });
  p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(100);
  assert.equal(env.calls.length, 0, 'revoked grant never reads');
  p.dispose();
  console.log('PASS revoked grant is not prefetched');
}

// 4) a window revision change during the read discards the seed.
{
  const env = makeEnv();
  env.vision.captureAndOcr = async (hwnd, opts) => { env.vision.bumpVersion(); return { ok: true, cap: { ok: true, width: 800, height: 600 }, ocr: { ok: true, lines: [{ text: 'Old' }] } }; };
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 10 });
  p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(100);
  assert.equal(env.entries.size, 0, 'stale frame never seeds the cache');
  p.dispose();
  console.log('PASS changed frame version discards the prefetch');
}

// 5) dispose cancels a pending timer and prevents later reads.
{
  const env = makeEnv();
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 20 });
  p.schedule({ id: 'agent-1' }, 'h', '42');
  assert.equal(p.pendingCount(), 1);
  p.dispose();
  assert.equal(p.pendingCount(), 0);
  await sleep(100);
  assert.equal(env.calls.length, 0, 'dispose cancels the prefetch');
  console.log('PASS dispose cancels pending prefetch');
}

// 6) disabled via option: no timers.
{
  const env = makeEnv();
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 10, enabled: false });
  assert.equal(p.schedule({ id: 'agent-1' }, 'h', '42'), false);
  await sleep(60);
  assert.equal(env.calls.length, 0);
  p.dispose();
  console.log('PASS disabled prefetch is inert');
}

// 7) missing agent/appHandle/windowId is a no-op.
{
  const env = makeEnv();
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 10 });
  assert.equal(p.schedule(undefined, 'h', '42'), false);
  assert.equal(p.schedule({ id: 'a' }, '', '42'), false);
  assert.equal(p.schedule({ id: 'a' }, 'h', '0'), false);
  await sleep(60);
  assert.equal(env.calls.length, 0);
  p.dispose();
  console.log('PASS incomplete targets are ignored');
}

// 8) sparse-UIA enrichment: a TTL-expired scoped frame is revalidated by native pixel hash and
//    reuses its OCR instead of running captureAndOcr again.
{
  const cap = { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600, hash: 'b'.repeat(16) };
  const ocr = { ok: true, lines: [{ text: 'Saved', x: 10, y: 10, w: 40, h: 12, cx: 30, cy: 16 }], ms: 1 };
  let captureWindowCalls = 0, ocrCalls = 0, refreshed = 0;
  const controller = new AbortController();
  const scope = { binding: Symbol('g'), signal: controller.signal, current: () => true, agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: '42', version: '0:0' };
  const vision = {
    scopedFrame: () => null,
    scopedStaleFrame: () => ({ cap, ocr, ageMs: 5000 }),
    captureWindow: async (_h, opts) => { captureWindowCalls++; assert.equal(opts.expectedHash, cap.hash); return { ok: true, unchanged: true, hash: cap.hash }; },
    refreshScopedFrame: () => { refreshed++; return true; },
    captureAndOcr: async () => { ocrCalls++; throw new Error('must not run full OCR'); },
  };
  const out = await enrichSparseState(vision, { method: 'getState', params: { windowId: '42' } }, { tree: 'Pane', windowId: '42' }, { current: () => true, scope });
  assert.equal(captureWindowCalls, 1, 'hash-check capture only');
  assert.equal(ocrCalls, 0, 'no full OCR after a validated hit');
  assert.equal(refreshed, 1, 'TTL is refreshed after validation');
  assert.ok(out.tree.includes('Saved'), 'OCR rows still enrich the sparse tree');
  console.log('PASS sparse-UIA enrichment revalidates a TTL-expired scoped frame by pixel hash');
}
