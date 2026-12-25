#!/usr/bin/env node
// Offline scope-projection regression using installed rc.4 host APIs and real embedded fixtures.
// Only the host services relevant to CUA presentation are composed. No actual model/native calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire,registerHooks} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
const archive=path.resolve(process.argv[2]||process.env.DSH_UIA_QA_ASAR||'D:/DSH/resources/app.asar');
const self=fileURLToPath(import.meta.url);
if(!process.versions.electron){
  process.stdout.write(execFileSync(path.join(path.dirname(path.dirname(archive)),'DeepSeek Harness.exe'),[self,archive],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true,timeout:12000}));
}else{
try{
  const hostBase=path.join(archive,'dsh','node_modules','@deepseek-ai');
  const pkg=name=>path.join(hostBase,name);
  const H=(name,lib='index.js')=>import(pathToFileURL(path.join(pkg(name),'lib',lib)).href);
  const presets=['chat','minimal','standard','ptc','cordis'];
  const text=key=>fs.readFileSync(path.join(pkg('dsh-web-app'),'presets',key+'.patch.yml'),'utf8');
  const real=Object.fromEntries(presets.map(p=>[p,{complete:/^\s+complete: true\s*$/m.test(text(p)),
    nativeAllow:text(p).match(/^\s+allow: \[([a-z_, ]+)\]\s*$/m)?.[1]?.split(',').map(x=>x.trim()),
    skillTool:text(p).includes("name: '@deepseek-ai/dsh-tool-skill'"),
    ptc:text(p).includes("name: '@deepseek-ai/dsh-tool-registry-ptc'")}]));
  const hostVersion = JSON.parse(fs.readFileSync(path.join(pkg('dsh-tools'),'package.json'),'utf8')).version;
  assert.ok(['0.3.0-rc.4', '0.4.0-alpha.1'].includes(hostVersion), 'supported host version (0.3.0-rc.4 or 0.4.0-alpha.1)');
  assert.deepEqual(real.chat,{complete:true,nativeAllow:['web_search','web_fetch'],skillTool:false,ptc:false});
  assert.deepEqual(real.minimal,{complete:true,nativeAllow:undefined,skillTool:false,ptc:false});
  const rootPatch=fs.readFileSync(path.join(pkg('dsh-web-app'),'cordis.patch.yml'),'utf8');
  assert.match(rootPatch,/- id: tool-skill\s+disabled: true/,'does the root now mount skill catalog for chat/minimal?');
  const officialCua=fs.readFileSync(path.join(pkg('dsh-web-app'),'cua.patch.yml'),'utf8');
  assert.match(officialCua,/id: cua-windows[\s\S]*?agentPreset: ptc/);

  const requireHost=createRequire(pathToFileURL(path.join(archive,'dsh','package.json')));
  const embedded=new URL('../kernel/cua/lib/index.js',import.meta.url).href;
  const kernelRoot=new URL('../kernel/',import.meta.url).href;
  const hooks=registerHooks({
    resolve(spec,ctx,next){
      if(spec.startsWith('@deepseek-ai/') && ctx.parentURL?.startsWith(kernelRoot))
        return {url:pathToFileURL(requireHost.resolve(spec)).href,shortCircuit:true};
      return next(spec,ctx);
    },
    load(url,ctx,next){
      const r=next(url,ctx);
      return url===embedded?{...r,source:String(r.source)+'\nexport {registerComputerUseSkill as testRegisterComputerUseSkill};\n'}:r;
    },
  });
  const {Context}=await H('cordis'), {createScope,scopeTarget}=await H('dsh-scope'),
    {SystemPrompt}=await H('dsh-system-prompt'), {ToolsService}=await H('dsh-tools'),
    {ToolStep}=await H('dsh-tools','pipeline.js'), {SkillRegistry}=await H('dsh-skill'),
    {PtcToolRegistry}=await H('dsh-tool-registry-ptc');
  const persona=await H('dsh-persona'), native=await H('dsh-tool-registry-native');
  const skillPlugin=await H('dsh-tool-skill');
  const {testRegisterComputerUseSkill}=await import(embedded);
  const ctx=new Context();
  const projection={stateOf:()=>({sections:[]})};const agents=[];
  ctx.provide('sessionProjections',{register:async()=>projection});
  ctx.provide('agents',{list:()=>agents,get:id=>agents.find(a=>a.id===id)});
  const wd={host:()=>undefined,ensure:async()=>'C:/SyntheticOnly',current:()=>undefined};
  ctx.provide('workingDirectory',wd);
  const mounted=[];
  async function mount(parent,p,c){const f=parent.plugin(p,c);mounted.push(f.dispose);await f.await();return f;}
  await mount(ctx,SystemPrompt,{includeHarnessIdentity:false,includeRuntimeContext:false});
  await mount(ctx,ToolsService);await mount(ctx,SkillRegistry);await mount(ctx,native);
  const out={};
  const cuaCatalog=m=>m?.source.entries.find(x=>x.name==='computer-use');
  const unmodifiedBody=fs.readFileSync(fileURLToPath(new URL('../kernel/cua/assets/computer-use.md',import.meta.url)),'utf8').trimEnd();
  // A sentinel measures the exact installed filtering boundary without a native runtime.
  const contributed='EMBEDDED CUA PRE-PERSONA SECTION SENTINEL';
  const collected=new Map();
  ctx.on('system-prompt/assemble',(projection,context,next)=>{
    collected.set(context.scope?.id,projection.sections.some(x=>x.text===contributed));
    return next();
  });
  try{
    for(const id of presets){
      const a={id,session:{id:'fixture-'+id,seq:0,surface:{nodes:[],systemNodes:[]}}};const owner=createScope(ctx,a);mounted.push(owner.dispose);a.ctx=owner.ctx;agents.push(a);
      const profile=real[id];
      await mount(a.ctx,persona,{prefix:'Synthetic '+id+' persona',complete:profile.complete,includeRuntimeContext:false});
      if(profile.nativeAllow)await mount(a.ctx,native,{allow:profile.nativeAllow});
      if(profile.ptc){
        await mount(a.ctx,{inject:['tools','systemPrompt'],apply(scope){
          const reg=new PtcToolRegistry(scope,{name:'run_code',description:'Fixture PTC',runtime:{language:'typescript',programFormat:'function-body',retainsState:false},config:{}});
          a.ptc=reg;reg.mountRoot();
        }});
      }
      if(profile.skillTool){
        await mount(a.ctx,skillPlugin,{excludedSkills:['official-plugins','personalized-pages']});
      }
    }
    testRegisterComputerUseSkill(ctx);
    ctx.systemPrompt.section({name:'computer-use:fixture',order:ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'),text:contributed});
    assert.equal((await ctx.skills.get('computer-use')).content,unmodifiedBody);
    for(const a of agents){
      const step=ToolStep.capture(ctx.tools,a);
      const assembled=await ctx.systemPrompt.assemble({scope:a,session:a.session,toolStep:step});
      const visible=assembled.sections.some(x=>x.text===contributed);
      const inSystemUpdates=assembled.systemUpdates(false).some(x=>x.message.content.some(c=>c.text?.includes(contributed)));
      assert.equal(collected.get(a.id),true,'the registered section was seen before complete persona');
      assert.equal(visible,!real[a.id].complete,'final presentation');
      assert.equal(inSystemUpdates,visible,'actual admitted system message');
      const registry=(await ctx.skills.snapshot({scope:a})).skills;
      const embeddedSkill=registry.find(s=>s.name==='computer-use');
      const preStep=await ctx.waterfall(scopeTarget(ctx,a),'agent/pre-step',
        {agent:a,signal:new AbortController().signal,messages:[]},()=>Promise.resolve({kind:'allow',messages:[]}));
      const catalog=preStep.messages.find(m=>m.source.kind==='skill-catalog');
      const c=cuaCatalog(catalog);
      const ptcBindings=a.ptc?.bindings(a,step).map(d=>d.name)??[];
      out[a.id]={sawRawContribution:collected.get(a.id),visibleInSystemMessage:inSystemUpdates,onlyCompletePersona:assembled.sections.length===1&&real[a.id].complete,registeredSkill:!!embeddedSkill,
        hasModelSkillLoader:step.declarations.some(d=>d.name==='skill')||ptcBindings.includes('skill'),
        catalogAdvertisesCua:!!c,catalogDescriptionChars:c?.description?.length??0};
      assert.equal(out[a.id].hasModelSkillLoader,real[a.id].skillTool,a.id);
      assert.equal(out[a.id].catalogAdvertisesCua,real[a.id].skillTool,a.id);
      assert(embeddedSkill);
      for(const phrase of ['any cua, cua_run_code or computer_* tool call','read and follow this entire skill',
        'Only computer_use_capability','grants no access or input','approval, privacy, read-only, emergency-stop and high-risk confirmation',
        'If the skill is unavailable, do not use these tools.']) assert(embeddedSkill.description.includes(phrase));
      if(c)assert.equal(c.description,embeddedSkill.description,'fits actual host catalog cap');
    }
    for(const mode of ['chat','minimal']){
      assert.equal(out[mode].onlyCompletePersona,true);
      assert.equal(out[mode].catalogDescriptionChars,0);
    }
    for(const mode of ['standard','ptc','cordis'])assert.equal(out[mode].catalogDescriptionChars,327);
    console.log(JSON.stringify({host:hostVersion,scope:'real host persona, ToolStep and skill pre-step projection; not native CUA runtime or a full host launch',rows:out},null,2));
  }finally{
    for(const dispose of mounted.reverse())await dispose?.();
    hooks.deregister();
  }
}catch(e){console.error(e.stack??e);process.exitCode=1;}
}
