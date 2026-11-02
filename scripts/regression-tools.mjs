import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, classifyClose, classifyLaunch, POLICY } from '../src/guard.js';

// Exercise production tool definitions with a fake host and fake worker: no desktop input.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = await fs.readFile(join(root, 'src/tools.js'), 'utf8');
const body = source.replace(/^import .*;\r?\n/gm, '').replace('export function registerTools', 'function registerTools').replace('export { POLICY };', '');
const registerTools = new Function('deps', `const {writeFile,readdir,readFile,mkdir,unlink,join,defineTool,classify,classifyClose,classifyLaunch,POLICY}=deps;\n${body}\nreturn registerTools;`)({ ...fs, join, defineTool: (x) => x, classify, classifyClose, classifyLaunch, POLICY });
const dataDir = join(root, '.test-output', 'tools');
await fs.mkdir(dataDir, { recursive: true });
function fixture(call) {
  const tools = new Map();
  const store = { running: false, windows: [], pointerMode: 'background', counters: {}, step() {}, actionDone() {}, setTree(nodes, meta) { this.tree = { nodes, ...meta }; }, setTarget(target) { this.target = target; } };
  const dispose = registerTools({ tools: { register(def) { tools.set(def.name, def); return () => {}; } } }, { worker: { call, epoch: 1 }, store, dataDir, owned: new Map() });
  return { tools, store, dispose, execute: (name, args) => tools.get(name).execute(args, { signal: new AbortController().signal }) };
}
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`PASS ${name}`); }
await test('failed prepare never commits or classifies as success', async () => {
  const calls = [];
  const f = fixture(async (cmd) => { calls.push(cmd); return { allResolved: false, descriptors: [{ index: 0, code: 'descriptor_unresolved', error: 'missing' }] }; });
  try { const result = await f.execute('computer_run', { windowId: 'w1', goal: 'preflight', steps: [{ by: { name: 'missing' }, action: 'invoke' }] }); assert.match(result, /performedCount=0/); assert.match(result, /descriptor_unresolved/); assert.deepEqual(calls, ['prepare_batch']); } finally { f.dispose(); }
});
await test('replay stops on failed preflight', async () => {
  const recipes = join(dataDir, 'recipes'); await fs.mkdir(recipes, { recursive: true });
  await fs.writeFile(join(recipes, 'preflight.json'), JSON.stringify({ goal: 'preflight', window: { windowId: 'w1' }, steps: [{ by: { name: 'missing' }, action: 'invoke' }] }));
  const calls = [];
  const f = fixture(async (cmd) => { calls.push(cmd); return { allResolved: false, descriptors: [{ index: 0, code: 'descriptor_unresolved', error: 'missing' }] }; });
  try { assert.match(await f.execute('computer_replay', { name: 'preflight' }), /performedCount=0/); assert.deepEqual(calls, ['prepare_batch']); } finally { f.dispose(); }
});
await test('OCR failure preserves current UIA refs and panel tree', async () => {
  const f = fixture(async (cmd) => { if (cmd === 'snapshot') return { nodes: [{ ref: 'e9', controlType: 'Button', name: 'Submit', patterns: ['Invoke'] }], revision: 9, partialReason: ['provider unavailable'] }; throw Object.assign(new Error('no OCR engine'), { code: 'ocr_unavailable' }); });
  try { const result = await f.execute('computer_parse', { windowId: 'w1' }); assert.match(result, /ocr_unavailable/); assert.match(result, /e9 Button/); assert.match(result, /provider unavailable/); assert.equal(f.store.tree.revision, 9); assert.equal(f.store.tree.nodes[0].ref, 'e9'); } finally { f.dispose(); }
});
await test('recipe retains substring, duplicate index and proximity selector', async () => {
  const by = { controlType: 'Button', name: 'stable', nameExact: false, nth: 2, nearPoint: { x: 40, y: 70 } };
  const f = fixture(async (cmd) => cmd === 'prepare_batch' ? { allResolved: true, revision: 2, descriptors: [{ name: 'truncated display', controlType: 'Button', ownerWindow: { windowId: 'w1' } }] } : { stoppedAt: null, performedCount: 1, results: [{ index: 0, action: 'invoke', status: 'passed', performed: true }] });
  try { const result = await f.execute('computer_run', { windowId: 'w1', goal: 'selector-regression', steps: [{ by, action: 'invoke' }] }); const name = result.match(/已存配方：([^（\n]+)/)[1]; const recipe = JSON.parse(await fs.readFile(join(dataDir, 'recipes', name + '.json'), 'utf8')); assert.deepEqual(recipe.steps[0].by, by); } finally { f.dispose(); }
});
await test('verification failure reports delivered action without object-string noise', async () => {
  const f = fixture(async (cmd) => cmd === 'prepare_batch' ? { allResolved: true, revision: 1, descriptors: [{ name: 'Submit', controlType: 'Button' }] } : { stoppedAt: 0, performedCount: 1, results: [{ index: 0, action: 'invoke', performed: true, status: 'verify_failed', verify: { type: 'element_appears', matched: false } }] });
  try { const result = await f.execute('computer_run', { windowId: 'w1', goal: 'verify', steps: [{ by: { name: 'Submit' }, action: 'invoke' }] }); assert.match(result, /performedCount=1/); assert.match(result, /勿直接重试/); assert.match(result, /未命中\(element_appears\)/); assert.doesNotMatch(result, /\[object Object\]/); } finally { f.dispose(); }
});
console.log(`${passed}/${passed} tool regressions passed (no desktop actions)`);
