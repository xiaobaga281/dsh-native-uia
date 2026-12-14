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
import { AuditLog } from '../src/audit.js';
import { containsSensitiveText, redactSensitiveText } from '../src/redaction.js';

/** In-process child-process stand-in for deterministic LineDaemon lifecycle tests. */
function fakeProcessFactory() {
  const procs = [];
  function spawnImpl() {
    const proc = new EventEmitter();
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
  clearSessionApprovals(agentA);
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
    confirmHighRisk(dummyCtx, { method: 'click', params: { x: 1, y: 1 } }, { halted: true }),
    (err) => err.code === 'HALTED_BY_USER',
  );
  assert.equal(await confirmHighRisk(dummyCtx, { method: 'getApp', params: { id: 'cmd.exe' } }, { halted: true }), true);
  await assert.rejects(
    confirmHighRisk(dummyCtx, { method: 'launchApp', params: { appHandle: 'opaque-handle' } }, {
      halted: true,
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
  // Benign text in sensitive targetApp "WeChat" prompts once for custom_app:wechat
  assert.equal(await confirmHighRisk(customCtx, { method: 'click', params: { x: 10, y: 10 } }, { agent: agentCustom, ...rules }), true);
  assert.equal(customPrompts, 2);
  // Different sensitive app "Alipay" must still prompt (isolated grantKey)
  assert.equal(await confirmHighRisk(customCtx, { method: 'click', params: { x: 10, y: 10 } }, { agent: agentCustom, customKeywords: ['转账'], customApps: ['alipay', 'wechat'], targetApp: 'Alipay' }), true);
  assert.equal(customPrompts, 3);
  clearSessionApprovals();
  console.log('✅ 7. getApp 不误拦、halted 闩锁拦截、自定义敏感词与敏感应用（按条目隔离授权）');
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
  assert.deepEqual(heldModifiersFor(agent), ['shift']);
  assert.equal(await confirmHighRisk(ctx, { method: 'pressKey', params: { key: 'Delete' } }, { agent }), true);
  assert.equal(prompts, 1, 'held Shift + plain pressKey Delete must prompt');
  assert.equal(await confirmHighRisk(ctx, { method: 'sendKeyEvent', params: { key: 'Shift', direction: 'up' } }, { agent }), true);
  assert.deepEqual(heldModifiersFor(agent), []);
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
  assert.equal(r2.cached, true);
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
  vision.dispose();
  console.log('✅ 8. VisionDaemon 帧缓存命中/失效、formatOcrRows 区域裁剪（像素/相对）、LineDaemon 空闲回收与超时代际隔离');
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

    const { parseRegionSpec, pruneCaptures, registerYupingTools } = await import(`../src/yuping-tools.js?t=${Date.now()}`);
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
              ? { id: 'app-id', name: 'Notepad' }
              : undefined
          ),
        }
        : undefined),
      tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
      systemPrompt: { section: () => () => {} },
    };
    const disposeMockTools = registerYupingTools(mockCtx, {
      vision: {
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
      captureWindow: async () => {
        captureCount += 1;
        return {
          ok: true,
          method: 'wgc',
          width: 1000,
          height: 500,
          imageWidth: 1000,
          imageHeight: 500,
          pngBase64: captureCount >= 3 ? 'changed-frame' : 'same-frame',
          ms: 1,
        };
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
    assert(found.includes('UIA 快照命中'), 'find must search the recent UIA snapshot');
    assert(found.includes('Button OK'), 'find must expose the matching UIA line');
    assert(found.includes('score='), 'find must rank OCR candidates');
    const waited = await defs2.computer_wait.execute({
      appHandle: 'approved-handle',
      windowId: '42',
      until: 'text',
      text: 'Done',
      timeoutMs: 800,
      intervalMs: 100,
    }, execution);
    assert(waited.includes('已检测到文字 "Done"'), 'wait must resolve when text arrives');
    assert.equal(captureCount, 3, 'wait should capture until the frame changes');
    assert.equal(ocrCalls, 2, 'unchanged frame must skip expensive OCR');
    disposeMockTools2();
    console.log('✅ 9. 活跃应用笔记/配方优先排序、未填参数校验、复用计数、parseRegionSpec、OCR 工具授权与截图保留上限');
  } finally {
    hook.deregister();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('\n🎉 test:guard 全部通过');
