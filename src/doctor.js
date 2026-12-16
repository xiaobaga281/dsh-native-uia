import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/**
 * Lightweight local self-check. It deliberately does not launch native helpers or request
 * permissions; a doctor must be safe to run when the desktop machinery is already broken.
 */
export async function buildDoctorReport({ dataDir, vision, store, prefs, optional } = {}) {
  const checks = [];
  const add = (name, ok, detail = '', optionalCheck = false) => checks.push({
    name, ok: ok === true, detail: String(detail), ...(optionalCheck ? { optional: true } : {}),
  });
  add('Windows 平台', process.platform === 'win32', `${process.platform}/${process.arch}`);
  add('Node 版本', true, process.version);
  add('宿主兼容声明', pkg.engines?.dsh === '0.3.0-rc.2', `engines.dsh=${pkg.engines?.dsh ?? '未声明'}`);

  const required = [
    ['WGC 采集助手', 'worker/bin/wgc.exe'],
    ['WinRT OCR 助手', 'worker/bin/ocr.exe'],
    ['独立弹窗助手', 'worker/bin/popup.exe'],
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
  } catch { }
  add('数据目录可写', writable, dataDir ?? '未配置');

  const status = vision && typeof vision.status === 'function' ? vision.status() : null;
  add('OCR 原生助手可用', status?.ocrAvailable === true, status?.ocrRunning ? '守护进程运行中' : '守护进程待命');
  add('WGC 原生助手可用', status?.wgcAvailable === true, status?.wgcRunning ? '守护进程运行中' : '守护进程待命');

  let cuaAccess;
  let cuaEmergency;
  let userQuestions;
  try { cuaAccess = typeof optional === 'function' ? optional('cuaAccess') : undefined; } catch { cuaAccess = undefined; }
  try { cuaEmergency = typeof optional === 'function' ? optional('cuaEmergency') : undefined; } catch { cuaEmergency = undefined; }
  try { userQuestions = typeof optional === 'function' ? optional('userQuestions') : undefined; } catch { userQuestions = undefined; }
  add('官方 CUA 授权服务', Boolean(cuaAccess), 'cuaAccess');
  add('应用窗口读取授权', typeof cuaAccess?.authorizeWindowRead === 'function', 'OCR 工具沿用官方应用授权');
  add('在途急停服务', typeof cuaEmergency?.abortAll === 'function', 'cuaEmergency');
  add('用户确认服务', typeof userQuestions?.ask === 'function', 'userQuestions');
  add('实时预览可用', prefs?.gpuCastAvailable?.() === true, 'app-cast（可选）', true);
  add('窗口动效可用', prefs?.winAnimAvailable?.() === true, 'cua-animations（可选）', true);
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
