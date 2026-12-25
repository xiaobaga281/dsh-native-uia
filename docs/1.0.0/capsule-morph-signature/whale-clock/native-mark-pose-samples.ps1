param([Parameter(Mandatory=$true)][string]$NativeSource,[Parameter(Mandatory=$true)][string]$WorkerServer,[Parameter(Mandatory=$true)][string]$OutJson)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationCore,PresentationFramework,WindowsBase,System.Xaml
$source=[IO.File]::ReadAllText($NativeSource)
$worker=[IO.File]::ReadAllText($WorkerServer)
$i=$worker.IndexOf('public static class IndSmoke'); if($i -lt 0){throw 'IndSmoke source missing'}
$depth=0;$found=$false;$end=$i
while($end -lt $worker.Length){ $c=$worker[$end];if($c -eq '{'){$depth++;$found=$true};if($c -eq '}'){$depth--;if($found -and $depth -eq 0){break}};$end++}
$smoke='using System;'+$worker.Substring($i,$end-$i+1)
$refs=@([System.Windows.Media.CompositionTarget].Assembly.Location,[System.Windows.Threading.Dispatcher].Assembly.Location,[System.Windows.Window].Assembly.Location,[System.Xaml.XamlReader].Assembly.Location)
Add-Type -TypeDefinition ($smoke+"`n"+$source) -ReferencedAssemblies $refs
$out=@();$ret=@()
for($ms=0;$ms -le 1350;$ms++){
 $p=[YupingSilk.TopMotionPose]::Outbound($ms/1000.0)
 $out+=@{ms=$ms;center=$p.Center;size=$p.Size;text=$p.Text;material=$p.Material;logo=$p.Logo}
}
for($ms=0;$ms -le 1450;$ms++){
 $p=[YupingSilk.TopMotionPose]::Returning($ms/1000.0,1.27)
 $ret+=@{ms=$ms;center=$p.Center;size=$p.Size;text=$p.Text;material=$p.Material;logo=$p.Logo}
}
$data=@{nativeSha256=(Get-FileHash -LiteralPath $NativeSource -Algorithm SHA256).Hash;signatureStartMs=1000*[YupingSilk.TopMotionPose]::SignatureStart;outbound=$out;returning=$ret}
[IO.File]::WriteAllText($OutJson,($data|ConvertTo-Json -Depth 6 -Compress),[Text.UTF8Encoding]::new($false))
Write-Host "Actual WPF TopMotionPose compiled and sampled: outbound $($out.Count), return $($ret.Count), signatureStart $($data.signatureStartMs)ms"
