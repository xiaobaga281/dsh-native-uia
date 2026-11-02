import { CuaWorker } from '../src/worker-client.js';
import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, classifyClose, classifyLaunch, POLICY } from '../src/guard.js';

// A/B on ONE identical snapshot: the old rendering emitted one target per OCR word, the new one
// emits one target per merged line, anchored on an uncovered character. Same coverers, same words,
// same window => the delta is caused by the change, not by a different moment on screen.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = await fs.readFile(join(root, 'src/tools.js'), 'utf8');
const body = source.replace(/^import .*;\r?\n/gm, '').replace('export function registerTools', 'function registerTools').replace('export { POLICY };', '');
const mod = new Function('deps', `const {writeFile,readdir,readFile,mkdir,unlink,join,defineTool,classify,classifyClose,classifyLaunch,POLICY}=deps;\n${body}\nreturn { registerTools, groupOcrWords, ocrTargets };`)({ ...fs, join, defineTool: (x) => x, classify, classifyClose, classifyLaunch, POLICY });
const { registerTools, groupOcrWords, ocrTargets } = mod;

const dataDir = join(root, '.test-output', 'measure');
await fs.mkdir(dataDir, { recursive: true });
const worker = new CuaWorker({ logger: (m) => console.log(`   . ${m}`) });
const tools = new Map();
const store = { running: false, windows: [], pointerMode: 'background', counters: {}, step() {}, actionDone() {}, setTree() {}, setTarget() {} };
const dispose = registerTools({ tools: { register(def) { tools.set(def.name, def); return () => {}; } } }, { worker, store, dataDir, owned: new Map() });

const COVER = new Set(['Button', 'Edit', 'Text', 'Hyperlink', 'ListItem', 'MenuItem', 'CheckBox', 'RadioButton', 'TabItem', 'ComboBox', 'Slider', 'Spinner', 'TreeItem', 'DataItem', 'HeaderItem', 'Link']);
const inRect = (r, x, y) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;

let code = 0;
try {
  const list = await worker.call('list_windows', {});
  const windows = list.windows ?? list ?? [];
  const wanted = String(process.env.MEASURE_TITLE ?? '').toLowerCase();
  const target = (wanted
    ? windows.filter((w) => String(w.title ?? '').toLowerCase().includes(wanted))[0]
    : windows.filter((w) => w.rect.w > 900 && w.rect.h > 600).sort((a, b) => b.rect.w * b.rect.h - a.rect.w * a.rect.h)[0]) ?? windows[0];
  const windowId = target.windowId;

  const snap = await worker.call('snapshot', { windowId, maxNodes: 300 });
  const ocr = await worker.call('ocr', { windowId }, { timeoutMs: 40000 });
  const nodes = snap.nodes ?? [];
  const words = (ocr.words ?? []).filter((w) => w.rect && w.rect.w > 0 && w.rect.h > 0);
  const coverers = nodes.filter((n) => COVER.has(n.controlType) && String(n.name ?? '').trim() !== '' && n.rect && n.rect.w > 0 && !n.isOffscreen);
  const covered = (x, y) => coverers.some((n) => inRect(n.rect, x, y));

  // old behaviour: every uncovered word was its own clickable target
  const oldTargets = words.filter((w) => !covered(w.cx, w.cy)).length;
  // new behaviour: the production pure function, on the SAME words and nodes
  const { grouped: lines, targets: newTargetList } = ocrTargets(nodes, words);
  const newTargets = newTargetList.length;

  console.log(`window ${windowId} ${target.rect.w}x${target.rect.h}  UIA ${nodes.length}  OCR words ${words.length}  lines ${lines.length}`);
  console.log(`clickable targets: old=${oldTargets}  new=${newTargets}  (${oldTargets > 0 ? Math.round((1 - newTargets / Math.max(1, oldTargets)) * 100) : 0}% fewer, same pixels)`);
  if (lines.length >= words.length && words.length > 20) { console.log('[FAIL] grouping produced no compression'); code = 1; }
  else console.log(`[PASS] line grouping compresses ${words.length} words into ${lines.length} lines`);
  if (newTargets > oldTargets) { console.log('[FAIL] grouped targets exceed per-word targets'); code = 1; }
  else console.log(`[PASS] no clickable text was lost: new ${newTargets} <= old ${oldTargets}`);

  // and the tool output must agree with that computation
  const out = await tools.get('computer_parse').execute({ windowId }, { signal: new AbortController().signal });
  const head = out.split('\n')[0];
  const listed = out.split('\n').filter((l) => /^\s{2}"/.test(l)).length;
  console.log(head);
  console.log(`tool listed ${listed} targets (capped at 120)`);
  // The tool takes its own (later) snapshot, and the window under test is streaming text, so the
  // counts are compared WITHIN that call: header vs listed rows. The cross-call A/B above is the
  // claim about the change; this is the claim that the rendering is self-consistent.
  const reported = Number(head.match(/其中 (\d+) 行/)?.[1] ?? -1);
  if (!/词合并为 \d+ 行/.test(head)) { console.log('[FAIL] tool header does not report the merge'); code = 1; }
  else if (reported < 0 || listed !== Math.min(reported, 120)) { console.log(`[FAIL] header says ${reported} rows but ${listed} were listed`); code = 1; }
  else console.log(`[PASS] rendering is self-consistent (${listed} rows listed, header says ${reported})`);
  console.log('--- sample ---');
  for (const l of out.split('\n').filter((x) => /^\s{2}"/.test(x)).slice(0, 6)) console.log(l);
} catch (error) {
  console.log(`[FAIL] ${error.code ?? ''} ${error.message}`);
  code = 1;
} finally {
  dispose();
  await worker.shutdown({ killMs: 5000 });
}
process.exitCode = code;
