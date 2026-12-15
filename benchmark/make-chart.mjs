import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const EDGE = process.env.EDGE_BIN || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

const rows = [
  { label: '等待命中 → 紧接 find', old: 548, new: 0, unit: 'ms', note: '重抓 1→0 次，重 OCR 1→0 次' },
  { label: '整屏截图（热）', old: 667, new: 122, unit: 'ms', note: '冷启动首次 695ms（持平）' },
  { label: '整屏截图 + 全屏 OCR', old: 1980, new: 250, unit: 'ms', note: 'upscale 2→1，行数 19→18' },
  { label: '等待文字 computer_wait', old: 1660, new: 1452, unit: 'ms', note: '同窗 5 轮均值' },
  { label: '等待文字 computer_parse(waitText)', old: 1479, new: 1388, unit: 'ms', note: '同窗 5 轮均值' },
  { label: '相位扫描 waitText（7 相位均值）', old: 1128, new: 1009, unit: 'ms', note: '抓帧耗时主导，收益有限' },
  { label: '相位扫描 waitChanged（7 相位均值）', old: 947, new: 910, unit: 'ms', note: '画面未变只抓帧+哈希' },
];

const max = 2000;
const W = 1500;
const rowH = 92;
const top = 150;
const H = top + rows.length * rowH + 170;
const bar = (v, color) => Math.max(0, Math.round((v / max) * 760));
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#0d1117;color:#e6edf3;font-family:"Microsoft YaHei","Segoe UI",sans-serif;width:${W}px;height:${H}px}
.wrap{padding:36px 48px}
h1{font-size:30px;margin:0 0 6px;font-weight:700;letter-spacing:.5px}
.sub{font-size:15px;color:#8b949e;margin-bottom:22px}
.legend{display:flex;gap:24px;font-size:14px;margin-bottom:18px;color:#c9d1d9}
.dot{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:6px;vertical-align:-1px}
.row{height:${rowH}px;border-top:1px solid #21262d;padding-top:10px}
.lab{font-size:16px;color:#e6edf3;display:flex;justify-content:space-between}
.lab .note{color:#8b949e;font-size:13px}
.bars{display:flex;align-items:center;gap:10px;margin-top:6px}
.b{height:16px;border-radius:3px}
.oldb{background:#6e7681}.newb{background:#2f81f7}
.val{font-size:14px;font-variant-numeric:tabular-nums;color:#c9d1d9;min-width:70px}
.delta{font-size:13px;color:#3fb950;margin-left:4px}
.foot{margin-top:16px;font-size:13px;color:#8b949e;line-height:1.7}
</style></head><body><div class="wrap">
<h1>御屏 速度对比 · 0.9.9 → 优化版</h1>
<div class="sub">同一台机器（2560×1600，单屏）、同一真实窗口（HWND 1835026，1400×900）、同一脚本顺序 A/B；每项为多轮均值。原始数据见 benchmark/results/。</div>
<div class="legend"><span><i class="dot" style="background:#6e7681"></i>0.9.9</span><span><i class="dot" style="background:#2f81f7"></i>优化版</span><span style="color:#8b949e">条形长度 = 耗时（越短越好）</span></div>
${rows.map((r) => {
  const pct = r.old > 0 ? Math.round(((r.old - r.new) / r.old) * 100) : 0;
  return `<div class="row"><div class="lab"><span>${r.label}</span><span class="note">${r.note}</span></div>
<div class="bars"><div class="b oldb" style="width:${bar(r.old)}px"></div><span class="val">${r.old}ms</span></div>
<div class="bars"><div class="b newb" style="width:${Math.max(3, bar(r.new))}px"></div><span class="val">${r.new}ms</span><span class="delta">${pct > 0 ? '−' + pct + '%' : '0%'}</span></div></div>`;
}).join('\n')}
<div class="foot">注：等待类收益小于 150ms 间隔本身，因为每轮真实抓帧约 230ms、画面变化必须等到下一轮才被看到；<br>
最大且最稳的收益是「等待命中后的那一次 find」不再重抓重 OCR（0ms 返回，5/5 命中），以及热整屏截图。<br>
全屏 OCR 从 2x 降为 1x：三次实测均约 1230→250ms，但小字可能漏识别（如「豆包」），行数 19→18，可在 computer_screen 传 upscale:2 恢复。</div>
</div></body></html>`;
writeFileSync(join(HERE, 'speed-compare.html'), html);

const out = join(HERE, 'speed-compare.png');
const res = spawnSync(EDGE, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
  `--window-size=${W},${H}`, `--screenshot=${out}`, 'file:///' + join(HERE, 'speed-compare.html').replace(/\\/g, '/')], { encoding: 'utf8', timeout: 60000 });
console.log('exit', res.status, res.stderr?.split('\n').slice(-2).join(' '));
