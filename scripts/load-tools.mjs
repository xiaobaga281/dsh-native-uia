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
const calls = [];
const dispose = registerTools(
  { tools: { register: (d) => { registered.push(d); return () => {}; } }, systemPrompt: { add: () => () => {} } },
  {
    worker: {
      call: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'pointer_target') return { under: { title: 'Notepad', class: 'Notepad', app: 'notepad' } };
        if (cmd === 'describe') {
          if (args?.ref === 'e_danger') return { ref: 'e_danger', windowId: 'w1', name: 'Shut down', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 10, y: 10, w: 40, h: 20 } };
          return { ref: args?.ref ?? 'e1', windowId: 'w1', name: 'OK', controlType: 'Button', availablePatterns: ['Invoke'], rect: { x: 10, y: 10, w: 40, h: 20 } };
        }
        if (cmd === 'prepare_batch') {
          return { allResolved: true, revision: 1, descriptors: [{ index: 0, ref: 'e1', windowId: 'w1', name: 'OK', controlType: 'Button', automationId: 'okBtn', availablePatterns: ['Invoke'], ownerWindow: { windowId: 'w1', appName: 'notepad', title: 'Notepad', class: 'Notepad' } }] };
        }
        if (cmd === 'commit_batch') {
          return { stoppedAt: null, status: 'ok', performedCount: 1, results: [{ index: 0, ref: 'e1', action: 'invoke', status: 'passed', performed: true, ms: 2 }] };
        }
        return { ms: 1, clicks: 3, atCursor: { x: 20, y: 20 }, under: { title: 'Notepad' }, hover: { title: 'Notepad' } };
      },
    },
    store,
    dataDir: join(process.env.TEMP ?? '.', 'dsh-native-uia-loadtest'),
    owned: { windows: new Set() },
    finishRun: async () => {},
    ensureArmed: async () => true,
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

// Armed real-ESM execution checks for pointer tools (P0-1 / P0-2): empty-arg probes above stop at
// argument guards before reaching classifyPoint() or the background ref guard, which masked a
// missing `classify` import in pointer.js. Execute every pointer entry point with real args here.
const byName = new Map(registered.map((d) => [d.name, d]));
await byName.get('computer_click').execute({ windowId: 'w1', x: 50, y: 50 }, { signal: undefined });
await byName.get('computer_drag').execute({ windowId: 'w1', fromX: 10, fromY: 10, toX: 40, toY: 40 }, { signal: undefined });
await byName.get('computer_scroll').execute({ windowId: 'w1', x: 50, y: 50, direction: 'down', clicks: 2 }, { signal: undefined });
await byName.get('computer_mouse').execute({ windowId: 'w1', action: 'move', x: 50, y: 50 }, { signal: undefined });
const actsBefore = calls.filter((c) => c.cmd === 'act').length;
const refused = await byName.get('computer_click').execute({ windowId: 'w1', ref: 'e_danger' }, { signal: undefined });
const actsAfter = calls.filter((c) => c.cmd === 'act').length;
if (actsAfter !== actsBefore || !/已拦截|策略禁止/.test(String(refused))) {
  console.error(`background ref click bypassed policy guard: acts=${actsBefore}->${actsAfter} reply=${refused}`);
  process.exit(1);
}
// Real ESM execution of ref-based computer_run recipe saving (catches missing recipeBy binding).
const runReply = await byName.get('computer_run').execute({
  windowId: 'w1',
  goal: 'esm-ref-recipe',
  steps: [{ ref: 'e1', action: 'invoke' }],
  saveRecipe: true,
}, { signal: undefined });
if (!/已存配方：/.test(String(runReply))) {
  console.error(`ref-based computer_run failed to save recipe in real ESM: ${runReply}`);
  process.exit(1);
}
console.log(`${names.length}/${EXPECTED.length} tools registered, module graph loads, pointer ESM+policy + ref recipe verified, dispose=${disposed}`);
