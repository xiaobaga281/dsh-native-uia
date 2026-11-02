import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve, sep } from 'node:path';

const CONTROL_HTML = fileURLToPath(new URL('../web/control.html', import.meta.url));
/** Cross-origin pages cannot set this header without a preflight the browser will not skip. */
const API_HEADER = 'x-dsh-cua';

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

export class Dashboard {
  clients = new Set();

  constructor({ host, port, store, policy, commands, dataDir }) {
    this.host = host;
    this.port = port;
    this.store = store;
    this.policy = policy;
    this.commands = commands;
    this.dataDir = resolve(dataDir);
    this.server = createServer((req, res) => void this.#handle(req, res));
    for (const event of ['state', 'step', 'blocked', 'screenshot', 'log']) {
      this.store.on(event, (payload) => this.#broadcast(event, payload));
    }
  }

  listen() {
    return new Promise((promiseResolve, promiseReject) => {
      const onError = (error) => promiseReject(error);
      this.server.once('error', onError);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', onError);
        this.url = `http://${this.host}:${this.port}/control.html`;
        promiseResolve(this.url);
      });
    });
  }

  #broadcast(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    // Cheap defense-in-depth, measured: Node's http layer already absorbs a write to a destroyed
    // socket (no uncaughtException, the 'close' handler below removes the client). What this adds
    // is not crash safety — it drops a failing client immediately instead of waiting for 'close',
    // and keeps the fan-out loop itself off any future change that throws synchronously.
    for (const res of [...this.clients]) {
      try {
        res.write(frame);
      } catch {
        this.clients.delete(res);
      }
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
    const url = new URL(req.url ?? '/', `http://${this.host}`);
    try {
      if (url.pathname === '/control.html' || url.pathname === '/') {
        const html = await readFile(CONTROL_HTML);
        if (!this.pageServed) {
          this.pageServed = true;
          this.store.line('面板页面已被取走：客户端组件已加载');
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }
      if (url.pathname === '/api/state') {
        json(res, 200, this.store.snapshot(this.policy));
        return;
      }
      if (url.pathname === '/api/stream') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`event: state\ndata: ${JSON.stringify(this.store.snapshot(this.policy))}\n\n`);
        this.clients.add(res);
        const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
        keepAlive.unref?.();
        req.on('close', () => {
          clearInterval(keepAlive);
          this.clients.delete(res);
        });
        return;
      }
      if (url.pathname === '/api/screenshot') {
        const shot = this.store.screenshot;
        if (shot === null || !existsSync(shot.path)) {
          json(res, 404, { ok: false, error: 'no screenshot captured yet' });
          return;
        }
        const inside = resolve(shot.path).startsWith(this.dataDir + sep);
        if (!inside) {
          json(res, 403, { ok: false, error: 'screenshot is outside the plugin data directory' });
          return;
        }
        const bytes = await readFile(shot.path);
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': bytes.length, 'cache-control': 'no-store' });
        res.end(bytes);
        return;
      }
      if (url.pathname === '/api/action') {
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
    for (const res of this.clients) res.end();
    this.clients.clear();
    this.server.close();
  }
}

export function joinData(...parts) {
  return join(...parts);
}
