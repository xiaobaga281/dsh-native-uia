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

function matchCustomApps(candidates, customApps) {
  const matches = new Set();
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
        matches.add(rule);
      }
    }
  }
  return matches;
}

/**
 * Inspect an official CUA native request (`{ method, params }`) before it reaches `dsh-cua-windows.exe`.
 */
function classifyCuaRisks(request, {
  customKeywords = [],
  customApps = [],
  targetApp = '',
  application = null,
  heldModifiers = [],
  windowTitle = '',
} = {}) {
  const method = String(request?.method ?? '');
  if (OBSERVE_METHODS.has(method)) return [];
  const risks = [];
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
      if (keyVerdict.verdict === 'confirm') risks.push(keyVerdict);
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
      if (launchVerdict.verdict === 'confirm') { risks.push(launchVerdict); break; }
    }
  }
  const typed = method === 'typeText' || method === 'paste' || method === 'setValue'
    ? String(params.text ?? params.value ?? '') : '';
  if (DESTRUCTIVE_TEXT.test(typed)) risks.push(confirm('command', typed.slice(0, 60)));
  const keywordText = [typed, windowTitle].join(' ').toLowerCase();
  const keywordRules = Array.isArray(customKeywords) && customKeywords.length === 0 ? [] : normalizeRuleList(customKeywords);
  for (const kw of keywordRules) {
    if (keywordText.includes(kw)) risks.push({ ...confirm('custom_keyword', kw), grantKey: 'custom_keyword:' + kw });
  }

  const appRules = Array.isArray(customApps) && customApps.length === 0 ? [] : normalizeRuleList(customApps);
  if (appRules.length > 0) {
    // Fall back to the last target only when the kernel supplies no request-local identity.
    const appCandidates = application && typeof application === 'object'
      ? [application.name, application.executablePath, application.id]
      : [targetApp, params.appName, params.id, params.app, params.path, params.selector];
    for (const rule of matchCustomApps(appCandidates, appRules)) {
      const display = String(application?.name || targetApp || params.appName || params.id || params.app || rule).trim();
      risks.push({ ...confirm('custom_app', display), grantKey: 'custom_app:' + rule });
    }
  }
  return risks;
}

export function classifyCuaRequest(request, options) {
  return classifyCuaRisks(request, options)[0] ?? { verdict: 'allow' };
}

// Cordis instances, including a reload in the same process, never share control decisions.
let guardContexts = new WeakMap();
const MAX_GRANT_SESSIONS = 64;
function identifiedAgent(agent) {
  const id = agent?.id ?? agent?.session?.id;
  return typeof agent === 'object' && agent !== null && typeof id === 'string' && id.length > 0;
}
function contextRecords(ctx) {
  let entries = guardContexts.get(ctx);
  if (!entries) { entries = new Map(); guardContexts.set(ctx, entries); }
  return entries;
}
function allocateRecord(records, agent) {
  if (!identifiedAgent(agent)) return null;
  if (records.size >= MAX_GRANT_SESSIONS) {
    // Evict only an idle entry. A missing cache slot never prevents observing or releasing.
    const idle = [...records].find(([, r]) => !r.held.size && !r.denied.size && !r.waiters);
    if (!idle) return null;
    records.delete(idle[0]);
  }
  const r = { granted:new Set(), denied:new Set(), held:new Set(), waiters:0 };
  records.set(agent, r);
  return r;
}
export function heldModifiersFor(agent, ctx) {
  return [...(guardContexts.get(ctx)?.get(agent)?.held ?? [])];
}
function trackHeldModifiers(record, request) {
  if (!record) return;
  const method = String(request?.method ?? '');
  if (method === 'releaseHeldInputs') { record.held.clear(); return; }
  if (method !== 'sendKeyEvent') return;
  const modifier = modifierOf(request?.params?.key);
  if (!modifier) return;
  if (request.params.direction === 'down') record.held.add(modifier);
  if (request.params.direction === 'up') record.held.delete(modifier);
}
export function clearSessionApprovals(agent, ctx) {
  if (!ctx && agent === undefined) { guardContexts = new WeakMap(); return; }
  if (!ctx) throw new TypeError('a plugin context is required to clear session approvals');
  if (agent === undefined) { guardContexts.delete(ctx); return; }
  const records = guardContexts.get(ctx);
  if (typeof agent === 'string') {
    for (const owner of records?.keys() ?? []) if ((owner.id ?? owner.session?.id) === agent) records.delete(owner);
  } else records?.delete(agent);
}

const POINTER_METHODS = new Set(['click', 'drag', 'mouseMove', 'scroll']);

/**
 * Inspect a gain-layer multi-pointer request (`{ method: 'click'|'drag'|'mouseMove', params }`)
 * before it reaches pointerhost. It reuses the official CUA classifier for protected applications
 * and then matches the user's custom keywords against the *authoritative* target identity only:
 * application name/executable path, the registry's app name, the request's appName and the target
 * window title. Screen content or unknown request fields are deliberately never inspected.
 */
function classifyPointerRisks(request, options = {}) {
  const risks = classifyCuaRisks(request, options);
  const authoritative = options.application;
  const target = [
    authoritative?.name, authoritative?.executablePath, options.targetApp,
    request?.params?.appName, options.windowTitle,
  ].map((value) => String(value ?? '')).join(' ').toLowerCase();
  for (const kw of normalizeRuleList(options.customKeywords)) {
    if (target.includes(kw) && !risks.some((risk) => risk.grantKey === 'custom_keyword:' + kw)) {
      risks.push({ ...confirm('custom_keyword', kw), grantKey: 'custom_keyword:' + kw });
    }
  }
  return risks;
}

export function classifyPointerRequest(request, options) {
  return classifyPointerRisks(request, options)[0] ?? { verdict: 'allow' };
}

function blocked(code, message) {
  return Object.assign(new Error(code + ': ' + message), { code });
}

/** Recheck after any asynchronous confirmation and before remembering grants. */
export function assertCurrentGuard(request, { signal, readOnly = false, haltUntil = 0, stale = false, logger } = {}) {
  const method = String(request?.method ?? '');
  const isObserve = OBSERVE_METHODS.has(method);
  let err;
  if (signal?.aborted || stale) err = blocked('CANCELLED', '操控请求已取消或失效。');
  else if (readOnly && !isObserve) err = blocked('READ_ONLY_MODE', '当前处于只读观察模式，已拦截桌面控制操作「' + method + '」。');
  else if (haltUntil > Date.now() && !isObserve) err = blocked('HALTED_BY_USER', '用户已终止控制，已拦截正在排队的桌面操作「' + method + '」。请等待用户下一条指令。');
  if (err) {
    logger?.(err.message, 'warn');
    throw err;
  }
}

/**
 * Batch all current matching rules into one card. A stored app approval cannot hide a newly
 * matching keyword. Recompute live policy after the card before persisting any answer.
 */
async function confirmClassifiedRisk(ctx, request, options = {}, classify) {
  const { agent, logger, signal, getCurrentPolicy } = options;
  const once = new Set();
  const remembered = new Set();
  const grantKey = (risk) => risk.grantKey ?? risk.category;
  const records = contextRecords(ctx);
  let record = records.get(agent) ?? null;
  const modifierDown = request?.method === 'sendKeyEvent' && request.params?.direction === 'down'
    && Boolean(modifierOf(request.params.key));
  const maxPolicyChanges = 4;
  for (let attempt = 0; attempt <= maxPolicyChanges; attempt++) {
    const policy = { ...options, ...getCurrentPolicy?.(), heldModifiers: [...(record?.held ?? [])] };
    assertCurrentGuard(request, policy);
    if (modifierDown && !identifiedAgent(agent)) {
      throw blocked('GUARD_SESSION_REQUIRED', '持续按住修饰键需要可识别的会话。');
    }
    const risks = classify(request, policy);
    if (!record && (risks.length || modifierDown)) record = allocateRecord(records, agent);
    if (modifierDown && !record) throw blocked('GUARD_SESSION_LIMIT', '无法跟踪本次按键状态，请先释放已有输入。');
    if (risks.some((risk) => record?.denied.has(grantKey(risk)))) {
      throw blocked('USER_DENIED_HIGH_RISK', '本会话已拒绝匹配的高危操作。');
    }
    const pending = risks.filter((risk) => !once.has(grantKey(risk)) && !record?.granted.has(grantKey(risk)));
    if (pending.length === 0) {
      for (const risk of risks) if (remembered.has(grantKey(risk))) record?.granted.add(grantKey(risk));
      trackHeldModifiers(record, request);
      return true;
    }
    if (attempt === maxPolicyChanges) throw blocked('USER_DENIED_HIGH_RISK', '操控期间安全规则连续变化，请按当前规则重试。');
    let userQuestions;
    try { userQuestions = typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined; } catch { userQuestions = undefined; }
    const label = [...new Set(pending.map((risk) => risk.label))].join(' / ');
    if (!userQuestions || typeof userQuestions.ask !== 'function') {
      throw blocked('USER_DENIED_HIGH_RISK', '高危操作「' + label + '」需要用户确认，但当前宿主没有确认服务。');
    }
    const card = {
      questions: [{
        id: 'yuping-confirm-' + pending[0].category,
        header: '高危操作确认',
        question: '御屏检测到高危操作：' + label + '，是否允许执行？',
        detail: [...new Set(pending.map((risk) => risk.detail))].join('\n'),
        options: [
          { label: '允许本次操作', description: '仅放行这一次高危操作' },
          { label: '拒绝', description: '取消该高危操作，交回由你手动处理' },
          ...(record ? [
            { label: '本会话允许此类操作', description: '仅对本会话及卡片所列规则有效' },
            { label: '本会话拒绝此类操作', description: '在本会话内一直拒绝卡片所列规则' },
          ] : []),
        ],
        intent: { kind: 'approval', approve: '允许本次操作', reject: '拒绝',
          ...(record ? { remember: { approve: '本会话允许此类操作', reject: '本会话拒绝此类操作' } } : {}),
        },
      }],
      ...(agent !== undefined ? { agent } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    let answer;
    if (record) record.waiters++;
    try { answer = await userQuestions.ask(card); } finally { if (record) record.waiters--; }
    assertCurrentGuard(request, { ...options, ...getCurrentPolicy?.() });
    if (guardContexts.get(ctx) !== records || (record && records.get(agent) !== record)) {
      throw blocked('USER_DENIED_HIGH_RISK', '会话已关闭或授权已重置，请重新确认。');
    }
    const firstAnswer = answer?.answers?.[0];
    const customNote = String(firstAnswer?.custom ?? '').trim();
    const picked = !customNote && Array.isArray(firstAnswer?.selected) && firstAnswer.selected.length === 1
      ? firstAnswer.selected[0] : '';
    if (record && picked === '本会话拒绝此类操作') {
      for (const risk of pending) record.denied.add(grantKey(risk));
    }
    if ((record && picked === '本会话允许此类操作') || picked === '允许本次操作') {
      for (const risk of pending) {
        once.add(grantKey(risk));
        if (picked === '本会话允许此类操作') remembered.add(grantKey(risk));
      }
      logger?.('用户已确认高危操作：' + label);
      continue;
    }
    const msg = customNote
      ? '用户未放行高危操作「' + label + '」，并留下了自定义意见：' + JSON.stringify(customNote) + '。请先按用户意见调整方案，再决定是否重试。'
      : '用户已拒绝高危操作「' + label + '」';
    logger?.(msg, 'warn');
    const err = blocked('USER_DENIED_HIGH_RISK', msg);
    if (customNote) err.customNote = customNote;
    throw err;
  }
}

/** Enforce current readOnly / Esc halt and risk consent at the dispatch choke point. */
export async function confirmHighRisk(ctx, request, options) {
  return confirmClassifiedRisk(ctx, request, options, classifyCuaRisks);
}

/** Apply the same approval gate to a known pointer or popup target. */
export async function confirmPointerRisk(ctx, request, options) {
  return confirmClassifiedRisk(ctx, request, options, classifyPointerRisks);
}

export const POLICY = {
  mode: 'confirm-on-risk',
  confirmCategories: Object.keys(CATEGORIES),
  approvable: true,
  note: '高危操作（关机/锁屏/Alt+F4/Shift+Delete/命令行与破坏性命令）采用宿主二次确认卡：若确实是你要求执行的操作，点击「允许本次操作」即可放行。',
};
