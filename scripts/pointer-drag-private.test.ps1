# Build and run a finite regression on a newly created, never-activated desktop.
# No native helper is launched unless the desktop and its isolated fixture were created.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$bin = Join-Path (Split-Path -Parent $here) 'worker/bin/pointerhost.exe'
$fw = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319'
$csc = Join-Path $fw 'csc.exe'
$tmpBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$tmp = Join-Path $tmpBase ('yuping-drag-private-' + [Guid]::NewGuid().ToString('N'))
if (([IO.Path]::GetDirectoryName($tmp) -ne $tmpBase) -or -not ([IO.Path]::GetFileName($tmp).StartsWith('yuping-drag-private-'))) { throw 'Unexpected temporary path' }
[void][IO.Directory]::CreateDirectory($tmp)
try {
  $helper = Join-Path $tmp 'pointerhost.exe'
  Copy-Item -LiteralPath $bin -Destination $helper
  if ((Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $bin -Algorithm SHA256).Hash) { throw 'Helper copy hash mismatch' }
  $out = Join-Path $tmp 'drag-private-test.exe'
  $refs = 'System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll','System.Web.Extensions.dll' |
    ForEach-Object { "-reference:$(Join-Path $fw $_)" }
  & $csc -nologo -platform:x64 -optimize+ -codepage:65001 -target:exe "-out:$out" @refs (Join-Path $here 'pointer-drag-private.test.cs')
  if ($LASTEXITCODE -ne 0) { throw "csc failed ($LASTEXITCODE)" }
  & $out $helper
  if ($LASTEXITCODE -ne 0) { throw "test failed ($LASTEXITCODE)" }
} finally {
  $actualTempBase = (Resolve-Path -LiteralPath $tmpBase).Path.TrimEnd('\')
  $actualTemp = (Resolve-Path -LiteralPath $tmp).Path
  if (([IO.Path]::GetDirectoryName($actualTemp) -ne $actualTempBase) -or -not ([IO.Path]::GetFileName($actualTemp).StartsWith('yuping-drag-private-'))) { throw 'Refusing recursive cleanup outside the test temporary directory' }
  Remove-Item -LiteralPath $actualTemp -Recurse -Force -ErrorAction Stop
}
