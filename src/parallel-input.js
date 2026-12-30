// Each window uses its own bound client; the provider serializes operations on the same application.
// The provider owns consent and dispatch; lanes only coordinate the batch and read back results.
const providers=new WeakMap();
const programs=new WeakMap();
const windows=new Set();
export function isParallelInputWindow(windowId){
  const key=String(windowId??'').trim();
  return key!=='' && windows.has(key);
}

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
    ...state.max});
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
// RangeValue providers may render "052.00" as "52". Never round through a JS
// number, normalize a text edit, or interpret locale separators or units.
function decimal(value) {
  const m=/^([+-]?)([0-9]+)(?:\.([0-9]+))?$/.exec(value);
  if(!m) return null;
  const whole=m[2].replace(/^0+(?=\d)/,''), fraction=(m[3]??'').replace(/0+$/,'');
  return (m[1]==='-' && (whole!=='0'||fraction) ? '-' : '')+whole+'.'+fraction;
}
function rangeOnly(role,tail) {
  if(role!=='Slider' && role!=='Spinner') return false;
  const patterns=/ patterns=\[("[A-Za-z0-9]+"(?:, *"[A-Za-z0-9]+")*)\]$/.exec(tail)?.[1];
  return !!patterns && patterns.includes('"RangeValue"') && !patterns.includes('"Value"');
}
const rowSpace=/[^\S\n]/u;
// Official CuaProtocol AccessibilityText.Format emits only these flags before the quoted
// label: disabled, focused, selected=, expanded=, valueWritable=, selectionWritable=.
// ReadOnly is already reflected as valueWritable=false; there is no offscreen token.
const rowValue=/^\s+([A-Za-z][A-Za-z0-9]*) ((?:(?:focused|disabled|selected=(?:true|false)|expanded=(?:true|false)|valueWritable=(?:true|false|unknown)|selectionWritable=(?:true|false|unknown)) )*)("(?:[^"\\]|\\.)*") = ("(?:[^"\\]|\\.)*")(?= |$)/u;
// Roles whose native value is directly editable through setValue. Controls
// such as ComboBox can advertise valueWritable=true while only offering
// ExpandCollapse/Selection actions; accepting them would pass preparation but
// fail or do nothing on write. Keep only roles whose UIA patterns prove a
// direct value setter (Value on Edit/Document, RangeValue/Value on numeric
// controls). Buttons stay outside this fill operation even if valueWritable.
const writableTypes=new Set(['Edit','Document','Spinner','Slider']);
// A posted write may become observable slightly later. Poll only independent
// reads for a bounded period; never repeat the write. The bounded period adds
// the settle window to this batch's measured read latency: private channels
// share a helper whose UIA reads can queue behind siblings. Each read is
// cancelled when the budget expires, so a hung observation cannot extend it.
const READBACK_SETTLE_MS=1000;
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
  if(signal.aborted || typeof view?.tree!=='string' || typeof view.snapshotId!=='string' || !view.snapshotId ||
     view.truncated!==false || view.hasUnreadableElements || view.superseded===true ||
     view.diffRequested===true || view.scene?.status==='uncertain') unconfirmed();
  let found, range=false;
  const tree=view.tree, needle='['+id+']';
  // Locate exact IDs without splitting/allocating every unrelated row.
  // A header is optional whitespace, '-', whitespace, then the exact ID;
  // only LF starts a new row (the previous CR of CRLF is removed below).
  for(let i=tree.indexOf(needle);i!==-1;i=tree.indexOf(needle,i+needle.length)){
    let start=i;
    while(start>0 && rowSpace.test(tree[start-1])) start--;
    if(start===i || tree[start-1]!=='-') continue;
    start--;
    while(start>0 && rowSpace.test(tree[start-1])) start--;
    if(start!==0 && tree[start-1]!=='\n') continue;
    const valueStart=i+needle.length, newline=tree.indexOf('\n',valueStart);
    const line=tree.slice(valueStart,newline===-1?tree.length:newline-(tree[newline-1]==='\r'?1:0));
    // Every occurrence of this runtime ID counts, even a Text/unsupported/value-less row.
    const m=rowValue.exec(line);
    if(found || !m || !writableTypes.has(m[1]) ||
       !/(?:^| )valueWritable=true /.test(m[2]) || /(?:^| )disabled /.test(m[2])) unconfirmed();
    found=m;
    range=rangeOnly(m[1],line.slice(m[0].length));
  }
  if(!found) unconfirmed();
  let label, value;
  try { label=JSON.parse(found[3]); value=JSON.parse(found[4]); }
  catch { unconfirmed(); }
  if(label!==name) unconfirmed();
  return {value,role:found[1],range};
}
const valid=items=>Array.isArray(items) && items.length>=2 && items.length<=4 &&
  items.every(x=>x && Object.keys(x).length>=5 &&
    ['appHandle','windowId','elementId','name','text'].every(k=>Object.hasOwn(x,k)&&typeof x[k]==='string') &&
    Object.keys(x).every(k=>['appHandle','windowId','elementId','name','text','replace'].includes(k)) &&
    (x.replace===undefined || typeof x.replace==='boolean') &&
    x.appHandle.length>0 && x.appHandle.length<=256 && /^[1-9]\d{0,9}$/.test(x.windowId) &&
    Number(x.windowId)<=0xffffffff && /^-?\d+(?:\/-?\d+){1,20}$/.test(x.elementId) &&
    x.name.length>0 && x.name.length<=256 && (x.text.length>0 || x.replace===true) && x.text.length<=4096 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u2028\u2029\ufffc]/.test(x.text)) &&
  new Set(items.map(x=>x.windowId)).size===items.length;

export async function parallelInput(items,execution,{store,pointers,resolve}) {
  const clock=timingClock(execution);
  const inputValid=valid(items);
  const state=clock?parallelTimers(inputValid?items.length:0,clock):null;
  const finish=()=>state?finishTimings(state):null;
  const reject=code=>({ok:false,code,posted:false});
  const result=value=>state?Object.freeze({...value,timings:finish()}):value;
  if(!inputValid) return result(reject('INVALID_ARGUMENT'));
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
  let released=false,expected=items.length,sharedBatch=false;
  let observedBatchReadMs=0;
  let barrierStart=0;
  const measureBarrier=()=>{if(state) measurePhase(state,'barrierMs',barrierStart);};
  const ready=Promise.withResolvers();
  const participants=new Set(items.map(x=>x.windowId));
  const stop=()=>ready.resolve(false);
  const stopped=()=>Object.assign(new Error('Input group stopped'),{code:'INPUT_GROUP_STOPPED'});
  signal.addEventListener('abort',stop,{once:true});
  const gate=async(check)=>{
    if(released){if(!current())throw stopped();await check();return;}
    checks.push(check);
    if(checks.length===expected){
      try {
        if(!current() || (sharedBatch && lanes.some(l=>!l.current()))) throw stopped();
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
    const treeParams={...target,maxDepth:75,maxElements:3500};
    const read=readSignal=>call('getState',{...treeParams},readSignal);
    let snapshotId, initialValue, role, expectedDecimal;
    async function observeTarget(refresh=false){
      const started=performance.now();
      if(state) last=clock();
      const view=await read().finally(()=>mark('prepareReadMs'));
      observedBatchReadMs=Math.max(observedBatchReadMs,performance.now()-started);
      if(view.windowId!==windowId || view.appHandle!==appHandle) unconfirmed();
      const item=field(view,elementId,name,signal);
      // UIA can expose a placeholder or genuine content identical to the label.
      // Only an empty string proves the field is blank before a default fill.
      if(refresh ? item.role!==role || item.value!==initialValue :
        (item.value!=='' && replace!==true)) unconfirmed();
      snapshotId=view.snapshotId; initialValue=item.value; role=item.role;
      expectedDecimal=item.range ? decimal(text) : null;
    }
    const matchesObserved=item=>!sameText(item.value,name) && (
      sameText(item.value,text) ||
      (expectedDecimal!==null && item.range && decimal(item.value)===expectedDecimal));
    async function confirmReadback(labelTarget){
      const started=state?clock():0;
      const budget=READBACK_SETTLE_MS+Math.ceil(observedBatchReadMs);
      const deadline=performance.now()+budget;
      const deadlineController=new AbortController();
      const deadlineTimer=setTimeout(()=>deadlineController.abort(new Error('Readback deadline')),budget);
      const readSignal=AbortSignal.any([signal,deadlineController.signal]);
      try{
        for(;;){
          const remaining=deadline-performance.now();
          if(remaining<=0) return false;
          let view;
          try{
            const pending=read(readSignal);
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
          try{
            if(view.windowId===windowId && view.appHandle===appHandle){
              const item=field(view,elementId,name,signal);
              if(item.role===role && matchesObserved(item)) return true;
            }
          }catch{ /* A redraw or unreadable tree is not evidence of failure; poll again. */ }
          if(signal.aborted || !current()) throw cancelledInput();
          // A literal label can never pass matchesObserved. Keep one independent
          // read, but only a RangeValue can settle to a distinct equivalent form.
          if(labelTarget && expectedDecimal===null) return false;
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
      index,windowId,
      application:()=>channel.application,
      current:()=>channel.current?.()===true,
      async close(){
        if(state) last=clock();
        try{scene.finishProgram({agent:exec.agent,token:parent.token});}finally{await channel?.close();mark('closeMs');}
      },
      observeTarget,
      async connect(){
        if(state) last=clock();
        channel=await open(exec,target,async check=>{
          if(state) barrierStart=clock();
          await gate(check);
          admitted=true;
        },participants);
        mark('openMs');
        if(!channel?.application) throw Object.assign(new Error('missing application lease'),{code:'WINDOW_PROVIDER_UNSUPPORTED'});
      },
      async write(shared,refresh){
        let status='not_dispatched';
        try {
          if(!current()){stop();return {windowId,status};}
          if(refresh) await observeTarget(true);
          if(state) last=clock();
          const r=await call('setValue',{...target,snapshotId,elementId,value:text});
          mark('writeMs');
          if(!released)stop();
          if(!admitted)return {windowId,status};
          status='unknown';
          if(r.dispatched!==true) return {windowId,status:r.effectStatus==='not_dispatched'?'not_dispatched':'unknown'};
          status='inspect_without_replay';
          const changed=!(sameText(initialValue,text)
            || (expectedDecimal!==null && decimal(initialValue)===expectedDecimal));
          // A provider's effect flag alone cannot disambiguate placeholder text.
          const labelTarget=sameText(text,name);
          if(!shared && text!=='' && !labelTarget && r.effectStatus==='verified_effect') status='verified_value';
          else if((r.effectStatus==='dispatched_unverified' || r.effectStatus==='verified_effect') && changed && await confirmReadback(labelTarget)) status='verified_value';
          return {windowId,status};
        } catch(error){
          if(!released)stop();
          const code=typeof error?.code==='string' && /^[A-Z_]{1,60}$/.test(error.code)?error.code:'UNCONFIRMED';
          if(error?.preDispatchRefusal===true) return {windowId,status:'not_dispatched',code};
          if(admitted && code==='NATIVE_INPUT_SENT') status='inspect_without_replay';
          return {windowId,status:admitted && status==='not_dispatched'?'unknown':status,code};
        }
      }
    };
  });
  for(const x of items) windows.add(x.windowId);
  let outcome;
  try {
    const unready=[];
    const prepare=async(lane,operation)=>{
      try{ await operation(); }
      catch(error){
        stop();
        unready.push({windowId:lane.windowId,code:/^[A-Z_]{1,60}$/.test(error?.code)?error.code:'TARGET_MISMATCH'});
      }
    };
    await Promise.all(lanes.map(lane=>prepare(lane,lane.connect)));
    const groups=new Map();
    if(current() && !unready.length){
      // Use only the provider's authorized identity. Qualify each application head
      // LAST so its initial observation is also its latest pre-write snapshot.
      // The other windows still need a new snapshot after each preceding write.
      for(const lane of lanes){
        const id=lane.application();
        if(!groups.has(id))groups.set(id,[]);
        groups.get(id).push(lane);
      }
      await Promise.all([...groups.values()].map(async ([head,...rest])=>{
        if(rest.length) await Promise.all(rest.map(lane=>prepare(lane,lane.observeTarget)));
        if(current() && !unready.length) await prepare(head,head.observeTarget);
      }));
    }
    if(!current() || unready.length)
      outcome={...reject('INPUT_NOT_READY'),unready};
    else {
      expected=groups.size; sharedBatch=expected<lanes.length;
      const results=new Array(lanes.length);
      await Promise.all([...groups.values()].map(async group=>{
        let proceed=true;
        for(const l of group){
          const entry=proceed ? await l.write(group.length>1,l!==group[0]) :
            {windowId:l.windowId,status:'not_dispatched',code:'INPUT_GROUP_STOPPED'};
          results[l.index]=entry;
          proceed=entry.status==='verified_value';
        }
      }));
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
