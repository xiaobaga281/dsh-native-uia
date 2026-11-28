import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/**
 * The browser half, the Host half and the gates all have to agree on ONE list order: the tool
 * sources are concatenated in this order for the harness (which strips imports and evaluates the
 * body), and the gates read the same concatenation so a rule can never be checked against a file
 * the runtime no longer loads.
 */
export const TOOLS_FILES = [
  'src/tools/runtime.js',
  'src/tools/format.js',
  'src/tools/ocr.js',
  'src/tools/recipes.js',
  'src/tools/defs/observe.js',
  'src/tools/defs/act.js',
  'src/tools/defs/pointer.js',
  'src/tools/defs/lifecycle.js',
  'src/tools/index.js',
];

export function toolsSource() {
  return TOOLS_FILES.map((rel) => `// ---- ${rel} ----\n${readFileSync(join(root, rel), 'utf8')}`).join('\n');
}

export function toolsFileList() {
  return TOOLS_FILES.slice();
}
