#!/usr/bin/env node
/**
 * Real DomainFacility + JsonStorageBackend regression for the lock-free permission read path.
 * profileContext.dir and the JSON storage root are deliberately different directories.
 * No real profile, desktop, native helper or input is used.
 */
import { findHost } from './qa-host.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';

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
  const jsonModule = await import(pathToFileURL(path.join(archive, 'dsh/node_modules/@deepseek-ai/dsh-storage-json/lib/index.js')).href);
  const domainModule = await import(pathToFileURL(path.join(archive, 'dsh/node_modules/@deepseek-ai/dsh-storage-domain/lib/index.js')).href);

  registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith('@deepseek-ai/') && ctx.parentURL?.startsWith(kernelRoot))
        return { url: pathToFileURL(requireHost.resolve(spec)).href, shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      const loaded = next(url, ctx);
      if (url === kernelRoot + 'cua/lib/index.js')
        return { ...loaded, source: String(loaded.source) + '\nexport { CuaPermissionStore as TestStore };' };
      if (url === windowsProviderUrl) {
        const source = String(loaded.source)
          .replace('(_owner, native) => runtime.connect({', '(_owner, native) => globalThis.__permissionChannel({')
          .replace('createInputChannel: (_owner,native)=>runtime.connect({', 'createInputChannel: (_owner,native)=>globalThis.__permissionChannel({');
        return { ...loaded, source };
      }
      return loaded;
    },
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuping-perm-root-'));
  const profileDir = path.join(root, 'profiles', 'desktop');
  const storageRoot = path.join(root, 'storages');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(storageRoot, { recursive: true });
  try {
    const appId = '1'.repeat(64);
    const app = { id: appId, name: 'FixtureApp', executablePath: 'C:\\Fixture\\App1.exe' };
    const backend = new jsonModule.JsonStorageBackend(storageRoot);
    const facilityContext = {
      storage: { backend: { get: (name) => name === 'json' ? backend : undefined } },
      emit() {}, logger: { warn() {}, error() {} },
    };
    const facility = new domainModule.DomainFacility(facilityContext, { backend: 'json', routes: {} });

    let nativeCalls = 0;
    globalThis.__permissionChannel = () => {
      const done = Promise.withResolvers();
      const stdout = new PassThrough();
      const stdin = new Writable({
        write(chunk, _enc, cb) {
          const req = JSON.parse(String(chunk));
          nativeCalls++;
          let result = { dispatched: true };
          if (req.method === 'getApp') result = { appHandle: 'fixture', name: app.name, running: true, authorization: { ...app, persistable: true } };
          else if (req.method === 'listWindows') result = [{ windowId: '100', appName: app.name, title: 'T', bounds: { x: 0, y: 0, width: 100, height: 100 }, isOnScreen: true, onCurrentSpace: true }];
          else if (req.method === 'getState') result = { appHandle: req.params.appHandle, windowId: req.params.windowId, focusedWindowId: req.params.windowId, snapshotId: 's1', tree: 'Window\n Button', windows: [{ windowId: req.params.windowId, appName: app.name, title: 'T', bounds: { x: 0, y: 0, width: 100, height: 100 }, isOnScreen: true, onCurrentSpace: true }], truncated: false };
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
    const storageService = { backend: { get: (name) => name === 'json' ? backend : undefined } };
    ctx.provide('profileContext', { dir: profileDir });
    ctx.provide('storage', storageService);
    ctx.provide('storageDomain', facility);
    ctx.provide('yupingSceneLedger', {
      begin() { return { stillCurrent: () => true, finish() {} }; },
      programEpoch: () => 0, stopPrograms() {}, getMode: () => 'off',
    });
    ctx.provide('yupingGuard', async () => {});
    let onEnrich;
    ctx.provide('yupingEnrich', async (request, result) => {
      if (request.method === 'getState') await onEnrich?.();
      return result;
    });
    ctx.provide('agents', { get: (id) => (id === agent.id ? agent : undefined), turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: null }) });
    const tools = new Map();
    ctx.provide('tools', { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name); }, get: (n) => tools.get(n), getRegistration: (n) => tools.get(n) });
    ctx.provide('systemPrompt', { getSectionOrder: () => 0, section: () => () => {} });
    ctx.provide('subprocess', { spawn() { throw new Error('forbidden'); } });
    ctx.provide('userQuestions', { async ask() { return { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] }; } });
    await ctx.plugin(Registry).await();
    const fiber = ctx.plugin((await import('../kernel/cua-windows/lib/index.js')), {
      helperPath: process.execPath, recentActivityWindowMs: 'off', offerSkill: false, agentPreset: false,
      blockSystemInput: false, allowedApps: [app], screenshotTarget: { longEdge: 800, maxBytes: 64000 },
    });
    await fiber.await();
    const tool = tools.get('cua');
    const exec = { agent, signal: new AbortController().signal, callId: 'c1' };
    await tool.execute({ method: 'getApp', params: { selector: 'fixture' } }, exec);
    await tool.execute({ method: 'listWindows', params: { appHandle: 'fixture' } }, exec);

    const unitName = `cua_permissions_${requireHost('node:crypto').createHash('sha256').update(fs.realpathSync.native(profileDir)).digest('hex')}`;
    const unitFile = path.join(storageRoot, `${unitName}.json`);
    assert.ok(fs.existsSync(unitFile), 'real JSON backend must persist under the storage root, not the profile directory');

    const state = { appHandle: 'fixture', windowId: '100' };
    const lock = path.join(profileDir, 'cua-permissions.lock');
    fs.writeFileSync(lock, process.pid + '\n', { flag: 'wx' });
    try {
      for (let i = 0; i < 10; i++) await tool.execute({ method: 'getState', params: state }, { ...exec, signal: AbortSignal.timeout(2000) });
    } finally { fs.unlinkSync(lock); }
    const readCalls = nativeCalls;
    assert.equal(readCalls, 12, 'ten reads reach the native sink without a permission reload failure');
    assert.equal(fs.existsSync(path.join(profileDir, 'cua-permissions.lock')), false, 'reads must not create the profile writer lock');

    // Another process commits a persistent denial by replacing the unit atomically.
    const document = JSON.parse(fs.readFileSync(unitFile, 'utf8'));
    const { TestStore } = await import('../kernel/cua/lib/index.js');
    const store = new TestStore(ctx, [app], 150);
    const read = () => store.withReadState(exec.signal, ({ state }) => state);
    for (const invalid of [{ unit: { ...document.unit, name: 'foreign' } },
      { unit: { ...document.unit, version: 999 } }, { tables: [] }]) {
      fs.writeFileSync(unitFile, JSON.stringify({ ...document, ...invalid }));
      await assert.rejects(read());
    }
    fs.unlinkSync(unitFile);
    assert.equal((await read()).applications[appId].always.id, appId, 'first read imports legacy permissions');
    assert.ok(fs.existsSync(unitFile));
    fs.writeFileSync(unitFile, JSON.stringify(document));

    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const first = store.withApplication(appId, exec.signal, () => { entered.resolve(); return release.promise; });
    await entered.promise;
    let stray = 0;
    const controller = new AbortController();
    const second = store.withApplication(appId, controller.signal, () => stray++);
    await new Promise(resolve => setTimeout(resolve, 10));
    controller.abort();
    await assert.rejects(second, { name: 'AbortError' });
    assert.equal(store.lockTails.size, 1, 'cancelled waiter cannot remove active lock queue');
    await assert.rejects(store.withApplication(appId, exec.signal, () => stray++), /lock/i);
    release.resolve();
    await first;
    await store.withApplication(appId, exec.signal, () => {});
    assert.equal(stray, 0, 'expired or cancelled operations must never run');
    const permission = document.global.applications[appId];
    delete permission.always;
    permission.revoked += 1;
    permission.alwaysDeny = { ...app };
    for (const session of Object.values(permission.sessions)) {
      if (session.decision === 'allow') { session.decision = 'ask'; session.revision += 1; }
    }
    const tmp = path.join(storageRoot, `.${unitName}.external.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(document, null, 2));
    let enriched = false;
    onEnrich = () => {
      assert.equal(fs.existsSync(path.join(profileDir, 'cua-application-' + appId + '.lock')), false);
      fs.renameSync(tmp, unitFile);
      enriched = true;
    };
    await assert.rejects(tool.execute({ method: 'getState', params: state }, exec), { code: 'APP_ACCESS_REVOKED' });
    assert.equal(enriched, true, 'external denial during OCR prevents delivery of the raw tree');
    console.log('PASS lock-free permission reads use the real storage root, avoid writer locks, and observe external atomic revocations immediately');
    await fiber.dispose();
    await backend.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
