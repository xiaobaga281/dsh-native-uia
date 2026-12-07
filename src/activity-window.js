/**
 * The screen indicator: a ring of glow plus a top-centre pill on the monitor that
 * hosts the window being driven, held for a whole run rather than one action.
 *
 * Every entry point here is fire-and-forget by contract. The overlay is a
 * convenience for the person at the keyboard; a missing, crashed, or refusing
 * overlay process must never turn into a failed desktop action, so nothing in
 * this module may reject into its caller.
 */

/**
 * The overlay palette lives here, not in the renderer: colour is plugin data, so
 * changing the look is one edit in one place and the worker only consumes what it
 * is handed. `ringFrom`/`ringTo` fade along the ring, `pill*` paint the capsule.
 * The card icon deliberately keeps the host's own artwork colours instead: the
 * icon belongs to the Plugin page, the glow belongs to the user's screen.
 */
export const PALETTE = {
  ringFrom: '#2A2E34',
  ringTo: '#000000',
  pillBg: '#0B0D10',
  pillBorder: '#A9B4C4',
  pillText: '#F2F5FA',
};

/**
 * The pill's second line: target app name plus the run's progress. `store.step` has always
 * recorded the latest step's label and the `counters.stepsRun` total, but the subtext only ever
 * carried the app name, so the person at the keyboard could not see how far the batch had gotten.
 * The count must come from the counter, not from `steps.length`: the store trims `steps` (200 cap)
 * and the display would freeze at that cap forever in a long run. Without a target, or before the
 * first step, this degrades to the bare app name (or '' when there is no target). The worker
 * renders `subtext` as a free string (truncated at 120 chars), so this needs no renderer change —
 * same deal as the palette above: plugin-owned overlay data, one edit in one place.
 */
export function composeSubtext(store) {
  const appName = store?.target?.appName ?? '';
  if (!appName) return '';
  const last = store.steps?.[store.steps.length - 1];
  const run = store.counters?.stepsRun ?? 0;
  if (!last?.label || run === 0) return appName;
  return `${appName} · ${last.label}（${run} 步）`;
}

export class ActivityWindow {
  constructor({ indicator, resolveBounds, resolveLabel, resolveMode, resolvePalette, resolveStyle, resolveMist, resolveCaptureExclude, logger, onState, canEnd, leaseMs = 300000, beatMs = 30000 }) {
    this.indicator = indicator;
    this.resolveBounds = resolveBounds;
    this.resolveLabel = resolveLabel;
    this.resolveMode = resolveMode;
    // The panel can change both while a run is live; reading them at send time is what makes the
    // switch immediate instead of "after this run".
    this.resolvePalette = resolvePalette;
    this.resolveStyle = resolveStyle;
    this.resolveMist = resolveMist;
    this.resolveCaptureExclude = resolveCaptureExclude;
    this.logger = logger ?? (() => {});
    this.onState = onState ?? (() => {});
    // While one tool command is in flight (busy), lease expiry defers instead of dropping the
    // capsule mid-action. Without it a shrunken DSH_NATIVE_UIA_LEASE_MS could expire inside a
    // long OCR/wait/batch and paint 已停止 while the model is demonstrably still working.
    this.canEnd = canEnd ?? (() => true);
    this.leaseMs = leaseMs;
    /** Rendering keep-alive ONLY: a beat repaints the capsule but never renews the lease. */
    this.beatMs = beatMs;
    this.active = false;
    this.phase = 'hidden';
    this.timer = null;
    this.heartbeat = null;
    this.previewTimer = null;
    // Generation counter for preview timers: a preview awaits `show` before it arms its fade, and a
    // run (or a newer preview) can start inside that await — a timer armed without this check would
    // paint `stopped` into a live run. Every clear/new preview bumps it; a stale preview sees the
    // mismatch and never arms its timer.
    this.previewSeq = 0;
    // null = not asked yet, true = renderer confirmed WDA_EXCLUDEFROMCAPTURE, false = legacy
    // hide-during-capture path. The renderer owns the answer; this is only a cache of its report.
    this.captureExcluded = null;
    this.failures = 0;
  }

  #clearPreview() {
    this.previewSeq += 1;
    if (this.previewTimer !== null) clearTimeout(this.previewTimer);
    this.previewTimer = null;
  }

  /** A mutating desktop action started (or continued) the current run.
   *  `opts.visible` marks an action that glides the physical cursor (a pixel click/drag/scroll),
   *  so the halo must follow it even when the session's default mode is background. */
  claim(opts) {
    // A real run supersedes any settings preview: its hide timer must not paint "stopped" into
    // the middle of the run (or hide a newer preview) a few seconds later.
    this.#clearPreview();
    const mode = opts?.visible ? 'foreground' : (this.resolveMode?.() ?? 'background');
    if (this.active) {
      this.#renewLease();
      // The only phase a live window can be off is `stopped` (the run was killed): a new action
      // restarts the capsule in place, so paint acting again instead of sending a bare beat.
      if (this.phase !== 'acting') {
        this.phase = 'acting';
        void this.#send('phase', { phase: 'acting', subtext: this.resolveLabel?.() ?? '', mode });
        return;
      }
      void this.#send('beat', { subtext: this.resolveLabel?.() ?? '', mode });
      return;
    }
    this.active = true;
    this.phase = 'acting';
    // A new run is a new HWND in the general case (the indicator process may have respawned
    // since the last run). Never let a previous run's positive answer skip the capture fallback
    // for a window that has not been confirmed yet; the show result below replaces this cache.
    this.captureExcluded = null;
    this.onState(true);
    const bounds = this.resolveBounds?.() ?? null;
    void this.#send('show', {
      ...(bounds !== null ? { bounds } : {}),
      phase: 'acting',
      subtext: this.resolveLabel?.() ?? '',
      mode,
      idleHideMs: this.leaseMs + 30000,
    }, { withResult: true }).then((info) => {
      // `show` is the authoritative moment: it is where the renderer creates/uses the HWND and
      // applies the capture guard. Only a positive report lets us skip the legacy hidden phase.
      this.captureExcluded = info !== null && typeof info === 'object' && info.captureExcluded === true;
    });
    this.#renewLease();
    this.#startHeartbeat();
  }

  /**
   * A read-only step (snapshot, window list, capture, parse) happened inside a run.
   *
   * Observation must not *start* the indicator — a session that only reads never lights the
   * screen — but while a run is already on, a model that spends a long time looking (thinking,
   * re-reading a tree, waiting on a vision model) must not lose the overlay: the previous
   * design renewed the lease only on the next *mutating* action, so any long think gap let the
   * lease expire and the capsule (with its 御屏 label) vanished mid-run.
   */
  observe() {
    if (!this.active) return;
    this.#renewLease();
    void this.#send('beat', { subtext: this.resolveLabel?.() ?? '' });
  }

  /**
   * Capture the desktop without capturing our own indicator.
   *
   * Preferred path: the WPF overlay carries WDA_EXCLUDEFROMCAPTURE, so DWM keeps it on the physical
   * monitor but omits it from screenshots and recordings. In that case the overlay must stay in its
   * acting phase — hiding it here would be a visible 50 ms blink for the person at the keyboard and
   * would undo the whole point of the display-affinity guard.
   *
   * Fallback: on Windows before 10 2004, or when SetWindowDisplayAffinity is refused, hide only the
   * pixels for this read, keep the logical run alive, then restore the same phase immediately.
   */
  async withoutIndicator(fn) {
    const wasActive = this.active;
    if (!wasActive) return fn();
    if (this.captureExcluded === null) await this.#queryCaptureExclusion();
    if (this.captureExcluded === true) return fn();
    await this.#send('phase', { phase: 'hidden' });
    // Give WPF one dispatcher turn to commit the hidden HWND before GDI samples the desktop.
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      return await fn();
    } finally {
      if (this.active) {
        await this.#send('phase', {
          phase: this.phase === 'stopped' ? 'stopped' : 'acting',
          subtext: this.resolveLabel?.() ?? '',
          mode: this.resolveMode?.() ?? 'background',
        });
      }
    }
  }

  /** The run ended: flash, then the server collapses it. */
  async end({ reason = 'done' } = {}) {
    if (!this.active) return;
    this.#clearPreview();
    this.active = false;
    this.#clearLease();
    this.#stopHeartbeat();
    this.phase = 'stopped';
    this.onState(false);
    await this.#send('phase', { phase: 'stopped' });
    this.logger(`指示器已收尾（${reason}）`);
  }

  dispose() {
    this.#clearLease();
    this.#stopHeartbeat();
    this.#clearPreview();
    this.active = false;
    return this.#send('shutdown', {}, { swallow: false });
  }

  #renewLease() {
    this.#clearLease();
    const fire = () => {
      // A single command still in flight is not a dead run: re-arm and check again one lease out.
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

  /**
   * Keep the capsule visibly rendered between actions.
   *
   * The beat feeds only the RENDERER's `idleHideMs` watchdog (every command resets it), so the
   * overlay does not blink out between clicks while the Node side still considers the run alive.
   * It deliberately does NOT renew the Node lease: the lease measures real model activity (its
   * renewals come from claim() and observe()), and when that runs out the run is over. A beat
   * that re-armed the lease made the capsule immortal — the design bug behind "agent 用完后指示层
   * 不会停止": a run the model never closed with computer_done beat forever and never went out.
   */
  #startHeartbeat() {
    this.#stopHeartbeat();
    const timer = setInterval(() => {
      if (!this.active) { this.#stopHeartbeat(); return; }
      void this.#send('beat', { subtext: this.resolveLabel?.() ?? '' });
    }, this.beatMs);
    timer.unref?.();
    this.heartbeat = timer;
  }

  #stopHeartbeat() {
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /**
   * Re-send the current phase with today's theme/style. Called when the person changes either from
   * the plugin page: without it the new look would only appear on the next claim/beat, which can be
   * half a minute away and reads as "the switch did nothing".
   */
  async refresh() {
    if (!this.active) return false;
    return this.#send('phase', {
      phase: this.phase === 'stopped' ? 'stopped' : 'acting',
      subtext: this.resolveLabel?.() ?? '',
      mode: this.resolveMode?.() ?? 'background',
    });
  }

  /**
   * Show the capsule for a few seconds so a look change can be SEEN.
   *
   * `refresh()` only repaints a capsule that a run already put on screen. With no run active there
   * is nothing to repaint, so choosing a shape or a palette on the plugin page changed the stored
   * value and left the screen empty -- the person had no way to tell the switch had done anything
   * until the next desktop action, which might be minutes away. This paints the real capsule with
   * the real palette and shape for `ms`, then lets it fade out on its own.
   *
   * It is a PREVIEW, not a run: it claims no lease, starts no heartbeat, sets no `active` flag, and
   * touches no run state, so an idle session stays idle and the model's channel is unaffected. If a
   * run is live this does nothing at all -- `refresh()` is the right call there, and a preview on
   * top of a live capsule would only flicker.
   */
  async preview({ ms = 2600 } = {}) {
    if (this.active) return false;
    this.#clearPreview();
    const seq = this.previewSeq;
    const bounds = this.resolveBounds?.() ?? null;
    const shown = await this.#send('show', {
      ...(bounds !== null ? { bounds } : {}),
      phase: 'acting',
      subtext: this.resolveLabel?.() ?? '',
      mode: this.resolveMode?.() ?? 'background',
      // The renderer's own idle watchdog stays as a backstop past `ms` so the smooth `phase: stopped`
      // fade-out below always lands first without racing a hard idle cut-off.
      idleHideMs: ms + 4000,
    }, { swallow: false });
    if (!shown) { this.#clearPreview(); return false; }
    // A run or a newer preview may have started while `show` was in flight. Do not arm a fade over
    // it; the claim/new preview already owns the overlay now.
    if (this.active || seq !== this.previewSeq) {
      if (seq === this.previewSeq) this.#clearPreview();
      return false;
    }
    // The window is shown by the renderer's idle timer; `stopped` is the fade-out the person sees
    // at the end of a run, and it is the honest way to end a preview too (no fake run state).
    this.previewTimer = setTimeout(() => {
      if (this.active || seq !== this.previewSeq) return;
      this.previewTimer = null;
      void this.#send('phase', { phase: 'stopped' });
    }, ms);
    this.previewTimer.unref?.();
    return true;
  }

  async #queryCaptureExclusion() {
    if (this.indicator === null || this.indicator === undefined) {
      this.captureExcluded = false;
      return false;
    }
    try {
      const info = await this.indicator.call('ping', {}, { timeoutMs: 2000 });
      this.captureExcluded = info?.captureExcluded === true;
    } catch {
      // An unreachable renderer cannot promise exclusion; the legacy hide is the safe answer.
      this.captureExcluded = false;
    }
    return this.captureExcluded;
  }

  async #send(cmd, args, { swallow = true, withResult = false } = {}) {
    if (this.indicator === null || this.indicator === undefined) return false;
    const payload = (cmd === 'show' || cmd === 'phase' || cmd === 'beat')
      ? {
        ...args,
        palette: this.resolvePalette?.() ?? PALETTE,
        style: this.resolveStyle?.() ?? 'orb',
        // The smoke is part of the capsule tree, so it rides with the look on every command the
        // renderer rebuilds from. Read at send time, so a switch applies to the capsule already on
        // screen without waiting for the next run.
        mist: this.resolveMist?.() !== false,
        // Display affinity is not a look, but it has the same "apply to the live HWND now" rule.
        // Every show/phase/beat carries it, including the first show after a renderer respawn.
        captureExclude: this.resolveCaptureExclude?.() !== false,
      }
      : args;
    try {
      const result = await this.indicator.call(cmd, payload, { timeoutMs: 4000 });
      // A later success means the channel recovered; keeping the old count would permanently
      // silence the warnings that tell the person the overlay is degrading.
      this.failures = 0;
      return withResult ? (result ?? true) : true;
    } catch (error) {
      this.failures++;
      if (this.failures <= 3 || !swallow) this.logger(`指示器 ${cmd} 失败：${error?.message ?? error}`, 'warn');
      return false;
    }
  }
}
