#!/usr/bin/env node
// Real isolated-desktop WinForms window + real ocr.exe ROI hashing.
// The inactive desktop cannot provide a WGC frame (CAPV2 reports no fresh frame), so this probe
// uses PrintWindow only to exercise the same B64RH native helper on real changed pixels.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VisionDaemon } from '../src/vision-daemon.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WINDOW_SCRIPT = path.join(ROOT, 'scripts', 'pointer-host-window.ps1');
const policyArgs = process.env.YUPING_QA_EXPECTED_DESKTOP ? [] : ['-ExecutionPolicy', 'Bypass'];
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wait-region-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitUntil = async (test, timeoutMs, message) => {
  const until = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > until) throw new Error(message);
    await sleep(25);
  }
};

const infoPath = path.join(TMP, 'window.info.json');
const logPath = path.join(TMP, 'window.log');
const stopFile = path.join(TMP, 'window.stop');
const titleFile = path.join(TMP, 'window.title');
const captureScript = path.join(TMP, 'print-window.ps1');
fs.writeFileSync(captureScript, [
  'param([long]$Hwnd,[string]$Out)',
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName System.Drawing',
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class WaitRegionCap {',
  ' [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }',
  ' [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);',
  ' [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);',
  '}',
  "'@",
  '$h=[IntPtr]$Hwnd',
  '$r=New-Object WaitRegionCap+RECT',
  'if(-not [WaitRegionCap]::GetWindowRect($h,[ref]$r)){exit 2}',
  '$w=$r.R-$r.L; $ht=$r.B-$r.T',
  '$bmp=New-Object System.Drawing.Bitmap($w,$ht)',
  '$g=[System.Drawing.Graphics]::FromImage($bmp)',
  '$hdc=$g.GetHdc()',
  'try { $ok=[WaitRegionCap]::PrintWindow($h,$hdc,2) } finally { $g.ReleaseHdc($hdc); $g.Dispose() }',
  'if(-not $ok){$bmp.Dispose();exit 3}',
  '$bmp.Save($Out,[System.Drawing.Imaging.ImageFormat]::Png)',
  '$bmp.Dispose()',
  "Write-Output ($w.ToString()+'x'+$ht.ToString())",
  '',
].join('\n'), 'utf8');

const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', ...policyArgs,
  '-File', WINDOW_SCRIPT, '-Title', 'Yuping-Region-A', '-LogPath', logPath, '-InfoPath', infoPath,
  '-StopFile', stopFile, '-TitleFile', titleFile, '-X', '180', '-Y', '120', '-Width', '640', '-Height', '400'],
{ stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
let stderr = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', data => { stderr = (stderr + data).slice(-4000); });
const waitExit = ms => new Promise(resolve => {
  if (child.exitCode !== null || child.signalCode) return resolve(true);
  const timer = setTimeout(() => resolve(false), ms);
  child.once('exit', () => { clearTimeout(timer); resolve(true); });
});

const vision = new VisionDaemon({ cacheTtlMs: 0 });
try {
  await waitUntil(() => fs.existsSync(infoPath + '.ready'), 25000, '等待测试窗口超时: ' + stderr);
  await sleep(200);
  const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
  assert.ok(Number(info.hwnd) > 0 && info.rect.w > 0 && info.rect.h > 0, '真实 WinForms 窗口已就绪');

  const captureFrame = () => {
    const out = path.join(TMP, 'frame.png');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', ...policyArgs,
      '-File', captureScript, String(info.hwnd), out], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (result.status !== 0) throw new Error('PrintWindow 采帧失败: ' + result.stderr + result.stdout + ' ' + stderr);
    const size = /^(\d+)x(\d+)\s*$/.exec(result.stdout.trim());
    if (!size) throw new Error('PrintWindow 未返回尺寸: ' + result.stdout);
    const width = Number(size[1]), height = Number(size[2]);
    return { width, height, imageWidth: width, imageHeight: height,
      pngBase64: fs.readFileSync(out).toString('base64') };
  };
  const top = { x: 0, y: 0, w: 400, h: 48, relative: false };
  const bottom = { x: 0, y: 130, w: 640, h: 220, relative: false };

  const wgcProbe = await vision.captureWindow(info.hwnd, { maxDim: 800, timeoutMs: 2500 });
  console.log('NOTE inactive-desktop WGC probe: ' + (wgcProbe.ok ? 'ok' : wgcProbe.error));

  const before = captureFrame();
  const topBefore = await vision.hashWindowRegion(before, { region: top, timeoutMs: 8000 });
  assert.equal(topBefore.ok, true, '真实 OCR 助手返回区域哈希: ' + JSON.stringify(topBefore));
  const bottomBefore = await vision.hashWindowRegion(before, { region: bottom, timeoutMs: 8000 });
  assert.equal(bottomBefore.ok, true, JSON.stringify(bottomBefore));

  fs.writeFileSync(titleFile, 'Yuping-Region-B', 'utf8');
  await waitUntil(() => !fs.existsSync(titleFile), 3000, '窗口标题文件未被测试窗口消费');
  await sleep(300);
  const after = captureFrame();
  const topAfter = await vision.hashWindowRegion(after, { region: top, expectedHash: topBefore.roiHash, timeoutMs: 8000 });
  assert.equal(topAfter.ok, true, JSON.stringify(topAfter));
  assert.notEqual(topAfter.roiHash, topBefore.roiHash, '真实标题区域像素变化改变区域哈希');
  const bottomAfter = await vision.hashWindowRegion(after, { region: bottom, expectedHash: bottomBefore.roiHash, timeoutMs: 8000 });
  assert.equal(bottomAfter.ok, true, JSON.stringify(bottomAfter));
  assert.equal(bottomAfter.roiHash, bottomBefore.roiHash, '标题变化不影响无关底部区域的哈希');
  console.log('PASS real isolated WinForms window + real ocr.exe: title-change region hash differs; unrelated bottom region stays stable.');
} finally {
  try { fs.writeFileSync(stopFile, 'stop', 'utf8'); } catch {}
  if (!await waitExit(5000)) {
    try { child.kill(); } catch {}
    await waitExit(2000);
  }
  try { vision.dispose(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
