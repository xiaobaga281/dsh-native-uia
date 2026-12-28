import { createSceneMutationLedger, SCENE_LEDGER_REVISION } from '../scene-fence.js';

// Compatibility boundary for the rc.4 Cordis Loader. Unsupported/ambiguous shapes never
// grant ownership. These internals are deliberately kept out of the supervisor.
const ROOT = Symbol.for('cordis.root');
const ORIGINAL = Symbol.for('cordis.original');
const LEASES = Symbol.for('dsh-native-uia.profile-kernel-leases.v1');
const states = ['pending', 'changing', 'active', 'failed', 'disposed', 'changing'];
const officialRows = new Map([
  ['cua-provider-registry', '@deepseek-ai/dsh-computer-use'],
  ['cua-windows', '@deepseek-ai/dsh-cua-windows'], ['cua-macos', '@deepseek-ai/dsh-cua-macos'],
  ['frame-forwarding', '@deepseek-ai/dsh-frame-forwarding'], ['app-cast', '@deepseek-ai/dsh-app-cast'],
  ['cua-animations', '@deepseek-ai/dsh-cua-animations'],
]);
const companionModules = Object.freeze({
  frame:'@deepseek-ai/dsh-frame-forwarding',
  cast:'@deepseek-ai/dsh-app-cast',
});
export const identity = service => service?.[ORIGINAL] ?? service;
export const fiberState = fiber => states[fiber?.state] ?? 'unknown';
function ownsProviderEffect(fiber) {
  const includes = list => Array.isArray(list) && list.some(e=>e?.label==='computerUse.register()' || includes(e?.children));
  return typeof fiber?.getEffects==='function' && includes(fiber.getEffects());
}

function hostIdentity(ctx) {
  const tree = ctx?.fiber?.entry?.parent?.tree;
  const root = ctx?.[ROOT] ?? tree?.ctx;
  if (!tree?.store || typeof root?.on !== 'function' ||
      ['plugin','on','get','provide','effect'].some(k => typeof ctx?.[k] !== 'function')) return null;
  return { root, tree };
}

const SCENE_LEDGERS = Symbol.for('dsh-native-uia.host-scene-ledgers.v1');
function canRetireSceneLedger(ledger) {
  if (!ledger) return true;
  if (ledger.revision === SCENE_LEDGER_REVISION) return false;
  // A module reload can retain a lexically closed legacy implementation. It is safe to replace
  // only when that implementation proves that no uncertain native ending remains. A pending
  // ledger stays in force even if that temporarily preserves slower legacy lane behavior.
  try {
    const status = ledger.recoveryStatus?.();
    if (status?.state !== 'clear' || status?.pendingCount !== 0) return false;
    if (typeof ledger.isBusy === 'function') return ledger.isBusy() === false;
    // Pre-revision ledgers expose no isBusy(). A synchronous global reservation proves
    // all lanes idle without dispatching input. The old implementation rejects it if busy.
    const probe = ledger.begin?.(undefined, undefined, { global: true, needsProof: true });
    return probe?.finish?.() === true;
  } catch {
    return false;
  }
}
/** Do not let a fresh Cordis plugin fiber or renewed helper silently clear old uncertainty. */
export function sceneLedgerForHost(ctx) {
  const host = hostIdentity(ctx);
  // Module URLs can change on reinstall in the same process. Use the exact Cordis root as a weak
  // key; an unsupported host cannot prove separate roots and uses a conservative process fallback.
  const ledgers = globalThis[SCENE_LEDGERS] ??= { byRoot: new WeakMap(), unknown: null };
  if (!host) {
    if (canRetireSceneLedger(ledgers.unknown))
      ledgers.unknown = createSceneMutationLedger({ mode: 'off' });
    return ledgers.unknown;
  }
  let ledger = ledgers.byRoot.get(host.root);
  if (canRetireSceneLedger(ledger)) {
    ledger = createSceneMutationLedger({ mode: 'off' });
    ledgers.byRoot.set(host.root, ledger);
  }
  return ledger;
}

export function cordisHost(ctx) {
  const host = hostIdentity(ctx);
  if (!host) return null;
  const { root, tree } = host;
  const profiles = globalThis[LEASES] ??= new WeakMap();
  const matchesOfficial = entry => entry?.parent?.tree === tree &&
    entry.parent.ctx?.fiber?.entry?.options?.id === 'cua-runtime' &&
    officialRows.has(entry?.options?.id) && officialRows.get(entry.options.id) === entry.options.name;
  return {
    async createCompanions() {
      const entry = ctx.fiber.entry;
      if (typeof tree.import!=='function') throw Error('宿主无法加载御屏投屏模块');
      const { EntryTree } = await tree.import('@deepseek-ai/cordis-plugin-loader', entry.getOuterStack);
      if (typeof EntryTree!=='function' || entry.subtree || entry.subgroup)
        throw Error('宿主无法建立独立的御屏投屏作用域');
      // Named runtime rows are needed for the host's client module graph. Keep
      // them in a child tree that never writes the user's profile or bundle patch.
      class PreviewTree extends EntryTree {
        import(name, stack) { return tree.import(name, stack); }
        commit() {}
      }
      const preview = new PreviewTree(ctx.extend({ baseUrl: tree.ctx.baseUrl }));
      return {
        child(kind) {
          const name=companionModules[kind];
          if(!name) throw Error('未知的御屏投屏组件');
          const id=kind==='frame'?'native-uia-frame-forwarding':'native-uia-app-cast';
          return {
            get fiber(){return preview.store[id]?.fiber;},
            async mount() {
              if(preview.store[id]) throw Error('御屏投屏模块已有挂载记录');
              await preview.root.create({id,name});
              return preview.store[id]?.fiber;
            },
            remove() {preview.root.remove(id);},
          };
        },
        detach() {
          if(Object.keys(preview.store).length) throw Error('御屏投屏组件尚未释放');
          if(entry.subtree===preview) entry.subtree=undefined;
          if(entry.subgroup===preview.root) entry.subgroup=undefined;
        },
      };
    },
    sharedFrameState() {
      // The rc.4 Office preview bundle removes the cuaEnabled dependency.
      const e = tree.store['frame-forwarding'];
      if (!matchesOfficial(e) || e.disabled || !e.fiber) return 'none';
      const current = ctx.get('frameForwarding');
      if (current && fiberState(e.fiber)==='active') {
        // A sibling's service is visible from both contexts. Only the provision
        // (or the original Service context on older hosts) proves ownership.
        const provisions = e.fiber.provisions;
        const owns = provisions instanceof Set
          ? [...provisions].some(p => p.name==='frameForwarding' && identity(p.value)===identity(current))
          : identity(current)?.ctx?.fiber === e.fiber;
        if (owns) return 'shared';
      }
      const inject = e.options.inject;
      const deps = Array.isArray(inject) ? inject : Object.keys(inject ?? {});
      // A stock row gated by the disabled CUA service cannot start. Do not
      // impose a full grace period on every ordinary activation.
      return deps.length && !deps.includes('cuaEnabled') && !current ? 'pending' : 'none';
    },
    officialEnabled() {
      // cuaEnabled's stored value is always true; config and service availability are distinct.
      const entry = ctx.get('cuaInputPreference')?.entry;
      if (entry?.options?.id !== 'ui-cua' || entry.options.name !== '@deepseek-ai/dsh-cua') return undefined;
      const ref=entry.fiber?.effectiveConfig?.enabled;
      if(typeof ref?.get!=='function') return undefined;
      try { const value=ref.get(); return typeof value==='boolean' ? value : undefined; }
      catch { return undefined; }
    },
    officialOwner(provider) {
      if (provider === undefined) return 'none';
      const e = tree.store['cua-windows'];
      return matchesOfficial(e) && fiberState(e.fiber)==='active' && ownsProviderEffect(e.fiber)
        && identity(e.fiber.ctx?.get?.('computerUse'))===identity(ctx.get('computerUse')) ? 'official' : 'unknown';
    },
    barrier(fn) { return root.on('loader/patch-context', (entry, next) => matchesOfficial(entry) ? fn(next) : next()); },
    // A new copy of this module after uninstall/reinstall must respect an older drain.
    take(token) {
      if (profiles.has(tree) && profiles.get(tree) !== token) return false;
      profiles.set(tree, token); return true;
    },
    drop(token) { if (profiles.get(tree) === token) profiles.delete(tree); },
    blockedBy(token) { const held = profiles.get(tree); return held !== token ? held : undefined; },
    hostDrain: () => ctx.fiber.await(),
  };
}
