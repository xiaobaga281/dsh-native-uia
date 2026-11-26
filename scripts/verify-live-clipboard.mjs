#!/usr/bin/env node
/**
 * OPT-IN live check for computer_type's clipboard channel (P-05 ②, 真机项).
 *
 * 默认不跑：必须显式设 DSH_TEST_CLIPBOARD=1。它不是只读的（与 smoke/bench 的契约不同）：
 *   - 会 LAUNCH 一个记事本窗口并 CLOSE 它（本脚本启动、本脚本负责关闭）；
 *   - 会覆盖用户剪贴板（脚本结束时尽力恢复原文本内容，图形内容不恢复）；
 *   - 会发送一次 ctrl+v（SendInput，落点=刚启动的记事本编辑区）。
 *
 * 受控用例：启动记事本 → 找 Edit ref → type_text via="clipboard" 投递短文本 →
 * wait value_equals 校验落盘 → set_value 清空 → close_window。任何一步失败都以非零码退出，
 * 并尽力关闭窗口。
 *
 * 跑法: DSH_TEST_CLIPBOARD=1 node scripts/verify-live-clipboard.mjs
 */
import { execFileSync } from 'node:child_process';
import { CuaWorker } from '../src/worker-client.js';

const MARKER = process.env.DSH_TEST_CLIPBOARD;
if (MARKER !== '1') {
  console.log('verify-live-clipboard 是 opt-in 真机项：会启动/关闭记事本、覆盖剪贴板并发送一次 ctrl+v。');
  console.log('确认后用 DSH_TEST_CLIPBOARD=1 node scripts/verify-live-clipboard.mjs 运行；默认什么都不做。');
  process.exit(0);
}

const worker = new CuaWorker({ logger: (m) => console.log(`   . ${m}`) });
const failures = [];
const step = (name, fn) => {
  const t0 = Date.now();
  try {
    const detail = fn();
    console.log(`[PASS] ${name} (${Date.now() - t0} ms) ${detail ?? ''}`);
    return detail;
  } catch (error) {
    failures.push(`${name}: ${error?.message ?? error}`);
    console.log(`[FAIL] ${name} (${Date.now() - t0} ms) ${error?.code ? error.code + ': ' : ''}${error?.message ?? error}`);
    return null;
  }
};

// 剪贴板原文（尽力恢复；图形/多格式内容不恢复，脚本头已声明）。
const savedClipboard = (() => {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8', timeout: 10000 });
  } catch {
    return null;
  }
})();
if (savedClipboard !== null) console.log(`   . 已暂存原剪贴板文本（${savedClipboard.replace(/\s+$/, '').length} 字符），结束时恢复`);

const TEXT = `御屏剪贴板投递测试 ${Date.now()}`;
let windowId = null;

try {
  const launch = await worker.call('launch', { app: 'notepad', timeoutMs: 12000 }, { timeoutMs: 30000 });
  windowId = launch?.windowId ?? null;
  step('启动记事本', () => `pid=${launch?.pid} window=${windowId} matchedBy=${launch?.matchedBy}`);

  // Win11 多标签记事本的编辑区是 Document（带 Value），老版是 Edit——两者都按「有 Value pattern」
  // 定位，不钉 ControlType。launch 必须是真正的新窗口（title-hint-reuse 会命中用户已开窗口，
  // 那种情况宁可中止也不能往用户的文档里投递）。
  if (/reuse/.test(String(launch?.matchedBy ?? ''))) {
    throw new Error(`launch 复用了已有窗口（matchedBy=${launch.matchedBy}），为避免误投递中止`);
  }
  const snap = await worker.call('snapshot', { windowId, maxNodes: 60 }, { timeoutMs: 30000 });
  const edit = (snap.nodes ?? []).find((n) => (n.patterns ?? []).includes('Value'));
  if (!edit?.ref) throw new Error('记事本里没找到带 Value pattern 的编辑区元素，无法投递');
  step('定位编辑区', () => `ref=${edit.ref} type=${edit.controlType} name="${edit.name}"`);

  // ctrl+v 是「在光标处插入」而非替换：Win11 记事本会恢复上次会话的标签内容，先把编辑区清空
  // （UIA set_value，后台动作），让 value_equals 的全等判据成立。
  await worker.call('act', { ref: edit.ref, action: 'set_value', value: '', revision: snap.revision }, { timeoutMs: 20000 });
  step('清空编辑区', () => 'set_value ""（ctrl+v 是插入不是替换，先给一个确定起点）');

  const typed = await worker.call('type_text', { text: TEXT, via: 'clipboard', windowId }, { timeoutMs: 30000 });
  step('via=clipboard 投递', () => `chars=${typed.chars} via=${typed.via} ms=${typed.ms}`);
  if (typed.via !== 'clipboard') throw new Error(`worker 回报 via=${typed.via}，clipboard 通道没有生效`);

  const wait = await worker.call(
    'wait',
    { windowId, condition: { type: 'value_equals', ref: edit.ref, expect: TEXT }, timeoutMs: 5000 },
    { timeoutMs: 15000 },
  );
  step('value_equals 校验', () => `matched=${wait.matched} observed="${wait.observed}"`);
  if (wait.matched !== true) throw new Error(`剪贴板投递后校验未命中：observed="${wait.observed}"`);

  await worker.call('act', { ref: edit.ref, action: 'set_value', value: '', revision: snap.revision }, { timeoutMs: 20000 });
  step('清空编辑区', () => 'set_value ""（避免关闭时弹保存对话框）');

  console.log(failures.length === 0 ? '\n✅ 剪贴板通道真机用例通过（投递→校验→清理→关窗）' : `\n❌ ${failures.length} 步失败`);
} catch (error) {
  failures.push(String(error?.message ?? error));
  console.log(`[FAIL] ${error?.code ? error.code + ': ' : ''}${error?.message ?? error}`);
} finally {
  if (windowId !== null) {
    try { await worker.call('close_window', { windowId, timeoutMs: 3000 }, { timeoutMs: 15000 }); } catch { /* 尽力关闭 */ }
  }
  if (savedClipboard !== null && savedClipboard.trim() !== '') {
    try {
      // base64 中转：直接 stdin 传文本会在 powershell 参数里被代码页改写。
      const b64 = Buffer.from(savedClipboard, 'utf8').toString('base64');
      execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($args[0])))', b64], { timeout: 10000, stdio: ['ignore', 'ignore', 'pipe'] });
      console.log('   . 原剪贴板文本已恢复');
    } catch { console.log('   . 原剪贴板恢复失败'); }
  }
  try { await worker.shutdown({ killMs: 3000 }); } catch { /* exit 覆盖 */ }
}
process.exitCode = failures.length === 0 ? 0 : 1;
