param([string]$Root = (Split-Path -Parent $PSScriptRoot))
$ErrorActionPreference="Stop"
Add-Type -AssemblyName PresentationCore,PresentationFramework,WindowsBase,System.Xaml
$refs=@([System.Windows.Media.CompositionTarget].Assembly.Location,[System.Windows.Threading.Dispatcher].Assembly.Location,[System.Windows.Window].Assembly.Location,[System.Xaml.XamlReader].Assembly.Location)
$tokens=$null;$errors=$null
$path=Join-Path $Root 'worker\indicator-server.ps1'
$cs=Join-Path $Root 'worker\assets\silk-motion.cs'
$ast=[Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)
if($errors.Count){throw "PS parse error"}
$render=$ast.Find({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$renderSrc'},$false)
$native=$ast.Find({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$nativeSrc'},$false)
$nSrc=Invoke-Expression $native.Right.Extent.Text
Add-Type -TypeDefinition $nSrc -ReferencedAssemblies @('System.Core')
$src=Invoke-Expression $render.Right.Extent.Text
Add-Type -TypeDefinition ($src + "`n" + [IO.File]::ReadAllText($cs)) -ReferencedAssemblies $refs
[YupingSilk.CapsuleRaster]::SetMasks(
          [IndSmoke]::Pixels(256,20,7309,4,2,4,.26,.30,.20,.12,1.9,.14,1.15,1,1.8,.16,255,255,255),
          [IndSmoke]::Pixels(256,20,4421,6,2.6,4,.34,.38,.30,.32,1.7,.22,1.22,1,1.9,.06,255,255,255),
          [IndSmoke]::Pixels(256,20,9157,5,2.4,4,.32,.36,.26,.28,1.7,.20,1.20,1,1.88,.06,255,255,255))

$checks=0
function Check([bool]$ok,[string]$message) {if(-not $ok){throw $message};$script:checks++}
# Fake native snapshots, invoking the exact pure visual identity/geometry predicate used by Director.
# An existing/visible HWND with unchanged size must still fail if reused by a different process.
$h=12345; $owner='777:12345'; $pidOfWindow=[uint32]777; $thread=[uint32]432
$expected=[Windows.Rect]::new(-2560,48,1600,1032);$anchor=[Windows.Rect]::new(-1870,1000,240,48)
$decorated=[Windows.Rect]::new(-2572,36,1624,1056) # high-DPI invisible frame, GetWindowRect
$empty=[Windows.Rect]::Empty
$actual=[YupingSilk.VisualTarget]::FrameBounds($true,$expected,$true,$decorated)
Check ($actual -eq $expected) 'DWM extended physical frame must win at mixed DPI/negative origin'
Check ([YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$true,$false,$false,$anchor,$expected,$actual)) 'exact native owner and physical frame rejected'
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,[uint32]778,$thread,$true,$true,$false,$false,$anchor,$expected,$actual)) 'reused HWND by another PID accepted'
Check (-not [YupingSilk.VisualTarget]::Matches('777:12346',$h,$pidOfWindow,$thread,$true,$true,$false,$false,$anchor,$expected,$actual)) 'different HWND owner accepted'
Check (-not [YupingSilk.VisualTarget]::Matches('777:12345:1',$h,$pidOfWindow,$thread,$true,$true,$false,$false,$anchor,$expected,$actual)) 'malformed owner accepted'
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,[uint32]0,$true,$true,$false,$false,$anchor,$expected,$actual)) 'unknown live thread accepted'
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$false,$true,$false,$false,$anchor,$expected,$actual)) 'destroyed HWND accepted'
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$false,$false,$false,$anchor,$expected,$actual)) 'hidden HWND accepted'
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$true,$true,$false,$anchor,$expected,$actual)) 'minimized HWND accepted'
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$true,$false,$true,$anchor,$expected,$actual)) 'cloaked HWND accepted'
$fallback=[YupingSilk.VisualTarget]::FrameBounds($false,$empty,$true,$decorated)
Check ($fallback -eq $decorated) 'DWM failure must use native physical GetWindowRect fallback'
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$true,$false,$false,$anchor,$expected,$fallback)) 'mixed-DPI geometry definitions incorrectly treated as same'
Check ([YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$true,$false,$false,$anchor,$decorated,$fallback)) 'matching fallback frame rejected'
$changed=[Windows.Rect]::new(-2559,48,1600,1032)
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$true,$false,$false,$anchor,$expected,$changed)) 'one-pixel physical movement silently accepted'
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$true,$false,$false,$anchor,$empty,$actual)) 'missing native bounds accepted'
$outside=[Windows.Rect]::new(-2700,1000,100,48)
Check (-not [YupingSilk.VisualTarget]::Matches($owner,$h,$pidOfWindow,$thread,$true,$true,$false,$false,$outside,$expected,$actual)) 'anchor on another window accepted'
Check ([YupingSilk.TopView]::HeldWhaleScale -eq 4.5) 'only detached whale scale 4.5'
Check ([YupingSilk.TopView]::ScaleForDetach(0) -eq 1 -and [YupingSilk.TopView]::ScaleForDetach(1) -eq 4.5) 'shared scale endpoints restore exact original slot'
Check ([YupingSilk.TopView]::ScaleForDetach(-1) -eq 1 -and [YupingSilk.TopView]::ScaleForDetach(2) -eq 4.5) 'fully detached scale safely clamps'
foreach($hz in @(24,30,60)) {
  $n=[int][Math]::Ceiling(.52*$hz);$previous=1
  for($i=0;$i -le $n;$i++){
    $u=[Math]::Min(1,$i/($hz*.52));$scl=[YupingSilk.TopView]::ScaleForDetach([YupingSilk.MathS]::E($u));
    Check ($scl -ge $previous -and $scl -le 4.5) 'whale grow monotonic and bounded';$previous=$scl
  }
  $n=[int][Math]::Ceiling(.52*$hz);$previous=4.5
  for($i=0;$i -le $n;$i++){
    $u=[Math]::Min(1,$i/($hz*.52));$scl=[YupingSilk.TopView]::ScaleForDetach(1-[YupingSilk.MathS]::E($u));
    Check ($scl -le $previous -and $scl -ge 1) 'whale return monotonic and bounded';$previous=$scl
  }
}
# Exact moving material: continuous convex boundary, same theme and size at both joins.
$checksForGeometry=0
$renderTime=[Collections.Generic.List[double]]::new()
foreach($dpi in @(1,1.25,1.5,2)) {
 foreach($reverse in @($false,$true)) {
  foreach($offset in @(0,-2200)) {
   $k=$dpi/1.7;$a=[Windows.Rect]::new($offset+814*$k,24,172*$dpi,36*$dpi)
   $z=[Windows.Rect]::new($offset+1120*$k,820*$k,160*$dpi,32*$dpi)
   $monitor=[Windows.Rect]::new($offset,0,1920*$dpi,1080*$dpi)
   $from=if($reverse){$z}else{$a};$to=if($reverse){$a}else{$z}
   $r=[YupingSilk.CapsuleFlight]::new($from,$to,$monitor,$reverse,$k)
   Check ($r.Sample(0).Bounds -eq $from) 'source pixels changed'
   Check ($r.Sample($r.Total).Bounds -eq $to) 'target pixels changed'
   Check ($r.Sample($r.SettleAt).Bounds -eq $to) 'lock must be exact'
   Check ($r.Sample($r.Total).Rounded -eq $to.Height/2) 'target radius changed'
   Check ($r.Total -eq $(if($reverse){1.45}else{1.35})) 'duration changed'
   if(!$reverse){Check ($r.Sample(.14).Bounds -eq $from) 'source moved before top join'}
   $last=$null
   foreach($i in 0..84){
    $q=$i/84;$f=$r.Sample($r.Total*$q);$b=$f.Bounds
    Check ($b.Width -gt 0 -and $b.Height -gt 0 -and -not [double]::IsNaN($b.X)) 'zero/nonfinite contour'
    if($null -ne $f.Outline){
     $largestNegative=0.0
     for($j=0;$j -lt $f.Outline.Length;$j++){
      $p0=$f.Outline[$j];$p1=$f.Outline[($j+1)%$f.Outline.Length];$p2=$f.Outline[($j+2)%$f.Outline.Length]
      $cross=($p1.X-$p0.X)*($p2.Y-$p1.Y)-($p1.Y-$p0.Y)*($p2.X-$p1.X)
      $largestNegative=[Math]::Min($largestNegative,$cross)
     }
     Check ($largestNegative -gt -1e-6) 'nonconvex or folded shape'
    }
    if($last -ne $null){
     $delta=[Math]::Max([Math]::Abs($b.X-$last.X),[Math]::Abs($b.Y-$last.Y))
     Check ($delta -le 95*$dpi) 'discontinuous boundary motion'
    }
    $last=$b; $checksForGeometry++
   }
   foreach($inverse in @($false,$true)){
    foreach($q in @(0.,.19,.44,.72,.93,1.0)){
     $f=$r.Sample($q*$r.Total)
     $sw=[Diagnostics.Stopwatch]::StartNew()
     $frame=[YupingSilk.CapsuleRaster]::Render($f,$k,$inverse,$(if($reverse){$q}else{0}),[YupingSilk.CapsuleRaster]::DefaultColors($inverse),$true)
     $sw.Stop();$renderTime.Add($sw.Elapsed.TotalMilliseconds)
     Check ($null -ne $frame) 'empty native shape raster'
     $w=$frame.Image.PixelWidth;$h=$frame.Image.PixelHeight;$px=New-Object byte[] ($w*$h*4)
     $frame.Image.CopyPixels($px,$w*4,0)
     $center=([int]($h/2)*$w+[int]($w/2))*4
     Check ($px[$center+3] -ge 230) 'interior shell became translucent'
     Check ($(if($inverse){$px[$center+2] -gt 150}else{$px[$center+2] -lt 75})) 'new material differs from original deep-black/paper'
     Check ($px[3] -eq 0) 'unexpected outside glow'
     Check ($px[$center+2] -le $px[$center+3] -and $px[$center+1] -le $px[$center+3] -and $px[$center] -le $px[$center+3]) 'invalid premultiplied alpha'
    }
   }
  }
 }
}
# Same material palette with the original cloud mask enabled/disabled; top shell and
# neutral retired bottom must not have simulated water transparency.
foreach($inverse in @($false,$true)){
 $a=[Windows.Rect]::new(0,0,172,36);$z=[Windows.Rect]::new(0,200,160,32)
 $r=[YupingSilk.CapsuleFlight]::new($a,$z,[Windows.Rect]::new(-50,0,900,680),$false,1/1.7)
 $f=$r.Sample(0);$c=[YupingSilk.CapsuleRaster]::DefaultColors($inverse)
 $mist=[YupingSilk.CapsuleRaster]::Material($f,$inverse,0,$c,$true)
 $plain=[YupingSilk.CapsuleRaster]::Material($f,$inverse,0,$c,$false)
 $m=New-Object byte[] (160*32*4);$n=New-Object byte[] (160*32*4);$mist.CopyPixels($m,640,0);$plain.CopyPixels($n,640,0)
 $changed=0;for($i=0;$i -lt $m.Length;$i+=4){
  Check ($m[$i+3] -eq $n[$i+3]) 'cloud redefines shell opacity'
  if($m[$i+2] -ne $n[$i+2]){$changed++}
 }
 Check ($changed -gt 50) 'original three-layer chamber missing'
}
$ordered=$renderTime.ToArray();[Array]::Sort($ordered)
Write-Output ("CAPSULE native offscreen: {0} trajectory samples, {1} WPF raster samples; draw P50={2:F3}ms P95={3:F3}ms (not input/screen timing)" -f $checksForGeometry,$ordered.Length,$ordered[[int][Math]::Floor(.5*($ordered.Length-1))],$ordered[[int][Math]::Floor(.95*($ordered.Length-1))])


# Flight joint detail: test physical world-angle correspondence, directionally consistent
# approach, exact contact pin and overlap-safe path. These routes are synthetic geometry only.
$cases=0;$mirroredWorst=0.;$minHeightRatio=1.;$largestStepDip=0.;$worstColorDelta=0
foreach($dpi in @(1,1.25,1.5,2)){
 $scale=$dpi/1.7
 foreach($back in @($false,$true)){
  foreach($offset in @(@(800,974),@(320,974),@(180,974),@(800,25),@(320,25),@(180,25),@(2,0),@(0,2),@(0,25),@(0,0))){
   $dx=[double]$offset[0]*$dpi;$dy=[double]$offset[1]*$dpi
   $a=[Windows.Rect]::new(-86*$dpi,-18*$dpi,172*$dpi,36*$dpi)
   $b=[Windows.Rect]::new($dx-80*$dpi,$dy-16*$dpi,160*$dpi,32*$dpi)
   $m=[Windows.Rect]::new(-$dx-80*$dpi,$dy-16*$dpi,160*$dpi,32*$dpi)
   $screen=[Windows.Rect]::new(-3500*$dpi,-1500*$dpi,7000*$dpi,5600*$dpi)
   if($back){$r=[YupingSilk.CapsuleFlight]::new($b,$a,$screen,$true,$scale);$mirror=[YupingSilk.CapsuleFlight]::new($m,$a,$screen,$true,$scale);$from=$b;$to=$a}
   else{$r=[YupingSilk.CapsuleFlight]::new($a,$b,$screen,$false,$scale);$mirror=[YupingSilk.CapsuleFlight]::new($a,$m,$screen,$false,$scale);$from=$a;$to=$b}
   Check ($r.Sample(0).Bounds -eq $from -and $r.Sample($r.SettleAt).Bounds -eq $to) 'flight changed physical anchor at join'
   $fromX=$from.X+$from.Width/2;$toX=$to.X+$to.Width/2
   $fromY=$from.Y+$from.Height/2;$toY=$to.Y+$to.Height/2
   $lastCx=$fromX;$lastCy=$fromY;$caseMin=1.0
   foreach($j in 0..120){
    $t=$r.Total*$j/120;$p=$r.Sample($t);$q=$mirror.Sample($t);$pb=$p.Bounds;$qb=$q.Bounds
    $cx=$pb.X+$pb.Width/2;$cy=$pb.Y+$pb.Height/2
    $mirrorSizeError=[Math]::Max([Math]::Abs($pb.Width-$qb.Width),[Math]::Abs($pb.Height-$qb.Height))
    # An aligned route uses the same side in both directions. Identical anchors
    # cannot serve as a distinct mirrored pair for this assertion.
    if($dx -gt 0){
     $mirrorError=[Math]::Max($mirrorSizeError,[Math]::Max([Math]::Abs($cx+$qb.X+$qb.Width/2),[Math]::Abs($cy-$qb.Y-$qb.Height/2)))
     $mirroredWorst=[Math]::Max($mirroredWorst,$mirrorError/$dpi)
     Check ($mirrorError -lt .35*$dpi) 'left/right world-angle misalignment or jump'
    }
    $ratio=$pb.Height/[Math]::Min($from.Height,$to.Height);$caseMin=[Math]::Min($caseMin,$ratio)
    Check ($ratio -ge .68 -and $pb.Width -ge .60*[Math]::Min($from.Height,$to.Height)) 'rotating drop collapsed into a vanishing strip'
    $step=[Math]::Sqrt([Math]::Pow(($cx-$lastCx),2)+[Math]::Pow(($cy-$lastCy),2))/$dpi
    $largestStepDip=[Math]::Max($largestStepDip,$step);$lastCx=$cx;$lastCy=$cy
    Check ($step -lt 55) 'adjacent frame travel/shape centroid jumped'
    if($offset[0] -ge 180 -and $offset[1] -le 25){
     Check ($cx -ge [Math]::Min($fromX,$toX)-2*$dpi -and $cx -le [Math]::Max($fromX,$toX)+2*$dpi) 'horizontal contact dragged centre past target'
    }
    if($offset[0] -le 2 -and $offset[1] -le 25){
     Check ($cx -ge [Math]::Min($fromX,$toX)-2.5*$dpi -and $cx -le [Math]::Max($fromX,$toX)+2.5*$dpi) ("overlap center drift dpi=$dpi back=$back dx=$dx dy=$dy t=$t cx=$cx endpoints=$fromX..$toX")
    }
    if($offset[1] -ge 900 -and $t -ge $(if($back){.8*$r.SettleAt}else{.14+.8*($r.SettleAt-.14)})){
     Check ($(if($toY -gt $fromY){[Math]::Abs($pb.Bottom-$to.Bottom) -lt .001}else{[Math]::Abs($pb.Top-$to.Top) -lt .001})) 'vertical contact did not keep target lip locked'
    }
   }
   $minHeightRatio=[Math]::Min($minHeightRatio,$caseMin);$cases++
  }
 }
}
# Endpoint material remains the exact original texture family. Check both themes,
# source and destination adjacent frames; no water-alpha flash introduced by transfer.
foreach($inverse in @($false,$true)){
 $a=[Windows.Rect]::new(10,24,172,36);$b=[Windows.Rect]::new(20,900,160,32)
 $r=[YupingSilk.CapsuleFlight]::new($a,$b,[Windows.Rect]::new(-1000,-200,2600,1400),$false,1/1.7)
 $colors=[YupingSilk.CapsuleRaster]::DefaultColors($inverse)
 foreach($t in @(.14,.20,1.15,1.30,1.35)){
  $f0=$r.Sample([Math]::Max(0,$t-1/60));$f1=$r.Sample($t)
  $b0=[YupingSilk.CapsuleRaster]::Material($f0,$inverse,0,$colors,$true);$b1=[YupingSilk.CapsuleRaster]::Material($f1,$inverse,0,$colors,$true)
  $v0=New-Object byte[] (160*32*4);$v1=New-Object byte[] (160*32*4)
  $b0.CopyPixels($v0,640,0);$b1.CopyPixels($v1,640,0)
  # The existing drifting cloud texture may advance a few local pixels at a steep
  # cloud edge; measure the aggregate texture and alpha instead of mistaking
  # that intended motion for a full-shell material flash.
  $sum=0;$count=0;$localMax=0;$alphaMax=0
  for($k=0;$k -lt $v0.Length;$k+=88){for($z=0;$z -lt 4;$z++){
   $err=[Math]::Abs([int]$v0[$k+$z]-[int]$v1[$k+$z]);$worstColorDelta=[Math]::Max($worstColorDelta,$err)
   $sum+=$err;$count++;$localMax=[Math]::Max($localMax,$err)
   if($z -eq 3){$alphaMax=[Math]::Max($alphaMax,$err)}
  }}
  Check ($sum/$count -le 2.5 -and $localMax -le 24 -and $alphaMax -le 1) ("adjacent shader material jump inverse=$inverse t=$t mean=$($sum/$count) max=$localMax alpha=$alphaMax")
 }
}
# At the same outgoing source perimeter, leave old material only after the new
# layer substantially covers it; this is a opacity-composition check, not screen capture.
$alphaMinimum=1.0
foreach($j in 0..120){$t=.14*$j/120;$old=1-[YupingSilk.MathS]::E(($t-.09)/(.14-.09));$new=[YupingSilk.MathS]::E($t/.14);$a=.97*$new+.97*$old*(1-.97*$new);$alphaMinimum=[Math]::Min($alphaMinimum,$a)}
Check ($alphaMinimum -ge .94) 'source handoff produced a translucent hole'
Write-Output ("DETAIL {0} route cases, {1} samples, mirror max {2:F3}DIP, min normalized height {3:F3}, centroid step max {4:F3}DIP/120 samples, shader RGBA max adjacent difference {5}, overlap alpha min {6:F3}" -f $cases,($cases*121),$mirroredWorst,$minHeightRatio,$largestStepDip,$worstColorDelta,$alphaMinimum)

# Short completion only follows separately validated native normal proof; test the same
# prerequisite used by Director before its fresh HWND/frame check. No live window is needed.
$sh=[Windows.Rect]::new(22,50,160,32);$bounds=[Windows.Rect]::new(0,0,900,720)
function Short([bool]$out=$true,[bool]$frame=$true,[bool]$land=$false,[bool]$done=$false,[bool]$reduce=$false,[double]$cursor=.5,[long]$epoch=11,[long]$old=11,[string]$owner='55:12345',[string]$next='55:12345',[long]$h=12345,[long]$hw=12345,[Windows.Rect]$target=$sh,[Windows.Rect]$b=$bounds) {
 return [YupingSilk.VisualTarget]::ShortMatches($out,$frame,$land,$done,$reduce,$cursor,$epoch,$old,$owner,$next,$h,$hw,$sh,$target,$bounds,$b)
}
Check (Short) 'same outbound short visual identity rejected'
Check (-not (Short -out $false)) 'non-outbound retained'
Check (-not (Short -frame $false)) 'unpainted source retained'
Check (-not (Short -land $true)) 'native-landed shell retained as short'
Check (-not (Short -done $true)) 'final submitted frame retained as short'
Check (-not (Short -reduce $true)) 'reduced animation retained'
Check (-not (Short -cursor .1)) 'unreleased source retained as short'
Check (-not (Short -cursor 1.35)) 'expired flight retained'
Check (-not (Short -old 10)) 'stale epoch accepted'
Check (-not (Short -next '55:12346')) 'other owner accepted'
Check (-not (Short -hw 12346)) 'other hwnd accepted'
Check (-not (Short -target ([Windows.Rect]::new(23,50,160,32)))) 'changed anchor accepted'
Check (-not (Short -b ([Windows.Rect]::new(1,0,900,720)))) 'changed actual bounds accepted'
$q=[YupingSilk.CapsuleFlight]::new($sh,[Windows.Rect]::new(200,600,160,32),$bounds,$false,1/1.7).Sample(.55)
$r0=$q.Contract(0);Check ($r0.Bounds -eq $q.Bounds) 'short departure changed center/width'
$last=$q.Bounds.Width
foreach($i in 0..12){$shape=$q.Contract($i/12);$box=$shape.Bounds
 Check ([Math]::Abs(($box.X+$box.Width/2)-($q.Bounds.X+$q.Bounds.Width/2)) -lt 1e-7 -and [Math]::Abs(($box.Y+$box.Height/2)-($q.Bounds.Y+$q.Bounds.Height/2)) -lt 1e-7) 'short effect moved toward fake bottom'
 Check ($box.Width -le $last+1e-7 -and $box.Width -gt 0) 'short retract not smooth and bounded'
 $last=$box.Width
}

# Native poses. Keep the first part of the slide at 1x and overlap the tails of
# slide and scale, while keeping the enlarged mark clear of the source shell.
$timingSamples=0
$source=[Windows.Rect]::new(44,24,172,36)
$destination=[Windows.Rect]::new(50,700,160,32)
$monitor=[Windows.Rect]::new(0,0,260,900)
$route=[YupingSilk.CapsuleFlight]::new($source,$destination,$monitor,$false,1/1.7)
$reverse=[YupingSilk.CapsuleFlight]::new($destination,$source,$monitor,$true,1/1.7)
$growStart=[YupingSilk.TopMotionPose]::GrowStart
$widthAtGrowth=$route.Sample($growStart).Bounds.Width
Check ($widthAtGrowth -lt $source.Width) 'source material has not started gathering when growth starts'
$outJoin=[YupingSilk.TopMotionPose]::Outbound([YupingSilk.TopMotionPose]::SlideEnd)
$returnJoin=[YupingSilk.TopMotionPose]::Returning([YupingSilk.TopMotionPose]::ReturnShrinkEnd,$reverse.SettleAt)
Check ($outJoin.Size -ge 1.14 -and $outJoin.Size -le 1.25) 'scale must carry motion through the end of the outward slide'
Check ($returnJoin.Center -lt .94 -and $returnJoin.Center -gt .85) 'slot travel must carry motion through the end of shrink'
foreach($hz in @(24,30,60,120)){
 $lastC=0;$lastS=1
 foreach($i in 0..([int][Math]::Ceiling(1.35*$hz))){
  $t=[Math]::Min(1.35,$i/[double]$hz);$f=[YupingSilk.TopMotionPose]::Outbound($t)
  Check ($f.Center+1e-9 -ge $lastC -and $f.Size+1e-9 -ge $lastS) 'forward mark moved backward'
  Check ($f.Size -le 1.000000001 -or ($f.Center -ge .73 -and $f.Material -le 1e-9 -and $f.Text -le 1e-9)) 'mark grew too early or over visible source text'
  if($t -le $growStart){Check ($f.Size -eq 1) 'mark enlarged before the overlap window'}
  if($t -le [YupingSilk.CapsuleFlight]::ReleaseSeconds){Check ($f.Center -eq 0 -and $f.Size -eq 1 -and $route.Sample($t).Bounds -eq $source) 'whale moved out of the still stationary capsule'}
  $lastC=$f.Center;$lastS=$f.Size;$timingSamples++
 }
 Check ([Math]::Abs($lastS-4.5) -lt 1e-9 -and $lastC -eq 1) 'held endpoint differs'
 $lastC=1;$lastV=1;$lastS=4.5
 foreach($i in 0..([int][Math]::Ceiling(1.45*$hz))){
  $t=[Math]::Min(1.45,$i/[double]$hz);$f=[YupingSilk.TopMotionPose]::Returning($t,$reverse.SettleAt)
  Check ($f.Center -le $lastC+1e-9 -and $f.Vertical -le $lastV+1e-9 -and $f.Size -le $lastS+1e-9) 'return pose reversed unexpectedly'
  if($f.Center -lt .97){Check ($f.Size -le 1.18) 'return moved an enlarged mark too close to the slot'}
  if($t -le 1.27){Check ($f.Material -le 1e-9) 'top shell appeared before exact returning geometry'}
  if($f.Text -gt .1){Check ($f.Center -lt .20 -and $f.Size -le 1.000000001) 'return text arrived while whale obstructed slot'}
  $lastC=$f.Center;$lastV=$f.Vertical;$lastS=$f.Size;$timingSamples++
 }
 Check ([Math]::Abs($lastS-1) -lt 1e-9 -and [Math]::Abs($lastC) -lt 1e-9 -and [Math]::Abs($lastV) -lt 1e-9) 'return did not fully restore original mark'
}
Check ([YupingSilk.TopMotionPose]::SignatureStart -eq [YupingSilk.TopMotionPose]::GrowEnd) 'signature starts before detached growth settles'

# The exact anchored flight surface hands its opacity to the reformed shell in
# the same frames. Keep near-opaque coverage throughout the overlapping material.
$lastCover=1.;$lastMaterial=0.;$minimumCoverage=1.;$maximumCoverage=0.
foreach($i in 0..120){
 $t=$reverse.SettleAt+[YupingSilk.CapsuleFlight]::JoinSeconds*$i/120
 $pose=[YupingSilk.TopMotionPose]::Returning($t,$reverse.SettleAt)
 $cover=[YupingSilk.TopMotionPose]::ReturnSurfaceOpacity($t,$reverse.SettleAt)
 $coverage=.96*($cover+$pose.Material*(1-.96*$cover))
 Check ($cover -le $lastCover+1e-9 -and $pose.Material -ge $lastMaterial-1e-9) 'docking opacity reversed'
 Check ([Math]::Abs($coverage-.96) -lt 1e-9) 'overlapping material became transparent or flashed'
 $lastCover=$cover;$lastMaterial=$pose.Material
 $minimumCoverage=[Math]::Min($minimumCoverage,$coverage);$maximumCoverage=[Math]::Max($maximumCoverage,$coverage)
}
Check ($lastCover -lt 1e-9 -and $lastMaterial -gt 1-1e-9) 'flight surface remained visible after docking'
Check ([YupingSilk.TopMotionPose]::ReturnSurfaceOpacity($reverse.SettleAt-.001,$reverse.SettleAt) -eq 1) 'flight faded before reaching the exact top anchor'
$approach=[YupingSilk.TopMotionPose]::Returning(1.06,$reverse.SettleAt)
Check ($approach.Vertical -lt .30 -and $approach.Center -gt .75) 'the returning mark dragged under the incoming shell instead of lifting into it'
$interrupted=[YupingSilk.TopMotionPose]::Recovery(0,.22,$approach.Center,$approach.Size,$approach.Text,$approach.Material,$approach.Logo,$approach.Vertical)
Check ($interrupted.Vertical -eq $approach.Vertical -and $interrupted.Center -eq $approach.Center) 'interruption reset the returning mark to the outbound diagonal'
Write-Output ("DOCK 121 exact-anchor samples, matched-shell opacity {0:F3}..{1:F3}" -f $minimumCoverage,$maximumCoverage)

# Replay only the late independent global status notification against an already
# completed native return. No window is needed to exercise this state transition.
$testShell=[Windows.Controls.Border]::new();$testShell.Width=$source.Width;$testShell.Height=$source.Height
$director=[YupingSilk.Director]::new([Windows.Controls.Canvas]::new(),$testShell,
 [Windows.Controls.Canvas]::new(),[Windows.Controls.TextBlock]::new(),[Windows.Controls.TextBlock]::new(),
 $null,$source,[Windows.Rect[]]@($monitor),1,$false)
try {
 $state=[YupingSilk.Director].GetField('phase',([Reflection.BindingFlags]'Instance,NonPublic'))
 $state.SetValue($director,'returned')
 $director.SetGlobal($true,$false)
 Check ($director.Phase -eq 'returned' -and -not $director.IsInReturn -and $director.RemainingMs -eq 0) 'late stopped phase replayed a completed visual return'
}finally{$director.Dispose()}

# Same recovery path used by short-completed and ordinary cancel; interruption
# while sliding, growing or held never puts an oversize whale in the old slot.
foreach($cut in @(.08,.14,.25,.36,.50,.68,.88,1.20)){
 $initial=[YupingSilk.TopMotionPose]::Outbound($cut)
 foreach($duration in @(.2,.22,.65)){
  foreach($i in 0..32){
   $p=[YupingSilk.TopMotionPose]::Recovery($duration*$i/32,$duration,$initial.Center,$initial.Size,$initial.Text,$initial.Material,$initial.Logo,$initial.Vertical)
   if($p.Size -gt 1.45){Check (($initial.Center-$p.Center) -le .04) 'interruption moved the enlarged mark too far toward its slot'}
   if($p.Size -gt 1.000001){Check ($p.Material -le $initial.Material+1e-10) 'oversize mark received restored shell'}
   if($i -eq 32){Check ([Math]::Abs($p.Size-1) -lt 1e-9 -and [Math]::Abs($p.Center) -lt 1e-9 -and [Math]::Abs($p.Material-1) -lt 1e-9 -and [Math]::Abs($p.Text-1) -lt 1e-9) 'recovery exceeded original bounded duration'}
   $timingSamples++
  }
 }
}
Write-Output ("TIMING {0} native poses; outward join {1:F3}x, return join {2:F3} center; source width at growth {3:F2}/172 DIP" -f $timingSamples,$outJoin.Size,$returnJoin.Center,$widthAtGrowth)

# Compare visible onset on the nominal frame grid, including aligned and already
# separating anchors. Measure source edge movement and the whale's slide in DIP.
foreach($dx in @(-460,-85,0,85,460)) {
 $target=[Windows.Rect]::new(($source.X+6+$dx),$destination.Y,160,32)
 $flight=[YupingSilk.CapsuleFlight]::new($source,$target,[Windows.Rect]::new(-900,0,2000,900),$false,1/1.7)
 $firstMark=$null;$firstShell=$null
 foreach($i in 0..16){
  $t=$i/60.0
  $f=[YupingSilk.TopMotionPose]::Outbound($t);$b=$flight.Sample($t).Bounds
  $edge=[Math]::Max([Math]::Abs($b.Left-$source.Left),[Math]::Abs($b.Right-$source.Right))
  $edge=[Math]::Max($edge,[Math]::Max([Math]::Abs($b.Top-$source.Top),[Math]::Abs($b.Bottom-$source.Bottom)))
  if($null -eq $firstMark -and 63*$f.Center -ge 1){$firstMark=$i}
  if($null -eq $firstShell -and $edge -ge 1){$firstShell=$i}
 }
 Check ($null -ne $firstMark -and $null -ne $firstShell -and [Math]::Abs($firstMark-$firstShell) -le 1) "visible release drift dx=$dx mark=$firstMark shell=$firstShell"
}

# The narrowing drop is already opening at contact. A stationary center plus an
# almost stationary width at this splice was the visible intermediate pause.
foreach($f in @($route,$reverse)) {
 $release=if($f.Back){0}else{[YupingSilk.CapsuleFlight]::ReleaseSeconds}
 $contact=$release+.80*($f.SettleAt-$release)
 $w0=$f.Sample($contact-1/60).Bounds.Width
 $w1=$f.Sample($contact).Bounds.Width
 $w2=$f.Sample($contact+1/60).Bounds.Width
 Check ($w1-$w0 -gt 1 -and $w2-$w1 -gt 1) 'shoulders stopped at contact before expanding'
}

foreach($hz in @(60,75,90,120,144,165,240)) {
 $pacer=[YupingSilk.FlightFramePacer]::new();$last=0.;$maxGap=0.;$count=0
 for($i=0;$i -lt 2*$hz;$i++){
  $stamp=1000.*$i/$hz+.35*[Math]::Sin($i*.92)
  if($pacer.Accept($stamp)){$count++;$maxGap=[Math]::Max($maxGap,$stamp-$last);$last=$stamp}
  Check (-not $pacer.Accept($stamp)) 'duplicate rendering timestamp accepted'
 }
 Check ($count -ge 119 -and $count -le 121 -and $maxGap -lt 28) "irregular visual cadence at $hz Hz, accepted=$count maxGap=$maxGap"
 Check ($pacer.Accept(9000) -and -not $pacer.Accept(9001)) 'render gap created a catch-up burst'
 Check ($pacer.Accept(0) -and -not $pacer.Accept(0)) 'new rendering clock did not reset'
}

$script:poseFrames=0
# Actual TopView on synthetic WPF canvases; no window, live desktop samples or native calls.
# The held paper theme must remain legible on the light mock used in independent visual QA,
# and its ink must transition continuously back to the original source gradient.
function Contrast([Windows.Media.Color]$fg,[Windows.Media.Color]$bg) {
  function Lin([double]$v) {if($v -le .04045){return $v/12.92};return [Math]::Pow(($v+.055)/1.055,2.4)}
  $a=$fg.A/255.0
  $r=($fg.R*$a+$bg.R*(1-$a))/255;$g=($fg.G*$a+$bg.G*(1-$a))/255;$b=($fg.B*$a+$bg.B*(1-$a))/255
  $l1=.2126*(Lin $r)+.7152*(Lin $g)+.0722*(Lin $b)
  $l2=.2126*(Lin ($bg.R/255.0))+.7152*(Lin ($bg.G/255.0))+.0722*(Lin ($bg.B/255.0))
  return ([Math]::Max($l1,$l2)+.05)/([Math]::Min($l1,$l2)+.05)
}
foreach($inverse in @($false,$true)) {
  $bg=if($inverse){[Windows.Media.Color]::FromRgb(236,239,243)}else{[Windows.Media.Color]::FromRgb(11,13,16)}
  $canvas=[Windows.Controls.Canvas]::new();$canvas.Width=240;$canvas.Height=150
  $canvas.Background=[Windows.Media.SolidColorBrush]::new($bg)
  $shell=[Windows.Controls.Border]::new();$shell.Width=172;$shell.Height=36
  $shell.Background=[Windows.Media.SolidColorBrush]::new($bg);$shell.CornerRadius=[Windows.CornerRadius]::new(18)
  [Windows.Controls.Canvas]::SetLeft($shell,34);[Windows.Controls.Canvas]::SetTop($shell,12);[void]$canvas.Children.Add($shell)
  $pillRoot=[Windows.Controls.Grid]::new();$shell.Child=$pillRoot
  $mistHost=[Windows.Controls.Grid]::new();$mistHost.ClipToBounds=$true
  $mistClip=[Windows.Media.RectangleGeometry]::new([Windows.Rect]::new(0,0,170,34),17,17);$mistClip.Freeze()
  $mistHost.Clip=$mistClip;[void]$pillRoot.Children.Add($mistHost)
  $grid=[Windows.Controls.Canvas]::new();[void]$pillRoot.Children.Add($grid)
  $whale=[Windows.Shapes.Path]::new();$whale.Width=18;$whale.Height=18;$whale.Stretch=[Windows.Media.Stretch]::Uniform
  $whale.Data=[Windows.Media.Geometry]::Parse([IO.File]::ReadAllText((Join-Path $Root 'worker/assets/dsh-whale.path')))
  $whale.RenderTransformOrigin=[Windows.Point]::new(.5,.5)
  $original=[Windows.Media.LinearGradientBrush]::new()
  $rgb=if($inverse){@(26,29,34,44,49,57,74,82,93,116,125,137,158,166,176)}else{@(252,253,255,226,232,240,190,201,214,146,158,173,104,116,130)}
  $sourceColors=@();for($i=0;$i -lt 5;$i++) {
    $color=[Windows.Media.Color]::FromRgb($rgb[$i*3],$rgb[$i*3+1],$rgb[$i*3+2])
    $sourceColors+=$color;[void]$original.GradientStops.Add([Windows.Media.GradientStop]::new($color,$i/4.0))
  }
  $whale.Fill=$original;[Windows.Controls.Canvas]::SetLeft($whale,14);[Windows.Controls.Canvas]::SetTop($whale,9);[void]$grid.Children.Add($whale)
  $heading=[Windows.Controls.TextBlock]::new();$word=[Windows.Controls.TextBlock]::new()
  $view=[YupingSilk.TopView]::new($canvas,$shell,$whale,$heading,$word,$mistHost,$inverse)
  try {
    $canvas.Measure([Windows.Size]::new(240,150));$canvas.Arrange([Windows.Rect]::new(0,0,240,150));$canvas.UpdateLayout()

    # Verify actual WPF visual transforms and rendered ink, not only pure timing
    # formulas. All frames render to isolated local bitmaps at four scale factors.
    $view.Pose(0,1,1,1,0);$canvas.UpdateLayout()
    $local=[Windows.Rect]::new(0,0,$whale.ActualWidth,$whale.ActualHeight)
    $before=$whale.TransformToAncestor($canvas).TransformBounds($local)
    $poseStates=@()
    foreach($t in @(0.,.14,.24,.36,.48,.62,.76,.88,1.35)){$poseStates+=,[YupingSilk.TopMotionPose]::Outbound($t)}
    foreach($t in @(0.,.52,.78,1.04,1.24,1.31,1.43,1.45)){$poseStates+=,[YupingSilk.TopMotionPose]::Returning($t,$reverse.SettleAt)}
    foreach($cut in @(.20,.55,.80)){
     $p=[YupingSilk.TopMotionPose]::Outbound($cut);foreach($part in @(.25,.5,.75,1.0)){
      $poseStates+=,[YupingSilk.TopMotionPose]::Recovery(.2*$part,.2,$p.Center,$p.Size,$p.Text,$p.Material,$p.Logo,$p.Vertical)
     }
    }
    foreach($p in $poseStates){
     $p.Apply($view);$canvas.UpdateLayout()
     $rect=$whale.TransformToAncestor($canvas).TransformBounds($local)
     $centerDx=$rect.X+$rect.Width/2-($before.X+$before.Width/2)
     $centerDy=$rect.Y+$rect.Height/2-($before.Y+$before.Height/2)
     Check ([Math]::Abs($centerDx-(172/2-23)*$p.Center) -lt .01 -and [Math]::Abs($centerDy-26*$p.Vertical) -lt .01) 'real WPF mark centre differs from timing'
     Check ([Math]::Abs($rect.Width-$before.Width*$p.Size) -lt .01 -and [Math]::Abs($rect.Height-$before.Height*$p.Size) -lt .01) 'real WPF scale differs from timing'
     Check ($shell.ActualWidth -eq 172 -and $shell.ActualHeight -eq 36) 'timing changed complete shell size'
     foreach($dpi in @(1.,1.25,1.5,2.)){
      $w=[int](240*$dpi);$h=[int](150*$dpi)
      $bmp=[Windows.Media.Imaging.RenderTargetBitmap]::new($w,$h,96*$dpi,96*$dpi,[Windows.Media.PixelFormats]::Pbgra32)
      $bmp.Render($canvas)
      $x=[int][Math]::Floor($rect.X*$dpi);$y=[int][Math]::Floor($rect.Y*$dpi)
      $rw=[Math]::Min($w-$x,[int][Math]::Ceiling($rect.Right*$dpi)-$x)
      $rh=[Math]::Min($h-$y,[int][Math]::Ceiling($rect.Bottom*$dpi)-$y)
      Check ($x -ge 0 -and $y -ge 0 -and $rw -gt 0 -and $rh -gt 0 -and $rect.Right*$dpi -le $w+.01 -and $rect.Bottom*$dpi -le $h+.01) 'real intermediate whale clipped'
      $bytes=New-Object byte[] ($rw*$rh*4)
      $bmp.CopyPixels([Windows.Int32Rect]::new($x,$y,$rw,$rh),$bytes,$rw*4,0)
      $visible=0;for($k=0;$k -lt $bytes.Length;$k+=4){if([Math]::Abs([int]$bytes[$k+2]-$bg.R)+[Math]::Abs([int]$bytes[$k+1]-$bg.G)+[Math]::Abs([int]$bytes[$k]-$bg.B) -gt 100){$visible++}}
      Check ($visible -ge 12) 'real timed frame lost whale ink'
      $script:poseFrames++
     }
    }
    $view.Pose(0,1,1,1,0);$canvas.UpdateLayout()

    $view.Pose(.5,1.5,.3,.5,.5)
    $brand=$canvas.Children[$canvas.Children.Count-1]
    $expectedBrand=if($inverse){[Windows.Media.Color]::FromArgb(229,44,54,68)}else{[Windows.Media.Color]::FromArgb(229,222,232,244)}
    Check ($brand.Visibility -eq [Windows.Visibility]::Collapsed -and $brand.Opacity -eq 0) 'default brand not hidden'
    $view.SetBrandSignature($true,$false,$true,$true)
    $midColor=$whale.Fill.GradientStops[2].Color
    if($inverse) {
      Check ($midColor.R -eq 63 -and $midColor.G -eq 73 -and $midColor.B -eq 88) 'inverse gradient does not interpolate continuously from source ink'
    } else {
      Check ([object]::ReferenceEquals($original,$whale.Fill) -and $midColor -eq $sourceColors[2]) 'dark transition changed the original silver gradient'
    }
    $view.Held();$canvas.UpdateLayout()
    Check ($view.Size -eq 4.5 -and $brand.GetType().GetField("FontDip").GetRawConstantValue() -eq 12.5 -and $shell.ActualWidth -eq 172 -and $shell.ActualHeight -eq 36) 'held mark grows only; brand and complete shell dimensions unchanged'
    Check ((Contrast $expectedBrand $bg) -ge 4.5) 'held wordmark is illegible on theme mock'
    if($inverse){
      foreach($stop in $whale.Fill.GradientStops) {Check ((Contrast $stop.Color $bg) -ge 4.5) 'held inverse mark is too pale on light background'}
    } else {
      Check ([object]::ReferenceEquals($original,$whale.Fill)) 'held dark mark replaced its original brush'
      for($j=0;$j -lt 5;$j++){Check ($whale.Fill.GradientStops[$j].Color -eq $sourceColors[$j]) 'held dark mark changed gradient bytes'}
    }
    # The static WPF output actually contains visible unclipped mark and wordmark pixels even at 200% DPI top margin (12 DIP).
    $image=[Windows.Media.Imaging.RenderTargetBitmap]::new(240,150,96,96,[Windows.Media.PixelFormats]::Pbgra32)
    $image.Render($canvas);$pixels=New-Object byte[] (240*150*4);$image.CopyPixels($pixels,960,0)
    $topClip=0;$markCount=0;$brandCount=0;$inkMin=1e9;$alpha=$expectedBrand.A/255.0;$inkR=$expectedBrand.R*$alpha+$bg.R*(1-$alpha);$inkG=$expectedBrand.G*$alpha+$bg.G*(1-$alpha);$inkB=$expectedBrand.B*$alpha+$bg.B*(1-$alpha)
    for($y=0;$y -lt 140;$y++){for($x=60;$x -lt 180;$x++){
      $k=($y*240+$x)*4;$delta=[Math]::Abs([int]$pixels[$k+2]-[int]$bg.R)+[Math]::Abs([int]$pixels[$k+1]-[int]$bg.G)+[Math]::Abs([int]$pixels[$k]-[int]$bg.B)
      if($y -lt 5 -and $delta -gt 40){$topClip++}
      elseif($delta -gt 210){if($y -ge 14 -and $y -lt 89){$markCount++}elseif($y -ge 90 -and $y -lt 132){$brandCount++;$inkMin=[Math]::Min($inkMin,[Math]::Abs([int]$pixels[$k+2]-$inkR)+[Math]::Abs([int]$pixels[$k+1]-$inkG)+[Math]::Abs([int]$pixels[$k]-$inkB))}}
    }}
    Check ($topClip -eq 0 -and $markCount -ge 120 -and $brandCount -ge 25 -and $inkMin -lt 30) "actual held WPF pixels invalid or clipped (topClip=$topClip, mark=$markCount, brand=$brandCount)"
    $view.Pose(0,1,1,1,0);$view.HideSignature();Check ($brand.Opacity -eq 0) "return leaves no duplicate brand";for($j=0;$j -lt 5;$j++){Check ($whale.Fill.GradientStops[$j].Color -eq $sourceColors[$j]) 'return did not restore source ink'}
    Check ($view.Size -eq 1 -and $view.Center -eq 0 -and $view.Material -eq 1 -and $view.Text -eq 1 -and $view.Logo -eq 0) 'return fully restores the complete capsule'
    # Clean fade takeover poses (default mode): exact endpoints, glide-then-grow and shrink-then-glide ordering.
    $fo0=[YupingSilk.TopMotionPose]::FadeOutbound(0.0)
    $foEnd=[YupingSilk.TopMotionPose]::FadeOutbound([YupingSilk.TopMotionPose]::FadeOutDuration)
    Check ($fo0.Center -eq 0 -and $fo0.Size -eq 1 -and $fo0.Text -eq 1 -and $fo0.Material -eq 1 -and $fo0.Logo -eq 0) 'fade outbound start mismatch'
    Check ($foEnd.Center -eq 1 -and $foEnd.Size -eq 4.5 -and $foEnd.Text -eq 0 -and $foEnd.Material -eq 0 -and $foEnd.Logo -eq 1) 'fade outbound end mismatch'
    $fo08=[YupingSilk.TopMotionPose]::FadeOutbound(0.08)
    $fo24=[YupingSilk.TopMotionPose]::FadeOutbound(0.24)
    $fo30=[YupingSilk.TopMotionPose]::FadeOutbound(0.30)
    $fo62=[YupingSilk.TopMotionPose]::FadeOutbound(0.62)
    Check ($fo08.Center -eq 0 -and $fo08.Size -eq 1) 'fade whale moved before text fade lead-in'
    Check ($fo24.Center -gt 0.6 -and $fo24.Size -eq 1) 'fade whale must remain 1x during primary glide'
    Check ($fo30.Center -eq 1 -and $fo30.Size -gt 1) 'fade whale must reach center at 0.30s'
    Check ($fo62.Size -eq 4.5) 'fade whale must finish scaling at 0.62s'
    $fr0=[YupingSilk.TopMotionPose]::FadeReturning(0.0)
    $fr28=[YupingSilk.TopMotionPose]::FadeReturning(0.28)
    $fr34=[YupingSilk.TopMotionPose]::FadeReturning(0.34)
    $fr56=[YupingSilk.TopMotionPose]::FadeReturning(0.56)
    $frEnd=[YupingSilk.TopMotionPose]::FadeReturning([YupingSilk.TopMotionPose]::FadeReturnDuration)
    Check ($fr0.Center -eq 1 -and $fr0.Size -eq 4.5 -and $fr0.Text -eq 0 -and $fr0.Material -eq 0 -and $fr0.Logo -eq 1) 'fade return start mismatch'
    Check ($fr28.Center -eq 1 -and $fr28.Size -lt 4.5) 'fade return must shrink before sliding back'
    Check ($fr34.Size -eq 1) 'fade return must reach 1x at 0.34s'
    Check ($fr56.Center -eq 0) 'fade return must reach slot at 0.56s'
    Check ($frEnd.Center -eq 0 -and $frEnd.Size -eq 1 -and $frEnd.Text -eq 1 -and $frEnd.Material -eq 1 -and $frEnd.Logo -eq 0) 'fade return end mismatch'
    foreach($fp in @($fo0,$fo08,$fo24,$fo30,[YupingSilk.TopMotionPose]::FadeOutbound(0.48),$fo62,$foEnd,$fr0,$fr28,$fr34,$fr56,$frEnd)){
      $fp.Apply($view);$canvas.UpdateLayout()
      $rect=$whale.TransformToAncestor($canvas).TransformBounds($local)
      foreach($dpi in @(1.,1.25,1.5,2.)){
        $w=[int](240*$dpi);$h=[int](150*$dpi)
        $bmp=[Windows.Media.Imaging.RenderTargetBitmap]::new($w,$h,96*$dpi,96*$dpi,[Windows.Media.PixelFormats]::Pbgra32)
        $bmp.Render($canvas)
        $x=[int][Math]::Floor($rect.X*$dpi);$y=[int][Math]::Floor($rect.Y*$dpi)
        $rw=[Math]::Min($w-$x,[int][Math]::Ceiling($rect.Right*$dpi)-$x)
        $rh=[Math]::Min($h-$y,[int][Math]::Ceiling($rect.Bottom*$dpi)-$y)
        Check ($x -ge 0 -and $y -ge 0 -and $rw -gt 0 -and $rh -gt 0 -and $rect.Right*$dpi -le $w+.01 -and $rect.Bottom*$dpi -le $h+.01) 'fade whale clipped'
        $bytes=New-Object byte[] ($rw*$rh*4)
        $bmp.CopyPixels([Windows.Int32Rect]::new($x,$y,$rw,$rh),$bytes,$rw*4,0)
        $visible=0;for($k=0;$k -lt $bytes.Length;$k+=4){if([Math]::Abs([int]$bytes[$k+2]-$bg.R)+[Math]::Abs([int]$bytes[$k+1]-$bg.G)+[Math]::Abs([int]$bytes[$k]-$bg.B) -gt 100){$visible++}}
        Check ($visible -ge 12) 'fade frame lost whale ink'
        $script:poseFrames++
      }
    }
    # Verify all 4 built-in brand signature fonts render visible pixels inside the signature band.
    $view.SetBrandSignature($false,$false,$true,$true)
    foreach($fontId in @('gabriola','palatino-italic','minimal-sans','segoe-script')){
      $view.SetBrandSignatureFont($fontId)
      $view.SetBrandSignature($true,$false,$true,$true)
      $view.Held();$canvas.UpdateLayout()
      foreach($dpi in @(1.,2.)){
        $w=[int](240*$dpi);$h=[int](150*$dpi)
        $bmp=[Windows.Media.Imaging.RenderTargetBitmap]::new($w,$h,96*$dpi,96*$dpi,[Windows.Media.PixelFormats]::Pbgra32)
        $bmp.Render($canvas)
        $sy=[int](95*$dpi);$sh=[int](22*$dpi);$sx=[int](55*$dpi);$sw=[int](150*$dpi)
        $bytes=New-Object byte[] ($sw*$sh*4)
        $bmp.CopyPixels([Windows.Int32Rect]::new($sx,$sy,$sw,$sh),$bytes,$sw*4,0)
        $sigPx=0
        for($k=0;$k -lt $bytes.Length;$k+=4){
          if([Math]::Abs([int]$bytes[$k+2]-$bg.R)+[Math]::Abs([int]$bytes[$k+1]-$bg.G)+[Math]::Abs([int]$bytes[$k]-$bg.B) -gt 40){$sigPx++}
        }
        Check ($sigPx -gt 20) ("brand font $fontId rendered $sigPx pixels at ${dpi}x inverse=$inverse")
      }
      $view.SetBrandSignature($false,$false,$true,$true)
    }
    $view.Pose(0,1,1,1,0);$canvas.UpdateLayout()
  }finally{$view.Dispose()}
}
Write-Output ("TIMING actual WPF frames {0} (two themes, 100/125/150/200% DPI)" -f $script:poseFrames)
$serverText=[IO.File]::ReadAllText($path)
Check (-not $serverText.Contains('$root.Clip = $initClip') -and $serverText.Contains('$mistHost.Clip = $initClip')) 'Build-Pill root clips the detached enlarged whale instead of isolating Clip to mistHost'
Write-Output ("PASS capsule offscreen: {0} checks, original dark/paper, negative origin/DPI; no HWND/input" -f $checks)

