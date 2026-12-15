// Final comparison chart: v0.9.9 baseline vs current working tree (0.10.0 candidate).
// Reads the fresh A/B JSONs (final-real-*.json, final-sweep-*.json), the capture parity data and
// the OCR accuracy gate data, writes results/final-summary.json and renders final-compare.html/.png.
//
// Usage: node benchmark/make-final-chart.mjs
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, 'results');
const load = (n) => JSON.parse(readFileSync(join(DIR, n), 'utf8'));
const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

const old = load('final-real-old.json');
const neu = load('final-real-new.json');
const sweepOld = load('final-sweep-old.json');
const sweepNew = load('final-sweep-new.json');
const parity = load('capture-parity.json');
const accuracy = load('ocr-accuracy.json');

const pick = (j, k) => j[k].map((r) => r.elapsed);
const real = {
  wait: { old: avg(pick(old, 'wait')), new: avg(pick(neu, 'wait')), n: old.wait.length },
  findAfterWait: {
    old: avg(pick(old, 'findAfterWait')), new: avg(pick(neu, 'findAfterWait')), n: old.findAfterWait.length,
    oldHits: old.findAfterWait.filter((r) => r.cacheHit).length,
    newHits: neu.findAfterWait.filter((r) => r.cacheHit).length,
    oldCaptures: old.findAfterWait.map((r) => r.captures),
    newCaptures: neu.findAfterWait.map((r) => r.captures),
  },
  findFresh: { old: avg(pick(old, 'findFresh')), new: avg(pick(neu, 'findFresh')), n: old.findFresh.length },
  parseWaitText: { old: avg(pick(old, 'parseWaitText')), new: avg(pick(neu, 'parseWaitText')), n: old.parseWaitText.length },
  screenCaptureWarm: {
    old: avg(old.screenCaptureOnly.slice(1).map((r) => r.elapsed)),
    new: avg(neu.screenCaptureOnly.slice(1).map((r) => r.elapsed)),
    oldAll: old.screenCaptureOnly.map((r) => r.elapsed), newAll: neu.screenCaptureOnly.map((r) => r.elapsed),
  },
  screenFullOcr: {
    old: avg(pick(old, 'screenFullOcr')), new: avg(pick(neu, 'screenFullOcr')),
    oldLines: old.screenFullOcr.map((r) => r.lines), newLines: neu.screenFullOcr.map((r) => r.lines),
  },
};
const sweep = Object.fromEntries(['waitText', 'parseWaitText', 'waitChanged'].map((k) => [k, {
  old: avg(sweepOld.tools[k].map((r) => r.elapsed)), new: avg(sweepNew.tools[k].map((r) => r.elapsed)),
  oldMed: med(sweepOld.tools[k].map((r) => r.elapsed)), newMed: med(sweepNew.tools[k].map((r) => r.elapsed)),
}]));
const tiers = accuracy.tiers.map((t) => ({
  tier: t.tier, longEdge: t.capture.longEdge,
  legacySim: t.legacy.up2.simEnMean, legacyMs: Math.round(t.legacy.up2.msMean),
  winrtSim: t.winrt.up2.simEnMean, winrtMs: Math.round(t.winrt.up2.msMean),
  autoScalers: t.auto.up2.scalers, autoMs: Math.round(t.auto.up2.msMean),
  up1Identical: t.verdict.up1TextIdentical, delta: t.verdict.up2SimDelta,
}));
const summary = {
  baseline: { version: old.version, commit: 'v0.9.9 (98a3d74)' },
  current: { version: neu.version, note: 'working tree (0.10.0 candidate, uncommitted)' },
  real, sweep, tiers,
  parity: {
    legacy: parity.summary.headline.legacyCapWarmMs,
    unchanged: parity.summary.headline.legacyUnchangedMs,
    winrtCapWarm: parity.summary.headline.winrtCapWarmMs,
    winrtUnchanged: parity.summary.headline.winrtUnchangedMs,
    legacyByteIdentical: parity.modes.legacy.cases.every((c) => c.parityVsOld.pngByteIdentical),
    legacyOcrRecall: parity.modes.legacy.cases.map((c) => c.parityVsOld.ocr.recall),
    winrtOcrRecall: (parity.comparison.winrtVsLegacy ?? []).filter((r) => r.scaled)
      .map((r) => ({ maxDim: r.maxDim, recall: r.ocr.recall })),
    optInWinrtOcrConsistent: parity.summary.optInWinrtOcrConsistent,
  },
  accuracy: {
    overall: accuracy.verdict.overall,
    autoPolicy: accuracy.autoPolicy.shippedDefault,
    gateFailing: accuracy.verdict.winrtGateFailingTiers,
    gatePassing: accuracy.verdict.winrtGatePassingTiers,
  },
};
writeFileSync(join(DIR, 'final-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

/* ------------------------------- render ------------------------------- */
const EDGE = process.env.EDGE_BIN || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const W = 1500;
const speedRows = [
  { label: '等待命中 → 紧接 computer_find', old: real.findAfterWait.old, new: real.findAfterWait.new, unit: 'ms',
    note: `旧版 0/${real.findAfterWait.n} 命中（重抓 1 次+重 OCR 1 次）；新版 ${real.findAfterWait.newHits}/${real.findAfterWait.n} 命中（重抓 ${Math.max(...real.findAfterWait.oldCaptures)}→${Math.max(...real.findAfterWait.newCaptures)} 次）` },
  { label: '等待文字 computer_wait', old: real.wait.old, new: real.wait.new, note: `真实窗口 ${real.wait.n} 轮均值` },
  { label: '等待文字 computer_parse(waitText)', old: real.parseWaitText.old, new: real.parseWaitText.new, note: `真实窗口 ${real.parseWaitText.n} 轮均值` },
  { label: 'computer_find(fresh:true) 对照组', old: real.findFresh.old, new: real.findFresh.new, note: '不走缓存，预期持平' },
  { label: '整屏截图（热，连续第 2/3 次）', old: real.screenCaptureWarm.old, new: real.screenCaptureWarm.new, note: `冷启动首次 ${real.screenCaptureWarm.oldAll[0]}→${real.screenCaptureWarm.newAll[0]}ms` },
  { label: '整屏截图 + 全屏 OCR（2560）', old: real.screenFullOcr.old, new: real.screenFullOcr.new, note: `识别行数 ${real.screenFullOcr.oldLines[0]}→${real.screenFullOcr.newLines[0]}（默认 upscale 2→1）` },
];
const sweepRows = [
  { label: '相位扫描 waitText（7 相位均值）', old: sweep.waitText.old, new: sweep.waitText.new },
  { label: '相位扫描 parse(waitText)（7 相位均值）', old: sweep.parseWaitText.old, new: sweep.parseWaitText.new },
  { label: '相位扫描 waitChanged（7 相位均值）', old: sweep.waitChanged.old, new: sweep.waitChanged.new },
];
const max = Math.max(...speedRows.map((r) => r.old), ...sweepRows.map((r) => r.old), 2000);
const bar = (v) => Math.max(3, Math.round((v / max) * 760));
const pct = (o, n) => (o > 0 ? Math.round(((o - n) / o) * 100) : 0);
const rowHtml = (r, unit = 'ms') => {
  const p = pct(r.old, r.new);
  return `<div class="row"><div class="lab"><span>${r.label}</span><span class="note">${r.note ?? ''}</span></div>
<div class="bars"><div class="b oldb" style="width:${bar(r.old)}px"></div><span class="val">${r.old}${unit}</span></div>
<div class="bars"><div class="b newb" style="width:${bar(r.new)}px"></div><span class="val">${r.new}${unit}</span><span class="delta ${p > 0 ? 'good' : 'flat'}">${p > 0 ? '−' + p + '%' : '持平'}</span></div></div>`;
};

const tierRows = tiers.map((t) => `<tr>
<td>${t.tier}${t.tier === 'screen2560' ? '（整屏）' : ''}</td><td>${t.longEdge}px</td>
<td>${t.legacySim.toFixed(2)} / ${t.legacyMs}ms</td><td>${t.winrtSim.toFixed(2)} / ${t.winrtMs}ms</td>
<td class="${t.delta < 0 ? 'bad' : 'good'}">${t.delta >= 0 ? '+' : ''}${t.delta.toFixed(2)}</td>
<td>${t.autoScalers.join('/')}${t.autoScalers.includes('winrt') ? ' ✅' : ''}</td></tr>`).join('\n');

const winrtRecalls = (parity.comparison.winrtVsLegacy ?? []).filter((r) => r.scaled)
  .map((r) => `${r.maxDim}: ${r.ocr.recall.toFixed(2)}`).join(' · ');
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#0d1117;color:#e6edf3;font-family:"Microsoft YaHei","Segoe UI",sans-serif;width:${W}px}
.wrap{padding:36px 48px 30px}
h1{font-size:30px;margin:0 0 6px;font-weight:700;letter-spacing:.5px}
.sub{font-size:14px;color:#8b949e;margin-bottom:20px;line-height:1.6}
h2{font-size:19px;margin:26px 0 4px;font-weight:600}
h2 .tag{font-size:13px;color:#8b949e;font-weight:400;margin-left:10px}
.legend{display:flex;gap:24px;font-size:14px;margin:10px 0 14px;color:#c9d1d9}
.dot{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:6px;vertical-align:-1px}
.row{height:86px;border-top:1px solid #21262d;padding-top:9px}
.lab{font-size:15px;color:#e6edf3;display:flex;justify-content:space-between}
.lab .note{color:#8b949e;font-size:13px}
.bars{display:flex;align-items:center;gap:10px;margin-top:5px}
.b{height:16px;border-radius:3px}
.oldb{background:#6e7681}.newb{background:#2f81f7}
.val{font-size:14px;font-variant-numeric:tabular-nums;color:#c9d1d9;min-width:70px}
.delta{font-size:13px;margin-left:4px}
.good{color:#3fb950}.flat{color:#8b949e}.bad{color:#f85149}
.cards{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:10px}
.card{border:1px solid #21262d;border-radius:8px;padding:12px 16px;background:#111820}
.card .t{font-size:14px;color:#c9d1d9;margin-bottom:5px}
.card .v{font-size:15px;color:#e6edf3;line-height:1.55}
.card .s{font-size:12.5px;color:#8b949e;margin-top:4px;line-height:1.55}
table{border-collapse:collapse;width:100%;margin-top:8px;font-size:13.5px}
th,td{border-bottom:1px solid #21262d;padding:7px 10px;text-align:left}
th{color:#8b949e;font-weight:500;font-size:12.5px}
.foot{margin-top:18px;font-size:12.5px;color:#8b949e;line-height:1.75}
</style></head><body><div class="wrap">
<h1>御屏 对比图 · 0.9.9 → 0.10.0 候选（当前工作树）</h1>
<div class="sub">同一台机器（2560×1600 单屏）、同一真实窗口（HWND 4523930，1400×900）、同一脚本顺序 A/B；等待类为 5 轮均值，相位扫描为 7 相位均值。原始数据：benchmark/results/final-*.json、capture-parity.json、ocr-accuracy.json。</div>

<h2>一、速度：真实工具链 A/B<span class="tag">条形长度 = 耗时（越短越好）</span></h2>
<div class="legend"><span><i class="dot" style="background:#6e7681"></i>0.9.9</span><span><i class="dot" style="background:#2f81f7"></i>当前工作树</span></div>
${speedRows.map((r) => rowHtml(r)).join('\n')}

<h2>二、速度：7 相位扫描<span class="tag">避免单一相位碰巧对某版本有利</span></h2>
${sweepRows.map((r) => rowHtml(r)).join('\n')}

<h2>三、质量闸门：哪些没有为速度让步<span class="tag">默认路径</span></h2>
<div class="cards">
<div class="card"><div class="t">WGC 抓帧（默认 legacy）</div><div class="v">与 0.9.9 <b>逐字节一致</b>；OCR 行文本 recall <b>${Math.min(...summary.parity.legacyOcrRecall).toFixed(2)}</b></div><div class="s">5 档 maxDim 全部通过（1600/1440/960/400/4000）。单遍编码缩放是可选：<code>DSH_NATIVE_UIA_WGC_SCALE=winrt</code>，快 1.3–3×，但 OCR 行文本一致率 ${winrtRecalls}，故默认关闭。</div></div>
<div class="card"><div class="t">OCR 窗口档（1440 / 1600 / 1928）</div><div class="v">默认仍走 <b>GDI+ 旧路径</b>，识别结果与旧版一致</div><div class="s">WinRT 解码缩放实测窗口档 Δ 在 0 ~ −0.05 波动（native 两次都 −0.03），未达闸门；仅整屏档（长边 ≥2500）自动启用。</div></div>
<div class="card"><div class="t">等待未变帧（同帧判断）</div><div class="v">全量抓图 ${summary.parity.legacy}ms → 只回哈希 <b>${summary.parity.unchanged}ms</b>（无 PNG 编码/Base64）</div><div class="s">空闲时实测 170–172ms → 57–62ms；上值是本轮有负载时的中位（capture-parity.json）。哈希只用于同帧判断，不影响识别质量。</div></div>
<div class="card"><div class="t">OCR 整屏档（≥2500，upscale=2）</div><div class="v">1495ms → <b>460ms</b>（3.2×），相似度 0.87 → <b>0.89</b></div><div class="s">两次独立抓图都稳定 +0.02，才放进 auto 白名单；整屏默认用 upscale=1 时两条路径逐字一致。</div></div>
</div>

<h2>四、OCR 准确性闸门数据<span class="tag">up2，3 次重复均值；相似度 = 9 条已知英文标签的归一化编辑距离</span></h2>
<table><tr><th>档位</th><th>长边</th><th>旧 GDI（相似度 / 耗时）</th><th>WinRT 缩放（相似度 / 耗时）</th><th>Δ相似度</th><th>auto 默认</th></tr>
${tierRows}</table>

<div class="foot">
<b>架构与可验证性：</b>yuping-tools.js 984 → 109 行（门面 + src/toolkit/ 5 模块）；vision-daemon.js 907 → 442 行（+ line-daemon / vision-format / vision-enrich）；OCR 策略单一来源 src/ocr-policy.js；新增多模态图片回传 src/image-return.js（annotate/screen 一次调用直接带图，parse 可选 includeImage）。<br>
<b>测试：</b>verify 36 项通过、regression-guard 12 节全过、check-lease 全过、image-return 8 项、hash-wait 4 项通过。<br>
<b>说明：</b>等待类收益受「每轮真实抓帧约 170–230ms + 150ms 轮询间隔」限制，实测 −5% ~ −15%；最大且最稳的收益是等待命中后紧接的 find（555 → 0ms，5/5 命中）与热整屏截图（653 → 121ms）。全屏 OCR 行数 26→25 是默认 upscale 2→1 的已知取舍（上一轮引入），需要最高精度可传 upscale:2。<br>
<b>状态：</b>未提交、未改版本号（仍为 0.9.9）、未发布。
</div>
</div></body></html>`;
writeFileSync(join(HERE, 'final-compare.html'), html);

const H = 1730;
const out = join(HERE, 'final-compare.png');
const res = spawnSync(EDGE, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
  `--window-size=${W},${H}`, `--screenshot=${out}`, 'file:///' + join(HERE, 'final-compare.html').replace(/\\/g, '/')], { encoding: 'utf8', timeout: 90000 });
console.log('chart exit', res.status, '->', out);
console.log('summary written:', join(DIR, 'final-summary.json'));
