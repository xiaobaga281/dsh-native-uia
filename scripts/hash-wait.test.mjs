// Legacy capture ABI stays supported; a cached legacy result is not a fresh condition witness.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'dsh-stub://tools') return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
    return nextLoad(url, context);
  },
});


const { VisionDaemon } = await import('../src/vision-daemon.js');

// 1) vision-daemon protocol: expectedHash forwarded, unchanged fast path, fallback captures keep hash.
{
  const v = new VisionDaemon({ cacheTtlMs: 0 });
  const calls = [];
  v.wgc.call = async (payload) => {
    calls.push(payload);
    if (payload.expectedHash === 'abc12345') {
      return { ok: true, unchanged: true, hash: 'abc12345', width: 1920, height: 1080, nativeWidth: 1920, nativeHeight: 1080 };
    }
    if (payload.expectedHash === 'deadbeef') {
      return { ok: true, hash: 'feedface', width: 1600, height: 900, nativeWidth: 1920, nativeHeight: 1080, rect: { x: 0, y: 0, w: 1920, h: 1080 }, pngBase64: 'cG5n', method: 'wgc' };
    }
    return { ok: true, hash: 'abc12345', width: 1600, height: 900, nativeWidth: 1920, nativeHeight: 1080, rect: { x: 0, y: 0, w: 1920, h: 1080 }, pngBase64: 'cG5n', method: 'wgc' };
  };
  const full = await v.captureWindow(42, { maxDim: 1600, timeoutMs: 3000 });
  assert.equal(full.ok, true);
  assert.equal(full.hash, 'abc12345', 'a normal capture must expose the native hash');
  assert.equal(full.pngBase64, 'cG5n');
  assert.equal(calls[0].expectedHash, undefined, 'no expectedHash on a fresh capture');
  const same = await v.captureWindow(42, { maxDim: 1600, timeoutMs: 3000, expectedHash: 'abc12345' });
  assert.equal(same.ok, true);
  assert.equal(same.unchanged, true, 'unchanged:true must be surfaced');
  assert.equal(same.pngBase64, undefined, 'unchanged result must carry no PNG');
  assert.equal(calls[1].expectedHash, 'abc12345', 'expectedHash must be forwarded to the helper payload');
  const changed = await v.captureWindow(42, { maxDim: 1600, timeoutMs: 3000, expectedHash: 'deadbeef' });
  assert.equal(changed.unchanged, undefined);
  assert.equal(changed.hash, 'feedface', 'a changed frame returns the new native hash');
  assert.equal(changed.pngBase64, 'cG5n');
  const invalid = await v.captureWindow(42, { maxDim: 1600, expectedHash: 'not a hash' });
  assert.equal(calls[3].expectedHash, undefined, 'malformed expectedHash must not be forwarded');
  v.dispose();
  console.log('  ✅ vision-daemon captureWindow hash protocol + fallback');
}

// The strict wait integration replaces the old CAP-only wait mocks.
await import('./vision-deadline.test.mjs');
