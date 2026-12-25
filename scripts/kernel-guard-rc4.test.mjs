#!/usr/bin/env node
// Real embedded Windows plugin + its registered cua tool + installed rc.4 Cordis.
// Only the native request sink is intercepted; this never launches the native helper or sends input.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSceneMutationLedger } from '../src/scene-fence.js';
import { assertCurrentGuard, clearSessionApprovals, confirmHighRisk } from '../src/guard.js';
import { authorizeVisionWindow } from '../src/toolkit/shared.js';

const self = fileURLToPath(import.meta.url);
const archive = path.resolve(process.argv[2] || process.env.DSH_UIA_QA_ASAR || 'D:/DSH/resources/app.asar');
if (!process.versions.electron) {
  process.stdout.write(execFileSync(path.join(path.dirname(path.dirname(archive)), 'DeepSeek Harness.exe'),
    [self, archive], { env: {...process.env,ELECTRON_RUN_AS_NODE:'1'}, windowsHide:true, encoding:'utf8', timeout:25000 }));
} else {
  const base = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai');
  assert.ok(['0.3.0-rc.4', '0.4.0-alpha.1'].includes(JSON.parse(fs.readFileSync(path.join(base,'dsh-cua','package.json'),'utf8')).version), 'supported host version (0.3.0-rc.4 or 0.4.0-alpha.1)');
  const hostVersion = JSON.parse(fs.readFileSync(path.join(base,'dsh-cua','package.json'),'utf8')).version;
  const requireHost = createRequire(pathToFileURL(path.join(archive,'dsh','package.json')));
  const shared = new URL('../kernel/cua/lib/index.js', import.meta.url).href;
  const local = new URL('../kernel/', import.meta.url).href;
  const hook = registerHooks({
    resolve(spec,context,next) {
      if (spec.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(local)) {
        return {url:pathToFileURL(requireHost.resolve(spec)).href,shortCircuit:true};
      }
      return next(spec,context);
    },
    load(url,context,next) {
      const loaded = next(url,context);
      return url === shared ? {...loaded,source:String(loaded.source)+'\nexport { NativeClient as NativeSinkFixture, CuaPermissionStore as PermissionStoreFixture };\n'} : loaded;
    }
  });
  const mounted = [];
  try {
    // The installed service verifies the production card and caller liveness. Only the final
    // presentation transport is an inert answer sink; no real desktop interaction occurs.
    const {UserQuestionService} = await import(pathToFileURL(path.join(base,'dsh-user-questions','lib','index.js')).href);
    let caller = {id:'consent-fixture',session:{header:{origin:'fixture'}}}, choice = '允许本次操作';
    const cards = [], questions = Object.create(UserQuestionService.prototype);
    Object.defineProperties(questions, {
      ctx: {value:{get:()=>({get:()=>caller}), events:{dispatch:()=>[]}, logger:{warn(){}}}},
      dispatch: {value:async request=>{ cards.push(request.questions[0]); return {answers:[{selected:[choice]}]}; }},
    });
    const localCtx = {get:()=>questions}, ask = (agent, c=localCtx) =>
      confirmHighRisk(c,{method:'pressKey',params:{key:'F4',modifiers:['Alt']}},{agent});
    await ask(caller);
    assert.equal(cards.at(-1).options.length,4);
    const remembered = cards.at(-1).intent.remember;
    choice = remembered.reject;
    await assert.rejects(ask(caller),{code:'USER_DENIED_HIGH_RISK'});
    await assert.rejects(ask(caller),{code:'USER_DENIED_HIGH_RISK'});
    assert.equal(cards.length,2);
    choice = remembered.approve;
    const otherCtx = { get:()=>questions };
    await ask(caller,otherCtx); await ask(caller,otherCtx);
    assert.equal(cards.length,3,'a different plugin instance has its own consent');
    clearSessionApprovals(undefined,otherCtx);
    caller = {...caller}; choice = '不在选项中的答复';
    await assert.rejects(ask(caller),{code:'USER_DENIED_HIGH_RISK'});
    assert.equal(cards.length,4,'reusing an id cannot inherit the previous object’s decisions');
    choice = '允许本次操作'; await ask(undefined);
    assert.equal(cards.at(-1).options.length,2);
    assert.equal(cards.at(-1).intent.remember,undefined);
    await assert.rejects(confirmHighRisk(localCtx,{method:'sendKeyEvent',params:{key:'Shift',direction:'down'}},{}),
      {code:'GUARD_SESSION_REQUIRED'});
    await confirmHighRisk(localCtx,{method:'releaseHeldInputs',params:{}},{});
    console.log(`PASS installed ${hostVersion} high-risk consent: actual ask, scoped session decisions, exact live caller, anonymous one-shot and cleanup; no input.`);
    const { Context } = await import(pathToFileURL(path.join(base,'cordis','lib','index.js')).href);
    const { default: Registry } = await import(pathToFileURL(path.join(base,'dsh-computer-use','lib','index.js')).href);
    const embedded = await import('../kernel/cua-windows/lib/index.js');
    const { NativeSinkFixture, PermissionStoreFixture } = await import(shared);
    assert(embedded.inject.includes('yupingGuard'), 'the real Windows provider must declare a strong guard dependency');
    const nativeCalls = [];
    let running = true, visibleWindows = [];
    const app = { id:'a'.repeat(64), name:'Synthetic Fixture',
      attributes:{ 'windows.executablePath':['C:\\Windows\\System32\\notepad.exe'] } };
    NativeSinkFixture.prototype.request = async function(method, _params, _signal, _id, _observe, assertDispatch, wire) {
      nativeCalls.push(method);
      if (method === 'getApp') return {appHandle:'fixture',name:app.name,running,authorization:app};
      if (method === 'getCapabilities') return {};
      if (method === 'listWindows') return visibleWindows;
      if (method === 'pressKey') {
        const result = {dispatched:true};
        wire?.enter(); assertDispatch?.(); wire?.request(); wire?.reply({result});
        return result;
      }
      throw new Error('unexpected inert native request: ' + method);
    };
    const configuration = embedded.Config({
      helperPath: process.execPath, recentActivityWindowMs:'off', offerSkill:false, agentPreset:false, allowedApps:[app],
    });
    const ctx = new Context();
    const toolDefinitions = new Map();
    const agent = {id:'fixture',ctx,session:{header:{origin:'synthetic'}}};
    ctx.provide('yupingSceneLedger', createSceneMutationLedger());
    ctx.provide('subprocess',{ spawn() { throw new Error('A desktop/native helper must never be started'); } });
    ctx.provide('systemPrompt',{getSectionOrder:()=>1,section:()=>()=>{}});
    let liveAgent = agent, aliasAgent = agent;
    ctx.provide('agents',{ get:id=>id===agent.id ? liveAgent : id==='alias' ? aliasAgent : undefined, turnBoundaryOf:()=>({openTurnStartSeq:null,lastTurn:null}) });
    ctx.provide('tools',{register(tool){toolDefinitions.set(tool.name,tool);return ()=>toolDefinitions.delete(tool.name);}});
    const registry = ctx.plugin(Registry); mounted.push(registry); await registry.await();
    const kernel = ctx.plugin(embedded, configuration); mounted.push(kernel); await kernel.await();
    assert.notEqual(kernel.state, 2);
    assert.equal(ctx.get('computerUse').providerName,undefined);
    assert.equal(toolDefinitions.has('cua'),false);
    assert.deepEqual(nativeCalls,[]);

    const guard = async request=>assertCurrentGuard(request);
    const off = ctx.provide('yupingGuard',guard);
    await kernel.await();
    assert.equal(kernel.state,2);
    assert.equal(typeof toolDefinitions.get('cua')?.execute,'function');
    const action = toolDefinitions.get('cua');
    const execute = (method, params = {}, signal = new AbortController().signal) =>
      action.execute({method,params},{agent,signal,callId:'synthetic'});
    assert.equal((await execute('getCapabilities')).platform,'windows');
    await execute('getApp',{selector:'synthetic'});
    await execute('pressKey',{appHandle:'fixture',key:'a'});
    assert.deepEqual(nativeCalls,['getCapabilities','getApp','pressKey']);

    // A guard can no longer be callable even while a live tool reference still exists.
    ctx.set('yupingGuard',undefined);
    await assert.rejects(execute('pressKey',{appHandle:'fixture',key:'a'}),{code:'YUPING_GUARD_UNAVAILABLE'});
    ctx.set('yupingGuard',request=>assertCurrentGuard(request, {readOnly:true}));
    await assert.rejects(execute('pressKey',{appHandle:'fixture',key:'a'}),{code:'READ_ONLY_MODE'});
    assert.deepEqual(nativeCalls,['getCapabilities','getApp','pressKey']);
    ctx.set('yupingGuard',guard);

    // Replacing a valid guard while it awaits human input invalidates that decision. A stale
    // tool handle may reject; it must never reach the native sink in a failed/unknown state.
    const gate = () => {
      const entered = Promise.withResolvers(), decision = Promise.withResolvers();
      return { entered, decision, wait: async method => {
        entered.resolve(method); await decision.promise;
      }};
    };
    const key = gate();
    ctx.set('yupingGuard',request=>key.wait(request.method));
    const keyResult = execute('pressKey',{appHandle:'fixture',key:'a'});
    assert.equal(await key.entered.promise,'pressKey');
    ctx.set('yupingGuard',guard);
    key.decision.resolve();
    await assert.rejects(keyResult,{code:'YUPING_GUARD_UNAVAILABLE'});
    assert.deepEqual(nativeCalls,['getCapabilities','getApp','pressKey']);

    // The nested getApp launch is another genuine write path, not just direct tool input.
    running = false;
    const launch = gate();
    ctx.set('yupingGuard',request=>request.method==='launchApp' ? launch.wait(request.method) : undefined);
    const launchResult = execute('getApp',{selector:'synthetic'});
    assert.equal(await launch.entered.promise,'launchApp');
    const removing = off();
    launch.decision.resolve();
    await assert.rejects(launchResult,e=>e.code==='YUPING_GUARD_UNAVAILABLE' || e.name==='AbortError');
    await removing;
    await kernel.await();
    assert.equal(toolDefinitions.has('cua'),false);
    assert.equal(ctx.get('computerUse').providerName,undefined);
    await assert.rejects(execute('getCapabilities'),e=>e.code==='YUPING_GUARD_UNAVAILABLE' || e.name==='AbortError');
    assert.deepEqual(nativeCalls,['getCapabilities','getApp','pressKey','getApp']);


    // Park the storage reply after a real allowed permission transaction has completed.
    // These changes occur while the actual gain-layer entry is awaiting that reply.
    let parkNext;
    const withState = PermissionStoreFixture.prototype.withState;
    PermissionStoreFixture.prototype.withState = async function(...args) {
      const park = parkNext; parkNext = null;
      const outcome = await withState.apply(this,args);
      if (park) {
        assert.equal(outcome,true);
        park.reached.resolve();
        await park.resume.promise;
      }
      return outcome;
    };
    const offAgain = ctx.provide('yupingGuard',guard);
    await kernel.await();
    assert.equal(kernel.state,2);
    const observe = (method, params, signal = new AbortController().signal) =>
      toolDefinitions.get('cua').execute({method,params},{agent,signal,callId:'window-fixture'});
    const authorize = signal => authorizeVisionWindow(ctx,{appHandle:'fixture',windowId:'100'},{agent,signal});
    const win = {windowId:'100',appName:app.name,title:'Synthetic Window',bounds:{x:0,y:0,width:10,height:10},isOnScreen:true,onCurrentSpace:null};
    running = true;
    const list = () => observe('listWindows',{appHandle:'fixture'});
    await observe('getApp',{selector:'synthetic'});
    assert.equal((await authorize()).ok,false,'unobserved window must not be permitted');
    visibleWindows = [win]; await list();
    const authorizedWindow = await authorize();
    assert.equal(authorizedWindow.application.id,app.id);
    assert.equal(authorizedWindow.application.executablePath,'C:\\Windows\\System32\\notepad.exe',
      'the native windows.executablePath attribute survives into the authorized identity');
    const parked = async start => {
      const pause = {reached:Promise.withResolvers(),resume:Promise.withResolvers()};
      parkNext = pause;
      const result = start();
      await Promise.race([pause.reached.promise,result.then(()=>assert.fail('authorized before the parked reply'))]);
      return {result,resume:pause.resume.resolve};
    };
    const stable = await parked(authorize);
    await list(); // Re-observing a continuous binding must not cause a false denial.
    stable.resume(); assert.equal((await stable.result).ok,true);
    const windowChanged = await parked(authorize);
    visibleWindows = []; await list();
    assert.equal((await authorize()).ok,false, 'the complete inventory withdrew the old window');
    visibleWindows = [win]; await list();
    windowChanged.resume();
    assert.equal((await windowChanged.result).ok,false,'a newly observed id cannot validate a stale read');
    assert.equal((await authorize()).ok,true);

    const cancelled = new AbortController();
    const waitingCancel = await parked(() => authorize(cancelled.signal));
    cancelled.abort(); waitingCancel.resume();
    assert.equal((await waitingCancel.result).ok,false);

    const access = ctx.get('cuaAccess');
    const waitingAlias = await parked(() => access.authorizeWindowRead('alias','fixture','100'));
    aliasAgent = {id:'replacement'};
    waitingAlias.resume(); assert.equal(await waitingAlias.result,undefined);
    const waitingAgent = await parked(authorize);
    liveAgent = {...agent};
    waitingAgent.resume(); assert.equal((await waitingAgent.result).ok,false);
    liveAgent = agent;

    const waitingRevocation = await parked(authorize);
    access.policy.invalidate(app.id,agent);
    await observe('getApp',{selector:'synthetic'}); await list(); // Replacement helper and same fixture ids.
    waitingRevocation.resume(); assert.equal((await waitingRevocation.result).ok,false);
    assert.equal((await authorize()).ok,true);

    const dispatchGate = gate();
    ctx.set('yupingGuard', request => request.method === 'pressKey' ? dispatchGate.wait(request.method) : undefined);
    const dispatchedBefore = nativeCalls.length;
    const staleDispatch = observe('pressKey',{appHandle:'fixture',key:'a'});
    assert.equal(await dispatchGate.entered.promise,'pressKey');
    liveAgent = {...agent};
    dispatchGate.decision.resolve();
    await assert.rejects(staleDispatch,{code:'APP_ACCESS_REVOKED'});
    assert.equal(nativeCalls.length,dispatchedBefore,'async guard must not dispatch for a replaced agent');
    liveAgent = agent;
    ctx.set('yupingGuard',guard);
    await offAgain();

    // A legacy three-argument provider can ignore cancellation; the gain wrapper still
    // discards the ready response without making any additional call.
    const legacyReply = Promise.withResolvers();
    const oldProvider = { async authorizeWindowRead(id,handle,windowId) {
      assert.deepEqual([id,handle,windowId],[agent.id,'fixture','100']); return legacyReply.promise;
    }};
    const legacySignal = new AbortController();
    const legacy = authorizeVisionWindow({get:()=>oldProvider},{appHandle:'fixture',windowId:'100'},{agent,signal:legacySignal.signal});
    legacySignal.abort(); legacyReply.resolve(app);
    assert.equal((await legacy).ok,false);
    console.log(`PASS ${hostVersion} actual gain window authorization: allow; window unbind/reobserve; session and agent replacement; cancel; revoke and helper replacement; legacy three-argument compatibility.`);

    console.log(`PASS ${hostVersion} embedded Windows provider: guard is a strong dependency; real cua tool blocks stale explicit input and implicit launch; provider withdraws cleanly, no native helper or real input.`);
  } finally {
    for (const fiber of mounted.reverse()) await fiber.dispose();
    hook.deregister();
  }
}
