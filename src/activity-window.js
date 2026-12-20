/**
 * The desktop overlay controller: drives the screen-edge ambient glow + top-centre DSH whale
 * capsule (`worker/indicator-server.ps1`) in response to embedded official CUA kernel events.
 * Every entry point is fire-and-forget: an unavailable overlay must never break desktop automation.
 */

export const DEFAULT_SETTLE_MS = 5000;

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
  constructor({ indicator, resolveBounds, resolveTargetHwnd, resolveLabel, resolveMode, resolvePalette, resolveStyle, resolveRing, resolvePill, resolveMist, resolveCaptureExclude, logger, onState, canEnd, metrics = null, leaseMs = 300000, beatMs = 30000 }) {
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
    this.resolveCaptureExclude = resolveCaptureExclude;
    this.logger = logger ?? (() => {});
    this.onState = onState ?? (() => {});
    this.canEnd = canEnd ?? (() => true);
    this.leaseMs = leaseMs;
    this.beatMs = beatMs;
    this.active = false;
    this.phase = 'hidden';
    this.timer = null;
    this.graceTimer = null;
    this.heartbeat = null;
    this.previewTimer = null;
    this.previewSeq = 0;
    this.captureExcluded = null;
    this.failures = 0;
  }

  #clearPreview() {
    this.previewSeq += 1;
    if (this.previewTimer !== null) clearTimeout(this.previewTimer);
    this.previewTimer = null;
  }

  claim(opts) {
    this.#clearPreview();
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
    this.#renewLease();
    this.#startHeartbeat();
  }

  observe() {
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
    this.#clearPreview();
    this.active = false;
    this.#clearLease();
    this.#clearGrace();
    this.#stopHeartbeat();
    this.phase = 'stopped';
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
    this.#clearPreview();
    this.#clearLease();
    this.#stopHeartbeat();
    this.phase = 'holding';
    void this.#send('beat', { subtext: this.resolveLabel?.() ?? '', mode: 'background' });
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
    this.#clearPreview();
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
    this.#clearLease();
    this.#clearGrace();
    this.#stopHeartbeat();
    this.#clearPreview();
    this.active = false;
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

  async preview({ ms = 2600 } = {}) {
    if (this.active) return false;
    if (this.resolveRing?.() === false && this.resolvePill?.() === false) return false;
    this.#clearPreview();
    const seq = this.previewSeq;
    const bounds = this.resolveBounds?.() ?? null;
    const th = Number(this.resolveTargetHwnd?.() ?? 0);
    const shown = await this.#send('show', {
      ...(bounds !== null ? { bounds } : {}),
      ...(Number.isFinite(th) && th > 0 ? { targetHwnd: th } : {}),
      phase: 'acting',
      subtext: this.resolveLabel?.() ?? '',
      mode: this.resolveMode?.() ?? 'background',
      idleHideMs: ms + 4000,
    }, { swallow: false });
    if (!shown) { this.#clearPreview(); return false; }
    if (this.active || seq !== this.previewSeq) {
      if (seq === this.previewSeq) this.#clearPreview();
      return false;
    }
    this.previewTimer = setTimeout(() => {
      if (this.active || seq !== this.previewSeq) return;
      this.previewTimer = null;
      void this.#send('phase', { phase: 'stopped' });
    }, ms);
    this.previewTimer.unref?.();
    return true;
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
        captureExclude: this.resolveCaptureExclude?.() === true,
      }
      : args;
    const started = this.metrics?.now();
    try {
      const result = await this.indicator.call(cmd, payload, { timeoutMs: 4000 });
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
