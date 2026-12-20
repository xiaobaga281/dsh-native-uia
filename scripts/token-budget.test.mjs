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
    toolVisibility: (agent) => ({ mode: 'expert', names: agent === scope ? new Set(names) : new Set() }),
  });
  return section.text({ scope });
}

// Fixed prompt ceilings from the 2026-12-19 pre-reduction baseline. To prevent a
// regression while leaving room for future assertion-safe reductions, the ceiling
// is the next hundred UTF-16 units and next 256 UTF-8 bytes above that baseline.
// Byte/character counts are reproducible context proxies, not a provider tokenizer.
const BASELINE = {
  full: { utf16: 1100, utf8: 2400 },
  parallel: { utf16: 1200, utf8: 2700 },
  noBatches: { utf16: 900, utf8: 2000 },
  noPointer: { utf16: 900, utf8: 2100 },
  findOnly: { utf16: 500, utf8: 1300 },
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

assert.equal(cases.full.split('\n').length, 8, 'full prompt section count changed');
assert.match(cases.full, /执行偏好（连续多步）/);
assert.doesNotMatch(cases.full, /withScene|scene\.next|verifiedAction/);
assert.match(cases.noBatches, /执行偏好（保守单步）/);
assert.doesNotMatch(cases.noBatches, /执行偏好（连续多步）/);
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
