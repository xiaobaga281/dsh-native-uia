/** Local lexical matching for explicit memory retrieval. No network, LLM or background scan. */
const KIND_ALIASES = new Map([
  ['control', 'control'], ['ctrl', 'control'], ['ui', 'control'], ['uia', 'control'], ['element', 'control'],
  ['控件', 'control'], ['元素', 'control'], ['按钮', 'control'], ['输入', 'control'],
  ['shortcut', 'shortcut'], ['hotkey', 'shortcut'], ['key', 'shortcut'],
  ['快捷键', 'shortcut'], ['热键', 'shortcut'], ['组合键', 'shortcut'],
  ['popup', 'popup'], ['dialog', 'popup'], ['menu', 'popup'],
  ['弹窗', 'popup'], ['对话框', 'popup'], ['菜单', 'popup'],
  ['focus', 'focus'], ['window', 'focus'], ['foreground', 'focus'], ['background', 'focus'],
  ['焦点', 'focus'], ['前景', 'focus'], ['后台', 'focus'], ['窗口', 'focus'],
  ['quirk', 'quirk'], ['pitfall', 'quirk'], ['limit', 'quirk'], ['note', 'quirk'], ['warning', 'quirk'],
  ['避坑', 'quirk'], ['坑点', 'quirk'], ['限制', 'quirk'], ['注意', 'quirk'], ['兼容', 'quirk'],
  ['general', 'general'], ['通用', 'general'], ['常规', 'general'],
]);

const UI_SYNONYM_GROUPS = [
  ['input', 'edit', 'textbox', 'field', 'textarea', '输入框', '文本框', '编辑框', '输入'],
  ['button', 'click', 'invoke', 'btn', '按钮', '点击', '按下'],
  ['popup', 'dialog', 'menu', 'modal', 'tooltip', '弹窗', '对话框', '菜单', '弹出'],
  ['scroll', 'wheel', 'scrollbar', '滚轮', '滚动', '滑动'],
  ['shortcut', 'hotkey', 'key', 'ctrl', 'alt', 'shift', '快捷键', '热键', '组合键'],
  ['search', 'find', 'filter', 'locate', 'query', '搜索', '查找', '检索', '筛选'],
  ['image', 'picture', 'screenshot', 'clipboard', 'paste', '图片', '发图', '截图', '插图', '图像', '剪贴板', '粘贴'],
  ['focus', 'foreground', 'background', 'activate', 'window', '焦点', '前景', '后台', '置顶', '激活'],
  ['drag', 'drop', 'resize', 'move', '拖拽', '拖动', '缩放'],
  ['uia', 'tree', 'control', 'element', 'accessible', '控件树', '控件', '元素'],
  ['wait', 'timeout', 'loading', 'delay', '等待', '超时', '加载', '延迟'],
  ['send', 'submit', 'confirm', 'enter', '发送', '提交', '确认', '回车'],
];

const TOKEN_RE = /\p{Script=Han}+|[\p{Script=Latin}\p{N}_]+|[\p{L}\p{N}]+/gu;
const HAN_ONLY_RE = /^\p{Script=Han}+$/u;
const ASCII_WORD_RE = /^[a-z0-9_]+$/;

export const cleanLabel = (value, limit = 160) => String(value ?? '').normalize('NFKC')
  .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, limit);
export const memoryAppKey = (value) => cleanLabel(value, 512).toLowerCase().replace(/\.exe$/u, '');
export const topLimit = (n, def = 3) => Math.max(1, Math.min(5, Number.isInteger(n) ? n : def));

export function noteKind(raw) {
  const clean = cleanLabel(raw, 32).toLowerCase();
  if (!clean) return 'general';
  if (KIND_ALIASES.has(clean)) return KIND_ALIASES.get(clean);
  for (const [k, v] of KIND_ALIASES) {
    if (k.length >= 2 && clean.includes(k)) return v;
  }
  return 'general';
}

export function normalizeAliases(raw, primaryKey = '') {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,，;；\r\n]+/) : []);
  const primary = memoryAppKey(primaryKey);
  const seen = new Set(primary ? [primary] : []);
  const out = [];
  for (const item of list) {
    const label = cleanLabel(item, 80);
    const key = memoryAppKey(label);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= 8) break;
  }
  return out;
}

export function memoryAppKeys(app, aliases = []) {
  const keys = new Set();
  const primary = memoryAppKey(app);
  if (primary) keys.add(primary);
  for (const alias of normalizeAliases(aliases)) {
    const k = memoryAppKey(alias);
    if (k) keys.add(k);
  }
  return keys;
}

export function keysOverlap(a, b) {
  if (!a || !b) return false;
  for (const key of a) {
    if (key && b.has(key)) return true;
  }
  return false;
}

export function normalizeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,，;；\r\n]+/) : []);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = cleanLabel(item, 32);
    const lower = tag.toLowerCase();
    if (!tag || seen.has(lower)) continue;
    seen.add(lower);
    out.push(tag);
    if (out.length >= 6) break;
  }
  return out;
}

export function lexicalTokens(text) {
  const norm = cleanLabel(text, 600).toLowerCase();
  const out = new Set();
  if (!norm) return out;
  for (const word of norm.match(TOKEN_RE) || []) {
    out.add(word);
    if (HAN_ONLY_RE.test(word) && word.length >= 2) {
      const chars = Array.from(word);
      for (let i = 1; i < chars.length; i += 1) out.add(chars[i - 1] + chars[i]);
    }
  }
  return out;
}

export function jaccardSimilarity(a, b) {
  const na = cleanLabel(a, 600).toLowerCase();
  const nb = cleanLabel(b, 600).toLowerCase();
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ta = lexicalTokens(na);
  const tb = lexicalTokens(nb);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const tok of ta) if (tb.has(tok)) inter += 1;
  const union = ta.size + tb.size - inter;
  return union > 0 ? inter / union : 0;
}

function termMatches(term, text, wordSet) {
  if (ASCII_WORD_RE.test(term)) return wordSet.has(term);
  return text.includes(term);
}

/** Local lexical + generic UI synonym matching; never embeds or calls external services. */
export function relevance(query, haystack, { tags = [], kind = '' } = {}) {
  const q = cleanLabel(query, 160).toLowerCase();
  if (!q) return 1;
  const s = cleanLabel(haystack, 600).toLowerCase();
  if (!s && (!Array.isArray(tags) || tags.length === 0)) return 0;
  const tagList = Array.isArray(tags) ? tags.map((t) => cleanLabel(t, 32).toLowerCase()).filter(Boolean) : [];
  const tagText = tagList.join(' ');
  const qWords = new Set(q.match(TOKEN_RE) || []);
  const sWords = new Set(s.match(TOKEN_RE) || []);
  const tWords = new Set(tagText.match(TOKEN_RE) || []);
  let best = s.includes(q) ? 100 : (tagText && tagText.includes(q) ? 80 : 0);
  // Natural-language queries like "怎么发图片" should match notes mentioning "发送图片",
  // and long Han phrases should also match partial keywords rather than returning zero.
  if (best === 0) {
    let matchedTerms = 0;
    for (const word of qWords) {
      if (ASCII_WORD_RE.test(word)) {
        if (word.length >= 3 && (sWords.has(word) || s.includes(word) || tagText.includes(word))) matchedTerms += 2;
      } else if (HAN_ONLY_RE.test(word)) {
        const chars = Array.from(word);
        const pieces = new Set();
        for (let len = Math.min(4, chars.length); len >= 2; len -= 1) {
          for (let i = 0; i + len <= chars.length; i += 1) {
            const p = chars.slice(i, i + len).join('');
            if (s.includes(p) || tagText.includes(p)) pieces.add(p);
          }
        }
        if (pieces.size) {
          const longest = Math.max(...[...pieces].map((p) => p.length));
          matchedTerms += longest >= 2 ? longest : 1;
        }
      }
    }
    if (matchedTerms >= 2) best = Math.min(60, matchedTerms * 4);
  }

  for (const word of qWords) {
    if (ASCII_WORD_RE.test(word) && word.length <= 2 ? sWords.has(word) : s.includes(word)) best += 12;
    else if (HAN_ONLY_RE.test(word) && word.length >= 3) {
      const chars = Array.from(word);
      for (let i = 1; i < chars.length; i += 1) if (s.includes(chars[i - 1] + chars[i])) best += 2;
    }
    if (tagList.some((t) => t === word || (!ASCII_WORD_RE.test(word) && word.length >= 2 && t.includes(word)) || tWords.has(word))) {
      best += 15;
    }
  }

  const kindTag = kind && kind !== 'general' ? cleanLabel(kind, 32).toLowerCase() : '';
  for (const group of UI_SYNONYM_GROUPS) {
    if (!group.some((term) => termMatches(term, q, qWords))) continue;
    const hitHaystack = group.some((term) => termMatches(term, s, sWords));
    const hitTag = tagText && group.some((term) => termMatches(term, tagText, tWords));
    const hitKind = kindTag && group.includes(kindTag);
    if (hitHaystack || hitTag || hitKind) best += 6;
  }

  return best;
}
