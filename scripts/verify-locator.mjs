#!/usr/bin/env node
/**
 * Locator round trip, no desktop input: a `by` descriptor that find_text hands back must be
 * resolvable by prepare_batch (the same path computer_run/computer_replay take). This is the
 * contract that used to break silently — nth/nearPoint dropped the id/exact conditions, and
 * descriptors were built from truncated display names.
 */
import { CuaWorker } from '../src/worker-client.js';

const worker = new CuaWorker({ logger: (m) => console.log(`   . ${m}`) });
let code = 0;
const fail = (m) => { console.log(`[FAIL] ${m}`); code = 1; };

try {
  const list = await worker.call('list_windows', {});
  const windows = list.windows ?? list ?? [];
  const target = windows.find((w) => w.rect.w > 600) ?? windows[0];
  const windowId = target.windowId;

  // 1. a documented comma-separated controlType filter must not empty the tree
  const filtered = await worker.call('snapshot', { windowId, maxNodes: 120, filter: { controlType: 'Button,Edit' } });
  const fNodes = filtered.nodes ?? [];
  if (fNodes.length === 0) fail('controlType="Button,Edit" returned 0 elements');
  else if (fNodes.some((n) => n.controlType !== 'Button' && n.controlType !== 'Edit')) fail('controlType filter let an unrelated type through');
  else console.log(`[PASS] controlType set filter: ${fNodes.length} nodes, only Button/Edit`);

  // 2. every descriptor find_text returns must resolve through prepare_batch
  const searched = await worker.call('find_text', { windowId, text: target.title.slice(0, 4) || 'e', max: 5 });
  const matches = (searched.matches ?? []).filter((m) => m.by);
  if (matches.length === 0) fail('find_text returned no by-descriptor to check');
  else {
    const steps = matches.map((m) => ({ by: m.by, action: 'focus' }));
    const prep = await worker.call('prepare_batch', { steps, windowId });
    const unresolved = (prep.descriptors ?? []).filter((d) => d.error || d.code);
    if (prep.allResolved !== true) fail(`prepare_batch allResolved=${prep.allResolved}: ${JSON.stringify(unresolved).slice(0, 300)}`);
    else console.log(`[PASS] ${steps.length}/${steps.length} find_text descriptors resolve, allResolved=true`);
  }

  // 3. an exact name must stay exact when a sibling only shares a prefix
  const anyName = matches[0]?.name;
  if (anyName) {
    const exact = await worker.call('find_text', { windowId, text: anyName, exact: true, max: 20 });
    const bad = (exact.matches ?? []).filter((m) => m.name !== anyName);
    if (bad.length > 0) fail(`exact search returned ${bad.length} non-identical names`);
    else console.log(`[PASS] exact search stays exact (${(exact.matches ?? []).length} hit)`);
  }
} catch (error) {
  fail(`${error.code ?? ''} ${error.message}`);
} finally {
  await worker.shutdown({ killMs: 5000 });
}
process.exit(code);
