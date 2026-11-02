/**
 * The single place that decides whether a desktop action may reach the machine.
 * The worker holds no policy at all, and batched steps are checked here before
 * `commit_batch`, so one guard covers interactive calls and replayed recipes.
 */

const RISKY_ACTIONS = new Set(['invoke', 'toggle', 'select', 'close_window']);

const SHUTDOWN = /(?:\b(?:shut\s*down|shutdown|power\s*off|restart|reboot|sign\s*out|log\s*off|logoff|log\s*out|hibernate)\b|关机|注销|重启|休眠|退出登录)/i;
// A window's close affordance is called 关闭 / Close / ✕ in real UIA trees, not "关闭程序". Without
// this family an `invoke` on it sailed through the old pattern and closed whole applications - the
// name table looked like a boundary while the most obvious bypass sat inside it (2026-10-17).
// Deliberately NOT matched: 取消/cancel (dismisses a dialog without ending the app) and any name
// carrying 对话框/提示 (closing a message box is normal work).
const EXIT = /(?:^(?:exit|quit|close\s*(?:app|application|program))\b|^(?:close|关闭|✕|✖|×)$|退出(?:程序|应用)|关闭(?:程序|应用|窗口))/i;
const DELETE = /(?:\b(?:delete|remove|discard|erase|empty\s+recycle\s+bin|shred)\b|删除|彻底删除|清空回收站|丢弃)/i;

const DENY_EXECUTABLES = /^(?:shutdown|logoff|taskkill|psshutdown|restart|poweroff)\.exe$/i;

const CATEGORIES = {
  shutdown: {
    refusal: '系统关机或注销会话',
    advice: '请让用户自己执行关机、重启或注销。',
  },
  exit: {
    refusal: '退出应用程序',
    advice: '不要关闭整个程序；只处理你用完的那个对话框或窗口，或者让用户自己退出。',
  },
  delete: {
    refusal: '破坏性删除',
    advice: '改走可撤销的路子（选中后按退格、重命名或移动），或者请用户自己确认删除。',
  },
};

function text(descriptor) {
  return [descriptor?.name, descriptor?.automationId, descriptor?.className, descriptor?.label, descriptor?.title]
    .filter((v) => typeof v === 'string' && v !== '')
    .join(' ');
}

function categoryOf(descriptor, action) {
  const hay = `${text(descriptor)} ${descriptor?.command ?? ''}`.trim();
  if (hay === '') return null;
  if (SHUTDOWN.test(hay)) return 'shutdown';
  if (action === 'close_window') return null;
  if (EXIT.test(hay)) return 'exit';
  if (DELETE.test(hay)) return 'delete';
  return null;
}

/**
 * @param {{action: string, descriptor?: object}} request - descriptor is the UIA
 *   element the worker resolved for this step, never model-authored prose.
 * @returns {{verdict: 'allow'} | {verdict: 'deny', category: string, refusal: string, advice: string}}
 */
export function classify(request) {
  const action = String(request.action ?? '');
  if (!RISKY_ACTIONS.has(action)) return { verdict: 'allow' };
  const category = categoryOf(request.descriptor, action);
  if (category === null) return { verdict: 'allow' };
  const meta = CATEGORIES[category];
  return { verdict: 'deny', category, refusal: meta.refusal, advice: meta.advice };
}

/** Closing an application window is the same category as quitting it. */
export function classifyClose(descriptor) {
  const category = descriptor?.ownedByPlugin === true ? null : 'exit';
  if (category === null) return { verdict: 'allow' };
  return { verdict: 'deny', category, refusal: CATEGORIES[category].refusal, advice: CATEGORIES[category].advice };
}

export function classifyLaunch(app) {
  const leaf = String(app ?? '').trim().split(/[\\/]/).pop() ?? '';
  if (DENY_EXECUTABLES.test(leaf)) {
    return { verdict: 'deny', category: 'shutdown', refusal: CATEGORIES.shutdown.refusal, advice: CATEGORIES.shutdown.advice };
  }
  return { verdict: 'allow' };
}

export const POLICY = {
  mode: 'dev',
  deniedCategories: ['shutdown', 'logoff', 'restart', 'exit', 'delete'],
  approvable: false,
  note: '硬拒不可批准：用户选择拦住的这几类，对任何调用方都拦住，配方回放也一样。',
};

/** Steps that a refusal must stop before any input reaches the desktop. */
export function screenBatch(steps, describe) {
  const verdicts = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const kind = String(step.action ?? '');
    if (kind === 'close_window') {
      const d = describe(i);
      const outcome = classifyClose({ ...d, ownedByPlugin: step.windowOwnedByPlugin === true });
      verdicts.push({ index: i, outcome });
      if (outcome.verdict === 'deny') continue;
      continue;
    }
    const outcome = classify({ action: kind, descriptor: describe(i) });
    verdicts.push({ index: i, outcome });
  }
  return verdicts;
}

export { RISKY_ACTIONS };
