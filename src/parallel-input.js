// Each lane uses its own client for a different authorized application.
// The provider owns consent and dispatch; lanes only coordinate the batch and read back results.
const providers=new WeakMap();
const programs=new WeakMap();
const windows=new Set();

// Anonymous phase totals for the existing pointer-timing env. Each phase is
// the wall-clock span of one stage (max across lanes); phase spans may overlap
// under concurrency, so totalMs is compared per phase, not against their sum.
// No target identifiers, text, or logs are kept.
const PHASES=['openMs','prepareReadMs','barrierMs','writeMs','verifyReadMs','closeMs'];
function parallelTimers(lanes,clock){
  const state={lanes,clock,started:clock(),max:Object.fromEntries(PHASES.map(phase=>[phase,0]))};
  return state;
}
function measurePhase(state,phase,start){
  const duration=state.clock()-start;
  if(duration>state.max[phase]) state.max[phase]=duration;
}
function finishTimings(state){
  return Object.freeze({lanes:state.lanes,totalMs:state.clock()-state.started,
    ...Object.fromEntries(Object.entries(state.max).map(([phase,duration])=>[phase,duration]))});
}
function timingClock(execution){
  const hook=execution?.timings;
  if(typeof hook==='function') return hook;
  if(typeof hook?.clock==='function') return hook.clock;
  if(typeof hook?.now==='function') return hook.now;
  if(typeof process!=='undefined' && process.env.DSH_NATIVE_UIA_POINTER_TIMINGS==='1')
    return () => performance.now();
  return null;
}

// In standard/creative presets CUA is nested under a standalone PTC entry.
// Resolve only its live, embedded binding; a similarly named tool is insufficient.
export function bindInputProgram(registry,tool){
  programs.set(registry.entry,{registry,tool});
  return ()=>programs.delete(registry.entry);
}
export function programInputTool(entry,agent){
  const program=programs.get(entry);
  return program && program.registry.binding('cua',agent,{agent})===program.tool ? program.tool : null;
}
export function bindInputProvider(tool,scene,open) {
  if (scene) providers.set(tool.execute,{scene,open});
  return tool;
}

const unconfirmed=()=>{throw Object.assign(new Error('unconfirmed'),{code:'TARGET_MISMATCH'});};
// Different UIA providers expose the same paragraph break differently
// (Notepad may report CR for a supplied LF). Only line-ending spelling is
// normalized for readback; all other characters must still match exactly.
const sameText=(observed,expected)=>typeof observed==='string' &&
  observed.replace(/\r\n?/g,'\n')===expected.replace(/\r\n?/g,'\n');
const rowPattern=/- \[(-?\d+(?:\/-?\d+){1,20})\] ([A-Za-z][A-Za-z0-9]*) ((?:(?:focused|disabled|expanded=(?:true|false)|selected=(?:true|false)|valueWritable=(?:true|false|unknown)|selectionWritable=(?:true|false|unknown)) )*)("(?:[^"\\]|\\.)*") = ("(?:[^"\\]|\\.)*")(?= |$)/g;
// Roles whose native value is directly editable through setValue. Controls
// such as ComboBox can advertise valueWritable=true while only offering
// ExpandCollapse/Selection actions; accepting them would pass preparation but
// fail or do nothing on write. Keep only roles whose UIA patterns prove a
// direct value setter (Value on Edit/Document, RangeValue/Value on numeric
// controls). Buttons stay outside this fill operation even if valueWritable.
const writableTypes=new Set(['Edit','Document','Spinner','Slider']);
// A posted write may become observable slightly later. Poll only independent
// reads for a bounded period; never repeat the write. Each read is cancelled
// when its remaining budget expires, so a hung observation cannot extend it.
const READBACK_SETTLE_MS=400;
const READBACK_INTERVAL_MS=40;
function waitForReadback(ms,signal){
  return new Promise(resolve=>{
    if(signal.aborted) return resolve();
    let timer;
    const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();};
    timer=setTimeout(done,ms);
    signal.addEventListener('abort',done,{once:true});
  });
}
const cancelledInput=()=>Object.assign(new Error('并行输入已取消或当前能力已关闭。'),{code:'CANCELLED'});
function field(view,id,name,signal){
  if(signal.aborted || typeof view?.tree!=='string' || view.truncated!==false ||
     view.hasUnreadableElements || view.scene?.status==='uncertain') unconfirmed();
  let found;
  for(const m of view.tree.matchAll(rowPattern)){
    if(m[1]!==id) continue;
    if(!writableTypes.has(m[2]) || found ||
       !/(?:^| )valueWritable=true /.test(m[3]) || /(?:^| )disabled /.test(m[3])) unconfirmed();
    found=m;
  }
  if(!found) unconfirmed();
  let label, value;
  try { label=JSON.parse(found[4]); value=JSON.parse(found[5]); }
  catch { unconfirmed(); }
  if(label!==name) unconfirmed();
  return value;
}
const valid=items=>Array.isArray(items) && items.length>=2 && items.length<=4 &&
  items.every(x=>x && Object.keys(x).length>=5 &&
    ['appHandle','windowId','elementId','name','text'].every(k=>Object.hasOwn(x,k)&&typeof x[k]==='string') &&
    Object.keys(x).every(k=>['appHandle','windowId','elementId','name','text','replace'].includes(k)) &&
    (x.replace===undefined || typeof x.replace==='boolean') &&
    x.appHandle.length>0 && x.appHandle.length<=256 && /^[1-9]\d{0,9}$/.test(x.windowId) &&
    Number(x.windowId)<=0xffffffff && /^-?\d+(?:\/-?\d+){1,20}$/.test(x.elementId) &&
    x.name.length>0 && x.name.length<=256 && (x.text.length>0 || x.replace===true) && x.text.length<=1024 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u2028\u2029\ufffc]/.test(x.text)) &&
  new Set(items.map(x=>x.windowId)).size===items.length;

export async function parallelInput(items,execution,{store,pointers,resolve}) {
  const clock=timingClock(execution);
  const state=clock?parallelTimers(valid(items)?items.length:0,clock):null;
  const finish=()=>state?finishTimings(state):null;
  const reject=code=>({ok:false,code,posted:false});
  const result=value=>state?Object.freeze({...value,timings:finish()}):value;
  if(!valid(items)) return result(reject('INVALID_ARGUMENT'));
  if(!store?.multiPointer || !store.parallelWindows) return result(reject('PARALLEL_WINDOWS_DISABLED'));
  if(store.readOnly) return result(reject('READ_ONLY_MODE'));
  const tool=resolve(), {scene,open}=tool && providers.get(tool.execute) || {};
  if(!scene || typeof open!=='function' || !execution.agent || !execution.signal || !pointers.inputSignal) return result(reject('WINDOW_PROVIDER_UNSUPPORTED'));
  if(items.some(x=>windows.has(x.windowId))) return result(reject('WINDOW_BUSY'));
  const signal=AbortSignal.any([execution.signal,pointers.inputSignal]);
  const current=()=>!signal.aborted && store.multiPointer && store.parallelWindows && !store.readOnly && resolve()===tool;
  // No lane touches a field while a sibling is still authorizing or checking
  // a provider. A refusal before release cancels all waiting writers.
  const checks=[];
  let released=false;
  let barrierStart=0;
  const measureBarrier=()=>{if(state) measurePhase(state,'barrierMs',barrierStart);};
  const ready=Promise.withResolvers();
  const participants=new Set(items.map(x=>x.windowId));
  const stop=()=>ready.resolve(false);
  const stopped=()=>Object.assign(new Error('Input group stopped'),{code:'INPUT_GROUP_STOPPED'});
  signal.addEventListener('abort',stop,{once:true});
  const gate=async(check)=>{
    checks.push(check);
    if(checks.length===items.length){
      try {
        if(!current()) throw stopped();
        for(const verify of checks) await verify();
        ready.resolve(true);
        measureBarrier();
      } catch(error) {
        stop();
        measureBarrier();
        throw error;
      }
    }
    if(!await ready.promise || !current()) throw stopped();
    released=true;
  };
  const apps=new Set();
  const lanes=items.map(({appHandle,windowId,elementId,name,text,replace},index)=>{
    const target={appHandle,windowId}, parent={token:Symbol('input')};
    const exec={...execution,signal,parent,callId:execution.callId+'-input-'+index};
    let channel, sequence=0, admitted=false, last=state?clock():0;
    const mark=phase=>{
      if(!state) return;
      const now=clock();
      measurePhase(state,phase,last);
      last=now;
    };
    const call=(method,params,callSignal=signal)=>{
      if(!current()) throw cancelledInput();
      const call={...exec,signal:callSignal,callId:exec.callId+'-'+(++sequence)};
      return tool.execute({method,params},call);
    };
    const read=phase=>{
      if(state) last=clock();
      return call('getState',{...target,maxDepth:75,maxElements:3500}).finally(()=>mark(phase));
    };
    let snapshotId, initialValue;
    const matchesObserved=value=>value!==null &&
      (sameText(value,text) || (text==='' && initialValue!==name && value===name));
    async function confirmReadback(){
      const started=state?clock():0;
      const deadline=performance.now()+READBACK_SETTLE_MS;
      const deadlineController=new AbortController();
      const deadlineTimer=setTimeout(()=>deadlineController.abort(new Error('Readback deadline')),READBACK_SETTLE_MS);
      const deadlineSignal=deadlineController.signal;
      try{
        for(;;){
          const remaining=deadline-performance.now();
          if(remaining<=0) return false;
          const readSignal=AbortSignal.any([signal,deadlineSignal]);
          let view;
          try{
            const pending=call('getState',{...target,maxDepth:75,maxElements:3500},readSignal);
            view=await new Promise((resolve,reject)=>{
              if(readSignal.aborted) return reject(readSignal.reason??new Error('aborted'));
              const onAbort=()=>{cleanup();reject(readSignal.reason??new Error('aborted'));};
              const cleanup=()=>readSignal.removeEventListener('abort',onAbort);
              readSignal.addEventListener('abort',onAbort,{once:true});
              Promise.resolve(pending).then(value=>{cleanup();resolve(value);},error=>{cleanup();reject(error);});
            });
          }catch(error){
            if(signal.aborted || !current()) throw cancelledInput();
            if(readSignal.aborted || performance.now()>=deadline) return false;
            throw error;
          }
          let observed=null;
          try{
            if(view.windowId===windowId && view.appHandle===appHandle) observed=field(view,elementId,name,signal);
          }catch{ /* A redraw or unreadable tree is not evidence of failure; poll again. */ }
          if(observed!==null && matchesObserved(observed)) return true;
          if(signal.aborted || !current()) throw cancelledInput();
          const left=deadline-performance.now();
          if(left<=0) return false;
          await waitForReadback(Math.min(READBACK_INTERVAL_MS,left),signal);
        }
      }finally{
        clearTimeout(deadlineTimer);
        if(state) measurePhase(state,'verifyReadMs',started);
      }
    }
    return {
      async close(){
        if(state) last=clock();
        try{scene.finishProgram({agent:exec.agent,token:parent.token});}finally{await channel?.close();mark('closeMs');}
      },
      async prepare(){
        if(state) last=clock();
        channel=await open(exec,target,async check=>{
          if(state) barrierStart=clock();
          await gate(check);
          admitted=true;
        },participants);
        mark('openMs');
        if(!channel?.application) throw Object.assign(new Error('missing application lease'),{code:'WINDOW_PROVIDER_UNSUPPORTED'});
        if(apps.has(channel.application)) throw Object.assign(new Error('shared application lease'),{code:'SHARED_APP_LEASE'});
        apps.add(channel.application);
        const view=await read('prepareReadMs'), value=field(view,elementId,name,signal);
        if(view.windowId!==windowId || view.appHandle!==appHandle || !view.snapshotId ||
           (value!=='' && value!==name && replace!==true)) unconfirmed();
        snapshotId=view.snapshotId;
        initialValue=value;
      },
      async write(){
        let status='not_dispatched';
        try {
          if(!current()){stop();return {windowId,status};}
          if(state) last=clock();
          const r=await call('setValue',{...target,snapshotId,elementId,value:text});
          mark('writeMs');
          if(!released)stop();
          if(!admitted)return {windowId,status};
          status='unknown';
          if(r.dispatched!==true) return {windowId,status:r.effectStatus==='not_dispatched'?'not_dispatched':'unknown'};
          status='inspect_without_replay';
          const changed=!(sameText(initialValue,text) || (text==='' && initialValue===name));
          if(r.effectStatus==='verified_effect') status='verified_value';
          else if(r.effectStatus==='dispatched_unverified' && changed && await confirmReadback()) status='verified_value';
          return {windowId,status};
        } catch(error){
          if(!released)stop();
          const code=typeof error?.code==='string' && /^[A-Z_]{1,60}$/.test(error.code)?error.code:'UNCONFIRMED';
          if(admitted && code==='NATIVE_INPUT_SENT') status='inspect_without_replay';
          return {windowId,status:admitted && status==='not_dispatched'?'unknown':status,code};
        }
      }
    };
  });
  for(const x of items) windows.add(x.windowId);
  let outcome;
  try {
    const prepared=await Promise.allSettled(lanes.map(l=>l.prepare().catch(error=>{stop();throw error;})));
    if(!current() || prepared.some(r=>r.status!=='fulfilled'))
      outcome={...reject('INPUT_NOT_READY'),unready:prepared.flatMap((r,i)=>r.status==='rejected'?[{windowId:items[i].windowId,code:/^[A-Z_]{1,60}$/.test(r.reason?.code)?r.reason.code:'TARGET_MISMATCH'}]:[])};
    else {
      const results=await Promise.all(lanes.map(l=>l.write()));
      const ok=results.every(r=>r.status==='verified_value');
      outcome={ok,results,next:ok?'verify_task_result':'inspect_without_replay'};
    }
  } finally {
    signal.removeEventListener('abort',stop);
    try { await Promise.allSettled(lanes.map(l=>l.close())); }
    finally { for(const x of items) windows.delete(x.windowId); }
  }
  // Finish the anonymous clock only after cleanup so closeMs is real and
  // totalMs covers the whole call. Default calls still allocate no timers.
  return result(outcome);
}
