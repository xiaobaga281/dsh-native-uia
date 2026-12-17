/**
 * Render "御屏 0.10.7 vs 官方 Computer Use 0.3.0-rc.3" comparison chart.
 *
 * Inputs (measured, not hard-coded):
 *   - benchmark/results/compare-summary.json  (御屏 0.10.7 latency after the 0.10.7 run)
 *   - benchmark/results/reuse-0107.json       (cache reuse / prewarm scenarios)
 * Facts about the official plugin are verified by reading the DSH 0.3.0-rc.3 install:
 *   @deepseek-ai/dsh-cua 0.3.0-rc.3 registers only `cua` and `cua_run_code`;
 *   @deepseek-ai/dsh-cua-windows 0.3.0-rc.3 is the same kernel family 御屏 embeds.
 * The official plugin has no OCR / annotate / wait / frame-cache tools, so those rows carry
 * "官方版：无此工具" instead of invented official numbers.
 *
 * Usage: node scripts/bench-vs-official.mjs [--out-dir promo/out-compare]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const argOf = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const OUT_DIR = resolve(ROOT, argOf('--out-dir') || 'promo/out-compare');
const LATEST = JSON.parse(readFileSync(join(ROOT, 'benchmark/results/compare-summary.json'), 'utf8'));
const REUSE = JSON.parse(readFileSync(join(ROOT, 'benchmark/results/reuse-0107.json'), 'utf8'));
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const ms = (n) => `${Math.round(n)} ms`;
const latency = Object.fromEntries((LATEST.latency || []).map((r) => [r.id, r]));
const reuseAfter = Object.fromEntries((REUSE.extra?.scenarios || []).map((s) => [s.id, s.after]));
const correctness = Object.fromEntries((LATEST.correctness || []).map((r) => [r.id, r.after]));
const e2e = LATEST.after || {};

const ours = {
  version: PKG.version,
  parseMs: latency['tools.parseSingleAvgMs']?.after,
  annotateMs: latency['tools.annotateSingleAvgMs']?.after,
  findValidatedMs: reuseAfter['find-after-ttl'],
  parseRepeatMs: reuseAfter['repeat-parse-unchanged'],
  waitTextMs: latency['tools.waitTextAvgMs']?.after,
  parseWaitMs: latency['tools.parseWaitTextAvgMs']?.after,
  concurrent3Ms: reuseAfter['three-concurrent-ocr'],
  coldFirstMs: reuseAfter['prewarmed-first-parse'],
  readiness: {
    exactFirst: correctness['tools.exactFirst'],
    cjkExact: correctness['ocr.cjkExact'],
    buttonSplitAccurate: correctness['ocr.buttonSplitAccurate'],
  },
};
const official = {
  name: '@deepseek-ai/dsh-cua',
  version: '0.3.0-rc.3',
  kernel: '@deepseek-ai/dsh-cua-windows 0.3.0-rc.3',
  tools: ['cua', 'cua_run_code'],
  hasOcrTools: false,
  sharedMethods: 25,
  representedMethods: ['getState', 'screenshot', 'click', 'typeText', 'invoke', 'drag', 'scroll', 'launchApp', 'performAction'],
};

const rows = [
  { label: 'computer_parse 单次', sub: 'WGC 抓帧 + WinRT OCR → 文本与坐标', value: ours.parseMs },
  { label: 'computer_annotate 单次', sub: '抓帧 + OCR + Set-of-Mark 画框存图', value: ours.annotateMs },
  { label: 'computer_parse 二次调用', sub: '画面未变 · 像素哈希校验命中缓存', value: ours.parseRepeatMs },
  { label: 'computer_find（TTL 过期）', sub: '画面未变 · 像素哈希校验命中缓存', value: ours.findValidatedMs },
  { label: 'computer_wait 文本命中', sub: '含约 600 ms 的等待触发时间', value: ours.waitTextMs },
  { label: 'computer_parse(waitText) 命中', sub: '含约 600 ms 的等待触发时间', value: ours.parseWaitMs },
];
const maxMs = Math.max(...rows.map((r) => r.value), 1);
const barPct = (v) => Math.max(1.2, Math.round((v / maxMs) * 1000) / 10);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const rowHtml = rows.map((r) => `
      <div class="row">
        <div class="lab"><div class="name">${esc(r.label)}</div><div class="sub">${esc(r.sub)}</div></div>
        <div class="track"><div class="bar" style="width:${barPct(r.value)}%"></div><span class="val">${ms(r.value)}</span></div>
        <div class="none">官方版：无此工具</div>
      </div>`).join('');

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>御屏 ${esc(ours.version)} × 官方 Computer Use ${esc(official.version)}</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:1600px;background:#080b10}
  body{font-family:"Microsoft YaHei UI","Segoe UI","PingFang SC",sans-serif;color:#e8edf5;padding:44px 52px 30px;background:#080b10}
  .top{display:flex;justify-content:space-between;align-items:flex-start;gap:24px}
  .kicker{font-size:17px;letter-spacing:3px;color:#8ea0b8;margin-bottom:14px}
  .kicker b{color:#8fd6ff;font-weight:600}
  h1{font-size:52px;font-weight:800;letter-spacing:1px;line-height:1.2}
  h1 em{font-style:normal;color:#7ee0b8}
  h1 .x{color:#5c6b80;font-weight:500;margin:0 14px}
  h1 .off{color:#ffd08a}
  .sub{margin-top:12px;font-size:19px;color:#9fb0c6}
  .kpi{min-width:230px;border:1px solid #26384a;border-radius:16px;padding:16px 22px;background:#0c1219;text-align:right}
  .kpi .t{font-size:16px;color:#8ea0b8}
  .kpi .n{font-size:40px;font-weight:800;color:#7ee0b8;line-height:1.15;margin-top:4px}
  .kpi .s{font-size:15px;color:#8ea0b8;margin-top:2px}
  .card{margin-top:22px;border:1px solid #1d2b3a;border-radius:18px;background:#0b1118;padding:22px 26px 20px}
  .card h2{font-size:24px;font-weight:700;display:flex;align-items:baseline;gap:14px}
  .card h2 small{font-size:16px;font-weight:400;color:#8ea0b8}
  .chips{display:flex;flex-wrap:wrap;gap:9px;margin-top:14px}
  .chip{font-size:16px;padding:5px 12px;border-radius:8px;border:1px solid #2b4258;background:#0f1822;color:#bcd2e8}
  .chip.more{border-style:dashed;color:#8ea0b8}
  .eq{display:grid;grid-template-columns:140px 1fr 150px;gap:14px;align-items:center;margin-top:14px}
  .eq .who{font-size:19px;font-weight:700}
  .eq .who.off{color:#ffd08a}.eq .who.ours{color:#7ee0b8}
  .eq .line{height:16px;border-radius:8px;background:linear-gradient(90deg,#5a6b80,#8ea0b8)}
  .eq .line.o{background:linear-gradient(90deg,#2f8f6f,#7ee0b8)}
  .eq .tag{font-size:16px;color:#9fb0c6;text-align:right}
  .hint{margin-top:12px;font-size:16px;color:#8ea0b8}
  .legend{float:right;font-size:16px;color:#8ea0b8;font-weight:400}
  .row{display:grid;grid-template-columns:330px 1fr 190px;gap:16px;align-items:center;margin-top:15px}
  .row .name{font-size:20px;font-weight:700}
  .row .sub{font-size:15px;color:#8ea0b8;margin-top:3px}
  .track{position:relative;height:30px;display:flex;align-items:center;background:#0e1721;border-radius:8px;overflow:visible}
  .bar{height:22px;border-radius:6px;background:linear-gradient(90deg,#2f8f6f,#7ee0b8);min-width:6px}
  .val{margin-left:10px;font-size:19px;font-weight:700;color:#d9f7ea;white-space:nowrap}
  .none{font-size:15px;text-align:center;padding:6px 8px;border-radius:8px;border:1px dashed #6b4a44;color:#f0a898;background:#1a1113;white-space:nowrap}
  .task{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-top:14px}
  .col{border-radius:12px;padding:16px 18px;border:1px solid #2a2019;background:#14100c}
  .col.ours{border-color:#1c3a31;background:#0b1714}
  .col .h{font-size:19px;font-weight:700;margin-bottom:8px}
  .col.off .h{color:#ffd08a}.col.ours .h{color:#7ee0b8}
  .col p{font-size:16px;line-height:1.55;color:#b8c7d9}
  .col code{font-family:"Cascadia Mono",Consolas,monospace;font-size:15px;color:#d6e7f8}
  footer{margin-top:18px;display:flex;justify-content:space-between;gap:20px;font-size:15px;color:#7d8ea4;line-height:1.5}
</style></head><body>
  <div class="top">
    <div>
      <div class="kicker">御屏 · DSH-NATIVE-UIA &nbsp;/&nbsp; 与官方 Computer Use 对比</div>
      <h1>御屏 ${esc(ours.version)}<span class="x">×</span><span class="off">官方 Computer Use ${esc(official.version)}</span></h1>
      <div class="sub">同机同窗真机实测 · 官方版只提供 2 个通用工具；御屏内嵌同一 rc.3 内核，另加 8 个 computer_* 增益工具</div>
    </div>
    <div class="kpi"><div class="t">内核同源</div><div class="n">rc.3</div><div class="s">官方 cua · cua-windows</div></div>
  </div>

  <div class="card">
    <h2>① 共享内核：核心操控性能与官方一致 <small>御屏内嵌官方 0.3.0-rc.3 内核（cua + cua-windows），不替换、不代理官方工具</small></h2>
    <div class="chips">
      ${official.representedMethods.map((m) => `<span class="chip">${esc(m)}</span>`).join('')}
      <span class="chip more">… 共 ${official.sharedMethods} 个原生方法，同一份官方内核与原生助手执行</span>
    </div>
    <div class="eq">
      <div class="who off">官方 cua</div><div class="line"></div><div class="tag">同一实现 · 同性能</div>
    </div>
    <div class="eq">
      <div class="who ours">御屏 cua</div><div class="line o"></div><div class="tag">同一实现 · 同性能</div>
    </div>
    <div class="hint">官方版与御屏的窗口状态 / 截图 / 点击 / 输入走同一内核源码；御屏只在稀疏 UIA 树时自动追加 OCR 补充（可用 DSH_NATIVE_UIA_AUTO_OCR=0 关闭）。</div>
  </div>

  <div class="card">
    <h2>② 御屏增益工具实测延迟 <span class="legend">官方版：无 OCR / 标注 / 缓存 / 等待类工具（经安装包核对，仅 cua 与 cua_run_code）</span></h2>
    ${rowHtml}
  </div>

  <div class="card">
    <h2>③ 同一任务：在自绘窗口上把屏幕文字变成可点击坐标</h2>
    <div class="task">
      <div class="col off"><div class="h">官方版：<code>cua screenshot</code> → 模型视读 → 点击</div>
        <p>没有本地 OCR 与文本坐标工具。截图交给模型视觉读图，自估坐标再点击：多一步视觉推理，坐标是估的，不是识别出来的。</p></div>
      <div class="col ours"><div class="h">御屏：<code>computer_parse</code> 1 次调用 = ${ms(ours.parseMs)}</div>
        <p>后台 WGC 抓帧 + 本地 WinRT OCR，一次返回每行文字的 <code>px=(x,y)</code> 与 <code>rel=(rx,ry)</code>，可直接用于点击。</p></div>
    </div>
  </div>

  <footer>
    <div>数据来源：御屏 ${esc(ours.version)} 实测 <b>benchmark/results/compare-summary.json</b>、<b>reuse-0107.json</b>（2026-12-17 · 同机同窗 1364×907）<br>官方版：DSH 0.3.0-rc.3 安装包内 @deepseek-ai/dsh-cua 0.3.0-rc.3（仅注册 cua / cua_run_code）</div>
    <div style="text-align:right">脚本 scripts/bench-vs-official.mjs 由真实 JSON 计算生成<br>正确性：exactFirst=${String(ours.readiness.exactFirst)} · cjkExact=${String(ours.readiness.cjkExact)} · buttonSplit=${String(ours.readiness.buttonSplitAccurate)}</div>
  </footer>
</body></html>`;

function findEdge() {
  const candidates = [
    process.env.EDGE_BIN,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p));
}

const htmlPath = join(OUT_DIR, 'compare-official.html');
const pngPath = join(OUT_DIR, 'compare-official.png');
const summaryPath = OUT_DIR === resolve(ROOT, 'promo/out-compare')
  ? join(ROOT, 'benchmark', 'results', 'compare-official.json')
  : join(OUT_DIR, 'compare-official-summary.json');
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(htmlPath, html, 'utf8');

const edge = findEdge();
if (!edge) throw new Error('msedge.exe not found; set EDGE_BIN');
const profileDir = join(tmpdir(), 'yp-official-chart-profile');
rmSync(pngPath, { force: true });
const res = spawnSync(edge, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--mute-audio',
  `--user-data-dir=${profileDir}`, '--window-size=1600,1210',
  `--screenshot=${pngPath}`, pathToFileURL(htmlPath).href,
], { encoding: 'utf8', timeout: 60000, windowsHide: true });
if (res.error || res.status !== 0) throw new Error(`Edge screenshot failed: ${res.error?.message || res.stderr?.slice(-400)}`);
let waited = 0;
let lastSize = -1;
while (waited < 15000) {
  if (existsSync(pngPath)) {
    const st = statSync(pngPath);
    if (st.size > 0 && st.size === lastSize) break;
    lastSize = st.size;
  }
  await new Promise((r) => setTimeout(r, 150));
  waited += 150;
}
if (!existsSync(pngPath)) throw new Error('Edge did not produce the screenshot');

const summary = {
  generatedAt: new Date().toISOString(),
  title: '御屏 vs 官方 Computer Use',
  ours: { name: PKG.name, version: ours.version, kernel: '0.3.0-rc.3 (embedded official kernel)', tools: 10, ...ours },
  official: { ...official },
  rows: rows.map((r) => ({ ...r, unit: 'ms', officialEquivalent: null, officialNote: '官方版无对应工具' })),
  notes: '官方版没有 OCR/标注/缓存/等待工具，相关行不绘制虚构的官方数值；核心 cua 方法由同一官方 rc.3 内核源码与原生助手执行，性能一致。',
  outputs: { png: 'promo/out-compare/compare-official.png', html: 'promo/out-compare/compare-official.html' },
};
writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ png: pngPath, html: htmlPath, summary: summaryPath, rows: rows.map((r) => `${r.label}: ${r.value} ms`) }, null, 2));
