import { text } from './runtime.js';

export const CJK = /[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f]/;
export const isCjk = (ch) => ch !== undefined && ch !== '' && CJK.test(ch);

/**
 * Windows OCR emits one "word" per CJK character. Rendered raw, a single line of Chinese prose
 * became dozens of one-character click targets — 542 words / 409 targets on one measured window —
 * and each target is meaningless to click or to read. Rebuild visual lines from the bounding boxes
 * so one target is one phrase.
 *
 * Grouping is deliberately conservative: same line (>=60% vertical overlap), horizontal gap no
 * larger than 1.6 character widths (so separate columns never merge), and only the few recent
 * lines are considered (so interleaved baselines cannot chain unrelated rows together).
 */
export function groupOcrWords(words, { maxGapFactor = 2.0, lineOverlap = 0.6 } = {}) {
  const usable = (words ?? []).filter((w) => w
    && Number.isFinite(w.cx) && Number.isFinite(w.cy)
    && w.rect && w.rect.w > 0 && w.rect.h > 0
    && String(w.text ?? '').trim() !== '');
  const sorted = usable.slice().sort((a, b) => (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x));
  const lines = [];
  for (const w of sorted) {
    const unit = Math.max(4, Math.min(w.rect.h, w.rect.w));
    let best = null;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 4; i--) {
      const candidate = lines[i];
      const overlap = Math.min(candidate.rect.y + candidate.rect.h, w.rect.y + w.rect.h) - Math.max(candidate.rect.y, w.rect.y);
      const minH = Math.min(candidate.rect.h, w.rect.h);
      if (minH <= 0 || overlap / minH < lineOverlap) continue;
      const gap = w.rect.x - (candidate.rect.x + candidate.rect.w);
      if (gap > unit * maxGapFactor || gap < -unit * 2) continue;
      best = candidate; break;
    }
    if (best === null) {
      lines.push({ text: String(w.text), rect: { ...w.rect }, members: [{ cx: w.cx, cy: w.cy }] });
      continue;
    }
    const prev = best.text;
    const prevChar = prev.slice(-1);
    const nextChar = String(w.text)[0];
    const needsSpace = !isCjk(prevChar) && !isCjk(nextChar) && !/\s$/.test(prev);
    best.text = prev + (needsSpace ? ' ' : '') + String(w.text);
    best.members.push({ cx: w.cx, cy: w.cy });
    const right = Math.max(best.rect.x + best.rect.w, w.rect.x + w.rect.w);
    const bottom = Math.max(best.rect.y + best.rect.h, w.rect.y + w.rect.h);
    best.rect.x = Math.min(best.rect.x, w.rect.x);
    best.rect.y = Math.min(best.rect.y, w.rect.y);
    best.rect.w = right - best.rect.x;
    best.rect.h = bottom - best.rect.y;
  }
  return lines.map((l) => ({
    text: l.text,
    words: l.members.length,
    members: l.members,
    rect: l.rect,
    cx: Math.round(l.rect.x + l.rect.w / 2),
    cy: Math.round(l.rect.y + l.rect.h / 2),
  }));
}

/**
 * Decide which OCR text is NOT already addressable through the element tree, and where to click.
 * Exported as a pure function so the same rule is used by the tool, the unit tests and the live
 * A/B measurement — a rule that only exists inside a tool handler cannot be tested or compared.
 */
// Exported so the measurement script compares against the SAME cover set the tool uses — a
// second copy in scripts/ had already become a divergence risk (measure-parse used to duplicate
// this list verbatim).
export const OCR_COVER = new Set(['Button', 'Edit', 'Text', 'Hyperlink', 'ListItem', 'MenuItem', 'CheckBox', 'RadioButton', 'TabItem', 'ComboBox', 'Slider', 'Spinner', 'TreeItem', 'DataItem', 'HeaderItem', 'Link']);

export function ocrCoverers(nodes) {
  return (nodes ?? []).filter((n) => OCR_COVER.has(String(n.controlType))
    && String(n.name ?? '').trim() !== ''
    && n.rect && n.rect.w > 0 && n.rect.h > 0
    && n.isOffscreen !== true);
}

export function ocrTargets(nodes, words) {
  const coverers = ocrCoverers(nodes);
  const inRect = (r, x, y) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  const covered = (x, y) => coverers.some((n) => inRect(n.rect, x, y));
  const grouped = groupOcrWords(words);
  const targets = [];
  for (const ln of grouped) {
    const open = (ln.members ?? []).filter((m) => !covered(m.cx, m.cy));
    if (open.length === 0) continue;
    targets.push({ text: ln.text, words: ln.words, openWords: open.length, cx: open[0].cx, cy: open[0].cy, rect: ln.rect });
  }
  return { grouped, targets, coverers };
}
