import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const API_HEADER = 'x-dsh-cua';
const API_TOKEN_HEADER = 'x-dsh-cua-token';

/**
 * `/api/summary` always answers the cheap session fields and only adds the heavy `notes` /
 * `recipes` payload when the caller names it in `?include=`. This whitelist is the whole contract:
 * unknown keys are ignored instead of proxying arbitrary work into `summaryExtra`.
 */
const SUMMARY_INCLUDE_KEYS = ['notes', 'recipes'];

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
 * Loopback HTTP service backing the 御屏 plugin settings panel (`client/client.js`).
 */
export class Dashboard {
  constructor({ host, port, store, policy, commands, config, summaryExtra, allowedOrigins = [], token }) {
    this.host = host;
    this.port = port;
    this.store = store;
    this.policy = policy;
    this.commands = commands;
    this.config = config;
    this.summaryExtra = summaryExtra;
    // Only the actual DSH Web origin (or an explicitly configured origin) may read or mutate
    // this loopback API. In particular "null" (sandboxed iframes / file pages) is never allowed.
    this.allowedOrigins = allowedOrigins;
    this.token = typeof token === 'string' && token.length >= 16 ? token : randomBytes(24).toString('hex');
    this.server = createServer((req, res) => void this.#handle(req, res));
  }

  listen() {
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
    if (this.host !== '127.0.0.1' && this.host !== 'localhost' && this.host !== '::1') return true;
    const bound = this.server.address();
    const port = bound !== null && typeof bound === 'object' ? bound.port : this.port;
    return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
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
    if (given.length === 0 || given.length !== this.token.length) return false;
    try {
      return timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(this.token, 'utf8'));
    } catch {
      return false;
    }
  }

  async #readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error('body too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async #handle(req, res) {
    const baseHost = this.host.includes(':') ? `[${this.host}]` : this.host;
    const url = new URL(req.url ?? '/', `http://${baseHost}`);
    const originCheck = this.#originAllowed(req);
    const cors = originCheck.allowed ? corsHeaders(originCheck.origin) : corsHeaders(null);
    try {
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
      if (url.pathname === '/api/state') {
        json(res, 200, { ...this.store.snapshot(this.policy), apiToken: this.token }, cors);
        return;
      }
      if (url.pathname === '/api/summary') {
        // The two panels of this plugin's detail page poll the same endpoint: the bundle config
        // panel only needs the base fields, while the `native-uia` row panel needs the recipe code.
        // Passing the parsed set keeps the base document cheap and the heavy payload opt-in.
        const include = summaryInclude(url.searchParams);
        const extra = typeof this.summaryExtra === 'function' ? await this.summaryExtra(include) : null;
        json(res, 200, { ...this.store.summary(), ...(extra ?? {}), config: this.config?.() ?? null, apiToken: this.token }, cors);
        return;
      }
      if (url.pathname === '/api/action' && req.method === 'POST') {
        if (req.headers[API_HEADER] !== '1' || !this.#tokenMatches(req)) {
          json(res, 403, { ok: false, error: `missing or invalid ${API_HEADER} / ${API_TOKEN_HEADER}` }, cors);
          return;
        }
        let body;
        try {
          body = JSON.parse((await this.#readBody(req)) || '{}');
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
 * process releasing the port. Tools and guards stay active while the HTTP panel waits; a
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
