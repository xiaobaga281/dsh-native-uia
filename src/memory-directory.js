import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Cheap directory change detector for notes/recipes counts; never read JSON bodies. */
export function jsonDirectorySignature(dir) {
  try {
    const parts = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const st = statSync(join(dir, f));
        parts.push(`${f}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
      } catch { /* The file vanished during the scan; both readers skip it. */ }
    }
    return parts.sort().join('|');
  } catch {
    return null;
  }
}
