#!/usr/bin/env node
// Installed rc.4 Cordis + actual embedded Windows tool registration. The sole native request
// sink is intercepted; no Windows helper, window, profile, live input or desktop is used.
import { findHost, checkHostVersion } from './qa-host.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const archive = path.resolve(process.argv[2] || findHost());
if (!process.versions.electron) {
  process.stdout.write(execFileSync(path.resolve(archive, '..', '..', 'DeepSeek Harness.exe'),
    [fileURLToPath(import.meta.url), archive], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 20000,
    }));
} else {
  const base = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai');
  checkHostVersion(JSON.parse(fs.readFileSync(path.join(base, 'dsh-cua', 'package.json'), 'utf8')).version);
  const hostVersion = JSON.parse(fs.readFileSync(path.join(base, 'dsh-cua', 'package.json'), 'utf8')).version;
  const requireHost = createRequire(pathToFileURL(path.join(archive, 'dsh', 'package.json')));
  const shared = new URL('../kernel/cua/lib/index.js', import.meta.url).href;
  const kernelRoot = new URL('../kernel/', import.meta.url).href;
  const gainRoot = new URL('../src/', import.meta.url).href;
  const windowsProviderUrl = new URL('../kernel/cua-windows/lib/index.js', import.meta.url).href;
  globalThis.__sceneFixtureChannel = () => {
    const done = Promise.withResolvers();
    const stdout = new PassThrough();
    return {
      stdout,
      stdin: new Writable({ write(_chunk, _encoding, reply) { reply(); } }),
      done: done.promise,
      close: () => done.resolve(),
      waitForClose: () => done.promise,
    };
  };
  const hooks = registerHooks({
    resolve(spec, ctx, next) {
      return spec.startsWith('@deepseek-ai/') && (ctx.parentURL?.startsWith(kernelRoot)
        || (ctx.parentURL?.startsWith(gainRoot) && ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-ptc'].includes(spec)))
        ? { url: pathToFileURL(requireHost.resolve(spec)).href, shortCircuit: true }
        : next(spec, ctx);
    },
    load(url, ctx, next) {
      const loaded = next(url, ctx);
      if (url === windowsProviderUrl) {
        const original = String(loaded.source);
        const source = original.replace('(_owner, native) => runtime.connect({', '(_owner, native) => globalThis.__sceneFixtureChannel({')
          .replace('createInputChannel: (_owner,native)=>runtime.connect({', 'createInputChannel: (_owner,native)=>globalThis.__sceneFixtureChannel({');
        assert.notEqual(source, original, 'test requires the real provider with inert native channel only');
        return { ...loaded, source };
      }
      return url === shared ? { ...loaded, source: String(loaded.source) + '\nexport { NativeClient as InertNative, NativeError as FixtureNativeError, createNativeMutationReceipt };\n' } : loaded;
    },
  });
  const mounted = [];
  try {
    const { createSceneMutationLedger } = await import('../src/scene-fence.js');
    const { registerPointerTools } = await import('../src/toolkit/pointer-tools.js');
    const pkg = (n) => import(pathToFileURL(path.join(base, n, 'lib', 'index.js')).href);
    const { Context } = await pkg('cordis');
    const { default: Registry } = await pkg('dsh-computer-use');
    const embedded = await import('../kernel/cua-windows/lib/index.js');
    const { connectCua } = await import('../kernel/cua/lib/bridge.js');
    const { InertNative, FixtureNativeError, createNativeMutationReceipt } = await import(shared);
    const app = { id: 'a'.repeat(64), name: 'Fixture', executablePath: 'C:\\fixture.exe' };
    const shellApp = { id: 'b'.repeat(64), name: 'ShellFixture' };
    const target = { appHandle: 'fixture', windowId: '100' };
    const windows = [{
      windowId: '100', appName: app.name, title: 'Unchanging Window Title',
      bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true, onCurrentSpace: null,
    }];
    let shape = '- [42/100] Window "Fixture"\n  - [42/501] Button "Status Ready"';
    let park = null;
    let windowReadError = null;
    let nativeObservationFields = {};
    let running = false;
    let refuseForeground = false;
    let nativeMode = 'success';
    let parallelFixture = null;
    let failParallelWindow = null;
    const delivered = [];
    const outcomes = [];
    const submittedMethods = [];
    const submittedEvents = [];
    const guardCalls = [];
    let guardImpl = null;
    const approvalRequests = [];
    const extraAgents = new Map();

    const nativeRequest = InertNative.prototype.request;
    InertNative.prototype.request = async function (method, _params, _signal, _id, _observe, assertDispatch, wire) {
      delivered.push(method);
      if (method === 'listApps') return [
        { id: 'opaque-a', identity: null, name: 'Sample', isRunning: true, pid: 21 },
        { id: 'opaque-a', identity: null, name: 'Alias', isRunning: true, pid: 21 },
        { id: 'opaque-b', identity: null, name: 'Sample', isRunning: true, pid: 21 },
      ];
      if (method === 'findApps') return [
        { id: 'opaque-a', identity: null, displayName: 'Sample', isRunning: false },
        { id: 'opaque-b', identity: null, displayName: 'Sample', isRunning: false },
      ];
      if (method === 'getApp') {
        assert.equal(Object.hasOwn(_params, 'runningOnly'), false, 'host-only condition never reaches native ABI');
        if (parallelFixture && _params.selector.startsWith('parallel-')) {
          const row = parallelFixture.find((x) => x.selector === _params.selector);
          const handle = this === parallelFixture.owner ? row.appHandle : 'private-' + row.appHandle;
          if (!parallelFixture.owner) {
            parallelFixture.owner = this;
            return { appHandle: row.appHandle, name: row.identity.name, running: true, authorization: row.identity };
          }
          return { appHandle: handle, name: row.identity.name, running: true, authorization: row.identity };
        }
        return { appHandle: 'fixture', name: app.name, running, authorization: app };
      }
      if (method === 'launchApp') {
        wire?.enter(); assertDispatch?.(); wire?.request();
        running = true;
        const result = { appHandle: 'fixture', name: app.name, running: true };
        wire?.reply({ result });
        return result;
      }
      if (method === 'getCapabilities') return { permissions: { accessibility: true, screenRecording: false }, sessionLocked: false };
      if (method === 'activate' || method === 'show') {
        wire?.enter(); assertDispatch?.(); wire?.request();
        if (method === 'activate' && refuseForeground) {
          const error = { code: 'FOREGROUND_DENIED', message: 'Windows refused foreground access' };
          wire.reply({ error });
          throw new FixtureNativeError(error.code, error.message);
        }
        const result = { dispatched: true, windowId: target.windowId, foregroundChanged: method === 'activate' };
        wire?.reply({ result });
        return result;
      }
      if (method === 'listWindows') return windows;
      if (method === 'setValue') {
        wire?.enter(); assertDispatch?.(); wire?.request();
        const lane = parallelFixture?.find((x) => x.windowId === _params.windowId);
        if (lane) {
          assert.equal(_params.appHandle, 'private-' + lane.appHandle);
          assert.notEqual(this, parallelFixture.owner);
          assert.equal(_params.elementId, lane.elementId);
          assert.equal(_params.snapshotId, 'private-' + lane.windowId);
          if (failParallelWindow === lane.windowId) {
            const err = { code: 'ELEMENT_DISABLED', message: 'Simulated write refusal' };
            wire.reply({ error: err });
            throw new FixtureNativeError(err.code, err.message);
          }
          lane.value = _params.value;
          if (!failParallelWindow) {
            parallelFixture.writes.push(lane.windowId);
            if (parallelFixture.writes.length >= (parallelFixture.requiredHeads ?? parallelFixture.length)) parallelFixture.overlap.resolve();
            await parallelFixture.overlap.promise;
          }
          const result = { dispatched: true };
          wire?.reply({ result });
          return result;
        }
        const result = { dispatched: true };
        wire?.reply({ result });
        return result;
      }
      if (method === 'getState' && windowReadError) throw new FixtureNativeError(windowReadError, 'Synthetic read error');
      if (method === 'getState' && parallelFixture?.some((x) => x.windowId === _params.windowId)) {
        const lane = parallelFixture.find((x) => x.windowId === _params.windowId);
        const local = this === parallelFixture.owner ? lane.appHandle : 'private-' + lane.appHandle;
        assert.equal(_params.appHandle, local);
        return {
          appHandle: local,
          windowId: lane.windowId,
          focusedWindowId: lane.windowId,
          snapshotId: (this === parallelFixture.owner ? 'original-' : 'private-') + lane.windowId,
          tree: `- [42/${lane.windowId}] Window "Fixture window"\n  - [${lane.elementId}] Edit valueWritable=true ${JSON.stringify(lane.name)} = ${JSON.stringify(lane.value)}`,
          windows: [{ ...windows[0], windowId: lane.windowId, title: 'Fixture window' }],
          truncated: false,
        };
      }
      if (method === 'getState') {
        return { ...target, appHandle: _params.appHandle, focusedWindowId: '100', snapshotId: 'current', tree: shape, windows, truncated: false, ...nativeObservationFields };
      }
      if (method === 'pressKey') {
        park?.started.resolve();
        if (park) await park.release.promise;
        if (nativeMode === 'adapter-no-evidence') throw new Error('adapter redacted evidence');
        wire?.enter(); assertDispatch?.(); wire?.request();
        if (nativeMode === 'sequence') shape='- [42/100] Window "Fixture"\n  - [42/501] Text "Page '+_params.key+'"';
        if (nativeMode === 'cleanup-without-receipt') throw Object.assign(new Error('lost native settlement'), { code: 'NATIVE_CLEANUP' });
        if (nativeMode === 'input-gap-timeout') {
          const err = { code: 'INPUT_GAP_TIMEOUT', message: 'The input gap was not confirmed by the deadline. The requested action was not performed.' };
          wire?.reply({ error: err });
          throw new FixtureNativeError(err.code, err.message);
        }
        if (nativeMode === 'window-obscured-prepare') {
          const err = { code: 'WINDOW_OBSCURED', message: 'Another window covers the target coordinate' };
          wire?.reply({ error: err });
          throw new FixtureNativeError(err.code, err.message);
        }
        if (nativeMode === 'ax-timeout-unknown') {
          const err = { code: 'AX_TIMEOUT', message: 'A Windows accessibility call did not return within its configured deadline; its outcome is unknown' };
          wire?.reply({ error: err });
          throw new FixtureNativeError(err.code, err.message);
        }
        const result = { dispatched: nativeMode !== 'no-dispatch' };
        wire?.reply({ result });
        return result;
      }
      if (method === 'mouseMove') {
        wire?.enter(); assertDispatch?.(); wire?.request();
        const result = { dispatched: true, hoverRoute: _params.useSystemInput ? 'system-pointer' : 'window-message', systemPointerMoved: _params.useSystemInput === true };
        wire?.reply({ result });
        return result;
      }
      throw new Error('Unexpected input at synthetic native sink: ' + method);
    };

    const ctx = new Context();
    const tools = new Map();
    const agent = { id: 'synthetic', ctx, session: { header: { origin: 'synthetic' } } };
    const sceneLedger = createSceneMutationLedger();
    ctx.provide('yupingSceneLedger', sceneLedger);
    let countedSelections = 0;
    ctx.provide('yupingEnrich', (req, result, exec) => {
      if (req.method !== 'getApp' || exec.application?.id !== app.id) return result;
      countedSelections++;
      assert.equal(exec.application.executablePath, app.executablePath);
      return { ...result, memoryHint:'[YuPing Memory: 1 note saved for this app.]' };
    });
    ctx.on('cua/operation-submit', (ev) => { submittedMethods.push(ev.method); submittedEvents.push(ev); });
    ctx.provide('subprocess', { spawn() { throw Error('Native process forbidden'); } });
    ctx.provide('systemPrompt', { getSectionOrder: () => 0, section: () => () => {} });
    ctx.provide('agents', { get: (id) => (id === agent.id ? agent : (extraAgents.get(id) ?? undefined)), turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: null }) });
    ctx.provide('tools', {
      register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); },
      get: (name) => tools.get(name),
      getRegistration: (name) => tools.get(name),
    });
    ctx.provide('yupingGuard', async (request, exec) => { guardCalls.push(request.method); return guardImpl?.(request, exec); });
    ctx.provide('userQuestions', {
      async ask(req) {
        approvalRequests.push(req);
        const q = req.questions[0];
        return { answers: [{ id: q.id, selected: [q.options[0].label] }] };
      },
    });
    ctx.provide('yupingNativeDisposition', (request, disposition, code) => outcomes.push({ request, disposition, code }));

    const init = async (plugin, config) => {
      const fiber = ctx.plugin(plugin, config);
      mounted.push(fiber);
      await fiber.await();
      assert.equal(fiber.state, 2);
    };
    await init(Registry);
    await init(embedded, embedded.Config({
      helperPath: process.execPath, recentActivityWindowMs: 'off', offerSkill: false, agentPreset: false, allowedApps: [app, shellApp],
      screenshotTarget: { longEdge: 800, maxBytes: 64000 }, blockSystemInput: false,
    }));

    const direct = { callId: 'direct', rootCallId: 'direct' };
    const execute = (task, method, params) => tools.get('cua').execute({ method, params }, {
      ...task, agent, signal: new AbortController().signal,
    });

    // 1. Discovery, runningOnly guard, getState strips untrusted native metadata, and waitForTree/waitForWindows work cleanly without withScene.
    const rawList = await execute(direct, 'listApps', {});
    assert.equal(rawList.length, 2, 'exact native duplicates collapse aliases');
    assert.deepEqual(rawList[0].aliases, ['Alias']);
    const dispatch = ({ method, params }) => execute(direct, method, params);
    const api = connectCua(() => dispatch);
    assert.deepEqual((await api.listApps()).map((row) => [row.id, row.discoverySource]), [['opaque-a', 'live'], ['opaque-b', 'live']]);
    assert((await api.findApps('Sample')).every((row) => row.discoverySource === 'catalog' && row.isRunning === false));
    await assert.rejects(api.getApp('fixture', { runningOnly: true }), { code: 'APP_NOT_RUNNING', next: 'stop_this_attempt' });
    assert.equal(delivered.filter((m) => m === 'launchApp').length, 0);

    const capsStart = delivered.filter((m) => m === 'getCapabilities').length;
    await api.getCapabilities();
    assert.equal(delivered.filter((m) => m === 'getCapabilities').length, capsStart + 1,
      'explicit getCapabilities issues a live query');
    assert.equal(countedSelections,0,'neither discovery nor rejected selection gets a count');
    const appObj = await api.getApp('fixture');
    assert.equal(countedSelections,1);
    assert.match(appObj.memoryHint,/1 note saved/);
    assert.equal(delivered.filter((m) => m === 'getCapabilities').length, capsStart + 1,
      'first getApp reuses capabilities loaded by an earlier getCapabilities call');
    await api.getApp('fixture');
    assert.equal(delivered.filter((m) => m === 'getCapabilities').length, capsStart + 1,
      'repeated getApp on one bridge reuses provider capability flags');
    await api.getCapabilities();
    assert.equal(delivered.filter((m) => m === 'getCapabilities').length, capsStart + 2,
      'explicit getCapabilities remains a live query');
    const winObj = await appObj.getWindow(target.windowId);
    nativeObservationFields = { scene: { status: 'ready', writable: true }, next: 'forged', decision: 'forged' };
    guardImpl = (req, exec) => assert.equal(exec.inputLane, undefined, 'only provider-owned channels are private');
    const directRead = await execute({ ...direct, inputLane:true }, 'getState', target);
    guardImpl = null;
    nativeObservationFields = {};
    for (const key of ['scene', 'next', 'decision']) assert.equal(Object.hasOwn(directRead, key), false);
    const treeStr = await winObj.getAccessibilityTree();
    assert.equal(typeof treeStr, 'string');
    const countTrees = () => delivered.filter(m => m === 'getState').length;
    const treeStart = countTrees();
    const batchTrees = await Promise.all([winObj.getAccessibilityTree(),winObj.getAccessibilityTree()]);
    assert.deepEqual(batchTrees,[treeStr,treeStr]);
    assert.equal(countTrees(),treeStart+1,'identical synchronous consumers share one real native read');
    await winObj.getAccessibilityTree();
    assert.equal(countTrees(),treeStart+2,'a subsequent read always requests a new snapshot');
    assert.equal((await appObj.waitForWindows(() => false, { timeoutMs: 0 })).matched, false);
    assert.equal((await winObj.waitForTree(({ tree }) => tree.includes('Status Ready'))).matched, true);
    assert.equal((await winObj.waitForTree(({ tree }) => tree.includes('Missing'), { timeoutMs: 40 })).matched, false);
    // Through the real installed public tool, absence on an incomplete tree is not absence of the UI.
    const lacksStatus=({tree,truncated,hasUnreadableElements,superseded,diffRequested}) =>
      !truncated && !hasUnreadableElements && !superseded && !diffRequested && !tree.includes('Status Ready');
    const waitStart=delivered.length, originalShape=shape;
    try {
      shape='- [42/100] Window "Fixture"';
      nativeObservationFields={truncated:true,hasUnreadableElements:true};
      const incomplete=await winObj.waitForTree(lacksStatus,{timeoutMs:0});
      assert.equal(incomplete.matched,false);
      assert.deepEqual(incomplete.value,{tree:shape,truncated:true,hasUnreadableElements:true,superseded:false,diffRequested:false});
      assert.equal((await winObj.waitForTree(({tree})=>tree.includes('Window'),{timeoutMs:0})).matched,true);
      nativeObservationFields={};
      const full=await winObj.waitForTree(lacksStatus,{timeoutMs:0});
      assert.equal(full.matched,true);
      assert.equal(full.value.truncated,false);
      assert.equal((await winObj.waitForTree(lacksStatus,{timeoutMs:0,showDiff:true})).matched,false);
      assert.deepEqual(delivered.slice(waitStart),Array(4).fill('getState'));
    } finally {shape=originalShape;nativeObservationFields={};}
    console.log('PASS real mounted public CUA waitForTree: native incomplete-tree metadata, complete disappearance, diff request, positive partial match; read-only fixture.');
    {
      const start=delivered.length, guards=[];
      try {
        nativeMode='sequence';
        guardImpl=(req,exec)=>{assert.equal(exec.inputLane,undefined);guards.push(req.method);};
        const plan=['a','b','c','d'].map((key,i,keys)=>({
          ready:t=>t.includes(i?'Page '+keys[i-1]:'Status Ready'),
          act:()=>winObj.pressKey(key),done:t=>t.includes('Page '+key)
        }));
        const check=await winObj.sequence(plan,{timeoutMs:0});
        assert(check.matched);
        assert.deepEqual(check.results.map(r=>r.receipt.effectStatus),Array(4).fill('dispatched_unverified'));
        const expected=['getState',...plan.flatMap(()=>['pressKey','getState'])];
        assert.deepEqual(delivered.slice(start),expected);
        assert.deepEqual(guards,expected,'no step bypasses the original public guard');
        console.log('PASS mounted same-window sequence: 4 inputs, 5 trees, 9 guarded calls, synthetic sink.');
      } finally {guardImpl=null;nativeMode='success';shape=originalShape;}
    }


    // 2. Embedded parallelInput with 2 private channels + parkedInputChannels reuse + revocation cleanup (zero formProbe).
    {
      const rows = [app, shellApp].map((identity, i) => ({
        identity, selector: 'parallel-' + i, appHandle: 'parallel-handle-' + i,
        windowId: String(310 + i), elementId: '42/' + (320 + i), name: 'Fixture ' + i, text: 'synthetic ' + i, value: '',
      }));
      parallelFixture = Object.assign(rows, { writes: [], overlap: Promise.withResolvers() });
      const inputSignal = new AbortController().signal;
      const disposeMouse = registerPointerTools(ctx, {
        store: { multiPointer: true, parallelWindows: true },
        pointers: { inputSignal, async perform() { assert.fail('parallelInput must not call the virtual mouse host'); } },
      });
      try {
        for (const row of rows) {
          await execute(direct, 'getApp', { selector: row.selector, runningOnly: true });
          await execute(direct, 'getState', { appHandle: row.appHandle, windowId: row.windowId });
        }
        const run = async (rewrite = false) => JSON.parse(await tools.get('computer_mouse').execute({
          action: 'parallelInput',
          inputs: rows.map(({ appHandle, windowId, elementId, name, text }) => ({ appHandle, windowId, elementId, name, text, ...(rewrite ? { replace: true } : {}) })),
        }, { ...direct, agent, signal: inputSignal }));

        rows[1].value = 'non-empty';
        const nonEmpty = await run(false);
        assert.equal(nonEmpty.ok, false);
        assert.deepEqual(parallelFixture.writes, []);
        rows[1].value = '';

        const privateCalls = [];
        guardImpl = (req, exec) => privateCalls.push([req.method, exec.inputLane]);
        let result;
        try { result = await run(); } finally { guardImpl = null; }
        assert.equal(privateCalls.filter(([method]) => method === 'setValue').length, 2);
        assert.equal(privateCalls.filter(([method]) => method === 'getState').length, 4);
        assert(privateCalls.every(([, lane]) => lane === true), 'private flag covers preparation, write and readback');
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(result.results.map((r) => r.status), ['verified_value', 'verified_value']);
        assert.deepEqual(parallelFixture.writes.sort(), rows.map((x) => x.windowId));

        const beforeGetApp = delivered.filter((m) => m === 'getApp').length;
        for (const row of rows) row.value = '';
        parallelFixture.writes = []; parallelFixture.overlap = Promise.withResolvers();
        const reused = await run(true);
        assert.equal(reused.ok, true, JSON.stringify(reused));
        assert.equal(delivered.filter((m) => m === 'getApp').length, beforeGetApp, 'parked channels reuse without another native getApp');

        failParallelWindow = rows[1].windowId;
        for (const row of rows) row.value = '';
        parallelFixture.writes = []; parallelFixture.overlap = Promise.withResolvers();
        const partialErr = await run(true);
        assert.equal(partialErr.ok, false);
        failParallelWindow = null;

        for (const row of rows) row.value = '';
        parallelFixture.writes = []; parallelFixture.overlap = Promise.withResolvers();
        const rebound = await run(true);
        assert.equal(rebound.ok, true, JSON.stringify(rebound));
        assert.equal(delivered.filter((m) => m === 'getApp').length, beforeGetApp + 1, 'failed lane disposes its parked channel while healthy lane reuses');

        const beforeRevoke = delivered.filter((m) => m === 'getApp').length;
        await execute(direct, 'getApp', { selector: rows[0].selector, runningOnly: true });
        for (const row of rows) row.value = '';
        parallelFixture.writes = []; parallelFixture.overlap = Promise.withResolvers();
        const afterRebind = await run(true);
        assert.equal(afterRebind.ok, true, JSON.stringify(afterRebind));
        assert.equal(delivered.filter((m) => m === 'getApp').length, beforeRevoke + 1);
        // Single official selected handle + distinct observed HWND. Native sink holds both
        // first apps until they overlap: a shared-app or cross-app barrier mistake deadlocks.
        const sibling={...rows[0],windowId:'319',elementId:'42/329',name:'Independent sibling',text:'third draft'};
        rows.push(sibling);parallelFixture.requiredHeads=2;
        await execute(direct,'getState',{appHandle:sibling.appHandle,windowId:sibling.windowId});
        const reset=()=>{for(const row of rows)row.value='';parallelFixture.writes=[];parallelFixture.overlap=Promise.withResolvers();};
        reset();
        const guardedBefore=guardCalls.filter(m=>m==='setValue').length;
        const sameBatch=await run(),writes=parallelFixture.writes.slice();
        assert.equal(sameBatch.ok,true,JSON.stringify(sameBatch));
        assert.deepEqual(writes.slice(0,2).sort(),['310','311']);
        assert.equal(writes[2],'319','same-app sibling waits for first real lock+readback');
        assert.deepEqual(rows.map(x=>x.value),rows.map(x=>x.text));
        assert.ok(sameBatch.results.every(x=>x.status==='verified_value'));
        assert.equal(guardCalls.filter(m=>m==='setValue').length-guardedBefore,3,'each private write guarded once on original host path');
        reset();rows[2].value='occupied';
        const noWrite=await run();assert.equal(noWrite.code,'INPUT_NOT_READY');
        assert.equal(parallelFixture.writes.length,0,'all field preconditions must pass before the first write');
        reset();
        guardImpl=(req)=>{if(req.method==='setValue' && req.params.windowId===sibling.windowId)throw Object.assign(new Error('fixture decline'),{code:'USER_DENIED_HIGH_RISK'});};
        let denied;try{denied=await run();}finally{guardImpl=null;}
        assert.deepEqual(denied.results.map(x=>x.status),['verified_value','verified_value','not_dispatched']);
        assert.equal(denied.results[2].code,'USER_DENIED_HIGH_RISK');
        assert.deepEqual(parallelFixture.writes.slice().sort(),['310','311']);
        assert.deepEqual(rows.map(x=>x.value),[rows[0].text,rows[1].text,'']);
        console.log('PASS real mounted public computer_mouse + original per-app guard/lock, 2 same HWND owner + 1 other: '+writes.join(',')+'; busy=0 writes; late decline exactly 2 unaffected native drafts. Fixture-only sink, no desktop.');
        console.log(`PASS installed ${hostVersion} parallelInput: two private channels, parked reuse, error disposal, and selection rebind without formProbe.`);
      } finally {
        disposeMouse.forEach((off) => off());
        parallelFixture = null;
        failParallelWindow = null;
      }
    }

    // 3. Concurrent write-lane isolation + emergency abort + native wire cancellation/receipts.
    const press = { ...target, key: 'a' };
    const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    park = gate;
    const firstWrite = execute(direct, 'pressKey', press);
    await gate.started.promise;
    try {
      await assert.rejects(execute(direct, 'pressKey', press), { code: 'SCENE_REOBSERVE' });
      const aborting = execute(direct, 'pressKey', press).catch((e) => e);
      await ctx.cuaEmergency.abortAll();
      const err = await aborting;
      assert.ok(err && err.code);
    } finally {
      park = null;
      gate.release.resolve();
      await firstWrite.catch(() => {});
    }

    nativeMode = 'no-dispatch';
    assert.deepEqual(await execute(direct, 'pressKey', press), { dispatched: false, effectStatus: 'not_dispatched', next: 'stop_this_attempt' });
    assert.equal(outcomes.at(-1).disposition.phase, 'not-dispatched');
    nativeMode = 'cleanup-without-receipt';
    await assert.rejects(execute(direct, 'pressKey', { ...press, key: 'b' }), { code: 'NATIVE_OUTCOME_UNKNOWN' });
    assert.equal(outcomes.at(-1).disposition.phase, 'unknown');
    assert.equal(outcomes.at(-1).code, 'NATIVE_CLEANUP');
    nativeMode = 'adapter-no-evidence';
    await assert.rejects(execute(direct, 'pressKey', press), { code: 'NATIVE_OUTCOME_UNKNOWN' });
    assert.equal(outcomes.at(-1).disposition.phase, 'unknown');
    // Pre-dispatch native refusals must surface the real error code, never NATIVE_OUTCOME_UNKNOWN,
    // and must never quarantine the mutation ledger (so the next write proceeds).
    for (const mode of ['input-gap-timeout', 'window-obscured-prepare']) {
      nativeMode = mode;
      await assert.rejects(execute(direct, 'pressKey', press), e => {
        assert.notEqual(e.code, 'NATIVE_OUTCOME_UNKNOWN');
        assert.ok(['INPUT_GAP_TIMEOUT', 'WINDOW_OBSCURED'].includes(e.code), 'expected real native code, got ' + e.code);
        assert.equal(e.cause, undefined, 'pre-dispatch native error is not wrapped as NATIVE_OUTCOME_UNKNOWN');
        return true;
      });
      assert.equal(outcomes.at(-1).disposition.phase, 'not-dispatched');
    }
    nativeMode = null;
    assert.deepEqual(await execute(direct, 'pressKey', press), { dispatched: true, effectStatus: 'dispatched_unverified', next: 'verify_expected_effect' });
    // AX timeout can happen mid-dispatch and must stay quarantined as uncertain.
    nativeMode = 'ax-timeout-unknown';
    await assert.rejects(execute(direct, 'pressKey', press), { code: 'NATIVE_OUTCOME_UNKNOWN' });
    assert.equal(outcomes.at(-1).disposition.phase, 'unknown');
    nativeMode = null;

    // 3b. 0.4 system-input implicit activate runs after the guard, is audited, and moveBy has no bogus visualHint.
    {
      const { assertCurrentGuard } = await import('../src/guard.js');
      const sysTarget = { ...target, useSystemInput: true };
      const makeAgent = (id) => {
        const a = { id, ctx, session: { header: { origin: 'synthetic' } } };
        extraAgents.set(id, a);
        return a;
      };
      const runAs = (who, method, params) => {
        const callId = 'sys-' + method + '-' + Math.random().toString(36).slice(2);
        return tools.get('cua').execute({ method, params }, { ...direct, callId, rootCallId: callId, agent: who, signal: new AbortController().signal });
      };
      const timeout = (ms, label) => new Promise((_, rej) => setTimeout(() => rej(new Error(label)), ms));
      nativeMode = 'success';
      running = true;

      // Read-only and emergency-stop guards refuse BEFORE any implicit activate reaches native.
      for (const [label, policy, code] of [
        ['readOnly', { readOnly: true }, 'READ_ONLY_MODE'],
        ['halt', { haltUntil: Date.now() + 60000 }, 'HALTED_BY_USER'],
      ]) {
        const who = makeAgent('sys-deny-' + label);
        await runAs(who, 'getApp', { selector: 'fixture' });
        guardImpl = (request) => assertCurrentGuard(request, policy);
        const beforeDelivered = delivered.length;
        const beforeSubmitted = submittedMethods.length;
        const beforeApprovals = approvalRequests.length;
        await assert.rejects(runAs(who, 'pressKey', { ...sysTarget, key: 'a' }), { code });
        assert.equal(approvalRequests.length - beforeApprovals, 1, 'official system-input approval ran first');
        assert.equal(approvalRequests.at(-1).questions[0].id, 'cua-system-input');
        assert.deepEqual(delivered.slice(beforeDelivered), [], label + ' guard prevented implicit activate and input');
        assert.deepEqual(submittedMethods.slice(beforeSubmitted), []);
      }

      // A guard awaiting confirmation blocks activate until it resolves; on success activate runs
      // through submit (operation-submit + native disposition) before the requested input.
      const orderAgent = makeAgent('sys-order');
      await runAs(orderAgent, 'getApp', { selector: 'fixture' });
      guardImpl = null;
      const cardGate = Promise.withResolvers();
      const guardEntered = Promise.withResolvers();
      guardImpl = async (request) => {
        if (request.method === 'pressKey') { guardEntered.resolve(); await cardGate.promise; }
      };
      guardCalls.length = 0;
      const deliveredStart = delivered.length, submittedStart = submittedMethods.length, outcomeStart = outcomes.length;
      const pending = runAs(orderAgent, 'pressKey', { ...sysTarget, key: 'b' });
      await Promise.race([guardEntered.promise, timeout(3000, 'guard was not entered')]);
      assert.deepEqual(delivered.slice(deliveredStart), [], 'implicit activate must wait for guard decision');
      cardGate.resolve();
      const orderResult = await Promise.race([pending, timeout(5000, 'system input call timed out')]);
      assert.equal(orderResult.dispatched, true);
      assert.deepEqual(guardCalls, ['pressKey', 'activate']);
      assert.deepEqual(delivered.slice(deliveredStart), ['activate', 'pressKey']);
      assert.deepEqual(submittedMethods.slice(submittedStart), ['activate', 'pressKey']);
      const o = outcomes.slice(outcomeStart);
      assert.deepEqual(o.map((x) => x.request.method), ['activate', 'pressKey']);
      assert.equal(o[0].disposition.phase, 'terminal');
      assert.equal(o[1].disposition.phase, 'terminal');

      // Activation failure keeps the official SYSTEM_INPUT_APPROVED mapping, sends no input, and
      // closes dispositions for both the activation and the already-guarded original request.
      const failAgent = makeAgent('sys-activate-fail');
      await runAs(failAgent, 'getApp', { selector: 'fixture' });
      guardImpl = null;
      refuseForeground = true;
      const failDeliveredStart = delivered.length, failOutcomeStart = outcomes.length;
      await assert.rejects(runAs(failAgent, 'pressKey', { ...sysTarget, key: 'c' }), (err) => err.code === 'SYSTEM_INPUT_APPROVED' && /approved system input for this session/i.test(err.message));
      refuseForeground = false;
      assert.deepEqual(delivered.slice(failDeliveredStart), ['activate']);
      const failOutcomes = outcomes.slice(failOutcomeStart);
      assert.equal(failOutcomes.length, 2);
      assert.equal(failOutcomes[0].request.method, 'activate');
      assert.equal(failOutcomes[0].code, 'FOREGROUND_DENIED');
      assert.equal(failOutcomes[1].request.method, 'pressKey');
      assert.equal(failOutcomes[1].disposition.phase, 'not-dispatched');
      assert.equal(failOutcomes[1].code, 'SYSTEM_INPUT_APPROVED');

      // moveBy is relative displacement, not an absolute window point: never emit a coordinate visualHint.
      guardImpl = null;
      for (const useSystemInput of [false, true]) {
        const evStart = submittedEvents.length, moveDeliveredStart = delivered.length;
        await runAs(orderAgent, 'mouseMove', { ...target, x: 17, y: -23, moveBy: true, useSystemInput });
        const moveEvents = submittedEvents.slice(evStart).filter((e) => e.method === 'mouseMove');
        assert.equal(moveEvents.length, 1);
        const reported = await moveEvents[0].finished;
        assert.equal(Object.hasOwn(reported, 'visualHint'), false, 'moveBy must not produce an absolute visualHint');
        assert.deepEqual(delivered.slice(moveDeliveredStart), ['mouseMove'], 'moveBy uses the already-approved route without reactivation');
      }
      // Absolute (non-moveBy) visualHint logic is left intact when coordinates resolve cleanly.
      assert.equal(typeof submittedEvents.at(-1).method, 'string');
      console.log('PASS system-input guard-before-activate ordering, audited activate/failure closure and moveBy visualHint regression.');
    }

    // 4. NativeClient wire receipt and abort behavior over PassThrough/Writable streams.
    InertNative.prototype.request = nativeRequest;
    function wireClient(timeoutMs = 2000, graceMs = 2000) {
      const frames = [];
      const stdout = new PassThrough();
      const done = Promise.withResolvers();
      const seen = new Map();
      const stdin = new Writable({
        write(chunk, _enc, next) {
          const frame = JSON.parse(String(chunk));
          frames.push(frame);
          seen.get(frame.type ?? frame.method)?.resolve(frame);
          next();
        },
      });
      const client = new InertNative({}, {
        timeoutMs, graceMs, maxRequestBytes: 65536, maxResponseBytes: 65536,
      }, () => ({ stdin, stdout, done: done.promise, close: () => done.resolve(), waitForClose: () => done.promise }));
      return {
        client,
        frames,
        frame(kind) {
          const hit = frames.find((x) => (x.type ?? x.method) === kind);
          if (hit) return Promise.resolve(hit);
          if (!seen.has(kind)) seen.set(kind, Promise.withResolvers());
          return seen.get(kind).promise;
        },
        reply(value) { stdout.write(JSON.stringify(value) + '\n'); },
      };
    }
    const signal = new AbortController().signal;
    const refusal = () => Object.assign(new Error('synthetic stale write'), { code: 'SCENE_REOBSERVE' });
    const clean = wireClient();
    try {
      const cleanup = clean.client.requestCleanup('releaseHeldInputs', {});
      const cleanupFrame = await clean.frame('releaseHeldInputs');
      let acceptable = true;
      const receipt = createNativeMutationReceipt('pressKey', {});
      const pending = clean.client.request('pressKey', {}, signal, 'behind-cleanup', undefined, () => {
        if (!acceptable) throw refusal();
      }, receipt);
      const rejected = assert.rejects(pending, { code: 'SCENE_REOBSERVE' });
      acceptable = false;
      clean.reply({ id: cleanupFrame.id, result: {} });
      await cleanup;
      await rejected;
      assert.equal(clean.frames.some((x) => x.method === 'pressKey'), false);
      assert.equal(receipt.result().phase, 'not-dispatched');
    } finally { await clean.client.dispose(); }

    for (const mode of ['expired', 'native-timeout', 'confirmed']) {
      const timedOut = mode === 'native-timeout';
      const receipt = createNativeMutationReceipt('pressKey', {});
      const wire = wireClient(timedOut ? 25 : 2000);
      try {
        const observe = Promise.withResolvers();
        let acceptable = true;
        let checks = 0;
        const pending = wire.client.request('pressKey', {}, signal, 'prepare-fixture', () => observe.promise, () => {
          checks++;
          if (!acceptable) throw refusal();
        }, receipt);
        const done = mode === 'confirmed' ? pending : assert.rejects(pending, { code: mode === 'expired' ? 'SCENE_REOBSERVE' : 'NATIVE_TIMEOUT' });
        await wire.frame('pressKey');
        wire.reply({ type: 'prepare', requestId: 'prepare-fixture', wait: true });
        if (timedOut) await wire.frame('cancel');
        if (mode === 'expired') acceptable = false;
        observe.resolve();
        if (mode === 'confirmed') {
          await wire.frame('dispatch');
          wire.reply({ id: 'prepare-fixture', result: { dispatched: true } });
          assert.equal(checks, 2);
        } else {
          await wire.frame('cancel');
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(wire.frames.some((f) => f.type === 'dispatch'), false);
          wire.reply({ id: 'prepare-fixture', error: { code: 'NATIVE_CANCELLED', message: 'synthetic acknowledgement' } });
          assert.equal(checks, mode === 'expired' ? 2 : 1);
        }
        await done;
        assert.deepEqual(receipt.result(), mode === 'confirmed' ? { phase: 'terminal', posted: true } : { phase: 'not-dispatched' });
      } finally { await wire.client.dispose(); }
    }

    for (const mode of ['lost-after-send', 'matched-cancel-error', 'matched-after-cancel', 'explicit-no-dispatch', 'negative-plus-release', 'partial-without-release']) {
      const replyOnly = ['explicit-no-dispatch', 'negative-plus-release', 'partial-without-release'].includes(mode);
      const transport = wireClient(mode === 'lost-after-send' ? 25 : 2000, 25);
      const receipt = createNativeMutationReceipt('pressKey', {});
      const controller = new AbortController();
      try {
        const request = transport.client.request('pressKey', {}, controller.signal, 'receipt-fixture', undefined, undefined, receipt);
        const check = replyOnly ? request
          : assert.rejects(request, { code: mode === 'lost-after-send' ? 'NATIVE_CLEANUP' : 'NATIVE_CANCELLED' });
        await transport.frame('pressKey');
        if (mode === 'lost-after-send') await transport.frame('cancel');
        else if (replyOnly) transport.reply({ id: 'receipt-fixture', result: mode === 'explicit-no-dispatch' ? { dispatched: false }
          : mode === 'negative-plus-release' ? { dispatched: false, releasePosted: true } : { dispatched: true, partial: true } });
        else {
          controller.abort();
          await transport.frame('cancel');
          transport.reply(mode === 'matched-cancel-error'
            ? { id: 'receipt-fixture', error: { code: 'NATIVE_CANCELLED', message: 'synthetic matched reply' } }
            : { id: 'receipt-fixture', result: { dispatched: true } });
        }
        await check;
        assert.deepEqual(receipt.result(), mode === 'explicit-no-dispatch' ? { phase: 'not-dispatched' }
          : mode === 'matched-after-cancel' ? { phase: 'terminal', posted: true }
          : mode === 'negative-plus-release' ? { phase: 'unknown', posted: true, releasePosted: true }
          : mode === 'partial-without-release' ? { phase: 'unknown', posted: true, partial: true } : { phase: 'unknown' });
      } finally { await transport.client.dispose(); }
    }

    // A matching error frame alone must not erase dispatch or cancellation evidence.
    for (const [mode, code, phase] of [
      ['plain', 'USER_ACTIVE', 'not-dispatched'],
      ['plain', 'STALE_SNAPSHOT', 'not-dispatched'],
      ['held', 'WINDOW_OBSCURED', 'not-dispatched'],
      ['released', 'WINDOW_OBSCURED', 'unknown'],
      ['auto', 'INVALID_ARGUMENT', 'unknown'],
      ['cancel', 'INPUT_GAP_TIMEOUT', 'unknown'],
      ['plain', 'INPUT_BLOCKED', 'unknown'],
      ['plain', 'INPUT_CLEANUP_FAILED', 'unknown'],
    ]) {
      const transport = wireClient();
      const receipt = createNativeMutationReceipt('paste', {});
      const controller = new AbortController();
      const expected = mode === 'cancel' ? 'NATIVE_CANCELLED' : code;
      try {
        const task = transport.client.request('paste', {}, controller.signal, 'paste-fixture',
          () => mode === 'held' ? new Promise(() => {}) : Promise.resolve(), undefined, receipt);
        const check = assert.rejects(task, { code: expected });
        await transport.frame('paste');
        if (['held', 'released', 'auto'].includes(mode))
          transport.reply({ type: 'prepare', requestId: 'paste-fixture', wait: mode !== 'auto' });
        if (mode === 'released') await transport.frame('dispatch');
        if (mode === 'cancel') { controller.abort(); await transport.frame('cancel'); }
        transport.reply({ id: 'paste-fixture', error: { code, message: 'synthetic refusal' } });
        await check;
        const result = receipt.result(false, expected);
        assert.equal(result.phase, phase, mode + ': ' + code);
        assert.equal(!!result.preDispatchError, phase === 'not-dispatched');
      } finally { await transport.client.dispose(); }
    }

    for (const mode of ['matched-activate', 'malformed', 'wrong-id', 'late-cancel', 'prepare-not-released', 'missing-reply']) {
      const transport = wireClient(mode === 'missing-reply' ? 25 : 2000, 25);
      const receipt = createNativeMutationReceipt('activate', { appHandle: 'fixture' });
      const controller = new AbortController();
      const prepared = mode === 'prepare-not-released';
      const expected = mode === 'late-cancel' ? 'NATIVE_CANCELLED' : mode === 'missing-reply' ? 'NATIVE_CLEANUP'
        : ['malformed', 'wrong-id'].includes(mode) ? 'NATIVE_PROTOCOL' : 'FOREGROUND_DENIED';
      try {
        const task = transport.client.request('activate', { appHandle: 'fixture' }, controller.signal, 'focus-reply',
          prepared ? () => new Promise(() => {}) : undefined, undefined, receipt);
        const checked = assert.rejects(task, { code: expected });
        await transport.frame('activate');
        if (mode === 'missing-reply') await transport.frame('cancel');
        else {
          if (prepared) transport.reply({ type: 'prepare', requestId: 'focus-reply', wait: true });
          if (mode === 'late-cancel') { controller.abort(); await transport.frame('cancel'); }
          transport.reply({
            id: mode === 'wrong-id' ? 'another-request' : 'focus-reply',
            error: { code: 'FOREGROUND_DENIED', message: 'synthetic Windows focus refusal' },
            ...(mode === 'malformed' ? { result: { dispatched: true, partial: true } } : {}),
          });
        }
        await checked;
        assert.deepEqual(receipt.result(false, expected), mode === 'matched-activate'
          ? { phase: 'terminal', rejection: 'foreground-denied' } : prepared ? { phase: 'not-dispatched' } : { phase: 'unknown' }, mode);
      } finally { await transport.client.dispose(); }
    }

    console.log(`PASS installed ${hostVersion} embedded dispatch: slimmed concurrent ledger, parked parallelInput, wire cancellation and native receipts.`);
  } finally {
    for (const fiber of mounted.reverse()) await fiber.dispose();
    hooks.deregister();
  }
}
