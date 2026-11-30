import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function substitute(value, params) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (all, key) => (params[key] === undefined ? all : String(params[key])));
}

export async function saveRecipe(dir, recipe) {
  await mkdir(dir, { recursive: true });
  const slug = String(recipe.goal).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'recipe';
  const name = `${slug}-${Date.now()}`;
  await writeFile(join(dir, `${name}.json`), JSON.stringify({ ...recipe, createdAt: new Date().toISOString() }, null, 2), 'utf8');
  // Recipes are the one directory here that only ever grew: every passing batch adds one, nothing
  // removed them, and each carries the full step list. Captures were already pruned to the newest
  // twelve; do the same for recipes so a long-lived install cannot fill the disk. Best-effort:
  // a failed prune must never fail the batch the user asked for.
  //
  // Ordered by the timestamp in the name, NOT lexicographically: names are `<slug>-<epoch>`, so a
  // plain string sort groups by slug and would delete the newest recipe of one app while keeping
  // the oldest of another.
  try {
    const keep = Math.max(1, Number(process.env.DSH_NATIVE_UIA_RECIPE_KEEP ?? 50));
    const names = (await readdir(dir)).filter((n) => n.endsWith('.json'));
    const stamp = (n) => Number(/(\d{10,})\.json$/.exec(n)?.[1] ?? 0);
    names.sort((a, b) => stamp(b) - stamp(a));
    for (const stale of names.slice(keep)) {
      try { await unlink(join(dir, stale)); } catch { /* already gone */ }
    }
  } catch { /* readdir/unlink failed; the recipe is still saved */ }
  return name;
}

export async function listRecipes(dir) {
  try {
    const names = await readdir(dir);
    return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5));
  } catch {
    return [];
  }
}

export async function loadRecipe(dir, name) {
  try {
    return JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8'));
  } catch {
    return null;
  }
}