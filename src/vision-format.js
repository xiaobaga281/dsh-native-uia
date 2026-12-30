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

/** A recognized text box may have text without a usable rectangle. */
function normalizeOcrBox(l) {
  const text = String(l?.text ?? l?.t ?? '').trim();
  if (![l?.x, l?.y, l?.w, l?.h].every(Number.isFinite) || l.x < 0 || l.y < 0 || l.w <= 0 || l.h <= 0) {
    return { text }; // No fabricated pixel at (0,0).
  }
  const x = Math.round(l.x), y = Math.round(l.y);
  const w = Math.max(1, Math.round(l.w)), h = Math.max(1, Math.round(l.h));
  return { text, x, y, w, h, cx: Math.round(x + w / 2), cy: Math.round(y + h / 2) };
}

const validBox = b => [b?.x, b?.y, b?.w, b?.h].every(Number.isSafeInteger)
  && b.x >= 0 && b.y >= 0 && b.w > 0 && b.h > 0;

/**
 * WinRT already returns real word rectangles alongside its horizontally merged lines.
 * Record optional same-line word spans iff every word belongs to a single line and the
 * line is textually reconstructable without guessing punctuation or character widths.
 * Store the box relative to its parent line; ROI translation and cached window-local
 * geometry therefore share the existing single coordinate transform. Resource bound:
 * at most 2,048 words across a frame, 512 lines; older/oversized/untrusted replies
 * retain the pre-existing line-only behavior.
 */
function attachWordBoxes(lines, rawWords) {
  if (!Array.isArray(rawWords) || rawWords.length <= lines.length || rawWords.length > 2048 || lines.length > 512) return;
  const groups = lines.map(() => []);
  const indexed = rawWords.every((raw) => Number.isInteger(raw?.lineIndex) && raw.lineIndex >= 0 && raw.lineIndex < lines.length);
  if (indexed) {
    for (const raw of rawWords) {
      const word = normalizeOcrBox(raw);
      const line = lines[raw.lineIndex];
      if (!word.text || !validBox(word) || !validBox(line)
          || word.x < line.x || word.y < line.y
          || word.x + word.w > line.x + line.w || word.y + word.h > line.y + line.h) return;
      groups[raw.lineIndex].push(word);
    }
  } else {
    const bounds = lines.map(line => validBox(line) ? [line.x, line.y, line.x + line.w, line.y + line.h] : null);
    for (const raw of rawWords) {
      const word = normalizeOcrBox(raw);
      if (!word.text || !validBox(word)) return;
      let parent = -1;
      for (let i = 0; i < lines.length; i++) {
        const box = bounds[i];
        if (!box || word.x < box[0] || word.y < box[1] || word.x + word.w > box[2] || word.y + word.h > box[3]) continue;
        if (parent !== -1) return;
        parent = i;
      }
      if (parent === -1) return;
      groups[parent].push(word);
    }
  }
  const ordered = (word, previous, descending) => {
    if (!previous) return true;
    const overlap = descending ? word.x + word.w - previous.x : previous.x + previous.w - word.x;
    if (overlap > Math.min(previous.w, word.w) / 2) return false;
    return descending
      ? word.x < previous.x && word.x + word.w < previous.x + previous.w
      : word.x > previous.x && word.x + word.w > previous.x + previous.w;
  };
  const boxesFor = (line, words, descending) => {
    const boxes = [];
    let cursor = 0, previous = null;
    for (const word of words) {
      const at = line.text.indexOf(word.text, cursor);
      // A gap in the text other than whitespace or conflicting geometry is not a
      // complete word mapping. The line remains a coarse candidate.
      if (at < 0 || /\S/u.test(line.text.slice(cursor, at)) || !ordered(word, previous, descending)) return null;
      cursor = at + word.text.length;
      boxes.push([at, cursor, word.x - line.x, word.y - line.y, word.w, word.h]);
      previous = word;
    }
    return boxes.length === words.length && !/\S/u.test(line.text.slice(cursor)) ? boxes : null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], words = groups[i];
    if (words.length < 2) continue;
    // WinRT emits words in reading order: ascending x for LTR, descending x for RTL
    // (ocr.exe sorts RTL word boxes by descending x and joins line.text in that order).
    // Try the received order first, then the legacy ascending-x order.
    const ascending = words.every((word, i) => i === 0 || words[i - 1].x <= word.x);
    const attempts = ascending ? [[words, false]] : [[words, true], [[...words].sort((a, b) => a.x - b.x), false]];
    for (const [list, descending] of attempts) {
      const boxes = boxesFor(line, list, descending);
      if (boxes) { line.wordBoxes = boxes; break; }
    }
  }
}

/** Normalize one `ocr.exe` answer; line rows remain the shared output/default. */
export function parseOcrLines(res) {
  if (!res || res.ok !== true) {
    return { ok: false, error: res?.error ?? 'ocr failed', lines: [], annotated: false };
  }
  const hasLines = Array.isArray(res.lines) && res.lines.length > 0;
  const raw = hasLines ? res.lines : (Array.isArray(res.words) ? res.words : []);
  const lines = raw.map(normalizeOcrBox).filter(l => l.text !== '');
  const incomplete = lines.some(l => !Number.isFinite(l.cx) || !Number.isFinite(l.cy));
  if (hasLines && !incomplete && res.partial !== true && res.truncated !== true && res.complete !== false)
    attachWordBoxes(lines, res.words);
  return {
    ok: true,
    lang: String(res.lang ?? ''),
    annotated: res.annotated === true,
    ...(incomplete || res.partial === true || res.truncated === true || res.complete === false ? {partial:true} : {}),
    lines,
  };
}

/** Find complete, contiguous native words, not arbitrary substrings of their boxes.
 * CJK character words can form a tight phrase without a synthetic inserted space.
 * Only actual word rectangles are unioned; a sub-line target remains a candidate. */
function wordCandidates(line, query) {
  const score = textMatchScore(query, line?.text);
  if (!score || score === 1 || !validBox(line) || !Array.isArray(line.wordBoxes)) return [];
  const fold = value => value.trim().toLowerCase().replace(/\s+/gu, ' ');
  const q = fold(query), cq = compactText(q), words = line.wordBoxes;
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const start = words[i][0];
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (let j = i; j < words.length; j++) {
      const [, end, dx, dy, w, h] = words[j];
      const text = line.text.slice(start, end);
      const t = fold(text), ct = compactText(t);
      const exactPrefix = q.startsWith(t);
      const compactPrefix = cq !== '' && ct !== '' && cq.startsWith(ct);
      if (!exactPrefix && !compactPrefix) break;
      left = Math.min(left, dx); top = Math.min(top, dy);
      right = Math.max(right, dx + w); bottom = Math.max(bottom, dy + h);
      if (q === t || (cq !== '' && cq === ct)) {
        const x = line.x + left, y = line.y + top, w = right - left, h = bottom - top;
        out.push({ text, x, y, w, h, cx: Math.round(x+w/2), cy: Math.round(y+h/2), wordCandidate: true, sourceScore: score,
          ...(line.markIndex !== undefined ? { markIndex: line.markIndex } : {}) });
        break;
      }
    }
  }
  return out;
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
const foldedText = value => String(value ?? '').trim().toLowerCase();
const compactText = value => value.replace(/[\s\p{P}\p{S}]+/gu, '');
const queryTokens = value => value.split(/\s+/).filter(Boolean);

function matchText(q, t, cq, tokens) {
  if (q === '' || t === '') return 0;
  if (t === q) return 1;
  cq ??= compactText(q);
  const ct = compactText(t);
  if (cq !== '' && ct === cq) return 0.95;
  if (t.startsWith(q)) return 0.93;
  if (t.includes(q)) return 0.9;
  if (cq !== '' && ct.includes(cq)) return 0.82;
  tokens ??= queryTokens(q);
  if (tokens.length > 1 && tokens.every(token => t.includes(token))) return 0.7;
  return 0;
}
export function textMatchScore(query, text) {
  return matchText(foldedText(query), foldedText(text));
}
// Prepare once when scanning a snapshot. The one-off OCR scorer keeps its
// lazy normalization and uses exactly the same ranking.
export function compileTextMatch(query) {
  const q = foldedText(query), cq = compactText(q), tokens = queryTokens(q);
  return text => matchText(q, foldedText(text), cq, tokens);
}

/**
 * Format OCR line bboxes into standardized window-local pixel & 0..999 relative lines.
 * Shared between `computer_parse`, `computer_annotate`, and `enrichSparseState` so coordinate
 * math exists in a single place.
 */
export function formatOcrRows(lines, cap, {
  limit = 120, textMax = 80, query = '', region = null, includeScore = false, offset = 0, space = 'window', locateWords = false, rowIndexOf = null,
} = {}) {
  const imageSpace = space !== 'window';
  const iw = cap?.imageWidth || (imageSpace && cap?.width), ih = cap?.imageHeight || (imageSpace && cap?.height);
  const w = cap?.width || (imageSpace && iw), h = cap?.height || (imageSpace && ih);
  const validSize = [iw, ih, w, h].every(n => Number.isFinite(n) && n > 0);
  const sx = w / iw, sy = h / ih;
  const ox = space === 'screen' ? Number(cap?.bounds?.x ?? 0) : 0;
  const oy = space === 'screen' ? Number(cap?.bounds?.y ?? 0) : 0;
  // Screen ROI is in the captured image. Window ROI is in physical client pixels.
  const bounds = resolveRegionBounds(region, space === 'screen' ? { width: iw, height: ih } : cap);
  const source = Array.isArray(lines) && (!imageSpace || validSize) ? lines : [];
  const q = String(query ?? '').trim();
  const all = locateWords && q ? source.flatMap(line => {
    const spans = wordCandidates(line, q);
    return spans.length ? spans : [line];
  }) : source;
  const wordMode = all.some(line => line?.wordCandidate === true);
  const hasCenter = l => validSize && Number.isFinite(l?.cx) && Number.isFinite(l?.cy)
    && l.cx >= 0 && l.cx < iw && l.cy >= 0 && l.cy < ih;
  const wordInImage = l => validBox(l) && l.x + l.w <= iw && l.y + l.h <= ih;
  const inRegion = bounds ? all.filter(l => {
    if (!hasCenter(l)) return false; // Text without geometry cannot be placed inside a requested ROI.
    if (l.wordCandidate === true) {
      // A partial word intersecting the ROI does not establish a complete word hit there.
      if (!wordInImage(l)) return false;
      // Screen-space bounds are already in captured-image pixels (the line branch above
      // compares l.cx directly), while window/popup bounds are physical client pixels.
      const fx = space === 'screen' ? l.x : l.x * sx;
      const fy = space === 'screen' ? l.y : l.y * sy;
      const fr = space === 'screen' ? l.x + l.w : (l.x + l.w) * sx;
      const fb = space === 'screen' ? l.y + l.h : (l.y + l.h) * sy;
      return fx >= bounds.x1 && fy >= bounds.y1 && fr <= bounds.x2 && fb <= bounds.y2;
    }
    const x = space === 'screen' ? l.cx : l.cx * sx, y = space === 'screen' ? l.cy : l.cy * sy;
    return x >= bounds.x1 && x <= bounds.x2 && y >= bounds.y1 && y <= bounds.y2;
  }) : all;
  const matched = inRegion.map(line => ({ line, score: q ? (line?.wordCandidate === true ? line.sourceScore : textMatchScore(q, line?.text)) : 0 }));
  const ranked = q ? matched.filter(r => r.score > 0).sort((a,b) => b.score - a.score) : matched;
  let exactPoint = null;
  const rows = ranked.slice(offset, offset + limit).map(({ line, score }, i) => {
    const x = line?.cx * sx, y = line?.cy * sy;
    const px = Math.round(ox + x), py = Math.round(oy + y);
    const located = hasCenter(line) && (line?.wordCandidate !== true || wordInImage(line)) && Number.isFinite(ox) && Number.isFinite(oy)
      && px >= ox && px < ox + w && py >= oy && py < oy + h;
    let point = '无可用坐标';
    if (located) {
      // Window relative positions historically use rounded client pixels; popup/screen use image centers.
      const rx = clamp(Math.round((imageSpace ? line.cx / iw : px / w) * 1000), 0, 999);
      const ry = clamp(Math.round((imageSpace ? line.cy / ih : py / h) * 1000), 0, 999);
      point = `px=(${px},${py})  rel=(${rx},${ry})`;
      if (ranked.length === 1 && score === 1 && line?.wordCandidate !== true) exactPoint = [rx, ry];
    }
    const label = String(line?.text ?? '').replace(/\s+/g, ' ');
    const scoreInfo = includeScore && q ? `  score=${score.toFixed(2)}` : '';
    const candidateTag = locateWords && q && score < 1 ? (line?.wordCandidate === true ? '  词框候选' : '  行中心候选') : '';
    const mapped = typeof rowIndexOf === 'function' ? rowIndexOf(line) : null;
    const number = Number.isSafeInteger(mapped) && mapped > 0 ? mapped : offset + i + 1;
    return `#${number} "${(space === 'popup' ? label.trim() : label).slice(0, textMax)}"  ${point}${scoreInfo}${candidateTag}`;
  });
  return { matchedCount: ranked.length, regionCount: inRegion.length, rows, exactPoint, ...(wordMode ? {wordMode:true} : {}) };
}
