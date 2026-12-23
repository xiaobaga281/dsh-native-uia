// PTC convenience only: the caller's window owns every observation and wheel dispatch.
// A visible match locates an element in the latest tree; it does not select it.
const row = /^(\s*)-\s+\[([^\]\r\n]+)\]\s+(\w+)(.*)$/u;
const quoted = /"(?:[^"\\]|\\.)*"/u;
const ownerRoles = new Set(['List','ListBox','Tree','Table','DataGrid','Grid','Menu','ComboBox']);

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
    const flags = tail.replace(/"(?:[^"\\]|\\.)*"/gu, '');
    const n = {depth,id,role,name,parent:stack.at(-1), offscreen:/(?:^|\s)(?:isOffscreen=true|offscreen(?:=true)?)(?=\s|$)/iu.test(flags)};
    if (role === leaf.role || role === o.role || role === 'Window') n.box = bounds(flags);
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
  let clip = anchor.box;
  for (let p=anchor.parent;p;p=p.parent) if (p.role==='Window') clip=intersection(clip,p.box);
  if (anchor.offscreen || !area(clip)) return {status:'container_offscreen'};
  let skipDepth, hit, matches = 0;
  const names = [], boxes = [];
  for (let i = rows.indexOf(anchor) + 1; i < rows.length; i++) {
    const n = rows[i];
    if (n.depth <= anchor.depth) break;
    if (skipDepth !== undefined && n.depth > skipDepth) continue;
    skipDepth = undefined;
    if (ownerRoles.has(n.role) || n.offscreen) { skipDepth = n.depth; continue; }
    const b=n.box, a=anchor.box;
    if (n.role !== o.role || !area(intersection(b,clip))) continue;
    names.push(n.name);
    boxes.push(a && b ? [b[0]-a[0], b[1]-a[1], b[2], b[3]] : null);
    if (n.name === o.name) { hit = n; matches++; }
  }
  if (matches > 1) return { status:'ambiguous_item' };
  if (matches === 1) {
    const b=hit.box;
    if (!b || !anchor.box || !clip) return {status:'target_geometry_unavailable'};
    const cx=b[0]+b[2]/2, cy=b[1]+b[3]/2;
    const centered=cx>clip[0] && cx<clip[0]+clip[2] && cy>clip[1] && cy<clip[1]+clip[3];
    return {status:'candidate', elementId:hit.id, scope, centered, stamp:JSON.stringify([hit.id,b,clip])};
  }
  if (!names.length) return { status:'no_visible_items' };
  const viewport=anchor.box && clip ? [clip[0]-anchor.box[0],clip[1]-anchor.box[1],clip[2],clip[3]] : null;
  return { names, scope, boxes, anchor:anchor.box, viewport };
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
// A wheel may move less than one rendered row. Compare multiple uniquely named,
// fully visible rows relative to their own container, not to the desktop or to IDs.
function subrowAdvance(old, fresh, down) {
  const a=old.anchor, b=fresh.anchor;
  if (!a || !b || old.names.length !== fresh.names.length || !old.names.every((s,i)=>s===fresh.names[i]) ||
      Math.abs(a[2]-b[2])>1 || Math.abs(a[3]-b[3])>1) return false;
  const counts=new Map();
  for (const s of old.names) counts.set(s,(counts.get(s)??0)+1);
  const inside=(r,p)=>r && p && r[0]>=p[0]-1 && r[1]>=p[1]-1 && r[0]+r[2]<=p[0]+p[2]+1 && r[1]+r[3]<=p[1]+p[3]+1;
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
const key = v => JSON.stringify([v.names,v.boxes.map(b=>b && Math.round(b[1]))]);

/** Locate, never click. x/y are observed points in relative window thousandths, 0..999. */
export async function revealListItem(win, opts, readTree, waitForObservation) {
  const o = opts ?? {}, {container, role, name, x, y, relative = true, deltaLinesY = -1, maxSteps = 48} = o;
  const chain = Array.isArray(container) ? container : [container];
  if (!chain.length || chain.some(c => !c || typeof c.role !== 'string' || !c.role || typeof c.name !== 'string') ||
      typeof role !== 'string' || !role ||
      typeof name !== 'string' || !name || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 ||
      relative !== true || x > 999 || y > 999 ||
      !Number.isInteger(deltaLinesY) || deltaLinesY === 0 || Math.abs(deltaLinesY) > 10 ||
      !Number.isInteger(maxSteps) || maxSteps < 0 || maxSteps > 128) throw new TypeError('Expected a container role/name, item role, exact name and a relative (0..999) scroll point; maxSteps: 0..128.');
  const read = () => readTree({details:true, showDiff:false});
  let view = scan(await read(), o);
  const identity = view.scope, seen = new Set(), until = performance.now() + 60_000, pending = Symbol();
  let currentRead=read, staleError;
  // A virtual provider can replace the row after it first clips into the viewport.
  // Return only the last snapshot's ID after its center, geometry and identity settle.
  async function settle(candidate, steps) {
    let stamp=candidate.centered ? candidate.stamp : null, since=performance.now(), last=candidate;
    const settled=await waitForObservation(currentRead, state=>{
      if (state===pending) { stamp=null; return false; }
      last=scan(state,o,candidate.scope);
      if (last.status && !['candidate','no_visible_items','container_missing','container_changed'].includes(last.status)) return true;
      if (last.status!=='candidate' || !last.centered) { stamp=null; return false; }
      const now=performance.now();
      if (stamp!==last.stamp) { stamp=last.stamp; since=now; return false; }
      return now-since>=220;
    },Math.max(0,Math.floor(Math.min(1250,until-performance.now()))));
    if (settled.value===pending) throw staleError;
    if (settled.matched && last.status==='candidate') return {status:'found',elementId:last.elementId,steps};
    const status=last.status && last.status!=='candidate' ? last.status :
      last.status==='candidate' && !last.centered ? 'target_partially_visible' : 'target_unsettled';
    return {status,steps};
  }
  for (let steps = 0; ; steps++) {
    if (view.status==='candidate') return settle(view,steps);
    if (view.status) return {status:view.status,steps};
    const before = key(view);
    if (seen.has(before)) return {status:'repeated_view', steps};
    seen.add(before);
    if (steps >= maxSteps || performance.now() >= until) return {status:'limit', steps};
    const receipt = await win.scroll({x, y, relative, deltaLinesX:0, deltaLinesY});
    if (receipt.dispatched !== true || receipt.effectStatus && !['dispatched_unverified','verified_effect'].includes(receipt.effectStatus))
      return {status:'scroll_unconfirmed', steps:steps + 1};
    // Providers can lose a recycled RuntimeId partway through a read. Within
    // the original observation budget retry only getState, never the wheel.
    let staleCount = 0;
    currentRead = async () => {
      try { return await read(); }
      catch (error) {
        const stale = error?.code === 'STALE_SNAPSHOT' ||
          (error?.code == null && typeof error?.message === 'string' && error.message.startsWith('STALE_SNAPSHOT:'));
        if (!stale || ++staleCount > 2) throw error;
        staleError = error; return pending;
      }
    };
    const result = await waitForObservation(currentRead, state => {
      if (state === pending) return false;
      const v = scan(state, o, identity);
      return v.status === 'candidate' || v.status === 'target_geometry_unavailable' || v.status === 'ambiguous_item' || v.status === 'incomplete_tree' || v.status === 'observation_changed' || !!v.names && (advances(view.names, v.names, deltaLinesY < 0) || subrowAdvance(view, v, deltaLinesY < 0));
    }, Math.max(0, Math.floor(Math.min(900, until - performance.now()))));
    if (result.value === pending) throw staleError;
    const next = scan(result.value, o, identity);
    if (!result.matched && !next.status)
      return {status:next.names.length === view.names.length && next.names.every((s,i)=>s===view.names[i]) ? 'no_progress' : 'range_unconfirmed', steps:steps + 1};
    view = next;
  }
}
