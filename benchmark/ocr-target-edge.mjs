/**
 * OCR target-long-edge A/B benchmark (task-19).
 *
 * Spawns a temporary WinForms window with the known small English / CJK labels from ab-v0104.mjs,
 * captures it with wgc.exe at maxDim=1440 and maxDim=1600, then alternates the new and old
 * upscale-ceiling settings (DSH_NATIVE_UIA_OCR_MAX_EDGE=2048 vs =0, upscale=2, lang=auto) for
 * every capture and records timing, line counts, known-label similarity, per-line text agreement
 * and bbox deltas.
 *
 * Usage:
 *   node benchmark/ocr-target-edge.mjs [output.json]
 *   default output: benchmark/results/ocr-target-edge-0107.json
 *
 * Env knobs (optional, for re-running on other hosts):
 *   OCR_TARGET_EDGE_REPEATS=6      paired repeats per setting per image
 *   OCR_TARGET_EDGE_DEFAULT=2048   new setting value
 *   OCR_TARGET_EDGE_OLD=0          old behaviour (engine MaxImageDimension)
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, homedir, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT = resolve(ROOT, process.argv[2] || 'benchmark/results/ocr-target-edge-0107.json');
const OCR_EXE = join(ROOT, 'worker', 'bin', 'ocr.exe');
const WGC_FALLBACK = join(ROOT, 'worker', 'bin', 'wgc.exe');
const STAGED_WGC = join(homedir(), '.dsh', 'native-uia', 'bin', 'wgc.exe');
const REPEATS = Math.max(5, Number(process.env.OCR_TARGET_EDGE_REPEATS || 6));
const NEW_EDGE = String(process.env.OCR_TARGET_EDGE_DEFAULT || 2048);
const OLD_EDGE = String(process.env.OCR_TARGET_EDGE_OLD || 0);
const MAX_DIMS = [1440, 1600];
const LANG = 'auto';
const UPSCALE = 2;
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, n = 2) => Number(Number(v).toFixed(n));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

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

/** Mean of each known label's best normalized-Levenshtein similarity to any recognized line. */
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

const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  if (!s.length) return 0;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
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
$f = New-Object System.Windows.Forms.Form
$f.Text = 'YuPing OCR Target Edge Benchmark Window'
$f.ClientSize = New-Object System.Drawing.Size(1640, 980)
$f.StartPosition = 'Manual'; $f.Left = 25; $f.Top = 20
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

# Right column filler so the wider 1640px client looks like a populated window
[void](& $addLbl '截图 标注 表格 识别' 13 1100 120 $false)
[void](& $addLbl '窗口 截图 位置 尺寸' 13 1100 180 $false)
[void](& $addLbl '窗口尺寸 1680 1100' 11 1100 240 $false)
[void](& $addLbl 'Clipboard Paste Ready' 10 1100 300 $false)
[void](& $addLbl 'Loading...' 22 640 280 $true)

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
        setTimeout(() => resolvePromise({ hwnd: Number(m[1]), proc }), 400);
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

function resolveWgc() {
  if (existsSync(STAGED_WGC)) return { path: STAGED_WGC, source: 'staged' };
  // The repo copy carries a Low Mandatory Level label, so run a Medium-IL temp copy instead.
  const dir = join(tmpdir(), `yp-ocr-edge-wgc-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'wgc.exe');
  writeFileSync(path, readFileSync(WGC_FALLBACK));
  return { path, source: 'temp-copy' };
}

function captureWindow(wgcPath, hwnd, maxDim) {
  const r = spawnSync(wgcPath, [String(hwnd), String(maxDim), '8000'], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 128 * 1024 * 1024,
  });
  if (r.error) throw new Error(`wgc spawn failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`wgc exit ${r.status}: ${(r.stderr || '').slice(0, 500)}`);
  const line = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  let j;
  try { j = JSON.parse(line); } catch { throw new Error(`wgc bad json: ${line.slice(0, 300)}`); }
  if (!j.ok) throw new Error(`wgc failed: ${j.code || ''} ${j.error || ''}`);
  return j;
}

function mkDaemon(exe, env) {
  const proc = spawn(exe, ['--daemon'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  let buf = '';
  let err = '';
  let closed = null;
  const waiters = [];
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      const w = waiters.shift();
      if (w) w.resolve(line);
    }
  });
  proc.stderr.on('data', (d) => { err += d; });
  proc.on('exit', (code) => {
    closed = new Error(`ocr daemon exited (${code}): ${err.slice(0, 500)}`);
    for (const w of waiters.splice(0)) w.reject(closed);
  });
  const nextLine = () => new Promise((resolveLine, rejectLine) => {
    if (closed) { rejectLine(closed); return; }
    waiters.push({ resolve: resolveLine, reject: rejectLine });
  });
  const startTimeout = setTimeout(() => {
    for (const w of waiters.splice(0)) w.reject(new Error(`ocr daemon ready timeout: ${err.slice(0, 500)}`));
  }, 30000);
  const ready = nextLine().finally(() => clearTimeout(startTimeout));

  return {
    proc,
    env,
    ready: async () => {
      const line = await ready;
      let j;
      try { j = JSON.parse(line); } catch { throw new Error(`ocr ready bad json: ${line.slice(0, 200)}`); }
      if (j.ok !== true || j.ready !== true) throw new Error(`ocr daemon not ready: ${line.slice(0, 200)}`);
      return j;
    },
    /** Send one protocol line and resolve with the parsed reply plus wall-clock round-trip ms. */
    ask: async (line) => {
      const t0 = performance.now();
      const reply = nextLine();
      proc.stdin.write(`${line}\n`);
      const out = await reply;
      const ms = performance.now() - t0;
      let j;
      try { j = JSON.parse(out); } catch { throw new Error(`ocr bad json: ${out.slice(0, 300)}`); }
      if (j.ok !== true) throw new Error(`ocr failed: ${j.error || out.slice(0, 300)}`);
      return { ms, json: j };
    },
    stop: () => {
      try { proc.stdin.write('QUIT\n'); } catch {}
      setTimeout(() => { try { proc.kill(); } catch {} }, 1500).unref();
      try { proc.stdout.destroy(); } catch {}
    },
  };
}

/** One recognized request reduced to what the benchmark compares. */
function summarize(json, ms) {
  const lines = Array.isArray(json.lines) ? json.lines : [];
  return {
    ms: round(ms, 1),
    lineCount: lines.length,
    en: scoreGroup(lines, KNOWN_EN),
    zh: scoreGroup(lines, KNOWN_ZH),
    scale: Number(json.scale),
    scaler: String(json.scaler ?? ''),
    lang: String(json.lang ?? ''),
    lines,
  };
}

function aggregate(runs) {
  const msList = runs.map((r) => r.ms);
  const linesList = runs.map((r) => r.lineCount);
  const enList = runs.map((r) => r.en);
  const zhList = runs.map((r) => r.zh);
  return {
    runs: runs.map((r) => ({ ms: r.ms, lineCount: r.lineCount, en: r.en, zh: r.zh })),
    runsMs: msList,
    medianMs: round(median(msList), 1),
    meanMs: round(mean(msList), 1),
    minMs: round(Math.min(...msList), 1),
    maxMs: round(Math.max(...msList), 1),
    lineCounts: linesList,
    lineCountMedian: median(linesList),
    lineCountMin: Math.min(...linesList),
    lineCountMax: Math.max(...linesList),
    enSimilarityRuns: enList,
    zhSimilarityRuns: zhList,
    enSimilarityMedian: round(median(enList), 4),
    enSimilarityMean: round(mean(enList), 4),
    enSimilarityMin: Math.min(...enList),
    enSimilarityMax: Math.max(...enList),
    zhSimilarityMedian: round(median(zhList), 4),
    zhSimilarityMean: round(mean(zhList), 4),
    zhSimilarityMin: Math.min(...zhList),
    zhSimilarityMax: Math.max(...zhList),
    scale: runs[0]?.scale ?? null,
    scaler: runs[0]?.scaler ?? '',
    lang: runs[0]?.lang ?? '',
    scalesSeen: [...new Set(runs.map((r) => r.scale))],
  };
}

function bboxOf(l) {
  return { x: l.x, y: l.y, w: l.w, h: l.h };
}
function bboxDiff(oldLines, newLines) {
  const n = Math.min(oldLines.length, newLines.length);
  let sx = 0; let sy = 0; let sw = 0; let sh = 0; let mx = 0; let my = 0; let mw = 0; let mh = 0;
  let iouSum = 0; let centerSum = 0; let textEqual = 0;
  for (let i = 0; i < n; i += 1) {
    const a = bboxOf(oldLines[i]);
    const b = bboxOf(newLines[i]);
    const dx = Math.abs(b.x - a.x); const dy = Math.abs(b.y - a.y);
    const dw = Math.abs(b.w - a.w); const dh = Math.abs(b.h - a.h);
    sx += dx; sy += dy; sw += dw; sh += dh;
    mx = Math.max(mx, dx); my = Math.max(my, dy); mw = Math.max(mw, dw); mh = Math.max(mh, dh);
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    const inter = ix * iy;
    const union = a.w * a.h + b.w * b.h - inter;
    iouSum += union > 0 ? inter / union : 1;
    centerSum += Math.hypot((b.x + b.w / 2) - (a.x + a.w / 2), (b.y + b.h / 2) - (a.y + a.h / 2));
    if (norm(a.text) === norm(b.text)) textEqual += 1;
  }
  const d = n || 1;
  return {
    pairs: n,
    meanAbsDelta: { x: round(sx / d, 2), y: round(sy / d, 2), w: round(sw / d, 2), h: round(sh / d, 2) },
    maxAbsDelta: { x: mx, y: my, w: mw, h: mh },
    meanIoU: round(iouSum / d, 4),
    meanCenterDeltaPx: round(centerSum / d, 2),
    textEqualPairs: textEqual,
  };
}

function textAgreement(oldLines, newLines, oldText, newText) {
  const maxCount = Math.max(oldLines.length, newLines.length, 1);
  let orderEq = 0;
  const n = Math.min(oldLines.length, newLines.length);
  for (let i = 0; i < n; i += 1) if (norm(oldLines[i].text) === norm(newLines[i].text)) orderEq += 1;

  // Order-insensitive multiset match: consume one new line per exact (normalized) old line.
  const pool = newLines.map((l) => norm(l.text));
  let multiset = 0;
  for (const l of oldLines) {
    const k = pool.indexOf(norm(l.text));
    if (k >= 0) { pool.splice(k, 1); multiset += 1; }
  }

  let bestSimSum = 0;
  for (const l of oldLines) {
    let best = 0;
    for (const m of newLines) { const s = sim(l.text, m.text); if (s > best) best = s; }
    bestSimSum += best;
  }

  return {
    oldLineCount: oldLines.length,
    newLineCount: newLines.length,
    orderSensitiveExactRate: round(orderEq / maxCount, 4),
    multisetExactRate: round(multiset / maxCount, 4),
    meanLineBestSimilarity: round(bestSimSum / Math.max(oldLines.length, 1), 4),
    fullTextSimilarity: round(sim(oldText, newText), 4),
  };
}

function compareSettings(oldAgg, newAgg) {
  const oldLast = oldAgg.last;
  const newLast = newAgg.last;
  const oldLines = oldLast.lines;
  const newLines = newLast.lines;
  const oldText = oldLines.map((l) => l.text).join('\n');
  const newText = newLines.map((l) => l.text).join('\n');
  return {
    speedupMedianPct: round(((oldAgg.medianMs - newAgg.medianMs) / oldAgg.medianMs) * 100, 1),
    speedupMeanPct: round(((oldAgg.meanMs - newAgg.meanMs) / oldAgg.meanMs) * 100, 1),
    enSimilarityDelta: round(newAgg.enSimilarityMedian - oldAgg.enSimilarityMedian, 4),
    zhSimilarityDelta: round(newAgg.zhSimilarityMedian - oldAgg.zhSimilarityMedian, 4),
    lineCountDelta: newAgg.lineCountMedian - oldAgg.lineCountMedian,
    text: textAgreement(oldLines, newLines, oldText, newText),
    bbox: bboxDiff(oldLines, newLines),
  };
}

function gateFor(entry) {
  const SIM_NOISE = 0.005;
  const MIN_SPEEDUP = 15;
  const o = entry.old;
  const n = entry.new;
  const c = entry.compare;
  const enOk = n.enSimilarityMedian >= o.enSimilarityMedian - SIM_NOISE;
  const zhOk = n.zhSimilarityMedian >= o.zhSimilarityMedian - SIM_NOISE;
  const linesOk = n.lineCountMedian >= o.lineCountMedian && n.lineCountMin >= o.lineCountMin;
  const speedOk = c.speedupMedianPct >= MIN_SPEEDUP;
  return {
    enSimilarityOk: enOk,
    zhSimilarityOk: zhOk,
    lineCountOk: linesOk,
    speedupOk: speedOk,
    passed: enOk && zhOk && linesOk && speedOk,
    detail: {
      enMedianNew: n.enSimilarityMedian,
      enMedianOld: o.enSimilarityMedian,
      zhMedianNew: n.zhSimilarityMedian,
      zhMedianOld: o.zhSimilarityMedian,
      lineCountNewMin: n.lineCountMin,
      lineCountOldMin: o.lineCountMin,
      speedupMedianPct: c.speedupMedianPct,
      similarityNoise: SIM_NOISE,
      minSpeedupPct: MIN_SPEEDUP,
    },
  };
}

// ---------------------------------------------------------------------------------------------
const startedAt = new Date().toISOString();
const tmpDir = mkdtempSync(join(tmpdir(), 'yp-ocr-target-edge-'));
let tw = null;
let daemons = [];
const cleanupDirs = [tmpDir];

try {
  for (const p of [OCR_EXE, WGC_FALLBACK]) {
    if (!existsSync(p)) throw new Error(`missing ${p}`);
  }
  const wgc = resolveWgc();
  const ocrStat = statSync(OCR_EXE);
  const wgcHash = sha256(readFileSync(wgc.path));

  tw = await spawnBenchWindow();
  const captures = {};
  const captureMeta = {};
  for (const maxDim of MAX_DIMS) {
    const cap = captureWindow(wgc.path, tw.hwnd, maxDim);
    const png = Buffer.from(cap.pngBase64, 'base64');
    const pngPath = join(tmpDir, `wgc-${maxDim}.png`);
    writeFileSync(pngPath, png);
    captures[String(maxDim)] = cap.pngBase64;
    captureMeta[String(maxDim)] = {
      requestedMaxDim: maxDim,
      width: cap.width,
      height: cap.height,
      nativeWidth: cap.nativeWidth,
      nativeHeight: cap.nativeHeight,
      scaleMode: cap.scaleMode,
      rect: cap.rect,
      bytes: png.length,
      sha256: sha256(png),
      pngPath,
    };
    console.log(`captured maxDim=${maxDim}: ${cap.width}x${cap.height} (native ${cap.nativeWidth}x${cap.nativeHeight}) ${png.length} bytes`);
  }
  if (MAX_DIMS.some((d) => captureMeta[String(d)].width !== d)) {
    console.warn('warning: captured width does not equal requested maxDim for every capture:',
      MAX_DIMS.map((d) => `${d}->${captureMeta[String(d)].width}`).join(', '));
  }

  const envNew = { ...process.env, DSH_NATIVE_UIA_OCR_MAX_EDGE: NEW_EDGE };
  const envOld = { ...process.env, DSH_NATIVE_UIA_OCR_MAX_EDGE: OLD_EDGE };
  const envDefault = { ...process.env };
  delete envDefault.DSH_NATIVE_UIA_OCR_MAX_EDGE;

  const newDaemon = mkDaemon(OCR_EXE, envNew);
  const oldDaemon = mkDaemon(OCR_EXE, envOld);
  daemons = [newDaemon, oldDaemon];
  await Promise.all([newDaemon.ready(), oldDaemon.ready()]);

  const results = {};
  for (const maxDim of MAX_DIMS) {
    const b64 = captures[String(maxDim)];
    const line = `B64|${LANG}|${UPSCALE}|${b64}`;
    // Untimed warm-up on this image for both processes.
    await oldDaemon.ask(line);
    await newDaemon.ask(line);
    const runs = { old: [], new: [] };
    for (let r = 0; r < REPEATS; r += 1) {
      const order = r % 2 === 0
        ? [['new', newDaemon], ['old', oldDaemon]]
        : [['old', oldDaemon], ['new', newDaemon]];
      for (const [key, d] of order) {
        const { ms, json } = await d.ask(line);
        runs[key].push(summarize(json, ms));
      }
    }
    const agg = {};
    for (const key of ['old', 'new']) {
      const a = aggregate(runs[key]);
      a.last = runs[key][runs[key].length - 1];
      agg[key] = a;
    }
    const entry = {
      png: { width: captureMeta[String(maxDim)].width, height: captureMeta[String(maxDim)].height, sha256: captureMeta[String(maxDim)].sha256 },
      settings: {
        old: { env: `DSH_NATIVE_UIA_OCR_MAX_EDGE=${OLD_EDGE}`, upscale: UPSCALE, lang: LANG },
        new: { env: `DSH_NATIVE_UIA_OCR_MAX_EDGE=${NEW_EDGE}`, upscale: UPSCALE, lang: LANG },
      },
      repeats: REPEATS,
      old: agg.old,
      new: agg.new,
    };
    entry.compare = compareSettings(entry.old, entry.new);
    results[String(maxDim)] = entry;
    console.log(`done maxDim=${maxDim}: old med ${entry.old.medianMs}ms -> new med ${entry.new.medianMs}ms (${entry.compare.speedupMedianPct}% faster), lines ${entry.old.lineCountMedian}->${entry.new.lineCountMedian}, en ${entry.old.enSimilarityMedian}->${entry.new.enSimilarityMedian}, zh ${entry.old.zhSimilarityMedian}->${entry.new.zhSimilarityMedian}`);
  }

  for (const d of daemons) d.stop();
  daemons = [];

  // Verify the unset-env default lands on the same realized scale as the explicit new setting.
  const defaultDaemon = mkDaemon(OCR_EXE, envDefault);
  daemons = [defaultDaemon];
  await defaultDaemon.ready();
  const defaultCheck = {};
  for (const maxDim of MAX_DIMS) {
    const line = `B64|${LANG}|${UPSCALE}|${captures[String(maxDim)]}`;
    await defaultDaemon.ask(line); // warm-up, untimed
    const { ms, json } = await defaultDaemon.ask(line);
    const s = summarize(json, ms);
    const newLast = results[String(maxDim)].new.last;
    defaultCheck[String(maxDim)] = {
      env: 'unset',
      scale: s.scale,
      scaler: s.scaler,
      msSingleSample: s.ms,
      lineCount: s.lineCount,
      en: s.en,
      zh: s.zh,
      sameRealizedScaleAsExplicitNew: s.scale === newLast.scale && s.scaler === newLast.scaler,
      sameLineTextsAsExplicitNew: JSON.stringify(s.lines.map((l) => l.text)) === JSON.stringify(newLast.lines.map((l) => l.text)),
    };
  }
  defaultDaemon.stop();
  daemons = [];

  const gatePerSize = {};
  for (const maxDim of MAX_DIMS) gatePerSize[String(maxDim)] = gateFor(results[String(maxDim)]);
  const gatePass = MAX_DIMS.every((d) => gatePerSize[String(d)].passed);

  const report = {
    benchmark: 'ocr-target-edge',
    task: 'task-19',
    startedAt,
    finishedAt: new Date().toISOString(),
    host: {
      platform: process.platform,
      release: release(),
      node: process.version,
      logicalProcessors: cpus().length,
      cpu: cpus()[0]?.model ?? '',
    },
    config: {
      ocrExe: OCR_EXE,
      ocrExeBytes: ocrStat.size,
      ocrExeSha256: sha256(readFileSync(OCR_EXE)),
      wgcExe: wgc.path,
      wgcSource: wgc.source,
      wgcExeSha256: wgcHash,
      lang: LANG,
      upscale: UPSCALE,
      repeats: REPEATS,
      envVar: 'DSH_NATIVE_UIA_OCR_MAX_EDGE',
      newEnvValue: NEW_EDGE,
      oldEnvValue: OLD_EDGE,
      thresholds: { similarityNoise: 0.005, minSpeedupPct: 15 },
    },
    testWindow: {
      kind: 'WinForms 1640x980 client, white background, Microsoft YaHei UI; ab-v0104 label layout plus right-column filler',
      hwnd: tw.hwnd,
      nativeCapture: captureMeta[String(MAX_DIMS[0])].nativeWidth + 'x' + captureMeta[String(MAX_DIMS[0])].nativeHeight,
    },
    captures: captureMeta,
    results,
    defaultCheck,
    gate: {
      perSize: gatePerSize,
      passed: gatePass,
      passedSizes: MAX_DIMS.filter((d) => gatePerSize[String(d)].passed),
      decision: gatePass ? `default ${NEW_EDGE} (old behaviour stays reachable with ${'DSH_NATIVE_UIA_OCR_MAX_EDGE=0'})` : `keep old default (env ${'DSH_NATIVE_UIA_OCR_MAX_EDGE'} still accepted)`,
    },
    notes: [
      'Old setting = DSH_NATIVE_UIA_OCR_MAX_EDGE=0 -> OcrEngine.MaxImageDimension; new setting = 2048 -> OcrTargetMaxEdge().',
      `On this host a separate WinRT probe returned OcrEngine.MaxImageDimension=10000, and the old setting's reply scale is ${results[String(MAX_DIMS[0])].old.scale} at 1440 / ${results[String(MAX_DIMS[1])].old.scale} at 1600: old realizes the full requested 2x (2880 / 3200 px wide), not a 2600 px ceiling. New realizes scale ${results[String(MAX_DIMS[0])].new.scale} / ${results[String(MAX_DIMS[1])].new.scale} (2048 px long edge).`,
      'New and old run in separate resident --daemon processes with that env fixed at spawn; requests alternate order per repeat (new/old then old/new) to balance load drift.',
      'Timing is the wall-clock round trip of one B64|auto|2|<png> line on a warmed daemon (engine already loaded, one untimed warm-up on the same image).',
      'Realized scale comes from the OCR reply: new = min(2, 2048/srcLongEdge) rounded to %.2f, old = min(2, MaxImageDimension/srcLongEdge).',
      'Known labels and similarity (1 - normalized Levenshtein) are the ab-v0104.mjs ones; EN uses 9 labels, ZH uses 4 labels.',
      'Text agreement compares the last recorded result of each setting: order-sensitive exact rate = equal normalized texts at the same index / max(line counts); multiset rate ignores order; bbox deltas are per index-aligned line in source-image pixels.',
      'Gate: median EN and ZH similarity of new >= old - 0.005, new median & min line count >= old, median speedup >= 15%, on BOTH 1440 and 1600 captures.',
    ],
  };

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);

  // ----- printed summary ---------------------------------------------------------------------
  console.log('\n=== OCR target long edge A/B (task-19) ===');
  console.log(`ocr.exe sha256 ${report.config.ocrExeSha256.slice(0, 16)}… (${ocrStat.size} bytes), wgc ${wgc.source}`);
  for (const maxDim of MAX_DIMS) {
    const e = results[String(maxDim)];
    console.log(`\n[${maxDim}] ${e.png.width}x${e.png.height}`);
    for (const key of ['old', 'new']) {
      const a = e[key];
      console.log(`  ${key.padEnd(3)} env=${key === 'new' ? NEW_EDGE : OLD_EDGE} scale=${a.scale} scaler=${a.scaler} | median ${a.medianMs} ms mean ${a.meanMs} ms | lines ${a.lineCounts.join('/')} | EN ${a.enSimilarityMedian} (${a.enSimilarityRuns.join('/')}) | ZH ${a.zhSimilarityMedian} (${a.zhSimilarityRuns.join('/')})`);
    }
    const c = e.compare;
    console.log(`  => speedup med ${c.speedupMedianPct}% mean ${c.speedupMeanPct}% | dEN ${c.enSimilarityDelta} dZH ${c.zhSimilarityDelta} dLines ${c.lineCountDelta}`);
    console.log(`     text agreement: order-sensitive ${c.text.orderSensitiveExactRate} multiset ${c.text.multisetExactRate} meanBestSim ${c.text.meanLineBestSimilarity} fullText ${c.text.fullTextSimilarity}`);
    console.log(`     bbox: meanAbs ${JSON.stringify(c.bbox.meanAbsDelta)} maxAbs ${JSON.stringify(c.bbox.maxAbsDelta)} meanIoU ${c.bbox.meanIoU} meanCenterDelta ${c.bbox.meanCenterDeltaPx}px`);
    const g = gatePerSize[String(maxDim)];
    console.log(`     gate: EN ${g.enSimilarityOk} ZH ${g.zhSimilarityOk} lines ${g.lineCountOk} speed ${g.speedupOk} => ${g.passed ? 'PASS' : 'FAIL'}`);
  }
  for (const maxDim of MAX_DIMS) {
    const d = defaultCheck[String(maxDim)];
    console.log(`default(unset) @${maxDim}: scale=${d.scale} scaler=${d.scaler} sameAsExplicitNew=${d.sameRealizedScaleAsExplicitNew} sameLineTexts=${d.sameLineTextsAsExplicitNew}`);
  }
  console.log(`\nGATE: ${gatePass ? 'PASS' : 'FAIL'} -> ${report.gate.decision}`);
  console.log(`wrote ${OUT}`);
} finally {
  for (const d of daemons) { try { d.stop(); } catch {} }
  if (tw) { try { tw.proc.kill(); } catch {} }
  for (const dir of cleanupDirs) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
}
process.exit(0);
