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

// Check visibility both when scheduling and when the debounce fires.
{
  const env = makeEnv();
  let visible = false;
  const p = createPostWritePrefetch({ ...env, enabled: true, debounceMs: 0, shouldRun: () => visible });
  const schedule = () => p.schedule({ id: 'agent-1' }, 'h', '42');
  assert.equal(schedule(), false);
  assert.equal(p.pendingCount(), 0);
  visible = true;
  assert.equal(schedule(), true);
  visible = false;
  await sleep(10);
  assert.equal(p.pendingCount(), 0);
  assert.equal(env.calls.length, 0);
  p.dispose();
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

// 9) rapid writes arriving while a prefetch is in flight serialize (max 1 in flight),
//    collapse into at most 1 follow-up run, and only seed the newest run.
{
  const env = makeEnv();
  const gates = [];
  let active = 0, maxActive = 0, runSeq = 0;
  const seeded = [];
  env.vision.captureAndOcr = async (hwnd, opts) => {
    const idx = ++runSeq;
    active += 1;
    maxActive = Math.max(maxActive, active);
    const gate = Promise.withResolvers();
    gates.push(gate);
    await gate.promise;
    active -= 1;
    return { ok: true, cap: { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600, hash: 'a'.repeat(16) }, ocr: { ok: true, lines: [{ text: 'run-' + idx, x: 1, y: 1, w: 10, h: 10 }] } };
  };
  env.vision.seedScopedFrame = (_scope, _hwnd, payload) => { seeded.push(payload.ocr.lines[0].text); return true; };
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 5 });
  p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(25);
  assert.equal(gates.length, 1, 'first run started');
  assert.equal(p.inflightCount(), 1);
  // Burst 3 writes while run 1 is in flight.
  p.schedule({ id: 'agent-1' }, 'h', '42');
  p.schedule({ id: 'agent-1' }, 'h', '42');
  p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(25);
  assert.equal(gates.length, 1, 'follow-up must wait instead of running concurrently');
  assert.equal(p.pendingCount(), 1, 'burst writes collapsed to 1 queued follow-up');
  gates[0].resolve();
  await sleep(25);
  assert.equal(gates.length, 2, 'single follow-up run started after first settled');
  assert.equal(maxActive, 1, 'at most 1 in-flight prefetch per window');
  gates[1].resolve();
  await sleep(25);
  assert.deepEqual(seeded, ['run-2'], 'superseded first run must not seed stale result');
  assert.equal(p.inflightCount(), 0);
  assert.equal(p.pendingCount(), 0);
  p.dispose();
  console.log('PASS in-flight rapid writes coalesce into a single follow-up prefetch');
}

// 10) a newer write arriving during observationScope cancels the superseded run before captureAndOcr.
{
  const env = makeEnv();
  const scopeGate = Promise.withResolvers();
  let scopeCalls = 0;
  const provider = {
    authorizeObservationBinding: async () => {
      scopeCalls += 1;
      if (scopeCalls === 1) await scopeGate.promise;
      return { identity: { id: 'b'.repeat(64), name: 'Fixture' }, binding: Symbol('g'), signal: new AbortController().signal, current: () => true };
    },
  };
  env.ctx = {
    get: (name) => (name === 'cuaAccess' ? provider : undefined),
  };
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 5 });
  p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(20);
  assert.equal(scopeCalls, 1);
  p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(20);
  scopeGate.resolve();
  await sleep(40);
  assert.equal(env.calls.length, 1, 'superseded run must exit before captureAndOcr');
  p.dispose();
  console.log('PASS superseded prefetch exits before captureAndOcr');
}

// 11) dispose() while in flight clears queued follow-ups and blocks seeding.
{
  const env = makeEnv();
  const gate = Promise.withResolvers();
  let starts = 0;
  env.vision.captureAndOcr = async () => {
    starts += 1;
    await gate.promise;
    return { ok: true, cap: { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600 }, ocr: { ok: true, lines: [{ text: 'late' }] } };
  };
  const p = createPostWritePrefetch({ vision: env.vision, ctx: env.ctx, debounceMs: 5 });
  p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(25);
  p.schedule({ id: 'agent-1' }, 'h', '42');
  await sleep(25);
  assert.equal(p.pendingCount(), 1);
  p.dispose();
  assert.equal(p.pendingCount(), 0);
  gate.resolve();
  await sleep(30);
  assert.equal(starts, 1, 'queued follow-up must not launch after dispose');
  assert.equal(env.entries.size, 0, 'in-flight run must not seed after dispose');
  console.log('PASS dispose during in-flight prefetch clears queue and blocks seed');
}
