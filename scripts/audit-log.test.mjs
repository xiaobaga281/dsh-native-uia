import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuditLog } from '../src/audit.js';

test('journal keeps verified partial drag fields after reload and omits arbitrary native text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-uia-audit-drag-'));
  try {
    const log = new AuditLog(dir);
    log.record({ method: 'computer_mouse', params: { action: 'drag' }, outcome: 'failed', code: 'WINDOW_CHANGED',
      messages: 3, partial: true, dragStage: 'move', finishReason: 'geometry', releasePosted: true });
    const [entry] = new AuditLog(dir).tail(1);
    assert.equal(entry.partial, true); assert.equal(entry.releasePosted, true);
    assert.equal(entry.messages, 3); assert.equal(entry.dragStage, 'move'); assert.equal(entry.finishReason, 'geometry');
    const bad = log.record({ method: 'computer_mouse', params: { action: 'drag' }, dragStage: 'secret-value', finishReason: 'secret-value' });
    assert.ok(!('dragStage' in bad) && !('finishReason' in bad));
    assert.ok(!readFileSync(log.file, 'utf8').includes('secret-value'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('journal compacts to a valid byte-bounded tail and retains outcome correlation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-uia-audit-'));
  try {
    const maxBytes = 16 * 1024;
    const log = new AuditLog(dir, { maxBytes, maxEntries: 120 });
    for (let i = 0; i < 150; i++) {
      log.record({ method: 'fixture', operationId: String(i), outcome: 'dispatched',
        params: { label: '合成'.repeat(120), accessToken: 'fake-token-private', text: 'mock typed data' } });
      const raw = readFileSync(log.file, 'utf8');
      assert.ok(Buffer.byteLength(raw) <= maxBytes);
      assert.ok(!raw.includes('fake-token-private') && !raw.includes('mock typed data'));
    }
    assert.deepEqual(readdirSync(dir), ['audit.jsonl']);
    assert.deepEqual(new AuditLog(dir, { maxBytes }).tail(1)[0], log.tail(1)[0]);
    assert.equal(log.tail(1)[0].operationId, '149');

    const raw = readFileSync(log.file, 'utf8');
    writeFileSync(log.file, 'partial-old-row'.repeat(maxBytes) + '\n' + raw);
    const recovered = new AuditLog(dir, { maxBytes });
    assert.equal(recovered.tail(1)[0].operationId, '149');
    const large = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [i, '样'.repeat(240)]));
    assert.deepEqual(recovered.record({ operationId: 'large', params: large }).params, { truncated: true });
    const repaired = readFileSync(log.file, 'utf8');
    assert.ok(Buffer.byteLength(repaired) <= maxBytes);
    assert.equal(JSON.parse(repaired.trimEnd().split('\n').at(-1)).operationId, 'large');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
