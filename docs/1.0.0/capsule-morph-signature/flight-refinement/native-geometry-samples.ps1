param([Parameter(Mandatory=$true)][string]$NativeSource,[Parameter(Mandatory=$true)][string]$OutJson)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationCore,PresentationFramework,WindowsBase,System.Xaml
$cs=[IO.File]::ReadAllText($NativeSource);$end=$cs.IndexOf('// The original renderer''s same three IndSmoke seeds')
if($end -lt 0){throw 'Missing native geometry boundary'}
$refs=@([System.Windows.Media.CompositionTarget].Assembly.Location,[System.Windows.Threading.Dispatcher].Assembly.Location,[System.Windows.Window].Assembly.Location,[System.Xaml.XamlReader].Assembly.Location)
Add-Type -TypeDefinition $cs.Substring(0,$end) -ReferencedAssemblies $refs
function Rect([double]$x,[double]$y,[double]$w,[double]$h){return @{x=$x;y=$y;w=$w;h=$h}}
function NativeRect($r){return [Windows.Rect]::new($r.x,$r.y,$r.w,$r.h)}
function Case($name,$from,$to,$screen,[bool]$back,[double]$scale){return @{name=$name;from=$from;to=$to;screen=$screen;back=$back;scale=$scale}}
$sc=Rect 0 0 260 168;$p=Rect 44 0 172 36;$q=Rect 50 136 160 32
$wide=Rect -600 -400 2400 1600
$cases=@(
 (Case 'preview-forward' $p $q $sc $false (1/1.7)),
 (Case 'preview-return' $q $p $sc $true (1/1.7)),
 (Case 'diagonal-right' (Rect 100 20 172 36) (Rect 810 790 160 32) $wide $false (1/1.7)),
 (Case 'diagonal-left' (Rect 810 20 172 36) (Rect 100 790 160 32) $wide $false (1/1.7)),
 (Case 'horizontal-right' (Rect 200 80 172 36) (Rect 480 85 160 32) $wide $false (1/1.7)),
 (Case 'horizontal-left' (Rect 480 80 172 36) (Rect 200 85 160 32) $wide $false (1/1.7)),
 (Case 'short-right' (Rect 200 80 172 36) (Rect 220 84 160 32) $wide $false (1/1.7)),
 (Case 'short-return' (Rect 220 84 160 32) (Rect 200 80 172 36) $wide $true (1/1.7)),
 (Case 'very-short-right' (Rect 200 80 172 36) (Rect 208 82 160 32) $wide $false (1/1.7)),
 (Case 'very-short-return' (Rect 208 82 160 32) (Rect 200 80 172 36) $wide $true (1/1.7)),
 (Case 'short-down' (Rect 200 80 172 36) (Rect 206 100 160 32) $wide $false (1/1.7)),
 (Case 'coincident-center' (Rect 200 80 172 36) (Rect 206 82 160 32) $wide $false (1/1.7)),
 (Case 'negative-origin-125dpi' (Rect -588 -390 215 45) (Rect -220 590 200 40) $wide $false (1.25/1.7)),
 (Case 'edge-left-150dpi' (Rect -580 -380 258 54) (Rect -590 620 240 48) $wide $false (1.5/1.7)),
 (Case 'return-200dpi' (Rect 980 720 320 64) (Rect -200 -200 344 72) $wide $true (2/1.7))
)
$us=@(0,.001,.01,.025,.05,.08,.10,.14,.17,.20,.23,.27,.30,.33,.38,.45,.55,.62,.69,.73,.74,.77,.792,.8,.82,.829,.83,.845,.875,.90,.925,.95,.975,.999,1)
$out=@()
foreach($c in $cases){
 $flight=[YupingSilk.CapsuleFlight]::new((NativeRect $c.from),(NativeRect $c.to),(NativeRect $c.screen),$c.back,$c.scale)
 $release=if($c.back){0}else{.14};$samples=@()
 $times=@($us|ForEach-Object {$release+$_*($flight.SettleAt-$release)})
 if($release -gt 0){$times=@(0,.07)+$times}; if($flight.Total -gt $flight.SettleAt){$times+=$flight.Total}
 foreach($t in $times){
  $v=$flight.Sample([double]$t);$points=$null
  if($null -ne $v.Outline){$points=@($v.Outline|ForEach-Object {@{x=$_.X;y=$_.Y}})}
  $samples+=@{ms=1000*$t;rect=(Rect $v.Bounds.X $v.Bounds.Y $v.Bounds.Width $v.Bounds.Height);radius=$v.Rounded;bottom=$v.Bottomness;outline=$points}
 }
 $c.total=$flight.Total*1000;$c.settle=$flight.SettleAt*1000;$c.release=$release*1000;$c.samples=$samples;$out+=$c
}
$receipt=@{nativeSha256=(Get-FileHash -LiteralPath $NativeSource -Algorithm SHA256).Hash;cases=$out}
[IO.File]::WriteAllText($OutJson,($receipt|ConvertTo-Json -Depth 12 -Compress),[Text.UTF8Encoding]::new($false))
Write-Host "Native exact source $($receipt.nativeSha256) / scenarios=$($cases.Count)"

