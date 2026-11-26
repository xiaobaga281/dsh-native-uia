import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, classifyBatch, classifyClose, classifyLaunch, classifyKeys, POLICY } from '../../src/guard.js';

// Shared loader for the regression scripts: reads the PRODUCTION src/tools.js, strips its ESM
// wrapper (imports / named exports) and evaluates it as a plain function body with injected
// deps, so the scripts exercise the real source without a copy. `returnExpr` is the expression
// of the `return` statement inside the new Function body — each script picks the names it needs.
// Exported consts (PASS_THROUGH / OCR_COVER) are stripped to plain consts so scripts can pull the
// SAME set the tool uses instead of keeping a second copy around.
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export async function loadToolsSource(returnExpr) {
  const source = await fs.readFile(join(root, 'src/tools.js'), 'utf8');
  const body = source
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/export const (\w+) =/g, 'const $1 =')
    .replace('export function registerTools', 'function registerTools')
    .replace('export { POLICY };', '');
  return new Function('deps', `const {writeFile,readdir,readFile,mkdir,unlink,join,defineTool,classify,classifyBatch,classifyClose,classifyLaunch,classifyKeys,POLICY}=deps;\n${body}\nreturn ${returnExpr};`)({
    ...fs, join, defineTool: (x) => x, classify, classifyBatch, classifyClose, classifyLaunch, classifyKeys, POLICY,
  });
}
