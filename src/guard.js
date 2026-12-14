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
  'regedit.exe', 'msiexec.exe', 'certutil.exe', 'schtasks.exe', 'diskpart.exe', 'sfc.exe',
  'bcdedit.exe', 'netsh.exe', 'sc.exe', 'takeown.exe', 'icacls.exe',
]);
// A resolved application identity can expose its display name without an executable path.
// These names still identify system shells and must not bypass the launch confirmation.
const SHELL_DISPLAY_NAMES = new Set([
  'command prompt', 'windows command processor', 'windows powershell', 'powershell',
  'powershell ise', 'windows terminal', 'terminal', 'task manager', 'windows task manager',
  'registry editor', 'system configuration', 'windows management instrumentation',
]);

const DESTRUCTIVE_TEXT = /\b(?:shutdown\s+\/[sr]|format\s+[a-z]:|del\s+\/[fsq]|rd\s+\/s|rmdir\s+\/s|rm\s+-rf|remove-item\s+.*-recurse|clear-recyclebin)\b/i;

const KEY_MOD_ALIAS = {
  lwin: 'win', rwin: 'win', winleft: 'win', winright: 'win', meta: 'win', super: 'win', cmd: 'win',
  lalt: 'alt', ralt: 'alt', altright: 'alt', option: 'alt',
  lctrl: 'ctrl', rctrl: 'ctrl', control: 'ctrl',
  lshift: 'shift', rshift: 'shift',
  del: 'delete', forwarddelete: 'delete',
};
const MODIFIER_KEYS = new Set(['win', 'alt', 'ctrl', 'shift']);

function modifierOf(key) {
  const raw = String(key ?? '').trim().toLowerCase();
  if (raw === '') return '';
  const normalized = KEY_MOD_ALIAS[raw] ?? raw;
  return MODIFIER_KEYS.has(normalized) ? normalized : '';
}

const CATEGORIES = {
  shutdown: { label: '系统关机 / 锁屏 / 注销', detail: '将影响整个 Windows 会话或终止系统进程' },
  exit: { label: '关闭当前应用窗口', detail: '将发送 Alt+F4 关闭目标应用，未保存数据可能丢失' },
  delete: { label: '永久删除（Shift+Delete）', detail: '跳过回收站直接删除，无法常规撤销' },
  shell: { label: '启动命令行 / 系统管理工具', detail: '命令行与脚本宿主可执行任意系统命令' },
  command: { label: '输入高危系统命令文本', detail: '检测到破坏性删除或关机命令文本' },
  custom_keyword: { label: '命中自定义高危关键词', detail: '输入内容包含你设定的敏感关键词' },
  custom_app: { label: '操控受保护敏感应用', detail: '目标应用属于你设定的二次确认敏感应用' },
};

/**
 * Normalize user-supplied keyword/app rule lists (array or comma/newline-separated string).
 * Preserves case of the first occurrence when `lowercase === false`, or normalizes to lowercase.
 */
export function normalizeRuleList(raw, { lowercase = true } = {}) {
  const parts = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\r\n,，;；]+/) : []);
  const seen = new Set();
  const out = [];
  for (const item of parts) {
    const trimmed = String(item ?? '').trim().slice(0, 64);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(lowercase ? key : trimmed);
    if (out.length >= 40) break;
  }
  return out;
}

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
  if (SHELL_DISPLAY_NAMES.has(leaf) || SHELL_DISPLAY_NAMES.has(stem)) return confirm('shell', cleaned);
  const asExe = `${stem}.exe`;
  if (SHUTDOWN_EXES.test(leaf) || SHUTDOWN_EXES.test(asExe)) return confirm('shutdown', leaf);
  if (SHELL_EXES.has(leaf) || SHELL_EXES.has(asExe)) return confirm('shell', leaf);
  return { verdict: 'allow' };
}

export const OBSERVE_METHODS = new Set([
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState',
  'listActions', 'getActionSchema', 'screenshot', 'permissionStatus', 'applicationIcons',
  'getHeldInputs', 'releaseHeldInputs',
]);

function matchCustomApp(candidates, customApps) {
  if (customApps.length === 0) return '';
  for (const raw of candidates) {
    const val = String(raw ?? '').trim().replace(/^["']+|["']+$/g, '').trim();
    if (!val) continue;
    const lower = val.toLowerCase();
    const leaf = (lower.split(/[\\/]/).pop() ?? lower).trim();
    const stem = leaf.replace(/\.(?:exe|com|bat|cmd|lnk|msc)$/i, '');
    for (const rule of customApps) {
      const ruleStem = rule.replace(/\.(?:exe|com|bat|cmd|lnk|msc)$/i, '');
      if (
        lower.includes(rule)
        || leaf === rule
        || stem === ruleStem
        || (ruleStem && stem.includes(ruleStem))
      ) {
        return rule;
      }
    }
  }
  return '';
}

/**
 * Inspect an official CUA native request (`{ method, params }`) before it reaches `dsh-cua-windows.exe`.
 */
export function classifyCuaRequest(request, {
  customKeywords = [],
  customApps = [],
  targetApp = '',
  application = null,
  heldModifiers = [],
} = {}) {
  const method = String(request?.method ?? '');
  if (OBSERVE_METHODS.has(method)) return { verdict: 'allow' };
  const params = request?.params ?? {};

  if (method === 'pressKey' || method === 'sendKeyEvent') {
    const mods = [
      ...(method === 'pressKey' && Array.isArray(params.modifiers) ? params.modifiers : []),
      ...(Array.isArray(heldModifiers) ? heldModifiers : []),
    ];
    const key = String(params.key ?? '');
    // Releasing a key cannot by itself trigger a dangerous shortcut. Only the down/press path
    // is classified; held modifiers are tracked across separate sendKeyEvent calls.
    if (!(method === 'sendKeyEvent' && params.direction === 'up')) {
      const keyVerdict = classifyKeys([...mods, key].filter(Boolean).join('+'));
      if (keyVerdict.verdict === 'confirm') return keyVerdict;
    }
  }
  if (method === 'launchApp') {
    // The official CUA request carries only an opaque appHandle. The embedded kernel passes
    // the already-selected application identity to beforeDispatch so the guard can inspect
    // its executable path/name without relying on untrusted model-supplied fields.
    const candidates = [];
    if (application && typeof application === 'object') {
      if (application.executablePath) candidates.push(application.executablePath);
      if (application.name) candidates.push(application.name);
    }
    candidates.push(params.id, params.app, params.path, params.selector);
    for (const candidate of candidates) {
      const launchVerdict = classifyLaunch(candidate);
      if (launchVerdict.verdict === 'confirm') return launchVerdict;
    }
  }
  if (method === 'typeText' || method === 'paste' || method === 'setValue') {
    const val = String(params.text ?? params.value ?? '');
    if (DESTRUCTIVE_TEXT.test(val)) return confirm('command', val.slice(0, 60));
    const kwList = normalizeRuleList(customKeywords);
    const valLower = val.toLowerCase();
    for (const kw of kwList) {
      if (valLower.includes(kw)) {
        return { ...confirm('custom_keyword', kw), grantKey: `custom_keyword:${kw}` };
      }
    }
  }

  const appRules = normalizeRuleList(customApps);
  if (appRules.length > 0) {
    // Prefer the authoritative identity supplied by the kernel for an appHandle request.
    // Falling back to the global UI target is retained only for direct unit callers and
    // legacy request shapes; it must never override a known request-local application.
    const appCandidates = application && typeof application === 'object'
      ? [application.name, application.executablePath, application.id]
      : [targetApp, params.appName, params.id, params.app, params.path, params.selector];
    const matchedRule = matchCustomApp(appCandidates, appRules);
    if (matchedRule) {
      const display = String(
        application?.name || targetApp || params.appName || params.id || params.app || matchedRule,
      ).trim();
      return { ...confirm('custom_app', display), grantKey: `custom_app:${matchedRule}` };
    }
  }
  return { verdict: 'allow' };
}

const sessionCategoryGrants = new Map();
const sessionHeldModifiers = new Map();
const MAX_GRANT_SESSIONS = 64;

function sessionKeyOf(agent) {
  if (!agent) return '__default__';
  if (typeof agent === 'string') return agent;
  return String(agent.id ?? agent.session?.id ?? '__default__');
}

function hasSessionGrant(agent, grantKey) {
  return sessionCategoryGrants.get(sessionKeyOf(agent))?.has(grantKey) === true;
}

function addSessionGrant(agent, grantKey) {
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
  set.add(grantKey);
}

export function heldModifiersFor(agent) {
  return [...(sessionHeldModifiers.get(sessionKeyOf(agent)) ?? [])];
}

/**
 * Track physical modifiers held by explicit `sendKeyEvent` downs. `pressKey` carries its own
 * modifiers, so a model could otherwise combine a held Shift with a later plain Delete request.
 * `releaseHeldInputs` and session disposal clear the state. This is deliberately conservative:
 * a key-up is only removed when its request is admitted by the guard.
 */
function trackHeldModifiers(agent, request) {
  const method = String(request?.method ?? '');
  const key = sessionKeyOf(agent);
  if (method === 'releaseHeldInputs') {
    sessionHeldModifiers.delete(key);
    return;
  }
  if (method !== 'sendKeyEvent') return;
  const params = request?.params ?? {};
  const modifier = modifierOf(params.key);
  if (modifier === '') return;
  if (params.direction === 'down') {
    let held = sessionHeldModifiers.get(key);
    if (!held) {
      held = new Set();
      sessionHeldModifiers.set(key, held);
    }
    held.add(modifier);
  } else if (params.direction === 'up') {
    const held = sessionHeldModifiers.get(key);
    if (held) {
      held.delete(modifier);
      if (held.size === 0) sessionHeldModifiers.delete(key);
    }
  }
}

export function clearSessionApprovals(agentOrId) {
  if (agentOrId === undefined) {
    sessionCategoryGrants.clear();
    sessionHeldModifiers.clear();
    return;
  }
  const key = sessionKeyOf(agentOrId);
  sessionCategoryGrants.delete(key);
  sessionHeldModifiers.delete(key);
}

/**
 * Ask the user to confirm a high-risk CUA operation via `ctx.get('userQuestions')`,
 * and enforce `readOnly` observation mode and the Esc/panel halt latch at the dispatch choke point.
 * Returns true if allowed; throws a coded Error if refused/blocked.
 */
export async function confirmHighRisk(ctx, request, {
  agent,
  signal,
  logger,
  readOnly = false,
  halted = false,
  haltUntil = 0,
  customKeywords = [],
  customApps = [],
  targetApp = '',
  application = null,
} = {}) {
  const allow = () => {
    trackHeldModifiers(agent, request);
    return true;
  };
  const method = String(request?.method ?? '');
  const isObserve = OBSERVE_METHODS.has(method);
  if (readOnly === true && !isObserve) {
    const msg = `当前处于只读观察模式，已拦截桌面控制操作「${method}」。可在插件设置中关闭「只读观察模式」后重试。`;
    logger?.(msg, 'warn');
    const err = new Error(`READ_ONLY_MODE: ${msg}`);
    err.code = 'READ_ONLY_MODE';
    throw err;
  }
  if ((halted === true || haltUntil > Date.now()) && !isObserve) {
    const msg = `电脑操控处于急停锁定，已拦截桌面操作「${method}」。请等待用户在插件面板点击“恢复操控”后再试。`;
    logger?.(msg, 'warn');
    const err = new Error(`HALTED_BY_USER: ${msg}`);
    err.code = 'HALTED_BY_USER';
    throw err;
  }
  const verdict = classifyCuaRequest(request, {
    customKeywords,
    customApps,
    targetApp,
    application,
    heldModifiers: heldModifiersFor(agent),
  });
  if (verdict.verdict !== 'confirm') return allow();
  const grantKey = verdict.grantKey ?? verdict.category;
  if (hasSessionGrant(agent, grantKey)) {
    logger?.(`已按本会话记忆放行同类高危操作：${verdict.label}`);
    return allow();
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
    addSessionGrant(agent, grantKey);
    logger?.(`用户已授予本会话同类高危操作放行：${verdict.label}`);
    return allow();
  }
  if (picked === '允许本次操作' || picked === '允许') {
    logger?.(`用户已确认放行高危操作：${verdict.label}`);
    return allow();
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
