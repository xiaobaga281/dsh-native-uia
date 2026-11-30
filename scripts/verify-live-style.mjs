/**
 * Drive the panel's own action channel and prove each shape reaches the renderer.
 * This is the end-to-end check for "why can't I change the capsule": it posts exactly what the
 * panel posts, then asks the running process what it built.
 */
const BASE = process.env.UIA_CONTROL ?? 'http://127.0.0.1:3099';

async function json(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, options);
  return { status: res.status, body: await res.json().catch(() => null) };
}
const post = (body) => json('/api/action', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-cua': '1' },
  body: JSON.stringify(body),
});

const summary = await json('/api/summary');
const cfg = summary.body?.config;
if (!cfg) {
  console.log('[FAIL] no config block: the plugin is not active on this port');
  process.exit(1);
}
console.log(`catalog from the running process:`);
console.log(`  themes: ${(cfg.themes ?? []).map((t) => t.id).join(', ')}`);
console.log(`  styles: ${(cfg.styles ?? []).map((s) => s.id).join(', ')}`);

const wanted = ['orb', 'wave', 'mark', 'inverse'];
let bad = 0;
for (const id of wanted) {
  const r = await post({ kind: 'style', style: id });
  const state = await json('/api/summary');
  const live = state.body?.style;
  const ok = r.body?.ok === true && live === id;
  if (!ok) bad++;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] style=${id} -> action.ok=${r.body?.ok} live=${live}`);
}
// A shape the worker cannot build must be refused, not silently accepted.
const junk = await post({ kind: 'style', style: 'nope' });
console.log(`[${junk.body?.ok === false ? 'PASS' : 'FAIL'}] unknown shape refused: ${JSON.stringify(junk.body)}`);
if (junk.body?.ok !== false) bad++;

// Restore the default so the person's capsule is not left on a test shape.
await post({ kind: 'style', style: cfg.defaultStyle ?? 'orb' });
console.log(`\n${wanted.length + 1 - bad}/${wanted.length + 1} checks passed`);
process.exit(bad === 0 ? 0 : 1);
