/**
 * Real-machine benchmark for the 0.10.7 latency paths that the micro benchmark cannot show:
 *   1. second `computer_parse` on an unchanged window (native pixel-hash validated cache);
 *   2. `computer_find` after the short-TTL cache expired, window unchanged (validated cache)
 *      versus the full path (`fresh: true`, what the pre-0.10.7 default did);
 *   3. the first OCR call of a fresh daemon: cold helpers versus `prewarm()`.
 *
 * Every "before" number is either measured on the legacy code path in the same run
 * (`fresh: true` / sequential calls / a cold daemon) or derived from it; no number is hard-coded.
 *
 * Usage: node benchmark/reuse-0107.mjs [output.json]
 *   default: %TEMP%/yp-bench/after-extra.json
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUT = resolve(process.argv[2] || join(tmpdir(), 'yp-bench', 'after-extra.json'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n) => Math.round(n);

function spawnBenchWindow() {
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$f = New-Object System.Windows.Forms.Form
$f.Text = 'YuPing Reuse 0.10.7 Bench Window'
$f.ClientSize = New-Object System.Drawing.Size(1360, 860)
$f.StartPosition = 'Manual'; $f.Left = 80; $f.Top = 60
$f.BackColor = [System.Drawing.Color]::White
$f.ShowInTaskbar = $false
$add = {
  param($text, $pt, $x, $y, $bold)
  $l = New-Object System.Windows.Forms.Label
  $l.Text = $text
  $style = if ($bold) { [System.Drawing.FontStyle]::Bold } else { [System.Drawing.FontStyle]::Regular }
  $l.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', $pt, $style)
  $l.ForeColor = [System.Drawing.Color]::FromArgb(20, 24, 31)
  $l.AutoSize = $true; $l.Left = $x; $l.Top = $y
  $f.Controls.Add($l)
}
$y = 26
foreach ($item in @(
  @{t='small8 Delta Echo Foxtrot'; pt=8}, @{t='small9 Golf Hotel India'; pt=9},
  @{t='small10 Juliet Kilo Lima'; pt=10}, @{t='small11 Mike November Oscar'; pt=11},
  @{t='small12 Papa Quebec Romeo'; pt=12}, @{t='small13 Sierra Tango Uniform'; pt=13},
  @{t='small14 Victor Whiskey Xray'; pt=14}, @{t='small16 Yankee Zulu Bravo'; pt=16},
  @{t='small18 Confirm Save Button 2026'; pt=18}
)) { & $add $item.t $item.pt 36 $y $false; $y += [int]($item.pt * 2.5 + 10) }
& $add '文件传输助手' 14 36 470 $true
& $add '设置 保存 取消 帮助' 13 36 520 $false
& $add '文件 编辑 查看 窗口' 13 36 565 $false
& $add '发送 图片 截图 表情' 13 36 610 $false
& $add '确定保存' 14 40 690 $true
& $add '取消操作' 14 820 690 $true
& $add '确认提交订单详情' 14 640 120 $false
& $add '提交' 14 640 170 $true
$f.Add_Shown({ [Console]::Out.WriteLine('HWND=' + $f.Handle.ToInt64()); [Console]::Out.Flush() })
[void]$f.ShowDialog()
`;
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => { if (settled) return; settled = true; try { proc.kill(); } catch { } rejectPromise(new Error(`bench window timeout: ${err}`)); }, 15000);
    proc.stderr.on('data', (d) => { err += d.toString('utf8'); });
    proc.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const m = buf.match(/HWND=(\d+)/);
      if (m && !settled) { settled = true; clearTimeout(timer); setTimeout(() => resolvePromise({ hwnd: Number(m[1]), proc }), 350); }
    });
    proc.on('exit', (code) => { if (!settled) { settled = true; clearTimeout(timer); rejectPromise(new Error(`bench window exited (${code}): ${err}`)); } });
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'dsh-stub://tools') return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
    return nextLoad(url, context);
  },
});

const { VisionDaemon } = await import('../src/vision-daemon.js');
const { registerYupingTools } = await import('../src/yuping-tools.js');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const avg = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] ?? 0; };

const vision = new VisionDaemon();
const dataDir = mkdtempSync(join(tmpdir(), 'yp-reuse-bench-'));
const defs = {};
const ctx = {
  get: (name) => (name === 'cuaAccess' ? { authorizeWindowRead: async () => ({ id: 'bench', name: 'BenchApp' }) } : undefined),
  tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
};
const disposeTools = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
const execution = { agent: { id: 'reuse-bench' } };
let HWND = '';
const parse = (extra = {}) => defs.computer_parse.execute({ appHandle: 'h', windowId: HWND, ...extra }, execution);
const find = (extra = {}) => defs.computer_find.execute({ appHandle: 'h', windowId: HWND, query: '提交', ...extra }, execution);

let tw = null;
try {
  tw = await spawnBenchWindow();
  HWND = String(tw.hwnd);

  // Warm the residents once so every measured round starts with ready daemons.
  await parse();

  // 1) second computer_parse on an unchanged window
  const parseFirst = [];
  const parseSecond = [];
  let parseSecondHit = true;
  for (let i = 0; i < 3; i += 1) {
    vision.invalidateCache();
    let t = Date.now();
    await parse();
    parseFirst.push(Date.now() - t);
    t = Date.now();
    const second = await parse();
    parseSecond.push(Date.now() - t);
    if (!second.includes('OCR 解析')) parseSecondHit = false;
  }

  // 2) computer_find after the 3s TTL expired, unchanged window
  const findFull = [];
  const findValidated = [];
  let validatedReported = 0;
  for (let i = 0; i < 3; i += 1) {
    let t = Date.now();
    await find({ fresh: true }); // what 0.10.6 did after every TTL expiry
    findFull.push(Date.now() - t);
    await sleep(3200);
    t = Date.now();
    const out = await find();
    findValidated.push(Date.now() - t);
    if (out.includes('像素哈希')) validatedReported += 1;
  }

  // 3) first OCR call of a fresh daemon: cold helpers vs prewarm()-ed helpers
  const coldFirst = [];
  const prewarmedFirst = [];
  for (let i = 0; i < 2; i += 1) {
    const cold = new VisionDaemon();
    let t = Date.now();
    const c = await cold.captureAndOcr(tw.hwnd, { maxDim: 1440, lang: 'auto', upscale: 2, useCache: false, captureTimeoutMs: 8000, ocrTimeoutMs: 15000 });
    coldFirst.push(Date.now() - t);
    assert(c.ok, `cold first call failed: ${c.error}`);
    cold.dispose();
    await sleep(200);

    const warm = new VisionDaemon();
    warm.prewarm();
    await Promise.allSettled([warm.wgc.start(), warm.ocr.start()]);
    await sleep(120);
    t = Date.now();
    const w = await warm.captureAndOcr(tw.hwnd, { maxDim: 1440, lang: 'auto', upscale: 2, useCache: false, captureTimeoutMs: 8000, ocrTimeoutMs: 15000 });
    prewarmedFirst.push(Date.now() - t);
    assert(w.ok, `prewarmed first call failed: ${w.error}`);
    warm.dispose();
    await sleep(200);
  }

  const scenarios = [
    {
      id: 'repeat-parse-unchanged',
      label: 'computer_parse 二次调用（画面未变）',
      unit: 'ms',
      before: round(avg(parseFirst)),
      after: round(avg(parseSecond)),
      note: '改进前：每次全量抓帧+OCR重算；改进后：原生像素哈希确认与上次识别帧一致，直接复用缓存 OCR',
    },
    {
      id: 'find-after-ttl',
      label: 'computer_find（TTL 过期·画面未变）',
      unit: 'ms',
      before: round(avg(findFull)),
      after: round(avg(findValidated)),
      note: '改进前：缓存过期后重新抓帧+OCR（同 fresh:true）；改进后：哈希校验一致即命中缓存',
    },
    {
      id: 'prewarmed-first-parse',
      label: '激活后首次 OCR（含助手冷启动）',
      unit: 'ms',
      before: round(avg(coldFirst)),
      after: round(avg(prewarmedFirst)),
      note: '改进前：首次调用才拉起 wgc/ocr 并加载 WinRT 引擎；改进后：插件激活时后台预热，首次调用直接可用',
    },
  ];

  const report = {
    capturedAt: new Date().toISOString(),
    version: pkg.version,
    window: { hwnd: tw.hwnd },
    raw: {
      repeatParse: { firstMs: parseFirst, secondMs: parseSecond, secondReturnedOcr: parseSecondHit },
      find: { freshFullMs: findFull, expiredValidatedMs: findValidated, validatedReported },
      coldStart: { coldFirstMs: coldFirst, prewarmedFirstMs: prewarmedFirst },
    },
    extra: {
      scenarios,
      notes: '同机同窗实测（benchmark/reuse-0107.mjs）。改进前数值取自同一轮内的旧路径等价调用（fresh:true / 未预热冷启动），非历史引用。并发单飞合并自 0.10.5 起已存在，不属于 0.10.7 的改进，因此不列入本对比。',
    },
    summary: { generatedAt: new Date().toISOString(), scenarios },
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  // Keep the machine-readable copy next to the other benchmark results.
  const resultsPath = join(ROOT, 'benchmark', 'results', 'reuse-0107.json');
  writeFileSync(resultsPath, `${JSON.stringify(report, null, 2)}\n`);
  for (const s of scenarios) console.log(`${s.label}: ${s.before} ms -> ${s.after} ms (${round((1 - s.after / s.before) * 100)}% faster)`);
  console.log(`written: ${OUT}`);
  console.log(`written: ${resultsPath}`);
  if (!parseSecondHit || validatedReported !== 3) {
    throw new Error(`unexpected tool output: parseSecondHit=${parseSecondHit} validatedReported=${validatedReported}`);
  }
} finally {
  disposeTools();
  vision.dispose();
  try { tw?.proc.kill(); } catch { /* already gone */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* optional */ }
}
process.exit(0);
