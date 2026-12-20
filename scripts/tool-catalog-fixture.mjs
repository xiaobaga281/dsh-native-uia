// Old isolated unit tests intentionally exercise a named implementation, not host discovery.
// The actual rc.4 scoped publication and dispatch tests import the production facade directly.
export * from '../src/yuping-tools.js';
import { registerYupingTools as registerProduction } from '../src/yuping-tools.js';
export function registerYupingTools(ctx, deps) {
  if (typeof ctx.tools.include === 'function') return registerProduction(ctx, deps);
  return registerProduction(ctx, deps, (host, defs) => {
    const offs = Array.from(defs.values(), (d) => host.tools.register(d));
    return { visibility: agent => ({mode: agent ? 'expert' : 'chat', names: new Set(defs.keys())}),
      dispose() { for (const f of offs.splice(0)) f?.(); } };
  });
}
