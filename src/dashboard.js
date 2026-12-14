import { createServer } from 'node:http';

const API_HEADER = 'x-dsh-cua';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function panelOrigin(origin) {
  if (origin === undefined || origin === '') return null;
  if (origin === 'null') return 'null';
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
 * Loopback HTTP service backing the 御屏 plugin settings panel (`client/client.js`).
 */
export class Dashboard {
  constructor({ host, port, store, policy, commands, config, summaryExtra }) {
    this.host = host;
    this.port = port;
    this.store = store;
    this.policy = policy;
    this.commands = commands;
    this.config = config;
    this.summaryExtra = summaryExtra;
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
        const extra = typeof this.summaryExtra === 'function' ? await this.summaryExtra() : null;
        json(res, 200, { ...this.store.summary(), ...(extra ?? {}), config: this.config?.() ?? null }, cors);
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
      this.server.closeAllConnections?.();
    }
    this.url = null;
  }
}
