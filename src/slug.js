/**
 * Shared slug normalization for the cross-session stores (`notes.js` and `recipes.js`).
 *
 * Both stores name their JSON files after a normalized app/recipe name, so the rules live here
 * once. The two callers differ in exactly two historical details, kept as explicit options:
 *   - notes strip a trailing `.exe` (`"Notepad.exe"` → `notepad`), recipes keep it
 *     (`"Notepad.exe"` → `notepad_exe`);
 *   - notes clamp to 64 characters, recipes to 72.
 *
 * The pipeline order is load-bearing and must not be rearranged:
 *   trim → lowercase → (optional) drop a trailing `.exe` → unsafe runs to `_` → trim `_` → clamp.
 * Lowercasing first makes the `.exe` strip case-insensitive in practice and guarantees the slug
 * alphabet; sanitizing after the strip means a leftover `.` can never survive as a path separator.
 */

/** Recipes clamp (unchanged from the pre-dedup `recipes.js` implementation). */
export const SLUG_MAX_LEN = 72;
/** Notes clamp (unchanged from the pre-dedup `notes.js` implementation). */
export const NOTE_SLUG_MAX_LEN = 64;

/** Everything outside ASCII letters/digits, CJK ideographs, `_` and `-` collapses to `_`. */
const UNSAFE_RUN = /[^a-z0-9\u4e00-\u9fa5_-]+/g;
const EDGE_UNDERSCORES = /^_+|_+$/g;
const TRAILING_EXE = /\.exe$/i;

/**
 * Normalize an arbitrary app/recipe label into a filename-safe slug.
 * An empty or whitespace-only value yields `''`; callers reject that themselves.
 */
export function slugOf(value, { stripExe = false, maxLength = SLUG_MAX_LEN } = {}) {
  let text = String(value ?? '').trim().toLowerCase();
  if (stripExe === true) text = text.replace(TRAILING_EXE, '');
  const clean = text.replace(UNSAFE_RUN, '_').replace(EDGE_UNDERSCORES, '');
  return clean.slice(0, maxLength);
}
