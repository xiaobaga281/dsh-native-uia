#!/usr/bin/env node
/**
 * Permission-gate regression: boots the REAL apply() with a fake host, but never lets the
 * dashboard listen or the worker spawn. Each case drives the public tool surface, so the state
 * machine and the spoken sentence are checked together instead of as separate string gates.
 *
 * Run it with the host-SDK resolve hook:
 *   node --experimental-loader ./scripts/lib/dsh-tools-stub.mjs scripts/regression-permission.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.js';
import { DISARMED_MSG } from '../src/tools/runtime.js';

let passed = 0;
let failed = 0;
const cases = [];

function test(name, fn) {
  cases.push({ name, fn });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function boot(userQuestions, config = {}) {
  const tools = new Map();
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-uia-permission-'));
  const ctx = {
    get(name) {
      return name === 'userQuestions' ? userQuestions : undefined;
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    systemPrompt: { section: () => () => {} },
    // Do not run the activation effect: it would bind the dashboard and warm the worker. The
    // tools are registered before the effect, which is all this test needs.
    effect: () => () => {},
  };
  apply(ctx, { dataDir, dashboardPort: 0, ...config });
  const defaultAgent = { sessionId: 'session-default' };
  return {
    call(name, args, execOverride = {}) {
      const tool = tools.get(name);
      assert(tool, `tool ${name} was not registered`);
      return tool.execute(args, {
        agent: defaultAgent,
        signal: new AbortController().signal,
        ...execOverride,
      });
    },
    cleanup() {
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('missing question seam: a wrong phrase is refused, then “我允许” arms exactly once', async () => {
  const gate = boot(undefined);
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许你控制' }), /需要用户明确说出「我允许」/);
    assert.match(await gate.call('computer_authorize', { phrase: '「我 允许」' }), /已启用/);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已启用/);
  } finally {
    gate.cleanup();
  }
});

test('an explicit card rejection stays final; the spoken path cannot override it', async () => {
  let asked = 0;
  const gate = boot({
    ask: async () => {
      asked += 1;
      return { answers: [{ selected: ['拒绝'] }] };
    },
  });
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.equal(asked, 1);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已经在授权卡上拒绝/);
  } finally {
    gate.cleanup();
  }
});

test('an aborted card (ASK_ABORTED) is the timed-out path; the sentence arms it', async () => {
  const gate = boot({
    ask: async () => {
      const error = new Error('tool call aborted');
      error.code = 'ASK_ABORTED';
      throw error;
    },
  });
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已启用/);
  } finally {
    gate.cleanup();
  }
});

test('a live pending card refuses the spoken path; an empty answer later opens it', async () => {
  let resolveAsk;
  const gate = boot({
    ask: () => new Promise((resolve) => {
      resolveAsk = resolve;
    }),
  });
  try {
    const pending = gate.call('computer_launch', { app: 'notepad' });
    await tick();
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /正在等待回答或已给出结果/);
    resolveAsk({ answers: [{ selected: [] }] });
    assert.equal(await pending, DISARMED_MSG);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已启用/);
  } finally {
    gate.cleanup();
  }
});

test('a card answer of 允许 arms without the spoken phrase', async () => {
  const gate = boot({
    ask: async () => ({ answers: [{ selected: ['允许'] }] }),
  });
  try {
    // An invalid window keeps this from calling the worker once the gate opens.
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }), /不在当前窗口列表/);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已启用/);
  } finally {
    gate.cleanup();
  }
});

test('a custom non-allow card answer is a refusal; the spoken path stays locked', async () => {
  const gate = boot({
    ask: async () => ({ answers: [{ selected: ['不允许'] }] }),
  });
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已经在授权卡上拒绝/);
  } finally {
    gate.cleanup();
  }
});

test('a synchronous ask failure is a no-card outcome; the sentence arms it', async () => {
  const gate = boot({
    ask: () => {
      throw new Error('NO_PROVIDER');
    },
  });
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已启用/);
  } finally {
    gate.cleanup();
  }
});

test('disarmed pointer/keyboard/clipboard delivery tools return DISARMED_MSG cleanly without spawning worker', async () => {
  const gate = boot({
    ask: async () => ({ answers: [{ selected: ['拒绝'] }] }),
  });
  try {
    assert.equal(await gate.call('computer_click', { windowId: 'w1', x: 10, y: 10 }), DISARMED_MSG);
    assert.equal(await gate.call('computer_type', { text: 'hello' }), DISARMED_MSG);
    assert.equal(await gate.call('computer_key', { keys: 'enter' }), DISARMED_MSG);
    assert.equal(await gate.call('computer_mouse', { action: 'position' }), DISARMED_MSG);
    assert.equal(await gate.call('computer_clipboard', { op: 'write', text: 'abc' }), DISARMED_MSG);
  } finally {
    gate.cleanup();
  }
});

test('switching to a new conversation re-asks instead of inheriting allow or reject from an earlier conversation', async () => {
  const askedFor = [];
  const gate = boot({
    ask: async ({ agent }) => {
      askedFor.push(agent.sessionId);
      if (agent.sessionId === 'conv-A') return { answers: [{ selected: ['允许'] }] };
      if (agent.sessionId === 'conv-B') return { answers: [{ selected: ['拒绝'] }] };
      return { answers: [{ selected: ['允许'] }] };
    },
  });
  try {
    const convA = { agent: { sessionId: 'conv-A' } };
    const convB = { agent: { sessionId: 'conv-B' } };
    const convC = { agent: { sessionId: 'conv-C' } };
    // Conversation A allows once and stays armed without re-asking
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convA), /不在当前窗口列表/);
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convA), /不在当前窗口列表/);
    assert.deepEqual(askedFor, ['conv-A']);
    // Conversation B does NOT inherit A's allow; it asks fresh and rejects
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, convB), DISARMED_MSG);
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, convB), DISARMED_MSG);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }, convB), /已经在授权卡上拒绝/);
    assert.deepEqual(askedFor, ['conv-A', 'conv-B']);
    // Conversation C does NOT inherit B's reject; it asks fresh and allows
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convC), /不在当前窗口列表/);
    assert.deepEqual(askedFor, ['conv-A', 'conv-B', 'conv-C']);
    // Conversation A is still armed without re-asking
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convA), /不在当前窗口列表/);
    assert.deepEqual(askedFor, ['conv-A', 'conv-B', 'conv-C']);
  } finally {
    gate.cleanup();
  }
});

test('distinct agent objects without sessionId stay isolated via WeakMap identity', async () => {
  let asks = 0;
  const agent1 = { id: 'default' };
  const agent2 = { id: 'default' };
  const gate = boot({
    ask: async ({ agent }) => {
      asks += 1;
      return { answers: [{ selected: [agent === agent1 ? '允许' : '拒绝'] }] };
    },
  });
  try {
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, { agent: agent1 }), /不在当前窗口列表/);
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, { agent: agent1 }), /不在当前窗口列表/);
    assert.equal(asks, 1);
    // Distinct agent instance with the same generic template id still gets its own prompt
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, { agent: agent2 }), DISARMED_MSG);
    assert.equal(asks, 2);
  } finally {
    gate.cleanup();
  }
});

test('spoken computer_authorize arms ONLY the calling conversation', async () => {
  const gate = boot(undefined);
  const convA = { agent: { sessionId: 'spoken-A' } };
  const convB = { agent: { sessionId: 'spoken-B' } };
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, convA), DISARMED_MSG);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }, convA), /已启用/);
    // convA is armed, convB stays disarmed
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convA), /不在当前窗口列表/);
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, convB), DISARMED_MSG);
  } finally {
    gate.cleanup();
  }
});

test('after rejecting in a conversation, a later request re-prompts and can arm cleanly (while immediate burst does not nag)', async () => {
  let asks = 0;
  const gate = boot({
    ask: async () => {
      asks += 1;
      // 1st prompt: user rejects; 2nd prompt later: user approves
      return { answers: [{ selected: [asks === 1 ? '拒绝' : '允许'] }] };
    },
  }, { rejectCooldownMs: 30 });
  try {
    // 1st ask -> rejected
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.equal(asks, 1);
    // Immediate retry within cooldown -> suppressed, no nagging popup
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.equal(asks, 1);
    // Spoken fallback still stays locked while the card is available
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已经在授权卡上拒绝/);
    // Later in the SAME conversation (cooldown elapsed) -> card pops up cleanly again and user approves!
    await new Promise((r) => setTimeout(r, 45));
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }), /不在当前窗口列表/);
    assert.equal(asks, 2);
    // Once approved, subsequent calls in the same conversation do NOT re-prompt
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }), /不在当前窗口列表/);
    assert.equal(asks, 2);
  } finally {
    gate.cleanup();
  }
});

test('a new turnId in the same conversation re-prompts immediately after an earlier rejection, while same turnId never nags', async () => {
  let asks = 0;
  const gate = boot({
    ask: async () => {
      asks += 1;
      return { answers: [{ selected: [asks === 1 ? '拒绝' : '允许'] }] };
    },
  }, { rejectCooldownMs: 60000 });
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, { turnId: 'turn-1' }), DISARMED_MSG);
    assert.equal(asks, 1);
    // Same turnId: suppressed (even if model retries)
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, { turnId: 'turn-1' }), DISARMED_MSG);
    assert.equal(asks, 1);
    // User sends a new turn asking to control: re-prompts IMMEDIATELY without waiting for cooldown
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, { turnId: 'turn-2' }), /不在当前窗口列表/);
    assert.equal(asks, 2);
  } finally {
    gate.cleanup();
  }
});

test('completing a control run via computer_done resets authorization so the next run pops up a fresh permission card', async () => {
  let asks = 0;
  const gate = boot({
    ask: async () => {
      asks += 1;
      // Run 1: allow; Run 2: reject; Run 3: allow
      return { answers: [{ selected: [asks === 2 ? '拒绝' : '允许'] }] };
    },
  }, { rejectCooldownMs: 25 });
  try {
    // Run 1: first delivery pops card once, subsequent deliveries inside the same run do NOT re-prompt
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }), /不在当前窗口列表/);
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }), /不在当前窗口列表/);
    assert.equal(asks, 1);

    // Run 1 completes cleanly -> resets authorization
    assert.match(await gate.call('computer_done', { summary: '第 1 轮完成', outcome: 'done' }), /已完成/);

    // Run 2 starts -> MUST pop up a fresh permission card (user rejects Run 2)
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.equal(asks, 2);

    // Run 3 after brief cooldown -> pops up again and user allows
    await new Promise((r) => setTimeout(r, 40));
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }), /不在当前窗口列表/);
    assert.equal(asks, 3);
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }), /不在当前窗口列表/);
    assert.equal(asks, 3);
  } finally {
    gate.cleanup();
  }
});

test('ending a run in conversation A disarms ONLY conversation A without disturbing conversation B', async () => {
  const askedFor = [];
  const gate = boot({
    ask: async ({ agent }) => {
      askedFor.push(agent.sessionId);
      return { answers: [{ selected: ['允许'] }] };
    },
  });
  const convA = { agent: { sessionId: 'run-A' } };
  const convB = { agent: { sessionId: 'run-B' } };
  try {
    // Both A and B authorize their own active runs
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convA), /不在当前窗口列表/);
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convB), /不在当前窗口列表/);
    assert.deepEqual(askedFor, ['run-A', 'run-B']);

    // A completes its run -> A is disarmed, B remains armed for its in-progress run
    await gate.call('computer_done', { summary: 'A 完成' }, convA);
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convB), /不在当前窗口列表/);
    assert.deepEqual(askedFor, ['run-A', 'run-B']);

    // A starts a new run -> pops up a fresh authorization card for A
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }, convA), /不在当前窗口列表/);
    assert.deepEqual(askedFor, ['run-A', 'run-B', 'run-A']);
  } finally {
    gate.cleanup();
  }
});

test('calling computer_done(outcome:blocked) right after a card rejection preserves same-turn anti-nag and spoken-bypass lock', async () => {
  let asks = 0;
  const gate = boot({
    ask: async () => {
      asks += 1;
      return { answers: [{ selected: ['拒绝'] }] };
    },
  }, { rejectCooldownMs: 60000 });
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, { turnId: 'turn-deny' }), DISARMED_MSG);
    assert.equal(asks, 1);
    // Model reports blocked via computer_done after user rejected
    assert.match(await gate.call('computer_done', { outcome: 'blocked', reason: '用户拒绝授权' }, { turnId: 'turn-deny' }), /受阻未完成/);
    // Same turn still suppresses nag and keeps spoken fallback locked
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }, { turnId: 'turn-deny' }), DISARMED_MSG);
    assert.equal(asks, 1);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }, { turnId: 'turn-deny' }), /已经在授权卡上拒绝/);
  } finally {
    gate.cleanup();
  }
});

test('spoken computer_authorize is also scoped to one run and resets after computer_done', async () => {
  const gate = boot(undefined);
  try {
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
    assert.match(await gate.call('computer_authorize', { phrase: '我允许' }), /已启用/);
    assert.match(await gate.call('computer_window', { windowId: 'missing', action: 'activate' }), /不在当前窗口列表/);
    // Finish run 1 -> spoken grant resets too
    await gate.call('computer_done', { summary: '口头授权轮次结束' });
    assert.equal(await gate.call('computer_launch', { app: 'notepad' }), DISARMED_MSG);
  } finally {
    gate.cleanup();
  }
});

for (const item of cases) {
  try {
    await item.fn();
    passed += 1;
    console.log(`PASS ${item.name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${item.name}`);
    console.error(`     ${error?.stack ?? error}`);
  }
}

console.log(`\n${passed}/${cases.length} permission regressions passed`);
process.exit(failed > 0 ? 1 : 0);
