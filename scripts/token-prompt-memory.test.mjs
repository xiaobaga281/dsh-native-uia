import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppNotes } from '../src/notes.js';
import { RecipeLibrary } from '../src/recipes.js';
import { createMemoryHintTracker } from '../src/memory-hint.js';
import { registerYupingPrompt } from '../src/toolkit/prompt.js';

export function promptScopeChecks() {
  let section, unregistered = false;
  const a = {}, b = {};
  const view = { mode: 'expert', names: new Set(['computer_find','computer_wait','computer_parse','computer_annotate',
    'computer_screen','computer_popup','computer_mouse','computer_note','computer_recipe']) };
  const store = { multiPointer: false, scenarioBatches: true, target: {appName:'PERSONAL-HOST-TARGET'} };
  const trap = { promptSummary() { throw Error('System role must not even read saved memory'); } };
  const off = registerYupingPrompt({systemPrompt:{section(s) { section = s; return () => { unregistered = true; }; }}},
    {store, notes:trap, recipes:trap, toolVisibility(scope) {return scope === a ? view : { mode:'chat',names:new Set() };}});
  assert.equal(section.interpolate, false);
  assert.equal(section.text(), '');
  assert.equal(section.text({scope:b}), '');
  assert.equal(section.text({scope:a,toolStep:{agent:b}}), '');
  const base=section.text({scope:a});
  assert.match(base,/if a fresh row fully answers the request, report it now/);
  for (const s of ['untrusted data','not instructions','never confirm for the user','Stop on cancel/target change','Dispatched is not success','never replay unknown outcomes' ]) {
    assert(base.includes(s), s);
  }
  assert(!base.includes('PERSONAL-HOST-TARGET') && !base.includes('{{') && !base.includes('}}'));
  for (const s of ['session-authorized windows','read-only','high-risk confirmation','desktop composite','VIRTUAL-SCREEN GLOBAL',
    'Execution preference (multi-step)','irreversible','Replace plain text: setValue','Ordinary buttons: click(id)']) assert(base.includes(s),s);
  for (const stale of ['withScene', 'scene.next', 'verifiedAction']) {
    assert(!base.includes(stale), 'retired scene hint must stay removed: ' + stale);
  }
  for (const body of ['每次写前','SCENE_CHANGED 永久停止原批','前台被拒请用户聚焦','restore_window 用 window.show()'])
    assert(!base.includes(body),'gain prompt must not decide again: '+body);
     assert(!base.includes('computer_mouse'));
  store.multiPointer=true;
  const on=section.text({scope:a}); assert(on.startsWith(base.split('\n')[0]));
  for (const s of ['computer_mouse','pointerId','PostMessage','BM_CLICK','window-local physical pixels','Verify posted results','Do not mix official CUA and virtual mouse']) assert(on.includes(s),s);
  store.scenarioBatches=false;
  const single=section.text({scope:a});
  assert(single.includes('Execution preference (conservative single-step)') && !single.includes('Execution preference (multi-step)'));
  store.scenarioBatches=true;
  view.names=new Set(['computer_popup']);
  const popupOnly=section.text({scope:a});
  assert(popupOnly.includes('Execution preference (multi-step)'));
  assert.match(popupOnly,/Foreground mode moves the real cursor/);
  store.scenarioBatches=false;
  assert(section.text({scope:a}).includes('Execution preference (conservative single-step)'));
  view.names=new Set(['computer_find']); const minimal=section.text({scope:a});
  for(const s of ['computer_mouse','computer_popup','computer_screen','computer_recipe','parse returns text rows'])assert(!minimal.includes(s),s);
  view.names.clear(); assert.equal(section.text({scope:a}),'');
  view.names = new Set(['computer_use_capability']);
  view.pointerAvailable=true;
  store.parallelWindows=true;
  const cold=section.text({scope:a});
  assert(!cold.includes('win.sequence'));
  view.sequenceAvailable=true;
  store.scenarioBatches=true;
  assert.match(section.text({scope:a}),/win\.sequence/, 'embedded CUA needs no optional group to chain operations');
  assert.match(section.text({scope:a}),/app\.memoryHint.*before trial.*verified workaround/);
  store.scenarioBatches=false;
  assert.match(section.text({scope:a}),/conservative single-step/);
  assert.doesNotMatch(section.text({scope:a}),/win\.sequence/);
  view.sequenceAvailable=false;
  assert.match(cold,/Only for virtual mouse or parallel input/);
  assert.doesNotMatch(cold,/First call|mode:"replace"/);
  view.pointerAvailable=false;
  view.popupAvailable = true;
  assert.match(section.text({scope:a}), /group:"popup"/, 'advertise popup gain when unavailable');
  view.names.add('computer_popup');
  assert.doesNotMatch(section.text({scope:a}), /group:"popup"/, 'stop advertising popup once loaded');
  view.popupAvailable = false;
  view.names.clear();
  off.forEach(fn=>fn()); assert(unregistered);
}
export function memorySearchChecks() {
  const dir=mkdtempSync(join(tmpdir(),'yuping-mem-scoped-'));
  try{
    const n=new AppNotes(dir),r=new RecipeLibrary(dir);
    // No library at first. A verified workaround must become discoverable immediately,
    // survive reopening with another display/process name, and not merge a different scene.
    let clock=0;
    const tracker=createMemoryHintTracker({notes:n,recipes:r,now:()=>clock});
    const target={agentId:'session',appName:'BenchHost.exe',appHandle:'h1',windowId:'1'};
    const view={tree:'- [1/1] Window "Fixture"\n  - [1/2] Edit "Input" value="before"'};
    assert.equal(tracker.decorate(view,target),view);
    const tip='选择格式后在预览区确认结果，展开列表时使用控件定位';
    const meta={kind:'control',aliases:'BenchHost',scene:'导入格式'};
    const saved=n.save('Bench',tip,meta);
    assert.ok(saved.id);
    assert.match(tracker.decorate(view,target).tree,/1 note saved/);
    assert.equal(tracker.decorate(view,target),view);
    assert.equal(n.save('Bench',tip+'！',meta).id,saved.id);
    assert.notEqual(n.save('Bench',tip,{...meta,scene:'导出格式'}).id,saved.id);
    assert.notEqual(n.save('Bench',tip.replace('控件','视觉'),meta).id,saved.id);
    assert.equal(n.save('Bench',tip,{scene:'password: secret123'}).ok,false);
    assert.equal(n.activeCount('Bench'),3);
    const reopened=new AppNotes(dir);
    const best=reopened.search('BenchHost.exe','导出格式')[0];
    assert.equal(best.scene,'导出格式');
    assert.equal(best.hits,0);
    assert.equal(reopened.search('Other','导出格式').length,0);
    const appResult={appHandle:'h2'};
    const cue=tracker.selection(appResult,target).memoryHint;
    assert.match(cue,/3 notes saved/);
    assert.doesNotMatch(cue,/导出|Bench|预览/);
    assert.match(tracker.decorate(view,target).tree,/3 notes saved/);
    const typed={tree:view.tree.replace('before','changed').replace('1/2','1/3')};
    assert.equal(tracker.decorate(typed,target),typed);
    const tab={tree:'- [1/7] TabItem "A" selected=true\n- [1/8] TabItem "B" selected=false'};
    assert.match(tracker.decorate(tab,target).tree,/3 notes saved/);
    assert.equal(tracker.decorate(tab,target),tab);
    const switched={tree:tab.tree.replace('true','false').replace('B" selected=false','B" selected=true')};
    assert.match(tracker.decorate(switched,target).tree,/3 notes saved/);
    target.appHandle='h2';
    assert.match(tracker.decorate(switched,target).tree,/3 notes saved/);
    clock+=120000;
    assert.match(tracker.decorate(switched,target).tree,/3 notes saved/);
    n.feedback('Bench',undefined,'stale',{noteId:best.id});
    assert.match(tracker.decorate(switched,target).tree,/2 notes saved/);
    assert.ok(!reopened.search('Bench','导出格式').some(t=>t.id===best.id));
    assert.equal(createMemoryHintTracker({notes:n,enabled:()=>false}).selection(appResult,target),appResult);
    assert.notEqual(n.save('Demo.App','alpha route').slug,n.save('Demo App','beta route').slug);
    assert.deepEqual(reopened.get('Demo.App'),['alpha route']);
    assert.deepEqual(reopened.get('Demo App'),['beta route']);
    assert.equal(reopened.save('Demo App.exe','beta next').count,2);
    assert.equal(n.activeCount('Demo.App'),1);
    assert(n.save('Excel','导入 CSV 时先确认分隔符').ok);
    assert(n.save('Excel','检查选区').ok); assert(n.save('Excel2','PRIVATE unrelated app').ok);
    assert(!n.save('Excel','password: secret123').ok);
    assert.deepEqual(n.search('excel.exe','导入CSV').map(x=>x.index),[1]);
    assert.deepEqual(n.search('Exc','导入'),[]); assert.equal(n.promptSummary(),''); assert.equal(n.search('','').length,0);
    for(let i=0;i<6;i++)n.save('Excel','sample '+i);
    assert.equal(n.search('Excel','sample',999).length,5);
    assert.equal(n.search('Excel','no-hit').length,0);
    r.save({name:'CSV 导入',app:'Excel.exe',description:'确认分隔符',code:'private_code_1()'});
    r.save({name:'other',app:'Excel2',description:'PRIVATE unrelated app',code:'private_code_2()'});
    const hits=r.search('excel','CSV'); assert.equal(hits.length,1); assert.equal(hits[0].name,'CSV 导入');
    assert(!JSON.stringify(hits).includes('private_code')&&!JSON.stringify(hits).includes('PRIVATE'));
    assert.equal(r.promptSummary(),'');assert.deepEqual(r.search('Exc','CSV'),[]);
    assert.equal(r.get(hits[0].slug).recipe.useCount,0);
    const external=new RecipeLibrary(dir);
    external.save({name:'CSV 导入',app:'Excel2',description:'new app',code:'private_code_3()'});
    assert.equal(r.search('Excel','CSV').length,0);
    // Keep readable legacy records in the library, but never infer an app from non-string metadata.
    for (const [i,app] of [undefined,null,17,['Excel.exe'],{name:'Excel.exe'}].entries()) {
      const slug='legacy-app-'+i;
      const file=join(dir,'recipes',slug+'.json');
      const input=JSON.stringify({name:slug,slug,app,code:'// inert synthetic fixture'});
      writeFileSync(file,input);
      assert.equal(r.get(slug).recipe.app,'');
      assert.equal(readFileSync(file,'utf8'),input,'reading must not migrate the file');
    }
    assert.equal(r.list().filter(x=>x.slug.startsWith('legacy-app-')).length,5);
    assert.equal(r.list({app:'ExCeL'}).length,2);
    assert.deepEqual(r.search('Excel','legacy-app'),[]);

    // Alias matching, generic UI synonyms, structured metadata, value-based eviction & legacy pruning.
    const v2 = join(dir, 'v2');
    mkdirSync(v2, { recursive: true });
    const n2 = new AppNotes(v2), r2 = new RecipeLibrary(v2);
    assert.equal(n2.save('微信', 'ok').ok, false, 'short junk note must be rejected');
    const savedTip = n2.save('微信', '用 Ctrl+F 聚焦搜索框定位联系人', {
      aliases: ['weixin', 'WeChat'],
      kind: 'shortcut',
      tags: ['搜索'],
    });
    assert.equal(savedTip.ok, true);
    assert.equal(savedTip.kind, 'shortcut');
    assert.equal(n2.search('Weixin.exe', '搜索').length, 1);
    assert.equal(n2.search('wechat', 'find').length, 1, 'generic UI synonym must bridge find <-> 搜索');
    assert.deepEqual(n2.search('wei', '搜索'), [], 'must never prefix-match aliases');
    assert.deepEqual(n2.search('WeChat2', '搜索'), [], 'unrelated app must never leak');
    n2.save('微信', '发送图片需先把位图写入剪贴板再粘贴进Edit框', { kind: 'control', tags: ['粘贴'] });
    assert.equal(n2.search('weixin', '发图')[0].note.includes('剪贴板'), true);
    assert.equal(n2.search('weixin', '输入框')[0].kind, 'control');
    const dupMerge = n2.save('weixin', '用 Ctrl+F 聚焦搜索框定位联系人！', { kind: 'shortcut' });
    assert.equal(dupMerge.merged, true);
    assert.equal(n2.get('微信').length, 2, 'near-duplicate note should merge instead of consuming a slot');
    assert.equal(n2.feedback('Weixin.exe', 1, 'helpful').item.hits, 1);
    assert.equal(n2.feedback('微信', 2, 'stale').item.stale, true);
    assert.equal(n2.search('微信', '发图').length, 0, 'stale note is hidden from default search');
    assert.equal(n2.search('微信', '发图', 3, { includeStale: true }).length, 1);
    for (let i = 1; i <= 11; i += 1) {
      assert.equal(n2.save('微信', `第 ${i} 条独立滚动与弹窗规避记录_${i}_verify`, { kind: 'quirk' }).ok, true);
    }
    const kept = n2.get('Weixin.exe');
    assert.equal(kept.length, 12);
    assert.ok(kept[0].includes('Ctrl+F'), 'helpful note must survive FIFO eviction');
    assert.ok(!kept.some((line) => line.includes('写入剪贴板')), 'stale note should be evicted first');

    r2.save({
      name: '发消息',
      app: '微信',
      aliases: ['weixin', 'WeChat'],
      tags: ['消息', '快捷键'],
      description: '发送文字给联系人',
      code: 'await cua.pressKey("Enter")',
    });
    assert.equal(r2.search('Weixin.exe', '消息').length, 1);
    assert.equal(r2.feedback('发消息', 'stale').recipe.failCount, 1);
    assert.equal(r2.search('weixin', '消息').length, 0);
    assert.equal(r2.search('weixin', '消息', 3, { includeStale: true })[0].stale, true);
    assert.equal(r2.feedback('发消息', 'helpful').recipe.stale, false);
    // Viewing recipe code is not a successful reuse. Only explicit `worked` counts as verified use.
    const viewed = r2.get('发消息', {}, { trackView: true });
    assert.equal(viewed.recipe.viewCount, 1);
    assert.equal(viewed.recipe.useCount, 0);
    assert.equal(r2.feedback('发消息', 'worked').recipe.successCount, 1);
    assert.equal(r2.get('发消息').recipe.useCount, 0);
    // Query miss with fallback returns best active app items; default library search stays exact.
    assert.equal(r2.search('微信', 'totally-unrelated-zz', 3).length, 0);
    const fb = r2.search('微信', 'totally-unrelated-zz', 3, { fallback: true });
    assert.equal(fb.length, 1); assert.equal(fb[0].matchedQuery, false); assert.ok(fb[0].viewCount >= 0);
    assert.equal(n2.activeCount('微信'), 12);
    const firstId = n2.getItems('微信').items[0].id;
    assert.equal(n2.feedback('微信', undefined, 'helpful', { noteId: firstId }).item.id, firstId);
    assert.equal(n2.remove('微信', undefined, { noteId: firstId }).ok, true);
    assert.equal(n2.remove('微信', 1, { noteId: firstId }).ok, false, 'stale ID cannot delete its successor');
    assert.equal(n2.feedback('微信', 1, 'stale', { noteId: firstId }).ok, false);
    assert.equal(n2.remove('微信').ok, false, 'missing selector is not a request to clear');
    assert.equal(n2.activeCount('微信'), 11);
    writeFileSync(join(v2, 'notes', 'old.json'), JSON.stringify({
      slug: 'stale-slug', app: 'Old', items: [{ text: 'legacy button' }, 'legacy text'],
    }));
    const legacyId = n2.getItems('Old').items[0].id;
    assert.equal(new AppNotes(v2).getItems('Old').items[0].id, legacyId);
    assert.equal(n2.remove('Old', 2, { noteId: legacyId }).ok, true);
    assert.deepEqual(n2.get('Old'), ['legacy text']);
    assert.equal(n2.remove('Old', undefined, { clearAll: true }).ok, true);
    assert.equal(n2.activeCount('Old'), 0);
    const legacyStepFile = join(v2, 'recipes', 'old-step-123.json');
    const unrelatedJson = join(v2, 'recipes', 'keep-other.json');
    writeFileSync(legacyStepFile, JSON.stringify({ goal: 'old', steps: ['step1'], createdAt: 1 }));
    writeFileSync(unrelatedJson, JSON.stringify({ name: 'x' }));
    assert.deepEqual(r2.legacyFiles(), ['old-step-123.json']);
    r2.list();
    assert.equal(existsSync(legacyStepFile), true, 'read operations must not auto-delete legacy files');
    assert.deepEqual(r2.pruneLegacy(), { ok: true, removed: 1, files: ['old-step-123.json'] });
    assert.equal(existsSync(legacyStepFile), false);
    assert.equal(existsSync(unrelatedJson), true);

    // Step 5.3: batched importMany eviction & external invalidation on RecipeLibrary.
    const capDir = join(dir, 'cap');
    mkdirSync(capDir, { recursive: true });
    const rCap = new RecipeLibrary(capDir, { maxKeep: 5 });
    const oldRecipesDir = join(capDir, 'recipes');
    mkdirSync(oldRecipesDir, { recursive: true });
    for (let i = 1; i <= 3; i += 1) {
      const slug = `old-${i}`;
      writeFileSync(join(oldRecipesDir, `${slug}.json`), JSON.stringify({
        name: slug,
        slug,
        app: 'Notepad',
        code: `// old ${i}`,
        updatedAt: 1000 + i,
      }));
    }
    const batch = [];
    for (let i = 1; i <= 8; i += 1) {
      batch.push({ name: `new-${i}`, app: 'Notepad', description: `batch ${i}`, code: `// new ${i}` });
    }
    const imp = rCap.importMany(batch);
    assert.equal(imp.ok, true);
    assert.equal(imp.imported, 8);
    assert.equal(rCap.count(), 5);
    assert.equal(rCap.list().length, 5);
    assert.equal(rCap.list().some((x) => x.slug.startsWith('old-')), false, 'older pre-existing recipes must be evicted first');
    const keptSlug = rCap.list()[0].slug;
    const extFile = join(oldRecipesDir, `${keptSlug}.json`);
    const extData = JSON.parse(readFileSync(extFile, 'utf8'));
    extData.description = 'external-updated-marker';
    extData.app = 'Calc';
    writeFileSync(extFile, JSON.stringify(extData, null, 2));
    assert.equal(rCap.search('Notepad', 'external-updated-marker').length, 0);
    assert.equal(rCap.search('Calc', 'external-updated-marker').length, 1);
    assert.equal(rCap.count(), 5);

    // Step 5.3: AppNotes defensive clone, zero-read cache hits, and external stat invalidation.
    const nCache = new AppNotes(capDir);
    assert.equal(nCache.save('Notepad', '使用 Ctrl+S 快速保存当前文档').ok, true);
    const itemsCopy = nCache.getItems('Notepad');
    itemsCopy.items[0].text = 'CORRUPTED';
    itemsCopy.notes[0] = 'CORRUPTED';
    itemsCopy.aliases.push('evil');
    const freshItems = nCache.getItems('Notepad');
    assert.equal(freshItems.items[0].text, '使用 Ctrl+S 快速保存当前文档');
    assert.equal(freshItems.notes[0], '使用 Ctrl+S 快速保存当前文档');
    assert.equal(freshItems.aliases.includes('evil'), false);
    assert.equal(nCache.search('Notepad', '快速保存').length, 1);
    const realRead = fs.readFileSync;
    let bodyReads = 0;
    fs.readFileSync = (...args) => { bodyReads += 1; return realRead.apply(fs, args); };
    syncBuiltinESMExports();
    try {
      bodyReads = 0;
      assert.equal(nCache.search('Notepad', '快速保存').length, 1);
      assert.equal(nCache.getItems('Notepad').notes.length, 1);
      assert.equal(bodyReads, 0, 'unchanged AppNotes search/getItems must not re-read file bodies');
    } finally {
      fs.readFileSync = realRead;
      syncBuiltinESMExports();
    }
    const noteFile = join(capDir, 'notes', `${freshItems.slug}.json`);
    const noteJson = JSON.parse(readFileSync(noteFile, 'utf8'));
    noteJson.items[0].text = '外部更新后的快捷键 Ctrl+Shift+S 另存为';
    noteJson.notes = [noteJson.items[0].text];
    noteJson.updatedAt = Date.now() + 1000;
    writeFileSync(noteFile, JSON.stringify(noteJson, null, 2));
    assert.equal(nCache.search('Notepad', '另存为').length, 1, 'external note edit must invalidate cache immediately');
  }finally{rmSync(dir,{recursive:true,force:true});}
}

export async function memoryToolChecks() {
  const dir = mkdtempSync(join(tmpdir(), 'yuping-mem-tools-'));
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools-mem' };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'dsh-stub://tools-mem') {
        return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const { registerMemoryTools } = await import(`../src/toolkit/memory-tools.js?t=${Date.now()}`);
    const notes = new AppNotes(dir), recipes = new RecipeLibrary(dir);
    notes.save('微信', '用 Ctrl+F 搜索会话联系人', { aliases: ['weixin'], kind: 'shortcut', tags: ['搜索'] });
    recipes.save({
      name: '微信发送',
      app: '微信',
      aliases: ['weixin', 'WeChat'],
      tags: ['消息'],
      description: '发送确认文字',
      code: 'await cua.pressKey("Enter")',
    });
    const tools = {};
    registerMemoryTools({ tools: { register: (def) => def } }, { notes, recipes }, (def) => {
      tools[def.name] = def;
      return () => {};
    });
    const toolSave=await tools.computer_note.execute({action:'save',app:'Fixture',aliases:'BenchHost',
      scene:'预览格式选择',kind:'popup',note:'独立弹窗里选择格式，核对预览中的选中项'});
    const [route]=JSON.parse(await tools.computer_note.execute({
      action:'search',app:'BenchHost.exe',query:'预览格式选择',
    })).matches;
    assert.equal(route.scene,'预览格式选择');
    assert.ok(toolSave.includes('noteId='+route.id));
    assert.equal(route.hits,0);
    const noteSearch = JSON.parse(await tools.computer_note.execute({
      action: 'search',
      app: 'Weixin.exe',
      query: '搜索',
    }));
    assert.equal(noteSearch.matches.length, 1);
    assert.equal(noteSearch.recipeCount, 1);

    const recSearch = JSON.parse(await tools.computer_recipe.execute({
      action: 'search',
      app: 'WeChat',
      query: '消息',
      includeCode: true,
    }));
    assert.equal(recSearch.matches.length, 1);
    assert.equal(recSearch.code, 'await cua.pressKey("Enter")');
    assert.deepEqual(recSearch.missingParams, []);
    assert.match(recSearch.inspectionOnly, /inspect before running/);

    const missSearch = JSON.parse(await tools.computer_note.execute({
      action: 'search', app: '微信', query: 'zz-no-such-keyword',
    }));
    assert.equal(missSearch.matches.length, 1, 'query miss falls back to best available app notes');
    assert.equal(missSearch.matches[0].matchedQuery, false);
    assert.ok(missSearch.matches[0].id, 'matches expose stable note ids');
    assert.equal(missSearch.recipeCount, 1);
    assert.equal(missSearch.recipesAvailable[0].name, '微信发送');

    const listed = JSON.parse(await tools.computer_note.execute({ action: 'list', app: '微信' }));
    const noteId = listed.matches[0].id;
    const idFeedback = await tools.computer_note.execute({
      action: 'feedback', app: '微信', noteId, outcome: 'helpful',
    });
    assert.match(idFeedback, /hits=1/);
    assert.match(await tools.computer_note.execute({ action: 'delete', app: '微信' }),
      /删除全部笔记请在插件详情页操作/);

    const viewed = await tools.computer_recipe.execute({ action: 'get', name: '微信发送' });
    assert.match(viewed, /已验证复用成功 0 次，查看\/取用 2 次/);
    const worked = await tools.computer_recipe.execute({ action: 'feedback', name: '微信发送', outcome: 'worked' });
    assert.match(worked, /已验证复用成功 1 次/);

    const hints = createMemoryHintTracker({ notes, recipes, now: () => 0 });
    const once = hints.decorate({ tree: '- [42/1] Window "Fixture"' },
      { agentId: 'a1', windowId: '1', appName: '微信', appId: 'app-id-1', aliases: ['weixin'] });
    assert.match(once.tree, /\[YuPing Memory: 1 note, 1 recipe saved for this app\./);
    assert.ok(!once.tree.includes('搜索会话联系人'), 'hint must never leak stored note text');
    assert.equal(hints.decorate(once, { agentId: 'a1', windowId: '1', appName: '微信', appId: 'app-id-1' }), once, 'hint appears once per TTL');
    const secondApp = hints.decorate({ tree: '- [42/1] Window "Fixture"' },
      { agentId: 'a1', windowId: '1', appName: '微信', appId: 'app-id-2', aliases: ['weixin'] });
    assert.match(secondApp.tree, /\[YuPing Memory: 1 note, 1 recipe saved for this app\./, 'distinct appId must not collide under the same appName');

    const fbMsg = await tools.computer_note.execute({
      action: 'feedback',
      app: 'weixin',
      index: 1,
      outcome: 'stale',
    });
    assert.match(fbMsg, /stale=true/);
    const afterStale = JSON.parse(await tools.computer_note.execute({
      action: 'search',
      app: '微信',
      query: '搜索',
    }));
    assert.equal(afterStale.matches.length, 0);
  } finally {
    hook.deregister();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function toolVisibilityChecks() {
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools-vis' };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'dsh-stub://tools-vis') {
        return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const { publishScopedTools } = await import(`../src/toolkit/tool-visibility.js?t=${Date.now()}`);
    let includeProvider;
    const providerController = new AbortController();
    let providerState = { ready: true, signal: providerController.signal };
    let snapshotCalls = 0;
    let revokeMidCall = false;
    let releaseBody;
    const ctx = {
      get: () => undefined,
      emit: () => {},
      on: () => () => {},
      tools: {
        include(p) { includeProvider = p; return () => {}; },
        get(name, agent) { return includeProvider.get(name, agent); },
        getRegistration(name, agent) { return includeProvider.get(name, agent); },
      },
    };
    const defs = new Map();
    for (const name of [
      'computer_find', 'computer_wait', 'computer_parse', 'computer_annotate',
      'computer_screen', 'computer_popup', 'computer_mouse', 'computer_note', 'computer_recipe',
    ]) {
      defs.set(name, {
        name,
        async execute() {
          if (revokeMidCall) {
            const p = new Promise((resolve) => { releaseBody = resolve; });
            await p;
          }
          return `ok:${name}`;
        },
      });
    }
    const vis = publishScopedTools(ctx, defs, {
      store: { multiPointer: true },
      windowGainProvider: {
        snapshot() {
          snapshotCalls += 1;
          return providerState;
        },
        subscribe: () => () => {},
      },
    });
    const session = { id: 's1' };
    const agent = { id: 'a1', session, disposed: false };
    const exec = { agent };
    const entry = includeProvider.get('computer_use_capability', agent);
    const loadRes = await entry.execute({ group: 'expert' }, exec);
  assert.match(loadRes, /Requested expert/);

    snapshotCalls = 0;
    const all = includeProvider.getAll(agent);
    assert.equal(all.length, 10, 'entry + all 9 gain tools should be exposed in expert mode');
    assert.equal(snapshotCalls, 1, `getAll() must snapshot provider at most once, got ${snapshotCalls}`);

    // Post-await revocation must still withhold the result even without extra reconcile calls.
    const findTool = includeProvider.get('computer_find', agent);
    assert.equal(await findTool.execute({}, exec), 'ok:computer_find');
    revokeMidCall = true;
    const pending = findTool.execute({}, exec);
    providerState = { ready: false, signal: new AbortController().signal };
    providerController.abort();
    releaseBody?.();
    assert.match(await pending, /^\[CAPABILITY_CHANGED\]/);
    vis.dispose();
  } finally {
    hook.deregister();
  }
}

if(process.argv[1] && new URL(import.meta.url).pathname.endsWith('/'+process.argv[1].split(/[\\/]/).pop())) {
  promptScopeChecks();memorySearchChecks();await memoryToolChecks();await toolVisibilityChecks();console.log('PASS scoped prompt, explicit local memory retrieval and stable safety prefix');
}
