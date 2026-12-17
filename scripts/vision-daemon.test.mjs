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

await testCase('并发 3 个相同参数 captureAndOcr(useCache:false)：一次 wgc.call + 一次 ocr.call，结果一致且独立', async () => {
  const v = new VisionDaemon({ cacheTtlMs: 5000 });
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
  const v = new VisionDaemon({ cacheTtlMs: 5000 });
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
  const v = new VisionDaemon({ cacheTtlMs: 5000 });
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
  const v = new VisionDaemon({ cacheTtlMs: 5000 });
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
  const v = new VisionDaemon({ cacheTtlMs: 5000 });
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
  const v = new VisionDaemon({ cacheTtlMs: 5000 });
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
  const v = new VisionDaemon({ cacheTtlMs: 50 });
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
  const v = new VisionDaemon({ cacheTtlMs: 0 });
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
  const v = new VisionDaemon({ cacheTtlMs: 5000 });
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
  const v = new VisionDaemon({ cacheTtlMs: 5000 });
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
  const v = new VisionDaemon({ cacheTtlMs: 0 });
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
  const v = new VisionDaemon({ cacheTtlMs: 25 });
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
  const v = new VisionDaemon({ cacheTtlMs: 25 });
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
    assert(/[\\/]wgc\.\d+-\d+\.exe$/.test(versioned), `unexpected versioned path: ${versioned}`);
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
  const v = new VisionDaemon();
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
