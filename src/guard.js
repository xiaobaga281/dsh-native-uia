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

// "Legitimate but worth one question": sending, paying, publishing, overwriting. These are not
// refusals — the user may well want them — but they leave the machine (mail, chat, money, public
// posts) or destroy the previous state, so the policy holds them for a human answer instead of
// waving them through. Kept as a name table like the hard-refuse families, extensible from settings
// via configureConfirm(). Deliberately excluded: 取消/cancel, 关闭/close (hard-refused already
// where it ends an app) and a bare 确定/OK — every dialog in Windows has one, so confirming it by
// name would turn the gate into a tax on ordinary work.
const CONFIRM = /(?:\b(?:send|pay|purchase|buy|place\s+order|transfer|publish|upload|install|uninstall|overwrite|replace|reset|format\s+disk)\b|发送|支付|付款|购买|下单|转账|发布|上传|安装|卸载|覆盖保存|覆盖|替换|重置|格式化|提交订单|确认支付)/i;
let extraConfirm = null;

/**
 * Add names that should be held for confirmation, from the profile settings. Invalid entries are
 * ignored rather than thrown: a bad config line must not take the whole plugin down at load.
 * @param {string[]|null|undefined} names - literal words; matched case-insensitively as whole text
 */
export function configureConfirm(names) {
  const list = Array.isArray(names) ? names.filter((n) => typeof n === 'string' && n.trim() !== '') : [];
  extraConfirm = list.length === 0 ? null : new RegExp(`(?:${list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'i');
}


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
  loop: {
    refusal: '同批内连续重复同一滚动动作且没有任何结果校验（疑似无效滚动循环）',
    advice: '先重新 snapshot/find_text 观察列表是否真的滚动了；或给滚动步加 verify:{type:"scroll_percent_changed"}，滚动无效果时批次会停下来。',
  },
  confirm: {
    refusal: '把内容发出去或覆盖现有状态的动作',
    advice: '需要人在键盘前按 ctrl+alt+y 允许（或 ctrl+alt+n / Esc 拒绝，8 秒无响应按拒绝处理）；被拒绝时改走不需要确认的路子，或者把决定交回给用户。',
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
  if (CONFIRM.test(hay) || (extraConfirm !== null && extraConfirm.test(hay))) return 'confirm';
  return null;
}

function denied(category) {
  return { verdict: 'deny', category, refusal: CATEGORIES[category].refusal, advice: CATEGORIES[category].advice };
}

/**
 * A category turns into either a hard refusal or a question. `confirm` is the one category the
 * caller may resolve by asking the person at the keyboard; everything else stays a refusal.
 * @param {string} category - key of CATEGORIES
 */
function verdictFor(category) {
  if (category === 'confirm') {
    return { verdict: 'confirm', category, refusal: CATEGORIES.confirm.refusal, advice: CATEGORIES.confirm.advice };
  }
  return denied(category);
}

// A raw hotkey has no element descriptor to feed the name table, so the two combos that end an
// app or lock the session are matched on the combo text itself. Everything else falls through to
// the same categoryOf hay pipeline (SHUTDOWN/EXIT/DELETE never match an ordinary combo like
// ctrl+c, so it stays allowed). The refusal wording stays in CATEGORIES instead of being
// hand-written inside the tool: guard.js is the only policy decision point.
const KEY_LOCK = /(?:^|\+)win\+l(?:\+|$)/;
const KEY_EXIT = /(?:^|\+)alt\+f4(?:\+|$)/;

/**
 * Same policy vocabulary as classify(), for keyboard combos.
 * @param {string} combo - lowercased key combo, e.g. "ctrl+shift+s"
 */
export function classifyKeys(combo) {
  const hay = String(combo ?? '').trim().toLowerCase();
  if (hay === '') return { verdict: 'allow' };
  if (KEY_LOCK.test(hay)) return denied('shutdown');   // win+l locks the session
  if (KEY_EXIT.test(hay)) return denied('exit');       // alt+f4 closes the focused app
  const category = categoryOf({ name: hay, command: hay }, 'invoke');
  if (category === null) return { verdict: 'allow' };
  // A combo has no element to name a send/pay button, so the confirm family never applies here;
  // the hard-refuse families do, because win+l / alt+f4 genuinely do what their names say.
  if (category === 'confirm') return { verdict: 'allow' };
  return denied(category);
}

/**
 * @param {{action: string, descriptor?: object}} request - descriptor is the UIA
 *   element the worker resolved for this step, never model-authored prose.
 * @returns {{verdict: 'allow'} | {verdict: 'deny', category: string, refusal: string, advice: string}}
 */
export function classify(request) {
  // Steps authored in free JSON can carry any case ("Invoke"); RISKY_ACTIONS is lowercase, so the
  // one policy gate must normalise before matching or a case variant sails past the text refusal.
  const action = String(request.action ?? '').toLowerCase();
  if (!RISKY_ACTIONS.has(action)) return { verdict: 'allow' };
  const category = categoryOf(request.descriptor, action);
  if (category === null) return { verdict: 'allow' };
  return verdictFor(category);
}

// AndroidWorld 的「动作缓存不记结果导致无限滚动」在御屏的对应形态：同一滚动步（键 =
// action + 目标 + value）在批内"连续"重复 ≥3 次且这一段里没有任何 verify。刻意收窄到滚动族：
// 连点/重试同一条 invoke 是正常工作（确认对话框、双击），不拦；要求"连续"是因为
// 滚动-点击-滚动-点击是轮询式操作，不是卡死的滚动；重复段里出现任一 verify 就整段放行，
// 因为 verify 未命中会硬停批次（verify_failed → break），循环已被结果校验兜住。
const SCROLL_ACTIONS = new Set(['scroll_up', 'scroll_down', 'pointer_scroll']);
const LOOP_REPEATS = 3;

function loopKey(step) {
  return `${String(step?.action ?? '').toLowerCase()}|${JSON.stringify(step?.ref ?? step?.by ?? null)}|${String(step?.value ?? '')}`;
}

/**
 * 防循环护栏：批内同一滚动步连续重复 ≥3 次且重复段内没有任何 verify 时，在第 3 次出现处拒绝。
 * @param {Array<{action?: string, ref?: string, by?: object, value?: unknown, verify?: object}>} steps
 * @returns {{verdict: 'deny', category: 'loop', refusal: string, advice: string, index: number} | null}
 */
function classifyLoop(steps) {
  const list = Array.isArray(steps) ? steps : [];
  let prevKey = null;
  let run = 0;
  let runHasVerify = false;
  for (let i = 0; i < list.length; i++) {
    const step = list[i] ?? {};
    if (!SCROLL_ACTIONS.has(String(step.action ?? '').toLowerCase())) {
      prevKey = null;
      run = 0;
      runHasVerify = false;
      continue;
    }
    const key = loopKey(step);
    if (key === prevKey) {
      run += 1;
      if (step?.verify != null) runHasVerify = true;
    } else {
      prevKey = key;
      run = 1;
      runHasVerify = step?.verify != null;
    }
    if (run >= LOOP_REPEATS && !runHasVerify) return { ...denied('loop'), index: i };
  }
  return null;
}

/**
 * Batch pre-check shared by computer_run and computer_replay: the one "check every step,
 * stop at the first deny" loop. The loop guard runs first (it is a shape check on the steps
 * themselves, before any descriptor exists), then per-step policy. Callers keep their own
 * refusal wording and store.step bookkeeping; this returns the first deny tagged with its
 * index, or null when every step is allowed. Action normalisation happens inside classify(),
 * so raw step values go in as-is.
 * @param {Array<{action?: string}>} steps
 * @param {Array<object|undefined>} descriptors - UIA descriptors resolved by prepare_batch, aligned with steps
 * @param {{allowConfirm?: boolean}} [options] - `allowConfirm` marks a confirm-worthy step the caller
 *   has ALREADY put to the person (single-step paths); it then counts as allowed instead of a denial
 * @returns {{verdict: 'deny', category: string, refusal: string, advice: string, index: number} | null}
 */
export function classifyBatch(steps, descriptors, options = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const loop = classifyLoop(list);
  if (loop !== null) return loop;
  for (let i = 0; i < list.length; i++) {
    const outcome = classify({ action: list[i]?.action, descriptor: descriptors?.[i] });
    if (outcome.verdict === 'deny') return { ...outcome, index: i };
    if (outcome.verdict === 'confirm') {
      if (options.allowConfirm === true) continue;
      return {
        verdict: 'deny',
        category: 'confirm',
        needsConfirmation: true,
        refusal: `第 ${i + 1} 步是「${outcome.refusal}」`,
        advice: '批处理里不能停下来等人按键：把这一步单独调 computer_act（会弹确认），或者换成不需要确认的路子再拼批。',
        index: i,
      };
    }
  }
  return null;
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
  // A refusal is never offered as a button. The confirm family is NOT an approvable refusal: the
  // action was never refused, it was held for a person, and that question is a different mechanism
  // (`confirmable`). Keeping these two words apart is what stops "hit allow" from ever meaning
  // "do the thing the policy banned".
  approvable: false,
  confirmable: true,
  // The note names the CURRENT mode, so it is written from the activation env — the same switch
  // the store sets and the worker choke point enforces. A static string would go stale the moment
  // read-only mode is on. Read-only layers on top: the hard-refuse categories and the
  // non-approvable rule are unchanged, delivery is additionally refused wholesale.
  note: process.env.DSH_NATIVE_UIA_READ_ONLY === '1'
    ? '只读观察模式（DSH_NATIVE_UIA_READ_ONLY=1）：快照/find_text/parse/ocr 等观察照常，投递类动作在咽喉点一律拒绝（read_only_mode）。下列硬拒分类照旧，仍不可批准。'
    : '硬拒不可批准：用户选择拦住的这几类，对任何调用方都拦住，配方回放也一样。发送/支付/覆盖这一类不硬拒，改为在指示层问一句：ctrl+alt+y 允许，ctrl+alt+n 或 Esc 拒绝，超时按拒绝。',
};

export { RISKY_ACTIONS };
