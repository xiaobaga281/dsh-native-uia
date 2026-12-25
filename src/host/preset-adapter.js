// The mounted composition, not a chat message, selected label, or Session log, decides.
const PRESETS = new Set(['chat', 'minimal', 'standard', 'ptc', 'cordis']);

export function resolveGainPresetPolicy(ctx, agent, { minimalModePolicy } = {}) {
  try {
    const service = ctx.get?.('agentPresets');
    // Bare or older hosts without this service still rely on the live ToolsService restrictions.
    if (service === undefined || service === null) return { id: undefined, kind: 'custom', level: 'scoped' };
    const id = typeof service.composedPreset === 'function' && agent?.ctx
      ? service.composedPreset(agent.ctx) : undefined;
    if (typeof id !== 'string' || id.length === 0) return { id: undefined, kind: 'unbound', level: 'off' };
    const kind = PRESETS.has(id) ? id : 'custom';
    if (kind === 'chat') return { id, kind, level: 'off' };
    if (kind === 'minimal') return { id, kind, level: minimalModePolicy === 'discovery' ? 'discovery' : 'off' };
    return { id, kind, level: 'scoped' };
  } catch {
    // A stale or unloading composition cannot make stale tool bindings visible.
    return { id: undefined, kind: 'unbound', level: 'off' };
  }
}

// The peer package is optional on older hosts. The real rc.4 class identity
// matters: a custom root can offer a same-named program without PTC bindings.
const ptcClass = (await import('@deepseek-ai/dsh-tool-registry-ptc').catch(() => null))?.PtcToolRegistry;

export function gainRootOf(ctx, agent) {
  try { return ctx.tools.selectBaseRoot?.(agent); } catch { return undefined; }
}


function fromOrigin(value, target) {
  const seen = new Set();
  for (let candidate = value; candidate && !seen.has(candidate); candidate = candidate.origin) {
    if (candidate === target) return true;
    if (seen.size === 16) break;
    seen.add(candidate);
  }
  return false;
}

export function currentGainProgram(ctx, agent, step) {
  try {
    const base = gainRootOf(ctx, agent);
    if (typeof ptcClass !== 'function' || !(base instanceof ptcClass)) return undefined;
    const entry = base.entry;
    if (!entry || base.get(entry.name, agent) !== entry ||
        !fromOrigin(ctx.tools.get(entry.name, agent), entry)) return undefined;
    if (Array.isArray(step?.declarations) && !step.declarations.some(value => fromOrigin(value, entry))) return undefined;
    return base;
  } catch { return undefined; }
}

export function currentGainBinding(ctx, name, agent, definition, execution) {
  try {
    if (lookupScopeRegistration(ctx, name, agent) !== definition || typeof ctx.tools?.get !== 'function') return false;
    const mounted = gainRootOf(ctx, agent), step = execution?.toolStep;
    const direct = ctx.tools.get(name, agent);
    if (direct === definition || mounted?.get(name, agent) === definition && fromOrigin(direct, definition)) {
      return !Array.isArray(step?.declarations) || step.declarations.some(value => fromOrigin(value, definition));
    }
    return currentGainProgram(ctx, agent, step)?.binding(name, agent, step) === definition;
  } catch { return false; }
}

// DSH 0.4 renamed ToolsService.registered to getRegistration; rc.4 exposes registered.
export function lookupScopeRegistration(ctx, name, agent) {
  const tools = ctx?.tools;
  if (typeof tools?.getRegistration === 'function') return tools.getRegistration(name, agent);
  if (typeof tools?.registered === 'function') return tools.registered(name, agent);
  return undefined;
}
