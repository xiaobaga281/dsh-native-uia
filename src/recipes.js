import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

/**
 * Reusable `cua_run_code` automation recipe store (`~/.dsh/native-uia/recipes/<slug>.json`).
 * Lets the model save proven desktop automation scripts once and replay them across sessions
 * with optional `{{param}}` templating and LRU eviction by `updatedAt`.
 */
export class RecipeLibrary {
  constructor(dataDir, { maxKeep } = {}) {
    this.dir = join(dataDir, 'recipes');
    const envKeep = Number(process.env.DSH_NATIVE_UIA_RECIPE_KEEP ?? DEFAULT_KEEP);
    this.maxKeep = Math.max(5, Math.min(500, Number.isFinite(maxKeep) ? maxKeep : (Number.isFinite(envKeep) ? envKeep : DEFAULT_KEEP)));
    try { mkdirSync(this.dir, { recursive: true }); } catch { /* 并发创建已存在；后续写入会暴露真实错误 */ }
  }

  #file(slug) {
    return join(this.dir, `${slug}.json`);
  }

  #read(slug) {
    const f = this.#file(slug);
    if (!existsSync(f)) return null;
    try {
      const r = JSON.parse(readFileSync(f, 'utf8'));
      if (r && typeof r.name === 'string' && typeof r.code === 'string') return r;
    } catch { /* 损坏的配方文件按“不存在”处理，避免一条坏数据让整个配方库不可用 */ }
    return null;
  }

  #evict() {
    const all = this.list();
    if (all.length <= this.maxKeep) return;
    for (const old of all.slice(this.maxKeep)) {
      try { unlinkSync(this.#file(old.slug)); } catch { /* 已被并发删除或仍被占用；淘汰失败不影响本次保存 */ }
    }
  }

  save({ name, app = '', description = '', code }) {
    const trimmedName = String(name ?? '').trim();
    const slug = slugOf(trimmedName);
    if (!slug) return { ok: false, error: '配方名称不能为空' };
    const src = String(code ?? '').trim();
    if (!src) return { ok: false, error: '配方代码不能为空' };
    if (src.length > MAX_CODE_LEN) return { ok: false, error: `配方代码超过上限（${MAX_CODE_LEN} 字符）` };
    const now = Date.now();
    const prev = this.#read(slug);
    const history = Array.isArray(prev?.history) ? [...prev.history] : [];
    const metadataChanged = !prev || prev.code !== src || prev.name !== trimmedName
      || (prev.app ?? '') !== String(app ?? '').trim()
      || (prev.description ?? '') !== String(description ?? '').trim().slice(0, 240);
    if (prev && metadataChanged) {
      history.push({
        version: Number(prev.version ?? 1),
        at: Number(prev.updatedAt ?? now),
        name: prev.name,
        app: prev.app ?? '',
        description: prev.description ?? '',
        code: prev.code,
      });
      while (history.length > MAX_HISTORY) history.shift();
    }
    const recipe = {
      name: trimmedName,
      slug,
      app: String(app ?? '').trim(),
      description: String(description ?? '').trim().slice(0, 240),
      code: src,
      params: extractParams(src),
      useCount: Number(prev?.useCount ?? 0),
      lastUsedAt: Number(prev?.lastUsedAt ?? 0),
      version: prev ? Number(prev.version ?? 1) + (metadataChanged ? 1 : 0) : 1,
      history,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    writeFileSync(this.#file(slug), `${JSON.stringify(recipe, null, 2)}\n`, 'utf8');
    this.#evict();
    return { ok: true, recipe };
  }

  get(nameOrSlug, params = {}, { trackUsage = false } = {}) {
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
    if (trackUsage === true) {
      recipe.useCount = Number(recipe.useCount ?? 0) + 1;
      recipe.lastUsedAt = Date.now();
      // Usage counters are bookkeeping only: a failed write must not turn a working recipe
      // into a failed call, so the error is intentionally dropped here.
      try { writeFileSync(this.#file(slug), `${JSON.stringify(recipe, null, 2)}\n`, 'utf8'); } catch { /* 计数写入失败不影响本次取用 */ }
    }
    return {
      ok: true,
      recipe: { ...recipe, params: extractParams(recipe.code) },
      renderedCode,
      missingParams,
    };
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
      description: previous.description ?? recipe.description ?? '',
      code: previous.code,
    });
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
        description: item.description ?? '',
        code: item.code,
      });
      if (r.ok) imported += 1;
      else {
        skipped += 1;
        errors.push(`${String(item.name ?? '未命名')}: ${r.error}`);
      }
    }
    if (imported === 0) return { ok: false, error: errors[0] ?? '未导入任何有效配方（需含 name 与 code）' };
    return { ok: true, imported, skipped, errors };
  }

  remove(nameOrSlug) {
    const slug = slugOf(nameOrSlug);
    if (!slug) return { ok: false, error: '配方名称不能为空' };
    const f = this.#file(slug);
    if (!existsSync(f)) return { ok: false, error: `未找到配方「${nameOrSlug}」` };
    unlinkSync(f);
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
      if (appFilter && !r.app.toLowerCase().includes(appFilter)) continue;
      out.push({ ...r, params: Array.isArray(r.params) ? r.params : extractParams(r.code) });
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return out;
  }

  promptSummary(maxItems = 8, { activeApp = '' } = {}) {
    const all = this.list();
    if (all.length === 0) return '';
    const active = String(activeApp ?? '').trim().toLowerCase().replace(/\.exe$/i, '');
    if (active) {
      all.sort((a, b) => {
        const aApp = String(a.app ?? '').toLowerCase();
        const bApp = String(b.app ?? '').toLowerCase();
        const aHit = aApp && (aApp.includes(active) || active.includes(aApp)) ? 1 : 0;
        const bHit = bApp && (bApp.includes(active) || active.includes(bApp)) ? 1 : 0;
        if (aHit !== bHit) return bHit - aHit;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      });
    }
    return all.slice(0, maxItems).map((r) => `- "${r.name}" [${r.app || '通用'}]${r.description ? `: ${r.description}` : ''}`).join('\n');
  }
}
