import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSensitiveText, SENSITIVE_KEY_RE, sanitizeForAudit } from './redaction.js';

export function safeDragFields(act, response) {
  if (act !== 'drag' || !response || typeof response !== 'object') return {};
  const out = {};
  if (typeof response.partial === 'boolean') out.partial = response.partial;
  if (['start', 'move', 'finish', 'complete'].includes(response.dragStage)) out.dragStage = response.dragStage;
  if (['identity', 'title', 'geometry', 'dpi', 'conversion', 'visibility', 'cancelled', 'post-failed', 'internal'].includes(response.finishReason)) out.finishReason = response.finishReason;
  if (Number.isSafeInteger(response.messages) && response.messages >= 0) out.messages = response.messages;
  return out;
}

function summarizeParams(params) {
  if (!params || typeof params !== 'object') return null;
  const out = {};
  for (const [key, value] of Object.entries(params).slice(0, 32)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    // Typed/pasted text is the most likely place for passwords, codes and personal data. The
    // audit only needs to show that text was sent and how large it was, never the secret itself.
    if (key === 'text' || key === 'value') {
      out[`${key}Length`] = String(value ?? '').length;
      continue;
    }
    out[key] = sanitizeForAudit(value, 0, key);
  }
  return out;
}

/**
 * Append-only JSONL operation journal kept on the local machine. Entries are redacted before
 * writing, the in-memory tail is bounded, and the file is compacted when it exceeds maxBytes.
 */
export class AuditLog {
  constructor(dataDir, { fileName = 'audit.jsonl', maxEntries = 400, maxBytes = 512 * 1024, metrics = null } = {}) {
    this.metrics = metrics;
    this.maxEntries = Math.max(20, Number(maxEntries) || 400);
    this.maxBytes = Math.max(16 * 1024, Number(maxBytes) || 512 * 1024);
    this.file = join(dataDir, fileName);
    this.entries = [];
    try {
      mkdirSync(dataDir, { recursive: true });
      const fd = openSync(this.file, 'r');
      try {
        const size = fstatSync(fd).size;
        const start = Math.max(0, size - this.maxBytes - 1);
        const buffer = Buffer.alloc(size - start);
        let length = 0;
        while (length < buffer.length) {
          const n = readSync(fd, buffer, length, buffer.length - length, start + length);
          if (n === 0) break;
          length += n;
        }
        const lines = buffer.subarray(0, length).toString('utf8').split(/\r?\n/);
        if (start > 0) lines.shift();
        for (const line of lines.filter(Boolean).slice(-this.maxEntries)) {
          try {
            const entry = JSON.parse(line);
            if (entry && typeof entry === 'object') this.entries.push(entry);
          } catch { /* a malformed row must not hide later valid entries */ }
        }
      } finally {
        closeSync(fd);
      }
    } catch { /* 审计文件不可读时按空历史处理，审计不能反过来让插件加载失败 */ }
  }

  record({
    agentId = '', method = '', params = null, application = null, windowId = null, decision = 'allowed', code = null, detail = null,
    pointerId = null, color = null, outcome = null, operationId = null, releasePosted, partial, dragStage, finishReason, messages,
  } = {}) {
    const started = this.metrics?.now();
    const entry = {
      at: new Date().toISOString(),
      agentId: String(agentId ?? '').slice(0, 80),
      method: String(method ?? '').slice(0, 80),
      decision: String(decision ?? 'allowed').slice(0, 24),
      ...(application && typeof application === 'object' ? {
        application: {
          id: String(application.id ?? '').slice(0, 80),
          name: String(application.name ?? '').slice(0, 160),
          ...(application.executablePath ? { executablePath: String(application.executablePath).slice(0, 320) } : {}),
        },
      } : {}),
      ...(windowId !== null && windowId !== undefined && String(windowId) !== '' ? { windowId: String(windowId).slice(0, 80) } : {}),
      ...(code ? { code: String(code).slice(0, 80) } : {}),
      ...(detail ? { detail: redactSensitiveText(String(detail)).slice(0, 300) } : {}),
      ...(params !== null ? { params: summarizeParams(params) } : {}),
      // Multi-pointer telemetry is additive: legacy records stay byte-for-byte identical in shape.
      ...(typeof releasePosted === 'boolean' ? { releasePosted } : {}),
      ...safeDragFields(method === 'computer_mouse' ? params?.action : null, { partial, dragStage, finishReason, messages }),
      ...(typeof partial === 'boolean' ? { partial } : {}),
      ...(operationId ? { operationId: String(operationId).slice(0, 80) } : {}),
      ...(pointerId !== null && pointerId !== undefined && String(pointerId) !== '' ? { pointerId: String(pointerId).slice(0, 64) } : {}),
      ...(color !== null && color !== undefined && String(color) !== '' ? { color: String(color).slice(0, 24) } : {}),
      ...(outcome !== null && outcome !== undefined && String(outcome) !== '' ? { outcome: String(outcome).slice(0, 24) } : {}),
    };
    let line = JSON.stringify(entry) + '\n';
    let bytes = Buffer.byteLength(line);
    if (bytes > this.maxBytes / 4 && params !== null) {
      entry.params = { truncated: true };
      line = JSON.stringify(entry) + '\n';
      bytes = Buffer.byteLength(line);
    }
    this.metrics?.elapsed('audit.encode', started);
    this.entries.push(entry);
    while (this.entries.length > this.maxEntries) this.entries.shift();
    const writeStarted = this.metrics?.now();
    let phase = 'audit.append';
    let failed = false;
    try {
      // The default data folder can also be used by another host process.
      const diskBytes = statSync(this.file, { throwIfNoEntry: false })?.size ?? 0;
      if (diskBytes + bytes <= this.maxBytes) {
        appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600 });
      } else {
        phase = 'audit.compact';
        // Leave headroom and never truncate the live journal in place.
        const tail = [];
        let size = 0;
        for (let i = this.entries.length - 1; i >= 0; i--) {
          const row = JSON.stringify(this.entries[i]) + '\n';
          const next = size + Buffer.byteLength(row);
          if (next > this.maxBytes || (tail.length > 0 && next > this.maxBytes / 2)) break;
          tail.push(row);
          size = next;
        }
        const temp = this.file + '.' + randomUUID() + '.tmp';
        try {
          writeFileSync(temp, tail.reverse().join(''), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
          renameSync(temp, this.file);
        } finally {
          try { unlinkSync(temp); } catch { /* already renamed or never created */ }
        }
      }
    } catch {
      failed = true; // diagnostics must never break desktop control
    } finally {
      this.metrics?.elapsed(phase, writeStarted, failed);
      this.metrics?.elapsed('audit.record', started, failed);
    }
    return entry;
  }

  tail(count = 20) {
    const n = Math.max(1, Math.min(this.maxEntries, Number(count) || 20));
    return this.entries.slice(-n);
  }
}
