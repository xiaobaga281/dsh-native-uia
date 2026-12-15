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
async function routeSupportsImages(ctx, execution) {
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
    const info = await llm.resolveModelInfo(provider, model, execution?.signal);
    const mods = info?.inputModalities;
    return Array.isArray(mods) && mods.includes('image');
  } catch {
    return false;
  }
}

/** Whether the deployment's attachment store accepts this PNG within its advertised limits. */
function withinImageLimits(attachments, data, dims) {
  const limits = attachments?.imageLimits;
  if (!limits || typeof limits !== 'object') return true;
  if (Array.isArray(limits.mediaTypes) && !limits.mediaTypes.includes('image/png')) return false;
  const maxBytes = Number(limits.maxImageBytes);
  if (Number.isFinite(maxBytes) && maxBytes > 0 && data.byteLength > maxBytes) return false;
  const maxDim = Number(limits.maxImageDimension);
  if (Number.isFinite(maxDim) && maxDim > 0 && dims && (dims.width > maxDim || dims.height > maxDim)) return false;
  const maxPixels = Number(limits.maxImagePixels);
  if (Number.isFinite(maxPixels) && maxPixels > 0 && dims && dims.width * dims.height > maxPixels) return false;
  return true;
}

/**
 * Per-registration image return coordinator.
 *
 * @param {object} ctx Cordis context (only `ctx.get` is used, and only lazily).
 */
export function createImageReturn(ctx) {
  /** @type {WeakMap<object, PendingImage>} */
  const keyed = new WeakMap();
  /** @type {Map<string, PendingImage>} */
  const byCall = new Map();
  const MAX_PENDING = 32;

  /**
   * Queue an image for the call that is currently executing. Must be awaited from inside
   * `execute`. Returns true only when the image was validated and durably saved.
   *
   * @param {object} execution the execution object passed to `execute`
   * @param {{ data: Uint8Array, width?: number, height?: number, name?: string }} image
   * @returns {Promise<boolean>}
   */
  async function attach(execution, image) {
    try {
      if (!execution || typeof execution !== 'object') return false;
      const attachments = typeof ctx?.get === 'function' ? ctx.get('attachments') : undefined;
      if (!attachments || typeof attachments.saveImage !== 'function') return false;
      if (!(await routeSupportsImages(ctx, execution))) return false;
      const data = image?.data;
      if (!data || typeof data.byteLength !== 'number' || data.byteLength <= 0) return false;
      if (!withinImageLimits(attachments, data, { width: Number(image.width) || 0, height: Number(image.height) || 0 })) {
        return false;
      }
      const ref = await attachments.saveImage({
        data,
        mediaType: 'image/png',
        name: String(image.name || 'yuping-capture.png'),
      });
      if (!ref || typeof ref !== 'object' || ref.attachmentId === undefined) return false;
      const callId = typeof execution.callId === 'string' ? execution.callId : '';
      if (callId) {
        if (byCall.size >= MAX_PENDING) {
          const oldest = byCall.keys().next().value;
          if (oldest !== undefined) byCall.delete(oldest);
        }
        byCall.set(callId, { attachment: ref });
      }
      // Key by execution identity (and by callId as a fallback): the runtime hands the same
      // execution object to execute() and projectContent(), while tests may project a clone.
      if (execution && typeof execution === 'object') keyed.set(execution, { attachment: ref });
      return true;
    } catch {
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
    let pending;
    const callId = typeof execution?.callId === 'string' ? execution.callId : '';
    if (execution && typeof execution === 'object') pending = keyed.get(execution);
    if (!pending && callId) pending = byCall.get(callId);
    if (!pending) return undefined;
    // Always clear both indexes: an execution identity hit must not leave the callId entry behind
    // for a later call (or a test double) that reuses the id.
    if (execution && typeof execution === 'object') keyed.delete(execution);
    if (callId) byCall.delete(callId);
    if (!result || result.isError === true) return undefined;
    const base = Array.isArray(result.content) ? result.content : [];
    if (base.some((block) => block && block.type === 'image')) return undefined;
    return [...base, { type: 'image', attachment: pending.attachment }];
  }

  /**
   * Attach a PNG file that this call just wrote. The file size is checked before reading so an
   * oversized screenshot is never loaded into memory just to be rejected. Returns false (and
   * leaves text output untouched) on any failure.
   */
  async function attachFile(execution, filePath, { width, height, name } = {}) {
    try {
      const attachments = typeof ctx?.get === 'function' ? ctx.get('attachments') : undefined;
      if (!attachments || typeof attachments.saveImage !== 'function') return false;
      if (!(await routeSupportsImages(ctx, execution))) return false;
      const limits = attachments.imageLimits;
      const maxBytes = Number(limits?.maxImageBytes);
      const stat = statSync(filePath);
      if (Number.isFinite(maxBytes) && maxBytes > 0 && stat.size > maxBytes) return false;
      if (stat.size <= 0) return false;
      return await attach(execution, {
        data: readFileSync(filePath),
        width,
        height,
        name: name || basename(filePath),
      });
    } catch {
      return false;
    }
  }

  /** Attach an in-memory PNG (e.g. `cap.pngBase64` from computer_parse, which writes no file). */
  async function attachBase64(execution, base64, { width, height, name } = {}) {
    try {
      const text = String(base64 ?? '');
      if (!text) return false;
      return await attach(execution, {
        data: Buffer.from(text, 'base64'),
        width,
        height,
        name: name || 'yuping-window.png',
      });
    } catch {
      return false;
    }
  }

  return { attachFile, attachBase64, project };
}
