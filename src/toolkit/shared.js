/**
 * Shared pure helpers for 御屏's tool surface.
 *
 * Everything here is either stateless (region parsing/labels, prompt-text sanitizing, UIA line
 * ranking, capture retention) or a single consent gate (`authorizeVisionWindow`), so the
 * per-tool registration modules stay focused on tool schemas and wording.
 * `src/yuping-tools.js` re-exports the public names for existing importers.
 */
import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { identity as serviceIdentity } from '../host/cordis-adapter.js';
import { textMatchScore } from '../vision-format.js';

/** Reused parameter fragments so every tool declares identical `{ type: ... }` objects. */
export const STR = { type: 'string' };
export const INT = { type: 'integer' };

const CAPTURE_KEEP = 24;
const SCREEN_KEEP = 12;
const POPUP_KEEP = 12;

export function text(value) {
  return [{ type: 'text', text: String(value) }];
}

/**
 * Delete all but the newest `keep` files matching `<prefix>*<suffix>` in `dir`, returning how many
 * were removed. Only files whose name matches both ends are considered; unrelated files stay.
 */
function pruneCaptureFiles(dir, prefix, suffix, keep, fallbackKeep) {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.startsWith(prefix) && e.name.endsWith(suffix))
      .map((e) => ({ name: e.name, mtimeMs: statSync(join(dir, e.name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    let removed = 0;
    for (const entry of entries.slice(Math.max(1, Number(keep) || fallbackKeep))) {
      try { unlinkSync(join(dir, entry.name)); removed += 1; } catch { /* 已被并发删除或仍被占用；跳过继续清理其余文件 */ }
    }
    return removed;
  } catch {
    return 0;
  }
}

/**
 * Keep only the most recent Set-of-Mark captures. These PNGs are full screenshots, so leaving
 * them forever leaks disk space and sensitive screen content. Only files this tool created are
 * considered; unrelated files in the directory are untouched.
 */
export function pruneCaptures(dir, keep = CAPTURE_KEEP) {
  return pruneCaptureFiles(dir, 'window-', '-som.png', keep, CAPTURE_KEEP);
}

/**
 * Keep only the most recent full-desktop captures (`screen-*.png`). This is deliberately a
 * separate rule from `pruneCaptures` (which owns `window-*-som.png`), so neither retention policy
 * can delete the other tool's files.
 */
export function pruneScreenCaptures(dir, keep = SCREEN_KEEP) {
  return pruneCaptureFiles(dir, 'screen-', '.png', keep, SCREEN_KEEP);
}

/**
 * Keep only the most recent popup captures (`popup-*.png`). Independent from window/screen
 * retention so each tool's cleanup only ever touches its own files.
 */
export function prunePopupCaptures(dir, keep = POPUP_KEEP) {
  return pruneCaptureFiles(dir, 'popup-', '.png', keep, POPUP_KEEP);
}

/** Region box in captured-image pixels; a `rel:` spec is 0..999 of the image size. */
export function screenRegionBounds(region, imageWidth, imageHeight) {
  if (!region || typeof region !== 'object') return null;
  if (region.relative === true) {
    const x1 = (region.x / 1000) * imageWidth;
    const y1 = (region.y / 1000) * imageHeight;
    return {
      x1,
      y1,
      x2: x1 + (region.w / 1000) * imageWidth,
      y2: y1 + (region.h / 1000) * imageHeight,
    };
  }
  return { x1: region.x, y1: region.y, x2: region.x + region.w, y2: region.y + region.h };
}

/**
 * Extra observers are a pure gain only if they preserve the official per-application consent
 * model. A model-supplied windowId is not authority: the Agent must own the selected appHandle,
 * the window must have been observed through an authorized CUA operation, and consent must still
 * be valid when OCR/Set-of-Mark runs.
 */
export async function authorizeVisionWindow(ctx, args, execution) {
  const appHandle = String(args.appHandle ?? '').trim();
  const windowId = String(args.windowId ?? '').trim();
  if (!appHandle) {
    return { ok: false, error: '缺少 appHandle：请先在同一会话调用 cua 的 getApp 获得应用句柄，再传入已观察的 windowId。' };
  }
  const cuaAccess = typeof ctx.get === 'function' ? ctx.get('cuaAccess') : undefined;
  if (!cuaAccess || typeof cuaAccess.authorizeWindowRead !== 'function') {
    return { ok: false, error: '当前宿主没有可用的 cuaAccess 授权服务，无法进行后台 OCR/标注。' };
  }
  const agent = execution?.agent;
  if (!agent || !agent.id) {
    return { ok: false, error: '无法识别当前会话，已拒绝未授权的窗口读取。' };
  }
  const signal = execution?.signal;
  const cancelled = () => ({ ok: false, error: '窗口读取请求已取消。' });
  if (signal?.aborted) return cancelled();
  let identity;
  try {
    identity = await cuaAccess.authorizeWindowRead(agent.id, appHandle, windowId, signal);
    if (serviceIdentity(ctx.get('cuaAccess')) !== serviceIdentity(cuaAccess)) identity = undefined;
  } catch {
    identity = undefined;
  }
  if (signal?.aborted) return cancelled();
  if (!identity) {
    return { ok: false, error: '未获准读取该窗口：需要同一会话先通过 cua getApp 授权该应用，再用 getState/listWindows/screenshot 观察此 windowId；授权撤销后也会失效。' };
  }
  const appName = String(identity.name ?? '');
  // Some Windows selections expose the process image only as iconPath. Fresh capture
  // revalidates this path against the actual window process inside wgc.exe; it is never
  // accepted as proof of authorization on its own.
  const executablePath = typeof identity.executablePath === 'string' && identity.executablePath.trim()
    ? String(identity.executablePath)
    : typeof identity.iconPath === 'string' && /\.exe$/i.test(identity.iconPath) && /^(?:[a-z]:[\\/]|\\\\)/i.test(identity.iconPath)
      ? identity.iconPath : '';
  // Keep the authoritative application identity available to gain-layer actions (popup clicks
  // reuse the same confirm-on-risk rules as official CUA requests) and to the audit journal.
  const application = {
    id: String(identity.id ?? ''),
    name: appName,
    ...(executablePath ? { executablePath } : {}),
  };
  return { ok: true, appHandle, windowId, appName, application };
}

/** The binding is consulted again at a helper's synchronous send boundary. */
export function windowReadIo(execution, proof) {
  const signal = execution?.signal;
  return { signal, beforeSend() {
    if (signal?.aborted || proof && !proof.current()) {
      throw Object.assign(new Error('当前窗口授权已失效，未派发新的读取。'), {code:'CANCELLED'});
    }
  }};
}

/**
 * DSH `systemPrompt` renders `{{var}}` as template variables and throws on unknown names
 * (such as recipe syntax examples or user-saved app notes). Separate adjacent braces so no
 * `{{` or `}}` sequence can survive in dynamic system prompt text.
 */
export function sanitizeSystemPromptText(value) {
  return String(value)
    .replace(/\{+/g, (m) => (m.length > 1 ? [...m].join(' ') : m))
    .replace(/\}+/g, (m) => (m.length > 1 ? [...m].join(' ') : m));
}

/**
 * Parse a `region` specification for `computer_parse`:
 *   - "x,y,w,h" => window-local pixel box
 *   - "rel:x,y,w,h" => 0..999 relative coordinate box
 *   - JSON string or plain object `{ x, y, w, h, relative? }`
 */
export function parseRegionSpec(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (s.startsWith('{')) {
      try {
        return parseRegionSpec(JSON.parse(s));
      } catch {
        return { error: 'region JSON 格式无效，请传 "x,y,w,h"、"rel:x,y,w,h" 或 {"x":0,"y":0,"w":400,"h":300}' };
      }
    }
    const isRel = /^rel\s*:/i.test(s);
    const body = isRel ? s.replace(/^rel\s*:/i, '').trim() : s;
    const nums = body.split(/[\s,]+/).filter(Boolean).map(Number);
    if (nums.length !== 4 || !nums.every(Number.isFinite) || nums[2] <= 0 || nums[3] <= 0) {
      return { error: `region "${raw}" 无效，需要四个数字（x,y,w,h）且宽高 > 0` };
    }
    return { x: nums[0], y: nums[1], w: nums[2], h: nums[3], relative: isRel };
  }
  if (typeof raw === 'object') {
    const x = Number(raw.x);
    const y = Number(raw.y);
    const w = Number(raw.w);
    const h = Number(raw.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
      return { error: 'region 对象需要有效数字 x, y, w (>0), h (>0)' };
    }
    return { x, y, w, h, relative: raw.relative === true };
  }
  return { error: 'region 类型无效，请传 "x,y,w,h" 或 "rel:x,y,w,h"' };
}

export function regionLabel(region) {
  if (!region) return '';
  return `，裁剪区域=${region.relative ? 'rel:' : ''}(${region.x},${region.y},${region.w}x${region.h})`;
}

/**
 * Rank the lines of a UIA accessibility-tree snapshot against a query so `computer_find` can merge
 * them with fresh OCR hits. Pure string work; ordering is score first, snapshot order second.
 */
export function findUiaMatches(tree, query, limit = 12) {
  const q = String(query ?? '').trim();
  if (!q) return [];
  const scored = String(tree ?? '').split(/\r?\n/).map((line, index) => ({
    line: line.trim(),
    index,
    score: textMatchScore(q, line),
  })).filter((item) => item.line !== '' && item.score > 0);
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit);
}
