import assert from 'node:assert/strict';
import { loadToolsSource } from './lib/load-tools-source.mjs';

// Unit-level checks for the two observation-quality transforms and the effect report.
// They run against the PRODUCTION source (no copy), with no desktop input.
const mod = await loadToolsSource('{ registerTools, groupOcrWords, elideRedundantContainers, renderResults, renderTree, ocrTargets, locatorNotes, observationLine, newWindowNote }');
const { groupOcrWords, elideRedundantContainers, renderResults, renderTree, ocrTargets, locatorNotes, observationLine, newWindowNote } = mod;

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
  // Button verbs have no assertable reading, so they get NO verify suggestion — a suggested
  // value_changed there would only produce verify checks that never match. The old blanket
  // "请再快照确认界面" is gone: the performedCount tail already carries the
  // "已送达不代表界面已改变" guidance for every unverified step.
  assert.doesNotMatch(blind, /verify:\{type/);
  assert.doesNotMatch(blind, /请再快照确认界面/);
  // Verbs with an observable effect suggest an inline verify (aligned with the worker's
  // Eval-Once evaluator) so one call settles it instead of another snapshot round-trip.
  const hinted = renderResults([
    { index: 0, action: 'set_value', performed: true, status: 'passed', before: '', after: '' },
    { index: 1, action: 'toggle', performed: true, status: 'passed', before: '', after: '' },
  ], 2);
  assert.match(hinted, /verify:\{type:"value_equals"\}/);
  assert.match(hinted, /verify:\{type:"value_changed"\}（或 enabled_is）/);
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


// P-04: the observation head renders only what the worker actually probed, truncates everything
// through str(), and renders nothing when every field is absent. Render-stub assertions on the
// PRODUCTION function (P-04 gate ②: 新增字段必走 str() 截断).
test('observation line renders foreground/focus and truncates through str()', () => {
  const full = observationLine({
    ms: 812.4,
    foreground: { title: '  一段非常长的窗口标题——远超四十个字符的长度——必须被截断而不能撑爆这一行  ', class: 'Chrome_WidgetWin_1', pid: 5016, isTarget: false },
    focus: { controlType: 'Button', name: '一个非常非常非常非常非常非常非常长的按钮名必须被截断到二十四字符', pid: 4242 },
    focusInWindow: false,
  });
  assert.match(full, /前台="/);
  assert.match(full, /焦点=Button/);
  assert.match(full, /不在本窗/);
  assert.match(full, /resolve_window 或带 windowId 聚焦/);
  assert.match(full, /采集 812ms/);
  assert.ok(!full.includes('远超四十个字符的长度——必须被截断而不能撑爆这一行'.slice(0, 20) + '不能撑爆'), 'the foreground title must be cut at 40 chars');
  // 焦点在本窗时给「在本窗」标记，不给修正指引。
  const inWin = observationLine({ ms: 5, foreground: { title: '记事本', pid: 1, isTarget: true }, focus: { controlType: 'Edit', name: '文本', pid: 1 }, focusInWindow: true });
  assert.match(inWin, /在本窗/);
  assert.doesNotMatch(inWin, /resolve_window/);
  // worker 探测失败（字段缺省）→ 零输出，绝不渲染半个空行。
  assert.equal(observationLine({}), '', 'absent fields must render nothing');
  assert.equal(observationLine(null), '', 'a null result must render nothing');
});

// P-09: newWindows renders the warning line ONLY when the diff is non-empty, and never reports
// the plugin's own indicator capsule (pid filter + fixed title filter).
test('newWindowNote warns on real new windows and stays silent otherwise', () => {
  const rows = [
    { hwnd: 9999, pid: 4243, title: '弹出对话框', class: '#32770' },
  ];
  const note = newWindowNote(rows, 0);
  assert.match(note, /批次期间出现新窗口/);
  assert.match(note, /弹出对话框/);
  assert.match(note, /pid=4243/);
  assert.match(note, /避免它的按钮文本混进下一次定位/);
  // our own overlay pid → filtered → zero output (the cold-first-batch self-report case)
  assert.equal(newWindowNote([{ hwnd: 8888, pid: 7777, title: '随便什么标题', class: 'X' }], 7777), '');
  // the overlay's fixed title → filtered even when the pid filter misses (worker never learned it)
  assert.equal(newWindowNote([{ hwnd: 8888, pid: 1, title: 'dsh-yuping-indicator', class: 'X' }], 0), '');
  // no diff → zero output (the two-state contract: absent key and empty array both stay silent)
  assert.equal(newWindowNote([], 0), '');
  assert.equal(newWindowNote(undefined, 0), '');
  // long window titles go through str(), not raw
  const long = newWindowNote([{ hwnd: 1, pid: 2, title: '一'.repeat(120), class: 'X' }], 0);
  assert.ok(long.length < 120, 'the new-window title must be truncated');
});

console.log(`\n${passed}/15 quality regressions passed (no desktop input)`);
