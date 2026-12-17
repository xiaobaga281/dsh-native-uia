#!/usr/bin/env node
/**
 * bench-compare.mjs — 御屏「改进前 vs 改进后」性能对比图生成器（零第三方依赖）
 *
 * 用法：
 *   node scripts/bench-compare.mjs --before <json> --after <json> [--extra <json>] [--out-dir <dir>]
 *        [--summary <json>] [--jitter <json>] [--no-jitter]
 *
 * 输入（before / after 同构，字段见 benchmark/ab-v0104.mjs 的 report）：
 *   { version, capturedAt?, window?:{w,h}, wgc:{warm1200AvgMs,warm1600AvgMs,...},
 *     ocr:{ocr1440AvgMs,ocr1600AvgMs,cjkExact,buttonSplitAccurate,...},
 *     tools:{parseSingleAvgMs,annotateSingleAvgMs,waitTextAvgMs,parseWaitTextAvgMs,
 *            parseFindCacheHits,annotateFindCacheHits,exactFirst,...}, extra?: {...} }
 *
 * extra 数据（三选一，优先级从高到低）：
 *   1) --extra <json>
 *   2) after JSON 里内嵌的 extra 字段
 *   3) 默认探测 %TEMP%\yp-bench\after-extra.json
 * 结构：
 *   { version?: "0.10.7", capturedAt?: "...",
 *     extra: { scenarios: [{ id, label, unit:"ms", before, after, note? }], notes?: string|string[] } }
 *   - unit === "ms" 的场景画柱并标 ms 值与降幅（−xx%）
 *   - 非 ms 单位按原单位显示数值，并标 ×N 倍数（N = 前 ÷ 后）
 *   - 没有 extra（或 scenarios 为空）不报错，只是跳过 compare-extra.*
 *
 * 输出（--out-dir 默认 promo/out-compare）：
 *   compare-bench.html / compare-bench.png   主对比图，1600 × ≈1000
 *   compare-extra.html / compare-extra.png   额外场景图（有 extra 时），宽度 1600，高度按场景数自适应
 *   benchmark/results/compare-summary.json   机器可读汇总（id/label/before/after/deltaPct …）
 *
 * 说明：
 *   - 所有数值 / 百分比 / 条形长度 / 坐标刻度 / 结论计数都从传入 JSON 计算；本文件不写死任何基准数字。
 *   - 降幅公式（与任务约定一致）：deltaPct = (before - after) / before * 100，正数=更快，负数=退化。
 *   - 字体、溢出、文字重叠由无头 Edge 量测 DOM 后自检（最小字号 ≥ 16px），不通过则报错退出而非出坏图。
 *   - 截图严格使用 msedge --headless=new --disable-gpu --hide-scrollbars --window-size=W,H
 *     --screenshot=<abs> --user-data-dir=%TEMP%\yp-chart-profile；file:// URL 用 pathToFileURL() 编码中文路径。
 *   - Windows 上 msedge.exe 的引导进程会先退出，spawnSync 返回后截图文件才落盘：脚本在检查退出码之后
 *     轮询等待文件生成并校验 PNG 尺寸（spawnSync 本身带 timeout）。
 *   - --jitter 可选：传入同版本第二次基线（默认自动探测 <before>b.json，如 baseline-0106b.json），
 *     页脚会标注基线复测抖动（中位 / 最大绝对差异），汇总 JSON 里列出逐项差异。
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- 常量

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DEFAULT_OUT_DIR = path.join(ROOT, 'promo', 'out-compare');
const DEFAULT_SUMMARY = path.join(ROOT, 'benchmark', 'results', 'compare-summary.json');
const DEFAULT_EXTRA = path.join(tmpdir(), 'yp-bench', 'after-extra.json');
const PROFILE_DIR = path.join(tmpdir(), 'yp-chart-profile');
const MEASURE_PROFILE_DIR = path.join(tmpdir(), 'yp-chart-profile-measure');

const CANVAS_W = 1600;
const BENCH_MIN_H = 1000;
const MIN_FONT_PX = 16;
const BAR_MAX = 760;
const EXTRA_BAR_MAX = 680;
const EDGE_TIMEOUT_MS = 90_000;
const SCREENSHOT_WAIT_MS = 30_000;
const PROBE_WIDTH_KEY = '__layoutReport';

/** 主图延迟组（顺序即图中顺序）。id 同时是 JSON 字段路径与汇总里的 id。 */
const LATENCY_ROWS = [
  { id: 'wgc.warm1200AvgMs', label: 'WGC 抓帧 1200', sub: 'warm 均值' },
  { id: 'wgc.warm1600AvgMs', label: 'WGC 抓帧 1600', sub: 'warm 均值' },
  { id: 'ocr.ocr1440AvgMs', label: 'WinRT OCR 1440@2×', sub: '窗口识别' },
  { id: 'ocr.ocr1600AvgMs', label: 'WinRT OCR 1600@2×', sub: '窗口识别' },
  { id: 'tools.parseSingleAvgMs', label: 'computer_parse 单次', sub: '全链路单次' },
  { id: 'tools.annotateSingleAvgMs', label: 'computer_annotate 单次', sub: '全链路单次' },
  { id: 'tools.waitTextAvgMs', label: 'computer_wait 文本命中', sub: 'until:text 文本命中' },
  { id: 'tools.parseWaitTextAvgMs', label: 'computer_parse(waitText) 命中', sub: '等待文本命中' },
];

/** 「正确性保持」行：布尔用徽标，计数用数字。 */
const BOOL_CHECKS = [
  { id: 'tools.exactFirst', label: 'exactFirst' },
  { id: 'ocr.cjkExact', label: 'cjkExact' },
  { id: 'ocr.buttonSplitAccurate', label: 'buttonSplitAccurate' },
];
const COUNT_CHECKS = [
  { id: 'tools.parseFindCacheHits', label: 'parseFindCacheHits' },
  { id: 'tools.annotateFindCacheHits', label: 'annotateFindCacheHits' },
];

const USAGE = `御屏 · 性能基准对比图生成器（scripts/bench-compare.mjs）

用法：
  node scripts/bench-compare.mjs --before <json> --after <json> [选项]

必选：
  --before <json>    改进前基准 JSON（如 %TEMP%\\yp-bench\\baseline-0106.json）
  --after  <json>    改进后基准 JSON（如 %TEMP%\\yp-bench\\after-0107.json）

可选：
  --extra <json>     额外场景 JSON；缺省时自动用 after.extra，或探测 %TEMP%\\yp-bench\\after-extra.json
  --out-dir <dir>    输出目录（默认：promo/out-compare）
  --summary <json>   机器可读汇总输出（默认：benchmark/results/compare-summary.json）
  --jitter <json>    同版本重复基线（默认自动探测 <before>b.json，如 baseline-0106b.json）
  --no-jitter        不标注基线复测抖动
  -h, --help         显示本帮助

extra JSON 结构：
  { version?, extra: { scenarios: [{ id, label, unit: "ms", before, after, note? }], notes? } }
  非 ms 场景按原单位显示，并标 ×N 倍数（前 ÷ 后）。

输出：
  <out-dir>/compare-bench.html / compare-bench.png
  <out-dir>/compare-extra.html / compare-extra.png   （存在 extra 场景时）
  benchmark/results/compare-summary.json
`;

// ---------------------------------------------------------------- 小工具

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CliError extends Error {}

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);

const round = (value, digits = 1) => {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};

/** 展示用数字：整数原样；小数最多保留 2 位（去掉尾随 0）。 */
const fmtVal = (value) => {
  if (Number.isInteger(value)) return String(value);
  return String(round(value, 2));
};

const trimNum = (value) => String(value);

/**
 * 降幅 → 展示结构。deltaPct 为正表示 after 更快；负表示 after 更慢；0 如实显示 −0%。
 */
function pctDisplay(deltaPct) {
  if (deltaPct == null || !Number.isFinite(deltaPct)) {
    return { text: '—', caption: '无法计算', tone: 'na', rounded: null };
  }
  const r = round(deltaPct, 1);
  if (r > 0) return { text: `−${trimNum(r)}%`, caption: '降幅', tone: 'good', rounded: r };
  if (r < 0) return { text: `+${trimNum(Math.abs(r))}%`, caption: '退化', tone: 'bad', rounded: r };
  return { text: '−0%', caption: '持平', tone: 'zero', rounded: 0 };
}

/** ×N 倍数（前 ÷ 后），最多两位小数并去掉尾随 0。 */
function fmtMultiple(multiple) {
  if (multiple == null || !Number.isFinite(multiple)) return '—';
  const abs = Math.abs(multiple);
  let text;
  if (abs >= 1000) text = multiple.toFixed(0);
  else if (abs >= 100) text = multiple.toFixed(1);
  else text = multiple.toFixed(2);
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
  return `×${text}`;
}

const versionLabel = (version, fallback) => {
  if (version == null || String(version).trim() === '') return fallback;
  return `v${String(version).trim().replace(/^v/i, '')}`;
};

/** capturedAt（ISO）→ UTC+8 的 "YYYY-MM-DD HH:mm"。 */
function fmtCaptured(iso) {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  const d = new Date(time + 8 * 3600 * 1000);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
}

function getPath(obj, dotted) {
  return dotted.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function relToRoot(file) {
  const rel = path.relative(ROOT, file);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return file.split(path.sep).join('/');
}

function readJsonObject(file, role) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`${role} 文件无法读取：${file}（${error.code || error.message}）`);
  }
  let doc;
  try {
    doc = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${role} 不是合法 JSON：${file}（${error.message}）`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`${role} JSON 顶层必须是对象：${file}`);
  }
  return doc;
}

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const opts = {
    before: null, after: null, extra: null, outDir: null, summary: null, jitter: null, noJitter: false, help: false,
  };
  const valueKeys = {
    '--before': 'before', '--after': 'after', '--extra': 'extra', '--out-dir': 'outDir',
    '--summary': 'summary', '--jitter': 'jitter',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--no-jitter') { opts.noJitter = true; continue; }
    let key = arg;
    let value;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) { key = arg.slice(0, eq); value = arg.slice(eq + 1); }
    if (!(key in valueKeys)) throw new CliError(`未知参数：${arg}`);
    if (value === undefined) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new CliError(`${key} 缺少参数值`);
      i += 1;
    }
    opts[valueKeys[key]] = value;
  }
  return opts;
}

function findEdge() {
  const candidates = [
    process.env.EDGE_BIN,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : null,
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 msedge.exe：请用环境变量 EDGE_BIN 指定完整路径');
}

// ---------------------------------------------------------------- 数据模型

function metaOf(doc, file) {
  const win = doc.window && Number.isFinite(doc.window.w) && Number.isFinite(doc.window.h)
    ? { w: doc.window.w, h: doc.window.h } : null;
  return { file: path.basename(file), version: doc.version ?? null, capturedAt: doc.capturedAt ?? null, window: win };
}

/** 从 before / after 计算主图全部数值（唯一的数据来源）。 */
function buildBenchModel(beforeDoc, afterDoc) {
  const latency = [];
  for (const row of LATENCY_ROWS) {
    const b = getPath(beforeDoc, row.id);
    const a = getPath(afterDoc, row.id);
    if (typeof b !== 'number' || !Number.isFinite(b) || typeof a !== 'number' || !Number.isFinite(a)) {
      throw new Error(`基准 JSON 缺少数值字段 ${row.id}（before=${JSON.stringify(b)}, after=${JSON.stringify(a)}）`);
    }
    const deltaPct = b > 0 ? round(((b - a) / b) * 100, 2) : null;
    const speedup = a > 0 ? round(b / a, 3) : null;
    latency.push({ ...row, unit: 'ms', before: b, after: a, deltaPct, speedup });
  }
  const correctness = [];
  for (const check of BOOL_CHECKS) {
    const b = getPath(beforeDoc, check.id);
    const a = getPath(afterDoc, check.id);
    if (typeof b !== 'boolean' || typeof a !== 'boolean') {
      throw new Error(`基准 JSON 缺少布尔字段 ${check.id}（before=${JSON.stringify(b)}, after=${JSON.stringify(a)}）`);
    }
    correctness.push({ id: check.id, label: check.label, kind: 'boolean', before: b, after: a, deltaPct: null, unchanged: b === a });
  }
  const cacheHits = [];
  for (const check of COUNT_CHECKS) {
    const b = getPath(beforeDoc, check.id);
    const a = getPath(afterDoc, check.id);
    if (typeof b !== 'number' || !Number.isFinite(b) || typeof a !== 'number' || !Number.isFinite(a)) {
      throw new Error(`基准 JSON 缺少数值字段 ${check.id}（before=${JSON.stringify(b)}, after=${JSON.stringify(a)}）`);
    }
    cacheHits.push({ id: check.id, label: check.label, kind: 'count', before: b, after: a, deltaPct: null, unchanged: b === a });
  }
  const checks = [...correctness, ...cacheHits];
  const unchangedChecks = checks.filter((c) => c.unchanged).length;
  return { latency, correctness, cacheHits, checks, unchangedChecks };
}

function classifyLatency(latency) {
  let improved = 0; let same = 0; let regressed = 0;
  let best = null; let worst = null;
  for (const row of latency) {
    const r = row.deltaPct == null ? null : round(row.deltaPct, 1);
    if (r == null || r === 0) same += 1;
    else if (r > 0) improved += 1;
    else regressed += 1;
    if (r != null && (best == null || r > best.deltaPct)) best = { id: row.id, label: row.label, deltaPct: r };
    if (r != null && (worst == null || r < worst.deltaPct)) worst = { id: row.id, label: row.label, deltaPct: r };
  }
  let kpi;
  if (best && best.deltaPct > 0) {
    kpi = { caption: '最大单项降幅', ...pctDisplay(best.deltaPct), id: best.id };
  } else if (worst && worst.deltaPct < 0) {
    kpi = { caption: '最大单项增幅', ...pctDisplay(worst.deltaPct), id: worst.id };
  } else {
    kpi = { caption: '最大单项降幅', ...pctDisplay(0), id: null };
  }
  return { improved, same, regressed, best, worst, kpi, count: latency.length };
}

/** 同版本重复基线的逐项差异（体现抖动）。 */
function computeJitter(baseDoc, repeatDoc, repeatFile) {
  const metrics = [];
  for (const row of LATENCY_ROWS) {
    const b = getPath(baseDoc, row.id);
    const rp = getPath(repeatDoc, row.id);
    if (typeof b !== 'number' || !Number.isFinite(b) || b <= 0 || typeof rp !== 'number' || !Number.isFinite(rp)) continue;
    metrics.push({ id: row.id, label: row.label, base: b, repeat: rp, diffPct: round(((rp - b) / b) * 100, 2) });
  }
  if (metrics.length === 0) return null;
  const abs = metrics.map((m) => Math.abs(m.diffPct)).sort((x, y) => x - y);
  const mid = Math.floor(abs.length / 2);
  const median = abs.length % 2 === 1 ? abs[mid] : (abs[mid - 1] + abs[mid]) / 2;
  return {
    file: path.basename(repeatFile),
    metrics,
    medianAbsDiffPct: round(median, 2),
    maxAbsDiffPct: round(abs[abs.length - 1], 2),
  };
}

/**
 * 读取 extra：显式 --extra > after.extra > 默认 %TEMP%\yp-bench\after-extra.json。
 * 无数据返回 null；结构不规范但无场景返回 null；--extra 显式给了却不存在则报错。
 */
function loadExtra(explicitPath, afterDoc, afterFile, log) {
  let doc = null;
  let sourceLabel = '';
  if (explicitPath) {
    const file = path.resolve(process.cwd(), explicitPath);
    if (!existsSync(file)) throw new Error(`--extra 指定的文件不存在：${file}`);
    doc = readJsonObject(file, 'extra');
    sourceLabel = path.basename(file);
  } else if (afterDoc.extra && typeof afterDoc.extra === 'object' && Array.isArray(afterDoc.extra.scenarios) && afterDoc.extra.scenarios.length > 0) {
    doc = { version: afterDoc.version, capturedAt: afterDoc.capturedAt, extra: afterDoc.extra };
    sourceLabel = `${path.basename(afterFile)} · after.extra`;
  } else if (existsSync(DEFAULT_EXTRA)) {
    doc = readJsonObject(DEFAULT_EXTRA, 'extra');
    sourceLabel = `%TEMP%/yp-bench/${path.basename(DEFAULT_EXTRA)}`;
  } else {
    return null;
  }

  const extra = doc.extra && typeof doc.extra === 'object' ? doc.extra : doc;
  const raw = Array.isArray(extra.scenarios) ? extra.scenarios : [];
  const scenarios = [];
  raw.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      log(`警告：extra 第 ${index + 1} 项不是对象，已忽略`);
      return;
    }
    const b = toFiniteNumber(item.before);
    const a = toFiniteNumber(item.after);
    if (b == null || a == null) {
      log(`警告：extra 场景 ${item.id ?? `#${index + 1}`} 的 before/after 不是数值，已忽略`);
      return;
    }
    const unit = item.unit == null || String(item.unit).trim() === '' ? 'ms' : String(item.unit).trim();
    const id = String(item.id ?? `scenario-${index + 1}`);
    const label = String(item.label ?? id);
    const note = item.note == null ? '' : String(item.note);
    const deltaPct = b > 0 ? round(((b - a) / b) * 100, 2) : null;
    const multiple = a > 0 ? round(b / a, 3) : null;
    scenarios.push({ id, label, unit, before: b, after: a, note, deltaPct, multiple });
  });
  const rawNotes = Array.isArray(extra.notes) ? extra.notes : (extra.notes != null ? [extra.notes] : []);
  const notes = rawNotes.map((n) => String(n)).filter((s) => s.trim() !== '');
  if (scenarios.length === 0) {
    log(`extra 数据（${sourceLabel}）没有可用的 scenarios，跳过 compare-extra`);
    return null;
  }
  return {
    source: sourceLabel,
    version: doc.version ?? afterDoc.version ?? null,
    capturedAt: doc.capturedAt ?? null,
    scenarios,
    notes,
  };
}

// ---------------------------------------------------------------- 公共 CSS / 页面骨架

const BASE_CSS = `
:root{
  --bg:#050607; --panel:#080A0D; --panel-2:#0B0E12;
  --line:rgba(198,214,232,.14); --line-soft:rgba(198,214,232,.07);
  --ink:#E8EEF6; --ink-2:rgba(224,233,243,.76); --ink-3:rgba(206,219,233,.52);
  --accent:#A6C9E8; --mint:#8FE3C6; --coral:#E89A8F; --amber:#E8C48F;
  --before-a:#D98672; --before-b:#F2B29E;
  --after-a:#3FB89A; --after-b:#98ECD4;
  --sans:"Segoe UI","Microsoft YaHei UI","Microsoft YaHei","PingFang SC",system-ui,sans-serif;
  --mono:"Cascadia Mono","Consolas","Courier New",monospace;
  --serif:"Songti SC","SimSun","Noto Serif SC","Source Han Serif SC",Georgia,serif;
}
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:var(--bg);}
body{font-family:var(--sans);color:var(--ink);-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision;}
.page{position:relative;width:1600px;display:flex;flex-direction:column;overflow:hidden;padding:30px 52px 20px;background:var(--bg);}
.page::before{content:"";position:absolute;inset:0;background-image:linear-gradient(to right,var(--line-soft) 1px,transparent 1px),linear-gradient(to bottom,var(--line-soft) 1px,transparent 1px);background-size:80px 80px;opacity:.42;pointer-events:none;}
.page::after{content:"";position:absolute;left:0;right:0;top:0;height:440px;background:radial-gradient(120% 100% at 78% 0%,rgba(166,201,232,.10),transparent 68%);pointer-events:none;}
.page>*{position:relative;z-index:1}
.head{display:flex;align-items:flex-end;justify-content:space-between;gap:36px;}
.kicker{font-family:var(--mono);font-size:17px;line-height:1.3;letter-spacing:.16em;color:var(--accent);margin-bottom:9px;white-space:nowrap;}
.kicker .dim{color:var(--ink-3);margin:0 6px;}
h1{font-family:var(--serif);font-weight:400;font-size:52px;line-height:1.14;letter-spacing:.005em;color:var(--ink);white-space:nowrap;}
h1 .arrow{font-family:var(--sans);font-weight:300;color:var(--ink-3);font-size:42px;padding:0 6px;}
h1 .to-after{color:var(--accent);}
.sub{margin-top:8px;font-size:19px;line-height:1.4;color:var(--ink-2);white-space:nowrap;}
.sub .sep{color:var(--ink-3);margin:0 10px;}
.head-kpi{flex:none;text-align:right;padding:10px 20px 11px;border:1px solid var(--line);border-radius:12px;background:linear-gradient(180deg,rgba(198,214,232,.05),rgba(198,214,232,.015));}
.k-label{font-size:16px;line-height:1.3;color:var(--ink-2);letter-spacing:.05em;}
.k-value{font-family:var(--mono);font-size:44px;font-weight:700;line-height:1.12;margin-top:2px;font-variant-numeric:tabular-nums;white-space:nowrap;}
.k-value .k-unit{font-family:var(--sans);font-size:20px;font-weight:500;color:var(--ink-2);margin-left:4px;}
.k-sub{font-size:16px;line-height:1.35;color:var(--ink-3);margin-top:3px;white-space:nowrap;}
.head-kpi.good .k-value{color:var(--mint);}
.head-kpi.bad .k-value{color:var(--coral);}
.head-kpi.zero .k-value{color:var(--ink-2);}
.head-kpi.accent .k-value{color:var(--accent);}
.legend{display:flex;align-items:center;gap:28px;margin-top:11px;height:28px;font-size:17px;color:var(--ink-2);white-space:nowrap;}
.lg{display:flex;align-items:center;gap:10px;}
.lg .ver{font-family:var(--mono);font-size:16px;color:var(--ink-3);}
.sw{display:inline-block;width:28px;height:12px;border-radius:4px;}
.sw.before{background:linear-gradient(90deg,var(--before-a),var(--before-b));}
.sw.after{background:linear-gradient(90deg,var(--after-a),var(--after-b));}
.legend .note{margin-left:auto;color:var(--ink-3);font-size:16px;letter-spacing:.01em;}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:16px;}
.chart{margin-top:11px;padding:8px 24px 5px;}
.axis-row,.row{display:grid;grid-template-columns:352px minmax(0,1fr) 128px;column-gap:20px;align-items:center;}
.axis-row{padding:2px 0 8px;border-bottom:1px solid var(--line);}
.axis-label{font-size:17px;color:var(--ink-2);font-weight:600;white-space:nowrap;}
.axis-label span{font-weight:400;font-size:16px;color:var(--ink-3);margin-left:8px;}
.axis-track{position:relative;margin-left:46px;width:${BAR_MAX}px;height:22px;}
.tick{position:absolute;top:0;font-family:var(--mono);font-size:16px;line-height:22px;color:var(--ink-3);white-space:nowrap;transform:translateX(-50%);}
.axis-row .col-delta{text-align:right;font-size:16px;line-height:22px;color:var(--ink-3);letter-spacing:.08em;padding-right:12px;}
.row{padding:5px 0;border-bottom:1px solid var(--line-soft);}
.row:last-child{border-bottom:none;}
.row-label{min-width:0;}
.row-title{font-size:21px;font-weight:600;line-height:1.3;color:var(--ink);white-space:nowrap;}
.row-sub{font-size:16px;line-height:1.35;color:var(--ink-3);margin-top:2px;white-space:nowrap;}
.row-bars{position:relative;}
.gl{position:absolute;left:46px;top:-2px;bottom:-2px;width:${BAR_MAX}px;pointer-events:none;}
.gl i{position:absolute;top:0;bottom:0;width:1px;background:rgba(198,214,232,.06);}
.bar-line{position:relative;display:flex;align-items:center;height:26px;}
.bar-line+.bar-line{margin-top:6px;}
.flag{flex:0 0 34px;height:24px;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:600;line-height:1;margin-right:12px;}
.flag.before{color:#F5B9A6;background:rgba(232,154,143,.10);border:1px solid rgba(232,154,143,.32);}
.flag.after{color:var(--mint);background:rgba(143,227,198,.09);border:1px solid rgba(143,227,198,.28);}
.bar{flex:none;height:22px;border-radius:999px;}
.bar.before{background:linear-gradient(90deg,var(--before-a),var(--before-b));}
.bar.after{background:linear-gradient(90deg,var(--after-a),var(--after-b));box-shadow:0 0 14px rgba(143,227,198,.14);}
.bar-val{margin-left:12px;font-size:21px;font-weight:600;line-height:1;color:var(--ink);white-space:nowrap;font-variant-numeric:tabular-nums;letter-spacing:.01em;}
.bar-val .unit{font-size:17px;font-weight:500;color:var(--ink-2);margin-left:2px;letter-spacing:0;}
.delta{text-align:right;padding:5px 10px 5px 8px;border:1px solid transparent;border-radius:10px;}
.delta-cap{font-size:16px;line-height:1.25;color:var(--ink-3);letter-spacing:.05em;margin-bottom:1px;}
.delta-val{font-family:var(--mono);font-size:26px;font-weight:700;line-height:1.15;white-space:nowrap;font-variant-numeric:tabular-nums;}
.delta.good{background:rgba(143,227,198,.07);border-color:rgba(143,227,198,.22);}
.delta.good .delta-val{color:var(--mint);}
.delta.bad{background:rgba(232,154,143,.08);border-color:rgba(232,154,143,.28);}
.delta.bad .delta-val{color:var(--coral);}
.delta.zero{background:rgba(198,214,232,.035);border-color:var(--line-soft);}
.delta.zero .delta-val{color:var(--ink-2);}
.delta.info{background:rgba(166,201,232,.06);border-color:rgba(166,201,232,.22);}
.delta.info .delta-val{color:var(--accent);}
.delta.na .delta-val{color:var(--ink-3);}
.foot{display:flex;align-items:baseline;justify-content:space-between;gap:28px;margin-top:auto;padding-top:11px;font-size:16px;line-height:1.4;color:var(--ink-3);white-space:nowrap;}
.foot b{color:var(--ink-2);font-weight:500;}
`;

const MAIN_CSS = `
.page.bench{min-height:${BENCH_MIN_H}px;}
.bench .head-kpi{min-width:276px;}
.acc{margin-top:11px;display:grid;grid-template-columns:236px minmax(0,1fr);gap:18px;align-items:center;padding:10px 22px 11px;}
.acc-head{min-width:0;}
.acc-title{font-size:25px;font-weight:600;line-height:1.25;color:var(--ink);white-space:nowrap;}
.acc-sub{font-size:16px;line-height:1.4;color:var(--ink-3);margin-top:3px;white-space:nowrap;}
.acc-items{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;}
.tile{min-width:0;padding:7px 12px 8px;border:1px solid var(--line-soft);border-radius:10px;background:rgba(198,214,232,.032);}
.tile-id{font-family:Consolas,"Courier New",monospace;font-size:16px;line-height:1.35;color:var(--ink-2);white-space:nowrap;letter-spacing:-.01em;}
.tile-vals{display:flex;align-items:center;gap:7px;margin-top:3px;font-size:20px;font-weight:600;line-height:1.25;white-space:nowrap;font-variant-numeric:tabular-nums;}
.tile-vals .arrow{color:var(--ink-3);font-size:18px;font-weight:400;}
.pill{display:inline-flex;align-items:center;height:27px;padding:0 8px;border-radius:6px;font-size:18px;font-weight:600;line-height:1;border:1px solid transparent;}
.pill.pass{color:var(--mint);background:rgba(143,227,198,.09);border-color:rgba(143,227,198,.26);}
.pill.fail{color:var(--coral);background:rgba(232,154,143,.09);border-color:rgba(232,154,143,.3);}
.pill.num{color:var(--accent);background:rgba(166,201,232,.07);border-color:rgba(166,201,232,.2);font-family:var(--mono);font-size:19px;padding:0 9px;}
`;

/** 页内布局量测脚本（在 DOM 末尾同步执行；量测结果挂在 window.__layoutReport，供 CDP 读取）。 */
const PROBE_SCRIPT = `
(() => {
  try {
    const q = (sel) => Array.from(document.querySelectorAll(sel));
    const page = document.querySelector('.page');
    const rect = page.getBoundingClientRect();
    const px = (v) => Math.round(v * 100) / 100;
    const name = (el) => {
      let s = el.tagName.toLowerCase();
      if (el.id) s += '#' + el.id;
      if (el.classList && el.classList.length) s += '.' + Array.from(el.classList).join('.');
      return s;
    };
    const all = Array.from(page.querySelectorAll('*'));
    const directText = (el) => Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
    let minFont = Infinity;
    let minFontText = '';
    let minFontEl = '';
    for (const el of all) {
      if (!directText(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const fs = parseFloat(cs.fontSize);
      if (fs < minFont) {
        minFont = fs;
        minFontEl = name(el);
        minFontText = el.textContent.trim().slice(0, 32);
      }
    }
    const containers = q('.page, .head, h1, .sub, .kicker, .head-kpi, .legend, .panel, .axis-row, .row, .row-label, .row-bars, .bar-line, .bar-val, .delta, .acc, .acc-head, .acc-items, .tile, .tile-id, .tile-vals, .notes, .notes li, .foot');
    const overflow = [];
    for (const el of containers) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none') continue;
      // 横向溢出才算溢出：字形 box 比 line-height 高 1~3px 属正常排版，不算截断；
      // 页面纵向截断由下面的 outOfPage（最终高度 = 量测自然高度）保证。
      if (el.scrollWidth > el.clientWidth + 1) {
        overflow.push({
          el: name(el), text: el.textContent.trim().slice(0, 28),
          sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight,
        });
      }
    }
    const leaves = all.filter((el) => {
      if (el.children.length) return false;
      if (!directText(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const overlaps = [];
    for (let i = 0; i < leaves.length; i += 1) {
      const a = leaves[i].getBoundingClientRect();
      for (let j = i + 1; j < leaves.length; j += 1) {
        const b = leaves[j].getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 1.5 && h > 1.5 && w * h > 6) {
          overlaps.push({
            a: name(leaves[i]), b: name(leaves[j]),
            textA: leaves[i].textContent.trim().slice(0, 24), textB: leaves[j].textContent.trim().slice(0, 24),
            w: px(w), h: px(h),
          });
        }
      }
    }
    const outOfPage = [];
    for (const el of all) {
      if (!directText(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      if (r.left < -0.5 || r.right > rect.right + 0.5 || r.top < -0.5 || r.bottom > rect.bottom + 0.5) {
        outOfPage.push({
          el: name(el), text: el.textContent.trim().slice(0, 24),
          l: px(r.left), r: px(r.right), t: px(r.top), b: px(r.bottom),
        });
      }
    }
    window.${PROBE_WIDTH_KEY} = {
      pageW: px(rect.width), pageH: px(rect.height),
      minFontPx: minFont === Infinity ? null : minFont, minFontEl, minFontText,
      overflow: overflow.slice(0, 12), overlaps: overlaps.slice(0, 12), outOfPage: outOfPage.slice(0, 12),
      rowCount: q('.row').length, leafCount: leaves.length,
      viewport: [innerWidth, innerHeight],
    };
  } catch (e) {
    window.${PROBE_WIDTH_KEY} = { error: String((e && e.stack) || e) };
  }
})();
`;

function layoutIssues(report, label) {
  if (!report) return [`${label}：未取得布局量测结果`];
  if (report.error) return [`${label}：量测脚本异常 ${report.error}`];
  const issues = [];
  if (report.pageW !== CANVAS_W) issues.push(`页面宽度 ${report.pageW} ≠ ${CANVAS_W}`);
  if (report.minFontPx == null || report.minFontPx < MIN_FONT_PX) {
    issues.push(`最小字号 ${report.minFontPx}px < ${MIN_FONT_PX}px（${report.minFontEl}: ${report.minFontText}）`);
  }
  for (const o of report.overflow || []) {
    issues.push(`容器溢出 ${o.el}（scroll ${o.sw}×${o.sh} vs client ${o.cw}×${o.ch}）"${o.text}"`);
  }
  for (const o of report.overlaps || []) {
    issues.push(`文字重叠 ${o.a} ↔ ${o.b}（${o.w}×${o.h}px）"${o.textA}" / "${o.textB}"`);
  }
  for (const o of report.outOfPage || []) issues.push(`文字出界 ${o.el} "${o.text}"`);
  return issues;
}

// ---------------------------------------------------------------- 主对比图 HTML

function renderLatencyRows(model, axis) {
  return model.latency.map((row) => {
    const p = pctDisplay(row.deltaPct);
    const wb = row.before > 0 ? Math.max(3, round((row.before / axis.max) * BAR_MAX, 1)) : 0;
    const wa = row.after > 0 ? Math.max(3, round((row.after / axis.max) * BAR_MAX, 1)) : 0;
    return `
    <div class="row">
      <div class="row-label">
        <div class="row-title">${esc(row.label)}</div>
        <div class="row-sub">${esc(row.sub)}</div>
      </div>
      <div class="row-bars">
        <div class="gl" aria-hidden="true">${axis.ticks.map((t) => `<i style="left:${round((t / axis.max) * BAR_MAX, 1)}px"></i>`).join('')}</div>
        <div class="bar-line">
          <span class="flag before">前</span>
          <span class="bar before" style="width:${wb}px"></span>
          <span class="bar-val"><span class="num">${esc(fmtVal(row.before))}</span><span class="unit"> ms</span></span>
        </div>
        <div class="bar-line">
          <span class="flag after">后</span>
          <span class="bar after" style="width:${wa}px"></span>
          <span class="bar-val"><span class="num">${esc(fmtVal(row.after))}</span><span class="unit"> ms</span></span>
        </div>
      </div>
      <div class="delta ${p.tone}">
        <div class="delta-cap">${esc(p.caption)}</div>
        <div class="delta-val">${esc(p.text)}</div>
      </div>
    </div>`;
  }).join('\n');
}

/**
 * @param {object} ctx {model, beforeDoc, afterDoc, beforeFile, afterFile, jitter, height|null}
 */
function buildBenchHtml(ctx) {
  const { model, beforeDoc, afterDoc, beforeFile, afterFile, jitter, height } = ctx;
  const beforeVer = versionLabel(beforeDoc.version, '改进前');
  const afterVer = versionLabel(afterDoc.version, '改进后');
  const stats = classifyLatency(model.latency);
  const axis = (() => {
    const maxValue = Math.max(...model.latency.flatMap((r) => [r.before, r.after]), 1);
    const rawStep = maxValue / 5;
    const mag = 10 ** Math.floor(Math.log10(rawStep));
    const norm = rawStep / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
    const max = Math.ceil(maxValue / step) * step;
    const ticks = [];
    for (let t = 0; t <= max + step / 1000; t += step) ticks.push(round(t, 5));
    return { max, step, ticks };
  })();

  const totalChecks = model.checks.length;
  const accSub = model.unchangedChecks === totalChecks
    ? `${model.unchangedChecks} / ${totalChecks} 项与基线一致`
    : `${model.unchangedChecks} / ${totalChecks} 项与基线一致 · ${totalChecks - model.unchangedChecks} 项有变化`;

  const boolTiles = model.correctness.map((c) => `
    <div class="tile">
      <div class="tile-id">${esc(c.label)}</div>
      <div class="tile-vals">${boolPill(c.before)}<span class="arrow">→</span>${boolPill(c.after)}</div>
    </div>`).join('');
  const countTiles = model.cacheHits.map((c) => `
    <div class="tile">
      <div class="tile-id">${esc(c.label)}</div>
      <div class="tile-vals"><span class="pill num">${esc(fmtVal(c.before))}</span><span class="arrow">→</span><span class="pill num">${esc(fmtVal(c.after))}</span></div>
    </div>`).join('');

  const win = beforeDoc.window && Number.isFinite(beforeDoc.window.w) && Number.isFinite(beforeDoc.window.h)
    ? `${beforeDoc.window.w}×${beforeDoc.window.h}` : null;
  const capB = fmtCaptured(beforeDoc.capturedAt);
  const capA = fmtCaptured(afterDoc.capturedAt);
  const leftParts = [`数据 <b>${esc(path.basename(beforeFile))}</b> → <b>${esc(path.basename(afterFile))}</b>`];
  if (win) leftParts.push(`窗口 ${win}`);
  if (capB && capA) leftParts.push(`${capB} → ${capA} UTC+8`);
  else if (capB) leftParts.push(`${capB} UTC+8`);
  const leftFoot = leftParts.join(' · ');
  const rightFoot = jitter
    ? `基线复测抖动（${esc(jitter.file)}）中位 ${jitter.medianAbsDiffPct}% · 最大 ${jitter.maxAbsDiffPct}%`
    : 'scripts/bench-compare.mjs 依据基准 JSON 自动计算';
  const kpiTone = stats.kpi.tone;

  const ticksHtml = axis.ticks.map((t, index) => {
    const left = round((t / axis.max) * BAR_MAX, 1);
    const last = index === axis.ticks.length - 1;
    return `<span class="tick" style="left:${left}px">${esc(fmtVal(t))}${last ? ' ms' : ''}</span>`;
  }).join('');

  const heightCss = height ? `.page.bench{height:${height}px;}` : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=1600, initial-scale=1">
<title>御屏速度对比 · ${esc(beforeVer)} → ${esc(afterVer)}</title>
<style>${BASE_CSS}${MAIN_CSS}${heightCss}</style>
</head>
<body>
<div class="page bench">
  <header class="head">
    <div>
      <div class="kicker">御屏 · DSH-NATIVE-UIA <span class="dim">/</span> 性能基准对比</div>
      <h1>御屏速度对比 <span class="dot">·</span> ${esc(beforeVer)} <span class="arrow">→</span> <span class="to-after">${esc(afterVer)}</span></h1>
      <div class="sub">同机同窗真实基准<span class="sep">·</span>真实 VisionDaemon + 工具链实测<span class="sep">·</span>延迟单位 ms，越低越好</div>
    </div>
    <div class="head-kpi ${kpiTone}">
      <div class="k-label">${esc(stats.kpi.caption)}</div>
      <div class="k-value">${esc(stats.kpi.text)}</div>
      <div class="k-sub">${stats.improved} 项下降 · ${stats.same} 项持平 · ${stats.regressed} 项退化</div>
    </div>
  </header>

  <div class="legend">
    <div class="lg"><i class="sw before"></i>改进前 <span class="ver">${esc(beforeVer)}</span></div>
    <div class="lg"><i class="sw after"></i>改进后 <span class="ver">${esc(afterVer)}</span></div>
    <div class="note">降幅 = (前 − 后) ÷ 前 × 100% · 条形共用线性刻度 0–${esc(fmtVal(axis.max))} ms</div>
  </div>

  <section class="panel chart">
    <div class="axis-row">
      <div class="axis-label">延迟指标<span>ms · 越低越好</span></div>
      <div class="axis-track">${ticksHtml}</div>
      <div class="col-delta">降幅</div>
    </div>
${renderLatencyRows(model, axis)}
  </section>

  <section class="panel acc">
    <div class="acc-head">
      <div class="acc-title">正确性保持</div>
      <div class="acc-sub">${esc(accSub)}</div>
    </div>
    <div class="acc-items">
${boolTiles}${countTiles}
    </div>
  </section>

  <footer class="foot">
    <div>${leftFoot}</div>
    <div>${rightFoot}</div>
  </footer>
</div>
<script>${PROBE_SCRIPT}</script>
</body>
</html>
`;
}

function boolPill(value) {
  return value
    ? '<span class="pill pass">✓ true</span>'
    : '<span class="pill fail">✗ false</span>';
}

// ---------------------------------------------------------------- 扩展场景图 HTML

const EXTRA_CSS = `
.extra-page .head-kpi{min-width:252px;}
.extra-page .row{grid-template-columns:400px minmax(0,1fr) 128px;}
.extra-page .axis-row{grid-template-columns:400px minmax(0,1fr) 128px;}
.extra-page .axis-track{width:${EXTRA_BAR_MAX}px;}
.extra-page .gl{width:${EXTRA_BAR_MAX}px;}
.extra-page .row-title{white-space:normal;overflow-wrap:anywhere;}
.extra-page .row-sub{white-space:normal;overflow-wrap:anywhere;}
.extra-page .row{padding:10px 0;}
.extra-page .bar-line{height:28px;}
.notes{margin-top:11px;display:flex;align-items:flex-start;gap:20px;padding:10px 22px 11px;}
.notes-k{flex:none;font-size:17px;font-weight:600;color:var(--accent);letter-spacing:.08em;line-height:1.6;white-space:nowrap;}
.notes ul{list-style:none;flex:1;min-width:0;}
.notes li{position:relative;padding-left:16px;font-size:17px;line-height:1.6;color:var(--ink-2);white-space:normal;overflow-wrap:anywhere;}
.notes li::before{content:"";position:absolute;left:2px;top:12px;width:5px;height:5px;border-radius:50%;background:var(--ink-3);}
`;

function extraBadge(s) {
  if (s.unit === 'ms') return pctDisplay(s.deltaPct);
  const multiple = s.after > 0 ? s.before / s.after : null;
  return {
    text: fmtMultiple(multiple),
    caption: '前 ÷ 后',
    tone: multiple == null ? 'na' : 'info',
    rounded: null,
  };
}

function renderExtraRows(extra) {
  const unitMax = new Map();
  for (const s of extra.scenarios) {
    unitMax.set(s.unit, Math.max(unitMax.get(s.unit) ?? 0, s.before, s.after));
  }
  return extra.scenarios.map((s) => {
    const badge = extraBadge(s);
    const max = unitMax.get(s.unit) || 1;
    const wb = s.before > 0 ? Math.max(3, round((s.before / max) * EXTRA_BAR_MAX, 1)) : 0;
    const wa = s.after > 0 ? Math.max(3, round((s.after / max) * EXTRA_BAR_MAX, 1)) : 0;
    return `
    <div class="row">
      <div class="row-label">
        <div class="row-title">${esc(s.label)}</div>
        ${s.note ? `<div class="row-sub">${esc(s.note)}</div>` : ''}
      </div>
      <div class="row-bars">
        <div class="bar-line">
          <span class="flag before">前</span>
          <span class="bar before" style="width:${wb}px"></span>
          <span class="bar-val"><span class="num">${esc(fmtVal(s.before))}</span><span class="unit"> ${esc(s.unit)}</span></span>
        </div>
        <div class="bar-line">
          <span class="flag after">后</span>
          <span class="bar after" style="width:${wa}px"></span>
          <span class="bar-val"><span class="num">${esc(fmtVal(s.after))}</span><span class="unit"> ${esc(s.unit)}</span></span>
        </div>
      </div>
      <div class="delta ${badge.tone}">
        <div class="delta-cap">${esc(badge.caption)}</div>
        <div class="delta-val">${esc(badge.text)}</div>
      </div>
    </div>`;
  }).join('\n');
}

/**
 * @param {object} ctx {extra, beforeDoc, afterDoc, beforeFile, height|null}
 */
function buildExtraHtml(ctx) {
  const { extra, beforeDoc, afterDoc, beforeFile, height } = ctx;
  const beforeVer = versionLabel(beforeDoc.version, '改进前');
  const afterVer = versionLabel(extra.version ?? afterDoc.version, '改进后');
  const nMs = extra.scenarios.filter((s) => s.unit === 'ms').length;
  const nOther = extra.scenarios.length - nMs;
  const notesHtml = extra.notes.length
    ? `
  <section class="panel notes">
    <div class="notes-k">说明</div>
    <ul>${extra.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
  </section>`
    : '';
  const cap = fmtCaptured(extra.capturedAt || afterDoc.capturedAt);
  const footLeft = `数据 <b>${esc(extra.source)}</b>${cap ? ` · ${cap} UTC+8` : ''}`;
  const heightCss = height ? `.page{height:${height}px;}` : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=1600, initial-scale=1">
<title>御屏扩展场景对比 · ${esc(beforeVer)} → ${esc(afterVer)}</title>
<style>${BASE_CSS}${EXTRA_CSS}${heightCss}</style>
</head>
<body>
<div class="page extra-page">
  <header class="head">
    <div>
      <div class="kicker">御屏 · DSH-NATIVE-UIA <span class="dim">/</span> 扩展场景对比</div>
      <h1>御屏扩展场景对比 <span class="dot">·</span> ${esc(beforeVer)} <span class="arrow">→</span> <span class="to-after">${esc(afterVer)}</span></h1>
      <div class="sub">同机同窗真实基准<span class="sep">·</span>额外场景前后对比<span class="sep">·</span>ms 标降幅，非 ms 按原单位显示并标 ×N 倍数</div>
    </div>
    <div class="head-kpi accent">
      <div class="k-label">额外场景</div>
      <div class="k-value">${extra.scenarios.length}<span class="k-unit">个</span></div>
      <div class="k-sub">ms ${nMs} 项 · 其他单位 ${nOther} 项</div>
    </div>
  </header>

  <div class="legend">
    <div class="lg"><i class="sw before"></i>改进前 <span class="ver">${esc(beforeVer)}</span></div>
    <div class="lg"><i class="sw after"></i>改进后 <span class="ver">${esc(afterVer)}</span></div>
    <div class="note">ms：降幅 = (前 − 后) ÷ 前 × 100% · 非 ms：×N = 前 ÷ 后 · 同一单位共用线性刻度</div>
  </div>

  <section class="panel chart">
    <div class="axis-row">
      <div class="axis-label">额外场景<span>按 JSON 原单位显示</span></div>
      <div class="axis-track"></div>
      <div class="col-delta">变化</div>
    </div>
${renderExtraRows(extra)}
  </section>
${notesHtml}

  <footer class="foot">
    <div>${footLeft}</div>
    <div>scripts/bench-compare.mjs 依据 JSON 自动计算</div>
  </footer>
</div>
<script>${PROBE_SCRIPT}</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------- Edge：截图 + 量测

function readPngSize(file) {
  const buf = readFileSync(file);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(signature)) throw new Error(`不是合法 PNG：${file}`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

/**
 * 调用 msedge --screenshot 生成 PNG。
 * 注意：Windows 上 msedge.exe 的引导进程会先退出（spawnSync 很快返回），真正的浏览器进程稍后才把 PNG 写完，
 * 所以这里先检查 spawnSync 的 timeout / 退出码，再轮询等待文件落盘并校验尺寸。
 */
async function screenshotWithEdge(edge, htmlAbs, pngAbs, width, height, log) {
  mkdirSync(path.dirname(pngAbs), { recursive: true });
  const url = pathToFileURL(htmlAbs).href; // 中文 / 空格路径 → 合法 file:// URL（percent-encoded）
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--disable-sync', '--mute-audio',
    `--user-data-dir=${PROFILE_DIR}`,
    `--window-size=${width},${height}`,
    `--screenshot=${pngAbs}`,
    url,
  ];
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    rmSync(pngAbs, { force: true });
    const started = Date.now();
    const res = spawnSync(edge, args, { encoding: 'utf8', timeout: EDGE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (res.error) {
      lastError = new Error(`Edge 启动/等待失败（attempt ${attempt}）：${res.error.code || ''} ${res.error.message}`);
      log(`警告：${lastError.message}`);
      await sleep(800);
      continue;
    }
    if (res.signal) {
      lastError = new Error(`Edge 被信号终止（${res.signal}，timeout=${EDGE_TIMEOUT_MS}ms）`);
      log(`警告：${lastError.message}`);
      await sleep(800);
      continue;
    }
    if (res.status !== 0) {
      lastError = new Error(`Edge 退出码 ${res.status}：${(res.stderr || res.stdout || '').trim().slice(-400)}`);
      log(`警告：${lastError.message}`);
      await sleep(800);
      continue;
    }
    // 等待 PNG 落盘 + 文件大小稳定（说明已写完）
    let lastSize = -1;
    let stable = 0;
    while (Date.now() - started < SCREENSHOT_WAIT_MS) {
      if (existsSync(pngAbs)) {
        const st = statSync(pngAbs);
        if (st.size > 0 && st.size === lastSize) {
          stable += 1;
          if (stable >= 2) break;
        } else {
          stable = 0;
        }
        lastSize = st.size;
      }
      await sleep(100);
    }
    if (!existsSync(pngAbs)) {
      lastError = new Error(`Edge 退出码 0 但 ${SCREENSHOT_WAIT_MS}ms 内未生成截图：${pngAbs}`);
      log(`警告：${lastError.message}`);
      await sleep(500);
      continue;
    }
    let size;
    try {
      size = readPngSize(pngAbs);
    } catch (error) {
      lastError = error;
      await sleep(300);
      continue;
    }
    if (size.width !== width || size.height !== height) {
      lastError = new Error(`PNG 尺寸 ${size.width}×${size.height} ≠ 期望 ${width}×${height}`);
      await sleep(300);
      continue;
    }
    await sleep(300); // 让 Edge 释放 profile 目录，下一次调用可复用
    return { ...size, ms: Date.now() - started };
  }
  throw lastError || new Error('Edge 截图失败');
}

/** 通过 Edge DevTools 协议量测页面（自然高度、最小字号、溢出、文字重叠）。 */
async function measureHtmlWithEdge(edge, htmlAbs) {
  mkdirSync(MEASURE_PROFILE_DIR, { recursive: true });
  const portFile = path.join(MEASURE_PROFILE_DIR, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  const url = pathToFileURL(htmlAbs).href;
  const started = Date.now();
  const child = spawn(edge, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--mute-audio',
    `--user-data-dir=${MEASURE_PROFILE_DIR}`, '--remote-debugging-port=0',
    '--window-size=1900,1500', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let childExit = null;
  child.on('exit', (code) => { childExit = code; });
  let ws = null;
  let browserWsUrl = null;
  try {
    let content = null;
    for (let i = 0; i < 200; i += 1) {
      if (existsSync(portFile)) {
        try { content = readFileSync(portFile, 'utf8').trim(); } catch { content = null; }
        if (content && content.includes('\n')) break;
      }
      if (Date.now() - started > 20_000) break;
      await sleep(100);
    }
    if (!content || !content.includes('\n')) throw new Error('Edge 量测模式启动超时：未读到 DevToolsActivePort');
    const [port, browserPath] = content.split(/\r?\n/);
    browserWsUrl = `ws://127.0.0.1:${port}${browserPath}`;

    let target = null;
    for (let i = 0; i < 100; i += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (target) break;
      } catch { /* 端口就绪中 */ }
      await sleep(100);
    }
    if (!target) throw new Error('未找到 Edge 页面 target');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 8000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')); };
    });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} 超时`)); }, 20_000);
      pending.set(id, { resolve, reject, timer, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url });
    let reportJson = null;
    for (let i = 0; i < 240; i += 1) {
      const res = await send('Runtime.evaluate', {
        expression: `window.${PROBE_WIDTH_KEY} ? JSON.stringify(window.${PROBE_WIDTH_KEY}) : ""`,
        returnByValue: true,
      });
      const value = res && res.result ? res.result.value : '';
      if (value) { reportJson = value; break; }
      await sleep(60);
    }
    if (!reportJson) throw new Error('页面未产出布局量测结果（量测超时）');
    return JSON.parse(reportJson);
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    if (browserWsUrl) {
      try {
        const bws = new WebSocket(browserWsUrl);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('browser ws timeout')), 3000);
          bws.onopen = () => { clearTimeout(timer); resolve(); };
          bws.onerror = () => { clearTimeout(timer); reject(new Error('browser ws fail')); };
        });
        bws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        await sleep(300);
        try { bws.close(); } catch { /* ignore */ }
      } catch { /* 退回进程清理 */ }
    }
    if (childExit === null) { try { child.kill(); } catch { /* ignore */ } }
    await sleep(300);
  }
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { process.stdout.write(USAGE); return; }
  if (!opts.before || !opts.after) throw new CliError('必须同时提供 --before <json> 与 --after <json>（--help 查看用法）');

  const log = (message) => console.log(`[bench-compare] ${message}`);
  const beforeFile = path.resolve(process.cwd(), opts.before);
  const afterFile = path.resolve(process.cwd(), opts.after);
  const outDir = opts.outDir ? path.resolve(process.cwd(), opts.outDir) : DEFAULT_OUT_DIR;
  const summaryFile = opts.summary ? path.resolve(process.cwd(), opts.summary) : DEFAULT_SUMMARY;
  for (const [role, file] of [['--before', beforeFile], ['--after', afterFile]]) {
    if (!existsSync(file)) throw new Error(`${role} 指定的文件不存在：${file}`);
  }
  const edge = findEdge();

  const beforeDoc = readJsonObject(beforeFile, 'before');
  const afterDoc = readJsonObject(afterFile, 'after');
  log(`before: ${beforeFile}（${versionLabel(beforeDoc.version, '无版本')}）`);
  log(`after : ${afterFile}（${versionLabel(afterDoc.version, '无版本')}）`);

  const model = buildBenchModel(beforeDoc, afterDoc);
  const stats = classifyLatency(model.latency);
  log(`延迟 ${stats.count} 项：${stats.improved} 下降 / ${stats.same} 持平 / ${stats.regressed} 退化；${stats.kpi.caption} ${stats.kpi.text}`);
  log(`正确性：${model.unchangedChecks}/${model.checks.length} 项与基线一致`);

  // 可选：基线复测抖动（--jitter 显式指定，或自动探测 <before>b.json）
  let jitter = null;
  if (!opts.noJitter) {
    let jitterFile = null;
    let explicit = false;
    if (opts.jitter) { jitterFile = path.resolve(process.cwd(), opts.jitter); explicit = true; }
    else {
      const auto = beforeFile.replace(/\.json$/i, 'b.json');
      if (auto !== beforeFile && existsSync(auto)) jitterFile = auto;
    }
    if (jitterFile) {
      if (!existsSync(jitterFile)) throw new Error(`--jitter 指定的文件不存在：${jitterFile}`);
      const jitterDoc = readJsonObject(jitterFile, 'jitter');
      jitter = computeJitter(beforeDoc, jitterDoc, jitterFile);
      if (jitter) log(`基线复测抖动（${jitter.file}）：中位 ${jitter.medianAbsDiffPct}% / 最大 ${jitter.maxAbsDiffPct}%`);
      else if (explicit) log('警告：--jitter 中没有可对比的延迟字段，忽略');
    }
  }

  const extra = loadExtra(opts.extra, afterDoc, afterFile, log);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(path.dirname(summaryFile), { recursive: true });

  // ---------- 图 1：主对比图 ----------
  const benchHtmlFile = path.join(outDir, 'compare-bench.html');
  const benchPngFile = path.join(outDir, 'compare-bench.png');
  const benchCtx = { model, beforeDoc, afterDoc, beforeFile, afterFile, jitter, height: null };
  writeFileSync(benchHtmlFile, buildBenchHtml(benchCtx), 'utf8');
  const benchProbe = await measureHtmlWithEdge(edge, benchHtmlFile);
  const benchIssues = layoutIssues(benchProbe, 'compare-bench');
  if (benchIssues.length) throw new Error(`compare-bench 布局自检失败：\n  - ${benchIssues.join('\n  - ')}`);
  const benchHeight = Math.ceil(benchProbe.pageH);
  writeFileSync(benchHtmlFile, buildBenchHtml({ ...benchCtx, height: benchHeight }), 'utf8');
  const benchShot = await screenshotWithEdge(edge, benchHtmlFile, benchPngFile, CANVAS_W, benchHeight, log);
  log(`量测：最小字号 ${benchProbe.minFontPx}px，溢出 0，文字重叠 0；页面 ${benchProbe.pageW}×${benchProbe.pageH} → ${benchProbe.leafCount} 个文本叶节点`);
  log(`已生成 ${benchHtmlFile}`);
  log(`已生成 ${benchPngFile}（${benchShot.width}×${benchShot.height}，${benchShot.bytes} bytes）`);

  // ---------- 图 2：扩展场景图（有 extra 才生成） ----------
  let extraOut = null;
  if (extra) {
    const extraHtmlFile = path.join(outDir, 'compare-extra.html');
    const extraPngFile = path.join(outDir, 'compare-extra.png');
    const extraCtx = { extra, beforeDoc, afterDoc, beforeFile, height: null };
    writeFileSync(extraHtmlFile, buildExtraHtml(extraCtx), 'utf8');
    const extraProbe = await measureHtmlWithEdge(edge, extraHtmlFile);
    const extraIssues = layoutIssues(extraProbe, 'compare-extra');
    if (extraIssues.length) throw new Error(`compare-extra 布局自检失败：\n  - ${extraIssues.join('\n  - ')}`);
    const extraHeight = Math.ceil(extraProbe.pageH);
    writeFileSync(extraHtmlFile, buildExtraHtml({ ...extraCtx, height: extraHeight }), 'utf8');
    const extraShot = await screenshotWithEdge(edge, extraHtmlFile, extraPngFile, CANVAS_W, extraHeight, log);
    extraOut = {
      html: relToRoot(extraHtmlFile), png: relToRoot(extraPngFile),
      width: extraShot.width, height: extraShot.height, bytes: extraShot.bytes, minFontPx: extraProbe.minFontPx,
    };
    log(`量测：最小字号 ${extraProbe.minFontPx}px，溢出 0，文字重叠 0；页面 ${extraProbe.pageW}×${extraProbe.pageH}`);
    log(`已生成 ${extraHtmlFile}`);
    log(`已生成 ${extraPngFile}（${extraShot.width}×${extraShot.height}，${extraShot.bytes} bytes）`);
  } else {
    log(`未提供 extra 数据（未传 --extra、after 无 extra 字段且 ${DEFAULT_EXTRA} 不存在）→ 跳过 compare-extra.png`);
  }

  // ---------- 机器可读汇总 ----------
  const summary = {
    schema: 'dsh-native-uia/bench-compare-summary@1',
    generatedAt: new Date().toISOString(),
    generatedBy: 'scripts/bench-compare.mjs',
    before: metaOf(beforeDoc, beforeFile),
    after: metaOf(afterDoc, afterFile),
    formula: { deltaPct: '(before - after) / before * 100', positiveMeans: 'faster (降幅)' },
    latency: model.latency.map(({ id, label, sub, unit, before, after, deltaPct, speedup }) => ({
      id, label, sub, unit, before, after, deltaPct, speedup,
    })),
    correctness: model.correctness,
    cacheHits: model.cacheHits,
    verdict: {
      latencyCount: stats.count,
      improved: stats.improved,
      same: stats.same,
      regressed: stats.regressed,
      best: stats.best,
      worst: stats.worst,
      correctnessUnchanged: model.correctness.every((c) => c.unchanged),
      cacheHitsUnchanged: model.cacheHits.every((c) => c.unchanged),
    },
    baselineJitter: jitter,
    extra: extra ? {
      source: extra.source,
      version: extra.version,
      capturedAt: extra.capturedAt,
      scenarios: extra.scenarios.map((s) => ({
        id: s.id, label: s.label, unit: s.unit, before: s.before, after: s.after,
        deltaPct: s.deltaPct,
        multiple: s.unit === 'ms' ? null : (s.after > 0 ? round(s.before / s.after, 3) : null),
        note: s.note,
      })),
      notes: extra.notes,
    } : null,
    outputs: {
      benchHtml: relToRoot(benchHtmlFile),
      benchPng: relToRoot(benchPngFile),
      benchWidth: benchShot.width,
      benchHeight: benchShot.height,
      benchBytes: benchShot.bytes,
      extraHtml: extraOut?.html ?? null,
      extraPng: extraOut?.png ?? null,
      extraWidth: extraOut?.width ?? null,
      extraHeight: extraOut?.height ?? null,
      extraBytes: extraOut?.bytes ?? null,
      minFontPx: Math.min(benchProbe.minFontPx, extraOut ? extraOut.minFontPx : Infinity),
      layoutCheck: {
        minFontPx: MIN_FONT_PX, overflow: 0, textOverlaps: 0,
        benchMinFontPx: benchProbe.minFontPx, extraMinFontPx: extraOut?.minFontPx ?? null,
      },
    },
  };
  writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  log(`已生成 ${summaryFile}`);
}

main().catch((error) => {
  if (error instanceof CliError) {
    console.error(`[bench-compare] ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  console.error(`[bench-compare] 失败：${error && error.stack ? error.stack : error}`);
  process.exitCode = 1;
});
