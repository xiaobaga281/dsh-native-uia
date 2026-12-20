/**
 * Live binary & daemon smoke test for all 4 local native components:
 *   1. Embedded official `kernel/cua-windows/native/bin/win-x64/dsh-cua-windows.exe`
 *   2. Precompiled `worker/bin/wgc.exe --daemon`
 *   3. Precompiled `worker/bin/ocr.exe --daemon`
 *   4. Desktop overlay `worker/indicator-server.ps1` (ping + shutdown)
 *
 * Run: npm run smoke:kernel
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CuaWorker } from '../src/worker-client.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CUA_EXE = fileURLToPath(new URL('../kernel/cua-windows/native/bin/win-x64/dsh-cua-windows.exe', import.meta.url));
const WGC_EXE = fileURLToPath(new URL('../worker/bin/wgc.exe', import.meta.url));
const OCR_EXE = fileURLToPath(new URL('../worker/bin/ocr.exe', import.meta.url));
const IND_PS1 = fileURLToPath(new URL('../worker/indicator-server.ps1', import.meta.url));

function probeDaemonReady(exePath, args, label) {
  return new Promise((resolve, reject) => {
    assert(existsSync(exePath), `missing binary: ${exePath}`);
    const proc = spawn(exePath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch { }
      reject(new Error(`${label} ready timeout; stderr=${stderr.slice(-300)}`));
    }, 10000);
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    proc.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0 && !settled) {
        settled = true;
        clearTimeout(timer);
        const line = buf.slice(0, nl).trim();
        try { proc.stdin.end(); } catch { }
        try { proc.kill(); } catch { }
        resolve(JSON.parse(line));
      }
    });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${label} exited early (${code}); stderr=${stderr.slice(-300)}`));
    });
  });
}

function probeCuaNative(exePath) {
  return new Promise((resolve, reject) => {
    assert(existsSync(exePath), `missing official native binary: ${exePath}`);
    const proc = spawn(exePath, [], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch { }
      reject(new Error(`dsh-cua-windows.exe timeout; stderr=${stderr.slice(-300)}`));
    }, 10000);
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stderr: stderr.trim() });
    });
  });
}

// Use disposable copies just as production stages its runtime, without touching a real profile.
const staging = mkdtempSync(join(tmpdir(), 'dsh-uia-smoke-'));
try {
  const stagedCua = join(staging, 'cua');
  cpSync(dirname(CUA_EXE), stagedCua, { recursive: true });
  cpSync(WGC_EXE, join(staging, 'wgc.exe'));
  cpSync(OCR_EXE, join(staging, 'ocr.exe'));
  // 1. Official dsh-cua-windows.exe (launches cleanly on local .NET runtime and enforces provider launch)
  const cuaReply = await probeCuaNative(join(stagedCua, 'dsh-cua-windows.exe'));
  assert(
    cuaReply.stderr.includes('dsh Windows provider'),
    `unexpected dsh-cua-windows.exe output (code=${cuaReply.code}): ${cuaReply.stderr}`,
  );
  console.log('✅ 1. 内置官方内核 dsh-cua-windows.exe 原生运行时可执行且自检正常');

  // 2. wgc.exe --daemon
  const wgcReady = await probeDaemonReady(join(staging, 'wgc.exe'), ['--daemon'], 'wgc.exe');
  assert.equal(wgcReady.ready, true, `wgc.exe unexpected ready payload: ${JSON.stringify(wgcReady)}`);
  console.log('✅ 2. wgc.exe --daemon 常驻采帧助手启动正常');

  // 3. ocr.exe --daemon
  const ocrReady = await probeDaemonReady(join(staging, 'ocr.exe'), ['--daemon'], 'ocr.exe');
  assert.equal(ocrReady.ready, true, `ocr.exe unexpected ready payload: ${JSON.stringify(ocrReady)}`);
  console.log('✅ 3. ocr.exe --daemon 常驻 WinRT OCR 助手启动正常');

  // 4. indicator-server.ps1
  const ind = new CuaWorker({ script: IND_PS1 });
  try {
    const ping = await ind.call('ping', {}, { timeoutMs: 12000 });
    assert.equal(typeof ping?.workerPid, 'number', `indicator ping missing workerPid: ${JSON.stringify(ping)}`);
    assert.equal(ping.nativeLoaded, true, 'indicator native helper failed to load');
    assert.equal(ping.wpfHelper, true, 'indicator WPF helper failed to load');
    console.log(`✅ 4. indicator-server.ps1 启动与 ping 正常（workerPid=${ping.workerPid}, captureExcluded=${ping.captureExcluded}）`);
  } finally {
    await ind.shutdown();
  }

  console.log(`\n🎉 smoke:kernel 全部通过（root=${ROOT}）`);

} finally {
  rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
