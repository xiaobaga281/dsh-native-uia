# Rebuild popup.exe from popup.cs. Uses the stock .NET Framework 4.x csc.exe so no
# Windows SDK or extra toolchain is required.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$FW = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $FW 'csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
$out = Join-Path $here 'popup.exe'
& $csc -nologo -optimize+ -codepage:65001 -target:exe "-out:$out" `
  "-reference:$FW\System.Drawing.dll" `
  "-reference:$FW\System.Windows.Forms.dll" `
  (Join-Path $here 'popup.cs')
if ($LASTEXITCODE -ne 0) { throw "csc failed (exit $LASTEXITCODE)" }
Write-Output ("built " + $out + " (" + (Get-Item $out).Length + " bytes)")
