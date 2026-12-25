
param([Parameter(Mandatory=$true)][string]$OutputPath)
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$pre=(Get-Content -LiteralPath 'scripts/silk-motion.test.ps1' -Encoding UTF8 -Raw);$end=$pre.IndexOf('$checks=0')
$pre=$pre.Substring($pre.IndexOf('$ErrorActionPreference'),$end-$pre.IndexOf('$ErrorActionPreference'));$Root=(Get-Location).Path
Invoke-Expression $pre
$vis=[Windows.Media.DrawingVisual]::new();$dc=$vis.RenderOpen()
$bg=[Windows.Media.Brushes]::SlateGray;$dark=[Windows.Media.SolidColorBrush]::new([Windows.Media.Color]::FromRgb(24,34,46));$white=[Windows.Media.Brushes]::WhiteSmoke
$dc.DrawRectangle($dark,$null,[Windows.Rect]::new(0,0,1200,660))
$type=[Windows.Media.Typeface]::new('Segoe UI')
function Label($txt,[double]$x,[double]$y,[double]$size=12){
 $ft=[Windows.Media.FormattedText]::new($txt,[Globalization.CultureInfo]::InvariantCulture,[Windows.FlowDirection]::LeftToRight,$type,$size,$white,1.0);$dc.DrawText($ft,[Windows.Point]::new($x,$y))
}
Label 'DETAIL AUDIT | WPF actual raster | Fixed source/target anchor (dotted reference), actual positions' 18 8 18
$from=[Windows.Rect]::new(1194,24,172,36)
$mon=[Windows.Rect]::new(0,0,2560,1440)
$rows=@(
 @{dx=-800;dy=974;back=$false;inverse=$false;tail=$false;lab='LEFT DOWN DEPARTURE | OBSIDIAN'},
 @{dx=-800;dy=974;back=$false;inverse=$true;tail=$true;lab='LEFT DOWN LANDING | PAPER'},
 @{dx=-800;dy=25;back=$false;inverse=$false;tail=$true;lab='LEFT HORIZONTAL LANDING | OBSIDIAN'},
 @{dx=800;dy=974;back=$true;inverse=$true;tail=$true;lab='RETURN FROM RIGHT | PAPER'}
)
for($j=0;$j -lt $rows.Count;$j++){
 $row=$rows[$j];$to=[Windows.Rect]::new(1194+6+$row.dx,42+$row.dy-16,160,32)
 $a=if($row.back){$to}else{$from};$b=if($row.back){$from}else{$to}
 $r=[YupingSilk.CapsuleFlight]::new($a,$b,$mon,$row.back,1/1.7)
 $ts=if($row.tail){@(0.94,1.02,1.10,1.17,1.24,1.35)|%{if($row.back){$_/1.35*1.27}else{$_}}}else{@(.14,.19,.24,.28,.31,.34)}
 $yy=38+$j*153;Label $row.lab 18 $yy 13
 for($i=0;$i -lt $ts.Count;$i++){
  $t=$ts[$i];$f=$r.Sample($t);$im=[YupingSilk.CapsuleRaster]::Render($f,1/1.7,$row.inverse,0,[YupingSilk.CapsuleRaster]::DefaultColors($row.inverse),$true)
  $xx=100+$i*200;$cy=$yy+68;$lc=$im.Image.PixelWidth;$lh=$im.Image.PixelHeight
  $anchor=if($row.tail){$b}else{$a};$dx=$f.Bounds.X+$f.Bounds.Width*.5-($anchor.X+$anchor.Width*.5);$dy=$f.Bounds.Y+$f.Bounds.Height*.5-($anchor.Y+$anchor.Height*.5)
  $pen=[Windows.Media.Pen]::new([Windows.Media.Brushes]::Gray,.7);$pen.DashStyle=[Windows.Media.DashStyles]::Dash
  $offsetY=if($row.tail){0}else{-21};$centerY=$cy+$offsetY
  $dc.PushClip([Windows.Media.RectangleGeometry]::new([Windows.Rect]::new($xx-98,$yy+18,196,91)))
  $dc.DrawRoundedRectangle($null,$pen,[Windows.Rect]::new($xx-$anchor.Width/2,$centerY-$anchor.Height/2,$anchor.Width,$anchor.Height),$anchor.Height/2,$anchor.Height/2)
  $dc.DrawImage($im.Image,[Windows.Rect]::new($xx+$dx-$lc/2,$centerY+$dy-$lh/2,$lc,$lh))
  $dc.Pop()
  Label ("{0:F2}s   {1:F0} x {2:F0}" -f $t,$f.Bounds.Width,$f.Bounds.Height) ($xx-60) ($cy+43) 12
  Label ("dx {0:F1}  dy {1:F1}" -f $dx,$dy) ($xx-55) ($cy+59) 11
 }
}
$dc.Close();$rt=[Windows.Media.Imaging.RenderTargetBitmap]::new(1200,660,96,96,[Windows.Media.PixelFormats]::Pbgra32);$rt.Render($vis)
$jp=[Windows.Media.Imaging.JpegBitmapEncoder]::new();$jp.QualityLevel=84;[void]$jp.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($rt));$ms=[IO.MemoryStream]::new();$jp.Save($ms);[IO.File]::WriteAllBytes($OutputPath,$ms.ToArray())
