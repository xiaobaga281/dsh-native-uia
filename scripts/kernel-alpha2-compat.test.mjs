#!/usr/bin/env node
// Regression tests for the installed DSH component graph and cuaAppCastHelperPath.
// Runs against DSH_UIA_QA_ASAR via DeepSeek Harness.exe (ELECTRON_RUN_AS_NODE=1);
// launches zero native helpers, windows, or desktop input.
import { findHost, checkHostVersion } from './qa-host.mjs';
import { versionSatisfiesRange } from '../src/host-compat.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const archive = path.resolve(process.argv[2] || findHost());

if (!process.versions.electron) {
  const exe = path.resolve(archive, '..', '..', 'DeepSeek Harness.exe');
  process.stdout.write(execFileSync(exe, [SELF, archive], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  }));
} else {
  const base = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai');
  const hostVersion = JSON.parse(fs.readFileSync(path.join(base, 'dsh-cua', 'package.json'), 'utf8')).version;
  checkHostVersion(hostVersion);
  // A mixed installation may satisfy our broad peer ranges but violate the
  // desktop runtime's own pins. Read those pins, not a duplicated version table.
  const runtime = JSON.parse(fs.readFileSync(path.join(archive, 'dsh', 'package.json'), 'utf8'));
  const windows = JSON.parse(fs.readFileSync(path.join(base, 'dsh-cua-windows', 'package.json'), 'utf8'));
  // Import hooks can make a package load even when the installer will reject its peer range.
  const { peerDependencies } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const name of [...Object.keys(peerDependencies), '@deepseek-ai/dsh-cua-windows', '@deepseek-ai/dsh-computer-use']) {
    const metadata = path.join(archive, 'dsh', 'node_modules', name, 'package.json');
    const { version } = JSON.parse(fs.readFileSync(metadata, 'utf8'));
    for (const owner of [runtime, windows]) {
      const required = owner.dependencies?.[name];
      if (required && name.startsWith('@deepseek-ai/dsh-'))
        assert(versionSatisfiesRange(version, required), `${owner.name} requires ${name}@${required}, found ${version}`);
    }
    const range = peerDependencies[name];
    if (!range) continue;
    for (const includePrerelease of [false, true]) {
      assert(versionSatisfiesRange(version, range, { includePrerelease }),
        `${name}@${version} does not satisfy ${range} (includePrerelease=${includePrerelease})`);
    }
  }
  const requireHost = createRequire(pathToFileURL(path.join(archive, 'dsh', 'package.json')));
  const rootUrl = new URL('../', import.meta.url).href;
  const kernelCuaUrl = new URL('../kernel/cua/lib/index.js', import.meta.url).href;
  const hooks = registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith('@deepseek-ai/') && ctx.parentURL?.startsWith(rootUrl)) {
        return { url: pathToFileURL(requireHost.resolve(spec)).href, shortCircuit: true };
      }
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      const r = next(url, ctx);
      if (url === kernelCuaUrl) {
        return {
          ...r,
          source: String(r.source) + '\nexport { installCuaTools as __testInstallCuaTools, CuaAccess as __testCuaAccess };\n',
        };
      }
      return r;
    },
  });

  const tempDirs = [];
  const makeTemp = (prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (predicate, label, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timeout waiting for: ' + label);
      await pause(10);
    }
  };

  try {
    const { Context } = await import('@deepseek-ai/cordis');
    const loaderPackage = await import('@deepseek-ai/cordis-plugin-loader');
    const { Loader } = loaderPackage;
    const { default: Registry } = await import(pathToFileURL(path.join(base, 'dsh-computer-use', 'lib', 'index.js')).href);
    const { SkillRegistry, renderSkillContent } = await import(pathToFileURL(path.join(base, 'dsh-skill', 'lib', 'index.js')).href);
    const { RemoteError } = await import('@deepseek-ai/dsh-typert-protocol');
    const embeddedWin = await import('../kernel/cua-windows/lib/index.js');
    const { __testInstallCuaTools, __testCuaAccess } = await import('../kernel/cua/lib/index.js');
    const { superviseKernel } = await import('../src/kernel-lifecycle.js');
    const { createSceneMutationLedger } = await import('../src/scene-fence.js');
    const { assertCurrentGuard } = await import('../src/guard.js');

    // 1. Static import safety: removed subpath must not appear in kernel/ or src/.
    {
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) return walk(p);
        return ent.name.endsWith('.js') ? [p] : [];
      });
      const hits = [];
      for (const rel of ['kernel', 'src']) {
        for (const file of walk(fileURLToPath(new URL(`../${rel}`, import.meta.url)))) {
          const text = fs.readFileSync(file, 'utf8');
          if (text.includes('dsh-ptc-runtime-node/configuration')) hits.push(file);
        }
      }
      assert.deepEqual(hits, [], 'removed subpath imported in: ' + hits.join(', '));
    }

    // 2. cuaAppCastHelperPath staged preference, bundled fallback, and disposal.
    {
      const bundledAppCast = fileURLToPath(new URL('../kernel/cua-windows/native/bin/win-x64/dsh-app-cast-helper.exe', import.meta.url));
      assert.equal(fs.existsSync(bundledAppCast), true, 'bundled dsh-app-cast-helper.exe must exist');

      const stageDir = makeTemp('yuping-appcast-stage-');
      const fakeCua = path.join(stageDir, 'dsh-cua-windows.exe');
      const fakeCast = path.join(stageDir, 'dsh-app-cast-helper.exe');
      fs.writeFileSync(fakeCua, 'stub-cua');
      fs.writeFileSync(fakeCast, 'stub-cast');

      const localized = path.join(stageDir, '中文');
      fs.mkdirSync(path.join(localized, 'zh-Hans'), {recursive:true});
      fs.copyFileSync(fakeCua, path.join(localized, path.basename(fakeCua)));
      fs.copyFileSync(fakeCast, path.join(localized, path.basename(fakeCast)));
      fs.writeFileSync(path.join(localized, 'zh-Hans', 'test.resources.dll'), 'resource');
      for (const [label, helperPath, expectedCast] of [
        ['localized', path.join(localized, path.basename(fakeCua)), null],
        ['staged sibling', fakeCua, fakeCast],
        ['bundled fallback', process.execPath, path.resolve(bundledAppCast)],
      ]) {
        const ctx = new Context();
        ctx.provide('yupingSceneLedger', createSceneMutationLedger());
        ctx.provide('yupingGuard', async (req) => assertCurrentGuard(req));
        ctx.provide('subprocess', { spawn() { throw new Error('must not spawn'); } });
        ctx.provide('systemPrompt', { getSectionOrder: () => 0, section: () => () => {} });
        ctx.provide('agents', { list: () => [], get: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: null }) });
        ctx.provide('tools', { register: () => () => {}, include: () => () => {}, get: () => undefined, registered: () => undefined });
        const reg = ctx.plugin(Registry);
        await reg.await();
        const fiber = ctx.plugin(embeddedWin, embeddedWin.Config({
          helperPath,
          recentActivityWindowMs: 'off',
          offerSkill: false,
          agentPreset: false,
        }));
        await fiber.await();
        assert.equal(fiber.state, 2, label + ': kernel fiber active');
        const cast = ctx.get('cuaAppCastHelperPath');
        if (label === 'localized') {
          assert.match(cast, /^[\x20-\x7e]+$/);
          assert.equal(fs.readFileSync(cast, 'utf8'), 'stub-cast');
          assert.equal(fs.readFileSync(path.join(path.dirname(cast), 'zh-Hans', 'test.resources.dll'), 'utf8'), 'resource');
        } else assert.equal(ctx.get('cuaAppCastHelperPath'), expectedCast, label + ': cuaAppCastHelperPath mismatch');
        await fiber.dispose();
        if (label === 'localized') assert.equal(fs.existsSync(cast), false);
        assert.equal(ctx.get('cuaAppCastHelperPath'), undefined, label + ': cuaAppCastHelperPath must clear on dispose');
        await reg.dispose();
      }
    }

    // 3. superviseKernel waits while another provider owns cuaAppCastHelperPath.
    {
      const root = new Context();
      const loaderFiber = await root.plugin(Loader, { baseUrl: pathToFileURL(path.join(archive, 'dsh/package.json')).href });
      const loader = root.get('loader');
      let controller;
      const noopKernel = {
        inject: ['computerUse'],
        apply(c) {
          c.effect(function* () { yield c.computerUse.register('yuping-test'); });
        },
      };
      const ui = await import('@deepseek-ai/dsh-cua');
      const { default: Group } = await import('@deepseek-ai/dsh-cua/runtime-group');
      const fakeCompanion = (key) => ({ apply(c) { c.provide(key, {}); } });
      const modules = {
        '@deepseek-ai/cordis-plugin-loader': loaderPackage,
        '@deepseek-ai/dsh-cua': ui,
        '@deepseek-ai/dsh-cua/runtime-group': Group,
        '@deepseek-ai/dsh-computer-use': Registry,
        '@deepseek-ai/dsh-frame-forwarding': fakeCompanion('frameForwarding'),
        '@deepseek-ai/dsh-app-cast': fakeCompanion('appCast'),
        'dsh-native-uia': {
          apply(c) {
            controller = superviseKernel(c, {
              registryPlugin: Registry,
              kernelPlugin: noopKernel,
              config: () => ({}),
              interval: 20,
            });
          },
        },
      };
      loader.import = async (name) => {
        assert.ok(modules[name], 'unexpected loader import: ' + name);
        return modules[name];
      };
      await loader.root.update([
        { id: 'ui-cua', name: '@deepseek-ai/dsh-cua', config: { enabled: false } },
        { id: 'native-uia', name: 'dsh-native-uia' },
      ]);
      await waitFor(() => controller?.snapshot().state === 'active', 'initial embedded active');
      await controller.dispose();
      await loader.root.update([{ id: 'ui-cua', name: '@deepseek-ai/dsh-cua', config: { enabled: false } }]);
      const blocker = root.provide('cuaAppCastHelperPath', 'C:\\fake\\dsh-app-cast-helper.exe');
      await loader.root.update([
        { id: 'ui-cua', name: '@deepseek-ai/dsh-cua', config: { enabled: false } },
        { id: 'native-uia', name: 'dsh-native-uia' },
      ]);
      await waitFor(() => controller?.snapshot().detail?.includes('（cuaAppCastHelperPath）'), 'blocked by cuaAppCastHelperPath');
      blocker();
      await waitFor(() => controller?.snapshot().state === 'active', 'resumes after cuaAppCastHelperPath released');
      await loader.root.update([]);
      await loaderFiber.dispose();
    }

    // 4. CuaAccess ptcConfiguration & enablePersistentPtc (0.4.0-alpha.2 RemoteError contract).
    {
      const ctx = new Context();
      ctx.provide('agents', { get: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: null }) });
      const access = new __testCuaAccess(
        ctx,
        { activeApplications: () => new Map(), onHandlesChanged: () => () => {}, consentSession: (a) => a.id },
        async () => ({}),
        () => ({}),
      );
      assert.deepEqual(access.ptcConfiguration(), { persistent: false });
      assert.equal(Object.hasOwn(access.ptcConfiguration(), 'writable'), false);
      await assert.rejects(
        access.enablePersistentPtc(),
        (err) => err instanceof RemoteError && err.code === 'cua/ptc-runtime-unavailable',
      );
      const offNonPersistent = ctx.provide('ptcRuntime', { retainsState: false });
      assert.deepEqual(access.ptcConfiguration(), { persistent: false });
      await assert.rejects(
        access.enablePersistentPtc(),
        (err) => err instanceof RemoteError && err.code === 'cua/ptc-persistence-unsupported',
      );
      offNonPersistent();
      const offPersistent = ctx.provide('ptcRuntime', { retainsState: true });
      assert.deepEqual(access.ptcConfiguration(), { persistent: true });
      await access.enablePersistentPtc();
      offPersistent();
      access.dispose?.();
    }

    // 5. progressiveDisclosure ON/OFF, rc.4 registered() fallback, and registerProvider-less fallback.
    {
      const dummyTool = { name: 'cua', description: 'fixture', parameters: {}, output: { schema: {} }, execute: async () => ({}) };
      const skillTool = { name: 'skill', description: 'load skill', parameters: {}, output: { schema: {} }, execute: async () => ({}) };
      const body = fs.readFileSync(new URL('../kernel/cua/assets/computer-use.md',import.meta.url),'utf8').trimEnd();
      for (const lookupStyle of ['getRegistration', 'registered']) {
        const ctx = new Context();
        const skillFiber = ctx.plugin(SkillRegistry);
        await skillFiber.await();
        let section = null;
        ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: (s) => { section = s; return () => {}; } });
        ctx.provide('tools', {
          register: () => () => {},
          include: () => () => {},
          get: (name) => (name === 'skill' ? skillTool : undefined),
          [lookupStyle]: (name) => (name === 'skill' ? skillTool : undefined),
        });
        const dispose = __testInstallCuaTools(
          ctx,
          { agentPreset: false, offerSkill: true, progressiveDisclosure: true },
          dummyTool,
          'RAW_API_GUIDANCE_SENTINEL',
          'PROGRAM_GUIDANCE_SENTINEL',
          async () => {},
        );
        await pause(20);
        const text = section.text({ agent: undefined, scope: undefined });
        assert.match(text, /skill\(\{ name: "computer-use" \}\)/, lookupStyle + ': expected short disclosure hint');
        assert.doesNotMatch(text, /RAW_API_GUIDANCE_SENTINEL/, lookupStyle + ': full API must be deferred');
        const skillDoc = await ctx.skills.get('computer-use');
        assert.ok(skillDoc, lookupStyle + ': computer-use skill must resolve');
        assert.match(skillDoc.content, /# CUA API reference and platform rules/);
        assert.match(skillDoc.content, /RAW_API_GUIDANCE_SENTINEL/);
        assert.match(skillDoc.content, /# YuPing — Acting on the user/);
        assert(skillDoc.content.endsWith(body),'progressive disclosure must deliver the complete guide');
        assert.equal(skillDoc.content.split(body).length,2,'guide appears exactly once');
        if (typeof renderSkillContent === 'function') {
          const rendered = renderSkillContent(skillDoc);
          assert.equal(rendered.split(skillDoc.content).length, 2, 'host renderer must preserve the complete API and guide exactly once');
        }
        await dispose();
        await skillFiber.dispose();
      }

      // Without skill tool -> falls back to inline guidance.
      {
        const ctx = new Context();
        const skillFiber = ctx.plugin(SkillRegistry);
        await skillFiber.await();
        let section = null;
        ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: (s) => { section = s; return () => {}; } });
        ctx.provide('tools', {
          register: () => () => {},
          include: () => () => {},
          get: () => undefined,
          getRegistration: () => undefined,
        });
        const dispose = __testInstallCuaTools(
          ctx,
          { agentPreset: false, offerSkill: true, progressiveDisclosure: true },
          dummyTool,
          'RAW_API_GUIDANCE_SENTINEL',
          'PROGRAM_GUIDANCE_SENTINEL',
          async () => {},
        );
        await pause(20);
        assert.equal(section.text({ agent: undefined, scope: undefined }), 'RAW_API_GUIDANCE_SENTINEL');
        const rulesOnly = await ctx.skills.get('computer-use');
        assert.equal(rulesOnly?.content, body, 'inline API must leave the complete rules available in the registry');
        await dispose();
        await skillFiber.dispose();
      }

      // Legacy skills registry without registerProvider -> graceful registerComputerUseSkill fallback.
      {
        const ctx = new Context();
        const registered = [];
        let section = null;
        ctx.provide('skills', { register: (entry) => { registered.push(entry); return () => {}; } });
        ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: (s) => { section = s; return () => {}; } });
        ctx.provide('tools', {
          register: () => () => {},
          include: () => () => {},
          get: (name) => (name === 'skill' ? skillTool : undefined),
          registered: (name) => (name === 'skill' ? skillTool : undefined),
        });
        const dispose = __testInstallCuaTools(
          ctx,
          { agentPreset: false, offerSkill: true, progressiveDisclosure: true },
          dummyTool,
          'RAW_API_GUIDANCE_SENTINEL',
          'PROGRAM_GUIDANCE_SENTINEL',
          async () => {},
        );
        await pause(20);
        assert.equal(section.text({ agent: undefined, scope: undefined }), 'RAW_API_GUIDANCE_SENTINEL');
        assert.equal(registered.length, 1);
        assert.equal(registered[0].name, 'computer-use');
        assert.equal(registered[0].content, body, 'legacy registration must include all operating rules');
        await dispose();
      }
    }

    // 6. cuaPrograms.registerExtension reloads program stack while keeping the same service reference.
    {
      const ctx = new Context();
      const agent = {id:'program-reader',session:{id:'fixture'},ctx};
      let mounted, visible=false;
      const { markProgramRead } = await import('../src/host/program-reads.js');
      const {defineTool}=await import('@deepseek-ai/dsh-tools');
      const fixtureTool=name=>defineTool({name,description:'fixture',parameters:{},
        output:{schema:{type:'string'},render:()=>[]},execute:()=>''});
      const read=fixtureTool('computer_find');
      markProgramRead(read);
      // Mount the real private runtime without launching a program. With these
      // dependencies absent only cuaPrograms exists and no registry is constructed.
      for(const service of ['fs','subprocess','sandbox','sandboxPolicy']) ctx.provide(service,{});
      ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: () => () => {} });
      ctx.provide('agents', { list: () => [agent], get: () => agent, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: null }) });
      ctx.provide('workingDirectory', { host: () => undefined, ensure: async () => os.tmpdir(), current: () => undefined });
      ctx.provide('tools', {
        register: () => () => {},
        include: registry => {
          mounted=registry;
          return () => { if (mounted===registry) mounted=undefined; };
        },
        get: (name,who) => who===agent ? (name==='computer_find' && visible ? read : mounted?.get(name,agent)) : undefined,
        registered: () => undefined,
        getRegistration: () => undefined,
      });
      const dummyTool=fixtureTool('cua');
      const extTool=fixtureTool('yuping_ext_fixture');
      const dispose = __testInstallCuaTools(
        ctx,
        {
          agentPreset: 'ptc',
          offerSkill: false,
          progressiveDisclosure: false,
          standaloneRunCode: { runtime: {}, executor: {} },
        },
        dummyTool,
        'RAW_API',
        'PROG_API',
        async () => {},
      );
      await waitFor(() => ctx.get('cuaPrograms') !== undefined, 'cuaPrograms service available');
      const programs = ctx.get('cuaPrograms');
      assert.equal(typeof programs.registerExtension, 'function');
      await ctx.parallel('agent/created',{agent});
      await waitFor(()=>mounted?.entry?.name==='cua_run_code','dedicated registry');
      const initial=mounted;
      assert.equal(initial.binding(read.name,agent),undefined);
      visible=true;
      assert.equal(initial.binding(read.name,agent),read);
      visible=false;
      assert.equal(initial.binding(read.name,agent),undefined);
      visible=true;
      assert.equal(mounted,initial,'visibility must not rebuild a program');
      const offExt = programs.registerExtension({
        tool: extTool,
        initializer: 'globalThis.__yupingExtFixture = true;',
      });
      await waitFor(()=>mounted && mounted!==initial && mounted.binding(extTool.name,agent)===extTool,'static extension mounted');
      const extended=mounted;
      assert.equal(extended.binding(read.name,agent),read);
      assert.equal(initial.binding(read.name,agent),undefined);
      assert.equal(ctx.get('cuaPrograms'), programs, 'cuaPrograms identity survives extension reload');
      offExt();
      offExt(); // idempotent disposer
      await waitFor(()=>mounted && mounted!==extended && !mounted.binding(extTool.name,agent),'static extension removed');
      assert.equal(mounted.binding(read.name,agent),read);
      assert.equal(ctx.get('cuaPrograms'), programs, 'cuaPrograms identity survives extension removal');
      await dispose();
    }

    console.log(`PASS kernel alpha.2 compat (${hostVersion}): imports clean, cuaAppCastHelperPath staged/fallback/dispose, superviseKernel guard, ptcConfiguration/enablePersistentPtc RemoteError, progressiveDisclosure + rc.4 registered() + legacy skills fallback, cuaPrograms.registerExtension.`);
  } finally {
    hooks.deregister();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
