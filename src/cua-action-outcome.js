import { classifyDispatch, effectStatusForDispatch, outputDesktopNext } from './dispatch-classification.js';

// Host-assessed input effect. Native dispatch and business outcomes are distinct.
export const CUA_EFFECT_STATUSES = Object.freeze([
  'not_dispatched', 'dispatched_unverified', 'partial_unverified', 'verified_effect', 'unknown',
]);
const actions = new Set([
  'show', 'activate', 'mouseMove', 'toggleMouse', 'click', 'drag', 'scroll',
  'pressKey', 'sendKeyEvent', 'invoke', 'performAction', 'setValue', 'selectText', 'typeText', 'paste',
]);
export const INVOKE_UNVERIFIED_NOTE = 'invoke returned because the UI Automation pattern call returned; it did not verify that the control acted. A provider can advertise InvokePattern and still do nothing. Read fresh window state and screenshot. If they are unchanged, do not repeat invoke: for an ordinary button, click(elementId) on the same fresh element uses a different pointer route. Do not automatically replay if the outcome is uncertain.';
export function reportCuaEffect(method, result, receipt, verified=false) {
  if (!actions.has(method) || !result || typeof result!=='object' || Array.isArray(result)) return result;
  const posted=result.dispatched, partial=result.partial===true || receipt?.partial===true;
  const matchesReceipt=!receipt || (posted===true
    ? receipt.phase==='terminal' && receipt.posted===true : receipt.phase==='not-dispatched');
  const untrustedOrIncomplete=typeof posted!=='boolean' || !matchesReceipt || partial && !receipt && result.releasePosted!==true;
  const disposition=untrustedOrIncomplete ? classifyDispatch() : classifyDispatch({
    phase: receipt?.phase??(posted?'terminal':'not-dispatched'),
    posted, partial, releasePosted: result.releasePosted,
  });
  const effectStatus=effectStatusForDispatch(disposition.outcome, verified && receipt?.phase==='terminal' && receipt.posted===true);
  // A provider-supplied effectStatus or next is never authoritative.
  const projected={...result,effectStatus,...outputDesktopNext({effectStatus})};
  if (method==='invoke' && effectStatus==='dispatched_unverified') projected.note=INVOKE_UNVERIFIED_NOTE;
  return projected;
}
