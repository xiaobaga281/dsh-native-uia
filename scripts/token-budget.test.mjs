import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerYupingPrompt } from '../src/toolkit/prompt.js';

const ROOT = new URL('../', import.meta.url);
const size = (text) => ({
  utf16: text.length,
  codePoints: Array.from(text).length,
  utf8: Buffer.byteLength(text, 'utf8'),
});

const ALL_TOOLS = [
  'computer_find', 'computer_wait', 'computer_parse', 'computer_annotate',
  'computer_screen', 'computer_popup', 'computer_mouse', 'computer_note',
  'computer_recipe', 'computer_use_capability',
];

function render(names, store) {
  const scope = {};
  let section;
  registerYupingPrompt({ systemPrompt: { section(value) { section = value; } } }, {
    store,
    toolVisibility: (agent) => ({ mode: 'expert', sequenceAvailable:true, names: agent === scope ? new Set(names) : new Set() }),
  });
  return section.text({ scope });
}

// Fixed prompt ceilings. UTF-8 byte ceilings remain the 2026-12-19 pre-reduction
// baseline values. On 2026-12-22 all model-facing prompt text was translated from
// Chinese to English: English needs more UTF-16 code units (rebaselined to the next
// hundred above the measured English prompt) while UTF-8 bytes stay within the
// original ceilings. Byte/character counts are reproducible context proxies, not a
// provider tokenizer.
// 2026-12-26: the popup prompt intentionally gained the generic child-surface and
// hoverMs workflow (list the surface, dwell only to reveal overlays, re-list, keep
// coordinates per surface). Rebaselined to the next hundred above measured text rather
// than dropping that guidance; the fixed ceilings still guard against unbounded growth.
const BASELINE = {
  full: { utf16: 2200, utf8: 2400 },
  parallel: { utf16: 2600, utf8: 2700 },
  noBatches: { utf16: 2100, utf8: 2100 },
  noPointer: { utf16: 2000, utf8: 2100 },
  findOnly: { utf16: 900, utf8: 1300 },
};

const cases = {
  full: render(ALL_TOOLS, { multiPointer: true, scenarioBatches: true, parallelWindows: false }),
  parallel: render(ALL_TOOLS, { multiPointer: true, scenarioBatches: true, parallelWindows: true }),
  noBatches: render(ALL_TOOLS, { multiPointer: true, scenarioBatches: false, parallelWindows: false }),
  noPointer: render(ALL_TOOLS, { multiPointer: false, scenarioBatches: true, parallelWindows: false }),
  findOnly: render(['computer_find'], { multiPointer: false, scenarioBatches: true }),
};

for (const [name, text] of Object.entries(cases)) {
  const actual = size(text);
  const budget = BASELINE[name];
  console.log(`[prompt:${name}] utf16=${actual.utf16}<=${budget.utf16} codePoints=${actual.codePoints} utf8=${actual.utf8}<=${budget.utf8}`);
  for (const key of ['utf16', 'utf8']) {
    assert.ok(actual[key] <= budget[key], `${name} fixed prompt ${key} grew: ${actual[key]} > ${budget[key]}`);
  }
}

for (const [name, text] of Object.entries(cases)) {
  assert.doesNotMatch(text, /[\u3000-\u9fff\uff00-\uffef]/, `${name} injected prompt must be English-only`);
}
assert.doesNotMatch(readFileSync(new URL('kernel/cua/assets/computer-use.md', ROOT), 'utf8'),
  /[\u3000-\u9fff\uff00-\uffef]/, 'model-facing computer-use skill must be English-only');

assert.equal(cases.full.split('\n').length, 8, 'full prompt section count changed');
assert.match(cases.full, /Execution preference \(multi-step\)/);
assert.doesNotMatch(cases.full, /withScene|scene\.next|verifiedAction/);
assert.match(cases.noBatches, /Execution preference \(conservative single-step\)/);
assert.doesNotMatch(cases.noBatches, /Execution preference \(multi-step\)/);
assert.ok(readFileSync(new URL('src/toolkit/prompt.js', ROOT), 'utf8').includes('computer_popup('));

// Informational only: skill/tool sizes are reported, not budgeted, because other
// agents own those files. A byte/char proxy is not a model-specific token count.
const skill = size(readFileSync(new URL('kernel/cua/assets/computer-use.md', ROOT), 'utf8'));
console.log(`[context:skill] computer-use.md utf16=${skill.utf16} codePoints=${skill.codePoints} utf8=${skill.utf8}`);

function decodeLiteral(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== '\\') { out += raw[i]; continue; }
    const escaped = raw[++i];
    out += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped === 'r' ? '\r' : escaped;
  }
  return out;
}

const TOOL_FILES = [
  'src/toolkit/ocr-tools.js',
  'src/toolkit/screen-tools.js',
  'src/toolkit/memory-tools.js',
  'src/toolkit/popup-tools.js',
  'src/toolkit/pointer-tools.js',
];
const descriptions = [];
for (const file of TOOL_FILES) {
  const source = readFileSync(new URL(file, ROOT), 'utf8');
  const inline = /description:\s*'((?:\\.|[^'\\])*)'/g;
  for (const match of source.matchAll(inline)) {
    descriptions.push([file, decodeLiteral(match[1])]);
  }
}
const descriptionBytes = descriptions.reduce((sum, [, text]) => sum + size(text).utf8, 0);
console.log(`[context:tools] ${descriptions.length} tool/parameter descriptions, utf8=${descriptionBytes}, max=${Math.max(...descriptions.map(([, text]) => size(text).utf8))}, min=${Math.min(...descriptions.map(([, text]) => size(text).utf8))}`);

console.log('PASS token budget: fixed prompt sizes stay within the recorded baseline');
