// Real rc.4 Cordis roots and Loader entries only. No desktop profile, process, or native action.
import { findHost, checkHostVersion } from './qa-host.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const archive = path.resolve(process.argv[2] || findHost());
if (!process.versions.electron) {
  process.stdout.write(execFileSync(path.resolve(archive,'..','..','DeepSeek Harness.exe'),
    [fileURLToPath(import.meta.url),archive], {
      env: { ...process.env,ELECTRON_RUN_AS_NODE:'1' }, windowsHide:true,encoding:'utf8',timeout:15000,
    }));
} else {
  const nm = path.join(archive, 'dsh/node_modules/@deepseek-ai');
  checkHostVersion(JSON.parse(fs.readFileSync(path.join(nm,'dsh-cua/package.json'))).version);
  const hostVersion = JSON.parse(fs.readFileSync(path.join(nm,'dsh-cua/package.json'))).version;
  const req = createRequire(pathToFileURL(path.join(archive,'dsh/package.json')));
  const ids = new Map(['@deepseek-ai/cordis','@deepseek-ai/cordis-plugin-loader'].map(id => [id,pathToFileURL(req.resolve(id)).href]));
  const hooks = registerHooks({ resolve(s, ctx, next) {
    return ids.has(s) ? { shortCircuit:true,url:ids.get(s) } : next(s,ctx);
  } });
  const { Context } = await import('@deepseek-ai/cordis');
  const { Loader } = await import('@deepseek-ai/cordis-plugin-loader');
  const original = await import('../src/host/cordis-adapter.js');
  const reloaded = await import('../src/host/cordis-adapter.js?reload=synthetic');
  const roots = [];
  const applicationId = 'a'.repeat(64);
  const targetWindow = '100';
  const row = () => [{id:'native-uia-scenes',name:'@fixture/native-uia-scenes'}];

  async function host() {
    const root = new Context();
    const loaderFiber = root.plugin(Loader);
    roots.push([root,loaderFiber]);
    await loaderFiber.await();
    const loader = root.get('loader');
    let entryContext;
    let acquire = original.sceneLedgerForHost;
    let count = 0;
    let ledger;
    loader.import = async specifier => {
      assert.equal(specifier,'@fixture/native-uia-scenes');
      return { apply(ctx) { ++count; entryContext = ctx; ledger = acquire(ctx); } };
    };
    async function ready() {
      const target = loader.store['native-uia-scenes'];
      assert(target?.fiber);
      await target.fiber.await();
    }
    await loader.root.update(row());
    await ready();
    return {
      get entryContext() { return entryContext; },
      get ledger() { return ledger; },
      get mounts() { return count; },
      async reenable() {
        const entry = loader.store['native-uia-scenes'];
        await entry.update({disabled:true});
        assert.notEqual(entry.fiber?.state,2);
        acquire = reloaded.sceneLedgerForHost;
        await entry.update({disabled:false});
        await ready();
      },
      async reinstall() {
        await loader.root.update([]);
        await loader.root.update(row());
        await ready();
      },
    };
  }

  try {
    const a = await host();
    const b = await host();
    const ledger = a.ledger;
    const priorCtx = a.entryContext;
    const priorStamp = ledger.stamp(targetWindow,applicationId);
    // Model a ledger retained by an older installed module: its methods still close over the
    // previous lane implementation and it has no revision marker.
    delete ledger.revision;
    ledger.beginExternal(targetWindow,{applicationId})({uncertain:true});
    assert.deepEqual(ledger.recoveryStatus(),{state:'restart-required',pendingCount:1,recoverableCount:0});

    await a.reenable();
    assert.equal(a.mounts,2);
    assert.notEqual(a.entryContext,priorCtx);
    assert.equal(a.ledger,ledger,'same verified root survives new entry fiber and new module URL');
    assert.equal(a.ledger.needsRecovery(targetWindow,applicationId),true);
    assert.equal(a.ledger.stillObserved(priorStamp),false);
    assert.equal(a.ledger.stamp(targetWindow,applicationId),null);
    await a.reinstall();
    assert.equal(a.mounts,3);
    assert.equal(a.ledger,ledger,'same verified root survives row removal/reinstall');
    assert.equal(a.ledger.needsRecovery(targetWindow,applicationId),true);

    assert.notEqual(b.ledger,ledger);
    assert.equal(b.ledger.needsRecovery(targetWindow,applicationId),false);
    assert.equal(b.ledger.recoveryStatus().state,'clear');

    const c = await host();
    const retired = c.ledger;
    retired.revision = 1;
    const finishBusy = retired.beginExternal(targetWindow,{applicationId});
    assert.equal(reloaded.sceneLedgerForHost(c.entryContext), retired,
      'a versioned old ledger with an active write is not replaced');
    delete retired.isBusy;
    delete retired.revision;
    assert.equal(reloaded.sceneLedgerForHost(c.entryContext), retired,
      'an unversioned ledger without isBusy must prove idleness even when pendingCount is zero');
    finishBusy();
    const upgraded = reloaded.sceneLedgerForHost(c.entryContext);
    assert.notEqual(upgraded, retired, 'a clear unversioned ledger adopts the corrected module implementation');
    assert.equal(upgraded.recoveryStatus().state, 'clear');
    assert.notEqual(upgraded.revision, undefined);
    console.log(`PASS real ${hostVersion} roots: pending quarantine survives reload; a clear legacy ledger upgrades without carrying old closures; independent roots stay isolated.`);
  } finally {
    for (const [root,loaderFiber] of roots.reverse()) {
      await root.get('loader')?.root.update([]);
      await loaderFiber.dispose();
    }
    hooks.deregister();
  }
}
