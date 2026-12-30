// PTC convenience only: the caller's window owns every observation and wheel dispatch.
// A visible match locates an element in the latest tree; it does not select it.
const row = /^(\s*)-\s+\[([^\]\r\n]+)\]\s+(\w+)(.*)$/u;
const quoted = /"(?:[^"\\]|\\.)*"/u;
const ownerRoles = new Set(['List','ListBox','Tree','Table','DataGrid','Grid','Menu','ComboBox']);

// rc.1 quotes pattern names. Match the entire native field before removing
// data strings so labels, help text and escaped quotes cannot supply flags.
const dataOrPatterns = /"(?:[^"\\]|\\.)*"|(?:^|\s)patterns=\[("[A-Za-z0-9]+"(?:, *"[A-Za-z0-9]+")*)\](?=\s|$)/gu;
function nativeFlags(tail) {
  return tail.replace(dataOrPatterns, (_, names) =>
    names === undefined ? '' : ' patterns=[' + names.replaceAll('"','') + ']');
}
function advertisedPatterns(flags) {
  const matches=flags.match(/(?:^|\s)patterns=/gu);
  if (matches?.length!==1) return [];
  const names=/(?:^|\s)patterns=\[([A-Za-z0-9]+(?:, *[A-Za-z0-9]+)*)\](?=\s|$)/u.exec(flags)?.[1];
  return names ? names.split(/, */u) : [];
}
const boundsField = /(?:^|\s)bounds=\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\](?=\s|$)/u;
function bounds(flags) {
  const m = boundsField.exec(flags);
  if (!m) return;
  const b = m.slice(1).map(Number);
  if (b.every(Number.isFinite)) return b;
}
// Only compare bounds from the same provider tree. The owner's rectangle is
// an outer limit, not necessarily its viewport (it can be the layout extent).
function intersection(a,b) {
  if (!a || !b) return a ?? b;
  const x=Math.max(a[0],b[0]), y=Math.max(a[1],b[1]);
  return [x,y,Math.max(0,Math.min(a[0]+a[2],b[0]+b[2])-x),Math.max(0,Math.min(a[1]+a[3],b[1]+b[3])-y)];
}
const area = b => !b || b[2]>0 && b[3]>0;
// Read only explicit fields of the current native row (quoted data removed).
// The selected flag is an observation, not completion of activation or a write.
function selectionEvidence(flags,patterns) {
  const result={};
  const top=flags.replace(/\[[^\]\r\n]*\]/gu,'');
  const selected=[...top.matchAll(/(?:^|\s)selected=([^\s]*)(?=\s|$)/gu)];
  if (selected.length===1 && ['true','false'].includes(selected[0][1])) result.selected=selected[0][1]==='true';
  if (patterns.includes('SelectionItem'))
    result.pattern='SelectionItem';
  return Object.keys(result).length ? result : undefined;
}
// Native WindowInfo.bounds and detailed UIA bounds are global physical pixels.
// Only a uniquely matching observation's window limits this view.
function windowViewport(state) {
  const matches=state.windows?.filter(w=>w.windowId===state.windowId) ?? [];
  if (matches.length!==1) return;
  const b=matches[0].bounds;
  if (!b) return;
  const r=[b.x,b.y,b.width,b.height];
  if (r.every(Number.isFinite) && r[2]>=0 && r[3]>=0) return r;
}
function scan(state, o, identity) {
  if (state.superseded) return {status:'observation_changed'};
  if (state.truncated || state.hasUnreadableElements) return {status:'incomplete_tree'};
  const {tree} = state;
  const chain = Array.isArray(o.container) ? o.container : [o.container], leaf = chain.at(-1);
  const rows = [], stack = [];
  for (const line of tree.split(/\r?\n/u)) {
    const r = row.exec(line);
    if (!r) continue;
    const [, indent, id, role, tail] = r, depth = indent.length, q = quoted.exec(tail);
    let name = '';
    if (q && !/=\s*$/u.test(tail.slice(0,q.index))) {
      try { name = JSON.parse(q[0]); } catch { return { status:'unreadable_view' }; }
    }
    while (stack.length && stack.at(-1).depth >= depth) stack.pop();
    // Ignore all quoted data (including a value or description), not trailing flags.
    const flags = nativeFlags(tail);
    const patterns=advertisedPatterns(flags), scrollView=patterns.includes('Scroll');
    const parent=stack.at(-1), scrollAncestor=parent?.scrollView ? parent : parent?.scrollAncestor;
    const n = {depth,id,role,name,parent,scrollAncestor, scrollView, offscreen:/(?:^|\s)(?:isOffscreen=true|offscreen(?:=true)?)(?=\s|$)/iu.test(flags)};
    if (role === leaf.role || role === o.role || role === 'Window' || scrollView || (leaf.role === 'ComboBox' && (role === 'List' || role === 'ListBox'))) n.box = bounds(flags);
    if (role===o.role && name===o.name) n.selection=selectionEvidence(flags,patterns);
    if (n.parent?.offscreen) n.offscreen = true;
    rows.push(n); stack.push(n);
  }
  const path = n => {
    const branch = [];
    for (let p = n; p; p = p.parent) branch.push([p.role,p.name]);
    return JSON.stringify(branch);
  };
  // Resolve the requested ancestry inside this window, never a snapshot-local ID.
  const owners = rows.filter(n => {
    if (n.role !== leaf.role || n.name !== leaf.name) return false;
    if (identity) return path(n) === identity;
    let p = n.parent;
    for (let j = chain.length-2; j >= 0; j--) {
      while (p && !(p.role === chain[j].role && p.name === chain[j].name)) p = p.parent;
      if (!p) return false;
      p = p.parent;
    }
    return true;
  });
  if (owners.length > 1) return {status:'ambiguous_container'};
  if (!owners.length) return {status:identity ? 'container_changed' : 'container_missing'};
  const anchor = owners[0], scope = identity ?? path(anchor);
  const frame=windowViewport(state);
  let parentClip=frame, missingViewport=false;
  // A supported ScrollPattern is viewport evidence even if the provider calls
  // the control Other. Do not clip to arbitrary Group/Other layout rectangles.
  for (let p=anchor.parent;p;p=p.parent) {
    if (p.role==='Window' || p.scrollView) parentClip=intersection(parentClip,p.box);

    if (p.scrollView && !p.box) missingViewport=true;
  }
  const clip=intersection(anchor.box,parentClip);
  if (anchor.offscreen || !area(clip)) return {status:'container_offscreen'};
  // Scroll capability proves clipping geometry, not an independent collection:
  // some providers put all rows under an anonymous scroll presenter. Only
  // recognized nested collection owners retain the pre-existing exclusion.
  const anchorViewport={rect:clip,missing:missingViewport,key:null};
  const viewportCache=new Map();
  const viewportFor=(n,comboList)=>{
    const first=n.scrollAncestor;
    if (comboList && (!first || first.depth<=comboList.depth)) {
      let v=viewportCache.get(comboList);
      if (!v) {
        v={rect:intersection(comboList.box,parentClip),missing:missingViewport || !comboList.box,key:path(comboList)};
        viewportCache.set(comboList,v);
      }
      return v;
    }
    if (!first || first.depth<=anchor.depth) return anchorViewport;
    let v=viewportCache.get(first);
    if (!v) {
      let rect=comboList ? intersection(comboList.box,parentClip) : clip;
      let missing=missingViewport || (comboList ? !comboList.box : false);
      for (let p=first;p && p.depth>(comboList ? comboList.depth : anchor.depth);p=p.scrollAncestor) {
        rect=intersection(rect,p.box);
        missing ||= !p.box;
      }
      v={rect,missing,key:path(first)};
      viewportCache.set(first,v);
    }
    return v;
  };
  let skipDepth, activeComboList, hit, hitViewport, matches = 0, commonViewport;
  let mixedViewports=false;
  const names = [], boxes = [];
  for (let i = rows.indexOf(anchor) + 1; i < rows.length; i++) {
    const n = rows[i];
    if (n.depth <= anchor.depth) break;
    if (activeComboList && n.depth <= activeComboList.depth) activeComboList = undefined;
    if (skipDepth !== undefined && n.depth > skipDepth) continue;
    skipDepth = undefined;
    const comboList = anchor.role === 'ComboBox' && (n.role === 'List' || n.role === 'ListBox') && n.parent === anchor;
    if (comboList) activeComboList = n;
    if ((ownerRoles.has(n.role) && !comboList) || n.offscreen) { skipDepth = n.depth; continue; }
    if (n.role!==o.role) continue;
    const b=n.box, a=anchor.box, v=viewportFor(n, activeComboList);
    if (!area(intersection(b,v.rect))) continue;
    if (!commonViewport) commonViewport=v;
    else if (commonViewport!==v) mixedViewports=true;
    names.push(n.name);
    boxes.push(a && b ? [b[0]-a[0], b[1]-a[1], b[2], b[3]] : null);
    if (n.name === o.name) { hit = n; hitViewport=v; matches++; }
  }
  // Only the new optional edge correction needs a persisted presentation proof.
  // Ordinary lookup keeps existing scope/visibility semantics. Count *all*
  // observed same-collection items, including descendants of hidden wrappers;
  // never choose another presenter merely because its name/geometry matches.
  function correctionOwnerProof(item) {
    if (o.deltaLinesY!=='autoDown' && o.deltaLinesY!=='autoUp') return;
    let allMatches=0;
    for (const n of rows) {
      if (n.role!==o.role || n.name!==o.name) continue;
      let p=n.parent;
      while (p && p!==anchor && (!ownerRoles.has(p.role) || (anchor.role==='ComboBox' && (p.role==='List' || p.role==='ListBox') && p.parent===anchor))) p=p.parent;
      if (p===anchor) allMatches++;
    }
    if (allMatches!==1) return;
    // Preserve actual collection/ancestor RuntimeIds and the explicit
    // ScrollPattern presenter chain, not a recyclable target row RuntimeId.
    const stable=[];
    for (let p=item.parent;p;p=p.parent) {
      if (p.depth<=anchor.depth || p.scrollView) stable.push(p);
    }
    if (!stable.includes(anchor)) return;
    const ids=new Map(stable.map(p=>[p.id,0]));
    const paths=new Map(stable.map(p=>[path(p),0]));
    if (ids.size!==stable.length || paths.size!==stable.length) return;
    for (const n of rows) {
      if (ids.has(n.id)) ids.set(n.id,ids.get(n.id)+1);
      if (stable.some(p=>p.role===n.role && p.name===n.name)) {
        const key=path(n);
        if (paths.has(key)) paths.set(key,paths.get(key)+1);
      }
    }
    if ([...ids.values(),...paths.values()].some(count=>count!==1)) return;
    return JSON.stringify(stable.map(p=>[p.id,path(p)]));
  }
  let found;
  if (matches > 1) return { status:'ambiguous_item' };
  if (matches === 1) {
    const b=hit.box, {rect:r,missing,key}=hitViewport;
    if (!b || !anchor.box || !r || missing) return {status:'target_geometry_unavailable'};
    const cx=b[0]+b[2]/2, cy=b[1]+b[3]/2;
    const centered=cx>r[0] && cx<r[0]+r[2] && cy>r[1] && cy<r[1]+r[3];
    // A correction is only for a vertical edge, not a clipped horizontal item
    // or a viewport with missing geometry. It must follow the chosen direction.
    const proof=correctionOwnerProof(hit);
    // Only the same uniquely observed official window frame can supply a global
    // point for the explicit pointer route. It remains a geometric candidate.
    const ix=Math.floor(cx), iy=Math.floor(cy);
    const int32=v=>Number.isInteger(v) && v>=-2147483648 && v<=2147483647;
    const screenPoint=o.physicalScreenPoint && centered && frame && [...frame,frame[0]+frame[2],frame[1]+frame[3],ix,iy].every(int32) &&
      frame[2]>0 && frame[3]>0 && ix>b[0] && ix<b[0]+b[2] && iy>b[1] && iy<b[1]+b[3] &&
      ix>r[0] && ix<r[0]+r[2] && iy>r[1] && iy<r[1]+r[3] &&
      ix>=frame[0] && ix<frame[0]+frame[2] && iy>=frame[1] && iy<frame[1]+frame[3] ?
      {x:ix,y:iy,windowBounds:{x:frame[0],y:frame[1],width:frame[2],height:frame[3]}} : undefined;
    const edgeDirection=proof && cx>r[0] && cx<r[0]+r[2] && b[2]>0 && b[3]>0
      ? cy>=r[1]+r[3] ? -1 : cy<=r[1] ? 1 : 0 : 0;
    found={status:'candidate', elementId:hit.id, centered, stamp:JSON.stringify([hit.id,b,r,key,screenPoint?.windowBounds]),
      snapshotId:state.snapshotId, revealProof:state.revealProof, correctionProof:proof, edgeDirection,
      selection:hit.selection,screenPoint};
  }
  if (!names.length) return { status:'no_visible_items' };
  // A stable, shared viewport is required for geometry-based progress or a
  // larger adaptive wheel. Distinct presenters are not one ordered viewport.
  const r=commonViewport.rect;
  const viewport=anchor.box && r && !commonViewport.missing && !mixedViewports ? [r[0]-anchor.box[0],r[1]-anchor.box[1],r[2],r[3]] : null;
  return { names, scope, boxes, anchor:anchor.box, viewport, viewportKey:viewport ? commonViewport.key : null, ...found };
}

// An overlapping ordered range with a unique anchor and a newly exposed edge is
// stronger evidence than different runtime IDs, changed bounds, or a whole-tree diff.
function advances(old, fresh, down) {
  const a = down ? old : fresh, b = down ? fresh : old;
  const i = a.indexOf(b[0]);
  if (i <= 0 || a.lastIndexOf(b[0]) !== i || b.lastIndexOf(b[0]) !== 0) return false;
  const n = a.length - i;
  if (n >= b.length || !a.slice(i).every((name,j) => name === b[j])) return false;
  const prior = new Set(old);
  return (down ? fresh.slice(n) : fresh.slice(0,i)).some(name => name && !prior.has(name));
}
const inside = (r,p) => !!r && !!p && r[0]>=p[0]-1 && r[1]>=p[1]-1 && r[0]+r[2]<=p[0]+p[2]+1 && r[1]+r[3]<=p[1]+p[3]+1;
// Horizontal wheels usually keep the same rows and only move them along x. Progress needs a
// consistent x shift inside the same viewport (or, when columns enter/leave, the name-order
// advance in the wheel's direction); a plain names-only comparison would misread it as no progress.
function horizontalAdvance(old, fresh, positive) {
  if (!old || !fresh || old.viewportKey !== fresh.viewportKey || !old.names?.length || !fresh.names?.length) return false;
  const oldIndex = new Map();
  old.names.forEach((name, i) => { if (!name) return; if (oldIndex.has(name)) oldIndex.set(name, -1); else oldIndex.set(name, i); });
  let moved = 0, low = Infinity, high = -Infinity;
  for (let i = 0; i < fresh.names.length; i++) {
    const name = fresh.names[i], j = oldIndex.get(name);
    if (j === undefined || j < 0) continue;
    const p = old.boxes[j], q = fresh.boxes[i];
    if (!p || !q || !inside(p, old.viewport) || !inside(q, fresh.viewport)) continue;
    if (Math.abs(p[1]-q[1]) > 1 || Math.abs(p[2]-q[2]) > 1 || Math.abs(p[3]-q[3]) > 1) return false;
    const d = q[0] - p[0];
    if (Math.abs(d) < 1) continue;
    if ((d > 0) !== positive) return false;
    low = Math.min(low, d); high = Math.max(high, d); moved++;
  }
  if (moved >= 1 && high - low <= 1) return true;
  return advances(old.names, fresh.names, !positive);
}
// A wheel may move less than one rendered row. Compare multiple uniquely named,
// fully visible rows relative to their own container, not to the desktop or to IDs.
function subrowAdvance(old, fresh, down) {
  const a=old.anchor, b=fresh.anchor;
  if (!a || !b || old.viewportKey!==fresh.viewportKey || old.names.length !== fresh.names.length || !old.names.every((s,i)=>s===fresh.names[i]) ||
      Math.abs(a[2]-b[2])>1 || Math.abs(a[3]-b[3])>1) return false;
  const counts=new Map();
  for (const s of old.names) counts.set(s,(counts.get(s)??0)+1);
  let low=Infinity, high=-Infinity, count=0;
  for (let i=0;i<old.names.length;i++) {
    const p=old.boxes[i], q=fresh.boxes[i];
    if (!inside(p,old.viewport) || !inside(q,fresh.viewport) || !old.names[i] || counts.get(old.names[i])!==1) continue;
    if ([0,2,3].some(k=>Math.abs(p[k]-q[k])>1)) return false;
    const d=(q[1]-p[1])*(down?-1:1);
    if (d<1 || d>=b[3]) return false;
    low=Math.min(low,d); high=Math.max(high,d); count++;
  }
  return count>=2 && high-low<=1;
}
// Measure physical row motion, not the number embedded in a name or a wheel receipt.
// Only a dense, consistently sized column is used to predict a larger next step.
function rowMotion(old, fresh, down) {
  const v=fresh.viewport, a=old.viewport;
  if (!v || !a || old.viewportKey!==fresh.viewportKey || v.some((x,i)=>Math.abs(x-a[i])>1) ||
      new Set(old.names).size!==old.names.length || new Set(fresh.names).size!==fresh.names.length) return;
  const oldIndex=new Map(old.names.map((s,i)=>[s,i]));
  let low=Infinity, high=0, count=0, last=-1, firstY=Infinity, endY=-Infinity, height=0, dense=true;
  for (let i=0;i<fresh.names.length;i++) {
    const q=fresh.boxes[i], j=oldIndex.get(fresh.names[i]);
    if (!q || q[2]<=0 || q[3]<=0) return;
    if (i && (Math.abs(q[1]-endY)>2 || Math.abs(q[0]-fresh.boxes[0][0])>1 ||
        Math.abs(q[3]-fresh.boxes[0][3])>2)) dense=false;
    firstY=Math.min(firstY,q[1]); endY=q[1]+q[3]; height=Math.max(height,q[3]);
    if (j===undefined || !fresh.names[i]) continue;
    const p=old.boxes[j];
    if (j<=last || !p || [0,2,3].some(k=>Math.abs(p[k]-q[k])>1)) return;
    last=j;
    const d=(p[1]-q[1])*(down?1:-1);
    if (d<1 || d>=v[3]) return;
    low=Math.min(low,d); high=Math.max(high,d); count++;
  }
  if (count<2 || high-low>1) return;
  // Bound the span by *measured* visible rows as well as the clipped viewport:
  // an owner can report its whole content extent, not its real client height.
  const span=Math.min(endY,v[1]+v[3])-Math.max(firstY,v[1]);
  return {distance:high, travel:dense ? Math.max(0,span-2*height) : 0};
}
const key = v => JSON.stringify([v.names,v.boxes.map(b=>b && [Math.round(b[0]),Math.round(b[1])])]);

/** Locate, never click. Official scroll uses normalized thousandths; an explicit bound pointer uses physical window pixels. */
export async function revealListItem(win, opts, readTree, waitForObservation) {
  const o = {...opts,physicalScreenPoint:win.physicalScreenPoint===true}, {container, role, name, x, y, normalized = true, deltaLinesX = 0, deltaLinesY = -1, maxSteps = 48, maxDepth, maxElements, pointerId} = o;
  const boundPointer = pointerId !== undefined;
  if (boundPointer && (typeof pointerId !== 'string' || !pointerId || pointerId.trim() !== pointerId || pointerId.length > 128 || normalized !== false)) throw new TypeError('revealListItem pointerId requires an existing bound pointer and normalized:false with window-local physical pixels');
  if (o.moveBy !== undefined) throw new TypeError('revealListItem moveBy: Only mouseMove accepts moveBy');
  if (o.relative !== undefined) throw new TypeError('revealListItem relative: Use normalized instead of relative for window coordinates');
  const adaptive=deltaLinesY==='autoDown' || deltaLinesY==='autoUp';
  const validDx = Number.isInteger(deltaLinesX) && Math.abs(deltaLinesX) <= 10;
  const chain = Array.isArray(container) ? container : [container];
  if (!chain.length || chain.some(c => !c || typeof c.role !== 'string' || !c.role || typeof c.name !== 'string') ||
      typeof role !== 'string' || !role ||
      typeof name !== 'string' || !name || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 ||
      (boundPointer ? x > 2147483647 || y > 2147483647 : normalized !== true || x > 999 || y > 999) ||
      !validDx ||
      (!adaptive && (!Number.isInteger(deltaLinesY) || (deltaLinesY === 0 && deltaLinesX === 0) || Math.abs(deltaLinesY)>10)) ||
      (maxDepth !== undefined && (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 100)) ||
      (maxElements !== undefined && (!Number.isInteger(maxElements) || maxElements < 10 || maxElements > 10000)) ||
      !Number.isInteger(maxSteps) || maxSteps < 0 || maxSteps > 128) throw new TypeError('Expected a container role/name, item role, exact name and a valid normalized (0..999) or explicitly bound physical scroll point; maxSteps: 0..128; maxDepth: 1..100; maxElements: 10..10000.');
  // Native traversal omits Menu descendants by default; an explicit menu
  // target needs that existing read option, not an extra input or tool.
  const menus=role==='MenuItem' || chain.some(c=>c.role==='Menu' || c.role==='MenuBar');
  const read = () => readTree({details:true, showDiff:false,...menus && {includeMenus:true},
    ...(maxDepth !== undefined && {maxDepth}), ...(maxElements !== undefined && {maxElements})});
  let view = scan(await read(), o);
  const identity = view.scope, seen = new Set(), until = performance.now() + 60_000, pending = Symbol();
  // Only explicit auto modes tune a wheel; existing omitted and numeric deltas stay fixed.
  const direction=deltaLinesY==='autoUp'?1:-1;
  let wheelLines=adaptive?direction:deltaLinesY, maxUnit=0, currentRead=read, staleError;
  // A recycled RuntimeId may disappear just after either scroll route. Retry
  // only getState within the original observation budget, never dispatch.
  function preparePostDispatchRead() {
    let staleCount=0;
    currentRead=async () => {
      try { return await read(); }
      catch (error) {
        const stale=error?.code==='STALE_SNAPSHOT' ||
          (error?.code==null && typeof error?.message==='string' && error.message.startsWith('STALE_SNAPSHOT:'));
        if (!stale || ++staleCount>2) throw error;
        staleError=error; return pending;
      }
    };
  }
  // A virtual provider can replace the row after it first clips into the viewport.
  // Return only the last snapshot's ID after its center, geometry and identity settle.
  async function settle(candidate, steps, correct=false, pinnedPresenter=false) {
    const stableMs=220;
    let stamp=candidate.centered ? candidate.stamp : null, since=performance.now(), last=candidate;
    let edgeStamp=null, edgeSince=0, settledSnapshotId=null;
    function rememberEdge(view) {
      const eligible=correct && !!candidate.correctionProof && view.status==='candidate' && !view.centered &&
        view.correctionProof===candidate.correctionProof && view.edgeDirection===direction;
      const next=eligible ? view.stamp : null;
      if (next!==edgeStamp) { edgeStamp=next; edgeSince=performance.now(); }
    }
    rememberEdge(candidate);
    const settled=await waitForObservation(currentRead, state=>{
      if (state===pending) { stamp=null; edgeStamp=null; settledSnapshotId=null; return false; }
      // A newly formatted observation with the pre-action snapshot ID is not
      // evidence of a new UI tree. Only this added correction requires distinct
      // post-action snapshots before accepting its stable center.
      if (pinnedPresenter && state.snapshotId===candidate.snapshotId) {
        stamp=null; settledSnapshotId=null; last={status:'observation_changed'}; return false;
      }
      last=scan(state,o,candidate.scope);
      if (pinnedPresenter && (last.status==='candidate'
          ? !last.correctionProof || last.correctionProof!==candidate.correctionProof
          : !last.status || ['no_visible_items','container_missing','container_changed'].includes(last.status)))
        last={status:'observation_changed'};
      rememberEdge(last);
      if (last.status && !['candidate','no_visible_items','container_missing','container_changed'].includes(last.status)) return true;
      if (last.status!=='candidate' || !last.centered) { stamp=null; settledSnapshotId=null; return false; }
      const now=performance.now();
      if (stamp!==last.stamp) { stamp=last.stamp; since=now; settledSnapshotId=last.snapshotId; return false; }
      if (pinnedPresenter && (!settledSnapshotId || last.snapshotId===settledSnapshotId)) return false;
      return now-since>=stableMs;
    },Math.max(0,Math.floor(Math.min(1250,until-performance.now()))),undefined,
    // Only a currently centered, matching stamp has a predictable acceptance time.
    // A change resets since; edge waits, pending snapshots and expired hints keep normal cadence.
    ()=>stamp===null ? undefined : stableMs-(performance.now()-since));
    if (settled.value===pending) throw staleError;
    if (settled.matched && last.status==='candidate') {
      if (pinnedPresenter || last.selection || last.screenPoint) win.noteSettledObservation?.(last);
      return {status:'found',elementId:last.elementId,steps,...last.selection && {selection:last.selection},...last.screenPoint && {screenPoint:last.screenPoint}};
    }
    if (last.status==='candidate' && edgeStamp && edgeStamp===last.stamp && performance.now()-edgeSince>=stableMs)
      return {status:'target_partially_visible',steps,correction:last};
    const status=last.status && last.status!=='candidate' ? last.status :
      last.status==='candidate' && !last.centered ? 'target_partially_visible' : 'target_unsettled';
    return {status,steps};
  }
  for (let steps = 0; ; steps++) {
    if (view.status==='candidate') {
      const {correction,...result}=await settle(view,steps,adaptive && steps<maxSteps);
      if (!correction || performance.now()>=until) return result;
      // Only the explicit adaptive route may make a single edge correction.
      // Only the advertised target action carries the original snapshot to the
      // existing host dispatch. The pointer route cannot bind that proof, so
      // absence never initiates an automatic fallback or another wheel.
      const brought=await win.bringIntoView?.(correction);
      if (brought?.status==='stale') return {status:'observation_changed',steps};
      if (brought?.status!=='attempted') return result;
      const correctionReceipt=brought.receipt;
      if (correctionReceipt?.dispatched!==true || correctionReceipt.effectStatus &&
          !['dispatched_unverified','verified_effect'].includes(correctionReceipt.effectStatus))
        return {status:'scroll_unconfirmed',steps:steps+1};
      // No second correction, no click. Settle only after a new observation
      // of the same collection/presenter, including a recycled item ID.
      preparePostDispatchRead();
      return settle(correction,steps+1,false,true);
    }
    if (view.status) return {status:view.status,steps};
    const before = key(view);
    if (seen.has(before)) return {status:'repeated_view', steps};
    seen.add(before);
    if (steps >= maxSteps || performance.now() >= until) return {status:'limit', steps};
    const receipt = await win.scroll({x, y, normalized, deltaLinesX, deltaLinesY:wheelLines});
    if (receipt.dispatched !== true || receipt.effectStatus && !['dispatched_unverified','verified_effect'].includes(receipt.effectStatus))
      return {status:'scroll_unconfirmed', steps:steps + 1};
    preparePostDispatchRead();
    const enlarged=adaptive && Math.abs(wheelLines)>1;
    const horizontal = deltaLinesX !== 0, horizontalForward = deltaLinesX > 0;
    let sampled, next, motion;
    const result = await waitForObservation(currentRead, state => {
      if (state === pending) return false;
      sampled=state; next=scan(state,o,identity); motion=undefined;
      if (next.status && !(enlarged && next.status==='candidate')) return ['candidate','target_geometry_unavailable','ambiguous_item','incomplete_tree','observation_changed'].includes(next.status);
      const vertical = wheelLines !== 0 && (advances(view.names,next.names,wheelLines<0) || subrowAdvance(view,next,wheelLines<0));
      if (!vertical && !(horizontal && horizontalAdvance(view,next,horizontalForward))) return false;
      if (adaptive) motion=rowMotion(view,next,wheelLines<0);
      return !enlarged || !!motion;
    }, Math.max(0, Math.floor(Math.min(900, until - performance.now()))));
    if (result.value === pending) throw staleError;
    if (sampled!==result.value) next=scan(result.value,o,identity);
    if (!result.matched && enlarged && next.status==='candidate') return {status:'range_unconfirmed',steps:steps+1};
    if (!result.matched && !next.status)
      return {status:next.names.length === view.names.length && next.names.every((s,i)=>s===view.names[i]) ? 'no_progress' : 'range_unconfirmed', steps:steps + 1};
    if (adaptive && !next.status) {
      const magnitude=Math.abs(wheelLines);
      maxUnit=motion ? Math.max(maxUnit,motion.distance/magnitude) : 0;
      wheelLines=direction*(motion ? Math.max(1,Math.min(10,magnitude+1,Math.floor(motion.travel/maxUnit))) : 1);
    }
    view = next;
  }
}
