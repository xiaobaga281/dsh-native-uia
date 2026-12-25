/**
 * Visual-only bridge. Both stock and our private animator use the official owner's
 * settle/hint/clear lifecycle. The private relay reports native Presence snapshots;
 * JavaScript never invents a second window clock or a process/geometry verdict.
 */
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolvePrivateAnimator } from './silk-runtime.js';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ARCH_DIR = process.arch === 'arm64' ? 'win-arm64' : 'win32-x64';

/** Convert a path inside app.asar to the unpacked sibling Electron exposes for executables. */
function unpackAsarPath(p) {
  return p.replace(/([\\/])app\.asar(?=[\\/])/u, '$1app.asar.unpacked');
}

/**
 * Locate the official animator executable. The executable lives in the installed
 * @deepseek-ai/dsh-cua-animations package; in a packaged Desktop that directory is under
 * resources/app.asar.unpacked. Resolution is best effort: null means border relay disabled.
 * @param {{ require?: NodeRequire, env?: NodeJS.ProcessEnv, execPath?: string, resourcesPath?: string }} [options]
 */
export function resolveAnimatorExe(options = {}) {
  const env = options.env ?? process.env;
  const candidates = [];
  const suffix = join('native', 'bin', ARCH_DIR, 'dsh-cua-animator.exe');
  const fromRoot = (root) => root && join(root, ...suffix.split(/[\\/]/));

  if (env.DSH_CUA_ANIMATOR_EXE) candidates.push(env.DSH_CUA_ANIMATOR_EXE);

  // 1. Normal package resolution (works when the animations package is resolvable as a peer).
  try {
    const req = options.require ?? createRequire(import.meta.url);
    let resolved = null;
    try { resolved = req.resolve('@deepseek-ai/dsh-cua-animations/package.json'); } catch { resolved = null; }
    if (!resolved) {
      try { resolved = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-cua-animations/package.json')); } catch { resolved = null; }
    }
    if (resolved) candidates.push(unpackAsarPath(fromRoot(dirname(resolved))));
  } catch { /* resolution is optional: try the install-anchor fallbacks below */ }

  // 2. DSH_INSTALL_DIR points at .../node_modules/@deepseek-ai/dsh; the animator is its sibling.
  if (env.DSH_INSTALL_DIR) {
    candidates.push(unpackAsarPath(fromRoot(join(dirname(env.DSH_INSTALL_DIR), 'dsh-cua-animations'))));
  }

  // 3. Electron resources: <resources>/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-animations.
  const resources = options.resourcesPath ?? process.resourcesPath;
  if (resources) {
    candidates.push(unpackAsarPath(fromRoot(join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-animations'))));
  }

  // 4. A directly executed Desktop binary: <execDir>/resources/app.asar.unpacked/...
  const execPath = options.execPath ?? process.execPath;
  if (execPath) {
    candidates.push(unpackAsarPath(fromRoot(join(dirname(execPath), 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-animations'))));
  }

  for (const candidate of candidates) {
    try { if (candidate && existsSync(candidate)) return candidate; } catch { /* keep probing */ }
  }
  return null;
}

/**
 * Choose one runtime before any visual helper starts. The pointer host compares the
 * real animator image path, so both helpers must use exactly this resolved binary.
 * An override remains stock protocol; an incomplete private bundle never gets private commands.
 */
export function resolveBorderAnimator(options = {}) {
  const env = options.env ?? process.env;
  const dir = options.privateDir ?? unpackAsarPath(fileURLToPath(new URL('../../worker/bin/silk-animator/' + ARCH_DIR + '/', import.meta.url)));
  if (!env.DSH_CUA_ANIMATOR_EXE) {
    const selected=resolvePrivateAnimator({privateDir:dir,dataDir:options.dataDir,runtimeDir:options.runtimeDir});
    if(selected)return selected;
  }
  const stock = resolveAnimatorExe(options);
  try { return {exePath:stock ? realpathSync.native(stock) : null,privateProtocol:false}; } catch {return {exePath:null,privateProtocol:false};}
}

/**
 * Drives the official animator for borders only. It deliberately has no watch/point API.
 * The relay is lazy: no process is started until a border is actually requested or an explicit
 * configure asks for one. Settle/clear/configure calls never block the caller.
 */
export class BorderRelay {
  /**
   * @param {{ ctx?: any, store?: { winAnimOn?: boolean }, logger?: (message: string, level?: string) => void,
   *   exePath?: string | null, env?: NodeJS.ProcessEnv, spawn?: typeof spawn }} options
   */
  constructor({ ctx, store, logger = () => {}, exePath, env, privateProtocol = false, onPresence, canFly, spawn: spawnImpl = spawn } = {}) {
    this.ctx = ctx;
    this.store = store;
    this.logger = logger;
    this.exePath = exePath === undefined ? resolveAnimatorExe({ env }) : exePath;
    this.spawnImpl = spawnImpl;
    this.privateProtocol = privateProtocol;
    this.onPresence = onPresence ?? (()=>{});
    this.canFly = canFly ?? (()=>false);
    this.owners = new Map();
    this.windows = [];
    this.barrier = 0;
    this.lastRevision = 0;
    this.deferPending = false;
    this.lifecycleEpoch=0;
    this.releasedDefers=new Set();
    this.returnHandoff=null;
    this.proc = null;
    this.sequence = 0;
    this.offs = [];
    this.disposed = false;
    this.attached = false;
    this.done = Promise.resolve();
    this.warnedMissing = false;
    this.partial = '';
    this.stderrTail = '';
  }

  get running() { return this.proc !== null; }

  /** Wire events: operation finished lights the border; turn/end and agent disposal clear it. */
  attach() {
    if (this.disposed || this.attached) return this;
    this.attached = true;
    const ctx = this.ctx;
    if (!ctx || typeof ctx.on !== 'function') return this;
    const on = (name, fn, options) => {
      try {
        const off = ctx.on(name, fn, options);
        if (typeof off === 'function') this.offs.push(off);
      } catch { /* an unavailable event bus only disables that hook */ }
    };

    // Mark the animation preference as consumed so the detail-page switch stays available even
    // though the official animations host plugin is not loaded. `configure()` still follows the
    // store (the same source the gain-layer preference bridge edits).
    try {
      const pref = typeof ctx.get === 'function' ? ctx.get('cuaAnimationPreference') : undefined;
      if (pref && typeof pref.register === 'function') {
        const off = pref.register();
        if (typeof off === 'function') this.offs.push(off);
      }
      if (pref && typeof pref.onChange === 'function') {
        const off = pref.onChange(() => {
          const blocked = pref.blocked?.get?.();
          if (typeof blocked === 'boolean' && this.store) {
            if (typeof this.store.setWinAnim === 'function') this.store.setWinAnim(!blocked);
            else this.store.winAnimOn = !blocked;
          }
          this.configure();
        });
        if (typeof off === 'function') this.offs.push(off);
      }
    } catch { /* optional preference service */ }

    on('cua/operation-submit', ev => {
      if (!ev?.sessionId) return;
      const finish = this.begin(ev.sessionId, ev.target,{prime:this.privateProtocol});
      void Promise.resolve(ev.finished).then(res => finish(res)).catch(() => finish(null,false));
    });
    on('cua/operation-prepare', ({sessionId,windowId,input} = {}) => {
      if (input?.type === 'pointer' && windowId != null) this.#flushUnpause(String(sessionId ?? ''));
    });
    on('agent/paused', ({agent,id}={}) => this.pause(agent?.id,id), {global:true});
    on('agent/resumed', ({agent,id,cancelled}={}) => this.resume(agent?.id,id,cancelled), {global:true});
    on('session/event', (session, event) => {
      if ((event?.type ?? event?.kind) === 'turn/end') this.clear(sessionIdOf(session,event),{returnVisual:event?.data?.reason?.kind==='completed'});
    });
    on('agent/disposed', ({ agent } = {}) => this.clear(agent?.id ?? agent?.sessionId));
    // Embedded Alpha1 publishes actual handle revocation, unlike persistence-only consent edits.
    // Never ask permission again or poll native windows for animation.
    try {
      const policy=ctx.get?.('cuaAccess')?.policy;
      if(typeof policy?.activeApplications==='function' && typeof policy?.onHandlesChanged==='function') {
        const off=policy.onHandlesChanged(()=>{
          try{
            const active=new Map([...policy.activeApplications()].map(([agent,apps])=>[String(agent.id),apps]));
            for(const [owner,state] of this.owners)this.#releaseApps(owner,state,app=>!active.get(owner)?.has(app));
          }catch{/* an optional old provider may not expose the handle feed */}
        });
        if(typeof off==='function')this.offs.push(off);
      }
    }catch{/* stock/older providers continue with lifecycle and native HWND/PID events */}

    return this;
  }

  /** Current reduced-motion mode follows the same store field as the official preference bridge. */
  reducedMotion() { return this.store?.winAnimOn !== true; }

  /** Update the reduced-motion mode of a running animator; the next start reads it itself. */
  configure() {
    if (this.disposed || !this.proc) return;
    if(this.reducedMotion()||this.store?.pillOn===false)this.#cancelReturn();
    this.#write(this.#configuration());
  }
  #configuration() {
    return {method:'configure', reducedMotion:this.reducedMotion(), ...(this.privateProtocol?{
      defaultHint:'正在操作',defaultShortHint:'操作中',appearance:this.store?.styleId==='inverse'?'inverse':'orb'
    }:{})};
  }

  #owner(owner) {
    let state=this.owners.get(owner);
    if (!state) this.owners.set(owner,state={pauses:new Set(),pendingUnpause:false,pending:new Set(),apps:new Map()});
    return state;
  }

  /** A completion is only eligible until its exact owner/provider/operation is retired. */
  begin(owner, target = {}, {prime=false}={}) {
    const sid=String(owner??'');
    if (!sid || this.disposed) return ()=>false;
    const state=this.#owner(sid), token={target};
    state.pending.add(token);
    if(prime && target?.windowId && !state.apps.has(String(target.windowId))) {
      // Official operation-submit carries the selected application/window. Queue only a
      // visual cue after the synchronous global activity listener, not before authorization
      // or on the business prepare await path. A synchronous turn/end cancels it.
      queueMicrotask(()=>{
        if(!this.disposed && this.owners.get(sid)===state && state.pending.has(token) &&
            !state.apps.has(String(target.windowId)))try{this.settle(sid,target.windowId,target.appId,{flush:false});}catch{/* visual only */}
      });
    }
    return (res, success=true)=>{
      if(this.disposed || this.owners.get(sid)!==state || !state.pending.has(token))return false;
      const window=target?.windowId ?? res?.windowId;
      if(!success||window==null||String(window)===''){state.pending.delete(token);return false;}
      queueMicrotask(()=>{
        if(!this.disposed && this.owners.get(sid)===state && state.pending.delete(token))
          try{this.settle(sid,window,target?.appId);}catch{/* visual only */}
      });
      return true;
    };
  }

  /** Capture the owner's visual lifecycle before gain-tool async work; authorization and
   * window identity are supplied only after that tool's existing confirmation succeeds. */
  beginVisual(owner) {
    const sid=String(owner??'');
    if(!sid||this.disposed)return ()=>false;
    const state=this.#owner(sid), epoch=this.lifecycleEpoch;
    let used=false;
    const current=()=>!used&&!this.disposed&&epoch===this.lifecycleEpoch&&this.owners.get(sid)===state;
    const finish=(target,activate)=>{
      if(!current())return false;
      used=true;activate?.();
      if(target?.appId&&target?.windowId)this.begin(sid,target)({});
      return true;
    };
    finish.current=current;
    return finish;
  }

  #hint(owner, paused) {
    if (this.proc) this.#write({method:'hint',owner,text:paused?(this.privateProtocol?'已暂停':'DeepSeek Harness 已暂停'):null,
      shortText:paused?'已暂停':null,paused}, true);
  }
  #flushUnpause(owner) {
    const state=this.owners.get(owner);
    if (!state?.pendingUnpause) return;
    state.pendingUnpause=false;
    this.#hint(owner,false);
  }

  pause(owner,id) {
    if (!owner || id===undefined || this.disposed) return;
    owner=String(owner);
    const state=this.#owner(owner), wasPaused=state.pauses.size>0 || state.pendingUnpause;
    state.pauses.add(id);
    state.pendingUnpause=false;
    if (!wasPaused) this.#hint(owner,true);
  }
  resume(owner,id,cancelled=false) {
    owner=String(owner??'');
    const state=this.owners.get(owner);
    if (!state || !state.pauses.delete(id) || state.pauses.size>0) return;
    if (cancelled) { state.pendingUnpause=!!this.proc; return; }
    this.#hint(owner,false);
  }

  /** Light one independently owned window. Native PID/liveness/placement is the authority. */
  settle(owner, windowId, appId, {flush=true}={}) {
    if (this.disposed || !owner || !/^[1-9]\d*$/.test(String(windowId))) return;
    owner=String(owner); const window=String(windowId), state=this.#owner(owner);
    if(flush)this.#flushUnpause(owner);
    if (!this.proc) this.#start();
    if (!this.proc) return;
    this.#cancelReturn();
    state.apps.set(window,appId);
    const defer=this.privateProtocol && this.canFly() && !this.windows.length && !this.deferPending && !this.reducedMotion();
    if(defer) this.deferPending=true;
    this.#write({method:'settle',owner,window,...(defer?{deferHintMs:3000}:{})},true);
  }

  /** Retire ownership immediately; only a completed turn may request a visual handoff. */
  clear(owner,{returnVisual=false}={}) {
    if (!owner) return;
    owner=String(owner);const known=this.owners.delete(owner);
    if(!known||!this.proc)return;
    this.#cancelReturn();
    const returnAllowed=this.privateProtocol&&returnVisual&&!this.reducedMotion()&&this.store?.pillOn!==false;
    if(returnAllowed){
      const unseen=this.windows.filter(w=>w.visible===false && w.owners?.includes(owner) &&
        Number.isSafeInteger(w.deferRevision) && w.deferRevision>0 && w.rect && w.anchor && w.bounds);
      // Only this already-authorized, actually deferred window can justify a soft
      // pre-land visual retirement. Never infer a missing displayed shell from silence.
      this.returnHandoff={owner,returnRevision:this.sequence+1,target:null,deadline:performance.now()+300,
        shortCandidate:unseen.length===1?unseen[0]:null};
    }
    this.#write({method:'clear',owner,...(returnAllowed?{returnVisual:true}:{})},true);
  }

  #cancelReturn() {
    const handoff=this.returnHandoff;
    if(!handoff)return;
    this.returnHandoff=null;
    if(handoff.target)this.#write({method:'hide-return',...handoff.target});
    else this.#write({method:'clear',owner:handoff.owner},true);
  }

  hideReturn(wanted) {
    const target=this.returnHandoff?.target;
    if(!target||!this.privateProtocol||!this.proc||wanted?.returnRevision!==target.returnRevision||
        wanted.owner!==target.owner||wanted.pid!==target.pid||String(wanted.targetHwnd)!==target.window)return;
    this.returnHandoff=null;
    this.#write({method:'hide-return',...target});
  }

  #releaseApps(owner,state,revoked) {
    for(const token of state.pending)if(token.target?.appId && revoked(token.target.appId))state.pending.delete(token);
    for(const [window,app] of state.apps) {
      if(!app || !revoked(app))continue;
      state.apps.delete(window);
      if(this.privateProtocol) {
        this.#cancelReturn();
        const pid=this.windows.find(w=>w.window===window && w.owners?.includes(owner))?.pid;
        this.#write({method:'clear-window',owner,window,...(pid?{pid}:{})},true);
      }
      // Stock cannot clear just one HWND; keep its native expiry instead of clearing unrelated windows.
    }
  }

  showHint({targetHwnd,owner,pid,owners,deferRevision}={}) {
    if(!this.privateProtocol||!this.proc)return;
    const window=String(targetHwnd), current=this.windows.find(w=>w.window===window&&w.pid===pid&&Array.isArray(w.owners));
    if(!current || owner!==`${pid}:${window}` || !Number.isSafeInteger(deferRevision) ||
        current.deferRevision!==deferRevision || this.releasedDefers.has(deferRevision))return;
    const holder=current.owners.find(o=>owners?.includes(o)) ?? current.owners[0];
    if(holder){this.releasedDefers.add(deferRevision);this.#write({method:'show-hint',owner:holder,window,pid,deferRevision});}
  }

  reset() {
    this.lifecycleEpoch++;
    this.#cancelReturn();
    for(const owner of [...this.owners.keys()])this.clear(owner);
    this.windows=[];this.deferPending=false;this.releasedDefers.clear();
    if(this.privateProtocol)this.#publish({windows:[],reset:true});
  }

  #publish(value) { try { this.onPresence(value); } catch { /* renderer cannot break automation */ } }

  #start() {
    if (this.proc || this.disposed) return;
    if (!this.exePath) {
      if (!this.warnedMissing) {
        this.warnedMissing = true;
        this.logger?.('未找到官方 dsh-cua-animator.exe，边框保持由官方暂不可用（其余功能不受影响）', 'warn');
      }
      return;
    }
    let proc;
    try {
      proc = this.spawnImpl(this.exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: dirname(this.exePath) });
    } catch (error) {
      this.logger?.(`启动官方 border animator 失败：${error?.message ?? error}`, 'warn');
      return;
    }
    this.proc = proc;
    this.partial = '';
    this.stderrTail = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => { if(this.proc===proc) this.#onStdout(chunk); });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      if(this.proc===proc)this.stderrTail = (this.stderrTail + String(chunk)).slice(-4000);
    });
    proc.stdin.on('error', () => { /* exit handler resets state */ });
    const gone = () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.lifecycleEpoch++;
      this.windows=[];this.deferPending=false;this.releasedDefers.clear();this.returnHandoff=null;
      // Do not recreate missing surfaces from old promises. Pauses are real host state.
      for(const state of this.owners.values()){state.pending.clear();state.apps.clear();state.pendingUnpause=false;}
      if(this.privateProtocol)this.#publish({windows:[],reset:true});
    };
    proc.on('error', (error) => {
      this.logger?.(`官方 border animator 错误：${error?.message ?? error}`, 'warn');
      gone();
    });
    proc.on('close', (code, signal) => {
      if (this.proc === proc && !this.disposed && (code !== 0 || signal)) {
        this.logger?.(`官方 border animator 退出（${String(code)}/${String(signal)}）：${this.stderrTail.trim().slice(-300)}`, 'warn');
      }
      gone();
    });
    // Every fresh animator starts with the desired motion mode before any settle is answered.
    this.#write(this.#configuration());
    for(const [owner,state] of this.owners)if(state.pauses.size)this.#hint(owner,true);
  }

  #onStdout(chunk) {
    this.partial += String(chunk);
    const last = this.partial.lastIndexOf('\n');
    if (last < 0) return;
    const lines = this.partial.slice(0, last).split('\n');
    this.partial = this.partial.slice(last + 1);
    for (const line of lines) {
      if (!line.trim()) continue;
      let reply;
      try { reply = JSON.parse(line); } catch { continue; /* cursor/watch events are not used by the relay */ }
      if(this.privateProtocol && reply?.event==='presence') {
        if(!Number.isSafeInteger(reply.revision) || reply.revision<0 || reply.revision>this.sequence || reply.revision<this.barrier || reply.revision<this.lastRevision)continue;
        if(!Array.isArray(reply.windows) || reply.windows.some(w=>!w || typeof w.window!=='string' ||
            !Number.isSafeInteger(w.pid) || w.pid<=0 || !Array.isArray(w.owners) ||
            w.owners.some(o=>typeof o!=='string') || !['running','paused'].includes(w.phase)))continue;
        this.lastRevision=reply.revision;
        this.deferPending=false;
        this.windows=reply.windows;
        // Keep only native live owner/window associations for precise later revoke cleanup.
        const live=new Map();
        for(const w of this.windows)for(const o of w.owners){
          if(!live.has(o))live.set(o,new Set());
          live.get(o).add(w.window);
        }
        for(const [o,state] of this.owners)for(const window of state.apps.keys())
          if(!live.get(o)?.has(window))state.apps.delete(window);
        const pending=new Set(this.windows.map(w=>w.deferRevision));
        for(const revision of this.releasedDefers)if(!pending.has(revision))this.releasedDefers.delete(revision);
        const handoff=this.returnHandoff, returned=reply.returned;
        const validReturn=handoff && reply.returnRevision===handoff.returnRevision &&
          !this.windows.length && returned?.visible===true &&
          typeof returned.window==='string' && /^[1-9]\d*$/.test(returned.window) &&
          Number.isSafeInteger(returned.pid) && returned.pid>0 &&
          Array.isArray(returned.owners) && returned.owners.includes(handoff.owner) &&
          ['running','paused'].includes(returned.phase) &&
          returned.rect && returned.anchor && returned.bounds;
        let forwarded={...reply,returned:null};
        delete forwarded.returnRevision;
        delete forwarded.shortCompleted;
        if(validReturn){
          const target={owner:`${returned.pid}:${returned.window}`,window:returned.window,pid:returned.pid,returnRevision:handoff.returnRevision};
          if(!handoff.target){
            handoff.target=target;
            const remaining=handoff.deadline-performance.now();
            if(remaining>0)forwarded={...reply,returnDeadline:Date.now()+Math.floor(remaining)};
            else this.#cancelReturn();
          }
        }else if(handoff&&reply.revision>=handoff.returnRevision &&
            (!handoff.target || performance.now()>=handoff.deadline)){
          const remaining=handoff.deadline-performance.now();
          if(!handoff.target && handoff.shortCandidate && !this.windows.length &&
              returned==null && reply.revision===handoff.returnRevision && remaining>0){
            forwarded.shortCompleted={window:handoff.shortCandidate,owner:handoff.owner,
              revision:handoff.returnRevision,deadline:Date.now()+Math.floor(remaining)};
          }
          // Ordinary presence refreshes do not repeat a retired shell's one-shot offer.
          // Keep an already admitted token until actual handoff or expiry, not a configure
          // receipt with no live business holders. No native visual hold is extended.
          this.returnHandoff=null;
        }
        this.#publish(forwarded);
        continue;
      }
      if (reply?.id === undefined) continue;
      if (reply.error !== undefined) this.logger?.(`官方 border animator 拒绝指令：${String(reply.error)}`, 'warn');
    }
  }

  #write(message, barrier=false) {
    try {
      if(!this.proc)return;
      const id=++this.sequence;
      if(barrier && this.privateProtocol)this.barrier=id;
      this.proc.stdin.write(`${JSON.stringify({ id, ...message })}\n`);
    } catch { /* pipe closed between checks; the close handler will reset the process */ }
  }

  /** Stop the animator and drop event subscriptions. Idempotent. */
  async dispose() {
    if (this.disposed) { await this.done; return; }
    this.disposed = true;
    this.lifecycleEpoch++;
    this.#cancelReturn();
    this.owners.clear();this.windows=[];this.deferPending=false;this.releasedDefers.clear();
    if(this.privateProtocol)this.#publish({windows:[],reset:true});
    for (const off of this.offs.splice(0)) {
      try { off(); } catch { /* one bad listener must not stop disposal */ }
    }
    const proc = this.proc;
    this.proc = null;
    if (!proc) { this.done = Promise.resolve(); await this.done; return; }
    this.done = new Promise((resolve) => {
      let settled = false;
      const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } finish(); }, 2000);
      proc.once('close', finish);
      proc.once('error', finish);
      try { proc.stdin.end(); } catch { /* already closed */ }
    });
    await this.done;
  }
}

function sessionIdOf(session, event) {
  if (typeof session === 'string') return session;
  return String(session?.id ?? session?.sessionId ?? session?.header?.id ?? session?.session?.id ?? event?.sessionId ?? '');
}

export default BorderRelay;
