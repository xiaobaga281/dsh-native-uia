import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RC2_HOST, RC3_HOST, RC4_HOST, ALPHA1_HOST, ALPHA2_HOST, RC1_HOST, SUPPORTED_HOST_RANGE,
  detectHostVersion, versionSatisfiesRange, hostRangeCoversTestedHosts,
} from '../src/host-compat.js';
import { buildDoctorReport } from '../src/doctor.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'yuping-host-compat-'));

function writeManifest(dir, version) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }));
  return join(dir, 'package.json');
}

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
  await test('supported host range: 0.4.0-rc.1 and newer', () => {
    assert.equal(SUPPORTED_HOST_RANGE, '>=0.4.0-rc.1');
  });

  await test('engine and peer ranges require DSH 0.4.0-rc.1 or newer in both modes', () => {
    const range = SUPPORTED_HOST_RANGE;
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.engines.dsh, range);
    const peers = Object.entries(pkg.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'));
    assert.equal(peers.length,18);
    const positives = [RC1_HOST, '0.4.0-rc.2', '0.4.0', '0.4.1', '0.4.9', '0.5.0', '1.0.0'];
    const negatives = ['0.4.0-0', ALPHA1_HOST, ALPHA2_HOST, RC2_HOST, RC3_HOST, RC4_HOST, '0.3.0', '0.3.1', '0.3.9', '0.3.0-rc.1', '0.2.9', 'garbage'];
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
    assert.equal(versionSatisfiesRange('0.5.0-alpha.1',range),true);
    assert.equal(versionSatisfiesRange('0.5.0-alpha.1',range,{includePrerelease:false}),false);
    assert.equal(hostRangeCoversTestedHosts(range),true);
    for(const bad of ['>=0.4.0','>=0.4.0-alpha.1','>=0.5.0','<0.5.0','>=0.3.0-rc.2 <0.5.0','','>=0.4.0-rc.1 || garbage',range+' ||',undefined,42]) assert.equal(hostRangeCoversTestedHosts(bad),false);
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

  await test('doctor reports engines range, host discovery and approval timeout capability', async () => {
    writeManifest(join(tmp, 'doctor-host'), '0.4.0-rc.2');
    const service = Object.freeze({ ask() { assert.fail('diagnostics must never ask'); }, holdTimeout() {}, watchTimeout() {} });
    for (const missing of [undefined, {ask() {}}]) {
      const probe = await buildDoctorReport({dataDir:tmp,optional:name=>name==='userQuestions'?missing:undefined});
      assert.equal(probe.checks.find(c=>c.name==='审批超时能力').ok,false);
    }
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
    assert.equal(find('宿主版本探测').detail, '0.4.0-rc.2');
    assert.equal(find('宿主依赖声明').ok, true);
    assert.equal(find('宿主版本匹配').ok, true);
    assert.equal(find('审批超时能力').ok, true);
    assert.ok(find('审批超时能力').detail.includes('原生'));
    for (const [version,expected] of [[RC1_HOST,true],['0.4.0',true],[RC4_HOST,false],[ALPHA2_HOST,false]]) {
      const anchor=writeManifest(join(tmp,'doctor-version'),version);
      const result=await buildDoctorReport({dataDir:tmp,optional:(name)=>name==='userQuestions'?service:undefined,ctx:{get:name=>name==='profileContext'?{installAnchor:anchor}:undefined}});
      assert.equal(result.checks.find(c=>c.name==='宿主版本探测').detail,version);
      assert.equal(result.checks.find(c=>c.name==='宿主版本匹配').ok,expected);
      if (!expected) assert.ok(result.failed.includes('宿主版本匹配'));
    }
    const unknown=await buildDoctorReport({dataDir:tmp,optional:(name)=>name==='userQuestions'?service:undefined,ctx:{get:()=>({installAnchor:join(tmp,'missing-host')})}});
    assert.equal(unknown.checks.find(c=>c.name==='宿主版本探测').ok,false);
    assert.equal(unknown.checks.find(c=>c.name==='宿主版本匹配').optional,true);
  });

  console.log(`\n🎉 host-compat: ${passed} tests passed`);
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
