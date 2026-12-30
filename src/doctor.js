import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostRangeCoversTestedHosts, versionSatisfiesRange, detectHostVersion } from './host-compat.js';
import { bundledHelperVersion, probeAsciiStageRoot } from './cua-helper-stage.js';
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
  add('宿主兼容声明', enginesOk, `engines.dsh=${declared || '未声明'}`);
  const peers = pkg.peerDependencies ?? {};
  const peerEntries = Object.entries(peers).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'));
  const dshPeersOk = peerEntries.length > 0 && peerEntries.every(([, range]) => range === declared && hostRangeCoversTestedHosts(range));
  const shared = ['@deepseek-ai/cordis', '@deepseek-ai/schemastery'];
  const sharedPeersOk = shared.every(name => peers[name]?.trim() && peers[name] !== '*');
  add('宿主依赖声明', dshPeersOk && sharedPeersOk, '核对 DSH 与基础依赖的声明范围');
  let anchor;
  try { anchor = ctx?.get?.('profileContext')?.installAnchor; } catch { /* optional */ }
  anchor ||= process.env.DSH_INSTALL_DIR;
  for (const name of shared) {
    let version;
    try {
      const root = basename(anchor) === 'package.json' ? dirname(anchor) : anchor;
      version = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
    } catch { /* no readable package metadata */ }
    add(name, !!version && versionSatisfiesRange(version, peers[name]), (version || '未探测到') + ' / ' + peers[name], !version);
  }
  const bundled = bundledHelperVersion();
  add('随包操控内核', !!bundled, bundled || '未找到当前架构的版本清单');
  const hostVersion = detectHostVersion(ctx);
  const uq = optional('userQuestions');
  const uqNative = typeof uq?.ask === 'function' && typeof uq?.holdTimeout === 'function' && typeof uq?.watchTimeout === 'function';
  add('宿主版本探测', hostVersion !== undefined,
    hostVersion ?? '未知（profileContext/DSH_INSTALL_DIR 不可用；服务探测不等于版本探测）', true);
  add('宿主版本匹配', hostVersion !== undefined && versionSatisfiesRange(hostVersion, declared),
    hostVersion === undefined ? '未探测到版本，无法核对兼容范围' : `${hostVersion} / ${declared}`, hostVersion === undefined);
  add('审批超时能力', uqNative, uqNative ? '宿主原生 userQuestions.timeoutMs' : '宿主审批超时接口未就绪', true);

  const required = [
    ['WGC 采集助手', 'worker/bin/wgc.exe'],
    ['WinRT OCR 助手', 'worker/bin/ocr.exe'],
    ['独立弹窗助手', 'worker/bin/popup.exe'],
    ['多路虚拟鼠标助手', 'worker/bin/pointerhost.exe'],
    ['桌面指示层脚本', 'worker/indicator-server.ps1'],
    ['Windows CUA helper', `kernel/cua-windows/native/bin/win-${process.arch}/dsh-cua-windows.exe`],
    ['实时预览采集助手', `kernel/cua-windows/native/bin/win-${process.arch}/dsh-app-cast-helper.exe`],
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
  const asciiStage = await probeAsciiStageRoot(dataDir);
  add('ASCII 助手暂存目录', asciiStage.ok === true,
    asciiStage.ok
      ? asciiStage.root + (asciiStage.dataDir ? '（dataDir 本身）' : '（当前用户私有临时目录）')
      : asciiStage.reason,
    true);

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
  let castStatus = '未注册';
  let castReady = false;
  try {
    const path = optional('cuaAppCastHelperPath');
    if (path != null) {
      castReady = typeof path === 'string' && isAbsolute(path) &&
        basename(path).toLowerCase() === 'dsh-app-cast-helper.exe' && statSync(path).isFile();
      castStatus = castReady ? '已注册，文件存在' : '注册路径无效';
    }
  } catch { castStatus = '服务或文件不可访问'; }
  add('实时预览助手服务', castReady, 'cuaAppCastHelperPath（' + castStatus + '）', true);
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
