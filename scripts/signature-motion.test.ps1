param([string]$PluginRoot=(Split-Path -Parent $PSScriptRoot))
$Worker=Join-Path $PluginRoot 'worker'
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Xaml
$src=[IO.File]::ReadAllText((Join-Path $Worker 'indicator-server.ps1'))
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseInput($src,[ref]$tokens,[ref]$errors)
$functions=$ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$true)
$names=@('Log','CU','ColA','New-Solid','Get-WhaleWagPoint','Add-WhaleWagAnimation','Get-WhaleWagEnvelope','New-WhaleWagGeometry','New-WhaleShape','New-PillOrb','Get-MistPalette','New-SmokeTexture','Get-SmokeTexture','Get-MistTextures','New-SmokeBrush','New-RimCausticBrush','New-SmokeLayer','New-PillFloor','Build-Pill')
foreach($name in $names) {
 if($name -eq 'Log'){function Log($s){Write-Host $s};continue}
 $f=($functions | Where-Object {$_.Name -eq $name} | Select-Object -First 1).Extent.Text
 if(!$f){throw "missing function $name"}
 if($name -eq 'New-WhaleShape'){$f=$f.Replace('$PSScriptRoot','$script:Worker')}
 . ([scriptblock]::Create($f))
}
$script:Worker=$Worker
$assign=$ast.FindAll({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst]},$true)
foreach($v in @('$script:TEXT','$script:MIST','$script:smokeCache')){
 $a=$assign | Where-Object {$_.Left.Extent.Text -eq $v} | Select-Object -First 1
 if(!$a){throw "missing assignment $v"}
 . ([scriptblock]::Create($a.Extent.Text))
}
$cs=[IO.File]::ReadAllText((Join-Path $Worker 'assets\silk-motion.cs'))
$start=$src.IndexOf('public static class IndSmoke');if($start -lt 0){throw 'IndSmoke missing'}
$end=$start;$depth=0;$found=$false
while($end -lt $src.Length){$c=$src[$end];if($c -eq '{'){$depth++;$found=$true};if($c -eq '}'){$depth--;if($found -and $depth -eq 0){break}};$end++}
$smoke=("using System;"+$src.Substring($start,$end-$start+1))
$script:nativeLoaded=$true
$helper=@"
namespace YupingSilk {
using System;using System.Windows;using System.Windows.Controls;using System.Windows.Media;using System.Windows.Media.Imaging;
public static class SignatureVerifyPixels {
 public static int[] Capture(Canvas canvas,double scale){
   double w=canvas.Width,h=canvas.Height;
   canvas.Measure(new Size(w,h));canvas.Arrange(new Rect(0,0,w,h));canvas.UpdateLayout();
   var bmp=new RenderTargetBitmap((int)(w*scale),(int)(h*scale),96*scale,96*scale,PixelFormats.Pbgra32);
   bmp.Render(canvas);int[] p=new int[bmp.PixelWidth*bmp.PixelHeight];bmp.CopyPixels(p,bmp.PixelWidth*4,0);return p;
 }
 public static int[] Compare(int[] a,int[] b,double scale){
   int w=(int)(260*scale),outside=0,ink=0,minx=w,maxx=-1,miny=10000,maxy=-1;
   for(int i=0;i<a.Length;i++)if(a[i]!=b[i]){
    int x=i%w,y=i/w;
    if(y<(int)(98*scale)-2||y>(int)(114*scale)+3){outside++;continue;}
    ink++;minx=Math.Min(minx,x);maxx=Math.Max(maxx,x);miny=Math.Min(miny,y);maxy=Math.Max(maxy,y);
   }
   return new[]{outside,ink,minx,maxx,miny,maxy};
 }
}
}
"@
$refs=@([System.Windows.Media.CompositionTarget].Assembly.Location,[System.Windows.Threading.Dispatcher].Assembly.Location,[System.Windows.Window].Assembly.Location,[System.Xaml.XamlReader].Assembly.Location)
Add-Type -TypeDefinition ($smoke+"`n"+$cs+"`n"+$helper) -ReferencedAssemblies $refs
function Assert-That($v,$msg){if(!$v){throw "ASSERT: $msg"};$script:pass++;Write-Host "PASS $msg"}
$script:pass=0
function Pump([int]$ms){
 $df=New-Object Windows.Threading.DispatcherFrame
 $dt=New-Object Windows.Threading.DispatcherTimer
 $dt.Interval=[TimeSpan]::FromMilliseconds($ms)
 $dt.Tag=$df
 $dt.Add_Tick({param($sender,$e) $sender.Stop();$sender.Tag.Continue=$false})
 $dt.Start();[Windows.Threading.Dispatcher]::PushFrame($df)
}
$flags=[Reflection.BindingFlags]'NonPublic,Static'
$type=[YupingSilk.TopView].Assembly.GetType('YupingSilk.SignatureInk')
$revealProp=$type.GetField('RevealProperty',$flags).GetValue($null)
$getReveal={param($el) [double]$el.GetValue($revealProp)}
$coldA=[Activator]::CreateInstance($type,[object[]]@($false))
$coldB=[Activator]::CreateInstance($type,[object[]]@($false))
$coldCanvas=New-Object Windows.Controls.Canvas;$coldCanvas.Width=260;$coldCanvas.Height=134
$coldOrb=New-PillOrb @{base=@(169,180,196)} $false; [void]$coldCanvas.Children.Add($coldOrb.wrap); [void]$coldCanvas.Children.Add($coldA);[void]$coldCanvas.Children.Add($coldB)
$coldCanvas.Measure([Windows.Size]::new(260,134));$coldCanvas.Arrange([Windows.Rect]::new(0,0,260,134));$coldCanvas.UpdateLayout();$null=[YupingSilk.SignatureVerifyPixels]::Capture($coldCanvas,1)
$sw=[Diagnostics.Stopwatch]::StartNew()
$coldA.Opacity=1;$coldB.Opacity=1;$coldA.Prepare();$coldA.Start();$queued=$sw.Elapsed.TotalMilliseconds
$coldA.Hide() # cancel before the cold cache completes: callback may not restore a stale signature
$coldB.Prepare();$coldB.Start()
$task=$type.GetMethod('RequestMask',$flags).Invoke($null,@())
for($i=0;$i -lt 20 -and !$task.IsCompleted;$i++){Pump 100}
Assert-That $task.IsCompleted 'background STA resolves real glyph cache'
$mask=$task.Result;$sw.Stop()
$null=[YupingSilk.SignatureVerifyPixels]::Capture($coldCanvas,1); Pump 400; Write-Host "coldB state: $($type.GetField('state',[Reflection.BindingFlags]'NonPublic,Instance').GetValue($coldB)), reveal: $(&$getReveal $coldB)"
Assert-That ((&$getReveal $coldA) -eq 0) 'cold waiting signature canceled before mask resolves stays hidden'
Assert-That (($type.GetField('state',[Reflection.BindingFlags]'NonPublic,Instance').GetValue($coldB)).ToString() -in @('Writing','Stable')) 'cold waiting visual enters its writing state once asynchronously when mask becomes ready'
$coldB.Hide();$coldCanvas.Children.Clear()
Write-Host "Cold queue and first visual request ms $queued; remaining work on dedicated background STA, time is diagnostic."
Assert-That ($null -ne $mask) 'actual Segoe Script Regular recognized and mask built'
$maskFields=$mask.GetType().GetFields([Reflection.BindingFlags]'Public,Instance')
$metrics=@{};foreach($f in $maskFields){if($f.Name -in @('MaxTrace','Unmapped','ScaleX','ScaleY')){$metrics[$f.Name]=$f.GetValue($mask)}}
Write-Host ("mask build ms "+$sw.Elapsed.TotalMilliseconds+" "+($metrics|ConvertTo-Json -Compress))
Assert-That ($metrics.Unmapped -eq 0 -and $metrics.MaxTrace -lt 24) 'all real glyph pixels mapped to actual 22 strokes; no missing ending'
$revealProp=$type.GetField('RevealProperty',$flags).GetValue($null)
$getReveal={param($el) [double]$el.GetValue($revealProp)}
foreach($theme in @('dark','paper')){
 $inverse=$theme -eq 'paper'
 $script:S=@{pillStyle=if($inverse){'inverse'}else{'orb'};pillBg=@(11,13,16);pillText=@(242,245,250);chosenFont='Microsoft YaHei UI';mistOn=$false;phase='acting'}
 $ph=@{base=@(169,180,196)}
 $b=Build-Pill $ph
 $b.scale.ScaleX=1;$b.scale.ScaleY=1;$b.border.Opacity=1;$b.border.Height=36
 $b.restRun.Text=$script:TEXT.acting
 $canvas=New-Object System.Windows.Controls.Canvas
 $canvas.Width=260;$canvas.Height=134
 [Windows.Controls.Canvas]::SetLeft($b.border,44);[Windows.Controls.Canvas]::SetTop($b.border,18)
 [void]$canvas.Children.Add($b.border)
 $canvas.Measure([Windows.Size]::new(260,134));$canvas.Arrange([Windows.Rect]::new(0,0,260,134));$canvas.UpdateLayout()
 $obj=[YupingSilk.TopView]::new($canvas,$b.border,$b.orb,$b.silkHeading,$b.silkWord,$null,$inverse)
 $el=$canvas.Children[$canvas.Children.Count-1];$obj.Held()
 Assert-That ($el.Visibility -eq [Windows.Visibility]::Collapsed -and $el.Opacity -eq 0) "$theme default disabled: no placeholder"
 $disabled=@{}; $full=@{}
 foreach($scale in @(1,1.25,1.5,2)){
  $k=[int]($scale*100)
  $disabled[$k]=[YupingSilk.SignatureVerifyPixels]::Capture($canvas,$scale)
 }
 $obj.SetBrandSignature($true,$false,$true,$true);$obj.Held()
 Assert-That ((&$getReveal $el) -eq 1 -and $el.Visibility -eq [Windows.Visibility]::Visible) "$theme reduced motion: immediate entire brand"
 foreach($scale in @(1,1.25,1.5,2)){
  $k=[int]($scale*100)
  $full[$k]=[YupingSilk.SignatureVerifyPixels]::Capture($canvas,$scale)
  $diff=[YupingSilk.SignatureVerifyPixels]::Compare($disabled[$k],$full[$k],$scale)
  Assert-That ($diff[0] -eq 0 -and $diff[1] -gt 100 -and $diff[2] -ge [int](69*$scale) -and $diff[3] -le [int](191*$scale)) "$theme $k% enabled ink confined to prior label, rest pixel-identical"
 }
 $obj.SetBrandSignature($false,$false,$true,$true)
 Assert-That ((&$getReveal $el) -eq 0 -and $el.Visibility -eq [Windows.Visibility]::Collapsed) "$theme disable clears all ink immediately"
 $obj.SetBrandSignature($true,$true,$true,$true)
 Pump 400
 $q=&$getReveal $el; Assert-That ($q -gt .05 -and $q -lt .8) "$theme hold begins actual WPF signature clock ($q)"
 $obj.SetBrandSignature($true,$true,$true,$true);$obj.EnsureHeldSignature($true)
 Pump 200
 $q2=&$getReveal $el; Assert-That ($q2 -gt $q) "$theme repeated held/toggle same-value does not restart"
 $obj.FreezeSignature();$cut=&$getReveal $el
 $obj.Held();Pump 500
 Assert-That ([Math]::Abs((&$getReveal $el)-$cut) -lt .0001) "$theme early return freezes partially written signature; no replay"
 foreach($scale in @(1,1.25,1.5,2)){
  $k=[int]($scale*100)
  $partial=[YupingSilk.SignatureVerifyPixels]::Capture($canvas,$scale)
  $diff=[YupingSilk.SignatureVerifyPixels]::Compare($disabled[$k],$partial,$scale)
  $whole=[YupingSilk.SignatureVerifyPixels]::Compare($disabled[$k],$full[$k],$scale)
  Assert-That ($diff[1] -gt 0 -and $diff[1] -lt $whole[1]) "$theme $k% early-return prefix stays strictly partial"
 }
 $obj.SetBrandSignature($false,$false,$true,$true);Pump 300
 Assert-That ((&$getReveal $el) -eq 0 -and $el.Visibility -eq [Windows.Visibility]::Collapsed) "$theme active disable removes mid-stroke residue"
 $obj.SetBrandSignature($true,$true,$false,$false)
 Assert-That ((&$getReveal $el) -eq 0) "$theme enabling in returning/idle does not start a stale signature"
 $obj.PrepareSignature();$obj.FreezeSignature();Assert-That ((&$getReveal $el) -eq 0) "$theme cancellation before departure trigger never flashes a complete wordmark"
 $obj.HideSignature();$obj.PrepareSignature();$obj.StartSignature()
 Pump 1900
 Assert-That ((&$getReveal $el) -eq 1) "$theme full 1.78s clock settles entirely"
 $obj.Dispose()
 Assert-That ($canvas.Children.Count -eq 1) "$theme dispose removes signature element and clock"
}
Write-Host "TOTAL ASSERTS $script:pass"







