export const STR = { type: 'string' };
export const INT = { type: 'integer' };
export const BOOL = { type: 'boolean' };
export const JSON_ARR = { type: 'array', items: { type: 'json' } };

export function text(value) {
  return [{ type: 'text', text: value }];
}

export function str(value, max = 60) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}~` : s;
}

export function windowOf(store, windowId) {
  const wid = String(windowId ?? '');
  if (wid === '') return null;
  const hit = store.windows.find((w) => String(w.windowId) === wid);
  if (hit) return hit;
  if (store.target && String(store.target.windowId) === wid) return store.target;
  return null;
}

export async function aborted(signal) {
  if (signal?.aborted === true) {
    const error = new Error('cancelled by the caller; any action already delivered to the desktop is not rolled back');
    error.code = 'cancelled';
    throw error;
  }
}

/**
 * The idle self-close window, in ms. One definition because two readers need the same number: the
 * countdown itself, and the config block on the plugin page that reports what is in force.
 */
export function idleTimeoutMs() {
  const raw = Number(process.env.DSH_NATIVE_UIA_IDLE_MS ?? 120000);
  // setTimeout overflows above 2^31-1 and fires immediately, so a huge env value would tear the
  // run down at once instead of keeping it alive. Clamp both ends around the documented default.
  const value = Number.isFinite(raw) && raw !== 0 ? raw : 120000;
  return Math.min(2_147_483_647, Math.max(1000, value));
}

/**
 * The single source for the permission-gate refusal wording. Three tool domains (act, pointer,
 * lifecycle) end a disallowed delivery with this same sentence — it was duplicated seven times
 * before, which is exactly how the copies drift apart.
 */
export const DISARMED_MSG = '桌面控制未获准：本次会话只保留观察。请在输入框上方的请求卡片上选择「允许」（若刚拒绝过，稍后用户再次要求控制时会重新弹出授权卡）；如果宿主无法弹出授权卡，或卡片超时后看不到，请让用户明确说出「我允许」，再调用 computer_authorize；也可以把需要操控桌面的步骤交回给用户执行。';
