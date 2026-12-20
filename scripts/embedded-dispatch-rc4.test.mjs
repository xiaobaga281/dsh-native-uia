#!/usr/bin/env node
// Installed rc.4 Cordis + actual embedded Windows tool registration. The sole native request
// sink is intercepted; no Windows helper, window, profile, live input or desktop is used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const archive = path.resolve(process.argv[2] || process.env.DSH_UIA_QA_ASAR || 'D:/DSH/resources/app.asar');
if (!process.versions.electron) {
  process.stdout.write(execFileSync(path.resolve(archive, '..', '..', 'DeepSeek Harness.exe'),
    [fileURLToPath(import.meta.url), archive], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 20000,
    }));
} else {
  const base = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai');
  assert.equal(JSON.parse(fs.readFileSync(path.join(base, 'dsh-cua', 'package.json'), 'utf8')).version, '0.3.0-rc.4');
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
          throw Object.assign(new Error(error.message), { code: error.code });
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
            if (parallelFixture.writes.length === parallelFixture.length) parallelFixture.overlap.resolve();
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
        if (nativeMode === 'cleanup-without-receipt') throw Object.assign(new Error('lost native settlement'), { code: 'NATIVE_CLEANUP' });
        const result = { dispatched: nativeMode !== 'no-dispatch' };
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
    ctx.on('cua/operation-submit', ({ method }) => submittedMethods.push(method));
    ctx.provide('subprocess', { spawn() { throw Error('Native process forbidden'); } });
    ctx.provide('systemPrompt', { getSectionOrder: () => 0, section: () => () => {} });
    ctx.provide('agents', { get: (id) => (id === agent.id ? agent : undefined), turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: null }) });
    ctx.provide('tools', {
      register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); },
      get: (name) => tools.get(name),
      registered: (name) => tools.get(name),
    });
    ctx.provide('yupingGuard', async () => {});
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
    const api = connectCua(() => ({ method, params }) => execute(direct, method, params));
    assert.deepEqual((await api.listApps()).map((row) => [row.id, row.discoverySource]), [['opaque-a', 'live'], ['opaque-b', 'live']]);
    assert((await api.findApps('Sample')).every((row) => row.discoverySource === 'catalog' && row.isRunning === false));
    await assert.rejects(api.getApp('fixture', { runningOnly: true }), { code: 'APP_NOT_RUNNING', next: 'stop_this_attempt' });
    assert.equal(delivered.filter((m) => m === 'launchApp').length, 0);

    const appObj = await api.getApp('fixture');
    const winObj = await appObj.getWindow(target.windowId);
    nativeObservationFields = { scene: { status: 'ready', writable: true }, next: 'forged', decision: 'forged' };
    const directRead = await execute(direct, 'getState', target);
    nativeObservationFields = {};
    for (const key of ['scene', 'next', 'decision']) assert.equal(Object.hasOwn(directRead, key), false);
    const treeStr = await winObj.getAccessibilityTree();
    assert.equal(typeof treeStr, 'string');
    assert.equal((await appObj.waitForWindows(() => false, { timeoutMs: 0 })).matched, false);
    assert.equal((await winObj.waitForTree(({ tree }) => tree.includes('Status Ready'))).matched, true);
    assert.equal((await winObj.waitForTree(({ tree }) => tree.includes('Missing'), { timeoutMs: 40 })).matched, false);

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

        const result = await run();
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
        console.log('PASS installed rc.4 parallelInput: two private channels, parked reuse, error disposal, and selection rebind without formProbe.');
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

    console.log('PASS installed rc.4 embedded dispatch: slimmed concurrent ledger, parked parallelInput, wire cancellation and native receipts.');
  } finally {
    for (const fiber of mounted.reverse()) await fiber.dispose();
    hooks.deregister();
  }
}
