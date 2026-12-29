#!/usr/bin/env node
// Real RC.4 Include composition; deliberately does not open a profile or mount native providers.
import { findHost, checkHostVersion } from './qa-host.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';

const script = fileURLToPath(import.meta.url);
const input = process.argv[2] ?? process.env.DSH_UIA_QA_ASAR;
export function runHostCompositionRegression(archive) {
  const asar = fs.realpathSync(archive);
  assert.equal(path.basename(asar), 'app.asar');
  assert.equal(path.basename(path.dirname(asar)), 'resources');
  const exe = path.resolve(asar, '..', '..', 'DeepSeek Harness.exe');
  return execFileSync(exe, [script, '--electron-worker', asar], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 30000,
  }).trim();
}

async function test(asar) {
  const packages = path.join(asar, 'dsh', 'node_modules', '@deepseek-ai');
  const hostPackage = JSON.parse(fs.readFileSync(path.join(packages, 'dsh-cua', 'package.json'), 'utf8'));
  checkHostVersion(hostPackage.version);
  const hostVersion = hostPackage.version;
  const requireHost=createRequire(path.join(asar,'dsh','package.json'));
  const semver=requireHost('semver');
  const manifest=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  const {versionSatisfiesRange}=await import('../src/host-compat.js');
  const probes=[['0.3.0-rc.1',false,false],['0.3.0-rc.2',false,false],['0.3.0-rc.3',false,false],['0.3.0-rc.4',false,false],['0.3.0',false,false],['0.3.1-alpha.1',false,false],['0.4.0-alpha.1',false,false],['0.4.0-alpha.2',false,false],['0.4.0-rc.1',true,true],['0.4.0-rc.2',true,true],['0.4.0',true,true],['0.4.1',true,true],['0.4.1-alpha.1',false,true],['0.4.9',true,true],['0.5.0-0',false,true],['0.5.0-alpha.1',false,true],['0.5.0',true,true],['1.0.0',true,true]];
  for (const [v,npm,dsh] of probes) for(const includePrerelease of [false,true]) {
    const expected=includePrerelease?dsh:npm;
    assert.equal(semver.satisfies(v,manifest.engines.dsh,{includePrerelease}),expected,'host range '+v);
    assert.equal(versionSatisfiesRange(v,manifest.engines.dsh,{includePrerelease}),expected,'doctor range '+v);
  }
  for (const [name,range] of Object.entries(manifest.peerDependencies)) {
    const actual=JSON.parse(fs.readFileSync(path.join(packages,name.slice('@deepseek-ai/'.length),'package.json'),'utf8')).version;
    for(const includePrerelease of [false,true]) {
      assert.equal(semver.satisfies(actual,range,{includePrerelease}),true,name+' actual host '+actual);
      assert.equal(versionSatisfiesRange(actual,range,{includePrerelease}),true,name+' doctor range '+actual);
    }
  }
  const rootURL=new URL('../',import.meta.url).href;
  const hook=registerHooks({resolve(spec,ctx,next) {
    if(spec.startsWith('@deepseek-ai/') && ctx.parentURL?.startsWith(rootURL)) return {url:pathToFileURL(requireHost.resolve(spec)).href,shortCircuit:true};
    return next(spec,ctx);
  }});
  try {
    const {Config}=await import('../src/index.js');
    const embedded=await import('../kernel/cua-windows/lib/index.js');
    assert.equal(Config({}).progressiveDisclosure,true);
    assert.throws(()=>Config({progressiveDisclosure:'false'}));
    assert.equal(Config({}).simulateUserInput,false);
    assert.notEqual(Config.dict.simulateUserInput.meta.volatile,true,'Official simulation config is not a live preference');
    assert.equal(Config({simulateUserInput:false}).simulateUserInput,false);
    assert.equal(Config({simulateUserInput:true}).simulateUserInput,true);
    assert.throws(()=>Config({simulateUserInput:'true'}));
    const source=fs.readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
    // Invoke the production configuration callback with inert dependency fixtures;
    // no plugin apply, profile, helper launch, desktop entry or input runs here.
    const callback=source.match(/config: (async \(\{ signal \} = \{\}\) => \{[\s\S]*?\n    \}),\r?\n  \}\);/)?.[1];
    assert.ok(callback,'kernel configuration callback not located');
    for(const [config,expected] of [[Config({}),false],[Config({simulateUserInput:false,progressiveDisclosure:false}),false],[Config({simulateUserInput:true}),true]]) {
      for(const enabled of [false,true]) {
        let reconciles=0;
        const fake={prepare:async()=>'/pure-fixture'};
        const optional=()=>({entry:{fiber:{effectiveConfig:{enabled:{get:()=>enabled}}}}});
        const prefs={reconcileInput:async()=>{reconciles++;return 'unchanged';}};
        const load=new Function('helper','optional','prefs','logger','config','return ('+callback+');');
        const outgoing=await load(fake,optional,prefs,()=>{},config)();
        assert.equal(outgoing.progressiveDisclosure,config.progressiveDisclosure);
        assert.equal(embedded.Config(outgoing).progressiveDisclosure,config.progressiveDisclosure);
        assert.equal(outgoing.simulateUserInput,expected);
        assert.equal(embedded.Config(outgoing).simulateUserInput,expected);
        assert.equal('blockSystemInput' in outgoing,false);
        assert.equal('requireSystemInputApproval' in outgoing,false);
        assert.equal(reconciles,enabled?0:1);
      }
    }
  } finally { hook.deregister(); }
  const { parseEntryYaml, applyEntryPatches } = await import(pathToFileURL(
    path.join(packages, 'cordis-plugin-include', 'lib', 'index.js')).href);
  const official = parseEntryYaml(fs.readFileSync(path.join(packages, 'dsh-web-app', 'cua.patch.yml'), 'utf8'));
  const plugin = parseEntryYaml(fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'));
  const ids = ['ui-cua', 'cua-runtime', 'cua-provider-registry', 'cua-windows', 'frame-forwarding', 'app-cast', 'cua-animations'];
  const flatten = (data) => {
    const rows = new Map();
    function walk(list) {
      for (const row of list) {
        assert.ok(!rows.has(row.id), 'duplicate config row: ' + row.id);
        rows.set(row.id, row);
        if (row.group && Array.isArray(row.config)) walk(row.config);
      }
    }
    walk(data);
    return rows;
  };
  function compose(...layers) {
    const warnings = [];
    const data = applyEntryPatches([], layers.flat(), (...warning) => warnings.push(warning)).data;
    assert.deepEqual(warnings, []);
    return flatten(data);
  }
  const base = compose(official);
  const install = compose(official, plugin);
  assert.equal(install.get('native-uia')?.name, 'dsh-native-uia');
  assert.deepEqual([...install.keys()].filter(id=>!base.has(id)),['native-uia'],'no optional companion rows required for activation');
  for (const id of ids) assert.deepEqual(install.get(id), base.get(id), id + ' must retain its official row/ownership');
  const offNative = [{ id: 'native-uia', name: 'dsh-native-uia', disabled: true }];
  const stopped = compose(official, plugin, offNative);
  assert.equal(stopped.get('native-uia').disabled, true);
  for (const id of ids) assert.deepEqual(stopped.get(id), base.get(id), id + ' must be restorable with bundle installed');

  const offOfficial = [{
    id: 'ui-cua', name: '@deepseek-ai/dsh-cua', config: { enabled: false, blockAnimations: true },
  }];
  const chooser = compose(official, plugin, offOfficial);
  assert.deepEqual(chooser.get('ui-cua').disabled, base.get('ui-cua').disabled,
    'the official setting may change; the preference service row must remain');
  assert.deepEqual(chooser.get('ui-cua').config, offOfficial[0].config);
  const stoppedWithPreference = compose(official, plugin, offNative, offOfficial);
  assert.deepEqual(stoppedWithPreference.get('ui-cua').config, offOfficial[0].config, 'disable must not rewrite preferences');
  const restart = compose(official, plugin, offOfficial);
  assert.deepEqual([...restart], [...chooser], 'recomposition cannot retain previous process state');

  const uninstalled = compose(official, offOfficial);
  assert.equal(uninstalled.has('native-uia'), false);
  for (const id of ids.filter((id) => id !== 'ui-cua')) assert.deepEqual(uninstalled.get(id), base.get(id));
  assert.deepEqual(uninstalled.get('ui-cua').config, offOfficial[0].config, 'uninstall preserves deliberate user settings');
  console.log(`PASS DSH ${hostVersion} Include: install, disable, re-enable, official setting preservation, uninstall/recompose.`);
  await checkManager({ asar, packages, compose, official, plugin, base, hostVersion });
}

/** Real manager operations, with only HMR reconciliation and pnpm transport isolated.
 * The official rows retain the same active Fiber identities throughout the fixture.
 */
async function checkManager({ asar, packages, compose, official, plugin, base, hostVersion }) {
  const { PluginManager } = await import(pathToFileURL(path.join(packages, 'dsh-plugin-manager', 'lib', 'index.js')).href);
  const methods = PluginManager.prototype;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-uia-manager-'));
  try {
    const addon = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const name = addon.name;
    const manifestFile = path.join(tmp, 'package.json');
    const staged = path.join(tmp, 'node_modules', name);
    fs.mkdirSync(staged, { recursive: true });
    const patchFile = path.join(staged, 'cordis.patch.yml');
    const currentPatch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
    fs.writeFileSync(path.join(staged, 'package.json'), JSON.stringify(addon));
    fs.writeFileSync(patchFile, currentPatch);
    const readManifest = () => JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const writeManifest = (m) => fs.writeFileSync(manifestFile, JSON.stringify(m, null, 2));
    const chosen = () => readManifest().dsh.profile.bundles.includes(name);
    const installed = () => Object.hasOwn(readManifest().dependencies, name);
    writeManifest({ name: 'synthetic-yuping-host', private: true, version: '0.0.0',
      dsh: { profile: { bundles: [], mode: 'fixture' } }, dependencies: { 'other-plugin': '0.0.0' } });
    const installLocally = () => writeManifest({ ...readManifest(), dependencies: { ...readManifest().dependencies, [name]: 'file:./fixture' } });
    const activeOfficial = [...base.values()].map((options, i) => ({ options, fiber: { uid: i + 1 } }));
    const officialKernel = activeOfficial.find((entry) => entry.options.id === 'cua-windows');
    assert.ok(officialKernel?.fiber.uid);
    let entries = activeOfficial;
    const hostEntries = {
      entries: () => entries[Symbol.iterator](),
    };
    const reconcile = async () => {
      const selected = compose(official, ...(chosen() ? [plugin] : []));
      entries = [...selected.values()].map((options, i) =>
        activeOfficial.find(({ options: prior }) => prior.id === options.id)
        ?? { options, fiber: { uid: 100 + i } });
      return { testReloaded: true };
    };
    let removeCalls = 0;
    const manager = {
      profile: { dir: tmp, installAnchor: path.join(asar, 'dsh'), startedBundles: [] },
      ctx: { loader: hostEntries },
      ownerContext: { get: (key) => key === 'hmr' ? { runExclusive: (job) => job() } : undefined },
      managementBundles: new Set(),
      installedFrom: new Map(),
      configuredRegistries: {},
      abort: new AbortController(),
      // Skip UI/localization and external package execution; preserve actual manager checks.
      change: async (operation) => { const result = {}; await operation(result); return result; },
      listing: () => [{ name, removable: true, enabled: chosen(), installed: installed() }],
      reload: reconcile,
      publishAndReload: reconcile,
      async runPnpm(args) {
        assert.deepEqual(args, ['remove', name]);
        removeCalls++;
        const manifest = readManifest();
        delete manifest.dependencies[name];
        writeManifest(manifest);
        return { exitCode: 0, timedOut: false };
      },
    };
    for (const key of ['configure', 'bundleRows', 'protectsManager', 'selectBundle', 'setBundleEnabled', 'removeBundle']) {
      manager[key] = methods[key];
      assert.equal(typeof manager[key], 'function', key);
    }
    const checkOfficialStillRunning = () => {
      for (const official of activeOfficial) assert.ok(entries.includes(official));
      assert.equal(entries.find((entry) => entry.options.id === 'cua-windows'), officialKernel);
      assert.ok(officialKernel.fiber.uid);
    };

    installLocally();
    const owned = manager.bundleRows(name);
    assert.deepEqual(owned.map((row) => row.id), ['native-uia'], 'PluginManager requires only the main row');
    await manager.setBundleEnabled(name, true);
    assert.equal(chosen(), true);
    checkOfficialStillRunning();

    // Negative control reproduces the original class of bug with the *actual* RC.4 guard.
    fs.writeFileSync(patchFile, currentPatch + "\n- insert:\n    - id: ui-cua\n      name: '@deepseek-ai/dsh-cua'\n");
    await assert.rejects(manager.removeBundle(name), { code: 'bundle-in-use' });
    assert.equal(removeCalls, 0, 'actual manager must block before package removal');
    assert.equal(installed(), true);
    checkOfficialStillRunning();
    fs.writeFileSync(patchFile, currentPatch);

    await manager.setBundleEnabled(name, true);
    await manager.removeBundle(name);
    assert.equal(chosen(), false);
    assert.equal(installed(), false);
    assert.equal(removeCalls, 1);
    assert.equal(readManifest().dependencies['other-plugin'], '0.0.0');
    checkOfficialStillRunning();
    installLocally();
    await manager.setBundleEnabled(name, true);
    assert.equal(chosen(), true);
    assert.equal(installed(), true);
    checkOfficialStillRunning();
    await manager.removeBundle(name);
    assert.equal(removeCalls, 2);
    checkOfficialStillRunning();
    console.log(`PASS DSH ${hostVersion} PluginManager: active official rows unchanged through enable, remove, reinstall, and remove; historical duplicate id+name triggers bundle-in-use.`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  if (input === '--electron-worker') await test(process.argv[3]);
  else {
    console.log(runHostCompositionRegression(input || findHost()));
  }
}
