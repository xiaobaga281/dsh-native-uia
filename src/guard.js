/**
 * High-risk action guard for the embedded official CUA kernel.
 *
 * Instead of permanently hard-blocking actions a user might explicitly ask for (e.g. closing an
 * app, deleting a file, or opening a terminal), risky operations return `verdict: 'confirm'` so
 * the host asks the user once via `ctx.get('userQuestions')` before dispatching.
 */

const SHUTDOWN_EXES = /^(?:shutdown|logoff|taskkill|psshutdown|restart|poweroff)\.exe$/i;
const SHELL_EXES = new Set([
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe',
  'rundll32.exe', 'regsvr32.exe', 'reg.exe', 'wsl.exe', 'bash.exe', 'wt.exe', 'conhost.exe',
  'taskmgr.exe', 'msconfig.exe', 'mmc.exe',
]);

const DESTRUCTIVE_TEXT = /\b(?:shutdown\s+\/[sr]|format\s+[a-z]:|del\s+\/[fsq]|rd\s+\/s|rmdir\s+\/s|rm\s+-rf|remove-item\s+.*-recurse|clear-recyclebin)\b/i;

const KEY_MOD_ALIAS = {
  lwin: 'win', rwin: 'win', winleft: 'win', winright: 'win', meta: 'win', super: 'win', cmd: 'win',
  lalt: 'alt', ralt: 'alt', altright: 'alt', option: 'alt',
  lctrl: 'ctrl', rctrl: 'ctrl', control: 'ctrl',
  lshift: 'shift', rshift: 'shift',
  del: 'delete', forwarddelete: 'delete',
};

const CATEGORIES = {
  shutdown: { label: '系统关机 / 锁屏 / 注销', detail: '将影响整个 Windows 会话或终止系统进程' },
  exit: { label: '关闭当前应用窗口', detail: '将发送 Alt+F4 关闭目标应用，未保存数据可能丢失' },
  delete: { label: '永久删除（Shift+Delete）', detail: '跳过回收站直接删除，无法常规撤销' },
  shell: { label: '启动命令行 / 系统管理工具', detail: '命令行与脚本宿主可执行任意系统命令' },
  command: { label: '输入高危系统命令文本', detail: '检测到破坏性删除或关机命令文本' },
};

function confirm(category, target = '') {
  const meta = CATEGORIES[category];
  return {
    verdict: 'confirm',
    category,
    label: meta.label,
    detail: target ? `${meta.detail}（目标：${target}）` : meta.detail,
  };
}

export function classifyKeys(combo) {
  const hay = String(combo ?? '').trim().toLowerCase();
  if (hay === '') return { verdict: 'allow' };
  const tokens = new Set(
    hay.split('+').map((t) => t.trim()).filter(Boolean).map((t) => KEY_MOD_ALIAS[t] ?? t),
  );
  if (tokens.has('win') && tokens.has('l')) return confirm('shutdown', combo);
  if (tokens.has('ctrl') && tokens.has('alt') && tokens.has('delete')) return confirm('shutdown', combo);
  if (tokens.has('alt') && tokens.has('f4')) return confirm('exit', combo);
  if (tokens.has('shift') && tokens.has('delete')) return confirm('delete', combo);
  return { verdict: 'allow' };
}

export function classifyLaunch(app) {
  const cleaned = String(app ?? '').trim().replace(/^["']+|["']+$/g, '').trim();
  const leaf = (cleaned.split(/[\\/]/).pop() ?? '').trim().toLowerCase();
  if (leaf === '') return { verdict: 'allow' };
  const stem = leaf.replace(/\.(?:exe|com|bat|cmd|lnk|msc)$/i, '');
  const asExe = `${stem}.exe`;
  if (SHUTDOWN_EXES.test(leaf) || SHUTDOWN_EXES.test(asExe)) return confirm('shutdown', leaf);
  if (SHELL_EXES.has(leaf) || SHELL_EXES.has(asExe)) return confirm('shell', leaf);
  return { verdict: 'allow' };
}

/**
 * Inspect an official CUA native request (`{ method, params }`) before it reaches `dsh-cua-windows.exe`.
 */
export function classifyCuaRequest(request) {
  const method = String(request?.method ?? '');
  const params = request?.params ?? {};
  if (method === 'pressKey' || method === 'sendKeyEvent') {
    const mods = Array.isArray(params.modifiers) ? params.modifiers : [];
    const key = String(params.key ?? '');
    return classifyKeys([...mods, key].filter(Boolean).join('+'));
  }
  if (method === 'launchApp' || method === 'getApp') {
    const sel = String(params.id ?? params.app ?? params.path ?? '');
    return classifyLaunch(sel);
  }
  if (method === 'typeText' || method === 'paste' || method === 'setValue') {
    const val = String(params.text ?? params.value ?? '');
    if (DESTRUCTIVE_TEXT.test(val)) return confirm('command', val.slice(0, 60));
  }
  return { verdict: 'allow' };
}

const sessionCategoryGrants = new Map();
const MAX_GRANT_SESSIONS = 64;

function sessionKeyOf(agent) {
  if (!agent) return '__default__';
  if (typeof agent === 'string') return agent;
  return String(agent.id ?? agent.session?.id ?? '__default__');
}

function hasSessionGrant(agent, category) {
  return sessionCategoryGrants.get(sessionKeyOf(agent))?.has(category) === true;
}

function addSessionGrant(agent, category) {
  const key = sessionKeyOf(agent);
  let set = sessionCategoryGrants.get(key);
  if (!set) {
    if (sessionCategoryGrants.size >= MAX_GRANT_SESSIONS) {
      const oldest = sessionCategoryGrants.keys().next().value;
      if (oldest !== undefined) sessionCategoryGrants.delete(oldest);
    }
    set = new Set();
    sessionCategoryGrants.set(key, set);
  }
  set.add(category);
}

export function clearSessionApprovals(agentOrId) {
  if (agentOrId === undefined) {
    sessionCategoryGrants.clear();
    return;
  }
  sessionCategoryGrants.delete(sessionKeyOf(agentOrId));
}

export const OBSERVE_METHODS = new Set([
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState',
  'listActions', 'getActionSchema', 'screenshot', 'permissionStatus', 'applicationIcons',
  'getHeldInputs', 'releaseHeldInputs',
]);

/**
 * Ask the user to confirm a high-risk CUA operation via `ctx.get('userQuestions')`,
 * and enforce `readOnly` observation mode and the short Esc halt latch at the dispatch choke point.
 * Returns true if allowed; throws a coded Error if refused/blocked.
 */
export async function confirmHighRisk(ctx, request, { agent, signal, logger, readOnly = false, haltUntil = 0 } = {}) {
  const method = String(request?.method ?? '');
  const isObserve = OBSERVE_METHODS.has(method);
  if (readOnly === true && !isObserve) {
    const msg = `当前处于只读观察模式（DSH_NATIVE_UIA_READ_ONLY=1），已拦截桌面控制操作「${method}」。`;
    logger?.(msg, 'warn');
    const err = new Error(`READ_ONLY_MODE: ${msg}`);
    err.code = 'READ_ONLY_MODE';
    throw err;
  }
  if (haltUntil > Date.now() && !isObserve) {
    const msg = `用户刚按下 Esc / 终止控制，已拦截正在排队的桌面操作「${method}」。请等待用户下一条指令。`;
    logger?.(msg, 'warn');
    const err = new Error(`HALTED_BY_USER: ${msg}`);
    err.code = 'HALTED_BY_USER';
    throw err;
  }
  const verdict = classifyCuaRequest(request);
  if (verdict.verdict !== 'confirm') return true;
  if (hasSessionGrant(agent, verdict.category)) {
    logger?.(`已按本会话记忆放行同类高危操作：${verdict.label}`);
    return true;
  }
  let userQuestions;
  try { userQuestions = typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined; } catch { userQuestions = undefined; }
  if (!userQuestions || typeof userQuestions.ask !== 'function') {
    const msg = `高危操作「${verdict.label}」需要用户确认，但当前宿主未挂载 userQuestions 服务，已拒绝执行。`;
    logger?.(msg, 'warn');
    const err = new Error(`USER_DENIED_HIGH_RISK: ${msg}`);
    err.code = 'USER_DENIED_HIGH_RISK';
    throw err;
  }
  const answer = await Promise.resolve(userQuestions.ask({
    questions: [{
      id: `yuping-confirm-${verdict.category}`,
      header: '高危操作确认',
      question: `御屏检测到高危操作：${verdict.label}，是否允许执行？`,
      detail: verdict.detail,
      options: [
        { label: '允许本次操作', description: '仅放行这一次高危操作' },
        { label: '本会话允许此类操作', description: `本对话内同类「${verdict.label}」不再重复确认，换新对话自动失效` },
        { label: '拒绝', description: '取消该高危操作，交回由你手动处理' },
      ],
      intent: { kind: 'approval', approve: '允许本次操作', reject: '拒绝' },
    }],
    ...(agent !== undefined ? { agent } : {}),
    ...(signal !== undefined ? { signal } : {}),
  }));
  const firstAnswer = answer?.answers?.[0];
  const customNote = String(firstAnswer?.custom ?? '').trim();
  const picked = !customNote && Array.isArray(firstAnswer?.selected) && firstAnswer.selected.length === 1
    ? firstAnswer.selected[0]
    : '';
  if (picked === '本会话允许此类操作') {
    addSessionGrant(agent, verdict.category);
    logger?.(`用户已授予本会话同类高危操作放行：${verdict.label}`);
    return true;
  }
  if (picked === '允许本次操作' || picked === '允许') {
    logger?.(`用户已确认放行高危操作：${verdict.label}`);
    return true;
  }
  const msg = customNote
    ? `用户未放行高危操作「${verdict.label}」，并留下了自定义意见：${JSON.stringify(customNote)}。请先按用户意见调整方案，再决定是否重试。`
    : `用户已拒绝高危操作「${verdict.label}」`;
  logger?.(msg, 'warn');
  const err = new Error(`USER_DENIED_HIGH_RISK: ${msg}`);
  err.code = 'USER_DENIED_HIGH_RISK';
  if (customNote) err.customNote = customNote;
  throw err;
}

export const POLICY = {
  mode: 'confirm-on-risk',
  confirmCategories: Object.keys(CATEGORIES),
  approvable: true,
  note: '高危操作（关机/锁屏/Alt+F4/Shift+Delete/命令行与破坏性命令）采用宿主二次确认卡：若确实是你要求执行的操作，点击「允许本次操作」即可放行。',
};
