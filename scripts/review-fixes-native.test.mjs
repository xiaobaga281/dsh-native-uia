/**
 * Regression tests for the native review fixes (read-only desktop: no real window input).
 * Run: node scripts/review-fixes-native.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { resolveRuntimeExe } from '../src/line-daemon.js';
import { asciiStageCandidates, probeAsciiStageRoot, stageCuaHelper } from '../src/cua-helper-stage.js';
import { buildDoctorReport } from '../src/doctor.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(ROOT, 'worker', 'bin');
let passed = 0;

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

function makePng(width, height, r = 0x20, g = 0x60, b = 0xa0) {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = table[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const off = row + 1 + x * 3;
      raw[off] = r; raw[off + 1] = g; raw[off + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function runOneShot(exe, args, { timeoutMs = 30000, env = process.env } = {}) {
  const r = spawnSync(exe, args, { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, env });
  if (r.error) throw r.error;
  const lines = String(r.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch { /* keep scanning */ }
  }
  throw new Error(`helper returned no JSON: stdout=${String(r.stdout)} stderr=${String(r.stderr)}`);
}

function runLineDaemon(exe, args, commands, expected, { timeoutMs = 30000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, env });
    let out = '';
    let err = '';
    let settled = false;
    const replies = [];
    const timer = setTimeout(() => finish(new Error(`daemon timed out after ${timeoutMs}ms; replies=${replies.length}/${expected}`)), timeoutMs);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* already closed */ }
      try { child.kill(); } catch { /* already gone */ }
      if (error) reject(error);
      else resolve({ replies, stderr: err });
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      for (;;) {
        const nl = out.indexOf('\n');
        if (nl < 0) break;
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (!line) continue;
        try { replies.push(JSON.parse(line)); } catch { /* ignore non-JSON diagnostics */ }
        if (replies.length >= expected) { finish(); return; }
      }
    });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => finish(error));
    child.on('exit', (code) => {
      if (!settled && replies.length < expected) finish(new Error(`daemon exited ${code}; replies=${replies.length}/${expected}; stderr=${err}`));
    });
    child.on('spawn', () => {
      for (const command of commands) child.stdin.write(command + '\n');
    });
  });
}

const stagingRoot = mkdtempSync(join(tmpdir(), 'yp-review-native-'));
const runtimeDir = join(stagingRoot, 'runtime');
const staged = (name) => resolveRuntimeExe(join(BIN, name), runtimeDir);
process.on('exit', () => { try { rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* best effort */ } });

console.log('=== Native review fixes ===');

await test('resolveRuntimeExe refreshes same-size/same-mtime content and uses content-addressed versioned fallback', async () => {
  if (process.platform !== 'win32') return;
  const root = mkdtempSync(join(tmpdir(), 'yp-review-runtime-'));
  try {
    const srcDir = join(root, 'src');
    const runtime = join(root, 'runtime');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(runtime, { recursive: true });
    const src = join(srcDir, 'wgc.exe');
    const first = Buffer.alloc(64, 7);
    const second = Buffer.alloc(64, 9);
    writeFileSync(src, first);
    const original = statSync(src);
    const plain = resolveRuntimeExe(src, runtime);
    assert.equal(plain, join(runtime, 'wgc.exe'));
    assert(readFileSync(plain).equals(first));

    writeFileSync(src, second);
    utimesSync(src, original.atime, original.mtime);
    const refreshed = resolveRuntimeExe(src, runtime);
    assert.equal(refreshed, plain);
    assert(readFileSync(plain).equals(second), 'same size + restored mtime must still refresh by SHA-256');

    rmSync(plain, { force: true });
    mkdirSync(plain);
    writeFileSync(join(runtime, 'wgc.1-1.exe'), 'stale legacy copy');
    writeFileSync(join(runtime, 'ocr.1-1.exe'), 'other helper');
    const hash12 = createHash('sha256').update(second).digest('hex').slice(0, 12);
    const expectedName = `wgc.${second.length}-${hash12}.exe`;
    const versioned = resolveRuntimeExe(src, runtime);
    assert.equal(versioned, join(runtime, expectedName));
    assert(readFileSync(versioned).equals(second));
    assert.equal(existsSync(join(runtime, 'wgc.1-1.exe')), false, 'legacy versioned copies are pruned');
    assert.equal(existsSync(join(runtime, 'ocr.1-1.exe')), true, 'other helper copies stay untouched');

    writeFileSync(versioned, Buffer.alloc(64, 1));
    assert.equal(resolveRuntimeExe(src, runtime), versioned);
    assert(readFileSync(versioned).equals(second), 'wrong content at the versioned name must be replaced');

    rmSync(plain, { recursive: true, force: true });
    assert.equal(resolveRuntimeExe(src, runtime), plain);
    assert.deepEqual(readdirSync(runtime).filter((name) => /^wgc\..*\.exe$/.test(name)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('ASCII staging candidates stay user-private and asciiStageRoot skips non-ASCII/blocked candidates', async () => {
  if (process.platform !== 'win32') return;
  const candidates = asciiStageCandidates();
  const forbidden = [process.env.PUBLIC, process.env.ProgramData,
    process.env.SystemDrive ? join(process.env.SystemDrive + '\\', 'Users', 'Public') : null]
    .filter(Boolean).map((p) => realpathSync(p).toLowerCase());
  for (const candidate of candidates) {
    let resolved = candidate;
    try { resolved = realpathSync(candidate); } catch { /* missing candidate is harmless */ }
    assert(!forbidden.includes(resolved.toLowerCase()), `shared path leaked into candidates: ${candidate}`);
  }
  assert.deepEqual(asciiStageCandidates({ runtimeTemp: 'C:\\private-temp' }), ['C:\\private-temp']);

  const root = mkdtempSync(join(tmpdir(), 'yp-review-ascii-'));
  const saved = {};
  for (const key of ['TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA']) saved[key] = process.env[key];
  try {
    const asciiData = join(root, 'data');
    const nonAsciiData = join(root, '中文数据');
    const nonAsciiTemp = join(root, '临时目录');
    const blockedBase = join(root, 'blocked');
    const goodBase = join(root, 'good');
    for (const dir of [asciiData, nonAsciiData, nonAsciiTemp, blockedBase, goodBase]) mkdirSync(dir, { recursive: true });
    const asciiProbe = await probeAsciiStageRoot(asciiData);
    assert.equal(asciiProbe.ok, true);
    assert.equal(asciiProbe.root, realpathSync(asciiData));

    const physical = realpathSync(nonAsciiData);
    const hash = createHash('sha256').update(physical).digest('hex');
    writeFileSync(join(blockedBase, 'yuping-native-' + hash), 'blocks mkdir of the staging root');
    process.env.TEMP = nonAsciiTemp;
    process.env.TMP = nonAsciiTemp;
    process.env.LOCALAPPDATA = blockedBase;
    process.env.APPDATA = goodBase;

    const stagedExe = await stageCuaHelper(nonAsciiData);
    assert(stagedExe.startsWith(join(realpathSync(goodBase), 'yuping-native-' + hash) + '\\'));
    assert(existsSync(stagedExe), 'staging must continue to the next writable private candidate');

    const probe = await probeAsciiStageRoot(nonAsciiData);
    assert.equal(probe.ok, true);
    assert.equal(probe.root, join(realpathSync(goodBase), 'yuping-native-' + hash));

    await assert.rejects(stageCuaHelper(nonAsciiData, { runtimeTemp: nonAsciiTemp }), { code: 'CUA_HELPER_ASCII_PATH' });
    const explicitBad = await probeAsciiStageRoot(nonAsciiData, { runtimeTemp: nonAsciiTemp });
    assert.equal(explicitBad.ok, false);
    assert.match(explicitBad.reason, /runtimeTemp/);

    process.env.LOCALAPPDATA = nonAsciiTemp;
    process.env.APPDATA = nonAsciiTemp;
    const report = await buildDoctorReport({ dataDir: nonAsciiData });
    const check = report.checks.find((item) => item.name === 'ASCII 助手暂存目录');
    assert.equal(check.ok, false, 'doctor must report failure when no private ASCII candidate is usable');
    assert.match(check.detail, /ASCII/);
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

await test('doctor reuses the staging resolver and reports the actual planned root', async () => {
  if (process.platform !== 'win32') return;
  const root = mkdtempSync(join(tmpdir(), 'yp-review-doctor-'));
  try {
    const asciiData = join(root, 'ascii-data');
    mkdirSync(asciiData);
    const report = await buildDoctorReport({ dataDir: asciiData });
    const check = report.checks.find((item) => item.name === 'ASCII 助手暂存目录');
    assert.equal(check.ok, true);
    assert.equal(check.detail, realpathSync(asciiData) + '（dataDir 本身）');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('popup one-shot CLI and daemon accept identical new arguments and return identical errors', async () => {
  if (process.platform !== 'win32') return;
  const exe = staged('popup.exe');
  const binding = 'a'.repeat(64);
  const cases = [
    [['move-bound', '0', '1', '2', 'message', binding], `MOVE_BOUND|0|1|2|message|${binding}`],
    [['move-bound', '0', '1', '2', 'message', binding, '25'], `MOVE_BOUND|0|1|2|message|${binding}|25`],
    [['click-bound', '0', '1', '2', '1', 'message', binding], `CLICK_BOUND|0|1|2|1|message|${binding}`],
    [['click-bound', '0', '1', '2', '1', 'message', binding, 'left', '1', 'ctrl+shift'], `CLICK_BOUND|0|1|2|1|message|${binding}|left|1|ctrl+shift`],
    [['scroll-bound', '0', '1', '2', '0', '-1', 'message', binding, 'ctrl'], `SCROLL_BOUND|0|1|2|0|-1|message|${binding}|ctrl`],
    [['drag-bound', '0', '1', '2', '30', '40', '200', 'message', binding], `DRAG_BOUND|0|1|2|30|40|200|message|${binding}`],
    [['drag-bound', '0', '1', '2', '30', '40', '200', 'message', binding, 'right', 'ctrl+shift'], `DRAG_BOUND|0|1|2|30|40|200|message|${binding}|right|ctrl+shift`],
    [['inspect', '0', '0'], 'INSPECT|0|0'],
    [['click-bound', '0', '1', '2', '1', 'message', binding, 'left', '1', 'alt'], `CLICK_BOUND|0|1|2|1|message|${binding}|left|1|alt`],
  ];
  const daemon = await runLineDaemon(exe, ['--daemon'], cases.map(([, line]) => line), cases.length + 1);
  assert.equal(daemon.replies[0].ok, true);
  assert.equal(daemon.replies[0].drag, true);
  assert.equal(daemon.replies[0].modifiers, true);
  for (let i = 0; i < cases.length; i += 1) {
    const oneShot = runOneShot(exe, cases[i][0]);
    assert.deepEqual(oneShot, daemon.replies[i + 1], `one-shot/daemon mismatch for ${cases[i][0][0]}`);
  }
  assert.equal(daemon.replies[1].code, 'NO_WINDOW');
  assert.equal(daemon.replies[2].code, 'NO_WINDOW');
  assert.equal(daemon.replies[3].code, 'NO_WINDOW');
  assert.equal(daemon.replies[4].code, 'NO_WINDOW');
  assert.equal(daemon.replies[5].code, 'NO_WINDOW');
  assert.equal(daemon.replies[6].code, 'NO_WINDOW');
  assert.equal(daemon.replies[7].code, 'NO_WINDOW');
  assert.equal(daemon.replies[8].code, 'NO_WINDOW');
  assert.equal(daemon.replies[9].code, 'ARGS');
  assert.equal(daemon.replies[9].error, 'invalid popup modifiers');
});

await test('OCR SOM2 preserves crop-relative lines with roi, clamps marks, validates fields, and keeps legacy SOM', async () => {
  if (process.platform !== 'win32') return;
  const exe = staged('ocr.exe');
  assert.equal(exe, join(runtimeDir, 'ocr.exe'));
  const root = mkdtempSync(join(tmpdir(), 'yp-review-ocr-'));
  try {
    const b64 = makePng(64, 48).toString('base64');
    const cropOut = join(root, 'som2-crop.png');
    const fullOut = join(root, 'som2-full.png');
    const legacyOut = join(root, 'som-legacy.png');
    const commands = [
      `SOM2|auto|1|25|5,5,20,10|${cropOut}|${b64}`,
      `SOM2|auto|1|25|-|${fullOut}|${b64}`,
      `SOM2|auto|1|abc|-|${fullOut}|${b64}`,
      `SOM2|auto|1|25|0,0,999,10|${fullOut}|${b64}`,
      `SOM2|auto|1|25|-|${fullOut}`,
      `SOM2|auto|1|25|5,5,20,10|${fullOut}|!!!`,
      `SOM2|auto|1|25|5,5,20,10||${b64}`,
      `SOM|auto|1|${legacyOut}|${b64}`,
    ];
    const { replies } = await runLineDaemon(exe, ['--daemon'], commands, commands.length + 1);
    assert.equal(replies[0].ok, true);
    assert.equal(replies[0].som2, true);
    const crop = replies[1];
    assert.equal(crop.ok, true, JSON.stringify(crop));
    assert.equal(crop.annotated, true);
    assert.deepEqual(crop.roi, [5, 5, 20, 10]);
    assert(Array.isArray(crop.lines) && Array.isArray(crop.words));
    assert(existsSync(cropOut) && statSync(cropOut).size > 0);
    const full = replies[2];
    assert.equal(full.ok, true, JSON.stringify(full));
    assert.equal(full.annotated, true);
    assert.equal('roi' in full, false, 'full-image SOM2 must not invent a crop');
    assert(existsSync(fullOut) && statSync(fullOut).size > 0);
    assert.deepEqual(replies[3], { ok: false, error: 'bad SOM2 maxMarks' });
    assert.deepEqual(replies[4], { ok: false, error: 'invalid OCR crop' });
    assert.deepEqual(replies[5], { ok: false, error: 'bad SOM2 protocol line' });
    assert.deepEqual(replies[6], { ok: false, error: 'bad SOM2 base64' });
    assert.deepEqual(replies[7], { ok: false, error: 'bad SOM2 output path' });
    const legacy = replies[8];
    assert.equal(legacy.ok, true, JSON.stringify(legacy));
    assert.equal(legacy.annotated, true);
    assert.equal('roi' in legacy, false);
    assert(existsSync(legacyOut) && statSync(legacyOut).size > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('OCR MaybeUpscale fallback honors requested upscale=3 target (3840, not 2048)', async () => {
  if (process.platform !== 'win32') return;
  const exe = staged('ocr.exe');
  const root = mkdtempSync(join(tmpdir(), 'yp-review-upscale-'));
  try {
    const pngPath = join(root, 'upscale.png');
    writeFileSync(pngPath, makePng(720, 480));
    const env = { ...process.env, DSH_NATIVE_UIA_OCR_GDI_DIRECT: '0', DSH_NATIVE_UIA_OCR_SCALE: 'legacy' };
    delete env.DSH_NATIVE_UIA_OCR_MAX_EDGE;
    const result = runOneShot(exe, [pngPath, 'auto', '3'], { timeoutMs: 30000, env });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert(Number(result.scale) >= 2.99, `upscale=3 fallback was capped: scale=${result.scale}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('pointerhost hello advertises Phase 1 flags and modifier cleanup paths carry ModMask', async () => {
  if (process.platform !== 'win32') return;
  const exe = staged('pointerhost.exe');
  const commands = [
    JSON.stringify({ id: 1, op: 'hello', protocol: 1 }),
    JSON.stringify({ id: 2, op: 'pointer.drag', pointerId: 'missing', fromX: 1, fromY: 1, toX: 20, toY: 20, durationMs: 200, button: 'left', modifiers: ['ctrl', 'shift'] }),
    JSON.stringify({ id: 3, op: 'pointer.scroll', pointerId: 'missing', x: 1, y: 1, deltaLinesY: -1, modifiers: ['ctrl'] }),
  ];
  const { replies } = await runLineDaemon(exe, ['--daemon'], commands, commands.length);
  assert.equal(replies[0].ok, true);
  assert.equal(replies[0].dragModifiers, true);
  assert.equal(replies[0].batchScroll, true);
  assert.equal(replies[0].independentHold, true);
  assert.equal(replies[1].code, 'POINTER_NOT_FOUND');
  assert.equal(replies[2].code, 'POINTER_NOT_FOUND');

  const source = readFileSync(join(BIN, 'pointerhost.cs'), 'utf8');
  assert.match(source, /static bool SafeUp\(PointerState p, IntPtr target, uint upMsg, IntPtr lparam, int modMask = 0\)/);
  assert.match(source, /Native\.PostMessage\(target, upMsg, new IntPtr\(modMask\), lparam\)/);
  assert.match(source, /SafeUp\(it\.Pointer, target, upMsg, lp, it\.ModMask\)/);
  assert.match(source, /static bool ReleaseDrag\(MouseTarget state, uint upMsg, IntPtr lastPoint, int modMask\)/);
  assert.match(source, /Native\.PostMessage\(state\.Recipient, upMsg, new IntPtr\(modMask\), lastPoint\)/);
  assert.match(source, /state, upMsg, lastPoint, it\.ModMask\)/);
});

console.log(`\nPASS review-fixes-native: ${passed} passed`);
try { rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* helper may still be exiting */ }
