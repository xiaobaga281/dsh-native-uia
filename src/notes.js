import { createHash, randomUUID } from 'node:crypto';
import {
  cleanLabel,
  keysOverlap,
  memoryAppKey,
  memoryAppKeys,
  normalizeAliases,
  normalizeTags,
  noteKind,
  relevance,
  topLimit,
} from './toolkit/memory-search.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsonDirectorySignature } from './memory-directory.js';
import { containsSensitiveText } from './redaction.js';
import { slugOf as slugify, NOTE_SLUG_MAX_LEN } from './slug.js';

const MAX_NOTES_PER_APP = 12;
const MAX_NOTE_LEN = 240;
const MIN_NOTE_CHARS = 3;
// A single changed token (including "not" or an action name) can reverse a route.
// Only ignore presentation differences, never merge distinct scenarios by word overlap.
const noteKey = text => cleanLabel(text, MAX_NOTE_LEN).replace(/[。.!！]+$/u, '').trim();
const usable = item => !containsSensitiveText(item.text) && !containsSensitiveText(item.scene || '');

/** Notes clamp the slug to 64 chars and drop a trailing `.exe` before sanitizing. */
const slugOf = (app) => slugify(app, { stripExe: true, maxLength: NOTE_SLUG_MAX_LEN });

function sanitizeNote(text) {
  return String(text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_LEN);
}

function legacyId(text) {
  return 'legacy-' + createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function normalizeItem(raw, fallbackTime = 0) {
  if (typeof raw === 'string') {
    const text = sanitizeNote(raw);
    if (!text) return null;
    return {
      // Legacy string notes have no stored id; derive a stable one so the detail panel and
      // feedback/delete selectors keep targeting the same line across reads.
      id: legacyId(text),
      kind: 'general',
      text,
      tags: [],
      hits: 0,
      fails: 0,
      stale: false,
      verifiedAt: Number(fallbackTime) || 0,
      createdAt: Number(fallbackTime) || 0,
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const text = sanitizeNote(raw.text ?? raw.note);
  if (!text) return null;
  const verifiedAt = Number(raw.verifiedAt ?? raw.createdAt ?? fallbackTime) || 0;
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : legacyId(text),
    kind: noteKind(raw.kind),
    ...(raw.scene ? { scene: cleanLabel(raw.scene, 64) } : {}),
    text,
    tags: normalizeTags(raw.tags),
    hits: Math.max(0, Number(raw.hits) || 0),
    fails: Math.max(0, Number(raw.fails) || 0),
    stale: raw.stale === true,
    verifiedAt,
    createdAt: Number(raw.createdAt ?? verifiedAt) || 0,
  };
}

function normalizeEntry(parsed, fallbackSlug) {
  if (!parsed || typeof parsed !== 'object') return null;
  const rawList = Array.isArray(parsed.items)
    ? parsed.items
    : (Array.isArray(parsed.notes) ? parsed.notes : null);
  if (!rawList) return null;
  const updatedAt = Number(parsed.updatedAt) || 0;
  const items = rawList.map((row) => normalizeItem(row, updatedAt)).filter(Boolean);
  const app = cleanLabel(parsed.app || fallbackSlug, 160) || fallbackSlug;
  const aliases = normalizeAliases(parsed.aliases, memoryAppKey(app));
  return {
    app,
    slug: fallbackSlug, // Only the filename identifies the entry for later edits.
    aliases,
    notes: items.map((item) => item.text),
    items,
    updatedAt,
  };
}

function cloneEntry(entry) {
  if (!entry) return null;
  return {
    app: entry.app,
    slug: entry.slug,
    aliases: [...entry.aliases],
    notes: [...entry.notes],
    items: entry.items.map((item) => ({ ...item, tags: [...item.tags] })),
    updatedAt: entry.updatedAt,
  };
}

function pickEvictIndex(items) {
  // Never evict the newest appended entry (last slot); rank older items by staleness, then hits, then age.
  let worstIdx = 0;
  for (let i = 1; i < items.length - 1; i += 1) {
    const cur = items[i];
    const worst = items[worstIdx];
    if (cur.stale !== worst.stale) {
      if (cur.stale) worstIdx = i;
      continue;
    }
    if (cur.stale && cur.fails !== worst.fails) {
      if (cur.fails > worst.fails) worstIdx = i;
      continue;
    }
    if (cur.hits !== worst.hits) {
      if (cur.hits < worst.hits) worstIdx = i;
      continue;
    }
    const curAge = cur.verifiedAt || cur.createdAt;
    const worstAge = worst.verifiedAt || worst.createdAt;
    if (curAge < worstAge) worstIdx = i;
  }
  return worstIdx;
}

/**
 * Lightweight cross-session per-app experience notes store (`~/.dsh/native-uia/notes/<app>.json`).
 * Supports structured categories, alias resolution, value-based eviction, and verification feedback.
 * Stored notes are retrieved explicitly by app, never injected into global system instructions.
 */
export class AppNotes {
  revision = 0;
  #countCache = null;
  #metaCache = new Map();

  constructor(dataDir) {
    this.dir = join(dataDir, 'notes');
    try { mkdirSync(this.dir, { recursive: true }); } catch { /* 并发创建已存在；后续写入会暴露真实错误 */ }
  }

  #file(slug) {
    return join(this.dir, `${slug}.json`);
  }

  #read(slug) {
    const f = this.#file(slug);
    if (!existsSync(f)) return null;
    try {
      const parsed = JSON.parse(readFileSync(f, 'utf8'));
      return normalizeEntry(parsed, slug);
    } catch { /* 损坏或被并发截断的文件按“无笔记”处理，下一次 save 会整体重写 */ }
    return null;
  }

  #writeEntry(slug, entry) {
    const payload = {
      app: entry.app,
      slug,
      aliases: entry.aliases,
      notes: entry.items.map((item) => item.text),
      items: entry.items,
      updatedAt: entry.updatedAt,
    };
    writeFileSync(this.#file(slug), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    this.revision++;
    this.#countCache = null;
    const saved = normalizeEntry(payload, slug);
    if (saved) {
      try {
        const st = statSync(this.#file(slug));
        const key = `${st.dev}:${st.ino}:${st.size}:${st.ctimeMs}:${st.mtimeMs}`;
        const meta = {
          fileSlug: slug,
          slug: saved.slug,
          app: saved.app,
          aliases: saved.aliases,
          appKeys: memoryAppKeys(saved.app, saved.aliases),
          updatedAt: saved.updatedAt,
          count: saved.notes.length,
        };
        this.#metaCache.set(slug, { key, meta, entry: saved });
      } catch {
        this.#metaCache.delete(slug);
      }
    } else {
      this.#metaCache.delete(slug);
    }
    return cloneEntry(saved);
  }

  /**
   * Cheap change detector for `count()`: file name + size + mtime, never the content. Any file
   * added/removed/rewritten invalidates the cached count; a cache hit only costs a directory
   * listing and one stat per note file.
   */
  #signature() {
    return jsonDirectorySignature(this.dir);
  }

  #index() {
    if (!existsSync(this.dir)) {
      this.#metaCache.clear();
      return [];
    }
    const seen = new Set();
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const slug = f.slice(0, -5);
      seen.add(slug);
      try {
        const st = statSync(this.#file(slug));
        const key = `${st.dev}:${st.ino}:${st.size}:${st.ctimeMs}:${st.mtimeMs}`;
        if (this.#metaCache.get(slug)?.key === key) continue;
        const entry = this.#read(slug);
        const meta = entry ? {
          fileSlug: slug,
          slug: entry.slug,
          app: entry.app,
          aliases: entry.aliases,
          appKeys: memoryAppKeys(entry.app, entry.aliases),
          updatedAt: entry.updatedAt,
          count: entry.notes.length,
        } : null;
        this.#metaCache.set(slug, { key, meta, entry });
      } catch {
        this.#metaCache.delete(slug);
      }
    }
    for (const slug of this.#metaCache.keys()) {
      if (!seen.has(slug)) this.#metaCache.delete(slug);
    }
    return [...this.#metaCache.values()].map((v) => v.meta).filter(Boolean);
  }

  #resolveEntries(app, aliases = []) {
    const wanted = memoryAppKeys(app, aliases);
    if (wanted.size === 0) return [];
    const directSlug = slugOf(app);
    return this.#index()
      .filter((m) => m.count > 0 && keysOverlap(m.appKeys, wanted))
      .sort((a, b) => {
        if (a.slug === directSlug && b.slug !== directSlug) return -1;
        if (b.slug === directSlug && a.slug !== directSlug) return 1;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.slug.localeCompare(b.slug);
      })
      .map((m) => cloneEntry(this.#metaCache.get(m.fileSlug)?.entry) ?? this.#read(m.fileSlug))
      .filter((e) => e && e.notes.length > 0);
  }

  /**
   * Total number of stored note lines, using the same rule as `listAll()` (valid entries with a
   * non-empty `notes` array). The always-on `/api/summary` count must not read note bodies on
   * every 1.5 s poll: the first call or any directory change recomputes through `#index()`, and
   * polls in between hit this cache.
   */
  count() {
    const signature = this.#signature();
    if (signature !== null && this.#countCache !== null && this.#countCache.signature === signature) {
      return this.#countCache.count;
    }
    const count = this.#index().reduce((acc, m) => acc + m.count, 0);
    if (signature !== null) this.#countCache = { signature, count };
    return count;
  }

  save(app, rawNote, opts = {}) {
    const slug = slugOf(app);
    if (!slug) return { ok: false, error: 'app 名称不能为空' };
    const note = sanitizeNote(rawNote);
    if (!note) return { ok: false, error: 'note 内容不能为空' };
    if (note.replace(/\s+/g, '').length < MIN_NOTE_CHARS) {
      return { ok: false, error: `note 内容过短，请记录可复用的具体操作要点（至少 ${MIN_NOTE_CHARS} 个有效字符）` };
    }
    const appLabel = cleanLabel(app, 160) || String(app).trim();
    const extraAliases = normalizeAliases(opts?.aliases);
    const kind = noteKind(opts?.kind);
    const scene = cleanLabel(opts?.scene, 65);
    if (scene.length > 64) return { ok: false, error: '适用场景最多 64 字' };
    const tags = normalizeTags(opts?.tags);
    if (containsSensitiveText(appLabel) || containsSensitiveText(note) || containsSensitiveText(scene)
        || extraAliases.some(containsSensitiveText) || tags.some(containsSensitiveText)) {
      return { ok: false, error: '笔记中检测到疑似密码、令牌或验证码，已拒绝保存；请删除敏感内容后重试。' };
    }

    // Slugs are filenames, not identities: punctuation and long names can collide.
    // Resolve by the same exact names/aliases as recall before allocating a new file.
    const matches = this.#resolveEntries(appLabel, extraAliases);
    const primary = memoryAppKey(appLabel);
    let prev = matches.find(e => memoryAppKey(e.app) === primary);
    if (!prev && matches.length > 1) return { ok: false, error: '别名对应多个应用，请使用明确的应用名' };
    prev ??= matches[0];
    let targetSlug = prev?.slug ?? slug;
    if (!prev && existsSync(this.#file(targetSlug))) {
      const suffix = createHash('sha256').update(primary).digest('hex').slice(0, 16);
      targetSlug = slug.slice(0, NOTE_SLUG_MAX_LEN - suffix.length - 1) + '-' + suffix;
      if (existsSync(this.#file(targetSlug))) return { ok: false, error: '应用笔记文件名冲突，未覆盖已有内容' };
    }
    prev ??= { app: appLabel, slug: targetSlug, aliases: [], notes: [], items: [], updatedAt: 0 };

    const canonicalApp = prev.app || appLabel;
    const aliases = normalizeAliases([...(prev.aliases ?? []), ...extraAliases, appLabel], memoryAppKey(canonicalApp));
    const items = [...prev.items];
    const now = Date.now();
    const key = noteKey(note);
    const existingIdx = items.findIndex(item =>
      (item.scene || '').toLowerCase() === scene.toLowerCase() && noteKey(item.text) === key);

    let merged = false;
    if (existingIdx >= 0) {
      const existing = items[existingIdx];
      items[existingIdx] = {
        ...existing,
        kind: kind === 'general' ? existing.kind : kind,
        text: note,
        tags: normalizeTags([...(existing.tags ?? []), ...tags]),
        fails: 0,
        stale: false,
        verifiedAt: now,
      };
      merged = existing.text.toLowerCase() !== note.toLowerCase();
    } else {
      items.push({
        id: randomUUID(),
        ...(scene ? { scene } : {}),
        kind,
        text: note,
        tags,
        hits: 0,
        fails: 0,
        stale: false,
        verifiedAt: now,
        createdAt: now,
      });
      while (items.length > MAX_NOTES_PER_APP) {
        items.splice(pickEvictIndex(items), 1);
      }
    }

    const saved = this.#writeEntry(targetSlug, {
      app: canonicalApp,
      aliases,
      items,
      updatedAt: now,
    });
    return {
      ok: true,
      app: saved.app,
      slug: saved.slug,
      aliases: saved.aliases,
      id: items[existingIdx < 0 ? items.length - 1 : existingIdx].id,
      scene,
      note,
      kind: existingIdx >= 0 ? items[existingIdx].kind : kind,
      tags: existingIdx >= 0 ? items[existingIdx].tags : tags,
      merged,
      count: saved.notes.length,
    };
  }

  get(app, { aliases = [] } = {}) {
    const entries = this.#resolveEntries(app, aliases);
    return entries.length ? entries[0].notes : [];
  }

  getItems(app, { aliases = [] } = {}) {
    const entries = this.#resolveEntries(app, aliases);
    return entries.length ? entries[0] : null;
  }

  #locate(app, aliases, oneBasedIndex, noteId) {
    const entries = this.#resolveEntries(app, aliases);
    if (noteId !== undefined) {
      const id = typeof noteId === 'string' && noteId.trim();
      // A stale ID must never act on the entry now occupying its former index.
      let selected;
      for (const prev of entries) for (const [idx, item] of prev.items.entries()) {
        if (item.id !== id) continue;
        if (selected) return { ok: false, error: '笔记 id 不唯一，请刷新后重新选择' };
        selected = { ok: true, prev, idx };
      }
      return selected ?? { ok: false, error: '未找到指定笔记 id，请刷新后重新选择' };
    }
    const prev = entries.find(e => memoryAppKey(e.app) === memoryAppKey(app))
      ?? (entries.length === 1 ? entries[0] : null);
    if (!prev) return { ok: false, error: '未找到唯一的应用笔记，请指定准确的应用或笔记 id' };
    if (!Number.isInteger(oneBasedIndex) || oneBasedIndex < 1 || oneBasedIndex > prev.items.length)
      return { ok: false, error: `索引 ${oneBasedIndex} 超出范围（1..${prev.items.length}）` };
    return { ok: true, prev, idx: oneBasedIndex - 1 };
  }

  feedback(app, oneBasedIndex, outcome, { aliases = [], noteId } = {}) {
    const slug = slugOf(app);
    if (!slug) return { ok: false, error: 'app 名称不能为空' };
    const mode = String(outcome ?? '').trim().toLowerCase();
    if (!['helpful', 'stale'].includes(mode)) {
      return { ok: false, error: 'outcome 必须是 helpful 或 stale' };
    }
    const selected = this.#locate(app, aliases, oneBasedIndex, noteId);
    if (!selected.ok) return selected;
    const { prev, idx } = selected;
    const items = [...prev.items];
    const target = items[idx];
    const now = Date.now();
    items[idx] = mode === 'helpful'
      ? { ...target, hits: (target.hits || 0) + 1, fails: 0, stale: false, verifiedAt: now }
      : { ...target, fails: (target.fails || 0) + 1, stale: true };
    const updated = this.#writeEntry(prev.slug, {
      app: prev.app,
      aliases: prev.aliases,
      items,
      updatedAt: now,
    });
    return {
      ok: true,
      app: updated.app,
      slug: updated.slug,
      index: idx + 1,
      item: updated.items[idx],
    };
  }

  #clear(entry) {
    try { unlinkSync(this.#file(entry.slug)); }
    catch (err) { if (err.code !== 'ENOENT') return { ok: false, error: '无法删除笔记文件' }; }
    this.#countCache = null;
    this.#metaCache.delete(entry.slug);
    this.revision++;
    return { ok: true, app: entry.app, count: 0 };
  }

  remove(app, oneBasedIndex, { aliases = [], noteId, clearAll = false } = {}) {
    const slug = slugOf(app);
    if (!slug) return { ok: false, error: 'app 名称不能为空' };
    if (clearAll === true && oneBasedIndex === undefined && noteId === undefined) {
      const exact = this.#resolveEntries(app).filter(e => memoryAppKey(e.app) === memoryAppKey(app));
      return exact.length === 1 ? this.#clear(exact[0]) : { ok: false, error: '未找到唯一的应用笔记' };
    }
    const selected = this.#locate(app, aliases, oneBasedIndex, noteId);
    if (!selected.ok) return selected;
    const { prev, idx } = selected;
    const items = [...prev.items];
    items.splice(idx, 1);
    if (items.length === 0) return this.#clear(prev);
    this.#writeEntry(prev.slug, {
      app: prev.app,
      aliases: prev.aliases,
      items,
      updatedAt: Date.now(),
    });
    return { ok: true, app: prev.app, count: items.length };
  }

  listAll() {
    if (!existsSync(this.dir)) {
      this.#metaCache.clear();
      return [];
    }
    return this.#index()
      .filter((m) => m.count > 0)
      .map((m) => cloneEntry(this.#metaCache.get(m.fileSlug)?.entry) ?? this.#read(m.fileSlug))
      .filter((entry) => entry && entry.notes.length > 0)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  /** Search explicitly named applications (and optional aliases). Never leaks across unrelated apps. */
  search(app, query = '', limit = 3, { aliases = [], includeStale = false, kind = '', fallback = false } = {}) {
    const entries = this.#resolveEntries(app, aliases);
    if (!entries.length) return [];
    const wantKind = kind ? noteKind(kind) : '';
    const hits = [];
    const pool = [];
    for (const entry of entries) {
      for (let i = 0; i < entry.items.length; i += 1) {
        const item = entry.items[i];
        if (!item || typeof item.text !== 'string' || !usable(item)) continue;
        if (!includeStale && item.stale) continue;
        const sceneScore = item.scene && query ? relevance(query, item.scene) : 0;
        const score = relevance(query, item.text, { tags: item.tags, kind: item.kind }) + 2 * sceneScore;
        const row = {
          id: item.id,
          index: i + 1,
          note: cleanLabel(item.text, MAX_NOTE_LEN),
          scene: item.scene,
          kind: item.kind,
          tags: item.tags,
          hits: item.hits,
          stale: item.stale,
          verifiedAt: item.verifiedAt,
          score,
        };
        pool.push(row);
        if (wantKind && item.kind !== wantKind) continue;
        if (!score) continue;
        hits.push(row);
      }
    }
    const byQuality = (a, b) => Number(a.stale) - Number(b.stale)
      || b.hits - a.hits || b.verifiedAt - a.verifiedAt || a.index - b.index;
    let chosen = hits.sort((a, b) => b.score - a.score || byQuality(a, b));
    let fallbackUsed = false;
    if (!chosen.length && fallback && !wantKind && pool.length > 0) {
      fallbackUsed = true;
      chosen = pool.sort(byQuality);
    }
    return chosen.slice(0, topLimit(limit)).map(({ id, index, note, scene, kind: k, tags, hits: h, stale, verifiedAt }) => ({
      id,
      index,
      note,
      ...(scene ? { scene } : {}),
      kind: k,
      tags,
      hits: h,
      stale,
      verifiedAt,
      ...(fallbackUsed ? { matchedQuery: false } : {}),
    }));
  }

  /** Lightweight count of non-stale stored notes for one app; used for observation hints. */
  activeCount(app, { aliases = [] } = {}) {
    const entries = this.#resolveEntries(app, aliases);
    let count = 0;
    for (const e of entries) for (const it of e.items) if (!it.stale && usable(it)) count += 1;
    return count;
  }

  /** Compact explicit-app summary for callers/tests; never inserted into a global system message. */
  promptSummary(limit = 2, { activeApp = '', aliases = [], query = '' } = {}) {
    const hits = this.search(activeApp, query, Math.min(3, topLimit(limit)), { aliases });
    return hits.length ? `- ${cleanLabel(activeApp, 64)}: ${hits.map((r) => cleanLabel(r.note, 100)).join(' ; ')}` : '';
  }
}
