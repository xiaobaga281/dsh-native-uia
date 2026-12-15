// Round-1 vs round-2 comparison chart: both rounds measured against their own v0.9.9 baseline
// on the same machine/window, so each round's gain is comparable even when the baseline drifted
// with machine load. Reads the committed benchmark result JSONs, writes round-compare.html/.png
// and results/round-compare.json.
import { writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, 'results');
const load = (n) => JSON.parse(readFileSync(join(DIR, n), 'utf8'));
const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
const pct = (o, n) => (o > 0 ? Math.round(((o - n) / o) * 100) : 0);

function real(o, n) {
  const O = load(o); const N = load(n);
  const one = (k) => [avg(O[k].map((r) => r.elapsed)), avg(N[k].map((r) => r.elapsed))];
  return {
    find: one('findAfterWait'), wait: one('wait'), parse: one('parseWaitText'),
    fresh: one('findFresh'),
    warm: [avg(O.screenCaptureOnly.slice(1).map((r) => r.elapsed)), avg(N.screenCaptureOnly.slice(1).map((r) => r.elapsed))],
    full: one('screenFullOcr'),
    lines: [O.screenFullOcr[0].lines, N.screenFullOcr[0].lines],
    hits: [O.findAfterWait.filter((r) => r.cacheHit).length, N.findAfterWait.filter((r) => r.cacheHit).length],
    n: O.wait.length,
  };
}
function sweep(o, n) {
  const O = load(o); const N = load(n);
  return Object.fromEntries(['waitText', 'parseWaitText', 'waitChanged'].map((k) => [k,
    [avg(O.tools[k].map((r) => r.elapsed)), avg(N.tools[k].map((r) => r.elapsed))]]));
}
function ctl(o, n) {
  const O = load(o); const N = load(n);
  return Object.fromEntries(['waitText', 'parseWaitText', 'waitChanged'].map((k) => [k,
    [avg(O[k].map((r) => r.elapsed)), avg(N[k].map((r) => r.elapsed))]]));
}

const r1 = real('real-big-old.json', 'real-big-new.json');
const r2 = real('final-real-old.json', 'final-real-new.json');
const s1 = sweep('real-sweep-old.json', 'real-sweep-new.json');
const s2 = sweep('final-sweep-old.json', 'final-sweep-new.json');
const c1 = ctl('controlled-old.json', 'controlled-new.json');
const c2 = ctl('final-controlled-old.json', 'final-controlled-new.json');
const accuracy = load('ocr-accuracy.json');
const parity = load('capture-parity.json');

const rows = [
  { key: 'find', label: '等待命中 → 紧接 computer_find', unit: 'ms', note: '重抓 1→0 次，重 OCR 1→0 次' },
  { key: 'wait', label: '等待文字 computer_wait', unit: 'ms', note: '真实窗口 5 轮均值' },
  { key: 'parse', label: '等待文字 computer_parse(waitText)', unit: 'ms', note: '真实窗口 5 轮均值' },
  { key: 'fresh', label: 'computer_find(fresh:true) 对照组', unit: 'ms', note: '不走缓存，预期持平' },
  { key: 'warm', label: '整屏截图（热）', unit: 'ms', note: '连续第 2/3 次' },
  { key: 'full', label: '整屏截图 + 全屏 OCR', unit: 'ms', note: '默认参数' },
];
const sweepRows = [
  { key: 'waitText', label: '相位扫描 waitText' },
  { key: 'parseWaitText', label: '相位扫描 parse(waitText)' },
  { key: 'waitChanged', label: '相位扫描 waitChanged' },
];
const ctlRows = [
  { key: 'waitText', label: 'stub waitText' },
  { key: 'parseWaitText', label: 'stub parse(waitText)' },
  { key: 'waitChanged', label: 'stub waitChanged' },
];

const summary = {
  note: '每轮都以自己的 v0.9.9 基线测量（同机同窗），绝对耗时随机器负载漂移，故按「相对基线的增益」比较两轮。',
  round1: { source: 'benchmark/results/real-big-*.json', data: r1 },
  round2: { source: 'benchmark/results/final-real-*.json', data: r2 },
  sweep: { round1: s1, round2: s2 },
  controlled: { round1: c1, round2: c2 },
};
writeFileSync(join(DIR, 'round-compare.json'), `${JSON.stringify(summary, null, 2)}\n`);

const EDGE = process.env.EDGE_BIN || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const W = 1500;
const rowHtml = (label, note, a, b, unit = 'ms') => {
  const g1 = pct(a[0], a[1]); const g2 = pct(b[0], b[1]);
  const good = (g) => g > 0 ? 'good' : 'flat';
  return `<div class="row"><div class="lab"><span>${label}</span><span class="note">${note ?? ''}</span></div>
<div class="cols">
<div class="col"><div class="tag t1">第一轮优化</div><div class="vals"><span class="o">${a[0]}${unit}</span><span class="arrow">→</span><span class="n">${a[1]}${unit}</span><span class="g ${good(g1)}">${g1 > 0 ? '−' + g1 + '%' : '持平'}</span></div></div>
<div class="col"><div class="tag t2">第二轮（本轮）</div><div class="vals"><span class="o">${b[0]}${unit}</span><span class="arrow">→</span><span class="n">${b[1]}${unit}</span><span class="g ${good(g2)}">${g2 > 0 ? '−' + g2 + '%' : '持平'}</span></div></div>
</div></div>`;
};

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#0d1117;color:#e6edf3;font-family:"Microsoft YaHei","Segoe UI",sans-serif;width:${W}px}
.wrap{padding:36px 48px 28px}
h1{font-size:30px;margin:0 0 6px;font-weight:700;letter-spacing:.5px}
.sub{font-size:14px;color:#8b949e;margin-bottom:18px;line-height:1.65}
h2{font-size:19px;margin:24px 0 4px;font-weight:600}
h2 .tag2{font-size:13px;color:#8b949e;font-weight:400;margin-left:10px}
.row{border-top:1px solid #21262d;padding:9px 0 8px}
.lab{font-size:15px;color:#e6edf3;display:flex;justify-content:space-between}
.lab .note{color:#8b949e;font-size:13px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:6px}
.col{background:#111820;border:1px solid #21262d;border-radius:7px;padding:8px 12px}
.tag{font-size:12px;letter-spacing:.3px;margin-bottom:3px}
.t1{color:#8b949e}.t2{color:#58a6ff}
.vals{display:flex;align-items:baseline;gap:8px;font-variant-numeric:tabular-nums}
.o{color:#8b949e;font-size:14px;text-decoration:line-through;text-decoration-color:#484f58}
.arrow{color:#484f58;font-size:13px}
.n{color:#e6edf3;font-size:18px;font-weight:600}
.g{font-size:13px;margin-left:2px}
.good{color:#3fb950}.flat{color:#8b949e}.bad{color:#f85149}
.cards{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-top:10px}
.card{border:1px solid #21262d;border-radius:8px;padding:12px 15px;background:#111820}
.card .t{font-size:14px;color:#c9d1d9;margin-bottom:5px}
.card .v{font-size:15px;color:#e6edf3;line-height:1.55}
.card .s{font-size:12.5px;color:#8b949e;margin-top:5px;line-height:1.55}
.foot{margin-top:16px;font-size:12.5px;color:#8b949e;line-height:1.75}
b{color:#e6edf3}
</style></head><body><div class="wrap">
<h1>御屏 两轮优化对比 · 0.9.9 → 第一轮 → 第二轮（当前）</h1>
<div class="sub">两轮各自都以 v0.9.9 为基线、同一台机器（2560×1600 单屏）、同一真实窗口（1400×900）顺序 A/B。第一轮数据见 benchmark/results/real-big-*.json（HWND 1835026），第二轮见 final-real-*.json（HWND 4523930）。<br>
基线绝对耗时受机器负载影响（例如同一「整屏截图+OCR」基线第一轮 1980ms、第二轮 1932ms；相位扫描基线第一轮 1128ms、第二轮 1621ms），所以看<b>相对各自基线的增益</b>，不要直接跨轮比较毫秒数。</div>

<h2>一、真实工具链 A/B<span class="tag2">每格：基线 → 该轮结果（越短越好）；增益为相对各自基线</span></h2>
${rows.map((r) => rowHtml(r.label, r.note, r1[r.key], r2[r.key])).join('\n')}

<h2>二、7 相位扫描<span class="tag2">避免单一相位碰巧对某版本有利</span></h2>
${sweepRows.map((r) => rowHtml(r.label, '', s1[r.key], s2[r.key])).join('\n')}

<h2>三、固定 stub 对照<span class="tag2">固定 70ms 抓帧 / 110ms OCR，只隔离工具层差异</span></h2>
${ctlRows.map((r) => rowHtml(r.label, '', c1[r.key], c2[r.key])).join('\n')}

<h2>四、结论</h2>
<div class="cards">
<div class="card"><div class="t">第二轮是进步还是退步？</div><div class="v"><b>速度上没有退步</b>：同一组指标，第二轮的增益与第一轮持平或略好（wait 13%→15%、waitChanged 相位扫描 4%→12%、stub waitChanged 14%→18%；find 两轮都 100%）。</div><div class="s">第一轮已经拿走了最大的几块（find 缓存复用、整屏常驻、150ms 轮询），第二轮在这些指标上已接近该路径的上限，所以数字相近是预期。</div></div>
<div class="card"><div class="t">第二轮真正的增量在哪</div><div class="v"><b>无损提速 + 质量可验证 + 架构</b>：等待未变帧只回像素哈希（全量 170–230ms → 57–139ms，不再编码 PNG）；OCR 整屏档 WinRT 解码缩放 1495→460ms（+0.02 相似度）；多模态模型 annotate/screen 一次调用直接拿图；策略单一来源 + 模块拆分。</div><div class="s">第一轮的整屏 OCR 提速靠 upscale 2→1（行数 19→18 的精度取舍）；第二轮把这条路径做成了有闸门、可回退的默认策略，窗口档精度不变。</div></div>
<div class="card"><div class="t">第二轮没有拿到的东西</div><div class="v">窗口档 OCR 与 WGC 默认抓帧<b>没有变快</b>：WinRT 缩放实测精度不达标，默认保持旧路径（可选环境变量开启，快 1.3–3× 但 OCR 行文本一致率 1600=0.79 / 1440=0.57）。</div><div class="s">诚实结论：第二轮不是「再来一轮同样的速度提升」，而是把第一轮的取舍收口成质量闸门，并在不损质量的前提下补了哈希、整屏 OCR、多模态三条线。</div></div>
</div>

<div class="foot">
<b>质量数据（本轮）：</b>WGC 默认 legacy 与 0.9.9 逐字节一致、OCR recall=1.00；OCR 窗口档 1440/1600/1928 默认仍走 GDI+（WinRT 缩放 Δ 0 ~ −0.03 未稳定达标）；仅整屏档（长边 ≥2500）默认 WinRT（0.87→0.89，1495→460ms）。<br>
<b>测试：</b>verify 36 项、regression-guard 12 节、check-lease、image-return 8 项、hash-wait 4 项全过。<br>
<b>状态：</b>未提交、未改版本号（仍 0.9.9）、未发布。
</div>
</div></body></html>`;
writeFileSync(join(HERE, 'round-compare.html'), html);

const H = 1950;
const out = join(HERE, 'round-compare.png');
const res = spawnSync(EDGE, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
  `--window-size=${W},${H}`, `--screenshot=${out}`, 'file:///' + join(HERE, 'round-compare.html').replace(/\\/g, '/')], { encoding: 'utf8', timeout: 90000 });
console.log('chart exit', res.status, '->', out);
