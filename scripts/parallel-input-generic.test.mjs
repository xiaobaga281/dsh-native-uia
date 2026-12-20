// Synthetic generic Edit-lane tests: no desktop, no PowerShell and no native input.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parallelInput,bindInputProvider} from '../src/parallel-input.js';

const base=(i)=>({appHandle:'app'+i,windowId:String(i),elementId:'42/'+i,name:'field'+i,text:'new'+i});
const row=(item,value,extra='',kind='Edit',writable=true)=>'- ['+item.elementId+'] '+kind+' '+extra+(writable?'valueWritable=true ':'valueWritable=false ')+'"'+item.name+'" = '+JSON.stringify(value);
function deps(tool,signal=new AbortController().signal){
  return {store:{multiPointer:true,parallelWindows:true},pointers:{inputSignal:signal},resolve:()=>tool};
}
const open=async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){}};};
const bound=()=>bindInputProvider({execute(){}},{finishProgram(){}},open);
const exec=()=>({agent:{},signal:new AbortController().signal,callId:'generic'});
function setup(items,[v1,v2],extra=['',''],kinds=['Edit','Edit']){
  const values=[v1,v2], writes=[], reads=[], settime=[];
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=items[i];
    if(method==='getState'){
      reads.push(i);
      return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
        tree:row(item,values[i],extra[i],kinds[i]),scene:{status:'ready'}};
    }
    settime.push(reads.length);
    assert.equal(method,'setValue');
    writes.push({i,value:p.value});
    values[i]=p.value;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},open);
  const run=()=>parallelInput(items,exec(),deps(tool));
  return {run,writes,reads,values,settime};
}

test('replace:true rewrites non-empty Edit text and verifies each window from a fresh read',async()=>{
  const items=[{...base(1),replace:true},base(2)];
  const x=setup(items,['draft','']);
  const r=await x.run();
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(x.writes.map(({i,value})=>[i,value]),[[0,'new1'],[1,'new2']],'replace stays a local precheck');
  assert.deepEqual(x.settime,[2,2],'the group starts only after both fresh reads');
  assert.deepEqual(x.reads.slice(2).sort(),[0,1],'each write gets a fresh independent readback');
});

test('writable Document controls use the same exact checks and independent readback',async()=>{
  const items=[{...base(1),replace:true},base(2)];
  const x=setup(items,['old\nbody',''],['',''],['Document','Document']);
  const r=await x.run();
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(x.writes.slice().sort((a,b)=>a.i-b.i).map(({i,value})=>[i,value]),
    [[0,'new1'],[1,'new2']]);
  assert.deepEqual(x.settime,[2,2],'the group starts only after both fresh reads');
  assert.deepEqual(x.reads.slice(2).sort(),[0,1],'Document writes also get fresh readback');
});

test('other generic writable value controls use the same exact checks and independent readback',async()=>{
  for(const kind of ['Spinner','Slider']){
    const items=[{...base(1),replace:true},base(2)];
    const x=setup(items,['old',''],['',''], [kind,kind]);
    const r=await x.run();
    assert.equal(r.ok,true,JSON.stringify({kind,r}));
    assert.deepEqual(x.writes.slice().sort((a,b)=>a.i-b.i).map(({i,value})=>[i,value]),
      [[0,'new1'],[1,'new2']],kind);
    assert.deepEqual(x.settime,[2,2],kind+' group starts only after both fresh reads');
    assert.deepEqual(x.reads.slice(2).sort(),[0,1],kind+' writes also get fresh readback');
  }
});

test('ComboBox is not accepted as a parallelInput value control even when the tree says valueWritable=true',async()=>{
  const items=[base(1),base(2)];
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=items[i];
    if(method==='getState') return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
      tree:row(item,'','', 'ComboBox'),scene:{status:'ready'}};
    return {dispatched:true,effectStatus:'verified_effect'};
  }},{finishProgram(){}},open);
  const r=await parallelInput(items,exec(),deps(tool));
  assert.equal(r.code,'INPUT_NOT_READY');
});

test('writable control types still require exact label, writable state and an empty-or-replace precondition',async()=>{
  for(const kind of ['Spinner','Slider']){
    const items=[base(1),base(2)];
    for(const extra of ['valueWritable=false ','disabled ']){
      const tool=bindInputProvider({async execute({method,params:p}){
        const i=Number(p.windowId)-1, item=items[i];
        if(method==='getState') return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
          tree:row(item,'',extra,kind,extra!=='valueWritable=false '),scene:{status:'ready'}};
        return {dispatched:true,effectStatus:'verified_effect'};
      }},{finishProgram(){}},open);
      const r=await parallelInput(items,exec(),deps(tool));
      assert.equal(r.code,'INPUT_NOT_READY',kind+' '+extra);
    }
    const x=setup(items,['draft',''],['',''], [kind,kind]);
    const r=await x.run();
    assert.equal(r.code,'INPUT_NOT_READY',kind+' non-empty without replace');
    assert.deepEqual(x.writes,[],kind+' must not dispatch on non-empty default');
  }
});

test('Document targeting stays exact: duplicates or a different label are rejected',async()=>{
  const items=[base(1),base(2)];
  for(const treeOf of [
    item=>row(item,'','','Document')+'\n  '+row(item,'other','','Document'),
    item=>row({...item,name:'not '+item.name},'','','Document'),
  ]){
    const tool=bindInputProvider({async execute({method,params:p}){
      const i=Number(p.windowId)-1, item=items[i];
      if(method==='getState') return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
        tree:treeOf(item),scene:{status:'ready'}};
      return {dispatched:true,effectStatus:'verified_effect'};
    }},{finishProgram(){}},open);
    const r=await parallelInput(items,exec(),deps(tool));
    assert.equal(r.code,'INPUT_NOT_READY');
  }
});

test('LF, CRLF, bare CR, tabs and edge breaks are preserved exactly',async()=>{
  const items=[{...base(1),text:'alpha\nbeta\ngamma'},{...base(2),text:'alpha\r\nbeta\rdelta'}];
  const x=setup(items,['','']);
  const r=await x.run();
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(x.values,['alpha\nbeta\ngamma','alpha\r\nbeta\rdelta']);
  for(const text of ['\nbody','body\n','\r\nbody','body\r\n','\rbody','body\r','\tindent\nline']){
    const y=setup([{...base(1),text},{...base(2),text:'other'}],['','']);
    const result=await y.run();
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(y.values[0],text);
  }
});

test('readback accepts CRLF and bare CR as a single newline but rejects extra breaks or changed text',async()=>{
  const items=[{...base(1),text:'alpha\nbeta'},{...base(2),text:'gamma\ndelta'}];
  const native=[['alpha\rbeta','gamma\ndelta'],['alpha\r\rbeta','gamma\ndelta'],['alpha\rbeta!','gamma\ndelta']];
  for(const [i,values] of native.entries()){
    const written=new Set();
    const tool=bindInputProvider({async execute({method,params:p}){
      const j=Number(p.windowId)-1,item=items[j];
      if(method==='getState') return {...p,snapshotId:'s',truncated:false,appHandle:item.appHandle,
        tree:row(item,written.has(j)?values[j]:''),scene:{status:'ready'}};
      written.add(j);
      return {dispatched:true,effectStatus:'dispatched_unverified'};
    }},{finishProgram(){}},open);
    const result=await parallelInput(items,exec(),deps(tool));
    assert.equal(result.results[0].status,i===0?'verified_value':'inspect_without_replay',JSON.stringify({i,values,result}));
  }
});

test('default non-empty Edit is rejected before dispatch without weakening the other lane',async()=>{
  const x=setup([base(1),base(2)],['draft','']);
  const r=await x.run();
  assert.equal(r.code,'INPUT_NOT_READY');
  assert.deepEqual(x.writes,[]);
  assert.deepEqual(r.unready,[{windowId:'1',code:'TARGET_MISMATCH'}]);
});

test('ambiguous duplicate UIA rows are rejected independently of application names',async()=>{
  const items=[base(1),base(2)];
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=items[i];
    if(method==='getState') return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
      tree:row(item,'')+'\n  '+row(item,'other','focused '),scene:{status:'ready'}};
    return {dispatched:true,effectStatus:'verified_effect'};
  }},{finishProgram(){}},open);
  const r=await parallelInput(items,exec(),deps(tool));
  assert.equal(r.code,'INPUT_NOT_READY');
});

test('non-writable, disabled and other-kind rows are rejected without app-specific rules',async()=>{
  const items=[base(1),base(2)];
  for(const [kind,extra] of [['Document','valueWritable=false '],['Document','disabled '],['Text','valueWritable=true ']]){
    const tool=bindInputProvider({async execute({method,params:p}){
      const i=Number(p.windowId)-1, item=items[i];
      if(method==='getState') return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
        tree:row(item,'',extra,i===0?kind:'Edit')+'\n  '+row(item,'','',i===0?'Text':'Edit'),scene:{status:'ready'}};
      return {dispatched:true,effectStatus:'verified_effect'};
    }},{finishProgram(){}},open);
    const r=await parallelInput(items,exec(),deps(tool));
    assert.equal(r.code,'INPUT_NOT_READY',kind+' '+extra);
  }
});

test('exact label match is required; a different Edit at the same ID is not writable',async()=>{
  const items=[base(1),base(2)];
  const badTool=bindInputProvider({async execute(req){
    const p=req.params;
    if(req.method==='getState'){
      const i=Number(p.windowId)-1, item=items[i];
      return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
        tree:row({...item,name:'not '+item.name},''),scene:{status:'ready'}};
    }
    return {dispatched:true,effectStatus:'verified_effect'};
  }},{finishProgram(){}},open);
  const badResult=await parallelInput(items,exec(),deps(badTool));
  assert.equal(badResult.code,'INPUT_NOT_READY');
});

test('replace option is boolean and the five original fields remain required',async()=>{
  const items=[base(1),base(2)], x=setup(items,['','']);
  for(const bad of [[{...items[0],replace:'true'},items[1]],
    [{...items[0],multiline:true},items[1]],[{...items[0],name:''},items[1]],
    [items[0],{...items[1],text:''}]]) assert.equal((await parallelInput(bad,exec(),deps(bound()))).code,'INVALID_ARGUMENT');
  const empty=[{...base(1),replace:false},base(2)], explicitFalse=setup(empty,['','']);
  assert.equal((await explicitFalse.run()).ok,true,'replace:false has the same non-destructive meaning as omitting it');
});

test('replace:true with text:"" clears non-empty Edit and verifies empty readback',async()=>{
  const clear=i=>({...base(i),text:'',replace:true});
  const items=[clear(1),clear(2)];
  const x=setup(items,['old-alpha','old-beta']);
  const r=await x.run();
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(x.writes.slice().sort((a,b)=>a.i-b.i).map(({i,value})=>[i,value]),[[0,''],[1,'']]);
  assert.deepEqual(x.values,['','']);
  assert.deepEqual(r.results.map(item=>item.status),['verified_value','verified_value']);
});

test('real UIA3 attribute tokens (expanded=false, trailing metadata) match writable Edit/Document while non-mutating roles stay excluded',async()=>{
  // Real-format rows observed from dsh-cua-windows on Edge (omnibox Edit with expanded=false) & Win11 Notepad (Document)
  const items=[
    {...base(1),replace:true,text:'https://example.invalid/'},
    {...base(2),text:'line1\nline2'},
  ];
  let vals=['https://initial.local/',''];
  const writes=[];
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=items[i];
    if(method==='getState'){
      const tree=i===0
        ? `- [${item.elementId}] Edit expanded=false valueWritable=true selectionWritable=true ${JSON.stringify(item.name)} = ${JSON.stringify(vals[0])} helpText="URL" automationId="view_1017" selection=[0,0] patterns=["ExpandCollapse", "ScrollItem", "Value", "Text"]`
        : `- [${item.elementId}] Document focused valueWritable=true selectionWritable=true ${JSON.stringify(item.name)} = ${JSON.stringify(vals[1])} selection=[0,0] patterns=["Value", "Text"]`;
      return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,tree,scene:{status:'ready'}};
    }
    writes.push(i);
    vals[i]=i===1?p.value.replace(/\n/g,'\r'):p.value;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},open);
  const okRes=await parallelInput(items,exec(),deps(tool));
  assert.equal(okRes.ok,true,JSON.stringify(okRes));
  assert.deepEqual(writes.sort(),[0,1]);

  // Probed roles that advertise valueWritable=true without reliable setValue mutation, plus non-quoted/unknown rows
  const rejectedRows=[
    item=>`- [${item.elementId}] Window valueWritable=true ${JSON.stringify(item.name)} = "" patterns=["Invoke", "Value"]`,
    item=>`- [${item.elementId}] CheckBox valueWritable=true ${JSON.stringify(item.name)} = "" patterns=["Toggle", "Value"]`,
    item=>`- [${item.elementId}] Other valueWritable=true ${JSON.stringify(item.name)} = "2026-12-20" patterns=["Value"]`,
    item=>`- [${item.elementId}] DataItem valueWritable=true ${JSON.stringify(item.name)} = "cell" patterns=["Value"]`,
    item=>`- [${item.elementId}] Document valueWritable=unknown selectionWritable=true ${JSON.stringify(item.name)} = "rich" patterns=["Scroll", "Text"]`,
    item=>`- [${item.elementId}] Edit valueWritable=true ${JSON.stringify(item.name)} = unavailable patterns=["Value"]`,
  ];
  for(const badRow of rejectedRows){
    const badItems=[base(1),base(2)];
    const badTool=bindInputProvider({async execute({method,params:p}){
      const i=Number(p.windowId)-1, item=badItems[i];
      if(method==='getState') return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
        tree:i===0?badRow(item):row(item,''),scene:{status:'ready'}};
      return {dispatched:true,effectStatus:'verified_effect'};
    }},{finishProgram(){}},open);
    const badRes=await parallelInput(badItems,exec(),deps(badTool));
    assert.equal(badRes.code,'INPUT_NOT_READY',badRow(badItems[0]));
  }
});

test('explicit clear accepts ARIA label fallback mirror only when pre-write value differed from name',async()=>{
  // Positive: pre-write value was "edge-replaced" (!== name), after setValue("") UIA reports name ("field1")
  const clearItems=[{...base(1),text:'',replace:true},{...base(2),text:'',replace:true}];
  const mirrorSet=new Set();
  const posTool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=clearItems[i];
    if(method==='getState'){
      const val=mirrorSet.has(i)?(i===0?item.name:''):(i===0?'edge-replaced':'old-np');
      return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
        tree:row(item,val),scene:{status:'ready'}};
    }
    mirrorSet.add(i);
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},open);
  const posRes=await parallelInput(clearItems,exec(),deps(posTool));
  assert.equal(posRes.ok,true,JSON.stringify(posRes));
  assert.deepEqual(posRes.results.map(x=>x.status),['verified_value','verified_value']);

  // Negative: pre-write value already equaled name ("field1"); readback still "field1" stays inspect_without_replay
  const preMatchedTool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=clearItems[i];
    if(method==='getState'){
      const val=i===0?item.name:(mirrorSet.has(i+10)?'':'old-np');
      return {...p,snapshotId:'s'+i,truncated:false,appHandle:item.appHandle,
        tree:row(item,val),scene:{status:'ready'}};
    }
    mirrorSet.add(i+10);
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},open);
  const negRes=await parallelInput(clearItems,exec(),deps(preMatchedTool));
  assert.equal(negRes.ok,false,JSON.stringify(negRes));
  assert.equal(negRes.next,'inspect_without_replay');
  assert.deepEqual(negRes.results.map(x=>x.status),['inspect_without_replay','verified_value']);
});
