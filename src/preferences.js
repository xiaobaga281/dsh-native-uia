/** ui-cua owns the three preference services. Only mirror them into YuPing's view. */
export function createPreferenceBridge(ctx, store, optional, hooks = {}) {
  const disposers = [];
  const services = {
    blockSystemInput: 'cuaInputPreference',
    blockPreview: 'cuaPreviewPreference',
    blockAnimations: 'cuaAnimationPreference',
  };
  const read = field => optional(services[field])?.blocked?.get?.();
  const modeBlocked = () => store.pointerMode !== 'foreground';
  function mirror(field, blocked, emit) {
    if (typeof blocked !== 'boolean') return;
    if (field === 'blockSystemInput') {
      if (modeBlocked() === blocked) return;
      store.setPointerMode(blocked ? 'background' : 'foreground');
    } else if (field === 'blockPreview') {
      if (store.livePreview === !blocked) return;
      store.setLivePreview(!blocked);
    } else {
      if (store.winAnimOn === !blocked) return;
      store.setWinAnim(!blocked);
    }
    if (emit) hooks.onExternalChange?.(field, blocked);
  }
  for (const [field, service] of Object.entries(services)) {
    // Preserve the saved input mode until the embedded provider owns the slot.
    if (field !== 'blockSystemInput') mirror(field, read(field), false);
    const off = optional(service)?.onChange?.(() => mirror(field, read(field), true));
    if (typeof off === 'function') disposers.push(off);
  }

  // All three switches share one profile row. Compare only after earlier edits settle.
  let pending = Promise.resolve(), disposed = false;
  function write(field, blocked) {
    return pending = pending.then(() => commit(field, blocked));
  }
  async function commit(field, blocked) {
    try {
      if (disposed || typeof read(field) !== 'boolean') return false;
      if (read(field) !== blocked) {
        const editor = optional('configEditor');
        const entry = optional('cuaInputPreference')?.entry;
        if (!entry || typeof editor?.edit !== 'function') return false;
        await editor.edit(entry, current => ({ ...current, [field]: blocked }));
        if (disposed || read(field) !== blocked) return false;
      }
      mirror(field, blocked, true);
      return true;
    } catch { return false; }
  }
  async function reconcileInput() {
    const blocked = read('blockSystemInput');
    if (typeof blocked !== 'boolean') return 'unavailable';
    if (blocked === modeBlocked()) return 'aligned';
    if (await write('blockSystemInput', modeBlocked())) return 'updated';
    mirror('blockSystemInput', read('blockSystemInput'), false);
    return 'mirrored';
  }
  return {
    setInput: mode => write('blockSystemInput', mode !== 'foreground'),
    setPreview: enabled => write('blockPreview', !enabled),
    setAnimation: enabled => write('blockAnimations', !enabled),
    reconcileInput,
    gpuCastAvailable: () => optional('cuaPreviewPreference')?.available?.() === true,
    winAnimAvailable: () => optional('cuaAnimationPreference')?.available?.() === true,
    dispose() {
      disposed = true;
      for (const off of disposers.splice(0)) {
        try { off(); } catch { /* Continue releasing independent subscriptions. */ }
      }
    },
  };
}
