/**
 * Single preference bridge between 御屏's settings (`Store`) and the official `ui-cua`
 * (`@deepseek-ai/dsh-cua`) host preferences (`cuaInputPreference`, `cuaPreviewPreference`,
 * `cuaAnimationPreference`).
 *
 * - In DSH Desktop (`ui-cua` provided by the host web-app, not re-declared by 御屏): edits `ui-cua`'s volatile
 *   profile config through `configEditor` — zero duplicate Cordis service registration.
 * - `cuaPreviewPreference` / `cuaAnimationPreference` are optional, so standalone and test
 *   contexts register lightweight local fallbacks via `ctx.provide(...)` and every consumer keeps
 *   working. `cuaInputPreference` is declared in `cordis.patch.yml` as a hard `inject`, so the
 *   plugin cannot load without it and its fallback only serves those same contexts.
 * - DSH 0.4 changed the official `blockSystemInput` default from true to false. At startup the
 *   saved 御屏 pointer mode therefore wins for the input policy (so a saved background mode is not
 *   overwritten into foreground); once the embedded kernel takes ownership, reconcileInput()
 *   writes that policy to the official preference. Runtime external edits still backfill 御屏.
 */
export function createPreferenceBridge(ctx, store, optional, hooks = {}) {
  const channels = {};
  const disposers = [];

  function bindChannel(serviceName, configField, getBlocked, applyBlocked, { registerable = false, startup = 'host' } = {}) {
    const listeners = new Set();
    const consumers = new Set();
    const existing = optional(serviceName);
    if (existing) {
      const syncFromHost = (emit) => {
        let blocked;
        try { blocked = existing.blocked?.get?.(); } catch { blocked = undefined; }
        if (typeof blocked !== 'boolean') return;
        if (emit) {
          if (applyBlocked(blocked)) {
            try { hooks.onExternalChange?.(configField, blocked); } catch { /* 外部监听回调失败不影响主同步 */ }
          }
          return;
        }
        if (startup !== 'store') applyBlocked(blocked);
      };
      syncFromHost(false);
      if (typeof existing.onChange === 'function') {
        const off = existing.onChange(() => syncFromHost(true));
        if (typeof off === 'function') disposers.push(off);
      }
    } else if (typeof ctx.provide === 'function') {
      const impl = {
        blocked: { get: getBlocked },
        onChange: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        ...(registerable
          ? {
            register: () => {
              const token = Symbol(serviceName);
              consumers.add(token);
              return () => { consumers.delete(token); };
            },
            available: () => consumers.size > 0,
          }
          : {}),
      };
      ctx.provide(serviceName, impl);
    }
    channels[configField] = { serviceName, getBlocked, applyBlocked, listeners, consumers };
  }

  bindChannel(
    'cuaInputPreference',
    'blockSystemInput',
    () => store.pointerMode !== 'foreground',
    (blocked) => {
      if (blocked === false && store.pointerMode !== 'foreground') return store.setPointerMode('foreground');
      if (blocked === true && store.pointerMode === 'foreground') return store.setPointerMode('background');
      return false;
    },
    { startup: 'store' },
  );
  bindChannel(
    'cuaPreviewPreference',
    'blockPreview',
    () => store.livePreview !== true,
    (blocked) => {
      const next = !blocked;
      if (store.livePreview === next) return false;
      return store.setLivePreview(next);
    },
    { registerable: true },
  );
  bindChannel(
    'cuaAnimationPreference',
    'blockAnimations',
    () => store.winAnimOn !== true,
    (blocked) => {
      const next = !blocked;
      if (store.winAnimOn === next) return false;
      return store.setWinAnim(next);
    },
    { registerable: true },
  );

  async function editUiCua(patch) {
    const editor = optional('configEditor');
    if (!editor || typeof editor.entries !== 'function' || typeof editor.edit !== 'function') return false;
    const rows = editor.entries();
    const entry = rows.find((e) => e?.options?.id === 'ui-cua');
    if (!entry) return false;
    try {
      await editor.edit(entry, (current) => ({ ...(current ?? {}), ...patch }));
      return true;
    } catch {
      return false;
    }
  }

  function notify(configField) {
    const ch = channels[configField];
    if (!ch) return;
    for (const fn of ch.listeners) { try { fn(); } catch { /* 单个监听器抛错不应阻断其它监听器 */ } }
    void editUiCua({ [configField]: ch.getBlocked() });
  }

  function syncAll() {
    const patch = {};
    for (const [field, ch] of Object.entries(channels)) patch[field] = ch.getBlocked();
    return editUiCua(patch);
  }

  /** Align the official input switch with 御屏's saved mode before the embedded kernel mounts. */
  async function reconcileInput() {
    const ch = channels.blockSystemInput;
    if (!ch) return 'unavailable';
    const existing = optional('cuaInputPreference');
    if (!existing) return 'unavailable';
    let blocked;
    try { blocked = existing.blocked?.get?.(); } catch { blocked = undefined; }
    if (typeof blocked !== 'boolean') return 'unavailable';
    const desired = ch.getBlocked();
    if (blocked === desired) return 'aligned';
    if (await editUiCua({ blockSystemInput: desired })) return 'updated';
    // Unwritable official profile: mirror the live official value so the UI pointer mode and
    // the kernel system-input policy never diverge.
    ch.applyBlocked(blocked);
    return 'mirrored';
  }

  function available(configField) {
    const ch = channels[configField];
    if (!ch) return false;
    return optional(ch.serviceName)?.available?.() === true || ch.consumers.size > 0;
  }

  function dispose() {
    for (const off of disposers.splice(0)) {
      try { off(); } catch { /* 单个注销抛错不应阻断其它清理 */ }
    }
  }

  return {
    notifyInput: () => notify('blockSystemInput'),
    notifyPreview: () => notify('blockPreview'),
    notifyAnim: () => notify('blockAnimations'),
    syncAll,
    reconcileInput,
    gpuCastAvailable: () => available('blockPreview'),
    winAnimAvailable: () => available('blockAnimations'),
    dispose,
  };
}
