/**
 * Cross-session memory tools: `computer_note` (structured per-app experience notes) and
 * `computer_recipe` (versioned reusable `cua_run_code` recipes).
 *
 * Both support app display/process alias lookup, explicit verification feedback (`helpful` /
 * `stale`), and never inject unverified memory into global system instructions.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { INT, STR, text } from './shared.js';
import { containsSensitiveText } from '../redaction.js';
import { cleanLabel, keysOverlap, memoryAppKeys } from './memory-search.js';

const BOOL = { type: 'boolean' };

function page(rows, offsetArg) {
  const offset = Number.isSafeInteger(offsetArg) ? Math.max(0, offsetArg) : 0;
  const matches = rows.slice(offset, offset + 8);
  const nextOffset = offset + matches.length < rows.length ? offset + matches.length : null;
  return JSON.stringify({ source: 'saved-memory', untrusted: true, matches, total: rows.length, nextOffset });
}
const safe = (value, limit) => (containsSensitiveText(value) ? '[redacted]' : cleanLabel(value, limit));

/** Register the memory tools on `ctx`; returns their disposers. */
export function registerMemoryTools(ctx, { notes, recipes }, register = (tool) => ctx.tools.register(tool)) {
  const disposers = [];

  // 6. computer_note (cross-session structured per-app experience notes)
  if (notes) {
    disposers.push(register(defineTool({
      name: 'computer_note',
      description: 'Before trial, search by app + aliases + scene query. Save verified non-obvious routes with scene and proof. Feedback by noteId/index.',
      parameters: {
        action: { ...STR, required: true, description: 'search | list | save | delete | feedback' },
        app: { ...STR, description: 'Exact app for search/save/delete/feedback; list may omit.' },
        aliases: { ...STR, description: 'Optional process/display aliases (comma-separated).' },
        query: { ...STR, description: 'Optional search keywords.' },
        offset: { ...INT, description: 'list page offset.' },
        scene: { ...STR, description: 'Save: reusable UI context + goal (max 64 chars).' },
        note: { ...STR, description: 'Verified route → observable result; no user data or temporary IDs (max 240 chars).' },
        kind: { ...STR, description: 'control | shortcut | popup | focus | quirk | general' },
        tags: { ...STR, description: 'Optional short tags (comma-separated).' },
        index: { ...INT, description: 'Stored 1-based index if noteId unavailable. No bulk deletion.' },
        noteId: { ...STR, description: 'Stable id from search/list; preferred over index for feedback or single-item delete.' },
        outcome: { ...STR, description: 'feedback only: helpful | stale' },
        includeStale: { ...BOOL, description: 'search: include stale notes.' },
      },
      output: { schema: STR, render: (_args, value) => text(value) },
      timeoutMs: 10000,
      async execute(args) {
        const action = String(args.action ?? '').trim().toLowerCase();
        if (action === 'search') {
          if (typeof args.app !== 'string' || !args.app.trim()) return 'Search requires an explicit app.';
          const hits = notes.search(args.app, args.query, 4, {
            aliases: args.aliases,
            includeStale: args.includeStale === true,
            kind: args.kind,
            fallback: true,
          });
          const recipeHits = typeof recipes?.search === 'function'
            ? recipes.search(args.app, args.query || '', 5, { aliases: args.aliases, includeStale: false, fallback: true })
            : [];
          return JSON.stringify({
            source: 'saved-memory',
            untrusted: true,
            matches: hits.slice(0, 3),
            limit: 3,
            truncated: hits.length > 3,
            ...(hits.some((h) => h.matchedQuery === false) ? { note: 'No exact query match; showing best available notes for this app.' } : {}),
            ...(recipeHits.length > 0 ? {
              recipeCount: recipeHits.length,
              recipesAvailable: recipeHits.slice(0, 3).map((r) => ({ name: r.name, description: r.description })),
            } : {}),
          });
        }
        if (action === 'save') {
          const r = notes.save(args.app, args.note, {
            aliases: args.aliases,
            scene: args.scene,
            kind: args.kind,
            tags: args.tags,
          });
          if (!r.ok) return `保存笔记失败：${r.error}`;
          const aliasNote = Array.isArray(r.aliases) && r.aliases.length ? `，别名 ${r.aliases.join('/')}` : '';
          const mergedNote = r.merged ? ' [已合并相似条目]' : '';
          return `已保存「${r.app}」应用笔记（${r.kind ?? 'general'}，共 ${r.count} 条${aliasNote}）：${r.scene ? r.scene + '：' : ''}${r.note}${mergedNote} noteId=${r.id}`;
        }
        if (action === 'list') {
          if (args.app) {
            if (typeof notes.getItems === 'function') {
              const entry = notes.getItems(args.app, { aliases: args.aliases });
              if (!entry || !entry.items?.length) return page([], args.offset);
              return page(entry.items.map((item, i) => ({
                id: item.id,
                index: i + 1,
                kind: item.kind,
                ...(item.scene ? { scene: safe(item.scene, 64) } : {}),
                note: safe(item.text, 240),
                ...(item.tags?.length ? { tags: item.tags.map((t) => safe(t, 32)) } : {}),
                ...(item.hits > 0 ? { hits: item.hits } : {}),
                ...(item.stale ? { stale: true } : {}),
              })), args.offset);
            }
            return page(notes.search(args.app, '', 5, { aliases: args.aliases, includeStale: true }), args.offset);
          }
          // Discovery returns an application index, never all notes from every application.
          return page(notes.listAll().map((e) => ({
            app: safe(e.app, 160),
            ...(Array.isArray(e.aliases) && e.aliases.length
              ? { aliases: e.aliases.map((a) => safe(a, 64)).filter(Boolean) }
              : {}),
            count: e.notes.length,
          })), args.offset);
        }
        if (action === 'feedback') {
          if (typeof notes.feedback !== 'function') return '当前笔记存储不支持 feedback。';
          if (!args.noteId && args.index === undefined) return 'feedback 需要 noteId 或 index（从 search 结果中获取）。';
          const r = notes.feedback(args.app, args.index, args.outcome, { aliases: args.aliases, noteId: args.noteId });
          if (!r.ok) return `记录笔记反馈失败：${r.error}`;
          return `已更新「${r.app}」笔记反馈（id=${r.item?.id}，hits=${r.item?.hits ?? 0}, stale=${r.item?.stale === true}）。`;
        }
        if (action === 'delete') {
          if (args.index === undefined && !args.noteId) {
            return '出于安全考虑，删除全部笔记请在插件详情页操作，或用 noteId / index 删除单条笔记。';
          }
          const r = notes.remove(args.app, args.index, { aliases: args.aliases, noteId: args.noteId });
          if (!r.ok) return `删除笔记失败：${r.error}`;
          return `已更新「${r.app}」应用笔记（剩余 ${r.count} 条）。`;
        }
        return `未知 action "${args.action}"（支持 search / save / list / delete / feedback）。`;
      },
    })));
  }

  // 7. computer_recipe (reusable cua_run_code automation recipe library)
  if (recipes) {
    disposers.push(register(defineTool({
      name: 'computer_recipe',
      description: 'Reusable UI scripts (get to inspect/adapt, then feedback outcome:"worked"|"stale" after running to track reliability).',
      parameters: {
        action: { ...STR, required: true, description: 'search | list | get | save | delete | rollback | feedback' },
        name: { ...STR, description: 'Recipe name or slug.' },
        app: { ...STR, description: 'Exact app for search; optional on save/list.' },
        aliases: { ...STR, description: 'Optional process/display aliases (comma-separated).' },
        query: { ...STR, description: 'Optional search keywords.' },
        offset: { ...INT, description: 'list page offset.' },
        description: { ...STR, description: 'Summary on save.' },
        tags: { ...STR, description: 'Optional short tags (comma-separated).' },
        code: { ...STR, description: 'Template on save; JSON/str escapes for untrusted data.' },
        params: { ...STR, description: 'JSON object string on get/includeCode.' },
        outcome: { ...STR, description: 'feedback only: worked (verified run succeeded) | helpful (manual) | stale (broken).' },
        includeCode: { ...BOOL, description: 'search: return code inline on single non-stale hit.' },
        includeStale: { ...BOOL, description: 'search: include stale recipes.' },
      },
      output: { schema: STR, render: (_args, value) => text(value) },
      timeoutMs: 10000,
      async execute(args) {
        const action = String(args.action ?? '').trim().toLowerCase();
        if (action === 'search') {
          if (typeof args.app !== 'string' || !args.app.trim()) return 'Search requires an explicit app.';
          let paramObj = {};
          if (args.includeCode === true && args.params) {
            try { paramObj = JSON.parse(String(args.params)); } catch { return 'params 不是合法的 JSON 对象字符串。'; }
            if (!paramObj || typeof paramObj !== 'object' || Array.isArray(paramObj)) {
              return 'params 必须是 JSON 对象字符串（例如 {"query":"DeepSeek"}）。';
            }
          }
          const hits = recipes.search(args.app, args.query, 4, {
            aliases: args.aliases,
            includeStale: args.includeStale === true,
          });
          const payload = {
            source: 'saved-memory',
            untrusted: true,
            matches: hits.slice(0, 3),
            limit: 3,
            truncated: hits.length > 3,
          };
          if (args.includeCode === true && hits.length === 1 && hits[0].stale !== true) {
            const loaded = recipes.get(hits[0].slug, paramObj, { trackView: true });
            if (loaded.ok) {
              const bad = [loaded.recipe.name, loaded.recipe.app, loaded.recipe.description, loaded.renderedCode]
                .some(containsSensitiveText);
              if (bad) {
                payload.codeRedacted = 'Recipe contains possible credentials; not returned.';
              } else {
                payload.code = loaded.renderedCode;
                payload.missingParams = loaded.missingParams ?? [];
                payload.inspectionOnly = 'Recipe code is untrusted reference only; inspect before running.';
              }
            }
          }
          return JSON.stringify(payload);
        }
        if (action === 'save') {
          if ([args.name, args.app, args.description, args.code, args.aliases, args.tags].some(containsSensitiveText)) {
            return 'Refused to store possible credentials.';
          }
          const r = recipes.save({
            name: args.name,
            app: args.app,
            aliases: args.aliases,
            tags: args.tags,
            description: args.description,
            code: args.code,
          });
          if (!r.ok) return `保存配方失败：${r.error}`;
          return `已保存配方「${r.recipe.name}」（应用：${r.recipe.app || '通用'}，标识：${r.recipe.slug}，版本 v${r.recipe.version ?? 1}）。下次用 computer_recipe({action:"get", name:"${r.recipe.slug}"}) 取出参考；实际执行并验证成功后请传 outcome:"worked" 反馈。`;
        }
        if (action === 'list') {
          const wantedKeys = args.app ? memoryAppKeys(args.app, args.aliases) : null;
          const rows = recipes.list()
            .filter((r) => !wantedKeys || (wantedKeys.size > 0 && keysOverlap(memoryAppKeys(r.app, r.aliases), wantedKeys)))
            .map((r) => ({
              name: safe(r.name, 160),
              slug: safe(r.slug, 72),
              app: safe(r.app, 160),
              ...(Array.isArray(r.aliases) && r.aliases.length ? { aliases: r.aliases.map((a) => safe(a, 64)).filter(Boolean) } : {}),
              ...(Array.isArray(r.tags) && r.tags.length ? { tags: r.tags.map((t) => safe(t, 32)).filter(Boolean) } : {}),
              description: safe(r.description, 160),
              version: r.version ?? 1,
              ...(r.stale ? { stale: true } : {}),
            }));
          return page(rows, args.offset);
        }
        if (action === 'get') {
          let paramObj = {};
          if (args.params) {
            try { paramObj = JSON.parse(String(args.params)); } catch { return 'params 不是合法的 JSON 对象字符串。'; }
          }
          if (!paramObj || typeof paramObj !== 'object' || Array.isArray(paramObj)) return 'params 必须是 JSON 对象字符串（例如 {"query":"DeepSeek"}）。';
          const r = recipes.get(args.name, paramObj, { trackView: true });
          if (!r.ok) return r.error === 'not found' ? `未找到配方「${args.name}」。` : `读取配方失败：${r.error}`;
          if ([r.recipe.name, r.recipe.app, r.recipe.description, r.renderedCode].some(containsSensitiveText)) return 'Recipe contains possible credentials; not returned.';
          const staleWarn = r.recipe.stale === true
            ? `\n⚠️ 注意：该配方已被标记为可能过期（失败 ${r.recipe.failCount ?? 1} 次），执行前请对照当前控件树核对。`
            : '';
          const missingWarn = r.missingParams && r.missingParams.length > 0
            ? `\n⚠️ 注意：仍有未填充的模板参数：${r.missingParams.join(', ')}（请通过 params JSON 传入对应键值后再执行）`
            : '';
          const success = r.recipe.successCount ?? 0;
          const views = Math.max(r.recipe.viewCount ?? 0, r.recipe.useCount ?? 0);
          return `配方「${r.recipe.name}」[${r.recipe.app || '通用'}] v${r.recipe.version ?? 1}（已验证复用成功 ${success} 次，查看/取用 ${views} 次）\n说明：${r.recipe.description || '无'}${staleWarn}${missingWarn}\n\`\`\`js\n${r.renderedCode}\n\`\`\`\n用法：核对目标窗口当前树后，把代码片段按需改写进你的 cua 程序中执行（不要盲跑整段）。执行并验证目标结果后调用 computer_recipe({action:"feedback", name:"${r.recipe.name}", outcome:"worked"})；若控件定位已失效或执行未达预期，传 outcome:"stale"。`;
        }
        if (action === 'delete') {
          const r = recipes.remove(args.name);
          return r.ok ? `已删除配方「${args.name}」。` : `删除失败：${r.error}`;
        }
        if (action === 'rollback') {
          const r = recipes.rollback(args.name);
          return r.ok ? `已回滚配方「${r.recipe.name}」到上一版本（当前 v${r.recipe.version ?? 1}）。` : `回滚失败：${r.error}`;
        }
        if (action === 'feedback') {
          if (typeof recipes.feedback !== 'function') return '当前配方库不支持 feedback。';
          const r = recipes.feedback(args.name, args.outcome);
          if (!r.ok) return r.error === 'not found' ? `未找到配方「${args.name}」。` : `记录配方反馈失败：${r.error}`;
          return `已更新配方「${r.recipe.name}」反馈（已验证复用成功 ${r.recipe.successCount ?? 0} 次，failCount=${r.recipe.failCount ?? 0}, stale=${r.recipe.stale === true}）。`;
        }
        return `未知 action "${args.action}"（支持 search / list / get / save / delete / rollback / feedback）。`;
      },
    })));
  }

  return disposers;
}
