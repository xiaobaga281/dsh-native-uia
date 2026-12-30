/**
 * Multimodal image return for YuPing tools.
 *
 * Official `cua.screenshot` returns `[{type:'text'}, {type:'image', attachment}]`
 * (kernel/cua/lib/index.js renderResult), and DSH's own read_image tool does the same. YuPing
 * tools that produce a PNG (annotate / screen, and parse with `includeImage`) append the same
 * image block so the model sees the capture in the same call instead of calling read_image.
 *
 * This module adds the image block without touching any tool's text output or return value:
 *   - `execute()` still returns the same string, so all existing text assertions are unchanged;
 *   - after a successful call, the `projectContent(exec, result)` hook appends one
 *     `{type:'image', attachment}` block for tools that opted in.
 *
 * Why a side channel (exec -> ref) instead of returning an object from `execute`:
 * `output.render(args, value)` receives only the canonical value, not the execution, so it cannot
 * consult the model route or the attachment service. `projectContent(exec, result)` can, and the
 * runtime already invokes it with the exact same execution object that was passed to execute.
 *
 * Everything here is optional: a host without `attachments`/`llm` services, a model route that
 * does not declare `image` input, an oversized image, or any save failure simply yields no image
 * block and the tool behaves exactly as before.
 */

/** @typedef {{ attachment: object, name?: string }} PendingImage */

import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

/**
 * Resolve the current model route and whether it accepts images. Mirrors the check in DSH's
 * read_image (`assertImageCapableRoute`): explicit config from the session request header wins,
 * agent options are the fallback. Any failure (no route, no llm service, resolve throws) is
 * treated as "not image capable" so we never send an image a model cannot accept.
 */
async function routeSupportsImages(ctx, execution, signal) {
  try {
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined;
    if (!llm || typeof llm.resolveModelInfo !== 'function') return false;
    const agent = execution?.agent;
    let routed;
    try {
      routed = agent?.session?.requestHeader?.()?.config;
    } catch {
      routed = undefined;
    }
    const provider = routed?.provider ?? agent?.options?.provider;
    const model = routed?.model ?? agent?.options?.model;
    if (provider === undefined || model === undefined) return false;
    const info = await llm.resolveModelInfo(provider, model, signal);
    const mods = info?.inputModalities;
    return Array.isArray(mods) && mods.includes('image');
  } catch {
    return false;
  }
}

/** Whether the deployment's attachment store accepts this PNG within its advertised limits. */
function withinImageLimitsReason(attachments, data, dims) {
  const limits = attachments?.imageLimits;
  if (!limits || typeof limits !== 'object') return null;
  if (Array.isArray(limits.mediaTypes) && !limits.mediaTypes.includes('image/png')) return 'media_type_unsupported';
  const maxBytes = Number(limits.maxImageBytes);
  if (Number.isFinite(maxBytes) && maxBytes > 0 && data.byteLength > maxBytes) return 'bytes_limit';
  const maxDim = Number(limits.maxImageDimension);
  if (Number.isFinite(maxDim) && maxDim > 0 && dims && (dims.width > maxDim || dims.height > maxDim)) return 'dimension_limit';
  const maxPixels = Number(limits.maxImagePixels);
  if (Number.isFinite(maxPixels) && maxPixels > 0 && dims && dims.width * dims.height > maxPixels) return 'pixels_limit';
  return null;
}

/**
 * Per-registration image return coordinator.
 *
 * @param {object} ctx Cordis context (only `ctx.get` is used, and only lazily).
 */
export function createImageReturn(ctx) {
  /** @type {WeakMap<object, PendingImage>} */
  const keyed = new WeakMap();
  // All phases share the exact delegated execution. IDs can recur across calls.
  const protectedResults = new WeakMap(), finalizedResults = new WeakSet(), dropReasons = new WeakMap();
  const noteDrop = (execution, reason) => { if (execution && typeof execution === 'object' && reason) dropReasons.set(execution, reason); };
  const lastReason = (execution) => (execution && typeof execution === 'object' ? dropReasons.get(execution) ?? null : null);
  const deny = () => Object.assign(new Error('窗口授权或画面已变化，未返回观察结果。'),
    {code:'YUPING_OBSERVATION_REVOKED'});
  function protect(execution, canDeliver, discard) {
    if (!execution || typeof execution !== 'object' || typeof canDeliver !== 'function') return;
    const original=protectedResults.get(execution);
    protectedResults.set(execution,{canDeliver:()=>!execution.signal?.aborted
      && (!original || original.canDeliver()) && canDeliver(),
      discard:()=>{try{original?.discard?.();}finally{discard?.();}}});
  }
  function assertDeliverable(execution) {
    if(finalizedResults.has(execution))throw deny();
    const proof=protectedResults.get(execution);
    if(!proof)return;
    let allowed=false;
    try{allowed=proof.canDeliver()===true;}catch{/* stale or unavailable proof */}
    if(allowed)return;
    try{proof.discard?.();}catch{/* rejection stays fail-closed even if local cleanup fails */}
    protectedResults.delete(execution);
    finalizedResults.add(execution);
    throw deny();
  }
  function finalize(execution,result) {
    keyed.delete(execution);
    assertDeliverable(execution);
    const proof=protectedResults.get(execution);
    if(protectedResults.delete(execution))finalizedResults.add(execution);
    if(proof && result?.isError)try{proof.discard?.();}catch{/* cleanup must not change the error */}
    // Throwing above is intentional: DSH discards both result.content and result.value.
    // Returning replacement text would leave the original value available to PTC.
  }

  /**
   * Queue an image for the call that is currently executing. Must be awaited from inside
   * `execute`. Returns true only when the image was validated and durably saved.
   *
   * @param {object} execution the execution object passed to `execute`
   * @param {{ load: Function, width?: number, height?: number, name?: string }} image
   * @returns {Promise<boolean | (() => boolean)>}
   */
  async function attach(execution, image, canPublish, deferPublish, canProject = canPublish, signal = execution?.signal) {
    try {
      if (!execution || typeof execution !== 'object') return false;
      const valid = () => !signal?.aborted && !execution.signal?.aborted && !finalizedResults.has(execution) && (!canPublish || canPublish());
      if (!valid()) { noteDrop(execution, 'cancelled'); return false; }
      const attachments = typeof ctx?.get === 'function' ? ctx.get('attachments') : undefined;
      if (!attachments || typeof attachments.saveImage !== 'function') { noteDrop(execution, 'no_attachment_service'); return false; }
      if (!(await routeSupportsImages(ctx, execution, signal))) { noteDrop(execution, 'model_no_image'); return false; }
      if (!valid()) { noteDrop(execution, 'cancelled'); return false; }
      const data = image.load(attachments.imageLimits);
      if (!data || typeof data.byteLength !== 'number' || data.byteLength <= 0) { noteDrop(execution, 'empty_or_oversized'); return false; }
      const limitCheck = withinImageLimitsReason(attachments, data, { width: Number(image.width) || 0, height: Number(image.height) || 0 });
      if (limitCheck) { noteDrop(execution, limitCheck); return false; }
      const ref = await attachments.saveImage({
        data,
        mediaType: 'image/png',
        name: String(image.name || 'yuping-capture.png'),
      });
      if (!ref || typeof ref !== 'object' || ref.attachmentId === undefined || !valid()) { noteDrop(execution, 'save_failed'); return false; }
      const publish = () => {
        if (!valid()) { noteDrop(execution, 'cancelled'); return false; }
        dropReasons.delete(execution);
        keyed.set(execution, {attachment:ref,agent:execution.agent,at:performance.now(),canProject});
        return true;
      };
      return deferPublish ? publish : publish();
    } catch {
      noteDrop(execution, 'error');
      return false;
    }
  }

  /**
   * `projectContent(exec, result)` implementation: append the image to the rendered content.
   * Returns `undefined` when there is nothing to add, which makes the runtime keep the original
   * content untouched. The pending entry is always consumed so a failed call cannot leak an
   * image into a later call with the same id.
   */
  function project(execution, result) {
    const pending = keyed.get(execution);
    keyed.delete(execution);
    if (!pending || pending.agent !== execution?.agent) {
      assertDeliverable(execution);
      return undefined;
    }
    if (pending.canProject) protect(execution,()=>performance.now()-pending.at<=20000 && pending.canProject());
    assertDeliverable(execution);
    if (!result || result.isError === true || execution.signal?.aborted || performance.now()-pending.at > 20000) return undefined;
    const base = Array.isArray(result.content) ? result.content : [];
    if (base.some((block) => block && block.type === 'image')) return undefined;
    return [...base, { type: 'image', attachment: pending.attachment }];
  }

  /**
   * Attach a PNG file that this call just wrote. The file size is checked before reading so an
   * oversized screenshot is never loaded into memory just to be rejected. Returns false (and
   * leaves text output untouched) on any failure.
   */
  async function attachFile(execution, filePath, { width, height, name, canPublish, deferPublish=false, canProject=canPublish } = {}) {
    try {
      return await attach(execution, {
        load(limits) {
          const maxBytes = Number(limits?.maxImageBytes);
          const {size} = statSync(filePath);
          if (size <= 0 || (maxBytes > 0 && size > maxBytes)) return;
          return readFileSync(filePath);
        },
        width,
        height,
        name: name || basename(filePath),
      }, canPublish, deferPublish, canProject);
    } catch {
      return false;
    }
  }

  /** Attach an in-memory PNG (e.g. `cap.pngBase64` from computer_parse, which writes no file). */
  async function attachBase64(execution, base64, { width, height, name, canPublish, deferPublish = false, canProject=canPublish, signal } = {}) {
    try {
      const text = String(base64 ?? '');
      if (!text) return false;
      return await attach(execution, {
        load: () => Buffer.from(text, 'base64'),
        width,
        height,
        name: name || 'yuping-window.png',
      }, canPublish, deferPublish, canProject, signal);
    } catch {
      return false;
    }
  }

  return { attachFile, attachBase64, project, protect, finalize, lastReason };
}
