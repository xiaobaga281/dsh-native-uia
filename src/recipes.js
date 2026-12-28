import {
  cleanLabel,
  keysOverlap,
  memoryAppKey,
  memoryAppKeys,
  normalizeAliases,
  normalizeTags,
  relevance,
  topLimit,
} from './toolkit/memory-search.js';
import { containsSensitiveText } from './redaction.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsonDirectorySignature } from './memory-directory.js';
import { slugOf } from './slug.js';

const DEFAULT_KEEP = 50;
const MAX_CODE_LEN = 32 * 1024;
const MAX_HISTORY = 5;
const PARAM_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*(?:\|\s*(json|str)\s*)?\}\}/g;

export function extractParams(code) {
  const seen = new Set();
  const out = [];
  for (const m of String(code ?? '').matchAll(PARAM_RE)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push(m[1]);
  }
  return out;
}

export function substitute(code, params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return code;
  return code.replace(PARAM_RE, (full, key, mode) => {
    if (!Object.prototype.hasOwnProperty.call(params, key)) return full;
    const value = params[key];
    // Backward-compatible raw interpolation remains available for trusted template authors.
    // New recipes should use {{key|json}} or {{key|str}} when a value lands inside a JS string,
    // so quotes/newlines/backslashes cannot escape the template.
    if (mode === 'json') return JSON.stringify(value);
    if (mode === 'str') return JSON.stringify(String(value)).slice(1, -1);
    return String(value);
  });
}

function sameList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Shape one stored recipe for `/api/summary?include=recipes`. `code` is passed through verbatim:
 * RecipeLibrary accepts up to MAX_CODE_LEN (32 KiB) and the detail panel edits/exports exactly
 * this value, so a smaller cap here would silently turn the next save into a truncated version
 * (pushing the full original into history).
 */
export function toSummaryRecipe(r) {
  return {
    name: r.name,
    slug: r.slug,
    app: r.app,
    aliases: Array.isArray(r.aliases) ? [...r.aliases] : [],
    tags: Array.isArray(r.tags) ? [...r.tags] : [],
    description: r.description,
    params: r.params ?? [],
    useCount: Number(r.useCount ?? 0),
    failCount: Number(r.failCount ?? 0),
    successCount: Number(r.successCount ?? 0),
    viewCount: Number(r.viewCount ?? r.useCount ?? 0),
    stale: r.stale === true,
    lastUsedAt: Number(r.lastUsedAt ?? 0),
    lastVerifiedAt: Number(r.lastVerifiedAt ?? 0),
    version: Number(r.version ?? 1),
    historyCount: Array.isArray(r.history) ? r.history.length : 0,
    code: r.code,
    updatedAt: r.updatedAt,
  };
}

/**
 * Reusable `cua_run_code` automation recipe store (`~/.dsh/native-uia/recipes/<slug>.json`).
 * Supports app display/process aliases, tags, verification feedback, `{{param}}` templating,
 * version history rollback, explicit legacy cleanup, and LRU eviction by `updatedAt`.
 */
export class RecipeLibrary {
  revision = 0;
  #countCache = null;

  constructor(dataDir, { maxKeep } = {}) {
    this.dir = join(dataDir, 'recipes');
    const envKeep = Number(process.env.DSH_NATIVE_UIA_RECIPE_KEEP ?? DEFAULT_KEEP);
    this.maxKeep = Math.max(5, Math.min(500, Number.isFinite(maxKeep) ? maxKeep : (Number.isFinite(envKeep) ? envKeep : DEFAULT_KEEP)));
    try { mkdirSync(this.dir, { recursive: true }); } catch { /* 并发创建已存在；后续写入会暴露真实错误 */ }
  }

  #file(slug) {
    return join(this.dir, `${slug}.json`);
  }

  #readRaw(slug) {
    const f = this.#file(slug);
    if (!existsSync(f)) return null;
    try {
      return JSON.parse(readFileSync(f, 'utf8'));
    } catch {
      return null;
    }
  }

  #read(slug) {
    const r = this.#readRaw(slug);
    if (r && typeof r.name === 'string' && typeof r.code === 'string') {
      r.slug = slug;
      // Legacy or externally edited metadata must not imply an application scope.
      if (typeof r.app !== 'string') r.app = '';
      r.aliases = Array.isArray(r.aliases) ? normalizeAliases(r.aliases, memoryAppKey(r.app)) : [];
      r.tags = Array.isArray(r.tags) ? normalizeTags(r.tags) : [];
      r.failCount = Math.max(0, Number(r.failCount ?? 0));
      r.successCount = Math.max(0, Number(r.successCount ?? 0));
      r.viewCount = Math.max(0, Number(r.viewCount ?? r.useCount ?? 0));
      r.stale = r.stale === true;
      r.lastVerifiedAt = Number(r.lastVerifiedAt ?? 0);
      return r;
    }
    return null;
  }

  /**
   * Cheap change detector for `count()`: file name + size + mtime, never the content. A file
   * added/removed/rewritten by any process invalidates the cached count; a cache hit only costs
   * a directory listing and one stat per recipe file.
   */
  #signature() {
    return jsonDirectorySignature(this.dir);
  }

  /**
   * Number of valid recipes using the same rule as `list()` (a `.json` whose content has string
   * `name` and `code`). The always-on `/api/summary` counts must not read recipe bodies/history on
   * every 1.5 s poll: the first call or any directory change recomputes through `list()`, and
   * polls in between hit this cache.
   */
  count() {
    const signature = this.#signature();
    if (signature !== null && this.#countCache !== null && this.#countCache.signature === signature) {
      return this.#countCache.count;
    }
    const count = this.#searchRows().length;
    if (signature !== null) this.#countCache = { signature, count };
    return count;
  }

  #evict() {
    const all = this.#searchRows();
    let count = all.length;
    if (all.length > this.maxKeep) {
      all.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      for (const old of all.slice(this.maxKeep)) {
        try {
          unlinkSync(this.#file(old.slug));
          this.#searchMetadata.delete(old.slug);
          count -= 1;
        } catch { /* 已被并发删除或仍被占用；淘汰失败不影响本次保存 */ }
      }
    }
    return count;
  }

  save({ name, app = '', aliases = [], tags = [], description = '', code }, { deferEvict = false } = {}) {
    const trimmedName = String(name ?? '').trim();
    const slug = slugOf(trimmedName);
    if (!slug) return { ok: false, error: '配方名称不能为空' };
    const src = String(code ?? '').trim();
    if (!src) return { ok: false, error: '配方代码不能为空' };
    if (src.length > MAX_CODE_LEN) return { ok: false, error: `配方代码超过上限（${MAX_CODE_LEN} 字符）` };
    const appStr = String(app ?? '').trim();
    const desc = String(description ?? '').trim().slice(0, 240);
    const normAliases = normalizeAliases(aliases, memoryAppKey(appStr));
    const normTags = normalizeTags(tags);
    if ([trimmedName, appStr, desc, src, ...normAliases, ...normTags].some(containsSensitiveText)) {
      return { ok: false, error: '配方中检测到疑似密码、令牌或验证码，已拒绝保存；请删除敏感内容后重试。' };
    }
    const now = Date.now();
    const prev = this.#read(slug);
    const prevAliases = prev ? normalizeAliases(prev.aliases, memoryAppKey(prev.app ?? '')) : [];
    const prevTags = prev ? normalizeTags(prev.tags) : [];
    const history = Array.isArray(prev?.history) ? [...prev.history] : [];
    const metadataChanged = !prev || prev.code !== src || prev.name !== trimmedName
      || (prev.app ?? '') !== appStr
      || (prev.description ?? '') !== desc
      || !sameList(prevAliases, normAliases)
      || !sameList(prevTags, normTags);
    if (prev && metadataChanged) {
      history.push({
        version: Number(prev.version ?? 1),
        at: Number(prev.updatedAt ?? now),
        name: prev.name,
        app: prev.app ?? '',
        aliases: prevAliases,
        tags: prevTags,
        description: prev.description ?? '',
        code: prev.code,
      });
      while (history.length > MAX_HISTORY) history.shift();
    }
    const recipe = {
      name: trimmedName,
      slug,
      app: appStr,
      aliases: normAliases,
      tags: normTags,
      description: desc,
      code: src,
      params: extractParams(src),
      useCount: Number(prev?.useCount ?? 0),
      viewCount: Number(prev?.viewCount ?? prev?.useCount ?? 0),
      successCount: Number(prev?.successCount ?? 0),
      failCount: 0,
      stale: false,
      lastUsedAt: Number(prev?.lastUsedAt ?? 0),
      lastVerifiedAt: now,
      version: prev ? Number(prev.version ?? 1) + (metadataChanged ? 1 : 0) : 1,
      history,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    writeFileSync(this.#file(slug), `${JSON.stringify(recipe, null, 2)}\n`, 'utf8');
    this.#cacheMeta(slug, recipe);
    this.revision++;
    if (deferEvict) {
      this.#countCache = null;
      return { ok: true, recipe };
    }
    const count = this.#evict();
    // `#evict()` just scanned the directory metadata, so the new count is known without another read pass.
    const signature = this.#signature();
    if (signature !== null) this.#countCache = { signature, count };
    return { ok: true, recipe };
  }

  get(nameOrSlug, params = {}, { trackUsage = false, trackView = trackUsage } = {}) {
    const slug = slugOf(nameOrSlug);
    if (!slug) return { ok: false, error: '配方名称不能为空' };
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return { ok: false, error: 'params 必须是 JSON 对象' };
    }
    const recipe = this.#read(slug);
    if (!recipe) return { ok: false, error: 'not found' };
    const renderedCode = substitute(recipe.code, params);
    // Compute missing values from the template keys rather than from renderedCode: a parameter
    // value may legitimately contain braces, and scanning the rendered text would misreport it
    // as an unfilled placeholder.
    const missingParams = extractParams(recipe.code)
      .filter((key) => !Object.prototype.hasOwnProperty.call(params, key));
    if (trackUsage === true || trackView === true) {
      if (trackView === true) recipe.viewCount = Number(recipe.viewCount ?? recipe.useCount ?? 0) + 1;
      if (trackUsage === true) recipe.useCount = Number(recipe.useCount ?? 0) + 1;
      recipe.lastUsedAt = Date.now();
      // Usage counters are bookkeeping only: a failed write must not turn a working recipe
      // into a failed call, so the error is intentionally dropped here.
      try {
        writeFileSync(this.#file(slug), `${JSON.stringify(recipe, null, 2)}\n`, 'utf8');
        this.#cacheMeta(slug, recipe);
      } catch { /* 计数写入失败不影响本次取用 */ }
    }
    return {
      ok: true,
      recipe: { ...recipe, params: extractParams(recipe.code) },
      renderedCode,
      missingParams,
    };
  }

  feedback(nameOrSlug, outcome) {
    const slug = slugOf(nameOrSlug);
    if (!slug) return { ok: false, error: '配方名称不能为空' };
    const mode = String(outcome ?? '').trim().toLowerCase();
    if (!['helpful', 'stale', 'worked'].includes(mode)) {
      return { ok: false, error: 'outcome 必须是 worked、helpful 或 stale' };
    }
    const recipe = this.#read(slug);
    if (!recipe) return { ok: false, error: 'not found' };
    const now = Date.now();
    if (mode === 'helpful' || mode === 'worked') {
      recipe.failCount = 0;
      recipe.stale = false;
      recipe.lastVerifiedAt = now;
      if (mode === 'worked') {
        recipe.successCount = Number(recipe.successCount ?? 0) + 1;
        recipe.lastWorkedAt = now;
      }
    } else {
      recipe.failCount = Number(recipe.failCount ?? 0) + 1;
      recipe.stale = true;
    }
    recipe.updatedAt = now;
    writeFileSync(this.#file(slug), `${JSON.stringify(recipe, null, 2)}\n`, 'utf8');
    this.#countCache = null;
    this.#cacheMeta(slug, recipe);
    this.revision++;
    return { ok: true, recipe };
  }

  rollback(nameOrSlug) {
    const slug = slugOf(nameOrSlug);
    if (!slug) return { ok: false, error: '配方名称不能为空' };
    const recipe = this.#read(slug);
    if (!recipe) return { ok: false, error: 'not found' };
    const history = Array.isArray(recipe.history) ? recipe.history : [];
    const previous = history[history.length - 1];
    if (!previous || typeof previous.code !== 'string') return { ok: false, error: '该配方没有可回滚的历史版本' };
    return this.save({
      name: recipe.name,
      app: previous.app ?? recipe.app ?? '',
      aliases: previous.aliases ?? recipe.aliases ?? [],
      tags: previous.tags ?? recipe.tags ?? [],
      description: previous.description ?? recipe.description ?? '',
      code: previous.code,
    });
  }

  /** Inspect legacy pre-code step recipes (`steps`/`goal` without string `code`) without touching disk. */
  legacyFiles() {
    if (!existsSync(this.dir)) return [];
    const out = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const raw = this.#readRaw(f.slice(0, -5));
      if (!raw || typeof raw !== 'object' || typeof raw.code === 'string') continue;
      if (Array.isArray(raw.steps) || typeof raw.goal === 'string') {
        out.push(f);
      }
    }
    out.sort();
    return out;
  }

  /** Explicitly delete deprecated pre-code step recipe JSON files from disk. */
  pruneLegacy() {
    const files = this.legacyFiles();
    const removed = [];
    for (const f of files) {
      try {
        unlinkSync(join(this.dir, f));
        removed.push(f);
      } catch { /* ignore concurrent delete */ }
    }
    this.#countCache = null;
    this.#searchMetadata.clear();
    return { ok: true, removed: removed.length, files: removed };
  }

  exportAll() {
    return {
      format: 'yuping-recipes-v1',
      exportedAt: Date.now(),
      recipes: this.list(),
    };
  }

  importMany(payload) {
    const list = Array.isArray(payload)
      ? payload
      : (payload && typeof payload === 'object' && Array.isArray(payload.recipes) ? payload.recipes : null);
    if (!list) return { ok: false, error: '导入格式无效：需要配方数组或 { recipes: [...] } JSON' };
    let imported = 0;
    let skipped = 0;
    const errors = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') { skipped += 1; continue; }
      const r = this.save({
        name: item.name,
        app: item.app ?? '',
        aliases: item.aliases ?? [],
        tags: item.tags ?? [],
        description: item.description ?? '',
        code: item.code,
      }, { deferEvict: true });
      if (r.ok) imported += 1;
      else {
        skipped += 1;
        errors.push(`${String(item.name ?? '未命名')}: ${r.error}`);
      }
    }
    if (imported === 0) return { ok: false, error: errors[0] ?? '未导入任何有效配方（需含 name 与 code）' };
    const count = this.#evict();
    const signature = this.#signature();
    if (signature !== null) this.#countCache = { signature, count };
    return { ok: true, imported, skipped, errors };
  }

  remove(nameOrSlug) {
    const slug = slugOf(nameOrSlug);
    if (!slug) return { ok: false, error: '配方名称不能为空' };
    const f = this.#file(slug);
    if (!existsSync(f)) return { ok: false, error: `未找到配方「${nameOrSlug}」` };
    unlinkSync(f);
    this.revision++;
    this.#countCache = null;
    this.#searchMetadata.delete(slug);
    return { ok: true, slug };
  }

  list({ app } = {}) {
    if (!existsSync(this.dir)) return [];
    const appFilter = String(app ?? '').trim().toLowerCase();
    const out = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const r = this.#read(f.slice(0, -5));
      if (!r) continue;
      if (appFilter) {
        const hitApp = r.app.toLowerCase().includes(appFilter);
        const hitAlias = (r.aliases ?? []).some((a) => a.toLowerCase().includes(appFilter));
        if (!hitApp && !hitAlias) continue;
      }
      out.push({ ...r, params: Array.isArray(r.params) ? r.params : extractParams(r.code) });
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return out;
  }

  // Only the requested application is considered. The local cache holds small metadata records,
  // never recipe code/history. Directory metadata validates cross-instance updates on every query.
  #searchMetadata = new Map();
  #metaOf(slug, r) {
    return {
      name: cleanLabel(r.name, 160),
      slug,
      app: cleanLabel(r.app, 160),
      aliases: normalizeAliases(r.aliases, memoryAppKey(r.app)),
      tags: normalizeTags(r.tags),
      appKeys: memoryAppKeys(r.app, r.aliases),
      params: Array.isArray(r.params) ? r.params : extractParams(r.code),
      description: cleanLabel(r.description, 240),
      version: Number(r.version ?? 1),
      useCount: Number(r.useCount ?? 0),
      viewCount: Number(r.viewCount ?? r.useCount ?? 0),
      successCount: Number(r.successCount ?? 0),
      failCount: Number(r.failCount ?? 0),
      stale: r.stale === true,
      lastVerifiedAt: Number(r.lastVerifiedAt ?? 0),
      updatedAt: Number(r.updatedAt) || 0,
      sensitive: containsSensitiveText(r.name)
        || containsSensitiveText(r.description || '')
        || (r.aliases ?? []).some(containsSensitiveText)
        || (r.tags ?? []).some(containsSensitiveText),
    };
  }
  #cacheMeta(slug, recipe) {
    try {
      const stat = statSync(this.#file(slug));
      const key = [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(':');
      this.#searchMetadata.set(slug, { key, meta: this.#metaOf(slug, recipe) });
    } catch {
      this.#searchMetadata.delete(slug);
    }
  }
  #searchRows() {
    if (!existsSync(this.dir)) {
      this.#searchMetadata.clear();
      return [];
    }
    const seen = new Set();
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const slug = f.slice(0, -5), stat = statSync(this.#file(slug));
        seen.add(slug);
        const key = [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(':');
        if (this.#searchMetadata.get(slug)?.key === key) continue;
        const r = this.#read(slug);
        const meta = r && this.#metaOf(slug, r);
        this.#searchMetadata.set(slug, { key, meta });
      } catch { /* Missing during a concurrent edit; do not keep a stale hit. */ this.#searchMetadata.delete(f.slice(0, -5)); }
    }
    for (const slug of this.#searchMetadata.keys()) if (!seen.has(slug)) this.#searchMetadata.delete(slug);
    return [...this.#searchMetadata.values()].map((v) => v.meta).filter(Boolean);
  }

  /** Search metadata only; never project code, history or unrelated apps into discovery results. */
  search(app, query = '', limit = 3, { aliases = [], includeStale = false, fallback = false } = {}) {
    const wantedKeys = memoryAppKeys(app, aliases);
    if (!wantedKeys.size) return [];
    const found = [];
    const pool = [];
    // Stored files are the source of truth, including edits made in another instance.
    for (const r of this.#searchRows()) {
      if (!keysOverlap(r.appKeys, wantedKeys) || r.sensitive) continue;
      if (!includeStale && r.stale) continue;
      const haystack = [r.name, r.description, ...(r.params ?? [])].join(' ');
      const score = relevance(query, haystack, { tags: r.tags });
      const row = {
        name: cleanLabel(r.name, 160),
        slug: r.slug,
        app: r.app,
        aliases: r.aliases,
        tags: r.tags,
        description: cleanLabel(r.description, 160),
        version: Number(r.version || 1),
        score,
        useCount: Number(r.useCount) || 0,
        viewCount: Number(r.viewCount) || 0,
        successCount: Number(r.successCount) || 0,
        failCount: Number(r.failCount) || 0,
        stale: r.stale === true,
        lastVerifiedAt: Number(r.lastVerifiedAt) || 0,
        updatedAt: Number(r.updatedAt) || 0,
      };
      pool.push(row);
      if (score) found.push(row);
    }
    const byQuality = (a, b) => Number(a.stale) - Number(b.stale)
      || b.successCount - a.successCount
      || (b.viewCount || b.useCount) - (a.viewCount || a.useCount)
      || (b.lastVerifiedAt || b.updatedAt) - (a.lastVerifiedAt || a.updatedAt)
      || a.slug.localeCompare(b.slug);
    let chosen = found.sort((a, b) => b.score - a.score || byQuality(a, b));
    let fallbackUsed = false;
    if (!chosen.length && fallback && pool.length > 0) {
      fallbackUsed = true;
      chosen = pool.sort(byQuality);
    }
    return chosen.slice(0, topLimit(limit)).map(({ name, slug, app: appLabel, aliases: a, tags: t, description, version, useCount, viewCount, successCount, failCount, stale, lastVerifiedAt }) => ({
      name,
      slug,
      app: appLabel,
      aliases: a,
      tags: t,
      description,
      version,
      useCount,
      viewCount,
      successCount,
      failCount,
      stale,
      lastVerifiedAt,
      ...(fallbackUsed ? { matchedQuery: false } : {}),
    }));
  }

  activeCount(app, { aliases = [] } = {}) {
    const wantedKeys = memoryAppKeys(app, aliases);
    if (!wantedKeys.size) return 0;
    return this.#searchRows().filter((r) => keysOverlap(r.appKeys, wantedKeys) && !r.stale && !r.sensitive).length;
  }

  /** Compact explicit-app summary for callers/tests; never inserted into a global system message. */
  promptSummary(limit = 2, { activeApp = '', aliases = [], query = '' } = {}) {
    return this.search(activeApp, query, Math.min(3, topLimit(limit)), { aliases })
      .map((r) => `- ${JSON.stringify(r.name)}: ${cleanLabel(r.description, 80)}`).join('\n');
  }
}
