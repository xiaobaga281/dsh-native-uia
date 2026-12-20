/**
 * Regression tests for the kernel's window-id bookkeeping (`observedWindowIds`).
 *
 * The extra observers (`computer_parse` / `computer_annotate` / `computer_popup`) may only read a
 * window the Agent was actually handed by an authorized CUA observation. `getState` returns an
 * object, `listWindows` returns a bare array, and only the ids present in the public reply may be
 * remembered — a missing branch silently revokes read access for every window listed that way.
 *
 * The function is pure and lives in the vendored kernel, which imports host packages that are not
 * resolvable outside a running DSH. The source is therefore extracted and evaluated in isolation;
 * the extraction itself is asserted so a rename cannot make this test vacuous.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const KERNEL = fileURLToPath(new URL('../kernel/cua/lib/index.js', import.meta.url));

/** Extract the pure helper from the vendored kernel and compile it standalone. */
function loadObservedWindowIds() {
  const source = readFileSync(KERNEL, 'utf8');
  const start = source.indexOf('function observedWindowIds(');
  assert.notEqual(start, -1, 'kernel must define observedWindowIds');
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, 'observedWindowIds must have a body');
  return new Function(`${source.slice(start, end + 2)}\nreturn observedWindowIds;`)();
}

const observedWindowIds = loadObservedWindowIds();

const cases = [
  ['listWindows reply is a bare array', () => {
    assert.deepEqual(observedWindowIds([{ windowId: '11' }, { windowId: '22' }]), ['11', '22']);
  }],
  ['getState reply contributes selected, focused and listed windows', () => {
    assert.deepEqual(
      observedWindowIds({ windowId: '33', focusedWindowId: '44', windows: [{ windowId: '55' }] }),
      ['33', '44', '55'],
    );
  }],
  ['duplicate ids are kept (rememberWindows de-duplicates)', () => {
    assert.deepEqual(observedWindowIds({ windowId: '33', focusedWindowId: '33', windows: [{ windowId: '33' }] }), ['33', '33', '33']);
  }],
  ['absent window ids are skipped', () => {
    assert.deepEqual(observedWindowIds({ windowId: null, windows: [] }), []);
    assert.deepEqual(observedWindowIds({ windowId: '77', focusedWindowId: null, windows: [] }), ['77']);
    assert.deepEqual(observedWindowIds({ windowId: '77', windows: undefined }), ['77']);
  }],
  ['empty listWindows reply remembers nothing', () => {
    assert.deepEqual(observedWindowIds([]), []);
  }],
  ['ids are normalised to strings', () => {
    assert.deepEqual(observedWindowIds([{ windowId: '9' }, { windowId: '10' }]), ['9', '10']);
  }],
];

for (const [name, run] of cases) {
  run();
  console.log(`✅ ${name}`);
}

// The dispatch site must use the shared helper for both observation shapes.
const source = readFileSync(KERNEL, 'utf8');
assert.ok(
  /access\.rememberWindows\(client, request\.params\.appHandle, observedWindowIds\(observation\), \{\s*complete: request\.params\.windowId === void 0, windowId: request\.params\.windowId/.test(source),
  'observations must update the actual client binding and distinguish complete from scoped inventories',
);
assert.ok(!source.includes('observation.focusedWindowId !== null'), 'the inline id collection must not come back');
console.log('✅ getState/listWindows dispatch records ids through the shared helper');

console.log(`\n🎉 window-grant: ${cases.length + 1} tests passed`);
