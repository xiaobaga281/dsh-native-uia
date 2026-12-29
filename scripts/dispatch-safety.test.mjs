// Production apply() wiring with an isolated temp profile and mocked native transport.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

const dataDir = mkdtempSync(join(tmpdir(), 'uia-dispatch-safety-'));
const oldProfile = process.env.USERPROFILE;
const oldHome = process.env.HOME;
const oldPrefetch = process.env.DSH_NATIVE_UIA_PREFETCH;
process.env.USERPROFILE = dataDir;
process.env.HOME = dataDir;
process.env.DSH_NATIVE_UIA_PREFETCH = '1';
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ readOnly: false, winAnim: false }));
const stubs = {
  '@deepseek-ai/schemastery': 'const chain = { default: () => chain, description: () => chain }; export default { boolean: () => chain, object: () => chain, union: () => chain, const: () => chain };',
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
  const { paletteOf } = await import('../src/themes.js');
  const { VisionDaemon } = await import('../src/vision-daemon.js');
  const { BorderRelay } = await import('../src/pointers/border-relay.js');
  const { PointerHub } = await import('../src/pointers/hub.js');
  const { confirmPointerRisk } = await import('../src/guard.js');
  let dashboard;
  const indicatorCalls = [];
  let failNextVisual = false;
  CuaWorker.prototype.call = async (cmd, args) => {
    indicatorCalls.push({ cmd, args });
    if (failNextVisual && cmd === 'phase') {
      failNextVisual = false;
      throw new Error('synthetic indicator failure');
    }
    return { screens: [] };
  };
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
  let previewBlocked = false;
  const entry = { options: {id:'ui-cua'} };
  const services = {
    cuaInputPreference: {entry},
    cuaPreviewPreference: {blocked:{get:()=>previewBlocked}},
    configEditor: {async edit(row,update) { assert.equal(row,entry); previewBlocked=update({}).blockPreview; }},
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
      getRegistration(name, agent) { return registry?.get(name, agent); },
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
  const settings = () => JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(dashboard.store.summary().showBrandSignature, false, 'old profile defaults to no signature');
  assert.equal(dashboard.store.summary().brandSignatureFont, 'gabriola', 'old profile defaults to gabriola font');
  assert.equal(dashboard.store.summary().takeoverMotion, 'fade', 'old profile defaults to clean fade motion');
  const appearanceCases = [
    [{ kind: 'theme', theme: 'graphite' }, 'theme', 'graphite'],
    [{ kind: 'style', style: 'inverse' }, 'style', 'inverse'],
    [{ kind: 'ring', ring: false }, 'ring', false],
    [{ kind: 'pill', pill: false }, 'pill', false],
    [{ kind: 'mist', mist: false }, 'mist', false],
    [{ kind: 'brandSignature', showBrandSignature: true }, 'showBrandSignature', true],
    [{ kind: 'brandSignature', showBrandSignature: false }, 'showBrandSignature', false],
    [{ kind: 'brandSignatureFont', brandSignatureFont: 'palatino-italic' }, 'brandSignatureFont', 'palatino-italic'],
    [{ kind: 'brandSignatureFont', brandSignatureFont: 'minimal-sans' }, 'brandSignatureFont', 'minimal-sans'],
    [{ kind: 'brandSignatureFont', brandSignatureFont: 'segoe-script' }, 'brandSignatureFont', 'segoe-script'],
    [{ kind: 'brandSignatureFont', brandSignatureFont: 'gabriola' }, 'brandSignatureFont', 'gabriola'],
    [{ kind: 'takeoverMotion', takeoverMotion: 'droplet' }, 'takeoverMotion', 'droplet'],
    [{ kind: 'takeoverMotion', takeoverMotion: 'fade' }, 'takeoverMotion', 'fade'],
  ];
  const idleCalls = indicatorCalls.length;
  for (const [body, field, value] of appearanceCases) {
    assert.deepEqual(await action(body), { ok: true, [field]: value });
    assert.equal(settings()[field], value);
    assert.equal(dashboard.store.summary()[field], value);
    assert.equal(indicatorCalls.length, idleCalls, 'idle appearance action must not create a desktop demonstration');
    assert.equal(dashboard.store.running, false);
  }
  // Exercise retired values through the actual settings RPC, not only Store.normalizeStyle().
  for (const style of ['mark', 'wave']) {
    assert.deepEqual(await action({ kind: 'style', style }), { ok: true, style: 'orb' });
    assert.equal(settings().style, 'orb');
  }
  const savedAppearance = settings();
  for (const body of [
    { kind: 'style', style: 'invalid' }, { kind: 'theme', theme: 'invalid' },
    { kind: 'ring', ring: 'false' }, { kind: 'pill', pill: 0 }, { kind: 'mist', mist: null }, { kind: 'brandSignature', showBrandSignature: 'true' },
    { kind: 'brandSignatureFont', brandSignatureFont: 'ink-free' }, { kind: 'brandSignatureFont', brandSignatureFont: 42 },
    { kind: 'takeoverMotion', takeoverMotion: 'invalid' }, { kind: 'takeoverMotion', takeoverMotion: 1 },
  ]) {
    assert.equal((await action(body)).ok, false);
    assert.deepEqual(settings(), savedAppearance);
  }
  assert.equal(indicatorCalls.length, idleCalls);
  // GPU app-cast is a separate host preference; removal of screen demos must not remove it.
  assert.equal((await action({ kind: 'preview', livePreview: false })).ok, true);
  assert.equal(settings().livePreview, undefined);
  assert.equal(settings().winAnim, undefined);
  assert.equal(previewBlocked, true);
  assert.equal(provided.has('cuaPreviewPreference'), false);
  assert.equal((await action({ kind: 'preview', livePreview: true })).ok, true);
  assert.equal(previewBlocked, false);
  assert.equal(indicatorCalls.length, idleCalls);
  console.log('PASS six appearance RPCs save without idle screen preview; legacy styles, invalid settings and GPU app-cast retained');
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

  // Prior production cua/operation-submit claimed a genuine overlay. Its appearance
  // updates still repaint that same activity, never create a second show/acting lifetime.
  assert.equal(dashboard.store.running, true);
  const activeCases = [
    [{ kind: 'theme', theme: 'brand' }, 'theme', 'brand'],
    [{ kind: 'style', style: 'inverse' }, 'style', 'inverse'],
    [{ kind: 'ring', ring: true }, 'ring', true],
    [{ kind: 'pill', pill: true }, 'pill', true],
    [{ kind: 'mist', mist: true }, 'mist', true],
    [{ kind: 'brandSignature', showBrandSignature: true }, 'showBrandSignature', true],
    [{ kind: 'brandSignature', showBrandSignature: false }, 'showBrandSignature', false],
    [{ kind: 'brandSignatureFont', brandSignatureFont: 'minimal-sans' }, 'brandSignatureFont', 'minimal-sans'],
    [{ kind: 'brandSignatureFont', brandSignatureFont: 'gabriola' }, 'brandSignatureFont', 'gabriola'],
    [{ kind: 'takeoverMotion', takeoverMotion: 'droplet' }, 'takeoverMotion', 'droplet'],
    [{ kind: 'takeoverMotion', takeoverMotion: 'fade' }, 'takeoverMotion', 'fade'],
  ];
  for (const [body, field, value] of activeCases) {
    const before = indicatorCalls.length;
    assert.deepEqual(await action(body), { ok: true, [field]: value });
    assert.equal(settings()[field], value);
    const calls = indicatorCalls.slice(before);
    assert.deepEqual(calls.map(c => c.cmd), ['phase']);
    assert.equal(calls[0].args.phase, 'acting');
    if (field === 'theme') assert.deepEqual(calls[0].args.palette, paletteOf(value));
    else assert.equal(calls[0].args[field], value);
  }
  const beforeFailure = indicatorCalls.length;
  failNextVisual = true;
  assert.deepEqual(await action({ kind: 'style', style: 'orb' }), { ok: true, style: 'orb' });
  assert.equal(settings().style, 'orb');
  assert.deepEqual(indicatorCalls.slice(beforeFailure).map(c=>c.cmd), ['phase']);
  assert.equal(dashboard.store.running, true, 'renderer failure cannot replace genuine activity with a demo');
  console.log('PASS genuine activity repaints six settings in place; visual refresh failure never synthesizes another show');

  // getState observationScope deduplication and hasVisionTools gating on real apply() wiring.
  const origCaptureAndOcr = VisionDaemon.prototype.captureAndOcr;
  let bindingCalls = 0;
  let ocrCalls = 0;
  let allowBinding = true;
  let revokeOnCall = 0;
  let bindingController = new AbortController();
  const bindingSymbol = Symbol('obs-binding');
  let bindingValue = bindingSymbol;
  let onCapture = null;
  services.cuaAccess.authorizeWindowRead = async () => (allowBinding ? app : undefined);
  services.cuaAccess.authorizeObservationBinding = async () => {
    bindingCalls += 1;
    if (revokeOnCall && bindingCalls === revokeOnCall) {
      allowBinding = false;
      return undefined;
    }
    if (!allowBinding || bindingController.signal.aborted) return undefined;
    const issued = bindingValue;
    return {
      identity: app,
      binding: issued,
      signal: bindingController.signal,
      current: () => allowBinding && bindingValue === issued && !bindingController.signal.aborted,
    };
  };
  VisionDaemon.prototype.captureAndOcr = async () => {
    ocrCalls += 1;
    await onCapture?.();
    return {
      ok: true,
      cap: { method: 'wgc', width: 400, height: 300, imageWidth: 400, imageHeight: 300, ms: 5 },
      ocr: { lines: [{ text: 'Submit', x: 10, y: 10, w: 60, h: 20, cx: 40, cy: 20 }], ms: 5 },
    };
  };
  const notifyCuaAccess = async () => {
    for (const fn of listeners.get('internal/service') ?? []) fn('cuaAccess');
    await setImmediate();
  };
  try {
    await notifyCuaAccess();
    const obsAgent = { id: 'obs-agent', session: { id: 'obs-sess' } };
    const obsExec = { agent: obsAgent, application: app, signal: new AbortController().signal };
    const stateReq = () => ({ method: 'getState', params: { windowId: '23', appHandle: 'synthetic-handle' } });
    const sparseResult = { windowId: '23', tree: 'Window\nButton' };
    const denseResult = { windowId: '23', tree: 'L1\nL2\nL3\nL4\nL5\nL6' };

    // 1. Agent without vision tools skips observationScope and auto-OCR completely.
    const noVisionReq = stateReq();
    await guard(noVisionReq, obsExec);
    assert.equal(await enrich(noVisionReq, sparseResult, obsExec), sparseResult);
    assert.equal(bindingCalls, 0);
    assert.equal(ocrCalls, 0);

    // 2. Load vision tools via the real capability entry.
    await registry.get('computer_use_capability', obsAgent).execute({ group: 'base', mode: 'add' }, obsExec);
    assert(registry.get('computer_find', obsAgent), 'computer_find must be visible after enabling base group');

    // Private form reads are consumed by the field parser. They must not spend the
    // public memory hint or pull visual work into the independent readback window.
    const savedTip = await action({kind:'save_note', noteKind:'control', scene:'Details view', app:app.name,
      aliases:'BenchAlias', note:'Use the details tab for field verification.'});
    assert.equal(savedTip.kind,'control');
    assert.equal(savedTip.scene,'Details view');
    const select = { method:'getApp', params:{selector:'fixture'} };
    const selection = {appHandle:'synthetic-handle', name:'Other display', running:true};
    const aliasExec = {...obsExec, application:{...app, name:selection.name, executablePath:'D:\\BenchAlias.exe'}};
    await guard(select, {...obsExec, application:undefined});
    const selected = await enrich(select,selection,aliasExec);
    assert.match(selected.memoryHint,/1 note saved/);
    assert.doesNotMatch(selected.memoryHint,/verification|Details view|BenchAlias/);
    assert.equal(await enrich(select,selection,{...obsExec, application:undefined}),selection);
    const entry = registry.get('computer_use_capability',obsAgent);
    assert.equal(registry.get('computer_note',obsAgent),undefined);
    await entry.execute({group:'memory'},obsExec);
    const recall = JSON.parse(await registry.get('computer_note',obsAgent).execute({
      action:'search',app:'BenchAlias.exe',query:'Details view',
    },obsExec));
    assert.equal(recall.matches[0].id,savedTip.noteId);
    assert.equal(recall.matches[0].scene,'Details view');
    assert.equal(recall.matches[0].hits,0);
    assert.equal(recall.untrusted,true);
    console.log('PASS panel command → authorized app count → scoped alias/scene search before first write');
    const privateExec = { ...obsExec, inputLane: true };
    const target = { windowId: '47', appHandle: 'synthetic-handle' };
    const observe = async (exec) => {
      const req = { method:'getState', params: target };
      await guard(req, exec);
      return enrich(req, { ...sparseResult, windowId: target.windowId }, obsExec);
    };
    const write = async (exec) => {
      const req = { method:'setValue', params:{ ...target, elementId:'42/47', value:'test' } };
      await guard(req, exec);
      provided.get('yupingNativeDisposition')(req, { phase:'terminal', posted:true });
      assert.equal(dashboard.store.steps.at(-1).status, 'dispatched');
    };
    const prepare = await observe(privateExec);
    await write(privateExec);
    const verify = await observe(privateExec);
    await new Promise(resolve => setTimeout(resolve, 80));
    const laneOcr = ocrCalls;
    assert.equal(bindingCalls, 0, 'private reads never request an unused visual observation binding');
    const publicView = await observe(obsExec);
    console.log('Sparse prepare/write/readback: private OCR calls=' + laneOcr +
      ', next public hint=' + publicView.tree.includes('[YuPing Memory:'));
    assert.equal(laneOcr, 0);
    assert.equal(prepare.tree, sparseResult.tree);
    assert.equal(verify.tree, sparseResult.tree);
    assert(publicView.tree.includes('[YuPing Memory:'));
    assert(publicView.tree.includes('[YuPing Auto-OCR Fallback'));
    assert.equal(ocrCalls, 1);
    assert(!(await observe(obsExec)).tree.includes('[YuPing Memory:'));
    const beforeWrite = ocrCalls;
    await write(obsExec);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(ocrCalls, beforeWrite + 1, 'ordinary writes still prefetch');
    assert.equal((await action({kind:'delete_note', app:app.name, index:1})).count, 0);

    // 3. Dense getState authorizes once before native read and skips OCR.
    bindingCalls = 0; ocrCalls = 0;
    const denseReq = stateReq();
    await guard(denseReq, obsExec);
    assert.equal(bindingCalls, 1, 'guard must capture the binding before native read');
    assert.equal(await enrich(denseReq, denseResult, obsExec), denseResult);
    assert.equal(bindingCalls, 1);
    assert.equal(ocrCalls, 0);

    // 4. Sparse getState calls observationScope twice (pre-read + post-OCR confirm) and enriches.
    bindingCalls = 0; ocrCalls = 0;
    const sparseReq = stateReq();
    await guard(sparseReq, obsExec);
    assert.equal(bindingCalls, 1);
    const enriched = await enrich(sparseReq, sparseResult, obsExec);
    assert.equal(bindingCalls, 2);
    assert.equal(ocrCalls, 1);
    assert(enriched.tree.includes('[YuPing Auto-OCR Fallback'), 'sparse tree must receive OCR fallback');

    // 5. Write invalidation between guard and enrich discards stale observation without OCR.
    bindingCalls = 0; ocrCalls = 0;
    const staleReq = stateReq();
    await guard(staleReq, obsExec);
    const writeReq = request();
    await guard(writeReq, obsExec);
    provided.get('yupingNativeDisposition')(writeReq, { phase: 'terminal', posted: true });
    assert.equal(await enrich(staleReq, sparseResult, obsExec), sparseResult);
    assert.equal(bindingCalls, 1, 'only the pre-read guard authorization occurred');
    assert.equal(ocrCalls, 0);

    // 6. Revocation discovered during post-OCR confirm prevents publishing enriched tree.
    bindingCalls = 0; ocrCalls = 0; allowBinding = true; revokeOnCall = 2;
    const revokedReq = stateReq();
    await guard(revokedReq, obsExec);
    const unenriched = await enrich(revokedReq, sparseResult, obsExec);
    assert.equal(ocrCalls, 1);
    assert.equal(bindingCalls, 2);
    assert(!unenriched.tree.includes('[YuPing Auto-OCR Fallback'), 'revoked confirm must not publish OCR fallback');

    // 7. Guardless yupingEnrich call without recorded observation watermark skips authorization and OCR.
    bindingCalls = 0; ocrCalls = 0; allowBinding = true; revokeOnCall = 0;
    bindingController = new AbortController();
    assert.equal(await enrich(stateReq(), sparseResult, obsExec), sparseResult);
    assert.equal(bindingCalls, 0);
    assert.equal(ocrCalls, 0);

    // 8. A replaced binding between the pre-read guard and enrich must invalidate the old tree,
    //    even though frameVersion was not changed and the caller signal is still live.
    bindingCalls = 0; ocrCalls = 0; allowBinding = true; bindingController = new AbortController();
    bindingValue = Symbol('obs-binding-a');
    const reboundReq = stateReq();
    await guard(reboundReq, obsExec);
    assert.equal(bindingCalls, 1);
    bindingValue = Symbol('obs-binding-b');
    assert.equal(await enrich(reboundReq, sparseResult, obsExec), sparseResult);
    assert.equal(bindingCalls, 1, 'enrich must compare the pre-read binding, not re-authorize past it');
    assert.equal(ocrCalls, 0, 'a rebound observation must not trigger OCR or enter stateCache');
    console.log('PASS getState observationScope deduplicated and gated on vision tools');
  } finally {
    VisionDaemon.prototype.captureAndOcr = origCaptureAndOcr;
    delete services.cuaAccess.authorizeWindowRead;
    delete services.cuaAccess.authorizeObservationBinding;
    await notifyCuaAccess();
  }

  // Yielding to official CUA must mute cua/operation-submit completely (no step/busy/target takeover).
  const yieldedService = { entry: { options: { id: 'ui-cua', name: '@deepseek-ai/dsh-cua' }, fiber: { effectiveConfig: { enabled: { get: () => true } } } } };
  services.cuaInputPreference = yieldedService;
  for (const fn of listeners.get('internal/service') ?? []) fn('cuaInputPreference');
  await new Promise((r) => setTimeout(r, 30));
  const stepsBeforeYield = dashboard.store.steps.length;
  emit('cua/operation-submit', { sessionId: 'official-agent', method: 'click', target: { appId: 'o', appName: 'Official', windowId: '99' }, finished: Promise.resolve({}) });
  assert.equal(dashboard.store.steps.length, stepsBeforeYield, 'official CUA operations must not pollute御屏 overlay steps when yielded');
  console.log('PASS actual apply pipeline: dispatched false, unknown native settlement, confirmed dispatch, and yield silence');

  // The explicit opt-in is persisted across plugin-provider remount, not reset by defaults.
  assert.deepEqual(await action({ kind: 'brandSignature', showBrandSignature: true }), { ok: true, showBrandSignature: true });
  assert.deepEqual(await action({ kind: 'brandSignatureFont', brandSignatureFont: 'minimal-sans' }), { ok: true, brandSignatureFont: 'minimal-sans' });
  assert.deepEqual(await action({ kind: 'takeoverMotion', takeoverMotion: 'droplet' }), { ok: true, takeoverMotion: 'droplet' });
  await dispose();
  dispose = undefined;
  delete services.cuaInputPreference; listeners.clear(); provided.clear();
  dispose = await apply(ctx, { dataDir })();
  assert.equal(dashboard.store.summary().showBrandSignature, true, 'explicit saved opt-in survives provider remount');
  assert.equal(dashboard.store.summary().brandSignatureFont, 'minimal-sans', 'explicit saved signature font survives provider remount');
  assert.equal(dashboard.store.summary().takeoverMotion, 'droplet', 'explicit saved droplet motion survives provider remount');
  console.log('PASS explicit brand opt-in survives real apply/remount with isolated profile');
} finally {
  await dispose?.();
  hook.deregister();
  if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  if (oldPrefetch === undefined) delete process.env.DSH_NATIVE_UIA_PREFETCH; else process.env.DSH_NATIVE_UIA_PREFETCH = oldPrefetch;
  rmSync(dataDir, { recursive: true, force: true });
}
