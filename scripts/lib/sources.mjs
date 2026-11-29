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

/**
 * The PowerShell worker, split the same way: the entry keeps process setup and the stdio loop, the
 * body lives in worker/lib in this order. The entry dot-sources the very list below at run time,
 * and the gates read the concatenation, so "the file the gate parsed" and "the file the worker ran"
 * are the same text.
 */
export const WORKER_ENTRY = 'worker/uia-worker.ps1';

export const WORKER_FILES = [
  'worker/lib/01-core.ps1',
  'worker/lib/02-uia.ps1',
  'worker/lib/03-window.ps1',
  'worker/lib/04-match.ps1',
  'worker/lib/05-value.ps1',
  'worker/lib/06-snapshot.ps1',
  'worker/lib/07-action.ps1',
  'worker/lib/08-command.ps1',
  'worker/lib/09-pointer.ps1',
  'worker/lib/10-dispatch.ps1',
];

export function workerSource() {
  return [WORKER_ENTRY, ...WORKER_FILES]
    .map((rel) => `# ---- ${rel} ----\n${readFileSync(join(root, rel), 'utf8')}`)
    .join('\n');
}

export function workerFileList() {
  return [WORKER_ENTRY, ...WORKER_FILES];
}
