import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSensitiveText, SENSITIVE_KEY_RE, sanitizeForAudit } from './redaction.js';

function summarizeParams(params) {
  if (!params || typeof params !== 'object') return null;
  const out = {};
  for (const [key, value] of Object.entries(params)) {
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
  constructor(dataDir, { fileName = 'audit.jsonl', maxEntries = 400, maxBytes = 512 * 1024 } = {}) {
    this.maxEntries = Math.max(20, Number(maxEntries) || 400);
    this.maxBytes = Math.max(16 * 1024, Number(maxBytes) || 512 * 1024);
    this.file = join(dataDir, fileName);
    this.entries = [];
    try {
      mkdirSync(dataDir, { recursive: true });
      if (existsSync(this.file)) {
        const lines = readFileSync(this.file, 'utf8').split(/\r?\n/).filter(Boolean);
        for (const line of lines.slice(-this.maxEntries)) {
          try {
            const entry = JSON.parse(line);
            if (entry && typeof entry === 'object') this.entries.push(entry);
          } catch { /* 审计文件不可读时按空历史处理，审计不能反过来让插件加载失败 */ }
        }
      }
    } catch { /* 审计文件不可读时按空历史处理，审计不能反过来让插件加载失败 */ }
  }

  record({ agentId = '', method = '', params = null, application = null, windowId = null, decision = 'allowed', code = null, detail = null } = {}) {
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
    };
    this.entries.push(entry);
    while (this.entries.length > this.maxEntries) this.entries.shift();
    try {
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
      if (statSync(this.file).size > this.maxBytes) {
        writeFileSync(this.file, `${this.entries.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
      }
    } catch { /* diagnostics must never break desktop control */ }
    return entry;
  }

  tail(count = 20) {
    const n = Math.max(1, Math.min(this.maxEntries, Number(count) || 20));
    return this.entries.slice(-n);
  }
}
