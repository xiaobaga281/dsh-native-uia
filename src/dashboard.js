import { createServer } from 'node:http';

/**
 * A custom header makes the browser send a preflight before the POST, and the preflight only
 * succeeds for the panel's own origin. It is a CSRF marker, not a secret.
 */
const API_HEADER = 'x-dsh-cua';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The panel lives in the app renderer (the plugin's own detail page), whose origin is not this
 * loopback port, so every read it makes is a cross-origin fetch. Reflecting only that origin
 * (file:// renders as "null", Electron custom schemes are non-http) keeps an ordinary website
 * from reading window titles and logs out of the loopback service. A loopback page is allowed
 * because it can only be served by something already running on this machine.
 */
function panelOrigin(origin) {
  if (origin === undefined || origin === '') return null;
  if (origin === 'null') return 'null';
  // app://, file:// and other app-scheme origins cannot be forged by a website. http(s) can.
  if (!/^https?:\/\//i.test(origin)) return origin;
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname) ? origin : false;
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  return {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': `content-type, ${API_HEADER}`,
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
    ...cors,
  });
  res.end(text);
}

/**
 * The loopback state service the plugin-page panel polls. It serves two reads and one write and
 * nothing else: the full snapshot stays available for diagnostics, the summary is what the panel
 * draws, and every state change a person can make from it goes through /api/action.
 */
export class Dashboard {
  constructor({ host, port, store, policy, commands, config }) {
    this.host = host;
    this.port = port;
    this.store = store;
    this.policy = policy;
    this.commands = commands;
    /** Facts the plugin page reports but cannot change there (bind, read-only, timeouts). */
    this.config = config;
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

  /**
   * A loopback bind can still be reached through a DNS name that resolves to 127.0.0.1 (DNS
   * rebinding). The Host header is the only place that name appears, so reject everything that is
   * not the address the service was asked to bind.
   */
  #hostAllowed(req) {
    if (this.host !== '127.0.0.1' && this.host !== 'localhost' && this.host !== '::1') return true;
    const bound = this.server.address();
    const port = bound !== null && typeof bound === 'object' ? bound.port : this.port;
    return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
      .has(String(req.headers.host ?? '').toLowerCase());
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
    const origin = panelOrigin(req.headers.origin);
    const cors = origin === false ? corsHeaders(null) : corsHeaders(origin);
    try {
      if (origin === false || !this.#hostAllowed(req)) {
        json(res, 403, { ok: false, error: 'forbidden origin' }, cors);
        return;
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (url.pathname === '/api/state') {
        json(res, 200, this.store.snapshot(this.policy), cors);
        return;
      }
      if (url.pathname === '/api/summary') {
        json(res, 200, { ...this.store.summary(), config: this.config?.() ?? null }, cors);
        return;
      }
      if (url.pathname === '/api/action' && req.method === 'POST') {
        if (req.headers[API_HEADER] !== '1') {
          json(res, 403, { ok: false, error: `missing required ${API_HEADER}: 1 header` }, cors);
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
      // Panel polling uses keep-alive sockets; without this the host process can sit in shutdown
      // until they idle out.
      this.server.closeAllConnections?.();
    }
    this.url = null;
  }
}
