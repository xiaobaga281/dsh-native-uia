/**
 * Regression tests for 御屏's rc.2 host compatibility layer (src/host-compat.js).
 *
 * Covers:
 *  1. Host version detection from profileContext.installAnchor (rc.2/rc.3 manifests).
 *  2. Capability detection of native `ask({ timeoutMs })` support.
 *  3. rc.2 shim: timeout aborts the combined signal with ASK_TIMED_OUT and rejects
 *     with the host's own UserQuestionError class; valid answers pass through;
 *     no timeoutMs -> no timer/abort; BAD_TIMEOUT validation; caller abort
 *     races leave the timer cleaned up; user-provided signal abort is preserved.
 *  4. rc.3 / native hosts: never monkey-patched; native ask is returned as-is.
 *  5. installHostCompat lifecycle: restore on dispose; double install is a no-op.
 *  6. Plugin integration contract: index.js handles missing userQuestions and only
 *     installs the shim for non-native hosts; doctor reports the capability.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RC2_HOST, RC3_HOST, RC4_HOST, ALPHA1_HOST, ALPHA2_HOST, SUPPORTED_HOST_RANGE,
  detectHostVersion, hasNativeQuestionTimeout, isLegacyHostVersion,
  createQuestionTimeoutShim, installHostCompat,
  versionSatisfiesRange, hostRangeCoversTestedHosts,
} from '../src/host-compat.js';
import { buildDoctorReport } from '../src/doctor.js';

class FakeHarnessError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = 'UserQuestionError';
    this.code = code;
  }
}
class UserQuestionError extends FakeHarnessError {}

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'yuping-host-compat-'));

function writeManifest(dir, version) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }));
  return join(dir, 'package.json');
}

// A rc.2-like service: intentionally ignores unknown `timeoutMs`; abort rejects with ASK_ABORTED.
function makeRc2Service({ settleOnAbort = true } = {}) {
  class Rc2Questions {
    constructor() {
      this.calls = [];
      this.pending = [];
    }
    async ask(request) {
      this.calls.push(request);
      if (request.signal?.aborted) throw new UserQuestionError('aborted', 'ASK_ABORTED');
      if (!settleOnAbort) return new Promise(() => {});
      return await new Promise((resolve, reject) => {
        this.pending.push({ resolve, reject });
        const onAbort = () => reject(new UserQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'));
        request.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
  return new Rc2Questions();
}

// A rc.3-like service whose source includes request.timeoutMs (capability probe).
function makeRc3Service() {
  class Rc3Questions {
    async ask(request) {
      if (request.timeoutMs === void 0) return { answers: [{ id: 'q', selected: ['A'] }] };
      return { answers: [{ id: 'q', selected: ['A'] }] };
    }
  }
  return new Rc3Questions();
}

const request = (overrides = {}) => ({
  agent: undefined,
  questions: [{ id: 'q1', question: 'Allow?', options: [{ label: 'A' }] }],
  ...overrides,
});

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✅ ${name}`);
  } catch (error) {
    console.error(`❌ ${name}`);
    throw error;
  }
}

try {
  await test('supported host range: rc.2 through every 0.3.x and 0.4.x, below 0.5.0; legacy predicate', () => {
    assert.equal(SUPPORTED_HOST_RANGE, '>=0.3.0-rc.2 <0.4.0-0 || >=0.4.0-0 <0.5.0-0');
    assert.equal(isLegacyHostVersion(RC2_HOST), true);
    assert.equal(isLegacyHostVersion(RC3_HOST), false);
  });

  await test('engine and peer ranges cover supported DSH through 0.4.0-rc.1 in both modes', () => {
    const range = SUPPORTED_HOST_RANGE;
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.engines.dsh, range);
    const peers = Object.entries(pkg.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'));
    assert.equal(peers.length,18);
    const positives = [RC2_HOST, RC3_HOST, RC4_HOST, '0.3.0', '0.3.1', '0.3.9', ALPHA1_HOST, '0.4.0-alpha.2', '0.4.0-rc.1', '0.4.0', '0.4.1', '0.4.9'];
    const negatives = ['0.5.0-0','0.5.0-alpha.1','0.5.0', '0.5.1', '0.2.9', '0.3.0-rc.1', '1.0.0', 'garbage'];
    for (const includePrerelease of [true,false]) {
      for (const [name,declared] of [['engines.dsh',range],...peers]) {
        assert.equal(declared,range);
        for (const v of positives) assert.equal(versionSatisfiesRange(v,declared,{includePrerelease}),true,name+' rejects '+v);
        for (const v of negatives) assert.equal(versionSatisfiesRange(v,declared,{includePrerelease}),false,name+' admits '+v);
      }
      for (const [name,versions,next] of [
        ['@deepseek-ai/cordis',['4.2.0','4.2.1','4.2.2-alpha.3','4.2.2-alpha.4','4.3.0'],'4.4.0'],
        ['@deepseek-ai/schemastery',['3.20.0','3.20.1','3.20.2-alpha.3','3.20.2-alpha.4','3.21.0'],'3.22.0'],
      ]) {
        for(const v of versions) assert.equal(versionSatisfiesRange(v,pkg.peerDependencies[name],{includePrerelease}),true);
        assert.equal(versionSatisfiesRange(next,pkg.peerDependencies[name],{includePrerelease}),false);
      }
    }
    // npm needs a prerelease comparator for the same tuple; DSH includes prereleases across tuples.
    assert.equal(versionSatisfiesRange('0.4.1-alpha.1',range),true);
    assert.equal(versionSatisfiesRange('0.4.1-alpha.1',range,{includePrerelease:false}),false);
    assert.equal(hostRangeCoversTestedHosts(range),true);
    for(const bad of ['>=0.3.0-rc.2 <0.5.0','>=0.3.0-rc.3 <0.4.0','0.3.0-rc.2 || 0.3.0-rc.3','<0.4.0','','>=0.3.0-rc.2 <0.4.0 || >=0.4.0',range+' || garbage',range+' ||',undefined,42]) assert.equal(hostRangeCoversTestedHosts(bad),false);
    assert.equal(versionSatisfiesRange('0.3.1', '^0.3.0-rc.2'), true);
    assert.equal(versionSatisfiesRange('0.4.0-rc.1', '^0.3.0-rc.2'), false);
    assert.equal(versionSatisfiesRange('0.3.5', '0.3.x'), true);
  });

  await test('detectHostVersion reads profileContext.installAnchor', () => {
    const dir = join(tmp, 'detect');
    const anchor = writeManifest(join(dir, 'dsh'), '0.3.0-rc.2');
    const ctx = { get: (name) => (name === 'profileContext' ? { installAnchor: anchor } : undefined) };
    assert.equal(detectHostVersion(ctx), '0.3.0-rc.2');
    writeManifest(join(dir, 'dsh'), '0.3.0-rc.3');
    assert.equal(detectHostVersion(ctx), '0.3.0-rc.3');
    assert.equal(detectHostVersion({ get: () => undefined }), undefined);
  });

  await test('capability detection distinguishes rc.2 and rc.3 ask implementations', () => {
    assert.equal(hasNativeQuestionTimeout(makeRc2Service()), false);
    assert.equal(hasNativeQuestionTimeout(makeRc3Service()), true);
    assert.equal(hasNativeQuestionTimeout({}), false);
  });

  await test('rc.2 shim times out with host UserQuestionError ASK_TIMED_OUT and aborts combined signal', async () => {
    const service = makeRc2Service();
    const original = service.ask;
    const shim = createQuestionTimeoutShim(original, UserQuestionError);
    const caller = new AbortController();
    const timeoutMs = 25;
    const started = Date.now();
    let sawAbort = false;
    const pending = shim.call(service, request({ signal: caller.signal, timeoutMs }));
    // Wait for the underlying call to register its abort listener.
    await new Promise((r) => setTimeout(r, 5));
    const underlying = service.calls[0];
    underlying.signal.addEventListener('abort', () => { sawAbort = true; }, { once: true });
    let caught;
    try { await pending; } catch (error) { caught = error; }
    const elapsed = Date.now() - started;
    assert.ok(caught instanceof UserQuestionError, 'must reject with host UserQuestionError class');
    assert.equal(caught.code, 'ASK_TIMED_OUT');
    assert.equal(sawAbort, true, 'the pending card must be aborted at the deadline');
    assert.ok(elapsed >= 15 && elapsed < 1000, `timeout duration out of range: ${elapsed}ms`);
    // timeoutMs must not leak into rc.2 request (rc.2 ignores unknown fields, rc.3 destructures).
    assert.equal('timeoutMs' in underlying, false);
    // Caller signal itself is untouched.
    assert.equal(caller.signal.aborted, false);
  });

  await test('rc.2 shim passes through a normal answer and clears the timer', async () => {
    const service = makeRc2Service();
    const shim = createQuestionTimeoutShim(service.ask, UserQuestionError);
    const pending = shim.call(service, request({ timeoutMs: 1000 }));
    await new Promise((r) => setTimeout(r, 5));
    service.pending[0].resolve({ answers: [{ id: 'q1', selected: ['A'] }] });
    const answer = await pending;
    assert.equal(answer.answers[0].selected[0], 'A');
  });

  await test('rc.2 shim without timeoutMs delegates directly without timer', async () => {
    const service = makeRc2Service();
    const shim = createQuestionTimeoutShim(service.ask, UserQuestionError);
    const pending = shim.call(service, request());
    await new Promise((r) => setTimeout(r, 5));
    assert.equal('timeoutMs' in service.calls[0], false);
    assert.equal(service.calls[0].signal, undefined);
    service.pending[0].resolve({ answers: [{ id: 'q1', selected: ['A'] }] });
    await pending;
  });

  await test('rc.2 shim validates BAD_TIMEOUT before starting a timer', async () => {
    const service = makeRc2Service();
    const shim = createQuestionTimeoutShim(service.ask, UserQuestionError);
    for (const bad of [0, -1, 1.5, 2147483648, NaN, '30']) {
      await assert.rejects(shim.call(service, request({ timeoutMs: bad })), (error) => {
        assert.ok(error instanceof UserQuestionError);
        assert.equal(error.code, 'BAD_TIMEOUT');
        return true;
      });
    }
    assert.equal(service.calls.length, 0);
  });

  await test('rc.2 shim preserves caller abort before and during the request', async () => {
    const service = makeRc2Service();
    const shim = createQuestionTimeoutShim(service.ask, UserQuestionError);
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(shim.call(service, request({ signal: aborted.signal, timeoutMs: 100 })), (error) => error.code === 'ASK_ABORTED');
    const caller = new AbortController();
    const pending = shim.call(service, request({ signal: caller.signal, timeoutMs: 5000 }));
    await new Promise((r) => setTimeout(r, 5));
    caller.abort();
    await assert.rejects(pending, (error) => error.code === 'ASK_ABORTED');
  });

  await test('rc.2 shim guarantees settlement even if a custom answerer ignores abort', async () => {
    const service = makeRc2Service({ settleOnAbort: false });
    const shim = createQuestionTimeoutShim(service.ask, UserQuestionError);
    let caught;
    try { await shim.call(service, request({ timeoutMs: 20 })); } catch (error) { caught = error; }
    assert.ok(caught instanceof UserQuestionError);
    assert.equal(caught.code, 'ASK_TIMED_OUT');
  });

  await test('rc.3/native host service is never monkey-patched', async () => {
    const native = makeRc3Service();
    const before = native.ask;
    const logs = [];
    const ctx = {
      get: (name) => (name === 'profileContext' ? { installAnchor: writeManifest(join(tmp, 'rc3'), '0.3.0-rc.3') } : undefined),
      inject() {},
    };
    const compat = installHostCompat({ ctx, optional: (name) => (name === 'userQuestions' ? native : undefined), logger: (t) => logs.push(t), errorClass: UserQuestionError });
    assert.equal(compat.patched, false);
    assert.equal(compat.nativeCapability, true);
    assert.equal(native.ask, before, 'native ask must remain untouched on rc.3 hosts');
    const answer = await native.ask(request({ timeoutMs: 20 }));
    assert.equal(answer.answers[0].selected[0], 'A');
    compat.dispose();
  });

  await test('installHostCompat wraps rc.2, reports version, deduplicates and restores on dispose', async () => {
    const service = makeRc2Service();
    const original = service.ask;
    const anchor = writeManifest(join(tmp, 'rc2'), '0.3.0-rc.2');
    const logs = [];
    const ctx = {
      get: (name) => (name === 'profileContext' ? { installAnchor: anchor } : undefined),
      inject() {},
    };
    const compat = installHostCompat({ ctx, optional: (name) => (name === 'userQuestions' ? service : undefined), logger: (text) => logs.push(text), errorClass: UserQuestionError });
    assert.equal(compat.hostVersion, '0.3.0-rc.2');
    assert.equal(compat.patched, true);
    assert.equal(compat.nativeCapability, false);
    assert.notEqual(service.ask, original);
    assert.equal(service.ask.__yupingRc2Compat, true);
    assert.ok(logs.some((line) => line.includes('rc.2') && line.includes('timeoutMs')), 'should log the rc.2 compensation');
    // Re-install must not stack wrappers.
    const wrapped = service.ask;
    const second = installHostCompat({ ctx, optional: (name) => (name === 'userQuestions' ? service : undefined), logger: () => {}, errorClass: UserQuestionError });
    assert.equal(service.ask, wrapped, 'already wrapped service must be left alone');
    second.dispose();
    // First install still functional; dispose restores prototype method.
    const pending = service.ask(request({ timeoutMs: 20 }));
    let caught;
    try { await pending; } catch (error) { caught = error; }
    assert.equal(caught.code, 'ASK_TIMED_OUT');
  compat.dispose();
  assert.equal(service.ask, original, 'dispose must restore the original method');
});

await test('a plugin reload re-installs the rc.2 shim on the same host service', async () => {
  // A plugin reload keeps the host service object but replaces the plugin module. The marker that
  // prevents stacking wrappers is module-level, so dispose must release it or every later
  // installation would skip the shim and approval cards would silently stop timing out.
  const service = makeRc2Service();
  const original = service.ask;
  const ctx = { get: () => undefined, inject() {} };
  const optional = (name) => (name === 'userQuestions' ? service : undefined);

  for (const round of [1, 2, 3]) {
    const compat = installHostCompat({ ctx, optional, logger: () => {}, errorClass: UserQuestionError });
    assert.equal(compat.patched, true, `reload ${round} must patch the rc.2 service`);
    assert.equal(service.ask.__yupingRc2Compat, true);
    const pending = service.ask(request({ timeoutMs: 20 }));
    let caught;
    try { await pending; } catch (error) { caught = error; }
    assert.equal(caught.code, 'ASK_TIMED_OUT', `reload ${round} must still time out`);
    compat.dispose();
    assert.equal(service.ask, original, `reload ${round} dispose must restore the original method`);
  }
});

await test('installHostCompat waits for late rc.2 service via ctx.inject', async () => {
    const service = makeRc2Service();
    const anchor = writeManifest(join(tmp, 'late'), '0.3.0-rc.2');
    let callback;
    let current;
    const ctx = {
      get: (name) => (name === 'profileContext' ? { installAnchor: anchor } : undefined),
      inject(names, fn) { assert.deepEqual(names, ['userQuestions']); callback = fn; },
    };
    const compat = installHostCompat({ ctx, optional: () => current, logger: () => {}, errorClass: UserQuestionError });
    assert.equal(compat.patched, false);
    current = service;
    callback({ get: () => service });
    assert.equal(compat.patched, true);
    const pending = service.ask(request({ timeoutMs: 20 }));
    let caught;
    try { await pending; } catch (error) { caught = error; }
    assert.equal(caught.code, 'ASK_TIMED_OUT');
    compat.dispose();
  });

  await test('doctor reports engines range, host discovery and approval timeout capability', async () => {
    const service = makeRc2Service();
    const compat = installHostCompat({
      ctx: { get: () => ({ installAnchor: writeManifest(join(tmp, 'doctor-host'), '0.3.0-rc.2') }), inject() {} },
      optional: (name) => (name === 'userQuestions' ? service : undefined),
      logger: () => {}, errorClass: UserQuestionError,
    });
    const report = await buildDoctorReport({
      dataDir: tmp,
      optional: (name) => (name === 'userQuestions' ? service : undefined),
      ctx: { get: (name) => (name === 'profileContext' ? { installAnchor: join(tmp, 'doctor-host', 'package.json') } : undefined) },
    });
    const find = (name) => report.checks.find((c) => c.name === name);
    assert.equal(find('实时预览助手服务').optional, true);
    assert.equal(find('实时预览助手服务').ok, false);
    const cast = join(tmp, 'dsh-app-cast-helper.exe');
    writeFileSync(cast, 'fixture');
    for (const [file, ok] of [[cast, true], [join(tmp, 'missing', 'dsh-app-cast-helper.exe'), false], [process.execPath, false]]) {
      const probe = await buildDoctorReport({dataDir:tmp, optional:key=>key==='cuaAppCastHelperPath'?file:undefined});
      assert.equal(probe.checks.find(c=>c.name==='实时预览助手服务').ok, ok);
    }
    assert.equal(find('宿主兼容声明').ok, true);
    assert.equal(find('宿主版本探测').ok, true);
    assert.equal(find('宿主版本探测').detail, '0.3.0-rc.2');
    assert.equal(find('宿主依赖声明').ok, true);
    assert.equal(find('宿主版本匹配').ok, true);
    assert.equal(find('审批超时能力').ok, true);
    assert.ok(find('审批超时能力').detail.includes('rc.2 补偿'));
    compat.dispose();
    const reportNative = await buildDoctorReport({
      dataDir: tmp,
      optional: (name) => (name === 'userQuestions' ? makeRc3Service() : undefined),
      ctx: { get: (name) => (name === 'profileContext' ? { installAnchor: join(tmp, 'rc3', 'package.json') } : undefined) },
    });
    const nativeCheck = reportNative.checks.find((c) => c.name === '审批超时能力');
    assert.equal(nativeCheck.ok, true);
    assert.ok(nativeCheck.detail.includes('原生'));
    for (const [version,expected] of [[RC4_HOST,true],[ALPHA1_HOST,true],[ALPHA2_HOST,true],['0.5.0-alpha.1',false]]) {
      const anchor=writeManifest(join(tmp,'doctor-version'),version);
      const result=await buildDoctorReport({dataDir:tmp,optional:(name)=>name==='userQuestions'?makeRc3Service():undefined,ctx:{get:name=>name==='profileContext'?{installAnchor:anchor}:undefined}});
      assert.equal(result.checks.find(c=>c.name==='宿主版本探测').detail,version);
      assert.equal(result.checks.find(c=>c.name==='宿主版本匹配').ok,expected);
      if (!expected) assert.ok(result.failed.includes('宿主版本匹配'));
    }
    const unknown=await buildDoctorReport({dataDir:tmp,optional:(name)=>name==='userQuestions'?makeRc3Service():undefined,ctx:{get:()=>({installAnchor:join(tmp,'missing-host')})}});
    assert.equal(unknown.checks.find(c=>c.name==='宿主版本探测').ok,false);
    assert.equal(unknown.checks.find(c=>c.name==='宿主版本匹配').optional,true);
  });

  await test('index.js installs shim conditionally and passes ctx to doctor', () => {
    const src = readFileSync(join(root, 'src/index.js'), 'utf8');
    assert.ok(src.includes("import { UserQuestionError as HostUserQuestionError } from '@deepseek-ai/dsh-user-questions';"), 'must statically import the host UserQuestionError class');
    assert.ok(src.includes('buildDoctorReport({ dataDir, vision, store, prefs, optional, ctx, kernelLifecycle })'));
    assert.ok(src.includes('hostCompat?.dispose?.()'), 'compat shim must be restored on plugin dispose');
    assert.ok(src.includes('hasNativeQuestionTimeout(uq)'), 'must probe native capability');
  });

  console.log(`\n🎉 host-compat: ${passed} tests passed`);
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
