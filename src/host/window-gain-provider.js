import { identity } from './cordis-adapter.js';

const relevant = new Set(['cuaAccess', 'computerUse', 'yupingEmbeddedProvider']);
const reason = () => Object.assign(new Error('窗口授权提供者已经变化，旧请求已失效。'), { code: 'CANCELLED' });

/** Profile-local, live window-access identity. Capability fields describe only API availability. */
export function createWindowGainProvider(ctx) {
  let state, closed = false, probeQueued = false;
  const listeners = new Set();
  const read = (name) => {
    try { return identity(ctx.get?.(name)); } catch { return undefined; }
  };
  function snapshot() {
    if (closed) return state;
    const provider = read('cuaAccess'), backend = read('computerUse'), embedded = read('yupingEmbeddedProvider');
    const authorizeRead = provider?.authorizeWindowRead, authorizeObservation = provider?.authorizeObservationBinding;
    if (state && state.provider === provider && state.backend === backend && state.embedded === embedded &&
        state.authorizeRead === authorizeRead && state.authorizeObservation === authorizeObservation) return state;
    const previous = state;
    const controller = new AbortController();
    state = { provider, backend, embedded, authorizeRead, authorizeObservation, controller, signal: controller.signal,
      ready: typeof authorizeRead === 'function' && typeof authorizeObservation === 'function' };
    if (previous) {
      previous.controller.abort(reason());
      for (const notify of listeners) {
        try { notify(state, previous); } catch { /* continue invalidating other consumers */ }
      }
    }
    return state;
  }
  snapshot();
  // Cordis exposes the same signal to its embedded-kernel supervisor. Probe once
  // during the event and once after it in case a host announces replacement early.
  const off = ctx.on?.('internal/service', (name) => {
    if (!relevant.has(name)) return;
    snapshot();
    if (probeQueued) return;
    probeQueued = true;
    queueMicrotask(() => { probeQueued = false; snapshot(); });
  });
  return {
    snapshot,
    subscribe(notify) { listeners.add(notify); return () => listeners.delete(notify); },
    close() {
      if (closed) return;
      closed = true;
      off?.();
      state.controller.abort(reason());
      listeners.clear();
    },
  };
}
