// Production apply() wiring with an isolated temp profile and mocked native transport.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

const dataDir = mkdtempSync(join(tmpdir(), 'uia-dispatch-safety-'));
const oldProfile = process.env.USERPROFILE;
const oldHome = process.env.HOME;
process.env.USERPROFILE = dataDir;
process.env.HOME = dataDir;
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ readOnly: false, winAnim: false }));
const stubs = {
  '@deepseek-ai/schemastery': 'const chain = { default: () => chain, description: () => chain }; export default { object: () => chain, union: () => chain, const: () => chain };',
  '@deepseek-ai/dsh-tools': 'export function defineTool(def) { return def; }',
  '@deepseek-ai/dsh-user-questions': 'export class UserQuestionError extends Error {}',
  '../kernel/computer-use/lib/index.js': 'export default {}',
  '../kernel/cua-windows/lib/index.js': 'export function apply() {}',
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(stubs, specifier)) return { shortCircuit: true, url: 'uia-stub:' + specifier };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith('uia-stub:')) return { shortCircuit: true, format: 'module', source: stubs[url.slice(9)] };
    return next(url, context);
  },
});

let dispose;
try {
  const { apply } = await import('../src/index.js');
  const { CuaWorker } = await import('../src/worker-client.js');
  const { Dashboard } = await import('../src/dashboard.js');
  const { VisionDaemon } = await import('../src/vision-daemon.js');
  const { BorderRelay } = await import('../src/pointers/border-relay.js');
  const { PointerHub } = await import('../src/pointers/hub.js');
  const { confirmPointerRisk } = await import('../src/guard.js');
  let dashboard;
  CuaWorker.prototype.call = async () => ({ screens: [] });
  VisionDaemon.prototype.prewarm = () => {};
  BorderRelay.prototype.attach = () => {};
  Dashboard.prototype.listen = async function () { dashboard = this; };
  let registry;
  const listeners = new Map();
  const provided = new Map();
  const asks = [];
  const settingsRevokes = [];
  const originalRevoke = PointerHub.prototype.revokeApplication;
  PointerHub.prototype.revokeApplication = async function (id, updateAuthority) {
    settingsRevokes.push(id);
    return originalRevoke.call(this, id, updateAuthority);
  };
  let authorityRevokes = 0;
  const services = {
    cuaAccess: { revoke: async () => { authorityRevokes += 1; } },
    userQuestions: { ask(request) {
      const answer = Promise.withResolvers();
      asks.push({ request, answer });
      return answer.promise;
    } },
  };
  const ctx = {
    get: (name) => services[name],
    provide: (name, value) => provided.set(name, value),
    effect: (callback) => callback,
    tools: {
      include(source) { registry=source; return () => { registry=undefined; }; },
      registered(name, agent) { return registry?.get(name, agent); },
      get(name, agent) { return registry?.get(name, agent); },
    },
    on: (name, callback) => {
      const set = listeners.get(name) ?? new Set();
      set.add(callback);
      listeners.set(name, set);
      return () => set.delete(callback);
    },
  };
  const emit = (name, event) => { for (const fn of listeners.get(name) ?? []) fn(event); };
  dispose = await apply(ctx, { dataDir })();
  assert(dashboard && registry?.get('computer_use_capability'));
  assert.equal(registry.get('computer_popup'), undefined, 'desktop gain is not exposed before explicit activation');
  const action = (body) => dashboard.commands.action(body);
  const guard = provided.get('yupingGuard');
  const enrich = provided.get('yupingEnrich');
  const app = { id: 'synthetic-app', name: 'Fixture Form' };
  const execution = { agent: { id: 'synthetic-agent' }, application: app, signal: new AbortController().signal };
  const request = () => ({ method: 'invoke', params: { windowId: '23', appHandle: 'synthetic-handle' } });
  const approveSession = { answers: [{ selected: ['本会话允许此类操作'] }] };
  await action({ kind: 'custom_guard', apps: ['Fixture Form'] });

  // A permission card admitted before readonly was toggled on must not be revived by toggling it back off.
  const deniedOnReadOnly = assert.rejects(guard(request(), execution), { code: 'READ_ONLY_MODE' });
  assert.equal(asks.length, 1);
  await action({ kind: 'read_only', readOnly: true });
  await action({ kind: 'read_only', readOnly: false });
  asks[0].answer.resolve(approveSession);
  await deniedOnReadOnly;

  // Real settings revoke path invalidates this guard generation before authority can return.
  const deniedOnRevoke = assert.rejects(guard(request(), execution), { code: 'CANCELLED' });
  assert.equal(asks.length, 2, 'approval from obsolete first card must not become a session grant');
  assert.deepEqual(await action({ kind: 'revoke_grant', id: app.id }), { ok: true });
  assert.deepEqual(settingsRevokes, [app.id]);
  assert.equal(authorityRevokes, 1);
  asks[1].answer.resolve(approveSession);
  await deniedOnRevoke;

  // Multiple matching rules compose. A remembered app grant must not swallow a new title rule.
  const testAgent = { id: 'popup-risk-fixture' };
  const single = { userQuestions: { ask: async () => approveSession } };
  await confirmPointerRisk({ get: (key) => single[key] }, { method: 'click' }, {
    agent: testAgent, application: app, customApps: ['Fixture Form'],
  });
  let titleAsked = false;
  await assert.rejects(confirmPointerRisk({ get: () => ({ ask: async (card) => {
    titleAsked = card.questions[0].detail.includes('restricted');
    return { answers: [{ selected: ['拒绝'] }] };
  } }) }, { method: 'click' }, {
    agent: testAgent, application: app, windowTitle: 'restricted form',
    customApps: ['Fixture Form'], customKeywords: ['restricted'],
  }), { code: 'USER_DENIED_HIGH_RISK' });
  assert(titleAsked);
  console.log('PASS late readonly/revoke cards and newly matched rule do not bypass guard');

  await action({ kind: 'custom_guard', apps: [], keywords: [] });
  const finishNative = async (evidence, code) => {
    const req = request();
    await guard(req, execution);
    const finished = Promise.withResolvers();
    emit('cua/operation-submit', {
      sessionId: execution.agent.id, method: req.method,
      target: { appId: app.id, appName: app.name, windowId: req.params.windowId },
      finished: finished.promise,
    });
    assert.equal(dashboard.store.steps.at(-1).status, 'running');
    finished.resolve({});
    await enrich(req, { dispatched: true }, execution);
    await setImmediate();
    assert.equal(dashboard.store.steps.at(-1).status, 'running', 'neither generic settlement nor enrichment can finish audit');
    const native = provided.get('yupingNativeDisposition');
    native(req, evidence, code);
    native(req, { phase: 'terminal', posted: true }, 'LATE_OR_DUPLICATE');
    return dashboard.store.steps.at(-1);
  };
  const failed = await finishNative({ phase: 'not-dispatched' }, 'NOT_SENT');
  assert.equal(failed.status, 'not-dispatched');
  const unknown = await finishNative({ phase: 'unknown' }, 'CANCELLED');
  assert.equal(unknown.status, 'unknown');
  const dispatched = await finishNative({ phase: 'terminal', posted: true });
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(dashboard.store.counters.actions, 1, 'only acknowledged dispatches count as actions');
  assert.notEqual(failed.id, unknown.id);
  const intercepted = request();
  await guard(intercepted, execution);
  provided.get('yupingNativeDisposition')(intercepted, { phase: 'not-dispatched', blocked: true }, 'SCENE_CHANGED');
  assert.equal(dashboard.store.steps.at(-1).status, 'blocked');
  assert.equal(dashboard.store.counters.actions, 1);
  const prepareOnly = request();
  await guard(prepareOnly, execution);
  const noDispatch = Promise.withResolvers();
  emit('cua/operation-submit', {
    sessionId: execution.agent.id, method: prepareOnly.method,
    target: { appId: app.id, appName: app.name, windowId: prepareOnly.params.windowId },
    finished: noDispatch.promise,
  });
  provided.get('yupingNativeDisposition')(prepareOnly, { phase: 'not-dispatched', blocked: true }, 'SCENE_REOBSERVE');
  noDispatch.reject(Object.assign(new Error('stale during native preparation'), { code: 'SCENE_REOBSERVE' }));
  await setImmediate();
  assert.equal(dashboard.store.steps.at(-1).status, 'blocked');
  assert.equal(dashboard.store.counters.actions, 1);
  const tail = (await dashboard.summaryExtra()).auditTail;
  assert.deepEqual(tail.slice(-2).map(({ decision, code }) => [decision, code]),
    [['blocked', 'SCENE_CHANGED'], ['blocked', 'SCENE_REOBSERVE']]);
  const audit = tail.filter((row) => ['not-dispatched', 'unknown', 'dispatched'].includes(row.outcome));
  assert.deepEqual(audit.map((row) => row.outcome), ['not-dispatched', 'unknown', 'dispatched']);
  assert.equal(audit[1].code, 'CANCELLED');
  assert.equal(audit[1].decision, 'unknown');
  assert.equal(new Set(audit.map((row) => row.operationId)).size, 3);

  // Yielding to official CUA must mute cua/operation-submit completely (no step/busy/target takeover).
  const yieldedService = { entry: { options: { id: 'ui-cua', name: '@deepseek-ai/dsh-cua' }, fiber: { effectiveConfig: { enabled: { get: () => true } } } } };
  services.cuaInputPreference = yieldedService;
  for (const fn of listeners.get('internal/service') ?? []) fn('cuaInputPreference');
  await new Promise((r) => setTimeout(r, 30));
  const stepsBeforeYield = dashboard.store.steps.length;
  emit('cua/operation-submit', { sessionId: 'official-agent', method: 'click', target: { appId: 'o', appName: 'Official', windowId: '99' }, finished: Promise.resolve({}) });
  assert.equal(dashboard.store.steps.length, stepsBeforeYield, 'official CUA operations must not pollute御屏 overlay steps when yielded');
  console.log('PASS actual apply pipeline: dispatched false, unknown native settlement, confirmed dispatch, and yield silence');
} finally {
  await dispose?.();
  hook.deregister();
  if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  rmSync(dataDir, { recursive: true, force: true });
}
