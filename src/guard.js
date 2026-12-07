/**
 * The single place that decides whether a desktop action may reach the machine.
 * The worker holds no policy at all, and batched steps are checked here before
 * `commit_batch`, so one guard covers interactive calls and replayed recipes.
 */

const RISKY_ACTIONS = new Set(['invoke', 'toggle', 'select']);

const SHUTDOWN = /(?:\b(?:shut\s*down|shutdown|power\s*off|restart|reboot|sign\s*out|log\s*off|logoff|log\s*out|hibernate)\b|关机|注销|重启|休眠|退出登录)/i;
// A window's close affordance is called 关闭 / Close / ✕ in real UIA trees, not "关闭程序", so this
// family has to match the bare affordance itself: without it an `invoke` on the title-bar X closes
// the whole application while every other rule is satisfied.
// Deliberately NOT matched: 取消/cancel (dismisses a dialog without ending the app) and any name
// carrying 对话框/提示 (closing a message box is normal work).
const EXIT = /(?:^(?:exit|quit|close\s*(?:app|application|program))\b|^(?:close|关闭|✕|✖|×)$|退出(?:程序|应用)|关闭(?:程序|应用|窗口))/i;
const DELETE = /(?:\b(?:delete|remove|discard|erase|empty\s+recycle\s+bin|shred)\b|删除|彻底删除|清空回收站|丢弃)/i;

// The interpreter family. Refusing the six shutdown tools by name is worth nothing if `launch` will
// happily start cmd.exe, because one typed line there runs anything the name table below refuses —
// including the shutdown the person just denied. These are the shells and script hosts Windows
// ships, plus the process/task managers that can end an application without going through EXIT.
const DENY_EXECUTABLES = /^(?:shutdown|logoff|taskkill|psshutdown|restart|poweroff)\.exe$/i;
const DENY_SHELLS = new Set([
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe',
  'rundll32.exe', 'regsvr32.exe', 'reg.exe', 'wsl.exe', 'bash.exe', 'wt.exe', 'conhost.exe',
  'taskmgr.exe', 'msconfig.exe', 'mmc.exe',
]);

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
  shell: {
    refusal: '启动命令行或脚本宿主',
    advice: '这类程序能把上面每一条拒收改写成一行命令，所以整族不开放；需要命令行的步骤请让用户自己开终端执行，应用请用它的正常入口启动。',
  },
};

function text(descriptor) {
  return [descriptor?.name, descriptor?.automationId, descriptor?.className, descriptor?.label, descriptor?.title]
    .filter((v) => typeof v === 'string' && v !== '')
    .join(' ');
}

function categoryOf(descriptor) {
  const hay = `${text(descriptor)} ${descriptor?.command ?? ''}`.trim();
  if (hay === '') return null;
  if (SHUTDOWN.test(hay)) return 'shutdown';
  if (EXIT.test(hay)) return 'exit';
  if (DELETE.test(hay)) return 'delete';
  return null;
}

function denied(category) {
  return { verdict: 'deny', category, refusal: CATEGORIES[category].refusal, advice: CATEGORIES[category].advice };
}

/**
 * A category is always a hard refusal: the policy has no interactive verdict left.
 * @param {string} category - key of CATEGORIES
 */
function verdictFor(category) {
  return denied(category);
}

const KEY_MOD_ALIAS = {
  lwin: 'win', rwin: 'win', winleft: 'win', winright: 'win', meta: 'win', super: 'win', cmd: 'win',
  lalt: 'alt', ralt: 'alt', altright: 'alt', option: 'alt',
  lctrl: 'ctrl', rctrl: 'ctrl', control: 'ctrl',
  lshift: 'shift', rshift: 'shift',
  del: 'delete',
};

/**
 * Same policy vocabulary as classify(), for keyboard combos.
 * Normalises worker modifier aliases (lwin/meta/super/lalt/option/control/del) and checks the
 * token set independent of ordering so chords like "lwin+l", "option+f4", "alt+shift+f4" or
 * "ctrl+alt+del" cannot slip past literal substring patterns.
 * @param {string} combo - key combo, e.g. "ctrl+shift+s"
 */
export function classifyKeys(combo) {
  const hay = String(combo ?? '').trim().toLowerCase();
  if (hay === '') return { verdict: 'allow' };
  const tokens = new Set(
    hay.split('+').map((t) => t.trim()).filter(Boolean).map((t) => KEY_MOD_ALIAS[t] ?? t),
  );
  if (tokens.has('win') && tokens.has('l')) return denied('shutdown');                         // win+l locks the session
  if (tokens.has('ctrl') && tokens.has('alt') && tokens.has('delete')) return denied('shutdown'); // ctrl+alt+del security screen
  if (tokens.has('alt') && tokens.has('f4')) return denied('exit');                            // alt+f4 closes the focused app
  const category = categoryOf({ name: hay, command: hay });
  if (category === null) return { verdict: 'allow' };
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
  const category = categoryOf(request.descriptor);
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
 * @returns {{verdict: 'deny', category: string, refusal: string, advice: string, index: number} | null}
 */
export function classifyBatch(steps, descriptors) {
  const list = Array.isArray(steps) ? steps : [];
  const loop = classifyLoop(list);
  if (loop !== null) return loop;
  for (let i = 0; i < list.length; i++) {
    const outcome = classify({ action: list[i]?.action, descriptor: descriptors?.[i] });
    if (outcome.verdict === 'deny') return { ...outcome, index: i };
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
  // Strip surrounding quotes/spaces and normalise executable extensions: Resolve-LaunchTarget
  // automatically appends `.exe` and also matches Start Menu `.lnk` shortcuts, so bare names like
  // "cmd", "powershell", "shutdown" or "cmd.com" resolve to the same blocked programs.
  const cleaned = String(app ?? '').trim().replace(/^["']+|["']+$/g, '').trim();
  const leaf = (cleaned.split(/[\\/]/).pop() ?? '').trim().toLowerCase();
  if (leaf === '') return { verdict: 'allow' };
  const stem = leaf.replace(/\.(?:exe|com|bat|cmd|lnk|msc)$/i, '');
  const asExe = `${stem}.exe`;
  if (DENY_EXECUTABLES.test(leaf) || DENY_EXECUTABLES.test(asExe)) {
    return denied('shutdown');
  }
  if (DENY_SHELLS.has(leaf) || DENY_SHELLS.has(asExe)) {
    return denied('shell');
  }
  return { verdict: 'allow' };
}

export const POLICY = {
  mode: 'dev',
  // Every key that can appear in a verdict, and nothing else: this list is read by the panel and by
  // the model-facing note, so a name here that no CATEGORIES entry defines is a claim about a rule
  // that does not exist.
  deniedCategories: ['shutdown', 'exit', 'delete', 'loop', 'shell'],
  // Every refusal is final: nothing here can be turned into a button, and there is no interactive
  // verdict at all. A prompt drawn on the capsule would be a permission channel this plugin does
  // not own, so the policy only ever answers allow or refuse.
  approvable: false,
  // The note names the CURRENT mode, so it is written from the activation env — the same switch
  // the store sets and the worker choke point enforces. A static string would go stale the moment
  // read-only mode is on. Read-only layers on top: the hard-refuse categories and the
  // non-approvable rule are unchanged, delivery is additionally refused wholesale.
  note: process.env.DSH_NATIVE_UIA_READ_ONLY === '1'
    ? '只读观察模式（DSH_NATIVE_UIA_READ_ONLY=1）：快照/find_text/parse/ocr 等观察照常，投递类动作在咽喉点一律拒绝（read_only_mode）。下列硬拒分类照旧，仍不可批准。'
    : '硬拒不可批准：用户选择拦住的这几类，对任何调用方都拦住，配方回放也一样。策略只有放行与硬拒两种结论，没有需要人工按键的中间态。',
};

export { RISKY_ACTIONS };
