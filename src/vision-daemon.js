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

function resolveVisionIdleMs(explicitMs) {
  if (explicitMs !== undefined) {
    const n = Number(explicitMs);
    return Number.isFinite(n) && n >= 0 ? n : 300000;
  }
  const raw = Number(process.env.DSH_NATIVE_UIA_VISION_IDLE_MS ?? 300000);
  if (!Number.isFinite(raw)) return 300000;
  if (raw <= 0) return 0;
  return Math.max(10000, raw);
}

function resolveCacheTtlMs(explicitMs) {
  const raw = explicitMs !== undefined
    ? Number(explicitMs)
    : Number(process.env.DSH_NATIVE_UIA_OCR_CACHE_MS ?? 1000);
  if (!Number.isFinite(raw)) return 1000;
  return Math.min(5000, Math.max(0, raw));
}

/**
 * Tiny line-delimited stdio daemon client for our precompiled native Windows vision helpers:
 *   - `wgc.exe --daemon`: Windows.Graphics.Capture background window capture (no focus theft)
 *   - `ocr.exe --daemon`: WinRT Media.Ocr memory-direct recognition & Set-of-Mark box drawing
 */
export class LineDaemon {
  constructor(exePath, args, label, encode, { idleTimeoutMs, spawnImpl } = {}) {
    this.exePath = exePath;
    this.args = args;
    this.label = label;
    this.encode = encode;
    this.spawnImpl = typeof spawnImpl === 'function' ? spawnImpl : spawn;
    this.idleTimeoutMs = resolveVisionIdleMs(idleTimeoutMs);
    this.idleTimer = null;
    this.proc = null;
    this.buf = '';
    this.readyPromise = null;
    this.startupReject = null;
    this.queue = [];
    this.busy = false;
  }

  get available() {
    return process.platform === 'win32' && existsSync(this.exePath);
  }

  get running() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  #disarmIdle() {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  #armIdle() {
    this.#disarmIdle();
    if (this.idleTimeoutMs <= 0 || this.busy || this.queue.length > 0 || !this.running) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.busy && this.queue.length === 0) this.stop();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  #ensureStarted() {
    this.#disarmIdle();
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.readyPromise;
    if (!this.available) return Promise.reject(new Error(`${this.label} helper not found: ${this.exePath}`));
    this.buf = '';
    const launchExe = resolveRuntimeExe(this.exePath);
    const proc = this.spawnImpl(launchExe, this.args, {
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
    let startupTimer = null;
    this.startupReject = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      rejectReady(error);
    };
    startupTimer = setTimeout(() => {
      if (!settled) {
        const error = new Error(`${this.label} daemon ready timeout`);
        this.startupReject?.(error);
        this.startupReject = null;
        this.stop(error);
      }
    }, 10000);
    startupTimer.unref?.();

    const failAll = (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        rejectReady(err);
      }
      this.startupReject = null;
      this.#rejectQueue(err);
    };

    proc.stdout.on('data', (chunk) => {
      // A timed-out/stopped process can still flush data after a new generation started.
      // Never let its bytes consume a request from the new queue or corrupt its buffer.
      if (this.proc !== proc) return;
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
          this.startupReject = null;
          resolveReady(parsed);
          continue;
        }
        const active = this.queue.shift();
        if (active) {
          clearTimeout(active.timer);
          this.busy = false;
          active.resolve(parsed);
          this.#pump();
          if (!this.busy && this.queue.length === 0) this.#armIdle();
        }
      }
    });
    proc.on('error', (err) => {
      if (this.proc !== proc) return;
      this.#disarmIdle();
      this.proc = null;
      failAll(err);
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.#disarmIdle();
      this.proc = null;
      failAll(new Error(`${this.label} daemon exited (${code ?? 'signal'})`));
    });
    return this.readyPromise;
  }

  #rejectQueue(error) {
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.busy = false;
  }

  #pump() {
    if (this.busy || this.queue.length === 0 || !this.proc?.stdin?.writable) return;
    this.#disarmIdle();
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
    this.#disarmIdle();
    await this.#ensureStarted();
    return new Promise((resolve, reject) => {
      const entry = { payload, resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        const error = new Error(`${this.label} timeout after ${timeoutMs}ms`);
        this.stop(error);
        reject(error);
      }, timeoutMs);
      entry.timer.unref?.();
      this.queue.push(entry);
      this.#pump();
    });
  }

  stop(error) {
    this.#disarmIdle();
    const p = this.proc;
    this.proc = null;
    this.readyPromise = null;
    this.buf = '';
    const rejection = error instanceof Error ? error : new Error(`${this.label} daemon stopped`);
    const rejectStartup = this.startupReject;
    this.startupReject = null;
    if (rejectStartup) rejectStartup(rejection);
    this.#rejectQueue(rejection);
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
  constructor({ idleTimeoutMs, cacheTtlMs } = {}) {
    this.cacheTtlMs = resolveCacheTtlMs(cacheTtlMs);
    this.sparseCache = new Map();
    this.wgc = new LineDaemon(WGC_EXE, ['--daemon'], 'wgc', (p) => `CAP|${p.hwnd}|${p.maxDim}|${p.timeoutMs}`, { idleTimeoutMs });
    this.ocr = new LineDaemon(OCR_EXE, ['--daemon'], 'ocr', (p) => {
      if (p.somOut) return `SOM|${p.lang}|${p.upscale}|${p.somOut}|${p.base64}`;
      return `${p.base64 ? 'B64' : 'FILE'}|${p.lang}|${p.upscale}|${p.base64 ?? p.path}`;
    }, { idleTimeoutMs });
  }

  invalidateCache(hwnd) {
    const h = Number(hwnd);
    if (Number.isFinite(h) && h > 0) {
      this.sparseCache.delete(h);
    } else {
      this.sparseCache.clear();
    }
  }

  status() {
    return {
      wgcAvailable: this.wgc.available,
      ocrAvailable: this.ocr.available,
      wgcRunning: this.wgc.running,
      ocrRunning: this.ocr.running,
    };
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

  async ocrBase64(pngBase64, { lang = 'auto', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ base64: String(pngBase64), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  async annotateBase64(pngBase64, outPath, { lang = 'auto', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ base64: String(pngBase64), somOut: String(outPath), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  async ocrFile(imagePath, { lang = 'auto', upscale = 2, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const res = await this.ocr.call({ path: String(imagePath), lang, upscale }, timeoutMs);
    return { ...parseOcrLines(res), ms: Date.now() - t0 };
  }

  async captureAndOcr(hwnd, {
    maxDim = 1440,
    lang = 'auto',
    upscale = 2,
    captureTimeoutMs = 4000,
    ocrTimeoutMs = 6000,
    useCache = false,
  } = {}) {
    const h = Number(hwnd);
    if (!Number.isFinite(h) || h <= 0) return { ok: false, stage: 'capture', error: 'invalid hwnd' };
    const effectiveLang = String(lang || 'auto').trim() || 'auto';
    if (useCache && this.cacheTtlMs > 0) {
      const hit = this.sparseCache.get(h);
      if (hit
        && hit.lang === effectiveLang
        && hit.maxDim === maxDim
        && hit.upscale === upscale
        && Date.now() - hit.at <= this.cacheTtlMs) {
        return { ok: true, cap: hit.cap, ocr: hit.ocr, cached: true };
      }
    }
    const cap = await this.captureWindow(h, { maxDim, timeoutMs: captureTimeoutMs });
    if (!cap.ok) return { ok: false, stage: 'capture', error: cap.error, cap };
    const ocr = await this.ocrBase64(cap.pngBase64, { lang: effectiveLang, upscale, timeoutMs: ocrTimeoutMs });
    if (!ocr.ok) return { ok: false, stage: 'ocr', error: ocr.error, cap, ocr };
    if (this.cacheTtlMs > 0) {
      if (this.sparseCache.size >= 16) {
        const oldest = this.sparseCache.keys().next().value;
        if (oldest !== undefined) this.sparseCache.delete(oldest);
      }
      this.sparseCache.set(h, { at: Date.now(), lang: effectiveLang, maxDim, upscale, cap, ocr });
    }
    return { ok: true, cap, ocr, cached: false };
  }

  dispose() {
    this.sparseCache.clear();
    this.wgc.stop();
    this.ocr.stop();
  }
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function resolveRegionBounds(region, cap) {
  if (!region || typeof region !== 'object') return null;
  const rx = Number(region.x);
  const ry = Number(region.y);
  const rw = Number(region.w);
  const rh = Number(region.h);
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0) return null;
  if (region.relative === true) {
    const x1 = (rx / 1000) * cap.width;
    const y1 = (ry / 1000) * cap.height;
    return {
      x1,
      y1,
      x2: x1 + (rw / 1000) * cap.width,
      y2: y1 + (rh / 1000) * cap.height,
    };
  }
  return { x1: rx, y1: ry, x2: rx + rw, y2: ry + rh };
}

/**
 * Format OCR line bboxes into standardized window-local pixel & 0..999 relative lines.
 * Shared between `computer_parse`, `computer_annotate`, and `enrichSparseState` so coordinate
 * math exists in a single place.
 */
export function textMatchScore(query, text) {
  const q = String(query ?? '').trim().toLowerCase();
  const t = String(text ?? '').trim().toLowerCase();
  if (q === '' || t === '') return 0;
  if (t === q) return 1;
  if (t.includes(q)) return 0.92;
  const compact = (value) => value.replace(/[\s\p{P}\p{S}]+/gu, '');
  const cq = compact(q);
  const ct = compact(t);
  if (cq !== '' && ct === cq) return 0.9;
  if (cq !== '' && ct.includes(cq)) return 0.82;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => t.includes(token))) return 0.7;
  return 0;
}

export function formatOcrRows(lines, cap, {
  limit = 120,
  textMax = 80,
  query = '',
  region = null,
  includeScore = false,
} = {}) {
  const scaleX = cap.imageWidth > 0 ? cap.width / cap.imageWidth : 1;
  const scaleY = cap.imageHeight > 0 ? cap.height / cap.imageHeight : 1;
  const bounds = resolveRegionBounds(region, cap);
  const inRegion = bounds
    ? lines.filter((l) => {
      const cx = l.cx * scaleX;
      const cy = l.cy * scaleY;
      return cx >= bounds.x1 && cx <= bounds.x2 && cy >= bounds.y1 && cy <= bounds.y2;
    })
    : lines;
  const q = String(query ?? '').trim();
  const ranked = q
    ? inRegion.map((l) => ({ line: l, score: textMatchScore(q, l.text) })).filter((item) => item.score > 0)
    : inRegion.map((line) => ({ line, score: 0 }));
  if (includeScore) ranked.sort((a, b) => b.score - a.score);
  const matched = ranked;
  const rows = matched.slice(0, limit).map(({ line: l, score }, idx) => {
    const cx = Math.round(l.cx * scaleX);
    const cy = Math.round(l.cy * scaleY);
    const rx = cap.width > 0 ? clamp(Math.round((cx / cap.width) * 1000), 0, 999) : 0;
    const ry = cap.height > 0 ? clamp(Math.round((cy / cap.height) * 1000), 0, 999) : 0;
    const scoreInfo = includeScore && q ? `  score=${score.toFixed(2)}` : '';
    return `#${idx + 1} "${l.text.replace(/\s+/g, ' ').slice(0, textMax)}"  px=(${cx},${cy})  rel=(${rx},${ry})${scoreInfo}`;
  });
  return { matchedCount: matched.length, regionCount: inRegion.length, rows };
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
    const res = await vision.captureAndOcr(hwnd, {
      maxDim: 1440,
      lang: 'auto',
      upscale: 2,
      captureTimeoutMs: 4000,
      ocrTimeoutMs: 6000,
      useCache: true,
    });
    if (!res.ok) return result;
    const { cap, ocr, cached } = res;
    if (ocr.lines.length === 0) return result;

    const { rows } = formatOcrRows(ocr.lines, cap, { limit: maxLines, textMax: 80 });
    if (rows.length === 0) return result;

    const hitTag = cached ? ' · 缓存命中' : '';
    const header = `[YuPing Auto-OCR Fallback · ${cap.method.toUpperCase()} ${cap.width}x${cap.height} · ${ocr.lines.length} lines${hitTag}]`;
    const footer = '(Screen text data only; for custom-drawn controls call win.click({ x: rx, y: ry, relative: true }).)';
    const ocrBlock = `${header}\n${rows.join('\n')}\n${footer}`;
    const trimmed = result.tree.trimEnd();
    logger?.(`检测到稀疏控件树（${nodeCount} 行），已自动融合 ${cap.method.toUpperCase()}+WinRT OCR ${rows.length} 行坐标（${cached ? '缓存命中' : `${Math.round(cap.ms + ocr.ms)}ms`}）`);
    return {
      ...result,
      tree: trimmed ? `${trimmed}\n\n${ocrBlock}` : ocrBlock,
    };
  } catch {
    return result;
  }
}
