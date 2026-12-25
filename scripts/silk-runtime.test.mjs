import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { resolvePrivateAnimator } from '../src/pointers/silk-runtime.js';
const manifestName = 'yuping-silk-animator.json';
const executable = 'dsh-cua-animator.exe';
const arch = process.arch === 'arm64' ? 'win-arm64' : 'win32-x64';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fileNames = [
  executable, executable+'.config', 'System.Text.Json.dll','System.Buffers.dll',
  'System.Memory.dll','System.Runtime.CompilerServices.Unsafe.dll','System.Text.Encodings.Web.dll',
  'System.Threading.Tasks.Extensions.dll','Microsoft.Bcl.AsyncInterfaces.dll','Microsoft.Bcl.HashCode.dll',
  'System.IO.Pipelines.dll','System.Numerics.Vectors.dll','SharpGen.Runtime.COM.dll','SharpGen.Runtime.dll',
  'Vortice.D3DCompiler.dll','Vortice.Direct3D12.dll','Vortice.DirectX.dll','Vortice.DXGI.dll','Vortice.Mathematics.dll',
];
const fixture = (fn) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-silk-runtime-test-'));
  try {
    const privateDir = join(root,'source'), runtimeDir = join(root,'stage');
    mkdirSync(privateDir);
    const files = {};
    for (const name of fileNames) {
      const body = Buffer.alloc(65536, name);
      writeFileSync(join(privateDir,name),body); files[name]=sha(body);
    }
    const manifest = { format:'yuping-silk-animator-v1', exe:executable, platform:arch, exeSha256:files[executable], files };
    const pin = () => writeFileSync(join(privateDir,manifestName), JSON.stringify(manifest));
    pin();
    const run = () => resolvePrivateAnimator({privateDir,runtimeDir});
    return fn({root, privateDir, runtimeDir, files, manifest, pin, run});
  } finally {
    // Exclusively remove this test's uniquely-created absolute temporary directory.
    assert.equal(dirname(resolve(root)),resolve(tmpdir()));
    assert.match(basename(root),/^dsh-silk-runtime-test-/);
    rmSync(root,{recursive:true,force:true});
  }
};
const win = { skip: process.platform !== 'win32' };
test('atomic stage exactly matches full original pin, hot lookup reuses same real path',win,()=>fixture(({privateDir,runtimeDir,run})=>{
  const t=performance.now(), result=run(), cold=performance.now()-t;
  assert.ok(result?.privateProtocol); const dest=dirname(result.exePath);
  assert.equal(dirname(dest),runtimeDir);
  assert.equal(basename(dest),sha(readFileSync(join(privateDir,manifestName))));
  assert.deepEqual(readdirSync(dest).sort(),readdirSync(privateDir).sort());
  for(const name of readdirSync(dest)) assert.deepEqual(readFileSync(join(dest,name)),readFileSync(join(privateDir,name)));
  const t2=performance.now(); assert.deepEqual(run(),result); const hot=performance.now()-t2;
  assert.deepEqual(readdirSync(runtimeDir),[basename(dest)]);
  console.log('fixture stage cold/hot ms',cold.toFixed(2),hot.toFixed(2));
}));
test('tampered existing mapped generation is retained, repaired via separate complete generation',win,()=>fixture(({runtimeDir,run})=>{
  const first=run(); assert.ok(first);
  writeFileSync(first.exePath,'old mapped corruption simulation');
  const second=run(); assert.ok(second); assert.notEqual(first.exePath,second.exePath);
  assert.equal(readFileSync(first.exePath,'utf8'),'old mapped corruption simulation');
  assert.equal(readdirSync(runtimeDir).length,2); assert.deepEqual(second,run());
}));
test('tampering, missing file, extra unpinned file and incompatible architecture select stock',win,()=>{
  for(const mutate of [
    ({privateDir})=>writeFileSync(join(privateDir,executable),'different'),
    ({privateDir})=>rmSync(join(privateDir,'System.Text.Json.dll')),
    ({privateDir})=>writeFileSync(join(privateDir,'inject.dll'),'x'),
    ({manifest,pin})=>{manifest.platform='other';pin();},
    ({manifest,pin})=>{manifest.exeSha256='0'.repeat(64);pin();},
    ({files,pin})=>{delete files['System.Text.Json.dll'];pin();},
    ({privateDir})=>mkdirSync(join(privateDir,'unexpected')),
  ]) fixture(f=>{mutate(f);assert.equal(f.run(),null);assert.ok(!existsSync(f.runtimeDir));});
});
test('invalid names, duplicates, manifest self-entry, source-inside-stage never write',win,()=>{
  for(const bad of ['../escape.dll','x/evil.dll','CON.dll','x.','dsh-CUA-animator.exe',manifestName])fixture(f=>{
    f.files[bad]='0'.repeat(64);f.pin();assert.equal(f.run(),null);assert.ok(!existsSync(f.runtimeDir));
  });
  fixture(({privateDir})=>{
    const nested=join(privateDir,'nested');
    assert.equal(resolvePrivateAnimator({privateDir,runtimeDir:nested}),null);assert.ok(!existsSync(nested));
    assert.equal(resolvePrivateAnimator({privateDir,runtimeDir:privateDir}),null);
  });
});
test('main runtime path derivation preserves existing staging contract and data ownership',win,()=>fixture(({root,privateDir})=>{
  const result=resolvePrivateAnimator({privateDir,dataDir:join(root,'profile')});
  assert.ok(result); assert.equal(dirname(dirname(result.exePath)), join(root,'profile','bin','silk-animator',arch));
  assert.equal(lstatSync(result.exePath).isFile(),true);
}));


test('actual x64 export, production sources and runtime pin all match; stage complete only', {skip: process.platform !== 'win32' || process.arch !== 'x64'},()=>fixture(({runtimeDir})=>{
  const worker=fileURLToPath(new URL('../worker/',import.meta.url));
  const privateDir=join(worker,'bin','silk-animator','win32-x64');
  const sourceDir=join(worker,'silk-animator-source');
  const sourcePin=JSON.parse(readFileSync(join(sourceDir,'source-sha256.json'),'utf8'));
  assert.ok(Object.keys(sourcePin).length>=26);
  for (const [file,digest] of Object.entries(sourcePin)) {
    assert.equal(sha(readFileSync(join(sourceDir,...file.split('/')))),digest,file);
  }
  const runtimePin=JSON.parse(readFileSync(join(privateDir,manifestName),'utf8'));
  assert.equal(Object.keys(runtimePin.files).length,21);
  assert.ok(Object.hasOwn(runtimePin.files,'LICENSE'));
  assert.ok(Object.keys(runtimePin.files).some(x=>/^third.party.notices/i.test(x)));
  const start=performance.now();
  const result=resolvePrivateAnimator({privateDir,runtimeDir});
  const cold=performance.now()-start;
  assert.ok(result?.privateProtocol);assert.equal(sha(readFileSync(result.exePath)),runtimePin.exeSha256);
  const startHot=performance.now();
  assert.deepEqual(resolvePrivateAnimator({privateDir,runtimeDir}),result);
  console.log('real private runtime cold/hot stage ms',cold.toFixed(2),(performance.now()-startHot).toFixed(2));
}));

test('private .NET patch locks both projects and ships the actual repaired four DLL versions', {skip: process.platform !== 'win32' || process.arch !== 'x64'},()=>{
  const worker=fileURLToPath(new URL('../worker/',import.meta.url));
  const sourceDir=join(worker,'silk-animator-source');
  const names=['System.Text.Json','Microsoft.Bcl.AsyncInterfaces','System.IO.Pipelines','System.Text.Encodings.Web'];
  for(const project of ['animator','silk-fixture']){
    const lock=JSON.parse(readFileSync(join(sourceDir,'native','windows',project,'packages.lock.json'),'utf8'));
    const deps=lock.dependencies['.NETFramework,Version=v4.8'];
    assert.equal(Object.keys(deps).length,22);
    for(const name of names) assert.equal(deps[name].resolved,'11.0.1',project+': '+name);
  }
  const evidence=JSON.parse(readFileSync(join(sourceDir,'build-evidence.json'),'utf8'));
  assert.equal(evidence.securityPatch.auditEnabled,true);
  assert.equal(evidence.securityPatch.auditMode,'all');
  assert.deepEqual(evidence.nugetAuditWarnings,[]);
  // Read only on-disk Win32 version resources. Do not import or start any visual helper.
  const versions=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$names = @('System.Text.Json','Microsoft.Bcl.AsyncInterfaces','System.IO.Pipelines','System.Text.Encodings.Web'); @($names | ForEach-Object { [System.Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $env:DSH_SILK_QA_PIN_DIR ($_+'.dll'))).ProductVersion }) | ConvertTo-Json -Compress"],{
    encoding:'utf8',windowsHide:true,timeout:10000,env:{...process.env,DSH_SILK_QA_PIN_DIR:join(worker,'bin','silk-animator','win32-x64')},
  }).replace(/^\uFEFF/,''));
  assert.equal(versions.length,names.length);
  for(const version of versions) assert.match(version,/^11\.0\.1(?:\+|$)/);
});
