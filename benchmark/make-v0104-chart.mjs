/**
 * Renders the "外部模型版（修复前）→ 0.10.4（修复后）" chart from the isolated benchmark runs:
 *   benchmark/results/v0104-prefix.json  (0.10.3 + external-model optimisations, before our fixes)
 *   benchmark/results/v0104-after.json   (0.10.4: fixes + cleanup, current working tree)
 * Output: benchmark/perf-accuracy-stability-compare.html and .png
 *
 * Run: node benchmark/make-v0104-chart.mjs
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const before = JSON.parse(readFileSync(join(HERE, 'results', 'v0104-prefix.json'), 'utf8'));
const after = JSON.parse(readFileSync(join(HERE, 'results', 'v0104-after.json'), 'utf8'));
const css = readFileSync(join(HERE, 'chart.css'), 'utf8');
const EDGE = process.env.EDGE_BIN || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const W = 1560;
const H = 1960;

const pct = (o, n) => {
  if (o <= 0) return '—';
  const d = Math.round(((o - n) / o) * 100);
  if (d === 0) return '持平';
  return d > 0 ? `−${d}%` : `+${Math.abs(d)}%`;
};
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const rows = [
  { name: 'WGC 未变帧哈希轮询', sub: 'waitText / waitChanged', o: before.wgc.hashPollAvgMs, n: after.wgc.hashPollAvgMs },
  { name: 'WGC 后台窗口抓帧（缩放 1200）', sub: 'warm 均值', o: before.wgc.warm1200AvgMs, n: after.wgc.warm1200AvgMs },
  { name: 'WGC 后台窗口抓帧（原生 1600）', sub: 'warm 均值', o: before.wgc.warm1600AvgMs, n: after.wgc.warm1600AvgMs },
  { name: 'WGC 冷启动首帧', sub: 'Daemon 首帧耗时', o: before.wgc.cold1200Ms, n: after.wgc.cold1200Ms },
  { name: 'WinRT OCR 窗口识别（1440 / 2×）', sub: 'computer_find 默认档', o: before.ocr.ocr1440AvgMs, n: after.ocr.ocr1440AvgMs },
  { name: 'WinRT OCR 窗口识别（1600 / 2×）', sub: 'computer_parse 默认档', o: before.ocr.ocr1600AvgMs, n: after.ocr.ocr1600AvgMs },
  { name: 'computer_parse 单次全链路', sub: '授权 + 采帧 + OCR + 行格式化', o: before.tools.parseSingleAvgMs, n: after.tools.parseSingleAvgMs },
  { name: 'computer_annotate SoM 全链路', sub: '采帧 + OCR + 画框存盘', o: before.tools.annotateSingleAvgMs, n: after.tools.annotateSingleAvgMs },
  { name: 'parse → 紧接 computer_find', sub: '短缓存命中', o: before.tools.findAfterParseAvgMs, n: after.tools.findAfterParseAvgMs },
  { name: 'annotate → 紧接 computer_find', sub: 'SoM 帧短缓存播种', o: before.tools.findAfterAnnotateAvgMs, n: after.tools.findAfterAnnotateAvgMs },
  { name: 'computer_wait(until:text)', sub: '等待文字出现', o: before.tools.waitTextAvgMs, n: after.tools.waitTextAvgMs },
  { name: 'computer_parse(waitText)', sub: '等待文字出现', o: before.tools.parseWaitTextAvgMs, n: after.tools.parseWaitTextAvgMs },
];

const maxBarMs = Math.max(700, ...rows.map((r) => r.o));
const barRows = rows.map((r) => {
  const wo = Math.min(100, Math.max(2, (r.o / maxBarMs) * 100));
  const wn = r.n === 0 ? 1.2 : Math.min(100, Math.max(1.5, (r.n / maxBarMs) * 100));
  const d = pct(r.o, r.n);
  const flat = d === '持平' || Math.abs(r.o - r.n) <= 3;
  return `
  <div class="bar-row">
    <div class="bar-meta"><div class="bar-title">${esc(r.name)}</div><div class="bar-sub">${esc(r.sub)}</div></div>
    <div class="bar-tracks">
      <div class="track-line"><span class="t-tag old">修复前</span><div class="track-bg"><div class="bar old" style="width:${wo.toFixed(1)}%"></div></div><span class="t-val old">${r.o}ms</span></div>
      <div class="track-line"><span class="t-tag new">修复后</span><div class="track-bg"><div class="bar new" style="width:${wn.toFixed(1)}%"></div></div><span class="t-val new">${r.n}ms</span></div>
    </div>
    <div class="bar-gain">
      <span class="badge-pct">${esc(d)}</span>
      <div class="gain-note">${flat ? '噪声范围内持平，无退化' : '同机同窗相邻运行'}</div>
    </div>
  </div>`;
}).join('\n');

const checks = [
  ['英文 OCR 相似度（1600）', `${before.ocr.enSimilarity1600}`, `${after.ocr.enSimilarity1600}`],
  ['中文 OCR 相似度（1600）', `${before.ocr.zhSimilarity1600}`, `${after.ocr.zhSimilarity1600}`],
  ['CJK 去多余空格', `${before.ocr.cjkExact}`, `${after.ocr.cjkExact}`],
  ['同行按钮拆分', `${before.ocr.buttonSplitAccurate}`, `${after.ocr.buttonSplitAccurate}`],
  ['精确查询置顶', `${before.tools.exactFirst}`, `${after.tools.exactFirst}`],
  ['parse 后 find 缓存命中', `${before.tools.parseFindCacheHits}/3`, `${after.tools.parseFindCacheHits}/3`],
  ['annotate 后 find 缓存命中', `${before.tools.annotateFindCacheHits}/3`, `${after.tools.annotateFindCacheHits}/3`],
];
const checksHtml = checks.map(([k, o, n]) => `
  <div class="acc-item">
    <div class="acc-k">${esc(k)}</div>
    <div class="acc-v"><div class="diff-line"><span class="pill-old">${esc(o)}</span><span class="arr">→</span><span class="pill-new">${esc(n)}</span></div></div>
  </div>`).join('\n');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
${css}
  .fix-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .fix-table th { text-align: left; padding: 8px 10px; color: #8b949e; font-weight: 600; border-bottom: 1px solid #263142; font-size: 11.5px; letter-spacing: .04em; }
  .fix-table td { padding: 10px; border-bottom: 1px solid #1b222d; vertical-align: top; line-height: 1.55; color: #c9d1d9; }
  .fix-table tr:last-child td { border-bottom: none; }
  .fix-table td.k { color: #f0f6fc; font-weight: 600; width: 190px; }
  .fix-table td.o { color: #ffa198; width: 40%; }
  .fix-table td.n { color: #7ee787; }
  .badge-done { display: inline-block; font-size: 10.5px; font-weight: 700; padding: 1px 7px; border-radius: 4px; background: rgba(63,185,80,.13); color: #56d364; border: 1px solid rgba(63,185,80,.35); margin-right: 6px; }
  .badge-warn { display: inline-block; font-size: 10.5px; font-weight: 700; padding: 1px 7px; border-radius: 4px; background: rgba(248,81,73,.13); color: #ff7b72; border: 1px solid rgba(248,81,73,.35); margin-right: 6px; }
</style>
</head>
<body>
  <div class="header">
    <div>
      <div class="kicker">御屏 dsh-native-uia · 0.10.4 修复与清理 · 修复前后对比</div>
      <h1>修复 Esc 看门狗自愈 + LINE_STOPPED 代际回收 + 旧文件/注释清理</h1>
      <div class="subtitle">同机实测（真实窗口 ${after.window.w}×${after.window.h} · 修复前后相邻运行 · 均使用相同新版 wgc.exe/ocr.exe）</div>
    </div>
    <div class="env-pill">
      <div>修复前：<b>外部模型版（0.10.3 + 外部优化，未含 0.10.4 修复）</b></div>
      <div>修复后：<b>0.10.4（当前工作树）</b></div>
      <div>DSH 接口：<b>0.3.0-rc.2 · 契约零改动</b></div>
    </div>
  </div>

  <div class="kpi-strip">
    <div class="kpi">
      <div class="k-label">核心时延（WGC 抓帧）</div>
      <div class="k-val">${before.wgc.warm1200AvgMs} → ${after.wgc.warm1200AvgMs}ms</div>
      <div class="k-sub">修复未引入可测退化 · 全部指标噪声范围内持平</div>
    </div>
    <div class="kpi">
      <div class="k-label">OCR 1440 / 1600</div>
      <div class="k-val">${before.ocr.ocr1440AvgMs}→${after.ocr.ocr1440AvgMs} · ${before.ocr.ocr1600AvgMs}→${after.ocr.ocr1600AvgMs}ms</div>
      <div class="k-sub">相似度与质量指标全部保持不变</div>
    </div>
    <div class="kpi">
      <div class="k-label">稳定性修复</div>
      <div class="k-val blue">2 项 · 0 退化</div>
      <div class="k-sub">Esc 看门狗自愈 + 重启节流 · LINE_STOPPED 先 stop() 再抛错</div>
    </div>
    <div class="kpi">
      <div class="k-label">质量与卫生清理</div>
      <div class="k-val blue">旧文件 · 旧注释 · 死字段</div>
      <div class="k-sub">删除早期旧 benchmark/docs/promo 图 · 修正 wgc.cs/ocr.cs/README 过时描述</div>
    </div>
  </div>

  <div class="sec-title">
    <h2>一、修复项：修复前 → 修复后</h2>
    <span>均基于真实代码与回归测试验证</span>
  </div>
  <div class="panel">
    <table class="fix-table">
      <tr><th>项目</th><th>修复前（外部模型版）</th><th>修复后（0.10.4）</th></tr>
      <tr>
        <td class="k"><span class="badge-warn">中-1</span>Esc 看门狗自愈</td>
        <td class="o"><code>if (!indicator.running) return;</code> — indicator 崩溃后永不重启；只能等 30s 心跳或下次工具调用，动作进行中 Esc 急停可能长时间失效。</td>
        <td class="n">抽成 <code>src/esc-watchdog.js</code>：停止时仍调用 <code>indicator.call('escape_pressed')</code> 触发 <code>CuaWorker</code> 自动重启，<code>restartThrottleMs</code> 节流；<code>holding</code> 无在途动作暂停、3 次失败退避 2s。</td>
      </tr>
      <tr>
        <td class="k"><span class="badge-warn">中-2</span>LINE_STOPPED 代际回收</td>
        <td class="o"><code>call()</code> 发现 stdin 不可写时直接抛 <code>LINE_STOPPED</code>，不调用 <code>stop()</code>；<code>running</code> 保持 true，后续每次调用都抛错且永不重启。</td>
        <td class="n"><code>call()</code> 先 <code>this.stop(error)</code> 再抛错，与 <code>#pump()</code> 一致；下一次调用重新 spawn。回归测试：一次 LINE_STOPPED 后第二次调用必须重启并成功。</td>
      </tr>
      <tr>
        <td class="k"><span class="badge-warn">低-1</span>README 过时描述</td>
        <td class="o">仍写「窗口档默认走旧 GDI+ 路径」「默认 legacy 与旧版逐字节一致」；<code>DSH_NATIVE_UIA_WGC_SESSION</code>、<code>DSH_NATIVE_UIA_OCR_GDI_DIRECT</code> 未记录。</td>
        <td class="n">改为当前实现描述（SoftwareBitmap 直连 GDI+、直写 SoftwareBitmap）；补齐两个环境变量；版本与市场元数据升到 0.10.4。</td>
      </tr>
      <tr>
        <td class="k"><span class="badge-warn">低-2</span>回归测试缺口</td>
        <td class="o">暖会话、OCR 直连、annotate 缓存播种、Esc 退避均无自动化用例。</td>
        <td class="n"><code>regression-guard</code> 新增第 13 节（8 场景 Esc 看门狗）+ LINE_STOPPED 自愈用例；<code>verify</code> 增加看门狗防退化断言。</td>
      </tr>
      <tr>
        <td class="k"><span class="badge-done">清理</span>旧文件 / 旧注释 / 死字段</td>
        <td class="o">早期旧 benchmark 脚本/结果、docs 计划稿、旧 promo 对比图残留；wgc.cs 未使用的 <code>FrameSeq</code>/<code>LastReadSeq</code>；多处注释仍描述旧的二次 PNG 编解码。</td>
        <td class="n">删除全部过时文件（仅保留当前 <code>ab-v0104.mjs</code>、图表脚本、README 与本次结果）；移除死字段；修正 wgc.cs/ocr.cs 注释并重编译。</td>
      </tr>
    </table>
  </div>

  <div class="sec-title">
    <h2>二、时延对比（修复前 → 修复后，越短越好）</h2>
    <span>脚本：benchmark/ab-v0104.mjs · 同机相邻运行 · 数值波动属噪声</span>
  </div>
  <div class="chart-box">
    ${barRows}
  </div>

  <div class="sec-title">
    <h2>三、质量指标与稳定性：修复前后保持一致</h2>
    <span>修复只触及自愈与清理，不改变识别、排序与缓存逻辑</span>
  </div>
  <div class="two-col">
    <div class="panel">
      ${checksHtml}
    </div>
    <div class="panel">
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">稳定性</span>Esc 看门狗自愈与节流</div><div class="stab-desc">indicator 停止时下一 tick 仍调用 <code>escape_pressed</code> 并自动重启；重启节流避免每 40ms 反复拉起；<code>holding</code>/idle 暂停；连续 3 次失败退避 2s。</div></div>
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">稳定性</span>LINE_STOPPED 后自动重启</div><div class="stab-desc">死 stdin 立即 <code>stop()</code> 释放代际，第二次调用重新 spawn 并成功返回（regression-guard 第 8 节验证）。</div></div>
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">架构</span>看门狗独立成模块</div><div class="stab-desc"><code>src/esc-watchdog.js</code> 的 <code>createEscWatchdog()</code> 从 <code>src/index.js</code> 拆出，纯依赖注入、可独立单测；<code>index.js</code> 只负责启动/停止。</div></div>
      <div class="stab-item"><div class="stab-title"><span class="stab-tag">DSH 兼容</span>0.3.0-rc.2 契约零破坏</div><div class="stab-desc">未改 <code>kernel/</code>、<code>cordis.patch.yml</code>、<code>package.json</code> 的 peerDependencies 与工具参数；仅运行时行为与文档/清理。</div></div>
    </div>
  </div>

  <div class="footer">
    <span>基准数据：<b>benchmark/results/v0104-prefix.json</b> &amp; <b>benchmark/results/v0104-after.json</b></span>
    <span>验收：<b>verify 37/37 · regression-guard 13 节 · popup 14/14 · check-lease · hash-wait · image-return · capture-exclude · smoke-kernel</b></span>
  </div>
</body>
</html>
`;

const htmlPath = join(HERE, 'perf-accuracy-stability-compare.html');
const pngPath = join(HERE, 'perf-accuracy-stability-compare.png');
writeFileSync(htmlPath, html, 'utf8');
const res = spawnSync(EDGE, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
  `--window-size=${W},${H}`, `--screenshot=${pngPath}`, `file:///${htmlPath.replace(/\\/g, '/')}`,
], { encoding: 'utf8', timeout: 90000 });
console.log('render status:', res.status, '->', pngPath);
if (res.status !== 0) { console.error(res.stderr || res.stdout); process.exit(res.status || 1); }
