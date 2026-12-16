import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { containsSensitiveText } from './redaction.js';
import { slugOf as slugify, NOTE_SLUG_MAX_LEN } from './slug.js';

const MAX_NOTES_PER_APP = 12;
const MAX_NOTE_LEN = 240;

/** Notes keep their historical 64-char clamp and drop a trailing `.exe` before sanitizing. */
const slugOf = (app) => slugify(app, { stripExe: true, maxLength: NOTE_SLUG_MAX_LEN });

function sanitizeNote(text) {
  return String(text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_LEN);
}

/**
 * Lightweight cross-session per-app experience notes store (`~/.dsh/native-uia/notes/<app>.json`).
 * Preserves one of original 御屏's most valuable advantages over stock CUA: remembered app quirks
 * and shortcuts are automatically surfaced in future sessions.
 */
export class AppNotes {
  constructor(dataDir) {
    this.dir = join(dataDir, 'notes');
    try { mkdirSync(this.dir, { recursive: true }); } catch { /* 并发创建已存在；后续写入会暴露真实错误 */ }
  }

  #file(slug) {
    return join(this.dir, `${slug}.json`);
  }

  #read(slug) {
    const f = this.#file(slug);
    if (!existsSync(f)) return null;
    try {
      const parsed = JSON.parse(readFileSync(f, 'utf8'));
      if (parsed && Array.isArray(parsed.notes)) return parsed;
    } catch { /* 损坏或被并发截断的文件按“无笔记”处理，下一次 save 会整体重写 */ }
    return null;
  }

  save(app, rawNote) {
    const slug = slugOf(app);
    if (!slug) return { ok: false, error: 'app 名称不能为空' };
    const note = sanitizeNote(rawNote);
    if (!note) return { ok: false, error: 'note 内容不能为空' };
    if (containsSensitiveText(note)) {
      return { ok: false, error: '笔记中检测到疑似密码、令牌或验证码，已拒绝保存；请删除敏感内容后重试。' };
    }
    const prev = this.#read(slug) ?? { app: String(app).trim(), slug, notes: [], updatedAt: 0 };
    const dedup = prev.notes.filter((n) => n.toLowerCase() !== note.toLowerCase());
    dedup.push(note);
    while (dedup.length > MAX_NOTES_PER_APP) dedup.shift();
    const next = { app: String(app).trim() || prev.app, slug, notes: dedup, updatedAt: Date.now() };
    writeFileSync(this.#file(slug), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return { ok: true, app: next.app, slug, note, count: dedup.length };
  }

  get(app) {
    const slug = slugOf(app);
    if (!slug) return [];
    return this.#read(slug)?.notes ?? [];
  }

  remove(app, oneBasedIndex) {
    const slug = slugOf(app);
    if (!slug) return { ok: false, error: 'app 名称不能为空' };
    const prev = this.#read(slug);
    if (!prev) return { ok: true, app: String(app).trim(), count: 0 };
    if (oneBasedIndex === undefined || oneBasedIndex === null) {
      try { unlinkSync(this.#file(slug)); } catch { /* 已被并发删除；删除目标已不存在即视为成功 */ }
      return { ok: true, app: prev.app, count: 0 };
    }
    const idx = Number(oneBasedIndex) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= prev.notes.length) {
      return { ok: false, error: `索引 ${oneBasedIndex} 超出范围（1..${prev.notes.length}）` };
    }
    prev.notes.splice(idx, 1);
    if (prev.notes.length === 0) {
      try { unlinkSync(this.#file(slug)); } catch { /* 已被并发删除；删除目标已不存在即视为成功 */ }
      return { ok: true, app: prev.app, count: 0 };
    }
    prev.updatedAt = Date.now();
    writeFileSync(this.#file(slug), `${JSON.stringify(prev, null, 2)}\n`, 'utf8');
    return { ok: true, app: prev.app, count: prev.notes.length };
  }

  listAll() {
    if (!existsSync(this.dir)) return [];
    const out = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      const slug = name.slice(0, -5);
      const entry = this.#read(slug);
      if (entry && entry.notes.length > 0) out.push(entry);
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return out;
  }

  promptSummary(maxApps = 6, { activeApp = '' } = {}) {
    const all = this.listAll();
    if (all.length === 0) return '';
    const active = String(activeApp ?? '').trim().toLowerCase().replace(/\.exe$/i, '');
    if (active) {
      all.sort((a, b) => {
        const aApp = String(a.app ?? '').toLowerCase();
        const aSlug = String(a.slug ?? '').toLowerCase();
        const bApp = String(b.app ?? '').toLowerCase();
        const bSlug = String(b.slug ?? '').toLowerCase();
        const aHit = aApp.includes(active) || active.includes(aApp) || aSlug.includes(active) || active.includes(aSlug) ? 1 : 0;
        const bHit = bApp.includes(active) || active.includes(bApp) || bSlug.includes(active) || active.includes(bSlug) ? 1 : 0;
        if (aHit !== bHit) return bHit - aHit;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      });
    }
    return all.slice(0, maxApps).map((e) => `- ${e.app}: ${e.notes.slice(-4).join(' ; ')}`).join('\n');
  }
}
