#!/usr/bin/env node
/**
 * 御屏多路虚拟鼠标 · 工具层真实端到端验收（不启动 DSH 宿主）
 * ---------------------------------------------------------------------------
 * 真实链路：
 *   fake ctx → 真实 registerYupingTools(ctx, deps) 注册的 computer_mouse.execute()
 *            → 真实 PointerHub
 *            → 真实 PointerHostClient
 *            → 真实 pointerhost.exe（原样复制到 %TEMP%，sha256 与原文件一致）
 *            → 真实 WinForms 窗口（scripts/pointer-host-window.ps1）
 *            → 真实按钮 Click 事件 / 窗口消息日志 / 真实 audit.jsonl。
 *
 * 覆盖：
 *   [a] Store 默认 multiPointer=false：computer_mouse 全部返回 [MULTI_POINTER_DISABLED]，
 *       且未授权、未写审计、未注册指针、未启动 pointerhost。
 *   [b] setMultiPointer(true)：create 经真实 cuaAccess.authorizeWindowRead 授权并绑定真窗口；
 *       返回 pointerId/colorName/colorIndex；click 到真实按钮中心 → 窗口日志出现
 *       `MouseDown/MouseUp`、WM_LBUTTONDOWN/UP 消息、工具文本 posted 提示、audit.jsonl 的
 *       pointerId/color/outcome 字段。
 *   [c] readOnly=true：click 返回 [READ_ONLY_MODE]，窗口没有新按钮事件/按钮消息，审计 blocked。
 *   [d] customApps 命中（powershell）：确认卡经 userQuestions.ask 送达；
 *       拒绝 → [USER_DENIED_HIGH_RISK] 且窗口无事件；允许本次 → 再次询问、放行并真实点击生效。
 *       customKeywords 命中应用名时同样确认并放行。
 *       仅命中窗口标题的 customKeywords：pointerhost 在 create 绑定时返回真实窗口标题，Hub 存入指针并交给守卫；
 *       [d3] 断言只靠标题关键词命中也会触发确认卡，拒绝时拦截。
 *   [e] 关闭多路：abortAll 取消在途长 click（返回 [CANCELLED]、补 WM_LBUTTONUP、审计 failed），
 *       注册表与 pendingCount 清零；之后工具返回 [MULTI_POINTER_DISABLED]；hub.dispose() 停止
 *       pointerhost（running=false、无进程残留）并取消事件订阅。
 *   [f] 清理：关闭窗口、释放工具注册、删除临时目录。
 *
 * 运行：node scripts/pointer-e2e.test.mjs
 *   - 约 10–20 秒；只启动临时 WinForms 窗口与 pointerhost 副本，不启动 DSH 宿主。
 *   - 必须从 %TEMP% 启动 pointerhost 副本：DSH 文件沙箱从工作区路径启动的 exe 可能带 Low
 *     integrity token，而 WinForms 窗口是 Medium，UIPI 会让 PostMessage 返回 ERROR_ACCESS_DENIED(5)。
 *     复制不改动任何字节，并在启动前校验 sha256 一致。
 *   - 设 POINTER_E2E_KEEP=1 可在结束后保留临时目录用于排查。
 *   - src/worker 其他文件均不修改；本测试只断言真实工具链的对外行为。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { runInNewContext } from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Use the real installed DSH compiler when launched by the packaged Electron-as-Node.
// A plain Node run without the host package covers native delivery, not schema compatibility.
const useRealToolCompiler = process.env.DSH_UIA_QA_REAL_TOOLS === '1';
if (useRealToolCompiler) {
  const { installInstalledToolsResolver } = await import('./pointer-schema-rc4.test.mjs');
  await installInstalledToolsResolver(process.env.DSH_UIA_QA_ASAR);
} else {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-tools') return { shortCircuit: true, url: 'dsh-stub://tools-e2e' };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'dsh-stub://tools-e2e') {
        return { shortCircuit: true, format: 'module', source: 'export function defineTool(def) { return def; }' };
      }
      return nextLoad(url, context);
    },
  });
}

const { Store } = await import('../src/state.js');
const { AuditLog } = await import('../src/audit.js');
const { PointerHub } = await import('../src/pointers/hub.js');
const { PointerHostClient } = await import('../src/pointers/host-client.js');
const { POINTER_COLORS } = await import('../src/pointers/colors.js');
const { registerYupingTools } = await import('./tool-catalog-fixture.mjs');
const { classifyPointerRequest, clearSessionApprovals } = await import('../src/guard.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WINDOW_SCRIPT = path.join(ROOT, 'scripts', 'pointer-host-window.ps1');
const BUILT_EXE = path.join(ROOT, 'worker', 'bin', 'pointerhost.exe');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pointer-e2e-'));
const DATA_DIR = path.join(TMP, 'data');
const AUDIT_PATH = path.join(DATA_DIR, 'audit.jsonl');
// 短且唯一的进程名（<=15 字符）：题名用于 tasklist 过滤，避免与其他 pointerhost 测试混淆。
const HOST_EXE_NAME = `phe2e_${crypto.randomBytes(2).toString('hex')}.exe`;
const HOST_EXE_COPY = path.join(TMP, HOST_EXE_NAME);
const WINDOW_TITLE = 'E2E 指针测试';
const AGENT_ID = 'session-e2e';
const APP_HANDLE = 'app-e2e';
const IDENTITY = {
  id: APP_HANDLE,
  name: '指针测试窗口',
  // 临时 WinForms 窗口确实由 Windows PowerShell 5.1 承载；这个身份既是授权 stub，也是
  // customApps:['powershell'] 应命中的真实可执行文件。
  executablePath: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
const failures = [];
const observations = [];

function formatError(error) {
  return String(error?.stack ?? error).split('\n').slice(0, 10).join('\n     ');
}

async function step(name, fn) {
  const t0 = performance.now();
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}（${Math.round(performance.now() - t0)} ms）`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ❌ ${name}\n     ${formatError(error)}`);
    throw error;
  }
}

async function waitUntil(predicate, timeoutMs = 2000, intervalMs = 25) {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - start >= timeoutMs) return false;
    await sleep(intervalMs);
  }
}


/** Optional: run the packaged rc.4 scheduler and classifier, without starting a DSH profile. */
async function installedScheduler(archive) {
  if (!archive) return null;
  if (useRealToolCompiler) {
    const pipeline = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'pipeline.js');
    const { executeToolBatch, ToolExecutionPipeline } = await import(pathToFileURL(pipeline).href);
    assert.equal(typeof executeToolBatch, 'function');
    assert.equal(typeof ToolExecutionPipeline.prototype.executionMode, 'function');
    return { run: executeToolBatch, executionMode: ToolExecutionPipeline.prototype.executionMode, version: '0.3.0-rc.4' };
  }
  const fd = fs.openSync(archive, 'r');
  try {
    const head = Buffer.alloc(16);
    assert.equal(fs.readSync(fd, head, 0, 16, 0), 16);
    const length = head.readUInt32LE(12);
    assert.ok(length > 0 && length < 32 * 1024 * 1024, 'invalid ASAR header length');
    const header = Buffer.alloc(length);
    assert.equal(fs.readSync(fd, header, 0, length, 16), length);
    const packageFiles = JSON.parse(header.toString()).files.dsh.files.node_modules.files['@deepseek-ai'].files['dsh-tools'].files;
    const read = (entry) => {
      assert.ok(entry.offset !== undefined && entry.size < 2 * 1024 * 1024);
      const raw = Buffer.alloc(entry.size);
      const offset = 8 + head.readUInt32LE(4) + Number(entry.offset);
      assert.equal(fs.readSync(fd, raw, 0, raw.length, offset), raw.length);
      return raw.toString('utf8');
    };
    const version = JSON.parse(read(packageFiles['package.json'])).version;
    assert.equal(version, '0.3.0-rc.4', 'scheduler fixture is pinned to rc.4');
    const source = read(packageFiles.lib.files['shared-DQyaYz78.js']);
    const start = source.indexOf('async function executeToolBatch(');
    const end = source.indexOf('//#endregion', start);
    const classifier = source.indexOf('executionMode(exec) {');
    const classifierEnd = source.indexOf('\n\tcreateExecution(exec) {', classifier);
    assert.ok(start >= 0 && end > start && classifier >= 0 && classifierEnd > classifier);
    const scheduler = runInNewContext(source.slice(start, end)
      + '\n({ run: executeToolBatch, ' + source.slice(classifier, classifierEnd) + ' })', {
      assertNever: () => { throw new Error('unexpected DSH scheduler result'); },
      TOOL_ABORTED_BEFORE_DISPATCH: 'TOOL_ABORTED_BEFORE_DISPATCH',
      ToolBatchExecutionError: class extends Error {
        constructor(error) { super(error.message, { cause: error }); }
      },
    });
    return { ...scheduler, version };
  } finally {
    fs.closeSync(fd);
  }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function waitExit(proc, timeoutMs) {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode) return resolve({ code: proc.exitCode, signal: proc.signalCode });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(null);
    }, timeoutMs);
    proc.once('exit', (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

// ---------------------------------------------------------------------------
// 真实 WinForms 窗口（复用 pointer-host-window.ps1 的控件与日志格式）
// ---------------------------------------------------------------------------
function parseWindowLog(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const t = Number(cols[0]);
    if (cols[1] === 'msg') {
      out.push({
        t,
        kind: 'msg',
        control: cols[2],
        msg: parseInt(cols[3], 16),
        x: Number(cols[4]),
        y: Number(cols[5]),
        wparam: Number(cols[6]),
      });
    } else if (cols[1] === 'event') {
      out.push({ t, kind: 'event', type: cols[2], detail: cols.slice(3).join('\t') });
    }
  }
  return out;
}

class TestWindow {
  constructor(title, ordinal = 0) {
    this.title = title;
    this.logPath = path.join(TMP, 'window-' + ordinal + '.log');
    this.infoPath = path.join(TMP, 'window-' + ordinal + '.info.json');
    this.stopPath = path.join(TMP, 'window-' + ordinal + '.stop');
    this.titlePath = path.join(TMP, 'window-' + ordinal + '.title');
    this.stderr = '';
    this.info = null;
    this.proc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-STA',
      ...(process.env.YUPING_QA_EXPECTED_DESKTOP ? [] : ['-ExecutionPolicy', 'Bypass']), '-File', WINDOW_SCRIPT,
      '-Title', title,
      '-LogPath', this.logPath,
      '-InfoPath', this.infoPath,
      '-StopFile', this.stopPath,
      '-TitleFile', this.titlePath,
      '-X', String(140 + ordinal * 40), '-Y', '140', '-Width', '640', '-Height', '440',
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-4000); });
  }

  async ready(timeoutMs = 25000) {
    const start = Date.now();
    while (!fs.existsSync(this.infoPath + '.ready')) {
      if (this.proc.exitCode !== null) {
        throw new Error(`WinForms 窗口进程提前退出 code=${this.proc.exitCode}；stderr=${this.stderr}`);
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`等待 WinForms 窗口就绪超时（${timeoutMs}ms）；stderr=${this.stderr}`);
      }
      await sleep(40);
    }
    await sleep(80);
    this.info = JSON.parse(fs.readFileSync(this.infoPath, 'utf8'));
    return this;
  }

  async rename(title) {
    fs.writeFileSync(this.titlePath, title, 'utf8');
    assert.ok(await waitUntil(() => !fs.existsSync(this.titlePath)), '测试窗口应更新其标题');
  }

  logText() {
    try { return fs.readFileSync(this.logPath, 'utf8'); } catch { return ''; }
  }

  readLog() {
    return parseWindowLog(this.logText());
  }

  async close() {
    try { fs.writeFileSync(this.stopPath, 'stop'); } catch { /* 可能已经退出 */ }
    const exited = await waitExit(this.proc, 4000);
    if (!exited) {
      try { this.proc.kill(); } catch { /* ignore */ }
      await waitExit(this.proc, 2000);
    }
  }
}

// WinForms Button.Click/CheckedChanged depend on an internal press state machine that does not
// reliably engage for background-posted messages; the controls' own MouseDown/MouseUp handlers
// (logged by scripts/pointer-host-window.ps1) are the deterministic signal that a posted click
// reached the real control. A 'delivered click' is one down event on btnClick.
const countClicks = (log) => log.filter((e) => e.kind === 'event' && e.type === 'down' && e.detail === 'btnClick').length;
const countButtonMessages = (log, control = 'btnClick') => log.filter(
  (e) => e.kind === 'msg' && e.control === control && e.msg >= 0x0201 && e.msg <= 0x0209,
).length;
const countButtonMessage = (log, msg, control = 'btnClick') => log.filter(
  (e) => e.kind === 'msg' && e.control === control && e.msg === msg,
).length;
const buttonMessagesOf = (log, control = 'btnClick') => log.filter(
  (e) => e.kind === 'msg' && e.control === control && e.msg >= 0x0201 && e.msg <= 0x0209,
).map((e) => e.msg);

// ---------------------------------------------------------------------------
// pointerhost 副本进程检查（按唯一 exe 名）
// ---------------------------------------------------------------------------
function listHostProcesses() {
  let out = '';
  try {
    out = execFileSync('tasklist.exe', ['/FI', `IMAGENAME eq ${HOST_EXE_NAME}`, '/NH', '/FO', 'CSV'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
  } catch {
    return [];
  }
  const pids = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (m && m[1].toLowerCase() === HOST_EXE_NAME.toLowerCase()) pids.push(Number(m[2]));
  }
  return pids;
}

// ---------------------------------------------------------------------------
// 真实 audit.jsonl 读取（不依赖 AuditLog 内存副本）
// ---------------------------------------------------------------------------
function readAudit() {
  let text;
  try {
    text = fs.readFileSync(AUDIT_PATH, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------------------
// fake ctx / 可控确认卡
// ---------------------------------------------------------------------------
function makeFakeCtx({ cuaAccess, userQuestions }) {
  const registered = [];
  const byName = new Map();
  const prompts = [];
  const handlers = new Map();
  return {
    _registered: registered,
    _prompts: prompts,
    _handlers: handlers,
    tools: {
      register(def) {
        registered.push(def);
        byName.set(def.name, def);
        return () => {
          if (byName.get(def.name) === def) byName.delete(def.name);
        };
      },
    },
    systemPrompt: {
      section(def) {
        prompts.push(def);
        return () => {
          const i = prompts.indexOf(def);
          if (i >= 0) prompts.splice(i, 1);
        };
      },
    },
    get(name) {
      if (name === 'cuaAccess') return cuaAccess;
      if (name === 'userQuestions') return userQuestions;
      return undefined;
    },
    on(name, handler) {
      let set = handlers.get(name);
      if (!set) {
        set = new Set();
        handlers.set(name, set);
      }
      set.add(handler);
      return () => { set.delete(handler); };
    },
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
let exitCode = 0;
let window = null;
const auxiliaries = [];
let hostClient = null;
let hub = null;
let disposeTools = null;
let ctx = null;
const startedAt = performance.now();

try {
  assert.ok(fs.existsSync(BUILT_EXE), `缺少真实 pointerhost.exe：${BUILT_EXE}（请先运行 worker/bin/build-pointerhost.ps1）`);
  assert.ok(fs.existsSync(WINDOW_SCRIPT), `缺少窗口脚本：${WINDOW_SCRIPT}`);
  assert.ok(fs.existsSync(IDENTITY.executablePath), `powershell.exe 不存在：${IDENTITY.executablePath}`);

  console.log('御屏 computer_mouse 工具层端到端（真实 pointerhost.exe → 真实 WinForms 窗口）');
  console.log('参数编译：' + (useRealToolCompiler ? '安装包内原版 DSH defineTool' : '此前兼容的替身，仅验证原生投递'));
  console.log(`临时目录: ${TMP}`);
  fs.copyFileSync(BUILT_EXE, HOST_EXE_COPY);
  const builtHash = sha256File(BUILT_EXE);
  const copyHash = sha256File(HOST_EXE_COPY);
  assert.equal(copyHash, builtHash, 'pointerhost 副本 sha256 必须与原文件一致');
  assert.equal(fs.statSync(HOST_EXE_COPY).size, fs.statSync(BUILT_EXE).size, '副本大小一致');
  console.log(`pointerhost 原样副本: ${HOST_EXE_NAME} sha256=${copyHash} (${fs.statSync(BUILT_EXE).size} bytes)`);

  window = new TestWindow(WINDOW_TITLE);
  await window.ready(25000);
  console.log(`WinForms 窗口就绪: hwnd=${window.info.hwnd} pid=${window.info.pid} title="${WINDOW_TITLE}" rect=${JSON.stringify(window.info.rect)}`);
  assert.equal(window.info.rect.w, 640, '窗口宽度应为 640（DPI aware 物理像素）');
  assert.equal(window.info.rect.h, 440, '窗口高度应为 440（DPI aware 物理像素）');
  assert.ok(window.info.controls?.btnClick, '窗口应暴露 btnClick 控件信息');
  assert.equal(window.readLog().length, 0, '窗口初始日志应为空');

  // ---- 装配：fake ctx + 真实 Store / AuditLog / PointerHostClient / PointerHub ----
  const authCalls = [];
  const deniedApps = new Set();
  let authOverride;
  const cuaAccess = {
    async authorizeWindowRead(agentId, appHandle, windowId) {
      authCalls.push({ agentId, appHandle, windowId });
      if (deniedApps.has(appHandle) || (authOverride && !(await authOverride(appHandle)))) return null;
      return appHandle === APP_HANDLE ? IDENTITY : { ...IDENTITY, id: appHandle };
    },
  };
  const askLog = [];
  let answerForAsk = '拒绝';
  const userQuestions = {
    asks: askLog,
    async ask(request) {
      askLog.push(request);
      return { answers: [{ selected: [answerForAsk] }] };
    },
  };
  ctx = makeFakeCtx({ cuaAccess, userQuestions });

  const store = new Store();
  assert.equal(store.multiPointer, false, '真实 Store 默认 multiPointer=false');
  // 隔离当前进程可能继承的环境变量：只读由本测试显式切换。
  store.setReadOnly(false);
  store.setCustomGuard({ keywords: [], apps: [] });
  assert.equal(store.readOnly, false, '测试基线 readOnly=false');

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const audit = new AuditLog(DATA_DIR, { fileName: 'audit.jsonl' });
  assert.equal(audit.file, AUDIT_PATH, '真实 AuditLog 应指向临时 audit.jsonl');

  const logs = [];
  const logger = (message, level = 'info') => {
    logs.push({ message: String(message ?? ''), level: String(level ?? '') });
  };
  hostClient = new PointerHostClient({ exePath: HOST_EXE_COPY, logger, timeoutMs: 8000 });
  const writeEvents = [];
  hub = new PointerHub(ctx, {
    store,
    audit,
    logger,
    exePath: HOST_EXE_COPY,
    isHalted: () => false,
    windowQueueMs: 900,
    onWriteStart: ({ action, pointer }) => writeEvents.push({ type: 'start', action, pointerId: pointer.pointerId }),
    onWriteEnd: ({ action, pointer }) => writeEvents.push({ type: 'end', action, pointerId: pointer.pointerId }),
    host: hostClient,
  });
  assert.equal(hub.host, hostClient, 'PointerHub 应注入真实 PointerHostClient 实例');
  assert.equal(hostClient.running, false, '装配后 pointerhost 应仍是懒启动（未运行）');

  // 最小 notes/recipes stub 只供 system prompt 的 promptSummary 可选调用；vision/activity/
  // stateCache 在这些工具注册时只被闭包捕获，不会在 computer_mouse 路径上被调用。
  disposeTools = registerYupingTools(ctx, {
    vision: undefined,
    store,
    activity: undefined,
    notes: { promptSummary: () => '' },
    recipes: { promptSummary: () => '' },
    dataDir: DATA_DIR,
    stateCache: undefined,
    audit,
    pointers: hub,
  });
  assert.equal(typeof disposeTools, 'function', 'registerYupingTools 应返回统一 disposer');
  const mouse = ctx._registered.find((tool) => tool.name === 'computer_mouse');
  assert.ok(mouse && typeof mouse.execute === 'function', 'registerYupingTools 应在真实装配中注册 computer_mouse');
  assert.equal(ctx._registered.filter((tool) => tool.name === 'computer_mouse').length, 1, 'computer_mouse 只应注册一次');
  assert.ok(ctx._registered.some((tool) => tool.name === 'computer_parse'), 'registerYupingTools 其他工具也应被注册');
  assert.equal(ctx._prompts.length, 1, '应注册 1 段御屏系统提示');
  assert.ok(!ctx._prompts[0].text().includes('computer_mouse'), 'multiPointer 关闭时系统提示不应提及 computer_mouse');
  const attachResult = hub.attach();
  assert.equal(attachResult.length, 4, 'hub.attach 应订阅 4 个事件');
  for (const name of ['cua/operation-submit', 'cua/operation-prepare', 'session/event', 'agent/disposed']) {
    assert.equal(ctx._handlers.get(name)?.size ?? 0, 1, `hub.attach 应订阅 ${name}`);
  }

  const execution = { agent: { id: AGENT_ID }, signal: new AbortController().signal };
  const callMouse = async (args, signal = execution.signal) => mouse.execute(args, { ...execution, signal });
  let pointerId = '';
  let colorName = '';
  let clickX = 0;
  let clickY = 0;

  // ---- [a] 开关关闭（Store 默认值） ----
  await step('[a] multiPointer=false：computer_mouse 返回 [MULTI_POINTER_DISABLED]，pointerhost 未启动、未授权/未审计/无指针', async () => {
    assert.equal(store.multiPointer, false, '真实 Store 的 multiPointer 初始应为 false');
    assert.equal(hostClient.running, false, '关闭时 hostClient 不应运行');
    assert.equal(listHostProcesses().length, 0, '关闭时不应存在 pointerhost 副本进程');
    const authBefore = authCalls.length;
    const auditBefore = readAudit().length;
    const out = await callMouse({ action: 'create', appHandle: APP_HANDLE, windowId: window.info.hwnd });
    assert.match(out, /^\[MULTI_POINTER_DISABLED\]/, `关闭时 create 应返回 [MULTI_POINTER_DISABLED]，实际：${out}`);
    assert.match(out, /多路虚拟鼠标未开启/, '应给出中文关闭提示');
    assert.equal(authCalls.length, authBefore, '关闭门禁应先于授权检查，不应调用 authorizeWindowRead');
    assert.equal(readAudit().length, auditBefore, '关闭时不应写审计');
    assert.equal(hub.registry.listAll().length, 0, '关闭时不应分配指针');
    assert.equal(hub.pendingCount(), 0, '关闭时 pendingCount 应为 0');
    assert.equal(hostClient.running, false, '关闭时 pointerhost 仍不应运行');
    assert.equal(listHostProcesses().length, 0, '关闭时不应启动 pointerhost 进程');
  });

  await step('[预热] 按需激活后复用同一助手，无绑定、无输入，退出后释放', async () => {
    const warmStore = new Store();
    warmStore.setMultiPointer(true);
    warmStore.setReadOnly(false);
    const warmHub = new PointerHub(ctx, {store:warmStore, exePath:HOST_EXE_COPY, logger});
    const before = window.readLog().length;
    try {
      warmHub.attach();
      warmHub.preparePointerTurn(AGENT_ID);
      warmHub.preparePointerTurn(AGENT_ID);
      assert.equal(warmHub.host.running, false);
      assert.ok(await waitUntil(()=>warmHub.host.running,3000));
      const pid = await warmHub.host.ensureReady();
      assert.deepEqual(listHostProcesses(),[pid]);
      assert.equal(warmHub.visualStatus().warmups,1);
      assert.equal(warmHub.registry.listAll().length,0);
      assert.equal(window.readLog().length,before);
    } finally { await warmHub.dispose(); }
    assert.ok(await waitUntil(()=>listHostProcesses().length===0,2500));
  });

  // ---- [b] 开启 → create → click 真实按钮 ----
  await step('[b] 两窗冷启动同时 create → 点击生效，记录消息已投递', async () => {
    assert.equal(store.setMultiPointer(true), true, 'Store.setMultiPointer(true) 应成功');
    assert.equal(store.multiPointer, true, 'store.multiPointer 应已开启');
    assert.ok(ctx._prompts[0].text({scope:execution.agent}).includes('computer_mouse'), '测试作用域已选择该工具且开关开启时，应有 computer_mouse 指引');
    assert.equal(hostClient.running, false, '仅开开关尚未调用工具时 pointerhost 仍应懒启动');

    const authBefore = authCalls.length;
    const auditBeforeCreate = readAudit().length;
    const second = new TestWindow('E2E 独立窗口 B', 1);
    auxiliaries.push(second);
    await second.ready();
    const [createOut, secondOut] = await Promise.all([
      callMouse({ action: 'create', appHandle: APP_HANDLE, windowId: window.info.hwnd }),
      callMouse({ action: 'create', appHandle: 'app-e2e-b', windowId: second.info.hwnd }),
    ]);
    const secondId = secondOut.match(/pointerId=(mp_[0-9a-f]{8})/)?.[1];
    assert.ok(secondId, '第二个窗口必须共用完整握手：' + secondOut);
    assert.match(createOut, /^已创建虚拟鼠标：/, `create 应成功，实际：${createOut}`);
    const match = createOut.match(/pointerId=(mp_[0-9a-f]{8})，colorName=([a-z]+)，colorIndex=(\d+)，windowId=(\d+)/);
    assert.ok(match, `create 成功文本应含 pointerId/colorName/colorIndex/windowId，实际：${createOut}`);
    pointerId = match[1];
    colorName = match[2];
    const colorIndex = Number(match[3]);
    assert.ok(POINTER_COLORS.some((c) => c.name === colorName), `colorName 应来自 8 色板，实际：${colorName}`);
    assert.equal(POINTER_COLORS[colorIndex]?.name, colorName, 'colorName 应与 colorIndex 对应');
    assert.equal(match[4], String(window.info.hwnd), 'create 返回的 windowId 应为真实窗口 hwnd');
    assert.equal(authCalls.length, authBefore + 4, '两个指针分别在绑定前后复核授权');
    const auth = authCalls.slice(authBefore).find((call) => call.appHandle === APP_HANDLE);
    assert.deepEqual(auth, { agentId: AGENT_ID, appHandle: APP_HANDLE, windowId: String(window.info.hwnd) }, '授权参数应为当前会话/appHandle/真实 windowId');
    assert.equal(hostClient.running, true, 'create 成功后真实 PointerHostClient 应已启动 pointerhost');
    assert.ok(await waitUntil(() => listHostProcesses().length === 1, 1500), 'create 成功后应有且仅有 1 个 pointerhost 副本进程');
    const hostPidsNow = listHostProcesses();
    assert.equal(hostPidsNow.length, 1, '运行中的 pointerhost 副本进程数应为 1');

    assert.ok(fs.existsSync(AUDIT_PATH), '真实 AuditLog 应写出 audit.jsonl');
    const createdAudits = readAudit().slice(auditBeforeCreate).filter((e) => e.method === 'computer_mouse' && e.params?.action === 'create' && e.outcome === 'created');
    assert.equal(createdAudits.length, 2, '两个窗口分别记下创建成功');
    const created = createdAudits.find((entry) => entry.pointerId === pointerId);
    assert.ok(created, '主测试窗口创建审计存在');
    assert.equal(created.agentId, AGENT_ID, 'create 审计 agentId 应为 session-e2e');
    assert.equal(created.pointerId, pointerId, 'create 审计应带 pointerId');
    assert.equal(created.color, colorName, 'create 审计应带 color');
    assert.equal(created.decision, 'allowed', 'create 审计 decision 应为 allowed');
    assert.equal(created.windowId, String(window.info.hwnd), 'create 审计应带 windowId');

    const button = window.info.controls.btnClick;
    clickX = button.sx - window.info.rect.x;
    clickY = button.sy - window.info.rect.y;
    assert.ok(clickX > 0 && clickY > 0 && clickX < window.info.rect.w && clickY < window.info.rect.h,
      `按钮中心应转换为窗口局部物理像素且在窗口内，实际：(${clickX},${clickY})，窗口=${window.info.rect.w}x${window.info.rect.h}`);

    const clicksBefore = countClicks(window.readLog());
    const logLinesBefore = window.readLog().length;
    const auditBeforeClick = readAudit().length;
    const writesBefore = writeEvents.length;
    const clickOut = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY, holdMs: 40 });
    assert.match(clickOut, /^computer_mouse click 已提交：/, `click 应成功，实际：${clickOut}`);
    assert.ok(clickOut.includes(`pointerId=${pointerId}`), 'click 文本应包含 pointerId');
    assert.ok(clickOut.includes(`colorName=${colorName}`), 'click 文本应包含 colorName');
    assert.ok(clickOut.includes(`position=(${clickX},${clickY})`), 'click 文本应包含窗口局部 position');
    assert.ok(clickOut.includes('posted=true'), 'click 文本应显示 posted=true');
    assert.ok(clickOut.includes('messages=3'), '单击应返回 messages=3（move+down+up）');
    assert.ok(
      /posted=true.*已投递.*不代表控件已响应.*(复核|重新观察)/.test(clickOut),
      'click 文本应带 posted 提示（投递≠控件已响应）',
    );
    assert.ok(
      await waitUntil(() => countClicks(window.readLog()) === clicksBefore + 1, 2500),
      `窗口日志应新增 MouseDown/MouseUp；实际点击事件 ${countClicks(window.readLog())}（前 ${clicksBefore}）；窗口日志尾部：${JSON.stringify(window.readLog().slice(-8))}`,
    );
    const fresh = window.readLog().slice(logLinesBefore);
    const btnCore = buttonMessagesOf(fresh);
    assert.ok(btnCore.includes(0x0201) && btnCore.includes(0x0202), `新按钮日志应含 WM_LBUTTONDOWN(0x0201)/WM_LBUTTONUP(0x0202)，实际：${btnCore.map((m) => '0x' + m.toString(16)).join(',')}`);
    assert.ok(fresh.some((e) => e.kind === 'msg' && e.control === 'btnClick' && e.msg === 0x0200), '新日志应含发给 btnClick 的 WM_MOUSEMOVE(前导)');

    const addedAudits = readAudit().slice(auditBeforeClick);
    const posted = addedAudits.find((e) => e.method === 'computer_mouse' && e.params?.action === 'click' && e.outcome === 'dispatched');
    assert.ok(posted, `audit.jsonl 应新增 click/dispatched 记录，实际新增：${JSON.stringify(addedAudits)}`);
    assert.equal(posted.decision, 'allowed', 'click/dispatched 审计 decision=allowed');
    assert.equal(posted.pointerId, pointerId, 'click 审计应带 pointerId');
    assert.equal(posted.color, colorName, 'click 审计应带 color');
    assert.equal(posted.outcome, 'dispatched', 'click 审计 outcome=dispatched');
    assert.equal(posted.agentId, AGENT_ID, 'click 审计 agentId=session-e2e');
    assert.equal(posted.windowId, String(window.info.hwnd), 'click 审计 windowId 应为真实 hwnd');
    assert.equal(posted.params.x, clickX, 'click 审计 params.x 应为点击坐标');
    assert.equal(posted.params.y, clickY, 'click 审计 params.y 应为点击坐标');
    assert.deepEqual(writeEvents.slice(writesBefore), [
      { type: 'start', action: 'click', pointerId },
      { type: 'end', action: 'click', pointerId },
    ], '成功 click 应触发一次 onWriteStart → onWriteEnd');
    assert.equal(hub.pendingCount(), 0, 'click 完成后 pendingCount 应归零');
    assert.match(await callMouse({ action: 'close', pointerId: secondId }), /关闭/);
  });

  // ---- [c] readOnly 拦截 ----
  await step('[c] readOnly=true：click 返回 [READ_ONLY_MODE]，无新窗口按钮事件/消息，审计 blocked 且带 pointerId/color/outcome', async () => {
    store.setReadOnly(true);
    try {
      assert.equal(store.readOnly, true, '测试前置：store.readOnly 应为 true');
      const clicksBefore = countClicks(window.readLog());
      const buttonMsgsBefore = countButtonMessages(window.readLog());
      const logLinesBefore = window.readLog().length;
      const auditBefore = readAudit().length;
      const writesBefore = writeEvents.length;
      const queuedBefore = hub.pendingCount();
      const out = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
      assert.match(out, /^\[READ_ONLY_MODE\]/, `只读模式 click 应返回 [READ_ONLY_MODE]，实际：${out}`);
      assert.match(out, /只读观察模式/, '只读错误文案应包含中文说明');
      await sleep(180);
      const afterLog = window.readLog();
      assert.equal(countClicks(afterLog), clicksBefore, '只读模式不得新增 MouseDown 事件');
      assert.equal(countButtonMessages(afterLog), buttonMsgsBefore, '只读模式不得新增任何按钮窗口消息');
      assert.equal(afterLog.length, logLinesBefore, '只读模式不应有任何新增鼠标日志，实际新增：' + JSON.stringify(afterLog.slice(logLinesBefore)));
      assert.equal(writeEvents.length, writesBefore, '只读模式不应进入 onWriteStart/onWriteEnd');
      assert.equal(hub.pendingCount(), queuedBefore, '只读拦截后 pendingCount 不应遗留');
      const blocked = readAudit().slice(auditBefore).find((e) => e.code === 'READ_ONLY_MODE' && e.params?.action === 'click');
      assert.ok(blocked, 'audit.jsonl 应新增 READ_ONLY_MODE blocked 记录');
      assert.equal(blocked.decision, 'blocked', '只读审计 decision=blocked');
      assert.equal(blocked.outcome, 'blocked', '只读审计 outcome=blocked');
      assert.equal(blocked.method, 'computer_mouse', '只读审计 method=computer_mouse');
      assert.equal(blocked.pointerId, pointerId, '只读审计应带 pointerId');
      assert.equal(blocked.color, colorName, '只读审计应带 color');
      assert.equal(blocked.agentId, AGENT_ID, '只读审计 agentId=session-e2e');
      assert.equal(blocked.windowId, String(window.info.hwnd), '只读审计 windowId 应为真实 hwnd');
    } finally {
      store.setReadOnly(false);
    }
    assert.equal(store.readOnly, false, '测试收尾：store.readOnly 应恢复 false');
  });

  // ---- [d1] customApps 命中 → 确认卡拒绝/允许 ----
  await step('[d1] customApps 命中 powershell → userQuestions.ask 收到确认卡；拒绝 [USER_DENIED_HIGH_RISK] 无事件；允许本次后真实点击生效', async () => {
    store.setCustomGuard({ apps: ['powershell'] });
    assert.deepEqual(store.customApps, ['powershell'], '测试前置：customApps 应包含 powershell');
    const ask0 = userQuestions.asks.length;

    answerForAsk = '拒绝';
    const clicksBefore = countClicks(window.readLog());
    const buttonMsgsBefore = countButtonMessages(window.readLog());
    const logLinesBefore = window.readLog().length;
    const auditBeforeDeny = readAudit().length;
    const writesBefore = writeEvents.length;
    const deniedOut = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
    assert.equal(userQuestions.asks.length, ask0 + 1, 'customApps 命中时 userQuestions.ask 应被调用 1 次');
    const ask = userQuestions.asks.at(-1);
    assert.equal(ask.questions?.length, 1, '确认卡应只有 1 个问题');
    assert.equal(ask.questions[0].header, '高危操作确认', '确认卡 header 应为「高危操作确认」');
    assert.match(ask.questions[0].question, /操控受保护敏感应用/, `确认卡文案应指出命中受保护应用，实际：${ask.questions[0].question}`);
    assert.deepEqual(ask.questions[0].options.map((o) => o.label), ['允许本次操作', '拒绝', '本会话允许此类操作', '本会话拒绝此类操作'], '确认卡应符合 rc.4 四项契约');
    assert.equal(ask.agent?.id, AGENT_ID, '确认卡应带当前执行 agent');
    assert.match(deniedOut, /^\[USER_DENIED_HIGH_RISK\]/, `拒绝后应返回 [USER_DENIED_HIGH_RISK]，实际：${deniedOut}`);
    assert.match(deniedOut, /用户已拒绝高危操作/, '拒绝错误应包含中文拒绝说明');
    await sleep(180);
    const afterDeny = window.readLog();
    assert.equal(countClicks(afterDeny), clicksBefore, '拒绝后不得新增 MouseDown');
    assert.equal(countButtonMessages(afterDeny), buttonMsgsBefore, '拒绝后不得新增按钮窗口消息');
    assert.equal(afterDeny.length, logLinesBefore, '拒绝后窗口日志不应有任何新增，实际新增：' + JSON.stringify(afterDeny.slice(logLinesBefore)));
    assert.equal(writeEvents.length, writesBefore, '拒绝后不应进入 onWriteStart/onWriteEnd');
    assert.equal(hub.pendingCount(), 0, '拒绝后 pendingCount 应为 0');
    const deniedAudit = readAudit().slice(auditBeforeDeny).find((e) => e.code === 'USER_DENIED_HIGH_RISK' && e.params?.action === 'click');
    assert.ok(deniedAudit, '拒绝后 audit.jsonl 应新增 USER_DENIED_HIGH_RISK 记录');
    assert.equal(deniedAudit.decision, 'blocked', '拒绝审计 decision=blocked');
    assert.equal(deniedAudit.outcome, 'blocked', '拒绝审计 outcome=blocked');
    assert.equal(deniedAudit.pointerId, pointerId, '拒绝审计应带 pointerId');
    assert.equal(deniedAudit.color, colorName, '拒绝审计应带 color');
    assert.equal(deniedAudit.method, 'computer_mouse', '拒绝审计 method=computer_mouse');

    // 允许本次操作：应再次询问（一次性放行，不写会话授权）并真正送达窗口
    answerForAsk = '允许本次操作';
    const ask1 = userQuestions.asks.length;
    const clicksBeforeAllow = countClicks(window.readLog());
    const logLinesBeforeAllow = window.readLog().length;
    const auditBeforeAllow = readAudit().length;
    const allowOut = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
    assert.equal(userQuestions.asks.length, ask1 + 1, '「允许本次操作」后同一次调用应已完成第二次确认卡询问');
    assert.match(allowOut, /^computer_mouse click 已提交：/, `允许后 click 应成功，实际：${allowOut}`);
    assert.ok(allowOut.includes('posted=true'), '允许后应显示 posted=true');
    assert.ok(
      await waitUntil(() => countClicks(window.readLog()) === clicksBeforeAllow + 1, 2500),
      `允许本次后窗口日志应新增 MouseDown/MouseUp；窗口日志尾部：${JSON.stringify(window.readLog().slice(-8))}`,
    );
    const freshAllow = window.readLog().slice(logLinesBeforeAllow);
    const allowCore = buttonMessagesOf(freshAllow);
    assert.ok(allowCore.includes(0x0201) && allowCore.includes(0x0202), '允许后的点击应产生 WM_LBUTTONDOWN/UP');
    const allowedAudit = readAudit().slice(auditBeforeAllow).find((e) => e.params?.action === 'click' && e.outcome === 'dispatched');
    assert.ok(allowedAudit, '允许后 audit.jsonl 应新增 click/dispatched 记录');
    assert.equal(allowedAudit.decision, 'allowed', '允许后审计 decision=allowed');
    assert.equal(allowedAudit.outcome, 'dispatched', '允许后审计 outcome=dispatched');
    assert.equal(allowedAudit.pointerId, pointerId, '允许后审计应带 pointerId');
    assert.equal(allowedAudit.color, colorName, '允许后审计应带 color');
    assert.equal(hub.pendingCount(), 0, '允许后 pendingCount 应为 0');
    store.setCustomGuard({ apps: [], keywords: [] });
  });

  // ---- [d2] customKeywords 命中应用名 ----
  await step('[d2] customKeywords 命中应用名「指针测试窗口」→ 确认卡文案为自定义关键词；允许本次后真实点击生效', async () => {
    store.setCustomGuard({ keywords: ['指针测试窗口'], apps: [] });
    assert.deepEqual(store.customKeywords, ['指针测试窗口'], '测试前置：customKeywords 应包含应用名');
    answerForAsk = '允许本次操作';
    const asksBefore = userQuestions.asks.length;
    const clicksBefore = countClicks(window.readLog());
    const auditBefore = readAudit().length;
    const out = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
    assert.equal(userQuestions.asks.length, asksBefore + 1, 'customKeywords 命中应用名时应调用 1 次 userQuestions.ask');
    assert.match(userQuestions.asks.at(-1).questions[0].question, /命中自定义高危关键词/, '确认卡文案应指出命中自定义高危关键词');
    assert.match(out, /^computer_mouse click 已提交：/, `允许后 click 应成功，实际：${out}`);
    assert.match(out, /posted=true/, '允许后应显示 posted=true');
    assert.ok(
      await waitUntil(() => countClicks(window.readLog()) === clicksBefore + 1, 2500),
      `允许后窗口日志应新增 MouseDown/MouseUp；窗口日志尾部：${JSON.stringify(window.readLog().slice(-8))}`,
    );
    const allowed = readAudit().slice(auditBefore).find((e) => e.params?.action === 'click' && e.outcome === 'dispatched');
    assert.ok(allowed, '允许后 audit.jsonl 应新增 click/dispatched 记录');
    assert.equal(allowed.decision, 'allowed', '允许后审计 decision=allowed');
    assert.equal(allowed.pointerId, pointerId, '允许后审计应带 pointerId');
    assert.equal(allowed.color, colorName, '允许后审计应带 color');
    store.setCustomGuard({ keywords: [], apps: [] });
  });

  // ---- [d3] 仅窗口标题命中的自定义关键词：真实 pointerhost 返回标题 → 守卫据此确认 ----
  await step('[d3] 仅窗口标题命中的 customKeywords：真实窗口标题进入守卫并触发确认卡', async () => {
    // 先证明分类器在拿到 windowTitle 时会要求确认。
    const verdict = classifyPointerRequest({
      method: 'click',
      params: { pointerId, appHandle: APP_HANDLE, windowId: String(window.info.hwnd), appName: IDENTITY.name, x: clickX, y: clickY, button: 'left', clickCount: 1, holdMs: 40 },
    }, {
      customKeywords: ['E2E'],
      customApps: [],
      targetApp: IDENTITY.name,
      application: IDENTITY,
      windowTitle: WINDOW_TITLE,
    });
    assert.equal(verdict.verdict, 'confirm', '分类器在拿到 windowTitle 时应对标题关键词给出 confirm');
    assert.equal(verdict.category, 'custom_keyword', '分类器应归类为 custom_keyword');

    store.setCustomGuard({ keywords: ['E2E'], apps: [] });
    answerForAsk = '允许本次操作';
    const asksBefore = userQuestions.asks.length;
    const clicksBefore = countClicks(window.readLog());
    const out = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
    const asked = userQuestions.asks.length - asksBefore;
    assert.match(out, /^computer_mouse click 已提交：/, `诊断点击应能完成，实际：${out}`);
    assert.match(out, /posted=true/, '诊断点击应显示 posted=true');
    assert.ok(
      await waitUntil(() => countClicks(window.readLog()) === clicksBefore + 1, 2500),
      '诊断点击应在窗口上产生 MouseDown',
    );
    assert.equal(asked, 1, '仅命中窗口标题的自定义关键词应触发一次确认卡');
    assert.match(userQuestions.asks.at(-1).questions[0].question, /命中自定义高危关键词/, '标题关键词确认卡应指出自定义高危关键词');
    assert.equal(hub.registry.list('session-e2e')[0].windowTitle, WINDOW_TITLE, 'Hub 应保存绑定窗口的真实标题');
    // 拒绝时同样拦截
    answerForAsk = '拒绝';
    const clicksBeforeDeny = countClicks(window.readLog());
    const deniedOut = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
    assert.match(deniedOut, /^\[USER_DENIED_HIGH_RISK\]/, `拒绝应返回 USER_DENIED_HIGH_RISK，实际：${deniedOut}`);
    assert.equal(countClicks(window.readLog()), clicksBeforeDeny, '被拒绝的点击不得在窗口产生事件');
    store.setCustomGuard({ keywords: [], apps: [] });
  });


  await step('[d3b] 已绑定窗口改名后，按新标题拦截，无需重建指针', async () => {
    const caption = 'Synthetic Renamed Guard';
    store.setCustomGuard({ keywords: [caption], apps: [] });
    answerForAsk = '拒绝';
    const asksBefore = userQuestions.asks.length;
    const before = window.readLog().length;
    try {
      await window.rename(caption);
      const result = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
      assert.match(result, /^\[USER_DENIED_HIGH_RISK\]/);
      assert.equal(userQuestions.asks.length, asksBefore + 1);
      assert.equal(hub.registry.list(AGENT_ID)[0].windowTitle, caption);
      assert.deepEqual(buttonMessagesOf(window.readLog().slice(before)), [], '新标题触发拒绝，不得投递点击');
    } finally {
      store.setCustomGuard({ keywords: [], apps: [] });
      await window.rename(WINDOW_TITLE);
    }
  });

  await step('[d4] 隔离组合：单窗排队超时、单项取消、匹配抬起及独立窗口继续', async () => {
    const b = auxiliaries[0];
    const c = new TestWindow('E2E 独立窗口 C', 2);
    auxiliaries.push(c);
    await c.ready();
    const bind = async (fixture, appHandle) => {
      const out = await callMouse({ action: 'create', appHandle, windowId: fixture.info.hwnd });
      const m = out.match(/pointerId=(mp_[0-9a-f]{8})/);
      assert.ok(m, '独立窗口应可绑定：' + out);
      const button = fixture.info.controls.btnClick;
      return { action: 'click', pointerId: m[1], x: button.sx - fixture.info.rect.x, y: button.sy - fixture.info.rect.y };
    };
    const aClick = { action: 'click', pointerId, x: clickX, y: clickY };
    const [bClick, cClick] = await Promise.all([bind(b, 'app-e2e-b'), bind(c, 'app-e2e-c')]);
    const aStart = window.readLog().length;
    const bStart = b.readLog().length;
    const aController = new AbortController();
    const queuedController = new AbortController();
    const originalPid = listHostProcesses()[0];
    const aHold = callMouse({ ...aClick, holdMs: 4500 }, aController.signal);
    const bHold = callMouse({ ...bClick, holdMs: 2800 });
    const observed = (fixture, from, message) =>
      countButtonMessage(fixture.readLog().slice(from), message);
    assert.ok(await waitUntil(() => observed(window, aStart, 0x0201) === 1 &&
      observed(b, bStart, 0x0201) === 1, 2300), 'A、B 均实际收到按下');
    const timesOut = callMouse(aClick);
    const cancelled = callMouse(aClick, queuedController.signal);
    queuedController.abort();
    assert.match(await cancelled, /^\[CANCELLED\]/, '排队取消必须返回取消');
    assert.match(await timesOut, /^\[WINDOW_QUEUE_TIMEOUT\]/, '只淘汰 A 的单项等待');
    assert.equal(observed(b, bStart, 0x0202), 0, 'A 排队超时时 B 仍在正常按住');
    assert.equal(listHostProcesses()[0], originalPid, '排队超时不能更换助手');
    aController.abort();
    assert.match(await aHold, /^\[CANCELLED\]/, '在途单项取消必须返回取消');
    assert.ok(await waitUntil(() => observed(window, aStart, 0x0202) === 1), '被取消的按下有匹配抬起');
    assert.match(await bHold, /^computer_mouse click 已提交：/, 'B 必须独立完成，而非随 A 取消');
    assert.ok(await waitUntil(() => observed(b, bStart, 0x0202) === 1), 'B 收到正常抬起');
    assert.deepEqual(buttonMessagesOf(window.readLog().slice(aStart)), [0x0201, 0x0202],
      '取消或超时的排队请求不得迟到或重复投递');
    const cStart = c.readLog().length;
    assert.match(await callMouse(cClick), /^computer_mouse click 已提交：/, '未参与的 C 仍可正常操作');
    assert.ok(await waitUntil(() => observed(c, cStart, 0x0202) === 1), 'C 收到真实抬起');
    assert.equal(listHostProcesses()[0], originalPid, '三路均使用原助手，不是通过重启假恢复');

    await step('[d4a] 一次并行调用：不同窗口期间实际重叠，预检失败不派发', async () => {
      const scheduler = await installedScheduler(process.env.DSH_UIA_QA_ASAR);
      const run = async (args) => {
        if (!scheduler) return callMouse(args);
        const pipeline = {
          resolveExecution: ({ name }) => name === mouse.name ? mouse : null,
          executionMode: scheduler.executionMode,
          prepare: async (exec) => ({ kind: 'dispatch', exec }),
          dispatch: async (exec) => ({ kind: 'final-result', result: await callMouse(exec.arguments, exec.signal) }),
          complete: async (_exec, outcome) => outcome.result,
        };
        assert.equal(pipeline.executionMode({ name: mouse.name, arguments: args }).kind, 'exclusive');
        const output = await scheduler.run({
          calls: [{ id: 'parallel-fixture', name: mouse.name, arguments: JSON.stringify(args) }],
          signal: execution.signal,
        }, pipeline);
        assert.equal(output.results.length, 1);
        return output.results[0].result;
      };
      const switchBefore = store.parallelWindows;
      store.setParallelWindows(true);
      const bBefore = b.readLog().length;
      const cBefore = c.readLog().length;
      const command = { action: 'parallel', actions: [{ ...bClick, holdMs: 300 }, { ...cClick, holdMs: 300 }] };
      try {
        const duplicate = await run({ ...command, actions: [bClick, bClick] });
        assert.match(duplicate, /^\[/, '同一 HWND 必须首先被拒绝');
        const invalid = await run({ ...command, actions: [bClick, { ...cClick, x: 99999 }] });
        assert.match(invalid, /OUT_OF_BOUNDS/);
        assert.deepEqual(buttonMessagesOf(b.readLog().slice(bBefore)), [], '其他窗口预检失败不能派发');
        assert.deepEqual(buttonMessagesOf(c.readLog().slice(cBefore)), []);
        store.setParallelWindows(false);
        assert.match(await run(command), /PARALLEL_WINDOWS_DISABLED/, '关闭跨窗口并行开关必须拒绝请求');
        store.setParallelWindows(true);
        let cChecks = 0;
        let finalStarted = false;
        let rejectFinal;
        authOverride = async (appHandle) => {
          if (appHandle !== 'app-e2e-c' || ++cChecks !== 3) return true;
          return new Promise((resolve) => { rejectFinal = resolve; finalStarted = true; });
        };
        try {
          const finalFailure = run(command);
          assert.ok(await waitUntil(() => finalStarted), 'C 必须到达第三次授权复核');
          await sleep(120);
          assert.deepEqual(buttonMessagesOf(b.readLog().slice(bBefore)), [], '等待 C 最终复核时 B 不得抢先派发');
          rejectFinal(false);
          const rejected = await finalFailure;
          assert.match(rejected, /NOT_AUTHORIZED/);
          assert.deepEqual(buttonMessagesOf(b.readLog().slice(bBefore)), []);
          assert.deepEqual(buttonMessagesOf(c.readLog().slice(cBefore)), []);
        } finally {
          rejectFinal?.(false);
          authOverride = undefined;
        }
        const result = await run(command);
        assert.match(result, /posted=true/, result);
        assert.ok(await waitUntil(() => observed(b, bBefore, 0x0202) === 1 && observed(c, cBefore, 0x0202) === 1));
        const events = (fixture, prior) => fixture.readLog().slice(prior)
          .filter((e) => e.kind === 'msg' && e.control === 'btnClick' && [0x0201, 0x0202].includes(e.msg));
        const one = events(b, bBefore), two = events(c, cBefore);
        assert.deepEqual(one.map((e) => e.msg), [0x0201, 0x0202]);
        assert.deepEqual(two.map((e) => e.msg), [0x0201, 0x0202]);
        const overlap = Math.min(one[1].t, two[1].t) - Math.max(one[0].t, two[0].t);
        assert.ok(overlap > 100, '两个真实窗口必须有实际重叠，重叠毫秒数：' + overlap);
        console.log('    ' + (scheduler ? 'DSH ' + scheduler.version + ' 原调度' : '直接工具调用') + '，实际按住重叠 ' + overlap.toFixed(1) + ' ms');
      } finally {
        store.setParallelWindows(switchBefore);
      }
    });

    for (const op of [bClick, cClick]) {
      assert.match(await callMouse({ action: 'close', pointerId: op.pointerId }), /关闭/);
    }
  });

  await step('[d5] 撤权并恢复授权不能复活旧等待项', async () => {
    const prior = window.readLog().length;
    const held = callMouse({ action: 'click', pointerId, x: clickX, y: clickY, holdMs: 4000 });
    assert.ok(await waitUntil(() => countButtonMessage(window.readLog().slice(prior), 0x0201) === 1));
    const queued = callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
    await hub.revokeApplication(APP_HANDLE, async () => { deniedApps.add(APP_HANDLE); });
    const outcomes = await Promise.all([held, queued]);
    assert.match(outcomes[0], /^\[(?:CANCELLED|NOT_AUTHORIZED)\]/);
    assert.match(outcomes[1], /^\[NOT_AUTHORIZED\]/);
    assert.ok(await waitUntil(() => countButtonMessage(window.readLog().slice(prior), 0x0202) === 1));
    deniedApps.delete(APP_HANDLE);
    assert.match(await callMouse({ action: 'click', pointerId, x: clickX, y: clickY }), /^\[POINTER_NOT_FOUND\]/);
    assert.deepEqual(buttonMessagesOf(window.readLog().slice(prior)), [0x0201, 0x0202]);
    const created = await callMouse({ action: 'create', appHandle: APP_HANDLE, windowId: window.info.hwnd });
    const m = created.match(/pointerId=(mp_[0-9a-f]{8})，colorName=([a-z]+)/);
    assert.ok(m, '恢复授权后必须显式重建：' + created);
    pointerId = m[1];
    colorName = m[2];
  });


  await step('[d5b] 关闭再开启虚拟鼠标，不清空官方同窗在途写入', async () => {
    const submit = Array.from(ctx._handlers.get('cua/operation-submit') ?? [])[0];
    assert.equal(typeof submit, 'function');
    let finishBefore;
    let finishWhileOff;
    const active = () => hub.officialPending(window.info.hwnd);
    const submitPending = (finished) => submit({
      sessionId: 'qa-official-operation', method: 'click', target: { windowId: window.info.hwnd }, finished,
    });
    try {
      submitPending(new Promise((resolve) => { finishBefore = resolve; }));
      assert.equal(active(), 1);
      store.setMultiPointer(false);
      await hub.abortAll('e2e-official-tracking');
      assert.equal(active(), 1, '重置虚拟指针后，原官方写入还未完成');
      submitPending(new Promise((resolve) => { finishWhileOff = resolve; }));
      assert.equal(active(), 2, '关闭虚拟指针时仍应跟踪新的官方写入');
      store.setMultiPointer(true);
      const created = await callMouse({ action: 'create', appHandle: APP_HANDLE, windowId: window.info.hwnd });
      const m = created.match(/pointerId=(mp_[0-9a-f]{8})，colorName=([a-z]+)/);
      assert.ok(m, created);
      pointerId = m[1];
      colorName = m[2];
      const before = window.readLog().length;
      const pending = callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
      finishBefore({});
      assert.ok(await waitUntil(() => active() === 1));
      await sleep(140);
      assert.deepEqual(buttonMessagesOf(window.readLog().slice(before)), [], '另一笔官方写入未结束，不得发送虚拟点击');
      finishWhileOff({});
      assert.match(await pending, /^computer_mouse click 已提交：/);
      assert.ok(await waitUntil(() => countButtonMessage(window.readLog().slice(before), 0x0202) === 1));
      assert.deepEqual(buttonMessagesOf(window.readLog().slice(before)), [0x0201, 0x0202]);
    } finally {
      finishBefore?.({});
      finishWhileOff?.({});
      store.setMultiPointer(true);
    }
  });

  await step('[d6] 原生弹窗：身份变化零投递；有效绑定仍可后台点击', async () => {
    const fixture = auxiliaries[0];
    const source = path.join(ROOT, 'worker', 'bin', 'popup.exe');
    const binary = path.join(TMP, 'popup.exe');
    fs.copyFileSync(source, binary);
    assert.equal(sha256File(binary), sha256File(source));
    const hwnd = String(fixture.info.hwnd);
    const native = (...args) => {
      const run = spawnSync(binary, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      assert.equal(run.status, 0, JSON.stringify({ status: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr, error: run.error?.message }));
      return JSON.parse(run.stdout);
    };
    const digest = () => {
      const listing = native('list', hwnd);
      assert.equal(listing.ok, true, JSON.stringify(listing));
      const target = listing.windows.find((item) => item.hwnd === hwnd);
      assert.ok(target?.client);
      const c = target.client;
      return crypto.createHash('sha256').update([hwnd, String(listing.pid), target.class, target.title,
        String(c.x), String(c.y), String(c.w), String(c.h)].join('\0'), 'utf8').digest('hex');
    };
    const call = (x, y, key, mode = 'message') => native('click-bound', hwnd, String(x), String(y), '1', mode, key);
    const before = fixture.readLog().length;
    const approved = digest();
    await fixture.rename('Synthetic popup changed after approval');
    const stale = call(5, 5, approved);
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'TARGET_CHANGED', JSON.stringify(stale));
    assert.deepEqual(buttonMessagesOf(fixture.readLog().slice(before), 'form'), [], '被批准后改名的目标没有收到鼠标消息');
    const current = digest();
    const out = call(5, 5, current);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.mode, 'message');
    assert.ok(await waitUntil(() => countButtonMessage(fixture.readLog().slice(before), 0x0202, 'form') === 1));
    const observed = fixture.readLog().length;
    assert.equal(call(-1, 5, current).code, 'OUT_OF_BOUNDS');
    // The caller must only enable this test on a private, inactive Windows desktop.
    if (process.env.DSH_UIA_QA_PRIVATE_DESKTOP === '1') {
      const blocked = call(5, 5, current, 'system');
      assert.equal(blocked.ok, false);
      assert.ok(['NOT_FOREGROUND', 'TARGET_CHANGED'].includes(blocked.code), JSON.stringify(blocked));
    }
    assert.deepEqual(buttonMessagesOf(fixture.readLog().slice(observed), 'form'), []);
  });

  // ---- [e] 关闭多路：abortAll / dispose 取消在途、停 host、无残留 ----
  await step('[e] 关闭多路并 abortAll：在途 3s click 立即 [CANCELLED] 且补 WM_LBUTTONUP；禁用后拒绝；dispose 停 host 无进程残留', async () => {
    assert.equal(store.multiPointer, true, '本步前置：multiPointer 应仍为 true');
    const downsBefore = countButtonMessage(window.readLog(), 0x0201);
    const upsBefore = countButtonMessage(window.readLog(), 0x0202);
    const auditBefore = readAudit().length;
    const pendingTool = callMouse({ action: 'click', pointerId, x: clickX, y: clickY, holdMs: 3000 })
      .then((out) => ({ out }), (error) => ({ error }));

    assert.ok(
      await waitUntil(() => countButtonMessage(window.readLog(), 0x0201) > downsBefore, 2500),
      '长按 click 应先在窗口日志出现 WM_LBUTTONDOWN（在途状态）',
    );
    assert.ok(hub.pendingCount() >= 1, '在途长按 click 应计入 pendingCount');
    const tAbort = performance.now();
    store.setMultiPointer(false);
    const abortResult = await hub.abortAll('e2e-disabled');
    assert.equal(abortResult.ok, true, 'hub.abortAll 应返回 ok');
    assert.equal(abortResult.pointers, 1, 'abortAll 应清掉 1 个指针');
    assert.equal(hub.registry.listAll().length, 0, 'abortAll 后注册表应清空');

    const settled = await Promise.race([
      pendingTool,
      sleep(2500).then(() => ({ timeout: true })),
    ]);
    assert.ok(!settled.timeout, 'abortAll 后待决的 computer_mouse click 必须取消，不得继续挂起（>2500ms）');
    if (settled.error) throw settled.error;
    assert.match(settled.out, /^\[CANCELLED\]/m, `在途 click 应返回 [CANCELLED]，实际：${settled.out}`);
    assert.ok(
      await waitUntil(() => countButtonMessage(window.readLog(), 0x0202) > upsBefore, 1800),
      '取消在途 click 后 pointerhost 应补发 WM_LBUTTONUP（不得卡住按键）',
    );
    const abortElapsed = performance.now() - tAbort;
    assert.ok(abortElapsed < 2500, `abortAll 取消在途 click 应立即完成，实际 ${Math.round(abortElapsed)} ms（holdMs=3000，说明不是等它自然结束）`);
    assert.equal(hub.pendingCount(), 0, '待决 click 取消后 pendingCount 应归零');
    const cancelledAudit = readAudit().slice(auditBefore).find((e) => e.code === 'CANCELLED' && e.params?.action === 'click');
    assert.ok(cancelledAudit, '取消在途 click 应保留 CANCELLED 原因');
    assert.equal(cancelledAudit.decision, 'allowed', '原先已授权派发，不把部分执行记录为未执行');
    assert.equal(cancelledAudit.outcome, 'partial', '已有投递且已抬键的取消必须记录为部分执行');
    assert.equal(cancelledAudit.pointerId, pointerId, '取消审计应带 pointerId');
    assert.equal(cancelledAudit.color, colorName, '取消审计应带 color');

    // 关闭后：旧 pointerId 的 click 在门禁处直接收到 MULTI_POINTER_DISABLED，不会再送窗口
    const clicksAfterAbort = countClicks(window.readLog());
    const disabledOut = await callMouse({ action: 'click', pointerId, x: clickX, y: clickY });
    assert.match(disabledOut, /^\[MULTI_POINTER_DISABLED\]/m, `关闭后 click 应返回 [MULTI_POINTER_DISABLED]，实际：${disabledOut}`);
    await sleep(120);
    assert.equal(countClicks(window.readLog()), clicksAfterAbort, '关闭多路后点击不得再送达窗口');
    assert.equal(hub.pendingCount(), 0, '关闭后 pendingCount 应保持 0');

    // dispose：abortAll + host.stop + 取消事件订阅
    assert.equal(hostClient.running, true, 'dispose 前 pointerhost 应仍在运行');
    await hub.dispose();
    assert.equal(hostClient.running, false, 'dispose 后真实 PointerHostClient 应已停止');
    assert.ok(await waitUntil(() => listHostProcesses().length === 0, 2500), 'dispose 后不应有 pointerhost 副本进程残留');
    assert.equal(hub.registry.listAll().length, 0, 'dispose 后注册表应为空');
    assert.equal(hub.pendingCount(), 0, 'dispose 后 pendingCount 应为 0');
    for (const name of ['cua/operation-submit', 'cua/operation-prepare', 'session/event', 'agent/disposed']) {
      assert.equal(ctx._handlers.get(name)?.size ?? 0, 0, `dispose 应取消 ${name} 事件订阅`);
    }
    // 再次调用 dispose 应安全（幂等）
    await hub.dispose();
    assert.equal(hostClient.running, false, '幂等 dispose 后 host 仍应停止');
  });

  console.log(`\n主流程完成：通过 ${passed} 步，失败 ${failures.length} 步，用时 ${(Math.round((performance.now() - startedAt) / 100) / 10)} 秒`);
} catch (error) {
  exitCode = 1;
  console.error('\nTEST FAILED: ' + (error?.stack ?? error));
  if (hub) {
    try {
      console.error('诊断：pendingCount=' + hub.pendingCount() + '，registry=' + hub.registry.listAll().length
        + '，hostClient.running=' + (hostClient ? hostClient.running : 'n/a')
        + '，pointerhost 进程 pids=' + JSON.stringify(listHostProcesses()));
    } catch { /* ignore diagnostics */ }
  }
  if (window) console.error('窗口 stderr:\n' + window.stderr.slice(-2000));
} finally {
  // ---- [f] 清理：host → 工具注册 → 窗口 → 临时目录 ----
  try {
    if (hostClient) {
      await Promise.race([
        (async () => {
          try { if (hub) await hub.dispose(); } catch { /* ignore */ }
          try { await hostClient.stop(); } catch { /* ignore */ }
        })(),
        sleep(4500),
      ]);
    }
    // 若 dispose 被卡住，按唯一进程名强制收尾，避免测试残留任何 pointerhost。
    for (const pid of listHostProcesses()) {
      try { process.kill(pid); } catch { /* 已经退出 */ }
    }
    if (listHostProcesses().length > 0) {
      await waitUntil(() => listHostProcesses().length === 0, 2000);
    }
  } catch (error) {
    console.error('清理 pointerhost 失败：' + (error?.message ?? error));
    exitCode = 1;
  }
  await Promise.allSettled(auxiliaries.map((fixture) => fixture.close()));
  try { if (typeof disposeTools === 'function') disposeTools(); } catch (error) {
    console.error('清理工具注册失败：' + (error?.message ?? error));
    exitCode = 1;
  }
  try {
    if (window) await window.close();
    if (window && window.proc.exitCode === null) {
      throw new Error('窗口进程未能退出');
    }
  } catch (error) {
    console.error('清理窗口失败：' + (error?.message ?? error));
    exitCode = 1;
  }
  if (ctx) clearSessionApprovals(AGENT_ID, ctx);

  const leftovers = listHostProcesses();
  if (leftovers.length > 0) {
    console.error(`清理失败：仍有 pointerhost 进程残留 ${JSON.stringify(leftovers)}`);
    exitCode = 1;
  } else {
    console.log('清理确认：pointerhost 无残留进程，窗口已关闭。');
  }

  if (process.env.POINTER_E2E_KEEP === '1') {
    console.log(`POINTER_E2E_KEEP=1：保留临时目录 ${TMP}`);
  } else {
    let removed = false;
    for (let attempt = 0; attempt < 25 && !removed; attempt += 1) {
      try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 文件句柄可能稍后释放 */ }
      removed = !fs.existsSync(TMP);
      if (!removed) await sleep(100);
    }
    if (removed) console.log('清理确认：临时目录已删除。');
    else {
      console.error(`清理失败：临时目录仍存在 ${TMP}`);
      exitCode = 1;
    }
  }

  if (observations.length > 0) {
    console.log('\n发现/观察项（不阻断必需断言）：');
    for (const observation of observations) console.log('  - ' + observation);
  }

  console.log(`\n总计：通过 ${passed} 步，失败 ${failures.length} 步，耗时 ${(Math.round((performance.now() - startedAt) / 100) / 10)} 秒。`);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`FAILED: ${failure.name}\n${failure.error?.stack ?? failure.error}`);
  }
  await sleep(30);
  process.exit(exitCode);
}
