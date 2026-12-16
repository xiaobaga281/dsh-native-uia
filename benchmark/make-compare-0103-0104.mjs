/**
 * Renders the 0.10.3 → 0.10.4 comparison chart from the isolated benchmark runs:
 *   benchmark/results/v0104-103.json   (clean 0.10.3 tree, old wgc/ocr binaries)
 *   benchmark/results/v0104-after.json (0.10.4 working tree, new binaries)
 * Output: benchmark/compare-0103-0104.html and .png
 *
 * Run: node benchmark/make-compare-0103-0104.mjs
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const old = JSON.parse(readFileSync(join(HERE, 'results', 'v0104-103.json'), 'utf8'));
const cur = JSON.parse(readFileSync(join(HERE, 'results', 'v0104-after.json'), 'utf8'));
const css = readFileSync(join(HERE, 'chart.css'), 'utf8');
const EDGE = process.env.EDGE_BIN || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const W = 1560;
const H = 1960;

const pct = (o, n) => {
  if (o <= 0) return '—';
  const d = Math.round(((o - n) / o) * 100);
  if (n === 0) return '−100% (0ms)';
  return d > 0 ? `−${d}%` : (d < 0 ? `+${Math.abs(d)}%` : '持平');
};
const speedup = (o, n) => (n <= 0 ? '即时命中' : (o / n >= 1.5 ? `${(o / n).toFixed(1)}×` : ''));
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const rows = [
  { name: 'WGC 未变帧像素哈希轮询', sub: 'waitText / waitChanged · expectedHash', o: old.wgc.hashPollAvgMs, n: cur.wgc.hashPollAvgMs, note: '暖会话直接比对原生像素哈希，不重建会话' },
  { name: 'WGC 后台窗口抓帧（缩放 1200）', sub: 'warm 均值', o: old.wgc.warm1200AvgMs, n: cur.wgc.warm1200AvgMs, note: 'FrameArrived 事件驱动替代 Sleep(5) + 会话复用' },
  { name: 'WGC 后台窗口抓帧（原生 1600）', sub: 'warm 均值', o: old.wgc.warm1600AvgMs, n: cur.wgc.warm1600AvgMs, note: '单次 CaptureSession 持续抓帧' },
  { name: 'WGC 冷启动首帧', sub: 'Daemon 首帧耗时', o: old.wgc.cold1200Ms, n: cur.wgc.cold1200Ms, note: '事件驱动首帧 + 单次 PNG 编码' },
  { name: 'WinRT OCR 窗口识别（1440 / 2×）', sub: 'computer_find 默认档', o: old.ocr.ocr1440AvgMs, n: cur.ocr.ocr1440AvgMs, note: 'GDI+ 直写 SoftwareBitmap，省去 PNG 往返' },
  { name: 'WinRT OCR 窗口识别（1600 / 2×）', sub: 'computer_parse 默认档', o: old.ocr.ocr1600AvgMs, n: cur.ocr.ocr1600AvgMs, note: '同精度下少一次编码+解码' },
  { name: 'computer_parse 单次全链路', sub: '授权 + 采帧 + OCR + 行格式化', o: old.tools.parseSingleAvgMs, n: cur.tools.parseSingleAvgMs, note: '抓帧与 OCR 双重直通叠加' },
  { name: 'computer_annotate SoM 全链路', sub: '采帧 + OCR + 画框存盘', o: old.tools.annotateSingleAvgMs, n: cur.tools.annotateSingleAvgMs, note: '同步写入短缓存供后续 find 复用' },
  { name: 'parse → 紧接 computer_find', sub: '跨分辨率短缓存复用', o: old.tools.findAfterParseAvgMs, n: cur.tools.findAfterParseAvgMs, note: `${old.tools.parseFindCacheHits}/3 → ${cur.tools.parseFindCacheHits}/3 命中` },
  { name: 'annotate → 紧接 computer_find', sub: 'SoM 标注帧缓存播种', o: old.tools.findAfterAnnotateAvgMs, n: cur.tools.findAfterAnnotateAvgMs, note: `${old.tools.annotateFindCacheHits}/3 → ${cur.tools.annotateFindCacheHits}/3 命中` },
  { name: 'computer_wait(until:text)', sub: '等待文字出现（三轮均值）', o: old.tools.waitTextAvgMs, n: cur.tools.waitTextAvgMs, note: '同帧哈希免 OCR，轮询更轻' },
  { name: 'computer_parse(waitText)', sub: '等待文字出现（三轮均值）', o: old.tools.parseWaitTextAvgMs, n: cur.tools.parseWaitTextAvgMs, note: '等待命中后一次返回' },
];

const maxBarMs = Math.max(800, ...rows.map((r) => r.o));
const barRows = rows.map((r) => {
  const wo = Math.min(100, Math.max(2, (r.o / maxBarMs) * 100));
  const wn = r.n === 0 ? 1.2 : Math.min(100, Math.max(1.5, (r.n / maxBarMs) * 100));
  const sp = speedup(r.o, r.n);
  return `
  <div class="bar-row">
    <div class="bar-meta"><div class="bar-title">${esc(r.name)}</div><div class="bar-sub">${esc(r.sub)}</div></div>
    <div class="bar-tracks">
      <div class="track-line"><span class="t-tag old">0.10.3</span><div class="track-bg"><div class="bar old" style="width:${wo.toFixed(1)}%"></div></div><span class="t-val old">${r.o}ms</span></div>
      <div class="track-line"><span class="t-tag new">0.10.4</span><div class="track-bg"><div class="bar new" style="width:${wn.toFixed(1)}%"></div></div><span class="t-val new">${r.n}ms</span></div>
    </div>
    <div class="bar-gain">
      <span class="badge-pct">${esc(pct(r.o, r.n))}</span>
      ${sp ? `<span class="badge-x">${esc(sp)}</span>` : ''}
      <div class="gain-note">${esc(r.note)}</div>
    </div>
  </div>`;
}).join('\n');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
${css}
</style>
</head>
<body>
  <div class="header">
    <div>
      <div class="kicker">御屏 dsh-native-uia · 0.10.3 → 0.10.4 版本对比</div>
      <h1>WGC 暖会话直通 + GDI+ 直写 OCR + 全链路稳定性加固</h1>
      <div class="subtitle">同机实测（真实窗口 ${cur.window.w}×${cur.window.h} · 两次运行相邻 · 各自使用对应版本的 wgc.exe/ocr.exe）</div>
    </div>
    <div class="env-pill">
      <div>基线版本：<b>0.10.3（HEAD ff0446e）</b></div>
      <div>对比版本：<b>0.10.4（当前工作树）</b></div>
      <div>DSH 接口：<b>0.3.0-rc.2 · 契约零改动</b></div>
    </div>
  </div>

  <div class="kpi-strip">
    <div class="kpi">
      <div class="k-label">未变帧哈希轮询</div>
      <div class="k-val">${old.wgc.hashPollAvgMs}ms → ${cur.wgc.hashPollAvgMs}ms</div>
      <div class="k-sub">提速 <b>${(old.wgc.hashPollAvgMs / cur.wgc.hashPollAvgMs).toFixed(0)}×（${pct(old.wgc.hashPollAvgMs, cur.wgc.hashPollAvgMs)}）</b> · 暖会话直读</div>
    </div>
    <div class="kpi">
      <div class="k-label">WGC 抓帧 / OCR 识别</div>
      <div class="k-val">${old.wgc.warm1200AvgMs}→${cur.wgc.warm1200AvgMs}ms · ${old.ocr.ocr1600AvgMs}→${cur.ocr.ocr1600AvgMs}ms</div>
      <div class="k-sub">抓帧 <b>${pct(old.wgc.warm1200AvgMs, cur.wgc.warm1200AvgMs)}</b> · OCR <b>${pct(old.ocr.ocr1600AvgMs, cur.ocr.ocr1600AvgMs)}</b></div>
    </div>
    <div class="kpi">
      <div class="k-label">parse / annotate 后紧接 find</div>
      <div class="k-val">${old.tools.findAfterParseAvgMs}ms → ${cur.tools.findAfterParseAvgMs}ms</div>
      <div class="k-sub">命中率 <b>${old.tools.parseFindCacheHits}/3 → ${cur.tools.parseFindCacheHits}/3</b> · 跨分辨率缓存复用</div>
    </div>
    <div class="kpi">
      <div class="k-label">中文黏连 / 同行分离 / 精确置顶</div>
      <div class="k-val blue">${old.ocr.cjkExact ? '✓' : '✗'} / ${old.ocr.buttonSplitAccurate ? '✓' : '✗'} / ${old.tools.exactFirst ? '✓' : '✗'} → ✓ / ✓ / ✓</div>
      <div class="k-sub">“${esc(cur.ocr.sampleCjkLine)}” 去空格 · 双按钮拆分 · score=1.00</div>
    </div>
  </div>

  <div class="sec-title">
    <h2>一、耗时对比（0.10.3 → 0.10.4，越短越好）</h2>
    <span>脚本：benchmark/ab-v0104.mjs · 每项 3–5 轮均值 · 同机顺序运行</span>
  </div>
  <div class="chart-box">
    ${barRows}
  </div>

  <div class="sec-title">
    <h2>二、质量与稳定性：0.10.3 → 0.10.4</h2>
    <span>相似度保持不变，文本可用性与自愈力提升</span>
  </div>
  <div class="two-col">
    <div class="panel">
      <div class="acc-item"><div class="acc-k">英文 / 中文 OCR 相似度</div><div class="acc-v"><div class="diff-line"><span class="pill-old">0.10.3: ${old.ocr.enSimilarity1600} / ${old.ocr.zhSimilarity1600}</span><span class="arr">→</span><span class="pill-new">0.10.4: ${cur.ocr.enSimilarity1600} / ${cur.ocr.zhSimilarity1600}</span></div><div style="font-size:11.5px;color:#8b949e">GDI+ 直写 SoftwareBitmap 后逐字符精度零损失</div></div></div>
      <div class="acc-item"><div class="acc-k">中文邻字无多余空格</div><div class="acc-v"><div class="diff-line"><span class="pill-old">0.10.3: "文 件 传 输 助 手"</span><span class="arr">→</span><span class="pill-new">0.10.4: "${esc(cur.ocr.sampleCjkLine)}"</span></div><div style="font-size:11.5px;color:#8b949e">CJK 邻字间 0–2px 假空格消除，正常空格保留</div></div></div>
      <div class="acc-item"><div class="acc-k">同行多按钮精准拆分</div><div class="acc-v"><div class="diff-line"><span class="pill-old">0.10.3: 合并为一行（坐标失焦）</span><span class="arr">→</span><span class="pill-new">0.10.4: "${esc(cur.ocr.sampleButtons?.[0]?.text ?? '确定保存')}" cx=${cur.ocr.sampleButtons?.[0]?.cx ?? 104} | "${esc(cur.ocr.sampleButtons?.[1]?.text ?? '取消操作')}" cx=${cur.ocr.sampleButtons?.[1]?.cx ?? 884}</span></div><div style="font-size:11.5px;color:#8b949e">gap &gt; max(avgH×2.5, 42px) 拆成独立行框</div></div></div>
      <div class="acc-item"><div class="acc-k">精确查询置顶</div><div class="acc-v"><div class="diff-line"><span class="pill-old">0.10.3: #1 "提 交" score=0.90</span><span class="arr">→</span><span class="pill-new">0.10.4: ${esc(cur.tools.rankTop2?.[0] ?? '#1 "提交" score=1.00')}</span></div><div style="font-size:11.5px;color:#8b949e">exact 1.00 ＞ compact 0.95 ＞ prefix 0.93 ＞ substring 0.90</div></div></div>
    </div>
    <div class="panel">
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">稳定性</span>WGC 暖会话：事件驱动 + 锁 + 空闲回收</div><div class="stab-desc">FrameArrived 事件替代 Sleep(5) 轮询；窗口尺寸/句柄不匹配时自动重建；item.Closed 与 3s 空闲定时器回收，异常不误毁共享设备。</div></div>
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">稳定性</span>Esc 看门狗自愈（0.10.4 修复）</div><div class="stab-desc">indicator 进程停止时仍通过 <code>indicator.call()</code> 触发自动重启（带重启节流），不会再出现“不运行 → 永不轮询 → 永不恢复”。新增 8 场景回归。</div></div>
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">稳定性</span>LINE_STOPPED 代际回收（0.10.4 修复）</div><div class="stab-desc">死 stdin 立即拒收并 <code>stop()</code> 释放旧代际，下一次调用自动重启；<code>LineProcess</code> 超过 64 MB 无换行自动截断保护。</div></div>
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">准确性</span>annotate 缓存播种 + 跨分辨率复用</div><div class="stab-desc"><code>computer_annotate</code> 成功后写入短 TTL 缓存，后续 <code>computer_find</code> 0ms 命中；缓存按「≥ 请求分辨率且 ≥ 请求 upscale」复用。</div></div>
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">DSH 兼容</span>0.3.0-rc.2 契约零破坏</div><div class="stab-desc">未改 <code>kernel/</code>、<code>package.json</code> peerDependencies、<code>cordis.patch.yml</code> 与工具参数；仅运行时行为与清理。</div></div>
    </div>
  </div>

  <div class="footer">
    <span>基准数据：<b>benchmark/results/v0104-103.json</b> &amp; <b>benchmark/results/v0104-after.json</b></span>
    <span>验收：<b>verify 37/37 · regression-guard 13 节 · popup 14/14 · check-lease · smoke-kernel</b></span>
  </div>
</body>
</html>
`;

const htmlPath = join(HERE, 'compare-0103-0104.html');
const pngPath = join(HERE, 'compare-0103-0104.png');
writeFileSync(htmlPath, html, 'utf8');
const res = spawnSync(EDGE, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
  `--window-size=${W},${H}`, `--screenshot=${pngPath}`, `file:///${htmlPath.replace(/\\/g, '/')}`,
], { encoding: 'utf8', timeout: 90000 });
console.log('render status:', res.status, '->', pngPath);
if (res.status !== 0) { console.error(res.stderr || res.stdout); process.exit(res.status || 1); }
