#!/usr/bin/env node
// Actual packaged rc.4 Context, Loader, ui-cua, ComputerUseGroup and ComputerUseRegistry.
// The native providers and renderer transports are harmless counters; no native helper,
// desktop, persistent profile, RPC listener, input, or external service is opened.
import { findHost, checkHostVersion } from './qa-host.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire, registerHooks } from 'node:module';
const self = fileURLToPath(import.meta.url);
const asar = path.resolve(findHost());
if (!process.versions.electron) {
  process.stdout.write(execFileSync(path.join(path.dirname(path.dirname(asar)), 'DeepSeek Harness.exe'),
    [self], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 40000 }));
} else {
  const nm = path.join(asar, 'dsh/node_modules');
  const req = createRequire(pathToFileURL(path.join(asar, 'dsh/package.json')));
  const base = name => path.join(nm, '@deepseek-ai', name);
  checkHostVersion(JSON.parse(fs.readFileSync(path.join(base('dsh-cua'), 'package.json'))).version);
  const hostVersion = JSON.parse(fs.readFileSync(path.join(base('dsh-cua'), 'package.json'))).version;
  const urls = Object.fromEntries(['cordis','cordis-plugin-loader','dsh-cua','dsh-cua/runtime-group','dsh-computer-use'].map(n=>{const k='@deepseek-ai/'+n;return [k,pathToFileURL(req.resolve(k)).href];}));
  registerHooks({ resolve(s,c,next) {
    if (urls[s]) return { shortCircuit: true, url: urls[s] };
    return next(s,c);
  } });
  const FiberState={ACTIVE:2};
  const {Context} = await import('@deepseek-ai/cordis');
  const loaderPackage = await import('@deepseek-ai/cordis-plugin-loader');
  const {Loader} = loaderPackage;
  const {default: Group} = await import('@deepseek-ai/dsh-cua/runtime-group');
  const ui = await import('@deepseek-ai/dsh-cua');
  const {default: Registry} = await import('@deepseek-ai/dsh-computer-use');
  const {parseEntryYaml,applyEntryPatches}=await import(pathToFileURL(req.resolve('@deepseek-ai/cordis-plugin-include')).href);
  const {ClientModuleRegistry}=await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-client-modules')).href);
  const {superviseKernel} = await import('../src/kernel-lifecycle.js');
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const errors = [];
  const wait = async (test, label) => { const deadline=Date.now()+3000;
    while(!test()){if(Date.now()>deadline) throw Error('timeout: '+label+'; last='+JSON.stringify(snapshot?.())+'; details='+JSON.stringify(diagnostics?.())+'; errors='+errors.join('|'));await pause(10);} };
  let snapshot, diagnostics;
  for (let run=0;run<2;run++) {
    const root = new Context();
    const baseUrl=pathToFileURL(path.join(asar,'dsh/package.json')).href;
    const loaderFiber = await root.plugin(Loader,{baseUrl});
    const loader = root.get('loader');
    const counts={}; const peak={};
    const released=[];
    diagnostics=()=>({counts,peak,rows:Object.values(loader.store).map(e=>[e.options.id,e.fiber?.state]),provider:root.get('computerUse')?.providerName});
    let ownMounts=0, ownReleased=0, fail=false, failCompanion, slowRelease=0, controller;
    const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
    const opts={};let mountHold, releaseHold, registryHold, frameHold, waitDep=false, configCalls=0;
    const native=(kind)=>({inject:kind==='embedded'&&waitDep?['computerUse','testDependency']:['computerUse'],apply(ctx) {
      if(kind==='embedded' && fail) throw Error('intentional startup failure');
      if(kind==='embedded') ownMounts++;
      const reg=ctx.computerUse;
      // Match the real provider's generator ownership: the registration is the last
      // resource to release, after the native teardown has actually finished.
      ctx.effect(function* () {
        yield reg.register('same-provider-name');
        counts.k=(counts.k||0)+1;peak.k=Math.max(peak.k||0,counts.k);
        yield async()=>{if(kind==='embedded'){await pause(slowRelease);if(releaseHold)await releaseHold.promise;}
          counts.k--;if(kind==='embedded'){ownReleased++;released.push('kernel');}};
      });
      if(kind==='embedded' && mountHold) return mountHold.promise;
    }});
    const contribution=(key)=>({apply(ctx){
      if(key===failCompanion)throw Error('intentional companion startup failure');
      counts[key]=(counts[key]||0)+1;peak[key]=Math.max(peak[key]||0,counts[key]);
      ctx.provide(key, {});ctx.effect(()=>async()=>{if(key==='frameForwarding' && frameHold)await frameHold.promise;counts[key]--;released.push(key);});
    }});
    const frame=contribution('frameForwarding'), cast=contribution('appCast'), anim=contribution('officialAnimation');
    const modules={
      '@deepseek-ai/cordis-plugin-loader':loaderPackage,
      '@deepseek-ai/dsh-cua':ui, '@deepseek-ai/dsh-cua/runtime-group':Group,
      '@deepseek-ai/dsh-computer-use':Registry, '@deepseek-ai/dsh-cua-windows':native('official'),
      '@deepseek-ai/dsh-frame-forwarding':frame,'@deepseek-ai/dsh-app-cast':cast,'@deepseek-ai/dsh-cua-animations':anim,
      'dsh-native-uia':{apply(ctx){controller=superviseKernel(ctx,{registryPlugin:registryHold?{async apply(c){await c.plugin(Registry);await registryHold.promise;}}:Registry,kernelPlugin:native('embedded'),...opts,
        config:()=>{configCalls++;return {};},interval:20,logger:(msg,level)=>{if(level==='error')errors.push(msg);} });snapshot=controller.snapshot;}},
    };
    // Replace just module resolution of named fixture providers, not Host Group/Entry/Context logic.
    loader.import=async name=>{assert.ok(modules[name], name);return modules[name];};
    // Keep exactly the names, gates and group of the Windows rows from the official patch.
    const spec=fs.readFileSync(path.join(base('dsh-web-app'),'cua.patch.yml'),'utf8');
    for(const id of ['ui-cua','cua-runtime','cua-provider-registry','cua-windows','frame-forwarding','app-cast','cua-animations']) assert.ok(spec.includes('id: '+id));
    const officialRows=[['cua-provider-registry','dsh-computer-use'],['cua-windows','dsh-cua-windows'],['frame-forwarding','dsh-frame-forwarding'],['app-cast','dsh-app-cast'],['cua-animations','dsh-cua-animations']]
      .map(([id,name])=>({id,name:'@deepseek-ai/'+name,inject:['cuaEnabled']}));
    const official=[{id:'ui-cua',name:'@deepseek-ai/dsh-cua',config:{enabled:true}},
      {id:'cua-runtime',name:'@deepseek-ai/dsh-cua/runtime-group',group:true,config:officialRows}];
    const addon=applyEntryPatches([],parseEntryYaml(fs.readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8'))).data;
    assert.deepEqual(addon.map(row=>row.id),['native-uia']);
    const noPendingOwnRows=()=>{
      assert.equal(loader.store['native-uia-frame-forwarding'],undefined);
      assert.equal(loader.store['native-uia-app-cast'],undefined);
      assert.equal(loader.store['native-uia'].fiber.state,FiberState.ACTIVE);
    };
    const packagedAddon=structuredClone(addon); // Loader intentionally mutates the profile's entry options.
    const previewRows=()=>[...loader.entries()].filter(e=>e.fiber&&!e.disabled&&/^@deepseek-ai\/dsh-(?:app-cast|frame-forwarding)$/.test(e.options.name)).map(e=>e.id).sort();
    const checkPreviewClients=()=>{
      // Run the real client package reconciliation against the settled Loader
      // entries, without starting a browser, server, websocket, or capture.
      const registry=Object.assign(Object.create(ClientModuleRegistry.prototype),{ctx:root,sources:new Map(),table:new Map()});
      for (const name of ['@deepseek-ai/dsh-app-cast','@deepseek-ai/dsh-frame-forwarding']){
        const rows=[...loader.entries()].filter(e=>e.options.name===name);
        registry.processOne(name,rows,error=>{throw error;});
        const record=registry.table.get(name);
        assert.ok(record?.bundle?.length>0,name+' must have an actual client bundle');
        assert.ok(record.meta.clientPath.endsWith('client.js'));
      }
      assert.equal(registry.sources.size,2,'one source per frontend module');
    };
    const setOfficial=async enabled=>{await loader.store['ui-cua'].update({config:{enabled}});};
    await loader.root.update(official);
    await wait(()=>counts.k===1 && counts.officialAnimation===1,'official already running before install');
    const beforeInstall=loader.store['cua-windows'].fiber.uid;
    const registryBeforeInstall=root.get('computerUse')[Symbol.for('cordis.original')];
    await loader.root.update([...official,...addon]);
    await wait(()=>snapshot?.().state==='conflict' && counts.k===1 && counts.officialAnimation===1,'install under enabled official');
    noPendingOwnRows();
    assert.deepEqual(previewRows(),['app-cast','frame-forwarding'],'official client rows remain visible only once');
    checkPreviewClients();
    assert.equal(ownMounts,0);assert.equal(snapshot().owner,'official','ownership is observed from the actual official fiber, not the preference toggle');
    assert.equal(beforeInstall,loader.store['cua-windows'].fiber.uid);assert.equal(registryBeforeInstall,root.get('computerUse')[Symbol.for('cordis.original')]);
    await setOfficial(false);
    await wait(()=>snapshot().state==='active' && counts.frameForwarding===1 && counts.appCast===1 && counts.officialAnimation===0,'official release → embedded takeover');
    noPendingOwnRows();
    assert.ok(root.get('cuaInputPreference') && root.get('cuaPreviewPreference'));
    {
      const {createPreferenceBridge}=await import('../src/preferences.js');
      const {Store}=await import('../src/state.js');
      const store=new Store(), events=[];
      const editor={edit:(entry,change)=>entry.update({config:change(entry.options.config ?? {})})};
      const prefs=createPreferenceBridge(root,store,name=>name==='configEditor'?editor:root.get(name),{
        onExternalChange:field=>events.push(field),
      });
      const preview=store.livePreview, animation=store.winAnimOn;
      try {
        assert(await prefs.setPreview(!preview));
        assert.equal(root.get('cuaPreviewPreference').blocked.get(),preview);
        assert(await prefs.setAnimation(!animation));
        assert.equal(root.get('cuaAnimationPreference').blocked.get(),animation);
        assert.equal(store.livePreview,!preview);
        assert.equal(store.winAnimOn,!animation);
        assert.deepEqual(events,['blockPreview','blockAnimations']);
        assert(await prefs.setPreview(preview));
        assert(await prefs.setAnimation(animation));
      } finally { prefs.dispose(); }
    }
    assert.deepEqual(previewRows(),['native-uia:native-uia-app-cast','native-uia:native-uia-frame-forwarding'], 'embedded client graph can enumerate both named runtime rows');
    checkPreviewClients();
    await pause(90);assert.equal(ownMounts,1,'no duplicate mount on repeated probes');
    slowRelease=90;
    const orderStart=released.length;
    await setOfficial(true);
    await wait(()=>snapshot().state==='conflict' && counts.officialAnimation===1 && counts.k===1 && ownReleased===1,'reverse handoff waits for teardown');
    noPendingOwnRows();
    assert.deepEqual(released.slice(orderStart),['appCast','frameForwarding','kernel'],'owned preview children release before the kernel');
    assert.equal(peak.k,1);assert.equal(peak.frameForwarding,1);assert.equal(peak.appCast,1);
    const main=loader.store['native-uia'];
    const officialFiber=loader.store['cua-windows'].fiber.uid;
    const officialRegistry=root.get('computerUse')[Symbol.for('cordis.original')];
    await main.update({disabled:true});await wait(()=>counts.officialAnimation===1 && counts.k===1,'disable preserves official on');
    await main.update({disabled:false});await wait(()=>snapshot().state==='conflict','re-enable preserves running official');
    assert.equal(officialFiber,loader.store['cua-windows'].fiber.uid);assert.equal(officialRegistry,root.get('computerUse')[Symbol.for('cordis.original')]);
    await main.update({disabled:true});
    await setOfficial(false);await wait(()=>counts.officialAnimation===0 && counts.k===0 && !root.get('computerUse',false),'both off');
    const external=await root.plugin(Registry);
    let foreignOff;
    const foreign=await root.plugin({inject:['computerUse'],apply(ctx){foreignOff=ctx.computerUse.register('third-party');}});
    await main.update({disabled:false});
    await wait(()=>snapshot().state==='conflict' && snapshot().provider==='third-party','foreign owner');
    assert.equal(root.get('computerUse').providerName,'third-party');
    await foreignOff(); // no Cordis internal/service notice; probe must catch this release.
    await wait(()=>snapshot().state==='active','provider release without service replacement');
    assert.equal(ownMounts,2);
    await main.update({disabled:true});
    assert.equal(root.get('computerUse').providerName,undefined);assert.equal(external.state,FiberState.ACTIVE);
    await foreign.dispose();await external.dispose();
    fail=true;await main.update({disabled:false});await wait(()=>snapshot().state==='failed','never advertise failed mount as active');
    assert.equal(root.get('yupingEmbeddedProvider'),undefined);
    noPendingOwnRows();
    await main.update({disabled:true});fail=false;failCompanion='appCast';await main.update({disabled:false});
    await wait(()=>snapshot().state==='failed' && snapshot().phase==='companionsMount','real optional transport startup failure is reported');
    assert.equal(snapshot().code,'COMPANION_START_FAILED');
    assert.equal(root.get('frameForwarding'),undefined,'no owned frame left behind after cast startup fails');
    assert.equal(root.get('computerUse'),undefined,'no partially activated provider advertised ready');
    assert.deepEqual(previewRows(),[],'failed companion does not leave discoverable client rows');
    assert.equal(root.get('yupingEmbeddedProvider'),undefined);
    noPendingOwnRows();
    await main.update({disabled:true});failCompanion=null;await main.update({disabled:false});
    await wait(()=>snapshot().state==='active','re-enable after failure');
    // Disable while official toggles back on and the native cleanup is deliberately still slow.
    const closing=main.update({disabled:true});await pause(12);await setOfficial(true);await closing;
    await wait(()=>counts.k===1 && counts.officialAnimation===1 && counts.appCast===1,'disable raced with official enable');
    assert.equal(peak.k,1);assert.equal(peak.frameForwarding,1);assert.equal(peak.appCast,1);
    const uninstallUID=loader.store['cua-windows'].fiber.uid;
    await loader.root.update(official);
    assert.equal(uninstallUID,loader.store['cua-windows'].fiber.uid);
    assert.ok(!loader.store['native-uia'] && !loader.store['native-uia-app-cast']);
    assert.equal(loader.store['ui-cua'].fiber.effectiveConfig.enabled.get(),true);
    await wait(()=>counts.officialAnimation===1 && counts.k===1 && counts.frameForwarding===1,'uninstall preserved original rows');
    await loader.root.update([...official,...structuredClone(packagedAddon)]);
    await wait(()=>snapshot().state==='conflict','reinstall with official live');
    assert.equal(uninstallUID,loader.store['cua-windows'].fiber.uid);
    await loader.root.update(official);
    assert.equal(uninstallUID,loader.store['cua-windows'].fiber.uid);

    if(run===1){
      slowRelease=0;
      const pluginRows=()=>[...official,...structuredClone(packagedAddon)];
      const uninstall=async()=>{await loader.root.update(official);await wait(()=>!loader.store['native-uia'],'plugin row was removed');};
      const install=()=>loader.root.update(pluginRows());
      const waitPhase=phase=>wait(()=>snapshot().state==='waiting_release' && snapshot().code==='KERNEL_PHASE_TIMEOUT' && snapshot().phase===phase,'deadline '+phase);
      opts.timeouts={registryMount:70,helperPrepare:70,kernelMount:70,companionsRelease:100,kernelRelease:70,registryRelease:70};
      opts.restartGraceMs=220;
      opts.retryDelays=[140,240,620,1000];
      const officialEntry=loader.store['cua-windows']; assert.ok(officialEntry?.parent);
      await setOfficial(false); await wait(()=>!root.get('computerUse',false),'official fully stopped before fault fixtures');

      // Registry startup is genuinely pending; no native resources are created in this case.
      registryHold=deferred();let before=ownMounts;
      await install();await waitPhase('registryMount');
      assert.equal(ownMounts,before);assert.equal(snapshot().owner,'none');
      await pause(80);assert.equal(ownMounts,before,'no competing mount on repeated watchdog');
      registryHold.resolve();registryHold=null;
      await wait(()=>snapshot().owner==='embedded','same pending registry eventually completes once');
      assert.equal(ownMounts,before+1);await uninstall();

      // A third-party can register on the registry that we created while its wrapper
      // is still starting. Our own timeout/disposal must not evict that registration.
      registryHold=deferred();before=ownMounts;
      await install();await waitPhase('registryMount');
      let foreignRelease;
      const foreignRow=await root.plugin({inject:['computerUse'],apply(c){foreignRelease=c.computerUse.register('foreign-during-mount');}});
      assert.equal(root.get('computerUse').providerName,'foreign-during-mount');
      registryHold.resolve();registryHold=null;
      await wait(()=>snapshot().state==='conflict' && snapshot().owner==='other','observed foreign winner');
      const offRegistry=controller.dispose();await waitPhase('registryRelease');assert.equal((await offRegistry).released,false);
      assert.equal(root.get('computerUse').providerName,'foreign-during-mount');
      assert.equal(ownMounts,before);await foreignRelease();await foreignRow.dispose();
      await wait(()=>snapshot().owner==='none','foreign registration was relinquished by its owner');
      await uninstall();

      // A started provider has reserved the registry but has not finished mounting.
      before=ownMounts;mountHold=deferred();
      await install();await waitPhase('kernelMount');assert.equal(root.get('yupingEmbeddedProvider'),undefined);
      for(let n=0;n<12;n++)root.reflect.notify(['computerUse']);
      const old=controller;const partial=await old.dispose();assert.equal(partial.released,false);assert.equal(partial.phase,'kernelMount');
      let second;const twin='fixture-second-supervisor';modules[twin]={apply(c){second=superviseKernel(c,{
        registryPlugin:Registry,kernelPlugin:native('embedded'),config:()=>({}),interval:20, ...opts});}};
      await loader.root.update([...pluginRows(),{id:twin,name:twin,inject:['cuaInputPreference']}]);
      await wait(()=>second?.snapshot().state==='waiting_release' && second.snapshot().phase==='kernelMount','same-profile replacement waits for old lease');
      await pause(110);assert.equal(ownMounts,before+1);
      mountHold.resolve();mountHold=null;
      await wait(()=>old.snapshot().owner==='none' && second.snapshot().owner==='embedded','new instance resumes only after old drain');
      assert.equal(ownMounts,before+2);assert.equal(peak.k,1);await uninstall();
      await wait(()=>counts.k===0 && !root.get('computerUse',false),'new and old rows both retired');

      frameHold=deferred();await install();await wait(()=>snapshot().owner==='embedded' && counts.frameForwarding===1,'ready for stuck companion');
      const offFrame=controller.dispose();await waitPhase('companionsRelease');assert.equal((await offFrame).released,false);
      assert.equal(counts.k,1);assert.equal(counts.frameForwarding,1);
      frameHold.resolve();frameHold=null;await wait(()=>snapshot().owner==='none','late companion releases before kernel');
      await uninstall();

      // Confirm an official row cannot continue after bounded disposal observation returns.
      releaseHold=deferred();before=ownMounts;
      await install();await wait(()=>snapshot().owner==='embedded','ready for stuck cleanup');
      const off=controller.dispose();await waitPhase('kernelRelease');assert.equal((await off).released,false);
      let passed=0;
      await assert.rejects(officialEntry.context.waterfall('loader/patch-context',officialEntry,async()=>{passed++;}),e=>e.code==='KERNEL_PHASE_TIMEOUT');
      assert.equal(passed,0);assert.equal(ownMounts,before+1);
      await wait(()=>snapshot().state==='restart_required','grace expired while release was still retained');
      assert.equal(snapshot().recovery.component,'操控内核');
      assert.equal(snapshot().recovery.operation,'释放');
      assert.equal(snapshot().recovery.leaseRetained,true);
      assert.equal(snapshot().owner,'embedded','retained owner is not available for automation');
      assert.equal(root.get('yupingEmbeddedProvider'),undefined);
      assert.equal(counts.k,1);
      releaseHold.resolve();releaseHold=null;
      await wait(()=>counts.k===0 && snapshot().owner==='none' && !snapshot().recovery,'original cleanup later drains');
      await officialEntry.context.waterfall('loader/patch-context',officialEntry,async()=>{passed++;});assert.equal(passed,1);
      await uninstall();await setOfficial(true);
      await wait(()=>counts.k===1 && counts.appCast===1,'official host recovers after cleanup');
      await setOfficial(false);await wait(()=>counts.k===0 && !root.get('computerUse',false),'official disabled again');

      // A false availability predicate is distinct from a missing stored service. Exercise
      // real PENDING fibers, not just a preflight on an absent value.
      let available=false;waitDep=true;const stamps=[];
      const dependency=await root.plugin({apply(c){c.reflect.provide('testDependency',true,()=>available);}});
      opts.onChange=s=>{if(s.code==='DEPENDENCIES_PENDING') stamps.push({now:Date.now(),retryAt:s.retryAt});};
      const checks=configCalls;await install();
      await wait(()=>stamps.length>=3,'progressively spaced PENDING retries');
      assert.ok(configCalls-checks<=3,'500 ms probe must not continually recreate the kernel');
      assert.ok(stamps[1].retryAt-stamps[1].now>=225 && stamps[2].retryAt-stamps[2].now>=600);
      available=true;const signal=Date.now();root.reflect.notify(['testDependency']);
      await wait(()=>snapshot().owner==='embedded','dependency notification skips the unexpired retry delay');
      assert.ok(Date.now()-signal<500);
      await uninstall();await dependency.dispose();waitDep=false;delete opts.onChange;
      assert.equal(peak.k,1);
    }

    if(run===0) {
      await setOfficial(false);
      await wait(()=>counts.frameForwarding===0 && counts.k===0,'stock transport stopped');
      const otherFrame=await root.plugin(contribution('frameForwarding'));
      await loader.root.update([...official,...structuredClone(packagedAddon)]);
      await wait(()=>snapshot()?.detail?.includes('（frameForwarding）'),'unknown frame transport blocks takeover');
      assert.equal(counts.k,0);
      await loader.root.update(official);
      await otherFrame.dispose();
      // Visibility does not prove ownership: a live but inert Office row can
      // resolve the service provided by a different fiber in the same root.
      const foreign=await root.plugin(contribution('frameForwarding'));
      const detached=structuredClone(official);
      detached[0].config.enabled=false;
      detached[1].config.find(r=>r.id==='frame-forwarding').inject=[];
      modules['@deepseek-ai/dsh-frame-forwarding']={apply(){}};
      await loader.root.update([...detached,...structuredClone(packagedAddon)]);
      await wait(()=>loader.store['frame-forwarding']?.fiber?.state===FiberState.ACTIVE &&
        snapshot()?.detail?.includes('（frameForwarding）'),'foreign frame visible from detached official fiber');
      assert.equal(counts.k,0);
      assert.equal(root.get('yupingEmbeddedProvider'),undefined);
      await loader.root.update([]);
      await foreign.dispose();
    }
    await loader.root.update([]); await wait(()=>counts.k===0 && counts.officialAnimation===0 && counts.frameForwarding===0 && counts.appCast===0,'fresh host teardown');
    if(run===0) {
      // Office preview keeps the stock frame transport mounted even with CUA disabled.
      const office=structuredClone(official);
      office[0].config.enabled=false;
      office[1].config.find(row=>row.id==='frame-forwarding').inject=[];
      modules['@deepseek-ai/dsh-frame-forwarding']=(await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-frame-forwarding')).href)).default;
      await loader.root.update(office);
      await wait(()=>!!root.get('frameForwarding'),'Office ready');
      const shared=root.get('frameForwarding')?.[Symbol.for('cordis.original')];
      assert.ok(shared);
      await loader.root.update([...office,...structuredClone(packagedAddon)]);
      await wait(()=>snapshot()?.owner==='embedded' && counts.appCast===1,'Office shared frame takeover');
      noPendingOwnRows();
      assert.equal(root.get('yupingOwnFrameForwarding'),undefined);
      assert.deepEqual(previewRows(),['frame-forwarding','native-uia:native-uia-app-cast'],'Office client frame remains the only frame row');
      checkPreviewClients();
      assert.equal(root.get('frameForwarding')[Symbol.for('cordis.original')],shared);
      await setOfficial(true);
      await wait(()=>snapshot().owner==='official','Office plus stock provider');
      await setOfficial(false);
      await wait(()=>snapshot().owner==='embedded','Office plus embedded provider again');
      await loader.root.update(office);
      assert.equal(root.get('frameForwarding')[Symbol.for('cordis.original')],shared);
      await loader.root.update([]);
    }
    await loaderFiber.dispose();snapshot=undefined;
  }
  // Dedicated isolated scenario: a pending 'frame-forwarding' row that never provides
  // frameForwarding (e.g. detached by an experimental bundle) must not deadlock takeover.
  {
    const ctx2=new Context();
    const baseUrl=pathToFileURL(path.join(asar,'dsh/package.json')).href;
    const lf=await ctx2.plugin(Loader,{baseUrl});
    const loader2=ctx2.get('loader');
    const origImport=loader2.import.bind(loader2);
    const loaderPkg=await import('@deepseek-ai/cordis-plugin-loader');
    const uiMod=await import('@deepseek-ai/dsh-cua');
    const GroupMod=(await import('@deepseek-ai/dsh-cua/runtime-group')).default;
    const RegMod=await import('@deepseek-ai/dsh-computer-use');
    let snap, sawPending=false, mountCount=0;
    const framePlugin={apply(c){
      // Only the official row never settles; a YuPing-owned private row mounts normally.
      if(c.fiber.entry?.options?.id==='frame-forwarding')return new Promise(()=>{});
      c.provide('frameForwarding',{});
    }};
    const castPlugin={apply(c){c.provide('appCast',{});}};
    const kernelPlugin={inject:['computerUse'],apply(c){mountCount++;c.effect(function*(){yield c.computerUse.register('embedded');});}};
    loader2.import=async(name)=>{
      if(name==='@deepseek-ai/cordis-plugin-loader')return loaderPkg;
      if(name==='@deepseek-ai/dsh-cua')return uiMod;
      if(name==='@deepseek-ai/dsh-cua/runtime-group')return GroupMod;
      if(name==='@deepseek-ai/dsh-computer-use')return RegMod.default;
      if(name==='@deepseek-ai/dsh-frame-forwarding')return framePlugin;
      if(name==='@deepseek-ai/dsh-app-cast')return castPlugin;
      if(name==='@deepseek-ai/dsh-cua-animations')return {apply(){}};
      if(name==='dsh-native-uia')return {inject:['cuaInputPreference'],apply(c){superviseKernel(c,{registryPlugin:RegMod.default,kernelPlugin,interval:20,
        config:()=>({}),timeouts:{sharedFrameWait:80},logger:(m,l)=>{if(l==='error')console.error('SUPERVISOR ERR', m);},
        onChange:s=>{snap=s;if(s.detail.includes('等待宿主共享画面'))sawPending=true;}});}};
      return origImport(name);
    };
    const row=[[
      {id:'ui-cua',name:'@deepseek-ai/dsh-cua',config:{enabled:false}},
      {id:'cua-runtime',name:'@deepseek-ai/dsh-cua/runtime-group',group:true,config:[
        {id:'frame-forwarding',name:'@deepseek-ai/dsh-frame-forwarding',inject:['cuaInputPreference']},
      ]},
    ],[
      {id:'ui-cua',name:'@deepseek-ai/dsh-cua',config:{enabled:false}},
      {id:'cua-runtime',name:'@deepseek-ai/dsh-cua/runtime-group',group:true,config:[
        {id:'frame-forwarding',name:'@deepseek-ai/dsh-frame-forwarding',inject:['cuaInputPreference']},
      ]},
      {id:'native-uia',name:'dsh-native-uia'},
    ]];
    await loader2.root.update(row[0]);
    await loader2.root.update(row[1]);
    const dl=Date.now()+4000;
    while(Date.now()<dl && !(ctx2.get('yupingEmbeddedProvider')===true && snap?.state==='active'))await pause(20);
    assert(sawPending,'test must exercise the pending grace interval, not immediate fallback');
    assert.equal(ctx2.get('yupingEmbeddedProvider'),true,'must activate despite permanently pending official frame-forwarding');
    assert.equal(mountCount,1,'timeout fallback must survive all pre/post-mount rechecks');
    assert.equal(snap.owner,'embedded');
    assert(ctx2.get('frameForwarding'),'fallback mounted own frame companion');
    // A deliberately never-settling fixture fiber blocks Cordis drain; verify first, then exit cleanly.
  }
  console.log(`PASS: ${hostVersion} actual Cordis Loader/ui-cua/runtime-group/registry, two fresh hosts; install, both handoffs, disable/re-enable, uninstall, foreign release, startup failure, disposal race, registry/mount/companion/kernel deadlines, foreign registry ownership, manual restart guidance without forced release, late recovery, same-profile reload and dependency backoff, bounded shared-frame pending grace fallback. OS/transport providers use inert fixtures.`);
  process.exit(0);
}
