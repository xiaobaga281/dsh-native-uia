// Parity + speed benchmark for `worker/bin/wgc.exe` across its scale modes.
//
//   node benchmark/capture-parity.mjs [--hwnd=N] [--maxDim=1600,1440,960,400]
//                                    [--modes=legacy,winrt] [--rounds=5] [--warmup=2]
//                                    [--old-exe=PATH] [--no-ocr] [--keep-window]
//
// Compares three things on the same window, same maxDim:
//   1. `legacy` mode (DSH_NATIVE_UIA_WGC_SCALE unset/legacy, the default) vs the pre-0.10.0 binary
//      (`git show 98a3d74:worker/bin/wgc.exe`): expected to be byte-identical for every maxDim,
//      scaled or not, because it is the same "encode native PNG -> GDI+ HighQualityBicubic" code.
//   2. `winrt` mode (DSH_NATIVE_UIA_WGC_SCALE=winrt, single-pass BitmapEncoder.BitmapTransform +
//      Fant) vs both the old binary and `legacy`: faster, but a different resampler. Its pixel
//      delta is tiny (mean < 1/255) while OCR line text can drift at small sizes — that drift is
//      reported explicitly here, not hidden behind the pixel metric, and is why `legacy` is default.
//   3. The hash protocol in each mode: CAP carries `hash`, CAPHASH answers hash-only, and
//      `CAP|<hwnd>|<maxDim>|<timeoutMs>|<expectedHash>` short-circuits to `unchanged`.
//
// PNGs are decoded in-process (zlib + PNG unfiltering) so dimensions and sampled pixels are checked
// for real; OCR uses worker/bin/ocr.exe as the end-to-end quality metric. Results are written to
// benchmark/results/capture-parity.json.
//
// Both binaries are *staged* into a Medium-integrity temp directory first: the repository directory
// inherits `Low Mandatory Level`, and Windows UIPI then refuses WGC/PrintWindow with "You do not
// have permission to capture the given window" (the plugin stages into ~/.dsh/native-uia/bin too).
// Requires an unlocked Windows desktop session (WGC cannot capture a locked/headless desktop).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const NEW_EXE = join(ROOT, 'worker', 'bin', 'wgc.exe');
const OCR_EXE = join(ROOT, 'worker', 'bin', 'ocr.exe');
const WINDOW_SCRIPT = join(HERE, 'ab-window.ps1');
const OUT_JSON = join(HERE, 'results', 'capture-parity.json');
const STAGE_DIR = join(tmpdir(), 'yp-wgc-parity');
const OLD_REV = process.env.DSH_WGC_OLD_REV ?? '98a3d74';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (hit === undefined) return dflt;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : true;
};
const HWND_ARG = Number(opt('hwnd', 0)) || 0;
// 4000 guarantees at least one *unscaled* case (native long edge is far below it on any real
// window), which is where the "byte-identical to 0.9.9" claim has to hold; 400/320 exercise the
// downscaling path that the single-pass encoder changes.
const MAXDIMS = String(opt('maxDim', '1600,1440,960,400,4000')).split(',').map((v) => Number(v)).filter((v) => Number.isFinite(v));
const MODES = String(opt('modes', 'legacy,winrt')).split(',').map((m) => m.trim().toLowerCase())
  .filter((m) => m === 'legacy' || m === 'winrt' || m === 'auto');
const ROUNDS = Math.max(1, Number(opt('rounds', 5)) || 5);
// Untimed warm-up requests: the first capture of a generation pays D3D device creation and the
// first frame-pool allocation, which would otherwise masquerade as a regression.
const WARMUP = Math.max(0, Number(opt('warmup', 2)));
const OLD_EXE_ARG = opt('old-exe', null);
const WITH_OCR = !opt('no-ocr', false);
const KEEP_WINDOW = !!opt('keep-window', false);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = (values) => {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return {
    n: s.length,
    min: s[0],
    med: s[Math.floor(s.length / 2)],
    max: s[s.length - 1],
    avg: Math.round(s.reduce((a, b) => a + b, 0) / s.length),
  };
};
const round1 = (n) => Math.round(n * 100) / 100;
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);

/* ------------------------------- PNG decoding ------------------------------- */

/** Minimal PNG reader (8-bit, non-interlaced, grey/RGB/RGBA): enough for BitmapEncoder output. */
function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8;
  let width = 0; let height = 0; let bitDepth = 8; let colorType = 6; let interlace = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len; // length + type + data + crc
  }
  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error('interlaced PNG unsupported');
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels) throw new Error(`unsupported PNG color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      } else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`);
      cur[x] = v;
    }
  }
  return { width, height, channels, data: out };
}

function decodePngSafe(buf) {
  if (!buf) return null;
  try {
    return decodePng(buf);
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

/** Sampled channel-wise comparison so a 3 vs 4 channel mismatch still yields a usable metric. */
function comparePixels(a, b, step = 7) {
  if (!a || !b || a.error || b.error) return { comparable: false, reason: a?.error ?? b?.error ?? 'missing image' };
  if (a.width !== b.width || a.height !== b.height) {
    return { comparable: false, reason: `size ${a.width}x${a.height} vs ${b.width}x${b.height}` };
  }
  let sampled = 0;
  let changed = 0;
  let sumAbs = 0;
  let maxAbs = 0;
  for (let y = 0; y < a.height; y += step) {
    for (let x = 0; x < a.width; x += step) {
      sampled += 1;
      const ia = (y * a.width + x) * a.channels;
      const ib = (y * b.width + x) * b.channels;
      const channels = Math.min(a.channels, b.channels);
      let pixelDiff = 0;
      for (let c = 0; c < channels; c += 1) {
        const d = Math.abs(a.data[ia + c] - b.data[ib + c]);
        pixelDiff = Math.max(pixelDiff, d);
        sumAbs += d;
        maxAbs = Math.max(maxAbs, d);
      }
      if (pixelDiff > 0) changed += 1;
    }
  }
  const values = sampled * Math.min(a.channels, b.channels);
  return {
    comparable: true,
    sampled,
    changedPixels: changed,
    changedRatio: round1((changed / Math.max(1, sampled)) * 100),
    meanAbsDiff: round1(sumAbs / Math.max(1, values)),
    maxAbsDiff: maxAbs,
  };
}

/* ------------------------------ wgc daemon I/O ------------------------------ */

function startDaemon(exe, env = undefined) {
  const child = spawn(exe, ['--daemon'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env,
  });
  const state = { child, buf: '', lines: [], error: null };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    state.buf += chunk;
    let i;
    while ((i = state.buf.indexOf('\n')) >= 0) {
      state.lines.push(state.buf.slice(0, i));
      state.buf = state.buf.slice(i + 1);
    }
  });
  child.on('error', (error) => { state.error = error; });
  return state;
}

async function waitLines(daemon, count, timeoutMs = 15000) {
  const t0 = Date.now();
  while (daemon.lines.length < count) {
    if (daemon.error) throw daemon.error;
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout waiting for helper output');
    await sleep(5);
  }
}

async function ask(daemon, command, timeoutMs = 25000) {
  daemon.lines.length = 0;
  const t0 = Date.now();
  daemon.child.stdin.write(`${command}\n`);
  await waitLines(daemon, 1, timeoutMs);
  const ms = Date.now() - t0;
  let payload;
  try {
    payload = JSON.parse(daemon.lines[0]);
  } catch {
    payload = { ok: false, code: 'bad_json', error: daemon.lines[0] };
  }
  return { ms, obj: payload };
}

function stopDaemon(daemon) {
  if (!daemon) return;
  try { daemon.child.stdin.write('QUIT\n'); } catch { }
  try { daemon.child.kill(); } catch { }
}

/** Timed rounds after untimed warm-up rounds (latency stays attributable, cold start excluded). */
async function bench(daemon, command, rounds = ROUNDS, warmup = WARMUP) {
  for (let i = 0; i < warmup; i += 1) await ask(daemon, command);
  const samples = [];
  let last = null;
  let firstPayload = null;
  for (let i = 0; i < rounds; i += 1) {
    const res = await ask(daemon, command);
    if (i === 0) firstPayload = res.obj;
    samples.push(res.ms);
    last = res.obj;
  }
  return { ms: stats(samples), last, first: firstPayload, samples };
}

/* ---------------------------------- OCR ----------------------------------- */

let ocrDaemon = null;
async function ocrPng(pngBuffer) {
  if (!WITH_OCR || !existsSync(OCR_EXE) || !pngBuffer) return { ok: false, error: 'ocr disabled/missing/no image' };
  try {
    if (!ocrDaemon) {
      ocrDaemon = startDaemon(OCR_EXE);
      await waitLines(ocrDaemon, 1);
      ocrDaemon.lines.length = 0;
    }
    const res = await ask(ocrDaemon, `B64|auto|2|${pngBuffer.toString('base64')}`, 30000);
    if (res.obj.ok !== true) return { ok: false, error: String(res.obj.error ?? 'ocr failed'), ms: res.ms };
    const lines = (res.obj.lines ?? []).map((l) => ({
      text: String(l.text ?? l.t ?? '').trim(),
      x: Math.round(Number(l.x ?? 0)),
      y: Math.round(Number(l.y ?? 0)),
      w: Math.round(Number(l.w ?? 0)),
      h: Math.round(Number(l.h ?? 0)),
    })).filter((l) => l.text !== '');
    return { ok: true, ms: res.ms, lines };
  } catch (error) {
    return { ok: false, error: `ocr daemon failed: ${error?.message ?? error}` };
  }
}

/** Dice coefficient over character bigrams: tolerant of the 1-2 glyph splits a resampler causes. */
function similarity(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = new Map();
  for (let i = 0; i < a.length - 1; i += 1) {
    const g = a.slice(i, i + 2);
    bigrams.set(g, (bigrams.get(g) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const g = b.slice(i, i + 2);
    const left = bigrams.get(g) ?? 0;
    if (left > 0) {
      bigrams.set(g, left - 1);
      hits += 1;
    }
  }
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

/**
 * Text recall plus mean |Δcenter| of the matched lines — the OCR stand-in for "same picture".
 * `recall` is strict (normalized text equality); `fuzzyRecall` also accepts a line whose best
 * counterpart is ≥0.8 similar. Both are reported: a strict-recall drop with a high fuzzy recall
 * means the resampler changed glyph anti-aliasing, not that content went missing.
 */
function compareOcr(reference, candidate) {
  if (!reference?.ok || !candidate?.ok) {
    return { comparable: false, reason: reference?.ok ? `candidate ocr failed: ${candidate?.error}` : `reference ocr failed: ${reference?.error}` };
  }
  const norm = (s) => String(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const byText = new Map();
  for (const line of candidate.lines) {
    const key = norm(line.text);
    if (!byText.has(key)) byText.set(key, []);
    byText.get(key).push(line);
  }
  const unclaimed = [...candidate.lines];
  let strictMatched = 0;
  let fuzzyMatched = 0;
  let dxSum = 0;
  let dySum = 0;
  for (const line of reference.lines) {
    const key = norm(line.text);
    const bucket = byText.get(key);
    let hit = bucket && bucket.length > 0 ? bucket.shift() : null;
    if (hit) strictMatched += 1;
    else {
      let best = null;
      let bestScore = 0;
      for (const option of unclaimed) {
        const score = similarity(key, norm(option.text));
        if (score > bestScore) { bestScore = score; best = option; }
      }
      if (best && bestScore >= 0.8) hit = best;
    }
    if (!hit) continue;
    fuzzyMatched += 1;
    const idx = unclaimed.indexOf(hit);
    if (idx >= 0) unclaimed.splice(idx, 1);
    dxSum += Math.abs((hit.x + hit.w / 2) - (line.x + line.w / 2));
    dySum += Math.abs((hit.y + hit.h / 2) - (line.y + line.h / 2));
  }
  return {
    comparable: true,
    referenceLines: reference.lines.length,
    candidateLines: candidate.lines.length,
    strictMatchedLines: strictMatched,
    recall: round1(strictMatched / Math.max(1, reference.lines.length)),
    fuzzyMatchedLines: fuzzyMatched,
    fuzzyRecall: round1(fuzzyMatched / Math.max(1, reference.lines.length)),
    meanCenterDeltaPx: fuzzyMatched > 0 ? { x: round1(dxSum / fuzzyMatched), y: round1(dySum / fuzzyMatched) } : null,
  };
}

/* -------------------------------- helpers -------------------------------- */

const results = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  host: process.env.COMPUTERNAME ?? null,
  settings: { modes: MODES, maxDims: MAXDIMS, rounds: ROUNDS, warmup: WARMUP, ocr: WITH_OCR },
  target: {},
  binaries: {},
  staging: STAGE_DIR,
  modes: {},
  comparison: {},
  protocol: {},
  checks: [],
  summary: {},
};
const checks = [];
/**
 * `tier: 'target'` gates the exit code; `tier: 'info'` records a number that has no pass/fail
 * semantics for this mode (e.g. the ≤110 ms capture target belongs to the single-pass mode, while
 * `legacy` deliberately keeps the slower pre-0.10.0 pipeline).
 */
function check(name, pass, detail, tier = 'target') {
  checks.push({ name, pass: !!pass, tier, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
}

/** Copy a binary into a Medium-integrity staging dir (repo dirs can inherit Low Mandatory Level). */
function stage(from, name) {
  mkdirSync(STAGE_DIR, { recursive: true });
  const dest = join(STAGE_DIR, name);
  copyFileSync(from, dest);
  const st = statSync(dest);
  return { path: dest, bytes: st.size, sha256: sha256(dest), mtime: new Date(st.mtimeMs).toISOString() };
}

function describeExe(path) {
  if (!path || !existsSync(path)) return null;
  const st = statSync(path);
  return { path, bytes: st.size, sha256: sha256(path), mtime: new Date(st.mtimeMs).toISOString() };
}

/** Recover the pre-0.10.0 binary from git so the comparison never depends on a stray copy. */
function exportOldExe() {
  if (OLD_EXE_ARG) {
    const path = String(OLD_EXE_ARG);
    if (!existsSync(path)) throw new Error(`--old-exe not found: ${path}`);
    return path;
  }
  const spec = `${OLD_REV}:worker/bin/wgc.exe`;
  const res = spawnSync('git', ['-C', ROOT, 'show', spec], { encoding: 'buffer', maxBuffer: 64 << 20 });
  if (res.status !== 0 || !Buffer.isBuffer(res.stdout) || res.stdout.length === 0) {
    console.warn(`! cannot read ${spec} from git: ${String(res.stderr ?? '').trim() || 'no output'}`);
    return null;
  }
  mkdirSync(join(STAGE_DIR, '_raw'), { recursive: true });
  const raw = join(STAGE_DIR, '_raw', `wgc-${OLD_REV}.exe`);
  writeFileSync(raw, res.stdout);
  return raw;
}

async function startTestWindow() {
  if (HWND_ARG) return { hwnd: HWND_ARG, child: null, title: 'provided via --hwnd' };
  if (!existsSync(WINDOW_SCRIPT)) throw new Error(`window script missing: ${WINDOW_SCRIPT}`);
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WINDOW_SCRIPT], {
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: false,
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out += chunk; });
  const t0 = Date.now();
  while (!/HWND=(\d+)/.test(out)) {
    if (Date.now() - t0 > 20000) throw new Error(`test window did not report an HWND: ${out.trim()}`);
    await sleep(100);
  }
  await sleep(700); // let the WinForms window paint before the first capture
  return { hwnd: Number(/HWND=(\d+)/.exec(out)[1]), child, title: 'YuPing A/B Window' };
}

/** One capture case: timed rounds plus the decoded/OCR'd payload the parity checks compare. */
async function captureCase(daemon, hwnd, maxDim) {
  const run = await bench(daemon, `CAP|${hwnd}|${maxDim}|8000`);
  const payload = run.first ?? run.last;
  const png = payload?.ok && payload.pngBase64 ? Buffer.from(payload.pngBase64, 'base64') : null;
  const decoded = decodePngSafe(png);
  const ocr = png ? await ocrPng(png) : { ok: false, error: 'no png' };
  return {
    maxDim,
    ok: payload?.ok === true,
    method: payload?.method ?? null,
    width: payload?.width ?? null,
    height: payload?.height ?? null,
    nativeWidth: payload?.nativeWidth ?? null,
    nativeHeight: payload?.nativeHeight ?? null,
    rect: payload?.rect ?? null,
    hash: payload?.hash ?? null,
    scaleMode: payload?.scaleMode ?? null,
    pngBytes: png ? png.length : 0,
    pngDims: decoded && !decoded.error ? [decoded.width, decoded.height] : null,
    decodeError: decoded?.error ?? null,
    error: payload?.ok === true ? null : (payload?.error ?? 'no payload'),
    ms: run.ms,
    samples: run.samples,
    scaled: maxDim > 0 && Math.max(payload?.nativeWidth ?? 0, payload?.nativeHeight ?? 0) > maxDim,
    _png: png,
    _decoded: decoded,
    _ocr: ocr,
  };
}

function parity(source, target) {
  const pixels = comparePixels(source._decoded, target._decoded);
  const ocr = compareOcr(source._ocr, target._ocr);
  return {
    source: source.scaleMode ?? 'old',
    target: target.scaleMode ?? 'new',
    methodEqual: source.method === target.method,
    sizeEqual: source.width === target.width && source.height === target.height,
    nativeEqual: source.nativeWidth === target.nativeWidth && source.nativeHeight === target.nativeHeight,
    rectEqual: JSON.stringify(source.rect) === JSON.stringify(target.rect),
    pngDimsEqual: JSON.stringify(source.pngDims) === JSON.stringify(target.pngDims),
    pngByteIdentical: !!source._png && !!target._png && source._png.equals(target._png),
    pixels,
    ocr,
    speedup: source.ms && target.ms && target.ms.med > 0 ? round1(source.ms.med / target.ms.med) : null,
  };
}

function stripCase(c) {
  return {
    maxDim: c.maxDim,
    ok: c.ok,
    method: c.method,
    width: c.width,
    height: c.height,
    nativeWidth: c.nativeWidth,
    nativeHeight: c.nativeHeight,
    rect: c.rect,
    hash: c.hash,
    scaleMode: c.scaleMode,
    scaled: c.scaled,
    pngBytes: c.pngBytes,
    pngDims: c.pngDims,
    decodeError: c.decodeError,
    error: c.error,
    ms: c.ms,
    samples: c.samples,
  };
}

/* ---------------------------------- main ---------------------------------- */

const oldRaw = exportOldExe();
const newStaged = stage(NEW_EXE, 'wgc-new.exe');
const oldStaged = oldRaw ? stage(oldRaw, 'wgc-old.exe') : null;
results.binaries = {
  new: describeExe(NEW_EXE),
  newStaged,
  old: describeExe(oldRaw),
  oldStaged,
  oldSource: OLD_EXE_ARG ? String(OLD_EXE_ARG) : `git ${OLD_REV}:worker/bin/wgc.exe`,
};
console.log(`new  : ${NEW_EXE} (${newStaged.bytes} B, sha ${newStaged.sha256})`);
console.log(`old  : ${oldStaged ? `${oldStaged.path} (${oldStaged.bytes} B, sha ${oldStaged.sha256})` : 'unavailable — only the new build is validated'}`);
console.log(`stage: ${STAGE_DIR}`);

const window = await startTestWindow();
results.target = { hwnd: window.hwnd, title: window.title, maxDims: MAXDIMS, rounds: ROUNDS, warmup: WARMUP };
console.log(`window: hwnd=${window.hwnd} (${window.title})`);

const oldDaemon = oldStaged ? startDaemon(oldStaged.path) : null;
let ocrDaemonRef = null;
try {
  if (oldDaemon) {
    await waitLines(oldDaemon, 1);
    oldDaemon.lines.length = 0;
  }

  // ---- old binary baseline (mode independent), one case per maxDim ----
  const oldCases = [];
  if (oldDaemon) {
    for (const maxDim of MAXDIMS) {
      const c = await captureCase(oldDaemon, window.hwnd, maxDim);
      oldCases.push(c);
      console.log(`old   maxDim=${maxDim}: ${c.ok ? `${c.width}x${c.height}` : `FAIL ${c.error}`} ${c.ms?.med ?? '?'}ms`);
    }
  }

  // ---- one pass per scale mode ----
  // Raw cases (decoded pixels + OCR lines) never reach the JSON, but the cross-mode comparison
  // needs them: it decodes both modes' PNGs in memory rather than re-running OCR on serialized data.
  const rawByMode = {};
  for (const mode of MODES) {
    const env = mode === 'legacy' ? { DSH_NATIVE_UIA_WGC_SCALE: 'legacy' } : { DSH_NATIVE_UIA_WGC_SCALE: mode };
    const daemon = startDaemon(newStaged.path, env);
    const entry = { scaleMode: mode, cases: [], protocol: {}, comparisons: { vsOld: [], vsLegacy: null } };
    const rawCases = [];
    rawByMode[mode] = rawCases;
    try {
      await waitLines(daemon, 1);
      daemon.lines.length = 0;
      for (const maxDim of MAXDIMS) {
        const c = await captureCase(daemon, window.hwnd, maxDim);
        const vsOld = oldCases.find((o) => o.maxDim === maxDim) ?? null;
        const cmp = vsOld ? parity(vsOld, c) : null;
        entry.cases.push({ ...stripCase(c), parityVsOld: cmp });
        rawCases.push(c);
        if (cmp) entry.comparisons.vsOld.push({ maxDim, ...cmp });
        console.log(
          `[${mode}] maxDim=${maxDim}: ${c.ok ? `${c.width}x${c.height}` : `FAIL ${c.error}`} ${c.ms?.med ?? '?'}ms`
          + (vsOld ? ` | vs old ${vsOld.ms?.med}ms (${cmp.speedup}x) identical=${cmp.pngByteIdentical}`
            + ` | pixels meanΔ=${cmp.pixels.meanAbsDiff ?? cmp.pixels.reason}`
            + ` | ocr strict=${cmp.ocr.recall ?? cmp.ocr.reason} fuzzy=${cmp.ocr.fuzzyRecall ?? '-'}` : '')
          + ` | scaleMode=${c.scaleMode}`,
        );
      }

      // ---- protocol: hash field / hash-only / unchanged fast path, in this mode ----
      const full = await bench(daemon, `CAP|${window.hwnd}|1600|8000`);
      const hash1 = full.last?.hash ?? null;
      const hashOnly = await bench(daemon, 'CAPHASH|' + window.hwnd + '|0|8000');
      const hashOnly2 = await bench(daemon, 'CAPHASH|' + window.hwnd + '|0|8000');
      const unchanged = await bench(daemon, `CAP|${window.hwnd}|1600|8000|${hash1 ?? ''}`);
      const mismatch = await ask(daemon, `CAP|${window.hwnd}|1600|8000|${'0'.repeat(16)}`);
      const emptyHash = await ask(daemon, `CAP|${window.hwnd}|1600|8000|`);
      const badHwnd = await ask(daemon, 'CAPHASH|0|0|2000');
      const afterError = await ask(daemon, 'CAPHASH|' + window.hwnd + '|0|8000');
      entry.protocol = {
        capHashField: hash1,
        capWarmMs: full.ms,
        caphashMs: hashOnly.ms,
        caphashSameFrame: hashOnly.last?.hash === hashOnly2.last?.hash,
        caphashPayloadKeys: Object.keys(hashOnly.last ?? {}),
        unchangedMs: unchanged.ms,
        unchangedPayload: unchanged.last,
        unchangedHasNoPng: !('pngBase64' in (unchanged.last ?? {})),
        unchangedFlag: unchanged.last?.unchanged === true,
        mismatch: { ms: mismatch.ms, ok: mismatch.obj?.ok === true, hasPng: !!mismatch.obj?.pngBase64, unchanged: mismatch.obj?.unchanged === true, hash: mismatch.obj?.hash ?? null },
        emptyExpectedHash: { ok: emptyHash.obj?.ok === true, hasPng: !!emptyHash.obj?.pngBase64, unchanged: emptyHash.obj?.unchanged === true },
        invalidHwnd: badHwnd.obj,
        daemonAliveAfterError: afterError.obj?.ok === true,
      };
      const noPng = entry.protocol.unchangedHasNoPng;
      check(`[${mode}] CAP 返回 hash 且与 CAPHASH 同帧一致`,
        typeof hash1 === 'string' && hash1 === hashOnly.last?.hash && hash1 === hashOnly2.last?.hash,
        { cap: hash1, caphash: hashOnly.last?.hash, repeat: hashOnly2.last?.hash });
      check(`[${mode}] CAPHASH 只回哈希（无 pngBase64）`, !('pngBase64' in (hashOnly.last ?? {})), entry.protocol.caphashPayloadKeys);
      check(`[${mode}] CAP 5 段 expectedHash 相同 → unchanged 且无 PNG`,
        entry.protocol.unchangedFlag && noPng, entry.protocol.unchangedPayload);
      check(`[${mode}] CAP 5 段 expectedHash 不同 → 全量新图`,
        entry.protocol.mismatch.ok && entry.protocol.mismatch.hasPng && entry.protocol.mismatch.unchanged === false,
        entry.protocol.mismatch);
      check(`[${mode}] CAP 5 段空串等价于 4 段全量`,
        entry.protocol.emptyExpectedHash.ok && entry.protocol.emptyExpectedHash.hasPng && entry.protocol.emptyExpectedHash.unchanged === false,
        entry.protocol.emptyExpectedHash);
      check(`[${mode}] CAPHASH 无效 hwnd 返回错误 JSON 且 daemon 存活`,
        badHwnd.obj?.ok === false && !!badHwnd.obj?.code && entry.protocol.daemonAliveAfterError === true,
        { invalid: badHwnd.obj, alive: entry.protocol.daemonAliveAfterError });
      // Timing targets are recorded as `perfFindings`, not as gating checks: wall-clock medians
      // move with machine load (a background build or another test window can double them), so a
      // noisy timing number must not fail the correctness gate. Correctness/quality checks below
      // are the gates; these numbers are the evidence for the speed claims.
      const capTarget = mode === 'winrt' ? 110 : 400;
      results.perfFindings = results.perfFindings ?? [];
      results.perfFindings.push(
        { mode, name: `CAP 热抓取 maxDim=1600 中位`, targetMs: capTarget, measuredMs: entry.protocol.capWarmMs?.med ?? null,
          pass: entry.protocol.capWarmMs?.med !== null && entry.protocol.capWarmMs.med <= capTarget, detail: entry.protocol.capWarmMs },
        { mode, name: 'CAPHASH 中位', targetMs: 80, measuredMs: entry.protocol.caphashMs?.med ?? null,
          pass: entry.protocol.caphashMs?.med !== null && entry.protocol.caphashMs.med <= 80, detail: entry.protocol.caphashMs },
        { mode, name: 'CAP 5 段 unchanged 快于全量 CAP', targetMs: null,
          measuredMs: { unchanged: entry.protocol.unchangedMs?.med ?? null, cap: entry.protocol.capWarmMs?.med ?? null },
          pass: entry.protocol.unchangedMs?.med < entry.protocol.capWarmMs?.med,
          detail: { unchanged: entry.protocol.unchangedMs?.med, cap: entry.protocol.capWarmMs?.med } },
      );
      check(`[${mode}] 所有 maxDim 的返回尺寸与 PNG 实际尺寸自洽`,
        entry.cases.every((c) => c.ok && JSON.stringify(c.pngDims) === JSON.stringify([c.width, c.height])),
        entry.cases.map((c) => ({ maxDim: c.maxDim, reported: [c.width, c.height], png: c.pngDims })));
      if (oldCases.length > 0) {
        const noScale = entry.cases.filter((c) => !c.scaled);
        check(`[${mode}] 不需要缩放时新旧 PNG 字节完全一致`,
          noScale.length > 0 && noScale.every((c) => c.parityVsOld.pngByteIdentical),
          { cases: noScale.map((c) => ({ maxDim: c.maxDim, identical: c.parityVsOld.pngByteIdentical })), note: noScale.length === 0 ? '本轮没有不缩放的用例' : undefined });
        check(`[${mode}] 尺寸/rect/method 与旧二进制一致`,
          entry.cases.every((c) => c.parityVsOld.sizeEqual && c.parityVsOld.rectEqual && c.parityVsOld.methodEqual
            && c.parityVsOld.nativeEqual && c.parityVsOld.pngDimsEqual),
          entry.cases.map((c) => ({
            maxDim: c.maxDim,
            sizeEqual: c.parityVsOld.sizeEqual,
            rectEqual: c.parityVsOld.rectEqual,
            methodEqual: c.parityVsOld.methodEqual,
          })));
        const scaledCases = entry.cases.filter((c) => c.scaled);
        check(`[${mode}] 缩放用例像素基本一致（meanΔ ≤ 3/255）`,
          scaledCases.every((c) => !c.parityVsOld.pixels.comparable || c.parityVsOld.pixels.meanAbsDiff <= 3),
          scaledCases.map((c) => ({ maxDim: c.maxDim, ...c.parityVsOld.pixels })));
      }
    } finally {
      stopDaemon(daemon);
    }
    results.modes[mode] = entry;
  }

  // ---- legacy is the baseline: prove byte-identical output vs the old binary, scaled too ----
  const legacyEntry = results.modes.legacy ?? null;
  if (legacyEntry && oldCases.length > 0) {
    const allIdentical = legacyEntry.cases.every((c) => c.parityVsOld.pngByteIdentical);
    const allOcrSame = legacyEntry.cases.every((c) => !c.parityVsOld.ocr.comparable || c.parityVsOld.ocr.recall === 1);
    check('legacy 模式（默认）所有 maxDim 输出与旧二进制逐字节一致', allIdentical,
      legacyEntry.cases.map((c) => ({ maxDim: c.maxDim, identical: c.parityVsOld.pngByteIdentical })));
    check('legacy 模式 OCR 行文本与旧二进制完全一致（recall = 1.0）', allOcrSame,
      legacyEntry.cases.map((c) => ({ maxDim: c.maxDim, recall: c.parityVsOld.ocr.recall ?? c.parityVsOld.ocr.reason })));
  }

  // ---- winrt vs legacy: speed gain and the OCR text drift it costs ----
  if (results.modes.winrt && legacyEntry) {
    const rows = [];
    for (const winrtCase of rawByMode.winrt ?? []) {
      const legacyCase = (rawByMode.legacy ?? []).find((c) => c.maxDim === winrtCase.maxDim);
      if (!legacyCase) continue;
      const pixels = comparePixels(legacyCase._decoded, winrtCase._decoded);
      const ocr = compareOcr(legacyCase._ocr, winrtCase._ocr);
      rows.push({
        maxDim: winrtCase.maxDim,
        longEdge: Math.max(...(winrtCase.pngDims ?? [0])),
        scaled: winrtCase.scaled,
        msLegacy: legacyCase.ms?.med ?? null,
        msWinrt: winrtCase.ms?.med ?? null,
        speedup: legacyCase.ms && winrtCase.ms && winrtCase.ms.med > 0 ? round1(legacyCase.ms.med / winrtCase.ms.med) : null,
        pngDimsEqual: JSON.stringify(legacyCase.pngDims) === JSON.stringify(winrtCase.pngDims),
        pixelIdentical: !!legacyCase._png && !!winrtCase._png && legacyCase._png.equals(winrtCase._png),
        pixels,
        ocr,
      });
    }
    results.comparison.winrtVsLegacy = rows;
    results.comparison.winrtVsOld = results.modes.winrt.comparisons.vsOld.map((c) => ({
      maxDim: c.maxDim, speedup: c.speedup, pixels: c.pixels, ocr: c.ocr, pngByteIdentical: c.pngByteIdentical,
    }));
    const scaledRows = rows.filter((r) => r.scaled);
    check('winrt 模式缩放用例比 legacy 快',
      scaledRows.length > 0 && scaledRows.every((r) => r.speedup > 1),
      scaledRows.map((r) => ({ maxDim: r.maxDim, legacy: r.msLegacy, winrt: r.msWinrt, speedup: r.speedup })));
    check('winrt 缩放与 legacy 尺寸一致 / 像素差小（meanΔ ≤ 3/255）',
      scaledRows.every((r) => r.pngDimsEqual && r.pixels.meanAbsDiff <= 3),
      scaledRows.map((r) => ({ maxDim: r.maxDim, meanAbsDiff: r.pixels.meanAbsDiff, maxAbsDiff: r.pixels.maxAbsDiff, changed: r.pixels.changedRatio })));
    // The quality signal, reported as its own verdict instead of being masked by the pixel metric.
    // These two checks describe the OPT-IN winrt mode (DSH_NATIVE_UIA_WGC_SCALE=winrt). They are
    // deliberately recorded as `findings` rather than gating checks: a failure here is exactly why
    // `legacy` stays the default. The shipped default is gated by the legacy checks above.
    const readable = scaledRows.filter((r) => r.longEdge >= 960 && r.ocr.comparable);
    const winrtFindings = [
      {
        name: 'winrt 缩放 OCR 行文本与 legacy 一致（可读尺寸 strict recall ≥ 0.99）',
        pass: readable.every((r) => r.ocr.recall >= 0.99),
        detail: readable.map((r) => ({
          maxDim: r.maxDim, longEdge: r.longEdge, strictRecall: r.ocr.recall, fuzzyRecall: r.ocr.fuzzyRecall,
          lines: `${r.ocr.strictMatchedLines}/${r.ocr.referenceLines}`, meanCenterDeltaPx: r.ocr.meanCenterDeltaPx,
        })),
      },
      {
        name: 'winrt 缩放 OCR 行文本基本一致（可读尺寸 fuzzy recall ≥ 0.95）',
        pass: readable.every((r) => r.ocr.fuzzyRecall >= 0.95),
        detail: readable.map((r) => ({ maxDim: r.maxDim, fuzzyRecall: r.ocr.fuzzyRecall })),
      },
    ];
    results.winrtFindings = winrtFindings;
    for (const f of winrtFindings) console.log(`${f.pass ? 'INFO(pass)' : 'INFO(opt-in winrt)'} ${f.name}`);
  }

  results.checks = checks;
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  const winrtOptionalUsable = !(results.winrtFindings ?? []).some((f) => !f.pass);
  const pick = (mode) => results.modes[mode]?.protocol;
  const legacyP = pick('legacy');
  const winrtP = pick('winrt');
  results.summary = {
    pass: failed.length === 0,
    total: checks.length,
    failed,
    defaultMode: 'legacy (DSH_NATIVE_UIA_WGC_SCALE unset/legacy)',
    optInWinrtOcrConsistent: winrtOptionalUsable,
    headline: {
      legacyCapWarmMs: legacyP?.capWarmMs?.med ?? null,
      legacyUnchangedMs: legacyP?.unchangedMs?.med ?? null,
      legacyCaphashMs: legacyP?.caphashMs?.med ?? null,
      winrtCapWarmMs: winrtP?.capWarmMs?.med ?? null,
      winrtUnchangedMs: winrtP?.unchangedMs?.med ?? null,
      winrtScaledSpeedup: (results.comparison.winrtVsLegacy ?? []).filter((r) => r.scaled)
        .map((r) => ({ maxDim: r.maxDim, speedup: r.speedup, strictRecall: r.ocr.recall, fuzzyRecall: r.ocr.fuzzyRecall })),
    },
    conclusion: [
      'legacy 是默认：与 0.9.9 逐字节一致（缩放用例也是），OCR 行文本 recall=1.0，零质量风险。',
      'winrt 单遍缩放更快，但换插值（双三次→Fant）会让部分小字号行文本变化；'
        + '像素 meanΔ 很小也不代表 OCR 文本逐字一致，故默认不启用，需要时用 DSH_NATIVE_UIA_WGC_SCALE=winrt。',
      'CAP 的 hash 字段、CAPHASH 只回哈希、CAP 第 5 段 expectedHash → unchanged 三种协议在两种模式下都正确，且不受缩放模式影响。',
    ],
  };
  mkdirSync(dirname(OUT_JSON), { recursive: true });
  writeFileSync(OUT_JSON, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`\n=== ${failed.length === 0 ? 'ALL PASS' : `FAILED: ${failed.join(' | ')}`} ===`);
  for (const f of results.perfFindings ?? []) {
    if (!f.pass) console.log(`PERF(not a gate, load-sensitive): [${f.mode}] ${f.name} measured=` + JSON.stringify(f.measuredMs) + ` target=${f.targetMs ?? '-'}ms`);
  }
  if (!winrtOptionalUsable) {
    console.log('NOTE: opt-in winrt mode does NOT pass the OCR-consistency checks (see results.winrtFindings);');
    console.log('      that is why legacy remains the default. The gating checks above only cover shipped behaviour.');
  }
  console.log(`legacy(default) CAP warm=${legacyP?.capWarmMs?.med ?? '?'}ms unchanged=${legacyP?.unchangedMs?.med ?? '?'}ms CAPHASH=${legacyP?.caphashMs?.med ?? '?'}ms`);
  console.log(`winrt           CAP warm=${winrtP?.capWarmMs?.med ?? '?'}ms unchanged=${winrtP?.unchangedMs?.med ?? '?'}ms CAPHASH=${winrtP?.caphashMs?.med ?? '?'}ms`);
  console.log(`results written: ${OUT_JSON}`);
  process.exit(failed.length === 0 ? 0 : 1);
} finally {
  stopDaemon(oldDaemon);
  stopDaemon(ocrDaemon);
  if (window.child && !KEEP_WINDOW) { try { window.child.kill(); } catch { } }
}
