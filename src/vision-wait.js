/**
 * Shared wait-polling engine for 御屏's waiting tools.
 *
 * `computer_wait` (until=text/text_gone/changed) and `computer_parse(waitText)` delegate their
 * polling loop shell here, so both tools share one implementation of abort checks, remaining-budget
 * math, per-round capture/OCR timeout clamping, interruptible sleep, per-round consent re-check,
 * and timeout fallback.
 *
 * Tool-specific behavior is injected as hooks (no tool names or output text live in this module):
 *   - authorize(): re-check window read consent; a non-ok result ends the wait with its error.
 *   - poll({ captureTimeoutMs, ocrTimeoutMs, remainingMs, attempts, started }): do one round of
 *     capture/OCR only. Success side effects must NOT run here because an abort that lands while
 *     the native call is in flight must win over the round's outcome.
 *   - onStep(step, { attempts, started }): classify the polled frame, run tool-specific side
 *     effects (cache invalidation, store.step/activity), and return `{ done: true, value }` to
 *     finish or `{ done: false }` to keep polling.
 *   - onTimeout({ elapsed, attempts, started }): build the tool's existing timeout output.
 *
 * All helpers are re-exported from yuping-tools.js for the tool layer and importers such as
 * verify.mjs.
 */

export const WAIT_CANCELLED_TEXT = '等待已被取消（会话已中断）。';

/** Integer clamp helper shared by pollIntervalMs and the tools' option parsing. */
export function boundedInt(raw, fallback, min, max) {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Resolve after `ms`, or immediately when `signal` aborts. Never rejects, and always removes its
 * abort listener; callers must re-check `signal?.aborted` after awaiting.
 */
export function sleepAbortable(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (signal?.aborted) return Promise.resolve();
  if (!signal || typeof signal.addEventListener !== 'function') {
    return new Promise((resolve) => setTimeout(resolve, delay));
  }
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      try { signal.removeEventListener('abort', finish); } catch { /* 非标准 signal 实现；清理失败不影响本次等待结束 */ }
      resolve();
    };
    timer = setTimeout(finish, delay);
    // A genuine AbortSignal never throws here. A duck-typed object might, and in that case the
    // wait degrades to a plain timer instead of rejecting: still correct, just not cancellable.
    try { signal.addEventListener('abort', finish, { once: true }); } catch { /* 退化为不可取消的定时等待 */ }
    // The signal could have aborted between the check above and listener registration.
    if (signal.aborted) finish();
  });
}

/**
 * Clamp a native stage to the remaining overall wait budget. Never round upward or extend it.
 */
export function clampRoundTimeoutMs(remainingMs, defaultTimeoutMs = 8000) {
  const remaining = Number(remainingMs);
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  const fallback = Number(defaultTimeoutMs);
  const cap = Number.isFinite(fallback) ? Math.max(0, fallback) : 0;
  return Math.max(0, Math.floor(Math.min(remaining, cap)));
}

/** Inter-poll sleep length, shortened so the last sleep cannot overshoot the wait deadline. */
export function waitSleepMs(intervalMs, remainingMs) {
  const interval = Math.max(0, Number(intervalMs) || 0);
  const remaining = Number(remainingMs);
  if (!Number.isFinite(remaining)) return interval;
  return Math.max(0, Math.min(interval, remaining));
}

/**
 * Poll interval for computer_parse(waitText): integer ms, default 150, range 100..2000.
 *
 * A round that finds a pixel-identical frame only pays one WGC grab + hash compare (OCR is
 * skipped), so a short interval is cheap while directly cutting "condition met -> tool returns"
 * latency by the same amount. 150ms keeps polling overhead modest on a 2560x1600 desktop.
 */
export function pollIntervalMs(raw) {
  return boundedInt(raw, 150, 100, 2000);
}

/**
 * One monotonic deadline owns authorization, startup, capture, OCR and output publication.
 * Race only passive read work. Workers get the same cancellation signal and a synchronous
 * last-send guard; a result arriving after this caller's deadline is never classified or used.
 */
export async function runVisionWait({
  budgetMs,
  intervalMs,
  signal,
  authorize,
  poll,
  onStep,
  onTimeout,
  onClose,
  metrics,
  captureCapMs = 8000,
  ocrCapMs = 15000,
  adaptive = true,
  now = () => performance.now(),
}) {
  const started = now();
  const boundedBudget = Math.max(0, Math.min(2_147_483_647, Number(budgetMs) || 0));
  const deadlineMs = started + boundedBudget;
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const deadlineTimer = setTimeout(stop, boundedBudget);
  const stopped = Symbol('vision-wait-stopped');
  const cancelWait = new Promise(resolve => lifetime.signal.addEventListener('abort', () => resolve(stopped), { once: true }));
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();

  let attempts = 0;
  const elapsed = () => Math.max(0, now() - started);
  const remaining = () => Math.max(0, deadlineMs - now());
  const active = () => !signal?.aborted && !lifetime.signal.aborted && remaining() >= 1;
  function phaseTimeoutMs(cap) { return clampRoundTimeoutMs(remaining(), cap); }
  const beforeSend = () => {
    if (active()) return;
    const error = new Error('视觉等待已取消或超过截止时间。');
    error.code = signal?.aborted ? 'VISION_WAIT_CANCELLED' : 'VISION_WAIT_DEADLINE';
    throw error;
  };
  const cancellationOrTimeout = () => signal?.aborted ? WAIT_CANCELLED_TEXT : onTimeout({ elapsed: elapsed(), attempts, started });
  const read = (fn) => Promise.race([
    cancelWait,
    Promise.resolve().then(() => active() ? fn() : stopped),
  ]);
  const timedRead=(phase,fn)=>{
    if(!metrics) return read(fn);
    const at=metrics.now();
    return read(fn).then(value=>{metrics.elapsed(phase,at,value===stopped || value?.ok===false);return value;},
      error=>{metrics.elapsed(phase,at,true);throw error;});
  };
  const context = (authorization) => ({
    signal: lifetime.signal, deadlineMs, authorization, attempts, started, intervalMs, elapsed: elapsed(),
    // Interleaved native retries yield the FIFO without ending this outer poll. Recheck
    // permission against the same absolute budget before allowing another wire request.
    reauthorize: async () => {
      const result = await read(() => authorize(context(authorization)));
      beforeSend();
      return result === stopped ? undefined : result;
    },
    remainingMs: remaining(), captureTimeoutMs: phaseTimeoutMs(captureCapMs),
    ocrTimeoutMs: phaseTimeoutMs(ocrCapMs), phaseTimeoutMs, active, beforeSend,
  });
  try {
    while (true) {
      if (!active()) return cancellationOrTimeout();
      const roundStarted = now();
      attempts += 1;
      const authorization = await timedRead('wait.authorize',() => authorize(context()));
      if (authorization === stopped || !active()) return cancellationOrTimeout();
      if (!authorization?.ok) return authorization?.error;
      const step = await timedRead('wait.poll',() => poll(context(authorization)));
      if (step === stopped || !active()) return cancellationOrTimeout();
      const outcome = await read(() => onStep(step, context(authorization)));
      if (outcome === stopped || !active()) return cancellationOrTimeout();
      if (outcome?.done) {
        if (typeof outcome.commit !== 'function') return outcome.value;
        // A potential hit is not a result yet: do not send visible state or seed a cache after
        // authorization was revoked while the passive read was in flight.
        let confirmed = await timedRead('wait.confirm',() => authorize(context(authorization)));
        if (confirmed === stopped || !active()) return cancellationOrTimeout();
        if (!confirmed?.ok) return confirmed?.error;
        const prepared = typeof outcome.prepare === 'function'
          ? await read(() => outcome.prepare(context(confirmed))) : undefined;
        if (prepared === stopped || !active()) return cancellationOrTimeout();
        if (prepared) {
          confirmed = await timedRead('wait.confirm',() => authorize(context(confirmed)));
          if (confirmed === stopped || !active()) return cancellationOrTimeout();
          if (!confirmed?.ok) return confirmed?.error;
        }
        // The final commit is synchronous; heavyweight optional work must be prepared above.
        return outcome.commit({ ...context(confirmed), prepared });
      }
      const period = adaptive && outcome?.transition === true
        ? Math.min(intervalMs, Math.max(100, Math.round(intervalMs * 0.65))) : intervalMs;
      // Cadence is measured from the round start, not appended to native capture/OCR latency.
      // Never make the configured interval longer or interpret a missing frame as a match.
      await sleepAbortable(waitSleepMs(Math.max(0, period - (now() - roundStarted)), remaining()), lifetime.signal);
    }
  } catch (error) {
    if (!active()) return cancellationOrTimeout();
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', stop);
    stop();
    try { onClose?.(); } catch { /* lease disposal does not change a verified read result */ }
  }
}
