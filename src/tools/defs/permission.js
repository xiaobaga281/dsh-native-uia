import { defineTool } from '@deepseek-ai/dsh-tools';
import { STR, text } from '../runtime.js';

/**
 * The spoken fallback for hosts that cannot render a permission card.
 *
 * This is deliberately not a second, easier approval path: the model may call it only after the
 * person explicitly says the sentence, and `authorizeManual` refuses it while a card is available
 * or was already rejected. A card that timed out while still answerable can be overridden by the
 * exact sentence, and a late card answer after `ask()` already ended does not auto-revoke it. The
 * phrase is checked inside the plugin, not trusted from the tool description.
 */
export function registerPermission(d) {
  const { register, authorizeManual } = d;

  d.disposers.push(register(defineTool({
    name: 'computer_authorize',
    description: 'Enable desktop control for this control run after the USER explicitly authorizes it in their own message. Use this ONLY when the host cannot display the permission card, or when the card timed out and the user says they cannot see it. Never call it on your own, never infer permission from a task request, and never invent the user sentence. Ask the user to say “我允许”; call this tool with exactly that sentence only after they say it.',
    parameters: {
      phrase: { ...STR, required: true, description: 'The user’s explicit authorization sentence, verbatim: 我允许' },
    },
    output: { schema: STR, render: (_args, value) => text(value) },
    timeoutMs: 10000,
    async execute(args, exec) {
      if (typeof authorizeManual !== 'function') return '口头授权通道未挂载：当前插件实例没有授权回调。';
      return authorizeManual(args?.phrase, exec?.agent, exec);
    },
  })));
}
