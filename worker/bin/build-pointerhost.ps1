# Rebuild pointerhost.exe from pointerhost.cs. Uses the stock .NET Framework 4.x csc.exe
# (same approach as build-popup.ps1); no .NET SDK, NuGet or Windows SDK is required.
# Claimed stdin/stdout JSONL helper: real PostMessage input + WPF layered overlays.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$FW = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $FW 'csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
$src = Join-Path $here 'pointerhost.cs'
if (-not (Test-Path $src)) { throw "source not found at $src" }
$out = Join-Path $here 'pointerhost.exe'
$wpf = Join-Path $FW 'WPF'
$refs = @(
  (Join-Path $FW 'System.dll'),
  (Join-Path $FW 'System.Core.dll'),
  (Join-Path $FW 'System.Xaml.dll'),
  (Join-Path $FW 'System.Web.Extensions.dll'),
  (Join-Path $wpf 'WindowsBase.dll'),
  (Join-Path $wpf 'PresentationCore.dll'),
  (Join-Path $wpf 'PresentationFramework.dll')
)
foreach ($r in $refs) { if (-not (Test-Path $r)) { throw "reference not found: $r" } }
$refArgs = $refs | ForEach-Object { "-reference:$_" }
& $csc -nologo -optimize+ -codepage:65001 -platform:anycpu -target:exe "-out:$out" @refArgs $src
if ($LASTEXITCODE -ne 0) { throw "csc failed (exit $LASTEXITCODE)" }
Write-Output ("built " + $out + " (" + (Get-Item $out).Length + " bytes)")
