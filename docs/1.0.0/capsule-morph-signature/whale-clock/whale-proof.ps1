param([string]$OutDir,[string]$Worker,[int]$N=267)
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
using System;using System.IO;using System.Windows;using System.Windows.Controls;using System.Windows.Media;using System.Windows.Media.Imaging;using System.Windows.Shapes; using Path=System.Windows.Shapes.Path;
public static class SignatureRender {
 public static Path Find(DependencyObject root){
  Path path=root as Path; if(path!=null)return path;
  for(int i=0;i<VisualTreeHelper.GetChildrenCount(root);i++){path=Find(VisualTreeHelper.GetChild(root,i));if(path!=null)return path;}return null;
 }
 public static void Life(Path path,PathGeometry source,double t){
   double mix=Math.Max(0,Math.Min(1,t/.18));mix=mix*mix*(3-2*mix);
   StreamGeometry g=new StreamGeometry();g.FillRule=source.FillRule;g.Transform=source.Transform;
   using(var ctx=g.Open()){
    for(int f=0;f<source.Figures.Count;f++){
     var p=source.Figures[f];int ff=f;
     Func<Point,Point> map=(q)=>{Point z=WhaleLife.Body(q,ff,t,0);return new Point(q.X+(z.X-q.X)*mix,q.Y+(z.Y-q.Y)*mix);};
     ctx.BeginFigure(map(p.StartPoint),p.IsFilled,p.IsClosed);
     foreach(var seg in p.Segments){
      var b=seg as BezierSegment;if(b!=null){ctx.BezierTo(map(b.Point1),map(b.Point2),map(b.Point3),b.IsStroked,b.IsSmoothJoin);continue;}
      var l=seg as LineSegment;if(l!=null)ctx.LineTo(map(l.Point),l.IsStroked,l.IsSmoothJoin);
     }
    }
   }
   g.Freeze();path.Data=g;
 }
 public static void Capture(Canvas canvas,string name,double scale){
   double w=canvas.Width,h=canvas.Height;
   canvas.Measure(new Size(w,h));canvas.Arrange(new Rect(0,0,w,h));canvas.UpdateLayout();
   var bmp=new RenderTargetBitmap((int)(w*scale),(int)(h*scale),96*scale,96*scale,PixelFormats.Pbgra32);
   bmp.Render(canvas);
   var enc=new PngBitmapEncoder();enc.Frames.Add(BitmapFrame.Create(bmp));using(var fs=File.Create(name))enc.Save(fs);
 }
}
}
"@
$refs=@([System.Windows.Media.CompositionTarget].Assembly.Location,[System.Windows.Threading.Dispatcher].Assembly.Location,[System.Windows.Window].Assembly.Location,[System.Xaml.XamlReader].Assembly.Location)
Add-Type -TypeDefinition ($smoke+"`n"+$cs+"`n"+$helper) -ReferencedAssemblies $refs

[YupingSilk.CapsuleRaster]::SetMasks(
 [IndSmoke]::Pixels(256,20,7309,4,2,4,.26,.30,.20,.12,1.9,.14,1.15,1,1.8,.16,255,255,255),
 [IndSmoke]::Pixels(256,20,4421,6,2.6,4,.34,.38,.30,.32,1.7,.22,1.22,1,1.9,.06,255,255,255),
 [IndSmoke]::Pixels(256,20,9157,5,2.4,4,.32,.36,.26,.28,1.7,.20,1.20,1,1.88,.06,255,255,255))
$board=[Windows.Media.DrawingVisual]::new();$dc=$board.RenderOpen()
$dc.DrawRectangle([Windows.Media.Brushes]::WhiteSmoke,$null,[Windows.Rect]::new(0,0,1560,650))
$tf=[Windows.Media.Typeface]::new("Segoe UI")
$viewText=[Windows.Media.FormattedText]::new("YUPING  /  EXACT WPF POSE + ORIGINAL CAPSULE GEOMETRY   (OFFSCREEN)",[Globalization.CultureInfo]::InvariantCulture,[Windows.FlowDirection]::LeftToRight,$tf,24,[Windows.Media.Brushes]::DarkSlateGray)
$dc.DrawText($viewText,[Windows.Point]::new(24,15))
$top=[Windows.Rect]::new(44,10,172,36);$bottom=[Windows.Rect]::new(50,146,160,32);$screen=[Windows.Rect]::new(0,0,260,188)
$route=[YupingSilk.CapsuleFlight]::new($top,$bottom,$screen,$false,1/1.7)
$ts=@(0,.14,.27,.36,.58,.88)
for($row=0;$row -lt 2;$row++){
 $inverse=$row -eq 1
 $script:S=@{pillStyle=if($inverse){'inverse'}else{'orb'};pillBg=@(11,13,16);pillText=@(242,245,250);chosenFont='Microsoft YaHei UI';mistOn=$true;phase='acting'}
 $b=Build-Pill @{base=@(169,180,196)}
 $b.scale.ScaleX=1;$b.scale.ScaleY=1;$b.border.Opacity=1;$b.border.Height=36;$b.restRun.Text=$script:TEXT.acting
 $canvas=[Windows.Controls.Canvas]::new();$canvas.Width=260;$canvas.Height=188
 [Windows.Controls.Canvas]::SetLeft($b.border,44);[Windows.Controls.Canvas]::SetTop($b.border,10);[void]$canvas.Children.Add($b.border)
 $canvas.Measure([Windows.Size]::new(260,188));$canvas.Arrange([Windows.Rect]::new(0,0,260,188));$canvas.UpdateLayout()
 $view=[YupingSilk.TopView]::new($canvas,$b.border,$b.orb,$b.silkHeading,$b.silkWord,$b.mistFloor,$inverse)
 for($i=0;$i -lt $ts.Count;$i++){
  $t=$ts[$i];$p=[YupingSilk.TopMotionPose]::Outbound($t);$p.Apply($view);$canvas.UpdateLayout()
  $frame=[Windows.Media.Imaging.RenderTargetBitmap]::new(260,188,96,96,[Windows.Media.PixelFormats]::Pbgra32);$frame.Render($canvas);$frame.Freeze()
  $cx=$i*260;$cy=65+$row*275
  $color=if($inverse){"#DEE5EC"}else{"#172534"};$bg=[Windows.Media.SolidColorBrush]::new([Windows.Media.ColorConverter]::ConvertFromString($color))
  $dc.DrawRoundedRectangle($bg,$null,[Windows.Rect]::new($cx+4,$cy,252,220),12,12)
  $shape=$route.Sample($t);$f=[YupingSilk.CapsuleRaster]::Render($shape,$route.Scale,$inverse,0,$view.ShellColors(),$true)
  $op=[YupingSilk.MathS]::E($t/.14)
  if($op -gt 0){$dc.PushOpacity($op);$dc.DrawImage($f.Image,[Windows.Rect]::new($cx+$f.Bounds.X,$cy+$f.Bounds.Y,$f.Bounds.Width,$f.Bounds.Height));$dc.Pop()}
  # The visible mark layer is drawn over the independently moving shell, matching the preview;
  # this board does not claim compositor HWND ordering or physical on-screen capture.
  $dc.DrawImage($frame,[Windows.Rect]::new($cx,$cy,260,188))
  $ink=if($inverse){[Windows.Media.Brushes]::DarkSlateGray}else{[Windows.Media.Brushes]::Gainsboro}
  $label=[Windows.Media.FormattedText]::new(("{0:F2}s  |  {1:F2}x" -f $t,$p.Size),[Globalization.CultureInfo]::InvariantCulture,[Windows.FlowDirection]::LeftToRight,$tf,15,$ink)
  $dc.DrawText($label,[Windows.Point]::new($cx+21,$cy+194))
 }
 $view.Dispose()
}
$dc.Close();$bmp=[Windows.Media.Imaging.RenderTargetBitmap]::new(1560,650,96,96,[Windows.Media.PixelFormats]::Pbgra32);$bmp.Render($board)
$enc=[Windows.Media.Imaging.PngBitmapEncoder]::new();$enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp));$fs=[IO.File]::Create((Join-Path $OutDir "whale-timing-proof.png"));try{$enc.Save($fs)}finally{$fs.Dispose()}