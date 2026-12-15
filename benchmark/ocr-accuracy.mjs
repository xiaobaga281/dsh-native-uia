// Accuracy + cost gate for the OCR upscale path: legacy GDI+ upscale (PNG re-encode & re-decode)
// vs WinRT decode-time scaling (BitmapTransform / BitmapInterpolationMode.Fant).
//
// worker/bin/ocr.cs exposes both paths and switches with DSH_NATIVE_UIA_OCR_SCALE=legacy|winrt;
// with the variable unset it runs `auto`, which honours the shipped accuracy gate. This script
// spawns three resident daemons of the SAME exe (legacy / winrt / auto) and feeds them the same
// real window images, so the comparison isolates the scaler instead of the build.
//
// Per tier it reports: similarity of the 9 known English labels (normalized Levenshtein, best line
// per label) and of the 4 known Chinese labels, line/word counts, wall-clock ms, and the mean
// centre offset of each label box versus the legacy path (coordinate fidelity).
//
// Shipped policy (mirror of WinRtScaleAutoBands in ocr.cs):
//   unset / auto -> GDI+ path for upscale > 1 on window-sized images (1440 / 1600 / 1928 keep the
//                   pre-0.10 behaviour); decoder scaling only in the bands that measured a pass,
//                   currently just full-desktop captures (>= 2500 long edge).
//   =winrt       -> force decode-time scaling everywhere (fast, less accurate on small text)
//   =legacy      -> force the GDI+ baseline
//   upscale 1    -> neither path scales, so the recognized text must be byte-identical.
// The per-tier `winrtGate` still scores the opt-in path against the tolerances below so a later
// tuning attempt can be judged in one run:
//   -0.01 for long edge <= 1600 (1440 / 1600 window captures)
//   -0.02 for long edge >  1600 (native-size window captures, full-desktop 2560)
// The script's own pass/fail (exit code) tracks the SHIPPED policy: for every tier `auto` must pick
// the scaler `autoScalerFor(longEdge)` predicts and reproduce that path's text exactly.
//
// Usage:
//   node benchmark/ocr-accuracy.mjs [HWND] [options]
//   node benchmark/ocr-accuracy.mjs --png %TEMP%\shot.png        # replay a saved capture
//
// Options:
//   --hwnd <n>        window handle to capture (default: positional arg, else HWND parsed from
//                     %TEMP%\yp-accuracy-window.out written by benchmark-style test windows)
//   --png <file>      measure one saved PNG instead of capturing
//   --repeats <n>     repeats per (path, upscale) cell, default 3
//   --out <file>      JSON report path, default benchmark/results/ocr-accuracy.json
//   --exe <file>      ocr.exe to measure, default worker/bin/ocr.exe
//   --tiers a,b,c     subset of w1440,w1600,native,screen2560
//   --no-screen       skip the full-desktop 2560 tier
//   --lang <tag>      OCR language, default auto
//   --keep-png        keep the captured tier PNGs next to the report
//
// The similarity metric needs a window that renders KNOWN_LABELS (see the test-window scripts in the
// task notes). With any other window the script still reports timings and line counts, but prints a
// warning and marks the similarity columns as not comparable.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { VisionDaemon } from '../src/vision-daemon.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const DEFAULT_EXE = join(ROOT, 'worker', 'bin', 'ocr.exe');
const DEFAULT_OUT = join(HERE, 'results', 'ocr-accuracy.json');
const HWND_OUT_FILE = join(tmpdir(), 'yp-accuracy-window.out');

/**
 * Long-edge bands, [min, max] inclusive, where `auto` may scale in the decoder.
 * Mirror of WinRtScaleAutoBands in worker/bin/ocr.cs — keep the two in sync.
 */
const WINRT_SCALE_AUTO_BANDS = [[2500, Number.POSITIVE_INFINITY]];
/** Which scaler the shipped `auto` policy must pick for this source image. */
function autoScalerFor(longEdge) {
  for (const [min, max] of WINRT_SCALE_AUTO_BANDS) {
    if (longEdge >= min && longEdge <= max) return 'winrt';
  }
  return 'gdi';
}
/** Allowed similarity loss for small (<= 1600 long edge) captures. */
const TOL_SMALL = 0.01;
/** Allowed similarity loss for native-size (>= 1928) captures. */
const TOL_NATIVE = 0.02;
/** Long edge above which the native tolerance applies. */
const NATIVE_LONG_EDGE = 1600;

/** Labels rendered by the graded test window; keep in sync with the window script. */
const KNOWN_LABELS = {
  en: [
    'small8 Delta Echo Foxtrot',
    'small9 Golf Hotel India',
    'small10 Juliet Kilo Lima',
    'small11 Mike November Oscar',
    'small12 Papa Quebec Romeo',
    'small13 Sierra Tango Uniform',
    'small14 Victor Whiskey Xray',
    'small16 Yankee Zulu Bravo',
    'small18 Confirm Save Button 2026',
  ],
  zh: ['设置 保存 取消 帮助', '文件 编辑 查看 窗口', '发送 图片 截图 表情', '微信 文件传输助手'],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();

/** Levenshtein distance (two-row) — small strings only, so cost is irrelevant. */
function lev(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    const cur = new Array(n + 1);
    cur[0] = i;
    for (let j = 1; j <= n; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

const similarity = (a, b) => 1 - lev(norm(a), norm(b)) / Math.max(norm(a).length, norm(b).length, 1);

/** Box centre of a recognized line; ocr.exe reports x/y/w/h (cx/cy only exist after the daemon layer). */
function centerOf(line) {
  if (!line) return { cx: null, cy: null };
  if (Number.isFinite(line.cx) && Number.isFinite(line.cy)) {
    return { cx: Math.round(line.cx), cy: Math.round(line.cy) };
  }
  return {
    cx: Math.round(Number(line.x ?? 0) + Number(line.w ?? 0) / 2),
    cy: Math.round(Number(line.y ?? 0) + Number(line.h ?? 0) / 2),
  };
}

/**
 * Score recognized lines against the known labels.
 * Returns the mean best-match similarity plus, per label, the winning line's box so the caller can
 * compare coordinate fidelity between the two scaling paths.
 */
function scoreLabels(lines, labels) {
  let total = 0;
  const perLabel = {};
  labels.forEach((label) => {
    let best = 0;
    let hit = null;
    lines.forEach((line) => {
      const s = similarity(line.text, label);
      if (s > best) { best = s; hit = line; }
    });
    total += best;
    const center = centerOf(hit);
    perLabel[label] = {
      score: Number(best.toFixed(3)),
      cx: center.cx,
      cy: center.cy,
      text: hit ? hit.text : null,
    };
  });
  return { avg: labels.length ? Number((total / labels.length).toFixed(3)) : 0, perLabel };
}

function parseArgs(argv) {
  const opts = {
    hwnd: 0,
    png: '',
    repeats: 3,
    out: DEFAULT_OUT,
    exe: DEFAULT_EXE,
    tiers: null,
    screen: true,
    lang: 'auto',
    keepPng: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (a === '--hwnd') opts.hwnd = Number(next());
    else if (a === '--png') opts.png = String(next() ?? '');
    else if (a === '--repeats') opts.repeats = Math.max(1, Number(next()) || 3);
    else if (a === '--out') opts.out = String(next() ?? DEFAULT_OUT);
    else if (a === '--exe') opts.exe = String(next() ?? DEFAULT_EXE);
    else if (a === '--tiers') opts.tiers = String(next() ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--no-screen') opts.screen = false;
    else if (a === '--lang') opts.lang = String(next() ?? 'auto');
    else if (a === '--keep-png') opts.keepPng = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (/^\d+$/.test(a)) opts.hwnd = Number(a);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!opts.hwnd && positional.length) opts.hwnd = Number(positional[0]);
  return opts;
}

function hwndFromFile() {
  try {
    const text = readFileSync(HWND_OUT_FILE, 'utf8');
    const m = text.match(/HWND=(\d+)/);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function pngSize(buf) {
  if (!buf || buf.length < 24) return { width: 0, height: 0 };
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) return { width: 0, height: 0 };
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Resident OCR daemon wrapper; `mode` fixes DSH_NATIVE_UIA_OCR_SCALE for that child. */
function startOcr(exe, mode, timeoutMs = 120000) {
  const env = { ...process.env };
  if (mode) env.DSH_NATIVE_UIA_OCR_SCALE = mode;
  else delete env.DSH_NATIVE_UIA_OCR_SCALE;
  const child = spawn(exe, ['--daemon'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const out = [];
  const err = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      out.push(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => err.push(String(d)));
  const ready = (async () => {
    for (let i = 0; i < 200 && out.length === 0; i += 1) await sleep(50);
    if (out.length === 0) throw new Error(`${mode ?? 'auto'} daemon did not become ready: ${err.join('').slice(0, 200)}`);
    return JSON.parse(out.shift());
  })();
  const ask = async (cmd) => {
    out.length = 0;
    const t0 = performance.now();
    child.stdin.write(`${cmd}\n`);
    for (let i = 0; i < timeoutMs / 10 && out.length === 0; i += 1) await sleep(10);
    const ms = performance.now() - t0;
    if (out.length === 0) throw new Error(`${mode ?? 'auto'} daemon timed out after ${timeoutMs}ms`);
    const obj = JSON.parse(out[0]);
    if (obj.ok !== true) throw new Error(`${mode ?? 'auto'} OCR failed: ${obj.error ?? 'unknown'}`);
    return { ms, obj };
  };
  const stop = async () => {
    try { child.stdin.write('QUIT\n'); } catch { }
    await sleep(60);
    try { child.kill(); } catch { }
  };
  return { mode: mode ?? 'auto', ready, ask, stop };
}

function planTiers(opts, hwnd) {
  if (opts.png) {
    const p = resolve(opts.png);
    if (!existsSync(p)) throw new Error(`--png not found: ${p}`);
    return [{ name: basename(p), kind: 'file', path: p }];
  }
  if (!hwnd) {
    throw new Error([
      '没有可用的真实窗口：请先启动带已知标签的测试窗口，再把 HWND 传给本脚本。',
      `  powershell.exe -NoProfile -ExecutionPolicy Bypass -File %TEMP%\\yp-accuracy-window.ps1  (输出 HWND=xxxx)`,
      '  node benchmark/ocr-accuracy.mjs <HWND>',
      '也可以用 --png <文件> 复测已保存的真实窗口截图。',
    ].join('\n'));
  }
  const all = [
    { name: 'w1440', kind: 'window', hwnd, maxDim: 1440 },
    { name: 'w1600', kind: 'window', hwnd, maxDim: 1600 },
    { name: 'native', kind: 'window', hwnd, maxDim: 0 },
    { name: 'screen2560', kind: 'screen', maxDim: 2560 },
  ].filter((t) => t.kind !== 'screen' || opts.screen);
  if (!opts.tiers) return all;
  const picked = all.filter((t) => opts.tiers.includes(t.name));
  if (!picked.length) throw new Error(`--tiers 没有匹配项，可用：${all.map((t) => t.name).join(',')}`);
  return picked;
}

async function captureTier(vision, tier, pngDir) {
  if (tier.kind === 'file') {
    const buf = readFileSync(tier.path);
    return { pngBase64: buf.toString('base64'), bytes: buf.length, method: 'file', pngPath: tier.path, ...pngSize(buf) };
  }
  if (tier.kind === 'window') {
    let lastError = 'capture failed';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const cap = await vision.captureWindow(tier.hwnd, { maxDim: tier.maxDim || 0 });
      if (cap.ok && cap.pngBase64) {
        const buf = Buffer.from(cap.pngBase64, 'base64');
        const size = pngSize(buf);
        return {
          pngBase64: cap.pngBase64,
          bytes: buf.length,
          method: String(cap.method ?? 'wgc'),
          ...size,
        };
      }
      lastError = String(cap.error ?? 'capture failed');
      // Another build of wgc.exe may be compiled mid-run; retry before giving up.
      await sleep(400);
    }
    throw new Error(`capture failed for ${tier.name}: ${lastError}`);
  }
  const outPath = join(pngDir, `${tier.name}.png`);
  const shot = await vision.screenCapture({ outPath, monitor: 'primary', maxDim: tier.maxDim });
  if (!shot || shot.ok === false) throw new Error(`screen capture failed: ${shot?.error ?? 'unknown'}`);
  const buf = readFileSync(shot.path);
  return { pngBase64: buf.toString('base64'), bytes: buf.length, method: 'screen', pngPath: shot.path, ...pngSize(buf) };
}

function mean(nums) {
  const arr = nums.filter((n) => Number.isFinite(n));
  if (!arr.length) return 0;
  return Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2));
}

function minOf(nums) {
  const arr = nums.filter((n) => Number.isFinite(n));
  return arr.length ? Number(Math.min(...arr).toFixed(2)) : 0;
}

/** Group raw runs into per-(mode, upscale) aggregates. */
function aggregate(samples) {
  return {
    runs: samples.length,
    msMean: mean(samples.map((s) => s.ms)),
    msMin: minOf(samples.map((s) => s.ms)),
    linesMean: mean(samples.map((s) => s.lines)),
    wordsMean: mean(samples.map((s) => s.words)),
    simEnMean: mean(samples.map((s) => s.simEn)),
    simZhMean: mean(samples.map((s) => s.simZh)),
    scale: samples.map((s) => s.scale),
    scaler: [...new Set(samples.map((s) => s.scaler))],
    textNorm: samples.map((s) => s.textNorm),
    perLabel: samples.map((s) => s.perLabelEn),
  };
}

/** Mean centre of each label across the legacy runs, then the winrt offset against it (px). */
function coordinateDrift(legacyRuns, winrtRuns) {
  const labels = Object.keys(legacyRuns[0]?.perLabelEn ?? {});
  let sum = 0;
  let count = 0;
  const per = {};
  labels.forEach((label) => {
    const legacyHits = legacyRuns.map((r) => r.perLabelEn[label]).filter((h) => h && h.cx !== null);
    const winrtHits = winrtRuns.map((r) => r.perLabelEn[label]).filter((h) => h && h.cx !== null);
    if (!legacyHits.length || !winrtHits.length) return;
    const lx = legacyHits.reduce((a, h) => a + h.cx, 0) / legacyHits.length;
    const ly = legacyHits.reduce((a, h) => a + h.cy, 0) / legacyHits.length;
    const wx = winrtHits.reduce((a, h) => a + h.cx, 0) / winrtHits.length;
    const wy = winrtHits.reduce((a, h) => a + h.cy, 0) / winrtHits.length;
    const d = Math.hypot(wx - lx, wy - ly);
    per[label] = Number(d.toFixed(1));
    sum += d;
    count += 1;
  });
  return { meanPx: count ? Number((sum / count).toFixed(1)) : null, perLabel: per };
}

function usage() {
  return [
    'node benchmark/ocr-accuracy.mjs [HWND] [--png <file>] [--repeats 3] [--out <json>] [--exe <ocr.exe>]',
    '                                    [--tiers w1440,w1600,native,screen2560] [--no-screen] [--keep-png]',
  ].join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(usage()); return 0; }
  const hwnd = opts.hwnd || hwndFromFile();
  const tiers = planTiers(opts, hwnd);
  if (!existsSync(opts.exe)) throw new Error(`ocr.exe not found: ${opts.exe}`);
  const exeStat = statSync(opts.exe);
  const outPath = resolve(opts.out);
  const pngDir = join(dirname(outPath), 'ocr-accuracy-png');
  mkdirSync(dirname(outPath), { recursive: true });
  if (opts.keepPng) mkdirSync(pngDir, { recursive: true });

  const report = {
    generatedAt: new Date().toISOString(),
    exe: { path: opts.exe, size: exeStat.size, mtime: exeStat.mtime.toISOString() },
    params: {
      repeats: opts.repeats,
      lang: opts.lang,
      hwnd: opts.hwnd || hwnd || 0,
      png: opts.png || null,
      autoBands: WINRT_SCALE_AUTO_BANDS.map(([min, max]) => [min, Number.isFinite(max) ? max : null]),
      thresholds: { winrtUp2Small: TOL_SMALL, winrtUp2Native: TOL_NATIVE, nativeLongEdge: NATIVE_LONG_EDGE },
      tiers: tiers.map((t) => t.name),
      note: '同一次编译的 ocr.exe，用 DSH_NATIVE_UIA_OCR_SCALE=legacy|winrt 强制两条路径；auto 为出货默认。',
    },
    autoPolicy: {
      shippedDefault: '窗口图（1440/1600/1928）up2 保持 GDI+ 缩放，与 0.10.0 之前完全相同；只有 >=2500 长边的整屏图在解码时缩放。',
      autoBands: '见 params.autoBands（镜像 ocr.cs 的 WinRtScaleAutoBands）；空数组 = 全量走 GDI。',
      optIn: 'DSH_NATIVE_UIA_OCR_SCALE=winrt 强制全程解码缩放（本轮实测缩放开销约 1/3，小字精度有损）；=legacy 强制旧路径。',
      upscale1: '两条路径都不缩放，识别文本逐字一致（scaler=none）。',
      why: '同一窗口两次独立抓图（每次同图对比、3 次重复）：native 1928 两次都 -0.030（稳定不达标）、整屏 2560 两次都 +0.020（稳定达标）、窗口档在 +0.010 ~ -0.050 之间波动（抓图差异，不稳定）→ 稳定不达标的 native 与不稳定的窗口档留在 GDI，稳定达标的整屏档启用解码缩放。',
      nextStep: '后续调参方向：更温和的插值模式（Cubic/Linear）让窗口档也稳定达标；用本脚本在多次抓图（重启测试窗后重跑）都达标后再放宽 autoBands。',
    },
    labels: KNOWN_LABELS,
    labelNotes: {
      en: '9 个英文标签：闸门判定的唯一依据（normalized Levenshtein 最优匹配均值）。',
      zh: '4 个中文标签：仅作参考。若 simZhMean 全为 0，说明测试窗脚本的编码/D 渲染有问题（PowerShell 5.1 读 UTF-8 无 BOM 会把中文画成乱码），此时中文列无效，不要当作精度结论。',
    },
    tiers: [],
    verdict: null,
  };

  console.log(`ocr.exe: ${opts.exe} (${exeStat.size} bytes, ${exeStat.mtime.toISOString()})`);
  console.log(`tiers: ${tiers.map((t) => t.name).join(', ')}, repeats=${opts.repeats}\n`);

  const vision = new VisionDaemon({ idleTimeoutMs: 0 });
  const daemons = {
    legacy: startOcr(opts.exe, 'legacy'),
    winrt: startOcr(opts.exe, 'winrt'),
    auto: startOcr(opts.exe, null),
  };
  let notComparable = false;
  try {
    for (const d of Object.values(daemons)) await d.ready;
    for (const tier of tiers) {
      const cap = await captureTier(vision, tier, pngDir);
      const longEdge = Math.max(cap.width, cap.height);
      if (opts.keepPng && cap.pngBase64) {
        writeFileSync(join(pngDir, `${tier.name}.png`), Buffer.from(cap.pngBase64, 'base64'));
      }
      const runs = { legacy: { 1: [], 2: [] }, winrt: { 1: [], 2: [] } };
      for (let rep = 0; rep < opts.repeats; rep += 1) {
        // Alternate the path order so slow drift (thermal, background load) hits both equally.
        const order = rep % 2 === 0 ? ['legacy', 'winrt'] : ['winrt', 'legacy'];
        const upOrder = rep % 2 === 0 ? [1, 2] : [2, 1];
        for (const mode of order) {
          for (const up of upOrder) {
            const { ms, obj } = await daemons[mode].ask(`B64|${opts.lang}|${up}|${cap.pngBase64}`);
            const lines = Array.isArray(obj.lines) ? obj.lines : [];
            const en = scoreLabels(lines, KNOWN_LABELS.en);
            const zh = scoreLabels(lines, KNOWN_LABELS.zh);
            runs[mode][up].push({
              ms: Number(ms.toFixed(1)),
              lines: lines.length,
              words: Array.isArray(obj.words) ? obj.words.length : 0,
              simEn: en.avg,
              simZh: zh.avg,
              scale: obj.scale,
              scaler: obj.scaler ?? '',
              textNorm: norm(lines.map((l) => l.text).join(' ')),
              perLabelEn: en.perLabel,
            });
          }
        }
      }
      const legacyUp1 = aggregate(runs.legacy[1]);
      const legacyUp2 = aggregate(runs.legacy[2]);
      const winrtUp1 = aggregate(runs.winrt[1]);
      const winrtUp2 = aggregate(runs.winrt[2]);

      // upscale 1 never scales in either path: the decoded bitmap must be the same picture.
      const up1Identical = legacyUp1.textNorm.every((t, i) => t === winrtUp1.textNorm[i]);
      if (legacyUp1.simEnMean < 0.4) notComparable = true;

      const tol = longEdge > NATIVE_LONG_EDGE ? TOL_NATIVE : TOL_SMALL;
      const up2Delta = Number((winrtUp2.simEnMean - legacyUp2.simEnMean).toFixed(3));
      const up1Delta = Number((winrtUp1.simEnMean - legacyUp1.simEnMean).toFixed(3));

      // `auto` (no env var) is the shipped default and must reproduce the legacy GDI+ path.
      const autoUp1 = [];
      const autoUp2 = [];
      for (let rep = 0; rep < opts.repeats; rep += 1) {
        for (const up of [1, 2]) {
          const { ms, obj } = await daemons.auto.ask(`B64|${opts.lang}|${up}|${cap.pngBase64}`);
          const lines = Array.isArray(obj.lines) ? obj.lines : [];
          const rec = {
            ms: Number(ms.toFixed(1)),
            scaler: obj.scaler ?? '',
            scale: obj.scale,
            textNorm: norm(lines.map((l) => l.text).join(' ')),
          };
          (up === 1 ? autoUp1 : autoUp2).push(rec);
        }
      }
      const autoScalers = [...new Set(autoUp2.map((r) => r.scaler))];
      const autoScalersUp1 = [...new Set(autoUp1.map((r) => r.scaler))];
      const expectedAutoScaler = autoScalerFor(longEdge);
      // `auto` must reproduce exactly the path its policy selects: GDI for window-sized images,
      // decode-time scaling for the enabled desktop band. Anything else is a shipped regression.
      const expectedUp2Text = expectedAutoScaler === 'winrt' ? winrtUp2.textNorm[0] : legacyUp2.textNorm[0];
      const autoMatchesExpectedPath = autoUp2.every((r) => r.textNorm === expectedUp2Text);
      const autoHonoured = autoScalers.length === 1 && autoScalers[0] === expectedAutoScaler && autoMatchesExpectedPath;

      const tierReport = {
        tier: tier.name,
        capture: {
          kind: tier.kind,
          width: cap.width,
          height: cap.height,
          longEdge,
          imageClass: longEdge > NATIVE_LONG_EDGE ? 'native' : 'small',
          method: cap.method,
          bytes: cap.bytes,
          png: cap.pngPath ?? (opts.keepPng ? join(pngDir, `${tier.name}.png`) : null),
        },
        thresholds: { winrtToleranceUp2: tol, nativeLongEdge: NATIVE_LONG_EDGE },
        legacy: { up1: legacyUp1, up2: legacyUp2 },
        winrt: { up1: winrtUp1, up2: winrtUp2 },
        auto: {
          up1: { scalers: autoScalersUp1, msMean: mean(autoUp1.map((r) => r.ms)), identicalToLegacy: autoUp1.every((r) => r.textNorm === legacyUp1.textNorm[0]) },
          up2: {
            msMean: mean(autoUp2.map((r) => r.ms)),
            scalers: autoScalers,
            expectedScaler: expectedAutoScaler,
            matchesExpectedPath: autoMatchesExpectedPath,
            matchesLegacyText: autoUp2.every((r) => r.textNorm === legacyUp2.textNorm[0]),
            winrtGateHonoured: autoScalers.length === 1 && autoScalers[0] === expectedAutoScaler,
          },
          policyHonoured: autoHonoured,
        },
        verdict: {
          // `up2Pass` scores the OPT-IN winrt path against the tolerance; it does not decide the
          // shipped default (that is auto.policyHonoured).
          winrtUp2Pass: up2Delta >= -tol,
          up1TextIdentical: up1Identical,
          up1SimDelta: up1Delta,
          up2SimDelta: up2Delta,
          speedupUp2: legacyUp2.msMean > 0 ? Number((legacyUp2.msMean / Math.max(1, winrtUp2.msMean)).toFixed(2)) : null,
          linesChanged: legacyUp2.linesMean !== winrtUp2.linesMean,
          coordinateDriftPxUp2: coordinateDrift(runs.legacy[2], runs.winrt[2]).meanPx,
          coordinateDriftPerLabelUp2: coordinateDrift(runs.legacy[2], runs.winrt[2]).perLabel,
        },
      };
      report.tiers.push(tierReport);

      const d = tierReport.verdict;
      console.log(
        `${tier.name.padEnd(11)} ${`${cap.width}x${cap.height}`.padEnd(10)} up2: ` +
        `legacy ${String(legacyUp2.msMean).padStart(7)}ms sim ${legacyUp2.simEnMean.toFixed(3)} | ` +
        `winrt ${String(winrtUp2.msMean).padStart(7)}ms sim ${winrtUp2.simEnMean.toFixed(3)} ` +
        `(Δ${d.up2SimDelta >= 0 ? '+' : ''}${d.up2SimDelta}, ${d.speedupUp2}x speedup) gate ${d.winrtUp2Pass ? 'PASS' : 'FAIL'} | ` +
        `up1 identical=${up1Identical} | auto: scaler=${autoScalers.join('/')}${autoScalers[0] === expectedAutoScaler ? '' : ` (expected ${expectedAutoScaler})`} pathText=${tierReport.auto.up2.matchesExpectedPath} ${autoHonoured ? 'OK' : 'MISMATCH'}`,
      );
    }
  } finally {
    for (const d of Object.values(daemons)) await d.stop();
    vision.dispose();
  }

  const winrtFailing = report.tiers.filter((t) => !t.verdict.winrtUp2Pass).map((t) => t.tier);
  const winrtPassing = report.tiers.filter((t) => t.verdict.winrtUp2Pass).map((t) => t.tier);
  const policyMismatch = report.tiers.filter((t) => !t.auto.policyHonoured).map((t) => t.tier);
  const zhUnusable = report.tiers.every((t) => t.legacy.up2.simZhMean < 0.05);
  const gdiTiers = report.tiers.filter((t) => t.auto.up2.expectedScaler === 'gdi').map((t) => t.tier);
  const winrtTiers = report.tiers.filter((t) => t.auto.up2.expectedScaler === 'winrt').map((t) => t.tier);
  const policySummary = policyMismatch.length
    ? `auto 默认路径与闸门不符（${policyMismatch.join(', ')}）：必须修。`
    : `auto 默认路径符合闸门：${gdiTiers.length ? `${gdiTiers.join(', ')} 走 GDI` : ''}${gdiTiers.length && winrtTiers.length ? '，' : ''}${winrtTiers.length ? `${winrtTiers.join(', ')} 走 WinRT 解码缩放` : ''}，up1 全程 scaler=none。`;
  const winrtSummary = winrtFailing.length
    ? `WinRT 解码缩放在 ${winrtFailing.join(', ')} 档超出容差（-0.01/-0.02），这些档不出现在 autoBands 里，需 DSH_NATIVE_UIA_OCR_SCALE=winrt 才能强制启用。`
    : `WinRT 解码缩放在 ${winrtPassing.join(', ')} 档通过容差，可考虑放宽 autoBands。`;
  report.verdict = {
    overall: policyMismatch.length === 0 ? 'pass' : 'fail',
    autoPolicyHonoured: policyMismatch.length === 0,
    winrtGatePassingTiers: winrtPassing,
    winrtGateFailingTiers: winrtFailing,
    similarityComparable: !notComparable,
    chineseLabelsUsable: !zhUnusable,
    chineseLabelsNote: zhUnusable
      ? '中文标签相似度全为 0：测试窗把中文画成了乱码（编码问题），中文列不可用，闸门只看英文列。'
      : '中文标签参与打分。',
    summary: `${policySummary} ${winrtSummary}`,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log(`\nverdict: ${report.verdict.overall.toUpperCase()} — ${report.verdict.summary}`);
  if (policyMismatch.length) console.log(`默认路径不一致的档位：${policyMismatch.join(', ')}`);
  if (zhUnusable) console.log('注意：中文标签相似度全为 0（测试窗中文乱码），中文列无效；闸门结论仅依据英文列。');
  if (notComparable) console.log('警告：已知标签匹配度偏低，这批图片可能不是标签窗口截图，相似度列不可比（耗时/行数仍有效）。');
  console.log(`报告：${outPath}`);
  return report.verdict.overall === 'pass' ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`ocr-accuracy: ${error?.message ?? error}`);
    console.error(usage());
    process.exit(2);
  });
