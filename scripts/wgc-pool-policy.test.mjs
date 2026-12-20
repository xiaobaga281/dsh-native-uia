// Compile the production native session policy with a headless, synthetic fixture entry.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  console.log('SKIP WGC pool policy: Windows .NET compiler is required.');
} else {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const windows = process.env.WINDIR;
  const fw = join(windows, 'Microsoft.NET/Framework64/v4.0.30319');
  const meta = join(windows, 'System32/WinMetadata');
  const refs = ['Windows.Foundation','Windows.Graphics','Windows.Storage'].map(m => join(meta,m+'.winmd'))
    .concat(['System.Runtime.WindowsRuntime','System.Core','System.Drawing','System.Runtime','System.ObjectModel','System.Collections',
      'System.Threading.Tasks','System.Runtime.InteropServices','System.Runtime.InteropServices.WindowsRuntime'].map(m => join(fw, m+'.dll')));
  if (refs.some(f => !existsSync(f))) throw new Error('Required .NET / Windows metadata was not found; not a passing WGC pool test.');
  const temp = mkdtempSync(join(tmpdir(), 'wgc-pool-fixture-'));
  try {
    const exe = join(temp, 'fixture.exe');
    const compile = spawnSync(join(fw, 'csc.exe'), ['/nologo','/target:exe','/main:WgcPoolPolicyEntry','/out:'+exe,
      ...refs.map(f => '/reference:'+f), join(root,'worker/bin/wgc.cs'), join(root,'scripts/wgc-pool-policy.test.cs')], {encoding:'utf8', windowsHide:true});
    if (compile.status !== 0) throw new Error(compile.error?.message || compile.stdout + compile.stderr);
    const res = spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:7000});
    if (res.status !== 0) throw new Error(res.error?.message || res.stdout + res.stderr);
    console.log(res.stdout.trim());
  } finally {
    // Remove only the deterministic compiler output and its own newly allocated empty directory.
    const exe = join(temp,'fixture.exe'); if (existsSync(exe)) rmSync(exe);
    const {rmdirSync} = await import('node:fs'); rmdirSync(temp);
  }
}
