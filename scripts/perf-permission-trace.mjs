#!/usr/bin/env node
/**
 * Trace how many persistent permission-store transactions one embedded `cua` operation performs.
 * Uses the real embedded provider, real CuaPermissionStore, storageDomain + JsonStorageBackend
 * semantics against synthetic files inside an isolated temp directory. Native requests are stubbed.
 */
import { findHost } from './qa-host.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';

const SELF = fileURLToPath(import.meta.url);
const archive = path.resolve(process.argv[2] || findHost());
if (!process.versions.electron) {
  const exe = path.resolve(archive, '..', '..', 'DeepSeek Harness.exe');
  process.stdout.write(execFileSync(exe, [SELF, archive], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 60000,
  }));
} else {
  const requireHost = createRequire(pathToFileURL(path.join(archive, 'dsh', 'package.json')));
  const kernelRoot = new URL('../kernel/', import.meta.url).href;
  const windowsProviderUrl = new URL('../kernel/cua-windows/lib/index.js', import.meta.url).href;
  const sharedDomainUrl = pathToFileURL(path.join(archive, 'dsh/node_modules/@deepseek-ai/dsh-storage-domain/lib/index.js')).href;
  const jsonModule = await import(pathToFileURL(path.join(archive, 'dsh/node_modules/@deepseek-ai/dsh-storage-json/lib/index.js')).href);
  const domainModule = await import(sharedDomainUrl);

  registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith('@deepseek-ai/') && ctx.parentURL?.startsWith(kernelRoot))
        return { url: pathToFileURL(requireHost.resolve(spec)).href, shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      const loaded = next(url, ctx);
      if (url === windowsProviderUrl) {
        const source = String(loaded.source)
          .replace('(_owner, native) => runtime.connect({', '(_owner, native) => globalThis.__perfChannel({')
          .replace('createInputChannel: (_owner,native)=>runtime.connect({', 'createInputChannel: (_owner,native)=>globalThis.__perfChannel({');
        return { ...loaded, source };
      }
      return loaded;
    },
  });

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yuping-perm-trace-'));
  const profileDir = path.join(tempRoot, 'profile');
  const storageRoot = path.join(tempRoot, 'storages');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(storageRoot, { recursive: true });
  try {
    const fixtureAppId = '1'.repeat(64);
    let openCount = 0, lockWrites = 0, nativeCalls = 0;
    const backend = new jsonModule.JsonStorageBackend(storageRoot);
    const storage = { backend: { get: name => name === 'json' ? backend : undefined } };
    const storageDomain = new domainModule.DomainFacility({
      storage, emit() {}, logger: { warn() {}, error() {} },
    }, { backend: 'json', routes: {} });
    const open = storageDomain.open.bind(storageDomain);
    storageDomain.open = spec => { openCount++; return open(spec); };
    const origWrite = fs.promises.writeFile;
    fs.promises.writeFile = function (target, ...rest) {
      if (String(target).endsWith('.lock')) lockWrites++;
      return origWrite.call(this, target, ...rest);
    };

    syncBuiltinESMExports();
    globalThis.__perfChannel = () => {
      const done = Promise.withResolvers();
      const stdout = new PassThrough();
      const stdin = new Writable({
        write(chunk, _enc, cb) {
          const req = JSON.parse(String(chunk));
          nativeCalls++;
          let result = { dispatched: true };
          if (req.method === 'getApp') {
            const selector = String(req.params.selector);
            const known = selector === 'fixture' ? { handle: 'fixture', id: fixtureAppId, name: 'FixtureApp' }
              : { handle: 'fixture-' + selector, id: selector.padStart(64, 'a'), name: 'App-' + selector };
            result = { appHandle: known.handle, name: known.name, running: true, authorization: { id: known.id, name: known.name, executablePath: `C:\\Fixture\\${known.name}.exe`, persistable: true } };
          } else if (req.method === 'getState') result = { appHandle: req.params.appHandle, windowId: req.params.windowId, focusedWindowId: req.params.windowId, snapshotId: 's1', tree: 'Window\n Button', windows: [{ windowId: req.params.windowId, appName: 'FixtureApp', title: 'T', bounds: { x: 0, y: 0, width: 100, height: 100 }, isOnScreen: true, onCurrentSpace: true }], truncated: false };
          else if (req.method === 'listWindows') result = [{ windowId: '100', appName: 'FixtureApp', title: 'T', bounds: { x: 0, y: 0, width: 100, height: 100 }, isOnScreen: true, onCurrentSpace: true }];
          queueMicrotask(() => stdout.write(JSON.stringify({ id: req.id, result }) + '\n'));
          cb();
        },
      });
      return { stdout, stdin, done: done.promise, close: () => done.resolve(), waitForClose: () => done.promise };
    };

    const { Context } = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/cordis')).href);
    const { default: Registry } = await import('../kernel/computer-use/lib/index.js');
    const ctx = new Context();
    const agent = { id: 'agent-1', ctx, session: { id: 'agent-1', header: { origin: 'test' } } };
    ctx.provide('profileContext', { dir: profileDir });
    ctx.provide('storage', storage);
    ctx.provide('storageDomain', storageDomain);
    ctx.provide('yupingSceneLedger', {
      begin() { return { stillCurrent: () => true, finish() {} }; },
      programEpoch: () => 0, stopPrograms() {}, getMode: () => 'off',
    });
    ctx.provide('yupingGuard', async () => {});
    ctx.provide('agents', { get: (id) => (id === agent.id ? agent : undefined), turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: null }) });
    const tools = new Map();
    ctx.provide('tools', { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name); }, get: (n) => tools.get(n), getRegistration: (n) => tools.get(n) });
    ctx.provide('systemPrompt', { getSectionOrder: () => 0, section: () => () => {} });
    ctx.provide('subprocess', { spawn() { throw new Error('forbidden'); } });
    ctx.provide('userQuestions', { async ask() { return { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] }; } });
    await ctx.plugin(Registry).await();
    const fiber = ctx.plugin((await import('../kernel/cua-windows/lib/index.js')), {
      helperPath: process.execPath, recentActivityWindowMs: 'off', offerSkill: false, agentPreset: false,
      blockSystemInput: false, screenshotTarget: { longEdge: 800, maxBytes: 64000 },
    });
    await fiber.await();
    const tool = tools.get('cua');
    const exec = { agent, signal: new AbortController().signal, callId: 'c1' };
    await tool.execute({ method: 'getApp', params: { selector: 'fixture' } }, exec);
    await tool.execute({ method: 'listWindows', params: { appHandle: 'fixture' } }, exec);

    const measure = async (method, params) => {
      openCount = 0; lockWrites = 0; nativeCalls = 0;
      const start = performance.now();
      for (let i = 0; i < 30; i++) await tool.execute({ method, params }, exec);
      const ms = (performance.now() - start) / 30;
      assert.ok(lockWrites >= 30, 'application lock instrumentation missing');
      assert.equal(nativeCalls, 30);
      return { method, avgMs: Number(ms.toFixed(3)), domainOpensPerCall: openCount / 30, lockFilesPerCall: lockWrites / 30, nativeRequestsPerCall: nativeCalls / 30 };
    };
    const rows = [
      await measure('getState', { appHandle: 'fixture', windowId: '100' }),
      await measure('invoke', { appHandle: 'fixture', windowId: '100', snapshotId: 's1', elementId: '42/1' }),
    ];
    // 4 distinct applications executing concurrently: this is where a shared permission lock hurts.
    const multi = [];
    for (let index = 0; index < 4; index++) {
      await tool.execute({ method: 'getApp', params: { selector: String(index) } }, exec);
    }
    for (const lanes of [1, 2, 4]) {
      const tasks = Array.from({ length: lanes }, (_, index) => ({ appHandle: index === 0 ? 'fixture' : `fixture-${index - 1}`, windowId: String(100 + index) }));
      await Promise.all(tasks.map((params) => tool.execute({ method: 'getState', params }, exec)));
      openCount = 0; lockWrites = 0; nativeCalls = 0;
      const start = performance.now();
      for (let i = 0; i < 30; i++) await Promise.all(tasks.map((params) => tool.execute({ method: 'getState', params }, exec)));
      multi.push({ lanes, batchAvgMs: Number(((performance.now() - start) / 30).toFixed(3)), domainOpensPerBatch: Number((openCount / 30).toFixed(1)) });
    }
    // Four read requests for the SAME application: NativeClient serializes them and the
    // in-process application queue prevents 20/40/80 ms cross-process lock backoff.
    await Promise.all(Array.from({ length: 4 }, (_, index) => tool.execute({ method: 'getState', params: { appHandle: 'fixture', windowId: String(200 + index) } }, exec)));
    const sameStart = performance.now();
    for (let i = 0; i < 30; i++) {
      await Promise.all(Array.from({ length: 4 }, (_, index) => tool.execute({ method: 'getState', params: { appHandle: 'fixture', windowId: String(200 + index) } }, exec)));
    }
    const sameApp4 = Number(((performance.now() - sameStart) / 30).toFixed(3));
    console.log(JSON.stringify({ serial: rows, concurrent: multi, sameApp4ConcurrentBatchMs: sameApp4 }, null, 2));
    fs.promises.writeFile = origWrite;
    syncBuiltinESMExports();
    await fiber.dispose();
    await backend.close();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}
