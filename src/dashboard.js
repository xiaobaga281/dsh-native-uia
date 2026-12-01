import { createServer } from 'node:http';

/** Cross-origin pages cannot set this header without a preflight the browser will not skip. */
const API_HEADER = 'x-dsh-cua';

/**
 * The panel lives in the app renderer (the plugin's own detail page), whose origin is not this
 * loopback port, so every read it makes is a cross-origin fetch. The port binds 127.0.0.1 only,
 * and writes still need API_HEADER — CORS here buys the panel its reads, not open control.
 */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': `content-type, ${API_HEADER}`,
};

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...CORS,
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
        this.url = `http://${this.host}:${this.port}`;
        promiseResolve(this.url);
      });
    });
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
    const url = new URL(req.url ?? '/', `http://${this.host}`);
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS);
        res.end();
        return;
      }
      if (url.pathname === '/api/state') {
        json(res, 200, this.store.snapshot(this.policy));
        return;
      }
      if (url.pathname === '/api/summary') {
        json(res, 200, { ...this.store.summary(), config: this.config?.() ?? null });
        return;
      }
      if (url.pathname === '/api/action' && req.method === 'POST') {
        if (req.headers[API_HEADER] !== '1') {
          json(res, 403, { ok: false, error: `missing required ${API_HEADER}: 1 header` });
          return;
        }
        const body = JSON.parse((await this.#readBody(req)) || '{}');
        const outcome = await this.commands.action(body);
        json(res, outcome.ok === false ? 400 : 200, outcome);
        return;
      }
      json(res, 404, { ok: false, error: `unknown endpoint ${url.pathname}` });
    } catch (error) {
      json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  }

  close() {
    this.server.close();
  }
}
