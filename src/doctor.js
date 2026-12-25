import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hostRangeCoversTestedHosts, versionSatisfiesRange, detectHostVersion, hasNativeQuestionTimeout } from './host-compat.js';
import { resolveAnimatorExe } from './pointers/border-relay.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/**
 * Lightweight local self-check. It deliberately does not launch native helpers or request
 * permissions; a doctor must be safe to run when the desktop machinery is already broken.
 */
export async function buildDoctorReport({ dataDir, vision, store, prefs, optional, ctx, kernelLifecycle } = {}) {
  optional = typeof optional === 'function' ? optional : () => undefined;
  const checks = [];
  const add = (name, ok, detail = '', optionalCheck = false) => checks.push({
    name, ok: ok === true, detail: String(detail), ...(optionalCheck ? { optional: true } : {}),
  });
  add('Windows 平台', process.platform === 'win32', `${process.platform}/${process.arch}`);
  add('Node 版本', true, process.version);
  const declared = String(pkg.engines?.dsh ?? '').trim();
  const enginesOk = hostRangeCoversTestedHosts(declared);
  add('宿主兼容声明', enginesOk, `engines.dsh=${declared || '未声明'}（校验 rc.2/3/4、0.4.0-alpha.1 及 0.4.x 稳定版；排除 0.5 预发行及正式版）`);
  const peers = pkg.peerDependencies ?? {};
  const peerEntries = Object.entries(peers).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'));
  const dshPeersOk = peerEntries.length > 0 && peerEntries.every(([, range]) => range === declared && hostRangeCoversTestedHosts(range));
  const sharedPeersOk = [['@deepseek-ai/cordis', ['4.2.0', '4.2.1', '4.2.2-alpha.3']], ['@deepseek-ai/schemastery', ['3.20.0', '3.20.1', '3.20.2-alpha.3']]]
    .every(([name, versions]) => versions.every(v => [true, false].every(includePrerelease => versionSatisfiesRange(v, peers[name], { includePrerelease }))));
  add('宿主依赖声明', dshPeersOk && sharedPeersOk, 'DSH peers 与 engines 一致；Cordis / Schemastery 检查旧版及 alpha.1 宿主基础依赖');
  const hostVersion = detectHostVersion(ctx);
  const uq = optional('userQuestions');
  const uqNative = hasNativeQuestionTimeout(uq);
  const uqShim = uq?.ask?.__yupingRc2Compat === true;
  add('宿主版本探测', hostVersion !== undefined,
    hostVersion ?? '未知（profileContext/DSH_INSTALL_DIR 不可用；服务探测不等于版本探测）', true);
  add('宿主版本匹配', hostVersion !== undefined && versionSatisfiesRange(hostVersion, declared),
    hostVersion === undefined ? '未探测到版本，无法核对兼容范围' : `${hostVersion} / ${declared}`, hostVersion === undefined);
  add('审批超时能力', uqNative || uqShim,
    uqNative ? '宿主原生 userQuestions.timeoutMs'
      : uqShim ? 'rc.2 补偿：增益层计时并自动撤回授权卡'
        : '等待 userQuestions（rc.2 将无法超时）', true);

  const required = [
    ['WGC 采集助手', 'worker/bin/wgc.exe'],
    ['WinRT OCR 助手', 'worker/bin/ocr.exe'],
    ['独立弹窗助手', 'worker/bin/popup.exe'],
    ['多路虚拟鼠标助手', 'worker/bin/pointerhost.exe'],
    ['桌面指示层脚本', 'worker/indicator-server.ps1'],
    ['Windows CUA helper', 'kernel/cua-windows/native/bin/win-x64/dsh-cua-windows.exe'],
  ];
  for (const [label, relative] of required) {
    const file = `${ROOT}/${relative}`;
    const exists = existsSync(file);
    add(label, exists, exists ? `${Math.round(statSync(file).size / 1024)} KB` : `缺少 ${relative}`);
  }

  let writable = false;
  try {
    if (dataDir) {
      accessSync(dataDir, constants.W_OK);
      writable = true;
    }
  } catch { /* 自检项读取失败按未通过处理，不抛出 */ }
  add('数据目录可写', writable, dataDir ?? '未配置');

  const status = vision && typeof vision.status === 'function' ? vision.status() : null;
  add('OCR 原生助手可用', status?.ocrAvailable === true, status?.ocrRunning ? '守护进程运行中' : '守护进程待命');
  add('WGC 原生助手可用', status?.wgcAvailable === true, status?.wgcRunning ? '守护进程运行中' : '守护进程待命');

  let cuaAccess;
  let cuaEmergency;
  let userQuestions;
  let inputPreference;
  try { cuaAccess = typeof optional === 'function' ? optional('cuaAccess') : undefined; } catch { cuaAccess = undefined; }
  try { cuaEmergency = typeof optional === 'function' ? optional('cuaEmergency') : undefined; } catch { cuaEmergency = undefined; }
  try { userQuestions = typeof optional === 'function' ? optional('userQuestions') : undefined; } catch { userQuestions = undefined; }
  try { inputPreference = typeof optional === 'function' ? optional('cuaInputPreference') : undefined; } catch { inputPreference = undefined; }
  add('官方 CUA 授权服务', Boolean(cuaAccess), 'cuaAccess');
  add('应用窗口读取授权', typeof cuaAccess?.authorizeWindowRead === 'function', 'OCR 工具沿用官方应用授权');
  add('在途急停服务', typeof cuaEmergency?.abortAll === 'function', 'cuaEmergency');
  add('用户确认服务', typeof userQuestions?.ask === 'function', 'userQuestions');
  // The embedded kernel disables approval deadlines and permanently blocks system input when this
  // service is missing, without reporting it. Surface the dependency as a warning instead of
  // letting it fail silently; `cordis.patch.yml` already declares it as a hard inject.
  add('系统输入偏好服务', typeof inputPreference?.blocked?.get === 'function',
    'cuaInputPreference（缺失会静默关闭审批超时并禁止系统键鼠）', true);
  add('实时预览可用', prefs?.gpuCastAvailable?.() === true, 'app-cast（可选）', true);
  add('窗口动效可用', prefs?.winAnimAvailable?.() === true, 'cua-animations（可选）', true);
  add('官方边框动画助手', Boolean(resolveAnimatorExe()), 'dsh-cua-animator.exe（可选）', true);
  if (kernelLifecycle && typeof kernelLifecycle.snapshot === 'function') {
    const snap = kernelLifecycle.snapshot();
    add('当前内核提供者', true, `${snap.owner} / ${snap.state}${snap.detail ? ` — ${snap.detail}` : ''}`);
  }
  add('当前模式', true, store?.readOnly === true ? '只读观察（仅观察）' : '完整操控（受守卫约束）');
  add('急停状态', true, store?.killed === true ? '已中止本轮操控' : '正常');

  const failed = checks.filter((item) => !item.ok && !item.optional);
  const warnings = checks.filter((item) => !item.ok && item.optional);
  return {
    version: pkg.version,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    engines: pkg.engines ?? {},
    ok: failed.length === 0,
    checks,
    failed: failed.map((item) => item.name),
    warnings: warnings.map((item) => item.name),
  };
}
