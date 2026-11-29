/**
 * Per-application notes: the one thing a stateless model cannot keep between runs. A finished task
 * can leave one short line ("this app's UIA tree is empty, drive it with computer_parse"), and the
 * next run sees it when it meets the same application again.
 *
 * Storage is one JSON file per app under <dataDir>/notes, because a single shared file turns two
 * concurrent runs into a last-writer-wins race. Reads are best-effort: a broken or missing file
 * produces no hint rather than failing an observation.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_NOTES = 5;

/**
 * App names come from the worker (a process name like "mspaint"), but the model may pass anything.
 * Only a conservative charset reaches the filesystem: no separators, no dots, no spaces.
 * @param {string} app
 */
export function appKey(app) {
  const key = String(app ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return key.slice(0, 40);
}

function fileOf(dir, key) {
  return join(dir, 'notes', `${key}.json`);
}

/**
 * @param {string} dir - dataDir
 * @param {string} app - raw app name
 * @param {string} note - one line
 * @returns {{saved: boolean, app: string, count: number, reason?: string}}
 */
export function saveNote(dir, app, note) {
  const key = appKey(app);
  const text = String(note ?? '').trim().slice(0, 300);
  if (key === '') return { saved: false, app: '', count: 0, reason: 'app 名字不可用' };
  if (text === '') return { saved: false, app: key, count: 0, reason: 'note 是空的' };
  const file = fileOf(dir, key);
  let list = [];
  try {
    const old = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(old?.notes)) list = old.notes;
  } catch { /* first note for this app */ }
  // Newest first, and the same sentence is not stored twice: a repeated run of the same task must
  // not push the useful older lines out of the cap.
  list = [{ text, at: new Date().toISOString() }, ...list.filter((n) => n?.text !== text)].slice(0, MAX_NOTES);
  try {
    mkdirSync(join(dir, 'notes'), { recursive: true });
    writeFileSync(file, JSON.stringify({ app: key, notes: list }, null, 2));
    return { saved: true, app: key, count: list.length };
  } catch (error) {
    return { saved: false, app: key, count: list.length, reason: String(error?.message ?? error) };
  }
}

/**
 * @param {string} dir - dataDir
 * @param {string} app - raw app name
 * @returns {string[]} newest first, empty when nothing is known
 */
export function notesFor(dir, app) {
  const key = appKey(app);
  if (key === '') return [];
  try {
    const parsed = JSON.parse(readFileSync(fileOf(dir, key), 'utf8'));
    return Array.isArray(parsed?.notes) ? parsed.notes.map((n) => String(n?.text ?? '')).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * Which apps have notes, for a list that already names its apps.
 * @param {string} dir - dataDir
 * @returns {Set<string>} app keys
 */
export function knownNoteApps(dir) {
  try {
    return new Set(readdirSync(join(dir, 'notes')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)));
  } catch {
    return new Set();
  }
}

/**
 * A one-line hint for an observation, or '' when this app has nothing recorded.
 * @param {string} dir - dataDir
 * @param {string} app
 */
export function noteHint(dir, app) {
  const list = notesFor(dir, app);
  if (list.length === 0) return '';
  return `\n笔记（${appKey(app)}）：${list.map((t) => `「${t}」`).join(' ')}`;
}
