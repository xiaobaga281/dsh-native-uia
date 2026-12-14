import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_KEEP = 50;
const MAX_CODE_LEN = 32 * 1024;

function slugOf(name) {
  const clean = String(name ?? '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '_').replace(/^_+|_+$/g, '');
  return clean.slice(0, 72);
}

export function extractParams(code) {
  const seen = new Set();
  const out = [];
  for (const m of String(code ?? '').matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push(m[1]);
  }
  return out;
}

function substitute(code, params) {
  if (!params || typeof params !== 'object') return code;
  return code.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (full, key) => {
    if (!Object.prototype.hasOwnProperty.call(params, key)) return full;
    return String(params[key]);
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
    try { mkdirSync(this.dir, { recursive: true }); } catch { }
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
    } catch { }
    return null;
  }

  #evict() {
    const all = this.list();
    if (all.length <= this.maxKeep) return;
    for (const old of all.slice(this.maxKeep)) {
      try { unlinkSync(this.#file(old.slug)); } catch { }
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
    const recipe = {
      name: trimmedName,
      slug,
      app: String(app ?? '').trim(),
      description: String(description ?? '').trim().slice(0, 240),
      code: src,
      params: extractParams(src),
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    writeFileSync(this.#file(slug), `${JSON.stringify(recipe, null, 2)}\n`, 'utf8');
    this.#evict();
    return { ok: true, recipe };
  }

  get(nameOrSlug, params = {}) {
    const slug = slugOf(nameOrSlug);
    if (!slug) return { ok: false, error: '配方名称不能为空' };
    const recipe = this.#read(slug);
    if (!recipe) return { ok: false, error: 'not found' };
    return { ok: true, recipe: { ...recipe, params: extractParams(recipe.code) }, renderedCode: substitute(recipe.code, params) };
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

  promptSummary(maxItems = 8) {
    const all = this.list().slice(0, maxItems);
    if (all.length === 0) return '';
    return all.map((r) => `- "${r.name}" [${r.app || '通用'}]${r.description ? `: ${r.description}` : ''}`).join('\n');
  }
}
