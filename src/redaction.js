/**
 * Small, dependency-free redaction helpers shared by notes, recipes and the persistent audit
 * trail. This is not a DLP product: it catches the common credential shapes that a model might
 * accidentally copy from a screen or terminal, and keeps known-sensitive object keys out of logs.
 */

export const SENSITIVE_KEY_RE = /(?:pass(?:word|wd|code)?|pwd|secret|token|api[_-]?key|authorization|cookie|otp|验证码|密码|口令)/i;

const SECRET_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const SECRET_ASSIGNMENT_RE = /((?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|otp|验证码|密码|口令)\s*(?:[:=：]|是|为)\s*["']?)([^\s,;，；]{4,})/gi;

export function containsSensitiveText(text) {
  const value = String(text ?? '');
  SECRET_TOKEN_RE.lastIndex = 0;
  if (SECRET_TOKEN_RE.test(value)) return true;
  SECRET_ASSIGNMENT_RE.lastIndex = 0;
  return SECRET_ASSIGNMENT_RE.test(value);
}

export function redactSensitiveText(text) {
  return String(text ?? '')
    .replace(SECRET_TOKEN_RE, '[REDACTED]')
    .replace(SECRET_ASSIGNMENT_RE, '$1[REDACTED]');
}

export function sanitizeForAudit(value, depth = 0, key = '') {
  if (key !== '' && SENSITIVE_KEY_RE.test(key)) return '[REDACTED]';
  if (depth > 4) return '[TRUNCATED]';
  if (typeof value === 'string') return redactSensitiveText(value).slice(0, 240);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 16).map((item) => sanitizeForAudit(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 32)) out[k] = sanitizeForAudit(v, depth + 1, k);
    return out;
  }
  return String(value).slice(0, 120);
}
