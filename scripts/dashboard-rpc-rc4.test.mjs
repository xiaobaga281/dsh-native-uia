#!/usr/bin/env node
// Exercise the installed rc.4 Cordis, WebServer, authentication, and Client/Host RPC.
// Two disposable owner/guest verifier fixtures; no DSH profiles, native input or windows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { protectionFeed } from '../src/protection-scope.js';
import { createHelperPreparation } from '../src/cua-helper-stage.js';
import { Dashboard, parseDashboardTarget } from '../src/dashboard.js';
import { createPerfMetrics } from '../src/perf-metrics.js';
const self = fileURLToPath(import.meta.url);
async function test(archive) {
  const root = path.join(archive, 'dsh', 'node_modules', '@deepseek-ai');
  const pkg = (p, entry = 'index.js') => import(pathToFileURL(path.join(root, p, 'lib', entry)).href);
  assert.ok(['0.3.0-rc.4', '0.4.0-alpha.1'].includes(JSON.parse(fs.readFileSync(path.join(root, 'dsh-client-connection', 'package.json'), 'utf8')).version), 'supported host version (0.3.0-rc.4 or 0.4.0-alpha.1)');
  const hostVersion = JSON.parse(fs.readFileSync(path.join(root, 'dsh-client-connection', 'package.json'), 'utf8')).version;
  const { Context } = await pkg('cordis');
  const { WebServer } = await pkg('dsh-host-webserver');
  const hostPlugin = await pkg('dsh-client-connection');
  const { installConnection } = await pkg('dsh-client-connection', 'client.node.js');
  const fibers = [];
  const mount = async (ctx, plugin, conf) => { const f = ctx.plugin(plugin, conf); fibers.push(f); await f; return f; };
  async function host(label, trustedHosts = []) {
    const ctx = new Context(), commands = [];
    const admin = randomBytes(24).toString('hex'), viewer = randomBytes(24).toString('hex');
    await mount(ctx, WebServer, { host: '127.0.0.1', port: 0, compression: 'none' });
    await mount(ctx, hostPlugin, { trustedHosts });
    const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } });
    const guest = ctx.connection.createPeer({ principal: { kind: 'test-guest' } });
    let provider = 'embedded';
    const helper = createHelperPreparation({ platform: 'win32', stage: async () => {
      if (label === 'B') throw Object.assign(new Error('fixture invalid pin'), { code: 'CUA_HELPER_INTEGRITY' });
      return self;
    } });
    if (label === 'B') await assert.rejects(helper.prepare(), { code: 'CUA_HELPER_INTEGRITY' });
    else await helper.prepare(); // no real executable or desktop access in this transport fixture
    const protection = protectionFeed(() => ({ owner: provider, nativeHelper: helper.snapshot(provider) }), { heartbeat: 1200 });
    const performanceMetrics = createPerfMetrics({ enabled: label === 'A' });
    performanceMetrics?.add('audit.record', 2);
    const dash = new Dashboard({ protection, performanceMetrics, host: '127.0.0.1', port: 0,
      store: { summary: () => ({ label }) }, commands: { action: body => { commands.push(body); return { ok: true }; } },
      summaryExtra: include => ({ included: [...include] }) });
    const origin = ctx.webServer.getOrigin();
    ctx['connection.authentication'].register({ authenticate(req) {
      const id = req.headers.get?.('authorization') ?? req.headers.authorization;
      return id === admin ? owner : id === viewer ? guest : undefined;
    } });
    const rebind = () => mount(ctx, local => { local.inject(['connection','webServer'], (scope) => { dash.bindHost(scope.connection, scope.webServer); }); });
    const life = await rebind();
    const client = credential => {
      const c = new Context();
      installConnection(c, { transport: { fetch: (route, init) => {
        assert(!route.startsWith('/') && !route.includes('://'));
        return fetch(new URL(route, origin), { ...init, headers: { ...init.headers, authorization: credential } });
      } } });
      return (endpoint, payload) => c.connection.rpc.call('/dsh-native-uia', endpoint, payload);
    };
    return { origin, admin, viewer, client, commands, life, rebind, handoff(owner) { provider = owner; protection.notify(); } };
  }
  try {
    for (const host of ['0.0.0.0','::','192.0.2.1','example.invalid']) {
      await assert.rejects(new Dashboard({host,port:0}).listen(), /回环地址/);
    }
    // The independent diagnostic service accepts configured non-default loopback + dynamic port.
    const diag = new Dashboard({host:'127.0.0.2',port:0,store:{summary:()=>({label:'diagnostic'})}});
    try {
      const url = await diag.listen();
      assert.match(url, /^http:\/\/127\.0\.0\.2:\d+$/);
      assert.equal(parseDashboardTarget(''),null);
      assert.equal(parseDashboardTarget('not an origin-form target'),null);
      assert.equal(parseDashboardTarget('/api/health').pathname,'/api/health');
      assert.deepEqual(await (await fetch(url + '/api/health')).json(),{ok:true});
      assert.equal((await fetch(url + '/api/summary')).status,403);
      assert.equal((await fetch(url + '/api/summary',{headers:{origin:'https://other.invalid'}})).status,403);
      assert.equal((await fetch(url + '/api/action',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,403);
    } finally { diag.close(); }
    const a = await host('A'), b = await host('B');
    assert.notEqual(a.origin,b.origin);
    const ra = a.client(a.admin), rb = b.client(b.admin);
    const sa = await ra('summary', { include: '' }), sb = await rb('summary', { include: 'recipes,other,notes' });
    assert.equal(sa.ok,true,JSON.stringify(sa)); assert.equal(sb.ok,true,JSON.stringify(sb));
    assert.equal(sa.value.label,'A'); assert.deepEqual(sa.value.included,[]); assert.equal(sb.value.label,'B');
    assert.deepEqual(sb.value.included,['recipes','notes']); assert(!('apiToken' in sa.value));
    assert.notEqual(sa.value.instanceId,sb.value.instanceId);
    const metrics = (rpc,id) => rpc('performance',{instanceId:id});
    assert.deepEqual((await metrics(ra,sa.value.instanceId)).value.phases['audit.record'],
      { count:1, failed:0, mean:2, max:2, p50:2, p95:2, p99:2 });
    assert(!('performance' in sa.value));
    assert.equal((await metrics(rb,sb.value.instanceId)).error.code,'yuping/unavailable');
    assert.equal((await metrics(rb,sa.value.instanceId)).error.code,'yuping/stale-instance');
    assert.equal((await metrics(a.client(a.viewer),sa.value.instanceId)).error.code,'yuping/denied');
    const next = (rpc,id,after=0) => rpc('protection',{instanceId:id,after});
    const view = await next(ra,sa.value.instanceId);
    assert.equal(view.value.capabilities.owner,'embedded');
    const handoff = next(ra,sa.value.instanceId,view.value.revision);
    a.handoff('official');
    const moved = await handoff;
    assert.equal(moved.value.capabilities.owner,'official'); assert(moved.value.revision>view.value.revision);
    assert.deepEqual(view.value.capabilities.nativeHelper,{source:'bundled',verification:'verified'});
    assert.deepEqual(moved.value.capabilities.nativeHelper,{source:'none',verification:'not-applicable'});
    const otherView = (await next(rb,sb.value.instanceId)).value.capabilities;
    assert.equal(otherView.owner,'embedded');
    assert.equal(otherView.nativeHelper.source,'bundled');
    assert.equal(otherView.nativeHelper.verification,'rejected');
    for (const caps of [view.value.capabilities,moved.value.capabilities,otherView]) {
      assert(!Object.hasOwn(caps.nativeHelper,'path'));
      assert(!JSON.stringify(caps.nativeHelper).includes(self));
    }
    assert.equal((await next(rb,sa.value.instanceId)).error.code,'yuping/stale-instance');
    assert.equal((await next(a.client(a.viewer),sa.value.instanceId)).error.code,'yuping/denied');
    assert.equal((await next(ra,sa.value.instanceId,-1)).error.code,'yuping/invalid');
    assert.equal((await rb('action',{ instanceId: sa.value.instanceId, body: {kind:'fixture'} })).error.code,'yuping/stale-instance');
    assert.equal((await rb('action',{ instanceId: sb.value.instanceId, body: {kind:'fixture'} })).value.ok,true);
    assert.equal(a.commands.length,0); assert.equal(b.commands.length,1);
    assert.equal((await ra('action',{ instanceId: sa.value.instanceId, body: {kind:'fixture', large:'x'.repeat(2*1024*1024)} })).error.code,'yuping/invalid');
    const guest = a.client(a.viewer);
    assert.equal((await guest('summary',{include:''})).error.code,'yuping/denied');
    await assert.rejects(b.client(a.admin)('summary',{include:''}),/HTTP 401|HTTP 403/);
    const open = await host('nonlocal', ['example.invalid']);
    assert.equal((await open.client(open.admin)('summary',{include:''})).error.code,'yuping/denied');
    await a.life.dispose();
    await assert.rejects(ra('summary',{include:''}),/HTTP 404/);
    const replacement = await a.rebind();
    const sa2 = await ra('summary',{include:''});
    assert.equal(sa2.value.label, 'A');
    assert.notEqual(sa2.value.instanceId,sa.value.instanceId);
    assert.equal((await metrics(ra,sa.value.instanceId)).error.code,'yuping/stale-instance');
    assert.equal((await next(ra,sa.value.instanceId)).error.code,'yuping/stale-instance');
    assert.equal((await ra('action',{ instanceId: sa.value.instanceId, body:{kind:'stale'} })).error.code,'yuping/stale-instance');
    assert.equal((await ra('action',{ instanceId: sa2.value.instanceId, body:{kind:'replacement'} })).value.ok,true);
    await replacement.dispose();
    await assert.rejects(ra('summary',{include:''}),/HTTP 404/);
    assert.equal((await rb('summary',{include:''})).value.instanceId,sb.value.instanceId);
    assert.deepEqual(a.commands,[{kind:'replacement'}]); assert.equal(b.commands.length,1);
    return `PASS installed ${hostVersion}: two independent host ports; authenticated owner-only reads/writes, scoped heavy data, no HTTP token leak, cross-instance writes and wrong credentials rejected, oversized input/guest/remote-authority denied, same-port rebind rejects old generation; disposed routes return 404 and B stays active.`;
  } finally { for (const f of fibers.reverse()) await f.dispose(); }
}
if (process.argv[2] === '--worker') console.log(await test(process.argv[3]));
else {
  const archive = fs.realpathSync(process.argv[2] || process.env.DSH_UIA_QA_ASAR || 'D:/DSH/resources/app.asar');
  console.log(execFileSync(path.resolve(archive,'..','..','DeepSeek Harness.exe'),[self,'--worker',archive],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}, windowsHide:true, encoding:'utf8', timeout:30000 }).trim());
}
