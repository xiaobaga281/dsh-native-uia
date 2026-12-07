import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function substitute(value, params) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (all, key) => (params[key] === undefined ? all : String(params[key])));
}

/**
 * Build a replayable `by` descriptor from a resolved step descriptor using the same
 * locator quality rules find_text applies: prefer untruncated `fullName`, fall back to a
 * 200-char prefix (`nameExact: false`) for very long names, and keep automationId/controlType/className.
 */
export function recipeBy(d) {
  if (!d) return null;
  const by = {};
  const full = String(d.fullName ?? d.name ?? '').trim();
  if (full !== '') {
    if (full.length > 200) {
      by.name = full.slice(0, 200);
      by.nameExact = false;
    } else {
      by.name = full;
    }
  }
  if (d.controlType) by.controlType = String(d.controlType);
  if (d.className) by.className = String(d.className);
  if (d.automationId) by.automationId = String(d.automationId);
  return Object.keys(by).length > 0 ? by : null;
}

/**
 * Guard recipe filenames against path traversal (`../`, path separators, control chars).
 * Returns the trimmed safe base name or null.
 */
export function safeRecipeName(name) {
  const s = String(name ?? '').trim().replace(/\.json$/i, '');
  if (s === '' || s.length > 120) return null;
  if (s.includes('/') || s.includes('\\') || s.includes('..') || /[\x00-\x1f<>:"|?*]/.test(s)) return null;
  return s;
}

export function recipeSlug(goal) {
  return String(goal ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'recipe';
}

export function recipePlaceholders(recipe) {
  const keys = new Set();
  for (const step of (Array.isArray(recipe?.steps) ? recipe.steps : [])) {
    if (typeof step?.value !== 'string') continue;
    for (const m of step.value.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)) keys.add(m[1]);
  }
  return [...keys].sort();
}

export async function saveRecipe(dir, recipe) {
  await mkdir(dir, { recursive: true });
  const slug = recipeSlug(recipe.goal);
  const appKey = String(recipe.window?.appName ?? '').trim().toLowerCase();
  const stampNow = Date.now();
  const name = `${slug}-${stampNow}`;
  const targetFile = `${name}.json`;
  const payload = { ...recipe, createdAt: new Date(stampNow).toISOString() };
  await writeFile(join(dir, targetFile), JSON.stringify(payload, null, 2), 'utf8');
  // Dedupe + prune: repeating the same (app, goal) replaces its prior copy instead of
  // burning slots and pushing distinct recipes out of the `keep` window; then prune to the
  // newest `keep` files ordered by trailing epoch timestamp. Best-effort: never fail the batch.
  try {
    const keep = Math.max(1, Number(process.env.DSH_NATIVE_UIA_RECIPE_KEEP ?? 50));
    const files = (await readdir(dir)).filter((n) => n.endsWith('.json'));
    const kept = [];
    for (const file of files) {
      if (file === targetFile) { kept.push(file); continue; }
      // Only read potential duplicates matching the same slug prefix to keep I/O tiny.
      if (file.startsWith(`${slug}-`)) {
        try {
          const prev = JSON.parse(await readFile(join(dir, file), 'utf8'));
          const prevApp = String(prev?.window?.appName ?? '').trim().toLowerCase();
          if (recipeSlug(prev?.goal) === slug && prevApp === appKey) {
            await unlink(join(dir, file));
            continue;
          }
        } catch { /* unreadable file; let normal pruning handle it */ }
      }
      kept.push(file);
    }
    const stamp = (n) => Number(/(\d{10,})\.json$/.exec(n)?.[1] ?? 0);
    kept.sort((a, b) => stamp(b) - stamp(a));
    for (const stale of kept.slice(keep)) {
      if (stale === targetFile) continue;
      try { await unlink(join(dir, stale)); } catch { /* already gone */ }
    }
  } catch { /* readdir/unlink failed; the recipe is still saved */ }
  return name;
}

export async function updateRecipe(dir, name, recipe) {
  const safe = safeRecipeName(name);
  if (safe === null) return false;
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${safe}.json`), JSON.stringify({ ...recipe, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  return true;
}

export async function listRecipeSummaries(dir) {
  try {
    const files = (await readdir(dir)).filter((n) => n.endsWith('.json'));
    const stamp = (n) => Number(/(\d{10,})\.json$/.exec(n)?.[1] ?? 0);
    files.sort((a, b) => stamp(b) - stamp(a));
    const out = [];
    for (const file of files) {
      const name = file.slice(0, -5);
      try {
        const data = JSON.parse(await readFile(join(dir, file), 'utf8'));
        out.push({
          name,
          goal: String(data?.goal ?? ''),
          app: String(data?.window?.appName ?? ''),
          steps: Array.isArray(data?.steps) ? data.steps.length : 0,
          lazy: data?.lazy === true,
          placeholders: recipePlaceholders(data),
          createdAt: String(data?.updatedAt ?? data?.createdAt ?? ''),
        });
      } catch {
        out.push({ name, goal: '', app: '', steps: 0, lazy: false, placeholders: [], createdAt: '' });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function loadRecipe(dir, name) {
  const safe = safeRecipeName(name);
  if (safe === null) return null;
  try {
    return JSON.parse(await readFile(join(dir, `${safe}.json`), 'utf8'));
  } catch {
    return null;
  }
}
