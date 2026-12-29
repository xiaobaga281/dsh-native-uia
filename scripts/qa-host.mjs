import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { versionSatisfiesRange } from '../src/host-compat.js';

const range = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).engines.dsh;

export function checkHostVersion(version) {
  if (!versionSatisfiesRange(version, range)) throw new Error('DSH ' + version + ' outside engines.dsh ' + range);
  return version;
}

function installedRoots() {
  if (process.platform !== 'win32') return [];
  try {
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const output = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
      String.raw`[Console]::OutputEncoding=[Text.Encoding]::UTF8
$running = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty Path -Unique | Where-Object { $_ }
if ($running) {
  $running | ForEach-Object { Split-Path -Parent $_ }
} else {
  $keys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
          'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
          'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation } |
    Select-Object -ExpandProperty InstallLocation -Unique
}`],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return output.trim().split(/\r?\n/).filter(Boolean);
  } catch { return []; }
}

// QA only. Never launch a substitute installation when the requested one is missing.
export function findHost(archive = process.env.DSH_UIA_QA_ASAR, { optional = false } = {}) {
  if (archive) return resolve(archive);
  const configured = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR);
  // Desktop exports the CLI package inside app.asar/dsh/node_modules/@deepseek-ai/dsh.
  const archiveRoot = configured?.match(/^(.*)[\\/]resources[\\/]app\.asar[\\/]dsh(?:[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh)?$/i)?.[1];
  const roots = configured ? [archiveRoot ?? configured]
    : process.versions.electron ? [dirname(process.execPath)] : installedRoots();
  if (!configured && !roots.length) {
    for (const dir of [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]) {
      if (dir) roots.push(join(dir, 'DeepSeek Harness'), join(dir, 'DSH'));
    }
  }
  const matches = new Set(roots.flatMap(root => {
    const asar = join(root, 'resources', 'app.asar');
    return existsSync(asar) && existsSync(join(root, 'DeepSeek Harness.exe')) ? [realpathSync(asar)] : [];
  }));
  if (matches.size === 1) return [...matches][0];
  if (!matches.size && optional && !configured) return undefined;
  throw new Error('Found ' + matches.size + ' DSH installations. Set DSH_UIA_QA_ASAR to the intended resources/app.asar.');
}
