/**
 * Pure formatting/parsing helpers for 御屏's OCR pipeline.
 *
 * Everything here is side-effect free: helper stdout → OCR line objects, region/coordinate math,
 * and the `#n "text"  px=(x,y)  rel=(rx,ry)` row format shared by `computer_parse`,
 * `computer_annotate`, `computer_find`, `computer_wait` and the sparse-UIA auto-OCR fallback.
 * `vision-daemon.js` re-exports the public names so existing importers keep working.
 */

/** `worker/screen-capture.ps1` prints exactly one compact JSON object on stdout. Tolerate a BOM or
 * stray diagnostic lines by scanning from the end for the last parsable object. */
export function parseScreenCaptureStdout(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].replace(/^\uFEFF/, '');
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Keep scanning: a warning line may still precede the real payload.
    }
  }
  return null;
}

/** Normalize one `ocr.exe` answer into `{ ok, lang, annotated, lines }` with center points. */
export function parseOcrLines(res) {
  if (!res || res.ok !== true) {
    return { ok: false, error: res?.error ?? 'ocr failed', lines: [], annotated: false };
  }
  const raw = Array.isArray(res.lines) && res.lines.length > 0
    ? res.lines
    : (Array.isArray(res.words) ? res.words : []);
  let incomplete = false;
  const lines = raw.map((l) => {
    const text = String(l?.text ?? l?.t ?? '').trim();
    if (![l?.x, l?.y, l?.w, l?.h].every(Number.isFinite) || l.x < 0 || l.y < 0 || l.w <= 0 || l.h <= 0) {
      if (text) incomplete = true;
      return { text }; // Keep readable text without inventing a pixel at (0,0).
    }
    const x = Math.round(Number(l.x ?? 0));
    const y = Math.round(Number(l.y ?? 0));
    const w = Math.max(1, Math.round(Number(l.w ?? 0)));
    const h = Math.max(1, Math.round(Number(l.h ?? 0)));
    return {
      text,
      x, y, w, h,
      cx: Math.round(x + w / 2),
      cy: Math.round(y + h / 2),
    };
  }).filter((l) => l.text !== '');
  return {
    ok: true,
    lang: String(res.lang ?? ''),
    annotated: res.annotated === true,
    ...(incomplete || res.partial === true || res.truncated === true || res.complete === false ? {partial:true} : {}),
    lines,
  };
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function resolveRegionBounds(region, cap) {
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
 * Rank one text line against a query.
 * Exact > compact exact > prefix > substring > punctuation-insensitive substring > all-tokens.
 * Shared by the OCR row filters, `computer_find`'s UIA snapshot search and full-desktop rows.
 */
export function textMatchScore(query, text) {
  const q = String(query ?? '').trim().toLowerCase();
  const t = String(text ?? '').trim().toLowerCase();
  if (q === '' || t === '') return 0;
  if (t === q) return 1;
  const compact = (value) => value.replace(/[\s\p{P}\p{S}]+/gu, '');
  const cq = compact(q);
  const ct = compact(t);
  if (cq !== '' && ct === cq) return 0.95;
  if (t.startsWith(q)) return 0.93;
  if (t.includes(q)) return 0.9;
  if (cq !== '' && ct.includes(cq)) return 0.82;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => t.includes(token))) return 0.7;
  return 0;
}

/**
 * Format OCR line bboxes into standardized window-local pixel & 0..999 relative lines.
 * Shared between `computer_parse`, `computer_annotate`, and `enrichSparseState` so coordinate
 * math exists in a single place.
 */
export function formatOcrRows(lines, cap, {
  limit = 120,
  textMax = 80,
  query = '',
  region = null,
  includeScore = false,
  offset = 0,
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
  if (q) ranked.sort((a, b) => b.score - a.score);
  const matched = ranked;
  let exactPoint = null;
  const rows = matched.slice(offset, offset + limit).map(({ line: l, score }, idx) => {
    const cx = Math.round(l.cx * scaleX);
    const cy = Math.round(l.cy * scaleY);
    const rx = cap.width > 0 ? clamp(Math.round((cx / cap.width) * 1000), 0, 999) : 0;
    const ry = cap.height > 0 ? clamp(Math.round((cy / cap.height) * 1000), 0, 999) : 0;
    // An OCR ranking is not a locator. Only expose a point for one entire exact row,
    // counting every match before pagination and validating its native image geometry.
    const located = [cap.width, cap.height, cap.imageWidth, cap.imageHeight].every(n => Number.isFinite(n) && n > 0)
      && Number.isFinite(l.cx) && Number.isFinite(l.cy) && cx >= 0 && cx < cap.width && cy >= 0 && cy < cap.height;
    if (matched.length === 1 && score === 1 && located) exactPoint = [rx, ry];
    const scoreInfo = includeScore && q ? `  score=${score.toFixed(2)}` : '';
    return `#${offset + idx + 1} "${l.text.replace(/\s+/g, ' ').slice(0, textMax)}"${located ? `  px=(${cx},${cy})  rel=(${rx},${ry})` : '  无可用坐标'}${scoreInfo}`;
  });
  return { matchedCount: matched.length, regionCount: inRegion.length, rows, exactPoint };
}
