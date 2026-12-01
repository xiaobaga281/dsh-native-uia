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

function boot(userQuestions) {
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
  apply(ctx, { dataDir, dashboardPort: 0 });
  return {
    call(name, args) {
      const tool = tools.get(name);
      assert(tool, `tool ${name} was not registered`);
      return tool.execute(args, { agent: {}, signal: new AbortController().signal });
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
