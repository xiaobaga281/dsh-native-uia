import { cordisHost, fiberState, identity } from './host/cordis-adapter.js';

const DEFAULT_LIMITS = { registryMount: 5000, helperPrepare: 15000, kernelMount: 15000, companionsMount: 5000, companionsRelease: 5000,
  kernelRelease: 10000, registryRelease: 5000, hostRelease: 10000 };
const PHASES = {
  registryMount:['注册表','初始化'], helperPrepare:['原生助手','准备'], kernelMount:['操控内核','挂载'],
  companionsMount:['投屏与画面转发','挂载'], companionsRelease:['投屏、动效与指示层','释放'], kernelRelease:['操控内核','释放'],
  registryRelease:['注册表','释放'], hostRelease:['宿主作用域','清理'],
};
const RETRY = [500, 1000, 2000, 5000, 10000];

/** Arbitrate a single profile. A deadline bounds callers, NOT ownership: the real drain
 * and its loader barrier outlive the reporting deadline and, if necessary, plugin disposal. */
export function superviseKernel(ctx, { registryPlugin, kernelPlugin, config, logger = () => {},
  onChange = () => {}, interval = 500, windows = process.platform === 'win32', timeouts = {}, retryDelays = RETRY, restartGraceMs = 30000 }) {
  let status = {state:'waiting', detail:'等待兼容的宿主', provider:null, owner:'unknown', phase:null, code:null, timeoutMs:null, retryAt:null,recovery:null};
  const host = windows && cordisHost(ctx);
  if (!host) return {snapshot:()=>({...status}), dispose:async()=>({released:true})};
  const limits = Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([k,v]) =>
    [k, Number.isFinite(timeouts[k]) && timeouts[k] > 0 ? timeouts[k] : v]));
  const delays = Array.isArray(retryDelays) && retryDelays.length && retryDelays.every(x=>Number.isFinite(x)&&x>0) ? retryDelays : RETRY;
  const grace=Number.isFinite(restartGraceMs)&&restartGraceMs>0?restartGraceMs:30000;
  const token = { notice:null }, held = {kernel:null, registry:null, preview:null, frame:null, cast:null, gate:null, frameGate:null};
  const deps = new Set(Array.isArray(kernelPlugin?.inject) ? kernelPlugin.inject.filter(n=>typeof n==='string' && n!=='computerUse') : []);
  let heldRegistryService, gotRegistry, gotName, closed=false, blocked=false, closing, drain, timer, wake, busy=false, notified=false;
  let chain=Promise.resolve(), fault=null, preparation, lastReleasePhase, startupPhase, retryAt=0, failures=0, releaseUncertain=false;
  let sharedFramePendingSince=0;
  const SHARED_FRAME_WAIT_MS=Number.isFinite(timeouts.sharedFrameWait)&&timeouts.sharedFrameWait>=0?timeouts.sharedFrameWait:3000;
  const waiters = new Set(), logs = new Map(), offs=[];
  function set(state, detail, provider=null, owner='unknown', extra={}) {
    const next={state,detail,provider:typeof provider==='string'?provider.slice(0,100):null,owner,
      phase:null,code:null,timeoutMs:null,retryAt:null,recovery:null,...extra};
    if (Object.keys(next).every(k=>next[k]===status[k])) return;
    status=next;
    // Retry cycles have bounded logging cost; a changed state is always observable via RPC.
    const key=state+':'+(next.code??detail)+':'+(next.phase??'');
    if (Date.now()-(logs.get(key)??0)>30000) {
      logs.set(key,Date.now()); logger('御屏内核：'+detail,state==='failed'||state==='restart_required'?'error':state==='conflict'||state==='waiting_release'?'warn':'info');
    }
    try { onChange({...status}); } catch { /* a UI observer cannot alter arbitration */ }
  }
  function observedOwner(name) {
    const reg=ctx.get('computerUse'), provider=reg?.providerName;
    if(provider===undefined) return {provider,owner:'none'};
    if(held.kernel && identity(reg)===gotRegistry && provider===gotName)
      return {provider,owner:'embedded'};
    const official=host.officialOwner(provider);
    return {provider,owner:official==='official'?'official':name==='registryRelease'&&!held.kernel?'other':'unknown'};
  }
  function showRecovery(error, name, timeoutMs, restart) {
    const [component,operation]=PHASES[name]??['御屏资源','释放'];
    const leaseRetained=Boolean(held.kernel||held.registry||held.preview||held.gate||preparation);
    const state=restart&&leaseRetained?'restart_required':'waiting_release';
    const {owner,provider}=observedOwner(name);
    const code=error.code;
    const detail=code==='KERNEL_PHASE_TIMEOUT'?component+operation+'尚未完成。':'无法确认'+component+'已安全释放。';
    const recovery={component,operation,leaseRetained};
    const extra={code,phase:name,timeoutMs,recovery};
    if(leaseRetained) token.notice={state,detail,provider,owner,extra};
    set(state,detail,provider,owner,extra);
  }
  function markFault(err, name, timeoutMs) {
    fault=err;showRecovery(err,name,timeoutMs,false);
    for (const notify of [...waiters]) notify(err);
  }
  // Deadlines affect reporting/caller wait only. They never release a lease or allow replacement.
  async function phase(name, operation, onTimeout) {
    if(name.endsWith('Release')) lastReleasePhase=name;
    const ms=limits[name], err=Object.assign(new Error(PHASES[name].join('')+'超时，原操作尚未结束'),
      {code:'KERNEL_PHASE_TIMEOUT',phase:name});
    const clock=setTimeout(()=>{markFault(err,name,ms);onTimeout?.();},ms);
    const escalate=setTimeout(()=>{if(fault===err)showRecovery(err,name,ms,true);},ms+grace);
    clock.unref?.();escalate.unref?.();
    try {return await operation();}
    finally {clearTimeout(clock);clearTimeout(escalate);if(fault===err){fault=null;token.notice=null;}}
  }
  // External callers must not wait indefinitely for a lost native process. In contrast to
  // Promise.race on the tracked operation this also unregisters bounded waiters.
  function bounded(promise, returnStatus=false) {
    return new Promise((resolve,reject)=>{
      let finished=false;
      const done=(fn,value)=>{if(finished)return;finished=true;waiters.delete(fail);fn(value);};
      const fail=error=>returnStatus?done(resolve,{released:false,code:error.code??'KERNEL_RELEASE_UNCONFIRMED',phase:error.phase??null}):done(reject,error);
      promise.then(value=>done(resolve,value),fail);
      if(fault) fail(fault); else waiters.add(fail);
    });
  }
  function enqueue(fn) {const op=chain.then(fn);chain=op.catch(()=>{});return op;}
  async function retire(f) {
    // dispose() can already have been invoked by Cordis's concurrent parent teardown.
    // await() drains the original cleanup even then. rc.4 rethrows old startup errors.
    const failed=fiberState(f)==='failed';
    await f.dispose(); try {await f.await();} catch(err) {
      if(!failed || fiberState(f)!=='disposed') throw err;
    }
    if(fiberState(f)!=='disposed') throw Error('宿主未确认组件已释放');
  }
  async function release() {
    if(releaseUncertain) throw fault ?? Error('先前释放未获确认');
    if(!held.gate && !held.kernel && !held.registry && !held.preview){host.drop(token);return;}
    set('disposing','正在释放御屏内核');
    try {
      if(held.gate || held.preview || held.frameGate){
        await phase('companionsRelease',async()=>{
          await held.gate?.();
          held.gate=null;
          for(const kind of ['cast','frame']){
            const child=held[kind];
            if(!child) continue;
            if(child.fiber) await retire(child.fiber);
            child.remove();
            held[kind]=null;
          }
          held.preview?.detach();
          held.preview=null;
          await held.frameGate?.();
          held.frameGate=null;
        });
      }
      if(held.kernel){await phase('kernelRelease',()=>retire(held.kernel)); held.kernel=null;gotRegistry=gotName=undefined;}
      if(held.registry){
        await phase('registryRelease',async()=>{
          // We created the registry, not every registration that can subsequently use it.
          while(heldRegistryService?.providerName!==undefined) {
            await new Promise(resolve=>{const t=setTimeout(resolve,Math.min(interval,250));t.unref?.();});
          }
          await retire(held.registry);
        });
        held.registry=null;heldRegistryService=undefined;
      }
      host.drop(token);
    } catch(err) {
      // A rejected release is not a successful release. Never clear its handle or the lease.
      releaseUncertain=true;
      const retained=Object.assign(new Error('无法确认御屏资源已释放，已阻止重复挂载：'+err.message),{code:'KERNEL_RELEASE_UNCONFIRMED'});
      retained.phase=lastReleasePhase;
      markFault(retained,lastReleasePhase,null);
      const escalate=setTimeout(()=>{if(fault===retained)showRecovery(retained,lastReleasePhase,null,true);},grace);
      escalate.unref?.();
      throw retained;
    }
  }
  function requestRelease() {
    if(!drain) drain=enqueue(release).finally(()=>{drain=null;schedule(true);});
    return drain;
  }
  const resetRetry=()=>{retryAt=0;failures=0;};
  function defer(detail) {
    retryAt=Date.now()+delays[Math.min(failures++,delays.length-1)];
    set('waiting',detail,null,'none',{code:'DEPENDENCIES_PENDING',retryAt});
  }
  function currentOwned() {
    const reg=ctx.get('computerUse');
    return !closed && !fault && held.gate && fiberState(held.kernel)==='active' &&
      host.officialEnabled()===false && identity(reg)===gotRegistry && gotName!==undefined && reg?.providerName===gotName;
  }
  // Apply the same grace decision at every mount checkpoint. A newly supplied
  // service must still interrupt fallback, but an unchanged pending row must not.
  function frameState() {
    const state=host.sharedFrameState();
    if(state!=='pending'){sharedFramePendingSince=0;return state;}
    const now=Date.now();
    if(!sharedFramePendingSince)sharedFramePendingSince=now;
    return now-sharedFramePendingSince<SHARED_FRAME_WAIT_MS?'pending':'none';
  }
  async function mountCompanions(frames) {
    const current = () => !closed && host.officialEnabled()===false &&
      identity(ctx.get('computerUse'))===gotRegistry && ctx.get('computerUse')?.providerName===gotName &&
      frameState()===frames;
    held.preview=await host.createCompanions();
    if(frames==='none'){
      if(!current() || ctx.get('frameForwarding',false)) return false;
      held.frame=held.preview.child('frame');
      const frame=await held.frame.mount();await frame?.await();
      if(fiberState(frame)!=='active' || !ctx.get('frameForwarding'))
        throw Error('御屏画面转发模块未就绪');
      held.frameGate=ctx.provide('yupingOwnFrameForwarding',true);
    }
    if(!current() || ctx.get('appCast',false)) return false;
    if(!ctx.get('cuaPreviewPreference')) throw Error('宿主投屏偏好服务未就绪');
    held.cast=held.preview.child('cast');
    const cast=await held.cast.mount();await cast?.await();
    if(fiberState(cast)!=='active' || !ctx.get('appCast')) throw Error('御屏投屏模块未就绪');
    return current();
  }
  async function reconcile() {
    if(closed || releaseUncertain) return;
    const official=host.officialEnabled();
    if(official!==false) {
      sharedFramePendingSince=0;
      await release(); blocked=false; resetRetry();
      const provider=ctx.get('computerUse')?.providerName;
      if(official===true) {
        const owner=host.officialOwner(provider);
        set(owner==='none'?'waiting':'conflict',
          owner==='official'?'官方操控运行时已接管，御屏已让位':'官方操控开关已开启，等待确认实际提供者',provider,owner,{code:'OFFICIAL_SELECTED'});
      }
      else set('waiting','未读到官方 ui-cua 的有效配置。请确认官方 ui-cua 插件行仍启用。',null,'unknown',{code:'OFFICIAL_STATUS_UNCONFIRMED'});
      return;
    }
    if(held.kernel) {
      if(currentOwned()){set('active','御屏操控内核已挂载',gotName,'embedded');return;}
      const prior=fiberState(held.kernel);
      await release();
      if(prior==='failed'||prior==='disposed'||prior==='unknown'){blocked=true; set('failed','内核状态不可用，请检查日志后重新启用御屏');}
      else defer('等待操控依赖');
      return;
    }
    if(blocked||Date.now()<retryAt) return;
    const predecessor=host.blockedBy(token);
    if(predecessor){
      const n=predecessor.notice;
      if(n)set(n.state,n.detail,n.provider,n.owner,n.extra);
      else set('waiting','前一实例正在释放操控内核');
      return;
    }
    let service=ctx.get('computerUse');
    if(service?.providerName!==undefined){set('conflict','其他提供者正在使用操控内核',service.providerName,'other');return;}
    const frames=frameState();
    if(frames==='pending'){
      set('waiting','等待宿主共享画面转发服务就绪');return;
    }
    const occupied=()=>['appCast','cuaAccess','cuaAppCastHelperPath',...(frames==='shared'?[]:['frameForwarding'])].find(n=>ctx.get(n,false));
    const blocker=occupied();
    if(blocker){
      set('waiting','等待现有操控或投屏服务释放（'+blocker+'）');return;
    }
    const missing=[...deps].filter(name=>!ctx.get(name));
    if(missing.length){defer('等待宿主依赖：'+missing.join('、'));return;}
    if(!service && ctx.get('computerUse',false)){set('waiting','等待提供者注册表就绪');return;}
    if(!host.take(token)) return;
    try {
      if(!service) {
        startupPhase='registryMount';
        held.registry=ctx.plugin(registryPlugin);await phase('registryMount',()=>held.registry.await());
        service=ctx.get('computerUse');heldRegistryService=identity(service);
        if(!service) {await release();defer('等待提供者注册表就绪');return;}
      }
      if(closed || host.officialEnabled()!==false){await release();return;}
      if(service.providerName!==undefined){set('conflict','其他提供者正在使用操控内核',service.providerName,'other');return;}
      startupPhase='helperPrepare';
      set('mounting','正在准备原生助手');
      const prepare=new AbortController();preparation=prepare;
      let kernelConfig;
      try {
        kernelConfig=await phase('helperPrepare',()=>config({signal:prepare.signal}),()=>prepare.abort());
      } catch(err) {
        if(!prepare.signal.aborted || (!closed && host.officialEnabled()===false))throw err;
      } finally {preparation=null;}
      if(closed || host.officialEnabled()!==false) {await release();return;}
      if(prepare.signal.aborted) throw Error('原生助手准备超时，未挂载内核');
      const ready=ctx.get('computerUse');
      if(identity(ready)!==identity(service)||ready?.providerName!==undefined || frameState()!==frames || occupied()) {
        await release();defer('准备期间注册表已更换或被占用，正在等待重新核验');return;
      }
      startupPhase='kernelMount';
      set('mounting','正在挂载御屏操控内核');
      held.kernel=ctx.plugin(kernelPlugin,kernelConfig);await phase('kernelMount',()=>held.kernel.await());
      if(closed || host.officialEnabled()!==false){await release();return;}
      if(fiberState(held.kernel)==='pending'){await release();defer('等待内核依赖就绪');return;}
      const current=ctx.get('computerUse'), owner=current?.providerName;
      if(fiberState(held.kernel)!=='active' || owner===undefined || identity(service)!==identity(current))
        throw Error('未能确认内核在预期的注册表中挂载');
      gotRegistry=identity(current);gotName=owner;
      if(frameState()!==frames || (frames==='none' && ctx.get('frameForwarding',false))){
        await release();defer('画面转发服务已变化，正在重新核验');return;
      }
      // Runtime children are intentionally absent when another provider owns
      // CUA; the activation error of a real child is reported by this supervisor.
      startupPhase='companionsMount';
      if(!await phase('companionsMount',()=>mountCompanions(frames))){
        await release();if(!closed&&host.officialEnabled()===false)defer('等待投屏服务稳定');return;
      }
      held.gate=ctx.provide('yupingEmbeddedProvider',true);
      resetRetry();set('active','御屏操控内核已挂载',owner,'embedded');
    } catch(err) {
      const external=!held.registry;
      await release();
      const other=ctx.get('computerUse')?.providerName;
      if(other!==undefined && external){set('conflict','其他提供者正在使用操控内核',other,'other');return;}
      throw err;
    }
  }
  function schedule(event=false) {
    if(closed||releaseUncertain)return;
    if(busy){if(event) notified=true;return;}
    busy=true;wake=setTimeout(()=>{
      wake=null;
      void enqueue(reconcile).catch(err=>{
        if(releaseUncertain)return;
        blocked=true;
        const selected=PHASES[startupPhase];
        const code=/^(?:CUA_HELPER_[A-Z_]{3,32}|YUPING_GUARD_UNAVAILABLE|EACCES|EPERM|ENOENT|EIO|EBUSY|ENOSPC)$/.test(err?.code??'')?err.code:startupPhase==='companionsMount'?'COMPANION_START_FAILED':'KERNEL_START_FAILED';
        const detail=(selected?selected.join(''):'内核启动')+'失败（'+code+'）。本次未启用御屏内核，请查看宿主日志。';
        const {provider,owner}=observedOwner(startupPhase);
        set('failed',detail,provider,owner,{code,phase:startupPhase??null});
        logger('御屏内核生命周期错误：'+(err?.message??String(err)),'error');
      }).finally(()=>{busy=false;if(notified){notified=false;schedule();}});
    },0);
    wake.unref?.();
  }
  offs.push(host.barrier(async next=>{
    // Only the real release can pass this barrier; failure/timeout rejects the handoff.
    if((closed||host.officialEnabled()!==false) && (held.kernel||held.gate||held.registry||preparation||drain||closing)) {
      preparation?.abort();
      if(closing) {
        await bounded(closing);
        // Cordis may be retiring parent-owned sibling effects in parallel.
        await bounded(phase('hostRelease',host.hostDrain));
      } else await bounded(requestRelease());
    }
    return next();
  }));
  offs.push(ctx.on('internal/service',name=>{
    if(deps.has(name)) {retryAt=0;schedule(true);}
    else if(['computerUse','cuaEnabled','cuaInputPreference','frameForwarding','appCast','cuaAccess','cuaAppCastHelperPath'].includes(name)) {
      if(preparation && host.officialEnabled()!==false)preparation.abort();
      schedule(true);
    }
  }));
  timer=setInterval(()=>schedule(),interval);timer.unref?.();schedule();
  let reported;
  function dispose() {
    if(reported) return reported;
    closed=true;preparation?.abort();clearInterval(timer);clearTimeout(wake);
    if(!fault)set('disposing','正在停用御屏');
    closing=requestRelease().then(()=>{
      for(const off of offs) off?.();
      set('waiting','御屏已停用',null,'none');return {released:true};
    });
    reported=bounded(closing,true);return reported;
  }
  ctx.effect(()=>dispose,'dsh-native-uia.kernel-lifecycle');
  return {snapshot:()=>{const s={...status}; if(s.owner==='embedded'&&s.state==='active'&&!currentOwned()) {
    return {...s,state:'waiting',owner:'unknown',detail:'正在重新确认内核所有权'};
  }return s;},dispose};
}
