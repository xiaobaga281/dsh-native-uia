/**
 * Real-machine A/B benchmark for v0.10.4 (Performance / Accuracy / Stability):
 * Spawns a temporary WinForms test window rendering English + CJK KNOWN_LABELS,
 * a wide-gap button pair ("确定" ... "取消"), and a flag-triggered label ("Loading..." / "SpeedReady").
 *
 * Usage:
 *   node benchmark/ab-v0104.mjs [output.json]   # default: benchmark/results/v0104-after.json
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT = resolve(ROOT, process.argv[2] || 'benchmark/results/v0104-after.json');
const FLAG = join(tmpdir(), `yp-ab-v0104-${process.pid}.flag`);
const TRIGGER_SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));

const KNOWN_EN = [
  'small8 Delta Echo Foxtrot',
  'small9 Golf Hotel India',
  'small10 Juliet Kilo Lima',
  'small11 Mike November Oscar',
  'small12 Papa Quebec Romeo',
  'small13 Sierra Tango Uniform',
  'small14 Victor Whiskey Xray',
  'small16 Yankee Zulu Bravo',
  'small18 Confirm Save Button 2026',
];
const KNOWN_ZH = [
  '文件传输助手',
  '设置 保存 取消 帮助',
  '文件 编辑 查看 窗口',
  '发送 图片 截图 表情',
];

const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();
function lev(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const cur = [i];
    for (let j = 1; j <= n; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
const sim = (a, b) => 1 - lev(norm(a), norm(b)) / Math.max(norm(a).length, norm(b).length, 1);

function scoreGroup(lines, labels) {
  let sum = 0;
  for (const label of labels) {
    let best = 0;
    for (const l of lines) {
      const s = sim(l.text, label);
      if (s > best) best = s;
    }
    sum += best;
  }
  return Number((sum / labels.length).toFixed(4));
}

const avg = (arr) => Math.round(arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length));
const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

function spawnBenchWindow() {
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class BenchDpi {
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
try { [void][BenchDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { try { [void][BenchDpi]::SetProcessDPIAware() } catch {} }
$trigger = '${FLAG.replace(/'/g, "''")}'
$f = New-Object System.Windows.Forms.Form
$f.Text = 'YuPing v0.10.4 Benchmark Window'
$f.ClientSize = New-Object System.Drawing.Size(1360, 860)
$f.StartPosition = 'Manual'; $f.Left = 80; $f.Top = 60
$f.BackColor = [System.Drawing.Color]::White
$f.ShowInTaskbar = $false

$addLbl = {
  param($text, $pt, $x, $y, $bold)
  $l = New-Object System.Windows.Forms.Label
  $l.Text = $text
  $style = if ($bold) { [System.Drawing.FontStyle]::Bold } else { [System.Drawing.FontStyle]::Regular }
  $l.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', $pt, $style)
  $l.ForeColor = [System.Drawing.Color]::FromArgb(20, 24, 31)
  $l.AutoSize = $true; $l.Left = $x; $l.Top = $y
  $f.Controls.Add($l)
  return $l
}

$y = 26
$en = @(
  @{t='small8 Delta Echo Foxtrot'; pt=8},
  @{t='small9 Golf Hotel India'; pt=9},
  @{t='small10 Juliet Kilo Lima'; pt=10},
  @{t='small11 Mike November Oscar'; pt=11},
  @{t='small12 Papa Quebec Romeo'; pt=12},
  @{t='small13 Sierra Tango Uniform'; pt=13},
  @{t='small14 Victor Whiskey Xray'; pt=14},
  @{t='small16 Yankee Zulu Bravo'; pt=16},
  @{t='small18 Confirm Save Button 2026'; pt=18}
)
foreach ($item in $en) {
  [void](& $addLbl $item.t $item.pt 36 $y $false)
  $y += [int]($item.pt * 2.5 + 10)
}

[void](& $addLbl '文件传输助手' 14 36 470 $true)
[void](& $addLbl '设置 保存 取消 帮助' 13 36 520 $false)
[void](& $addLbl '文件 编辑 查看 窗口' 13 36 565 $false)
[void](& $addLbl '发送 图片 截图 表情' 13 36 610 $false)

# Wide-gap same-row buttons (must split into 2 distinct boxes, not 1 merged line)
[void](& $addLbl '确定保存' 14 40 690 $true)
[void](& $addLbl '取消操作' 14 820 690 $true)

# Exact-match ranking test row vs substring distractors
[void](& $addLbl '确认提交订单详情' 14 640 120 $false)
[void](& $addLbl '提交' 14 640 170 $true)

# Dynamic wait label
$dyn = & $addLbl 'Loading...' 22 640 280 $true
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 35
$timer.Add_Tick({
  $exists = Test-Path -LiteralPath $trigger
  if ($exists -and $dyn.Text -ne 'SpeedReady') { $dyn.Text = 'SpeedReady' }
  elseif (-not $exists -and $dyn.Text -ne 'Loading...') { $dyn.Text = 'Loading...' }
})
$timer.Start()

$f.Add_Shown({ [Console]::Out.WriteLine('HWND=' + $f.Handle.ToInt64()); [Console]::Out.Flush() })
$kill = New-Object System.Windows.Forms.Timer
$kill.Interval = 300000
$kill.Add_Tick({ $kill.Stop(); $f.Close() })
$kill.Start()
[void]$f.ShowDialog()
`;
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buf = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch {}
      rejectPromise(new Error(`bench window timeout: ${err}`));
    }, 15000);
    proc.stderr.on('data', (d) => { err += d.toString('utf8'); });
    proc.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const m = buf.match(/HWND=(\d+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        setTimeout(() => resolvePromise({ hwnd: Number(m[1]), proc }), 350);
      }
    });
    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPromise(new Error(`bench window exited (${code}): ${err}`));
      }
    });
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
const vision = new VisionDaemon();
const dataDir = mkdtempSync(join(tmpdir(), 'yp-v0104-bench-'));
const defs = {};
const ctx = {
  get: (name) => (name === 'cuaAccess' ? { authorizeWindowRead: async () => ({ id: 'bench', name: 'BenchApp' }) } : undefined),
  tools: { register: (def) => { defs[def.name] = def; return () => {}; } },
};
const disposeTools = registerYupingTools(ctx, { vision, store: { step: () => {} }, dataDir });
const execution = { agent: { id: 'bench-s1' } };

const resetFlag = async () => {
  if (existsSync(FLAG)) unlinkSync(FLAG);
  await TRIGGER_SLEEP(250);
};
const armFlag = (atMs) => setTimeout(() => { try { writeFileSync(FLAG, '1'); } catch {} }, atMs);

const tw = await spawnBenchWindow();
const HWND = String(tw.hwnd);

try {
  // Warm up daemons once for steady-state timings, but also record cold first WGC grab separately
  const wgcColdT0 = Date.now();
  const wgcCold = await vision.captureWindow(tw.hwnd, { maxDim: 1200 });
  const wgcColdMs = Date.now() - wgcColdT0;
  if (!wgcCold.ok) throw new Error(`wgcCold failed: ${wgcCold.error}`);

  const wgc1200Ms = [];
  const wgc1600Ms = [];
  const wgcHashMs = [];
  let lastHash = wgcCold.hash ?? null;
  for (let i = 0; i < 5; i += 1) {
    const t0 = Date.now();
    const r = await vision.captureWindow(tw.hwnd, { maxDim: 1200 });
    wgc1200Ms.push(Date.now() - t0);
    if (r.hash) lastHash = r.hash;
  }
  for (let i = 0; i < 5; i += 1) {
    const t0 = Date.now();
    await vision.captureWindow(tw.hwnd, { maxDim: 1600 });
    wgc1600Ms.push(Date.now() - t0);
  }
  for (let i = 0; i < 5; i += 1) {
    const t0 = Date.now();
    await vision.captureWindow(tw.hwnd, { maxDim: 1200, expectedHash: lastHash });
    wgcHashMs.push(Date.now() - t0);
  }

  // OCR benchmark (warm ocr.exe, 5 repeats at 1440 and 1600)
  await vision.ocrBase64(wgcCold.pngBase64, { lang: 'auto', upscale: 2 }); // warm engine
  const cap1440 = await vision.captureWindow(tw.hwnd, { maxDim: 1440 });
  const cap1600 = await vision.captureWindow(tw.hwnd, { maxDim: 1600 });

  const ocr1440Ms = [];
  let lastOcr1440 = null;
  for (let i = 0; i < 5; i += 1) {
    const t0 = Date.now();
    lastOcr1440 = await vision.ocrBase64(cap1440.pngBase64, { lang: 'auto', upscale: 2 });
    ocr1440Ms.push(Date.now() - t0);
  }
  const ocr1600Ms = [];
  let lastOcr1600 = null;
  for (let i = 0; i < 5; i += 1) {
    const t0 = Date.now();
    lastOcr1600 = await vision.ocrBase64(cap1600.pngBase64, { lang: 'auto', upscale: 2 });
    ocr1600Ms.push(Date.now() - t0);
  }

  const lines1600 = lastOcr1600?.lines ?? [];
  const cjkExact = lines1600.some((l) => l.text === '文件传输助手');
  const cjkSpaced = lines1600.some((l) => /文\s+件\s+传/.test(l.text));
  const confirmBoxes = lines1600.filter((l) => l.text.includes('确定保存'));
  const cancelBoxes = lines1600.filter((l) => l.text.includes('取消操作'));
  const sameLineMerged = lines1600.some((l) => l.text.includes('确定保存') && l.text.includes('取消操作'));
  const buttonSplitAccurate = confirmBoxes.length > 0 && cancelBoxes.length > 0 && !sameLineMerged;

  // End-to-end tool chains
  vision.invalidateCache();
  const parseChainMs = [];
  const findAfterParseMs = [];
  let parseFindCacheHits = 0;
  for (let i = 0; i < 3; i += 1) {
    vision.invalidateCache();
    const p0 = Date.now();
    await defs.computer_parse.execute({ appHandle: 'h', windowId: HWND }, execution);
    parseChainMs.push(Date.now() - p0);
    const f0 = Date.now();
    const found = await defs.computer_find.execute({ appHandle: 'h', windowId: HWND, query: '提交' }, execution);
    findAfterParseMs.push(Date.now() - f0);
    if (found.includes('缓存命中')) parseFindCacheHits += 1;
  }

  const annotateChainMs = [];
  const findAfterAnnotateMs = [];
  let annotateFindCacheHits = 0;
  for (let i = 0; i < 3; i += 1) {
    vision.invalidateCache();
    const a0 = Date.now();
    await defs.computer_annotate.execute({ appHandle: 'h', windowId: HWND }, execution);
    annotateChainMs.push(Date.now() - a0);
    const f0 = Date.now();
    const found = await defs.computer_find.execute({ appHandle: 'h', windowId: HWND, query: '提交' }, execution);
    findAfterAnnotateMs.push(Date.now() - f0);
    if (found.includes('缓存命中')) annotateFindCacheHits += 1;
  }

  // Exact-match ranking check
  const findRankOut = await defs.computer_find.execute({ appHandle: 'h', windowId: HWND, query: '提交', fresh: true }, execution);
  const rankLines = findRankOut.split(/\r?\n/).filter((l) => l.startsWith('#'));
  const exactFirst = rankLines[0]?.includes('"提交"') === true;

  // Wait chains (600ms trigger)
  const waitMs = [];
  for (let i = 0; i < 3; i += 1) {
    await resetFlag();
    const timer = armFlag(600);
    const t0 = Date.now();
    const out = await defs.computer_wait.execute({ appHandle: 'h', windowId: HWND, until: 'text', text: 'SpeedReady', timeoutMs: 8000 }, execution);
    waitMs.push(Date.now() - t0);
    clearTimeout(timer);
    if (!out.includes('SpeedReady')) throw new Error(`computer_wait missed SpeedReady: ${out}`);
  }
  const parseWaitMs = [];
  for (let i = 0; i < 3; i += 1) {
    await resetFlag();
    const timer = armFlag(600);
    const t0 = Date.now();
    const out = await defs.computer_parse.execute({ appHandle: 'h', windowId: HWND, waitText: 'SpeedReady', waitTimeoutMs: 8000 }, execution);
    parseWaitMs.push(Date.now() - t0);
    clearTimeout(timer);
    if (!out.includes('SpeedReady')) throw new Error(`computer_parse(waitText) missed SpeedReady: ${out}`);
  }

  const report = {
    capturedAt: new Date().toISOString(),
    version: pkg.version,
    window: { hwnd: tw.hwnd, w: wgcCold.width, h: wgcCold.height },
    wgc: {
      cold1200Ms: wgcColdMs,
      warm1200AvgMs: avg(wgc1200Ms),
      warm1200MedMs: median(wgc1200Ms),
      warm1200Samples: wgc1200Ms,
      warm1600AvgMs: avg(wgc1600Ms),
      warm1600MedMs: median(wgc1600Ms),
      warm1600Samples: wgc1600Ms,
      hashPollAvgMs: avg(wgcHashMs),
      hashPollSamples: wgcHashMs,
    },
    ocr: {
      ocr1440AvgMs: avg(ocr1440Ms),
      ocr1440MedMs: median(ocr1440Ms),
      ocr1440Samples: ocr1440Ms,
      ocr1600AvgMs: avg(ocr1600Ms),
      ocr1600MedMs: median(ocr1600Ms),
      ocr1600Samples: ocr1600Ms,
      enSimilarity1600: scoreGroup(lines1600, KNOWN_EN),
      zhSimilarity1600: scoreGroup(lines1600, KNOWN_ZH),
      cjkExact,
      cjkSpaced,
      buttonSplitAccurate,
      sampleCjkLine: lines1600.find((l) => l.text.includes('文件') && l.text.includes('助手'))?.text ?? '',
      sampleButtons: [...confirmBoxes, ...cancelBoxes].map((b) => ({ text: b.text, cx: b.cx, cy: b.cy, w: b.w })),
    },
    tools: {
      parseSingleAvgMs: avg(parseChainMs),
      findAfterParseAvgMs: avg(findAfterParseMs),
      parseFindCacheHits,
      annotateSingleAvgMs: avg(annotateChainMs),
      findAfterAnnotateAvgMs: avg(findAfterAnnotateMs),
      annotateFindCacheHits,
      exactFirst,
      rankTop2: rankLines.slice(0, 2),
      waitTextAvgMs: avg(waitMs),
      waitTextSamples: waitMs,
      parseWaitTextAvgMs: avg(parseWaitMs),
      parseWaitTextSamples: parseWaitMs,
    },
  };

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  disposeTools();
  vision.dispose();
  try { tw.proc.kill(); } catch {}
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { if (existsSync(FLAG)) unlinkSync(FLAG); } catch {}
}
process.exit(0);
