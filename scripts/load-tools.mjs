#!/usr/bin/env node
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// The module graph is the one thing a text-level gate cannot check: the split into
// src/tools/{runtime,format,ocr,recipes,defs/*} means a missing or mis-levelled import only shows
// up when the host applies the plugin — and then the whole plugin is dead (no tools, no service).
// This loads the real modules through a stub for the host SDK and asserts the full tool list
// registers, so the split stays honest without a desktop.
register(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'lib', 'dsh-tools-stub.mjs')));

const root = dirname(dirname(fileURLToPath(import.meta.url)));
// The package entry is imported too: it is what the host actually loads, and a tool module that
// stops re-exporting something index.js imports (idleTimeoutMs) kills the plugin the same way.
const entry = await import(pathToFileURL(join(root, 'src', 'index.js')).href);
if (typeof entry.apply !== 'function' || entry.name !== 'dsh-native-uia') {
  console.error('entry module does not expose apply()/name for the host');
  process.exit(1);
}
const { registerTools } = await import(pathToFileURL(join(root, 'src', 'tools', 'index.js')).href);

const EXPECTED = [
  'computer_windows', 'computer_system_tree', 'computer_snapshot', 'computer_find_text', 'computer_parse', 'computer_capture',
  'computer_act', 'computer_run', 'computer_wait', 'computer_resolve_window', 'computer_replay',
  'computer_click', 'computer_drag', 'computer_scroll', 'computer_type', 'computer_key', 'computer_mouse',
  'computer_launch', 'computer_close', 'computer_window', 'computer_done', 'computer_clipboard',
  'computer_authorize',
];

const registered = [];
const store = {
  windows: [], steps: [], counters: { refused: 0 }, running: false, busy: false, blocked: [], heldButtons: new Set(), attempts: new Map(),
  line() {}, block() { return { id: 1 }; }, step() {}, actionDone() {}, holdButton(b) { this.heldButtons.add(b); }, releaseButton(b) { return this.heldButtons.delete(b); },
  noteAttempt(sig, ok) { const cur = this.attempts.get(sig) ?? { total: 0, misses: 0 }; cur.total += 1; cur.misses = ok ? 0 : cur.misses + 1; this.attempts.set(sig, cur); return cur; }, clearAttempts() { this.attempts.clear(); },
};
let disposed = false;
const dispose = registerTools(
  { tools: { register: (d) => { registered.push(d); return () => {}; } }, systemPrompt: { add: () => () => {} } },
  {
    worker: { call: async () => ({}) },
    store,
    dataDir: join(process.env.TEMP ?? '.', 'dsh-native-uia-loadtest'),
    owned: { windows: new Set() },
    finishRun: async () => {},
    activity: { withoutIndicator: async (f) => f(), beat() {}, show() {}, hide() {} },
  },
);

const names = registered.map((d) => d.name);
const missing = EXPECTED.filter((n) => !names.includes(n));
const extra = names.filter((n) => !EXPECTED.includes(n));
if (missing.length) { console.error(`missing tools: ${missing.join(', ')}`); process.exit(1); }
if (extra.length) { console.error(`unexpected tools: ${extra.join(', ')}`); process.exit(1); }
if (typeof dispose === 'function') { dispose(); disposed = true; }

// Registration only proves the module graph links. A helper that ended up in the wrong domain
// module (classifyPoint lived in act.js while the pointer tools called it) still registers fine and
// only dies when a tool runs, so every handler is invoked once with empty args: argument guards
// answer with a string, and a missing binding throws ReferenceError, which fails this test.
const broken = [];
for (const definition of registered) {
  if (typeof definition.execute !== 'function') continue;
  try {
    await definition.execute({}, { signal: undefined });
  } catch (error) {
    if (error instanceof ReferenceError) broken.push(`${definition.name}: ${error.message}`);
  }
}
if (broken.length) {
  console.error(`handlers reference names their module does not define:\n${broken.join('\n')}`);
  process.exit(1);
}
console.log(`${names.length}/${EXPECTED.length} tools registered, module graph loads, dispose=${disposed}`);
