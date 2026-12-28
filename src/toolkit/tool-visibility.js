import { defineTool } from '@deepseek-ai/dsh-tools';
import { currentGainBinding, gainRootOf, resolveGainPresetPolicy } from '../host/preset-adapter.js';
import { markProgramRead } from '../host/program-reads.js';
import { STR, text } from './shared.js';

const ENTRY = 'computer_use_capability';
const GROUP = Object.freeze({
  base: ['computer_find', 'computer_wait'],
  vision: ['computer_parse', 'computer_annotate'],
  desktop: ['computer_screen'], popup: ['computer_popup'],
  pointer: ['computer_mouse'], memory: ['computer_note', 'computer_recipe'],
});
const WINDOW_GROUPS = new Set(['base','vision','popup','pointer']);
const WINDOW_TOOLS = new Set([...WINDOW_GROUPS].flatMap(group=>GROUP[group]));
const TOOL_GROUP = new Map(Object.entries(GROUP).flatMap(([group, names]) => names.map((name) => [name, group])));
const CHOICES = ['chat', ...Object.keys(GROUP), 'expert'];
const MODES = ['add', 'replace', 'release'];
const unavailable = '[CAPABILITY_INACTIVE] Capability changed. Request it again if needed.';
const disabled = '[CAPABILITY_DISABLED] This preset or setting does not allow the requested desktop capability.';
const invalid = '[CAPABILITY_INVALID_MODE] Use chat alone to reset; release accepts named groups, not expert.';
const validScope = (s) => s !== null && (typeof s === 'object' || typeof s === 'function');
const IDLE_MS = 2 * 60_000;
const HARD_MS = 10 * 60_000;
const staleGain = '[CAPABILITY_BUSY] An earlier desktop call of this kind is still settling. Wait for it; do not replay.';

// rc.4 reads the inclusion before Native/SDK projection. Never install agent-owned
// tools here: those could bypass restrictions applying to inherited preset bindings.
export function publishScopedTools(ctx, defs, { store, pointers, minimalModePolicy = 'off', windowGainProvider,
  now = () => performance.now() }) {
  let alive = true, pointerEpoch = 0, windowEpoch = 0;
  const scopes = new WeakMap(), turns = new WeakMap(), sessionPolicies = new WeakMap();
  const entries = new WeakMap(), inFlight = new WeakMap();
  const newTurn = open => ({ open, controller: new AbortController() });
  const turnOf = session => {
    if (!validScope(session)) return undefined;
    let turn = turns.get(session);
    if (!turn) turns.set(session, turn = newTurn(true));
    return turn;
  };
  const policyEpoch = scope => validScope(scope.session) ? sessionPolicies.get(scope.session) ?? 0 : 0;
  const renew = lease => { lease.idleUntil = Math.min(lease.hardUntil, now() + IDLE_MS); };
  const policyOf = scope => resolveGainPresetPolicy(ctx, scope, { minimalModePolicy });
  const providerState = () => windowGainProvider?.snapshot();
  const enabled = (group, provider = providerState()) => {
    if (WINDOW_GROUPS.has(group) && !(provider?.ready && !provider.signal.aborted)) return false;
    if (group === 'pointer') return store?.multiPointer === true;
    if (group === 'desktop') return String(process.env.DSH_NATIVE_UIA_SCREEN_CAPTURE ?? '').trim() !== '0';
    if (group === 'popup') return String(process.env.DSH_NATIVE_UIA_POPUP ?? '').trim() !== '0';
    return true;
  };
  const available = (group, provider = providerState()) => enabled(group, provider) && GROUP[group].some(name => defs.has(name));
  const hasTool = (s, name) => Boolean(s) && defs.has(name) && s.groups.has(TOOL_GROUP.get(name));
  const changed = () => {
    try { ctx.emit?.('tools/change'); }
    catch { /* A host listener failure cannot change scope mutation or replay a call. */ }
  };
  const reconcile = (scope, policy = policyOf(scope), provider = providerState()) => {
    if (!alive || !validScope(scope)) return undefined;
    const s = scopes.get(scope);
    if (!s) return undefined;
    const at = now(), turn = turnOf(scope.session);
    if (scope.disposed || policy.level !== 'scoped' || s.preset !== policy.id || s.root !== gainRootOf(ctx, scope) || s.session !== scope.session ||
        s.policyEpoch !== policyEpoch(scope) || at >= s.hardUntil ||
        at >= s.idleUntil && !s.holding.get(turn)) {
      scopes.delete(scope);
      return undefined;
    }
    if (s.provider !== provider || s.windowEpoch !== windowEpoch) {
      for (const group of WINDOW_GROUPS) {
        if (s.groups.delete(group)) s.expert = false;
        for (const name of GROUP[group]) s.wrappers.delete(name);
      }
      s.provider = provider;
      s.windowEpoch = windowEpoch;
    }
    if (s.pointerEpoch !== pointerEpoch) {
      if (s.groups.delete('pointer')) s.expert = false;
      s.wrappers.delete('computer_mouse');
      s.pointerEpoch = pointerEpoch;
    }
    for (const group of s.groups) {
      if (enabled(group, provider) && GROUP[group].some(name => defs.has(name))) continue;
      s.groups.delete(group);
      for (const name of GROUP[group]) s.wrappers.delete(name);
      s.expert = false;
    }
    // Definitions survive as a catalogue; call/result identity never survives a turn boundary.
    if (s.turn !== turn) {
      s.wrappers.clear();
      // Still-running old bodies remain in inFlight, but cannot hold the new turn open.
      if (s.turn) s.holding.delete(s.turn);
      s.turn = turn;
    }
    if (!s.groups.size) {
      scopes.delete(scope);
      return undefined;
    }
    return s;
  };
  const visible = (scope, precomputed) => {
    const policy = precomputed ? precomputed.policy : policyOf(scope);
    const provider = precomputed ? precomputed.provider : providerState();
    const s = precomputed && 'state' in precomputed ? precomputed.state : reconcile(scope, policy, provider);
    const groups = new Set(), names = new Set();
    // The unscoped view is also the inclusion's metadata used for host conflict
    // checks. It never includes executable gain groups.
    if (alive && (scope === undefined || !scope?.disposed && policy.level !== 'off')) names.add(ENTRY);
    for (const group of s?.groups ?? []) {
      if (!enabled(group, provider)) continue;
      for (const name of GROUP[group]) {
        if (!defs.has(name)) continue;
        groups.add(group); names.add(name);
      }
    }
    const scoped=policy.level==='scoped';
    return {
      sequenceAvailable:scoped && provider?.embedded===true && provider.ready && !provider.signal.aborted,
      pointerAvailable:scoped && available('pointer', provider),
      popupAvailable:scoped && available('popup', provider),
      mode:groups.size===0?'chat':s.expert?'expert':groups.size===1 && groups.has('base')?'base':'specialized',
      groups,names,
    };
  };
  const registered = (name, agent, tool, execution) => currentGainBinding(ctx, name, agent, tool, execution);
  const canCall = (agent, execution) =>
    alive && validScope(agent) && !agent.disposed && turnOf(agent.session)?.open === true && !execution?.signal?.aborted;
  function buildEntry() {
    const entry = defineTool({
    name: ENTRY,
    description: 'Load desktop gains (base/vision/desktop/popup/pointer/memory/expert) for the NEXT model step, not inside the current program. Popups/pickers/menus or self-drawn panels outside listWindows: popup; multi-window: pointer; before trial or after verified workaround: memory. 2m idle, 10m max. No permissions. chat resets.',
    parameters: {
      group: { type: 'string', enum: CHOICES, required: true },
      mode: { type: 'string', enum: MODES },
    },
    output: {schema: STR, render: (_a,v) => text(v)},
    async execute({group, mode = 'add'}, execution) {
      const agent = execution?.agent;
      if (!canCall(agent, execution)) return unavailable;
      const policy = policyOf(agent);
      const provider = providerState();
      if (policy.level !== 'scoped') {
        reconcile(agent, policy, provider);
        return disabled;
      }
      if (get(ENTRY, agent, { policy }) !== entry || !registered(ENTRY, agent, entry, execution)) return unavailable;
      if (!CHOICES.includes(group) || !MODES.includes(mode) || (group === 'chat' && mode !== 'add') ||
          (group === 'expert' && mode === 'release')) return invalid;
      const s = reconcile(agent, policy, provider), old = s?.groups ?? new Set();
      if (group !== 'chat' && group !== 'expert' && mode !== 'release' && !available(group, provider)) {
        if (WINDOW_GROUPS.has(group) && !provider?.ready) {
          return '[WINDOW_PROVIDER_UNSUPPORTED] 当前 CUA 提供者不能核验窗口授权，御屏窗口工具未加载。请使用该提供者的原生 CUA。';
        }
        return disabled;
      }
      const next = mode === 'add' || mode === 'release' ? new Set(old) : new Set();
      if (group === 'chat') next.clear();
      else if (mode === 'release') next.delete(group);
      else if (group === 'expert') {
        for (const g of Object.keys(GROUP)) if (available(g, provider)) next.add(g);
      } else {
        if (mode === 'add' && available('base', provider)) next.add('base'); // legacy add semantics
        next.add(group); // replace keeps only the requested group
      }
      const removed = [...old].filter(g => !next.has(g));
      const added = [...next].some(g => !old.has(g));
      const currentCalls = inFlight.get(agent);
      const includes = (set, name) => [...set].some(g => GROUP[g].includes(name));
      if ([...(currentCalls?.keys() ?? [])].some((name) =>
        group === 'chat' || mode === 'release' && GROUP[group].includes(name) ||
        mode === 'replace' && !includes(next, name) ||
        includes(next, name) && !includes(old, name))) {
        return '[CAPABILITY_BUSY] An affected desktop call is still running. Wait for it to settle; do not replay it.';
      }
      if (next.size === 0) {
        if (s) { scopes.delete(agent); changed(); }
        return 'Desktop enhancements closed.';
      }
      const scopeState = s ?? { wrappers: new Map(), pointerEpoch, windowEpoch, expert: false, holding: new Map(), provider, preset: policy.id,
        root: gainRootOf(ctx, agent), session: agent.session, policyEpoch: policyEpoch(agent), turn: turnOf(agent.session),
        hardUntil: now() + HARD_MS, idleUntil: 0 };
      // Revoked names must get a fresh definition later so a pinned step can never
      // regain dispatch authority. Unaffected definitions retain identity.
      for (const g of removed) for (const name of GROUP[g]) scopeState.wrappers.delete(name);
      scopeState.groups = next;
      if (group === 'expert') scopeState.expert = true;
      else if (removed.length) scopeState.expert = false;
      if (mode !== 'release') renew(scopeState); // Includes an explicit same-group selection.
      scopes.set(agent, scopeState);
      if (added || removed.length) changed();
      if (group === 'pointer' && mode !== 'release' && !old.has('pointer')) {
        pointers?.preparePointerTurn?.(agent.session?.header?.id ?? agent.session?.id ?? agent.id);
      }
      return mode === 'release' ? 'Released '+group+' for the next step.'
        : 'Requested '+group+' for the next step. [CAPABILITY_NEXT_STEP] Not bound inside this running program: return from this program first and call it on the next model step. Host restrictions and consent still apply.' +
          (group === 'pointer' && store?.parallelWindows ? ' computer_mouse parallelInput fills writable value controls, including multiline text, without sending (replace:true overwrites); parallel is for gestures.' : '') +
          (group === 'desktop' && !next.has('vision') ? ' desktop: computer_screen. For computer_parse/annotate request group=vision first, then use the next step.' : '') +
          (group === 'popup' && mode !== 'release' ? ' popup: call computer_popup({action:"list",appHandle,windowId}) to find visible same-process popups/child surfaces, then capture and act in popup client px.' : '') +
          (group === 'memory' && mode !== 'release' ? ' memory: before acting search computer_note by app + aliases + scene query; verify live. Save new proven workarounds with scene + check, no user data. Feedback by noteId: helpful/stale; recipe worked only after verified reuse.' : '');
    },
    });
    return entry;
  }
  const entry = buildEntry(); // Unscoped metadata, not an executable Agent definition.
  const discovery = defineTool({
    name: ENTRY,
    description: 'Explain desktop availability. This preset cannot activate desktop tools.',
    parameters: {},
    output: {schema: STR, render: (_a,v) => text(v)},
    execute(_args, execution) {
      const agent = execution?.agent;
      if (!canCall(agent, execution) || policyOf(agent).level !== 'discovery' ||
          !registered(ENTRY, agent, discovery, execution)) return unavailable;
      return 'Desktop enhancements are unavailable in the minimal preset. This entry cannot activate them.';
    },
  });
  const get = (name, scope, precomputed) => {
    if (!alive) return undefined;
    const policy = precomputed ? precomputed.policy : policyOf(scope);
    if (name === ENTRY) {
      if (scope === undefined) return entry;
      if (scope?.disposed || policy.level === 'off') return undefined;
      if (policy.level === 'discovery') return discovery;
      if (!validScope(scope)) return undefined;
      const turn = turnOf(scope.session), root = gainRootOf(ctx, scope), presetEpoch = policyEpoch(scope);
      let current = entries.get(scope);
      if (!current || current.turn !== turn || current.root !== root || current.preset !== policy.id ||
          current.presetEpoch !== presetEpoch || current.session !== scope.session) {
        current = { definition: buildEntry(), turn, root, preset: policy.id, presetEpoch, session: scope.session };
        entries.set(scope,current);
      }
      return current.definition;
    }
    const provider = precomputed ? precomputed.provider : providerState();
    const s = precomputed && 'state' in precomputed ? precomputed.state : reconcile(scope, policy, provider);
    if (!hasTool(s, name)) return undefined;
    if (!s.wrappers.has(name)) {
      const original = defs.get(name);
      const providerSignal = WINDOW_TOOLS.has(name) ? s.provider?.signal : undefined;
      const turn = s.turn;
      const bodyExecutions = new WeakMap(), finishing = new WeakSet();
      const releaseHeld = () => {
        const held=(s.holding.get(turn)??1)-1;
        if (held) s.holding.set(turn,held);
        else s.holding.delete(turn);
      };
      const viewOf = execution => bodyExecutions.get(execution) ?? execution;
      // During execution and projection, unlike view building, reading the host
      // registry cannot cause a cyclic inclusion and sees newly imposed restrictions.
      const current = (execution) => {
        if (providerSignal?.aborted || turn?.controller.signal.aborted ||
            !canCall(scope, execution) || execution?.agent !== scope) return false;
        const live = reconcile(scope);
        return live?.wrappers.get(name) === wrapper && hasTool(live, name) &&
          registered(name, scope, wrapper, execution);
      };
      const changedDuring = '[CAPABILITY_CHANGED] Result withheld. An already dispatched action may have happened; re-observe, do not replay.';
      const started = new WeakSet();
      const revokedError = (execution) => new Error(started.has(execution) ? changedDuring : unavailable);
      const discarded = Object.freeze({ isError: true, content: Object.freeze([]) });
      const discard = (hook, execution) => {
        try { hook?.call(original, execution, discarded); } catch { /* expose no stale result or cleanup error */ }
      };
      const wrapper = { ...original, async execute(args, execution) {
        if (!current(execution)) return name === 'computer_mouse' && store?.multiPointer !== true
          ? '[MULTI_POINTER_DISABLED] 多路虚拟鼠标未启用。' : unavailable;
        // An in-progress same-turn call may finish across the idle boundary, but
        // cannot expose a new dispatch there. Neither its body nor completion renews.
        if (now() >= s.idleUntil) return unavailable;
        let active = inFlight.get(scope);
        let origins = active?.get(name);
        if (origins && [...origins.keys()].some(origin => origin !== wrapper)) return staleGain;
        started.add(execution);
        s.holding.set(turn,(s.holding.get(turn)??0)+1);
        const pipelineCall = typeof execution.token === 'symbol' && execution.name === name &&
          typeof execution.deferContext === 'function';
        if (pipelineCall) finishing.add(execution);
        // Authority is tied to the original call's turn. Pass this exact private execution
        // through execute/project/finalize and abort it when the owning turn or provider changes.
        const signals = [execution.signal, providerSignal, turn?.controller.signal].filter(Boolean);
        const delegated = { ...execution, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] };
        bodyExecutions.set(execution, delegated);
        if (!active) { active = new Map(); inFlight.set(scope, active); }
        if (!origins) { origins=new Map(); active.set(name,origins); }
        origins.set(wrapper,(origins.get(wrapper)??0)+1);
        try {
          const result = await original.execute(args, delegated);
          return current(execution) ? result : changedDuring;
        } catch (error) {
          // rc.4 normally finalizes errors too, but a throwing body must not
          // hold an expired catalogue while waiting for downstream error handling.
          if (finishing.delete(execution)) releaseHeld();
          throw error;
        } finally {
          const count = (origins.get(wrapper) ?? 1) - 1;
          if (count) origins.set(wrapper,count);
          else origins.delete(wrapper);
          if (!origins.size) active.delete(name);
          if (!active.size) inFlight.delete(scope);
          if (!pipelineCall) releaseHeld();
        }
      }};
      if (typeof original.projectContent === 'function') wrapper.projectContent = (exec,result) => {
        if (!current(exec)) {
          discard(original.projectContent, viewOf(exec));
          throw revokedError(exec);
        }
        const projected = original.projectContent(viewOf(exec),result);
        if (!current(exec)) throw revokedError(exec);
        return projected;
      };
      // rc.4 projects content, then awaits tools/post-execute, then materializes the
      // authoritative result. PTC can expose .value independently of .content.
      // Throwing at finalization drops both fields (including metadata and context),
      // so a text-only gain or an already projected image cannot escape on revocation.
      wrapper.finalizeContent = (exec,result) => {
        try {
          if (!current(exec)) {
            discard(original.finalizeContent, viewOf(exec));
            throw revokedError(exec);
          }
          const content = original.finalizeContent?.(viewOf(exec),result);
          if (!current(exec)) throw revokedError(exec);
          return content;
        } catch (error) {
          if (!current(exec)) throw revokedError(exec);
          throw error;
        } finally {
          if (finishing.delete(exec)) releaseHeld();
        }
      };
      markProgramRead(wrapper);
      s.wrappers.set(name,wrapper);
    }
    return s.wrappers.get(name);
  };
  const off = ctx.tools.include({
    get: (name, scope) => get(name, scope),
    getAll(scope) {
      if (!alive) return [];
      const policy = policyOf(scope);
      const provider = providerState();
      const state = reconcile(scope, policy, provider);
      const precomputed = { policy, provider, state };
      return Array.from(visible(scope, precomputed).names, (n) => get(n, scope, precomputed)).filter(Boolean);
    },
  });
  const unwatch = store?.onMultiPointerChange?.((on)=>{ if (!on) pointerEpoch++; changed(); });
  let providerNotice = false;
  const unwatchProvider = windowGainProvider?.subscribe(() => {
    if (providerNotice) return;
    providerNotice = true;
    queueMicrotask(() => { providerNotice = false; if (alive) changed(); });
  });
  const endTurn = ctx.on?.('session/event', (session,event) => {
    if (!validScope(session)) return;
    if (event?.type === 'turn/end' || event?.type === 'turn/start') {
      const previous = turns.get(session);
      turns.set(session,newTurn(event.type === 'turn/start'));
      previous?.controller.abort();
    }
    if (event?.type === 'agent-preset/selected') {
      sessionPolicies.set(session,(sessionPolicies.get(session) ?? 0)+1);
    }
  }, {global:true});
  const revokeCatalog = ctx.on?.('yuping/window-catalog-invalidated', () => { windowEpoch++; changed(); }, {global:true});
  const presetChanged = ctx.on?.('agent-preset/selected', (agentId) => {
    try {
      const agent = ctx.get?.('agents')?.get?.(agentId);
      if (validScope(agent)) scopes.delete(agent);
    } catch { /* session epoch and live preset/root comparison still protect callers */ }
  }, {global:true});
  const endAgent = ctx.on?.('agent/disposed', ({agent}={}) => { if (validScope(agent)) scopes.delete(agent); }, {global:true});
  return { visibility: (scope) => visible(scope), dispose() {
    if (!alive) return;
    alive=false;
    for (const stop of [unwatch,unwatchProvider,endTurn,revokeCatalog,presetChanged,endAgent,off]) { try { stop?.(); } catch { /* continue teardown */ } }
  }};
}
