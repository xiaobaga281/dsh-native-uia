import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, classifyClose, classifyLaunch, POLICY } from '../src/guard.js';

// Unit-level checks for the two observation-quality transforms and the effect report.
// They run against the PRODUCTION source (no copy), with no desktop input.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = await fs.readFile(join(root, 'src/tools.js'), 'utf8');
const body = source
  .replace(/^import .*;\r?\n/gm, '')
  .replace('export function registerTools', 'function registerTools')
  .replace('export { POLICY };', '');
const mod = new Function('deps', `const {writeFile,readdir,readFile,mkdir,unlink,join,defineTool,classify,classifyClose,classifyLaunch,POLICY}=deps;\n${body}\nreturn { registerTools, groupOcrWords, elideRedundantContainers, renderResults, renderTree, ocrTargets, locatorNotes };`)({
  ...fs, join, defineTool: (x) => x, classify, classifyClose, classifyLaunch, POLICY,
});
const { groupOcrWords, elideRedundantContainers, renderResults, renderTree, ocrTargets, locatorNotes } = mod;

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name}: ${error.message}`); process.exitCode = 1; }
}

const word = (text, x, y, w = 20, h = 22) => ({ text, cx: x + w / 2, cy: y + h / 2, rect: { x, y, w, h } });

test('CJK per-character OCR words merge into one readable line', () => {
  const words = ['御', '屏', '面', '板', '是', '好'].map((t, i) => word(t, 100 + i * 20, 300));
  const lines = groupOcrWords(words);
  assert.equal(lines.length, 1, `expected 1 line, got ${lines.length}`);
  assert.equal(lines[0].text, '御屏面板是好');
  assert.equal(lines[0].words, 6);
  const r = lines[0].rect;
  assert.ok(r.x <= 100 && r.x + r.w >= 100 + 6 * 20, 'union rect must cover every member word');
});

test('separate text lines stay separate targets', () => {
  const words = [word('a', 10, 100), word('b', 30, 100), word('c', 10, 160), word('d', 30, 160)];
  assert.equal(groupOcrWords(words).length, 2);
});

test('two columns on the same baseline never merge', () => {
  const words = [word('标', 100, 200), word('题', 120, 200), word('值', 900, 200), word('项', 920, 200)];
  const lines = groupOcrWords(words);
  assert.equal(lines.length, 2, `far-apart columns merged into ${lines.length} line(s)`);
  assert.equal(lines[0].text, '标题');
  assert.equal(lines[1].text, '值项');
});

test('latin words keep a space, CJK does not', () => {
  const latin = groupOcrWords([word('Save', 10, 50, 40, 20), word('as', 54, 50, 20, 20)]);
  assert.equal(latin[0].text, 'Save as');
  const cjk = groupOcrWords([word('保', 10, 50), word('存', 30, 50)]);
  assert.equal(cjk[0].text, '保存');
});

test('one target per line keeps the clickable point inside the phrase', () => {
  const words = ['提', '交', '按', '钮'].map((t, i) => word(t, 400 + i * 18, 700, 18, 26));
  const [line] = groupOcrWords(words);
  assert.ok(line.cx >= 400 && line.cx <= 400 + 4 * 18, 'click point left the phrase');
  assert.ok(line.cy >= 700 && line.cy <= 700 + 26, 'click point left the phrase');
});

test('unnamed pass-through containers are elided but keep children reachable', () => {
  const nodes = [
    { ref: 'e1', controlType: 'Window', name: 'App', depth: 0, patterns: [] },
    { ref: 'e2', controlType: 'Pane', name: '', depth: 1, patterns: [] },
    { ref: 'e3', controlType: 'Group', name: '', depth: 2, patterns: [] },
    { ref: 'e4', controlType: 'Button', name: '提交', depth: 3, patterns: ['Invoke'] },
  ];
  const out = elideRedundantContainers(nodes);
  assert.equal(out.length, 2, 'empty structural wrappers should be elided');
  const button = out.find((n) => n.ref === 'e4');
  assert.ok(button !== undefined, 'the actionable child disappeared');
  assert.equal(button.depth, 1, `button depth should collapse to 1, got ${button.depth}`);
  assert.ok(out.some((n) => n.ref === 'e1'), 'named window root must stay');
});

test('containers that are named or actionable are never elided', () => {
  const nodes = [
    { ref: 'e1', controlType: 'Pane', name: '主区域', depth: 0, patterns: [] },
    { ref: 'e2', controlType: 'Pane', name: '', depth: 0, patterns: ['Scroll'] },
  ];
  const out = elideRedundantContainers(nodes);
  assert.equal(out.length, 2, 'a named or scrollable container must stay addressable');
});

test('renderTree stays readable and keeps every actionable ref', () => {
  const nodes = [
    { ref: 'e1', controlType: 'Window', name: 'App', depth: 0, patterns: [] },
    { ref: 'e2', controlType: 'Pane', name: '', depth: 1, patterns: [] },
    { ref: 'e3', controlType: 'Button', name: '保存', depth: 2, patterns: ['Invoke'] },
  ];
  const text = renderTree(nodes);
  assert.match(text, /e3 Button "保存"/);
  assert.doesNotMatch(text, /e2 Pane/, 'an unnamed pass-through pane is still rendered');
  assert.equal(text.split('\n').length, 2);
});

test('effect report distinguishes verified, changed and unobservable', () => {
  const html = renderResults([
    { index: 0, action: 'set_value', performed: true, status: 'passed', before: 'a', after: 'b', verify: { type: 'value_equals', matched: true } },
    { index: 1, action: 'set_value', performed: true, status: 'passed', before: 'a', after: 'b' },
  ], 2);
  assert.match(html, /校验命中/);
  assert.match(html, /属性已变/);
  assert.match(html, /没有校验条件/);
  const blind = renderResults([
    { index: 0, action: 'invoke', performed: true, status: 'passed', before: '', after: '' },
  ], 1);
  assert.match(blind, /无可观测属性变化/);
  assert.match(blind, /请再快照确认界面/);
});


test('OCR coverage is decided per character, so partially covered text stays clickable', () => {
  const nodes = [{ controlType: 'Text', name: '前两个字', rect: { x: 100, y: 300, w: 42, h: 22 }, isOffscreen: false }];
  const words = ['前', '两', '个', '字', '后', '续'].map((t, i) => word(t, 100 + i * 20, 300));
  const { targets } = ocrTargets(nodes, words);
  assert.equal(targets.length, 1, 'the uncovered half of a line must stay a target');
  assert.equal(targets[0].text, '前两个字后续');
  // the coverer spans x=100..142, so the first two characters are labelled and four are not
  assert.equal(targets[0].openWords, 4, `expected 4 uncovered characters, got ${targets[0].openWords}`);
  assert.ok(targets[0].cx >= 150, `click point should sit on the first uncovered character, got ${targets[0].cx}`);
});

test('text already addressable through UIA produces no OCR target', () => {
  const nodes = ['全', '部', '覆', '盖'].map((n, i) => ({ controlType: 'Text', name: n, rect: { x: 100 + i * 20, y: 300, w: 20, h: 22 }, isOffscreen: false }));
  const words = ['全', '部', '覆', '盖'].map((t, i) => word(t, 100 + i * 20, 300));
  assert.equal(ocrTargets(nodes, words).targets.length, 0);
});

test('a self-drawn surface with no coverers keeps one target per line', () => {
  const words = ['开', '始', '菜', '单'].map((t, i) => word(t, 300 + i * 20, 500));
  const { targets } = ocrTargets([], words);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].text, '开始菜单');
  assert.equal(targets[0].openWords, 4);
});


test('a degraded locator is surfaced with its rung and score', () => {
  const note = locatorNotes([
    { index: 0, degraded: false, matchedBy: 'strict', score: 1 },
    { index: 1, degraded: true, matchedBy: 'normalizedName', score: 0.9 },
    { index: 2, degraded: true, matchedBy: 'id', score: 0.85 },
  ]);
  assert.match(note, /定位降级 2 步/);
  assert.match(note, /normalizedName\(90%\)/);
  assert.match(note, /id\(85%\)/);
  assert.match(note, /find_text 复核/);
  assert.equal(locatorNotes([{ index: 0, degraded: false }]), '', 'a clean batch must stay silent');
});

console.log(`\n${passed}/13 quality regressions passed (no desktop input)`);
