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
import { classifyKeys, classifyLaunch, classifyCuaRequest, confirmHighRisk, clearSessionApprovals, POLICY } from '../src/guard.js';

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
assert.equal(classifyCuaRequest({ method: 'sendKeyEvent', params: { modifiers: ['Shift'], key: 'Delete' } }).category, 'delete');
assert.equal(classifyCuaRequest({ method: 'launchApp', params: { id: 'powershell.exe' } }).category, 'shell');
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

console.log('\n🎉 test:guard 全部通过');
