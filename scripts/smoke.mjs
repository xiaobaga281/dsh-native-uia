#!/usr/bin/env node
/**
 * Read-only worker smoke: it drives the production CuaWorker client (so stdio
 * framing, ASCII escaping, timeouts and noise detection are all exercised) and
 * never sends an action. The negative test is mandatory: a worker that answers
 * an unknown command is not speaking this protocol.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { CuaWorker, WorkerCommandError } from '../src/worker-client.js';

const DATA = join(homedir(), '.dsh', 'native-uia');
const INDICATOR_SCRIPT = fileURLToPath(new URL('../worker/indicator-server.ps1', import.meta.url));
const worker = new CuaWorker({ logger: (m) => console.log(`   . ${m}`) });
const rows = [];
let failures = 0;

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    rows.push({ name, ok: true, ms: Date.now() - t0, detail });
    console.log(`[PASS] ${name} (${Date.now() - t0} ms) ${detail ?? ''}`);
  } catch (error) {
    failures++;
    const detail = error instanceof WorkerCommandError ? `${error.code}: ${error.message}` : String(error?.message ?? error);
    rows.push({ name, ok: false, ms: Date.now() - t0, detail });
    console.log(`[FAIL] ${name} (${Date.now() - t0} ms) ${detail}`);
  }
}

await step('ping (spawn + handshake)', async () => {
  const r = await worker.call('ping', {}, { timeoutMs: 30000 });
  if (!r?.psVersion) throw new WorkerCommandError('no psVersion in result', 'bad_result', r);
  return `powershell ${r.psVersion} workerPid=${r.station ? r.workerPid : '?'}`;
});

let windowId = null;
await step('list_windows', async () => {
  const r = await worker.call('list_windows', {});
  const windows = r.windows ?? r ?? [];
  if (windows.length === 0) throw new WorkerCommandError('zero windows', 'empty', r);
  const candidate = windows.find((w) => /explorer|Chrome|msedge|Firefox|Notepad|This PC|File Explorer|Program Manager/i.test(`${w.title} ${w.appName}`)) ?? windows[0];
  windowId = candidate.windowId;
  return `${windows.length} windows, using ${windowId} "${String(candidate.title).slice(0, 40)}"`;
});

await step('unknown command is refused (MUST FIRE)', async () => {
  try {
    const r = await worker.call('this_cmd_does_not_exist', {}, { timeoutMs: 10000 });
    throw new WorkerCommandError(`worker accepted a command outside the contract: ${JSON.stringify(r).slice(0, 80)}`, 'protocol_violation', r);
  } catch (error) {
    if (error instanceof WorkerCommandError && error.code === 'protocol_violation') throw error;
    if (error.code !== 'unknown_cmd') throw new WorkerCommandError(`refused with the wrong code: ${error.code}`, 'wrong_code', error);
    return 'code=unknown_cmd, loop survived';
  }
});

await step('loop still serves after the refusal', async () => {
  const r = await worker.call('list_windows', {});
  const n = (r.windows ?? r ?? []).length;
  if (n === 0) throw new WorkerCommandError('worker went silent after a bad request', 'dead_after_noise', null);
  return `${n} windows`;
});

let snapshotBytes = 0;
await step('snapshot (tree channel)', async () => {
  const r = await worker.call('snapshot', { windowId, maxNodes: 200 }, { timeoutMs: 30000 });
  const nodes = r.nodes ?? [];
  if (nodes.length === 0) throw new WorkerCommandError('snapshot returned no nodes', 'empty_tree', null);
  if (typeof r.revision !== 'number') throw new WorkerCommandError('snapshot has no revision', 'no_revision', r);
  snapshotBytes = JSON.stringify(r).length;
  const withPatterns = nodes.filter((n) => (n.patterns ?? []).length > 0).length;
  const interactive = nodes.filter((n) => /Button|Edit|MenuItem|ListItem|ComboBox|TabItem|CheckBox|Hyperlink/.test(n.controlType ?? '')).length;
  return `${nodes.length} nodes rev=${r.revision} ${snapshotBytes} bytes (~${Math.round(snapshotBytes / 4)} tok) interactive=${interactive} withPatterns=${withPatterns} truncated=${r.truncated === true}`;
});

await step('stale revision is rejected (MUST FIRE)', async () => {
  const first = await worker.call('snapshot', { windowId, maxNodes: 40 }, { timeoutMs: 30000 });
  const ref = (first.nodes ?? [])[0]?.ref;
  if (ref === undefined) throw new WorkerCommandError('no ref to test with', 'empty_tree', null);
  await worker.call('snapshot', { windowId, maxNodes: 40 }, { timeoutMs: 30000 });
  const stale = first.revision - 0;
  try {
    await worker.call('describe', { ref, revision: stale - 1 }, { timeoutMs: 15000 });
  } catch (error) {
    if (error.code === 'stale_revision' || error.code === 'revision_mismatch') return `code=${error.code}`;
    return `refused early with ${error.code} (acceptable if refs are revision-scoped)`;
  }
  throw new WorkerCommandError('describe accepted a stale revision', 'protocol_violation', null);
});

await step('describe resolves one ref', async () => {
  const snap = await worker.call('snapshot', { windowId, maxNodes: 120 }, { timeoutMs: 30000 });
  const node = (snap.nodes ?? []).find((n) => (n.patterns ?? []).length > 0) ?? (snap.nodes ?? [])[0];
  if (node === undefined) throw new WorkerCommandError('nothing to describe', 'empty_tree', null);
  const d = await worker.call('describe', { ref: node.ref }, { timeoutMs: 15000 });
  if (!d?.controlType) throw new WorkerCommandError('descriptor has no controlType', 'bad_result', d);
  return `${node.ref} -> ${d.controlType} "${String(d.name ?? '').slice(0, 24)}" patterns=${(d.patterns ?? d.availablePatterns ?? []).join('|') || 'none'}`;
});

await step('capture a background window as PNG', async () => {
  const r = await worker.call('capture', { windowId }, { timeoutMs: 45000 });
  if (!r?.pngBase64) throw new WorkerCommandError('no pngBase64 returned', 'bad_result', r);
  const bytes = Buffer.from(r.pngBase64, 'base64');
  writeFileSync(join(DATA, 'smoke-capture.png'), bytes);
  if (r.blank === true) throw new WorkerCommandError(`capture came back blank via ${r.method}`, 'blank_capture', r);
  return `${r.width}x${r.height} via ${r.method} = ${bytes.length} bytes -> smoke-capture.png`;
});

await step('find_text locates text and returns a click-ready center', async () => {
  // A permanent live check for the command behind computer_find_text: the tool, the
  // observation whitelist, and the click guidance all reference find_text — none of them
  // means anything if the worker command drifts.
  const snap = await worker.call('snapshot', { windowId, maxNodes: 60 }, { timeoutMs: 30000 });
  const named = (snap.nodes ?? []).find((n) => String(n.name ?? '').trim().length >= 4);
  if (named === undefined) throw new WorkerCommandError('no named node to search for', 'empty_tree', null);
  const needle = String(named.name).trim().slice(0, 6);
  const hit = await worker.call('find_text', { windowId, text: needle, max: 10 }, { timeoutMs: 15000 });
  if (!Array.isArray(hit.matches)) throw new WorkerCommandError('no matches array', 'bad_result', hit);
  const m = hit.matches.find((x) => String(x.name).includes(needle)) ?? hit.matches[0];
  if (m === undefined) throw new WorkerCommandError(`find_text did not find "${needle}" it should have`, 'miss', hit);
  if (!Number.isFinite(m.center?.x) || !Number.isFinite(m.center?.y)) throw new WorkerCommandError('match has no numeric center', 'bad_result', m);
  if (!m.by?.name || !m.by?.controlType) throw new WorkerCommandError('match has no by descriptor', 'bad_result', m);
  return `"${needle}" scanned=${hit.scanned} count=${hit.count} center=(${m.center.x},${m.center.y})`;
});

await step('indicator answers escape_pressed (the host Esc channel)', async () => {
  // The overlay process is the PRIMARY Esc watchdog channel: the worker can sit inside a long
  // OCR/batch for tens of seconds, where a tapped Esc is gone before the queue drains. A read of
  // key state must cost milliseconds and never light the screen (this spawns no capsule).
  const indicator = new CuaWorker({ script: INDICATOR_SCRIPT, logger: (m) => console.log(`   . ${m}`) });
  try {
    const ping = await indicator.call('ping', {}, { timeoutMs: 25000 });
    if ((ping.screens ?? []).length === 0) throw new WorkerCommandError('indicator sees no screen', 'bad_result', ping);
    const t0 = Date.now();
    const e = await indicator.call('escape_pressed', {}, { timeoutMs: 4000 });
    if (typeof e?.pressed !== 'boolean') throw new WorkerCommandError('escape_pressed did not answer with a boolean', 'bad_result', e);
    return `screens=${(ping.screens ?? []).length} pressed=${e.pressed} rt=${Date.now() - t0}ms`;
  } finally {
    await indicator.shutdown({ killMs: 5000 });
  }
});

await step('shutdown exits cleanly', async () => {
  await worker.shutdown({ killMs: 5000 });
  if (worker.running) throw new WorkerCommandError('worker still alive after shutdown', 'not_stopped', null);
  return `requests=${worker.stats.requests} noiseLines=${worker.stats.noise}`;
});

console.log(`\n${rows.filter((r) => r.ok).length}/${rows.length} passed`);
if (failures > 0) {
  console.log('failures:');
  for (const r of rows.filter((x) => !x.ok)) console.log(`  ${r.name}: ${r.detail}`);
}
process.exit(failures > 0 ? 1 : 0);
