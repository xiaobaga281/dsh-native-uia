# Rebuild ocr.exe from ocr.cs — the WinRT OCR shim the PowerShell worker shells out to.
#
# Why a compiled shim at all: Windows PowerShell 5.1's dynamic WinRT binding cannot construct a
# SoftwareBitmap from captured bytes (every CreateCopyFromPixels / IBuffer route throws
# MethodNotFound), so OCR-in-PS is a dead end. Compiled C# resolves those WinRT types at COMPILE
# time and works. The .exe needs NEITHER csc NOR the SDK at RUNTIME — it runs on any Win10/11 with
# .NET Framework 4.x + the OS OCR language pack. Footprint: ~7 KB, zero bundled model
# (Windows.Media.Ocr is an OS component).
#
# Needs: the Framework C# compiler (ships with .NET Framework) and the Windows SDK's unified
# Windows.winmd for the WinRT metadata. Run after installing the SDK via:  powershell -File build-ocr.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$FW = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $FW 'csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }

$sdkRoot = 'C:\Program Files (x86)\Windows Kits\10\UnionMetadata'
# Take the FULL versioned metadata (UnionMetadata\<ver>\Windows.winmd), NOT the type-forwarding
# Facade\Windows.WinMD — the facade has no real Windows.Media.Ocr types and fails to compile.
$winmd = Get-ChildItem -Path $sdkRoot -Recurse -Filter 'Windows.winmd' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch '\\Facade\\' } |
  Sort-Object FullName -Descending | Select-Object -First 1
if ($null -eq $winmd) { throw "Windows.winmd not found under $sdkRoot — install the Windows 10/11 SDK" }

$refs = @(
  "-reference:$($winmd.FullName)",
  "-reference:$FW\System.Runtime.WindowsRuntime.dll",
  "-reference:$FW\System.Runtime.dll",
  "-reference:$FW\System.ObjectModel.dll",
  "-reference:$FW\System.Collections.dll",
  "-reference:$FW\System.Globalization.dll",
  "-reference:$FW\System.Threading.Tasks.dll",
  "-reference:$FW\System.Runtime.InteropServices.dll",
  "-reference:$FW\System.Diagnostics.Debug.dll",
  "-reference:$FW\System.Runtime.InteropServices.WindowsRuntime.dll"
)
$out = Join-Path $here 'ocr.exe'
& $csc -nologo -target:exe "-out:$out" $refs (Join-Path $here 'ocr.cs')
if ($LASTEXITCODE -ne 0) { throw "csc failed (exit $LASTEXITCODE)" }
Write-Output ("built " + $out + " (" + (Get-Item $out).Length + " bytes) against " + $winmd.FullName)
