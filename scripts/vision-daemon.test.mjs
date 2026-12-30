import { formatOcrRows } from '../src/vision-format.js';
// Behavior tests for VisionDaemon.captureAndOcr single-flight, frame-cache metadata and prewarm().
//
// No native helpers and no child processes: `wgc.call`, `ocr.call` (and `start` for prewarm) are
// replaced with in-process stubs that return the same JSON shapes the real helpers print.
// `new VisionDaemon()` only builds LineDaemon clients; nothing is spawned until a call/start.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { VisionDaemon } from '../src/vision-daemon.js';
import { enrichSparseState } from '../src/vision-enrich.js';
import { createPostWritePrefetch } from '../src/vision-prefetch.js';
import { popupDispatch } from '../src/dispatch-classification.js';
import { OCR_SECONDARY_IDLE_MS, resolveOcrWorkerPolicy } from '../src/ocr-pool-policy.js';
import { LineDaemon, resolveRuntimeExe } from '../src/line-daemon.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await sleep(2);
  }
}

/** Settle a promise with a deadline so a hanging await fails the case instead of the process. */
async function settleWithin(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timeout' }), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ status: 'fulfilled', value }),
        (error) => ({ status: 'rejected', error }),
      ),
      timeout,
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** Fixed `wgc.exe` answer (shape consumed by VisionDaemon.captureWindow). */
function captureAnswer(payload) {
  return {
    ok: true,
    method: 'wgc',
    width: 800,
    height: 600,
    pngBase64: `png-${payload.hwnd}-${payload.maxDim}`,
    hash: 'abc12345',
    ms: 1,
  };
}

/** Fixed `ocr.exe` answer (shape consumed by parseOcrLines). */
function ocrAnswer(payload) {
  return {
    ok: true,
    lang: payload.lang,
    annotated: false,
    lines: [{ text: `text-${payload.base64}`, x: 10, y: 20, w: 100, h: 30 }],
  };
}

/**
 * Replace the two native calls with deterministic stubs and record their payloads. Optional
 * delays keep the request genuinely in flight while siblings arrive; optional overrides return
 * failures / throw / return custom answers.
 */
function instrument(v, { wgcDelayMs = 0, ocrDelayMs = 0, wgc, ocr } = {}) {
  const calls = { wgc: [], ocr: [] };
  v.wgc.call = async (payload) => {
    calls.wgc.push(payload);
    if (wgcDelayMs > 0) await sleep(wgcDelayMs);
    return wgc ? wgc(payload, calls.wgc.length) : captureAnswer(payload);
  };
  v.ocr.call = async (payload) => {
    calls.ocr.push(payload);
    if (ocrDelayMs > 0) await sleep(ocrDelayMs);
    return ocr ? ocr(payload, calls.ocr.length) : ocrAnswer(payload);
  };
  return calls;
}

const failures = [];
let passed = 0;

async function testCase(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✅ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`❌ ${name}`);
    console.error(error?.stack ?? String(error));
  }
}

// Track leaks explicitly: a late cancelled flight (or a swallowed prewarm rejection) must not
// leave an unhandled promise rejection behind. The final case asserts the list is empty.
const unhandledRejections = [];
const onUnhandledRejection = (reason) => { unhandledRejections.push(reason); };
process.on('unhandledRejection', onUnhandledRejection);

await testCase('window capture APIs reject fractional and out-of-range HWND before helper dispatch', async () => {
  const v = new VisionDaemon();
  try {
    const calls = instrument(v);
    for (const hwnd of ['42.5', 0x1_0000_0000, 1.5]) {
      const cap = await v.captureWindow(hwnd);
      assert.equal(cap.ok, false);
      assert.equal(cap.error, 'invalid hwnd');
      const parsed = await v.captureAndOcr(hwnd);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.stage, 'capture');
      assert.equal(parsed.error, 'invalid hwnd');
    }
    assert.equal(calls.wgc.length, 0, 'invalid HWNDs must never reach WGC');
    assert.equal(calls.ocr.length, 0, 'invalid HWNDs must never reach OCR');
    assert.equal(v.inflight.size, 0, 'invalid HWNDs must not allocate flight state');
  } finally { v.dispose(); }
});

await testCase('post-write prefetch and sparse-UIA OCR share one in-flight capture and recognition', async () => {
  const vision = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  const controller = new AbortController();
  const binding = Symbol('prefetch-scope');
  const identity = { id: 'a'.repeat(64), name: 'Fixture', executablePath: 'C:\\Fixture\\fixture.exe' };
  const provider = {
    authorizeObservationBinding: async () => ({ identity, binding, signal: controller.signal, current: () => !controller.signal.aborted }),
  };
  const ctx = { get: (name) => name === 'cuaAccess' ? provider : undefined };
  const agent = { id: 'agent-1' };
  const prefetch = createPostWritePrefetch({ vision, ctx, debounceMs: 5 });
  try {
    const calls = instrument(vision, { wgcDelayMs: 35, ocrDelayMs: 25 });
    prefetch.schedule(agent, 'handle', '101');
    await waitFor(() => calls.wgc.length === 1, 'prefetch capture in flight');
    const version = vision.frameVersion(101);
    const scope = {
      binding, window: '101', version, signal: controller.signal,
      grantCurrent: () => !controller.signal.aborted, current: () => !controller.signal.aborted,
      identity, agent, provider, app: identity.id, handle: 'handle',
    };
    const [enriched] = await Promise.all([
      enrichSparseState(vision, { method: 'getState', params: { windowId: '101' } },
        { tree: 'Pane', windowId: '101', truncated: false },
        { scope, current: () => !controller.signal.aborted, signal: controller.signal }),
      waitFor(() => prefetch.inflightCount() === 0, 'prefetch settled'),
    ]);
    assert.equal(calls.wgc.length, 1, 'one capture serves both the prefetch and the sparse tree');
    assert.equal(calls.ocr.length, 1, 'one OCR pass serves both callers');
    assert.match(enriched.tree, /Auto-OCR Fallback/);
    assert.match(enriched.tree, /text-png-101-1440/);
  } finally {
    prefetch.dispose();
    vision.dispose();
  }
});

await testCase('并发 3 个相同参数 captureAndOcr(useCache:false)：一次 wgc.call + 一次 ocr.call，结果一致且独立', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    const calls = instrument(v, { wgcDelayMs: 25, ocrDelayMs: 25 });
    // Same effective parameters, spelled three ways: default/explicit fields and whitespace lang.
    const pending = [
      v.captureAndOcr(101, { maxDim: 1440, lang: 'auto', upscale: 2, useCache: false }),
      v.captureAndOcr(101, { useCache: false, maxDim: 1440, lang: 'auto', upscale: 2, captureTimeoutMs: 4000, ocrTimeoutMs: 6000 }),
      v.captureAndOcr(101, { useCache: false, maxDim: 1440, lang: ' auto ', upscale: 2 }),
    ];
    assert.equal(v.inflight.size, 1, '3 个同步发起的同参调用应立即共享同一个 flight');
    await waitFor(() => calls.wgc.length === 1, 'flight 的 wgc.call 已发出');
    assert.equal(calls.wgc.length, 1, '3 个同步发起的同参调用只应触发一次 wgc.call');
    assert.equal(calls.ocr.length, 0, '抓帧在途时尚未进入 OCR');
    assert.equal(v.inflight.size, 1, '抓帧返回前 flight 仍在途');
    const [a, b, c] = await Promise.all(pending);

    assert.equal(calls.wgc.length, 1, '完成后仍只有一次 wgc.call');
    assert.equal(calls.ocr.length, 1, '完成后仍只有一次 ocr.call');
    assert.equal(calls.wgc[0].hwnd, 101);
    assert.equal(calls.wgc[0].maxDim, 1440);
    assert.equal(calls.wgc[0].timeoutMs, 4000);
    assert.equal(calls.ocr[0].base64, 'png-101-1440');
    assert.equal(calls.ocr[0].lang, 'auto');
    assert.equal(calls.ocr[0].upscale, 2);
    assert.equal(v.inflight.size, 0, 'flight 完成后在途表应清空');

    for (const [i, r] of [a, b, c].entries()) {
      assert.equal(r.ok, true, `结果 ${i} 应成功`);
      assert.equal(r.cached, false);
      assert.equal(r.ageMs, 0);
      assert.equal(typeof r.totalMs, 'number', '新鲜结果应带 totalMs');
      assert.ok(r.totalMs >= 0, `totalMs 应为非负耗时，实际 ${r.totalMs}`);
      assert.ok(r.cap.ms >= 0, 'cap.ms 保留');
      assert.ok(r.ocr.ms >= 0, 'ocr.ms 保留');
      assert.equal(r.cap.pngBase64, 'png-101-1440');
      assert.equal(r.ocr.lines[0].text, 'text-png-101-1440');
    }
    assert.deepEqual(a, b, '共享 flight 的等待者应得到内容一致的结果');
    assert.deepEqual(b, c);

    // Each awaiter owns its clone: mutating one must not leak to siblings or the cached entry.
    assert.notStrictEqual(a, b);
    assert.notStrictEqual(b, c);
    assert.notStrictEqual(a.cap, b.cap);
    assert.notStrictEqual(a.cap, c.cap);
    assert.notStrictEqual(a.ocr, b.ocr);
    assert.notStrictEqual(a.ocr.lines, b.ocr.lines);
    assert.notStrictEqual(a.ocr.lines[0], c.ocr.lines[0]);
    a.cap.width = -1;
    a.cap.pngBase64 = 'MUTATED';
    a.ocr.lines[0].text = 'MUTATED';
    a.ocr.lines.push({ text: 'extra' });
    a.cached = true;
    a.totalMs = -1;
    assert.equal(b.cap.width, 800);
    assert.equal(c.cap.width, 800);
    assert.equal(b.cap.pngBase64, 'png-101-1440');
    assert.equal(b.ocr.lines.length, 1);
    assert.equal(b.ocr.lines[0].text, 'text-png-101-1440');
    assert.equal(c.ocr.lines[0].text, 'text-png-101-1440');
    assert.equal(b.cached, false);
    assert.ok(b.totalMs >= 0);

    // The frame cache holds the flight's original objects, untouched by any caller's clone edits.
    const entry = v.sparseCache.get(101);
    assert.ok(entry, 'useCache:false 的新鲜成功结果也应写入缓存');
    assert.deepEqual(Object.keys(entry).sort(), ['at', 'cap', 'lang', 'maxDim', 'ocr', 'upscale']);
    assert.equal(entry.lang, 'auto');
    assert.equal(entry.maxDim, 1440);
    assert.equal(entry.upscale, 2);
    assert.equal(typeof entry.at, 'number');
    assert.equal(entry.cap.width, 800);
    assert.equal(entry.cap.pngBase64, 'png-101-1440');
    assert.equal(entry.ocr.lines.length, 1);
    assert.equal(entry.ocr.lines[0].text, 'text-png-101-1440');
  } finally { v.dispose(); }
});

await testCase('不同 maxDim 各自执行（各触发一次 wgc/ocr）；hwnd/lang/upscale 不同也各自执行，等价写法合并', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    const calls = instrument(v, { wgcDelayMs: 20, ocrDelayMs: 20 });
    const [a, b] = await Promise.all([
      v.captureAndOcr(202, { maxDim: 800, useCache: false }),
      v.captureAndOcr(202, { maxDim: 1200, useCache: false }),
    ]);
    assert.equal(calls.wgc.length, 2, '不同 maxDim 必须各触发一次 wgc.call');
    assert.equal(calls.ocr.length, 2, '不同 maxDim 必须各触发一次 ocr.call');
    assert.deepEqual(calls.wgc.map((p) => p.maxDim).sort((x, y) => x - y), [800, 1200]);
    assert.deepEqual(calls.ocr.map((p) => p.base64).sort(), ['png-202-1200', 'png-202-800']);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(a.cached, false);
    assert.equal(b.cached, false);
    assert.equal(a.cap.pngBase64, 'png-202-800');
    assert.equal(b.cap.pngBase64, 'png-202-1200');
    assert.equal(v.inflight.size, 0);

    // Every other key dimension (hwnd / lang / upscale) must also open its own flight.
    const variantResults = await Promise.all([
      v.captureAndOcr(203, { maxDim: 800, useCache: false }),
      v.captureAndOcr(202, { maxDim: 800, lang: 'en-US', useCache: false }),
      v.captureAndOcr(202, { maxDim: 800, upscale: 3, useCache: false }),
    ]);
    assert.equal(calls.wgc.length, 5, 'hwnd/lang/upscale 任一不同都不得共享 flight');
    assert.equal(calls.ocr.length, 5);
    assert.ok(variantResults.every((r) => r.ok && r.cached === false));
    const variantOcr = calls.ocr.slice(2);
    assert.ok(variantOcr.some((p) => p.base64 === 'png-203-800'), '不同 hwnd 应各自抓帧');
    assert.ok(variantOcr.some((p) => p.lang === 'en-US'), '不同 lang 应各自 OCR');
    assert.ok(variantOcr.some((p) => p.upscale === 3), '不同 upscale 应各自 OCR');

    // Equivalent spellings normalize to the same key: numeric strings + surrounding lang spaces.
    const [n1, n2] = await Promise.all([
      v.captureAndOcr(204, { maxDim: 800, upscale: 2, lang: 'auto', useCache: false }),
      v.captureAndOcr('204', { maxDim: '800', upscale: '2', lang: '  auto  ', useCache: false }),
    ]);
    assert.equal(calls.wgc.length, 6, '数字字符串/空白 lang 归一后应合并为一次抓帧');
    assert.equal(calls.ocr.length, 6);
    assert.equal(n1.ok, true);
    assert.equal(n2.ok, true);
    assert.equal(n1.cap.pngBase64, 'png-204-800');
    assert.equal(n2.cap.pngBase64, 'png-204-800');
  } finally { v.dispose(); }
});

await testCase('wgc 返回 ok:false 的共享失败清理 inflight 且不写缓存，下一次调用重新执行并成功', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    let fail = true;
    const calls = instrument(v, {
      wgcDelayMs: 15,
      ocrDelayMs: 15,
      wgc: (payload) => (fail ? { ok: false, error: 'synthetic capture failure' } : captureAnswer(payload)),
    });
    const [f1, f2] = await Promise.all([
      v.captureAndOcr(301, { maxDim: 800, useCache: true }),
      v.captureAndOcr(301, { maxDim: 800, useCache: true }),
    ]);
    assert.equal(f1.ok, false);
    assert.equal(f2.ok, false);
    assert.equal(f1.stage, 'capture');
    assert.equal(f1.error, 'synthetic capture failure');
    assert.deepEqual(f1, f2, '共享失败应原样到达每个等待者');
    assert.notStrictEqual(f1, f2, '失败结果也是各自独立的克隆');
    assert.equal(calls.wgc.length, 1, '同参并发失败只执行一次 wgc.call');
    assert.equal(calls.ocr.length, 0, '抓帧失败不得进入 OCR');
    assert.equal(v.inflight.size, 0, '失败后 inflight 必须清理');
    assert.equal(v.sparseCache.size, 0, 'ok:false 的失败结果不得写入缓存');
    // Failure clones are independent too.
    f1.cap.error = 'MUTATED';
    assert.equal(f2.cap.error, 'synthetic capture failure');

    fail = false;
    const retried = await v.captureAndOcr(301, { maxDim: 800, useCache: true });
    assert.equal(retried.ok, true);
    assert.equal(retried.cached, false);
    assert.equal(retried.ageMs, 0);
    assert.equal(calls.wgc.length, 2, '失败 flight 清理后下一次调用必须再次执行 wgc.call');
    assert.equal(calls.ocr.length, 1);
    assert.equal(v.sparseCache.size, 1, '重试成功后才允许写缓存');
    assert.equal(v.inflight.size, 0);
  } finally { v.dispose(); }
});

await testCase('抓帧抛异常：所有等待者收到拒绝，inflight 清理后下一次调用可重新执行', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    let explode = true;
    const calls = instrument(v, {
      wgcDelayMs: 10,
      wgc: (payload) => {
        if (explode) throw new Error('synthetic thrown capture failure');
        return captureAnswer(payload);
      },
    });
    const settled = await Promise.allSettled([
      v.captureAndOcr(302, { maxDim: 800 }),
      v.captureAndOcr(302, { maxDim: 800 }),
    ]);
    assert.deepEqual(settled.map((r) => r.status), ['rejected', 'rejected']);
    assert.match(String(settled[0].reason?.message), /synthetic thrown capture failure/);
    assert.match(String(settled[1].reason?.message), /synthetic thrown capture failure/);
    assert.equal(calls.wgc.length, 1);
    assert.equal(calls.ocr.length, 0);
    assert.equal(v.inflight.size, 0, '抛异常后 inflight 必须清理');
    assert.equal(v.sparseCache.size, 0);

    explode = false;
    const retried = await v.captureAndOcr(302, { maxDim: 800 });
    assert.equal(retried.ok, true);
    assert.equal(retried.cached, false);
    assert.equal(calls.wgc.length, 2, '异常 flight 清理后下一次调用必须再次执行 wgc.call');
    assert.equal(calls.ocr.length, 1);
    assert.equal(v.sparseCache.size, 1);
  } finally { v.dispose(); }
});

await testCase('OCR 返回 ok:false 不写入缓存，下一次调用重新抓帧+OCR并成功', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    let fail = true;
    const calls = instrument(v, {
      ocrDelayMs: 10,
      ocr: (payload) => (fail ? { ok: false, error: 'synthetic ocr failure' } : ocrAnswer(payload)),
    });
    const failed = await v.captureAndOcr(303, { maxDim: 800, useCache: true });
    assert.equal(failed.ok, false);
    assert.equal(failed.stage, 'ocr');
    assert.equal(failed.error, 'synthetic ocr failure');
    assert.equal(failed.cap.ok, true, 'OCR 失败时仍保留已抓到的帧');
    assert.equal(calls.wgc.length, 1);
    assert.equal(calls.ocr.length, 1);
    assert.equal(v.inflight.size, 0);
    assert.equal(v.sparseCache.size, 0, 'OCR 的 ok:false 结果不得写入缓存');

    fail = false;
    const retried = await v.captureAndOcr(303, { maxDim: 800, useCache: true });
    assert.equal(retried.ok, true);
    assert.equal(retried.cached, false);
    assert.equal(calls.wgc.length, 2, 'OCR 失败后下一次调用不得命中坏缓存');
    assert.equal(calls.ocr.length, 2);
    assert.equal(v.sparseCache.size, 1);
  } finally { v.dispose(); }
});

await testCase('useCache:false 与在途 useCache:true 未命中请求合并；缓存命中直接返回、绕过在途 flight', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    const calls = instrument(v, { wgcDelayMs: 30, ocrDelayMs: 30 });
    // No cache yet: useCache:true misses and starts a flight; useCache:false must join it.
    const pending = [
      v.captureAndOcr(401, { maxDim: 800, useCache: true }),
      v.captureAndOcr(401, { maxDim: 800, useCache: false }),
      v.captureAndOcr(401, { maxDim: 800, useCache: true }),
    ];
    assert.equal(v.inflight.size, 1, '未命中缓存后 3 个同参调用应立即共享同一个 flight');
    await waitFor(() => calls.wgc.length === 1, 'flight 的 wgc.call 已发出');
    assert.equal(calls.wgc.length, 1, 'useCache:false 应加入同参的在途 flight');
    const first = await Promise.all(pending);
    assert.equal(calls.wgc.length, 1);
    assert.equal(calls.ocr.length, 1);
    assert.ok(first.every((r) => r.ok && r.cached === false && r.ageMs === 0));
    assert.equal(v.sparseCache.size, 1);

    // With a valid cache entry, start a fresh useCache:false flight; a concurrent useCache:true
    // must take the cached frame and bypass the flight, leaving it to finish with one capture.
    const fresh = v.captureAndOcr(401, { maxDim: 800, useCache: false });
    assert.equal(v.inflight.size, 1, 'useCache:false 的重算应进入 flight');
    await sleep(1); // let the flight's capture start
    const wgcBeforeHit = calls.wgc.length;
    assert.equal(wgcBeforeHit, 2);
    const hit = await v.captureAndOcr(401, { maxDim: 800, useCache: true });
    assert.equal(hit.ok, true);
    assert.equal(hit.cached, true, '缓存命中应直接返回旧帧，而不是加入在途重算');
    assert.ok(hit.ageMs >= 0);
    assert.equal(hit.totalMs, 0);
    assert.equal(hit.cap.pngBase64, 'png-401-800');
    assert.equal(calls.wgc.length, wgcBeforeHit, '缓存命中不得触发新的 wgc.call');
    assert.equal(calls.ocr.length, 1, '缓存命中不得触发新的 ocr.call');
    assert.equal(v.inflight.size, 1, '缓存命中不应清除仍在途的 flight');

    const freshResult = await fresh;
    assert.equal(freshResult.ok, true);
    assert.equal(freshResult.cached, false);
    assert.equal(calls.wgc.length, wgcBeforeHit, '在途 flight 沿用自己的那一次抓帧完成，未被缓存命中取消');
    assert.equal(calls.ocr.length, 2);
    assert.equal(v.inflight.size, 0);
  } finally { v.dispose(); }
});

await testCase('缓存命中：cached:true / ageMs>=0 / totalMs:0，不再调用 wgc/ocr，命中结果也是克隆；TTL 过期后重算', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 50 });
  try {
    const calls = instrument(v, { wgcDelayMs: 5, ocrDelayMs: 5 });
    const first = await v.captureAndOcr(501, { maxDim: 800, lang: 'auto', upscale: 2, useCache: false });
    assert.equal(first.ok, true);
    assert.equal(first.cached, false);
    assert.equal(first.ageMs, 0);
    assert.equal(calls.wgc.length, 1);
    assert.equal(calls.ocr.length, 1);

    await sleep(10);
    const hit = await v.captureAndOcr(501, { maxDim: 800, lang: 'auto', upscale: 2, useCache: true });
    assert.equal(hit.ok, true);
    assert.equal(hit.cached, true);
    assert.equal(typeof hit.ageMs, 'number');
    assert.ok(hit.ageMs >= 0 && hit.ageMs <= 50, `ageMs 应在 TTL 内，实际 ${hit.ageMs}`);
    assert.equal(hit.totalMs, 0, '缓存命中不花计算时间');
    assert.equal(calls.wgc.length, 1, '缓存命中不得重新抓帧');
    assert.equal(calls.ocr.length, 1, '缓存命中不得重新 OCR');
    assert.equal(hit.cap.pngBase64, 'png-501-800');
    assert.equal(hit.ocr.lines[0].text, 'text-png-501-800');

    // A cache hit is a clone too: mutating it must not poison the stored entry or later hits.
    assert.notStrictEqual(hit.cap, first.cap);
    hit.cap.pngBase64 = 'MUTATED';
    hit.ocr.lines[0].text = 'MUTATED';
    hit.ocr.lines.length = 0;
    const again = await v.captureAndOcr(501, { maxDim: 800, lang: 'auto', upscale: 2, useCache: true });
    assert.equal(again.cached, true);
    assert.equal(again.cap.pngBase64, 'png-501-800');
    assert.equal(again.ocr.lines.length, 1);
    assert.equal(again.ocr.lines[0].text, 'text-png-501-800');
    assert.equal(calls.wgc.length, 1);
    assert.equal(calls.ocr.length, 1);

    // Let the tiny TTL expire: the same useCache:true request must recompute fresh.
    await sleep(90);
    const expired = await v.captureAndOcr(501, { maxDim: 800, lang: 'auto', upscale: 2, useCache: true });
    assert.equal(expired.ok, true);
    assert.equal(expired.cached, false, 'TTL 过期后应重新计算');
    assert.equal(expired.ageMs, 0);
    assert.equal(typeof expired.totalMs, 'number');
    assert.equal(calls.wgc.length, 2, 'TTL 过期后必须重新抓帧');
    assert.equal(calls.ocr.length, 2, 'TTL 过期后必须重新 OCR');
    const entry = v.sparseCache.get(501);
    assert.ok(entry && Date.now() - entry.at <= 50, '重算后缓存条目的 at 应刷新');
  } finally { v.dispose(); }
});

await testCase('cacheTtlMs:0 禁用缓存：useCache:true 仍每次重新计算，sparseCache 保持为空', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 0 });
  try {
    const calls = instrument(v);
    const r1 = await v.captureAndOcr(601, { maxDim: 800, useCache: true });
    const r2 = await v.captureAndOcr(601, { maxDim: 800, useCache: true });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.cached, false);
    assert.equal(r2.cached, false);
    assert.equal(r2.ageMs, 0);
    assert.equal(calls.wgc.length, 2, 'TTL=0 时 useCache:true 仍必须重算');
    assert.equal(calls.ocr.length, 2);
    assert.equal(v.sparseCache.size, 0, 'TTL=0 时不应写入缓存');

    const r3 = await v.captureAndOcr(601, { maxDim: 800, useCache: false });
    assert.equal(r3.ok, true);
    assert.equal(r3.cached, false);
    assert.equal(calls.wgc.length, 3);
    assert.equal(calls.ocr.length, 3);
    assert.equal(v.sparseCache.size, 0);
  } finally { v.dispose(); }
});

await testCase('抓帧在途时 dispose()：所有等待者 settle（收到 VISION_DAEMON_DISPOSED），迟到抓帧不 OCR、不写缓存', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    const calls = instrument(v, { wgcDelayMs: 40, ocrDelayMs: 10 });
    const p1 = v.captureAndOcr(701, { maxDim: 800, useCache: false });
    const p2 = v.captureAndOcr(701, { maxDim: 800, useCache: false });
    await waitFor(() => calls.wgc.length === 1, 'wgc.call 已发出');
    assert.equal(v.inflight.size, 1);

    v.dispose();
    assert.equal(v.inflight.size, 0, 'dispose 应清空在途表');

    const [s1, s2] = await Promise.all([settleWithin(p1, 500), settleWithin(p2, 500)]);
    for (const s of [s1, s2]) {
      assert.notEqual(s.status, 'timeout', 'dispose 后在途调用不得悬挂');
      assert.equal(s.status, 'rejected', '取消的在途调用应以错误结束');
      assert.equal(s.error?.code, 'VISION_DAEMON_DISPOSED');
    }

    await sleep(80); // the late capture answer has arrived by now
    assert.equal(calls.wgc.length, 1);
    assert.equal(calls.ocr.length, 0, 'dispose 后迟到的抓帧不得继续 OCR');
    assert.equal(v.sparseCache.size, 0, 'dispose 后迟到结果不得写入缓存');
    assert.equal(v.inflight.size, 0);
  } finally { v.dispose(); }
});

await testCase('OCR 在途时 dispose()：等待者 settle，迟到 OCR 成功结果也不写入缓存', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  try {
    const calls = instrument(v, { wgcDelayMs: 5, ocrDelayMs: 40 });
    const p1 = v.captureAndOcr(702, { maxDim: 800, useCache: false });
    const p2 = v.captureAndOcr(702, { maxDim: 800, useCache: false });
    await waitFor(() => calls.ocr.length === 1, 'ocr.call 已发出');
    assert.equal(v.inflight.size, 1);

    v.dispose();
    const settled = await Promise.all([settleWithin(p1, 500), settleWithin(p2, 500)]);
    assert.deepEqual(settled.map((s) => s.status), ['rejected', 'rejected'], 'dispose 应在途调用不得悬挂');
    assert.ok(settled.every((s) => s.error?.code === 'VISION_DAEMON_DISPOSED'));

    await sleep(80); // the late OCR answer arrives now
    assert.equal(calls.ocr.length, 1);
    assert.equal(v.sparseCache.size, 0, 'dispose 后迟到的成功 OCR 结果不得写入缓存');
    assert.deepEqual([...v.sparseCache.values()], []);
    assert.equal(v.inflight.size, 0);
  } finally { v.dispose(); }
});

await testCase('prewarm()：后台触发 wgc.start 与 ocr.start、不阻塞、重复调用与启动失败均安全、disposed 后不再启动', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 0 });
  try {
    const starts = { wgc: 0, ocr: 0 };
    v.wgc.start = async () => { starts.wgc += 1; return { ready: true }; };
    v.ocr.start = async () => { starts.ocr += 1; return { ready: true }; };

    assert.doesNotThrow(() => v.prewarm(), 'prewarm 不得抛错');
    assert.equal(starts.wgc, 1, 'prewarm() 应调用 wgc.start()');
    assert.equal(starts.ocr, 1, 'prewarm() 应调用 ocr.start()');
    assert.doesNotThrow(() => v.prewarm(), '重复 prewarm 不得抛错');
    assert.equal(starts.wgc, 2);
    assert.equal(starts.ocr, 2);

    // Non-blocking: a start that never settles must not hold prewarm() or the caller.
    let releaseSlow = null;
    v.wgc.start = () => { starts.wgc += 1; return new Promise((resolve) => { releaseSlow = resolve; }); };
    assert.doesNotThrow(() => v.prewarm());
    assert.equal(starts.wgc, 3, 'prewarm() 应同步发起 start 后立刻返回');
    assert.equal(typeof releaseSlow, 'function');
    releaseSlow({ ready: true });

    // Startup failures (async rejection and synchronous throw) are swallowed.
    let rejectWarm = null;
    v.wgc.start = () => { starts.wgc += 1; return new Promise((_, reject) => { rejectWarm = reject; }); };
    v.ocr.start = () => { starts.ocr += 1; throw new Error('synchronous warm failure'); };
    assert.doesNotThrow(() => v.prewarm(), '同步启动异常应被吞掉');
    assert.equal(typeof rejectWarm, 'function');
    rejectWarm(new Error('async warm failure'));
    await sleep(10); // allow any leaked rejection to be reported
    assert.equal(unhandledRejections.length, 0, 'prewarm 的启动失败不得泄漏未处理的 Promise 拒绝');

    v.dispose();
    const afterDispose = { ...starts };
    assert.doesNotThrow(() => v.prewarm(), 'dispose 后调用 prewarm 必须安全');
    assert.deepEqual(starts, afterDispose, 'dispose 后 prewarm 应直接返回，不再启动任何助手');
  } finally { v.dispose(); }
});

await testCase('revalidate：过期缓存经原生像素哈希校验一致后免 OCR 复用；帧变化时复用同一次抓取重新 OCR', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 25 });
  try {
    let frame = 'A';
    const wgcCalls = [];
    let ocrCalls = 0;
    v.wgc.call = async (payload) => {
      wgcCalls.push(payload);
      const hash = frame === 'A' ? 'aaaa1111' : 'bbbb2222';
      if (payload.expectedHash && payload.expectedHash === hash) {
        return { ok: true, unchanged: true, hash, width: 800, height: 600 };
      }
      return { ok: true, method: 'wgc', width: 800, height: 600, pngBase64: `png-${frame}`, hash };
    };
    v.ocr.call = async () => {
      ocrCalls += 1;
      return { ok: true, lines: [{ text: `text-${frame}`, x: 1, y: 2, w: 3, h: 4 }] };
    };

    const first = await v.captureAndOcr(42, { useCache: false, revalidate: true });
    assert.equal(first.ok, true);
    assert.equal(first.cached, false);
    assert.equal(ocrCalls, 1);
    assert.equal(wgcCalls[0].expectedHash, undefined, '没有缓存条目时不应发送 expectedHash');

    await sleep(40); // 超过 cacheTtlMs
    const second = await v.captureAndOcr(42, { useCache: true, revalidate: true });
    assert.equal(second.ok, true);
    assert.equal(second.cached, true, '校验一致应报告缓存命中');
    assert.equal(second.validated, true, '校验一致应报告 validated');
    assert.equal(second.ocr.lines[0].text, 'text-A');
    assert.equal(ocrCalls, 1, '像素哈希一致时不得重新 OCR');
    assert.equal(wgcCalls[1].expectedHash, 'aaaa1111', '应发送上次帧的原生像素哈希');
    assert.equal(typeof second.ageMs, 'number');

    frame = 'B'; // 画面变了：同一次抓取带着 PNG 返回，直接复用给 OCR
    const third = await v.captureAndOcr(42, { useCache: true, revalidate: true });
    assert.equal(third.ok, true);
    assert.equal(third.cached, false);
    assert.equal(third.validated, undefined);
    assert.equal(third.ocr.lines[0].text, 'text-B');
    assert.equal(ocrCalls, 2);
    assert.equal(wgcCalls.length, 3, '帧变化时只允许一次抓取（校验请求本身带回新帧）');
  } finally { v.dispose(); }
});

await testCase('revalidate 关闭时过期条目仍按原语义重新抓取 + OCR；无 hash 的旧条目自动退化为普通抓取', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 25 });
  try {
    let ocrCalls = 0;
    const wgcCalls = [];
    v.wgc.call = async (payload) => {
      wgcCalls.push(payload);
      return { ok: true, method: 'wgc', width: 800, height: 600, pngBase64: 'png', hash: 'cccc3333' };
    };
    v.ocr.call = async () => {
      ocrCalls += 1;
      return { ok: true, lines: [{ text: 'text', x: 1, y: 2, w: 3, h: 4 }] };
    };

    await v.captureAndOcr(43, { useCache: false });
    await sleep(40);
    const plain = await v.captureAndOcr(43, { useCache: true });
    assert.equal(plain.cached, false, 'revalidate 未开启时过期缓存不应被复用');
    assert.equal(ocrCalls, 2);
    assert.equal(wgcCalls[1].expectedHash, undefined, '未开启 revalidate 时不应发校验请求');

    // 旧条目没有原生 hash：即使 revalidate:true 也只能走普通抓取 + OCR
    const hit = v.sparseCache.get(43);
    assert.ok(hit, '缓存条目应存在');
    delete hit.cap.hash;
    await sleep(40);
    const noHash = await v.captureAndOcr(43, { useCache: true, revalidate: true });
    assert.equal(noHash.cached, false);
    assert.equal(ocrCalls, 3);
    assert.equal(wgcCalls[2].expectedHash, undefined, '没有 hash 时不应发送 expectedHash');
  } finally { v.dispose(); }
});

await testCase('resolveRuntimeExe：目标被占用时改跑版本化副本并清理旧副本，恢复后用正式名并清走版本化副本', async () => {
  if (process.platform !== 'win32') return;
  const root = mkdtempSync(join(tmpdir(), 'yp-staging-test-'));
  try {
    const srcDir = join(root, 'src');
    const runtimeDir = join(root, 'runtime');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    const src = join(srcDir, 'wgc.exe');
    writeFileSync(src, Buffer.alloc(64, 7));

    // 1) First run: the plain staged name is used.
    const plain = resolveRuntimeExe(src, runtimeDir);
    assert.equal(plain, join(runtimeDir, 'wgc.exe'));
    assert.equal(readFileSync(plain).length, 64);

    // 2) Destination locked (simulated by a directory at the target path): a versioned copy is
    //    launched instead, older versioned copies of this helper are pruned, other stems untouched.
    rmSync(join(runtimeDir, 'wgc.exe'), { force: true });
    mkdirSync(join(runtimeDir, 'wgc.exe'));
    writeFileSync(join(runtimeDir, 'wgc.1-1.exe'), 'stale');
    writeFileSync(join(runtimeDir, 'ocr.1-1.exe'), 'other helper');
    const versioned = resolveRuntimeExe(src, runtimeDir);
    assert.notEqual(versioned, join(runtimeDir, 'wgc.exe'));
    assert(/[\\/]wgc\.\d+-[0-9a-f]{12}\.exe$/.test(versioned), `unexpected versioned path: ${versioned}`);
    assert(readFileSync(versioned).equals(readFileSync(src)), 'versioned copy must carry the source bytes');
    assert.equal(existsSync(join(runtimeDir, 'wgc.1-1.exe')), false, 'stale versioned copy should be pruned');
    assert.equal(existsSync(join(runtimeDir, 'ocr.1-1.exe')), true, 'other helpers must not be touched');

    // 3) Destination usable again: back to the plain name and the versioned copy is cleaned up.
    rmSync(join(runtimeDir, 'wgc.exe'), { recursive: true, force: true });
    const plainAgain = resolveRuntimeExe(src, runtimeDir);
    assert.equal(plainAgain, join(runtimeDir, 'wgc.exe'));
    assert.equal(readFileSync(plainAgain).length, 64);
    assert.deepEqual(
      readdirSync(runtimeDir).filter((name) => /^wgc\..*\.exe$/.test(name)),
      [],
      'versioned copies should be pruned once the plain destination works again',
    );
    assert.equal(existsSync(join(runtimeDir, 'ocr.1-1.exe')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await testCase('real ROI protocol crop retains full-window physical/relative coordinates and falls back if unsupported', async () => {
  const vision = new VisionDaemon({ ocrConcurrency: 1 });
  const cap = { width: 1280, height: 720, imageWidth: 640, imageHeight: 360, pngBase64: 'synthetic' };
  const region = { x: 300, y: 100, w: 220, h: 160 };
  const calls = [];
  let rejectCrop = false;
  vision.ocr = { stop() {}, async call(payload) {
    calls.push(payload.roi ?? 'full');
    if (payload.roi && rejectCrop) return { ok: false, error: 'unknown mode' };
    const x = 200 - (payload.roi?.[0] ?? 0);
    const y = 85 - (payload.roi?.[1] ?? 0);
    return { ok: true, roi: payload.roi, lines: [{ text: 'valid', x, y, w: 40, h: 20 }] };
  } };
  try {
    await assert.rejects(vision.ocrBase64(cap.pngBase64, { lang: 'x'.repeat(65) }), { code: 'OCR_INVALID_ARGUMENT' });
    assert.deepEqual(calls, [], 'invalid language does not reach the helper');
    const parsed = await vision.ocrWindowFrame(cap, { region, query: 'valid' });
    assert.equal(parsed.roiApplied, true);
    assert.deepEqual(calls, [[118, 18, 174, 144]]);
    assert.deepEqual(parsed.lines[0], { text: 'valid', x: 200, y: 85, w: 40, h: 20, cx: 220, cy: 95 });
    rejectCrop = true;
    const fallback = await vision.ocrWindowFrame(cap, { region, query: 'valid' });
    assert.deepEqual(calls.slice(-2), [[118, 18, 174, 144], 'full']);
    assert.deepEqual(parsed.lines, fallback.lines);
  } finally { vision.dispose(); }
});

await testCase('word spans retain real full-window coordinates after native ROI translation and fallback', async () => {
  const vision = new VisionDaemon({ ocrConcurrency: 1 });
  const cap = { width: 1280, height: 720, imageWidth: 640, imageHeight: 360, pngBase64: 'synthetic' };
  const region = { x: 300, y: 100, w: 220, h: 160 };
  const calls = [];
  let reject = false;
  vision.ocr = { stop(){}, async call(payload){
    calls.push(payload.roi ?? 'full');
    if (payload.roi && reject) return {ok:false,error:'unknown mode'};
    const dx=payload.roi?.[0]??0,dy=payload.roi?.[1]??0;
    return {ok:true,roi:payload.roi,lines:[{text:'Open Save',x:180-dx,y:85-dy,w:76,h:20}],
      words:[{t:'Open',x:180-dx,y:85-dy,w:36,h:20},{t:'Save',x:224-dx,y:85-dy,w:32,h:20}]};
  }};
  try {
    const cropped=await vision.ocrWindowFrame(cap,{region,query:'Open'});
    assert.equal(cropped.roiApplied,true);
    assert.equal(calls.length,1);
    const a=formatOcrRows(cropped.lines,cap,{query:'Open',region,locateWords:true});
    assert.match(a.rows[0],/px=\(396,190\).*词框候选/);
    assert.equal(a.exactPoint,null);
    reject=true;
    const full=await vision.ocrWindowFrame(cap,{region,query:'Open'});
    assert.deepEqual(calls.slice(-2),[[118,18,174,144],'full']);
    assert.deepEqual(formatOcrRows(full.lines,cap,{query:'Open',region,locateWords:true}),a);
    assert.deepEqual(cropped.lines,full.lines);
    assert.equal(formatOcrRows(full.lines,cap,{query:'Open',region:{x:390,y:160,w:30,h:70},locateWords:true}).matchedCount,0);
  }finally{vision.dispose();}
});

await testCase('explicit dual worker preserves FIFO admission, cancels queued work, and caps active jobs at two', async () => {
  const sent = [], active = new Map(), created = [];
  const vision = new VisionDaemon({ ocrConcurrency: 2, ocrWorkerFactory(name) {
    created.push(name);
    return { running: true, stop() {}, call(payload, ms, options) {
      options.beforeSend?.();
      sent.push(payload.base64);
      const job = Promise.withResolvers(); active.set(payload.base64, job);
      return job.promise.finally(() => active.delete(payload.base64));
    } };
  } });
  const finish = id => active.get(id).resolve({ ok: true, lines: [{ text: id, x: 1, y: 1, w: 1, h: 1 }] });
  const abort = new AbortController();
  try {
    const a = vision.ocrBase64('A'), b = vision.ocrBase64('B');
    const canceled = vision.ocrBase64('abort', { signal: abort.signal }).catch(error => error);
    const c = vision.ocrBase64('C'), d = vision.ocrBase64('D');
    await waitFor(() => sent.length === 2, 'two busy workers');
    assert.equal(vision.status().ocrWorkers.active, 2);
    abort.abort(); assert.equal((await canceled).code, 'OCR_QUEUE_TIMEOUT');
    finish('B'); await waitFor(() => sent.length === 3, 'next FIFO task'); finish('A');
    await waitFor(() => sent.length === 4, 'last FIFO task');
    assert.deepEqual(sent, ['A', 'B', 'C', 'D']);
    assert.deepEqual(created, ['ocr', 'ocr-secondary']);
    finish('C'); finish('D'); assert.ok((await Promise.all([a,b,c,d])).every(r => r.ok));
  } finally { vision.dispose(); }
});

function ocrPoolFixture(resources, choose, extra = {}) {
  const created = [], calls = [], stopped = [];
  const vision = new VisionDaemon({ ocrConcurrency: 'auto', ocrResources: resources, ...extra, ocrWorkerFactory(name) {
    created.push(name);
    return { running: true, stop() { stopped.push(name); },
      async call(payload, timeoutMs, options) {
        calls.push({ name, payload, timeoutMs });
        options.beforeSend?.();
        return choose(name, payload, timeoutMs);
      },
    };
  } });
  return { vision, calls, created, stopped };
}
const capableOcrResources = () => ({ platform: 'win32', parallelism: 12, totalBytes: 16 * 1024 ** 3, freeBytes: 3 * 1024 ** 3 });
const startupFailure = () => Object.assign(new Error('secondary handshake failed'), { startupFailure: true, notSent: true });

await testCase('OCR auto starts a second worker only on actual contention and sufficient local resources', async () => {
  let samples = 0;
  const first = Promise.withResolvers();
  const peak = {};
  const phases = [];
  const high = ocrPoolFixture(() => { samples++; return capableOcrResources(); }, (name, p) =>
    p.base64 === 'blocked' ? first.promise : ocrAnswer(p), { metrics: {
      now: () => performance.now(), elapsed: (phase, at) => phases.push({ phase, at }),
      highWater: (key, value) => peak[key] = Math.max(value, peak[key] ?? 0),
    } });
  try {
    assert.equal((await high.vision.ocrBase64('sequential')).ok, true);
    assert.deepEqual(high.created, ['ocr']); assert.equal(samples, 0);
    const a = high.vision.ocrBase64('blocked');
    const b = high.vision.ocrBase64('parallel');
    assert.equal((await b).ok, true); assert.equal(samples, 1);
    assert.equal(high.vision.status().ocrWorkers.effective, 2);
    assert.deepEqual(high.created, ['ocr', 'ocr-secondary']);
    assert.equal(peak.ocrWorkerCount, 2, 'count actual running OCR workers, not schema or registration');
    assert.equal(phases.filter(p => p.phase === 'ocr.queue' && Number.isFinite(p.at)).length, 3);
    first.resolve(ocrAnswer({base64:'blocked'})); await a;
  } finally { high.vision.dispose(); }
  for (const resources of [
    () => ({ ...capableOcrResources(), parallelism: 4 }),
    () => ({ ...capableOcrResources(), freeBytes: 1024 ** 3 }),
    () => ({ ...capableOcrResources(), platform:'linux' }),
    () => { throw new Error('resource probe unavailable'); },
  ]) {
    const gate = Promise.withResolvers();
    const low = ocrPoolFixture(resources, (_name, p) => p.base64 === 'busy' ? gate.promise : ocrAnswer(p));
    try {
      const a = low.vision.ocrBase64('busy'), b = low.vision.ocrBase64('later');
      await waitFor(() => low.calls.length === 1, 'initial task dispatched');
      assert.deepEqual(low.created, ['ocr']); assert.equal(low.vision.status().ocrWorkers.queued, 1);
      assert.equal(low.vision.status().ocrWorkers.effective, 1);
      gate.resolve(ocrAnswer({base64:'busy'})); assert.ok((await Promise.all([a,b])).every(r=>r.ok));
    } finally { low.vision.dispose(); }
  }
});

await testCase('OCR config and environment settings override auto resource selection', () => {
  assert.deepEqual(resolveOcrWorkerPolicy({}),{mode:'auto',source:'config'});
  for (const mode of [1,2]) assert.deepEqual(resolveOcrWorkerPolicy({ocrConcurrency:mode}),{mode,source:'config'});
  assert.deepEqual(resolveOcrWorkerPolicy({ocrConcurrency:2,envWorkers:'1'}),{mode:1,source:'environment'});
  assert.deepEqual(resolveOcrWorkerPolicy({ocrConcurrency:1,envWorkers:'2'}),{mode:2,source:'environment'});
  assert.deepEqual(resolveOcrWorkerPolicy({ocrConcurrency:2,envWorkers:'garbage'}),{mode:1,source:'environment'});
});

await testCase('OCR secondary startup failure retries only a never-sent read on primary within its original budget', async () => {
  const primary = Promise.withResolvers();
  const f = ocrPoolFixture(capableOcrResources, async (name, p) => {
    if (p.base64 === 'hold') return primary.promise;
    if (name === 'ocr-secondary') { await sleep(20); throw startupFailure(); }
    return ocrAnswer(p);
  });
  try {
    const a = f.vision.ocrBase64('hold');
    const deadlineMs=performance.now()+800;
    let authorizations=0;
    const b = f.vision.ocrBase64('retry', { deadlineMs, beforeSend:() => { authorizations++; } });
    await waitFor(() => f.stopped.includes('ocr-secondary'), 'failed secondary recycled');
    assert.equal(f.vision.status().ocrWorkers.effective, 1);
    const c = f.vision.ocrBase64('after');
    primary.resolve(ocrAnswer({base64:'hold'}));
    assert.ok((await Promise.all([a,b,c])).every(r=>r.ok));
    assert.deepEqual(f.calls.map(x=>[x.name,x.payload.base64]), [['ocr','hold'],['ocr-secondary','retry'],['ocr','retry'],['ocr','after']]);
    assert.equal(f.created.length,2);
    assert.ok(f.calls[2].timeoutMs < f.calls[1].timeoutMs);
    assert.equal(authorizations,4,'authorization is rechecked at fallback dispatch');
  } finally { f.vision.dispose(); }
});

await testCase('OCR does not replay annotated files, ambiguous writes, or reads past cancellation, deadline, or revoke', async () => {
  for (const kind of ['som','ambiguous','cancel','expired','revoked','both-fail']) {
    const gate=Promise.withResolvers(); let mayRead=true;
    const abort=new AbortController();
    const f=ocrPoolFixture(capableOcrResources, async (name,p) => {
      if (p.base64==='hold') return gate.promise;
      if (p.base64==='suspect' && kind==='both-fail') throw startupFailure();
      if (p.base64==='suspect' && name==='ocr-secondary') {
        if (kind==='ambiguous') throw Object.assign(new Error('response ambiguous'),{notSent:false});
        throw startupFailure();
      }
      return ocrAnswer(p);
    });
    try {
      const a=f.vision.ocrBase64('hold');
      const b=(kind==='som' ? f.vision.annotateBase64('suspect','synthetic.png')
        : f.vision.ocrBase64('suspect',{signal:abort.signal,timeoutMs:kind==='expired'?90:1500,beforeSend() {
          if (!mayRead) throw new Error('revoke fixture');
        }})).catch(error => error);
      await waitFor(() => f.calls.length===2, kind);
      if (kind==='cancel') abort.abort();
      if (kind==='revoked') mayRead=false;
      if (kind==='expired') await sleep(120);
      gate.resolve(ocrAnswer({base64:'hold'})); await a;
      assert.ok((await b) instanceof Error, kind);
      assert.equal(f.calls.filter(r=>r.payload.base64==='suspect').length,kind==='both-fail'?2:1,kind);
      if (kind==='ambiguous') assert.deepEqual(f.stopped,[], 'do not treat already-dispatched failure as startup');
    } finally { f.vision.dispose(); }
  }
});

await testCase('OCR absolute deadline aborts a stalled startup and promptly releases a bounded slot', async () => {
  const f=ocrPoolFixture(capableOcrResources, (_name,p)=>p.base64==='stall'?new Promise(()=>{}):ocrAnswer(p),{ocrConcurrency:1});
  // Real native workers are process handles. The permanently unresolved fixture is not.
  const keepAlive=setTimeout(()=>{},1500);
  try {
    const started=performance.now();
    const stall=f.vision.ocrBase64('stall',{timeoutMs:60}).catch(error=>error);
    const next=f.vision.ocrBase64('next',{timeoutMs:1500});
    assert.equal((await stall).code,'OCR_QUEUE_TIMEOUT');
    assert.equal((await next).ok,true);
    assert.ok(performance.now()-started<600, 'must not wait 10 seconds for helper handshake');
    assert.deepEqual(f.stopped,['ocr']);
  } finally { clearTimeout(keepAlive); f.vision.dispose(); }
});

await testCase('fresh capture rejects stale/unbound replies and drops only the existing exact lease', async () => {
  const vision = new VisionDaemon();
  const lease = { id: '1'.repeat(32), executablePath: 'C:/Fixture/Fake.exe', sessionGeneration: '2'.repeat(32), sequence: 7 };
  const fixture = { ok: true, fresh: true, hwnd: 123, leaseId: lease.id, sessionGeneration: lease.sessionGeneration,
    sequence: 8, hashScheme: 'wgc-bgra-mix64-v1', hash: 'a'.repeat(16), width: 640, height: 360,
    rect: { x: 1, y: 2, w: 1280, h: 720 }, pngBase64: 'synthetic' };
  let reply = fixture;
  const seen = [];
  vision.wgc = { running: true, stop() {}, async call(payload, ms, opts) {
    seen.push({ payload, ms, opts }); opts.beforeSend?.();
    return payload.dropLease ? { ok: true, dropped: true } : reply;
  } };
  try {
    assert.equal((await vision.captureWindowFresh(123, { lease })).width, 1280);
    const hashed = await vision.captureWindowFresh(123, { lease, mode: 'hash' });
    assert.deepEqual([hashed.width, hashed.height, hashed.rect, hashed.pngBase64], [1280, 720, fixture.rect, undefined]);
    reply = { ...fixture, unchanged: true };
    const unchanged = await vision.captureWindowFresh(123, { lease, expectedHash: fixture.hash });
    assert.equal(unchanged.unchanged, true); assert.equal(unchanged.width, 1280);
    const rejectedWithoutGeometry = await (async () => {
      reply = { ...fixture, rect: undefined }; return vision.captureWindowFresh(123, { lease, mode: 'hash' });
    })();
    assert.equal(rejectedWithoutGeometry.ok, false);
    for (const patch of [{ hwnd:124 }, { leaseId:'f'.repeat(32) }, { fresh:false }, { sequence:7 },
      { sessionGeneration:'f'.repeat(32), sequence:8 }, { unchanged:true, sessionGeneration:'f'.repeat(32) }]) {
      reply = { ...fixture, ...patch };
      const invalid = await vision.captureWindowFresh(123, { lease, expectedHash: fixture.hash }); assert.equal(invalid.ok, false); assert.equal(invalid.proofRejected, true);
    }
    reply = { ok: false, code: 'no_fresh_frame' };
    const quiet = await vision.captureWindowFresh(123, { lease, mode: 'hash', timeoutMs: 120 });
    assert.equal(quiet.code, 'no_fresh_frame'); assert.equal(quiet.proofRejected, undefined);
    const sent = seen.at(-1);
    assert.ok(sent.payload.timeoutMs > 0 && sent.payload.timeoutMs + 5 <= sent.ms, 'native timeout reserves reply time within FIFO deadline');
    assert.equal(vision.wgc.running, true, 'typed quiet-window reply does not retire the pooled transport');
    reply = fixture;
    assert.equal((await vision.captureWindowFresh(123, { lease, mode: 'hash' })).ok, true);
    const count = seen.length;
    assert.equal((await vision.captureWindowFresh(123, { lease, timeoutMs: 1 })).ok, false);
    assert.equal(seen.length, count, 'insufficient time vetoes stdin dispatch');
    assert.equal(await vision.releaseFreshWindow(lease.id), true);
    assert.equal(seen.at(-1).opts.existingOnly, true);
    vision.wgc.running = false;
    assert.equal(await vision.releaseFreshWindow(lease.id), false);
    assert.equal(seen.filter(item => item.payload.dropLease).length, 1);
  } finally { vision.dispose(); }
});

await testCase('private vision reads neither reuse nor publish HWND-only cache or concurrent flights', async () => {
  const vision = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 60000 });
  let seq = 0;
  vision.captureWindow = async (_h, options) => {
    assert.equal(options.expectedHash, undefined); const n = ++seq;
    return { ok: true, hash: 'a'.repeat(16), pngBase64: 'sample-' + n, width: 200, height: 200,
      imageWidth: 200, imageHeight: 200 };
  };
  vision.ocrWindowFrame = async cap => ({ ok: true, lines: [{ text: cap.pngBase64 }] });
  try {
    await vision.captureAndOcr(42);
    const opt = { privateRead: true, useCache: true, revalidate: true };
    const results = await Promise.all([vision.captureAndOcr(42, opt), vision.captureAndOcr(42, opt)]);
    assert.deepEqual(new Set(results.map(r => r.ocr.lines[0].text)), new Set(['sample-2', 'sample-3']));
    assert.ok(results.every(r => !r.cached));
    assert.equal((await vision.captureAndOcr(42, { useCache: true })).ocr.lines[0].text, 'sample-1');
    assert.equal(seq, 3);
  } finally { vision.dispose(); }
});

await testCase('FIFO pipe ambiguity retires A; late reply never settles B or replacement C', async () => {
  for (const mode of ['sync', 'async']) {
    const children = [];
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.killed = false; child.exitCode = null;
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin = new EventEmitter(); child.stdin.writable = true; child.stdin.destroyed = false;
      child.sent = [];
      child.stdin.end = () => { child.stdin.writable = false; };
      child.stdin.write = (wire, done) => {
        const message = JSON.parse(wire);
        child.sent.push(message.id);
        if (message.id === 'A') {
          if (mode === 'sync') throw new Error('synthetic possible write');
          child.failA = () => done(new Error('synthetic async write failure'));
        } else done?.();
        return true;
      };
      child.kill = () => { child.killed = true; return true; };
      children.push(child);
      return child;
    };
    const daemon = new LineDaemon(process.execPath, [], 'fifo-inert', JSON.stringify, {
      idleTimeoutMs: 0, spawnImpl, stage: false, command: process.execPath,
    });
    const reply = (child, id) => child.stdout.write(JSON.stringify({ ok: true, id }) + '\n');
    try {
      const prime = daemon.call({ id: 'prime' });
      const old = children[0]; reply(old, 'ready');
      await waitFor(() => old.sent.includes('prime'), 'prime sent');
      const a = daemon.call({ id: 'A' }).catch(error => error);
      const b = daemon.call({ id: 'B' }).catch(error => error);
      await waitFor(() => daemon.queue.length === 3, 'two FIFO waiters queued');
      reply(old, 'prime'); assert.equal((await prime).id, 'prime');
      if (mode === 'async') old.failA();
      assert.deepEqual(await a.then(({ code, phase }) => [code, phase]), ['LINE_WRITE_FAILED', 'unknown']);
      assert.deepEqual(await b.then(({ code, phase, notSent }) => [code, phase, notSent]),
        ['LINE_WRITE_FAILED', 'not-dispatched', true]);
      assert.deepEqual(old.sent, ['prime', 'A']);
      assert.ok(old.killed);

      let settled = false;
      const c = daemon.call({ id: 'C' }).then(value => { settled = true; return value; });
      const created = children[1]; reply(created, 'ready');
      await waitFor(() => created.sent.includes('C'), 'replacement sent');
      reply(old, 'A'); old.stdin.emit('error', new Error('late pipe error'));
      await sleep(2);
      assert.equal(settled, false);
      reply(created, 'C');
      assert.equal((await c).id, 'C');
    } finally { daemon.stop(); }
  }
});

await testCase('line helper distinguishes waiting timeout, stopped active write, and pre-send veto without retrying input', async () => {
  const processFixture = new EventEmitter();
  processFixture.killed = false;
  processFixture.exitCode = null;
  processFixture.stdout = new PassThrough(); processFixture.stderr = new PassThrough();
  const lines = [];
  processFixture.stdin = new Writable({ write(chunk, _enc, cb) { lines.push(chunk.toString()); cb(); } });
  processFixture.kill = () => { processFixture.killed = true; return true; };
  const daemon = new LineDaemon(process.execPath, [], 'disposition-stub', JSON.stringify, {
    idleTimeoutMs: 0, spawnImpl: () => processFixture, stage: false, command: process.execPath,
  });
  const ready = daemon.start();
  processFixture.stdout.write('{"ok":true,"ready":true}\n');
  await ready;
  try {
    await assert.rejects(daemon.call({ id: 'veto' }, 1000, { beforeSend() {
      throw Object.assign(new Error('guard blocked'), { beforeDispatch: true });
    } }), { phase: 'not-dispatched', notSent: true, beforeDispatch: true });
    const active = daemon.call({ id: 'active' }, 1000).catch(error => error);
    await waitFor(() => lines.some(line => line.includes('active')), 'active sent');
    const waiting = daemon.call({ id: 'waiting' }, 10).catch(error => error);
    await sleep(25); // The line daemon timers are unref'd.
    assert.deepEqual(await waiting.then(({ code, phase, notSent }) => [code, phase, notSent]),
      ['LINE_TIMEOUT', 'not-dispatched', true]);
    const queued = daemon.call({ id: 'queued' }, 1000).catch(error => error);
    await sleep(5);
    daemon.stop();
    assert.deepEqual(await active.then(({ code, phase, notSent }) => [code, phase, notSent]),
      ['LINE_STOPPED', 'unknown', false]);
    assert.deepEqual(await queued.then(({ code, phase, notSent }) => [code, phase, notSent]),
      ['LINE_STOPPED', 'not-dispatched', true]);
    assert.equal(lines.filter(line => line.includes('active')).length, 1);
    assert.ok(lines.every(line => !/veto|waiting|queued/.test(line)));
  } finally { daemon.stop(); }
});

await testCase('prewarm 式的 start()-only 世代就绪后也会被空闲回收；随后真正的 call 正常工作并再次回收', async () => {
  const procs = [];
  const spawnImpl = () => {
    const proc = new EventEmitter();
    proc.killed = false;
    proc.exitCode = null;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new Writable({
      write(chunk, _enc, cb) { proc.onWrite?.(chunk.toString()); cb(); },
    });
    proc.kill = () => {
      if (proc.exitCode !== null) return true;
      proc.killed = true;
      proc.exitCode = 0;
      setTimeout(() => proc.emit('exit', 0), 0);
      return true;
    };
    procs.push(proc);
    return proc;
  };
  const make = () => new LineDaemon(process.execPath, [], 'warm-stub', (p) => JSON.stringify(p), {
    idleTimeoutMs: 110, spawnImpl, stage: false, command: process.execPath,
  });

  const onlyStarted = make();
  const ready = onlyStarted.start();
  const p1 = procs[0];
  await sleep(5);
  p1.stdout.write('{"ok":true,"ready":true}\n');
  await ready;
  assert.equal(onlyStarted.running, true);
  assert.notEqual(onlyStarted.idleTimer, null, 'prewarm 就绪后应挂上空闲计时器');
  await sleep(230);
  assert.equal(onlyStarted.running, false, '从未被使用的预热世代必须在 idleTimeoutMs 后被回收');

  const used = make();
  const ready2 = used.start();
  const p2 = procs[procs.length - 1];
  await sleep(5);
  p2.stdout.write('{"ok":true,"ready":true}\n');
  await ready2;
  p2.onWrite = () => setImmediate(() => p2.stdout.write('{"ok":true}\n'));
  const r = await used.call({ ping: 1 }, 500);
  assert.equal(r.ok, true, '预热后的第一次 call 必须正常收到回包');
  assert.equal(used.running, true);
  await sleep(230);
  assert.equal(used.running, false, '收到回包后空闲的世代也要被回收');
});

await testCase('single-flight 键包含超时预算：不同预算的并发请求各自执行，同预算的仍合并', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1 });
  try {
    const calls = instrument(v, { wgcDelayMs: 5, ocrDelayMs: 5 });
    const [a, b] = await Promise.all([
      v.captureAndOcr(701, { maxDim: 800, useCache: false, captureTimeoutMs: 4000, ocrTimeoutMs: 6000 }),
      v.captureAndOcr(701, { maxDim: 800, useCache: false, captureTimeoutMs: 8000, ocrTimeoutMs: 15000 }),
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(calls.wgc.length, 2, '不同超时预算不能共享同一个 flight');
    assert.equal(calls.ocr.length, 2);
    const same = await Promise.all([0, 1].map(() => v.captureAndOcr(702, {
      maxDim: 800, useCache: false, captureTimeoutMs: 4000, ocrTimeoutMs: 6000,
    })));
    assert.equal(same.every((r) => r.ok), true);
    assert.equal(calls.ocr.length, 3, '相同预算的并发请求仍应单飞合并为一次 OCR');
  } finally { v.dispose(); }
});

await testCase('dispose 之后迟到的 captureAndOcr / captureWindow 不再重启助手', async () => {
  const v = new VisionDaemon();
  const calls = instrument(v);
  const first = await v.captureAndOcr(801, { maxDim: 800, useCache: false });
  assert.equal(first.ok, true);
  v.dispose();
  const afterOcr = await v.captureAndOcr(801, { maxDim: 800, useCache: false });
  assert.equal(afterOcr.ok, false);
  assert.equal(afterOcr.error, 'vision daemon disposed');
  const afterCap = await v.captureWindow(801, { maxDim: 800 });
  assert.equal(afterCap.ok, false);
  assert.equal(calls.wgc.length, 1, 'disposed 之后不得再调用 WGC 助手');
  assert.equal(calls.ocr.length, 1, 'disposed 之后不得再调用 OCR 助手');
});

await testCase('动作切换画面版本：迟到识别不回填，新读不加入旧 flight，别的窗口保留缓存', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 2, cacheTtlMs: 5000 });
  v.makeOcrWorker = () => ({ call: (...args) => v.ocr.call(...args), stop() {} });
  try {
    const slow = Promise.withResolvers();
    let previousVisible = true;
    const calls = instrument(v, {
      wgc: (request) => ({ ...captureAnswer(request), pngBase64: previousVisible && request.hwnd === 42 ? 'BEFORE' : 'AFTER' }),
      ocr: (request) => request.base64 === 'BEFORE' ? slow.promise : ocrAnswer(request),
    });
    await v.captureAndOcr(43);
    const version = v.frameVersion(42);
    const stale = v.captureAndOcr(42, { useCache: true });
    await waitFor(() => calls.ocr.some(({ base64 }) => base64 === 'BEFORE'), 'old OCR began');
    v.invalidateCache(42);
    previousVisible = false;
    const fresh = await v.captureAndOcr(42, { useCache: true });
    assert.equal(fresh.ocr.lines[0].text, 'text-AFTER');
    slow.resolve(ocrAnswer({ base64: 'BEFORE' }));
    assert.equal((await stale).code, 'FRAME_INVALIDATED');
    assert.equal(v.seedCache(42, { ...fresh, version, replace: true }), false, 'stale wait cannot seed or invalidate the new cache');
    const cached = await v.captureAndOcr(42, { useCache: true });
    assert.equal(cached.ocr.lines[0].text, 'text-AFTER');
    assert.equal((await v.captureAndOcr(43, { useCache: true })).cached, true);
  } finally { v.dispose(); }
});

await testCase('popup writes never replay ambiguous input; startup and read fallback remain available', async () => {
  if (process.platform !== 'win32') return;
  const v = new VisionDaemon();
  let respond, oneShots = 0;
  v.popup = { available: true, stats: { readyFailures: 0 }, stop() {},
    async call(payload, _budget, { beforeSend }) { beforeSend(); return respond(payload); } };
  const options = { oneShot: () => { oneShots++; return { ok: true, phase: 'terminal' }; } };
  const fail = props => () => { throw Object.assign(new Error('injected transport failure'), props); };
  try {
    for (const cmd of ['click', 'move', 'scroll']) {
      const call = () => v.popupCall({ cmd }, options);
      for (const code of ['LINE_WRITE_FAILED', 'LINE_RETIRED', 'LINE_STOPPED', 'LINE_TIMEOUT']) {
        respond = fail({ code, phase: 'unknown', notSent: false });
        const start = oneShots;
        const result = await call();
        assert.equal(result.code, code === 'LINE_TIMEOUT' ? 'TIMEOUT' : 'OUTCOME_UNKNOWN');
        assert.equal(popupDispatch(result, { handedOff: true }).outcome, 'unknown');
        assert.equal(oneShots, start, cmd + ' possibly sent: never retry');
      }
      const start = oneShots;
      respond = fail({}); // unexpected transport loss, no evidence the request was not sent
      assert.equal((await call()).phase, 'unknown');
      respond = () => ({}); // malformed native reply
      assert.equal((await call()).phase, 'unknown');
      respond = () => ({ok:false, partial:true, releasePosted:true});
      assert.equal(popupDispatch(await call(), { handedOff:true }).outcome, 'partial');
      respond = () => ({ok:false, dispatched:false, code:'TARGET_CHANGED'});
      assert.equal(popupDispatch(await call(), { handedOff:true }).outcome, 'not-dispatched');
      for (const code of ['LINE_WRITE_FAILED','LINE_RETIRED','LINE_TIMEOUT']) {
        respond = fail({ code, phase:'not-dispatched', notSent:true });
        assert.equal((await call()).phase, 'not-dispatched', 'queued/expired write must not be replayed');
      }
      assert.equal(oneShots, start);
      respond = fail({ phase:'startup', startupFailure:true, notSent:true });
      assert.equal((await call()).ok, true);
      assert.equal(oneShots, start + 1, cmd + ' startup before send: one fallback');
      let checks = 0;
      const blocked = await v.popupCall({cmd}, {...options, beforeSend() {
        if (++checks === 2) throw Object.assign(new Error('revoked before fallback'), {code:'ACCESS_REVOKED'});
      }});
      assert.equal(blocked.code, 'ACCESS_REVOKED');
      assert.equal(popupDispatch(blocked).outcome, 'blocked');
      assert.equal(oneShots, start + 1, 'fallback must recheck authorization before send');
    }
    for (const cmd of ['list', 'cap']) {
      const start = oneShots;
      respond = fail({code:'LINE_WRITE_FAILED', phase:'unknown', notSent:false});
      assert.equal((await v.popupCall({cmd},options)).ok,true);
      assert.equal(oneShots, start+1, 'read fallback stays available');
    }
  } finally { v.dispose(); }
});

await testCase('scopedFrame: same grant reuses the frame, other grants / stale version / invalidated cache miss', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 60000 });
  const mk = (binding, version = v.frameVersion(42)) => {
    const controller = new AbortController();
    return { agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: '42', version,
      binding, signal: controller.signal, current: () => !controller.signal.aborted };
  };
  const binding = Symbol('grant');
  const scope = mk(binding);
  const cap = { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'p', ms: 1, hash: 'a'.repeat(16) };
  const ocr = { ok: true, lines: [{ text: 'Hello', x: 1, y: 2, w: 30, h: 10, cx: 16, cy: 7 }], ms: 1 };
  try {
    assert.equal(v.scopedFrame(scope, 42), null, 'an empty scoped cache must miss');
    assert.equal(v.seedScopedFrame(scope, 42, { lang: 'auto', cap, ocr, maxDim: 1600, upscale: 2 }), true);
    const hit = v.scopedFrame(scope, 42, { lang: 'auto', maxDim: 1440, upscale: 2 });
    assert.ok(hit && hit.cached === true && hit.ocr.lines[0].text === 'Hello', 'same grant must hit');
    assert.equal(v.scopedFrame(mk(Symbol('other')), 42), null, 'a different binding must not see the frame');
    assert.equal(v.scopedFrame(scope, 43), null, 'another window must miss');
    assert.equal(v.scopedFrame(scope, 42, { lang: 'zh-Hans' }), null, 'another language must miss');
    assert.equal(v.scopedFrame(scope, 42, { maxDim: 1601 }), null, 'a larger maxDim request must miss');
    scope.signal.aborted || (scope.signal = AbortSignal.abort());
    assert.equal(v.scopedFrame(scope, 42), null, 'an aborted grant must miss');
    const live = mk(binding);
    assert.equal(v.scopedFrame(live, 42), null, 'the stored scope signal is aborted too → sameScope fails');
    // New grant (new symbol) can seed and hit; invalidateCache(hwnd) drops it.
    const scope2 = mk(Symbol('grant-2'));
    assert.equal(v.seedScopedFrame(scope2, 42, { lang: 'auto', cap, ocr, maxDim: 1600, upscale: 2 }), true);
    assert.ok(v.scopedFrame(scope2, 42));
    v.invalidateCache(42);
    assert.equal(v.scopedFrame(scope2, 42), null, 'invalidateCache must drop the scoped entry');
    // Stale frame version cannot seed.
    assert.equal(v.seedScopedFrame(scope2, 42, { lang: 'auto', cap, ocr, maxDim: 1600, upscale: 2 }), false);
  } finally { v.dispose(); }
});

await testCase('scopedStaleFrame: only the same grant sees an expired frame; refreshScopedFrame re-arms the TTL', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 30 });
  const controller = new AbortController();
  const scope = { agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: '42', version: v.frameVersion(42),
    binding: Symbol('grant'), signal: controller.signal, current: () => true };
  const cap = { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'p', ms: 1, hash: 'a'.repeat(16) };
  const ocr = { ok: true, lines: [{ text: 'Hello', x: 1, y: 2, w: 30, h: 10, cx: 16, cy: 7 }], ms: 1 };
  try {
    assert.equal(v.seedScopedFrame(scope, 42, { lang: 'auto', cap, ocr, maxDim: 1600, upscale: 2 }), true);
    assert.equal(v.scopedStaleFrame(scope, 42), null, 'a fresh entry is not stale');
    await sleep(50);
    assert.equal(v.scopedFrame(scope, 42), null, 'expired entry must not be a fresh hit');
    const stale = v.scopedStaleFrame(scope, 42, { maxDim: 1440, upscale: 2 });
    assert.ok(stale && stale.ocr.lines[0].text === 'Hello' && typeof stale.cap.hash === 'string', 'same grant can revalidate a stale entry');
    assert.equal(v.scopedStaleFrame({ ...scope, binding: Symbol('other') }, 42), null, 'another grant cannot revalidate');
    assert.equal(v.refreshScopedFrame(scope, 42), true);
    assert.ok(v.scopedFrame(scope, 42), 'refreshScopedFrame re-arms the TTL');
  } finally { v.dispose(); }
});

await testCase('hash revalidation cannot publish revoked, replaced, mismatched, or wrong-HWND frames', async () => {
  const { readScopedFrame } = await import('../src/ocr-policy.js');
  const { atFrameVersion } = await import('../src/observation-results.js');
  const v = new VisionDaemon({ ocrConcurrency:1, cacheTtlMs:30 });
  const c = new AbortController(), h = 42, version = v.frameVersion(h);
  const grant = {binding:Symbol(), app:'test', handle:'h', window:'42', agent:{}, provider:{},
    signal:c.signal, grantCurrent:()=>!c.signal.aborted};
  const scope = atFrameVersion(v,grant,version);
  const data = {cap:{ok:true,width:10,height:10,imageWidth:10,imageHeight:10,hash:'a'.repeat(16)},
    ocr:{ok:true,lines:[{text:'A',cx:1,cy:1}]},keepImage:false};
  const stale = () => { assert(v.seedScopedFrame(scope,h,data)); v.scopedFrames.get(scope.binding).at-=1000; };
  try {
    for(const k of ['agent','provider','binding','signal','version','app','handle','window']) {
      stale(); assert.equal(v.scopedStaleFrame({...scope,[k]:k==='signal'?new AbortController().signal:Symbol(k)},h),null);
    }
    assert.equal(v.seedScopedFrame(scope,43,{...data,replace:true}),false);
    for(const race of ['hash','replace','revoke']){
      stale();
      v.captureWindow=async()=>{
        if(race==='replace') assert(v.seedScopedFrame(scope,h,{...data,ocr:{ok:true,lines:[{text:'B'}]}}));
        if(race==='revoke') c.abort();
        return {ok:true,unchanged:true,hash:(race==='hash'?'b':'a').repeat(16)};
      };
      const miss=await readScopedFrame(v,scope,h,{},{});
      if(race==='revoke') {
        assert.equal(miss?.ok,false);
        assert.equal(miss?.code,'FRAME_INVALIDATED'); // Do not fall through into another read after grant loss.
        assert.equal(miss?.cap,undefined);assert.equal(miss?.ocr,undefined);
      } else assert.equal(miss,null,race);
    }
    assert.equal(v.seedScopedFrame(scope,h,{...data,replace:true}),false);
    assert.equal(v.frameVersion(h),version);assert.equal(v.sparseCache.size,0);
  } finally { v.dispose(); }
});

await testCase('scopedFrame allowUnscaled: 未缩放小窗支持 find(1440)→parse(1600) 复用，已缩放窗口与默认调用仍未命中', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 30 });
  const controller = new AbortController();
  const scope = { agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: '42', version: v.frameVersion(42),
    binding: Symbol('grant'), signal: controller.signal, current: () => true };
  const smallCap = { ok: true, method: 'wgc', width: 1364, height: 907, imageWidth: 1364, imageHeight: 907, pngBase64: 'p', ms: 1, hash: 'a'.repeat(16) };
  const scaledCap = { ok: true, method: 'wgc', width: 1920, height: 1080, imageWidth: 1440, imageHeight: 810, pngBase64: 'p', ms: 1, hash: 'b'.repeat(16) };
  const ocr = { ok: true, lines: [{ text: 'Confirm', x: 1, y: 2, w: 30, h: 10, cx: 16, cy: 7 }], ms: 1 };
  try {
    assert.equal(v.seedScopedFrame(scope, 42, { lang: 'auto', cap: smallCap, ocr, maxDim: 1440, upscale: 2 }), true);
    assert.equal(v.scopedFrame(scope, 42, { lang: 'auto', maxDim: 1600, upscale: 2 }), null, 'default strict check still misses');
    const hit = v.scopedFrame(scope, 42, { lang: 'auto', maxDim: 1600, upscale: 2, allowUnscaled: true });
    assert.ok(hit && hit.cached === true && hit.ocr.lines[0].text === 'Confirm', 'unscaled small window must hit');
    await sleep(50);
    const stale = v.scopedStaleFrame(scope, 42, { lang: 'auto', maxDim: 1600, upscale: 2, allowUnscaled: true });
    assert.ok(stale && stale.cap.hash === 'a'.repeat(16), 'expired unscaled window can revalidate by hash');

    assert.equal(v.seedScopedFrame(scope, 42, { lang: 'auto', cap: scaledCap, ocr, maxDim: 1440, upscale: 2 }), true);
    assert.equal(v.scopedFrame(scope, 42, { lang: 'auto', maxDim: 1600, upscale: 2, allowUnscaled: true }), null, 'downscaled window must recapture at 1600');
  } finally { v.dispose(); }
});

await testCase('scopedInflight: 同授权预取与紧接读取合并为一次抓帧+OCR，跨授权不共享，单路取消不连累预取', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  const mk = (binding) => {
    const controller = new AbortController();
    return { agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: '77', version: v.frameVersion(77),
      binding, signal: controller.signal, current: () => !controller.signal.aborted };
  };
  const scopeA = mk(Symbol('A'));
  const scopeB = mk(Symbol('B'));
  try {
    const calls = instrument(v, { wgcDelayMs: 30, ocrDelayMs: 25 });
    const waitAbort = new AbortController();
    const prefetch = v.captureAndOcr(77, { maxDim: 1600, lang: 'auto', upscale: 2, privateRead: true, useCache: false, scope: scopeA });
    const findJoin = v.captureAndOcr(77, { maxDim: 1440, lang: 'auto', upscale: 2, privateRead: true, useCache: false, scope: scopeA });
    const abortedJoin = v.captureAndOcr(77, { maxDim: 1600, lang: 'auto', upscale: 2, privateRead: true, useCache: false, scope: scopeA, signal: waitAbort.signal });
    const otherGrant = v.captureAndOcr(77, { maxDim: 1600, lang: 'auto', upscale: 2, privateRead: true, useCache: false, scope: scopeB });
    await sleep(5);
    waitAbort.abort();
    const [rPrefetch, rFind, rAbort, rOther] = await Promise.all([prefetch, findJoin, abortedJoin, otherGrant]);
    assert.equal(rPrefetch.ok, true);
    assert.equal(rFind.ok, true);
    assert.equal(rAbort.ok, false);
    assert.equal(rAbort.code, 'FRAME_INVALIDATED');
    assert.equal(rOther.ok, true);
    assert.equal(calls.wgc.length, 2, 'same-grant callers coalesce into 1 flight; different grant runs separately');
    assert.equal(calls.ocr.length, 2);
    assert.equal(v.scopedInflight.size, 0, 'scopedInflight cleaned up after settle');
    assert.equal(v.sparseCache.size, 0, 'private scoped reads never touch shared sparseCache');
  } finally { v.dispose(); }
});

await testCase('keepImage:false 与 OCR_SECONDARY_IDLE_MS：作用域缓存剥离 pngBase64，双路 OCR 空闲回收为 120s', async () => {
  assert.equal(OCR_SECONDARY_IDLE_MS, 120_000, 'secondary OCR idle reap should stay warm for 120s');
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 5000 });
  const controller = new AbortController();
  const scope = { agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: '42', version: v.frameVersion(42),
    binding: Symbol('g'), signal: controller.signal, current: () => true };
  const cap = { ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600, pngBase64: 'BIGPNG', shm: { id: '0123456789abcdef', name: 'Local\\yp_bgra_1_1_0123456789abcdef', width: 800, height: 600, stride: 3200, bytes: 1920016 }, ms: 1, hash: 'a'.repeat(16) };
  const ocr = { ok: true, lines: [{ text: 'Hello', x: 1, y: 2, w: 30, h: 10, cx: 16, cy: 7 }], ms: 1 };
  try {
    assert.equal(v.seedScopedFrame(scope, 42, { lang: 'auto', cap, ocr, maxDim: 1600, upscale: 2, keepImage: false }), true);
    const hit = v.scopedFrame(scope, 42, { lang: 'auto', maxDim: 1600, upscale: 2 });
    assert.ok(hit && hit.cached === true);
    assert.equal(hit.cap.pngBase64, undefined, 'text-only scoped entry must drop pngBase64');
    assert.equal(hit.cap.shm, undefined, 'cached cap must never retain shm handles');
    assert.equal(hit.cap.hash, 'a'.repeat(16), 'hash metadata preserved for TTL revalidation');
  } finally { v.dispose(); }
});

await testCase('captureAndOcr SHM 直传与回退：支持 shm 时走 CAPRAW→SHM 并释放句柄，shm_open_failed 自动回退 PNG', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 0 });
  const wgcCalls = [], ocrCalls = [];
  const validShm = { id: '0123456789abcdef', name: 'Local\\yp_bgra_10_1_0123456789abcdef', width: 800, height: 600, stride: 3200, bytes: 1920016 };
  v.wgc.readyInfo = { ready: true, capRaw: true };
  v.ocr.readyInfo = { ready: true, shm: true };
  Object.defineProperty(v.wgc, 'running', { value: true });
  Object.defineProperty(v.ocr, 'running', { value: true });
  let failShmOpenOnce = true;
  v.wgc.call = async (p) => {
    wgcCalls.push(p);
    if (p.releaseShm) return { ok: true, released: true };
    if (p.preferRaw) return { ok: true, method: 'wgc', width: 800, height: 600, nativeWidth: 800, nativeHeight: 600, hash: 'abcd1234', shm: validShm };
    return captureAnswer(p);
  };
  v.ocr.call = async (p) => {
    ocrCalls.push(p);
    if (p.shm && failShmOpenOnce) {
      failShmOpenOnce = false;
      return { ok: false, error: 'shm_open_failed: disappeared' };
    }
    return { ok: true, lang: p.lang, annotated: false, lines: [{ text: p.shm ? 'from-shm' : 'from-png', x: 1, y: 2, w: 10, h: 10 }] };
  };
  try {
    const r1 = await v.captureAndOcr(88, { maxDim: 1600, needPng: false, useCache: false });
    assert.equal(r1.ok, true);
    assert.equal(r1.ocr.lines[0].text, 'from-png', 'shm_open_failed must fall back to PNG transparently');
    assert.equal(r1.cap.shm, undefined);
    assert.ok(wgcCalls.some((c) => c.releaseShm === validShm.id), 'shm lease must be released');

    const r2 = await v.captureAndOcr(88, { maxDim: 1600, needPng: false, useCache: false });
    assert.equal(r2.ok, true);
    assert.equal(r2.ocr.lines[0].text, 'from-shm', 'second call succeeds via direct SHM');
    assert.equal(r2.cap.pngBase64, undefined, 'raw path produces no pngBase64');
    assert.equal(r2.cap.shm, undefined, 'shm handle stripped before returning');
    assert.equal(ocrCalls.at(-1).shm?.name, validShm.name);
  } finally { v.dispose(); }
});

await testCase('审计回归：scopedInflight 区分 needPng 且带 signal 调用不外泄；SHM 取消/unknown mode 清理且 #onExit 清空 readyInfo', async () => {
  // 1) needPng:true must NOT join an in-flight needPng:false prefetch; signal-bearing callers must not publish.
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 0 });
  const controller = new AbortController();
  const scope = { agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: '91', version: v.frameVersion(91),
    binding: Symbol('s91'), signal: controller.signal, current: () => !controller.signal.aborted };
  let wgcSeq = 0;
  v.wgc.readyInfo = { ready: true, capRaw: true };
  v.ocr.readyInfo = { ready: true, shm: true };
  Object.defineProperty(v.wgc, 'running', { value: true });
  Object.defineProperty(v.ocr, 'running', { value: true });
  const rels = [];
  const validShm = { id: 'fedcba9876543210', name: 'Local\\yp_bgra_11_1_fedcba9876543210', width: 640, height: 480, stride: 2560, bytes: 1228816 };
  v.wgc.call = async (p) => {
    if (p.releaseShm) { rels.push(p.releaseShm); return { ok: true, released: true }; }
    const n = ++wgcSeq;
    await sleep(25);
    return p.preferRaw
      ? { ok: true, method: 'wgc', width: 640, height: 480, nativeWidth: 640, nativeHeight: 480, hash: 'abcd1234', shm: validShm }
      : { ok: true, method: 'wgc', width: 640, height: 480, nativeWidth: 640, nativeHeight: 480, hash: 'abcd1234', pngBase64: 'PNG-' + n };
  };
  v.ocr.call = async (p) => {
    if (p.shm && p.roi) return { ok: false, error: 'unknown mode' };
    if (p.shm) return { ok: false, error: 'unknown mode' };
    return { ok: true, lang: p.lang, annotated: false, lines: [{ text: p.base64, x: 1, y: 2, w: 10, h: 10 }] };
  };
  try {
    const textOnly = v.captureAndOcr(91, { maxDim: 1600, needPng: false, privateRead: true, useCache: false, scope });
    const withPng = v.captureAndOcr(91, { maxDim: 1600, needPng: true, privateRead: true, useCache: false, scope });
    const [rText, rPng] = await Promise.all([textOnly, withPng]);
    assert.equal(rText.ok, true);
    assert.equal(rPng.ok, true);
    assert.equal(typeof rPng.cap.pngBase64, 'string', 'needPng:true must receive pngBase64 and not join raw prefetch');
    assert.equal(rels.filter((id) => id === validShm.id).length, 1, 'unknown mode fallback must release shm exactly once');
    // 2) Signal-bearing caller publishes into refcounted scopedInflight, coalesces with peer, and aborting it must not poison peer.
    const wgcBeforePeer = wgcSeq;
    const abortA = new AbortController();
    const peerA = v.captureAndOcr(91, { maxDim: 1600, needPng: true, privateRead: true, useCache: false, scope, signal: abortA.signal });
    const peerB = v.captureAndOcr(91, { maxDim: 1600, needPng: true, privateRead: true, useCache: false, scope });
    await sleep(5);
    abortA.abort();
    const [resA, resB] = await Promise.all([peerA, peerB]);
    assert.equal(resA.ok, false);
    assert.equal(resA.code, 'FRAME_INVALIDATED');
    assert.equal(resB.ok, true, 'aborting a signal-bearing caller must not poison a peer');
    assert.equal(wgcSeq - wgcBeforePeer, 1, 'signal-bearing peerA and peerB must coalesce into one WGC call');
    // 3) Post-send abort in captureWindow must release SHM lease.
    const relBefore = rels.length;
    const lateAbort = new AbortController();
    v.wgc.call = async (p) => {
      if (p.releaseShm) { rels.push(p.releaseShm); return { ok: true, released: true }; }
      lateAbort.abort();
      return { ok: true, method: 'wgc', width: 640, height: 480, nativeWidth: 640, nativeHeight: 480, hash: 'abcd1234', shm: validShm };
    };
    await assert.rejects(() => v.captureWindow(91, { maxDim: 1600, preferRaw: true, signal: lateAbort.signal }), { code: 'CANCELLED' });
    assert.equal(rels.slice(relBefore).includes(validShm.id), true, 'late abort after WGC reply must release SHM lease');
    // 4) LineDaemon #onExit clears readyInfo on unexpected exit.
    const proc = new EventEmitter();
    proc.killed = false; proc.exitCode = null;
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough();
    proc.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
    proc.kill = () => { proc.killed = true; return true; };
    const ld = new LineDaemon(process.execPath, [], 'exit-stub', JSON.stringify, { idleTimeoutMs: 0, spawnImpl: () => proc, stage: false, command: process.execPath });
    const ready = ld.start();
    proc.stdout.write('{"ok":true,"ready":true,"shm":true}\n');
    await ready;
    assert.equal(ld.readyInfo?.shm, true);
    proc.emit('exit', 1);
    assert.equal(ld.readyInfo, null, 'unexpected exit must clear stale readyInfo');
  } finally { v.dispose(); }
});

await testCase('scopedInflight: 双路带 signal 并发合并为一次抓帧+OCR；单路取消不连累同伴，全员取消或撤权立刻中止并释放 SHM', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 0 });
  const makeScope = (binding) => {
    const controller = new AbortController();
    return {
      controller,
      scope: {
        agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: '92', version: v.frameVersion(92),
        binding, signal: controller.signal, current: () => !controller.signal.aborted,
      },
    };
  };
  const validShm = { id: '1234567890abcdef', name: 'Local\\yp_bgra_12_1_1234567890abcdef', width: 640, height: 480, stride: 2560, bytes: 1228816 };
  v.wgc.readyInfo = { ready: true, capRaw: true };
  v.ocr.readyInfo = { ready: true, shm: true };
  Object.defineProperty(v.wgc, 'running', { value: true });
  Object.defineProperty(v.ocr, 'running', { value: true });
  let wgcCalls = 0, ocrCalls = 0, rels = [];
  let wgcGate = null;
  v.wgc.call = async (p, _ms, opts) => {
    opts?.beforeSend?.();
    if (p.releaseShm) { rels.push(p.releaseShm); return { ok: true, released: true }; }
    wgcCalls += 1;
    if (wgcGate) await wgcGate.promise;
    else await sleep(25);
    return p.preferRaw
      ? { ok: true, method: 'wgc', width: 640, height: 480, nativeWidth: 640, nativeHeight: 480, hash: 'abcd1234', shm: validShm }
      : { ok: true, method: 'wgc', width: 640, height: 480, nativeWidth: 640, nativeHeight: 480, hash: 'abcd1234', pngBase64: 'PNG-OK' };
  };
  v.ocr.call = async (p, _ms, opts) => {
    opts?.beforeSend?.();
    ocrCalls += 1;
    await sleep(15);
    return { ok: true, lang: p.lang, annotated: false, lines: [{ text: 'Shared', x: 1, y: 2, w: 10, h: 10 }] };
  };
  try {
    // 1) Two signal-bearing callers with beforeSend coalesce into 1 WGC + 1 OCR.
    {
      const { scope } = makeScope(Symbol('s1'));
      const acA = new AbortController(), acB = new AbortController();
      wgcCalls = 0; ocrCalls = 0;
      const pA = v.captureAndOcr(92, { maxDim: 1600, needPng: true, privateRead: true, useCache: false, scope, signal: acA.signal, beforeSend: () => {} });
      const pB = v.captureAndOcr(92, { maxDim: 1440, needPng: true, privateRead: true, useCache: false, scope, signal: acB.signal, beforeSend: () => {} });
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.ok, true);
      assert.equal(rB.ok, true);
      assert.equal(wgcCalls, 1, 'both signal-bearing callers must share 1 WGC capture');
      assert.equal(ocrCalls, 1, 'both signal-bearing callers must share 1 OCR pass');
      assert.equal(v.scopedInflight.size, 0);
    }
    // 2) One signal-bearing caller aborts mid-flight; peer still succeeds in 1 WGC + 1 OCR.
    {
      const { scope } = makeScope(Symbol('s2'));
      const acA = new AbortController(), acB = new AbortController();
      wgcCalls = 0; ocrCalls = 0;
      const pA = v.captureAndOcr(92, { maxDim: 1600, needPng: true, privateRead: true, useCache: false, scope, signal: acA.signal, beforeSend: () => {} });
      const pB = v.captureAndOcr(92, { maxDim: 1600, needPng: true, privateRead: true, useCache: false, scope, signal: acB.signal, beforeSend: () => {} });
      await sleep(5);
      acA.abort();
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.ok, false);
      assert.equal(rA.code, 'FRAME_INVALIDATED');
      assert.equal(rB.ok, true);
      assert.equal(wgcCalls, 1);
      assert.equal(ocrCalls, 1);
      assert.equal(v.scopedInflight.size, 0);
    }
    // 3) Both signal-bearing callers abort mid-WGC (SHM path): OCR skipped, SHM released.
    {
      const { scope } = makeScope(Symbol('s3'));
      const acA = new AbortController(), acB = new AbortController();
      wgcCalls = 0; ocrCalls = 0; rels = [];
      wgcGate = Promise.withResolvers();
      const pA = v.captureAndOcr(92, { maxDim: 1600, needPng: false, privateRead: true, useCache: false, scope, signal: acA.signal });
      const pB = v.captureAndOcr(92, { maxDim: 1600, needPng: false, privateRead: true, useCache: false, scope, signal: acB.signal });
      await sleep(5);
      acA.abort();
      acB.abort();
      wgcGate.resolve();
      const [rA, rB] = await Promise.all([pA, pB]);
      wgcGate = null;
      assert.equal(rA.code, 'FRAME_INVALIDATED');
      assert.equal(rB.code, 'FRAME_INVALIDATED');
      assert.equal(wgcCalls, 1);
      assert.equal(ocrCalls, 0, 'abandoned flight must skip OCR');
      assert.ok(rels.includes(validShm.id), 'abandoned SHM lease must be released');
      assert.equal(v.scopedInflight.size, 0);
    }
    // 4) Revoking scope.signal mid-WGC (SHM path): all waiters stop, OCR skipped, SHM released.
    {
      const { scope, controller } = makeScope(Symbol('s4'));
      const acA = new AbortController(), acB = new AbortController();
      wgcCalls = 0; ocrCalls = 0; rels = [];
      wgcGate = Promise.withResolvers();
      const pA = v.captureAndOcr(92, { maxDim: 1600, needPng: false, privateRead: true, useCache: false, scope, signal: acA.signal });
      const pB = v.captureAndOcr(92, { maxDim: 1600, needPng: false, privateRead: true, useCache: false, scope, signal: acB.signal });
      await sleep(5);
      controller.abort();
      wgcGate.resolve();
      const [rA, rB] = await Promise.all([pA, pB]);
      wgcGate = null;
      assert.equal(rA.code, 'FRAME_INVALIDATED');
      assert.equal(rB.code, 'FRAME_INVALIDATED');
      assert.equal(ocrCalls, 0, 'revoked scope must skip OCR');
      assert.ok(rels.includes(validShm.id), 'revoked scope SHM lease must be released');
      assert.equal(v.scopedInflight.size, 0);
    }
    // 5) Superseded waiter whose beforeSend throws does not poison a live peer waiter.
    {
      const { scope } = makeScope(Symbol('s5'));
      let superseded = false;
      wgcCalls = 0; ocrCalls = 0;
      const pPrefetch = v.captureAndOcr(92, {
        maxDim: 1600, needPng: false, privateRead: true, useCache: false, scope,
        signal: new AbortController().signal,
        beforeSend: () => { if (superseded) throw Object.assign(new Error('superseded'), { code: 'CANCELLED' }); },
      });
      const pFind = v.captureAndOcr(92, {
        maxDim: 1440, needPng: false, privateRead: true, useCache: false, scope,
        signal: new AbortController().signal,
        beforeSend: () => {},
      });
      superseded = true;
      const [rPrefetch, rFind] = await Promise.all([pPrefetch, pFind]);
      assert.equal(rPrefetch.ok, false);
      assert.equal(rPrefetch.code, 'FRAME_INVALIDATED');
      assert.equal(rFind.ok, true, 'live peer must succeed even when superseded waiter fails beforeSend');
      assert.equal(wgcCalls, 1);
      assert.equal(ocrCalls, 1);
      assert.equal(v.scopedInflight.size, 0);
    }
  } finally { v.dispose(); }
});

await testCase('scopedInflight 按超时预算与 needPng 分桶，不覆盖在途槽，且预取不能降级带图缓存', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 0 });
  const controller = new AbortController();
  const makeScope = (vision, hwnd, binding) => ({
    agent: {}, provider: {}, app: 'a'.repeat(64), handle: 'h', window: String(hwnd), version: vision.frameVersion(hwnd),
    binding, signal: controller.signal, grantCurrent: () => !controller.signal.aborted,
    current: () => !controller.signal.aborted,
  });
  const cap = (h, png) => ({
    ok: true, method: 'wgc', width: 800, height: 600, imageWidth: 800, imageHeight: 600,
    hash: h, ...(png ? { pngBase64: 'PNG-DATA' } : {}),
  });
  const ocr = { ok: true, lines: [{ text: 'Shared', x: 1, y: 2, w: 10, h: 10 }], ms: 1 };
  try {
    // Different timeout budgets must not share a scoped flight.
    let calls = 0;
    const gates = [];
    v.captureWindow = async (h, opts) => {
      calls += 1;
      opts.beforeSend?.();
      await new Promise((resolve) => gates.push(resolve));
      return cap('a'.repeat(16), false);
    };
    v.ocrWindowFrame = async () => { await sleep(1); return ocr; };
    const scope = makeScope(v, 99, Symbol('budget'));
    const short = v.captureAndOcr(99, { scope, privateRead: true, useCache: false, captureTimeoutMs: 50, ocrTimeoutMs: 50 });
    const long = v.captureAndOcr(99, { scope, privateRead: true, useCache: false, captureTimeoutMs: 500, ocrTimeoutMs: 500 });
    await sleep(10);
    assert.equal(calls, 2, 'different timeout budgets must start separate scoped flights');
    gates.forEach((release) => release());
    const [a, b] = await Promise.all([short, long]);
    assert.equal(a.ok && b.ok, true);
    assert.equal(v.scopedInflight.size, 0);

    // needPng:false and needPng:true coexist; a third no-PNG reader still joins the first bucket,
    // and completion of the PNG flight must not delete the still-running no-PNG entry.
    const v2 = new VisionDaemon({ ocrConcurrency: 1, cacheTtlMs: 0 });
    const sendGates = [];
    let captures = 0;
    v2.captureWindow = async (h, opts) => {
      captures += 1;
      opts.beforeSend?.();
      const gate = Promise.withResolvers();
      sendGates.push(gate);
      return await gate.promise;
    };
    v2.ocrWindowFrame = async () => ocr;
    const scope2 = makeScope(v2, 100, Symbol('png-buckets'));
    const pNo = v2.captureAndOcr(100, { scope: scope2, privateRead: true, useCache: false, needPng: false, captureTimeoutMs: 1000, ocrTimeoutMs: 1000 });
    await sleep(5);
    const pPng = v2.captureAndOcr(100, { scope: scope2, privateRead: true, useCache: false, needPng: true, captureTimeoutMs: 1000, ocrTimeoutMs: 1000 });
    await sleep(5);
    const pThird = v2.captureAndOcr(100, { scope: scope2, privateRead: true, useCache: false, needPng: false, captureTimeoutMs: 1000, ocrTimeoutMs: 1000 });
    await sleep(5);
    assert.equal(captures, 2, 'PNG and no-PNG requests use separate buckets');
    assert.equal(v2.scopedInflight.size, 1, 'the binding bucket holds two flights');
    assert.equal(v2.scopedInflight.get(scope2.binding).size, 2);
    sendGates[1].resolve(cap('b'.repeat(16), true));
    const [pngResult] = await Promise.all([pPng]);
    assert.equal(pngResult.ok, true);
    assert.equal(v2.scopedInflight.size, 1, 'PNG completion must leave the no-PNG flight registered');
    sendGates[0].resolve(cap('c'.repeat(16), false));
    const [noResult, thirdResult] = await Promise.all([pNo, pThird]);
    assert.equal(noResult.ok && thirdResult.ok, true);
    assert.equal(captures, 2, 'the third no-PNG reader joined the existing no-PNG flight');
    assert.equal(v2.scopedInflight.size, 0);
    v2.dispose();

    // A no-image seed must not overwrite an existing scoped PNG cache unless replace:true.
    const v3 = new VisionDaemon({ ocrConcurrency: 1 });
    const scope3 = makeScope(v3, 101, Symbol('seed-protect'));
    assert.equal(v3.seedScopedFrame(scope3, 101, { lang: 'auto', cap: cap('d'.repeat(16), true), ocr, keepImage: true }), true);
    assert.equal(v3.seedScopedFrame(scope3, 101, { lang: 'auto', cap: cap('e'.repeat(16), false), ocr, keepImage: false }), false);
    assert.equal(v3.scopedFrames.get(scope3.binding).cap.pngBase64, 'PNG-DATA', 'PNG cache must not be downgraded');
    assert.equal(v3.seedScopedFrame(scope3, 101, { lang: 'auto', cap: cap('f'.repeat(16), false), ocr, keepImage: false, replace: true }), true);
    assert.equal(v3.scopedFrames.get(scope3.binding).cap.pngBase64, undefined, 'explicit replace still works');
    v3.dispose();
  } finally { v.dispose(); }
});

await testCase('并发定位与整窗解析可在采帧前合并，已开始的低分辨率帧不冒充高分辨率', async () => {
  const v = new VisionDaemon({ ocrConcurrency: 1 });
  const scope = {binding:Symbol(), signal:new AbortController().signal, window:'42',
    version:v.frameVersion(42), current:()=>true};
  const sizes=[];
  const gate=Promise.withResolvers();
  v.captureWindow=async(h,opts)=>{
    opts.beforeSend();
    sizes.push(opts.maxDim);
    await gate.promise;
    return {ok:true, width:2200, imageWidth:opts.maxDim};
  };
  v.ocrWindowFrame=async()=>({ok:true,lines:[{text:'OK'}]});
  const observe=maxDim=>v.captureAndOcr(42,{scope,maxDim,needPng:false});
  try {
    const both=Promise.all([observe(1440),observe(1600)]);
    await waitFor(()=>sizes.length>0,'first flight');
    assert.deepEqual(sizes,[1600]);
    gate.resolve();
    const [a,b]=await both;
    a.ocr.lines[0].text='changed';
    assert.equal(b.ocr.lines[0].text,'OK');
    const first=observe(1440);
    await Promise.resolve();
    const next=observe(1600);
    assert.equal((await first).cap.imageWidth,1440);
    assert.equal((await next).cap.imageWidth,1600);
    assert.deepEqual(sizes,[1600,1440,1600]);
  } finally { gate.resolve(); v.dispose(); }
});

await testCase('解析晚于定位授权时按实际像素复用，降采样帧无需等识别完成即分流', async () => {
  for (const scaled of [false,true]) {
    const v=new VisionDaemon({ocrConcurrency:1});
    const scope={binding:Symbol(),signal:new AbortController().signal,window:'42',
      version:v.frameVersion(42),current:()=>true};
    const captured=Promise.withResolvers(), recognized=Promise.withResolvers();
    const sizes=[];
    let ocr=0;
    v.captureWindow=async(_h,{maxDim})=>{
      sizes.push(maxDim);
      await captured.promise;
      const width=scaled?1900:520;
      return {ok:true,width,height:300,imageWidth:Math.min(width,maxDim),imageHeight:300};
    };
    v.ocrWindowFrame=async()=>{ocr++;await recognized.promise;return {ok:true};};
    const parse=signal=>v.captureAndOcr(42,{scope,signal,maxDim:1600,needPng:false,allowUnscaled:true});
    try {
      const a=v.captureAndOcr(42,{scope,maxDim:1440,needPng:false});
      await waitFor(()=>sizes.length===1,'capture started');
      const b=parse(), controller=new AbortController(), cancelled=parse(controller.signal);
      controller.abort();
      assert.equal((await cancelled).code,'FRAME_INVALIDATED');
      captured.resolve();
      await waitFor(()=>ocr===(scaled?2:1),'do not wait on a lower quality OCR');
      const late=parse();
      recognized.resolve();
      const results=await Promise.all([a,b,late]);
      assert.deepEqual(sizes,scaled?[1440,1600]:[1440]);
      assert.equal(ocr,sizes.length);
      assert.deepEqual(results.map(r=>r.cap.imageWidth),scaled?[1440,1600,1600]:[520,520,520]);
    } finally { captured.resolve();recognized.resolve();v.dispose(); }
  }
});

await testCase('同一过期快照仅核对一次，单方取消独立，变化帧回查不共享可变内容', async () => {
  const { readScopedFrame }=await import('../src/ocr-policy.js');
  const v=new VisionDaemon({cacheTtlMs:1000});
  const binding=new AbortController();
  const scope={binding:Symbol(),signal:binding.signal,window:'42',version:v.frameVersion(42),
    current:()=>!binding.signal.aborted};
  const pngBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const cap={ok:true,hwnd:42,method:'wgc',hash:'a'.repeat(16),rect:{x:1,y:1,w:1,h:1},
    width:1,height:1,imageWidth:1,imageHeight:1,pngBase64};
  const seed=()=>{
    assert(v.seedScopedFrame(scope,42,{cap,ocr:{ok:true,lines:[{text:'prior'}]}}));
    v.scopedFrames.get(scope.binding).at-=2000;
  };
  const read=signal=>readScopedFrame(v,scope,42,{maxDim:1440,upscale:2,lang:'auto'},
    {timeoutMs:8000,io:{signal}});
  let captures=0,recognitions=0,requestedDim;
  v.captureWindow=async(h,opts)=>{
    opts.beforeSend(); captures++; requestedDim=opts.maxDim;
    await sleep(5);
    return captures===1 ? {ok:true,unchanged:true,hash:cap.hash} : {...cap,hash:'b'.repeat(16)};
  };
  v.ocrWindowFrame=async()=>{recognitions++;return {ok:true,lines:[{text:'changed'}]};};
  try {
    seed();
    const abort=new AbortController();
    const first=read(abort.signal),second=read();
    abort.abort();
    assert.equal((await first).code,'FRAME_INVALIDATED');
    assert.equal((await second).validated,true);
    assert.equal(captures,1);
    assert.equal(recognitions,0);
    seed();
    const parse=()=>readScopedFrame(v,scope,42,{maxDim:1600,upscale:2,lang:'auto',allowUnscaled:true},
      {timeoutMs:8000});
    const [a,b]=await Promise.all([read(),parse()]);
    assert.equal(requestedDim,1600,'expired mixed reads promote the actual hash probe before capture');
    assert.equal(captures,2);
    assert.equal(recognitions,1);
    a.recheck().ocr.lines[0].text='mutated';
    assert.equal(b.recheck().ocr.lines[0].text,'changed');
    assert(v.seedScopedFrame(scope,42,{...b.recheck(),keepImage:false}));
    assert.equal(v.scopedFrame(scope,42).cap.pngBase64,undefined);
    assert.equal((await read()).ocr.lines[0].text,'changed');
    assert.equal(v.scopedInflight.size,0);
    seed();
    const started=Promise.withResolvers(),resume=Promise.withResolvers();
    v.captureWindow=async(h,opts)=>{
      captures++;
      started.resolve();
      await resume.promise;
      return {ok:true,unchanged:true,hash:cap.hash};
    };
    const early=read();
    await started.promise;
    const late=parse();
    resume.resolve();
    assert((await Promise.all([early,late])).every(r=>r.validated && r.recheck()?.ok));
    assert.equal(captures,3,'a late consumer of a proven unscaled frame shares the hash probe');
    binding.abort();
    assert.equal(b.recheck(),null);
  } finally {v.dispose();}
});

await testCase('未变化的过期像素核对若遇到同授权兼容新快照，回查取得新结果', async () => {
  const { readScopedFrame }=await import('../src/ocr-policy.js');
  const v=new VisionDaemon({cacheTtlMs:1000});
  const scope={binding:Symbol(),signal:new AbortController().signal,window:'42',
    version:v.frameVersion(42),current:()=>true};
  const cap={ok:true,method:'wgc',hash:'a'.repeat(16),width:1,height:1,imageWidth:1,imageHeight:1};
  const ocr=text=>({ok:true,lines:[{text,x:1,y:1,w:1,h:1}]});
  try {
    assert(v.seedScopedFrame(scope,42,{cap,ocr:ocr('old')}));
    v.scopedFrames.get(scope.binding).at-=2000;
    v.captureWindow=async()=>({ok:true,unchanged:true,hash:cap.hash});
    const hit=await readScopedFrame(v,scope,42,{maxDim:1440,upscale:2,lang:'auto'},{timeoutMs:8000});
    assert.equal(hit.ocr.lines[0].text,'old');
    assert(v.seedScopedFrame(scope,42,{cap:{...cap,hash:'b'.repeat(16)},ocr:ocr('new')}));
    assert.equal(hit.recheck()?.ocr.lines[0].text,'new');
    assert.equal(v.scopedInflight.size,0);
  } finally {v.dispose();}
});

await testCase('全程没有未处理的 Promise 拒绝（迟到取消/预热失败均已被吞掉）', async () => {
  await sleep(10);
  assert.equal(unhandledRejections.length, 0, `存在 ${unhandledRejections.length} 个 unhandledRejection: ${unhandledRejections.map(String).join('; ')}`);
});

process.off('unhandledRejection', onUnhandledRejection);

if (failures.length > 0) {
  console.error(`\n❌ ${failures.length} 项失败，${passed} 项通过`);
  for (const { name } of failures) console.error(`   - ${name}`);
  process.exitCode = 1;
} else {
  console.log(`\n全部 ${passed} 项通过 ✅`);
}
