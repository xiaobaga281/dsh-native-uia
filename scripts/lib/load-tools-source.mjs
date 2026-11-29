import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { classify, classifyBatch, classifyClose, classifyLaunch, classifyKeys, POLICY } from '../../src/guard.js';
import { askConfirm } from '../../src/confirm.js';
import { saveNote, noteHint } from '../../src/notes.js';
import { toolsSource } from './sources.mjs';

// Shared loader for the regression scripts: reads the PRODUCTION tool sources (concatenated in the
// order scripts/lib/sources.mjs declares), strips their ESM wrapper (imports / named exports) and
// evaluates the result as a plain function body with injected deps, so the scripts exercise the
// real source without a copy. `returnExpr` is the expression of the `return` statement inside the
// new Function body — each script picks the names it needs. Exported consts (PASS_THROUGH /
// OCR_COVER) are stripped to plain consts so scripts can pull the SAME set the tool uses instead
// of keeping a second copy around.
export async function loadToolsSource(returnExpr) {
  const source = toolsSource();
  const body = source
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/^export async function /gm, 'async function ')
    .replace(/^export function /gm, 'function ')
    .replace(/^export const (\w+) =/gm, 'const $1 =')
    .replace(/^export \{ [^}]+ \};?\r?\n/gm, '');
  return new Function('deps', `const {writeFile,readdir,readFile,mkdir,unlink,join,defineTool,classify,classifyBatch,classifyClose,classifyLaunch,classifyKeys,askConfirm,saveNote,noteHint,POLICY}=deps;\n${body}\nreturn ${returnExpr};`)({
    ...fs, join, defineTool: (x) => x, classify, classifyBatch, classifyClose, classifyLaunch, classifyKeys, askConfirm, saveNote, noteHint, POLICY,
  });
}
