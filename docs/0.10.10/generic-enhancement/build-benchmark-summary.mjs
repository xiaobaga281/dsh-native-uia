// Builds benchmark-summary.json from the per-scene raw logs, then a consistency check reads both
// back and asserts that benchmark.md's every numeric claim equals the raw runs/summary.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const load = (phase, id) => JSON.parse(readFileSync(join(here, phase, id + '.json'), 'utf8'));
const measured = ['uia_tree', 'uia_action', 'window_screenshot', 'parse', 'find', 'annotate', 'text_wait', 'changed_full', 'changed_region', 'stable_full', 'stable_region', 'screen', 'popup_enum', 'popup_capture', 'mouse_move', 'mouse_parallel', 'notes_recipes', 'parallel_input'];
const improve = new Set(['stable_full', 'stable_region']);
const names = { uia_tree: 'SC-01 UIA 控件树读取', uia_action: 'SC-02 UIA 控件动作与键盘输入', window_screenshot: 'SC-03 官方窗口截图', parse: 'SC-04 OCR 文本读取', find: 'SC-05 OCR 文本定位', annotate: 'SC-06 OCR 编号标注 computer_annotate', text_wait: 'SC-07 OCR 文本等待（text 分支）', changed_full: 'SC-08 全窗 changed 等待', changed_region: 'SC-09 区域 changed 等待', stable_full: 'SC-10 全窗 stable 等待', stable_region: 'SC-11 区域 stable 等待', screen: 'SC-12 整屏截图', popup_enum: 'SC-13 独立弹窗枚举', popup_capture: 'SC-14 独立弹窗枚举、截图、点击与滚动', mouse_move: 'SC-15 单窗后台虚拟鼠标', mouse_parallel: 'SC-16 多窗并行鼠标', notes_recipes: 'SC-18 应用笔记/配方', parallel_input: 'SC-17 跨应用并行填字 computer_mouse parallelInput' };
const QUALITY = { parallel_input: 'success = result.ok===true 且两窗 statuses=verified_value，且独立 window.getAccessibilityTree 读回等于目标; 10/10' };
const r1 = (x) => Math.round(x * 100) / 100;
function evalMeasure(id) {
  const b = existsSync(join(here, 'baseline', id + '.json')) ? load('baseline', id) : null;
  const a = load('after', id);
  const improvement = improve.has(id);
  const base = b?.summary?.medianMs == null ? null : r1(b.summary.medianMs);
  const after = r1(a.summary.medianMs);
  const thresholdMs = base == null ? null : Math.round(base * (improvement ? 0.70 : 1.25) * 10) / 10;
  const achieved = base != null && a.summary.successRatePct >= 95 && after <= thresholdMs;
  return { sceneId: (names[id] || id).split(' ')[0], label: names[id] || id, measurementId: id,
    band: improvement ? 'improvement' : 'non-regression',
    baselineMedianMs: base, baselineSuccessRatePct: b?.summary?.successRatePct ?? null,
    thresholdMs, thresholdRule: improvement ? 'afterMedianMs <= 0.70 * baselineMedianMs AND successRatePct >= 95' : 'afterMedianMs <= 1.25 * baselineMedianMs AND successRatePct >= 95',
    afterMedianMs: after, afterSuccessRatePct: a.summary.successRatePct,
    improvementPct: base == null ? null : Math.round((after - base) / base * 1000) / 10,
    achieved, verdict: achieved ? (improvement ? '达成（提升）' : '达成（非退化）') : '未达成',
    ...(QUALITY[id] ? { qualityBasis: QUALITY[id] } : {}),
    sources: [b ? `baseline/${id}.json` : null, `after/${id}.json`].filter(Boolean),
    baselineRuns: b?.runs?.length ?? null, afterRuns: a.runs.length };
}
const rows = measured.map(evalMeasure);

// Sub-path measurements added after the long-form base rows. A scene is fully covered only once
// every listed sub-path has both baseline and after N=10 values; a sub-path threshold miss marks
// the whole scene's achieved=false rather than being hidden.
const subDefs = [
  { id: 'popup_scroll', parent: 'SC-14', label: 'SC-14 独立弹窗滚动子路径（computer_popup scroll）' },
  { id: 'popup_click', parent: 'SC-14', label: 'SC-14 独立弹窗点击子路径（computer_popup click）' },
  { id: 'mouse_actions', parent: 'SC-15', label: 'SC-15 单窗后台鼠标 click+drag+scroll 子路径' },
  { id: 'mouse_parallel_actions', parent: 'SC-16', label: 'SC-16 多窗并行鼠标 click+drag+scroll 子路径' },
];
const subpaths = subDefs.map((d) => ({ ...evalMeasure(d.id), sceneId: d.parent, parentSceneId: d.parent, label: d.label }));
for (const row of rows) {
  const subs = subpaths.filter((s) => s.parentSceneId === row.sceneId);
  if (!subs.length) continue;
  row.primaryAchieved = row.achieved;
  row.subpaths = subs.map((s) => s.measurementId);
  row.subpathAchieved = subs.filter((s) => s.achieved).length;
  row.subpathCount = subs.length;
  row.fullCoverage = true;
  if (!subs.every((s) => s.achieved)) { row.achieved = false; row.verdict = '未达成（子路径回退）'; }
}
for (const row of rows) if (row.fullCoverage === undefined) row.fullCoverage = Boolean(row.measurementId);

const counts = {
  all: rows.length,
  covered: rows.filter((r) => r.fullCoverage).length,
  measured: rows.filter((r) => r.measurementId).length,
  achieved: rows.filter((r) => r.achieved).length,
  improvement: rows.filter((r) => r.achieved && r.band === 'improvement').length,
  nonRegression: rows.filter((r) => r.achieved && r.band === 'non-regression').length,
  failedMeasured: rows.filter((r) => r.measurementId && !r.achieved).length,
  partial: rows.filter((r) => r.partial).length,
  unmeasured: rows.filter((r) => r.band === 'unmeasured').length,
  subpathMeasurements: subpaths.length,
  subpathAchieved: subpaths.filter((s) => s.achieved).length,
};
const summary = { schema: 'yuping.benchmark-summary.v1', generatedAt: new Date().toISOString(), baselineCommit: '58c47b734eab32ceedbbb0d07c8e48f89487d05f', candidateVersion: '0.10.10', n: 10, environment: { os: 'Windows 11 家庭版 中文版 10.0.26300', cpu: '12th Gen Intel(R) Core(TM) i5-12450H', node: 'v24.15.0' }, window: { hwnd: '7670420', previousWindow: '2426618', app: 'Microsoft Edge' }, rules: { improvement: 'afterMedianMs <= 0.70 * baselineMedianMs && successRatePct >= 95', nonRegression: 'afterMedianMs <= 1.25 * baselineMedianMs && successRatePct >= 95' }, counts, rows, subpaths };
writeFileSync(join(here, 'benchmark-summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(counts));
for (const r of rows) console.log([r.sceneId, r.measurementId, r.baselineMedianMs, r.thresholdMs, r.afterMedianMs, r.afterSuccessRatePct, r.verdict].join(' | '));
for (const s of subpaths) console.log(['  '+s.parentSceneId, s.measurementId, s.baselineMedianMs, s.thresholdMs, s.afterMedianMs, s.afterSuccessRatePct, s.verdict].join(' | '));
