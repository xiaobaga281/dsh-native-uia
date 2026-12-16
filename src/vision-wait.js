/**
 * Shared wait-polling engine for 御屏's waiting tools.
 *
 * `computer_wait` (until=text/text_gone/changed) and `computer_parse(waitText)` used to carry two
 * near-identical polling loops. Both now delegate their loop shell here so the hard parts cannot
 * drift apart: abort checks, remaining-budget math, per-round capture/OCR timeout clamping,
 * interruptible sleep, per-round consent re-check, and timeout fallback.
 *
 * Tool-specific behavior is injected as hooks (no tool names or output text live in this module):
 *   - authorize(): re-check window read consent; a non-ok result ends the wait with its error.
 *   - poll({ captureTimeoutMs, ocrTimeoutMs, remainingMs, attempts, started }): do one round of
 *     capture/OCR only. Success side effects must NOT run here because an abort that lands while
 *     the native call is in flight must win over the round's outcome (same as the old loops).
 *   - onStep(step, { attempts, started }): classify the polled frame, run tool-specific side
 *     effects (cache invalidation, store.step/activity), and return `{ done: true, value }` to
 *     finish or `{ done: false }` to keep polling.
 *   - onTimeout({ elapsed, attempts, started }): build the tool's existing timeout output.
 *
 * All helpers keep their original behavior and are re-exported from yuping-tools.js so existing
 * importers (and verify.mjs) keep working unchanged.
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
 * Clamp one polling round to the remaining overall wait budget: min(remaining, defaultTimeout),
 * but never below a small positive floor so the native call can still enforce its own timeout.
 * Returns 0 when the overall budget is already exhausted.
 */
export function clampRoundTimeoutMs(remainingMs, defaultTimeoutMs = 8000, floorMs = 200) {
  const remaining = Number(remainingMs);
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  const fallback = Number(defaultTimeoutMs);
  const cap = Number.isFinite(fallback) ? Math.max(0, fallback) : 0;
  return Math.max(floorMs, Math.min(remaining, cap));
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
 * Run one wait until a condition is met or `budgetMs` expires.
 *
 * Loop contract (identical for every caller; mirrors the two former hand-written loops):
 *   1. before each round: return WAIT_CANCELLED_TEXT if aborted; if the overall budget is
 *      exhausted, return onTimeout(...); otherwise count the attempt and re-run authorize().
 *   2. after authorize (and again after the polled round): return WAIT_CANCELLED_TEXT if aborted.
 *   3. a denied authorize() ends the wait with its error text (no capture/OCR is attempted).
 *   4. each round's capture/OCR timeouts are clamped from the remaining budget: capture to
 *      `captureCapMs`, OCR to `ocrCapMs` (defaults 8000 / 15000).
 *   5. after a polled round that did not finish the wait, return onTimeout(...) once the budget
 *      has elapsed; otherwise sleep `min(intervalMs, remaining)` and repeat.
 *
 * Returns whatever the poll/authorize/onTimeout hook produced (or WAIT_CANCELLED_TEXT).
 */
export async function runVisionWait({
  budgetMs,
  intervalMs,
  signal,
  authorize,
  poll,
  onStep,
  onTimeout,
  captureCapMs = 8000,
  ocrCapMs = 15000,
}) {
  const started = Date.now();
  let attempts = 0;
  while (true) {
    if (signal?.aborted) return WAIT_CANCELLED_TEXT;
    const remaining = budgetMs - (Date.now() - started);
    if (remaining <= 0) return onTimeout({ elapsed: Date.now() - started, attempts, started });
    attempts += 1;
    // Consent may be revoked while we wait; never keep capturing after the Agent's
    // application authorization has been withdrawn.
    const stillAuthorized = await authorize();
    if (signal?.aborted) return WAIT_CANCELLED_TEXT;
    if (!stillAuthorized.ok) return stillAuthorized.error;
    const captureTimeoutMs = clampRoundTimeoutMs(remaining, captureCapMs);
    const ocrTimeoutMs = clampRoundTimeoutMs(remaining, ocrCapMs);
    const step = await poll({ captureTimeoutMs, ocrTimeoutMs, remainingMs: remaining, attempts, started });
    if (signal?.aborted) return WAIT_CANCELLED_TEXT;
    const outcome = await onStep(step, { attempts, started });
    if (outcome?.done) return outcome.value;
    if (Date.now() - started >= budgetMs) return onTimeout({ elapsed: Date.now() - started, attempts, started });
    await sleepAbortable(waitSleepMs(intervalMs, budgetMs - (Date.now() - started)), signal);
  }
}
