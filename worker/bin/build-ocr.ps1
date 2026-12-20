# Rebuild ocr.exe from ocr.cs -- the WinRT OCR shim src/vision-daemon.js runs as a resident
# stdio child (--daemon) or single-shot CLI.
#
# Uses stock Windows 10/11 C:\Windows\System32\WinMetadata\Windows.*.winmd (or SDK Windows.winmd
# if preferred) and .NET Framework 4.x csc.exe -- zero Windows SDK required at build or runtime.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$FW = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $FW 'csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }

$wmDir = Join-Path $env:WINDIR 'System32\WinMetadata'
$wmRefs = @(
  'Windows.Foundation.winmd',
  'Windows.Globalization.winmd',
  'Windows.Graphics.winmd',
  'Windows.Media.winmd',
  'Windows.Storage.winmd'
) | ForEach-Object { Join-Path $wmDir $_ }

$metaRefs = @()
if (($wmRefs | Where-Object { -not (Test-Path $_) }).Count -eq 0) {
  $metaRefs = $wmRefs | ForEach-Object { "-reference:$_" }
  $metaDesc = $wmDir
} else {
  $sdkRoot = 'C:\Program Files (x86)\Windows Kits\10\UnionMetadata'
  $winmd = Get-ChildItem -Path $sdkRoot -Recurse -Filter 'Windows.winmd' -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch '\\Facade\\' } |
    Sort-Object FullName -Descending | Select-Object -First 1
  if ($null -eq $winmd) { throw "WinMetadata not found under $wmDir or $sdkRoot" }
  $metaRefs = @("-reference:$($winmd.FullName)")
  $metaDesc = $winmd.FullName
}

$refs = $metaRefs + @(
  "-reference:$FW\System.Runtime.WindowsRuntime.dll",
  "-reference:$FW\System.Core.dll",
  "-reference:$FW\System.Drawing.dll",
  "-reference:$FW\System.Runtime.dll",
  "-reference:$FW\System.ObjectModel.dll",
  "-reference:$FW\System.Collections.dll",
  "-reference:$FW\System.Globalization.dll",
  "-reference:$FW\System.Threading.Tasks.dll",
  "-reference:$FW\System.Runtime.InteropServices.dll",
  "-reference:$FW\System.Runtime.InteropServices.WindowsRuntime.dll"
)
$out = Join-Path $here 'ocr.exe'
& $csc -nologo -optimize+ -target:exe "-out:$out" $refs (Join-Path $here 'ocr.cs')
if ($LASTEXITCODE -ne 0) { throw "csc failed (exit $LASTEXITCODE)" }
Write-Output ("built " + $out + " (" + (Get-Item $out).Length + " bytes) against " + $metaDesc)
