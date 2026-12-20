/**
 * Border-only bridge to the official cua-animations executable.
 *
 * Official `dsh-cua-animations` is one host plugin that drives one animator process. It sends both
 * `point` (the blue virtual pointer) and `settle` (the window border). The animator itself keeps
 * those two drawings independent: only a `point` instruction creates the pointer surface; a
 * `settle` alone lights the `DSH window border`. To keep the official border while replacing every
 * pointer with YuPing's coloured layer, the official animation host plugin is not loaded and this
 * relay drives the same (unmodified) animator binary with `settle` / `clear` / `configure` only.
 *
 * No `point` instruction is ever written from here. The animator is the official executable from
 * @deepseek-ai/dsh-cua-animations; no official file is changed. The JSONL fields mirror the
 * protocol implemented by the animator's Instruction.cs; a missing or changed binary simply
 * disables the relay (the rest of the plugin keeps working).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ARCH_DIR = process.arch === 'arm64' ? 'win-arm64' : 'win32-x64';

/** Convert a path inside app.asar to the unpacked sibling Electron exposes for executables. */
function unpackAsarPath(p) {
  return p.replace(/([\\/])app\.asar(?=[\\/])/u, '$1app.asar.unpacked');
}

/**
 * Locate the official animator executable. The executable lives in the installed
 * @deepseek-ai/dsh-cua-animations package; in a packaged Desktop that directory is under
 * resources/app.asar.unpacked. Resolution is best effort: null means border relay disabled.
 * @param {{ require?: NodeRequire, env?: NodeJS.ProcessEnv, execPath?: string, resourcesPath?: string }} [options]
 */
export function resolveAnimatorExe(options = {}) {
  const env = options.env ?? process.env;
  const candidates = [];
  const suffix = join('native', 'bin', ARCH_DIR, 'dsh-cua-animator.exe');
  const fromRoot = (root) => root && join(root, ...suffix.split(/[\\/]/));

  if (env.DSH_CUA_ANIMATOR_EXE) candidates.push(env.DSH_CUA_ANIMATOR_EXE);

  // 1. Normal package resolution (works when the animations package is resolvable as a peer).
  try {
    const req = options.require ?? createRequire(import.meta.url);
    let resolved = null;
    try { resolved = req.resolve('@deepseek-ai/dsh-cua-animations/package.json'); } catch { resolved = null; }
    if (!resolved) {
      try { resolved = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-cua-animations/package.json')); } catch { resolved = null; }
    }
    if (resolved) candidates.push(unpackAsarPath(fromRoot(dirname(resolved))));
  } catch { /* resolution is optional: try the install-anchor fallbacks below */ }

  // 2. DSH_INSTALL_DIR points at .../node_modules/@deepseek-ai/dsh; the animator is its sibling.
  if (env.DSH_INSTALL_DIR) {
    candidates.push(unpackAsarPath(fromRoot(join(dirname(env.DSH_INSTALL_DIR), 'dsh-cua-animations'))));
  }

  // 3. Electron resources: <resources>/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-animations.
  const resources = options.resourcesPath ?? process.resourcesPath;
  if (resources) {
    candidates.push(unpackAsarPath(fromRoot(join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-animations'))));
  }

  // 4. A directly executed Desktop binary: <execDir>/resources/app.asar.unpacked/...
  const execPath = options.execPath ?? process.execPath;
  if (execPath) {
    candidates.push(unpackAsarPath(fromRoot(join(dirname(execPath), 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-animations'))));
  }

  for (const candidate of candidates) {
    try { if (candidate && existsSync(candidate)) return candidate; } catch { /* keep probing */ }
  }
  return null;
}

/**
 * Drives the official animator for borders only. It deliberately has no watch/point API.
 * The relay is lazy: no process is started until a border is actually requested or an explicit
 * configure asks for one. Settle/clear/configure calls never block the caller.
 */
export class BorderRelay {
  /**
   * @param {{ ctx?: any, store?: { winAnimOn?: boolean }, logger?: (message: string, level?: string) => void,
   *   exePath?: string | null, env?: NodeJS.ProcessEnv, spawn?: typeof spawn }} options
   */
  constructor({ ctx, store, logger = () => {}, exePath, env, spawn: spawnImpl = spawn } = {}) {
    this.ctx = ctx;
    this.store = store;
    this.logger = logger;
    this.exePath = exePath === undefined ? resolveAnimatorExe({ env }) : exePath;
    this.spawnImpl = spawnImpl;
    this.proc = null;
    this.sequence = 0;
    this.offs = [];
    this.disposed = false;
    this.attached = false;
    this.done = Promise.resolve();
    this.warnedMissing = false;
    this.partial = '';
    this.stderrTail = '';
  }

  get running() { return this.proc !== null; }

  /** Wire events: operation finished lights the border; turn/end and agent disposal clear it. */
  attach() {
    if (this.disposed || this.attached) return this;
    this.attached = true;
    const ctx = this.ctx;
    if (!ctx || typeof ctx.on !== 'function') return this;
    const on = (name, fn) => {
      try {
        const off = ctx.on(name, fn);
        if (typeof off === 'function') this.offs.push(off);
      } catch { /* an unavailable event bus only disables that hook */ }
    };

    // Mark the animation preference as consumed so the detail-page switch stays available even
    // though the official animations host plugin is not loaded. `configure()` still follows the
    // store (the same source the gain-layer preference bridge edits).
    try {
      const pref = typeof ctx.get === 'function' ? ctx.get('cuaAnimationPreference') : undefined;
      if (pref && typeof pref.register === 'function') {
        const off = pref.register();
        if (typeof off === 'function') this.offs.push(off);
      }
      if (pref && typeof pref.onChange === 'function') {
        const off = pref.onChange(() => {
          const blocked = pref.blocked?.get?.();
          if (typeof blocked === 'boolean' && this.store) {
            if (typeof this.store.setWinAnim === 'function') this.store.setWinAnim(!blocked);
            else this.store.winAnimOn = !blocked;
          }
          this.configure();
        });
        if (typeof off === 'function') this.offs.push(off);
      }
    } catch { /* optional preference service */ }

    on('cua/operation-submit', (ev) => {
      if (!ev || !ev.sessionId) return;
      const sessionId = String(ev.sessionId);
      const target = ev.target;
      let finished;
      try { finished = Promise.resolve(ev.finished); } catch { return; }
      void finished.then((res) => {
        const windowId = target?.windowId ?? res?.windowId;
        if (windowId !== undefined && windowId !== null && String(windowId) !== '') {
          this.settle(sessionId, String(windowId));
        }
      }).catch(() => { /* failed operations still settle exactly as the official host does */ });
    });
    on('session/event', (session, event) => {
      const type = event?.type ?? event?.kind;
      if (type !== 'turn/end') return;
      const sid = sessionIdOf(session, event);
      if (sid) this.clear(sid);
    });
    on('agent/disposed', ({ agent } = {}) => {
      const sid = agent?.id ?? agent?.sessionId;
      if (sid) this.clear(String(sid));
    });

    return this;
  }

  /** Current reduced-motion mode follows the same store field as the official preference bridge. */
  reducedMotion() { return this.store?.winAnimOn !== true; }

  /** Update the reduced-motion mode of a running animator; the next start reads it itself. */
  configure() {
    if (this.disposed || !this.proc) return;
    this.#write({ method: 'configure', reducedMotion: this.reducedMotion() });
  }

  /** Light the official border for this owner/window. Fire-and-forget from tests and event bridges. */
  settle(owner, windowId) {
    if (this.disposed || !owner || windowId === undefined || windowId === null || String(windowId) === '') return;
    if (!this.proc) this.#start();
    if (!this.proc) return;
    this.#write({ method: 'settle', owner: String(owner), window: String(windowId) });
  }

  /** Remove this owner's borders (turn/end or agent disposed). Does not start a process. */
  clear(owner) {
    if (!owner || !this.proc) return;
    this.#write({ method: 'clear', owner: String(owner) });
  }

  #start() {
    if (this.proc || this.disposed) return;
    if (!this.exePath) {
      if (!this.warnedMissing) {
        this.warnedMissing = true;
        this.logger?.('未找到官方 dsh-cua-animator.exe，边框保持由官方暂不可用（其余功能不受影响）', 'warn');
      }
      return;
    }
    let proc;
    try {
      proc = this.spawnImpl(this.exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: dirname(this.exePath) });
    } catch (error) {
      this.logger?.(`启动官方 border animator 失败：${error?.message ?? error}`, 'warn');
      return;
    }
    this.proc = proc;
    this.partial = '';
    this.stderrTail = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.#onStdout(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-4000);
    });
    proc.stdin.on('error', () => { /* exit handler resets state */ });
    const gone = () => {
      if (this.proc !== proc) return;
      this.proc = null;
    };
    proc.on('error', (error) => {
      this.logger?.(`官方 border animator 错误：${error?.message ?? error}`, 'warn');
      gone();
    });
    proc.on('close', (code, signal) => {
      if (this.proc === proc && !this.disposed && (code !== 0 || signal)) {
        this.logger?.(`官方 border animator 退出（${String(code)}/${String(signal)}）：${this.stderrTail.trim().slice(-300)}`, 'warn');
      }
      gone();
    });
    // Every fresh animator starts with the desired motion mode before any settle is answered.
    this.#write({ method: 'configure', reducedMotion: this.reducedMotion() });
  }

  #onStdout(chunk) {
    this.partial += String(chunk);
    const last = this.partial.lastIndexOf('\n');
    if (last < 0) return;
    const lines = this.partial.slice(0, last).split('\n');
    this.partial = this.partial.slice(last + 1);
    for (const line of lines) {
      if (!line.trim()) continue;
      let reply;
      try { reply = JSON.parse(line); } catch { continue; /* cursor/watch events are not used by the relay */ }
      if (reply?.id === undefined) continue;
      if (reply.error !== undefined) this.logger?.(`官方 border animator 拒绝指令：${String(reply.error)}`, 'warn');
    }
  }

  #write(message) {
    try {
      this.proc?.stdin.write(`${JSON.stringify({ id: ++this.sequence, ...message })}\n`);
    } catch { /* pipe closed between checks; the close handler will reset the process */ }
  }

  /** Stop the animator and drop event subscriptions. Idempotent. */
  async dispose() {
    if (this.disposed) { await this.done; return; }
    this.disposed = true;
    for (const off of this.offs.splice(0)) {
      try { off(); } catch { /* one bad listener must not stop disposal */ }
    }
    const proc = this.proc;
    this.proc = null;
    if (!proc) { this.done = Promise.resolve(); await this.done; return; }
    this.done = new Promise((resolve) => {
      let settled = false;
      const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } finish(); }, 2000);
      proc.once('close', finish);
      proc.once('error', finish);
      try { proc.stdin.end(); } catch { /* already closed */ }
    });
    await this.done;
  }
}

function sessionIdOf(session, event) {
  if (typeof session === 'string') return session;
  return String(session?.id ?? session?.sessionId ?? session?.header?.id ?? session?.session?.id ?? event?.sessionId ?? '');
}

export default BorderRelay;
