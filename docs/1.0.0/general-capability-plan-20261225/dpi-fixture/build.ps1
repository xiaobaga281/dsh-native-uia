[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'Windows x64 .NET Framework C# compiler unavailable' }
$staging=Join-Path ([IO.Path]::GetTempPath()) ('YupingDpiQa-'+[Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($staging)
$exe=Join-Path $staging 'DpiFixture.exe'
& $compiler /nologo /target:winexe /platform:x64 /warnaserror+ /optimize+ "/out:$exe" /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll (Join-Path $PSScriptRoot 'DpiFixture.cs')
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Compiler failed: $LASTEXITCODE" }
# Return only the artifact path; this script never launches it.
$exe
