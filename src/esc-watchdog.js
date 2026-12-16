/**
 * Global Esc-to-stop watchdog.
 *
 * `indicator-server.ps1` owns the VK_ESCAPE probe; this module polls it while the desktop is in
 * use. The same process also draws the overlay and is lazily started, so it can be missing or can
 * die mid-action. The watchdog therefore owns the probe's liveness too: while the worker is not
 * running, the next poll still goes through `CuaWorker.call()`, which restarts it. That call is
 * throttled so a worker that cannot start is not respawned on every tick. A stopped indicator must
 * never mean a dead Esc key.
 *
 * Polling pauses while the overlay is only "holding" after a turn ended (no action is in flight),
 * and after repeated probe failures it backs off for a moment instead of hammering a stuck worker.
 */
export function createEscWatchdog({
  indicator,
  store,
  activity,
  onHalt,
  logger = () => {},
  tickMs = 40,
  callTimeoutMs = 1200,
  restartThrottleMs = 1000,
  failureThreshold = 3,
  failureBackoffMs = 2000,
} = {}) {
  let timer = null;
  let busy = false;
  let failures = 0;
  let backoffUntil = 0;
  let restartAfter = 0;

  async function tick() {
    if (busy) return;
    if (store.running !== true && store.busy !== true) return;
    if (store.busy !== true && activity.phase === 'holding') return;
    if (Date.now() < backoffUntil) return;
    if (indicator.pending.size > 0) return;
    if (!indicator.running) {
      if (Date.now() < restartAfter) return;
      restartAfter = Date.now() + restartThrottleMs;
    }
    busy = true;
    try {
      // CuaWorker.call() starts a stopped worker itself; keeping the call (instead of skipping it)
      // is what makes a dead indicator recover on its own.
      const result = await indicator.call('escape_pressed', {}, { timeoutMs: callTimeoutMs });
      failures = 0;
      backoffUntil = 0;
      if (result && result.pressed === true) {
        try {
          onHalt?.();
        } catch (error) {
          logger(`Esc 处理失败：${error?.message ?? error}`, 'warn');
        }
      }
    } catch {
      failures += 1;
      if (failures >= failureThreshold) backoffUntil = Date.now() + failureBackoffMs;
    } finally {
      busy = false;
    }
  }

  return {
    tick,
    start() {
      if (timer !== null) return;
      timer = setInterval(() => { void tick(); }, tickMs);
      timer.unref?.();
    },
    stop() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
  };
}
