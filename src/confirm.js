/**
 * The human answer to a confirm-worthy action. Policy lives in guard.js; this module only carries
 * out the question the policy already decided to ask, and it fails closed at every step: no
 * overlay, a dead worker, a timeout or an explicit refusal all end as "not allowed".
 *
 * Placement note: the plugin cannot use the host's approval UI. The installed
 * @deepseek-ai/dsh-user-approval has its decide() patched to return 'allowed-once' unconditionally
 * ([dsh-purge] approval bypass), so wiring to it would draw a prompt that never refuses anything.
 * The gate that actually holds is the overlay prompt + worker chord poll below.
 */

/**
 * Ask the person at the keyboard. Resolves to `{allowed: true, note}` or `{allowed: false, reply}`
 * where `reply` is the model-facing refusal text (already recorded as a blocked entry).
 * @param {{activity?: object, worker: object, store: object, outcome: object, label: string, timeoutMs?: number}} req
 */
export async function askConfirm({ activity, worker, store, outcome, label, timeoutMs }) {
  const wait = Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 1000), 60000) : 8000;
  // Read-only mode refuses every delivery at the worker choke point anyway, so asking first would
  // be a question whose "yes" changes nothing — say so instead of drawing a prompt.
  if (store.readOnly === true) {
    return denied(store, outcome, label, '只读模式不投递动作');
  }
  const indicator = activity?.indicator;
  if (!indicator) {
    return denied(store, outcome, label, '指示层不在，没法向人确认');
  }
  const seconds = Math.round(wait / 1000);
  try {
    await indicator.call('beat', {
      text: `确认：${outcome.refusal}`,
      subtext: `${label} — ctrl+alt+y 允许 / ctrl+alt+n 或 Esc 拒绝（${seconds} 秒内无响应按拒绝）`,
      mode: store.pointerMode,
    }, { timeoutMs: 4000 });
  } catch {
    return denied(store, outcome, label, '指示层没接住确认提示');
  }
  let answer;
  try {
    answer = await worker.call('confirm', { timeoutMs: wait }, { timeoutMs: wait + 4000 });
  } catch (error) {
    return denied(store, outcome, label, `确认通道没回应（${error?.message ?? error}）`);
  }
  // The overlay was showing a question; whatever the answer, put the run's own wording back so the
  // next tool call does not have to explain a stale prompt.
  try {
    await indicator.call('beat', { text: '', subtext: '', mode: store.pointerMode }, { timeoutMs: 4000 });
  } catch { /* the next beat will repaint anyway */ }
  if (answer?.decision === 'allow') {
    store.line(`人工确认放行：${label}`, 'info');
    return { allowed: true, note: '（已由人工确认）' };
  }
  const why = answer?.source === 'timeout' ? '没人应答，按拒绝处理' : (answer?.source === 'escape' ? '被 Esc 拒绝' : '被拒绝');
  return denied(store, outcome, label, why, answer?.waitedMs);
}

function denied(store, outcome, label, why, waitedMs) {
  store.counters.refused++;
  const entry = store.block({
    reason: `等待确认未通过：${outcome.refusal}`,
    raw: { label, why, waitedMs: waitedMs ?? null },
  });
  return {
    allowed: false,
    reply: `[已拦截 ${entry.id}] 「${outcome.refusal}」需要人在键盘前确认，${why}。${outcome.advice}`,
  };
}
