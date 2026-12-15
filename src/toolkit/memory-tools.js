/**
 * Cross-session memory tools: `computer_note` (per-app experience notes) and `computer_recipe`
 * (versioned reusable `cua_run_code` recipes).
 *
 * They share nothing with the vision pipeline except the tool-registration convention, so they
 * live in their own module. Both are optional: a host without the `notes`/`recipes` service
 * simply does not get the tool (same behaviour as before the split).
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { INT, STR, text } from './shared.js';

/** Register the memory tools on `ctx`; returns their disposers. */
export function registerMemoryTools(ctx, { notes, recipes }) {
  const disposers = [];

  // 6. computer_note (cross-session per-app experience notes)
  if (notes) {
    disposers.push(ctx.tools.register(defineTool({
      name: 'computer_note',
      description: 'Save, read, or delete cross-session desktop app operation notes (shortcuts, UI quirks, reliable selectors). Saved notes are persisted per app and automatically surfaced in future sessions.',
      parameters: {
        action: { ...STR, required: true, description: '"save" | "list" | "delete"' },
        app: { ...STR, description: 'App name or process name (e.g. "WeChat", "Excel", "Chrome"). Optional for action="list" to list all apps.' },
        note: { ...STR, description: 'Concise tip to save (required for action="save", max 240 chars)' },
        index: { ...INT, description: '1-based note index to delete (optional for action="delete"; omit to clear all notes for the app)' },
      },
      output: { schema: STR, render: (_args, value) => text(value) },
      timeoutMs: 10000,
      async execute(args) {
        const action = String(args.action ?? '').trim().toLowerCase();
        if (action === 'save') {
          const r = notes.save(args.app, args.note);
          if (!r.ok) return `保存笔记失败：${r.error}`;
          return `已保存「${r.app}」应用笔记（共 ${r.count} 条）：${r.note}`;
        }
        if (action === 'list') {
          if (args.app) {
            const list = notes.get(args.app);
            if (list.length === 0) return `「${args.app}」暂无已保存笔记。`;
            return `「${args.app}」应用笔记：\n${list.map((n, i) => `${i + 1}. ${n}`).join('\n')}`;
          }
          const all = notes.listAll();
          if (all.length === 0) return '当前没有任何已保存的应用笔记。';
          return all.map((entry) => `【${entry.app}】\n${entry.notes.map((n, i) => `  ${i + 1}. ${n}`).join('\n')}`).join('\n\n');
        }
        if (action === 'delete') {
          const r = notes.remove(args.app, args.index);
          if (!r.ok) return `删除笔记失败：${r.error}`;
          return `已更新「${r.app}」应用笔记（剩余 ${r.count} 条）。`;
        }
        return `未知 action "${args.action}"（支持 save / list / delete）。`;
      },
    })));
  }

  // 7. computer_recipe (reusable cua_run_code automation recipe library)
  if (recipes) {
    disposers.push(ctx.tools.register(defineTool({
      name: 'computer_recipe',
      description: 'Save, list, retrieve, rollback, or delete reusable cua_run_code automation recipes across sessions. Supports optional template placeholders substituted when retrieving via action="get": raw {{param}} for trusted code positions plus safer {{param|json}} and {{param|str}} modes when the value belongs inside a JavaScript string literal. Keeps up to five prior versions for rollback.',
      parameters: {
        action: { ...STR, required: true, description: '"save" | "list" | "get" | "delete" | "rollback"' },
        name: { ...STR, description: 'Recipe name (required for save / get / delete / rollback)' },
        app: { ...STR, description: 'Target app name (for save or optional filter on list)' },
        description: { ...STR, description: 'Short summary of what this recipe achieves (for save)' },
        code: { ...STR, description: 'Proven cua_run_code JavaScript snippet (required for save; may use {{param}}, {{param|json}} or {{param|str}} placeholders)' },
        params: { ...STR, description: 'Optional JSON object string of placeholder values for action="get", e.g. {"query":"DeepSeek"}' },
      },
      output: { schema: STR, render: (_args, value) => text(value) },
      timeoutMs: 10000,
      async execute(args) {
        const action = String(args.action ?? '').trim().toLowerCase();
        if (action === 'save') {
          const r = recipes.save({ name: args.name, app: args.app, description: args.description, code: args.code });
          if (!r.ok) return `保存配方失败：${r.error}`;
          return `已保存配方「${r.recipe.name}」（应用：${r.recipe.app || '通用'}，标识：${r.recipe.slug}，版本 v${r.recipe.version ?? 1}）。下次可直接 computer_recipe(action:"get", name:"${r.recipe.name}") 取出并用 cua_run_code 执行。`;
        }
        if (action === 'list') {
          const list = recipes.list({ app: args.app });
          if (list.length === 0) return args.app ? `应用「${args.app}」暂无已保存配方。` : '当前暂无已保存的自动化配方。';
          return `已保存配方（${list.length} 个）：\n` + list.map((r, i) => `${i + 1}. ${r.name} [${r.app || '通用'}] v${r.version ?? 1} — ${r.description || '无简介'}`).join('\n');
        }
        if (action === 'get') {
          let paramObj = {};
          if (args.params) {
            try { paramObj = JSON.parse(String(args.params)); } catch { return 'params 不是合法的 JSON 对象字符串。'; }
          }
          if (!paramObj || typeof paramObj !== 'object' || Array.isArray(paramObj)) return 'params 必须是 JSON 对象字符串（例如 {"query":"DeepSeek"}）。';
          const r = recipes.get(args.name, paramObj, { trackUsage: true });
          if (!r.ok) return r.error === 'not found' ? `未找到配方「${args.name}」。` : `读取配方失败：${r.error}`;
          const missingWarn = r.missingParams && r.missingParams.length > 0
            ? `\n⚠️ 注意：仍有未填充的模板参数：${r.missingParams.join(', ')}（请通过 params JSON 传入对应键值后再执行）`
            : '';
          return `配方「${r.recipe.name}」[${r.recipe.app || '通用'}] v${r.recipe.version ?? 1}（已复用 ${r.recipe.useCount ?? 1} 次）\n说明：${r.recipe.description || '无'}${missingWarn}\n\`\`\`js\n${r.renderedCode}\n\`\`\`\n请审阅后直接传入 cua_run_code 执行。`;
        }
        if (action === 'delete') {
          const r = recipes.remove(args.name);
          return r.ok ? `已删除配方「${args.name}」。` : `删除失败：${r.error}`;
        }
        if (action === 'rollback') {
          const r = recipes.rollback(args.name);
          return r.ok ? `已回滚配方「${r.recipe.name}」到上一版本（当前 v${r.recipe.version ?? 1}）。` : `回滚失败：${r.error}`;
        }
        return `未知 action "${args.action}"（支持 save / list / get / delete / rollback）。`;
      },
    })));
  }

  return disposers;
}
