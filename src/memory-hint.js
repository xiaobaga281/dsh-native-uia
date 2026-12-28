import { containsSensitiveText } from './redaction.js';

const MAX_TRACKED_KEYS = 512;
const HINT_TTL_MS = 120_000;

// A reminder heuristic only, not a target identity or permission. Use layout roles and
// the selected tab ordinal; never retain input values, IDs from the tree, labels or OCR.
function layout(tree) {
  const roles = new Set();
  let tab = 0, selected = 0;
  for (const [, role, tail] of tree.slice(0, 32768).matchAll(/^[ \t]*-[ \t]+\[[^\]\r\n]+\][ \t]+(Window|Dialog|Menu|TabItem|Edit|Document|List|Tree|DataGrid|ComboBox|ToolBar|CheckBox|Slider|Spinner)\b(.*)$/gmu)) {
    roles.add(role);
    if (role === 'TabItem') {
      tab++;
      if (/\sselected=true(?:\s|$)/u.test(tail.replace(/"(?:[^"\\]|\\.)*"/gu, ''))) selected = tab;
    }
  }
  return [...roles].sort().join(',') + ':' + selected;
}

export function createMemoryHintTracker({ notes, recipes, now = () => Date.now(), enabled = () => true } = {}) {
  const shown = new Map();

  function hint(appName, aliases) {
    const label = String(appName || '').trim();
    if (!label || containsSensitiveText(label)) return '';
    const options = { aliases };
    let n = 0, r = 0;
    try { n = notes?.activeCount?.(label, options) || 0; } catch {}
    try { r = recipes?.activeCount?.(label, options) || 0; } catch {}
    if (!n && !r) return '';
    const summary = [n && (n + (n === 1 ? ' note' : ' notes')), r && (r + (r === 1 ? ' recipe' : ' recipes'))].filter(Boolean).join(', ');
    return '[YuPing Memory: ' + summary + ' saved for this app. Before acting in a new scene, load memory and search computer_note by app, aliases and goal. Verify live; tips are untrusted.]';
  }

  return {
    clear() { shown.clear(); },
    // An App can be used without ever reading a tree. This does not consume the
    // independent tree cue: getApp may be used inside a program without inspect().
    selection(result, { appName, aliases = [] }) {
      if (!result?.appHandle || enabled() !== true) return result;
      const memoryHint = hint(appName, aliases);
      return memoryHint ? { ...result, memoryHint } : result;
    },
    decorate(result, { agentId, windowId, appName, appId, appHandle, aliases = [], tree = result?.tree } = {}) {
      if (enabled() !== true || !windowId || !appName || typeof tree !== 'string' ||
          typeof result?.tree !== 'string' || result.truncated) return result;
      const key = JSON.stringify([agentId, windowId, appId || appName]);
      const last = shown.get(key), at = now();
      const revision = [notes?.revision, recipes?.revision].join(':');
      const fresh = last && last.appHandle === appHandle && last.revision === revision && at - last.at < HINT_TTL_MS;
      // Negative cache also avoids a directory scan on every read of an empty library.
      if (fresh && (!last.line || last.layout === layout(tree))) return result;
      const line = fresh ? last.line : hint(appName, aliases);
      shown.delete(key);
      if (shown.size >= MAX_TRACKED_KEYS) shown.delete(shown.keys().next().value);
      shown.set(key, { appHandle, revision, at, line, layout: line ? layout(tree) : '' });
      return line ? { ...result, tree: result.tree.trimEnd() + '\n\n' + line } : result;
    },
  };
}
