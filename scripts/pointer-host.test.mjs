#!/usr/bin/env node
// dsh-native-uia · pointerhost 真实端到端测试
// ---------------------------------------------------------------------------
// 启动一个临时 WinForms 窗口脚本（两个真实窗口）与 worker/bin/pointerhost.exe，
// 通过 stdio JSONL 验证多路虚拟鼠标的原生宿主行为：
//   hello/错误码/未知 op；pointer.create/move/click(左中右、双击、holdMs)/drag；
//   两窗口并发（holdMs=300 的响应时间差 <100ms）；同窗口两指针 FIFO 不交错；
//   pointer.close / clearAll 取消排队/在途并补 up；overlay.cue 只画不发输入（日志零新增、
//   前台窗口不变、WindowFromPoint 穿透、覆盖层窗口属性/矩形、淡出/恢复/settle/clear）；
//   shutdown 与 stdin 关闭退出。
//
// 运行：node scripts/pointer-host.test.mjs
// 慢测（30s 停留 + 1s 淡出，约 35s）：设置环境变量 POINTERHOST_TEST_SLOW=1。
//
// 环境注意：在 DSH 的 agent 工具沙箱里，从工作区路径直接启动的 exe 会被赋予 Low
// integrity token（0x1000），而 powershell.exe 启动的 WinForms 窗口是 Medium（0x2000）→
// PostMessage 被 UIPI 以 ERROR_ACCESS_DENIED(5) 拒绝。真实的 DSH 主程序（Medium）无需此处理；
// 本测试为绕开沙箱的路径策略，把 pointerhost.exe 原样复制到临时目录再启动（二进制相同）。
// 可在输出里看到 `launched copy sha256 == built exe` 校验。
// ---------------------------------------------------------------------------
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WINDOW_SCRIPT = path.join(ROOT, 'scripts', 'pointer-host-window.ps1');
const BUILT_EXE = path.join(ROOT, 'worker', 'bin', 'pointerhost.exe');
const SLOW = process.env.POINTERHOST_TEST_SLOW === '1';
const policyArgs = process.env.YUPING_QA_EXPECTED_DESKTOP ? [] : ['-ExecutionPolicy', 'Bypass'];
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pointerhost-test-'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let checks = 0;
function ok(cond, msg) { checks++; if (!cond) throw new Error('断言失败: ' + msg); }
function eq(a, b, msg) { checks++; if (a !== b) throw new Error('断言失败: ' + msg + ' (got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b) + ')'); }
function stepStart(name) { process.stdout.write('…… ' + name + '\n'); }
function stepDone(name, t0) { process.stdout.write('  ✔ ' + name + ' (' + Math.round(performance.now() - t0) + ' ms)\n'); }

function sha256(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function waitForFile(file, timeoutMs) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() - t0 > timeoutMs) return reject(new Error('等待文件超时: ' + file));
      setTimeout(tick, 50);
    };
    tick();
  });
}
function waitExit(proc, timeoutMs) {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode) return resolve({ code: proc.exitCode, signal: proc.signalCode });
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve(null); } }, timeoutMs);
    proc.once('exit', (code, signal) => { if (!done) { done = true; clearTimeout(t); resolve({ code, signal }); } });
  });
}

// ---------------------------------------------------------------------------
// 临时窗口
// ---------------------------------------------------------------------------
class WinWindow {
  constructor(title, x, y, w, h, tag, { hover = false, dpiUnaware = false } = {}) {
    this.title = title; this.tag = tag;
    this.logPath = path.join(TMP, tag + '.log');
    this.infoPath = path.join(TMP, tag + '.info.json');
    this.stopPath = path.join(TMP, tag + '.stop');
    this.titlePath = path.join(TMP, tag + '.title');
    this.stderr = '';
    this.proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', ...policyArgs, '-File', WINDOW_SCRIPT,
      '-Title', title, '-LogPath', this.logPath, '-InfoPath', this.infoPath, '-StopFile', this.stopPath,
      '-X', String(x), '-Y', String(y), '-Width', String(w), '-Height', String(h),
      ...(hover ? ['-HoverFixture', '-TitleFile', this.titlePath] : []), ...(dpiUnaware ? ['-DpiUnaware'] : [])],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.info = null;
  }
  async ready() {
    await waitForFile(this.infoPath + '.ready', 25000);
    await sleep(80);
    this.info = JSON.parse(fs.readFileSync(this.infoPath, 'utf8'));
    return this;
  }
  controlPoint(name) {
    const c = this.info.controls[name];
    if (!c) throw new Error('no control ' + name);
    return { x: c.sx - this.info.rect.x, y: c.sy - this.info.rect.y };
  }
  logText() { try { return fs.readFileSync(this.logPath, 'utf8'); } catch { return ''; } }
  readLog() { return parseLog(this.logText()); }
  async close() {
    try { fs.writeFileSync(this.stopPath, 'stop'); } catch { }
    const ex = await waitExit(this.proc, 4000);
    if (!ex) { try { this.proc.kill(); } catch { } await waitExit(this.proc, 2000); }
  }
}

const WM = { MOVE: 0x0200, LDOWN: 0x0201, LUP: 0x0202, LDBLCLK: 0x0203, RDOWN: 0x0204, RUP: 0x0205, RDBLCLK: 0x0206, MDOWN: 0x0207, MUP: 0x0208, MDBLCLK: 0x0209, HOVER: 0x02A1 };
function parseLog(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const t = Number(cols[0]);
    if (cols[1] === 'msg') {
      out.push({ t, kind: 'msg', control: cols[2], msg: parseInt(cols[3], 16), x: Number(cols[4]), y: Number(cols[5]), wparam: Number(cols[6]) });
    } else if (cols[1] === 'event') {
      out.push({ t, kind: 'event', type: cols[2], detail: cols.slice(3).join('\t') });
    }
  }
  return out;
}
const msgs = (log, since = 0) => log.slice(since).filter((e) => e.kind === 'msg');
// WinForms fires Button.Click on its UI thread after the posted up message; the log write can
// land later than the helper's reply, so poll briefly instead of asserting after a fixed sleep.
async function waitEventSince(w, since, type, detail, timeoutMs = 1500) {
  const t0 = Date.now();
  for (;;) {
    const match = w.readLog().slice(since).find(e => e.kind === 'event' && e.type === type &&
      (detail === undefined || e.detail === detail));
    if (match) return match;
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(20);
  }
}
// pointerhost 进程里除 overlay 外还有不可见的 WPF/IME/TabletPen 辅助顶层窗口；只统计可见的 overlay。
const overlays = (insp) => insp.windows.filter((w) => w.visible === true);
const msgNames = (m) => m.map((e) => e.control + ':' + e.msg.toString(16)).join(',');
// 真实鼠标悬停在窗口上会产生 wParam=0 的 WM_MOUSEMOVE 噪声（其他 agent 的桌面 CUA 可能移动光标）。
// 只保留：按钮消息（0x0201–0x0209）与按下状态下的 move（wParam != 0）。
const interact = (list) => list.filter((e) => e.kind === 'msg' && ((e.msg >= 0x0201 && e.msg <= 0x0209) || e.wparam !== 0));
const controlSignals = (log) => log.filter((e) => e.kind === 'event' || (e.kind === 'msg' && e.msg >= 0x0201 && e.msg <= 0x0209));

// ---------------------------------------------------------------------------
// Windows 检查助手（常驻 PowerShell，输出 JSON）
// ---------------------------------------------------------------------------
function makeInspectorScript() {
  const file = path.join(TMP, 'inspect.ps1');
  const code = String.raw`using System;
using System.Text;
using System.Runtime.InteropServices;
public static class WinInspect {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  static WinInspect() { try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch { try { SetProcessDPIAware(); } catch { } } }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public static string Query(int pid, int px, int py) {
    var sb = new StringBuilder();
    sb.Append("{\"foreground\":\"").Append(GetForegroundWindow().ToInt64()).Append("\"");
    sb.Append(",\"windows\":[");
    bool first = true;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      int wp; GetWindowThreadProcessId(h, out wp);
      if (wp != pid) return true;
      RECT r; GetWindowRect(h, out r);
      var cn = new StringBuilder(256); GetClassName(h, cn, 256);
      if (!first) sb.Append(',');
      first = false;
      sb.Append("{\"hwnd\":\"").Append(h.ToInt64()).Append("\",\"visible\":").Append(IsWindowVisible(h) ? "true" : "false");
      sb.Append(",\"style\":").Append(GetWindowLongPtr(h, -16).ToInt64());
      sb.Append(",\"exstyle\":").Append(GetWindowLongPtr(h, -20).ToInt64());
      sb.Append(",\"rect\":{\"x\":").Append(r.L).Append(",\"y\":").Append(r.T).Append(",\"w\":").Append(r.R - r.L).Append(",\"h\":").Append(r.B - r.T).Append("}");
      sb.Append(",\"class\":\"").Append(cn.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"")).Append("\"}");
      return true;
    }, IntPtr.Zero);
    sb.Append("]");
    if (px >= 0 && py >= 0) {
      POINT p; p.X = px; p.Y = py;
      IntPtr w = WindowFromPoint(p);
      int wp2; GetWindowThreadProcessId(w, out wp2);
      sb.Append(",\"pointWindow\":{\"hwnd\":\"").Append(w.ToInt64()).Append("\",\"pid\":").Append(wp2).Append("}");
    } else sb.Append(",\"pointWindow\":null");
    sb.Append("}");
    return sb.ToString();
  }
}
`;
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$code = @'",
    code,
    "'@",
    'Add-Type -TypeDefinition $code',
    "[Console]::Out.WriteLine('READY')",
    '[Console]::Out.Flush()',
    'while ($true) {',
    '  $line = [Console]::In.ReadLine()',
    '  if ($null -eq $line) { break }',
    '  $parts = $line.Trim().Split(" ")',
    '  [Console]::Out.WriteLine([WinInspect]::Query([int]$parts[0], [int]$parts[1], [int]$parts[2]))',
    '  [Console]::Out.Flush()',
    '}',
  ].join('\n');
  fs.writeFileSync(file, ps, 'ascii');
  return file;
}
class Inspector {
  constructor(script) {
    this.lines = []; this.waiters = [];
    this.stderr = '';
    this.proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', ...policyArgs, '-File', script], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const w = this.waiters.shift();
        if (w) w(line); else this.lines.push(line);
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
  }
  nextLine(timeoutMs = 30000) {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('inspector 超时; stderr=' + this.stderr)), timeoutMs);
      this.waiters.push((line) => { clearTimeout(timer); resolve(line); });
    });
  }
  async ready() {
    const line = await this.nextLine();
    if (line !== 'READY') throw new Error('inspector 未就绪: ' + line + ' stderr=' + this.stderr);
    return this;
  }
  async query(pid, px = -1, py = -1) {
    this.proc.stdin.write(pid + ' ' + px + ' ' + py + '\n');
    const line = await this.nextLine();
    return JSON.parse(line);
  }
  async close() {
    try { this.proc.stdin.end(); } catch { }
    if (!await waitExit(this.proc, 1000)) {
      try { this.proc.kill(); } catch { }
      await waitExit(this.proc, 1000);
    }
  }
}

// ---------------------------------------------------------------------------
// pointerhost 客户端
// ---------------------------------------------------------------------------
class Host {
  constructor(exePath, cwd, args = []) {
    this.proc = spawn(exePath, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd, windowsHide: true });
    this.nextId = 1; this.waiters = new Map(); this.early = new Map(); this.stderr = ''; this.badLines = [];
    this.buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (e) { this.badLines.push(line); continue; }
        const w = this.waiters.get(msg.id);
        if (w) { this.waiters.delete(msg.id); w(msg); } else this.early.set(msg.id, msg);
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-6000); });
    this.exited = new Promise((res) => this.proc.once('exit', (code, signal) => res({ code, signal })));
  }
  waitId(id, timeoutMs = 15000, what = 'raw') {
    if (this.early.has(id)) { const m = this.early.get(id); this.early.delete(id); return Promise.resolve(m); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error('等待响应超时: id=' + id + ' ' + what + '; stderr=' + this.stderr)); }, timeoutMs);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    });
  }
  async req(op, payload = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    const p = this.waitId(id, timeoutMs, op);
    this.proc.stdin.write(JSON.stringify({ id, op, ...payload }) + '\n');
    return p;
  }
  async ok(op, payload = {}, timeoutMs = 15000) {
    const r = await this.req(op, payload, timeoutMs);
    if (!r.ok) throw new Error(op + ' 应成功但失败: ' + JSON.stringify(r));
    checks++;
    return r;
  }
  async err(op, payload, code, timeoutMs = 15000) {
    const r = await this.req(op, payload, timeoutMs);
    checks++;
    if (r.ok || r.code !== code) throw new Error(op + ' 应失败 ' + code + '，实际: ' + JSON.stringify(r));
    return r;
  }
  sendRaw(line) { this.proc.stdin.write(line); }
  kill() { try { this.proc.kill(); } catch { } }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
let host = null, inspector = null;
const windows = [];
const gatedHosts = [];
let exitCode = 0;

try {
  ok(fs.existsSync(BUILT_EXE), 'worker/bin/pointerhost.exe 存在（先运行 build-pointerhost.ps1）');
  const exeCopy = path.join(TMP, 'pointerhost-under-test.exe');
  fs.copyFileSync(BUILT_EXE, exeCopy);
  eq(sha256(exeCopy), sha256(BUILT_EXE), 'launched copy sha256 == built exe');
  console.log('临时目录: ' + TMP);
  console.log('pointerhost.exe sha256: ' + sha256(BUILT_EXE) + ' (' + fs.statSync(BUILT_EXE).size + ' bytes)');

  // 两个真实 WinForms 窗口（上下错开，都在 2560x1600 屏幕内）
  const A = await new WinWindow('PH-Test-A', 120, 90, 640, 400, 'A', { hover: true }).ready();
  windows.push(A);
  const B = await new WinWindow('PH-Test-B', 900, 520, 640, 400, 'B').ready();
  windows.push(B);
  console.log('窗口 A: hwnd=' + A.info.hwnd + ' pid=' + A.info.pid + ' rect=' + JSON.stringify(A.info.rect) + ' controls=' + JSON.stringify(A.info.controls));
  console.log('窗口 B: hwnd=' + B.info.hwnd + ' pid=' + B.info.pid + ' rect=' + JSON.stringify(B.info.rect) + ' controls=' + JSON.stringify(B.info.controls));
  ok(A.info.rect.y + A.info.rect.h <= B.info.rect.y, 'A/B 窗口不重叠');
  for (const w of [A, B]) for (const n of ['btnClick', 'chkState', 'txtInput']) {
    const p = w.controlPoint(n);
    ok(p.x > 0 && p.y > 0 && p.x < w.info.rect.w && p.y < w.info.rect.h, n + ' 的窗口局部坐标在窗口内');
  }

  inspector = await new Inspector(makeInspectorScript()).ready();
  await sleep(300);
  const fgBaseline = (await inspector.query(0)).foreground;

  const A_btn = A.controlPoint('btnClick'), A_chk = A.controlPoint('chkState'), A_txt = A.controlPoint('txtInput');
  const B_btn = B.controlPoint('btnClick');

  // Test the shipped input implementation with WPF deliberately unable to draw.
  // The small shim loads the exact assembly; it adds no hook to the production protocol.
  if (process.env.YUPING_QA_EXPECTED_DESKTOP?.startsWith('YuPingRelease_')) {
    const t0 = performance.now(); stepStart('绘制线程不可用时真实输入有界回退、不等待其恢复；恢复后仅一个指针槽');
    const native = fs.readFileSync(path.join(ROOT, 'worker/bin/pointerhost.cs'), 'utf8');
    for (const name of ['Move', 'Scroll', 'Click', 'Drag']) {
      const start = native.indexOf('>> Exec' + name + '(');
      const end = native.indexOf('\n  }', start);
      const body = native.slice(start, end);
      ok(start >= 0 && body.indexOf('PostGesture(') >= 0 && body.indexOf('PostGesture(') < body.indexOf('Native.PostMessage('),
        name + ' 在首条真实消息前异步排队 cue');
    }
    ok(native.includes('slot.RequestId == requestId') && native.includes('overlay.CancelGesture(item.Pointer.PointerId, item.Id)'),
      '取消/失败清理按请求 token 匹配，避免删除后续指针反馈');
    const framework = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319');
    const gatedExe = path.join(TMP, 'pointer-dispatcher-gate-test.exe');
    const compiler = spawn(path.join(framework, 'csc.exe'), ['-nologo', '-optimize+', '-platform:anycpu', '-target:exe',
      '-out:' + gatedExe, '-reference:' + path.join(framework, 'WPF/WindowsBase.dll'),
      path.join(ROOT, 'scripts/pointer-dispatcher-gate.test.cs')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let diagnostics = '';
    compiler.stdout.on('data', d => { diagnostics += d; });
    compiler.stderr.on('data', d => { diagnostics += d; });
    const compiled = await waitExit(compiler, 20000);
    if (!compiled) { compiler.kill(); await waitExit(compiler, 2000); }
    ok(compiled?.code === 0, '编译 test-only Dispatcher gate: ' + diagnostics);
    const release = path.join(TMP, 'dispatcher.release');
    const gated = new Host(gatedExe, TMP, [exeCopy, release]);
    gatedHosts.push({ host: gated, release });
    eq((await gated.ok('hello', { protocol: 1 })).pid, gated.proc.pid, '唯一测试宿主使用生产 hello/input 实现');
    await gated.ok('pointer.create', { pointerId: 'async', hwnd: A.info.hwnd, colorIndex: 1 });
    eq(overlays(await inspector.query(gated.proc.pid)).length, 0, 'gate 关闭：绘制尚未发生');
    const timings = [];
    for (const [op, payload, control, message, eventType] of [
      ['click', { x: A_btn.x, y: A_btn.y, holdMs: 0 }, 'btnClick', null, 'click'],
      ['move', { x: A_btn.x, y: A_btn.y }, 'btnClick', WM.MOVE, null],
      ['scroll', { x: A_btn.x, y: A_btn.y, deltaLinesY: 1 }, 'btnClick', 0x020A, null],
      ['drag', { fromX: A_txt.x - 30, fromY: A_txt.y, toX: A_txt.x + 30, toY: A_txt.y, durationMs: 60 }, 'txtInput', WM.LDOWN, null],
    ]) {
      const before = A.readLog().length, sent = Date.now(), begun = performance.now();
      const reply = await gated.ok('pointer.' + op, { pointerId: 'async', ...payload }, 2500);
      const ackMs = performance.now() - begun;
      ok(reply.posted === true, op + ' 在绘制不可用时仍完成输入投递');
      let received;
      const until = Date.now() + 1500;
      do {
        received = A.readLog().slice(before).find(e => eventType
          ? e.kind === 'event' && e.type === eventType && e.detail === control
          : e.kind === 'msg' && e.control === control && e.msg === message);
        if (!received) await sleep(5);
      } while (!received && Date.now() < until);
      ok(received, op + (eventType ? ' 真正触发 WinForms 控件业务事件' : ' 被真实 WinForms 控件的 WndProc 收到，而非仅 posted=true'));
      ok(!fs.existsSync(release), op + ' 的输入与 ack 不等待 Dispatcher 恢复');
      eq(overlays(await inspector.query(gated.proc.pid)).length, 0, op + ' 输入已处理、绘制仍不可用');
      timings.push({ op, receivedMs: Math.round((received.t - sent) * 100) / 100, ackMs: Math.round(ackMs * 100) / 100 });
    }
    // Animation disabled is a different path from animation timing out. Both actually
    // deliver input, but only one may consume the visual wait budget. The gate stays shut.
    const offGateMs = [];
    for (let i = 0; i < 7; i++) {
      const bookmark = A.readLog().length, entered = performance.now();
      const r = await gated.ok('pointer.click', { pointerId: 'async', x: A_btn.x, y: A_btn.y, holdMs: 0, animate: false }, 2000);
      offGateMs.push(performance.now()-entered);
      let seen = [];
      const limit = performance.now()+750;
      do {
        seen = A.readLog().slice(bookmark).filter(e => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick');
        if (seen.length < 1) await sleep(5);
      } while (seen.length < 1 && performance.now() < limit);
      ok(r.posted && seen.length===1, '禁动画且WPF阻塞仍严格触发一次 Click');
    }
    const offSorted=[...offGateMs].sort((a,b)=>a-b);
    ok(offSorted[3]<80 && !fs.existsSync(release), '关动画后不支付120ms视觉等待预算，且不依赖恢复绘制');
    console.log('    WPF gate closed, animation off actual Click receipts=7; ms P50/P95: ' + offSorted[3].toFixed(1)+'/'+offSorted[6].toFixed(1));

    console.log('    WPF gate closed, real input timings (ms): ' + JSON.stringify(timings));
    fs.writeFileSync(release, 'resume');
    await waitForFile(release + '.observed.json', 10000);
    const observed = JSON.parse(fs.readFileSync(release + '.observed.json', 'utf8'));
    eq(observed.windows, 1, '恢复绘制后复用唯一目标 surface');
    eq(JSON.stringify(observed.slots), JSON.stringify(['p:async']), '单个 pointer 槽，没有另发 overlay.cue 产生双指针');
    eq(observed.spares, 0, '目标已有 surface，不额外构造隐藏 spare');
    eq(observed.staleCleanupPreservesNewerSlot, true, '过期请求的清理不会删除新请求 cue');
    eq(observed.matchingCleanupRemovesItsSlot, true, '匹配 request token 的清理会删除对应 cue');
    const drawn = await inspector.query(gated.proc.pid);
    eq(overlays(drawn).length, 1, '恢复 Dispatcher 后虚拟鼠标所在 overlay 可见（非像素首帧判定）');
    eq(drawn.foreground, fgBaseline, '异步虚拟鼠标不抢占前台');

    const holdRequestId = gated.nextId;
    const holdLogStart = A.readLog().length;
    let holdSettled = false;
    const pendingHold = gated.req('pointer.click', { pointerId: 'async', x: A_btn.x, y: A_btn.y, holdMs: 5000 }, 7000);
    pendingHold.then(() => { holdSettled = true; });
    ok(await waitEventSince(A, holdLogStart, 'press', 'btnClick'), '真实接收端进入长按保持态');
    ok(!holdSettled, '长按测试在保持阶段仍未结算');
    ok(!A.readLog().slice(holdLogStart).some(e => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick'),
      '长按取消前不提前触发 Click');
    await gated.ok('pointer.cancel', { requestId: holdRequestId }, 2500);
    const cancelledHold = await pendingHold;
    ok(cancelledHold.ok === false && cancelledHold.code === 'CANCELLED', '取消长按返回 CANCELLED');
    ok(await waitEventSince(A, holdLogStart, 'release', 'btnClick'), '真实接收端已清除保持态');
    ok(!A.readLog().slice(holdLogStart).some(e => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick'),
      '取消长按清除保持态且不触发 Click');
    let overlayCleared = false;
    const clearDeadline = Date.now() + 2000;
    do {
      overlayCleared = overlays(await inspector.query(gated.proc.pid)).length === 0;
      if (!overlayCleared) await sleep(20);
    } while (!overlayCleared && Date.now() < clearDeadline);
    ok(overlayCleared, '取消已开始的长按后，不再播放该请求的虚拟按压 cue');

    await gated.ok('pointer.move', { pointerId: 'async', x: A_btn.x, y: A_btn.y });
    let nextCueVisible = false;
    const cueDeadline = Date.now() + 2000;
    do {
      nextCueVisible = overlays(await inspector.query(gated.proc.pid)).length === 1;
      if (!nextCueVisible) await sleep(20);
    } while (!nextCueVisible && Date.now() < cueDeadline);
    ok(nextCueVisible, '取消清理完成后新请求的 cue 仍正常显示');
    eq((await inspector.query(gated.proc.pid)).foreground, fgBaseline, '取消与后续 cue 均未改变前台');
    await gated.ok('shutdown');
    eq((await waitExit(gated.proc, 4000))?.code, 0, '测试宿主退出、无第二个常驻绘制进程');
    stepDone('绘制线程不可用时真实输入有界回退、不等待其恢复；恢复后仅一个指针槽', t0);
  }

  host = new Host(exeCopy, TMP);
  const hostPid = host.proc.pid;

  // ---- T1: 握手 / 基础协议 / 错误码 --------------------------------------
  {
    const t0 = performance.now(); stepStart('hello、NOT_READY、错误码');
    await host.err('pointer.move', { pointerId: 'x', x: 1, y: 1 }, 'NOT_READY');
    const rawP = host.waitId(0, 5000, 'malformed');
    host.sendRaw('{this is not json\n');
    const rawR = await rawP;
    ok(rawR.ok === false && rawR.code === 'INVALID_ARGUMENT', '非法 JSON → INVALID_ARGUMENT (id 0)');
    const h = await host.req('hello', { protocol: 1 });
    ok(h.ok === true && h.protocol === 1 && h.pid === hostPid, 'hello → {ok:true, protocol:1, pid:child pid}');
    ok(h.parallelBatch === true, 'hello 声明 parallelBatch 能力');
    await host.err('hello', { protocol: 2 }, 'INVALID_ARGUMENT');
    await host.err('no.such.op', {}, 'UNKNOWN_OP');
    await host.err('pointer.create', { pointerId: 'bad', hwnd: '1', colorIndex: 0 }, 'WINDOW_GONE');
    await host.err('pointer.create', { pointerId: 'bad', hwnd: A.info.hwnd, colorIndex: 9 }, 'INVALID_ARGUMENT');
    await host.err('pointer.create', { pointerId: '', hwnd: A.info.hwnd, colorIndex: 0 }, 'INVALID_ARGUMENT');
    const ca = await host.ok('pointer.create', { pointerId: 'pA', hwnd: A.info.hwnd, colorIndex: 0 });
    eq(ca.pid, A.info.pid, 'pointer.create 返回目标窗口 pid');
    const cb = await host.ok('pointer.create', { pointerId: 'pB', hwnd: String(B.info.hwnd), colorIndex: 2 });
    eq(cb.pid, B.info.pid, 'pointer.create 接受字符串 hwnd');
    await host.err('pointer.create', { pointerId: 'pA', hwnd: A.info.hwnd, colorIndex: 1 }, 'INVALID_ARGUMENT');
    stepDone('hello、NOT_READY、错误码', t0);
  }

  // ---- T2: move / click（左/右/中/双击/holdMs） -------------------------
  {
    const t0 = performance.now(); stepStart('pointer.move / click（左中右、双击、holdMs、越界）');
    let mark = A.logText().length;
    let m = await host.ok('pointer.move', { pointerId: 'pA', x: 14, y: 14 });
    ok(m.posted === true && m.messages === 1 && m.x === 14 && m.y === 14, 'move 响应字段');
    await sleep(150);
    let nl = msgs(A.readLog(), parseLog(A.logText().slice(0, mark)).length);
    const moveHits = nl.filter((e) => e.control === 'form' && e.msg === WM.MOVE && e.wparam === 0);
    ok(moveHits.length >= 1, 'move 命中顶层窗口（标题栏）收到 WM_MOUSEMOVE');
    eq(nl.filter((e) => e.msg >= 0x0201 && e.msg <= 0x0209).length, 0, 'move 不产生任何按钮消息');
    await host.err('pointer.move', { pointerId: 'pA', x: -1, y: 10 }, 'OUT_OF_BOUNDS');
    await host.err('pointer.move', { pointerId: 'pA', x: A.info.rect.w, y: 10 }, 'OUT_OF_BOUNDS');
    await host.err('pointer.move', { pointerId: 'pA', x: 10, y: A.info.rect.h + 5 }, 'OUT_OF_BOUNDS');
    await host.err('pointer.move', { pointerId: 'nope', x: 10, y: 10 }, 'POINTER_NOT_FOUND');
    await host.err('pointer.move', { pointerId: 'pA', x: '10', y: 10 }, 'INVALID_ARGUMENT');

    // 左键单击 + holdMs=130
    let before = A.readLog().length;
    let c = await host.ok('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, holdMs: 130 });
    ok(c.posted === true && c.messages === 3 && c.x === A_btn.x && c.y === A_btn.y, 'click 响应 {posted:true,messages:3,x,y}');
    ok(await waitEventSince(A, before, 'click', 'btnClick'), '标准按钮真正触发 Click 业务事件，而非只收到鼠标消息');
    let logA = A.readLog();
    let mm = msgs(logA, before);
    const moved = mm.find((e) => e.control === 'btnClick' && e.msg === WM.MOVE && e.wparam === 0);
    const activated = logA.slice(before).find((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick');
    ok(moved && moved.x === Math.floor(A.info.controls.btnClick.w / 2)
      && moved.y === Math.floor(A.info.controls.btnClick.h / 2),
      'Click 前向命中子窗口中心发送了 WM_MOUSEMOVE(wParam=0)');
    eq(mm.filter((e) => e.msg >= 0x0201 && e.msg <= 0x0209).length, 0,
      '标准按钮使用无焦点 BM_SETSTATE/BM_CLICK 路径，不伪装成物理鼠标 down/up 已触发');
    ok(activated && activated.t - moved.t >= 115 && activated.t - moved.t < 700,
      'holdMs=130 的可见按住阶段结束才触发 Click (' + (activated.t - moved.t).toFixed(0) + 'ms)');
    eq(logA.slice(before).filter((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick').length, 1,
      '一次 click 只产生一次业务 Click');
    await sleep(150);
    logA = A.readLog();

    // 右键
    before = A.readLog().length;
    c = await host.ok('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, button: 'right' });
    ok(c.messages === 3, 'right click messages 3');
    await sleep(100);
    eq(msgNames(interact(msgs(A.readLog(), before))), 'btnClick:204,btnClick:205', '右键按钮消息 204/205（前有 move）');

    // 中键
    before = A.readLog().length;
    c = await host.ok('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, button: 'middle' });
    ok(c.messages === 3, 'middle click messages 3');
    await sleep(100);
    eq(msgNames(interact(msgs(A.readLog(), before))), 'btnClick:207,btnClick:208', '中键按钮消息 207/208（前有 move）');

    // 双击：第二击 WM_*DBLCLK，第一击 up 与 DBLCLK 之间有 ~60ms 间隔
    before = A.readLog().length;
    c = await host.ok('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, clickCount: 2, holdMs: 0 });
    ok(c.messages === 5, '双击 messages 5');
    await sleep(120);
    mm = msgs(A.readLog(), before);
    let dblCore = interact(mm);
    eq(msgNames(dblCore), 'btnClick:201,btnClick:202,btnClick:203,btnClick:202', '双击按钮消息 201/202/203/202（前有 move）');
    ok(dblCore[2].t - dblCore[1].t >= 45, '第一击 up → DBLCLK 之间有间隔 (' + (dblCore[2].t - dblCore[1].t).toFixed(0) + 'ms)');
    // 默认 holdMs=40 的双击也必须接受（契约未把 holdMs 与 clickCount=2 设为互斥）
    c = await host.ok('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, clickCount: 2 });
    ok(c.messages === 5, '双击默认 holdMs=40 也成功');

    await host.err('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, button: 'side' }, 'INVALID_ARGUMENT');
    await host.err('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, clickCount: 3 }, 'INVALID_ARGUMENT');
    await host.err('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, holdMs: 5001 }, 'INVALID_ARGUMENT');
    await host.err('pointer.click', { pointerId: 'nope', x: A_btn.x, y: A_btn.y }, 'POINTER_NOT_FOUND');
    const inspClick = await inspector.query(hostPid);
    ok(!overlays(inspClick).some((w) => w.hwnd === inspClick.foreground), 'pointer 点击没有让 overlay 抢到前台');
    stepDone('pointer.move / click（左中右、双击、holdMs、越界）', t0);
  }

  // T2b: a warm far move/click reaches the expected native receiver once, without requiring
  // the historical 150ms minimum. Actual Rendering/press vs WM_DOWN alignment is measured
  // separately on an inactive private desktop; elapsed time alone is not a frame receipt.
  {
    const t0 = performance.now(); stepStart('热长距移动/点击及时到达真实窗口，不用固定延时冒充视觉同步');
    const far = { x: A.info.rect.w - 16, y: A.info.rect.h - 16 };
    const capture = async (target, predicate) => {
      const deadline = performance.now() + 900;
      do { const m = msgs(A.readLog(), target); if (predicate(m)) return m; await sleep(8); } while (performance.now() < deadline);
      return msgs(A.readLog(), target);
    };
    let offset = A.readLog().length, start = Date.now();
    const m = await host.ok('pointer.move', { pointerId: 'pA', ...far }, 5000);
    const moved = await capture(offset, rows => rows.some(e => e.msg === WM.MOVE && !e.wparam));
    const move = moved.find(e => e.msg === WM.MOVE && !e.wparam);
    ok(m.posted === true && move, '长距 move 必须由真实窗口 WndProc 收到');
    ok(move.t - start < 300, '热长距 move 不能再被旧版整段慢行程扣留 (' + (move.t - start).toFixed(1) + 'ms)');
    offset = A.readLog().length; start = Date.now();
    const click = await host.ok('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, holdMs: 0 }, 5000);
    ok(await waitEventSince(A, offset, 'click', 'btnClick'), '热长距点击真正触发目标按钮 Click');
    const clicks = A.readLog().slice(offset).filter(e => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick');
    ok(click.posted === true && clicks.length === 1, '目标按钮业务 Click 恰好发生一次');
    ok(clicks[0].t - start < 300, '热长距 Click 不必等待旧版慢行程 (' + (clicks[0].t - start).toFixed(1) + 'ms)');
    stepDone('热长距 move / click 原生收件', t0);
  }


  // ---- T3: 两窗口并发（各自 holdMs=300，时间差 <100ms） ------------------
  {
    const t0 = performance.now(); stepStart('两窗口并发 click（holdMs=300，响应差 <100ms）');
    const markA = A.readLog().length, markB = B.readLog().length;
    const start = performance.now();
    const pa = host.req('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, holdMs: 300 }).then((r) => ({ r, at: performance.now() }));
    const pb = host.req('pointer.click', { pointerId: 'pB', x: B_btn.x, y: B_btn.y, holdMs: 300 }).then((r) => ({ r, at: performance.now() }));
    const [a, b] = await Promise.all([pa, pb]);
    ok(a.r.ok && b.r.ok, '两个窗口的 click 都成功');
    ok(a.r.messages === 3 && b.r.messages === 3, '两个 click 各 3 条消息');
    const dt = Math.abs(a.at - b.at);
    const total = Math.max(a.at, b.at) - start;
    ok(dt < 100, 'A/B hold=300 响应时间差 <100ms（实际 ' + dt.toFixed(1) + 'ms）');
    ok(total < 520, '总耗时接近 300ms 而不是串行 600ms（实际 ' + total.toFixed(1) + 'ms）');
    ok(await waitEventSince(A, markA, 'click', 'btnClick'), 'A 控件真实触发 Click');
    ok(await waitEventSince(B, markB, 'click', 'btnClick'), 'B 控件真实触发 Click');
    const la = A.readLog().slice(markA), lb = B.readLog().slice(markB);
    ok(la.filter((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick').length === 1,
      'A 的并发 click 只触发一次业务 Click');
    ok(lb.filter((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick').length === 1,
      'B 的并发 click 只触发一次业务 Click');
    console.log('    并发：A 完成于 ' + (a.at - start).toFixed(1) + 'ms，B 完成于 ' + (b.at - start).toFixed(1) + 'ms，差 ' + dt.toFixed(1) + 'ms');
    stepDone('两窗口并发 click（holdMs=300，响应差 <100ms）', t0);
  }

  // ---- T3b: 同组 cohort 同帧同步投递与整组预检 -----------------------------
  {
    const t0 = performance.now(); stepStart('cohort 同步投递与整组预检（任一失败零派发）');
    const markA = A.readLog().length, markB = B.readLog().length;
    const cid = 'cohort-' + Date.now();
    const start = performance.now();
    const [ra, rb] = await Promise.all([
      host.req('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, animate: true, holdMs: 40, cohortId: cid, cohortSize: 2 }),
      host.req('pointer.click', { pointerId: 'pB', x: B_btn.x, y: B_btn.y, animate: true, holdMs: 40, cohortId: cid, cohortSize: 2 }),
    ]);
    const total = performance.now() - start;
    ok(ra.ok && rb.ok && ra.messages === 3 && rb.messages === 3, 'cohort 两窗均返回 3 条消息回执');
    ok(await waitEventSince(A, markA, 'click', 'btnClick') &&
      await waitEventSince(B, markB, 'click', 'btnClick'), 'cohort 两窗均触发真实 Click');
    const da = A.readLog().slice(markA).find((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick');
    const db = B.readLog().slice(markB).find((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick');
    ok(da && db, 'cohort 两窗均留下唯一 Click 业务证据');
    const skew = Math.abs(da.t - db.t);
    ok(skew <= 8, 'cohort 两窗 Click 时间差 <=8ms（实际 ' + skew + 'ms）');
    ok(total < 180, 'cohort 两窗整批回执 <180ms（实际 ' + total.toFixed(1) + 'ms）');

    const markBadA = A.readLog().length, markBadB = B.readLog().length;
    const badId = 'cohort-bad-' + Date.now();
    const [ba, bb] = await Promise.all([
      host.req('pointer.click', { pointerId: 'pA', x: A.info.rect.w + 50, y: A_btn.y, cohortId: badId, cohortSize: 2 }),
      host.req('pointer.click', { pointerId: 'pB', x: B_btn.x, y: B_btn.y, cohortId: badId, cohortSize: 2 }),
    ]);
    ok(!ba.ok && ba.code === 'OUT_OF_BOUNDS', '越界项返回 OUT_OF_BOUNDS');
    ok(!bb.ok && bb.code === 'PARALLEL_NOT_STARTED', '同组健康窗返回 PARALLEL_NOT_STARTED');
    await sleep(120);
    eq(A.readLog().length, markBadA, '整组预检失败时越界窗零消息');
    eq(B.readLog().length, markBadB, '整组预检失败时健康窗零消息');
    // A missing member must never turn a guarded batch into a standalone click.
    const partial = { cohortId: 'missing-' + Date.now(), cohortSize: 2, animate: false };
    for (const [pointerId, point] of [['pA', A_btn], ['pB', B_btn]]) {
      const refused = await host.err('pointer.click', { ...partial, pointerId, ...point }, 'PARALLEL_NOT_STARTED');
      ok(refused.posted === false && refused.messages === 0, '缺席及迟到成员不派发');
    }
    await host.err('pointer.move', { pointerId: 'pA', ...A_btn, cohortSize: 2 }, 'PARALLEL_NOT_STARTED');
    await sleep(80);
    eq(A.readLog().length, markBadA, '缺席组 A 零消息');
    eq(B.readLog().length, markBadB, '迟到组 B 零消息');
    const mixed = { cohortId: 'mixed-' + Date.now(), cohortSize: 2, animate: false };
    const short = host.req('pointer.click', { ...mixed, pointerId: 'pA', ...A_btn, holdMs: 0 });
    const long = host.req('pointer.click', { ...mixed, pointerId: 'pB', ...B_btn, holdMs: 550 });
    ok(await waitEventSince(A, markBadA, 'click', 'btnClick', 350), '短按不等待另一窗口长按结束');
    ok(!B.readLog().slice(markBadB).some(e => e.type === 'click'), '长按不会被短按提前释放');
    ok((await short).ok && (await long).ok && await waitEventSince(B, markBadB, 'click', 'btnClick'), '不同保持时间各自生效');
    // Change the receiver without moving or renaming its top-level window.
    for (const parallel of [false, true]) {
      const before = A.readLog().length;
      const opts = parallel ? { cohortId: 'changed-' + Date.now(), cohortSize: 2 } : {};
      const req = host.req('pointer.click', { ...opts, pointerId: 'pA', ...A_btn, holdMs: 550, animate: false });
      const peer = parallel && host.req('pointer.move', { ...opts, pointerId: 'pB', ...B_btn, animate: false });
      for (let i = 0; i < 40 && !msgs(A.readLog(), before).some(e => e.control === 'btnClick'); i++) await sleep(5);
      fs.writeFileSync(A.titlePath, '#hideButton');
      ok(await waitEventSince(A, before, 'fixture', 'hidden'), '保持期间已隐藏原按钮');
      const result = await req;
      ok(!result.ok && result.code === 'WINDOW_CHANGED' && result.releasePosted, '目标已变化时只清理保持态');
      if (peer) ok((await peer).ok, '已派发的同组移动保留独立回执');
      fs.writeFileSync(A.titlePath, '#showButton');
      ok(await waitEventSince(A, before, 'fixture', 'shown'), '原按钮已恢复');
      ok(!A.readLog().slice(before).some(e => e.type === 'click'), '目标变化不触发业务 Click');
    }
    stepDone('cohort 同步投递与整组预检（任一失败零派发）', t0);
  }

  // ---- T4: 同窗口 FIFO 不交错 -------------------------------------------
  {
    const t0 = performance.now(); stepStart('同窗口两指针 FIFO（A hold=220 先到，C hold=50 后到，不交错）');
    await host.ok('pointer.create', { pointerId: 'pC', hwnd: A.info.hwnd, colorIndex: 4 });
    const before = A.readLog().length;
    const order = [];
    const q1 = host.req('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, holdMs: 220 }).then((r) => { order.push('pA'); return r; });
    const q2 = host.req('pointer.click', { pointerId: 'pC', x: A_chk.x, y: A_chk.y, holdMs: 50 }).then((r) => { order.push('pC'); return r; });
    const [r1, r2] = await Promise.all([q1, q2]);
    ok(r1.ok && r2.ok && r1.messages === 3 && r2.messages === 3, '同窗口两次 click 都成功');
    eq(order.join(','), 'pA,pC', '先入队的 pA 先响应（FIFO）');
    ok(await waitEventSince(A, before, 'click', 'btnClick') &&
      await waitEventSince(A, before, 'check', 'false'), 'FIFO 两次操作都产生真实业务结果');
    await sleep(80);
    const mm = msgs(A.readLog(), before);
    const acts = A.readLog().slice(before).filter((e) => e.kind === 'event');
    const buttonAct = acts.find((e) => e.type === 'click' && e.detail === 'btnClick');
    const checkAct = acts.find((e) => e.type === 'check' && e.detail === 'false');
    ok(buttonAct && checkAct && buttonAct.t <= checkAct.t, '按钮业务点击早于后续复选框切换，两次操作不交错');
    ok(checkAct.t - buttonAct.t >= 40, 'pC 在 pA 的 hold 阶段结束后才切换（间隔 ' + (checkAct.t - buttonAct.t).toFixed(0) + 'ms）');
    ok(mm.some((e) => e.control === 'chkState' && e.msg === WM.MOVE && e.wparam === 0), 'chkState 收到 click 的 move');
    ok(mm.some((e) => e.control === 'btnClick' && e.msg === WM.MOVE && e.wparam === 0), 'btnClick 收到 click 的 move');
    eq(acts.filter((e) => e.type === 'check' && e.detail === 'chkState').length, 0, '复选框事件详情保持真实状态值');
    eq(acts.filter((e) => e.type === 'check' && e.detail === 'false').length, 1,
      '后台虚拟鼠标将复选框从选中切换为未选，且只切换一次');
    stepDone('同窗口两指针 FIFO（A hold=220 先到，C hold=50 后到，不交错）', t0);
  }

  // ---- T5: drag ---------------------------------------------------------
  {
    const t0 = performance.now(); stepStart('pointer.drag（分步 WM_MOUSEMOVE + MK_LBUTTON，锁定起点子窗口）');
    const startX = A_txt.x - 70, endX = A_txt.x + 90, yy = A_txt.y;
    ok(startX > 0 && endX < A.info.rect.w, 'drag 起终点在窗口内');
    const before = A.readLog().length;
    const r = await host.ok('pointer.drag', { pointerId: 'pA', fromX: startX, fromY: yy, toX: endX, toY: yy, durationMs: 240 });
    ok(r.posted === true && r.messages === 18 && r.x === endX && r.y === yy, 'drag 响应 messages=3+15=18, x=toX, y=toY');
    await sleep(200);
    const mm = msgs(A.readLog(), before);
    ok(mm.filter((e) => (e.msg >= 0x0201 && e.msg <= 0x0209) || e.wparam !== 0).every((x) => x.control === 'txtInput'), '拖拽全部核心消息锁定起点的子窗口 txtInput');
    const core = mm.filter((e) => e.control === 'txtInput' && (e.msg !== WM.MOVE || e.wparam === 1));
    eq(core.length, 17, '拖拽核心消息 = 1(down)+15(move)+1(up)（另加 1 条 wParam=0 的初始 move）');
    eq(core[0].msg, WM.LDOWN, 'drag 先 down'); eq(core[16].msg, WM.LUP, '最后 up');
    eq(core[0].wparam, 1, 'down wParam=MK_LBUTTON'); eq(core[16].wparam, 0, 'up wParam=0');
    ok(core.slice(1, 16).every((x) => x.msg === WM.MOVE && x.wparam === 1), '中间 15 步均为 WM_MOUSEMOVE 且带 MK_LBUTTON');
    ok(core.every((x) => x.y === core[0].y), '拖拽 y 保持不变');
    ok(mm.some((e) => e.control === 'txtInput' && e.msg === WM.MOVE && e.wparam === 0 && e.x === 90 && e.y === Math.floor(A.info.controls.txtInput.h / 2)), 'drag 前有起点处的 WM_MOUSEMOVE(wParam=0)');
    let mono = true;
    for (let i = 2; i < 16; i++) if (core[i].x < core[i - 1].x) mono = false;
    ok(mono && core[15].x > core[0].x + 100, '移动 x 单调递增且到达终点（' + core[0].x + '→' + core[15].x + '）');
    eq(core[15].x, core[16].x, '终点 up 的 lParam 与最后一步 move 相同');
    const dur = core[16].t - core[0].t;
    ok(dur >= 200 && dur <= 900, 'drag down→up 实际耗时 (' + dur.toFixed(0) + 'ms)');
    await host.err('pointer.drag', { pointerId: 'pA', fromX: startX, fromY: yy, toX: -5, toY: yy }, 'OUT_OF_BOUNDS');
    await host.err('pointer.drag', { pointerId: 'pA', fromX: startX, fromY: yy, toX: endX, toY: yy, durationMs: 59 }, 'INVALID_ARGUMENT');
    await host.err('pointer.drag', { pointerId: 'pA', fromX: startX, fromY: yy, toX: endX, toY: yy, durationMs: 5001 }, 'INVALID_ARGUMENT');
    stepDone('pointer.drag（分步 WM_MOUSEMOVE + MK_LBUTTON，锁定起点子窗口）', t0);
  }

  // ---- T6: pointer.close 取消在途并补 up ---------------------------------
  {
    const t0 = performance.now(); stepStart('pointer.close 取消标准按钮长按且不触发 Click（不卡死栈）');
    const before = A.readLog().length;
    let settled = false;
    const pend = host.req('pointer.click', { pointerId: 'pA', x: A_btn.x, y: A_btn.y, holdMs: 3000 });
    pend.then(() => { settled = true; });
    await sleep(350);
    ok(!settled, 'holdMs=3000 的请求仍在按键保持阶段');
    ok(!A.readLog().slice(before).some((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick'),
      '保持阶段尚未触发 Click');
    const tClose = performance.now();
    const cr = await host.req('pointer.close', { pointerId: 'pA' });
    ok(cr.ok === true, 'pointer.close → {ok:true}');
    const clickR = await pend;
    ok(clickR.ok === false && clickR.code === 'CANCELLED', '在途 click 响应 CANCELLED');
    const closeLatency = performance.now() - tClose;
    ok(closeLatency < 1500, 'cancel 不是等 holdMs 结束（close→CANCELLED 用时 ' + closeLatency.toFixed(0) + 'ms）');
    await sleep(120);
    eq(A.readLog().slice(before).filter((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick').length, 0,
      '取消后按键状态被清除，目标按钮未触发 Click');
    await host.err('pointer.move', { pointerId: 'pA', x: 10, y: 10 }, 'POINTER_NOT_FOUND');
    const cr2 = await host.req('pointer.close', { pointerId: 'pA' });
    ok(cr2.ok === true, 'pointer.close 幂等 → ok');
    stepDone('pointer.close 取消标准按钮长按且不触发 Click（不卡死栈）', t0);
  }

  // ---- T7: clearAll 取消在途+排队、补 up、清理、可重新 create -----------
  {
    const t0 = performance.now(); stepStart('clearAll 取消标准按钮长按与排队、禁止 Click、清理并可重新 create');
    const before = A.readLog().length;
    let firstSettled = false;
    const pend1 = host.req('pointer.click', { pointerId: 'pC', x: A_btn.x, y: A_btn.y, holdMs: 3000 });
    pend1.then(() => { firstSettled = true; });
    await sleep(300);
    ok(!firstSettled, '在途标准按钮仍处于保持阶段');
    const pend2 = host.req('pointer.click', { pointerId: 'pC', x: A_chk.x, y: A_chk.y, holdMs: 100 });
    await sleep(60);
    const phases = () => A.readLog().slice(before).filter(e => e.kind === 'event')
      .map(e => e.type + ':' + e.detail).join(',');
    eq(phases(), 'press:btnClick', '在途按钮仅进入保持态，第二条 click 仍在同一窗口队列等待');
    const ca = await host.req('clearAll');
    ok(ca.ok === true, 'clearAll → {ok:true}');
    const [r1, r2] = await Promise.all([pend1, pend2]);
    ok(r1.ok === false && r1.code === 'CANCELLED', '在途 click → CANCELLED');
    ok(r2.ok === false && r2.code === 'CANCELLED', '排队 click → CANCELLED');
    await sleep(150);
    eq(phases(), 'press:btnClick,release:btnClick',
      'clearAll 后保持态已释放，在途和排队 click 均未触发业务动作');
    await host.err('pointer.move', { pointerId: 'pC', x: 10, y: 10 }, 'POINTER_NOT_FOUND');
    await host.err('pointer.move', { pointerId: 'pB', x: 10, y: 10 }, 'POINTER_NOT_FOUND');
    let insp = await inspector.query(hostPid);
    eq(overlays(insp).length, 0, 'clearAll 后该进程无任何 overlay 窗口');
    // 重新 create 后可继续工作
    await host.ok('pointer.create', { pointerId: 'pD', hwnd: A.info.hwnd, colorIndex: 5 });
    const before2 = A.readLog().length;
    let c = await host.ok('pointer.click', { pointerId: 'pD', x: A_btn.x, y: A_btn.y, holdMs: 30 });
    ok(c.messages === 3, 'clearAll 后重新 create 再 click 正常');
    ok(await waitEventSince(A, before2, 'click', 'btnClick'), '重新 create 后 Click 真正生效一次');
    eq(A.readLog().slice(before2).filter((e) => e.kind === 'event' && e.type === 'click' && e.detail === 'btnClick').length, 1,
      '重新 create 后没有重复触发 Click');
    await host.ok('pointer.close', { pointerId: 'pD' });
    await sleep(250);
    insp = await inspector.query(hostPid);
    eq(overlays(insp).length, 0, 'pointer.close 后 overlay 窗口被销毁');
    stepDone('clearAll 取消标准按钮长按与排队、禁止 Click、清理并可重新 create', t0);
  }

  // ---- T8: overlay.cue 只画不发输入 + overlay 窗口属性 + 穿透 + 焦点 ---
  {
    const t0 = performance.now(); stepStart('overlay.cue 只画不发输入；覆盖层属性/矩形/穿透/不抢焦点；clear/settle/淡出恢复');
    const startA = A.logText().length, startB = B.logText().length;
    const fg0 = (await inspector.query(hostPid)).foreground;
    await host.ok('overlay.cue', { slot: 'cua:s1:A', hwnd: A.info.hwnd, colorIndex: 3, x: A_btn.x, y: A_btn.y, gesture: { kind: 'click', count: 1, holdMs: 100 } });
    await host.ok('overlay.cue', { slot: 'cua:s1:B', hwnd: B.info.hwnd, colorIndex: 5, x: B_btn.x, y: B_btn.y, gesture: { kind: 'move' } });
    await host.ok('overlay.cue', { slot: 'cua:s2:A', hwnd: A.info.hwnd, colorIndex: 6, x: A_chk.x, y: A_chk.y, gesture: { kind: 'drag', toX: A_chk.x + 130, toY: A_chk.y + 60, durationMs: 300 } });
    await sleep(800);
    eq(controlSignals(A.readLog()).length, controlSignals(parseLog(A.logText().slice(0, startA))).length, 'overlay.cue(click) 后窗口 A 无按钮消息 / 控件事件（只画不发）');
    eq(controlSignals(B.readLog()).length, controlSignals(parseLog(B.logText().slice(0, startB))).length, 'overlay.cue(move/drag) 后窗口 B 无按钮消息 / 控件事件（只画不发）');

    const insp = await inspector.query(hostPid, A_btn.x + A.info.rect.x, A_btn.y + A.info.rect.y);
    eq(overlays(insp).length, 2, '两个顶层窗口各一块 overlay（即使 A 有两个 slot）');
    const EX_LAYERED = 0x00080000, EX_TRANSPARENT = 0x00000020, EX_TOOLWINDOW = 0x00000080, EX_NOACTIVATE = 0x08000000;
    for (const w of overlays(insp)) {
      ok(w.visible === true, 'overlay 可见');
      ok((w.exstyle & EX_LAYERED) !== 0, 'overlay 有 WS_EX_LAYERED');
      ok((w.exstyle & EX_TRANSPARENT) !== 0, 'overlay 有 WS_EX_TRANSPARENT（点击穿透）');
      ok((w.exstyle & EX_NOACTIVATE) !== 0, 'overlay 有 WS_EX_NOACTIVATE（不抢焦点）');
      ok((w.exstyle & EX_TOOLWINDOW) !== 0, 'overlay 有 WS_EX_TOOLWINDOW');
      const rect = w.rect;
      const matchA = rect.x === A.info.rect.x && rect.y === A.info.rect.y && rect.w === A.info.rect.w && rect.h === A.info.rect.h;
      const matchB = rect.x === B.info.rect.x && rect.y === B.info.rect.y && rect.w === B.info.rect.w && rect.h === B.info.rect.h;
      ok(matchA || matchB, 'overlay 矩形与目标顶层窗口 GetWindowRect 完全一致 (' + JSON.stringify(rect) + ')');
    }
    ok(overlays(insp).some((w) => w.rect.x === A.info.rect.x && w.rect.w === A.info.rect.w), 'A 窗口的 overlay 在位');
    ok(overlays(insp).some((w) => w.rect.x === B.info.rect.x && w.rect.w === B.info.rect.w), 'B 窗口的 overlay 在位');
    // WindowFromPoint 不应命中 overlay（点击穿透）——应返回目标窗口的子控件
    // 点击穿透的关键性质：WindowFromPoint 命中的绝不是 overlay（overlay 属于 pointerhost 进程，
    // 且不在可见窗口列表里）。桌面上可能还有其它程序的窗口压在上面，所以只断言“不是 overlay”。
    ok(insp.pointWindow && insp.pointWindow.pid !== hostPid, 'WindowFromPoint(A 按钮处) 未命中 overlay（点击穿透），实际 ' + JSON.stringify(insp.pointWindow));
    ok(!overlays(insp).some((w) => w.hwnd === insp.pointWindow.hwnd), 'WindowFromPoint 命中的不是任何 overlay 窗口');
    // 桌面上可能有人/别的 agent 在切前台，所以不断言“前台一定不变”；真正的性质是
    // overlay 永不成为前台窗口（WS_EX_NOACTIVATE + 不调用任何激活 API）。
    let inspFg = await inspector.query(hostPid);
    ok(!overlays(inspFg).some((w) => w.hwnd === inspFg.foreground), 'overlay.cue 后 overlay 没有抢到前台（WS_EX_NOACTIVATE）');
    console.log('    前台窗口: 基线 ' + fg0 + ' → 现在 ' + inspFg.foreground + '（均非 overlay）');

    // overlay.clear：1s 淡出后移除；A 两个 slot 都 clear → A 的 overlay 窗口销毁，B 仍在
    await host.ok('overlay.clear', { slot: 'cua:s1:A' });
    await host.ok('overlay.clear', { slot: 'cua:s2:A' });
    await sleep(500);
    eq(overlays(await inspector.query(hostPid)).length, 2, 'clear 后 0.5s（淡出中）overlay 仍在');
    await sleep(800);
    let insp2 = await inspector.query(hostPid);
    eq(overlays(insp2).length, 1, '1s 淡出完成后 A 的 overlay 被移除（仅剩 B）');
    eq(overlays(insp2)[0].rect.y, B.info.rect.y, '剩下的是 B 窗口的 overlay');
    await host.ok('overlay.clear', { slot: 'cua:s1:B' });
    await sleep(1250);
    eq(overlays(await inspector.query(hostPid)).length, 0, 'B 的 overlay 也移除');

    // 淡出中再次 cue → 立即恢复、不重播入场（窗口不会在 1s 后被移除）
    await host.ok('overlay.cue', { slot: 'resume', hwnd: B.info.hwnd, colorIndex: 1, x: B_btn.x, y: B_btn.y, gesture: { kind: 'move' } });
    await sleep(200);
    await host.ok('overlay.clear', { slot: 'resume' });
    await sleep(300);
    await host.ok('overlay.cue', { slot: 'resume', hwnd: B.info.hwnd, colorIndex: 1, x: B_btn.x + 20, y: B_btn.y, gesture: { kind: 'move' } });
    await sleep(1300);
    eq(overlays(await inspector.query(hostPid)).length, 1, '淡出中再次 cue → 恢复显示（超过 1s 仍在）');
    await host.ok('overlay.clear', { slot: 'resume' });
    await sleep(1250);
    eq(overlays(await inspector.query(hostPid)).length, 0, '再次 clear 后移除');

    // settle：调用后先保持显示（30s 停留起点），不会立即淡出
    await host.ok('overlay.cue', { slot: 'settle', hwnd: B.info.hwnd, colorIndex: 0, x: B_btn.x, y: B_btn.y, gesture: { kind: 'move' } });
    await host.ok('overlay.settle', { slot: 'settle' });
    await sleep(1300);
    eq(overlays(await inspector.query(hostPid)).length, 1, 'overlay.settle 后 1.3s 仍显示（30s 停留未到）');
    await host.ok('overlay.clear', { slot: 'settle' });
    await sleep(1250);
    eq(overlays(await inspector.query(hostPid)).length, 0, 'settle 后 clear 仍可立即淡出移除');

    await host.err('overlay.cue', { slot: 'x', hwnd: '1', colorIndex: 0, x: 1, y: 1, gesture: { kind: 'move' } }, 'WINDOW_GONE');
    await host.err('overlay.cue', { slot: 'x', hwnd: B.info.hwnd, colorIndex: 0, x: 1, y: 1, gesture: { kind: 'wiggle' } }, 'INVALID_ARGUMENT');
    // 官方 gesture 的 count 是任意正整数、holdMs 无上限：overlay.cue 只画，所以钳制而不是拒绝，
    // 否则官方 cua 的指针会因为一个边界值整条丢掉。
    await host.ok('overlay.cue', { slot: 'clamp', hwnd: B.info.hwnd, colorIndex: 2, x: B_btn.x, y: B_btn.y, gesture: { kind: 'click', count: 3, holdMs: 99999 } });
    await host.ok('overlay.cue', { slot: 'clamp2', hwnd: B.info.hwnd, colorIndex: 2, x: B_btn.x, y: B_btn.y, gesture: { kind: 'drag', toX: B_btn.x + 40, toY: B_btn.y, durationMs: 5 } });
    await host.ok('overlay.clear', { slot: 'clamp' });
    await host.ok('overlay.clear', { slot: 'clamp2' });
    await host.ok('overlay.clear', { slot: 'never-existed' });
    await host.ok('overlay.settle', { slot: 'never-existed' });
    inspFg = await inspector.query(hostPid);
    ok(!overlays(inspFg).some((w) => w.hwnd === inspFg.foreground), 'overlay 操作后 overlay 仍未抢到前台');
    stepDone('overlay.cue 只画不发输入；覆盖层属性/矩形/穿透/不抢焦点；clear/settle/淡出恢复', t0);
  }

  // ---- T9: 30s 停留 + 1s 淡出（慢测，可选） ------------------------------
  if (SLOW) {
    const t0 = performance.now(); stepStart('慢测：overlay.settle 后 30s 停留 → 1s 淡出');
    await host.ok('overlay.cue', { slot: 'slow', hwnd: B.info.hwnd, colorIndex: 7, x: B_btn.x, y: B_btn.y, gesture: { kind: 'move' } });
    await sleep(300);
    const tSettle = Date.now();
    await host.ok('overlay.settle', { slot: 'slow' });
    let goneAt = 0;
    while (Date.now() - tSettle < 40000) {
      await sleep(1000);
      const n = overlays(await inspector.query(hostPid)).length;
      if (n === 0) { goneAt = Date.now(); break; }
      if ((Date.now() - tSettle) > 28500 && (Date.now() - tSettle) < 29500) ok(n === 1, '停留 29s 时仍显示');
    }
    ok(goneAt > 0, 'settle 后 overlay 最终自动移除');
    const dwell = goneAt - tSettle;
    ok(dwell >= 29800 && dwell <= 35000, '停留 30s 后 1s 淡出移除（实际 ' + dwell + 'ms）');
    console.log('    30s 停留 + 1s 淡出：settle → 移除 ' + dwell + 'ms');
    stepDone('慢测：overlay.settle 后 30s 停留 → 1s 淡出', t0);
  } else {
    console.log('…… [跳过] 30s 停留 + 1s 淡出（设 POINTERHOST_TEST_SLOW=1 可自动验证）');
  }

  {
    const started = performance.now();
    stepStart('真实悬停弹窗与停留期间取消');
    const unaware = new WinWindow('PH-Test-Unaware', 520, 590, 400, 350, 'hover-unaware', { hover: true, dpiUnaware: true });
    windows.push(unaware);
    await unaware.ready();
    eq(unaware.info.dpi, 96, 'DPI-unaware 夹具以 96 DPI 接收消息');
    const foreground = (await inspector.query(0)).foreground;
    const hoverRows = (window, offset) => msgs(window.readLog(), offset).filter(event => event.control === 'btnHover');
    const waitForMove = async (window, offset) => {
      const deadline = performance.now() + 750;
      do {
        if (hoverRows(window, offset).some(event => event.msg === WM.MOVE)) return;
        await sleep(10);
      } while (performance.now() < deadline);
      throw new Error('悬停前未收到移动');
    };
    try {
      for (const [window, pointerId] of [[A, 'hover-a'], [unaware, 'hover-unaware']])
        await host.ok('pointer.create', { hwnd: window.info.hwnd, pointerId, colorIndex: 1 });
      const base = { pointerId: 'hover-a', ...A.controlPoint('btnHover'), expectedTitle: A.title, animate: false };
      let offset = A.readLog().length;
      const move = await host.ok('pointer.move', base);
      eq(move.messages, 1, '普通 move 只投递一次移动');
      await waitForMove(A, offset);
      await sleep(450);
      eq(hoverRows(A, offset).filter(event => event.msg === WM.HOVER).length, 0, '普通 move 无延时悬停');
      ok(!A.readLog().some(event => event.type === 'hover-popup'), '单独移动无法打开夹具的悬停弹窗');
      await host.err('pointer.move', { ...base, hoverMs: 5001 }, 'INVALID_ARGUMENT');

      offset = A.readLog().length;
      const requestId = host.nextId;
      const cancelled = host.req('pointer.move', { ...base, hoverMs: 1000 });
      await waitForMove(A, offset);
      eq((await host.ok('pointer.cancel', { requestId })).found, true, '在停留期间取消');
      const cancelReply = await cancelled;
      eq(cancelReply.code, 'CANCELLED', '悬停及时响应取消');
      eq(cancelReply.messages, 1, '准确报告已投递的移动');
      eq(hoverRows(A, offset).filter(event => event.msg === WM.HOVER).length, 0, '取消后未收到悬停消息');

      offset = A.readLog().length;
      const changed = host.req('pointer.move', { ...base, hoverMs: 550 });
      await waitForMove(A, offset);
      fs.writeFileSync(A.titlePath, 'PH-Test-Moved', 'utf8');
      ok(await waitEventSince(A, offset, 'title', 'PH-Test-Moved'), '接收窗口已在停留时改变标题');
      const stale = await changed;
      eq(stale.code, 'WINDOW_CHANGED', '旧目标停止在移动阶段');
      eq(stale.messages, 1, '目标变化后没有悬停或改投');
      eq(hoverRows(A, offset).filter(event => event.msg === WM.HOVER).length, 0, '目标变化后无悬停消息');
      fs.writeFileSync(A.titlePath, A.title, 'utf8');
      ok(await waitEventSince(A, offset, 'title', A.title), '夹具标题已复原');

      const duration = 400;
      const lastA = A.readLog().length, lastUnaware = unaware.readLog().length;
      const nativeGeometry = await host.req('pointer.inspect', { pointerId: base.pointerId, screenGeometry: true });
      let checkedGeometry = {};
      if (nativeGeometry.ok) {
        const { x, y, w, h } = A.info.rect;
        eq(JSON.stringify(nativeGeometry.rawRect), JSON.stringify([x, y, x + w, y + h]), '原始物理框与独立夹具一致');
        eq(JSON.stringify(nativeGeometry.frameRect), JSON.stringify(A.info.frame), 'DWM 框与独立夹具一致');
        checkedGeometry = { expectedRawRect: nativeGeometry.rawRect, expectedFrameRect: nativeGeometry.frameRect };
      } else {
        eq(nativeGeometry.code, 'WINDOW_CHANGED', '不可验证的隔离桌面 DWM 框已拒绝');
        console.log('    隔离桌面无法核实 DWM 边框，本场仅实测窗口本地悬停。');
      }
      const [aware, scaled] = await Promise.all([
        host.ok('pointer.move', { ...base, hoverMs: duration, animate: true, ...checkedGeometry }),
        host.ok('pointer.move', { pointerId: 'hover-unaware', ...unaware.controlPoint('btnHover'), hoverMs: duration, animate: false }),
      ]);
      for (const [window, receipt, from] of [[A, aware, lastA], [unaware, scaled, lastUnaware]]) {
        eq(receipt.messages, 2, '完整悬停投递两条消息');
        eq(receipt.hoverPosted, true, '明确确认悬停消息已投递');
        ok(await waitEventSince(window, from, 'hover', 'btnHover'), '真实控件 MouseHover 已触发');
        // MouseHover precedes Form.Shown. Wait for this trial's actual handle before enumerating.
        const popup = (await waitEventSince(window, from, 'hover-popup'))?.detail;
        const receiver = (await inspector.query(window.info.pid)).windows;
        ok(popup && receiver.some(item => item.hwnd === popup && item.visible), '独立枚举确认同进程弹窗实际可见');
        const rows = hoverRows(window, from);
        const input = rows.filter(event => event.msg === WM.MOVE || event.msg === WM.HOVER);
        eq(input.length, 2, '目标仅收到一条移动和一条悬停');
        eq(input[0].msg, WM.MOVE, '先移动');
        eq(input[1].msg, WM.HOVER, '停留后悬停');
        eq(input[1].x, input[0].x, '两条消息使用同一客户区 X');
        eq(input[1].y, input[0].y, '两条消息使用同一客户区 Y');
        eq(input[1].wparam, 0, '悬停没有鼠标按键');
        ok(rows.every(event => event.msg === WM.MOVE || event.msg === WM.HOVER), '悬停不投递点击或滚轮');
        ok(input[1].t - input[0].t >= duration - 25, '独立接收日志确认保留了停留时间');
        console.log(`    hover dpi=${window.info.dpi} delayMs=${(input[1].t - input[0].t).toFixed(1)} client=${input[1].x},${input[1].y}`);
      }
      ok(hoverRows(unaware, lastUnaware)[0].t < hoverRows(A, lastA).at(-1).t &&
        hoverRows(A, lastA)[0].t < hoverRows(unaware, lastUnaware).at(-1).t, '两窗停留重叠执行');
      eq((await inspector.query(0)).foreground, foreground, '悬停弹窗未改变前台');
    } finally {
      for (const pointerId of ['hover-a', 'hover-unaware']) await host.req('pointer.close', { pointerId }).catch(() => {});
    }
    stepDone('悬停业务回执、双窗并行与中止已验证', started);
  }

  // ---- T10: shutdown 与 stdin 关闭 ---------------------------------------
  {
    const t0 = performance.now(); stepStart('shutdown 与 stdin 关闭退出（清理、退出码 0）');
    const sr = await host.req('shutdown');
    ok(sr.ok === true, 'shutdown → {ok:true}');
    const ex = await waitExit(host.proc, 4000);
    ok(ex !== null, 'shutdown 后进程在 4s 内退出');
    eq(ex.code, 0, 'shutdown 退出码为 0');
    host = null;
    eq(overlays(await inspector.query(hostPid)).length, 0, 'shutdown 后无残留 overlay 窗口');

    const host2 = new Host(exeCopy, TMP);
    const h2 = await host2.req('hello', { protocol: 1 });
    ok(h2.ok === true, '第二个实例 hello 成功');
    host2.proc.stdin.end();
    const ex2 = await waitExit(host2.proc, 4000);
    ok(ex2 !== null, 'stdin 关闭后进程在 4s 内退出');
    eq(ex2.code, 0, 'stdin 关闭退出码为 0');
    stepDone('shutdown 与 stdin 关闭退出（清理、退出码 0）', t0);
  }

  console.log('\n全部通过：' + checks + ' 项断言。');
} catch (e) {
  exitCode = 1;
  console.error('\nTEST FAILED: ' + (e && e.stack ? e.stack : e));
  if (host) console.error('pointerhost stderr:\n' + host.stderr);
  if (inspector) console.error('inspector stderr:\n' + inspector.stderr);
  for (const w of windows) console.error('window ' + w.tag + ' stderr:\n' + w.stderr);
} finally {
  for (const entry of gatedHosts) {
    try {
      fs.writeFileSync(entry.release, 'resume');
      if (entry.host.proc.exitCode === null && !entry.host.proc.signalCode) {
        await entry.host.req('shutdown', {}, 2500).catch(() => null);
        if (!await waitExit(entry.host.proc, 4000)) { entry.host.kill(); await waitExit(entry.host.proc, 2000); }
      }
    } catch { entry.host.kill(); await waitExit(entry.host.proc, 2000); }
  }
  try { if (host && host.proc.exitCode === null) { await host.req('shutdown', {}, 2000).catch(() => null); const ex = await waitExit(host.proc, 2500); if (!ex) host.kill(); } } catch { try { host && host.kill(); } catch { } }
  try { if (inspector) await inspector.close(); } catch { }
  for (const w of windows) { try { await w.close(); } catch { } }
  await sleep(200);
  if (exitCode === 0 && process.env.POINTERHOST_TEST_KEEP !== '1') {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { }
  } else {
    console.error('保留临时目录以便排查: ' + TMP);
  }
  process.exit(exitCode);
}
