import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN_DIR = fileURLToPath(new URL('../worker/bin/', import.meta.url));
const WGC_EXE = join(BIN_DIR, 'wgc.exe');
const OCR_EXE = join(BIN_DIR, 'ocr.exe');
const RUNTIME_BIN_DIR = join(homedir(), '.dsh', 'native-uia', 'bin');

/**
 * Copy a precompiled helper into `~/.dsh/native-uia/bin/` when newer so it launches at normal
 * Medium Integrity even if the plugin repo directory carries an inherited Low Mandatory Level
 * (which would otherwise cause Windows UIPI to block WGC and PrintWindow with E_ACCESSDENIED).
 */
function resolveRuntimeExe(srcPath) {
  if (process.platform !== 'win32' || !existsSync(srcPath)) return srcPath;
  try {
    mkdirSync(RUNTIME_BIN_DIR, { recursive: true });
    const dest = join(RUNTIME_BIN_DIR, basename(srcPath));
    const srcSt = statSync(srcPath);
    let needCopy = true;
    if (existsSync(dest)) {
      const dstSt = statSync(dest);
      needCopy = dstSt.size !== srcSt.size || dstSt.mtimeMs < srcSt.mtimeMs;
    }
    if (needCopy) copyFileSync(srcPath, dest);
    return dest;
  } catch {
    return srcPath;
  }
}

/**
 * Tiny line-delimited stdio daemon client for our precompiled native Windows vision helpers:
 *   - `wgc.exe --daemon`: Windows.Graphics.Capture background window capture (no focus theft)
 *   - `ocr.exe --daemon`: WinRT Media.Ocr memory-direct recognition & Set-of-Mark box drawing
 */
class LineDaemon {
  constructor(exePath, args, label, encode) {
    this.exePath = exePath;
    this.args = args;
    this.label = label;
    this.encode = encode;
    this.proc = null;
    this.buf = '';
    this.readyPromise = null;
    this.queue = [];
    this.busy = false;
  }

  get available() {
    return process.platform === 'win32' && existsSync(this.exePath);
  }

  #ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.readyPromise;
    if (!this.available) return Promise.reject(new Error(`${this.label} helper not found: ${this.exePath}`));
    this.buf = '';
    const launchExe = resolveRuntimeExe(this.exePath);
    const proc = spawn(launchExe, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    let resolveReady;
    let rejectReady;
    let settled = false;
    this.readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const startupTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectReady(new Error(`${this.label} daemon ready timeout`));
        this.stop();
      }
    }, 10000);
    startupTimer.unref?.();

    const failAll = (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        rejectReady(err);
      }
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        clearTimeout(item.timer);
        item.reject(err);
      }
      this.busy = false;
    };

    proc.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let nl;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          resolveReady(parsed);
          continue;
        }
        const active = this.queue.shift();
        if (active) {
          clearTimeout(active.timer);
          this.busy = false;
          active.resolve(parsed);
          this.#pump();
        }
      }
    });
    proc.on('error', (err) => {
      if (this.proc === proc) this.proc = null;
      failAll(err);
    });
    proc.on('exit', (code) => {
      if (this.proc === proc) this.proc = null;
      failAll(new Error(`${this.label} daemon exited (${code ?? 'signal'})`));
    });
    return this.readyPromise;
  }

  #pump() {
    if (this.busy || this.queue.length === 0 || !this.proc?.stdin?.writable) return;
    const next = this.queue[0];
    this.busy = true;
    try {
      this.proc.stdin.write(`${this.encode(next.payload)}\n`);
    } catch (err) {
      this.queue.shift();
      clearTimeout(next.timer);
      this.busy = false;
      next.reject(err);
      this.#pump();
    }
  }

  async call(payload, timeoutMs = 10000) {
    await this.#ensureStarted();
    return new Promise((resolve, reject) => {
      const entry = { payload, resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        this.stop();
        reject(new Error(`${this.label} timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      entry.timer.unref?.();
      this.queue.push(entry);
      this.#pump();
    });
  }

  stop() {
    const p = this.proc;
    this.proc = null;
    this.readyPromise = null;
    this.busy = false;
    if (p) {
      try { p.stdin?.end(); } catch { }
      try { p.kill(); } catch { }
    }
  }
}

function parseOcrLines(res) {
  if (!res || res.ok !== true) {
    return { ok: false, error: res?.error ?? 'ocr failed', lines: [], annotated: false };
  }
  const raw = Array.isArray(res.lines) && res.lines.length > 0
    ? res.lines
    : (Array.isArray(res.words) ? res.words : []);
  const lines = raw.map((l) => {
    const x = Math.round(Number(l.x ?? 0));
    const y = Math.round(Number(l.y ?? 0));
    const w = Math.max(1, Math.round(Number(l.w ?? 0)));
    const h = Math.max(1, Math.round(Number(l.h ?? 0)));
    return {
      text: String(l.text ?? l.t ?? '').trim(),
      x, y, w, h,
      cx: Math.round(x + w / 2),
      cy: Math.round(y + h / 2),
    };
  }).filter((l) => l.text !== '');
  return {
    ok: true,
    lang: String(res.lang ?? ''),
    annotated: res.annotated === true,
    lines,
  };
}

/**
 * Resident WGC + WinRT OCR / Set-of-Mark helper backing `computer_parse` and `computer_annotate`.
 * (Live window streaming is owned exclusively by `@deepseek-ai/dsh-app-cast` via GPU shared textures.)
 */
export class VisionDaemon {
  constructor() {
    this.wgc = new LineDaemon(WGC_EXE, ['--daemon'], 'wgc', (p) => `CAP|${p.hwnd}|${p.maxDim}|${p.timeoutMs}`);
    this.ocr = new LineDaemon(OCR_EXE, ['--daemon'], 'ocr', (p) => {
      if (p.somOut) return `SOM|${p.lang}|${p.upscale}|${p.somOut}|${p.base64}`;
      return `${p.base64 ? 'B64' : 'FILE'}|${p.lang}|${p.upscale}|${p.base64 ?? p.path}`;
    });
  }

  async captureWindow(hwnd, { maxDim = 960, timeoutMs = 8000 } = {}) {
    const h = Number(hwnd);
    if (!Number.isFinite(h) || h <= 0) return { ok: false, error: 'invalid hwnd' };
    const t0 = Date.now();
    const res = await this.wgc.call({ hwnd: h, maxDim, timeoutMs }, timeoutMs);
    const ms = Date.now() - t0;
    if (!res || res.ok !== true || !res.pngBase64) {
      return { ok: false, error: res?.error ?? 'wgc capture failed', ms };
    }
    const imageWidth = Number(res.width ?? 0);
    const imageHeight = Number(res.height ?? 0);
    const width = Number(res.rect?.w ?? res.nativeWidth ?? imageWidth) || imageWidth;
    const height = Number(res.rect?.h ?? res.nativeHeight ?? imageHeight) || imageHeight;
    return {
      ok: true,
      method: String(res.method ?? 'wgc'),
      hwnd: h,
      width,
      height,
      imageWidth,
      imageHeight,
      rect: res.rect ?? null,
      pngBase64: String(res.pngBase64),
      ms,
    };
  }

  async ocrBase64(pngBase64, { lang = 'zh-Hans-CN', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ base64: String(pngBase64), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  async annotateBase64(pngBase64, outPath, { lang = 'zh-Hans-CN', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ base64: String(pngBase64), somOut: String(outPath), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  async ocrFile(imagePath, { lang = 'zh-Hans-CN', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ path: String(imagePath), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  dispose() {
    this.wgc.stop();
    this.ocr.stop();
  }
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/**
 * Format OCR line bboxes into standardized window-local pixel & 0..999 relative lines.
 * Shared between `computer_parse`, `computer_annotate`, and `enrichSparseState` so coordinate
 * math exists in a single place.
 */
export function formatOcrRows(lines, cap, { limit = 120, textMax = 80, query = '' } = {}) {
  const scaleX = cap.imageWidth > 0 ? cap.width / cap.imageWidth : 1;
  const scaleY = cap.imageHeight > 0 ? cap.height / cap.imageHeight : 1;
  const q = String(query ?? '').trim().toLowerCase();
  const matched = q ? lines.filter((l) => l.text.toLowerCase().includes(q)) : lines;
  const rows = matched.slice(0, limit).map((l, idx) => {
    const cx = Math.round(l.cx * scaleX);
    const cy = Math.round(l.cy * scaleY);
    const rx = cap.width > 0 ? clamp(Math.round((cx / cap.width) * 1000), 0, 999) : 0;
    const ry = cap.height > 0 ? clamp(Math.round((cy / cap.height) * 1000), 0, 999) : 0;
    return `#${idx + 1} "${l.text.replace(/\s+/g, ' ').slice(0, textMax)}"  px=(${cx},${cy})  rel=(${rx},${ry})`;
  });
  return { matchedCount: matched.length, rows };
}

/**
 * When `getState()` returns a sparse accessibility tree (< `minNodes` non-empty lines, typical of
 * Canvas / Electron / custom-drawn / game windows), automatically capture the window in the
 * background and append local WinRT OCR coordinates onto `result.tree` in-place, saving an extra
 * LLM round-trip while staying 100% compatible with official `StateResult` Zod parsing.
 */
export async function enrichSparseState(vision, request, result, {
  minNodes = 5,
  maxLines = 60,
  enabled = process.env.DSH_NATIVE_UIA_AUTO_OCR !== '0',
  logger,
} = {}) {
  if (enabled !== true) return result;
  if (request?.method !== 'getState' || request?.params?.showDiff === true) return result;
  if (!result || typeof result !== 'object' || typeof result.tree !== 'string' || result.truncated === true) return result;

  const nodeCount = result.tree.split(/\r?\n/).filter((l) => l.trim() !== '').length;
  if (nodeCount >= minNodes) return result;

  const hwnd = Number(result.windowId ?? request.params?.windowId ?? result.focusedWindowId ?? 0);
  if (!Number.isFinite(hwnd) || hwnd <= 0) return result;

  try {
    const cap = await vision.captureWindow(hwnd, { maxDim: 1440, timeoutMs: 4000 });
    if (!cap.ok) return result;
    const ocr = await vision.ocrBase64(cap.pngBase64, { lang: 'zh-Hans-CN', upscale: 2, timeoutMs: 6000 });
    if (!ocr.ok || ocr.lines.length === 0) return result;

    const { rows } = formatOcrRows(ocr.lines, cap, { limit: maxLines, textMax: 80 });
    if (rows.length === 0) return result;

    const header = `[YuPing Auto-OCR Fallback · ${cap.method.toUpperCase()} ${cap.width}x${cap.height} · ${ocr.lines.length} lines]`;
    const footer = '(Screen text data only; for custom-drawn controls call win.click({ x: rx, y: ry, relative: true }).)';
    const ocrBlock = `${header}\n${rows.join('\n')}\n${footer}`;
    const trimmed = result.tree.trimEnd();
    logger?.(`检测到稀疏控件树（${nodeCount} 行），已自动融合 ${cap.method.toUpperCase()}+WinRT OCR ${rows.length} 行坐标（${Math.round(cap.ms + ocr.ms)}ms）`);
    return {
      ...result,
      tree: trimmed ? `${trimmed}\n\n${ocrBlock}` : ocrBlock,
    };
  } catch {
    return result;
  }
}
