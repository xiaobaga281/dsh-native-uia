/**
 * Normalize input-delivery evidence, not effect on the target application.
 * A terminal reply is not by itself proof that input was sent or absent.
 */
export function classifyDispatch({ phase = 'unknown', blocked = false, posted = false, partial = false, releasePosted, rejection } = {}) {
  const positive = posted === true || partial === true || releasePosted === true;
  if (releasePosted === false || phase === 'unknown' || phase === 'not-dispatched' && positive) {
    return { outcome: 'unknown', decision: 'unknown', uncertain: true };
  }
  if (phase === 'not-dispatched') {
    return blocked ? { outcome: 'blocked', decision: 'blocked', uncertain: false }
      : { outcome: 'not-dispatched', decision: 'failed', uncertain: false };
  }
  if (phase === 'terminal' && rejection === 'foreground-denied' && !positive)
    return { outcome: 'rejected', decision: 'failed', uncertain: false };
  if (phase === 'terminal' && partial === true) return { outcome: 'partial', decision: 'allowed', uncertain: false };
  if (phase === 'terminal' && posted === true) return { outcome: 'dispatched', decision: 'allowed', uncertain: false };
  // The native request is over, but its observable result is still unknown. Do not report failure
  // or successful delivery solely from a matched reply with missing input-transition fields.
  return { outcome: 'unknown', decision: 'unknown', uncertain: phase !== 'terminal' };
}

// Authoritative next-action projection. Input is trusted host state, never model arguments.
// It provides only a hint; the dispatch owner still validates scope, guards and freshness.
export const CUA_NEXT = Object.freeze({
  observe: 'observe_current_window',
  fullTree: 'read_full_tree',
  accessibility: 'check_accessibility',
  verifiedAction: 'perform_verified_action',
  checkWindow: 'check_window_state',
  inspectWindowInventory: 'inspect_window_inventory',
  showManually: 'show_window_manually',
  openManually: 'open_panel_manually',
  focusManually: 'focus_target_manually',
  inspectOpenSurface: 'inspect_open_surface',
  manualAction: 'manual_action_required',
  newBatch: 'new_batch',
  wait: 'wait_for_confirmation',
  inspectEffect: 'verify_expected_effect',
  inspectWithoutReplay: 'inspect_without_replay',
  checkGoal: 'check_task_goal',
  stop: 'stop_this_attempt',
});
export const CUA_NEXT_VALUES = Object.freeze(Object.values(CUA_NEXT));
const haltHints = new Set([CUA_NEXT.focusManually, CUA_NEXT.inspectOpenSurface, CUA_NEXT.manualAction, CUA_NEXT.newBatch]);

export function decideDesktopNext({status, reason, haltHint, restoreDiagnostic, verifiedAction,
  observationRecoveryUsed=false, effectStatus} = {}) {
  if (status==='blocked') return CUA_NEXT.stop;
  if (status==='uncertain' || effectStatus==='unknown') return CUA_NEXT.wait;
  if (status==='halted') {
    if (['interrupted','partial_dispatch','dispatched_interrupted'].includes(reason)) return CUA_NEXT.inspectWithoutReplay;
    if (reason==='emergency_stop' || reason==='window_inventory_attempt') return CUA_NEXT.stop;
    return haltHints.has(haltHint) ? haltHint : CUA_NEXT.newBatch;
  }
  if (status==='ready') return; // One ordinarily permitted write, no second authorization step.
  if (status==='reobserve') {
    if (verifiedAction) return CUA_NEXT.verifiedAction;
    if (restoreDiagnostic) return restoreDiagnostic==='restore_already_dispatched' ? CUA_NEXT.checkWindow : CUA_NEXT.showManually;
    if (reason==='control_surface_unverified') return CUA_NEXT.openManually;
    if (reason==='window_inventory_candidate') return CUA_NEXT.inspectWindowInventory;
    if (reason==='observation_recovery_exhausted' || reason==='ordinary_attempt_stopped') return CUA_NEXT.stop;
    if (['observation_too_slow','accessibility_unreadable','truncated_at_limit'].includes(reason))
      return CUA_NEXT.accessibility;
    if (reason==='full_tree_required') return observationRecoveryUsed ? CUA_NEXT.accessibility : CUA_NEXT.fullTree;
    if (['proof_expired_or_stale','action_not_dispatched','action_dispatched','fresh_observation_required'].includes(reason))
      return CUA_NEXT.observe;
    return;
  }
  if (effectStatus==='not_dispatched') return CUA_NEXT.stop;
  if (effectStatus==='partial_unverified') return CUA_NEXT.inspectWithoutReplay;
  if (effectStatus==='dispatched_unverified') return CUA_NEXT.inspectEffect;
  if (effectStatus==='verified_effect') return CUA_NEXT.checkGoal;
}

export function supersededCuaObservation() {
  const status='reobserve', reason='observation_superseded';
  return {status,writable:false,reason,...outputDesktopNext({status,reason})};
}

export function sceneRejectionCode({status,reason} = {}) {
  if (status==='uncertain') return 'SCENE_UNCERTAIN';
  if (status==='halted') {
    if (reason==='foreground_denied') return 'FOREGROUND_DENIED';
    if (reason!=='interrupted') return 'SCENE_CHANGED';
  }
  return 'SCENE_REOBSERVE';
}

export function effectStatusForDispatch(outcome, verified=false) {
  if (outcome==='dispatched') return verified ? 'verified_effect' : 'dispatched_unverified';
  if (outcome==='partial') return 'partial_unverified';
  if (outcome==='not-dispatched' || outcome==='blocked') return 'not_dispatched';
  return 'unknown';
}

export function outputDesktopNext(decision) {
  const next=decideDesktopNext(decision);
  return next ? {next} : {};
}

// Text-only gain adapters project the same decision as the typed CUA result.
export function describeDesktopNext(decision) {
  return formatDesktopNext(decideDesktopNext(decision));
}
export function formatDesktopNext(next) {
  if (!CUA_NEXT_VALUES.includes(next)) return '';
  const message={
    [CUA_NEXT.inspectEffect]:'复核同一目标的预期效果。不重复输入。',
    [CUA_NEXT.inspectWindowInventory]:'仅用原授权应用查看一次当前窗口清单；不切换窗口、不启动、不重放。不能确认唯一目标就询问用户。',
    [CUA_NEXT.inspectWithoutReplay]:'只核对现状，不要自动重放。',
    [CUA_NEXT.wait]:'等待确认；可以只读核对，不要自动重放。',
    [CUA_NEXT.stop]:'停止本次尝试，不自动重试。',
    [CUA_NEXT.checkGoal]:'核对已验证效果是否满足最终目标。',
    [CUA_NEXT.newBatch]:'原批次无法恢复；仍有独立的合法下一步时，另起新的 run_code。',
    [CUA_NEXT.focusManually]:'如果确实需要前台，请用户手动聚焦目标。',
    [CUA_NEXT.manualAction]:'由用户核对或完成，不重放。',
    [CUA_NEXT.inspectOpenSurface]:'只核对已经请求打开的界面，不重复打开。',
  }[next];
  return ' Next: '+next+'.'+(message?' '+message:'');
}

export function pointerDispatch({ handedOff = false, response, error } = {}) {
  if (!handedOff) return classifyDispatch({ phase: 'not-dispatched', blocked: true });
  if (!response || error?.phase === 'unknown') {
    if (error?.notSent === true || error?.phase === 'not-dispatched') return classifyDispatch({ phase: 'not-dispatched' });
    return classifyDispatch();
  }
  const releasePosted = response.releasePosted;
  const messages = Number.isSafeInteger(response.messages) && response.messages >= 0 ? response.messages : null;
  const posted = response.posted === true && !error;
  const partial = response.partial === true || !posted && (messages > 0 || releasePosted === true);
  return classifyDispatch({ phase: !posted && !partial && (response.dispatched === false || messages === 0)
    ? 'not-dispatched' : 'terminal', posted, partial, releasePosted });
}

export function popupDispatch(result, { handedOff = false } = {}) {
  const releasePosted = result?.releasePosted;
  const posted = result?.ok === true && handedOff;
  const partial = result?.partial === true || !posted && (Number.isSafeInteger(result?.completedClicks) && result.completedClicks > 0
    || releasePosted === true);
  const phase = result?.beforeDispatch === true || result?.notSent === true || result?.phase === 'not-dispatched'
    || result?.phase === 'terminal' && result?.dispatched === false && !partial ? 'not-dispatched'
    : result?.phase === 'terminal' || posted ? 'terminal' : 'unknown';
  return classifyDispatch({ phase, blocked: result?.beforeDispatch === true, posted, partial, releasePosted });
}
