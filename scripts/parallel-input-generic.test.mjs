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

test('pre-dispatch refusal reports not_dispatched with the native code and never auto-retries',async()=>{
  const items=[{...base(1)},{...base(2)}], writes=[];
  const tool=bindInputProvider({async execute({method,params:p}){
    if(method==='setValue'){
      writes.push(p.windowId);
      const e=new Error('INPUT_GAP_TIMEOUT: The input gap was not confirmed by the deadline. The requested action was not performed.');
      e.code='INPUT_GAP_TIMEOUT'; e.preDispatchRefusal=true;
      throw e;
    }
    const item=items[Number(p.windowId)-1];
    return {...p,snapshotId:'s'+p.windowId,tree:row(item,''),truncated:false};
  }},{finishProgram(){}},open);
  const result=await parallelInput(items,exec(),deps(tool));
  assert.deepEqual(result.results,[{windowId:'1',status:'not_dispatched',code:'INPUT_GAP_TIMEOUT'},{windowId:'2',status:'not_dispatched',code:'INPUT_GAP_TIMEOUT'}]);
  assert.deepEqual(writes.sort(),['1','2'],'one attempt per window only, zero replay');
  // Same application group: later window in the group is never written after the first failure.
  writes.length=0;
  const sameApp=items.map((x,i)=>({...x,appHandle:'sharedApp'}));
  const rSame=await parallelInput(sameApp,exec(),deps(tool));
  assert.deepEqual(writes,['1'],'same-app follower is not dispatched after a failure');
  assert.equal(rSame.results[1].code,'INPUT_GROUP_STOPPED');
});

function rangeFixture(samples){
  const items=samples.map(({text},i)=>({...base(i+1),text,replace:true}));
  const writes=[],reads=items.map(()=>0);
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=items[i];
    if(method==='setValue'){
      writes.push(i);
      return {dispatched:true,effectStatus:'dispatched_unverified'};
    }
    const {initial='3',value,role='Slider',patterns='["RangeValue"]',after=patterns}=samples[i];
    const prepared=reads[i]++===0;
    const tree=row(item,prepared?initial:value,'',role)+' automationId="12" patterns='+(prepared?patterns:after);
    return {...p,tree,snapshotId:'snap'+reads[i],truncated:false};
  }},{finishProgram(){}},open);
  return {run:()=>parallelInput(items,exec(),deps(tool)),writes,reads};
}

test('RangeValue uses exact decimal spelling equivalence and one independent readback',async()=>{
  const f=rangeFixture([{text:'052.00',value:'52'},{text:'-07.1500',value:'-7.15',role:'Spinner'},
    {text:'-0.000',value:'0'},{text:'1',value:'1.000',patterns:'["RangeValue", "ScrollItem"]'}]);
  const result=await f.run();
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(f.reads,[2,2,2,2]);
  assert.deepEqual(f.writes.sort(),[0,1,2,3]);
});
for(const [label,rows] of [
  ['non-range fields',[
    {text:'052.00',value:'52',role:'Edit'},{text:'52.00',value:'52',patterns:'["Value"]'},
    {text:'52.00',value:'52',after:'["Value"]'},{text:'52.00',value:'52',patterns:'["RangeValue", "Value"]'}]],
  ['ambiguous or inexact values',[
    {text:'9007199254740993',value:'9007199254740992'},{text:'52.51',value:'53'},
    {text:'0,50',value:'0.5'},{text:'52.00',initial:'52',value:'52'}]]
])test('RangeValue never confirms '+label+' or retries a write',async()=>{
  const f=rangeFixture(rows), result=await f.run();
  assert.deepEqual(result.results.map(r=>r.status),rows.map(()=>'inspect_without_replay'));
  assert.deepEqual(f.writes.sort(),[0,1,2,3]);
});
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

// Test the existing gain entry with the same synthetic provider, not a parser-only stub.
function multiRowStateFixture(mode) {
  const items=[base(1),base(2)], values=['',''], writes=[], reads=[];
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=items[i], updated=values[i]!== '';
    if(method==='getState'){
      reads.push(i);
      let tree=row(item,values[i]);
      const duplicate='  - ['+item.elementId+'] Text "duplicate without value"';
      const unrelated='  - [42/999] Text "other"';
      if(i===0){
        if(mode==='middle-lf' || mode==='middle-crlf')
          tree+= (mode==='middle-crlf'?'\r\n':'\n')+unrelated;
        if(mode==='duplicate-first' && !updated) tree=duplicate+'\n'+tree;
        if(mode==='duplicate-last' && !updated) tree+=' helpText="hint"\n'+duplicate;
        if(mode==='duplicate-readback' && updated) tree+=' helpText="hint"\n'+duplicate;
      }
      return {...p,appHandle:item.appHandle,truncated:false,tree,scene:{status:'ready'},
        ...(!(i===0&&updated&&mode==='missing-snapshot')&&{snapshotId:'s'+i}),
        ...(i===0&&updated&&mode==='superseded'&&{superseded:true}),
        ...(i===0&&updated&&mode==='diff'&&{diffRequested:true})};
    }
    writes.push(i); values[i]=p.value;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},open);
  return {run:()=>parallelInput(items,exec(),deps(tool)),writes,reads};
}
for(const mode of ['middle-lf','middle-crlf']) test('unique field value ending before a later native row: '+mode,async()=>{
  const f=multiRowStateFixture(mode),r=await f.run();
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(f.writes.sort(),[0,1]); assert.equal(f.reads.length,4,'no added native reads');
});
for(const mode of ['duplicate-first','duplicate-last']) test('same runtime ID remains ambiguous even when the second row has no writable value: '+mode,async()=>{
  const f=multiRowStateFixture(mode),r=await f.run();
  assert.equal(r.code,'INPUT_NOT_READY'); assert.deepEqual(f.writes,[]);
});
for(const mode of ['duplicate-readback','missing-snapshot','superseded','diff']) test('not a unique complete current value observation: '+mode,async()=>{
  const f=multiRowStateFixture(mode),r=await f.run();
  assert.equal(r.ok,false,JSON.stringify(r));
  assert.deepEqual(r.results.map(x=>x.status),['inspect_without_replay','verified_value']);
  assert.deepEqual(f.writes.sort(),[0,1],'readback does not re-dispatch');
});


test('exact candidate scanning accepts whitespace headers but ignores ID-shaped text, near IDs and repeated same-line text',async()=>{
  const items=[base(1),base(2)], values=['',''], reads=[], writes=[];
  items[0].elementId='-42/-1/10';
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1,item=items[i],id=item.elementId;
    if(method==='getState'){
      reads.push(i);
      const fake='- [42/999] Text "not a row - ['+id+']" helpText="['+id+']"';
      const prefix='- ['+id+'/0] Text "longer id"';
      const suffix='- [0'+id+'] Text "other id"';
      // Non-LF whitespace is accepted by the old row-header grammar, but
      // does not split a row on its own. The helpText repeats the real ID.
      const exact='\u00a0\t-\u2000\f'+row(item,values[i]).slice(2)+' helpText="- ['+id+']"';
      const textRow=fake+'\u2028 - ['+id+'] Text "not a new LF row"';
      return {...p,snapshotId:'s'+i,truncated:false,scene:{status:'ready'},
        tree:[fake,prefix,suffix,textRow,exact,'- [42/998] Text "after value"'].join('\r\n')};
    }
    writes.push(i);values[i]=p.value;return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},open);
  const r=await parallelInput(items,exec(),deps(tool));
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(writes.sort(),[0,1]);assert.deepEqual(reads.sort(),[0,0,1,1]);
});

for(const mode of ['embedded-only','spaced-duplicate']) test('candidate scanning does not treat '+mode+' as unique writable field',async()=>{
  const items=[base(1),base(2)], writes=[];
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1,item=items[i],id=item.elementId;
    if(method==='getState'){
      const fake='- [42/999] Text "- ['+id+'] Edit valueWritable=true '+JSON.stringify(item.name)+' = \\"\\""';
      const duplicate='\u3000-\u00a0['+id+'] Text "second occurrence has no value"';
      return {...p,snapshotId:'s'+i,truncated:false,scene:{status:'ready'},tree:i===1?row(item,''):
        mode==='embedded-only'?fake+'\r - ['+id+'] Text "not an LF-split row"':row(item,'')+'\r\n'+duplicate};
    }
    writes.push(i);return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},open);
  const r=await parallelInput(items,exec(),deps(tool));
  assert.equal(r.code,'INPUT_NOT_READY',JSON.stringify(r));assert.deepEqual(writes,[]);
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

for(const effectStatus of ['verified_effect','dispatched_unverified']) test(effectStatus+' cannot confirm a placeholder as typed text or as an empty field',async()=>{
  const items=[{...base(1),text:base(1).name},{...base(2),text:'',replace:true}];
  const writes=[0,0];
  const reads=[0,0];
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=items[i];
    if(method==='getState'){
      reads[i]++;
      const value=writes[i]?item.name:(i===0?'':'draft');
      return {...p,snapshotId:'s'+i,truncated:false,tree:row(item,value)};
    }
    writes[i]++;
    return {dispatched:true,effectStatus};
  }},{finishProgram(){}},open);
  const result=await parallelInput(items,exec(),deps(tool));
  assert.deepEqual(writes,[1,1]);
  assert.equal(reads[0],2,'literal label needs only preparation and one independent read');
  assert.ok(reads[1]>=2,'clear still needs a post-write read');
  assert.equal(result.ok,false);
  assert.equal(result.next,'inspect_without_replay');
  assert.deepEqual(result.results.map(x=>x.status),['inspect_without_replay','inspect_without_replay']);
});

test('explicit clear requires an empty value even when the previous value matched the label',async()=>{
  const clearItems=[{...base(1),text:'',replace:true},{...base(2),text:'',replace:true}];
  const mirrorSet=new Set();
  const posTool=bindInputProvider({async execute({method,params:p}){
    const i=Number(p.windowId)-1, item=clearItems[i];
    if(method==='getState'){
      const val=mirrorSet.has(i)?'':(i===0?item.name:'old-np');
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

test('bounded readback confirms a delayed value without repeating the write',async()=>{
  const items=[{...base(1),replace:true},{...base(2),replace:true}];
  const values=new Map(items.map(item=>[item.elementId,'old']));
  const pending=new Map();
  let writes=0, reads=0;
  const tool=bindInputProvider({async execute({method,params:p}){
    const i=items.findIndex(item=>item.windowId===p.windowId);
    if(method==='getState'){
      if(i<0) throw new Error('unexpected window');
      reads++;
      if(pending.has(i)){
        const remaining=pending.get(i)-1;
        if(remaining<=0){values.set(items[i].elementId,items[i].text);pending.delete(i);}
        else pending.set(i,remaining);
      }
      return {...p,snapshotId:'s'+i,truncated:false,appHandle:items[i].appHandle,
        tree:row(items[i],values.get(items[i].elementId)),scene:{status:'ready'}};
    }
    assert.equal(method,'setValue');
    writes++;
    pending.set(i,2);
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){}};});
  const result=await parallelInput(items,exec(),deps(tool));
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(writes,2,'one setValue per lane, no replay');
  assert.deepEqual(result.results.map(x=>x.status),['verified_value','verified_value']);
  assert.ok(reads>=6,'readback polled until both delayed values appeared');
});

test('readback timeout remains unconfirmed and never rewrites',async()=>{
  const items=[{...base(1),replace:true},{...base(2),replace:true}];
  let writes=0, reads=0;
  const tool=bindInputProvider({async execute({method,params:p}){
    if(method==='getState'){
      reads++;
      const item=items.find(x=>x.windowId===p.windowId);
      return {...p,snapshotId:'s'+item.windowId,truncated:false,appHandle:item.appHandle,
        tree:row(item,'old'),scene:{status:'ready'}};
    }
    assert.equal(method,'setValue');writes++;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){}};});
  const started=Date.now();
  const result=await parallelInput(items,exec(),deps(tool));
  const elapsed=Date.now()-started;
  assert.equal(result.ok,false,JSON.stringify(result));
  assert.equal(result.next,'inspect_without_replay');
  assert.deepEqual(result.results.map(x=>x.status),['inspect_without_replay','inspect_without_replay']);
  assert.equal(writes,2,'timeout does not repeat either write');
  assert.ok(reads>=6,'both lanes performed more than one independent readback');
  assert.ok(elapsed>=250 && elapsed<2500,'readback wait is bounded, got '+elapsed+'ms');
});

test('slow independent readback beyond 400ms still confirms without replay',async()=>{
  const items=[{...base(1),replace:true},{...base(2),replace:true}];
  const values=new Map(items.map(x=>[x.windowId,'']));
  let writes=0, reads=0, written=false;
  const tool=bindInputProvider({async execute({method,params:p}){
    const item=items.find(x=>x.windowId===p.windowId);
    if(method==='getState'){
      reads++;
      if(written) await new Promise(resolve=>setTimeout(resolve,450));
      return {...p,snapshotId:'s'+p.windowId,truncated:false,appHandle:item.appHandle,
        tree:row(item,values.get(p.windowId)),scene:{status:'ready'}};
    }
    assert.equal(method,'setValue');
    writes++;
    values.set(p.windowId,p.value);
    written=true;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){}};});
  const result=await parallelInput(items,exec(),deps(tool));
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(result.results.map(x=>x.status),['verified_value','verified_value']);
  assert.equal(writes,2,'slow readback never repeats setValue');
  assert.equal(reads,4,'two preparation reads and one independent readback per lane');
});

test('serialized helper reads size the readback budget for all four lanes',{timeout:5000},async()=>{
  const items=Array.from({length:4},(_,i)=>({...base(i+1),replace:true}));
  const values=new Map(items.map(item=>[item.elementId,'']));
  let writes=0, reads=0, tail=Promise.resolve();
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const tool=bindInputProvider({async execute({method,params:p}){
    const item=items.find(x=>x.windowId===p.windowId);
    if(method==='setValue'){
      writes++;
      values.set(item.elementId,p.value);
      return {dispatched:true,effectStatus:'dispatched_unverified'};
    }
    reads++;
    const result=tail.then(async()=>{
      await sleep(300);
      return {...p,snapshotId:'s'+p.windowId,truncated:false,appHandle:item.appHandle,
        tree:row(item,values.get(item.elementId)),scene:{status:'ready'}};
    });
    tail=result.then(()=>{},()=>{});
    return result;
  }},{finishProgram(){}},async(_exec,target,gate)=>{
    await gate(()=>{});return {application:target.appHandle,close(){}};
  });
  const started=Date.now();
  const result=await parallelInput(items,exec(),deps(tool));
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(result.results.map(x=>x.status),['verified_value','verified_value','verified_value','verified_value']);
  assert.equal(writes,4,'serialized reads never replay a write');
  assert.equal(reads,8,'four preparation reads and four independent readbacks');
  assert.ok(Date.now()-started>=2100,'the fourth queued read completed beyond the old fixed budget');
});

test('replace:true already matching text stays unconfirmed without observable change',async()=>{
  const items=[{...base(1),replace:true},{...base(2),replace:true}];
  let writes=0, reads=0;
  const tool=bindInputProvider({async execute({method,params:p}){
    const item=items.find(x=>x.windowId===p.windowId);
    if(method==='getState'){
      reads++;
      return {...p,snapshotId:'s'+p.windowId,truncated:false,appHandle:item.appHandle,
        tree:row(item,item.text),scene:{status:'ready'}};
    }
    assert.equal(method,'setValue');writes++;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){}};});
  const result=await parallelInput(items,exec(),deps(tool));
  assert.equal(result.ok,false);
  assert.deepEqual(result.results.map(x=>x.status),['inspect_without_replay','inspect_without_replay']);
  assert.equal(writes,2);
  assert.equal(reads,2,'already-matching text has no observable change to confirm, so no polling');
});

test('transient truncated readback tree is polled again and can confirm',async()=>{
  const items=[base(1),base(2)];
  const values=new Map(items.map(item=>[item.windowId,'']));
  const truncatedOnce=new Set();
  let writes=0, reads=0;
  const tool=bindInputProvider({async execute({method,params:p}){
    const item=items.find(x=>x.windowId===p.windowId);
    if(method==='getState'){
      reads++;
      if(writes===2 && !truncatedOnce.has(p.windowId)){
        truncatedOnce.add(p.windowId);
        return {...p,snapshotId:'t'+p.windowId,truncated:true,hasUnreadableElements:true,
          appHandle:item.appHandle,tree:'',scene:{status:'ready'}};
      }
      return {...p,snapshotId:'s'+p.windowId,truncated:false,appHandle:item.appHandle,
        tree:row(item,values.get(p.windowId)),scene:{status:'ready'}};
    }
    assert.equal(method,'setValue');writes++;values.set(p.windowId,p.value);
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){}};});
  const result=await parallelInput(items,exec(),deps(tool));
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(result.results.map(x=>x.status),['verified_value','verified_value']);
  assert.equal(writes,2);assert.ok(reads>=6);
});

test('a hung verification read is aborted at the readback budget without replay',{timeout:3000},async()=>{
  const items=[base(1),base(2)];
  let writes=0, reads=0;
  const tool=bindInputProvider({async execute({method,params:p},exec){
    const item=items.find(x=>x.windowId===p.windowId);
    if(method==='getState'){
      reads++;
      if(writes===2) return await new Promise((_resolve,reject)=>{
        const stop=()=>reject(exec.signal.reason??new Error('aborted'));
        if(exec.signal.aborted) return stop();
        exec.signal.addEventListener('abort',stop,{once:true});
      });
      return {...p,snapshotId:'s'+p.windowId,truncated:false,appHandle:item.appHandle,
        tree:row(item,''),scene:{status:'ready'}};
    }
    assert.equal(method,'setValue');writes++;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){}};});
  const started=Date.now();
  const result=await parallelInput(items,exec(),deps(tool));
  const elapsed=Date.now()-started;
  assert.equal(result.ok,false);assert.equal(writes,2,'no write replay');
  assert.deepEqual(result.results.map(x=>x.status),['inspect_without_replay','inspect_without_replay']);
  assert.ok(reads>=4);assert.ok(elapsed>=300 && elapsed<1200,'hung read is bounded, got '+elapsed+'ms');
});

test('aborting an unconfirmed readback stops polling and closes both lanes without replay',async()=>{
  const items=[{...base(1),replace:true},{...base(2),replace:true}];
  const controller=new AbortController();
  let writes=0, reads=0, closed=0;
  const tool=bindInputProvider({async execute({method,params:p}){
    if(method==='getState'){
      reads++;
      const item=items.find(x=>x.windowId===p.windowId);
      if(writes===2 && reads>=4) controller.abort();
      return {...p,snapshotId:'s'+p.windowId,truncated:false,appHandle:item.appHandle,
        tree:row(item,'old'),scene:{status:'ready'}};
    }
    assert.equal(method,'setValue');writes++;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){closed++;}};});
  const started=Date.now();
  const result=await parallelInput(items,exec(),{store:{multiPointer:true,parallelWindows:true},
    pointers:{inputSignal:controller.signal},resolve:()=>tool});
  assert.ok(Date.now()-started<250,'abort interrupts the readback wait');
  assert.equal(result.ok,false);assert.equal(writes,2,'abort does not replay writes');
  assert.deepEqual(result.results.map(x=>x.status),['inspect_without_replay','inspect_without_replay']);
  assert.deepEqual(result.results.map(x=>x.code),['CANCELLED','CANCELLED']);
  assert.equal(closed,2);assert.ok(reads>=4);
});

test('switching readOnly during unconfirmed readback stops confirmation without replay',async()=>{
  const items=[{...base(1),replace:true},{...base(2),replace:true}];
  const store={multiPointer:true,parallelWindows:true};
  const controller=new AbortController();
  let writes=0, reads=0, closed=0;
  const tool=bindInputProvider({async execute({method,params:p}){
    if(method==='getState'){
      reads++;
      const item=items.find(x=>x.windowId===p.windowId);
      if(writes===2){store.readOnly=true;controller.abort();}
      return {...p,snapshotId:'s'+p.windowId,truncated:false,appHandle:item.appHandle,
        tree:row(item,'old'),scene:{status:'ready'}};
    }
    assert.equal(method,'setValue');writes++;
    return {dispatched:true,effectStatus:'dispatched_unverified'};
  }},{finishProgram(){}},async(_exec,target,gate)=>{await gate(()=>{});return {application:target.appHandle,close(){closed++;}};});
  const result=await parallelInput(items,exec(),{store,pointers:{inputSignal:controller.signal},resolve:()=>tool});
  assert.equal(store.readOnly,true);
  assert.equal(result.ok,false);assert.equal(writes,2,'readOnly switch does not replay writes');
  assert.deepEqual(result.results.map(x=>x.status),['inspect_without_replay','inspect_without_replay']);
  assert.deepEqual(result.results.map(x=>x.code),['CANCELLED','CANCELLED']);
  assert.equal(closed,2);assert.ok(reads>=3,'at least one verification read started before readOnly stopped the group');
});
