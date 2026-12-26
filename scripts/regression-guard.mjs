/**
 * Regression suite for confirm-on-risk high-risk guard (`src/guard.js`).
 *
 * Verifies:
 *   1. Risky key combos (including aliases / reversed order) return `confirm`, benign combos return `allow`.
 *   2. Risky app launches (shells & shutdown tools, with/without `.exe`, quotes, or full paths) return `confirm`.
 *   3. Official CUA native request classification (`pressKey`, `sendKeyEvent`, `launchApp`, `typeText`, `paste`).
 *   4. `confirmHighRisk` calls `ctx.get('userQuestions').ask(...)`:
 *      - approves when user selects「允许本次操作」
 *      - throws `USER_DENIED_HIGH_RISK` when user selects「拒绝」or closes the card
 *      - throws `USER_DENIED_HIGH_RISK` when host has no `userQuestions` service
 *      - passes benign requests straight through without prompting.
 *
 * Run: npm run test:guard
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { classifyKeys, classifyLaunch, classifyCuaRequest, confirmHighRisk, clearSessionApprovals, heldModifiersFor, POLICY } from '../src/guard.js';
import { AppNotes } from '../src/notes.js';
import { RecipeLibrary, extractParams, substitute } from '../src/recipes.js';
import { VisionDaemon, LineDaemon, formatOcrRows, textMatchScore } from '../src/vision-daemon.js';
import { enrichSparseState } from '../src/vision-enrich.js';
import { observationScope } from '../src/observation-results.js';
import { CuaWorker, WorkerCommandError, WorkerDeadError } from '../src/worker-client.js';
import { AuditLog } from '../src/audit.js';
import { containsSensitiveText, redactSensitiveText } from '../src/redaction.js';
import { Store } from '../src/state.js';
import { SessionRegistry, MAX_STATES_PER_AGENT, MAX_STATE_AGENTS } from '../src/session-registry.js';
import { createEscWatchdog } from '../src/esc-watchdog.js';

/** In-process child-process stand-in for deterministic LineDaemon lifecycle tests. */
function fakeProcessFactory() {
  const procs = [];
  function spawnImpl(command, args, options) {
    const proc = new EventEmitter();
    proc.command = command;
    proc.args = args;
    proc.options = options;
    proc.killed = false;
    proc.exitCode = null;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new Writable({
      write(chunk, _enc, cb) {
        proc.onWrite?.(chunk.toString());
        cb();
      },
    });
    proc.kill = () => {
      if (proc.exitCode !== null) return true;
      proc.killed = true;
      proc.exitCode = 0;
      setTimeout(() => proc.emit('exit', 0), Math.max(0, proc.exitDelay ?? 0));
      return true;
    };
    setImmediate(() => proc.stdout.write('{"ok":true,"ready":true}\n'));
    procs.push(proc);
    return proc;
  }
  return { procs, spawnImpl };
}

// 1. Key combos
for (const [combo, expectedCat] of [
  ['alt+f4', 'exit'],
  ['F4 + LAlt', 'exit'],
  ['win+l', 'shutdown'],
  ['Meta+L', 'shutdown'],
  ['ctrl+alt+delete', 'shutdown'],
  ['Control+RAlt+Del', 'shutdown'],
  ['shift+delete', 'delete'],
  ['RShift+ForwardDelete', 'delete'],
]) {
  const r = classifyKeys(combo);
  assert.equal(r.verdict, 'confirm', `expected confirm for "${combo}"`);
  assert.equal(r.category, expectedCat, `wrong category for "${combo}"`);
}
for (const benign of ['', 'ctrl+c', 'ctrl+v', 'ctrl+s', 'alt+tab', 'enter', 'shift+a']) {
  assert.equal(classifyKeys(benign).verdict, 'allow', `benign combo "${benign}" should be allowed`);
}
console.log('✅ 1. 高危快捷键（含别名/乱序）命中 confirm，常规快捷键放行');

// 2. App launches
for (const [app, expectedCat] of [
  ['cmd', 'shell'],
  ['cmd.exe', 'shell'],
  ['"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"', 'shell'],
  ['pwsh', 'shell'],
  ['wt.exe', 'shell'],
  ['taskmgr', 'shell'],
  ['shutdown', 'shutdown'],
  ['C:\\Windows\\System32\\taskkill.exe', 'shutdown'],
  ['Windows PowerShell', 'shell'],
  ['Command Prompt', 'shell'],
  ['regedit.exe', 'shell'],
]) {
  const r = classifyLaunch(app);
  assert.equal(r.verdict, 'confirm', `expected confirm for launch "${app}"`);
  assert.equal(r.category, expectedCat, `wrong category for launch "${app}"`);
}
for (const benign of ['notepad.exe', 'calc', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'WeChat.exe']) {
  assert.equal(classifyLaunch(benign).verdict, 'allow', `benign launch "${benign}" should be allowed`);
}
console.log('✅ 2. 高危启动（Shell/关机程序，含路径/引号/无后缀）命中 confirm，常规应用放行');

// 3. Official CUA native request classifier
assert.equal(classifyCuaRequest({ method: 'pressKey', params: { modifiers: ['Alt'], key: 'F4' } }).category, 'exit');
assert.equal(classifyCuaRequest({ method: 'pressKey', params: { key: 'Delete' } }, { heldModifiers: ['shift'] }).category, 'delete');
assert.equal(classifyCuaRequest({ method: 'launchApp', params: { appHandle: 'opaque-handle' } }, {
  application: { name: 'Windows PowerShell', executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
}).category, 'shell');
assert.equal(classifyCuaRequest({ method: 'launchApp', params: { appHandle: 'opaque-handle' } }, {
  application: { name: 'Windows PowerShell' },
}).category, 'shell');
assert.equal(classifyCuaRequest({ method: 'launchApp', params: { appHandle: 'opaque-handle' } }, {
  application: { name: 'Notepad', executablePath: 'C:\\Windows\\System32\\notepad.exe' },
}).verdict, 'allow');
assert.equal(classifyCuaRequest({ method: 'typeText', params: { text: 'rm -rf /tmp/foo' } }).category, 'command');
assert.equal(classifyCuaRequest({ method: 'paste', params: { text: 'shutdown /s /t 0' } }).category, 'command');
assert.equal(classifyCuaRequest({ method: 'typeText', params: { text: 'hello world' } }).verdict, 'allow');
assert.equal(classifyCuaRequest({ method: 'click', params: { x: 100, y: 200 } }).verdict, 'allow');
console.log('✅ 3. 官方 CUA 原生请求分类准确（pressKey/launchApp/typeText/paste）');

// 4. confirmHighRisk interactive flow
{
  let askCount = 0;
  const benignCtx = { get: () => ({ ask: async () => { askCount += 1; return {}; } }) };
  assert.equal(await confirmHighRisk(benignCtx, { method: 'click', params: { x: 10, y: 20 } }), true);
  assert.equal(askCount, 0, 'benign request must never open a confirmation card');
}
{
  let lastPayload = null;
  const approveCtx = {
    get(name) {
      if (name !== 'userQuestions') return undefined;
      return {
        async ask(payload) {
          lastPayload = payload;
          return { answers: [{ selected: ['允许本次操作'] }] };
        },
      };
    },
  };
  const ok = await confirmHighRisk(approveCtx, { method: 'pressKey', params: { modifiers: ['Alt'], key: 'F4' } });
  assert.equal(ok, true);
  assert.equal(lastPayload?.questions?.[0]?.header, '高危操作确认');
  assert.equal(lastPayload?.questions?.[0]?.intent?.kind, 'approval');
}
{
  const rejectCtx = {
    get: (name) => (name === 'userQuestions' ? { ask: async () => ({ answers: [{ selected: ['拒绝'] }] }) } : undefined),
  };
  await assert.rejects(
    confirmHighRisk(rejectCtx, { method: 'launchApp', params: { id: 'cmd.exe' } }),
    (err) => err.code === 'USER_DENIED_HIGH_RISK',
  );
}
{
  const noServiceCtx = { get: () => undefined };
  await assert.rejects(
    confirmHighRisk(noServiceCtx, { method: 'pressKey', params: { modifiers: ['Win'], key: 'l' } }),
    (err) => err.code === 'USER_DENIED_HIGH_RISK',
  );
}
{
  const customCtx = {
    get: (name) => (name === 'userQuestions'
      ? { ask: async () => ({ answers: [{ selected: [], custom: '改成移到回收站，别永久删除' }] }) }
      : undefined),
  };
  await assert.rejects(
    confirmHighRisk(customCtx, { method: 'pressKey', params: { modifiers: ['Shift'], key: 'Delete' } }),
    (err) => err.code === 'USER_DENIED_HIGH_RISK'
      && err.customNote === '改成移到回收站，别永久删除'
      && err.message.includes('改成移到回收站，别永久删除'),
  );
}
assert.equal(POLICY.mode, 'confirm-on-risk');
assert.equal(POLICY.approvable, true);
console.log('✅ 4. confirmHighRisk：允许放行、拒绝拦停、无服务拦停、且自定义答案原文完整透传给模型');

// 5. readOnly observation mode & Esc halt latch enforcement
{
  const dummyCtx = { get: () => undefined };
  // readOnly blocks mutating ops, allows observe ops
  await assert.rejects(
    confirmHighRisk(dummyCtx, { method: 'click', params: { x: 10, y: 20 } }, { readOnly: true }),
    (err) => err.code === 'READ_ONLY_MODE',
  );
  assert.equal(await confirmHighRisk(dummyCtx, { method: 'screenshot', params: {} }, { readOnly: true }), true);
  assert.equal(await confirmHighRisk(dummyCtx, { method: 'getState', params: {} }, { readOnly: true }), true);

  // Esc halt latch blocks mutating ops while active, allows observe ops, and expires cleanly
  const activeLatch = Date.now() + 2000;
  await assert.rejects(
    confirmHighRisk(dummyCtx, { method: 'typeText', params: { text: 'hello' } }, { haltUntil: activeLatch }),
    (err) => err.code === 'HALTED_BY_USER',
  );
  assert.equal(await confirmHighRisk(dummyCtx, { method: 'listWindows', params: {} }, { haltUntil: activeLatch }), true);
  assert.equal(await confirmHighRisk(dummyCtx, { method: 'click', params: { x: 1, y: 1 } }, { haltUntil: Date.now() - 10 }), true);
  console.log('✅ 5. 只读模式（READ_ONLY_MODE）与 Esc 急停闩锁（HALTED_BY_USER）均在分发咽喉点生效，观察命令不受阻');
}

// 6. Per-session category approval ("本会话允许此类操作")
{
  clearSessionApprovals();
  let askCount = 0;
  const sessionCtx = {
    get: (name) => (name === 'userQuestions'
      ? {
        ask: async (payload) => {
          askCount += 1;
          const labels = payload.questions[0].options.map((o) => o.label);
          assert(labels.includes('本会话允许此类操作'), 'missing session category approval option');
          return { answers: [{ selected: ['本会话允许此类操作'] }] };
        },
      }
      : undefined),
  };
  const agentA = { id: 'sess-A' };
  const agentB = { id: 'sess-B' };
  // First shell launch in sess-A prompts once
  assert.equal(await confirmHighRisk(sessionCtx, { method: 'launchApp', params: { id: 'powershell.exe' } }, { agent: agentA }), true);
  assert.equal(askCount, 1);
  // Second shell launch in sess-A skips prompt (remembered for this session + category)
  assert.equal(await confirmHighRisk(sessionCtx, { method: 'launchApp', params: { id: 'cmd.exe' } }, { agent: agentA }), true);
  assert.equal(askCount, 1, 'same category in same session should not prompt twice');
  // Different category (exit) in sess-A still prompts
  assert.equal(await confirmHighRisk(sessionCtx, { method: 'pressKey', params: { modifiers: ['Alt'], key: 'F4' } }, { agent: agentA }), true);
  assert.equal(askCount, 2, 'different category must still prompt');
  // Same category (shell) in a DIFFERENT session (sess-B) must still prompt
  assert.equal(await confirmHighRisk(sessionCtx, { method: 'launchApp', params: { id: 'cmd.exe' } }, { agent: agentB }), true);
  assert.equal(askCount, 3, 'different session must not inherit approval');
  // Clearing sess-A revokes remembered approvals
  clearSessionApprovals(agentA, sessionCtx);
  assert.equal(await confirmHighRisk(sessionCtx, { method: 'launchApp', params: { id: 'cmd.exe' } }, { agent: agentA }), true);
  assert.equal(askCount, 4, 'cleared session must prompt again');
  clearSessionApprovals();
  console.log('✅ 6. 本会话同类高危记忆：同会话同类免重复弹窗、跨类别/跨会话严格隔离、会话销毁即清空');
}

// 7. Real launch identity, getApp outer observation, halt, and custom keywords/apps isolation
{
  clearSessionApprovals();
  assert.equal(classifyCuaRequest({ method: 'getApp', params: { id: 'powershell.exe' } }).verdict, 'allow');
  assert.equal(classifyCuaRequest({ method: 'getApp', params: { id: 'cmd.exe' } }).verdict, 'allow');

  const dummyCtx = { get: () => undefined };
  await assert.rejects(
    confirmHighRisk(dummyCtx, { method: 'click', params: { x: 1, y: 1 } }, { haltUntil: Date.now() + 5000 }),
    (err) => err.code === 'HALTED_BY_USER',
  );
  assert.equal(await confirmHighRisk(dummyCtx, { method: 'getApp', params: { id: 'cmd.exe' } }, { haltUntil: Date.now() + 5000 }), true);
  await assert.rejects(
    confirmHighRisk(dummyCtx, { method: 'launchApp', params: { appHandle: 'opaque-handle' } }, {
      haltUntil: Date.now() + 5000,
      application: { executablePath: 'C:\\Windows\\System32\\cmd.exe' },
    }),
    (err) => err.code === 'HALTED_BY_USER',
  );
  await assert.rejects(
    confirmHighRisk(dummyCtx, { method: 'launchApp', params: { appHandle: 'opaque-handle' } }, {
      readOnly: true,
      application: { executablePath: 'C:\\Windows\\System32\\cmd.exe' },
    }),
    (err) => err.code === 'READ_ONLY_MODE',
  );

  let customPrompts = 0;
  const customCtx = {
    get: (name) => (name === 'userQuestions'
      ? { ask: async () => { customPrompts += 1; return { answers: [{ selected: ['本会话允许此类操作'] }] }; } }
      : undefined),
  };
  const agentCustom = { id: 'sess-custom' };
  const rules = { customKeywords: ['转账'], customApps: ['alipay', 'wechat'], targetApp: 'WeChat' };
  assert.equal(await confirmHighRisk(customCtx, { method: 'typeText', params: { text: '请确认转账 100 元' } }, { agent: agentCustom, ...rules }), true);
  assert.equal(customPrompts, 1);
  // Repeating same custom keyword in same session reuses grant
  assert.equal(await confirmHighRisk(customCtx, { method: 'typeText', params: { text: '转账完成' } }, { agent: agentCustom, ...rules }), true);
  assert.equal(customPrompts, 1);
  // The first card disclosed both matching rules, so benign text can reuse the app's session grant.
  assert.equal(await confirmHighRisk(customCtx, { method: 'click', params: { x: 10, y: 10 } }, { agent: agentCustom, ...rules }), true);
  assert.equal(customPrompts, 1);
  // Different sensitive app "Alipay" must still prompt (isolated grantKey)
  assert.equal(await confirmHighRisk(customCtx, { method: 'click', params: { x: 10, y: 10 } }, { agent: agentCustom, customKeywords: ['转账'], customApps: ['alipay', 'wechat'], targetApp: 'Alipay' }), true);
  assert.equal(customPrompts, 2);
  clearSessionApprovals();
  console.log('✅ 7. getApp 不误拦、haltUntil 短闩锁拦截、自定义敏感词与敏感应用（按条目隔离授权）');
}

// 7b. Held modifiers are tracked across sendKeyEvent/pressKey; authoritative application wins
{
  clearSessionApprovals();
  let prompts = 0;
  const ctx = {
    get: (name) => (name === 'userQuestions'
      ? { ask: async () => { prompts += 1; return { answers: [{ selected: ['允许本次操作'] }] }; } }
      : undefined),
  };
  const agent = { id: 'sess-held' };
  assert.equal(await confirmHighRisk(ctx, { method: 'sendKeyEvent', params: { key: 'Shift', direction: 'down' } }, { agent }), true);
  assert.equal(prompts, 0);
  assert.deepEqual(heldModifiersFor(agent, ctx), ['shift']);
  assert.equal(await confirmHighRisk(ctx, { method: 'pressKey', params: { key: 'Delete' } }, { agent }), true);
  assert.equal(prompts, 1, 'held Shift + plain pressKey Delete must prompt');
  assert.equal(await confirmHighRisk(ctx, { method: 'sendKeyEvent', params: { key: 'Shift', direction: 'up' } }, { agent }), true);
  assert.deepEqual(heldModifiersFor(agent, ctx), []);
  // Releasing a key is not itself a delete shortcut.
  assert.equal(await confirmHighRisk(ctx, { method: 'pressKey', params: { key: 'Delete' } }, { agent }), true);
  assert.equal(prompts, 1, 'released Shift must not affect later Delete');

  clearSessionApprovals();
  let appPrompts = 0;
  const appCtx = {
    get: (name) => (name === 'userQuestions'
      ? { ask: async () => { appPrompts += 1; return { answers: [{ selected: ['拒绝'] }] }; } }
      : undefined),
  };
  const appAgent = { id: 'sess-authoritative-app' };
  // A stale global target must not override the request-local resolved application.
  assert.equal(await confirmHighRisk(appCtx, { method: 'click', params: { x: 1, y: 1 } }, {
    agent: appAgent, customApps: ['wechat'], targetApp: 'WeChat', application: { name: 'Notepad' },
  }), true);
  assert.equal(appPrompts, 0);
  await assert.rejects(
    confirmHighRisk(appCtx, { method: 'click', params: { x: 1, y: 1 } }, {
      agent: appAgent, customApps: ['alipay'], targetApp: 'WeChat', application: { name: 'Alipay' },
    }),
    (err) => err.code === 'USER_DENIED_HIGH_RISK',
  );
  assert.equal(appPrompts, 1);
  clearSessionApprovals();
  console.log('✅ 7b. 按住修饰键跨请求识别、释放后恢复；自定义敏感应用以请求级真实身份为准');
}

// 8. VisionDaemon cache hit/invalidation, LineDaemon idle auto-reap, and formatOcrRows region filtering
{
  const vision = new VisionDaemon({ cacheTtlMs: 2000 });
  let capCount = 0;
  let ocrCount = 0;
  vision.captureWindow = async (hwnd) => {
    capCount += 1;
    return { ok: true, method: 'wgc', hwnd, width: 1000, height: 500, imageWidth: 1000, imageHeight: 500, pngBase64: 'AAA', ms: 12 };
  };
  vision.ocrBase64 = async () => {
    ocrCount += 1;
    return {
      ok: true,
      lang: 'auto',
      lines: [
        { text: '确定', x: 100, y: 100, w: 40, h: 20, cx: 120, cy: 110 },
        { text: '取消', x: 800, y: 400, w: 40, h: 20, cx: 820, cy: 410 },
      ],
      ms: 8,
    };
  };
  const r1 = await vision.captureAndOcr(42, { useCache: true });
  const r2 = await vision.captureAndOcr(42, { useCache: true });
  assert.equal(r1.cached, false);
  assert.equal(r1.ageMs, 0);
  assert.equal(r2.cached, true);
  assert.equal(typeof r2.ageMs, 'number');
  assert(r2.ageMs >= 0 && r2.ageMs <= 2000, `cache hit ageMs should be within TTL, got ${r2.ageMs}`);
  assert.equal(capCount, 1);
  assert.equal(ocrCount, 1);
  vision.invalidateCache(42);
  const r3 = await vision.captureAndOcr(42, { useCache: true });
  assert.equal(r3.cached, false);
  assert.equal(capCount, 2);

  const pxFiltered = formatOcrRows(r1.ocr.lines, r1.cap, { region: { x: 0, y: 0, w: 300, h: 250, relative: false } });
  assert.equal(pxFiltered.matchedCount, 1);
  assert(pxFiltered.rows[0].includes('确定'));
  const relFiltered = formatOcrRows(r1.ocr.lines, r1.cap, { region: { x: 700, y: 700, w: 250, h: 250, relative: true } });
  assert.equal(relFiltered.matchedCount, 1);
  assert(relFiltered.rows[0].includes('取消'));

  // --- single-flight: same-parameter concurrent calls share one capture + OCR ---
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const okCap = (hwnd, maxDim) => ({
    ok: true, method: 'wgc', hwnd, width: 1000, height: 500, imageWidth: 1000, imageHeight: 500,
    pngBase64: `PNG-${hwnd}-${maxDim}`, ms: 12,
  });
  capCount = 0;
  ocrCount = 0;
  let captureGate = 25;
  let ocrGate = 15;
  vision.captureWindow = async (hwnd, { maxDim } = {}) => {
    capCount += 1;
    if (captureGate > 0) await sleep(captureGate);
    return okCap(hwnd, maxDim);
  };
  vision.ocrBase64 = async (b64) => {
    ocrCount += 1;
    if (ocrGate > 0) await sleep(ocrGate);
    return {
      ok: true,
      lang: 'auto',
      lines: [{ text: String(b64), x: 10, y: 20, w: 100, h: 30, cx: 60, cy: 35 }],
      ms: 7,
    };
  };
  const [s1, s2, s3] = await Promise.all([
    vision.captureAndOcr(77, { maxDim: 800, lang: ' auto ', upscale: 3 }),
    vision.captureAndOcr('77', { maxDim: 800, lang: 'auto', upscale: 3, useCache: false }),
    vision.captureAndOcr(77, { maxDim: 800, lang: 'auto', upscale: 3, useCache: true }),
  ]);
  assert.equal(capCount, 1, 'same-parameter concurrent calls must capture only once');
  assert.equal(ocrCount, 1, 'same-parameter concurrent calls must OCR only once');
  assert.equal(s1.ok && s2.ok && s3.ok, true);
  assert.equal(s1.cached, false);
  assert.equal(s1.ageMs, 0);
  assert.deepEqual(s1, s2);
  assert.deepEqual(s2, s3);
  // Each caller receives its own clone; mutating one must not leak to siblings or the cache.
  s1.cap.pngBase64 = 'MUTATED';
  s1.ocr.lines[0].text = 'MUTATED';
  assert.notEqual(s2.cap.pngBase64, 'MUTATED');
  assert.notEqual(s2.ocr.lines[0].text, 'MUTATED');
  const seeded = await vision.captureAndOcr(77, { maxDim: 800, lang: 'auto', upscale: 3, useCache: true });
  assert.equal(seeded.cached, true);
  assert.equal(seeded.cap.pngBase64, 'PNG-77-800');

  // Different hwnd/maxDim/lang/upscale must each run their own capture + OCR.
  const variants = [
    [78, { maxDim: 800, lang: 'auto', upscale: 2 }],
    [79, { maxDim: 800, lang: 'auto', upscale: 2 }],
    [78, { maxDim: 900, lang: 'auto', upscale: 2 }],
    [78, { maxDim: 800, lang: 'zh-Hans', upscale: 2 }],
    [78, { maxDim: 800, lang: 'auto', upscale: 3 }],
  ];
  capCount = 0;
  ocrCount = 0;
  const variantResults = await Promise.all(variants.map(([h, opts]) => vision.captureAndOcr(h, opts)));
  assert(variantResults.every((r) => r.ok && r.cached === false && r.ageMs === 0));
  assert.equal(capCount, 5, 'different hwnd/maxDim/lang/upscale must not share a flight');
  assert.equal(ocrCount, 5);

  // A shared failure (returned error) settles every caller and is evicted so the next call reruns.
  let failCapture = true;
  capCount = 0;
  ocrCount = 0;
  vision.captureWindow = async (hwnd, { maxDim } = {}) => {
    capCount += 1;
    await sleep(20);
    if (failCapture) return { ok: false, error: 'synthetic capture failure' };
    return okCap(hwnd, maxDim);
  };
  vision.ocrBase64 = async (b64) => {
    ocrCount += 1;
    return {
      ok: true,
      lang: 'auto',
      lines: [{ text: String(b64), x: 10, y: 20, w: 100, h: 30, cx: 60, cy: 35 }],
      ms: 5,
    };
  };
  const [f1, f2] = await Promise.all([
    vision.captureAndOcr(80, { maxDim: 800, useCache: true }),
    vision.captureAndOcr(80, { maxDim: 800, useCache: true }),
  ]);
  assert.equal(f1.ok, false);
  assert.equal(f2.ok, false);
  assert.equal(f1.stage, 'capture');
  assert.equal(f1.error, 'synthetic capture failure');
  assert.equal(capCount, 1);
  assert.equal(ocrCount, 0);
  failCapture = false;
  const retried = await vision.captureAndOcr(80, { maxDim: 800, useCache: true });
  assert.equal(retried.ok, true);
  assert.equal(retried.cached, false);
  assert.equal(capCount, 2, 'failed flight must be evicted so the next call executes again');
  assert.equal(ocrCount, 1);

  // A thrown failure is shared too, and must not wedge the in-flight table.
  let throwCapture = true;
  capCount = 0;
  ocrCount = 0;
  vision.captureWindow = async (hwnd, { maxDim } = {}) => {
    capCount += 1;
    await sleep(15);
    if (throwCapture) throw new Error('synthetic thrown capture failure');
    return okCap(hwnd, maxDim);
  };
  const thrown = await Promise.allSettled([
    vision.captureAndOcr(81, { maxDim: 800, useCache: true }),
    vision.captureAndOcr(81, { maxDim: 800, useCache: true }),
  ]);
  assert.deepEqual(thrown.map((r) => r.status), ['rejected', 'rejected']);
  assert.match(String(thrown[0].reason?.message), /synthetic thrown capture failure/);
  assert.equal(capCount, 1);
  throwCapture = false;
  const afterThrow = await vision.captureAndOcr(81, { maxDim: 800, useCache: true });
  assert.equal(afterThrow.ok, true);
  assert.equal(capCount, 2);
  assert.equal(ocrCount, 1);

  // Cache hit ageMs + reuse within TTL (including concurrent hits that bypass single-flight).
  const cacheVision = new VisionDaemon({ cacheTtlMs: 600 });
  let cacheCaps = 0;
  let cacheOcrs = 0;
  cacheVision.captureWindow = async (hwnd, { maxDim } = {}) => {
    cacheCaps += 1;
    return okCap(hwnd, maxDim);
  };
  cacheVision.ocrBase64 = async (b64) => {
    cacheOcrs += 1;
    return {
      ok: true,
      lang: 'auto',
      lines: [{ text: String(b64), x: 10, y: 20, w: 100, h: 30, cx: 60, cy: 35 }],
      ms: 6,
    };
  };
  const c1 = await cacheVision.captureAndOcr(90, { maxDim: 640, useCache: true });
  assert.equal(c1.cached, false);
  assert.equal(c1.ageMs, 0);
  await sleep(30);
  const [c2a, c2b] = await Promise.all([
    cacheVision.captureAndOcr(90, { maxDim: 640, useCache: true }),
    cacheVision.captureAndOcr(90, { maxDim: 640, useCache: true }),
  ]);
  assert.equal(c2a.cached, true);
  assert.equal(c2b.cached, true);
  assert(c2a.ageMs >= 15 && c2a.ageMs <= 600, `expected cache hit ageMs in [15,600], got ${c2a.ageMs}`);
  assert(c2b.ageMs >= c2a.ageMs);
  assert.equal(cacheCaps, 1, 'cache hits must not re-capture');
  assert.equal(cacheOcrs, 1, 'cache hits must not re-OCR');
  await sleep(40);
  const c3 = await cacheVision.captureAndOcr(90, { maxDim: 640, useCache: true });
  assert.equal(c3.cached, true, 'cache entry must stay reusable within TTL after a hit');
  assert(c3.ageMs >= c2a.ageMs);
  assert.equal(cacheCaps, 1);
  assert.equal(cacheOcrs, 1);
  // Cross-resolution cache reuse: smaller maxDim reuses >= cached frame; larger misses safely.
  const cSub = await cacheVision.captureAndOcr(90, { maxDim: 480, useCache: true });
  assert.equal(cSub.cached, true, 'smaller maxDim must reuse >= cached capture within TTL');
  assert.equal(cacheCaps, 1);
  const cSuper = await cacheVision.captureAndOcr(90, { maxDim: 800, useCache: true });
  assert.equal(cSuper.cached, false, 'larger maxDim must not reuse smaller cached capture');
  assert.equal(cacheCaps, 2);
  await sleep(650);
  const c4 = await cacheVision.captureAndOcr(90, { maxDim: 640, useCache: true });
  assert.equal(c4.cached, false, 'cache entry must expire after TTL');
  assert.equal(c4.ageMs, 0);
  assert.equal(cacheCaps, 3);
  assert.equal(cacheOcrs, 3);
  cacheVision.dispose();

  // Exact match must rank ahead of substring match even when includeScore is false.
  const sortedRows = formatOcrRows(
    [
      { text: '确认提交订单', x: 10, y: 10, w: 80, h: 20, cx: 50, cy: 20 },
      { text: '提交', x: 10, y: 50, w: 40, h: 20, cx: 30, cy: 60 },
    ],
    { width: 1000, height: 500, imageWidth: 1000, imageHeight: 500 },
    { query: '提交', includeScore: false },
  );
  assert(sortedRows.rows[0].includes('"提交"'), `expected exact match ranked first: ${sortedRows.rows[0]}`);

  // dispose() settles pending flights and empties the in-flight table.
  const disposeVision = new VisionDaemon({ cacheTtlMs: 600 });
  let disposeCaps = 0;
  disposeVision.captureWindow = () => {
    disposeCaps += 1;
    return new Promise(() => { });
  };
  const dp1 = disposeVision.captureAndOcr(91, { maxDim: 640 });
  const dp2 = disposeVision.captureAndOcr(91, { maxDim: 640 });
  await sleep(5);
  assert.equal(disposeCaps, 1);
  disposeVision.dispose();
  const disposed = await Promise.allSettled([dp1, dp2]);
  assert.deepEqual(disposed.map((r) => r.status), ['rejected', 'rejected']);
  assert.equal(disposed[0].reason?.code, 'VISION_DAEMON_DISPOSED');
  assert.equal(disposeVision.inflight.size, 0, 'dispose must clear the in-flight table');

  // LineDaemon idle auto-reap with a deterministic in-process child.
  const idleFake = fakeProcessFactory();
  const ld = new LineDaemon(process.execPath, [], 'node-stub', (p) => JSON.stringify(p), {
    idleTimeoutMs: 180,
    spawnImpl: idleFake.spawnImpl,
  });
  const idleCall = ld.call({ ping: 1 }, 2000);
  idleFake.procs[0].onWrite = () => setImmediate(() => idleFake.procs[0].stdout.write('{"ok":true}\n'));
  const callRes = await idleCall;
  assert.equal(callRes.ok, true);
  assert.deepEqual(
    idleFake.procs[0].options,
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    'LineDaemon spawn options must stay unchanged (piped stdio + windowsHide)',
  );
  assert.equal(ld.running, true);
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(ld.running, false, 'LineDaemon should auto-reap after idleTimeoutMs');
  ld.stop();

  // A timed-out generation must not be able to reject the replacement queue when its delayed
  // exit event arrives. Old and new child share no response/data state.
  const raceFake = fakeProcessFactory();
  const raceLd = new LineDaemon(process.execPath, [], 'race-stub', (p) => JSON.stringify(p), {
    idleTimeoutMs: 0,
    spawnImpl: raceFake.spawnImpl,
  });
  // LineDaemon intentionally unrefs its request timers so they cannot keep a plugin alive.
  // Hold the test process open while the delayed timeout/exit events are scheduled.
  const keepAlive = setInterval(() => {}, 50);
  const firstRaceCall = raceLd.call({ gen: 1 }, 30);
  raceFake.procs[0].exitDelay = 20;
  await assert.rejects(firstRaceCall, /timeout after 30ms/);
  const raceCall = raceLd.call({ gen: 2 }, 700);
  raceFake.procs[1].onWrite = () => setTimeout(
    () => raceFake.procs[1].stdout.write('{"ok":true,"gen":2}\n'),
    100,
  );
  const raceResult = await raceCall;
  assert.deepEqual(raceResult, { ok: true, gen: 2 });
  assert.equal(raceFake.procs.length, 2);
  raceLd.stop();
  clearInterval(keepAlive);

  // Dead stdin while child has not yet exited must reject immediately with LINE_STOPPED instead of hanging until timeout.
  const stopFake = fakeProcessFactory();
  const stopLd = new LineDaemon(process.execPath, [], 'stop-stub', (p) => JSON.stringify(p), {
    idleTimeoutMs: 0,
    spawnImpl: stopFake.spawnImpl,
  });
  await stopLd.start();
  stopFake.procs[0].stdin.destroy();
  await assert.rejects(stopLd.call({ ping: 1 }, 5000), (err) => err?.code === 'LINE_STOPPED');
  // A rejected LINE_STOPPED call must retire the dead generation so the NEXT call respawns and
  // succeeds; previously `running` stayed true forever and every later call failed the same way.
  assert.equal(stopFake.procs.length, 1, 'LINE_STOPPED must not spawn during the failing call');
  const retryCall = stopLd.call({ ping: 2 }, 2000);
  const retryProc = stopFake.procs[1];
  assert(retryProc, 'the call after LINE_STOPPED must respawn the helper');
  retryProc.onWrite = () => setImmediate(() => retryProc.stdout.write('{"ok":true,"recovered":true}\n'));
  const recovered = await retryCall;
  assert.deepEqual(recovered, { ok: true, recovered: true });
  assert.equal(stopFake.procs.length, 2);
  stopLd.stop();
  vision.dispose();
  console.log('✅ 8. VisionDaemon 帧缓存命中/年龄/失效、同参并发合并（single-flight）与失败/dispose 清理、formatOcrRows 区域裁剪（像素/相对）、LineDaemon 空闲回收与超时代际隔离');
}

// 9. AppNotes & RecipeLibrary activeApp priority, missingParams & useCount, parseRegionSpec
{
  const tmpDir = mkdtempSync(join(tmpdir(), 'yuping-reg-'));
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'dsh-stub://tools') {
        return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const notes = new AppNotes(tmpDir);
    notes.save('WeChat', 'Ctrl+F 搜索联系人');
    for (let i = 1; i <= 7; i += 1) {
      notes.save(`App${i}`, `Note ${i}`);
    }
    const noteSummary = notes.promptSummary(3, { activeApp: 'WeChat' });
    assert(noteSummary.startsWith('- WeChat:'), `expected WeChat note prioritized first, got:\n${noteSummary}`);

    const recipes = new RecipeLibrary(tmpDir);
    recipes.save({ name: 'SendMsg', app: 'WeChat', description: '发消息', code: 'send({{target}}, {{msg}})' });
    for (let i = 1; i <= 9; i += 1) {
      recipes.save({ name: `Rec${i}`, app: `App${i}`, code: 'noop()' });
    }
    const recSummary = recipes.promptSummary(3, { activeApp: 'WeChat' });
    assert(recSummary.includes('"SendMsg"'), `expected SendMsg recipe prioritized first, got:\n${recSummary}`);

    const partial = recipes.get('SendMsg', { target: '张三' }, { trackUsage: true });
    assert.equal(partial.ok, true);
    assert.deepEqual(partial.missingParams, ['msg']);
    assert.equal(partial.recipe.useCount, 1);
    assert(partial.recipe.lastUsedAt > 0);
    assert.equal(recipes.get('SendMsg', []).ok, false, 'array params must be rejected');
    assert.deepEqual(extractParams('{{a}} {{b|json}} {{c|str}}'), ['a', 'b', 'c']);
    assert.equal(substitute('x="{{s|str}}"', { s: 'a"b\nc' }), 'x="a\\"b\\nc"');
    assert.equal(substitute('x={{n|json}}', { n: 3 }), 'x=3');
    const historyV2 = recipes.save({
      name: 'SendMsg',
      app: 'WeChat',
      description: '发消息',
      code: 'send({{target|json}}, "{{msg|str}}")',
    });
    assert.equal(historyV2.recipe.version, 2);
    assert.equal(historyV2.recipe.history.length, 1);
    const escaped = recipes.get('SendMsg', { target: '张三', msg: 'a"b' });
    assert.equal(escaped.ok, true);
    assert(escaped.renderedCode.includes('"a\\"b"'), 'str placeholder must escape quotes');
    assert.deepEqual(escaped.missingParams, [], 'braces inside a value must not count as missing params');
    const braceRecipe = recipes.save({ name: 'Brace', code: 'use("{{text|str}}")' });
    assert.equal(braceRecipe.ok, true);
    assert.deepEqual(recipes.get('Brace', { text: '{{x}}' }).missingParams, []);
    const rolled = recipes.rollback('SendMsg');
    assert.equal(rolled.ok, true);
    assert.equal(rolled.recipe.code, 'send({{target}}, {{msg}})');
    assert.equal(notes.save('Bank', '密码：Abc12345').ok, false, 'sensitive note must be rejected');
    assert(containsSensitiveText('password: secret123'));
    assert(redactSensitiveText('password: secret123').includes('[REDACTED]'));

    const audit = new AuditLog(tmpDir);
    const auditEntry = audit.record({
      agentId: 'sess-audit',
      method: 'typeText',
      params: { text: 'password: secret123', windowId: '42' },
      application: { name: 'Notepad', executablePath: 'C:\\Windows\\notepad.exe' },
      windowId: '42',
      decision: 'allowed',
    });
    assert.equal(auditEntry.params.textLength, 19);
    assert.equal(auditEntry.params.windowId, '42');
    assert.equal(JSON.stringify(auditEntry).includes('secret123'), false, 'audit must not persist typed text');
    assert.equal(new AuditLog(tmpDir).tail(1)[0].method, 'typeText');
    assert.equal(textMatchScore('确定', '确 定') > 0.8, true);

    const { parseRegionSpec, pruneCaptures, registerYupingTools } = await import(`./tool-catalog-fixture.mjs?t=${Date.now()}`);
    assert.deepEqual(parseRegionSpec('10,20,300,400'), { x: 10, y: 20, w: 300, h: 400, relative: false });
    assert.deepEqual(parseRegionSpec('rel:100,200,500,300'), { x: 100, y: 200, w: 500, h: 300, relative: true });
    assert(parseRegionSpec('bad')?.error);

    const captures = join(tmpDir, 'captures');
    await import('node:fs').then(({ mkdirSync }) => mkdirSync(captures, { recursive: true }));
    for (let i = 0; i < 30; i += 1) {
      const file = join(captures, `window-1-${i}-som.png`);
      writeFileSync(file, 'x');
      const stamp = new Date(Date.now() - (30 - i) * 1000);
      utimesSync(file, stamp, stamp);
    }
    writeFileSync(join(captures, 'keep.txt'), 'keep');
    assert.equal(pruneCaptures(captures, 24), 6);
    const remaining = (await import('node:fs')).readdirSync(captures);
    assert.equal(remaining.filter((name) => name.endsWith('-som.png')).length, 24);
    assert(remaining.includes('keep.txt'), 'unrelated file must not be pruned');

    // Extra OCR tools must not touch WGC until cuaAccess accepts this Agent/handle/window.
    let captured = 0;
    const defs = {};
    const mockCtx = {
      get: (name) => (name === 'cuaAccess'
        ? {
          authorizeWindowRead: async (sid, handle, windowId) => (
            sid === 'sess-auth' && handle === 'approved-handle' && windowId === '42'
              ? { id: 'a'.repeat(64), name: 'Notepad', executablePath: 'C:/Synthetic/notepad.exe' }
              : undefined
          ),
        }
        : undefined),
      tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
      systemPrompt: { section: () => () => {} },
    };
    const access = mockCtx.get('cuaAccess');
    const grant = new AbortController();
    const binding = Symbol('window-42');
    const canRead = access.authorizeWindowRead;
    mockCtx.get = name => name === 'cuaAccess' ? access : undefined;
    const disposeMockTools = registerYupingTools(mockCtx, {
      vision: {
        frameVersion: () => '0:0',
        captureAndOcr: async () => { captured += 1; return { ok: false, stage: 'capture', error: 'must not capture' }; },
        captureWindow: async () => { captured += 1; return { ok: false, error: 'must not capture' }; },
      },
      store: { step: () => {} },
      activity: { observe: () => {} },
      notes: null,
      recipes: null,
      dataDir: join(tmpDir, 'tools'),
    });
    const execution = { agent: { id: 'sess-auth' } };
    assert((await defs.computer_parse.execute({ windowId: '42' }, execution)).includes('appHandle'));
    assert.equal(captured, 0, 'missing appHandle must not reach WGC');
    assert((await defs.computer_parse.execute({ appHandle: 'wrong-handle', windowId: '42' }, execution)).includes('未获准'));
    assert.equal(captured, 0, 'wrong appHandle must not reach WGC');
    assert((await defs.computer_parse.execute({ appHandle: 'approved-handle', windowId: '99' }, execution)).includes('未获准'));
    assert.equal(captured, 0, 'unobserved windowId must not reach WGC');
    const allowedTarget = { appHandle: 'approved-handle', windowId: '42' };
    assert.match(await defs.computer_parse.execute(allowedTarget, execution), /无法核验/);
    assert.equal(captured, 0, 'missing observation proof must not reach WGC');
    access.authorizeObservationBinding = async (...args) => {
      const identity = await canRead(...args);
      return identity && { identity, binding, signal: grant.signal, current: () => !grant.signal.aborted };
    };
    assert((await defs.computer_parse.execute({ appHandle: 'approved-handle', windowId: '42' }, execution)).includes('后台采帧失败'));
    assert.equal(captured, 1, 'authorized request should reach capture');
    assert((await defs.computer_annotate.execute({ windowId: '42' }, execution)).includes('appHandle'));
    assert.equal(captured, 1, 'annotate must enforce the same authorization');
    disposeMockTools();

    const defs2 = {};
    const stateCache = new Map([['sess-auth', new Map([['42', {
      tree: 'Button OK control type=Button\nButton Cancel control type=Button',
      ts: Date.now(),
    }]])]]);
    let captureCount = 0;
    let ocrCalls = 0;
    const findVision = {
      captureAndOcr: async () => ({
        ok: true,
        cap: { method: 'wgc', width: 1000, height: 500, imageWidth: 1000, imageHeight: 500, pngBase64: 'png', ms: 3 },
        ocr: {
          ok: true,
          lines: [
            { text: 'OK', x: 100, y: 100, w: 40, h: 20, cx: 120, cy: 110 },
            { text: 'Cancel', x: 500, y: 100, w: 70, h: 20, cx: 535, cy: 110 },
          ],
          ms: 2,
        },
      }),
      frameVersion: () => '0:0',
      captureWindowFresh: async (hwnd, opts) => {
        opts.beforeSend(); assert.equal(opts.mode, 'image');
        assert.equal(opts.lease.executablePath, 'C:/Synthetic/notepad.exe');
        captureCount++;
        const hash = (captureCount >= 3 ? '1' : '0').repeat(16);
        return { ok:true, method:'wgc', fresh:true, hwnd, leaseId:opts.lease.id, sequence:captureCount,
          sessionGeneration:'b'.repeat(32), hashScheme:'wgc-bgra-mix64-v1', hash,
          width:1000,height:500,imageWidth:1000,imageHeight:500, ms:1,
          ...(opts.expectedHash === hash ? {unchanged:true} : {pngBase64:'c3ludGhldGlj'}) };
      },
      ocrBase64: async () => {
        ocrCalls += 1;
        return {
          ok: true,
          lines: captureCount >= 3
            ? [{ text: 'Done', x: 100, y: 100, w: 40, h: 20, cx: 120, cy: 110 }]
            : [{ text: 'Loading', x: 100, y: 100, w: 60, h: 20, cx: 130, cy: 110 }],
          ms: 2,
        };
      },
    };
    const mockCtx2 = {
      ...mockCtx,
      tools: { register: (def) => { defs2[def.name] = def; return () => {}; } },
    };
    const disposeMockTools2 = registerYupingTools(mockCtx2, {
      vision: findVision,
      store: { step: () => {} },
      activity: { observe: () => {} },
      notes: null,
      recipes: null,
      dataDir: join(tmpDir, 'tools2'),
      stateCache,
    });
    const found = await defs2.computer_find.execute({ appHandle: 'approved-handle', windowId: '42', query: 'OK' }, execution);
    assert(!found.includes('UIA 快照命中'), 'an unbound historical snapshot must never be returned');
    assert(!found.includes('Button OK'), 'an old unbound UIA line is not evidence for the current grant');
    assert(found.includes('score='), 'find must rank OCR candidates');
    const waited = await defs2.computer_wait.execute({
      appHandle: 'approved-handle',
      windowId: '42',
      until: 'text',
      text: 'Done',
      timeoutMs: 800,
      intervalMs: 100,
    }, execution);
    assert(waited.includes('新帧已识别到文字 "Done"'), 'wait must resolve when text arrives');
    assert.equal(captureCount, 3, 'wait should capture until the frame changes');
    assert.equal(ocrCalls, 2, 'unchanged frame must skip expensive OCR');
    disposeMockTools2();
    console.log('✅ 9. 活跃应用笔记/配方优先排序、未填参数校验、复用计数、parseRegionSpec、OCR 工具授权与截图保留上限');
  } finally {
    hook.deregister();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 10. SessionRegistry: session target bookkeeping, turn/agent reselection, UIA snapshot cache,
//     and the Store summary()/snapshot().session single source (including winAnim).
{
  // --- multi-session target switching + store.setTarget timing ---
  const shown = [];
  const registry = new SessionRegistry({ setTarget: (target) => shown.push(target) });

  const first = registry.beginOperation({ rawSid: 'A', target: { windowId: 101, appName: 'Notepad' } });
  assert.equal(first.sid, 'A');
  assert.equal(registry.currentSessionId, 'A');
  assert.equal(registry.activeAgents.has('A'), true);
  assert.deepEqual(registry.sessionTargets.get('A'), { windowId: '101', hwnd: 101, appName: 'Notepad', title: 'Notepad' });
  assert.equal(shown.length, 1, 'windowId branch must call setTarget once');
  assert.deepEqual(shown[0], { windowId: '101', hwnd: 101, appName: 'Notepad', title: 'Notepad' });

  const second = registry.beginOperation({ rawSid: 'B', target: { windowId: '202', appName: 'Chrome' } });
  assert.equal(second.sid, 'B');
  assert.equal(registry.currentSessionId, 'B', 'a windowId target from another session takes over currentSessionId');
  assert.equal(shown.length, 2);
  assert.deepEqual(shown[1], { windowId: '202', hwnd: 202, appName: 'Chrome', title: 'Chrome' });

  // appName-only for a non-current session updates its target silently.
  registry.beginOperation({ rawSid: 'C', target: { appName: 'WeChat' } });
  assert.equal(registry.currentSessionId, 'B', 'appName-only target must not steal currentSessionId');
  assert.equal(shown.length, 2, 'appName-only target for a non-current session must not call setTarget');
  assert.deepEqual(registry.sessionTargets.get('C'), { windowId: '', hwnd: 0, appName: 'WeChat', title: 'WeChat' });

  // appName-only for the current session keeps its windowId and re-shows the target.
  registry.beginOperation({ rawSid: 'B', target: { appName: 'Edge' } });
  assert.equal(registry.currentSessionId, 'B');
  assert.equal(shown.length, 3);
  assert.deepEqual(shown[2], { windowId: '202', hwnd: 202, appName: 'Edge', title: 'Edge' });

  // A fresh registry (no current session) lets an appName-only target become current.
  const freshShown = [];
  const fresh = new SessionRegistry({ setTarget: (target) => freshShown.push(target) });
  fresh.beginOperation({ rawSid: 'D', target: { appName: 'WeChat' } });
  assert.equal(fresh.currentSessionId, 'D');
  assert.equal(freshShown.length, 1);
  assert.deepEqual(freshShown[0], { windowId: '', hwnd: 0, appName: 'WeChat', title: 'WeChat' });

  // An operation without a raw session id is tracked under __global__ but never enters activeAgents.
  fresh.beginOperation({ target: { windowId: 303, appName: 'Explorer' } });
  assert.equal(fresh.currentSessionId, '__global__');
  assert.equal(fresh.sessionTargets.has('__global__'), true);
  assert.equal(fresh.activeAgents.has('__global__'), false);
  assert.equal(fresh.activeAgents.size, 1);
  // Empty windowId is treated as absent and falls through to the appName branch.
  fresh.beginOperation({ rawSid: 'E', target: { windowId: '', appName: 'Calc' } });
  assert.equal(fresh.currentSessionId, '__global__', 'empty windowId + appName must not switch a non-current session');
  assert.equal(fresh.sessionTargets.get('E').appName, 'Calc');

  // --- ev.finished.then result bookkeeping ---
  const finShown = [];
  const fin = new SessionRegistry({ setTarget: (target) => finShown.push(target) });
  const finA = fin.beginOperation({ rawSid: 'A', target: { windowId: 10, appName: 'Notepad' } });
  assert.equal(fin.recordOperationResult(finA.sid, { windowId: 10, appName: 'Notepad' }, { windowId: 77 }, finA.sessionTarget), true);
  assert.equal(fin.currentSessionId, 'A');
  assert.equal(finShown.length, 2, 'result windowId for the current session must call setTarget');
  assert.deepEqual(finShown[1], { windowId: '77', hwnd: 77, appName: 'Notepad', title: 'Notepad' });
  assert.equal(fin.beginOperation({ rawSid: 'B', target: { windowId: 20, appName: 'Chrome' } }).sid, 'B');
  const finShowCount = finShown.length;
  fin.recordOperationResult('A', { appName: 'Notepad' }, { windowId: 88 }, fin.sessionTargets.get('A'));
  assert.equal(fin.currentSessionId, 'B');
  assert.equal(finShown.length, finShowCount, 'result windowId for a non-current session must not call setTarget');
  assert.deepEqual(fin.sessionTargets.get('A'), { windowId: '88', hwnd: 88, appName: 'Notepad', title: 'Notepad' });
  const finBefore = JSON.stringify(fin.sessionTargets.get('A'));
  assert.equal(fin.recordOperationResult('A', { appName: 'Notepad' }, { windowId: 0 }, fin.sessionTargets.get('A')), false);
  assert.equal(fin.recordOperationResult('A', { appName: 'Notepad' }, null, fin.sessionTargets.get('A')), false);
  assert.equal(JSON.stringify(fin.sessionTargets.get('A')), finBefore, 'falsy result.windowId must not change the target');
  // The captured sessionTarget is the fallback when the session entry was removed while in flight.
  const orphan = new SessionRegistry();
  const orphanBegin = orphan.beginOperation({ rawSid: 'Z', target: {} });
  orphan.sessionTargets.delete('Z');
  assert.equal(orphan.recordOperationResult('Z', undefined, { windowId: 5 }, orphanBegin.sessionTarget), true);
  assert.deepEqual(orphan.sessionTargets.get('Z'), { windowId: '5', hwnd: 5, appName: '', title: '' });

  // --- turn/start + turn/end reselection (reverse order, no-target skipping, null current) ---
  const turnShown = [];
  const turn = new SessionRegistry({ setTarget: (target) => turnShown.push(target) });
  turn.beginOperation({ rawSid: 'A', target: { windowId: 1, appName: 'AppA' } });
  turn.beginOperation({ rawSid: 'B', target: { windowId: 2, appName: 'AppB' } });
  turn.beginOperation({ rawSid: 'C', target: { windowId: 3, appName: 'AppC' } });
  assert.equal(turn.currentSessionId, 'C');
  const turnShowCount = turnShown.length;
  assert.equal(turn.startTurn('A'), null, 'turn/start must not switch while another session is current');
  assert.equal(turn.startTurn('B'), null);
  assert.equal(turn.startTurn('C'), null);
  assert.equal(turn.currentSessionId, 'C');
  assert.deepEqual([...turn.activeTurns], ['A', 'B', 'C']);
  assert.equal(turnShown.length, turnShowCount, 'turn methods return targets; the caller owns store.setTarget');

  const afterC = turn.endTurn('C');
  assert.equal(turn.currentSessionId, 'B', 'turn/end of the current session picks the last remaining active turn with a target');
  assert.deepEqual(afterC, { windowId: '2', hwnd: 2, appName: 'AppB', title: 'AppB' });

  assert.equal(turn.startTurn('NO_TARGET'), null, 'turn/start of a session without target must return null');
  assert.equal(turn.currentSessionId, 'B');
  const afterB = turn.endTurn('B');
  assert.equal(turn.currentSessionId, 'A', 'reverse reselection must skip active turns without a target');
  assert.deepEqual(afterB, { windowId: '1', hwnd: 1, appName: 'AppA', title: 'AppA' });

  assert.equal(turn.endTurn('NO_TARGET'), null, 'ending a non-current turn leaves current untouched');
  assert.equal(turn.currentSessionId, 'A');
  assert.equal(turn.endTurn('A'), null, 'no remaining targeted turn: return null');
  assert.equal(turn.currentSessionId, null, 'no remaining targeted turn: currentSessionId becomes null');

  // turn/start switches only when current is null AND this session has a known target.
  const resumed = turn.startTurn('A');
  assert.deepEqual(resumed, { windowId: '1', hwnd: 1, appName: 'AppA', title: 'AppA' });
  assert.equal(turn.currentSessionId, 'A');
  assert.equal(turn.startTurn('UNKNOWN'), null, 'turn/start must not switch to a session without a target');
  assert.equal(turn.currentSessionId, 'A');

  // If the last active turns have no targets at all, ending the current one clears current.
  const bare = new SessionRegistry();
  bare.beginOperation({ rawSid: 'P', target: { windowId: 5, appName: 'P' } });
  bare.startTurn('P');
  bare.startTurn('Q');
  assert.equal(bare.currentSessionId, 'P');
  assert.equal(bare.endTurn('P'), null);
  assert.equal(bare.currentSessionId, null);
  assert.equal(bare.startTurn('Q'), null, 'turn/start must not switch to a target-less session');

  // --- agent/disposed cleanup (order, activeAgents, reselection, target returned) ---
  const disposeShown = [];
  const reg = new SessionRegistry({ setTarget: (target) => disposeShown.push(target) });
  reg.beginOperation({ rawSid: 'A', target: { windowId: 11, appName: 'AppA' } });
  reg.beginOperation({ rawSid: 'B', target: { windowId: 22, appName: 'AppB' } });
  reg.beginOperation({ rawSid: 'C', target: { windowId: 33, appName: 'AppC' } });
  reg.rememberState('A', null, { tree: 'tree A', windowId: 11 });
  reg.rememberState('B', null, { tree: 'tree B', windowId: 22 });
  reg.startTurn('A');
  reg.startTurn('B');
  reg.startTurn('C');
  assert.equal(reg.currentSessionId, 'C');
  const disposeShowCount = disposeShown.length;

  let order = null;
  const disposedA = reg.disposeAgent('A', {
    beforeForget: () => {
      // Mirrors the original handler: activeAgents.delete → clearSessionApprovals → snapshots/targets/turns.
      order = {
        agentGone: reg.activeAgents.has('A') === false,
        stateStillThere: reg.stateCache.has('A'),
        targetStillThere: reg.sessionTargets.has('A'),
      };
    },
  });
  assert.deepEqual(order, { agentGone: true, stateStillThere: true, targetStillThere: true });
  assert.equal(disposedA, null, 'disposing a non-current agent does not reselect');
  assert.equal(reg.currentSessionId, 'C');
  assert.equal(reg.activeAgents.has('A'), false);
  assert.equal(reg.stateCache.has('A'), false);
  assert.equal(reg.sessionTargets.has('A'), false);
  assert.equal(reg.activeTurns.has('A'), false);
  assert.equal(disposeShown.length, disposeShowCount, 'disposeAgent returns the target; the caller owns store.setTarget');
  assert.deepEqual(reg.sessionTargets.get('B'), { windowId: '22', hwnd: 22, appName: 'AppB', title: 'AppB' });
  assert.equal(reg.activeAgents.has('B') && reg.activeAgents.has('C'), true);

  const disposedC = reg.disposeAgent('C');
  assert.equal(reg.currentSessionId, 'B', 'disposing the current agent reselects the last remaining turn with a target');
  assert.deepEqual(disposedC, { windowId: '22', hwnd: 22, appName: 'AppB', title: 'AppB' });
  assert.equal(reg.stateCache.has('C'), false);
  assert.equal(reg.sessionTargets.has('C'), false);
  assert.equal(reg.activeTurns.has('C'), false);

  const disposedB = reg.disposeAgent('B');
  assert.equal(disposedB, null, 'no remaining active turn with a target: dispose returns null');
  assert.equal(reg.currentSessionId, null);
  assert.equal(reg.stateCache.size, 0);
  assert.equal(reg.sessionTargets.size, 0);
  assert.equal(reg.activeAgents.size, 0);
  assert.equal(disposeShown.length, disposeShowCount);

  // --- UIA snapshot cache: remember / 8-per-agent trim / LRU refresh / 64-agent trim / delete ---
  {
    const snap = new SessionRegistry();
    assert(snap.stateCache instanceof Map, 'stateCache must expose the Map interface used by registerYupingTools');
    assert.equal(snap.rememberState('', null, { tree: 'x', windowId: 1 }), false, 'missing agentId must be ignored');
    assert.equal(snap.rememberState('A', null, { tree: 5, windowId: 1 }), false, 'non-string tree must be ignored');
    assert.equal(snap.rememberState('A', null, { tree: 'x' }), false, 'missing windowId must be ignored');
    assert.equal(snap.stateCache.size, 0);

    // windowId resolution: result.windowId → request.params.windowId → result.focusedWindowId.
    assert.equal(snap.rememberState('A', { params: { windowId: 42 } }, { tree: 'T1' }), true);
    assert.equal(snap.stateCache.get('A').get('42').tree, 'T1');
    assert.equal(snap.rememberState('A', { params: { windowId: 42 } }, { tree: 'T2', windowId: 43, focusedWindowId: 44 }), true);
    assert.equal(snap.stateCache.get('A').has('43'), true);
    assert.equal(snap.stateCache.get('A').has('42'), true, 'a different windowId must not overwrite the previous entry');
    snap.rememberState('A', null, { tree: 'T3', focusedWindowId: 44 });
    assert.equal(snap.stateCache.get('A').get('44').tree, 'T3');
    assert.equal(typeof snap.stateCache.get('A').get('44').ts, 'number');

    for (let i = 1; i <= 10; i += 1) snap.rememberState('A', null, { tree: `tree-${i}`, windowId: i });
    const aStates = snap.stateCache.get('A');
    assert.equal(MAX_STATES_PER_AGENT, 8);
    assert.equal(aStates.size, 8, 'each agent keeps at most 8 window snapshots');
    assert.equal(aStates.has('1'), false);
    assert.equal(aStates.has('2'), false);
    assert.equal(aStates.has('3'), true);
    assert.equal(aStates.has('10'), true);
    assert.equal(aStates.get('10').tree, 'tree-10');
    assert.equal(aStates.get('10').ts > 0, true);

    // Re-remembering an existing window refreshes it as the newest entry.
    snap.rememberState('A', null, { tree: 'tree-3-new', windowId: 3 });
    assert.equal([...aStates.keys()].at(-1), '3');
    assert.equal(aStates.get('3').tree, 'tree-3-new');
    assert.equal(aStates.size, 8);

    const many = new SessionRegistry();
    for (let i = 0; i < 65; i += 1) many.rememberState(`agent-${i}`, null, { tree: 't', windowId: i });
    assert.equal(MAX_STATE_AGENTS, 64);
    assert.equal(many.stateCache.size, 64, 'global snapshot cache keeps at most 64 agents');
    assert.equal(many.stateCache.has('agent-0'), false, 'the oldest agent entry is evicted first');
    assert.equal(many.stateCache.has('agent-64'), true);
    assert.equal(many.deleteState('agent-1'), true);
    assert.equal(many.stateCache.has('agent-1'), false);
    assert.equal(many.deleteState('agent-1'), false);
  }

  // --- Store summary()/snapshot().session single source + winAnim consistency ---
  {
    const store = new Store();
    store.setTarget({ windowId: 9, hwnd: 9, appName: 'Notepad', title: 'Untitled' });
    store.setWinAnim(false);
    let sum = store.summary();
    let snap = store.snapshot({ mode: 'confirm-on-risk' });
    assert.equal(sum.winAnim, false);
    assert.equal(Object.hasOwn(snap.session, 'winAnim'), true, 'snapshot().session must expose winAnim');
    assert.equal(snap.session.winAnim, false, 'snapshot().session.winAnim must match summary().winAnim');

    store.setWinAnim(true);
    sum = store.summary();
    snap = store.snapshot({ mode: 'confirm-on-risk' });
    assert.equal(sum.winAnim, true);
    assert.equal(snap.session.winAnim, true);
    assert.equal(JSON.parse(JSON.stringify(snap.session)).winAnim, true, '/api/state JSON must carry winAnim');

    // Both views must agree on every session-level field (they now share one builder).
    for (const key of [
      'running', 'busy', 'killed', 'readOnly', 'customKeywords', 'customApps', 'indicatorScreens',
      'pointerMode', 'theme', 'style', 'ring', 'pill', 'mist', 'showBrandSignature', 'brandSignatureFont', 'takeoverMotion', 'captureExclude', 'livePreview', 'winAnim', 'target',
    ]) {
      assert.deepEqual(snap.session[key], sum[key], `summary() and snapshot().session drifted on "${key}"`);
    }
    assert.equal(snap.session.policy.mode, 'confirm-on-risk');
    assert.deepEqual(Object.keys(snap.session.stats), ['stepsRun', 'actions', 'avgStepMs']);
    assert.deepEqual(snap.steps, []);
    assert.deepEqual(snap.log, []);
    assert.deepEqual(Object.keys(sum).filter((k) => ['steps', 'lastStep', 'log'].includes(k)), ['steps', 'lastStep', 'log']);
    assert.equal(sum.lastStep, null);
  }

  console.log('✅ 10. SessionRegistry 会话目标/活跃 turn/agent/当前会话收敛、turn 与 disposed 重选顺序、UIA 快照 8 窗/64 agent 缓存上限与删除、Store summary/snapshot 共用 session 视图（含 winAnim）');
}

// 11. CuaWorker 行协议传输层（worker/indicator-server.ps1）：懒启动、按 id 乱序匹配、
//     单请求超时、exit 拒绝 pending（含 stderr 尾部）、自愈重启与代际隔离、噪声上限、onEvent 与 shutdown
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** In-process PowerShell stand-in: records spawn args/env and lets the test drive replies. */
  function workerProcessFactory() {
    const procs = [];
    function spawnImpl(command, args, options) {
      const proc = new EventEmitter();
      proc.command = command;
      proc.args = args;
      proc.options = options;
      proc.killed = false;
      proc.exitCode = null;
      proc.writes = [];
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new Writable({
        write(chunk, _enc, cb) {
          const text = chunk.toString();
          proc.writes.push(text);
          proc.onWrite?.(text);
          cb();
        },
      });
      proc.kill = (signal) => {
        if (proc.exitCode !== null) return true;
        proc.killed = true;
        proc.exitCode = 0;
        proc.killSignal = signal;
        setTimeout(() => proc.emit('exit', 0), Math.max(0, proc.exitDelay ?? 0));
        return true;
      };
      procs.push(proc);
      return proc;
    }
    return { procs, spawnImpl };
  }
  const reply = (proc, payload) => proc.stdout.write(`${JSON.stringify(payload)}\n`);

  // CuaWorker intentionally unrefs its request timers so they cannot keep a plugin alive.
  // Hold the test process open while those timers are pending.
  const keepAlive = setInterval(() => { }, 50);
  try {
    const fake = workerProcessFactory();
    const events = [];
    const logs = [];
    const worker = new CuaWorker({
      script: 'C:\\fake\\indicator-server.ps1',
      spawnImpl: fake.spawnImpl,
      onEvent: (kind, payload) => events.push({ kind, payload }),
      logger: (line) => logs.push(line),
    });

    assert.equal(worker.running, false);
    assert.equal(fake.procs.length, 0, 'CuaWorker must not spawn before the first call');

    const first = worker.call('show', { phase: 'acting' }, { timeoutMs: 3000 });
    const second = worker.call('beat', { n: 2 }, { timeoutMs: 3000 });
    assert.equal(fake.procs.length, 1, 'the first call lazily spawns exactly one worker');
    const proc = fake.procs[0];
    assert.equal(proc.command, 'powershell.exe');
    assert.deepEqual(proc.args.slice(0, 4), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']);
    assert.deepEqual(proc.args.slice(4), ['C:\\fake\\indicator-server.ps1']);
    assert.deepEqual(proc.options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.equal(proc.options.windowsHide, true);
    assert.equal(proc.options.env.DSH_PARENT_PID, String(process.pid), 'worker env must keep DSH_PARENT_PID');
    assert.equal(proc.writes.length, 2);
    assert.deepEqual(JSON.parse(proc.writes[0]), { id: 1, cmd: 'show', args: { phase: 'acting' } });
    assert.deepEqual(JSON.parse(proc.writes[1]), { id: 2, cmd: 'beat', args: { n: 2 } });
    assert.equal(worker.pending.size, 2);
    assert.deepEqual(events, [{ kind: 'worker', payload: { epoch: 1, started: true } }]);

    // Non-JSON noise: counted on every line, logged at most NOISE_LIMIT (32) times.
    for (let i = 0; i < 40; i += 1) proc.stdout.write(`AT EASE ${i}\n`);
    await sleep(10);
    assert.equal(worker.noiseLines, 40);
    assert.equal(worker.stats.noise, 40);
    assert.equal(logs.filter((line) => line.includes('non-JSON line')).length, 32, 'noise logging must cap at 32 lines');

    // Replies are matched by id rather than arrival order and survive arbitrary chunk borders.
    proc.stdout.write('{"id":2,"ok":true,"result":{"ok":true,"n":');
    proc.stdout.write('2}}\n');
    assert.deepEqual(await second, { ok: true, n: 2 });
    assert.equal(worker.pending.size, 1);
    reply(proc, { id: 1, ok: true, result: { ok: true, phase: 'acting' } });
    assert.deepEqual(await first, { ok: true, phase: 'acting' });
    assert.equal(worker.pending.size, 0);

    // An error reply maps to WorkerCommandError with the payload's code/message/detail.
    const failing = worker.call('nope', {}, { timeoutMs: 3000 });
    const failingId = worker.id;
    reply(proc, { id: failingId, ok: false, error: 'unknown command', code: 'unknown_cmd' });
    await assert.rejects(failing, (err) => err instanceof WorkerCommandError
      && err.code === 'unknown_cmd'
      && err.message === 'unknown command'
      && err.detail?.id === failingId);

    // A per-request timeout rejects only that pending entry and never kills the worker.
    const survivor = worker.call('ping', {}, { timeoutMs: 3000 });
    const survivorId = worker.id;
    const survivorRejectsNever = survivor.catch(() => 'unexpected');
    const doomed = worker.call('slow', {}, { timeoutMs: 30 });
    await assert.rejects(doomed, (err) => err instanceof WorkerCommandError
      && err.code === 'timeout'
      && err.message === '"slow" timed out after 30 ms');
    assert.equal(worker.stats.timeouts, 1);
    assert.equal(worker.pending.size, 1, 'a sibling request must not be rejected by another request timeout');
    assert.equal(worker.running, true, 'a request timeout must not kill the worker');
    reply(proc, { id: survivorId, ok: true, result: { ok: true } });
    assert.deepEqual(await survivor, { ok: true });
    assert.deepEqual(await survivorRejectsNever, { ok: true });

    // exit rejects every pending request with WorkerDeadError and quotes the stderr tail.
    proc.stderr.write('FATAL: indicator crashed\n');
    await sleep(10);
    const dying = worker.call('show', {}, { timeoutMs: 3000 });
    proc.exitCode = 3;
    proc.emit('exit', 3);
    await assert.rejects(dying, (err) => err instanceof WorkerDeadError
      && err.code === 'worker_dead'
      && err.message.includes('exit 3')
      && err.message.includes('FATAL: indicator crashed'));
    assert.equal(worker.running, false);
    assert.equal(worker.pending.size, 0, 'exit must reject every pending request');
    const death = events.at(-1);
    assert.equal(death.kind, 'worker');
    assert.equal(death.payload.epoch, 1);
    assert.equal(death.payload.started, false);
    assert(death.payload.reason.includes('exit 3'));

    // The next call self-heals into a new generation; the old generation's late stdout is inert.
    const revived = worker.call('ping', {}, { timeoutMs: 3000 });
    const revivedId = worker.id;
    assert.equal(fake.procs.length, 2, 'the next call after an exit must spawn a fresh generation');
    assert.equal(worker.epoch, 2);
    assert.deepEqual(events.filter((e) => e.payload.started === true).map((e) => e.payload.epoch), [1, 2]);
    proc.stdout.write(`${JSON.stringify({ id: revivedId, ok: true, result: { ok: true, gen: 1 } })}\n`);
    await sleep(10);
    assert.equal(worker.pending.size, 1, 'a stale generation reply must be dropped by the generation guard');
    reply(fake.procs[1], { id: revivedId, ok: true, result: { ok: true, gen: 2 } });
    assert.deepEqual(await revived, { ok: true, gen: 2 });
    assert.equal(worker.stats.started, 2);
    assert.equal(worker.stats.requests, 7);

    // shutdown() on an idle worker returns without spawning anything.
    const sf = workerProcessFactory();
    const sEvents = [];
    const sworker = new CuaWorker({
      script: 'C:\\fake\\indicator-server.ps1',
      spawnImpl: sf.spawnImpl,
      onEvent: (kind, payload) => sEvents.push(payload),
      logger: () => { },
    });
    await sworker.shutdown();
    assert.equal(sf.procs.length, 0, 'shutdown on an idle worker must not spawn');

    // A cooperative worker gets the shutdown command and exits on its own (no SIGTERM).
    const inflight = sworker.call('show', {}, { timeoutMs: 2000 });
    const inflightRejects = assert.rejects(inflight, (err) => err instanceof WorkerDeadError);
    const sproc = sf.procs[0];
    sproc.onWrite = (text) => {
      const msg = JSON.parse(text);
      if (msg.cmd !== 'shutdown') return;
      setImmediate(() => {
        reply(sproc, { id: msg.id, ok: true, result: { ok: true } });
        setImmediate(() => {
          sproc.exitCode = 0;
          sproc.emit('exit', 0);
        });
      });
    };
    await sworker.shutdown();
    assert.equal(sproc.killed, false, 'a cooperative shutdown must not need SIGTERM');
    assert.equal(sworker.running, false);
    await inflightRejects;
    assert.equal(sproc.writes.length, 2);
    assert.equal(JSON.parse(sproc.writes[1]).cmd, 'shutdown', 'shutdown must send the shutdown command first');
    assert.equal(sEvents.at(-1).started, false);

    // An unresponsive worker is escalated to SIGTERM once killMs elapses.
    const kf = workerProcessFactory();
    const kworker = new CuaWorker({
      script: 'C:\\fake\\indicator-server.ps1',
      spawnImpl: kf.spawnImpl,
      onEvent: () => { },
      logger: () => { },
    });
    const dangling = kworker.call('show', {}, { timeoutMs: 8000 });
    const danglingRejects = assert.rejects(dangling, (err) => err instanceof WorkerDeadError);
    const kproc = kf.procs[0];
    kproc.onWrite = (text) => {
      const msg = JSON.parse(text);
      if (msg.cmd !== 'shutdown') return;
      setImmediate(() => reply(kproc, { id: msg.id, ok: false, error: 'cannot shutdown yet', code: 'busy' }));
    };
    await kworker.shutdown({ killMs: 60 });
    assert.equal(kproc.killed, true, 'killMs must escalate to SIGTERM');
    assert.equal(kproc.killSignal, 'SIGTERM');
    assert.equal(kworker.running, false);
    await danglingRejects;

    console.log('✅ 11. CuaWorker 行协议传输层：懒启动与参数/env、按 id 乱序匹配与分块、错误/超时映射、exit 拒绝 pending（含 stderr 尾部）、自愈重启与代际隔离、噪声上限、onEvent epoch、shutdown 协作退出与 SIGTERM 升级');
  } finally {
    clearInterval(keepAlive);
  }
}

/**
 * `yuping-tools.js` imports `@deepseek-ai/dsh-tools`, which only exists inside a running DSH
 * profile. Resolve it to an in-process stub exactly like the production verify suite does, so the
 * guard stays runnable from a bare checkout with no node_modules.
 */
let yupingToolsModule = null;
function loadYupingTools() {
  if (yupingToolsModule === null) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === 'dsh-stub://tools') {
          return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
        }
        return nextLoad(url, context);
      },
    });
    yupingToolsModule = import('./tool-catalog-fixture.mjs');
  }
  return yupingToolsModule;
}

/** Minimal authorized-window context for the YuPing vision tools (session s1, app h, hwnd 42). */
function visionToolContext(defs) {
  const binding=Symbol('synthetic grant'),signal=new AbortController().signal;
  const app={id:'a'.repeat(64),name:'Notepad',executablePath:'C:/Synthetic/notepad.exe'};
  const isAllowed=(s,h,w)=>s==='s1'&&h==='h'&&w==='42';
  const provider={
    authorizeWindowRead:async(s,h,w)=>isAllowed(s,h,w)?app:undefined,
    authorizeObservationBinding:async(s,h,w)=>isAllowed(s,h,w)?{identity:app,binding,signal,current:()=>isAllowed(s,h,w)&&!signal.aborted}:undefined,
  };
  return {
    get: name => name==='cuaAccess' ? provider : undefined,
    tools: { register: (def) => { defs[def.name] = def; return () => { }; } },
  };
}

// 12. 速度/延迟：OCR upscale 自适应边界、等待默认间隔 150ms、wait 成功写帧缓存让 find 免重抓
{
  const {
    OCR_UPSCALE_SPLIT_LONG_EDGE,
    adaptiveOcrUpscale,
    ocrInputLongEdge,
    resolveOcrUpscale,
    seedVisionFrameCache,
    pollIntervalMs,
    registerYupingTools,
    FIND_MAX_DIM,
  } = await loadYupingTools();

  // 12a. 自适应 upscale 的尺寸边界：窗口 1600 长边保持 2x 精度，只有超过 1600 的图降到 1x。
  assert.equal(OCR_UPSCALE_SPLIT_LONG_EDGE, 1600, 'split threshold must stay 1600');
  assert.equal(adaptiveOcrUpscale(1440), 2);
  assert.equal(adaptiveOcrUpscale(1600), 2, 'a 1600px window capture must keep 2x (small glyph accuracy)');
  assert.equal(adaptiveOcrUpscale(1601), 1, 'images above 1600 long edge drop to 1x');
  assert.equal(adaptiveOcrUpscale(2560), 1, 'a 2560px desktop PNG must not pay for 2x');
  assert.equal(adaptiveOcrUpscale(400), 2);
  // Unknown sizes keep the accuracy-first default instead of guessing 1x.
  for (const bad of [undefined, null, 0, -1, NaN, 'bad']) {
    assert.equal(adaptiveOcrUpscale(bad), 2, `unknown long edge ${String(bad)} must fall back to 2x`);
  }

  // 12b. OCR input size: the decoded image bounded by the requested maxDim (pre-capture callers
  //      only pass maxDim, so the upscale choice is deterministic before any grab).
  assert.equal(ocrInputLongEdge({ maxDim: 2560 }), 2560);
  assert.equal(ocrInputLongEdge({ maxDim: 1440 }), 1440);
  assert.equal(ocrInputLongEdge({ imageWidth: 800, imageHeight: 600 }), 800);
  assert.equal(ocrInputLongEdge({ maxDim: 2560, imageWidth: 2560, imageHeight: 1600 }), 2560);
  assert.equal(ocrInputLongEdge({ maxDim: 1280, imageWidth: 2000, imageHeight: 1000 }), 1280, 'maxDim caps the OCR image edge');
  assert.equal(ocrInputLongEdge({ imageWidth: 800, imageHeight: 1200 }), 1200);
  assert.equal(ocrInputLongEdge({}), 0);
  assert.equal(ocrInputLongEdge(), 0);

  // 12c. Explicit `upscale` beats the adaptive choice and is clamped to the documented 1..3.
  assert.equal(resolveOcrUpscale(undefined, 2560), 1);
  assert.equal(resolveOcrUpscale(undefined, 1440), 2);
  assert.equal(resolveOcrUpscale(null, 1440), 2);
  assert.equal(resolveOcrUpscale('', 1440), 2);
  assert.equal(resolveOcrUpscale(2, 2560), 2, 'an explicit upscale must override the adaptive 1x');
  assert.equal(resolveOcrUpscale('3', 1000), 3);
  assert.equal(resolveOcrUpscale(9, 1000), 3, 'upscale above 3 must clamp to 3');
  assert.equal(resolveOcrUpscale(0, 1000), 1, 'upscale below 1 must clamp to 1');
  assert.equal(resolveOcrUpscale(-5, 1000), 1);

  // 12d. Wait poll defaults: 150ms (was 250 for waitText / 350 for computer_wait).
  assert.equal(pollIntervalMs(undefined), 150, 'waitText poll default must be 150ms');
  assert.equal(pollIntervalMs('bogus'), 150);
  assert.equal(pollIntervalMs(150), 150);
  assert.equal(pollIntervalMs(1), 100, 'poll interval floor stays 100');
  assert.equal(pollIntervalMs(999999), 2000, 'poll interval ceiling stays 2000');
  assert.equal(pollIntervalMs(333.6), 334);

  // 12e. Seeding refuses anything but a complete, current frame, and a disabled cache.
  {
    const disabled = new VisionDaemon({ cacheTtlMs: 0 });
    assert.equal(
      seedVisionFrameCache(disabled, 42, { lang: 'auto', cap: { ok: true }, ocr: { ok: true, lines: [{ text: 'x' }] } }),
      false,
      'a vision daemon with cache disabled must never be seeded',
    );
    assert.equal(disabled.sparseCache.size, 0);
    const live = new VisionDaemon({ cacheTtlMs: 2000 });
    const filled = { lang: 'auto', cap: { ok: true, width: 1600, height: 900 }, ocr: { ok: true, lines: [{ text: 'x' }] } };
    assert.equal(seedVisionFrameCache(live, 0, filled), false, 'invalid hwnd must not seed');
    assert.equal(seedVisionFrameCache(live, 42, { ...filled, ocr: { ok: true, lines: [] } }), false, 'an empty OCR result must not seed');
    assert.equal(seedVisionFrameCache(live, 42, { ...filled, ocr: undefined }), false, 'a missing OCR result must not seed');
    assert.equal(seedVisionFrameCache(live, 42, { ...filled, cap: { ok: false } }), false, 'a failed capture must not seed');
    assert.equal(seedVisionFrameCache(live, 42, filled), true);
    const entry = live.sparseCache.get(42);
    assert(entry, 'seeding must create the cache entry');
    assert.equal(entry.maxDim, FIND_MAX_DIM, 'seeded frames must use the computer_find frame slot (1440)');
    assert.equal(entry.upscale, 2, 'seeded frames must match the upscale computer_find requests');
    assert(entry.at > 0 && Array.isArray(entry.ocr.lines) && entry.cap.width === 1600);
    live.dispose();
    disabled.dispose();
  }

  // 12f. Behavioral: computer_wait with no intervalMs polls at 150ms, and the frame it proved is
  //      reused by the immediately following computer_find (real VisionDaemon cache, stubbed
  //      capture/OCR so the assertion is on call counts, not on wall-clock luck).
  {
    const vision = new VisionDaemon({ cacheTtlMs: 2000 });
    let captures = 0;
    let ocrs = 0;
    const frameLines = [{ text: 'Done', x: 10, y: 10, w: 60, h: 20, cx: 40, cy: 20 }];
    vision.captureWindow = async (hwnd) => {
      captures += 1;
      return {
        ok: true, method: 'wgc', hwnd, width: 1600, height: 900, imageWidth: 1600, imageHeight: 900, pngBase64: 'frame-1', ms: 30,
      };
    };
    // Native CAPV2 evidence from the same synthetic window, separate from the legacy find capture.
    vision.captureWindowFresh = async (hwnd,opts) => {
      opts.beforeSend(); assert.equal(opts.mode,'image');
      const cap=await vision.captureWindow(hwnd); return {...cap,fresh:true,leaseId:opts.lease.id,
        sequence:captures,sessionGeneration:'b'.repeat(32),hashScheme:'wgc-bgra-mix64-v1',hash:'0'.repeat(16)};
    };
    vision.ocrBase64 = async () => {
      ocrs += 1;
      return { ok: true, lang: 'auto', lines: frameLines, ms: 120 };
    };
    const defs = {};
    const dataDir = mkdtempSync(join(tmpdir(), 'yuping-guard-speed-'));
    const ctx = visionToolContext(defs);
    const dispose = registerYupingTools(ctx, { vision, store: { step: () => { } }, dataDir });
    try {
      const execution = { agent: { id: 's1' } };
      assert(
        defs.computer_wait.parameters.intervalMs.description.includes('default 150'),
        'computer_wait must document the 150ms default interval',
      );
      assert(
        defs.computer_parse.parameters.pollMs.description.includes('default 150'),
        'computer_parse must document the 150ms default poll',
      );

      const waited = await defs.computer_wait.execute({
        appHandle: 'h', windowId: '42', until: 'text', text: 'Done', timeoutMs: 3000,
      }, execution);
      assert(waited.includes('新帧已识别到文字 "Done"'), `text wait must succeed: ${waited}`);
      assert(waited.includes('命中帧已写入短缓存'), `a successful wait must publish its winning frame: ${waited}`);
      assert.equal(captures, 1, 'a wait that hits on its first poll must capture once');
      assert.equal(ocrs, 1);
      const scope = await observationScope(ctx, vision, execution, { appHandle: 'h', windowId: '42' });
      assert(vision.scopedFrame(scope, 42), 'winning frame must be in the live grant cache');
      assert.equal(vision.sparseCache.size, 0, 'no parallel HWND copy of grant-owned frame');
      const enriched = await enrichSparseState(vision, { method: 'getState', params: { windowId:'42' } },
        { tree:'Pane', windowId:'42' }, { current:scope.current, scope });
      assert(enriched.tree.includes('Done') && enriched.tree.includes('缓存命中'));
      assert.equal(captures, 1); assert.equal(ocrs, 1, 'wait + sparse read: one capture and one OCR in total');
      const afterWait = await defs.computer_parse.execute({ appHandle:'h', windowId:'42' }, execution);
      assert(afterWait.includes('Done') && afterWait.includes('缓存命中'));
      assert.equal(captures, 1); assert.equal(ocrs, 1, 'wait + ordinary parse uses only the winning observation');


      const found = await defs.computer_find.execute({ appHandle: 'h', windowId: '42', query: 'Done' }, execution);
      assert(found.includes('Done'), `find must still return the OCR matches: ${found}`);
      assert(found.includes('缓存命中'), `find must report a cache hit after a wait: ${found}`);
      assert(/数据年龄约 \d+ ms/.test(found), `find must report the (≈0ms) data age: ${found}`);
      assert.equal(captures, 1, 'find after a successful wait must reuse the frame instead of re-capturing');
      assert.equal(ocrs, 1, 'find after a successful wait must reuse the OCR instead of re-running it');

      // A different lang is a different cache key: it must capture for real (no stale cross-lang data).
      const otherLang = await defs.computer_find.execute({
        appHandle: 'h', windowId: '42', query: 'Done', lang: 'zh-Hans',
      }, execution);
      assert.equal(captures, 2, 'a different OCR language must not reuse the seeded frame');
      assert(!otherLang.includes('缓存命中'), `cross-language find must not claim a cache hit: ${otherLang}`);

      // fresh:true still forces a new capture even with a freshly seeded entry.
      await defs.computer_wait.execute({ appHandle: 'h', windowId: '42', until: 'text', text: 'Done', timeoutMs: 3000 }, execution);
      const capturesBeforeFresh = captures;
      const fresh = await defs.computer_find.execute({
        appHandle: 'h', windowId: '42', query: 'Done', fresh: true,
      }, execution);
      assert.equal(captures, capturesBeforeFresh + 1, 'fresh:true must bypass the seeded frame');
      assert(!fresh.includes('缓存命中'), `fresh find must not claim a cache hit: ${fresh}`);

      // The waitText variant of computer_parse seeds the same slot.
      const seedState = vision.scopedFrames.get(scope.binding);
      vision.invalidateCache(42);
      assert.equal(vision.scopedFrames.has(scope.binding), false);
      const parsed = await defs.computer_parse.execute({
        appHandle: 'h', windowId: '42', waitText: 'Done', waitTimeoutMs: 3000,
      }, execution);
      assert(parsed.includes('命中帧已写入短缓存'), `computer_parse(waitText) must seed the frame cache: ${parsed}`);
      const again = await observationScope(ctx, vision, execution, {appHandle:'h', windowId:'42'});
      assert(vision.scopedFrame(again, 42), 'parse(waitText) must publish a live, reusable frame');
      assert.equal(vision.scopedFrame(scope,42), null, 'old scope is never rearmed');
      assert.equal(vision.sparseCache.size, 0);
      assert.equal(seedState.maxDim, FIND_MAX_DIM);
    } finally {
      dispose();
      vision.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  // 12g. computer_wait default interval really is 150ms: a frame that changes 40ms in must be seen
  //      by the ~150ms poll, not by the legacy ~350ms one.
  {
    const defs = {};
    const started = Date.now();
    let frames = 0;
    const vision = {
      frameVersion: ()=>'0:0',
      captureWindowFresh: async (hwnd, opts) => {
        opts.beforeSend(); assert.equal(opts.mode,'hash');
        const sequence=++frames;
        return {ok:true, method:'wgc', hwnd, width:800,height:600, imageWidth:800,imageHeight:600,
          fresh:true, leaseId:opts.lease.id, sessionGeneration:'b'.repeat(32),sequence,
          hashScheme:'wgc-bgra-mix64-v1', hash:(sequence === 1 ? '0' : '1').repeat(16),ms:1};
      },
      ocrBase64: async () => ({ ok: true, lang: 'auto', lines: [], ms: 1 }),
      invalidateCache: () => { },
    };
    const dataDir = mkdtempSync(join(tmpdir(), 'yuping-guard-speed-poll-'));
    const dispose = registerYupingTools(visionToolContext(defs), { vision, store: { step: () => { } }, dataDir });
    try {
      const t0 = Date.now();
      const out = await defs.computer_wait.execute({
        appHandle: 'h', windowId: '42', until: 'changed', timeoutMs: 5000,
      }, { agent: { id: 's1' } });
      const elapsed = Date.now() - t0;
      assert(out.includes('新帧与基准帧不同'), `changed wait must succeed: ${out}`);
      assert(elapsed < 300, `the default interval must be 150ms, not 350ms (took ${elapsed}ms)`);
      assert(elapsed >= 120, `the wait must still sleep one interval before re-capturing (took ${elapsed}ms)`);
    } finally {
      dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  // 12h. computer_screen / computer_annotate pick the OCR upscale from the image they OCR, and the
  //      explicit `upscale` argument still wins (bounds 1..3).
  {
    const defs = {};
    const ocrCalls = [];
    const annotateCalls = [];
    const vision = {
      frameVersion: ()=>'0:0',
      screenCapture: async (opts) => {
        const long = Math.min(2560, opts.maxDim);
        return {
          ok: true,
          path: opts.outPath,
          width: 2560,
          height: 1600,
          imageWidth: long,
          imageHeight: Math.round((long * 1600) / 2560),
          monitor: opts.monitor,
          bounds: { x: 0, y: 0, w: 2560, h: 1600 },
          monitors: [],
          ms: 90,
        };
      },
      ocrFile: async (file, opts) => {
        ocrCalls.push(opts);
        return { ok: true, lines: [{ text: 'Alpha', x: 10, y: 10, w: 40, h: 20, cx: 30, cy: 20 }], ms: 600 };
      },
      captureWindow: async (hwnd, opts) => ({
        ok: true, method: 'wgc', hwnd, width: 2560, height: 1600, imageWidth: Math.min(2560, opts.maxDim), imageHeight: 1600, pngBase64: 'png', ms: 20,
      }),
      annotateBase64: async (png, outPath, opts) => {
        annotateCalls.push({ outPath, ...opts });
        writeFileSync(outPath,'synthetic-test-only');
        return { ok: true, lines: [{ text: 'Alpha', x: 10, y: 10, w: 40, h: 20, cx: 30, cy: 20 }], annotated: true, ms: 500 };
      },
    };
    const dataDir = mkdtempSync(join(tmpdir(), 'yuping-guard-speed-screen-'));
    const dispose = registerYupingTools(visionToolContext(defs), { vision, store: { step: () => { } }, dataDir });
    try {
      const execution = { agent: { id: 's1' } };
      assert.equal(defs.computer_screen.parameters.upscale?.type, 'integer', 'computer_screen must expose the upscale override');

      const big = await defs.computer_screen.execute({ monitor: 'all' }, execution);
      assert.equal(ocrCalls.at(-1).upscale, 1, 'a 2560px desktop PNG must OCR at 1x');
      assert(big.includes('upscale=1'), `screen output must report the upscale used: ${big}`);
      assert(big.includes('自适应'), `screen output must explain the adaptive choice: ${big}`);

      const small = await defs.computer_screen.execute({ maxDim: 1280 }, execution);
      assert.equal(ocrCalls.at(-1).upscale, 2, 'a 1280px capture keeps 2x');
      assert(small.includes('upscale=2'), `small screen output must report upscale 2: ${small}`);

      const forced = await defs.computer_screen.execute({ upscale: 2 }, execution);
      assert.equal(ocrCalls.at(-1).upscale, 2, 'an explicit upscale must override the adaptive 1x');
      assert(forced.includes('手动指定'), `a manual upscale must be labelled: ${forced}`);

      await defs.computer_screen.execute({ upscale: 9 }, execution);
      assert.equal(ocrCalls.at(-1).upscale, 3, 'upscale must clamp to 3');
      await defs.computer_screen.execute({ upscale: 0 }, execution);
      assert.equal(ocrCalls.at(-1).upscale, 1, 'upscale must clamp to 1');

      const annotated = await defs.computer_annotate.execute({ appHandle: 'h', windowId: '42', maxDim: 2560 }, execution);
      assert.equal(annotateCalls.at(-1).upscale, 1, 'an oversized SoM capture must OCR at 1x');
      assert(annotated.includes('Set-of-Mark'), `annotate output must stay intact: ${annotated}`);
      await defs.computer_annotate.execute({ appHandle: 'h', windowId: '42', maxDim: 800 }, execution);
      assert.equal(annotateCalls.at(-1).upscale, 2, 'a normal window SoM capture keeps 2x');
    } finally {
      dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  console.log('✅ 12. 速度/延迟：OCR upscale 自适应边界（1600 分界、1..3 钳制、手动覆盖）、等待默认间隔 150ms、等待成功写入短缓存使紧接着的 computer_find 命中且不重抓');
}

// 13. Esc watchdog liveness: a dead indicator must be restarted by the next poll, with throttling.
{
  const mk = (overrides = {}) => {
    const calls = [];
    let starts = 0;
    let running = overrides.running !== false;
    const indicator = {
      pending: new Map(),
      get running() { return running; },
      async call(cmd, args, opts) {
        calls.push({ cmd, args, opts, wasRunning: running });
        // Mirror CuaWorker.call(): a stopped worker is started by the call itself.
        if (!running) { running = true; starts += 1; }
        if (overrides.callImpl) return overrides.callImpl(cmd, args, opts, indicator);
        return { pressed: false };
      },
    };
    const store = { running: true, busy: false, ...overrides.store };
    const activity = { phase: overrides.phase ?? 'acting' };
    let halted = 0;
    const wd = createEscWatchdog({
      indicator, store, activity,
      onHalt: () => { halted += 1; },
      restartThrottleMs: overrides.restartThrottleMs ?? 0,
      failureThreshold: overrides.failureThreshold ?? 3,
      failureBackoffMs: overrides.failureBackoffMs ?? 2000,
      tickMs: 5,
    });
    return { wd, indicator, store, activity, calls, starts: () => starts, halted: () => halted };
  };

  // A dead indicator is called (CuaWorker auto-starts it) instead of being skipped forever.
  const revived = mk({ running: false });
  await revived.wd.tick();
  assert.equal(revived.calls.length, 1, 'watchdog must call a dead indicator so it restarts');
  assert.equal(revived.starts(), 1, 'the indicator must have been started by that call');
  await revived.wd.tick();
  assert.equal(revived.calls.length, 2, 'after recovery polling continues every tick');

  // Restart throttle: while the worker stays dead, calls are spaced out, not hammered each tick.
  let restarts = 0;
  let dead = true;
  const throttled = mk({
    running: false,
    restartThrottleMs: 60000,
    callImpl: async () => { restarts += 1; throw new Error('cannot start'); },
  });
  throttled.indicator.call = async () => { restarts += 1; dead = false; throw new Error('cannot start'); };
  // Force running to stay false to exercise the throttle path.
  Object.defineProperty(throttled.indicator, 'running', { get: () => false });
  await throttled.wd.tick();
  await throttled.wd.tick();
  await throttled.wd.tick();
  assert.equal(restarts, 1, 'a dead worker must not be respawned on every tick');

  // Holding without an in-flight action pauses polling; busy always polls.
  const holding = mk({ phase: 'holding', store: { busy: false } });
  await holding.wd.tick();
  assert.equal(holding.calls.length, 0, 'holding with no busy action must not poll');
  const busyHolding = mk({ phase: 'holding', store: { busy: true } });
  await busyHolding.wd.tick();
  assert.equal(busyHolding.calls.length, 1, 'busy must poll even during holding');
  const idle = mk({ store: { running: false, busy: false } });
  await idle.wd.tick();
  assert.equal(idle.calls.length, 0, 'idle store must not poll');

  // Pressed Esc triggers onHalt exactly once per press.
  const pressed = mk({ callImpl: async () => ({ pressed: true }) });
  await pressed.wd.tick();
  assert.equal(pressed.halted(), 1, 'Esc press must call onHalt');
  pressed.indicator.pending.set(1, {});
  await pressed.wd.tick();
  assert.equal(pressed.halted(), 1, 'a tick with another pending request must be skipped');
  pressed.indicator.pending.clear();

  // Repeated failures back off instead of hammering a stuck worker, then recover.
  let failCount = 0;
  let now = Date.now();
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    const failing = mk({
      callImpl: async () => { failCount += 1; throw new Error('probe failed'); },
      failureThreshold: 3,
      failureBackoffMs: 2000,
    });
    await failing.wd.tick(); await failing.wd.tick(); await failing.wd.tick();
    assert.equal(failCount, 3);
    await failing.wd.tick();
    assert.equal(failCount, 3, 'after threshold failures the watchdog backs off');
    now += 2100;
    await failing.wd.tick();
    assert.equal(failCount, 4, 'after the backoff window polling resumes');
  } finally {
    Date.now = originalNow;
  }

  // start()/stop() own the timer and stop() is idempotent.
  const timed = mk();
  timed.wd.start();
  timed.wd.start();
  await new Promise((r) => setTimeout(r, 20));
  assert(timed.calls.length >= 1, 'started watchdog must poll');
  timed.wd.stop();
  timed.wd.stop();
  const atStop = timed.calls.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(timed.calls.length, atStop, 'stopped watchdog must not poll again');

  console.log('✅ 13. Esc 看门狗自愈：indicator 停止时仍轮询并自动重启、重启节流、holding/idle 暂停、按 Esc 触发 onHalt、连续失败退避后恢复、start/stop 幂等');
}

console.log('\n🎉 test:guard 全部通过');
