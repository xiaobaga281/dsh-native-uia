// Recalculate the persisted, scoped foreground evidence. This program never opens a window or replays input.
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const args=process.argv.slice(2), phase=args.includes('--intermediate')?'intermediate':'final';
const path=name=>new URL(name,import.meta.url), sha=b=>createHash('sha256').update(b).digest('hex');
const assert=(ok,n)=>{if(!ok)throw Error('invalid evidence: '+n)};
const report=JSON.parse(await readFile(path('./foreground-'+phase+'.json'),'utf8'));
assert(report.file==='foreground-'+phase+'-attempts.jsonl','known records path');
const raw=await readFile(path('./'+report.file));assert(sha(raw)===report.fileSha256,'attempts SHA-256');
const rows=raw.toString('utf8').trimEnd().split('\n').map(JSON.parse),keys=new Set(),seqs=new Set(),sums={};
const origin=report.scope.origin,reference=rows.find(r=>r.case==='canvas_ocr'&&r.round===1)?.scopedVision.markedSha256;
for(const r of rows){
 const k=r.case,round=r.round,q=r.lastPageReceipt,identity=k+'#'+round;assert(!keys.has(identity)&&Number.isInteger(round)&&round>=1&&round<=10,identity);keys.add(identity);assert(Number.isInteger(r.seq)&&!seqs.has(r.seq),'unique reset '+identity);seqs.add(r.seq);
 let confirmed=false,negative=false;
 const base=Boolean(r.dispatch&&!r.officialException&&r.freshTreeCompletion&&q?.ok===true&&q.seq===r.seq);
 if(k==='canvas_uia'||k==='vlist_initial'){negative=r.hasScopedDocument===true&&r.directControlAbsent===true&&!r.dispatch&&r.receiptCount===0}
 else if(k==='richtext_type'||k==='richtext_setvalue'){
   confirmed=base&&q.name==='richtext'&&r.pageStatus==='RICHTEXT_SUCCESS'&&r.inputEvents>0&&r.originalBold==='已存在的粗体文字'&&r.editorReceivedExactAppendedMarker&&r.treeSawMarkerInSameEditor&&r.originalBodyRetained;
   negative=k==='richtext_setvalue'&&!confirmed&&r.dispatch&&r.editorReceivedExactAppendedMarker&&r.treeSawMarkerInSameEditor&&!r.originalBold&&r.inputEvents===0&&!r.originalBodyRetained&&r.receiptCount===0
 }else if(k==='iframe_same'||k==='iframe_cross'){
   const got=q?.detail?.replace(/^origin /,'');
   confirmed=base&&q.name===k&&r.pageStatus==='IFRAME_SUCCESS'&&r.originMatchesRoute&&(k==='iframe_same'?got===origin:typeof got==='string'&&new URL(got).hostname==='localhost'&&got!==origin)
 }else if(k==='shadow_open'||k==='shadow_closed')confirmed=base&&q.name===k&&r.pageStatus==='SHADOW_SUCCESS';
 else if(k==='vlist_after_scroll')confirmed=base&&r.receiptCount===1&&q.item===250&&r.item===250&&r.targetRow===250&&r.found&&r.wheelSteps>0&&r.lastScrollTop>0&&r.pageStatus==='VLIST_SUCCESS';
 else if(k==='canvas_ocr'){
   const v=r.scopedVision;
   confirmed=base&&r.receiptCount===1&&q.name==='canvas'&&r.pageStatus==='CANVAS_SUCCESS'&&v.fresh===true&&v.onlyObservation===true&&v.uniqueExact===true&&v.samePointInSecondImage===true&&v.point.length===2&&v.point.every(n=>Number.isInteger(n)&&n>=0&&n<=999)&&v.size.every(n=>Number.isInteger(n)&&n>0)&&/^[0-9a-f]{64}$/.test(v.markedSha256)&&(v.realVisualCheck==='direct-frame-review'||v.realVisualCheck==='exact-byte-match-to-actually-viewed-reference'&&v.markedSha256===reference)
 }else throw Error('unknown route '+k);
 assert(!!confirmed===r.verifiedBusinessComplete,identity+' independently derived business result');assert(!!negative===(r.assessed==='expected-negative'),identity+' negative control');
 const t=sums[k]??={n:0,verified:0,negative:0};t.n++;t.verified+=Number(!!confirmed);t.negative+=Number(!!negative);
}
assert(Object.keys(sums).length===10,'10 routes');for(const[k,s]of Object.entries(sums)){const q=report.coverage[k];assert(q&&q.executed===s.n&&q.verifiedBusinessComplete===s.verified&&q.expectedNegatives===s.negative,k+' independently recalculated coverage');if(phase==='final')assert(s.n===10,k+' final N=10')}
const confirmed=Object.values(sums).reduce((s,x)=>s+x.verified,0),negatives=Object.values(sums).reduce((s,x)=>s+x.negative,0);assert(report.started===rows.length&&report.confirmedBusinessComplete===confirmed&&report.expectedNegatives===negatives&&report.otherFailures===rows.length-confirmed-negatives,'totals');
if(args.includes('--check-worktree')){for(const [f,d] of Object.entries(report.loadedSourceSha256)){assert(f==='src/virtual-list.js'||f==='kernel/cua/lib/bridge.js','source file');assert(sha(await readFile(path('../../'+f)))===d,'worktree SHA-256 of '+f)}}
console.log(JSON.stringify({phase,attempts:rows.length,businessCompleted:confirmed,expectedNegatives:negatives,otherFailures:rows.length-confirmed-negatives,contentSha256:sha(raw),result:'PASS'}));
