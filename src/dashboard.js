import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { toSummaryRecipe } from './recipes.js';

const API_HEADER = 'x-dsh-cua';
const API_TOKEN_HEADER = 'x-dsh-cua-token';

/**
 * `/api/summary` always answers the cheap session fields and only adds the heavy `notes` /
 * `recipes` payload when the caller names it in `?include=`. This whitelist is the whole contract:
 * unknown keys are ignored instead of proxying arbitrary work into `summaryExtra`.
 */
const SUMMARY_INCLUDE_KEYS = ['notes', 'recipes'];

/**
 * `/api/action` carries whole recipe libraries for `import_recipes` (up to 50 × 32 KiB of code).
 * The 64 KiB default is kept for any other body reader; the action route allows 2 MiB so a
 * legitimate batch import is not rejected as "body too large". Oversized bodies still get a JSON
 * 413, and token/origin checks still run before the body is read.
 */
export const ACTION_BODY_LIMIT = 2 * 1024 * 1024;

/**
 * Normalize `?include=notes,recipes` (comma separated, repeatable, any case) into a Set restricted
 * to the whitelist, so a caller cannot ask for a field the endpoint does not define.
 */
function summaryInclude(searchParams) {
  const include = new Set();
  for (const value of searchParams.getAll('include')) {
    for (const part of String(value).split(',')) {
      const key = part.trim().toLowerCase();
      if (SUMMARY_INCLUDE_KEYS.includes(key)) include.add(key);
    }
  }
  return include;
}

function isDashboardLoopback(host) {
  return host === 'localhost' || host === '::1'
    || (isIPv4(host) && host.startsWith('127.'));
}

function normalizeOrigin(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.trim() === 'null') return null;
  const raw = value.trim();
  // DSH Desktop loads its main window from this Electron custom scheme (lib/main.js uses the
  // same exact origin). Node's URL.origin is "null" for non-HTTP schemes, so special-case it.
  if (/^dsh-app:\/\/app\/?$/i.test(raw)) return 'dsh-app://app';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

function corsHeaders(origin) {
  return {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': `content-type, ${API_HEADER}, ${API_TOKEN_HEADER}`,
    vary: 'origin',
    ...(origin === null ? {} : { 'access-control-allow-origin': origin }),
  };
}

function json(res, code, body, cors = corsHeaders(null)) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...cors,
  });
  res.end(text);
}

/**
 * Build the notes/recipes half of `/api/summary`. The counts are always present and come from
 * each library's lightweight `count()` (directory signature + cache) so a plain 1.5 s poll never
 * reads recipe/note bodies; the full `notes` / `recipes` payload is loaded only when the caller's
 * include set names it. `notesCount` is the total number of note lines and `recipesCount` the
 * number of valid recipes — the same numbers `listAll()`/`list()` would produce.
 */
export function summaryLibraryExtra(wanted, notes, recipes) {
  const extra = {};
  if (wanted.has('notes')) {
    const allNotes = notes.listAll();
    extra.notesCount = allNotes.reduce((acc, e) => acc + e.notes.length, 0);
    extra.notes = allNotes.slice(0, 20).map((e) => ({
      app: e.app,
      slug: e.slug,
      aliases: e.aliases ?? [],
      notes: e.notes,
      items: e.items ?? [],
    }));
  } else {
    extra.notesCount = notes.count();
  }
  if (wanted.has('recipes')) {
    const allRecipes = recipes.list();
    extra.recipesCount = allRecipes.length;
    extra.legacyRecipesCount = typeof recipes.legacyFiles === 'function' ? recipes.legacyFiles().length : 0;
    extra.recipes = allRecipes.slice(0, 30).map(toSummaryRecipe);
  } else {
    extra.recipesCount = recipes.count();
  }
  return extra;
}

/**
 * Instance-bound host settings channel and optional loopback diagnostic API (`client/client.js`).
 */
export function parseDashboardTarget(target) {
  // Node gives an HTTP request target, not a navigation URL. Accept only an origin-form path.
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//')
      || /[\\#\x00-\x20\x7f]/.test(target)) return null;
  try { return new URL(target, 'http://localhost'); } catch { return null; }
}

export class Dashboard {
  constructor({ host, port, store, policy, commands, protection, performanceMetrics, config, summaryExtra, allowedOrigins = [], token }) {
    this.host = host;
    this.port = port;
    this.store = store;
    this.policy = policy;
    this.commands = commands;
    this.protection = protection;
    this.performanceMetrics = performanceMetrics;
    this.config = config;
    this.summaryExtra = summaryExtra;
    // Only the actual DSH Web origin (or an explicitly configured origin) may read or mutate
    // this loopback API. In particular "null" (sandboxed iframes / file pages) is never allowed.
    this.allowedOrigins = allowedOrigins;
    // Optional trusted in-process diagnostics can provision a credential out of band.
    // The shipped plugin does not: protected state and commands use owner-authenticated host RPC.
    this.token = typeof token === 'string' && token.length >= 16 ? token : null;
    this.server = createServer((req, res) => void this.#handle(req, res));
  }

  // This channel belongs to the current, authenticated DSH connection rather than a port.
  // The generation is not a credential: it only rejects actions from a stale/different panel.
  bindHost(connection, webServer) {
    const instanceId = randomBytes(24).toString('hex');
    const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } });
    return connection.rpc.handle('/dsh-native-uia', async (endpoint, payload, signal, peer) => {
      if (connection.allowsRemoteAuthorities !== false || !isDashboardLoopback(webServer?.host)
          || peer?.principal?.kind !== 'owner' || peer.signal?.aborted || signal?.aborted) {
        return failure('yuping/denied', '仅允许当前本机 DSH 的所有者访问御屏设置。');
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        return failure('yuping/invalid', '请求格式无效。');
      }
      if (endpoint === 'summary') {
        if (typeof payload.include !== 'string' || payload.include.length > 64) return failure('yuping/invalid', '摘要字段无效。');
        const include = summaryInclude(new URLSearchParams({ include: payload.include }));
        const data = await this.#summary(include);
        if (signal?.aborted || peer.signal?.aborted) return failure('yuping/cancelled', '连接已断开。');
        return { ok: true, value: { ...data, instanceId } };
      }
      if (endpoint === 'performance') {
        if (payload.instanceId !== instanceId) return failure('yuping/stale-instance', '御屏实例已更换，请重新打开插件详情页。');
        if (!this.performanceMetrics) return failure('yuping/unavailable', '本实例未开启匿名性能诊断。');
        return { ok: true, value: this.performanceMetrics.snapshot() };
      }
      if (endpoint === 'protection') {
        if (payload.instanceId !== instanceId) return failure('yuping/stale-instance', '御屏实例已更换，请重新打开插件详情页。');
        if (!this.protection || !Number.isSafeInteger(payload.after) || payload.after < 0) return failure('yuping/invalid', '保护状态请求无效。');
        try {
          const next = await this.protection.watch(payload.after, [signal, peer.signal]);
          return { ok: true, value: { instanceId, ...next } };
        } catch { return failure('yuping/unavailable', '当前保护状态无法确认。'); }
      }
      if (endpoint !== 'action') return failure('yuping/not-found', '未知设置请求。');
      if (payload.instanceId !== instanceId) return failure('yuping/stale-instance', '御屏实例已更换，请重新打开设置后再操作。');
      if (!payload.body || typeof payload.body !== 'object' || Array.isArray(payload.body) || typeof payload.body.kind !== 'string'
          || Buffer.byteLength(JSON.stringify(payload.body)) > ACTION_BODY_LIMIT) return failure('yuping/invalid', '操作格式无效或超出大小限制。');
      return { ok: true, value: await this.commands.action(payload.body) };
    });
  }

  async #summary(include) {
    const extra = typeof this.summaryExtra === 'function' ? await this.summaryExtra(include) : null;
    return { ...this.store.summary(), ...(extra ?? {}), config: this.config?.() ?? null };
  }

  listen() {
    // Diagnostic HTTP carries local data and must never bind to the LAN or a wildcard.
    if (!isDashboardLoopback(this.host)) return Promise.reject(new Error('御屏诊断接口只接受本机回环地址。'));
    return new Promise((promiseResolve, promiseReject) => {
      const onError = (error) => promiseReject(error);
      this.server.once('error', onError);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', onError);
        const bound = this.server.address();
        const actualPort = bound !== null && typeof bound === 'object' ? bound.port : this.port;
        const hostForUrl = this.host.includes(':') ? `[${this.host}]` : this.host;
        this.url = `http://${hostForUrl}:${actualPort}`;
        promiseResolve(this.url);
      });
    });
  }

  #hostAllowed(req) {
    if (!isDashboardLoopback(this.host)) return false;
    const bound = this.server.address();
    const port = bound !== null && typeof bound === 'object' ? bound.port : this.port;
    return new Set([`${this.host}:${port}`, `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
      .has(String(req.headers.host ?? '').toLowerCase());
  }

  #originAllowed(req) {
    const raw = req.headers.origin;
    if (raw === undefined || raw === '') return { allowed: true, origin: null };
    const origin = normalizeOrigin(raw);
    if (origin === null) return { allowed: false, origin: null };
    const configured = typeof this.allowedOrigins === 'function' ? this.allowedOrigins() : this.allowedOrigins;
    const list = Array.isArray(configured) ? configured : [configured];
    const allowed = new Set(list.map(normalizeOrigin).filter(Boolean));
    return { allowed: allowed.has(origin), origin };
  }

  #tokenMatches(req) {
    const given = String(req.headers[API_TOKEN_HEADER] ?? '');
    if (!this.token || given.length !== this.token.length) return false;
    try {
      return timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(this.token, 'utf8'));
    } catch {
      return false;
    }
  }

  async #readBody(req, limitBytes = 64 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limitBytes) throw new Error('body too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async #handle(req, res) {
    let cors = corsHeaders(null);
    try {
      const url = parseDashboardTarget(req.url);
      if (!url) { json(res, 400, { ok:false, error:'invalid request target' }, cors); return; }
      const originCheck = this.#originAllowed(req);
      cors = originCheck.allowed ? corsHeaders(originCheck.origin) : cors;
      if (!originCheck.allowed || !this.#hostAllowed(req)) {
        if (!originCheck.allowed) {
          this.store.line?.(`Dashboard 拒绝未知来源请求：${String(req.headers.origin ?? '(none)')}`, 'warn');
        }
        json(res, 403, { ok: false, error: 'forbidden origin' }, cors);
        return;
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        json(res, 200, { ok:true }, cors);
        return;
      }
      if (!this.#tokenMatches(req)) {
        json(res, 403, { ok:false, error:'use authenticated host RPC or a provisioned diagnostic credential' }, cors);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        json(res, 200, this.store.snapshot(this.policy), cors);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/summary') {
        // The two panels of this plugin's detail page poll the same endpoint: the bundle config
        // panel only needs the base fields, while the `native-uia` row panel needs the recipe code.
        // Passing the parsed set keeps the base document cheap and the heavy payload opt-in.
        const include = summaryInclude(url.searchParams);
        json(res, 200, await this.#summary(include), cors);
        return;
      }
      if (url.pathname === '/api/action' && req.method === 'POST') {
        if (req.headers[API_HEADER] !== '1') {
          json(res, 403, { ok: false, error: `missing or invalid ${API_HEADER} / ${API_TOKEN_HEADER}` }, cors);
          return;
        }
        let body;
        try {
          body = JSON.parse((await this.#readBody(req, ACTION_BODY_LIMIT)) || '{}');
        } catch (parseErr) {
          const status = parseErr?.message === 'body too large' ? 413 : 400;
          json(res, status, { ok: false, error: status === 413 ? 'body too large' : 'invalid JSON body' }, cors);
          return;
        }
        const outcome = await this.commands.action(body);
        json(res, outcome.ok === false ? 400 : 200, outcome, cors);
        return;
      }
      json(res, 404, { ok: false, error: `unknown endpoint ${url.pathname}` }, cors);
    } catch (error) {
      json(res, 500, { ok: false, error: String(error?.message ?? error) }, cors);
    }
  }

  close() {
    if (this.server.listening) {
      this.server.close();
      this.server.closeAllConnections?.();
    }
    this.url = null;
  }
}

/**
 * Bind the loopback API with bounded retry when a fast DSH restart overlaps the previous
 * process releasing the port. Settings use DSH RPC; only the diagnostic endpoint waits. A
 * permanently occupied port is reported once instead of being retried forever.
 */
export async function listenDashboardWithRetry(dashboard, {
  retries = 10,
  baseDelayMs = 1000,
  maxDelayMs = 15000,
  shouldStop,
  logger,
} = {}) {
  const maxRetries = Math.max(0, Math.floor(Number(retries) || 0));
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (typeof shouldStop === 'function' && shouldStop()) return false;
    try {
      await dashboard.listen();
      if (typeof shouldStop === 'function' && shouldStop()) {
        dashboard.close();
        return false;
      }
      return true;
    } catch (error) {
      if (error?.code !== 'EADDRINUSE' || attempt >= maxRetries) {
        const why = error?.code === 'EADDRINUSE'
          ? '端口持续被占用，可能有另一个 DSH 实例仍在运行'
          : (error?.message ?? String(error));
        logger?.(`本机状态接口未启动（${why}）；桌面操控照常`, 'error');
        return false;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
      logger?.(`本机状态接口端口暂被占用，${delay}ms 后重试（第 ${attempt + 1}/${maxRetries} 次）`, 'warn');
      await new Promise((resolve) => { setTimeout(resolve, delay); });
    }
  }
  return false;
}
