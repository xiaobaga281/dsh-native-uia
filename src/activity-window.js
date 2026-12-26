/**
 * The desktop overlay controller: drives the screen-edge ambient glow + top-centre DSH whale
 * capsule (`worker/indicator-server.ps1`) in response to embedded official CUA kernel events.
 * Every entry point is fire-and-forget: an unavailable overlay must never break desktop automation.
 */

export const DEFAULT_SETTLE_MS = 5000;
let silkRevision = 0;
function destination(w) {
  const r=w?.rect, a=w?.anchor, h=Number(w?.window);
  if (!Number.isSafeInteger(h) || h<=0 || !Number.isSafeInteger(w?.pid) || w.pid<=0 ||
      !['running','paused'].includes(w.phase) || !r || !a ||
      ![r.x,r.y,r.width,r.height,a.x,a.y].every(Number.isFinite) || r.width<=0 || r.height<=0 ||
      a.x<r.x || a.y<r.y || a.x>r.x+r.width || a.y>r.y+r.height) return null;
  return {owner:`${w.pid}:${w.window}`, targetHwnd:h,
    target:{x:r.x,y:r.y,w:r.width,h:r.height},targetAnchor:{x:a.x,y:a.y},
    phase:w.phase,owners:w.owners,pid:w.pid,deferRevision:w.deferRevision,visible:w.visible===true,
    ...(w.bounds && [w.bounds.x,w.bounds.y,w.bounds.width,w.bounds.height].every(Number.isFinite)
      ? {bounds:{x:w.bounds.x,y:w.bounds.y,w:w.bounds.width,h:w.bounds.height}}:{})};
}

function sameVisualGeometry(a,b) {
  const equal=(x,y,keys)=>!!x && !!y && keys.every(key=>Number.isFinite(x[key])&&x[key]===y[key]);
  return equal(a?.target,b?.target,['x','y','w','h']) &&
    equal(a?.bounds,b?.bounds,['x','y','w','h']) && equal(a?.targetAnchor,b?.targetAnchor,['x','y']);
}
const PALETTE = {
  ringFrom: '#2A2E34',
  ringTo: '#000000',
  pillBg: '#0B0D10',
  pillBorder: '#A9B4C4',
  pillText: '#F2F5FA',
};

export function composeSubtext(store) {
  const appName = store?.target?.appName ?? '';
  if (!appName) return '';
  const last = store.steps?.[store.steps.length - 1];
  const run = store.counters?.stepsRun ?? 0;
  if (!last?.label || run === 0) return appName;
  return `${appName} · ${last.label}（${run} 步）`;
}

export class ActivityWindow {
  constructor({ indicator, resolveBounds, resolveTargetHwnd, resolveLabel, resolveMode, resolvePalette, resolveStyle, resolveRing, resolvePill, resolveMist, resolveBrandSignature, resolveBrandSignatureFont, resolveTakeoverMotion, resolveCaptureExclude, resolveReducedMotion, onSilkLanded, onSilkReturnStarted, resolveBeginWindow, logger, onState, canEnd, metrics = null, leaseMs = 300000, beatMs = 30000 }) {
    this.indicator = indicator;
    this.metrics = metrics;
    this.resolveBounds = resolveBounds;
    this.resolveTargetHwnd = resolveTargetHwnd;
    this.resolveLabel = resolveLabel;
    this.resolveMode = resolveMode;
    this.resolvePalette = resolvePalette;
    this.resolveStyle = resolveStyle;
    this.resolveRing = resolveRing;
    this.resolvePill = resolvePill;
    this.resolveMist = resolveMist;
    this.resolveBrandSignature = resolveBrandSignature;
    this.resolveBrandSignatureFont = resolveBrandSignatureFont;
    this.resolveTakeoverMotion = resolveTakeoverMotion;
    this.resolveCaptureExclude = resolveCaptureExclude;
    this.resolveReducedMotion=resolveReducedMotion;
    this.onSilkLanded=onSilkLanded;
    this.onSilkReturnStarted=onSilkReturnStarted;
    this.endingReturn=null;
    this.endingReturnTimer=null;
    this.layoutBuilds=null;
    this.resolveBeginWindow=resolveBeginWindow;
    this.nativeWindows=[];
    this.silkWanted=null;
    this.silkKey='';
    this.silkWorkerEpoch=null;
    this.silkLandedEpoch=null;
    this.silkPaintedEpoch=null;
    this.silkEndpointEpoch=null;
    this.silkConfirmEpoch=null;
    this.silkDetached=false;
    this.hasPresence=false;
    this.logger = logger ?? (() => {});
    this.onState = onState ?? (() => {});
    this.canEnd = canEnd ?? (() => true);
    this.leaseMs = leaseMs;
    this.beatMs = beatMs;
    this.active = false;
    this.disposed=false;
    this.phase = 'hidden';
    this.timer = null;
    this.graceTimer = null;
    this.heartbeat = null;
    this.captureExcluded = null;
    this.failures = 0;
  }

  beginWindow(owner) {
    try{
      const finish=this.resolveBeginWindow?.(owner);
      if(!finish)return undefined;
      const done=(target,{observe=true}={})=>{
        try{return finish(target,observe?()=>this.observe():null);}catch{return false;}
      };
      done.current=()=>{try{return finish.current?.()===true;}catch{return false;}};
      return done;
    }catch{return undefined;}
  }
  get hasNativeHolds() { return this.nativeWindows.length>0; }
  #brandSignatureFont() {
    const id = this.resolveBrandSignatureFont?.();
    return (id === 'gabriola' || id === 'palatino-italic' || id === 'minimal-sans' || id === 'segoe-script') ? id : 'gabriola';
  }
  #takeoverMotion() { return this.resolveTakeoverMotion?.() === 'droplet' ? 'droplet' : 'fade'; }
  canFly() { return this.active && !this.silkDetached && this.resolvePill?.()!==false && this.resolveReducedMotion?.()!==true; }
  #landSilk(wanted) {
    if(this.silkWanted!==wanted || wanted?.state!=='engaged' || this.silkLandedEpoch===wanted.epoch)return;
    this.silkLandedEpoch=wanted.epoch;
    this.silkDetached=true;
    try{this.onSilkLanded?.(wanted);}catch{/* visual only */}
  }
  #clearEndingReturn() {
    if(this.endingReturnTimer!==null)clearTimeout(this.endingReturnTimer);
    this.endingReturnTimer=null;this.endingReturn=null;
  }
  // Private visual acknowledgment only: the existing native presence already vouches
  // for a displayed shell. Never interpret it as permission or as a screen-present fence.
  #confirmLanded(chosen, wanted=this.silkWanted) {
    if(!this.active || wanted!==this.silkWanted || wanted?.state!=='engaged' ||
        wanted.epoch!==this.silkEndpointEpoch || wanted.epoch!==this.silkLandedEpoch ||
        wanted.epoch===this.silkConfirmEpoch || this.silkWorkerEpoch!==this.indicator?.epoch ||
        !Number.isSafeInteger(wanted.deferRevision) || wanted.deferRevision<=0 ||
        !chosen?.visible || chosen.deferRevision!=null ||
        chosen.owner!==wanted.owner || chosen.pid!==wanted.pid || chosen.targetHwnd!==wanted.targetHwnd ||
        !Array.isArray(chosen.owners) || !Array.isArray(wanted.owners) ||
        !chosen.owners.some(owner=>wanted.owners.includes(owner)))return;
    if(!sameVisualGeometry(chosen,wanted))return;
    this.silkConfirmEpoch=wanted.epoch;
    void this.#send('silk',{state:'landed-visible',epoch:wanted.epoch,owner:wanted.owner,
      targetHwnd:wanted.targetHwnd,target:wanted.target,bounds:wanted.bounds});
  }
  #shortCompleted(proof) {
    const wanted=this.silkWanted, w=destination(proof?.window);
    const now=Date.now();
    if(!this.active || this.hasNativeHolds || wanted?.state!=='engaged' ||
        wanted.epoch===this.silkEndpointEpoch || wanted.epoch===this.silkLandedEpoch ||
        this.silkWorkerEpoch!==this.indicator?.epoch || this.resolvePill?.()===false ||
        this.resolveReducedMotion?.()===true || !Number.isSafeInteger(proof?.revision) || proof.revision<=0 ||
        !Number.isSafeInteger(proof?.deadline) || proof.deadline<=now || proof.deadline>now+300 ||
        !w || w.visible || w.owner!==wanted.owner || w.pid!==wanted.pid || w.targetHwnd!==wanted.targetHwnd ||
        !Number.isSafeInteger(w.deferRevision) || w.deferRevision<=0 || w.deferRevision!==wanted.deferRevision ||
        !Array.isArray(w.owners) || !Array.isArray(wanted.owners) || !w.owners.includes(proof.owner) || !wanted.owners.includes(proof.owner) || !sameVisualGeometry(w,wanted))return false;
    this.silkDetached=false;
    this.#setSilk({...w,state:'short-completed',fromEpoch:wanted.epoch,shortDeadline:proof.deadline,
      shortRevision:proof.revision,reducedMotion:false});
    return true;
  }
  #finishReturn(wanted) {
    if(wanted?.state!=='returned')return;
    try{this.onSilkReturnStarted?.(wanted);}catch{/* optional native visual handoff */}
  }
  onSilkEvent(event,workerEpoch) {
    const wanted=this.silkWanted;
    if(workerEpoch!==this.silkWorkerEpoch || !wanted || event?.epoch!==wanted.epoch ||
        event.owner!==wanted.owner || event.targetHwnd!==wanted.targetHwnd)return;
    if(wanted.state==='returned' && ['return-started','cancelled'].includes(event.phase)) {
      this.#finishReturn(wanted);return;
    }
    if(!['landed','cancelled'].includes(event.phase))return;
    if(event.phase==='landed' && wanted.state==='engaged') {
      // A fallback/cancelled flight is already retired, even if a contradictory
      // event arrives later with the same visual epoch.
      if(this.silkLandedEpoch===wanted.epoch && this.silkEndpointEpoch!==wanted.epoch)return;
      this.silkEndpointEpoch=this.silkPaintedEpoch=wanted.epoch;
    } else if(event.phase==='cancelled')this.silkEndpointEpoch=null;
    this.#landSilk(wanted);
    if(event.phase==='landed') {
      // A genuine native shell can already be visible (its deferral resolved just
      // before the endpoint event). The same strict identity/geometry test applies.
      this.#confirmLanded(this.nativeWindows.map(destination).find(w=>w?.owner===wanted.owner),wanted);
    }
  }
  indicatorExited(workerEpoch) {
    if(this.silkWorkerEpoch!==workerEpoch)return;
    // Show the native pill immediately rather than waiting for the optional lost renderer.
    this.#landSilk(this.silkWanted);
    this.#finishReturn(this.silkWanted);
    this.silkWorkerEpoch=null;
    this.silkPaintedEpoch=null;
    this.silkEndpointEpoch=null;
  }
  #setSilk(value) {
    if(!this.hasPresence || this.disposed)return;
    if(value.state==='idle' && !this.active && (!this.silkWanted || this.indicator?.running===false))return;
    // Native owner membership and pause transitions belong to the per-window pill; they do
    // not restart an in-flight silk when its actual physical destination is unchanged.
    const {owners:_owners,phase:_phase,visible:_visible,takeoverMotion:_motion,brandSignatureFont:_sigFont,deferRevision,...geometry}=value;
    // A true new native deferral of the same HWND/PID is a new entrance. Its later reveal
    // (deferRevision=null) is not a second animation request.
    const last=this.silkWanted;
    const defer=deferRevision ?? (last?.state===value.state&&last?.owner===value.owner?last.deferRevision:null);
    const key=JSON.stringify({...geometry,deferRevision:defer});
    if(defer!==undefined)value={...value,deferRevision:defer};
    if(key===this.silkKey)return;
    this.#finishReturn(last);
    this.silkKey=key;
    const wanted={...value,takeoverMotion:this.#takeoverMotion(),brandSignatureFont:this.#brandSignatureFont(),epoch:++silkRevision};
    this.silkWanted=wanted;
    this.silkEndpointEpoch=null;
    this.silkWorkerEpoch=this.indicator?.epoch;
    // CuaWorker queues pipes independently of business calls. Rejected animation is a no-op.
    void this.#send('silk',wanted,{withResult:true}).then(result=>{
      if(result?.phase==='held' && this.silkWanted===wanted){this.silkPaintedEpoch=wanted.epoch;if(wanted.state==='engaged')this.silkDetached=true;}
      if(result?.accepted!==true) {
        this.#landSilk(wanted);
        this.#finishReturn(wanted);
      }
    });
    this.silkWorkerEpoch=this.indicator?.epoch;
  }
  #idleSilk() {
    this.silkPaintedEpoch=null;
    this.silkEndpointEpoch=null;
    this.silkDetached=false;
    this.#setSilk({state:'idle',owner:'native-window',reducedMotion:this.resolveReducedMotion?.()===true});
  }
  /** Validated native snapshots include invisible holders; never confuse loss of an anchor with
   * the last business holder ending. The global whale still follows its existing activity phase. */
  receivePresence(snapshot) {
    if(this.disposed)return;
    this.hasPresence=true;
    this.nativeWindows=Array.isArray(snapshot?.windows)?snapshot.windows:[];
    const returned=destination(snapshot?.returned);
    const revision=snapshot?.returnRevision;
    const deadline=snapshot?.returnDeadline;
    const pending=this.endingReturn;
    const returnValue=returned?.visible && returned.bounds && Number.isSafeInteger(revision) && revision>0
      ? {...returned,state:'returned',returnRevision:revision,returnDeadline:deadline,
        reducedMotion:this.resolveReducedMotion?.()===true} : null;
    // The native renderer vouches for a previously displayed, current shell only on an
    // explicit normal final clear. A lost/missed outbound animation is not evidence that
    // a real bottom shell never existed. Also allow a bounded late normal clear after end().
    if(!snapshot?.reset && !this.hasNativeHolds && returnValue) {
      const eligible=this.active || pending?.until>=Date.now() && pending.owners.has(returned.owner);
      this.#clearEndingReturn();
      if(eligible && Number.isSafeInteger(deadline) && deadline>Date.now() &&
          this.resolvePill?.()!==false && !returnValue.reducedMotion) {
        this.silkDetached=false;
        this.#setSilk(returnValue);
        if(this.active && this.phase==='holding')void this.end({reason:'native completion'});
      } else {
        this.#finishReturn(returnValue);this.#idleSilk();
      }
      return;
    }
    if(!snapshot?.reset && !returnValue && this.#shortCompleted(snapshot?.shortCompleted))return;
    if(!snapshot?.reset && !this.hasNativeHolds && this.silkWanted?.state==='short-completed' &&
        this.resolvePill?.()!==false && this.resolveReducedMotion?.()!==true)return;
    if(!snapshot?.reset && !this.active && !this.hasNativeHolds && this.silkWanted?.state==='returned')return;
    if(snapshot?.reset || !this.active || this.resolvePill?.()===false) {
      this.#clearEndingReturn();this.#idleSilk();return;
    }
    const candidates=this.nativeWindows.map(destination).filter(w=>w&&(w.visible||Number.isSafeInteger(w.deferRevision)));
    const preferred=Number(this.resolveTargetHwnd?.()??0);
    const chosen=candidates.find(w=>w.targetHwnd===preferred)
      ?? candidates.find(w=>w.owner===this.silkWanted?.owner) ?? candidates[0];
    if(chosen) {
      const previous=this.silkWanted;
      this.#confirmLanded(chosen,previous);
      const fromStandby=previous?.state==='standby';
      // A pause arriving during ingress ends the running flight and exposes the paused
      // native pill immediately; resuming an already-settled same window is native-only.
      const interrupt=chosen.phase==='paused' && previous?.state==='engaged' &&
        previous.owner===chosen.owner && this.silkLandedEpoch!==previous.epoch;
      const sameWindow=previous?.state==='engaged' && previous.owner===chosen.owner;
      const alreadyVisible=chosen.visible && (!sameWindow || this.silkPaintedEpoch!==previous.epoch);
      const forcedStatic=fromStandby || previous?.forcedStatic===true && sameWindow || alreadyVisible ||
        chosen.phase==='paused' && (!sameWindow || interrupt);
      // A visible or paused native shell is already at its destination. Adopt that pose
      // without replaying ingress or restoring the full top shell. Reduced motion reflects
      // the actual preference, independently of whether a native shell needs adoption.
      this.#setSilk({...chosen,state:'engaged',forcedStatic:forcedStatic===true,
        reducedMotion:this.resolveReducedMotion?.()===true});
      if(interrupt || forcedStatic)this.#landSilk(this.silkWanted);
      // Another window may become current before the first ingress reaches the bottom.
      // Only the selected destination defers; reveal any abandoned live deferral promptly.
      for(const other of candidates)if(other.owner!==chosen.owner && Number.isSafeInteger(other.deferRevision))
        try{this.onSilkLanded?.(other);}catch{/* visual only */}
    } else if(this.active && this.phase==='acting' && this.silkDetached && this.resolveReducedMotion?.()!==true) {
      this.#setSilk({state:'standby',owner:'native-window',reducedMotion:false});
    } else if(this.silkWanted?.state!=='returned' || this.hasNativeHolds) this.#idleSilk();
  }
  #syncSilkAfterWorker(result) {
    const rebuilt=Number.isSafeInteger(result?.layoutBuilds) &&
      this.layoutBuilds!==null && this.layoutBuilds!==result.layoutBuilds;
    if(Number.isSafeInteger(result?.layoutBuilds))this.layoutBuilds=result.layoutBuilds;
    if(!this.hasPresence || !this.active)return;
    if(this.resolvePill?.()===false) {this.#idleSilk();return;}
    if(this.hasNativeHolds || (this.phase==='acting' && this.silkDetached)) {
      const epochChanged=this.silkWorkerEpoch!==this.indicator?.epoch;
      if(epochChanged||rebuilt){this.silkKey='';this.silkPaintedEpoch=null;this.silkEndpointEpoch=null;}
      this.receivePresence({windows:this.nativeWindows});
    }
  }

  claim(opts) {
    if(this.silkWanted?.state==='short-completed')this.#idleSilk();
    const mode = opts?.visible ? 'foreground' : (this.resolveMode?.() ?? 'background');
    if (this.active) {
      const resumed = this.#resumeHold();
      if (!resumed) this.#renewLease();
      if (resumed || this.phase !== 'acting') {
        this.phase = 'acting';
        void this.#send('phase', { phase: 'acting', subtext: this.resolveLabel?.() ?? '', mode });
        return;
      }
      void this.#send('beat', { subtext: this.resolveLabel?.() ?? '', mode });
      return;
    }
    this.#clearEndingReturn();
    this.active = true;
    this.phase = 'acting';
    this.captureExcluded = null;
    this.onState(true);
    const bounds = this.resolveBounds?.() ?? null;
    const th = Number(this.resolveTargetHwnd?.() ?? 0);
    void this.#send('show', {
      ...(bounds !== null ? { bounds } : {}),
      ...(Number.isFinite(th) && th > 0 ? { targetHwnd: th } : {}),
      phase: 'acting',
      subtext: this.resolveLabel?.() ?? '',
      mode,
      idleHideMs: this.leaseMs + 30000,
    }, { withResult: true }).then((info) => {
      this.captureExcluded = info !== null && typeof info === 'object' && info.captureExcluded === true;
    });
    if(this.silkWanted?.state==='returned')this.#idleSilk();
    this.#renewLease();
    this.#startHeartbeat();
  }

  observe() {
    if(this.silkWanted?.state==='short-completed')this.#idleSilk();
    /*
     * Official CUA lights a window for "reading or operating" it, so the first
     * observation of a turn must show the overlay too; observation-only work
     * (listApps, accessibility reads) is not an exception.
     */
    if (!this.active) {
      this.claim();
      return;
    }
    // Keep the observation's target-aware beat even when it resumes a hold.
    if (!this.#resumeHold()) this.#renewLease();
    const th = Number(this.resolveTargetHwnd?.() ?? 0);
    void this.#send('beat', {
      ...(Number.isFinite(th) && th > 0 ? { targetHwnd: th } : {}),
      subtext: this.resolveLabel?.() ?? '',
      mode: this.resolveMode?.() ?? 'background',
    });
  }

  async end({ reason = 'done', emergency = false } = {}) {
    if (!this.active) return;
    this.active = false;
    this.#clearLease();
    this.#clearGrace();
    this.#stopHeartbeat();
    this.phase = 'stopped';
    this.#clearEndingReturn();
    const owners=new Set(this.nativeWindows.map(destination).filter(w=>w?.visible).map(w=>w.owner));
    this.silkDetached=false;
    if(!emergency && owners.size && this.silkWanted?.state==='engaged') {
      this.endingReturn={until:Date.now()+1000,owners};
      this.endingReturnTimer=setTimeout(()=>{
        this.#clearEndingReturn();
        if(!this.active && (this.silkWanted?.state==='engaged' || this.silkWanted?.state==='standby'))this.#idleSilk();
      },1000);
      this.endingReturnTimer.unref?.();
    } else if(emergency || this.silkWanted?.state==='engaged' || this.silkWanted?.state==='standby')this.#idleSilk();
    this.nativeWindows=[];
    this.onState(false);
    await this.#send('phase', { phase: 'stopped', emergency });
    this.logger(`指示器已收尾（${reason}）`);
  }

  /**
   * End the turn without dropping the overlay immediately. Official CUA keeps a
   * border for 60 seconds after a window operation, so an operation that finishes
   * just before `turn/end` stays visible long enough to be seen instead of flashing
   * for a few milliseconds.
   * @param opts - Reason for the log and the hold duration before the overlay stops.
   */
  async settle({ reason = 'done', holdMs = DEFAULT_SETTLE_MS } = {}) {
    if (!this.active) return;
    if(this.silkWanted?.state==='returned')return this.end({reason});
    this.#clearLease();
    this.#stopHeartbeat();
    this.phase = 'holding';
    // A final native clear already carries authoritative visual geometry; do not queue an
    // unnecessary beat in front of its time-bounded handoff. Non-window activities keep
    // their former idle hold and label update.
    if(!this.hasNativeHolds)void this.#send('beat', { subtext: this.resolveLabel?.() ?? '', mode: 'background' });
    this.#clearGrace();
    const timer = setTimeout(() => {
      this.graceTimer = null;
      void this.end({ reason });
    }, Math.max(0, holdMs));
    timer.unref?.();
    this.graceTimer = timer;
  }

  // A hold only exists locally. Cancel it before any asynchronous indicator work.
  #resumeHold() {
    if (!this.active || this.graceTimer === null) return false;
    this.#clearGrace();
    this.phase = 'acting';
    this.#renewLease();
    this.#startHeartbeat();
    return true;
  }

  async resume() {
    if (!this.#resumeHold()) return false;
    await this.#send('phase', {
      phase: 'acting',
      subtext: this.resolveLabel?.() ?? '',
      mode: this.resolveMode?.() ?? 'background',
    });
    return true;
  }

  #clearGrace() {
    if (this.graceTimer !== null) clearTimeout(this.graceTimer);
    this.graceTimer = null;
  }

  dispose() {
    this.#clearEndingReturn();
    this.#finishReturn(this.silkWanted);
    this.disposed=true;
    this.silkDetached=false;
    this.#clearLease();
    this.#clearGrace();
    this.#stopHeartbeat();
    this.active = false;
    this.nativeWindows=[];
    return this.#send('shutdown', {}, { swallow: false });
  }

  #renewLease() {
    this.#clearLease();
    const fire = () => {
      if (this.active && this.canEnd() === false) { this.#renewLease(); return; }
      void this.end({ reason: '租约到期，自最后一次工具调用起已超时' });
    };
    const timer = setTimeout(fire, this.leaseMs);
    timer.unref?.();
    this.timer = timer;
  }

  #clearLease() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  #startHeartbeat() {
    this.#stopHeartbeat();
    const timer = setInterval(() => {
      if (!this.active) { this.#stopHeartbeat(); return; }
      const th = Number(this.resolveTargetHwnd?.() ?? 0);
      void this.#send('beat', {
        ...(Number.isFinite(th) && th > 0 ? { targetHwnd: th } : {}),
        subtext: this.resolveLabel?.() ?? '',
        mode: this.resolveMode?.() ?? 'background',
      });
    }, this.beatMs);
    timer.unref?.();
    this.heartbeat = timer;
  }

  #stopHeartbeat() {
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  async refresh() {
    if (!this.active) return false;
    return this.#send('phase', {
      phase: this.phase === 'stopped' ? 'stopped' : 'acting',
      subtext: this.resolveLabel?.() ?? '',
      mode: this.resolveMode?.() ?? 'background',
    });
  }

  async #send(cmd, args, { swallow = true, withResult = false } = {}) {
    if (this.indicator === null || this.indicator === undefined) return false;
    const payload = (cmd === 'show' || cmd === 'phase' || cmd === 'beat')
      ? {
        ...args,
        palette: this.resolvePalette?.() ?? PALETTE,
        style: this.resolveStyle?.() ?? 'orb',
        ring: this.resolveRing?.() !== false,
        pill: this.resolvePill?.() !== false,
        mist: this.resolveMist?.() !== false,
        showBrandSignature: this.resolveBrandSignature?.() === true,
        brandSignatureFont: this.#brandSignatureFont(),
        takeoverMotion: this.#takeoverMotion(),
        reducedMotion: this.resolveReducedMotion?.() === true,
        captureExclude: this.resolveCaptureExclude?.() === true,
      }
      : args;
    const started = this.metrics?.now();
    try {
      const result = await this.indicator.call(cmd, payload, { timeoutMs: 4000 });
      if(cmd==='show'||cmd==='phase'||cmd==='beat') this.#syncSilkAfterWorker(result);
      this.metrics?.elapsed(`overlay.${cmd}.rtt`, started);
      this.metrics?.add(`overlay.${cmd}.worker`, result?.ms);
      this.failures = 0;
      return withResult ? (result ?? true) : true;
    } catch (error) {
      this.metrics?.elapsed(`overlay.${cmd}.rtt`, started, true);
      this.failures += 1;
      if (this.failures <= 3 || !swallow) this.logger(`指示器 ${cmd} 失败：${error?.message ?? error}`, 'warn');
      return false;
    }
  }
}
