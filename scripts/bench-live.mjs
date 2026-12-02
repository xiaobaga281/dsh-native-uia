#!/usr/bin/env node
/**
 * Read-only live benchmark. Drives the production CuaWorker client exactly like
 * scripts/smoke.mjs does (spawn / JSON-lines framing / shutdown all live in
 * src/worker-client.js) and sends NOTHING but observations:
 *   ping, list_windows, snapshot (default args) ×5, find_text ×3, shutdown.
 * No act, no capture, no pointer/keyboard command, no mouse or touch of the desktop.
 *
 * stdout carries exactly ONE JSON line (the benchmark record); every diagnostic
 * goes to stderr, so `node scripts/bench-live.mjs 2>/dev/null` yields the record alone.
 */
import { CuaWorker, WorkerCommandError } from '../src/worker-client.js';

// 宿主/终端侧进程不算被测窗口：本脚本自身(node)、worker(powershell)、宿主应用。
const HOST_APP = /powershell|pwsh|cmd|node|conhost|windowsterminal|openconsole|zcode|koishi/i;
const WATCHDOG_MS = 60000;

const worker = new CuaWorker({ logger: (m) => console.error(`   . ${m}`) });
const t0 = Date.now();
const log = (m) => console.error(`[bench] ${m}`);

function percentile(sorted, p) {
  // 线性插值（与常见分位数定义一致）；调用前先升序排序。
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
const median = (arr) => percentile([...arr].sort((a, b) => a - b), 0.5);

// 硬性总时长闸门：超过 60s 视为卡死，清进程后以失败退出，绝不硬造数字。
let done = false;
const watchdog = setTimeout(() => {
  if (done) return;
  log(`超过 ${WATCHDOG_MS} ms 未完成，强制退出`);
  void worker.shutdown({ killMs: 2000 }).catch(() => {}).finally(() => process.exit(3));
}, WATCHDOG_MS);

async function main() {
  // 预热 = spawn + 握手（worker 冷启动约 1s 就绪），不计入采样。
  const ping = await worker.call('ping', {}, { timeoutMs: 30000 });
  log(`worker 就绪 (${Date.now() - t0} ms) powershell ${ping?.psVersion ?? '?'}`);

  const lw = await worker.call('list_windows', { onlyVisible: true }, { timeoutMs: 30000 });
  const all = lw.windows ?? [];
  log(`可见窗口 ${all.length} 个`);

  // 选窗：排除宿主/终端侧进程；优先前台窗口；选不出就退回任意可见窗口。
  const candidates = all.filter((w) => !HOST_APP.test(String(w.appName ?? '')));
  const pool = candidates.length > 0 ? candidates : all;
  if (pool.length === 0) throw new Error('list_windows 没有返回任何可见窗口，无法采样');
  const picked =
    pool.find((w) => w.isForeground === true && w.isMinimized !== true) ??
    pool.find((w) => w.isForeground === true) ??
    pool.find((w) => w.isMinimized !== true && (w.rect?.w ?? 0) > 0 && (w.rect?.h ?? 0) > 0) ??
    pool[0];
  log(`选中窗口 id=${picked.windowId} app=${picked.appName} fg=${picked.isForeground} title="${picked.title}"`);
  const windowId = picked.windowId;
  const windowLabel = String(picked.title ?? '').trim() !== ''
    ? String(picked.title).slice(0, 120)
    : `${picked.appName ?? ''}:${windowId}`;

  // 取针词：窗口标题里的一个常见字（有 CJK 取第一个汉字，否则取第一个字母/数字；
  // find_text 是大小写不敏感的字面包含匹配，见 worker/lib/08-command.ps1）。标题为空则从
  // 第一次 snapshot 的节点名里取，再取不到就失败退出——不造数字。
  let needle = '';
  const title = String(picked.title ?? '');
  const cjk = title.match(/[\u4e00-\u9fff]/);
  const ascii = title.match(/[A-Za-z0-9]/);
  if (cjk) needle = cjk[0];
  else if (ascii) needle = ascii[0].toLowerCase();

  const snaps = [];
  for (let i = 0; i < 5; i++) {
    const w0 = performance.now();
    const r = await worker.call('snapshot', { windowId }, { timeoutMs: 30000 });
    const wallMs = Math.round(performance.now() - w0);
    const nodeCount = r?.nodeCount ?? (Array.isArray(r?.nodes) ? r.nodes.length : 0);
    if (nodeCount === 0) throw new Error(`snapshot 第 ${i + 1} 次返回 0 节点，窗口树为空，无法采样`);
    snaps.push({
      msPerNode: Number(r.msPerNode),
      ms: Number.isFinite(Number(r.ms)) ? Number(r.ms) : wallMs, // 返回值自带耗时；缺失才退回墙钟
      nodeCount,
      wallMs,
      truncated: r.truncated === true,
      visited: r.visited,
      partialReason: r.partialReason ?? '',
    });
    log(`snapshot#${i + 1}: ${nodeCount} 节点, ms=${r.ms}, msPerNode=${r.msPerNode}, wall=${wallMs}ms, visited=${r.visited}${r.partialReason ? ', partial=' + r.partialReason : ''}`);
    if (needle === '') {
      const named = (r.nodes ?? []).find((n) => String(n.name ?? '').trim().length > 0);
      if (named) {
        const s = String(named.name).trim();
        const c = s.match(/[\u4e00-\u9fff]/) ?? s.match(/[A-Za-z0-9]/);
        if (c) needle = c[0].toLowerCase();
      }
    }
  }
  if (needle === '') throw new Error('标题与节点名都取不出针词，find_text 无法采样');

  // 一次性子树路径的节点数对照（评审⑤）：快照的 visited（全树遍历数，无 maxNodes 截断时）
  // 与 find_text 的 scanned（FindAll 全量数）应一致；FindAll(TrueCondition) 与 ControlViewWalker
  // 的节点集合是 provider 特定行为，这里只对照记录，不做硬断言。
  let nodesFull = 0;
  try {
    const full = await worker.call('snapshot', { windowId, maxNodes: 4000 }, { timeoutMs: 30000 });
    nodesFull = Number(full?.nodeCount ?? 0);
    log(`snapshot#full(maxNodes=4000): ${nodesFull} 节点, ms=${full?.ms}, msPerNode=${full?.msPerNode}, truncated=${full?.truncated}`);
  } catch (e) {
    log(`snapshot#full 失败（不影响主采样）: ${e?.message ?? e}`);
  }

  const findMs = [];
  let findMatches = 0;
  let findScanned = 0;
  for (let i = 0; i < 3; i++) {
    const w0 = performance.now();
    const r = await worker.call('find_text', { windowId, text: needle }, { timeoutMs: 30000 });
    findMs.push(Math.round(performance.now() - w0));
    findMatches = r?.count ?? 0;
    findScanned = r?.scanned ?? 0;
    log(`find_text#${i + 1} "${needle}": count=${r?.count} scanned=${r?.scanned} wall=${findMs[i]}ms`);
  }

  const record = {
    window: windowLabel,
    nodes: Math.round(median(snaps.map((s) => s.nodeCount))),
    msPerNodeP50: percentile(snaps.map((s) => s.msPerNode).sort((a, b) => a - b), 0.5),
    msPerNodeP95: percentile(snaps.map((s) => s.msPerNode).sort((a, b) => a - b), 0.95),
    snapshotMsP50: percentile(snaps.map((s) => s.ms).sort((a, b) => a - b), 0.5),
    findTextMsP50: percentile(findMs.slice().sort((a, b) => a - b), 0.5),
    // 一次性子树路径对照（见上方注释）
    nodesFull,
    visited: snaps[snaps.length - 1]?.visited,
    findScanned,
    partialReasons: [...new Set(snaps.map((s) => s.partialReason).filter((x) => x !== ''))],
    ts: new Date().toISOString(),
  };
  log(`针词="${needle}" find命中=${findMatches} snapshot截断=${snaps.some((s) => s.truncated)} 总时长=${Date.now() - t0}ms`);
  console.log(JSON.stringify(record)); // stdout 只有这一行
}

try {
  await main();
  done = true;
  process.exitCode = 0;
} catch (error) {
  done = true;
  const detail = error instanceof WorkerCommandError ? `${error.code}: ${error.message}` : String(error?.message ?? error);
  console.error(`[bench] 失败: ${detail}`);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  try { await worker.shutdown({ killMs: 5000 }); } catch { /* exit handler 已覆盖 */ }
}
