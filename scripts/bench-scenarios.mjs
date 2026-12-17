/**
 * Render the "实际使用场景速度对比" chart: 御屏 0.10.7 × 官方 Computer Use 0.3.0-rc.3.
 *
 * Every number comes from benchmark/results/scenarios-live-0107.json:
 *   - live tool timings measured in this session on a real custom-drawn WinForms window;
 *   - model round-trip samples from session event timestamps.
 * Derived end-to-end values are computed here (tool time + model rounds × median round-trip)
 * and clearly marked as derived in the chart footer.
 *
 * Usage: node scripts/bench-scenarios.mjs [--out-dir promo/out-compare]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const argOf = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const OUT_DIR = resolve(ROOT, argOf('--out-dir') || 'promo/out-compare');
const DATA = JSON.parse(readFileSync(join(ROOT, 'benchmark/results/scenarios-live-0107.json'), 'utf8'));
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const rt = DATA.environment.modelRoundTrip.medianSec; // seconds
const off = DATA.official;
const yp = DATA.yuping;
const reuse = DATA.reuse;

// Derived end-to-end seconds: measured tool milliseconds + required model rounds × median round-trip.
const derived = {
  wait: {
    officialSec: 2 * (off.getScreenshotMs / 1000 + rt), // see 处理中 (round 1) → screenshot again → 已完成 (round 2)
    yupingSec: reuse.waitTextMs / 1000,
    officialRounds: 2,
    yupingRounds: 0,
  },
  recheck: {
    officialSec: off.getScreenshotMs / 1000,
    yupingSec: reuse.secondParseMs / 1000,
    officialRoundsForText: 1,
    yupingRounds: 0,
  },
  poll: {
    officialSec: off.getScreenshotMs / 1000,
    yupingSec: reuse.hashPollMs / 1000,
  },
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pct = (a, b) => Math.round((a / b) * 1000) / 1000;
const fmtS = (s) => (s >= 10 ? `${s.toFixed(1)} s` : s >= 0.1 ? `${Math.round(s * 1000)} ms` : `${(s * 1000).toFixed(0)} ms`);

const scenario = ({ id, title, condition, officialHead, officialBody, yupingHead, yupingBody, officialSec, yupingSec, note, badge }) => `
  <div class="scenario">
    <div class="sc-head"><div class="sc-title">${esc(title)}</div><div class="sc-cond">${esc(condition)}</div></div>
    <div class="row off">
      <div class="who">官方版</div>
      <div class="desc"><div class="head">${esc(officialHead)}</div><div class="body">${esc(officialBody)}</div></div>
      <div class="track"><div class="bar" style="width:100%"></div></div>
      <div class="time">${fmtS(officialSec)}</div>
    </div>
    <div class="row ours">
      <div class="who">御屏</div>
      <div class="desc"><div class="head">${esc(yupingHead)}</div><div class="body">${esc(yupingBody)}</div></div>
      <div class="track"><div class="bar" style="width:${Math.max(1.2, Math.round(pct(yupingSec, officialSec) * 1000) / 10)}%"></div></div>
      <div class="time">${fmtS(yupingSec)}</div>
    </div>
    <div class="sc-foot"><span class="badge">${esc(badge)}</span><span class="note">${esc(note)}</span></div>
  </div>`;

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>御屏 ${esc(PKG.version)} × 官方 Computer Use · 实际使用场景速度对比</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:1600px;background:#080b10}
  body{font-family:"Microsoft YaHei UI","Segoe UI","PingFang SC",sans-serif;color:#e8edf5;padding:40px 52px 28px;background:#080b10}
  .kicker{font-size:17px;letter-spacing:3px;color:#8ea0b8;margin-bottom:12px}
  h1{font-size:44px;font-weight:800;letter-spacing:.5px;line-height:1.2}
  h1 em{font-style:normal;color:#7ee0b8}h1 .x{color:#5c6b80;margin:0 12px}h1 .off{color:#ffd08a}
  .sub{margin-top:10px;font-size:18px;color:#9fb0c6;line-height:1.5}
  .facts{display:flex;gap:12px;margin-top:16px;flex-wrap:wrap}
  .fact{border:1px solid #223243;border-radius:10px;padding:8px 14px;background:#0c131b;font-size:16px;color:#b8c9dc}
  .fact b{color:#e8f3ff}
  .scenario{margin-top:20px;border:1px solid #1d2b3a;border-radius:16px;background:#0b1118;padding:18px 24px 14px}
  .sc-head{display:flex;align-items:baseline;gap:16px}
  .sc-title{font-size:24px;font-weight:700}
  .sc-cond{font-size:16px;color:#8ea0b8}
  .row{display:grid;grid-template-columns:86px 520px 1fr 112px;gap:14px;align-items:center;margin-top:12px}
  .who{font-size:19px;font-weight:700}
  .row.off .who{color:#ffd08a}.row.ours .who{color:#7ee0b8}
  .desc .head{font-size:18px;font-weight:600}
  .desc .body{font-size:15px;color:#8ea0b8;margin-top:2px;line-height:1.4}
  .track{height:26px;background:#0e1721;border-radius:8px;overflow:hidden;display:flex;align-items:center}
  .bar{height:22px;border-radius:6px;min-width:5px}
  .row.off .bar{background:linear-gradient(90deg,#c76b55,#f0a184)}
  .row.ours .bar{background:linear-gradient(90deg,#2f8f6f,#7ee0b8)}
  .time{font-size:21px;font-weight:800;text-align:right;white-space:nowrap}
  .row.off .time{color:#ffcdbb}.row.ours .time{color:#c8f7e2}
  .sc-foot{margin-top:10px;display:flex;gap:14px;align-items:center;flex-wrap:wrap}
  .badge{font-size:16px;font-weight:700;color:#0b1118;background:#7ee0b8;border-radius:8px;padding:3px 12px}
  .note{font-size:15px;color:#8ea0b8;line-height:1.45}
  .parity{margin-top:20px;border:1px dashed #33485e;border-radius:16px;background:#0a1017;padding:16px 24px}
  .parity .pt{font-size:20px;font-weight:700;color:#cfe0f2}
  .parity .pd{font-size:16px;color:#9fb0c6;margin-top:6px;line-height:1.55}
  .parity b{color:#e8f3ff}
  footer{margin-top:16px;display:flex;justify-content:space-between;gap:24px;font-size:14.5px;color:#7d8ea4;line-height:1.55}
</style></head><body>
  <div class="kicker">御屏 · DSH-NATIVE-UIA &nbsp;/&nbsp; 实际使用场景速度对比</div>
  <h1>御屏 ${esc(PKG.version)}<span class="x">×</span><span class="off">官方 Computer Use 0.3.0-rc.3</span></h1>
  <div class="sub">本机真机执行：自绘「订单确认」窗口 1652×1128（WinForms OnPaint 画字，UIA 只见 7 行窗口外壳）· 官方路径 = 官方 <b>cua</b> 内核 API，御屏路径 = <b>computer_*</b> 工具 + 同一 <b>cua</b> 内核 API</div>
  <div class="facts">
    <div class="fact">实测：<b>getAccessibilityTree</b> ${off.getAccessibilityTreeMs} ms → ${off.treeLines} 行（业务文字 <b>${off.businessTextLines}</b> 行）</div>
    <div class="fact">实测：<b>cua screenshot</b> ${off.getScreenshotMs} ms（${off.dshMainWindow.size.replace('x', '×')} 主窗口 ${off.dshMainWindow.screenshotMs} ms）</div>
    <div class="fact">实测：<b>click</b> ${off.clickMs} ms（内核同一 API）</div>
    <div class="fact">本会话实测一次<b>模型往返</b>：中位 <b>${rt} s</b>（${DATA.environment.modelRoundTrip.samplesSec.join(' / ')} s，5 次）</div>
  </div>

  ${scenario({
    id: 'wait', title: '场景 A · 等界面出现「已完成」再继续',
    condition: '点击「确认提交」后约 1.2 s 状态变为「已完成」；从发起等待到确认完成',
    officialHead: '模型轮询：screenshot → 读图 → screenshot → 读图',
    officialBody: `官方无等待工具；每轮 ${off.getScreenshotMs} ms 截图 + 1 轮模型读图。先看到「处理中…」，下一轮才看到「已完成」→ ${derived.wait.officialRounds} 轮`,
    yupingHead: `computer_wait(until:"text", text:"已完成") 一次调用`,
    yupingBody: `${reuse.waitTextMs} ms 返回（含 ${reuse.waitTriggerMs} ms 触发等待）；轮询与判定全在工具内，0 额外模型轮`,
    officialSec: derived.wait.officialSec, yupingSec: derived.wait.yupingSec,
    badge: `约 ${Math.round(derived.wait.officialSec / derived.wait.yupingSec)}× 快`,
    note: `官方 ${fmtS(derived.wait.officialSec)} 为推算 = 2 × (${off.getScreenshotMs} ms 截图 + ${rt} s 模型往返)；御屏 ${fmtS(derived.wait.yupingSec)} 为工具实测。`,
  })}

  ${scenario({
    id: 'recheck', title: '场景 B · 画面没变，再确认一次同一条信息',
    condition: '同一个自绘窗口，第二次读取同一屏文字与坐标（相对第一次，无任何画面变化）',
    officialHead: `再 screenshot ${off.getScreenshotMs} ms，仍需 1 轮模型读图才能认字`,
    officialBody: '官方 getAccessibilityTree 只有窗口外壳（0 行业务文字）；没有缓存可复用，每次都得重新截图读数',
    yupingHead: `computer_parse 第二次：${reuse.secondParseMs} ms（像素哈希校验命中）`,
    yupingBody: `原生像素哈希与上次识别帧一致 → 直接返回同样的 ${yp.parseLines} 行文字 + px/rel 坐标；computer_find TTL 过期校验命中 ${reuse.findValidatedMs} ms`,
    officialSec: derived.recheck.officialSec, yupingSec: derived.recheck.yupingSec,
    badge: `工具耗时约 ${Math.round(derived.recheck.officialSec / derived.recheck.yupingSec)}× 快`,
    note: `官方 ${off.getScreenshotMs} ms 只是重新截图的工具耗时，要读出文字还得再加 1 轮模型读图（约 ${rt} s）。`,
  })}

  ${scenario({
    id: 'poll', title: '场景 C · 盯着窗口看它变没变（每轮画面未变时）',
    condition: '窗口静止时持续的「看一眼有没有变化」轮询（每次检查的代价）',
    officialHead: `每轮一次 cua screenshot ${off.getScreenshotMs} ms`,
    officialBody: '官方内核没有「只比帧是否变化」的轻量接口；要发现变化只能不断截图（再交给模型看）',
    yupingHead: `本轮只做原生像素哈希：${reuse.hashPollMs} ms`,
    yupingBody: 'computer_wait 内部：未变帧不编码 PNG、不 Base64、不 OCR；只有画面变了才走 OCR 判定文字条件',
    officialSec: derived.poll.officialSec, yupingSec: derived.poll.yupingSec,
    badge: `单轮约 ${Math.round(derived.poll.officialSec / derived.poll.yupingSec)}× 快`,
    note: `两者均为工具实测：官方 getScreenshot ${off.getScreenshotMs} ms；御屏 hashPollAvgMs ${reuse.hashPollMs} ms（benchmark/results/compare-summary.json）。`,
  })}

  <div class="parity">
    <div class="pt">持平项 · 可访问性正常的窗口：DSH 主窗口 1923×1234 读一次界面</div>
    <div class="pd">官方 <b>getAccessibilityTree</b> <b>${off.dshMainWindow.treeMs} ms</b>（${off.dshMainWindow.treeLines} 行）· <b>screenshot</b> <b>${off.dshMainWindow.screenshotMs} ms</b>；御屏内嵌同一 rc.3 内核与同一套 cua API，这类窗口两边耗时一致（不另测、不虚报）。
    另外，首次在自绘界面找「确认提交」按钮时：官方 getAccessibilityTree ${off.getAccessibilityTreeMs} ms（0 行业务文字）→ screenshot ${off.getScreenshotMs} ms → 模型目测坐标；御屏 computer_parse ${yp.parseMs} ms → ${yp.parseLines} 行文字 + 精确坐标（「确认提交」px=(${yp.foundConfirmAt.join(',')})）→ 点击成功，状态变为「${esc(yp.afterClickStatus)}」。两者都需要 1 轮模型处理，轮次相同；御屏工具侧多花约 ${Math.round((yp.parseMs - off.getAccessibilityTreeMs - off.getScreenshotMs))} ms，换来的是坐标由识别得出、无需视觉读图。</div>
  </div>

  <footer>
    <div>数据来源：本会话真机实测（benchmark/results/scenarios-live-0107.json）· 复用/等待/哈希数据来自 benchmark/results/reuse-0107.json、compare-summary.json（同机同窗基准）<br>官方版 = DSH 0.3.0-rc.3 安装包内的 @deepseek-ai/dsh-cua 0.3.0-rc.3（只注册 cua / cua_run_code）</div>
    <div style="text-align:right">脚本 scripts/bench-scenarios.mjs 由 JSON 计算生成 · ${esc(DATA.collectedAt)}<br>「场景 A/B/C 官方」为模型用官方 cua 工具轮询的实际用法；含模型的总时长按本会话实测中位 ${rt} s/轮 推算</div>
  </footer>
</body></html>`;

function findEdge() {
  return [process.env.EDGE_BIN, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find((p) => existsSync(p));
}

mkdirSync(OUT_DIR, { recursive: true });
const htmlPath = join(OUT_DIR, 'compare-scenarios.html');
const pngPath = join(OUT_DIR, 'compare-scenarios.png');
writeFileSync(htmlPath, html, 'utf8');

const edge = findEdge();
if (!edge) throw new Error('msedge.exe not found; set EDGE_BIN');
const H = 1420;
const res = spawnSync(edge, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--mute-audio',
  `--user-data-dir=${join(tmpdir(), 'yp-scenarios-chart-profile')}`, `--window-size=1600,${H}`,
  `--screenshot=${pngPath}`, pathToFileURL(htmlPath).href,
], { encoding: 'utf8', timeout: 60000, windowsHide: true });
if (res.error || res.status !== 0) throw new Error(`Edge screenshot failed: ${res.error?.message || res.stderr?.slice(-400)}`);
let waited = 0; let lastSize = -1;
while (waited < 15000) {
  if (existsSync(pngPath)) { const st = statSync(pngPath); if (st.size > 0 && st.size === lastSize) break; lastSize = st.size; }
  await new Promise((r) => setTimeout(r, 150)); waited += 150;
}
if (!existsSync(pngPath)) throw new Error('Edge did not produce the screenshot');

const summary = {
  generatedAt: new Date().toISOString(),
  title: '御屏 vs 官方 Computer Use · 实际使用场景速度对比',
  version: PKG.version,
  inputs: 'benchmark/results/scenarios-live-0107.json',
  derived,
  raw: { official: DATA.official, yuping: DATA.yuping, reuse: DATA.reuse, modelRoundTrip: DATA.environment.modelRoundTrip },
  outputs: { png: 'promo/out-compare/compare-scenarios.png', html: 'promo/out-compare/compare-scenarios.html' },
};
const summaryPath = OUT_DIR === resolve(ROOT, 'promo/out-compare')
  ? join(ROOT, 'benchmark', 'results', 'scenarios-summary-0107.json')
  : join(OUT_DIR, 'compare-scenarios-summary.json');
writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ png: pngPath, html: htmlPath, summary: summaryPath, derived }, null, 2));
