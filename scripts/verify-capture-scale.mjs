#!/usr/bin/env node
/**
 * Live proof that a downscaled window capture is the WHOLE window, not its top-left crop.
 * Before the fix Capture() painted PrintWindow into an already-shrunk bitmap, so the picture
 * showed only the top-left corner at native scale while claiming to be the full window (and
 * every OCR coordinate taken from it was displaced).
 */
import { CuaWorker } from '../src/worker-client.js';
import { writeFileSync } from 'node:fs';

const worker = new CuaWorker({ logger: (m) => console.log(`   . ${m}`) });
function pngSize(buf) { return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }; }

let code = 0;
try {
  const list = await worker.call('list_windows', {});
  const windows = list.windows ?? list ?? [];
  const target = windows.find((w) => w.rect.w > 900 && w.rect.h > 600) ?? windows[0];
  const windowId = target.windowId;
  console.log(`window ${windowId} ${target.rect.w}x${target.rect.h}`);
  const native = await worker.call('capture', { windowId, maxDim: 0 }, { timeoutMs: 45000 });
  const small = await worker.call('capture', { windowId, maxDim: 800 }, { timeoutMs: 45000 });
  const nSize = pngSize(Buffer.from(native.pngBase64, 'base64'));
  const sSize = pngSize(Buffer.from(small.pngBase64, 'base64'));
  console.log(`native ${nSize.w}x${nSize.h} scale=${native.scaleX} | small ${sSize.w}x${sSize.h} scale=${small.scaleX}`);
  writeFileSync('smoke-capture-small.png', Buffer.from(small.pngBase64, 'base64'));
  writeFileSync('smoke-capture-native.png', Buffer.from(native.pngBase64, 'base64'));
  if (sSize.w !== 800) { console.log(`[FAIL] maxDim=800 produced ${sSize.w}px wide`); code = 1; }
  const expectH = Math.round((nSize.h * 800) / nSize.w);
  if (Math.abs(sSize.h - expectH) > 1) { console.log(`[FAIL] aspect ${sSize.h} vs expected ${expectH}`); code = 1; }
  if (Math.abs(small.scaleX - nSize.w / sSize.w) > 0.02) { console.log(`[FAIL] reported scaleX ${small.scaleX} but real ${(nSize.w / sSize.w).toFixed(3)}`); code = 1; }
  if (code === 0) console.log('[PASS] downscaled capture keeps the full frame geometry');
} catch (error) {
  console.log(`[FAIL] ${error.code ?? ''} ${error.message}`);
  code = 1;
} finally { await worker.shutdown({ killMs: 5000 }); }
process.exit(code);
