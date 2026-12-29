#!/usr/bin/env node
// Acceptance against an installed supported Windows DSH within engines.dsh, not a schema imitation.
// node scripts/pointer-schema-rc4.test.mjs <path-to-resources/app.asar>
// Or set DSH_UIA_QA_ASAR. No profile, desktop window, native input or model is used.
import { findHost, checkHostVersion } from './qa-host.mjs';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const expected = [
  'computer_annotate', 'computer_find', 'computer_mouse', 'computer_note', 'computer_parse',
  'computer_popup', 'computer_recipe', 'computer_screen', 'computer_wait',
];

function hostPackage(archive, name) {
  return path.join(path.resolve(archive), 'dsh', 'node_modules', '@deepseek-ai', name);
}

// The plugin normally imports this bare peer from the host. Redirect only the exact
// package, never its exports or code. Electron's ASAR loader resolves its transitive peers.
export function installInstalledToolsResolver(archive) {
  assert.ok(process.versions.electron, 'Use the installed Electron with ELECTRON_RUN_AS_NODE=1');
  const peers = new Map(['dsh-tools','dsh-tool-registry-ptc'].map(name => {
    const dir=hostPackage(archive,name);
    const manifest=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
    checkHostVersion(manifest.version);
    return ['@deepseek-ai/'+name,pathToFileURL(path.join(dir,manifest.main)).href];
  }));
  return registerHooks({ resolve(specifier, context, next) {
    return peers.has(specifier) ? { url:peers.get(specifier), shortCircuit:true } : next(specifier,context);
  }});
}

export function runInstalledSchemaRegression(archive = findHost()) {
  const asar = fs.realpathSync(archive);
  const exe = path.resolve(asar, '..', '..', 'DeepSeek Harness.exe');
  const dir = path.dirname(asar);
  assert.equal(path.basename(asar), 'app.asar');
  assert.equal(path.basename(dir), 'resources');
  return execFileSync(exe, [SELF, '--electron-worker', asar], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  }).trim();
}

async function check(archive) {
  const resolver = installInstalledToolsResolver(archive);
  const loadHost = (name) => import(pathToFileURL(path.join(hostPackage(archive, name), 'lib', 'index.js')).href);
  const { Context } = await loadHost('cordis');
  const { ToolsService, defineTool, ToolArgsError } = await import('@deepseek-ai/dsh-tools');
  const native = await loadHost('dsh-tool-registry-native');
  const { registerYupingTools } = await import('../src/yuping-tools.js');
  const { Store } = await import('../src/state.js');
  const { PointerHub } = await import('../src/pointers/hub.js');

  // Negative controls fail on each formerly-used DSL feature independently.
  const step = { type: 'object', properties: { action: { type: 'string', required: true } }, additionalProperties: false };
  const array = { type: 'array', items: step };
  const compile = (actions) => defineTool({ name: 'schema_probe', description: 'schema negative control',
    parameters: { actions }, output: { schema: { type: 'string' }, render: () => [] }, execute: () => '' });
  for (const [key, value] of [['minItems', 2], ['maxItems', 4]]) {
    assert.throws(() => compile({ ...array, [key]: value }), (e) => e.message.includes('actions.' + key + ' is not supported'));
  }
  assert.throws(() => compile({ ...array, items: { ...step, required: ['action'] } }), /items\.required is not supported/);
  const { additionalProperties: _omitted, ...unboundedStep } = step;
  assert.throws(() => compile({ ...array, items: unboundedStep }), /additionalProperties must be explicitly/);

  // Only the prompt sink and unused extension services are fixtures. Both registries,
  // defineTool, the execution validator, Store and PointerHub below are production code.
  const ctx = new Context();
  ctx.provide('systemPrompt');
  let gainSection;
  const windowFixture = {id:'1'.repeat(64),name:'Synthetic App',executablePath:'D:\\qa-temp\\Synthetic.exe'};
  const grantSignal = new AbortController().signal, windowBinding = Symbol('exact-window-fixture');
  const embeddedAccess = {
    authorizeWindowRead: async () => windowFixture,
    authorizeObservationBinding: async () => ({identity:windowFixture,binding:windowBinding,signal:grantSignal,current:()=>true}),
  };
  const officialAccess = { applications: async()=>[] };
  const mountAccess = async (service) => {
    const fiber = ctx.plugin(scope => { scope.provide('cuaAccess',service); });
    await fiber;
    return fiber;
  };
  let accessFiber = await mountAccess(embeddedAccess);
  ctx.set('systemPrompt', { tools: () => () => {}, section: (s) => { gainSection=s; return () => {}; } });
  const toolsFiber = ctx.plugin(ToolsService);
  const nativeFiber = ctx.plugin(native);
  await Promise.all([toolsFiber, nativeFiber]);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-uia-schema-'));
  let off, hub, vision, agentScope, ptcScope, fakeScope, dropRoot;
  try {
    const store = new Store();
    assert.equal(store.multiPointer, false);
    hub = new PointerHub(ctx, { store });
    const visibilityMarker = 'SYNTHETIC-PRIVATE-GAIN-RESULT';
    const {VisionDaemon}=await import('../src/vision-daemon.js');
    vision=new VisionDaemon({ocrConcurrency:1});
    let delayRead=false, simulatedNativeSends=0;
    const queuedRead=Promise.withResolvers(), releaseRead=Promise.withResolvers();
    vision.wgc = { stop(){}, async call(_payload,_ms,{beforeSend}={}) {
      if (delayRead) { queuedRead.resolve(); await releaseRead.promise; }
      beforeSend?.(); // actual LineDaemon does this immediately before writeLine()
      simulatedNativeSends++;
      return {ok:true,width:100,height:80,method:'wgc',pngBase64:'fixture-only'};
    }};
    vision.ocrWindowFrame=async () => ({ok:true,lines:[{x:2,y:2,w:12,h:8,cx:8,cy:6,text:visibilityMarker}]});
    vision.ocrBase64=vision.ocrWindowFrame;
    vision.releaseFreshWindow=async()=>{};
    let catalogNow=0;
    const {publishScopedTools}=await import('../src/toolkit/tool-visibility.js');
    off = registerYupingTools(ctx, { dataDir, store, pointers: hub,vision,
      notes: {listAll:()=>[{app:visibilityMarker,notes:['fixture only']}]}, recipes: {} },
      (c,defs,config)=>publishScopedTools(c,defs,{...config,now:()=>catalogNow}));
    const entryName = 'computer_use_capability';
    const sid = {id:'native-turn-1'};
    const agent = {id:'rc4-schema-fixture',session:sid}, second={id:agent.id,session:{id:'other-session'}};
    const exec = {agent}, names = (who) => ctx.tools.getAll(who).map(t=>t.name).sort();
    const open = (group, mode) => ctx.tools.get(entryName,agent).execute(mode === undefined ? {group} : {group,mode},exec);
    assert.deepEqual(names(),[entryName]);
    assert.deepEqual(names(agent),[entryName]);
    await open('base');
    assert.deepEqual(names(agent), ['computer_find',entryName,'computer_wait'].sort());
    assert.deepEqual(names(second),[entryName]);
    assert.match(await open('pointer'),/CAPABILITY_DISABLED/);
    assert.match(await open('vision'),/CAPABILITY_NEXT_STEP.*inside this running program.*next model step/);
    await open('chat');
    await open('expert');
    assert.deepEqual(names(agent), [...expected.filter(n=>n!=='computer_mouse'),entryName].sort());
    store.setMultiPointer(true);
    store.setParallelWindows(true);
    assert.match(gainSection.text({scope:second}),/group:"pointer"/);
    assert.deepEqual(names(second),[entryName]);
    assert.doesNotMatch(gainSection.text({scope:second}),/parallelInput/);
    store.setParallelWindows(false);
    assert.equal(ctx.tools.get('computer_mouse',agent),undefined);
    await open('pointer');
    assert.deepEqual(names(agent),[...expected,entryName].sort());
    const skill = fs.readFileSync(new URL('../kernel/cua/assets/computer-use.md',import.meta.url),'utf8');
    // Compare the documented group table with the installed registry, one group at a time.
    const groupTable = skill.split('| Group | Tools |')[1].split(/\r?\n\r?\n/)[0];
    const table = new Map([...groupTable.matchAll(/^\| `(\w+)` \| ([^|]+) \|\r?$/gm)]
      .map(m=>[m[1],m[2].match(/computer_\w+/g) ?? []]));
    const portalSchema = ctx.tools.get(entryName,agent).parameters.properties;
    assert.deepEqual([...table.keys()].sort(),[...portalSchema.group.enum].sort(),'skill lists stale or missing groups');
    const reader = {id:'skill-reader',session:{id:'skill-reader'}};
    for (const group of portalSchema.group.enum) {
      assert(table.has(group),'skill missing group '+group);
      if (group==='expert'||group==='chat') continue;
      await ctx.tools.get(entryName,reader).execute({group,mode:'replace'},{agent:reader});
      assert.deepEqual(names(reader),[entryName,...table.get(group)].sort(),'incorrect skill group '+group);
    }
    await ctx.tools.get(entryName,reader).execute({group:'chat'},{agent:reader});
    assert.deepEqual(names(reader),[entryName]);
    const documented = new Set(skill.match(/[a-zA-Z_]\w*/g));
    assert.deepEqual([...documented].filter(n=>/^computer_[a-z]/.test(n)).sort(),names(agent),'skill tool inventory');
    for (const name of names(agent)) {
      const properties = ctx.tools.get(name, agent).parameters.properties;
      for (const field of Object.keys(properties))
        assert(documented.has(field),name+' lacks skill guidance on '+field);
      for (const action of properties.action?.enum ?? [])
        assert(documented.has(action),name+' lacks action '+action);
    }
    const tool = ctx.tools.get('computer_mouse',agent);
    assert.deepEqual(tool.parameters.properties.inputs.items.required,['appHandle','windowId','elementId','name','text']);
    assert.equal(tool.parameters.properties.inputs.items.additionalProperties,false);
    const items = tool.parameters.properties.actions.items;
    assert.deepEqual(items.required, ['action', 'pointerId']);
    assert.equal(items.additionalProperties, false);
    // Same existing registration; valid screen coordinates reach the original missing-pointer
    // check, malformed nested values are rejected by the actual installed host argument parser.
    const sp={action:'click',pointerId:'fixture-pointer',appHandle:'a',windowId:'31',
      screenPoint:{x:-1,y:50,windowBounds:{x:-20,y:0,width:100,height:100}}};
    const spR=JSON.parse(await tool.execute(sp,exec));
    assert.equal(spR.dispatched,false);
    assert.equal(spR.effectStatus,'not_dispatched');
    assert.equal(spR.code,'POINTER_NOT_FOUND');
    await assert.rejects(tool.execute({...sp,screenPoint:{...sp.screenPoint,x:'bad'}},exec),
      e=>e instanceof ToolArgsError && e.message.includes('screenPoint.x'));
    const hover = { ...sp, action: 'move', hoverMs: 400 };
    assert.equal(JSON.parse(await tool.execute(hover, exec)).code, 'POINTER_NOT_FOUND');
    await assert.rejects(tool.execute({ ...hover, hoverMs: 1.5 }, exec),
      error => error instanceof ToolArgsError && error.message.includes('hoverMs'));
    const base = { action: 'move', pointerId: 'fixture-pointer', x: 1, y: 2 };
    const invoke = (actions) => tool.execute({ action: 'parallel', actions }, exec);
    const { pointerId: _id, ...noId } = base;
    const { action: _act, ...noAct } = base;
    for (const [bad, field] of [[noId, 'pointerId'], [noAct, 'action'], [{ ...base, action: 'close' }, 'action'],
      [{ ...base, x: '1' }, 'x'], [{ ...base, undeclared: true }, 'undeclared']]) {
      await assert.rejects(invoke([base, bad]), (e) => e instanceof ToolArgsError && e.message.includes('actions[1].' + field));
    }

    assert.match(await invoke([base, base]), /^\[PARALLEL_WINDOWS_DISABLED\]/);
    store.setParallelWindows(true);
    store.setScenarioBatches(false);
    for (const count of [0, 1, 5]) assert.match(await invoke(Array(count).fill(base)), /^\[INVALID_ARGUMENT\]/);
    for (const count of [2, 4]) assert.match(await invoke(Array(count).fill(base)), /^\[POINTER_NOT_FOUND\]/);
    // Even objects retained by an in-flight ToolStep must not regain access on a later enable.
    store.setMultiPointer(false);
    assert.equal(ctx.tools.get('computer_mouse',agent),undefined);
    assert.match(await invoke([base,base]),/MULTI_POINTER_DISABLED/);
    store.setMultiPointer(true); await open('pointer');
    assert.match(await invoke([base,base]),/CAPABILITY_INACTIVE/);
    const replacement = ctx.tools.get('computer_mouse',agent);
    assert.notEqual(replacement,tool);
    assert.match(await replacement.execute({action:'list'},{agent:second}),/CAPABILITY_INACTIVE/);
    const {createScope} = await loadHost('dsh-scope');
    agentScope = createScope(ctx,agent);
    let releaseDeny;
    const mask = agentScope.ctx.inject(['tools'], c => { releaseDeny=c.tools.restrict({deny:['computer_find','computer_mouse']}); });
    await mask;
    assert.equal(ctx.tools.get('computer_find',agent),undefined,'specialized activation respects a real native preset mask');
    assert.match(await replacement.execute({action:'list'},exec),/CAPABILITY_INACTIVE/,'an old binding must respect a newly applied host restriction');
    releaseDeny(); await mask.dispose();
    await assert.rejects(open('base','unrecognized'), ToolArgsError);
    assert.match(await open('expert','release'), /CAPABILITY_INVALID_MODE/);
    assert.match(await open('chat','replace'), /CAPABILITY_INVALID_MODE/);
    const liveTrack = Promise.withResolvers();
    let requests = 0;
    hub.perform = async () => { requests++; return liveTrack.promise; };
    const running = replacement.execute({action:'list'},exec);
    assert.equal(requests,1);
    assert.match(await open('vision','replace'),/CAPABILITY_BUSY/);
    assert.match(await open('pointer','release'),/CAPABILITY_BUSY/);
    assert.match(await open('chat'),/CAPABILITY_BUSY/);
    const oldBase = ctx.tools.get('computer_find',agent);
    await open('memory','release'); // unaffected by the pointer call
    assert.equal(ctx.tools.get('computer_find',agent),oldBase);
    assert.equal(ctx.tools.get('computer_note',agent),undefined);
    assert.equal(ctx.tools.get('computer_mouse',agent),replacement);
    assert.deepEqual(names(second),[entryName],'activation does not reach a different same-name Agent');
    liveTrack.resolve({ok:true,pointers:[]}); await running;
    await open('pointer','release');
    assert.equal(ctx.tools.get('computer_find',agent),oldBase);
    assert.equal(ctx.tools.get('computer_mouse',agent),undefined);
    await open('pointer'); // add remains the default and restores base without replaying anything
    const resumed = ctx.tools.get('computer_mouse',agent);
    assert.notEqual(resumed,replacement);
    assert.match(await replacement.execute({action:'list'},exec),/CAPABILITY_INACTIVE/);
    assert.equal(requests,1,'no replay or auto-dispatch');
    await open('vision','replace');
    assert.deepEqual(names(agent),[entryName,'computer_annotate','computer_parse'].sort());
    assert.match(await resumed.execute({action:'list'},exec),/CAPABILITY_INACTIVE/);
    const nativeOld=ctx.tools.get('computer_parse',agent), nativeEntry=ctx.tools.get(entryName,agent);
    const heldByTurn=names(agent);
    ctx.emit('session/event',sid,{type:'turn/end'});
    assert.deepEqual(names(agent),heldByTurn,'the short catalogue remains without execution authority');
    assert.match(await nativeOld.execute({},exec),/CAPABILITY_INACTIVE/);
    ctx.emit('session/event',sid,{type:'turn/start'});
    assert.deepEqual(names(agent),heldByTurn,'fresh native turn skips a redundant activation');
    assert.notEqual(ctx.tools.get('computer_parse',agent),nativeOld);
    assert.match(await nativeEntry.execute({group:'pointer'},exec),/CAPABILITY_INACTIVE/);
    assert.match(await replacement.execute({action:'list'},exec),/CAPABILITY_INACTIVE/);
    // Real PTC composition and SDK renderer. A pinned step retains its schema snapshot but not
    // dispatch authority after a chat reset. No native process or JS program execution required.
    const {PtcToolRegistry,renderToolsSdk} = await loadHost('dsh-tool-registry-ptc');
    const {projectToolSchema} = await import('@deepseek-ai/dsh-tools');
    // A real dedicated entry, host pipeline and ToolSteps; only the program evaluator,
    // native capture and OCR are fixtures. No direct execution of catalogue definitions.
    {
      const {includeProgramReads}=await import('../src/host/program-reads.js');
      const {ToolStep}=await import(pathToFileURL(path.join(hostPackage(archive,'dsh-tools'),'lib/pipeline.js')).href);
      const owner=createScope(ctx,reader);
      reader.ctx=owner.ctx;
      const dispatched=[];
      reader.session.append=(type,event)=>{if(type==='tool/ptc-dispatch-start') dispatched.push(event.name);};
      ctx.provide('workingDirectory',{ensure:async()=>dataDir});
      let runs=0;
      const runtime={language:'typescript',programFormat:'function-body',retainsState:false,
        release:async()=>{},resolve:spec=>({...spec,timeoutMs:60000}),
        async run({bindings,program}){
          runs++;
          const logs=[];
          const tools=bindings.find(b=>b.global==='tools').functions;
          await runInNewContext('(async()=>{'+program+'})()',{
            tools,inspect:text=>logs.push({type:'text',text:String(text)}),
          },{timeout:1000});
          return {output:logs};
        }};
      const registry=new PtcToolRegistry(ctx,{name:'cua_run_code',runtime,config:{}});
      const str={type:'string',required:true};
      registry.register(defineTool({name:'cua',description:'Fixture window observation',
        parameters:{method:str,params:{type:'object',required:true,additionalProperties:false,
          properties:{appHandle:str,windowId:str}}},
        output:{schema:{type:'string'},render:()=>[]},
        execute({method,params}){
          assert.equal(method,'getState');
          assert.deepEqual(params,{appHandle:'fixture',windowId:'10'});
          return 'fixture window';
        }}));
      const captureFresh=vision.captureWindowFresh;
      let sequence=0;
      vision.captureWindowFresh=async(hwnd,{lease,beforeSend})=>{
        beforeSend();
        return {ok:true,fresh:true,hwnd,leaseId:lease.id,sessionGeneration:'a'.repeat(32),
          sequence:++sequence,hash:'1'.repeat(16),hashScheme:'wgc-bgra-mix64-v1',
          method:'wgc',width:100,height:80,imageWidth:100,imageHeight:80,pngBase64:'fixture-only'};
      };
      const remove=includeProgramReads(registry,ctx.tools);
      const mount=owner.ctx.inject(['tools'],c=>c.tools.include(registry));
      await mount;
      const select=group=>ctx.tools.get(entryName,reader).execute({group},{agent:reader});
      const capture=()=>ToolStep.capture(ctx.tools,reader);
      const list=step=>registry.bindings(reader,step).map(t=>t.name).filter(n=>n!=='cua').sort();
      try {
        const empty=capture();
        assert.deepEqual(list(empty),[]);
        await select('expert');
        const ready=capture();
        assert.deepEqual(list(ready),['computer_find','computer_parse','computer_wait']);
        assert.equal(registry.binding('computer_find',reader,ready),ctx.tools.get('computer_find',reader));
        assert.equal(registry.binding('computer_find',reader,empty),undefined);
        assert.deepEqual(registry.bindings(agent).map(t=>t.name),['cua'],'no dedicated entry for sibling agent');
        const code=`const target={appHandle:"fixture",windowId:"10"};
          if(await tools.cua({method:"getState",params:target})!=="fixture window") throw Error("wrong target");
          inspect(await tools.computer_find({...target,query:"SYNTHETIC",fresh:true}));
          inspect(await tools.computer_wait({...target,until:"text",text:"SYNTHETIC",timeoutMs:1500}));
          const p=await tools.computer_parse({...target,query:"SYNTHETIC",maxLines:5});
          inspect(p.split("\\n").find(l=>l.includes("#1")));`;
        const result=await registry.entry.execute({code,description:'two reads'},{
          agent:reader,toolStep:ready,callId:'dedicated',rootCallId:'dedicated',token:Symbol(),
          signal:new AbortController().signal,
        });
        assert.equal(runs,1);
        assert.deepEqual(dispatched,['cua','computer_find','computer_wait','computer_parse']);
        assert.equal(result.logs.length,3);
        assert.match(result.logs[2],/SYNTHETIC/);
        assert.match(result.logs[0],new RegExp(visibilityMarker));
        assert.match(result.logs[1],/新帧已识别到文字 "SYNTHETIC"/);
        // Same program can chain computer_parse -> observation paging (pure text, same grant/agent).
        const historyResult=await registry.entry.execute({
          code:`const a=await tools.computer_parse({appHandle:"fixture",windowId:"10"});
            const ref=a.match(/obs_[a-f0-9-]+/)?.[0]; if(!ref) throw Error('missing observation ref: '+a);
            inspect(await tools.computer_parse({appHandle:"fixture",windowId:"10",observation:ref}));`,
          description:'parse and page within one program',
        },{
          agent:reader,toolStep:ready,callId:'dedicated-history',rootCallId:'dedicated-history',token:Symbol(),
          signal:new AbortController().signal,
        });
        assert.match(historyResult.logs[0],new RegExp(visibilityMarker));
        const pinned=registry.binding('computer_wait',reader,ready);
        const partial={agent:reader,declarations:[registry.entry]};
        assert.match(await pinned.execute({until:'text',text:'x',appHandle:'fixture',windowId:'10'},
          {agent:reader,toolStep:partial}),/CAPABILITY_INACTIVE/,'missing outer declaration cannot use a nested binding');
        const mask=owner.ctx.inject(['tools'],c=>c.tools.restrict({deny:['computer_find']}));
        await mask;
        assert.deepEqual(list(capture()),['computer_parse','computer_wait'].sort());
        assert.equal(registry.binding('computer_find',reader,ready),undefined);
        await mask.dispose();
        await select('chat');
        assert.equal(registry.binding('computer_wait',reader,ready),undefined);
        await select('base');
        assert.equal(registry.binding('computer_find',reader,ready),undefined,'reopening cannot revive a pinned read');
        assert.deepEqual(list(capture()),['computer_find','computer_wait']);
        await ctx.tools.get(entryName,reader).execute({group:'vision',mode:'add'},{agent:reader});
        assert.deepEqual(list(capture()),['computer_find','computer_parse','computer_wait']);
        assert.equal(registry.binding('computer_parse',reader,ready),undefined,'pinned step cannot gain computer_parse later');
        remove();
        assert.deepEqual(list(capture()),[]);
      } finally { vision.captureWindowFresh=captureFresh; await mount.dispose(); await owner.dispose(); }
    }
    ptcScope=createScope(ctx,second);
    let ptc;
    const ptcFiber=ptcScope.ctx.inject(['tools'], c=>{
      ptc=new PtcToolRegistry(c,{name:'run_code'});
      dropRoot=c.tools.setRoot(ptc);
    }); await ptcFiber;
    assert.deepEqual(names(second),['run_code']);
    const programExec={agent:second};
    const step0={agent:second}, step1={agent:second};
    const sdk=step=>renderToolsSdk(ptc.bindings(second,step).map(d=>({...projectToolSchema(d,false),output:d.output.schema})));
    const zero=sdk(step0); assert.match(zero,/computer_use_capability/);assert.doesNotMatch(zero,/computer_parse/);
    let portal=ptc.bindings(second,step0).find(t=>t.name===entryName);
    store.setParallelWindows(true);
    assert.match(gainSection.text({scope:second,toolStep:step0}),/group:"pointer"/);
    assert.doesNotMatch(zero,/parallelInput|computer_mouse/);
    const earlyTurns=[];
    hub.preparePointerTurn=sid=>earlyTurns.push(sid);
    await portal.execute({group:'pointer',mode:'replace'},programExec);
    assert.deepEqual(earlyTurns,[second.session.id]);
    delete hub.preparePointerTurn;
    const mouseStep={agent:second};
    assert.match(sdk(mouseStep),/parallelInput/);
    assert.doesNotMatch(sdk(mouseStep),/computer_parse|computer_find/);
    assert.match(gainSection.text({scope:second,toolStep:mouseStep}),/parallelInput/);
    {
      // Exercise live CUA lookup from the real PTC ToolStep, with no native operation.
      const {bindInputProvider}=await import('../src/parallel-input.js');
      const inputs=[1,2].map(n=>({appHandle:'app-'+n,windowId:String(n),elementId:'42/'+n,name:'field',text:'fixture'}));
      const gates=new WeakMap(), writes=[];
      const cua=bindInputProvider(defineTool({name:'cua',description:'Synthetic authorized CUA sibling',
        parameters:{},output:{schema:{type:'string'}},async execute({method,params},execution){
          const row=inputs.find(x=>x.windowId===params.windowId);
          if(method==='getState') return {...params,snapshotId:'fixture-'+row.windowId,truncated:false,
            tree:`- [${row.elementId}] Edit valueWritable=true "field" = ""`,scene:{status:'ready',writable:true}};
          assert.equal(method,'setValue');
          await gates.get(execution.parent)(()=>{});
          writes.push(row.windowId);
          return {dispatched:true,effectStatus:'verified_effect'};
        }}),{finishProgram(){}},async(execution,target,gate)=>{
          gates.set(execution.parent,gate);return {application:target.appHandle,close(){gates.delete(execution.parent);}};
        });
      const unbind=ctx.tools.register(cua);
      try {
        const step={agent:second,declarations:[ptc.entry]};
        const example = [...skill.matchAll(/\x60{3}js\r?\n([\s\S]*?)\r?\n\x60{3}/g)]
          .find(m=>m[1].includes('tools.computer_mouse('))?.[1];
        assert(example,'missing parallelInput example');
        const fields=inputs.map(({appHandle,windowId,...rest})=>({win:{target:{appHandle,windowId}},...rest}));
        let request;
        await runInNewContext('(async()=>{\n'+example+'\n})()',{
          fields,inspect:()=>{},tools:{computer_mouse:args=>{
            assert.equal(request,undefined,'example must submit just once');
            request=structuredClone(args);
          }}
        },{timeout:1000});
        assert.deepEqual(request,{action:'parallelInput',inputs});
        const prepared=await ptc.pipeline.prepare({agent:second,name:'computer_mouse',callId:'parallel-sibling',
          arguments:request,signal:new AbortController().signal,toolStep:step});
        assert.equal(prepared.kind,'dispatch');
        const dispatched=await ptc.pipeline.dispatch(prepared.exec);
        const result=await ptc.pipeline.complete(prepared.exec,dispatched);
        assert.equal(result.isError,false,JSON.stringify(result));
        assert.equal(JSON.parse(result.value).ok,true,JSON.stringify(result));
        assert.deepEqual(writes.sort(),['1','2']);
      } finally { unbind(); }
    }
    await portal.execute({group:'pointer',mode:'release'},programExec);
    assert.doesNotMatch(sdk({agent:second}),/parallelInput|computer_mouse/);
    await portal.execute({group:'vision'},programExec);
    assert.equal(sdk(step0),zero);
    assert.match(sdk(step1),/computer_parse/);
    const retainedParse=ptc.bindings(second,step1).find(t=>t.name==='computer_parse');
    await portal.execute({group:'vision',mode:'release'},programExec);
    assert.doesNotMatch(sdk({agent:second}),/computer_parse/);
    assert.match(sdk({agent:second}),/computer_find/,'PTC release retains an unaffected group');
    await portal.execute({group:'vision',mode:'replace'},programExec);
    assert.match(sdk({agent:second}),/computer_parse/);
    assert.doesNotMatch(sdk({agent:second}),/computer_find/);
    assert.match(await retainedParse.execute({},programExec),/CAPABILITY_INACTIVE/);
    const oldStep={agent:second};
    const activeSdk=sdk(oldStep);
    const oldTurnParse=ptc.binding('computer_parse',second,oldStep), oldTurnEntry=ptc.binding(entryName,second,oldStep);
    ctx.emit('session/event',second.session,{type:'turn/end'});
    ctx.emit('session/event',second.session,{type:'turn/start'});
    assert.equal(sdk({agent:second}),activeSdk,'PTC rendered catalogue is byte-stable across warm turns');
    assert.equal(ptc.binding('computer_parse',second,oldStep),undefined);
    assert.equal(ptc.binding(entryName,second,oldStep),undefined);
    assert.match(await oldTurnParse.execute({},programExec),/CAPABILITY_INACTIVE/);
    assert.match(await oldTurnEntry.execute({group:'pointer'},programExec),/CAPABILITY_INACTIVE/);
    portal=ptc.bindings(second,{agent:second}).find(t=>t.name===entryName);
    await portal.execute({group:'chat'},programExec);
    assert.equal(sdk({agent:second}),zero);
    // Deliberately return a genuine same-named PTC entry shape from a custom
    // Native-like root that otherwise suppresses direct gains. This is not PTC.
    const third = {id:'fake-root',session:{id:'fake-root-turn'}};
    fakeScope=createScope(ctx,third);
    let rejectGains = false, upstream;
    const fakePtc = ptc.entry;
    const fakeRoot = {
      include(source) { upstream=source; return () => {}; },
      get(name,scope) { return name === 'run_code' ? fakePtc : rejectGains ? undefined : upstream.get(name,scope); },
      getAll(scope) { return [fakePtc,...(rejectGains ? [] : upstream.getAll(scope))]; },
    };
    const fakeFiber=fakeScope.ctx.inject(['tools'],c=>{ c.tools.setRoot(fakeRoot); });await fakeFiber;
    // Exercise actual rc.4 completion, not only .execute(): suspended
    // tools/post-execute can revoke the capability after the body has returned.
    const {ToolExecutionPipeline} = await import(pathToFileURL(path.join(
      hostPackage(archive,'dsh-tools'),'lib','pipeline.js')).href);
    const nativePipeline = new ToolExecutionPipeline(ctx,{get:(n,a)=>ctx.tools.get(n,a)});
    for (const [owner,pipeline,activate,release,program] of [
      [agent,nativePipeline,()=>open('memory'),()=>open('memory','release'),null],
      [second,ptc.pipeline,()=>portal.execute({group:'memory'},programExec),
        ()=>portal.execute({group:'memory',mode:'release'},programExec),ptc.entry],
    ]) {
      await activate();
      const call = async (id) => {
        const toolStep = program ? {agent:owner,declarations:[program]} : undefined;
        const input = await pipeline.prepare({agent:owner, name:'computer_note', callId:id,
          arguments:{action:'list'}, signal:new AbortController().signal, toolStep});
        assert.equal(input.kind,'dispatch');
        const outer = await pipeline.dispatch(input.exec);
        assert.equal(outer.kind,'post-result');
        assert.match(outer.result.value,new RegExp(visibilityMarker));
        return pipeline.complete(input.exec,outer);
      };
      const intact = await call('proof-live-'+owner.id);
      assert.equal(intact.isError,false);
      assert.match(intact.value,new RegExp(visibilityMarker));
      let delayed = false;
      const offPost = ctx.on('tools/post-execute',async (current, result, next)=>{
        const decision=await next();
        if (current.callId.startsWith('proof-late-')) {
          assert.match(result.value,new RegExp(visibilityMarker));
          await new Promise(resolve=>setImmediate(resolve));
          assert.match(await release(),/Released memory/);
          delayed=true;
        }
        return decision;
      },{global:true});
      try {
        const rejected=await call('proof-late-'+owner.id);
        assert.ok(delayed);
        assert.equal(rejected.isError,true);
        assert.equal(Object.hasOwn(rejected,'value'),false,'raw PTC-visible value must be discarded');
        assert.doesNotMatch(JSON.stringify(rejected),new RegExp(visibilityMarker));
        assert.match(JSON.stringify(rejected),/CAPABILITY_CHANGED.*do not replay/);
      } finally { offPost(); }
      // The catalogue stays warm, but a result projected by a prior turn may not escape.
      await activate();
      const offBoundary=ctx.on('tools/post-execute',async(current,result,next)=>{
        const decision=await next();
        if(current.callId.startsWith('proof-boundary-')){
          assert.match(result.value,new RegExp(visibilityMarker));
          ctx.emit('session/event',owner.session,{type:'turn/end'});
          ctx.emit('session/event',owner.session,{type:'turn/start'});
        }
        return decision;
      },{global:true});
      try {
        const hidden=await call('proof-boundary-'+owner.id);
        assert.equal(hidden.isError,true);
        assert.equal(Object.hasOwn(hidden,'value'),false);
        assert.doesNotMatch(JSON.stringify(hidden),new RegExp(visibilityMarker));
        assert.match(JSON.stringify(hidden),/CAPABILITY_CHANGED/);
        const fresh=await call('proof-newturn-'+owner.id);
        assert.equal(fresh.isError,false);
      } finally {offBoundary();}
      if (owner===second) portal=ptc.bindings(second,{agent:second}).find(t=>t.name===entryName);
    }
    // Busy barrier for a true unresolved prior-turn body; another name remains usable.
    const originalPerform=hub.perform;
    for (const owner of [agent,second]) {
      const command={agent:owner};
      const get=(name)=>owner===agent ? ctx.tools.get(name,owner) : ptc.binding(name,owner,{agent:owner});
      await get(entryName).execute({group:'pointer'},command);
      await get(entryName).execute({group:'memory'},command);
      const gate=Promise.withResolvers();
      let bodies=0;
      hub.perform=async()=>++bodies===1 ? gate.promise : {ok:true,pointers:[]};
      const stale=get('computer_mouse');
      const pending=stale.execute({action:'list'},command);
      assert.equal(bodies,1);
      ctx.emit('session/event',owner.session,{type:'turn/end'});
      ctx.emit('session/event',owner.session,{type:'turn/start'});
      const fresh=get('computer_mouse');
      assert.notEqual(fresh,stale);
      assert.match(await fresh.execute({action:'list'},command),/CAPABILITY_BUSY/);
      assert.equal(bodies,1);
      assert.match(await get('computer_note').execute({action:'list'},command),new RegExp(visibilityMarker));
      gate.resolve({ok:true,pointers:[]});
      assert.match(await pending,/CAPABILITY_CHANGED/);
      assert.doesNotMatch(await fresh.execute({action:'list'},command),/CAPABILITY_BUSY|CAPABILITY_INACTIVE/);
      assert.equal(bodies,2);
    }
    hub.perform=originalPerform;
    portal=ptc.bindings(second,{agent:second}).find(t=>t.name===entryName);
    const fakeExec={agent:third};
    const fakePortal=ctx.tools.get(entryName,third);
    await fakePortal.execute({group:'base'},fakeExec);
    const fakeFind=ctx.tools.get('computer_find',third); assert.ok(fakeFind);
    const {currentGainBinding}=await import('../src/host/preset-adapter.js');
    assert.equal(currentGainBinding({tools:{getRegistration:()=>fakeFind}},'computer_find',third,fakeFind,fakeExec),false);
    rejectGains=true;
    assert.equal(ctx.tools.get('run_code',third),fakePtc);
    assert.match(await fakePortal.execute({group:'vision'},fakeExec),/CAPABILITY_INACTIVE/);
    assert.match(await fakeFind.execute({},fakeExec),/CAPABILITY_INACTIVE/);
    assert.equal(gainSection.text({scope:third,toolStep:{agent:third,declarations:[fakePtc]}}),'',
      'a namesake cannot surface gain instructions when the active root suppresses all gain bindings');

    // Exercise actual Cordis service replacement, with inert auth and synthetic data:
    // A -> stock-like unsupported -> exactly the same A object, no app input ever.
    await open('expert');
    await portal.execute({group:'expert'},programExec);
    const nativeMemory=ctx.tools.get('computer_note',agent);
    const ptcMemory=ptc.binding('computer_note',second);
    const observedArgs={appHandle:'fixture',windowId:'10'};
    const originalParse=ctx.tools.get('computer_parse',agent);
    const oldPtcStep={agent:second,declarations:[ptc.entry]};
    assert.match(sdk(oldPtcStep),/computer_parse/);
    const originalPtcParse=ptc.binding('computer_parse',second,oldPtcStep);
    const saved=await originalParse.execute(observedArgs,exec);
    const history=saved.match(/obs_[a-f0-9-]{36}/)?.[0];
    assert.ok(history,'a real OCR result minted a history ID under capable provider');
    assert.match(await originalParse.execute({...observedArgs,observation:history},exec),new RegExp(visibilityMarker));
    const toolChanges=[];
    const unsubscribe=ctx.on('tools/change',()=>toolChanges.push(true));
    let entered=false;
    hub.perform=(_action,_args,{signal})=>new Promise(resolve=>{
      entered=true;
      signal.addEventListener('abort',()=>resolve({ok:true,pointers:[{pointerId:visibilityMarker}]}),{once:true});
    });
    const oldMouse=ctx.tools.get('computer_mouse',agent);
    const pending=oldMouse.execute({action:'list'},{agent,signal:new AbortController().signal});
    assert.ok(entered,'old gain began with a delegated scope');
    delayRead=true;
    // The prior OCR call already has a scoped cached frame. Use a different language
    // to force this read into the WGC queue without deleting the history under test.
    const staleRead=originalParse.execute({...observedArgs,lang:'en-US'},exec).catch(error=>error);
    try {
      await Promise.race([queuedRead.promise,staleRead.then(value=>{
        throw new Error('Expected a queued WGC capture before provider switch; got '+String(value));
      })]);
      const beforeRevocation=simulatedNativeSends;
      await accessFiber.dispose(); accessFiber=await mountAccess(officialAccess);
      await new Promise(resolve=>setImmediate(resolve));
      delayRead=false; releaseRead.resolve();
      const refusedRead=String(await staleRead);
      assert.match(refusedRead,/^\[CAPABILITY_CHANGED\]|已取消|未派发/);
      assert.doesNotMatch(refusedRead,new RegExp(visibilityMarker),'revoked queued read publishes no OCR result');
      assert.equal(simulatedNativeSends,beforeRevocation,'revoked queued read sent nothing to the native helper');
      assert.ok(toolChanges.length>0,'Cordis provider change refreshes the model tool view');
      assert.match(await pending,/CAPABILITY_CHANGED/);
      assert.doesNotMatch(await pending,new RegExp(visibilityMarker));
      assert.match(await open('base'),/WINDOW_PROVIDER_UNSUPPORTED/);
      assert.match(await portal.execute({group:'popup'},programExec),/WINDOW_PROVIDER_UNSUPPORTED/);
      const stockSet=[entryName,'computer_note','computer_recipe','computer_screen'].sort();
      assert.deepEqual(names(agent),stockSet);
      assert.deepEqual(ptc.bindings(second,{agent:second}).map(t=>t.name).sort(),stockSet);
      const guidance=gainSection.text({scope:agent});
      assert.doesNotMatch(guidance,/视觉：|computer_popup|computer_mouse/);
      assert.match(guidance,/computer_note/);
      assert.equal(ctx.tools.get('computer_note',agent),nativeMemory);
      assert.equal(ptc.binding('computer_note',second),ptcMemory);

      await accessFiber.dispose(); accessFiber=await mountAccess(embeddedAccess);
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(names(agent),stockSet,'same service identity does not reopen old choices');
      await open('vision');
      await portal.execute({group:'vision'},programExec);
      const renewed=ctx.tools.get('computer_parse',agent);
      assert.notEqual(renewed,originalParse);
      assert.notEqual(ptc.binding('computer_parse',second),originalPtcParse);
      assert.match(await originalParse.execute(observedArgs,exec),/CAPABILITY_INACTIVE/);
      assert.match(await originalPtcParse.execute(observedArgs,{...programExec,toolStep:oldPtcStep}),/CAPABILITY_INACTIVE/);
      assert.doesNotMatch(await renewed.execute({...observedArgs,observation:history},exec),new RegExp(visibilityMarker),
        'old history cannot return even if provider, app grant and frame version have the same identity again');
      assert.match(await renewed.execute(observedArgs,exec),new RegExp(visibilityMarker));
    } finally { delayRead=false; releaseRead.resolve(); unsubscribe(); }
    // Clock-based lease tests never wait on or inspect the real desktop.
    await open('chat');
    await open('memory');
    catalogNow=119_999;
    assert.match(await ctx.tools.get('computer_note',agent).execute({action:'list'},exec),new RegExp(visibilityMarker));
    ctx.emit('session/event',sid,{type:'turn/end'});
    ctx.emit('session/event',sid,{type:'turn/start'});
    assert.ok(names(agent).includes('computer_note'));
    catalogNow=120_000;
    assert.deepEqual(names(agent),[entryName],'ordinary successful reads and boundaries do not renew expiry');
    const activateAt=catalogNow;
    await open('base');
    for(let elapsed=100_000;elapsed<600_000;elapsed+=100_000){
      catalogNow=activateAt+elapsed;
      assert.ok(names(agent).includes('computer_find'));
      await open('base'); // a known explicit same-group choice renews only the idle limit
    }
    catalogNow=activateAt+599_999;
    assert.ok(names(agent).includes('computer_find'));
    catalogNow=activateAt+600_000;
    assert.deepEqual(names(agent),[entryName],'explicit renewals never extend the original 10-minute cap');
    await open('base');
    await open('memory');
    catalogNow+=119_999;
    await open('memory','release');
    assert.ok(names(agent).includes('computer_find'));
    catalogNow+=1;
    assert.deepEqual(names(agent),[entryName],'release does not renew the remaining groups');

    for (const owner of [agent,second]) {
      const pexec={agent:owner};
      const program=owner===second ? ptc.entry : undefined;
      const pipeline=owner===second ? ptc.pipeline : nativePipeline;
      const get=(name)=>owner===agent ? ctx.tools.get(name,owner) : ptc.binding(name,owner,{agent:owner});
      await get(entryName).execute({group:'chat'},pexec);
      await get(entryName).execute({group:'memory'},pexec);
      const body=await pipeline.prepare({name:'computer_note',agent:owner,callId:'finish-idle-'+owner.id,
        signal:new AbortController().signal,arguments:{action:'list'},toolStep:program ? {agent:owner,declarations:[program]} : undefined});
      assert.equal(body.kind,'dispatch');
      const latest=get('computer_note');
      const outcome=await pipeline.dispatch(body.exec);
      assert.equal(outcome.kind,'post-result');
      catalogNow+=120_000;
      assert.match(await latest.execute({action:'list'},pexec),/CAPABILITY_INACTIVE/,'idle lease accepts no fresh calls');
      const finished=await pipeline.complete(body.exec,outcome);
      assert.equal(finished.isError,false,'the original same-turn authorized completion survives the idle boundary');
      assert.match(finished.value,new RegExp(visibilityMarker));
      assert.equal(get('computer_note'),undefined,'completion does not renew warm visibility');
    }

    await open('expert');
    const preRevokeWindow=ctx.tools.get('computer_parse',agent);
    ctx.emit('yuping/window-catalog-invalidated');
    assert.equal(ctx.tools.get('computer_parse',agent),undefined);
    assert.ok(ctx.tools.get('computer_note',agent),'a window permission inventory change does not hide app-independent tools');
    assert.match(await preRevokeWindow.execute({},exec),/CAPABILITY_INACTIVE/);
    await open('vision');
    assert.notEqual(ctx.tools.get('computer_parse',agent),preRevokeWindow,'a user can explicitly select a new scope but never revive an old one');
    assert.equal(hub.host.running, false, 'No native helper was started');
    off(); off = null;
    assert.deepEqual(ctx.tools.getAll().map((t) => t.name), []);
    assert.match(await retainedParse.execute({},programExec),/CAPABILITY_INACTIVE/);
    const hostVersion = JSON.parse(fs.readFileSync(path.join(hostPackage(archive, 'dsh-cua'), 'package.json'), 'utf8')).version;
  return `PASS DSH ${hostVersion}: native+PTC chat/base/specialized/expert, scope isolation, preset denial, add/replace/release, short cross-turn catalogue + stale active-call barrier, idle/hard deadlines, stale pinned calls and post-execute raw-value revocation, provider ABA/active cancellation/queued read veto + history purge, 9 compiled tools and 2..4 Hub gate.`;
  } finally {
    try { off?.(); vision?.dispose(); await hub?.dispose(); dropRoot?.(); await fakeScope?.dispose(); await ptcScope?.dispose(); await agentScope?.dispose(); await accessFiber?.dispose(); } finally {
      nativeFiber.dispose(); toolsFiber.dispose(); resolver.deregister();
      const captures = path.join(dataDir, 'captures');
      if (fs.existsSync(captures)) fs.rmdirSync(captures);
      fs.rmdirSync(dataDir);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  if (process.argv[2] === '--electron-worker') console.log(await check(process.argv[3]));
  else console.log(runInstalledSchemaRegression(process.argv[2]));
}
