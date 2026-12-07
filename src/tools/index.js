import { POLICY } from '../guard.js';
import { join } from 'node:path';
import { idleTimeoutMs } from './runtime.js';
import { NOT_EXECUTED_TEXT } from './format.js';
import { registerObserve } from './defs/observe.js';
import { registerAct } from './defs/act.js';
import { registerPointer } from './defs/pointer.js';
import { registerLifecycle } from './defs/lifecycle.js';
import { registerPermission } from './defs/permission.js';

export function registerTools(ctx, { worker, store, dataDir, owned, finishRun: finishRunInner, activity, ensureArmed, authorizeManual, withSession }) {
  const recipeDir = join(dataDir, 'recipes');
  const disposers = [];

  /**
   * Turn-end without a turn hook.
   *
   * The host exposes no public "the agent finished this turn" event a plugin can subscribe to
   * (afterResponse is ACP-internal), so the run cannot be closed from a callback. What IS
   * observable is the thing that actually matters: whether the model is still driving the
   * desktop. Every tool call in this file goes through `touch()`, so a model that stops calling
   * tools starts a countdown instead of leaving the capsule up until the 300 s lease expires —
   * the "agent 用完御屏后不会主动关闭" complaint. The lease stays the outer backstop; this is the
   * faster inner one, and it fires only while a run is actually lit.
   *
   * Deliberately NOT a heartbeat: it never renews anything. It is armed by work and disarmed by
   * finishing, so an idle session cannot keep the overlay alive.
   */
  // `|| 120000` keeps a malformed env value (NaN) from making setTimeout fire immediately and tear
  // down a run the moment it starts; the floor keeps negative values from doing the same.
  const idleMs = idleTimeoutMs();
  let idleTimer = null;
  const disarmIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const touch = () => {
    disarmIdle();
    // Only arm while the overlay is lit: a read-only session that never started a run must not
    // schedule a teardown for a run that does not exist.
    if (store.running !== true) return;
    idleTimer = setTimeout(fireIdle, idleMs);
    idleTimer.unref?.();
  };
  const fireIdle = () => {
    idleTimer = null;
    if (store.running !== true) return;
    // A command still in flight (40 s OCR, a long run) is not silence: without this guard the
    // timer fired under a live action, finished the run out from under it, and the next action
    // re-claimed — the capsule visibly flickered. Re-arm once; the wrapper's touch() after the
    // command returns re-arms it properly anyway.
    if (store.busy === true) {
      idleTimer = setTimeout(fireIdle, idleMs);
      idleTimer.unref?.();
      return;
    }
    store.line(`工具调用已静默 ${Math.round(idleMs / 1000)} 秒，自动收尾本轮`, 'info');
    void finishRun({ summary: '', reason: 'idle' }).catch((error) => {
      store.line(`自动收尾失败：${error?.message ?? error}`, 'warn');
    });
  };

  const refuse = (outcome, extra) => {
    store.counters.refused++;
    const entry = store.block({
      reason: `策略拒绝：${outcome.refusal}`,
      raw: extra ?? null,
    });
    // One wording for every refusal: the policy has no interactive verdict, so a refusal always
    // means "this will not happen through this plugin".
    return `[已拦截 ${entry.id}] ${outcome.refusal} 被本插件策略禁止。${outcome.advice}`;
  };

  /**
   * One registration point, so "did the model touch the desktop?" is answered once for all
   * twenty-three tools instead of in every execute(). The wrapper keeps the original `this`, the
   * marker that `defineTool` puts on the definition, and the return value; it only observes.
   */
  const register = (definition) => {
    const execute = definition.execute;
    if (typeof execute === 'function') {
      definition.execute = async function wrapped(args, exec) {
        const run = async () => {
          touch();
          try {
            return await execute.call(this, args, exec);
          } finally {
            touch();
          }
        };
        return typeof withSession === 'function' ? withSession(exec, run) : run();
      };
    }
    return ctx.tools.register(definition);
  };

  // A held mouse button outliving the run turns the whole desktop into a drag surface, so every
  // path that ends a run (computer_done, the panel's stop, idle self-close) releases first. The
  // wrapper is the only place that sees all of them.
  const releaseHeldButtons = async () => {
    for (const button of [...store.heldButtons]) {
      // Unconditional cleanup release: allowAnyTarget bypasses the window-under-cursor gate so a
      // held button is never left latched down just because focus/cursor moved before run end.
      try { await worker.call('pointer_mouse', { action: 'up', button, allowAnyTarget: true }, { timeoutMs: 4000 }); } catch { /* worker gone: nothing to release */ }
      store.heldButtons.delete(button);
    }
  };
  const finishRun = async (args) => {
    await releaseHeldButtons();
    store.clearAttempts?.();
    // The host always supplies the owner callback; the test fixtures do not, and computer_done has
    // always tolerated that (a run with no owner simply has nothing to collapse).
    if (typeof finishRunInner !== 'function') return undefined;
    return finishRunInner(args);
  };

  const d = { ctx, worker, store, dataDir, owned, finishRun, activity, ensureArmed, authorizeManual, recipeDir, register, refuse, disarmIdle, disposers };
  registerObserve(d);
  registerAct(d);
  registerPointer(d);
  registerLifecycle(d);
  registerPermission(d);

  return () => {
    void releaseHeldButtons().catch((error) => {
      store.line(`释放鼠标按键失败：${error?.message ?? error}`, 'warn');
    });
    for (const dispose of disposers) dispose();
    disposers.length = 0;
  };
}

export { POLICY };
export { NOT_EXECUTED_TEXT };
export { idleTimeoutMs };
