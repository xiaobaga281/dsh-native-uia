#!/usr/bin/env node
/**
 * Live gate: proves the plugin activated inside the running desktop app by
 * asking the plugin's own loopback server. Nothing here passes on the strength
 * of a file existing — the answer has to come from the loaded process.
 */
import { get, request } from 'node:http';

const BASE = process.env.UIA_CONTROL ?? 'http://127.0.0.1:3099';
const WAIT_MS = Number(process.env.WAIT_MS ?? 90000);

function httpJson(path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request(`${BASE}${path}`, options, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.setTimeout(4000, () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    if (options.body !== undefined) req.end(options.body);
    else req.end();
  });
}

const started = Date.now();
let snapshot = null;
let lastError = '';
while (snapshot === null) {
  try {
    const res = await httpJson('/api/state');
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    snapshot = JSON.parse(res.body);
    var headers = res.headers;
  } catch (error) {
    lastError = String(error?.message ?? error);
    if (Date.now() - started > WAIT_MS) {
      console.log(`[FAIL] no control server at ${BASE} after ${Math.round((Date.now() - started) / 1000)}s: ${lastError}`);
      console.log('       the plugin never activated, or DeepSeek Harness has not been restarted since the install');
      process.exit(1);
    }
    await new Promise((done) => setTimeout(done, 2000));
  }
}

const checks = [];
const check = (name, ok, detail = '') => checks.push({ name, ok, detail });

check('control server answers', true, BASE);
check('session block present', snapshot.session !== undefined, JSON.stringify(snapshot.session?.stats ?? {}));
check('policy names the blocked categories', Array.isArray(snapshot.session?.policy?.deniedCategories), (snapshot.session?.policy?.deniedCategories ?? []).join(','));
check('policy refusals are marked non-approvable', snapshot.session?.policy?.approvable === false, `approvable=${snapshot.session?.policy?.approvable}`);
check('vision route reported as a measured fact', typeof snapshot.session?.stats?.visionRoute === 'boolean', `visionRoute=${snapshot.session?.stats?.visionRoute}`);
check('target starts unclaimed', snapshot.session?.target === null, JSON.stringify(snapshot.session?.target));

const page = await httpJson('/control.html');
check('control page is served', page.status === 200 && page.body.length > 20000, `${page.status} ${page.body.length} bytes`);

const approve = await httpJson('/api/action', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-cua': '1' },
  body: JSON.stringify({ kind: 'approve', blockedId: 'b1' }),
});
check('approve on a policy refusal is refused (MUST FIRE)', /"ok"\s*:\s*false/.test(approve.body), `${approve.status} ${approve.body.slice(0, 110)}`);

const unheadered = await httpJson('/api/action', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ kind: 'setTarget', windowId: 'w1' }),
});
check('POST without the plugin header is refused (MUST FIRE)', unheadered.status === 403, `${unheadered.status} ${unheadered.body.slice(0, 90)}`);

check('no CORS header, so other local pages cannot read state', headers?.['access-control-allow-origin'] === undefined, `access-control-allow-origin=${headers?.['access-control-allow-origin'] ?? 'none'}`);

const liveState = JSON.parse((await httpJson('/api/state')).body);
check('the snapshot publishes the kill latch and no pause state', liveState.session.killed === false && liveState.session.paused === undefined, `killed=${liveState.session.killed} paused=${liveState.session.paused}`);

const pauseGone = await httpJson('/api/action', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-cua': '1' },
  body: JSON.stringify({ kind: 'pause' }),
});
check('the pause switch is gone (unknown kind, MUST FIRE)', /"ok"\s*:\s*false/.test(pauseGone.body), `${pauseGone.status} ${pauseGone.body.slice(0, 110)}`);

const sse = await new Promise((resolve) => {
  const req = get(`${BASE}/api/stream`, (res) => {
    let body = '';
    res.setEncoding('utf8');
    const timer = setTimeout(() => {
      req.destroy();
      resolve(body);
    }, 1200);
    timer.unref?.();
    res.on('data', (chunk) => (body += chunk));
  });
  req.on('error', () => resolve(''));
});
check('stream endpoint opens and announces a state frame', /^event: state/m.test(sse), `${sse.length} bytes before close`);

// Code-generation gate: the running process must carry the lease/Esc/find_text contract fixes.
// A restart is the only way the loaded build changes, so this answers "did it really happen?".
const banner = (liveState.log ?? []).some((l) => String(l.text).includes('心跳只喂渲染不续租'));
check('loaded build carries the lease/Esc/find_text contract banner', banner,
  banner ? 'seen in activation log' : 'the host still runs an older plugin generation: restart DeepSeek Harness');

for (const c of checks) console.log(`[${c.ok ? 'PASS' : 'FAIL'}] ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
const failed = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} live checks passed`);
process.exit(failed > 0 ? 1 : 0);
