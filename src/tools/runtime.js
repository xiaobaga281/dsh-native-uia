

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
  return store.windows.find((w) => w.windowId === String(windowId)) ?? null;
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
  return Math.max(1000, Number(process.env.DSH_NATIVE_UIA_IDLE_MS ?? 20000) || 20000);
}
