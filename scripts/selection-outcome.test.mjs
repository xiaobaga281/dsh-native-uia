
import assert from 'node:assert/strict';
import {connectCua} from '../kernel/cua/lib/bridge.js';

// Exercise existing public CUA, not a new product helper. UIA and independent
// business event log are synthetic receivers; this is NOT a desktop acceptance.
const capabilities={platform:'windows',permissions:{accessibility:true,screenRecording:false},appLevelAccessibility:false,systemInput:false,keyboard:['window'],sessionLocked:false,methods:[],coordinateSpace:'screenshot-pixels',browser:false};
const rowRE=/^\s*-\s+\[([^\]]+)\]\s+(\w+)\s+(.*)$/u;
const exact=(tree,role,name)=>tree.split('\n').flatMap(line=>{
 const match=rowRE.exec(line);
 if(match?.[2]!==role)return [];
 const q=/"(?:[^"\\]|\\.)*"/u.exec(match[3]);
 if(!q || /=\s*$/u.test(match[3].slice(0,q.index)))return [];
 return JSON.parse(q[0])===name?[{id:match[1],text:match[3]}]:[];
});
async function run(kind='inline',fault='none'){
 const id='app';
 // Distinct receiver state and commit counts. All operations are on simulated windows.
 const business={left:{value:'initial-L',events:[]},right:{value:'initial-R',events:[]}};
 const roots={31:'left',32:'right'};
 const rpc=[], snapshots=new Map(), expanded=new Map(), highlight=new Map();
 let seq=0;
 const appInfo={appHandle:id,name:'SyntheticFixture',running:true};
 const windows=()=>Object.keys(roots).map(windowId=>({windowId,appName:'SyntheticFixture',title:'Identical document',bounds:{x:20,y:20,width:700,height:500},isOnScreen:true,onCurrentSpace:null}));
 function tree(win){
  const key=roots[win];const open=expanded.get(win)===true;
  const cbId='7/'+win+'/'+(open?22:11);
  const base=['- [7/'+win+'/1] Window "Identical document"','  - ['+cbId+'] ComboBox expanded='+open+' "Choice" = '+JSON.stringify(business[key].value)+' patterns=[ExpandCollapse, Selection]'];
  if(open){
   if(kind==='inline') base.push('    - [7/'+win+'/81] ListItem "Alpha" selected='+String(highlight.get(win)==='a')+' helpText="Target"');
   else base.push('    - [7/'+win+'/6] List "Expanded choices" patterns=[Selection]');
   const indent=kind==='inline'?'    ':'      ';
   base.push(indent+'- [7/'+win+'/82] ListItem "Target" selected='+String(highlight.get(win)==='b'));
   if(fault==='duplicate')base.push(indent+'- [7/'+win+'/83] ListItem "Target" selected=false');
  }
  return base.join('\n');
 }
 const cua=connectCua(()=>async({method,params:p})=>{
    if(method==='getCapabilities')return capabilities;
    if(method==='getApp')return appInfo;
    if(method==='listWindows'){assert.equal(p.appHandle,id);return windows();}
    rpc.push({method,p});assert.equal(p.appHandle,id);assert(roots[p.windowId]);
    if(method==='getState'){
     const snapshotId='obs-'+(++seq);snapshots.set(p.windowId,snapshotId);
     return {appHandle:id,windowId:p.windowId,snapshotId,tree:tree(p.windowId),windows:windows(),truncated:false,hasUnreadableElements:false};
    }
    assert.equal(p.snapshotId,snapshots.get(p.windowId),'fresh snapshot for the same window');
    if(method==='listActions'){
      if(p.elementId==='7/'+p.windowId+'/11')return ['ExpandCollapse.Expand'];
      if(p.elementId==='7/'+p.windowId+'/82')return ['SelectionItem.Select'];
      return [];
    }
    assert.equal(method,'performAction','no click / setValue fallback');
    if(p.action==='ExpandCollapse.Expand'){
      assert.equal(p.elementId,'7/'+p.windowId+'/11');expanded.set(p.windowId,true);
    }else{
      assert.equal(p.action,'SelectionItem.Select');assert.equal(p.elementId,'7/'+p.windowId+'/82');
      // An accepted pattern call can move the highlight without a business commit.
      highlight.set(p.windowId,'b');
      if(fault==='unknown')return {dispatched:false,effectStatus:'unknown'};
      if(fault!=='highlightOnly'){
       const k=roots[p.windowId];business[k].value='key-B';business[k].events.push('key-B');expanded.set(p.windowId,false);
      }
    }
    return {dispatched:true,effectStatus:'dispatched_unverified'};
 });
 const app=await cua.getApp('Exact fixture',{runningOnly:true});
 assert.equal((await app.getWindows()).length,2);
 const win=await app.getWindow('31'), other=await app.getWindow('32');
 let status='unverified';
 const before=await win.getAccessibilityTree({showDiff:false,details:true});
 const otherBefore=await other.getAccessibilityTree({showDiff:false,details:true});
 const [combo]=exact(before,'ComboBox','Choice');
 assert(combo);assert((await win.listActions(combo.id)).includes('ExpandCollapse.Expand'));
 assert.equal((await win.performAction(combo.id,'ExpandCollapse.Expand')).dispatched,true);
 const view=await win.waitForTree(s=>!s.truncated&&!s.hasUnreadableElements&&!s.superseded && s.tree.includes('expanded=true'),
  {showDiff:false,details:true,timeoutMs:300});
 assert(view.matched);
 let options=exact(view.value.tree,'ListItem','Target');
 if(options.length!==1)status='ambiguous';
 else {
  const target=options[0];assert((await win.listActions(target.id)).includes('SelectionItem.Select'));
  const receipt=await win.performAction(target.id,'SelectionItem.Select');
  const after=await win.waitForTree(s=>!s.truncated&&!s.hasUnreadableElements&&!s.superseded &&
    exact(s.tree,'ComboBox','Choice').some(x=>x.text.includes('= "key-B"')),
    {showDiff:false,details:true,timeoutMs:220});
  if(receipt.effectStatus==='unknown')status='unknown';
  else if(after.matched && business.left.value==='key-B' && business.left.events.length===1)status='committed';
  else status='unverified';
 }
 const otherAfter=await other.getAccessibilityTree({showDiff:false,details:true});
 assert.equal(otherBefore,otherAfter,'other same-app document must not change');
 assert.equal(business.right.value,'initial-R');assert.equal(business.right.events.length,0);
 const selectCalls=rpc.filter(x=>x.method==='performAction'&&x.p.action==='SelectionItem.Select');
 assert.equal(selectCalls.length,fault==='duplicate'?0:1);
 assert.equal(business.left.events.length,fault==='none'?1:0);
 assert.equal(status,fault==='none'?'committed':fault==='duplicate'?'ambiguous':fault==='unknown'?'unknown':'unverified');
 return {kind,fault,status,commits:business.left.events.length,nontarget:business.right.events.length,selectCalls:selectCalls.length};
}
let n=0;
for(const kind of ['inline','nestedList']){
 for(let i=0;i<10;i++){console.log('PASS',JSON.stringify(await run(kind)));n++;}
 for(const fault of ['duplicate','highlightOnly','unknown']){
  console.log('PASS',JSON.stringify(await run(kind,fault)));n++;
 }
}
console.log('selection outcome '+n+'/'+n+' synthetic public CUA receiver checks, no real GUI or business actions');
